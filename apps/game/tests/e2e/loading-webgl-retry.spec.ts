import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import type { DirectDrawReceipt } from '../../runtime/ui/direct-battle-port';
import type { UiHostMessage } from '../../runtime/ui/protocol';
import { openChooser, originalClick } from './navigation';

const musicTrack = /\/assets\/(?:release-[a-f0-9]+\/)?audio\/02_B02-O\.(wav|flac)$/;
const originalMaterials = ['Sprites-Default', 'loading_black', 'loading_cube_edge', 'loading_word'];
const catalog = JSON.parse(readFileSync(new URL('../../public/assets/effects/mesh-effects.json', import.meta.url), 'utf8')) as {
  materials: Record<string, { name: string; shader: string }>;
  shaders: Record<string, { fragment: string }>;
};
const fragments = Object.fromEntries(originalMaterials.map(name => {
  const entry = Object.values(catalog.materials).find(material => material.name === name)!;
  return [name, catalog.shaders[entry.shader]!.fragment];
}));

interface Evidence {
  rejectedWebGL1Links: number;
  drawnWith: 'webgl' | 'webgl2' | null;
  drewOnNewCanvas: boolean;
  drawnMaterials: string[];
  declaredInverse: Record<string, string[]>;
  reflectedInverse: Record<string, string[]>;
  coloredPixels: number;
  battleFrame: number;
}

