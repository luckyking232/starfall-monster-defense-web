// Local battle replays using the original buttons and Lua. No instrumentation enters a player build.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build } from 'vite';
import { rolldown } from 'rolldown';
import { buildStageAssets } from './build-stage-assets.ts';

const app = fileURLToPath(new URL('../', import.meta.url));
const root = path.resolve(process.env.STARFALL_BENCH_SOURCE ?? app);
const evidence = path.resolve(process.argv[2] ?? 'test-results/stage18-replay');
const variants = (process.argv[3] ?? 'canvas,webgl').split(',');
const stressClip = process.env.STARFALL_BENCH_STRESS_CLIP?.split(',').map(Number);
const freezeWorld = process.env.STARFALL_BENCH_WORLD_FIXTURE === '1';
const gpuTiming = process.env.STARFALL_BENCH_GPU_TIMING === '1';
const renderPhases = process.env.STARFALL_BENCH_RENDER_PHASES === '1';
if (freezeWorld && !stressClip) throw new Error('World fixtures require a bounded stress clip');
const clockMode = process.env.STARFALL_BENCH_CLOCK ?? 'fixed';
const speed = Number(process.env.STARFALL_BENCH_SPEED ?? 1);
const replaySeed = 70441022;
const requireAudio = process.env.STARFALL_BENCH_REQUIRE_AUDIO === '1';
if (stressClip && (stressClip.length !== 2 || stressClip.some(frame => !Number.isSafeInteger(frame) || frame <= 0) ||
    stressClip[1] <= stressClip[0] || clockMode !== 'fixed')) {
  throw new Error('STARFALL_BENCH_STRESS_CLIP requires a first,last fixed-frame range with 0 < first < last');
}
if (!['fixed', 'real'].includes(clockMode) || ![1, 2].includes(speed) || (speed === 2 && clockMode !== 'real')) {
  throw new Error('Use STARFALL_BENCH_CLOCK=fixed|real and STARFALL_BENCH_SPEED=1|2 (2× requires real mode)');
}
const endFrame = stressClip?.[1] ?? Number(process.argv[4] ?? 1550);
const captureFrames = stressClip ? Array.from({length:endFrame - stressClip[0] + 1}, (_, index) => stressClip[0] + index)
  : process.argv[5]?.split(',').map(Number) ?? [];
const targetStageId = stressClip ? 78000021 : 78000018;
const gameSpeed = stressClip ? 2 : speed;
const fixedTickMs = 1000 / (30 * gameSpeed);
const runId = new Date().toISOString().replace(/[:.]/g, '-');
fs.mkdirSync(evidence, { recursive: true });
const dist = fs.mkdtempSync(path.join(evidence, 'site-'));

function replace(code, before, after) {
  const found = typeof before === 'string' ? code.includes(before) : before.test(code);
  if (!found) throw new Error(`Missing replay marker ${before}`);
  return code.replace(before, after);
}

function instrumentOverlap(source) {
  source = source.replaceAll('\r\n', '\n');
  source = replace(source, '  let pendingWorld: RuleState | undefined;', `  let pendingWorld: RuleState | undefined;
  const probeOverlap = new URLSearchParams(location.search).has('probeOverlap');`);
  source = replace(source, /(const more = )?await client\.tick\(([^;]+)\);/, (_match, binding = '', args) =>
    `const completion = client.tick(${args});
        if (probeOverlap) paintPendingWorld();
        ${binding}await completion;`);
  source = replace(source,
    /    if \(worldFrame \|\| (!pendingWorld|\(!pendingWorld && !continuePose\)) \|\| !running \|\| stopped \|\| document.hidden \|\| modalOpen\) return;\n    worldFrame = requestAnimationFrame\(\(\) => \{/,
    (_match, pendingGuard) => `    if (probeOverlap || worldFrame || ${pendingGuard} || !running || stopped || document.hidden || modalOpen) return;
    worldFrame = requestAnimationFrame(paintPendingWorld);
  }
  function paintPendingWorld(): void {`);
  return replace(source, /    \}\);\n  \}\n  function (redrawWorld|stopWorldFrame)\(\): void \{/,
    '  }\n  function $1(): void {');
}

