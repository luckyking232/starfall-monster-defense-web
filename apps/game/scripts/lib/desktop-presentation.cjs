// Local benchmark only. Sample a small tag on the same surface as the battlefield.
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const readline = require('node:readline');

const calibrationReasons = new Set(['target-not-foreground', 'target-minimized', 'roi-outside',
  'lead-sentinel-missing', 'tail-sentinel-missing', 'levels-invalid', 'checksum-invalid', 'tag-present']);
const foregroundFailures = {
  refused: 'The native foreground request was refused', 'not-found': 'The tagged benchmark window was not found',
  ambiguous: 'The tagged benchmark window was not unique', minimized: 'The tagged benchmark window was minimized',
};
const foregroundStatuses = new Set(['already-foreground', 'activated', ...Object.keys(foregroundFailures)]);
const recoverableCaptureReasons = new Set(['dxgi-access-lost', 'dxgi-device-lost', 'target-layout-change']);

function readPresentations(lines) {
  const frames = [], gaps = [], calibration = [];
  let previous = 0, outage = null, captureOutage = null, injectedFault = false;
  let foregroundRequest = null;
  for (const line of lines) {
    const [kind, time, id, accumulated] = line.split(' ');
    const at = Number(time);
    if (kind === 'capture-fault-injected' && Number.isFinite(at)) injectedFault = true;
    if (kind === 'capture-lost' && !captureOutage && Number.isFinite(at) && recoverableCaptureReasons.has(id)) {
      captureOutage = { at, until:null, reason:id };
      gaps.push(captureOutage);
    }
    if (kind === 'capture-restored' && captureOutage && Number.isFinite(at) && at >= captureOutage.at) {
      const recoveredId = Number(id);
      if (Number.isSafeInteger(recoveredId) && recoveredId > 0 && recoveredId >= previous && recoveredId < 0x100000) {
        captureOutage.until = at;
        captureOutage = null;
        if (outage) { outage.until = at; outage = null; }
      }
    }
    if (kind === 'focus' && foregroundStatuses.has(id) && Number.isFinite(Number(time))) {
      foregroundRequest ??= { at: Number(time), status: id };
    }
    if (kind === 'probe' && calibration.length < 512 && calibrationReasons.has(id)) {
      const [, , reason, foreground, minimized, moved, dpi, wide, accumulated] = line.split(' ');
      const at = Number(time), accumulatedFrames = Number(accumulated);
      if ([foreground, minimized, moved, dpi, wide].every(flag => flag === '0' || flag === '1') &&
          Number.isFinite(at) && Number.isInteger(accumulatedFrames) && accumulatedFrames >= 0) {
        calibration.push({ at, reason, targetForeground: foreground === '1', minimized: minimized === '1',
          moved: moved === '1', dpiChanged: dpi === '1', wideScan: wide === '1', accumulatedFrames });
      }
    }
    if (kind === 'lost' && !outage) {
      outage = {at:Number(time),until:null,reason:'marker-unavailable'};
      gaps.push(outage);
    }
    if (kind !== 'frame' || captureOutage) continue;
    if (!Number.isFinite(at) || !Number.isSafeInteger(Number(id)) || Number(id) < previous || Number(id) >= 0x100000 || Number(id) <= 0) continue;
    if (outage) {outage.until=Number(time);outage=null;}
    if (Number(accumulated) > 1 && Number(id) !== previous) gaps.push({ at:Number(time), reason:'desktop-coalesced' });
    if (Number(id) === previous) continue;
    previous = Number(id);
    frames.push({at:Number(time), submitId:previous});
  }
  return {
    kind:'dxgi-battlefield-marker', frames, gaps, calibration, foregroundRequest, injectedFault,
    unavailableReason: foregroundFailures[foregroundRequest?.status] ?? (!lines.includes('done') ? 'Desktop sampler did not complete' :
      captureOutage ? `Desktop capture did not recover before stop (${captureOutage.reason})` :
      !frames.length ? 'No calibrated battlefield marker was visible on the foreground output' : null),
  };
}