for (const api of ['webgl','webgl2'] as const) {
  test(`原过场兼容 ${api} 的无位置逆矩阵 uniform 并进入第一关`, async ({ page }) => {
  test.setTimeout(90000);
  let releaseMusic!: () => void;
  const music = new Promise<void>(resolve => { releaseMusic = resolve; });
  let musicRequests = 0;
  await page.route(musicTrack, async route => { musicRequests++; await music; await route.continue(); });
  await page.addInitScript(({ fragments, api: expectedApi }) => {
    const observed: Evidence = { rejectedWebGL1Links:0, drawnWith:null, drewOnNewCanvas:false, drawnMaterials:[],
      declaredInverse:{webgl:[], webgl2:[]}, reflectedInverse:{webgl:[], webgl2:[]}, coloredPixels:0, battleFrame:0 };
    Object.assign(window, { loadingWebglRetry: observed });
    const names = new Map(Object.entries(fragments).map(([name, source]) => [source, name]));
    const inverse = 'hlslcc_mtx4x4unity_WorldToObject';
    const first = `${inverse}[0]`;
    const declaration = /\buniform\s+(?:(?:lowp|mediump|highp)\s+)?vec4\s+hlslcc_mtx4x4unity_WorldToObject\s*\[\s*4\s*\]/;
    const failedCanvases = new WeakSet<HTMLCanvasElement | OffscreenCanvas>();
    const drawings = new WeakMap<HTMLCanvasElement | OffscreenCanvas, {api:'webgl'|'webgl2'; materials:Set<string>}>();
    for (const [name, gl] of [['webgl',WebGLRenderingContext.prototype],['webgl2',WebGL2RenderingContext.prototype]] as const) {
      const programs = new WeakMap<WebGLProgram, string>();
      const ghostIndex = new WeakMap<WebGLProgram, number>();
      const rejectLinks = new WeakSet<WebGLProgram>();
      const selected = new WeakMap<WebGLRenderingContext | WebGL2RenderingContext, string>();
      const link = gl.linkProgram;
      const parameter = gl.getProgramParameter;
      const activeUniform = gl.getActiveUniform;
      const uniformLocation = gl.getUniformLocation;
      const infoLog = gl.getProgramInfoLog;
      const useProgram = gl.useProgram;
      const drawArrays = gl.drawArrays;
      const drawElements = gl.drawElements;
      gl.linkProgram = function (program) {
        link.call(this,program);
        const shaders = this.getAttachedShaders(program) ?? [];
        const source = (kind: number) => {
          const shader = shaders.find(candidate => this.getShaderParameter(candidate,this.SHADER_TYPE) === kind);
          return shader ? this.getShaderSource(shader) ?? '' : '';
        };
        const material = names.get(source(this.FRAGMENT_SHADER));
        if (!material || !parameter.call(this,program,this.LINK_STATUS)) return;
        programs.set(program,material);
        if (expectedApi === 'webgl2' && name === 'webgl' && material === 'loading_word') {
          rejectLinks.add(program);
          failedCanvases.add(this.canvas);
        }
        // Affected drivers reflect the declaration itself, even without reads in the linked stages.
        if (!declaration.test(source(this.VERTEX_SHADER))) return;
        observed.declaredInverse[name]!.push(material);
        const count = Number(parameter.call(this,program,this.ACTIVE_UNIFORMS));
        let index = 0;
        while (index < count && activeUniform.call(this,program,index)?.name !== first) index++;
        ghostIndex.set(program,index);
      };
      gl.getProgramParameter = function (program, parameterName) {
        if (parameterName === this.LINK_STATUS && rejectLinks.has(program)) {
          observed.rejectedWebGL1Links++;
          return false;
        }
        const value = parameter.call(this,program,parameterName);
        return parameterName === this.ACTIVE_UNIFORMS && ghostIndex.get(program) === Number(value) ? Number(value) + 1 : value;
      };
      gl.getProgramInfoLog = function (program) {
        return rejectLinks.has(program) ? 'Injected WebGL1 link failure for loading_word' : infoLog.call(this,program);
      };
      gl.getActiveUniform = function (program,index) {
        if (ghostIndex.get(program) !== index) return activeUniform.call(this,program,index);
        observed.reflectedInverse[name]!.push(programs.get(program)!);
        return {name:first, size:4, type:this.FLOAT_VEC4};
      };
      gl.getUniformLocation = function (program,uniform) {
        return (uniform === first || uniform === inverse) && ghostIndex.has(program) ? null :
          uniformLocation.call(this,program,uniform);
      };
      gl.useProgram = function (program) {
        useProgram.call(this,program);
        const material = program && programs.get(program);
        if (material) selected.set(this,material);
        else selected.delete(this);
      };
      function recordDraw(context: WebGLRenderingContext | WebGL2RenderingContext): void {
        const material = selected.get(context);
        if (!material) return;
        const canvas = context.canvas;
        const entry = drawings.get(canvas) ?? {api:name,materials:new Set<string>()};
        entry.materials.add(material);
        drawings.set(canvas,entry);
      }
      gl.drawArrays = function (mode, offset, count) {
        drawArrays.call(this,mode,offset,count);
        if (count) recordDraw(this);
      };
      gl.drawElements = function (mode, count, type, offset) {
        drawElements.call(this,mode,count,type,offset);
        if (count) recordDraw(this);
      };
    }

    const drawImage = CanvasRenderingContext2D.prototype.drawImage;
    let sampled = 0;
    CanvasRenderingContext2D.prototype.drawImage = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
      Reflect.apply(drawImage, this, args);
      if (!this.canvas.classList.contains('loading-art') || !(args[0] instanceof HTMLCanvasElement)) return;
      const entry = drawings.get(args[0]);
      if (!entry) return;
      observed.drawnWith = entry.api;
      observed.drewOnNewCanvas = !failedCanvases.has(args[0]);
      observed.drawnMaterials = Array.from(entry.materials).sort();
      if (++sampled % 4 !== 0 || observed.coloredPixels > 100) return;
      const pixels = this.getImageData(0, 0, this.canvas.width, this.canvas.height).data;
      let colored = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i + 3]! > 15 && Math.max(pixels[i]!, pixels[i + 1]!, pixels[i + 2]!) > 12) colored++;
      }
      observed.coloredPixels = Math.max(observed.coloredPixels, colored);
    } as typeof drawImage;

    const recordFrame = (frame: number) => { observed.battleFrame = Math.max(observed.battleFrame, frame); };
    window.addEventListener('starfall:direct-drawn', event => recordFrame((event as CustomEvent<DirectDrawReceipt>).detail.frame));
    window.addEventListener('starfall:compact-world', event => recordFrame((event as CustomEvent<{ state: { fixedFrame: number } }>).detail.state.fixedFrame));
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        this.addEventListener('message', ({ data }: MessageEvent<UiHostMessage>) => {
          if (data.type === 'event' && data.event.name === 'world') recordFrame(data.event.state.fixedFrame);
        });
      }
    };
  }, { fragments, api });

  const evidence = () => page.evaluate(() => (window as unknown as { loadingWebglRetry: Evidence }).loadingWebglRetry);
  try {
    await page.goto('./');
    await openChooser(page);
    await expect.poll(() => musicRequests, { timeout: 12000 }).toBeGreaterThan(0);
    await originalClick(page, 145, 274);
    await expect(page.locator('.battle-wait')).toContainText('战斗音乐');
    await expect(page.locator('.loading-art')).toBeVisible({ timeout: 15000 });
    await expect.poll(async () => (await evidence()).coloredPixels, { timeout: 15000 }).toBeGreaterThan(100);
    await expect.poll(async () => (await evidence()).drawnMaterials).toEqual([...originalMaterials].sort());
    const beforeBattle = await evidence();
    if (api === 'webgl2') expect(beforeBattle.rejectedWebGL1Links).toBeGreaterThan(0);
    else expect(beforeBattle.rejectedWebGL1Links).toBe(0);
    expect(beforeBattle.drawnWith).toBe(api);
    expect(beforeBattle.drewOnNewCanvas).toBe(true);
    // A surviving declaration must pass the injected reflection fault on the actual drawing API.
    expect([...new Set(beforeBattle.reflectedInverse[api])].sort()).toEqual([...new Set(beforeBattle.declaredInverse[api])].sort());
    expect(beforeBattle.battleFrame).toBe(0);
  } finally { releaseMusic(); }

  await expect(page.getByRole('region', { name: '魔物抵御战战场' })).toBeVisible({ timeout: 30000 });
  await expect(page.locator('body')).toHaveAttribute('data-map', 'map1');
  await expect.poll(async () => (await evidence()).battleFrame, { timeout: 30000 }).toBeGreaterThanOrEqual(16);
  await expect(page.locator('.battle-wait')).toBeHidden();
  await test.info().attach(`${api}-loading-draw`, { contentType: 'application/json', body: JSON.stringify(await evidence()) });
  });
}
