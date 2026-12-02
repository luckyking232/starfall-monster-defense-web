import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { UI_PROTOCOL, type UiClientRequest, type UiHostMessage } from '../../runtime/ui/protocol';

const { host } = vi.hoisted(() => ({ host: {
  session: 'active-session', init: vi.fn(async () => {}),
  runBattleControl: vi.fn(async (_id, _epoch, _kind, run: () => Promise<void>) => run()),
  click: vi.fn(async () => {}),
  battleTickDelay: vi.fn<() => number | null>(() => null), advanceBattle: vi.fn(async () => false),
} }));
vi.mock('../../runtime/ui/host', () => ({ createOriginalUiHost: () => host }));
vi.mock('../../src/platform/mobile-builtins', () => ({}));

let worker: { location: URL; postMessage: (message: UiHostMessage) => void; onmessage?: (event: { data: UiClientRequest }) => void };
let messages: UiHostMessage[];

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.useFakeTimers();
  messages = [];
  worker = { location: new URL('https://example.test/ui-host-worker.js'), postMessage: message => messages.push(message) };
  vi.stubGlobal('self', worker);
  await import('../../runtime/ui/host-worker');
  worker.onmessage!({ data: { protocol: UI_PROTOCOL, type: 'init', requestId: 1, workerBattleClock: true,
    activityStartStamp: 1, serverNowStamp: 2 } });
  await vi.advanceTimersByTimeAsync(0);
});

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function fault(): Error {
  const error = new Error('diagnostic failure');
  error.stack = 'Error: diagnostic failure\n    at rule (https://user:password@example.test/ui-host-worker.js?token=private#secret)\n' +
    'nc@blob:https://example.test/hidden-uuid:1375:42\nopen@file:///C:/hidden-path/glue.js:19:5\n' +
    '    at wasm://wasm/hidden-wasm:wasm-function[204]:0x42a\n' +
    Array.from({ length: 30 }, (_, index) => `    at repeated${index} (${('x').repeat(500)})`).join('\n');
  return error;
}

function click() {
  worker.onmessage!({ data: { protocol: UI_PROTOCOL, type: 'click', requestId: 2, session: host.session, componentId: 3 } });
}

test('carries a limited redacted stack and phase on a failed request', async () => {
  host.click.mockRejectedValueOnce(fault());
  click();
  await vi.advanceTimersByTimeAsync(0);

  const error = messages.find(message => message.type === 'error');
  expect(error).toMatchObject({ type: 'error', requestId: 2, code: 'ui-host-failed', message: 'diagnostic failure',
    diagnostic: { phase: 'click', stack: expect.stringContaining('at rule') } });
  const stack = error as { diagnostic: { stack: string } };
  expect(stack.diagnostic.stack.length).toBeLessThanOrEqual(2400);
  expect(stack.diagnostic.stack.split('\n').length).toBeLessThanOrEqual(12);
  expect(stack.diagnostic.stack).not.toMatch(/password|token=|#secret|hidden-uuid|hidden-path|hidden-wasm/);
  expect(stack.diagnostic.stack).toContain('nc@[地址省略]:1375:42');
  expect(stack.diagnostic.stack).toContain('open@[地址省略]:19:5');
  expect(stack.diagnostic.stack).toContain('[地址省略]:wasm-function[204]:0x42a');
});

test('reports the autonomous battle clock failure without a request id and stops advancing', async () => {
  host.advanceBattle.mockRejectedValueOnce(fault());
  host.battleTickDelay.mockReturnValue(1);
  click();
  await vi.advanceTimersByTimeAsync(30);

  const error = messages.find(message => message.type === 'error');
  expect(error).toMatchObject({ type: 'error', session: host.session, message: 'diagnostic failure',
    diagnostic: { phase: 'battle-clock', stack: expect.stringContaining('at rule') } });
  expect(error).not.toHaveProperty('requestId');
  expect(host.advanceBattle).toHaveBeenCalledOnce();
});
