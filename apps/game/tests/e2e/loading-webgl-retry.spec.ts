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
  drewOnNewCanvas: boolean;
  webgl2Materials: string[];
  coloredPixels: number;
  battleFrame: number;
}

test('原过场在 WebGL1 链接失败后用 WebGL2 绘制并进入第一关', async ({ page }) => {
  test.setTimeout(90000);
  let releaseMusic!: () => void;
  const music = new Promise<void>(resolve => { releaseMusic = resolve; });
  let musicRequests = 0;
  await page.route(musicTrack, async route => { musicRequests++; await music; await route.continue(); });
  await page.addInitScript(({ fragments }) => {
    const observed: Evidence = { rejectedWebGL1Links: 0, drewOnNewCanvas: false, webgl2Materials: [], coloredPixels: 0, battleFrame: 0 };
    Object.assign(window, { loadingWebglRetry: observed });
    const names = new Map(Object.entries(fragments).map(([name, source]) => [source, name]));
    function linkedMaterial(gl: WebGLRenderingContext | WebGL2RenderingContext, program: WebGLProgram): string | undefined {
      const fragment = gl.getAttachedShaders(program)?.find(shader => gl.getShaderParameter(shader, gl.SHADER_TYPE) === gl.FRAGMENT_SHADER);
      return fragment ? names.get(gl.getShaderSource(fragment) ?? '') : undefined;
    }

    const failedPrograms = new WeakSet<WebGLProgram>();
    const failedCanvases = new WeakSet<HTMLCanvasElement | OffscreenCanvas>();
    const webgl = WebGLRenderingContext.prototype;
    const linkWebgl = webgl.linkProgram;
    webgl.linkProgram = function (program) {
      linkWebgl.call(this, program);
      if (linkedMaterial(this, program) !== 'loading_word') return;
      failedPrograms.add(program);
      failedCanvases.add(this.canvas);
    };
    const programParameter = webgl.getProgramParameter;
    webgl.getProgramParameter = function (program, parameter) {
      if (parameter === this.LINK_STATUS && failedPrograms.has(program)) {
        observed.rejectedWebGL1Links++;
        return false;
      }
      return programParameter.call(this, program, parameter);
    };
    const infoLog = webgl.getProgramInfoLog;
    webgl.getProgramInfoLog = function (program) {
      return failedPrograms.has(program) ? 'Injected WebGL1 link failure for loading_word' : infoLog.call(this, program);
    };

    const linkedWebgl2 = new WeakMap<HTMLCanvasElement | OffscreenCanvas, Set<string>>();
    const webgl2 = WebGL2RenderingContext.prototype;
    const linkWebgl2 = webgl2.linkProgram;
    webgl2.linkProgram = function (program) {
      linkWebgl2.call(this, program);
      const name = linkedMaterial(this, program);
      if (!name || !this.getProgramParameter(program, this.LINK_STATUS)) return;
      const alreadyLinked = linkedWebgl2.get(this.canvas) ?? new Set<string>();
      alreadyLinked.add(name);
      linkedWebgl2.set(this.canvas, alreadyLinked);
    };

    const drawImage = CanvasRenderingContext2D.prototype.drawImage;
    let sampled = 0;
    CanvasRenderingContext2D.prototype.drawImage = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
      Reflect.apply(drawImage, this, args);
      if (!this.canvas.classList.contains('loading-art') || !(args[0] instanceof HTMLCanvasElement)) return;
      const materials = linkedWebgl2.get(args[0]);
      if (!materials?.has('loading_word')) return;
      observed.drewOnNewCanvas = !failedCanvases.has(args[0]);
      observed.webgl2Materials = Array.from(materials).sort();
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
  }, { fragments });

  const evidence = () => page.evaluate(() => (window as unknown as { loadingWebglRetry: Evidence }).loadingWebglRetry);
  try {
    await page.goto('./');
    await openChooser(page);
    await expect.poll(() => musicRequests, { timeout: 12000 }).toBeGreaterThan(0);
    await originalClick(page, 145, 274);
    await expect(page.locator('.battle-wait')).toContainText('战斗音乐');
    await expect(page.locator('.loading-art')).toBeVisible({ timeout: 15000 });
    await expect.poll(async () => (await evidence()).coloredPixels, { timeout: 15000 }).toBeGreaterThan(100);
    const beforeBattle = await evidence();
    expect(beforeBattle.rejectedWebGL1Links).toBeGreaterThan(0);
    expect(beforeBattle.drewOnNewCanvas).toBe(true);
    expect(beforeBattle.webgl2Materials).toEqual([...originalMaterials].sort());
    expect(beforeBattle.battleFrame).toBe(0);
  } finally { releaseMusic(); }

  await expect(page.getByRole('region', { name: '魔物抵御战战场' })).toBeVisible({ timeout: 30000 });
  await expect(page.locator('body')).toHaveAttribute('data-map', 'map1');
  await expect.poll(async () => (await evidence()).battleFrame, { timeout: 30000 }).toBeGreaterThanOrEqual(16);
  await expect(page.locator('.battle-wait')).toBeHidden();
  await test.info().attach('webgl2-loading-retry', { contentType: 'application/json', body: JSON.stringify(await evidence()) });
});
