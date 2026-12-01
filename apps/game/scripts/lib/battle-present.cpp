// Windows benchmark observer. Read a tiny battlefield tag on the owned Edge window.
// Only decoded IDs/timestamps leave this process. No images are written.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <d3d11.h>
#include <dxgi1_2.h>
#include <wrl/client.h>
#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <string>
#include <thread>
using Microsoft::WRL::ComPtr;

static std::atomic_bool running{true};
static void check(HRESULT hr, const char* operation) {
    if (FAILED(hr)) {
        std::fprintf(stderr,"%s: HRESULT 0x%08lx\n",operation,(unsigned long)hr);
        std::exit(2);
    }
}

struct Clock {
    LARGE_INTEGER frequency{}, anchor{};
    double epoch;
    Clock() {
        QueryPerformanceFrequency(&frequency);
        LARGE_INTEGER before,after; FILETIME utc;
        QueryPerformanceCounter(&before); GetSystemTimePreciseAsFileTime(&utc); QueryPerformanceCounter(&after);
        anchor.QuadPart = before.QuadPart + (after.QuadPart-before.QuadPart)/2;
        ULARGE_INTEGER ticks; ticks.HighPart=utc.dwHighDateTime; ticks.LowPart=utc.dwLowDateTime;
        epoch=double(ticks.QuadPart-116444736000000000ULL)/10000.;
    }
    double at(LARGE_INTEGER stamp) const {
        return epoch+1000.*(stamp.QuadPart-anchor.QuadPart)/frequency.QuadPart;
    }
};

static bool color(const BYTE* p,int r,int g,int b) {
    return std::abs(p[0]-b)<12 && std::abs(p[1]-g)<12 && std::abs(p[2]-r)<12;
}
enum class ProbeResult {
    NotForeground, Minimized, Outside, NoLead, NoTail, BadLevels, BadChecksum, Visible
};
static const char* resultName(ProbeResult result) {
    constexpr const char* names[] = {"target-not-foreground", "target-minimized", "roi-outside",
        "lead-sentinel-missing", "tail-sentinel-missing", "levels-invalid", "checksum-invalid", "tag-present"};
    return names[static_cast<int>(result)];
}
static int decode(const BYTE* row,int x,double stride,ProbeResult& result) {
    if (!color(row+4*x,244,32,161)) return 0;
    auto pixel=[&](int i) {return row+4*(x+int(std::lround(i*stride)));};
    result=std::max(result,ProbeResult::NoTail);
    if (!color(pixel(7),25,234,109)) return 0;
    result=std::max(result,ProbeResult::BadLevels);
    int id=0, sum=0;
    for (int i=0;i<6;i++) {
        const BYTE* p=pixel(i+1);
        int v=int(std::lround((p[0]-8)/16.));
        if (v<0 || v>15 || !color(p,8+16*v,8+16*v,8+16*v)) return 0;
        if (i<5) {id|=v<<(4*i);sum^=v;}
        else if (v!=sum) {
            result=std::max(result,ProbeResult::BadChecksum);
            return 0;
        }
    }
    if (id) result=ProbeResult::Visible;
    return id;
}

static bool matches(HWND window,const std::string& title) {
    char caption[1024]{};
    return window && GetWindowTextA(window,caption,1023)>0 && std::strstr(caption,title.c_str());
}
struct WindowSearch {
    const std::string& title;
    HWND match=nullptr;
    bool ambiguous=false;
};
static BOOL CALLBACK findWindow(HWND window,LPARAM data) {
    auto& search=*reinterpret_cast<WindowSearch*>(data);
    if (!IsWindowVisible(window) || !matches(window,search.title)) return TRUE;
    if (search.match) {search.ambiguous=true;return FALSE;}
    search.match=window;
    return TRUE;
}
static const char* requestForeground(const std::string& title,HWND& target) {
    for (int i=0;i<6 && !target;i++) {
        WindowSearch search{title};
        EnumWindows(findWindow,reinterpret_cast<LPARAM>(&search));
        if (search.ambiguous) return "ambiguous";
        target=search.match;
        if (!target) Sleep(25);
    }
    if (!target) return "not-found";
    if (IsIconic(target)) return "minimized";
    if (GetForegroundWindow()==target) return "already-foreground";
    if (!SetForegroundWindow(target)) return "refused";
    for (int i=0;i<8;i++) {
        if (GetForegroundWindow()==target) return "activated";
        Sleep(25);
    }
    return "refused";
}

