import { expect, test } from '@playwright/test';
import { openChooser, originalClick } from './navigation';

interface OffscreenProbe {
  gl?: WebGLRenderingContext;
  extension?: WEBGL_lose_context;
  lost: number;
  restored: number;
}

declare global {
  var offscreenBattleProbe: OffscreenProbe;
  interface Window { offscreenBattleSubmissions: number[] }
}

function observeOffscreenContext(): void {
  const probe: OffscreenProbe = globalThis.offscreenBattleProbe = { lost: 0, restored: 0 };
  const getContext = OffscreenCanvas.prototype.getContext;
  OffscreenCanvas.prototype.getContext = function (this: OffscreenCanvas, id, options) {
    const context = getContext.call(this, id, options);
    if (id === 'webgl' && context && !probe.gl) {
      probe.gl = context as WebGLRenderingContext;
      this.addEventListener('webglcontextlost', () => probe.lost++);
      this.addEventListener('webglcontextrestored', () => probe.restored++);
    }
    return context;
  } as typeof getContext;
}

function lose(): void {
  const probe = globalThis.offscreenBattleProbe;
  const extension = probe.gl?.getExtension('WEBGL_lose_context');
  if (!extension) throw new Error('Could not lose the transferred battle context.');
  probe.extension = extension;
  extension.loseContext();
}

function restore(): void { globalThis.offscreenBattleProbe.extension!.restoreContext(); }

for (const owner of ['main', 'worker'] as const) {
  test(`${owner} presents and restores the transferred battle canvas`, async ({ page }) => {
    test.setTimeout(120000);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      window.offscreenBattleSubmissions = [];
      window.addEventListener('starfall:world-submit', event => {
        const { frame } = (event as CustomEvent<{ frame: number }>).detail;
        window.offscreenBattleSubmissions.push(frame);
      });
    });
    if (owner === 'main') await page.addInitScript(observeOffscreenContext);
    else await page.route(/offscreen-battle-worker.*\.js$/, async route => {
      const response = await route.fetch();
      await route.fulfill({ response, body: `(${observeOffscreenContext.toString()})();\n${await response.text()}` });
    });
    await page.goto(`./?world=webgl&renderOwner=${owner}&worldPacket=compact&ruleTelemetry=1`);
    await openChooser(page);
    await page.getByRole('button', { name: '网页设置' }).click();
    await page.getByRole('button', { name: '压测', exact: true }).click();
    await page.getByLabel('压测渲染方式').selectOption('webgl');
    await page.getByRole('button', { name: '开始怪海压测' }).click();
    const world = page.getByLabel('战场画面');
    await expect(world).toBeVisible({ timeout: 45000 });
    await expect(world).toHaveAttribute('data-render-owner', owner);
    await expect(world).toHaveAttribute('data-renderer', 'webgl');
    await expect(world).toHaveAttribute('data-world-transport', 'compact', { timeout: 20000 });
    await world.evaluate(canvas => (canvas as HTMLElement).dataset['presentationMarker'] = '1');
    const frame = () => page.evaluate(() => window.offscreenBattleSubmissions.at(-1) ?? 0);
    await expect.poll(frame, { timeout: 25000 }).toBeGreaterThan(5);

    const worker = page.workers().find(worker => /offscreen-battle-worker/.test(worker.url()));
    const evaluate = <T>(f: () => T) => owner === 'main' ? page.evaluate(f) : worker!.evaluate(f);
    await evaluate(lose);
    await expect.poll(() => evaluate(() => globalThis.offscreenBattleProbe.lost)).toBe(1);
    const before = await frame();
    await evaluate(restore);
    await expect.poll(() => evaluate(() => globalThis.offscreenBattleProbe.restored), { timeout: 20000 }).toBe(1);
    await expect.poll(frame, { timeout: 20000 }).toBeGreaterThan(before + 2);
    await expect(world).toHaveAttribute('data-render-owner', owner);
    await expect.poll(() => evaluate(() => {
      const { gl } = globalThis.offscreenBattleProbe;
      if (!gl || gl.isContextLost()) return [];
      const pixel = new Uint8Array(4);
      const y = gl.drawingBufferHeight - 1 - Math.floor(gl.drawingBufferHeight * 0.43);
      gl.readPixels(2, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      return [...pixel];
    }), { timeout: 15000 }).toEqual([244, 32, 161, 255]);
    expect(errors).toEqual([]);

    await originalClick(page, 79, 47);
    await expect(page.getByRole('region', { name: '确认退出战斗' })).toBeVisible({ timeout: 15000 });
    await originalClick(page, 977, 575);
    await expect(page.getByRole('region', { name: '选择关卡' })).toBeVisible({ timeout: 15000 });
  });
}