// Installed by the headed harness, never by the player. The marker lives in the battle
// canvas itself so an independent HUD/compositor refresh cannot change its sequence.
function installTag(token) {
  const canvas = document.querySelector('canvas[aria-label="战场画面"]');
  if (!canvas) throw new Error('Battlefield canvas unavailable');
  const originalTitle = document.title;
  document.title = token;
  // The original damage popups use a separate surface over the monster lanes.
  // Sample the narrow left margin above the lower HUD, clear of actors and popup glyphs.
  const size = 6, x = 2, y = Math.floor(canvas.height * 0.43);
  const transferred = canvas.dataset.renderOwner !== undefined;
  if (transferred) canvas.dataset.presentationMarker = '1';
  const gl = !transferred && canvas.dataset.renderer === 'webgl' ?
    (canvas.getContext('webgl') || canvas.getContext('webgl2')) : null;
  const ctx = transferred || gl ? null : canvas.getContext('2d');
  const draw = ({detail}) => {
    const id = detail.displaySampleId ?? detail.submitId;
    if (!(id > 0 && id < 0x100000)) return;
    if (gl) gl.enable(gl.SCISSOR_TEST);
    if (ctx) { ctx.save(); ctx.resetTransform(); ctx.globalCompositeOperation = 'source-over'; ctx.globalAlpha = 1; }
    function tile(index, r, g, b) {
      if (gl) {
        gl.scissor(x + size * index,canvas.height-y-size,size,size);
        gl.clearColor(r/255,g/255,b/255,1);
        gl.clear(gl.COLOR_BUFFER_BIT);
      } else {
        ctx.fillStyle = 'rgb(' + [r,g,b].join(',') + ')';
        ctx.fillRect(x + size * index,y,size,size);
      }
    }
    tile(0,244,32,161);
    let checksum = 0;
    for (let i=0; i<5; i++) {
      const nibble = (id >>> (i*4)) & 15, value = 8 + nibble*16;
      checksum ^= nibble;
      tile(1+i,value,value,value);
    }
    const check = 8 + 16*checksum;
    tile(6,check,check,check);
    tile(7,25,234,109);
    if (gl) { gl.disable(gl.SCISSOR_TEST); gl.clearColor(0,0,0,0); }
    if (ctx) ctx.restore();
  };
  const layouts = [];
  const layout = () => {
    if (layouts.length >= 64) return;
    const rect = canvas.getBoundingClientRect();
    const data = { screenX, screenY, outerWidth, outerHeight, innerWidth, innerHeight, scale: devicePixelRatio,
      canvas: [rect.x, rect.y, rect.width, rect.height, canvas.width, canvas.height], connected: canvas.isConnected };
    const serialized = JSON.stringify(data);
    if (layouts.at(-1)?.serialized !== serialized) {
      layouts.push({ at: performance.timeOrigin + performance.now(), serialized, ...data });
    }
  };
  const observer = new ResizeObserver(layout);
  observer.observe(canvas);
  window.addEventListener('resize', layout);
  layout();
  if (!transferred) window.addEventListener('starfall:world-submit',draw);
  window.__stopBattlePresentation = () => {
    layout();
    observer.disconnect();
    window.removeEventListener('resize', layout);
    window.removeEventListener('starfall:world-submit',draw);
    delete canvas.dataset.presentationMarker;
    document.title = originalTitle;
    return layouts.map(({ serialized, ...record }) => record);
  };
  const rect = canvas.getBoundingClientRect();
  const border = (outerWidth - innerWidth) / 2;
  const scale = devicePixelRatio;
  const tileWidth = size * rect.width / canvas.width, tileHeight = size * rect.height / canvas.height;
  const left = rect.x + x * rect.width / canvas.width, top = rect.y + y * rect.height / canvas.height;
  const cx = Math.max(0, Math.floor(left - 3)), cy = Math.max(0, Math.floor(top - 3));
  return {
    x:Math.round((screenX + border + rect.x + (x+size/2)*rect.width/canvas.width) * scale),
    y:Math.round((screenY + outerHeight-innerHeight-border + rect.y + (y+size/2)*rect.height/canvas.height) * scale),
    step:size*rect.width/canvas.width*scale,
    surface: { clip: { x: cx + scrollX, y: cy + scrollY,
      width: Math.min(innerWidth, Math.ceil(left + 8 * tileWidth + 3)) - cx,
      height: Math.min(innerHeight, Math.ceil(top + tileHeight + 3)) - cy, scale: 1 }, tileWidth },
  };
}

