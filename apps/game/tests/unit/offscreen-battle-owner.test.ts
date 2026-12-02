import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { BattleRenderReply } from '../../src/presentation/offscreen-battle-channel';
import { createOffscreenBattleOwner } from '../../src/presentation/offscreen-battle-owner';

const { prefetchStage, prepareStage } = vi.hoisted(() => ({
  prefetchStage: vi.fn(async (_stageId: number) => {}),
  prepareStage: vi.fn(async (_stageId: number) => {}),
}));

vi.mock('../../src/presentation/native-world', () => ({
  NativeBattlefield: class {
    readonly api = 'webgl2';
    readonly batching = 'instanced';
    readonly prefetchStage = prefetchStage;
    readonly prepareStage = prepareStage;
  },
}));

function owner() {
  const replies: BattleRenderReply[] = [];
  const receive = createOffscreenBattleOwner(reply => replies.push(reply));
  receive({ kind: 'init', surface: new EventTarget() as OffscreenCanvas, baseUrl: 'http://game.test/', batchEffects: true });
  return { receive, replies };
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.unstubAllGlobals());

test('warms the current renderer and leaves a failed prefetch to the foreground preparation', async () => {
  prefetchStage.mockRejectedValueOnce(new Error('Temporary image outage'));
  const { receive, replies } = owner();
  receive({ kind: 'prefetch', stageId: 1 });
  await Promise.resolve();
  expect(prefetchStage).toHaveBeenCalledExactlyOnceWith(1);
  expect(prepareStage).not.toHaveBeenCalled();
  expect(replies).toEqual([]);
  receive({ kind: 'prepare', id: 1, stageId: 1 });
  await Promise.resolve();
  expect(prepareStage).toHaveBeenCalledExactlyOnceWith(1);
  expect(replies).toEqual([{ kind: 'prepared', id: 1, batching: 'instanced', api: 'webgl2' }]);
});

test('reports unavailable frame scheduling only for the prepared stage', async () => {
  vi.stubGlobal('requestAnimationFrame', undefined);
  const { receive, replies } = owner();
  receive({ kind:'prepare', id:1, stageId:1 });
  await Promise.resolve();
  const stale = { close: vi.fn() };
  receive({ kind:'direct-port', key:{ session:'test', stageId:2, epoch:1, route:1 }, measured:false, port:stale as unknown as MessagePort });
  expect(stale.close).toHaveBeenCalledOnce();
  expect(replies.some(reply => reply.kind === 'failed')).toBe(false);

  const active = { close: vi.fn() };
  receive({ kind:'direct-port', key:{ session:'test', stageId:1, epoch:1, route:1 }, measured:false, port:active as unknown as MessagePort });
  expect(active.close).toHaveBeenCalledOnce();
  expect(replies.at(-1)).toEqual({ kind:'failed', message:'The battlefield renderer cannot schedule animation frames.' });
});
