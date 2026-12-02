import { expect, test } from '@playwright/test';
import { openChooser, originalClick } from './navigation';

const fallbackPath = /\/runtime\/compat\/polywasm\.worker\.js$/;

for (const withoutNativeWasm of [false, true]) {
  test(`${withoutNativeWasm ? 'Lua compatibility Worker' : 'native Lua Worker'} starts the original first stage`, async ({ page }) => {
    test.setTimeout(90000);
    const fallbackRequests: string[] = [];
    page.on('request', request => {
      if (fallbackPath.test(new URL(request.url()).pathname)) fallbackRequests.push(request.url());
    });
    let workerPatched = false;
    if (withoutNativeWasm) {
      await page.route('**/ui-host-worker.js', async route => {
        const response = await route.fetch();
        const source = await response.text();
        workerPatched = true;
        await route.fulfill({ status: response.status(), contentType: 'text/javascript', body: 'delete globalThis.WebAssembly;\n' + source });
      });
    }
    await page.addInitScript(() => {
      const result = { frame: 0 };
      Object.assign(window, { luaCompatibilityBattle: result });
      window.addEventListener('starfall:direct-drawn', event => {
        result.frame = (event as CustomEvent<{ frame: number }>).detail.frame;
      });
      window.addEventListener('starfall:compact-world', event => {
        result.frame = (event as CustomEvent<{ state: { fixedFrame: number } }>).detail.state.fixedFrame;
      });
    });

    await page.goto('./');
    await openChooser(page);
    await originalClick(page, 145, 274);
    await expect(page.getByRole('region', { name: '魔物抵御战战场' })).toBeVisible({ timeout: 25000 });
    await expect.poll(() => page.evaluate(() =>
      (window as unknown as { luaCompatibilityBattle: { frame: number } }).luaCompatibilityBattle.frame,
    ), { timeout: 25000 }).toBeGreaterThanOrEqual(16);

    expect(workerPatched).toBe(withoutNativeWasm);
    expect(fallbackRequests).toHaveLength(withoutNativeWasm ? 1 : 0);
    for (const request of fallbackRequests) expect(new URL(request).origin).toBe(new URL(page.url()).origin);
  });
}