async function captureChromiumSurface(page, { clip, tileWidth }) {
  const kind = 'chromium-composited-surface-spot-check';
  if (clip.width <= 0 || clip.height <= 0) return { kind, submitId: null, reason: 'The tag region is outside the Chromium viewport' };
  const cdp = await page.context().newCDPSession(page);
  try {
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true, clip });
    const decoded = await page.evaluate(async ({ data, cssWidth, tileWidth }) => {
      const bytes = Uint8Array.from(atob(data), char => char.charCodeAt(0));
      const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(image, 0, 0);
      image.close();
      const { width, height } = canvas;
      const pixels = ctx.getImageData(0, 0, width, height).data;
      const stride = tileWidth * width / cssWidth;
      const color = (offset, r, g, b) => Math.abs(pixels[offset] - r) < 12 &&
        Math.abs(pixels[offset + 1] - g) < 12 && Math.abs(pixels[offset + 2] - b) < 12;
      for (let y = 0; y < height; y++) for (let x = 0; x + Math.ceil(7 * stride) < width; x++) {
        const tile = i => (y * width + x + Math.round(i * stride)) * 4;
        if (!color(tile(0), 244, 32, 161) || !color(tile(7), 25, 234, 109)) continue;
        let id = 0, checksum = 0, valid = true;
        for (let i = 0; i < 6; i++) {
          const pos = tile(1 + i);
          const nibble = Math.round((pixels[pos] - 8) / 16), value = 8 + 16 * nibble;
          if (nibble < 0 || nibble > 15 || !color(pos, value, value, value) || (i === 5 && nibble !== checksum)) {
            valid = false;
            break;
          }
          if (i < 5) { id |= nibble << (4 * i); checksum ^= nibble; }
        }
        if (valid && id) return id;
      }
      return null;
    }, { data, cssWidth: clip.width, tileWidth });
    return { kind, submitId: decoded, reason: decoded === null ? 'No valid marker in the captured Chromium region' : null };
  } finally { await cdp.detach(); }
}

async function checkSurfaceWithin(page, surface) {
  let timeout;
  try {
    return await Promise.race([captureChromiumSurface(page, surface), new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error('Chromium surface spot check timed out')), 1500);
    })]);
  } finally { clearTimeout(timeout); }
}

async function samplerBinary() {
  const source = path.join(__dirname,'battle-present.cpp');
  const digest = createHash('sha256').update(fs.readFileSync(source)).digest('hex').slice(0,16);
  const directory = path.join(os.tmpdir(),'starfall-battle-presentation',digest);
  const binary = path.join(directory,'battle-present.exe');
  if (!fs.existsSync(binary)) {
    fs.mkdirSync(directory,{recursive:true});
    const candidate = path.join(directory,randomUUID()+'.exe');
    await promisify(execFile)(process.env.CXX || 'g++',['-std=c++17','-O2','-static',source,
      '-o',candidate,'-ld3d11','-ldxgi','-ldxguid','-luser32'],{windowsHide:true});
    fs.renameSync(candidate,binary);
  }
  return binary;
}

async function startPresentationProbe({page, output}) {
  let child;
  try {
    if (process.platform !== 'win32') throw new Error('Windows Desktop Duplication is unavailable');
    const binary = await samplerBinary();
    const token = 'StarfallBench-'+randomUUID();
    const region = await page.evaluate(installTag,token);
    const faultAfter = Number(process.env.STARFALL_TEST_DXGI_ACCESS_LOST_AFTER ?? 0);
    if (!Number.isSafeInteger(faultAfter) || faultAfter < 0 || faultAfter > 65535) throw new Error('Invalid DXGI test fault marker count');
    child = spawn(binary,[token,String(region.x),String(region.y),String(region.step),...(faultAfter ? [String(faultAfter)] : [])],{windowsHide:true});
    const rows = [], errors = [];
    child.stderr.on('data', chunk => errors.push(String(chunk)));
    const setup = {};
    readline.createInterface({input:child.stdout}).on('line', line => {
      rows.push(line);
      if (!output) return;
      if (line.startsWith('focus ')) setup.foreground = line;
      else if (!setup.firstMarker && line.startsWith('frame ')) setup.firstMarker = line;
      else return;
      fs.writeFileSync(output('-present-setup.json'), JSON.stringify(setup));
    });
    child.stdin.on('error', () => {});
    const exited = new Promise(resolve => {
      child.once('error', error => { errors.push(error.message); resolve(); });
      child.once('close', resolve);
    });
    return { stop:async () => {
      child.stdin.end('stop\n');
      const timer = setTimeout(() => child.kill(),3000);
      try { await exited; } finally { clearTimeout(timer); }
      const result = readPresentations(rows);
      if (foregroundFailures[result.foregroundRequest?.status]) {
        result.chromiumSurface = await checkSurfaceWithin(page, region.surface).catch(error => ({
          kind: 'chromium-composited-surface-spot-check', submitId: null, reason: error.message,
        }));
      }
      const layouts = await page.evaluate(() => window.__stopBattlePresentation?.()).catch(()=>[]);
      result.layouts = layouts ?? [];
      if (errors.length) result.unavailableReason = errors.join('').trim();
      return result;
    }};
  } catch (error) {
    child?.kill();
    await page.evaluate(() => window.__stopBattlePresentation?.()).catch(()=>{});
    return {stop:async () => ({kind:'dxgi-battlefield-marker',frames:[],gaps:[],unavailableReason:error.message})};
  }
}

module.exports = {readPresentations,startPresentationProbe,samplerBinary};