await build({ configFile:false, root, publicDir:false, base:'./',
  define: {
    __STARFALL_ASSET_DIRECTORY__: JSON.stringify('assets/'),
    __STARFALL_STAGE_ASSETS__: JSON.stringify(await buildStageAssets(root)),
  },
  build: { outDir:dist, target:'es2022', emptyOutDir:false },
  plugins: [{ name:'stage18-draw-probe', enforce:'pre', transform(source,id) {
    if (renderPhases && id.replaceAll('\\', '/').endsWith('/src/presentation/native-world.ts')) {
      source = replace(source,/private draw\(state: RuleState(?:, authoritativeState = state)?\): void \{/,
        '$& const phaseStart=performance.now();');
      source = replace(source,'const layers = effects.layers(models, state.fixedFrame / 30);',
        'const sampled=performance.now(); $& const sorted=performance.now();');
      return replace(source,/\n  }\r?\n\r?\n  reset\(\): void \{/,
        '\n    window.battleRenderPhases?.push({frame:state.fixedFrame, sprites:commands.length, effects:layers.length, spriteSampleMs:sampled-phaseStart, effectSampleSortMs:sorted-sampled, submitMs:performance.now()-sorted});$&');
    }
    if (id.replaceAll('\\', '/').endsWith('/src/main.ts')) {
      if (variants.some(variant => variant.endsWith('-overlap'))) source = instrumentOverlap(source);
      if (source.includes('world?.render(state, markerId)')) {
        return replace(source,'world?.render(state, markerId)','window.perfDraw(() => world?.render(state, markerId), state)');
      }
      return source.includes('world?.render(state)')
        ? replace(source, 'world?.render(state)', 'window.perfDraw(() => world?.render(state), state)')
        : replace(source, 'world?.render(event.state)', 'window.perfDraw(() => world?.render(event.state), event.state)');
    }
    if (id.replaceAll('\\', '/').endsWith('/src/ui/original-window.ts')) {
      return replace(source, /for \(const op of message\.ops\) this\.apply\(op(?:, message\.battleEpoch)?\);/,
        'const started = performance.now(); $& window.perfOps(message.ops, performance.now() - started);');
    }
    if (id.replaceAll('\\', '/').endsWith('/src/presentation/game-audio.ts')) {
      return replace(source, 'else source.start(when, layer.sourceOffsetSeconds ?? 0);',
        `else source.start(when, layer.sourceOffsetSeconds ?? 0);
      window.perfAudioStart?.({id:voice.id, kind:voice.kind, frame:voice.oneShot?.frame,
        asset:new URL(layer.url).pathname, atMs:performance.now(), when, contextTime:context.currentTime,
        offset:layer.sourceOffsetSeconds ?? 0, loop:source.loop, rate:source.playbackRate.value, samples:buffer.length});`);
    }
  } }],
});

const bundle = await rolldown({input:path.join(root,'runtime/ui/host-worker.ts'), platform:'browser',
  plugins:[{name:'stage18-rule-probe', transform(source,id) {
    const filename = id.replaceAll('\\', '/');
    if (filename.endsWith('/runtime/ui/host.ts')) {
      if (source.includes('function publishWorld(raw: string)')) {
        source = replace(source,'const io = options.io ?? defaultIo(options.runtimeBase);',
          `const io = options.io ?? { ...defaultIo(options.runtimeBase), randomSeed: () => ${replaySeed} };`);
        source = replace(source,"lua.global.set('__HostCall', hostCall);",
          "$& self.__perfLua = {}; lua.global.set('__PerfNow', key => { self.__perfLua[key] = performance.now(); });");
        source = replace(source,'publishWorld(tickBattle(signal.ms));',
          'self.__perfLua = {start:performance.now()}; publishWorld(tickBattle(signal.ms));');
        source = source.replaceAll(/\bconst raw = tickSlice!\(/g,'self.__perfLua = {start:performance.now()}; const raw = tickSlice!(');
        source = replace(source,"const state = raw === '' ? null : decodeBattleSnapshot(raw);",
          "const data = self.__perfLua; data.luaEnd=performance.now(); data.rawBytes=raw.length; $& data.parseEnd=performance.now(); if (state) state.samplePerf=data;");
        return replace(source,'options.postMessage(message);','options.postMessage({...message, perfSent:performance.timeOrigin+performance.now()});');
      }
      const decode = source.includes('decodeBattleSnapshot(tickBattle(signal.ms))') ? 'decodeBattleSnapshot' : 'JSON.parse';
      for (const [before,after] of [
        ['const io = options.io ?? defaultIo(options.runtimeBase);',
          `const io = options.io ?? { ...defaultIo(options.runtimeBase), randomSeed: () => ${replaySeed} };`],
        ["lua.global.set('__HostCall', hostCall);", "lua.global.set('__HostCall', hostCall);\n lua.global.set('__PerfNow', key => { self.__perfLua[key] = performance.now(); });"],
        [`const state = ${decode}(tickBattle(signal.ms));`, `const data = self.__perfLua = {start:performance.now()}; const raw = tickBattle(signal.ms); data.luaEnd=performance.now(); const state = ${decode}(raw); data.parseEnd=performance.now(); data.rawBytes=raw.length; if (state) state.samplePerf=data;`],
        ['options.postMessage(message);', 'options.postMessage({...message, perfSent: performance.timeOrigin + performance.now()});'],
      ]) source = replace(source,before,after);
      if (/\btickSlice!\s*\(/.test(source)) {
        source = replace(source,
          /\bconst\s+raw\s*=\s*tickSlice!\s*\([^;]+?\)\s*;/,
          'const data = self.__perfLua = {start:performance.now()}; $& data.luaEnd=performance.now(); data.rawBytes=raw.length;');
        source = replace(source, /const\s+state\s*=\s*moreSteps\s*\?\s*null\s*:\s*decodeBattleSnapshot\(\s*raw\s*\)\s*;/,
          '$& data.parseEnd=performance.now(); if (state) state.samplePerf=data;');
      }
      return source;
    }
    if (filename.endsWith('/runtime/ui/battle.ts')) {
      source = source.replaceAll('\r\n', '\n');
      const encode = source.includes('__JsonEncode({control.curFixedFrame') ? 'control' : 'fixedFrame=control';
      for (const [before,after] of [
        ['function __WebBattleTick(milliseconds)\n', 'function __WebBattleTick(milliseconds)\n  __PerfNow("luaStart")\n'],
        ['  if fixed and not MiniGameBattleControl.isPause then\n', '  __PerfNow("beforeFixed")\n  if fixed and not MiniGameBattleControl.isPause then\n'],
        ['    if display and not MiniGameBattleControl.isPause then display() end', '    __PerfNow("afterFixed")\n    if display and not MiniGameBattleControl.isPause then display() end'],
        [`  return __JsonEncode({${encode}.curFixedFrame or 0`, `  __PerfNow("beforeEncode")\n  return __JsonEncode({${encode}.curFixedFrame or 0`],
      ]) source = replace(source,before,after);
      return source;
    }
  }}],
});
const { output } = await bundle.generate({format:'iife'});
const worker = output.find(item => item.type === 'chunk').code;
await bundle.close();
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const workerPath = path.join(dist, 'assets/ui-host-worker.js');
fs.writeFileSync(workerPath, worker);
const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
const manifests = [
  'runtime/manifest.json', 'runtime/ui/manifest.json', 'effects/manifest.json', 'native/manifest.json',
  'fgui/ActivityDungeon1017.json', 'fgui/ActivityDungeon1017Battle.json', 'fgui/CommonResource.json', 'fgui/Loading.json',
];
const runtimeSources = fs.readdirSync(path.join(root, 'runtime/ui')).filter(name => /^(battle|host)(-.*)?\.ts$/.test(name));
const provenance = {
  commit: git('rev-parse', 'HEAD'),
  tree: git('rev-parse', 'HEAD^{tree}'),
  worktree: git('status', '--porcelain'),
  source: root,
  dist,
  replaySeed,
  targetStageId,
  fixedTickMs: clockMode === 'fixed' ? fixedTickMs : undefined,
  stressClip,
  workerSha256: sha256(fs.readFileSync(workerPath)),
  runtimeSourceSha256: Object.fromEntries(runtimeSources.map(name => [name, sha256(fs.readFileSync(path.join(root, 'runtime/ui', name)))])),
  inputManifests: Object.fromEntries(manifests.map(name => [name, sha256(fs.readFileSync(path.join(root, 'public/assets', name)))])),
};
fs.writeFileSync(path.join(evidence,`${runId}-provenance.json`),JSON.stringify(provenance,null,2));

const mime = {
  '.html':'text/html', '.js':'text/javascript', '.css':'text/css', '.json':'application/json',
  '.wasm':'application/wasm','.png':'image/png','.webp':'image/webp',
  '.mp3':'audio/mpeg','.ogg':'audio/ogg','.flac':'audio/flac','.wav':'audio/wav',
  '.woff2':'font/woff2','.lua':'text/plain',
};
const server = http.createServer((req, res) => {
  const name = new URL(req.url, 'http://localhost').pathname;
  const relative = name === '/' ? 'index.html' : decodeURIComponent(name).slice(1);
  if (relative.split(/[\\/]/).includes('..')) { res.writeHead(400).end(); return; }
  const compiled = path.join(dist, relative);
  const file = fs.existsSync(compiled) ? compiled : path.join(root, 'public', relative);
  const contentType = mime[path.extname(file)] ?? 'application/octet-stream';
  if (fs.existsSync(file) && fs.statSync(file).isFile()) {
    res.writeHead(200, {'content-type':contentType});
    fs.createReadStream(file).pipe(res);
  } else {
    res.writeHead(404); res.end();
  }
});

async function run(browser, origin, variant) {
  const baseVariant = variant.replace(/-overlap$/, '');
  const renderer = ['webgl2','webgl-legacy','webgl2-compact'].includes(baseVariant) ? 'webgl' : baseVariant;
  const overlap = variant !== baseVariant;
  const label = clockMode === 'fixed' ? `${runId}-${variant}` : `${runId}-${speed}x-${variant}`;
  const context = await browser.newContext({viewport:{width:1334,height:750}});
  const page = await context.newPage();
  const errors = [];
  const audioWarnings = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text());
    if (message.type() === 'warning' && message.text().includes('战斗声音播放失败')) audioWarnings.push(message.text());
  });
  await page.exposeFunction('persistReplayCapture', (frame, url) => {
    const filename = `${label}-frame-${frame}.png`;
    fs.writeFileSync(path.join(evidence, filename), Buffer.from(url.split(',')[1], 'base64'));
    return filename;
  });
  await page.addInitScript(({captureFrames, clockMode, targetStageId, fixedTickMs, stressClip, freezeWorld, gpuTiming, renderPhases}) => {
    const schema = 'starfall.monster-defense.progress/1';
    for (let stageId=78000001; !stressClip && stageId<targetStageId; stageId++) {
      const value = JSON.stringify({schema, stageId, settlement:'confirmed_natural_win'});
      localStorage.setItem(`${schema}/${stageId}`, value);
      localStorage.setItem(`starfall.web-test:${schema}/${stageId}`, value);
    }
    const perf = window.gamePerf = {ticks:[], errors:[], cards:[], graphics:[], rAF:[], longTasks:[],
      captures:{}, captureWrites:[], audioCues:[], audioStarts:[], chooser:null, battle:false};
    window.perfAudioStart = start => {
      if (perf.stage === targetStageId) perf.audioStarts.push(start);
    };
    new PerformanceObserver(list => {
      if (perf.battle) for (const item of list.getEntries()) perf.longTasks.push([perf.frame,item.duration]);
    }).observe({type:'longtask'});
    const frameRecords = new WeakMap();
    let lastDraw = 0;
    let countDraw2d=0, countFullCanvas=0, countGl=0, countFgui=0, oldRaf=0;
    const originalCanvas = HTMLCanvasElement.prototype.getContext;
    const names = new WeakMap();
    let timer;
    if (gpuTiming) perf.gpuTimes = [];
    if (renderPhases) window.battleRenderPhases = perf.renderPhases = [];
    HTMLCanvasElement.prototype.getContext = function (type, ...args) {
      const c = originalCanvas.call(this, type, ...args);
      if (c && !names.has(c)) {
        const label = this.getAttribute('aria-label') ?? 'unlabeled';
        names.set(c, type === '2d' ? label : this.id ? 'fgui' : 'mesh');
        if (type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl') {
          const ext = c.getExtension('WEBGL_debug_renderer_info');
          perf.graphics.push({type, width:this.width, height:this.height, renderer:ext ? c.getParameter(ext.UNMASKED_RENDERER_WEBGL) : c.getParameter(c.RENDERER)});
          if (gpuTiming && label === '战场画面') {
            const modern = type === 'webgl2';
            const q = c.getExtension(modern ? 'EXT_disjoint_timer_query_webgl2' : 'EXT_disjoint_timer_query');
            if (q) timer = {context:c,ext:q,modern,pending:[]};
            perf.gpuTimerSupported = !!q;
          }
          const instanced = c.getExtension('ANGLE_instanced_arrays');
          if (instanced && !names.has(instanced)) {
            names.set(instanced,'instancing');
            for (const method of ['drawElementsInstancedANGLE','drawArraysInstancedANGLE']) {
              const original = instanced[method].bind(instanced);
              instanced[method] = (...arguments_) => { countGl++; return original(...arguments_); };
            }
          }
        }
      }
      return c;
    };
    const drawImage = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function(...args) {
      if (names.get(this) === '战场画面') {
        countDraw2d++;
        if (args[0] instanceof HTMLCanvasElement) countFullCanvas++;
      }
      return drawImage.apply(this,args);
    };
    for (const proto of [WebGLRenderingContext.prototype, WebGL2RenderingContext.prototype]) {
      for (const key of ['drawArrays','drawElements','drawArraysInstanced','drawElementsInstanced']) {
        const original=proto[key];
        if (typeof original !== 'function') continue;
        proto[key]=function(...args) {
          countGl++;
          return original.apply(this,args);
        };
      }
    }
    let rec;
    window.perfDraw=(draw,state) => {
      let query;
      if (timer) {
        const {context:gl,ext,modern,pending} = timer;
        const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT);
        while (pending.length) {
          const [frame,q] = pending[0];
          const available = modern ? gl.getQueryParameter(q,gl.QUERY_RESULT_AVAILABLE) : ext.getQueryObjectEXT(q,ext.QUERY_RESULT_AVAILABLE_EXT);
          if (!disjoint && !available) break;
          if (disjoint) perf.gpuDisjoint = (perf.gpuDisjoint ?? 0) + 1;
          else {
            const ns = modern ? gl.getQueryParameter(q,gl.QUERY_RESULT) : ext.getQueryObjectEXT(q,ext.QUERY_RESULT_EXT);
            perf.gpuTimes.push({frame,milliseconds:ns/1e6});
          }
          if (modern) gl.deleteQuery(q); else ext.deleteQueryEXT(q);
          pending.shift();
        }
        if (!disjoint && !gl.isContextLost() && pending.length<4 && state.fixedFrame%4===0) {
          query=modern ? gl.createQuery() : ext.createQueryEXT();
          if (query) {
            if (modern) gl.beginQuery(ext.TIME_ELAPSED_EXT,query); else ext.beginQueryEXT(ext.TIME_ELAPSED_EXT,query);
          }
        }
      }
      const t=performance.now(), prevGl=countGl, prev2d=countDraw2d, prevCopies=countFullCanvas;
      let drew;
      try { drew = draw(); }
      finally {
        if (query) {
          if (timer.modern) timer.context.endQuery(timer.ext.TIME_ELAPSED_EXT); else timer.ext.endQueryEXT(timer.ext.TIME_ELAPSED_EXT);
          timer.pending.push([state.fixedFrame,query]);
        }
      }
      const record = frameRecords.get(state);
      if (!record) return drew;
      record.drawMs=performance.now()-t;
      record.drawDelta=lastDraw ? t-lastDraw : null;
      record.drawStarted=t;
      lastDraw=t;
      record.worldGl=countGl-prevGl;
      record.world2d=countDraw2d-prev2d;
      record.fullCopies=countFullCanvas-prevCopies;
      if (!state.paused && captureFrames.includes(state.fixedFrame) && !Object.hasOwn(perf.captures,state.fixedFrame)) {
        const canvas = document.querySelector('canvas[aria-label="战场画面"]');
        perf.captures[state.fixedFrame] = null;
        perf.captureWrites.push(window.persistReplayCapture(state.fixedFrame, canvas.toDataURL('image/png'))
          .then(filename => { perf.captures[state.fixedFrame] = filename; }));
      }
      return drew;
    };
    window.perfOps=(ops,ms)=> {
      if (rec) { rec.opsMs=(rec.opsMs??0)+ms; }
    };
    function raf(t) {
      if(perf.battle && oldRaf) {
        perf.rAF.push([perf.frame,t-oldRaf,countGl-countFgui]);
      }
      countFgui=countGl;
      oldRaf=t;
      requestAnimationFrame(raf);
    }
    requestAnimationFrame(raf);
    const NativeWorker=window.Worker;
    const fixture = freezeWorld ? {messages:[],inputs:[]} : null;
    if (fixture) perf.fixture = fixture;
    window.Worker=class extends NativeWorker {
      constructor(url, options) {
        super(url, options);
        const observe = ({data:d})=> {
          const received=performance.timeOrigin+performance.now();
          if (fixture) {
            const frame = d.event?.state?.fixedFrame ?? d.event?.frame ?? perf.frame ?? 0;
            if (frame >= stressClip[0] && frame <= stressClip[1] && (d.type === 'event' || d.type === 'ops')) {
              fixture.messages.push({frame,requestId:d.requestId,event:d.event,ops:d.ops});
            }
          }
          if (d.type==='error') perf.errors.push(d.message);
          if (d.type==='open' && d.window==='Activity17MiniGameChoice2Window') {
            perf.chooser=d.tree.children.find(node=>node.name==='Main')?.children.find(node=>node.name==='TipsList')?.id;
          }
          if (d.type==='open' && d.window==='MiniGameSkillChoiceWindow') {
            perf.cards=[];
            perf.list=d.tree.children.find(node=>node.name==='Main')?.children.find(node=>node.name==='TipsList')?.id;
          }
          if (d.type==='close' && d.window==='MiniGameSkillChoiceWindow') { perf.cards=[]; perf.list=null; }
          if (d.type==='ops') for(const op of d.ops) {
            if(op.op==='scroll' && op.id===perf.chooser) perf.scroll=op.x;
            if(op.op==='list-clear' && op.id===perf.list) perf.cards=[];
            if(op.op==='list-add' && op.id===perf.list) perf.cards.push({id:op.item.id,revealed:false});
            if(op.op==='transition-play' && op.name==='up') {
              const card=perf.cards.find(entry=>entry.id===op.id);
              if(card) card.revealed=true;
            }
          }
          if (d.type==='event' && d.event.name==='start-battle') {
            perf.stage=d.event.stageId;
            perf.stress=d.event.stress===true;
          }
          if (d.type==='event' && d.event.name==='audio-play' && perf.stage===targetStageId) {
            perf.audioCues.push({ event:d.event, receivedAtMs:performance.now() });
          }
          if (d.type==='event' && d.event.name==='world' && d.event.state.stageId===targetStageId && rec) {
            perf.battle=true;
            const state=d.event.state;
            frameRecords.set(state, rec);
            perf.frame=state.fixedFrame;
            perf.paused=state.paused;
            perf.speedIndex=state.speedIndex;
            const players = state.units.filter(unit=>unit.cardId>=78000101 && unit.cardId<=78000105);
            if (captureFrames.includes(state.fixedFrame)) {
              const {samplePerf, ...world} = state;
              rec.state = JSON.stringify(world);
            }
            Object.assign(rec,{
              frame:state.fixedFrame, paused:state.paused, speed:state.speedIndex,
              enemies:state.units.filter(unit=>unit.model && unit.camp!==players[0]?.camp).length,
              kills:state.killEnemyCount, wave:state.curMonsterWave, level:state.curLevel,
              bullets:state.bullets.length, effects:state.effects.length,
              worldTransit:received-d.perfSent, lua:state.samplePerf,
            });
          }
          if(d.type==='ops' && rec && perf.battle){
            rec.ops=(rec.ops??0)+d.ops.length;
            rec.hurt=(rec.hurt??0)+d.ops.filter(op=>op.op==='child-add' && /HitNumberTips|HpNumberTips/i.test(`${op.item.name} ${op.item.refName}`)).length;
            if (!perf.childNames) perf.childNames=[];
            if(perf.childNames.length<70) perf.childNames.push(...d.ops.filter(op=>op.op==='child-add').map(op=>[op.item.name,op.item.refName,op.item.children.map(child=>child.name)]));
          }
          if(d.type==='settled' && rec?.requestId===d.requestId){
            rec.rtt=performance.now()-rec.started;
            if (Number.isFinite(rec.frame)) perf.ticks.push(rec);
            rec=null;
          }
        };
        this.addEventListener('message',observe);
        window.addEventListener('starfall:compact-world', ({detail}) => {
          perf.compactPackets = (perf.compactPackets ?? 0) + 1;
          observe({data:{type:'event',event:detail,requestId:rec?.requestId}});
        });
      }
      postMessage(message,...extra){
        if (fixture && message.type !== 'init' && message.signal?.kind !== 'tick' && (perf.frame ?? 0) <= stressClip[1]) {
          fixture.inputs.push({frame:perf.frame ?? 0,type:message.type,componentId:message.componentId,signal:message.signal});
        }
        if (message.type==='presentation' && message.signal.kind==='tick') {
          rec={requestId:message.requestId,started:performance.now(),realDelta:message.signal.ms};
          if (clockMode === 'fixed' && !message.signal.resume) message.signal.ms=fixedTickMs;
          rec.inputMs = message.signal.ms;
        }
        return super.postMessage(message,...extra);
      }
    };
  },{captureFrames, clockMode, targetStageId, fixedTickMs, stressClip, freezeWorld, gpuTiming, renderPhases});
  const controls = new URLSearchParams({battleProfile:'custom',world:renderer});
  if (baseVariant.startsWith('webgl2')) controls.set('worldApi','webgl2');
  if (baseVariant === 'webgl2-compact') controls.set('worldPacket','compact');
  if (baseVariant === 'webgl-legacy') controls.set('worldBatch','0');
  if (overlap) controls.set('probeOverlap','1');
  await page.goto(origin+'?'+controls);
  const click=async(x,y)=> {
    const canvas=page.locator('#app canvas:visible').last();
    await canvas.waitFor();
    const bounds=await canvas.boundingBox();
    await page.mouse.click(bounds.x+x/1334*bounds.width,bounds.y+y/750*bounds.height);
  };
  const recordFailure = async phase => {
    await page.screenshot({path:path.join(evidence,`${runId}-${variant}-${phase}-failed.png`)});
    const details = await page.evaluate(() => ({errors:window.gamePerf.errors, text:document.body.innerText,
      stage:window.gamePerf.stage, frame:window.gamePerf.frame, speed:window.gamePerf.speedIndex,
      screen:[innerWidth,innerHeight], canvas:[...document.querySelectorAll('canvas')].map(canvas=>canvas.getBoundingClientRect().toJSON())}));
    console.error({phase, pageErrors:errors, ...details});
  };
  await page.getByRole('region',{name:'魔物抵御战活动主页'}).waitFor({timeout:45000});
  let battlePkg, offers, offerCard;
  try {
    await page.locator('#startup').waitFor({state:'hidden',timeout:30000});
    if (stressClip) {
      await page.getByRole('button',{name:'网页设置', exact:true}).click();
      await page.getByRole('button',{name:'压测', exact:true}).click();
      await page.getByLabel('压测渲染方式',{exact:true}).selectOption(renderer);
      await page.getByRole('button',{name:'开始怪海压测', exact:true}).click();
    } else {
      await click(1147,679);
      await page.getByRole('region',{name:'选择关卡',exact:true}).waitFor({timeout:25000});
      await page.waitForFunction(()=>window.gamePerf.scroll===-3230);
      const choicePkg=await (await page.request.get(`${origin}assets/fgui/ActivityDungeon1017.json`)).json();
      battlePkg=await (await page.request.get(`${origin}assets/fgui/ActivityDungeon1017Battle.json`)).json();
      const list=choicePkg.components[choicePkg.componentIndex.MiniGameChoice2].children.find(node=>node.name==='TipsList');
      const map=choicePkg.components[list.defaultItem.slice(13)];
      const stage=map.children.find(node=>node.name==='Tips18Btn');
      const button=choicePkg.components[stage.src];
      offers=battlePkg.components[battlePkg.componentIndex.SkillChoice].children.find(node=>node.name==='TipsList');
      offerCard=battlePkg.components[offers.defaultItem.slice(13)];
      const scroll=Math.max(-(map.width-list.width),-3230);
      await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
      await click(list.x+scroll+stage.x+button.width/2,list.y+stage.y+button.height/2);
    }
  } catch (error) {
    await recordFailure('startup');
    throw error;
  }
  try {
    await page.getByRole('region',{name:'魔物抵御战战场',exact:true}).waitFor({timeout:35000});
  } catch (error) {
    await recordFailure('entry');
    throw error;
  }
  const picks=[];
  let pauseCheck;
  if (clockMode === 'real') {
    const top = battlePkg.components[battlePkg.componentIndex.BattleTop];
    const press = name => {
      const node = top.children.find(child => child.name === name);
      const component = battlePkg.components[node.src];
      return click(node.x + (node.width ?? component.width) / 2, node.y + (node.height ?? component.height) / 2);
    };
    await page.waitForFunction(() => window.gamePerf.frame >= 15 && !window.gamePerf.paused);
    if (speed === 2) await press('SpeedBtn');
    await page.waitForFunction(expected => window.gamePerf.frame >= 60 && !window.gamePerf.paused && window.gamePerf.speedIndex === expected, speed);
    await press('PauseBtn');
    await page.getByRole('region',{name:'战斗暂停',exact:true}).waitFor();
    await page.waitForFunction(() => window.gamePerf.paused);
    const before = await page.evaluate(() => window.gamePerf.frame);
    await page.waitForTimeout(240);
    const after = await page.evaluate(() => window.gamePerf.frame);
    if (before !== after) throw new Error(`Rules advanced while paused from ${before} to ${after}`);
    await click(667,375);
    await page.waitForFunction(({frame, expected}) => !window.gamePerf.paused && window.gamePerf.frame > frame &&
      window.gamePerf.speedIndex === expected, {frame:after, expected:speed});
    pauseCheck = {before, after, resumed:await page.evaluate(() => window.gamePerf.frame), speed};
  }
  console.log(variant,'entered stage',await page.evaluate(()=>window.gamePerf.stage));
  while (true) {
    await page.waitForFunction(limit=>window.gamePerf.frame>=limit || window.gamePerf.cards.length && window.gamePerf.cards.every(card=>card.revealed),endFrame,{timeout:100000,polling:100});
    const {frame,cards}=await page.evaluate(()=>({frame:window.gamePerf.frame,cards:window.gamePerf.cards}));
    if(frame>=endFrame) break;
    if (!offers) throw new Error('The stress run unexpectedly opened a skill choice');
    const width=cards.length*offerCard.width+(cards.length-1)*offers.columnGap;
    await click(offers.x+Math.floor((offers.width-width)/2)+offerCard.width/2,offers.y+offerCard.height/2);
    await click(667,654);
    picks.push(frame);
    await page.waitForFunction(()=>!window.gamePerf.cards.length || !window.gamePerf.cards.every(card=>card.revealed));
  }
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const data=await page.evaluate(async()=>{
    const {captureWrites, ...recorded} = window.gamePerf;
    await Promise.all(captureWrites);
    return {...recorded,userAgent:navigator.userAgent,dpr:window.devicePixelRatio,
      screen:[innerWidth,innerHeight],worldRenderer:document.querySelector('canvas[aria-label="战场画面"]').dataset.renderer ?? 'baseline',
      worldApi:document.querySelector('canvas[aria-label="战场画面"]').dataset.worldApi,
      effectBatching:document.querySelector('canvas[aria-label="战场画面"]').dataset.effectBatching};
  });
  data.picks=picks;
  data.clockMode=clockMode;
  data.requestedSpeed=gameSpeed;
  data.stressClip=stressClip;
  data.overlap=overlap;
  data.pauseCheck=pauseCheck;
  data.pageErrors=errors;
  data.audioWarnings=audioWarnings;
  if (data.fixture) {
    const filename = label + '-world.json.gz';
    const worlds = data.fixture.messages.filter(message => message.event?.name === 'world');
    const seen = new Set(worlds.map(message => message.event.state.fixedFrame));
    if (captureFrames.some(frame => !seen.has(frame))) throw new Error('Incomplete world fixture');
    const compressed = gzipSync(JSON.stringify({seed:replaySeed, range:stressClip, ...data.fixture}));
    fs.writeFileSync(path.join(evidence,filename),compressed,{flag:'wx'});
    data.fixture = {filename, worlds:worlds.length, sha256:createHash('sha256').update(compressed).digest('hex')};
  }
  fs.writeFileSync(path.join(evidence, `${label}.json`),JSON.stringify(data));
  console.log(variant, 'complete', {ticks:data.ticks.length, frame:data.frame,picks, errors:data.errors,pageErrors:errors,renderers:data.graphics});
  await context.close();
  const missingCaptures = captureFrames.filter(frame => !data.captures[frame]);
  const reachedRenderer = data.worldRenderer === renderer ||
    (renderer === 'canvas' && data.worldRenderer === 'baseline' && data.ticks.some(tick => tick.world2d > 0));
  const soundChecked = data.audioStarts.some(start => start.kind === 'sfx' && start.samples > 0) &&
    data.audioStarts.some(start => start.kind === 'bgm' && start.loop && start.samples > 0);
  if (errors.length || data.errors.length || data.frame < endFrame || !reachedRenderer ||
      (baseVariant.startsWith('webgl2') && data.worldApi !== 'webgl2') ||
      (baseVariant === 'webgl2-compact' && !data.compactPackets) ||
      (stressClip && (!data.stress || data.speedIndex !== gameSpeed)) ||
      (requireAudio && (!soundChecked || audioWarnings.length)) ||
      (clockMode === 'fixed' && missingCaptures.length)) {
    if (missingCaptures.length) console.error(variant, 'missing captures', missingCaptures);
    if (!soundChecked || audioWarnings.length) console.error(variant, 'audio evidence', {
      cues:data.audioCues.length, starts:data.audioStarts.length, warnings:audioWarnings,
    });
    throw new Error('Battle replay did not reach the requested frame and renderer without errors');
  }
  return data;
}

