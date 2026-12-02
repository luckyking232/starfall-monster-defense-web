import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { BattleRenderReply, BattleRenderRequest } from '../../src/presentation/offscreen-battle-channel';
import { createBattlefield } from '../../src/presentation/offscreen-world';

const native = vi.hoisted(() => ({
  construct: vi.fn(),
  ready: vi.fn(async () => {}),
  prepareStage: vi.fn(async (_stageId: number) => {}),
  dispose: vi.fn(),
}));

vi.mock('../../src/presentation/native-world', () => ({
  NativeBattlefield: class {
    constructor(parent: HTMLElement, merged: boolean) { native.construct(parent, merged); }
    readonly ready = native.ready();
    async prepareStage(stageId: number) {
      await this.ready;
      await native.prepareStage(stageId);
    }
    setEconomy() {}
    reset() {}
    readonly dispose = native.dispose;
  },
}));

class RenderWorker {
  static preparationFailure: string | undefined;
  readonly preparations: number[] = [];
  onmessage: ((event: { data: BattleRenderReply }) => void) | undefined;

  postMessage(message: BattleRenderRequest): void {
    if (message.kind === 'prepare') {
      this.preparations.push(message.stageId);
      const failure = RenderWorker.preparationFailure;
      this.reply(failure ? {kind:'failed', message:failure} : {kind:'prepared', id:message.id, batching:'instanced'});
    }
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
  let worker: RenderWorker | undefined;
  vi.stubGlobal('Worker', class extends RenderWorker {
    constructor() { super(); worker = this; }
  });
  const parent = {replaceChildren:vi.fn()} as unknown as HTMLElement;
  const callbacks = {restored:vi.fn(), fail:vi.fn()};
  const battlefield = createBattlefield(parent, true, callbacks);
  return { battlefield, parent, callbacks, worker };
}

beforeEach(() => {
  vi.clearAllMocks();
  RenderWorker.preparationFailure = undefined;
});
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

test('a failed DOM preparation reaches the retry screen and a fresh renderer can prepare the same battle', async () => {
  RenderWorker.preparationFailure = 'Worker WebGL is unavailable.';
  const reason = new Error('DOM WebGL is temporarily unavailable.');
  native.prepareStage.mockRejectedValueOnce(reason);
  const { battlefield, callbacks, parent } = setup(() => ({}));
  await expect(battlefield.prepareStage(1)).rejects.toBe(reason);
  expect(callbacks.fail).not.toHaveBeenCalled();
  expect(callbacks.restored).not.toHaveBeenCalled();
  battlefield.dispose();

  const retry = createBattlefield(parent, true, callbacks);
  await expect(retry.prepareStage(1)).resolves.toBeUndefined();
  expect(native.prepareStage.mock.calls).toEqual([[1], [1]]);
  expect(callbacks.restored).toHaveBeenCalledOnce();
  retry.dispose();
});

test('a failed DOM preparation also reaches the retry screen when direct rendering is unavailable', async () => {
  const reason = new Error('DOM WebGL is temporarily unavailable.');
  native.prepareStage.mockRejectedValueOnce(reason);
  const { battlefield, callbacks } = setup(() => ({}));
  await battlefield.prepareStage(1);
  await expect(battlefield.bindDirect!({key:{session:'test', stageId:1, epoch:1, route:1}, measured:false,
    attach:async port => { port.close(); return false; }, detach:() => {}})).rejects.toBe(reason);
  expect(callbacks.fail).not.toHaveBeenCalled();
  battlefield.dispose();
});

test('a delayed direct handshake still receives its own DOM preparation failure', async () => {
  const reason = new Error('DOM WebGL is temporarily unavailable.');
  native.prepareStage.mockRejectedValueOnce(reason);
  const { battlefield, callbacks } = setup(() => ({}));
  await battlefield.prepareStage(1);
  let finishAttach!: (ready: boolean) => void;
  const attachment = new Promise<boolean>(resolve => { finishAttach = resolve; });
  const prepared = battlefield.bindDirect!({key:{session:'test', stageId:1, epoch:1, route:1}, measured:false,
    attach:port => { port.close(); return attachment; }, detach:() => {}});
  await vi.waitFor(() => expect(native.prepareStage).toHaveBeenCalledOnce());
  finishAttach(false);
  await expect(prepared).rejects.toBe(reason);
  expect(callbacks.fail).not.toHaveBeenCalled();
  battlefield.dispose();
});

test('a synchronous DOM renderer error rejects the waiting preparation', async () => {
  const reason = new Error('Could not create the DOM renderer.');
  native.construct.mockImplementationOnce(() => { throw reason; });
  RenderWorker.preparationFailure = 'Worker WebGL is unavailable.';
  const { battlefield, callbacks, worker } = setup(() => ({}));
  await expect(battlefield.prepareStage(1)).rejects.toBe(reason);
  expect(callbacks.fail).not.toHaveBeenCalled();
  await expect(battlefield.prepareStage(1)).resolves.toBeUndefined();
  expect(native.construct).toHaveBeenCalledTimes(2);
  expect(worker!.preparations).toEqual([1]);
  battlefield.dispose();
});

test('coalesces concurrent DOM retries on the same renderer after a stage fails once', async () => {
  RenderWorker.preparationFailure = 'Worker WebGL is unavailable.';
  const reason = new Error('An image failed to decode.');
  native.prepareStage.mockRejectedValueOnce(reason);
  const { battlefield, callbacks, worker } = setup(() => ({}));
  await expect(battlefield.prepareStage(1)).rejects.toBe(reason);

  await Promise.all([battlefield.prepareStage(1), battlefield.prepareStage(1)]);
  expect(native.construct).toHaveBeenCalledOnce();
  expect(native.prepareStage.mock.calls).toEqual([[1], [1]]);
  expect(worker!.preparations).toEqual([1]);
  expect(callbacks.fail).not.toHaveBeenCalled();
  battlefield.dispose();
});

test('recreates the DOM renderer when its initial graphics setup failed', async () => {
  RenderWorker.preparationFailure = 'Worker WebGL is unavailable.';
  const reason = new Error('Could not create a WebGL context.');
  native.ready.mockRejectedValueOnce(reason);
  const { battlefield, worker } = setup(() => ({}));
  await expect(battlefield.prepareStage(1)).rejects.toBe(reason);
  expect(native.dispose).toHaveBeenCalledOnce();

  await expect(battlefield.prepareStage(1)).resolves.toBeUndefined();
  expect(native.construct).toHaveBeenCalledTimes(2);
  expect(native.prepareStage).toHaveBeenCalledExactlyOnceWith(1);
  expect(worker!.preparations).toEqual([1]);
  battlefield.dispose();
});

test('disposing an in-flight DOM fallback prevents further preparation and callbacks', async () => {
  RenderWorker.preparationFailure = 'Worker WebGL is unavailable.';
  let finishPreparation!: () => void;
  native.prepareStage.mockImplementationOnce(() => new Promise<void>(resolve => { finishPreparation = resolve; }));
  const { battlefield, worker, callbacks } = setup(() => ({}));
  const prepared = battlefield.prepareStage(1);
  await vi.waitFor(() => expect(native.prepareStage).toHaveBeenCalledOnce());
  battlefield.dispose();
  finishPreparation();
  await prepared;
  await battlefield.prepareStage(2);
  expect(native.construct).toHaveBeenCalledOnce();
  expect(native.prepareStage.mock.calls).toEqual([[1]]);
  expect(worker!.preparations).toEqual([1]);
  expect(callbacks.restored).not.toHaveBeenCalled();
  expect(callbacks.fail).not.toHaveBeenCalled();
});

test('resetting during DOM preparation does not reuse that request for the same stage', async () => {
  RenderWorker.preparationFailure = 'Worker WebGL is unavailable.';
  let finishPreparation!: () => void;
  native.prepareStage.mockImplementationOnce(() => new Promise<void>(resolve => { finishPreparation = resolve; }));
  const { battlefield, worker, callbacks } = setup(() => ({}));
  const first = battlefield.prepareStage(1);
  await vi.waitFor(() => expect(native.prepareStage).toHaveBeenCalledOnce());
  battlefield.reset();
  await battlefield.prepareStage(1);
  finishPreparation();
  await first;
  expect(native.construct).toHaveBeenCalledOnce();
  expect(native.prepareStage.mock.calls).toEqual([[1], [1]]);
  expect(worker!.preparations).toEqual([1]);
  expect(callbacks.restored).toHaveBeenCalledOnce();
  battlefield.dispose();
});

test('reports a failed fallback if the battlefield has already finished preparing', async () => {
  const reason = new Error('DOM WebGL is unavailable.');
  native.prepareStage.mockRejectedValueOnce(reason);
  const { battlefield, callbacks, worker } = setup(() => ({}));
  await battlefield.prepareStage(1);
  worker!.onmessage!({data:{kind:'failed', message:'Worker WebGL was lost.'}});
  await vi.waitFor(() => expect(callbacks.fail).toHaveBeenCalledExactlyOnceWith(reason));
  battlefield.dispose();
});
