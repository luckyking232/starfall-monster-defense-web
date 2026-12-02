import { expect, test } from '@playwright/test';
import { UI_PROTOCOL } from '../../runtime/ui/protocol';
import { openChooser, originalClick } from './navigation';

test.use({ viewport: { width: 360, height: 640 }, hasTouch: true });

for (const path of ['click', 'battle-clock'] as const) {
  test(`copies a worker diagnostic (${path}) during ordinary battle on a narrow viewport`, async ({ page }) => {
    test.setTimeout(90000);
    await page.addInitScript(({ phase, protocol }) => {
      Object.defineProperty(navigator, 'clipboard', { value: {
        writeText: async (text: string) => { Object.assign(window, { copiedWorkerDiagnostic: text }); },
      } });
      let worker: Worker | undefined, session: string | undefined, armed = false;
      const report = (target: Worker, requestId?: number) => target.dispatchEvent(new MessageEvent('message', { data: {
        protocol, type: 'error', session, ...(requestId !== undefined && { requestId }),
        code: 'ui-host-failed', message: 'diagnostic probe failed', diagnostic: {
          phase, stack: 'Error: diagnostic probe failed\n    at probe (https://user:secret@example.test/ui-host-worker.js?token=private#hidden)\n' +
            'nc@blob:https://example.test/private-blob-uuid:1375:42',
        },
      } }));
      const BrowserWorker = window.Worker;
      window.Worker = class extends BrowserWorker {
        constructor(url: string | URL, options?: WorkerOptions) {
          super(url, options);
          if (!new URL(url, location.href).pathname.endsWith('/ui-host-worker.js')) return;
          worker = this;
          this.addEventListener('message', ({ data }) => { if (data.protocol === protocol && data.type === 'ready') session = data.session; });
        }
        override postMessage(message: { type?: string; requestId?: number }, transferOrOptions?: Transferable[] | StructuredSerializeOptions) {
          if (this === worker && phase === 'click' && armed && message.type === 'click') {
            armed = false;
            queueMicrotask(() => report(this, message.requestId));
            return;
          }
          super.postMessage(message, transferOrOptions as Transferable[]);
        }
      };
      Object.assign(window, { failNextBattleOperation: () => {
        if (!worker || !session) throw new Error('Original UI Worker handshake missing');
        if (phase === 'click') armed = true;
        else report(worker);
      } });
      const state = { frame: 0 };
      Object.assign(window, { diagnosticBattle: state });
      window.addEventListener('starfall:direct-drawn', event => {
        state.frame = (event as CustomEvent<{frame: number}>).detail.frame;
      });
      window.addEventListener('starfall:compact-world', event => {
        state.frame = (event as CustomEvent<{state: {fixedFrame: number}}>).detail.state.fixedFrame;
      });
    }, { phase: path, protocol: UI_PROTOCOL });
    await page.goto('./?private=private-diagnostic-marker');
    await openChooser(page, 'touch');
    await originalClick(page, 145, 274, 'touch');
    await page.getByRole('region', { name: '魔物抵御战战场' }).waitFor({ timeout: 30000 });
    await page.waitForFunction(() => (window as unknown as {diagnosticBattle: {frame: number}}).diagnosticBattle.frame >= 16);
    await page.evaluate(() => (window as unknown as {failNextBattleOperation: () => void}).failNextBattleOperation());
    if (path === 'click') {
      await originalClick(page, 163, 47, 'touch');
    }

    const failure = page.locator('.fatal-panel');
    await expect(failure).toContainText('ui-host-failed: diagnostic probe failed');
    await expect(failure.getByRole('button', { name: '重新加载' })).toBeVisible();
    await failure.getByText('查看诊断', { exact: true }).click();
    await failure.getByRole('button', { name: '复制诊断' }).click();
    const copied = await page.evaluate(() => (window as Window & {copiedWorkerDiagnostic?: string}).copiedWorkerDiagnostic);
    const build = await page.locator('meta[name="game-build"]').getAttribute('content');
    expect(copied).toContain(`构建 ${build}`);
    expect(copied).toContain('关卡 78000001');
    expect(copied).toMatch(/最后已知帧 [1-9]\d*/);
    expect(copied).toContain(`阶段 ${path}`);
    expect(copied).toContain('at probe (https://example.test/ui-host-worker.js)');
    expect(copied).toContain('nc@[地址省略]:1375:42');
    expect(copied).not.toMatch(/user:secret|token=private|#hidden|private-blob-uuid|private-diagnostic-marker/);
    if (path === 'click') expect(copied).toMatch(/请求编号 \d+/);
    else expect(copied).not.toContain('请求编号');
    await expect(failure.getByRole('textbox', { name: '诊断文本' })).toBeInViewport();
  });
}