int main(int argc,char** argv) {
    if (argc!=5) return 1;
    SetProcessDPIAware();
    const std::string title=argv[1];
    POINT guess{std::atoi(argv[2]),std::atoi(argv[3])};
    const double stride=std::atof(argv[4]);
    if (!(stride>=2 && stride<40)) return 1;
    const HMONITOR monitor=MonitorFromPoint(guess,MONITOR_DEFAULTTONULL);
    ComPtr<IDXGIFactory1> factory;
    check(CreateDXGIFactory1(IID_PPV_ARGS(&factory)),"CreateDXGIFactory1");
    ComPtr<IDXGIAdapter1> adapter;
    ComPtr<IDXGIOutput1> output;
    DXGI_OUTPUT_DESC desc{};
    for (UINT i=0;!output;i++) {
        HRESULT ar=factory->EnumAdapters1(i,adapter.ReleaseAndGetAddressOf());
        if (ar==DXGI_ERROR_NOT_FOUND) break;
        check(ar,"EnumAdapters1");
        for (UINT j=0;;j++) {
            ComPtr<IDXGIOutput> candidate;
            HRESULT hr=adapter->EnumOutputs(j,&candidate);
            if (hr==DXGI_ERROR_NOT_FOUND) break;
            check(hr,"EnumOutputs"); check(candidate->GetDesc(&desc),"GetDesc");
            if (monitor && desc.Monitor==monitor && desc.AttachedToDesktop) {
                check(candidate.As(&output),"IDXGIOutput1"); break;
            }
        }
    }
    if (!output || desc.Rotation!=DXGI_MODE_ROTATION_IDENTITY) {
        std::fprintf(stderr,"No matching upright desktop output\n");return 2;
    }
    ComPtr<ID3D11Device> device; ComPtr<ID3D11DeviceContext> context;
    check(D3D11CreateDevice(adapter.Get(),D3D_DRIVER_TYPE_UNKNOWN,nullptr,0,nullptr,0,D3D11_SDK_VERSION,
        &device,nullptr,&context),"D3D11CreateDevice");
    ComPtr<IDXGIOutputDuplication> duplication;
    check(output->DuplicateOutput(device.Get(),&duplication),"DuplicateOutput");
    std::thread([]{std::string s;std::getline(std::cin,s);running=false;}).detach();
    const Clock clock;
    int lastId=0; bool wasVisible=false;
    HWND target=nullptr;
    const char* focus=requestForeground(title,target);
    LARGE_INTEGER focusAt{};QueryPerformanceCounter(&focusAt);
    std::printf("focus %.4f %s\n",clock.at(focusAt),focus);
    RECT lastWindow{};
    UINT lastDpi=0;
    using GetWindowDpi=UINT (WINAPI*)(HWND);
    const auto windowDpi=reinterpret_cast<GetWindowDpi>(GetProcAddress(GetModuleHandleW(L"user32.dll"),"GetDpiForWindow"));
    int diagnosticCount=0,lastDiagnostic=-1;
    double lastDiagnosticAt=0;
    POINT exact=guess;
    std::puts("ready");std::fflush(stdout);
    ComPtr<ID3D11Texture2D> staging;
    UINT previousWidth=0,previousHeight=0;
    while (running) {
        DXGI_OUTDUPL_FRAME_INFO frame{}; ComPtr<IDXGIResource> resource;
        HRESULT hr=duplication->AcquireNextFrame(100,&frame,&resource);
        if (hr==DXGI_ERROR_WAIT_TIMEOUT) continue;
        check(hr,"AcquireNextFrame");
        int id=0;
        if (frame.LastPresentTime.QuadPart) {
            HWND front=GetForegroundWindow();
            const bool targetForeground=(!target || front==target) && matches(front,title);
            if (targetForeground && !target) target=front;
            const bool minimized=target && IsIconic(target);
            RECT window{};
            const bool hasRect=target && GetWindowRect(target,&window);
            const bool moved=hasRect && lastWindow.right>lastWindow.left && !EqualRect(&window,&lastWindow);
            if (hasRect) lastWindow=window;
            const UINT dpi=target && windowDpi ? windowDpi(target) : 0;
            const bool dpiChanged=lastDpi && dpi && lastDpi!=dpi;
            if (dpi) lastDpi=dpi;
            const bool wideScan=!wasVisible;
            ProbeResult result=minimized?ProbeResult::Minimized:ProbeResult::NotForeground;
            if (targetForeground && !minimized) {
                result=ProbeResult::Outside;
                // Calibrate for window decorations and DPI once. After locking, copy a single scanline.
                const int radiusX=wasVisible?0:128, radiusY=wasVisible?0:128;
                const POINT center=wasVisible?exact:guess;
                RECT requested{center.x-radiusX,center.y-radiusY,
                    center.x+radiusX+int(std::ceil(7*stride))+2,center.y+radiusY+1};
                RECT bounded{},region{};
                if (IntersectRect(&bounded,&requested,&desc.DesktopCoordinates) && IntersectRect(&region,&bounded,&window)) {
                    result=ProbeResult::NoLead;
                    UINT width=region.right-region.left,height=region.bottom-region.top;
                    if (width!=previousWidth || height!=previousHeight) {
                        D3D11_TEXTURE2D_DESC spec{};spec.Width=width;spec.Height=height;spec.MipLevels=1;spec.ArraySize=1;
                        spec.Format=DXGI_FORMAT_B8G8R8A8_UNORM;spec.SampleDesc.Count=1;
                        spec.Usage=D3D11_USAGE_STAGING;spec.CPUAccessFlags=D3D11_CPU_ACCESS_READ;
                        check(device->CreateTexture2D(&spec,nullptr,staging.ReleaseAndGetAddressOf()),"CreateTexture2D");
                        previousWidth=width;previousHeight=height;
                    }
                    ComPtr<ID3D11Texture2D> surface;check(resource.As(&surface),"Desktop texture");
                    UINT left=region.left-desc.DesktopCoordinates.left,top=region.top-desc.DesktopCoordinates.top;
                    D3D11_BOX box{left,top,0,left+width,top+height,1};
                    context->CopySubresourceRegion(staging.Get(),0,0,0,0,surface.Get(),0,&box);
                    D3D11_MAPPED_SUBRESOURCE map{};check(context->Map(staging.Get(),0,D3D11_MAP_READ,0,&map),"Map tag");
                    for (UINT y=0;y<height && !id;y++) {
                        const BYTE* row=static_cast<const BYTE*>(map.pData)+y*map.RowPitch;
                        for (int x=0;x+int(std::ceil(7*stride))<int(width);x++) {
                            id=decode(row,x,stride,result);
                            if (id) {exact={region.left+x,region.top+LONG(y)};break;}
                        }
                    }
                    context->Unmap(staging.Get(),0);
                }
            }
            const double at=clock.at(frame.LastPresentTime);
            if (id && (lastId!=id || frame.AccumulatedFrames>1 || !wasVisible))
                std::printf("frame %.4f %d %u\n",at,id,frame.AccumulatedFrames);
            if (!id && wasVisible) std::printf("lost %.4f\n",at);
            const int diagnostic=int(result)*32+int(targetForeground)*16+int(minimized)*8+int(moved)*4+int(dpiChanged)*2+int(wideScan);
            if (diagnosticCount<512 && (diagnostic!=lastDiagnostic || (!id && at-lastDiagnosticAt>=2000))) {
                std::printf("probe %.4f %s %d %d %d %d %d %u\n",at,resultName(result),int(targetForeground),int(minimized),
                    int(moved),int(dpiChanged),int(wideScan),frame.AccumulatedFrames);
                lastDiagnostic=diagnostic;lastDiagnosticAt=at;diagnosticCount++;
            }
            wasVisible=id!=0;
            if (id) lastId=id;
            std::fflush(stdout);
        }
        check(duplication->ReleaseFrame(),"ReleaseFrame");
    }
    std::puts("done");
}
