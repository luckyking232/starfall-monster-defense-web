import {expect,test} from '@playwright/test';
import type {DirectDrawReceipt} from '../../runtime/ui/direct-battle-port';
import {openChooser,originalClick} from './navigation';

type GraphicsProbe = typeof globalThis & { economyGl?: WebGLRenderingContext | WebGL2RenderingContext };

function observeContext(): void {
  const getContext = OffscreenCanvas.prototype.getContext;
  OffscreenCanvas.prototype.getContext = function (this:OffscreenCanvas, contextId, options) {
    const context = getContext.call(this,contextId,options);
    if (context && (contextId === 'webgl' || contextId === 'webgl2')) {
      (globalThis as GraphicsProbe).economyGl = context as WebGLRenderingContext | WebGL2RenderingContext;
    }
    return context;
  } as typeof getContext;
}

test('省电选项只降低世界画布分辨率，退出设置后继续战斗',async ({page}) => {
  test.setTimeout(90000);
  await page.route(/offscreen-battle-worker.*\.js$/, async route => {
    const response = await route.fetch();
    await route.fulfill({response,body:`(${observeContext.toString()})();\n${await response.text()}`});
  });
  await page.addInitScript(() => {
    const observed = { frame:0 };
    Object.assign(window,{economyBattle:observed});
    window.addEventListener('starfall:direct-drawn',event => {
      observed.frame = (event as CustomEvent<DirectDrawReceipt>).detail.frame;
    });
  });
  const frame = () => page.evaluate(() => (window as Window & {economyBattle?:{frame:number}}).economyBattle!.frame);
  await page.goto('./');
  await page.getByRole('button',{name:'网页设置'}).click();
  await page.getByLabel('省电画质（降低战场分辨率）').check();
  await page.getByLabel('显示帧率').check();
  await page.getByRole('button',{name:'关闭',exact:true}).click();
  await openChooser(page);
  await originalClick(page,145,274);
  await expect(page.getByRole('region',{name:'魔物抵御战战场'})).toBeVisible({timeout:40000});
  const world = page.locator('canvas[aria-label="战场画面"]');
  await expect(world).toHaveAttribute('data-world-link','direct');
  const worker = page.workers().find(candidate => /offscreen-battle-worker/.test(candidate.url()));
  expect(worker).toBeDefined();
  const resolution = () => worker!.evaluate(() => {
    const gl = (globalThis as GraphicsProbe).economyGl;
    return gl && [gl.drawingBufferWidth,gl.drawingBufferHeight];
  });
  await expect.poll(resolution).toEqual([667,375]);
  await expect.poll(frame).toBeGreaterThan(0);
  await expect(page.locator('section canvas').first()).toHaveAttribute('width','1334');
  await expect(page.locator('.web-fps')).toContainText('战场',{timeout:15000});
  await page.getByRole('button',{name:'网页设置'}).click();
  const pausedFrame = await frame();
  await page.getByLabel('省电画质（降低战场分辨率）').uncheck();
  await page.getByRole('button',{name:'关闭',exact:true}).click();
  await expect.poll(resolution).toEqual([1334,750]);
  await expect.poll(frame).toBeGreaterThan(pausedFrame);
  await expect(page.locator('section canvas').first()).toHaveAttribute('width','1334');
});