function compareFixedReplays(reference, candidate) {
  const byFrame = replay => {
    const frames = new Map();
    for (const tick of replay.ticks) if (!frames.has(tick.frame)) frames.set(tick.frame,tick);
    return frames;
  };
  const first = byFrame(reference), second = byFrame(candidate);
  const fields = ['paused', 'speed', 'enemies', 'kills', 'wave', 'level', 'bullets', 'effects', 'state'];
  for (let frame=1; frame<=endFrame; frame++) {
    if (!first.has(frame) || !second.has(frame)) throw new Error(`Stage 18 replay is missing displayed frame ${frame}`);
    for (const field of fields) {
      if (first.get(frame)[field] !== second.get(frame)[field]) {
        throw new Error(`Stage 18 backends first disagree at frame ${frame}, field ${field}`);
      }
    }
  }
  if (JSON.stringify(reference.picks) !== JSON.stringify(candidate.picks)) throw new Error('Stage 18 choice frames differ');
  const cues = replay => replay.audioCues.map(({ event }) => event)
    .filter(event => event.frame === undefined || event.frame <= endFrame);
  const originalCues = cues(reference), secondCues = cues(candidate);
  if (JSON.stringify(originalCues) !== JSON.stringify(secondCues)) {
    const mismatch = Array.from({length:Math.max(originalCues.length,secondCues.length)},(_,index)=>index)
      .find(index=>JSON.stringify(originalCues[index])!==JSON.stringify(secondCues[index]));
    throw new Error(`Stage 18 backends first disagree at audio cue ${mismatch}: ${JSON.stringify([originalCues[mismatch],secondCues[mismatch]])}`);
  }
  return { comparedFrames: endFrame, fields, audioCues: originalCues.length, picks: reference.picks, captureFrames };
}

