import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { BattleRenderReply, BattleRenderRequest } from '../../src/presentation/offscreen-battle-channel';
import { createBattlefield } from '../../src/presentation/offscreen-world';

const native = vi.hoisted(() => ({
  construct: vi.fn(),
  prepareStage: vi.fn(async (_stageId: number) => {}),
}));

vi.mock('../../src/presentation/native-world', () => ({
  NativeBattlefield: class {
    constructor(parent: HTMLElement, merged: boolean) { native.construct(parent, merged); }
    readonly prepareStage = native.prepareStage;
    setEconomy() {}
    dispose() {}
  },
}));

class RenderWorker {
  onmessage: ((event: { data: BattleRenderReply }) => void) | undefined;

  postMessage(message: BattleRenderRequest): void {
    if (message.kind === 'prepare') this.reply({ kind:'prepared', id:message.id, batching:'instanced' });
    if (message.kind === 'direct-port') {
      message.port.close();
      this.reply({ kind:'failed', message:'The battlefield renderer cannot schedule animation frames.' });
    }
  }

  terminate() {}

  private reply(data: BattleRenderReply): void { queueMicrotask(() => this.onmessage?.({ data })); }
}

function setup(transferControlToOffscreen?: () => object) {
  const canvas = { dataset:{}, style:{}, setAttribute:vi.fn(), remove:vi.fn(), transferControlToOffscreen };
  vi.stubGlobal('document', { createElement:() => canvas, baseURI:'http://game.test/' });
  vi.stubGlobal('window', { location:{ search:'?renderOwner=worker' } });
  vi.stubGlobal('Worker', RenderWorker);
  const parent = {replaceChildren:vi.fn()} as unknown as HTMLElement;
  const callbacks = {restored:vi.fn(), fail:vi.fn()};
  const battlefield = createBattlefield(parent, true, callbacks);
  return { battlefield, parent, callbacks };
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.unstubAllGlobals());

test('tries the merged DOM renderer when OffscreenCanvas transfer is unavailable', () => {
  const { battlefield, parent } = setup();
  expect(native.construct).toHaveBeenCalledExactlyOnceWith(parent, true);
  battlefield.dispose();
});

test('keeps the battle preparation pending while a failed direct worker is replaced', async () => {
  let finishFallback!: () => void;
  native.prepareStage.mockImplementationOnce(() => new Promise<void>(resolve => { finishFallback = resolve; }));
  const { battlefield, parent, callbacks } = setup(() => ({}));
  await battlefield.prepareStage(1);

  let finishAttach!: (ready: boolean) => void;
  let attachPort: MessagePort | undefined;
  const resolveAttachment = new Promise<boolean>(resolve => { finishAttach = resolve; });
  const done = vi.fn();
  const prepared = battlefield.bindDirect!({ key:{session:'test', stageId:1, epoch:1, route:1}, measured:false,
    attach:port => { attachPort = port; return resolveAttachment; },
    detach:() => { attachPort?.close(); finishAttach(false); } }).then(done);

  await vi.waitFor(() => expect(native.prepareStage).toHaveBeenCalledExactlyOnceWith(1));
  expect(done).not.toHaveBeenCalled();
  expect(native.construct).toHaveBeenCalledWith(parent, true);
  finishFallback();
  await prepared;
  expect(done).toHaveBeenCalledOnce();
  expect(callbacks.restored).toHaveBeenCalledOnce();
  expect(callbacks.fail).not.toHaveBeenCalled();
  battlefield.dispose();
});
