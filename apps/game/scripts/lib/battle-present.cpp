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
#include <utility>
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
    double now() const {
        LARGE_INTEGER stamp{};
        QueryPerformanceCounter(&stamp);
        return at(stamp);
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

struct Capture {
    HMONITOR monitor=nullptr;
    DXGI_OUTPUT_DESC desc{};
    ComPtr<ID3D11Device> device;
    ComPtr<ID3D11DeviceContext> context;
    ComPtr<IDXGIOutputDuplication> duplication;
    ComPtr<ID3D11Texture2D> staging;
    UINT width=0,height=0;

    HRESULT open(HMONITOR expected) {
        ComPtr<IDXGIFactory1> factory;
        HRESULT hr=CreateDXGIFactory1(IID_PPV_ARGS(&factory));
        if (FAILED(hr)) return hr;
        for (UINT i=0;;i++) {
            ComPtr<IDXGIAdapter1> adapter;
            hr=factory->EnumAdapters1(i,&adapter);
            if (FAILED(hr)) return hr;
            for (UINT j=0;;j++) {
                ComPtr<IDXGIOutput> candidate;
                hr=adapter->EnumOutputs(j,&candidate);
                if (hr==DXGI_ERROR_NOT_FOUND) break;
                if (FAILED(hr)) return hr;
                if (FAILED(hr=candidate->GetDesc(&desc))) return hr;
                if (desc.Monitor!=expected || !desc.AttachedToDesktop) continue;
                if (desc.Rotation!=DXGI_MODE_ROTATION_IDENTITY) return DXGI_ERROR_UNSUPPORTED;
                ComPtr<IDXGIOutput1> output;
                if (FAILED(hr=candidate.As(&output))) return hr;
                hr=D3D11CreateDevice(adapter.Get(),D3D_DRIVER_TYPE_UNKNOWN,nullptr,0,nullptr,0,D3D11_SDK_VERSION,
                    &device,nullptr,&context);
                if (FAILED(hr)) return hr;
                hr=output->DuplicateOutput(device.Get(),&duplication);
                if (SUCCEEDED(hr)) monitor=expected;
                return hr;
            }
        }
    }
};

static const char* lossReason(HRESULT hr) {
    if (hr==DXGI_ERROR_ACCESS_LOST || hr==DXGI_ERROR_SESSION_DISCONNECTED) return "dxgi-access-lost";
    if (hr==DXGI_ERROR_DEVICE_REMOVED || hr==DXGI_ERROR_DEVICE_RESET || hr==DXGI_ERROR_DEVICE_HUNG) return "dxgi-device-lost";
    return nullptr;
}

static bool targetVisible(HWND window,DWORD pid,const std::string& title) {
    DWORD currentPid=0;
    return window && GetForegroundWindow()==window && !IsIconic(window) && matches(window,title) &&
        GetWindowThreadProcessId(window,&currentPid)!=0 && currentPid==pid;
}

int main(int argc,char** argv) {
    if (argc!=5 && argc!=6) return 1;
    const auto user32=GetModuleHandleW(L"user32.dll");
    using SetDpiContext=BOOL(WINAPI*)(DPI_AWARENESS_CONTEXT);
    const auto setContext=reinterpret_cast<SetDpiContext>(GetProcAddress(user32,"SetProcessDpiAwarenessContext"));
    if (!setContext || !setContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)) SetProcessDPIAware();
    using GetWindowDpi=UINT(WINAPI*)(HWND);
    const auto windowDpi=reinterpret_cast<GetWindowDpi>(GetProcAddress(user32,"GetDpiForWindow"));
    const std::string title=argv[1];
    POINT guess{std::atoi(argv[2]),std::atoi(argv[3])};
    const double originalStride=std::atof(argv[4]);
    const int injectAfter=argc==6?std::atoi(argv[5]):0;
    if (!(originalStride>=2 && originalStride<40) || (argc==6 && (injectAfter<1 || injectAfter>65535))) return 1;
    std::thread([]{std::string s;std::getline(std::cin,s);running=false;}).detach();
    const Clock clock;
    int lastId=0, distinctFrames=0;
    bool wasVisible=false, markerLost=false, injected=false, recovering=false;
    double recoveryAt=0, lastVerifiedAt=0;
    HWND target=nullptr;
    const char* focus=requestForeground(title,target);
    DWORD pid=0;
    if (target) GetWindowThreadProcessId(target,&pid);
    std::printf("focus %.4f %s\n",clock.now(),focus);
    RECT calibratedWindow{}, lastWindow{};
    if (target) GetWindowRect(target,&calibratedWindow);
    UINT lastDpi=0;
    int diagnosticCount=0,lastDiagnostic=-1;
    double lastDiagnosticAt=0;
    POINT exact=guess, calibratedPoint=guess;
    double stride=originalStride, calibratedStride=originalStride;
    Capture capture;
    const auto restart=[&](const char* reason) {
        if (!recovering) {
            recoveryAt=lastVerifiedAt?lastVerifiedAt:clock.now();
            std::printf("capture-lost %.4f %s\n",recoveryAt,reason);
            std::fflush(stdout);
        }
        recovering=true;
        wasVisible=false;
        capture=Capture{};
    };
    const auto loseMarker=[&](double at) {
        if (!markerLost && lastId) {
            std::printf("lost %.4f\n",at);
            std::fflush(stdout);
            markerLost=true;
        }
        wasVisible=false;
    };
    std::puts("ready");std::fflush(stdout);
    while (running) {
        if (!target && std::strcmp(focus,"not-found")==0) {
            HWND front=GetForegroundWindow();
            if (matches(front,title)) {
                WindowSearch search{title};
                EnumWindows(findWindow,reinterpret_cast<LPARAM>(&search));
                if (!search.ambiguous && search.match==front) { target=front; GetWindowThreadProcessId(target,&pid); }
            }
        }
        RECT window{};
        if (!targetVisible(target,pid,title) || !GetWindowRect(target,&window)) {
            loseMarker(clock.now());
            capture=Capture{};
            Sleep(80);
            continue;
        }
        const UINT dpi=windowDpi?windowDpi(target):0;
        const bool moved=lastWindow.right>lastWindow.left && !EqualRect(&window,&lastWindow);
        const bool dpiChanged=lastDpi && dpi && lastDpi!=dpi;
        lastWindow=window;
        if (dpi) lastDpi=dpi;
        if (calibratedWindow.right<=calibratedWindow.left) calibratedWindow=window;
        if (!wasVisible || moved || dpiChanged) {
            const double sx=double(window.right-window.left)/(calibratedWindow.right-calibratedWindow.left);
            const double sy=double(window.bottom-window.top)/(calibratedWindow.bottom-calibratedWindow.top);
            guess={window.left+LONG(std::lround((calibratedPoint.x-calibratedWindow.left)*sx)),
                window.top+LONG(std::lround((calibratedPoint.y-calibratedWindow.top)*sy))};
            stride=calibratedStride*std::min(sx,sy);
        }
        const auto monitor=MonitorFromPoint(guess,MONITOR_DEFAULTTONULL);
        if (capture.duplication && (moved || dpiChanged || capture.monitor!=monitor)) restart("target-layout-change");
        if (!monitor || !PtInRect(&window,guess) || !(stride>=2 && stride<40)) {
            loseMarker(clock.now());
            Sleep(80);
            continue;
        }
        if (!capture.duplication) {
            Capture next;
            const HRESULT opened=next.open(monitor);
            if (FAILED(opened)) {
                const auto reason=lossReason(opened);
                if (reason) restart(reason);
                else if (!recovering && opened!=E_ACCESSDENIED && opened!=DXGI_ERROR_UNSUPPORTED &&
                         opened!=DXGI_ERROR_NOT_CURRENTLY_AVAILABLE && opened!=DXGI_ERROR_NOT_FOUND) check(opened,"DuplicateOutput");
                else if (!recovering) restart("dxgi-access-lost");
                Sleep(80);
                continue;
            }
            capture=std::move(next);
        }
        DXGI_OUTDUPL_FRAME_INFO frame{}; ComPtr<IDXGIResource> resource;
        HRESULT hr;
        if (!injected && injectAfter && distinctFrames>=injectAfter) {
            injected=true;
            std::printf("capture-fault-injected %.4f\n",clock.now());
            hr=DXGI_ERROR_ACCESS_LOST;
        } else hr=capture.duplication->AcquireNextFrame(100,&frame,&resource);
        if (hr==DXGI_ERROR_WAIT_TIMEOUT) continue;
        if (const auto reason=lossReason(hr)) { restart(reason); continue; }
        check(hr,"AcquireNextFrame");
        int id=0;
        const bool wideScan=!wasVisible;
        const bool targetForeground=targetVisible(target,pid,title);
        const bool minimized=IsIconic(target);
        ProbeResult result=minimized?ProbeResult::Minimized:ProbeResult::NotForeground;
        HRESULT sampled=S_OK;
        if (frame.LastPresentTime.QuadPart && targetForeground) {
            RECT current{};
            if (GetWindowRect(target,&current) && EqualRect(&window,&current)) {
                result=ProbeResult::Outside;
                // Calibrate for window decorations and DPI once. After locking, copy a single scanline.
                const int radiusX=wasVisible?0:128, radiusY=wasVisible?0:128;
                const POINT center=wasVisible?exact:guess;
                RECT requested{center.x-radiusX,center.y-radiusY,
                    center.x+radiusX+int(std::ceil(7*stride))+2,center.y+radiusY+1};
                RECT bounded{},region{};
                if (IntersectRect(&bounded,&requested,&capture.desc.DesktopCoordinates) && IntersectRect(&region,&bounded,&window)) {
                    result=ProbeResult::NoLead;
                    UINT width=region.right-region.left,height=region.bottom-region.top;
                    if (width!=capture.width || height!=capture.height) {
                        D3D11_TEXTURE2D_DESC spec{};spec.Width=width;spec.Height=height;spec.MipLevels=1;spec.ArraySize=1;
                        spec.Format=DXGI_FORMAT_B8G8R8A8_UNORM;spec.SampleDesc.Count=1;
                        spec.Usage=D3D11_USAGE_STAGING;spec.CPUAccessFlags=D3D11_CPU_ACCESS_READ;
                        sampled=capture.device->CreateTexture2D(&spec,nullptr,capture.staging.ReleaseAndGetAddressOf());
                        if (SUCCEEDED(sampled)) { capture.width=width; capture.height=height; }
                    }
                    ComPtr<ID3D11Texture2D> surface;
                    if (SUCCEEDED(sampled)) sampled=resource.As(&surface);
                    if (SUCCEEDED(sampled) && targetVisible(target,pid,title)) {
                        const UINT left=region.left-capture.desc.DesktopCoordinates.left,top=region.top-capture.desc.DesktopCoordinates.top;
                        const D3D11_BOX box{left,top,0,left+width,top+height,1};
                        capture.context->CopySubresourceRegion(capture.staging.Get(),0,0,0,0,surface.Get(),0,&box);
                        D3D11_MAPPED_SUBRESOURCE map{};
                        sampled=capture.context->Map(capture.staging.Get(),0,D3D11_MAP_READ,0,&map);
                        if (SUCCEEDED(sampled)) {
                            if (targetVisible(target,pid,title) && GetWindowRect(target,&current) && EqualRect(&window,&current)) {
                                for (UINT y=0;y<height && !id;y++) {
                                    const BYTE* row=static_cast<const BYTE*>(map.pData)+y*map.RowPitch;
                                    for (int x=0;x+int(std::ceil(7*stride))<int(width);x++) {
                                        id=decode(row,x,stride,result);
                                        if (id) {exact={region.left+x,region.top+LONG(y)};break;}
                                    }
                                }
                            }
                            capture.context->Unmap(capture.staging.Get(),0);
                        }
                    }
                }
            }
        }
        hr=capture.duplication->ReleaseFrame();
        if (const auto reason=lossReason(hr)) { restart(reason); continue; }
        check(hr,"ReleaseFrame");
        if (const auto reason=lossReason(sampled)) { restart(reason); continue; }
        check(sampled,"Read battlefield marker");
        if (frame.LastPresentTime.QuadPart) {
            const double at=clock.at(frame.LastPresentTime);
            if (id<lastId || at<lastVerifiedAt) id=0;
            if (id) {
                if (recovering) std::printf("capture-restored %.4f %d\n",std::max(at,recoveryAt),id);
                recovering=false;
                markerLost=false;
                lastVerifiedAt=at;
                calibratedWindow=window;
                calibratedPoint=exact;
                calibratedStride=stride;
                guess=exact;
            }
            if (id && (lastId!=id || frame.AccumulatedFrames>1 || !wasVisible))
                std::printf("frame %.4f %d %u\n",at,id,frame.AccumulatedFrames);
            if (!id && wasVisible && !recovering) loseMarker(at);
            const int diagnostic=int(result)*32+int(targetForeground)*16+int(minimized)*8+int(moved)*4+int(dpiChanged)*2+int(wideScan);
            if (diagnosticCount<512 && (diagnostic!=lastDiagnostic || (!id && at-lastDiagnosticAt>=2000))) {
                std::printf("probe %.4f %s %d %d %d %d %d %u\n",at,resultName(result),int(targetForeground),int(minimized),
                    int(moved),int(dpiChanged),int(wideScan),frame.AccumulatedFrames);
                lastDiagnostic=diagnostic;lastDiagnosticAt=at;diagnosticCount++;
            }
            wasVisible=id!=0;
            if (id && id!=lastId) { lastId=id; distinctFrames++; }
            std::fflush(stdout);
        }
    }
    std::puts("done");
}