(async()=> {
  if (process.env.STARFALL_BENCH_BUILD_ONLY === '1') return;
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin=`http://127.0.0.1:${server.address().port}/`;
  let browser;
  try {
    browser=await chromium.launch({channel:process.platform === 'win32' ? 'msedge' : undefined,
      executablePath:process.env.CHROME_PATH, headless:true, args:['--enable-unsafe-swiftshader']});
    console.log('Edge',browser.version(),'local server',origin);
    const cdp=await browser.newBrowserCDPSession();
    const system=await cdp.send('SystemInfo.getInfo');
    fs.writeFileSync(path.join(evidence,`${runId}-graphics.json`),JSON.stringify(system.gpu,null,2));
    const replays = [];
    for (const variant of variants) replays.push(await run(browser,origin,variant));
    if (clockMode === 'fixed' && replays.length > 1) {
      const comparisons = replays.slice(1).map((replay,index) => ({
        variant: variants[index + 1], ...compareFixedReplays(replays[0],replay),
      }));
      fs.writeFileSync(path.join(evidence,`${runId}-parity.json`),JSON.stringify({ reference: variants[0], comparisons },null,2));
    }
  } finally {
    await browser?.close();
    server.close();
  }
})().catch(error=>{ console.error(error); process.exitCode=1; });
