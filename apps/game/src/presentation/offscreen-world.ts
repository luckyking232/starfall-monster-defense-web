import type { RuleState } from '../engine/protocol';
import { takeBattleRenderTransfer } from '../../runtime/ui/battle-packet';
import { NativeBattlefield } from './native-world';
import { createOffscreenBattleOwner } from './offscreen-battle-owner';
import { takeBattleTrailFrames } from './battle-trail-frames';
import { BattleRenderChannel, type BattleRenderReply, type BattleRenderRequest } from './offscreen-battle-channel';

interface BattlefieldCallbacks {
  restored(): void;
  fail(reason: unknown): void;
  rendered?(state: RuleState, submittedAt: number): void;
}

export interface Battlefield {
  readonly asynchronous?: boolean;
  setEconomy(enabled: boolean): void;
  prepareStage(stageId: number): Promise<void>;
  remember?(state: RuleState): void;
  render(state: RuleState, markerId?: number, authoritativeState?: RuleState): boolean;
  reset(): void;
  dispose(): void;
}

type RenderOwner = 'main' | 'worker';
type Transport = {
  postMessage: (request: BattleRenderRequest, transfer?: Transferable[]) => void;
  close: () => void;
};

function connect(owner: RenderOwner, receive: (reply: BattleRenderReply) => void, fail: (reason: Error) => void): Transport {
  if (owner === 'worker') {
    const worker = new Worker(new URL('./offscreen-battle-worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (event: MessageEvent<BattleRenderReply>) => receive(event.data);
    worker.onerror = event => { event.preventDefault(); fail(new Error(event.message)); };
    worker.onmessageerror = () => fail(new Error('Could not receive a battlefield renderer reply.'));
    return { postMessage: (request, transfer = []) => worker.postMessage(request, transfer), close: () => worker.terminate() };
  }
  const { port1, port2 } = new MessageChannel();
  const render = createOffscreenBattleOwner((reply, transfer = []) => port2.postMessage(reply, transfer));
  port1.onmessage = (event: MessageEvent<BattleRenderReply>) => receive(event.data);
  port2.onmessage = (event: MessageEvent<BattleRenderRequest>) => render(event.data);
  port1.onmessageerror = port2.onmessageerror = () => fail(new Error('Could not receive a battlefield renderer message.'));
  return { postMessage: (request, transfer = []) => port1.postMessage(request, transfer), close: () => {
    render({ kind: 'dispose' });
    port1.close();
    port2.close();
  } };
}

class OffscreenBattlefield implements Battlefield {
  private readonly canvas = document.createElement('canvas');
  private readonly channel: BattleRenderChannel;
  private readonly transport: Transport;
  private fallback: NativeBattlefield | undefined;
  private fallbackLoad: Promise<void> | undefined;
  private stage: number | undefined;
  private economy = false;
  private disposed = false;

  constructor(private readonly parent: HTMLElement, owner: RenderOwner, batchEffects: boolean,
    private readonly callbacks: BattlefieldCallbacks) {
    const { canvas } = this;
    canvas.width = 1334;
    canvas.height = 750;
    canvas.style.cssText = 'width:100%;height:100%;display:block';
    canvas.setAttribute('aria-label', '战场画面');
    canvas.dataset['renderer'] = 'webgl';
    canvas.dataset['renderOwner'] = owner;
    canvas.dataset['effectBatching'] = 'legacy';
    const surface = canvas.transferControlToOffscreen();
    this.transport = connect(owner, this.receive, reason => { void this.recover(reason); });
    const post = (message: BattleRenderRequest, transfer?: Transferable[]) => {
      if (message.kind === 'draw') {
        const format = message.packet ? 'compact' : 'state';
        if (canvas.dataset['worldTransport'] !== format) canvas.dataset['worldTransport'] = format;
      }
      try { this.transport.postMessage(message, transfer); }
      catch (reason) { void this.recover(reason); }
    };
    this.channel = new BattleRenderChannel(post, (state, at) => this.callbacks.rendered?.(state, at));
    try {
      this.transport.postMessage({ kind: 'init', surface, baseUrl: document.baseURI, batchEffects,
        preferWebGL2:new URLSearchParams(location.search).get('worldApi') === 'webgl2' }, [surface]);
      parent.replaceChildren(canvas);
    } catch (error) {
      this.transport.close();
      throw error;
    }
  }

  get asynchronous(): boolean { return !this.fallback; }

  setEconomy(enabled: boolean): void {
    this.economy = enabled;
    if (this.fallback) this.fallback.setEconomy(enabled);
    else this.channel.setEconomy(enabled);
  }

  async prepareStage(stageId: number): Promise<void> {
    this.stage = stageId;
    if (this.fallback) {
      await this.fallbackLoad;
      if (this.stage === stageId && !this.disposed) await this.fallback.prepareStage(stageId);
      return;
    }
    try {
      const batching = await this.channel.prepareStage(stageId);
      if (stageId === this.stage) this.canvas.dataset['effectBatching'] = batching;
    } catch (reason) { await this.recover(reason); }
  }

  render(state: RuleState, markerId?: number): boolean {
    if (this.disposed) return false;
    if (this.fallback) return this.fallback.render(state);
    const measure = this.canvas.dataset['presentationMarker'] !== undefined;
    const transfer = takeBattleRenderTransfer(state);
    this.channel.render(state, measure ? markerId : undefined, transfer?.packet, takeBattleTrailFrames(state), transfer);
    return false;
  }

  remember(state: RuleState): void {
    if (!this.fallback) this.channel.remember(state);
  }

  reset(): void {
    this.stage = undefined;
    if (this.fallback) this.fallback.reset();
    else this.channel.reset();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.channel.close();
    this.transport.close();
    this.fallback?.dispose();
    this.canvas.remove();
  }

  private readonly receive = (reply: BattleRenderReply) => {
    if (this.disposed || this.fallback) return;
    if ((reply.kind === 'prepared' || reply.kind === 'restored') && reply.api) this.canvas.dataset['worldApi'] = reply.api;
    if (reply.kind === 'failed') void this.recover(new Error(reply.message));
    else if (reply.kind === 'restored') {
      this.canvas.dataset['effectBatching'] = reply.batching;
      this.callbacks.restored();
    } else this.channel.received(reply);
  };

  private recover(reason: unknown): Promise<void> | undefined {
    if (this.disposed || this.fallback) return this.fallbackLoad;
    this.channel.close(reason instanceof Error ? reason : new Error(String(reason)));
    this.transport.close();
    const world = this.fallback = new NativeBattlefield(this.parent, false, this.callbacks);
    world.setEconomy(this.economy);
    const stage = this.stage;
    this.fallbackLoad = (stage === undefined ? Promise.resolve() : world.prepareStage(stage)).then(() => {
      if (!this.disposed && this.stage === stage) this.callbacks.restored();
    }, this.callbacks.fail);
    return this.fallbackLoad;
  }
}

export function createBattlefield(parent: HTMLElement, merged: boolean, callbacks: BattlefieldCallbacks): Battlefield {
  const query = new URLSearchParams(location.search);
  const owner = query.get('renderOwner');
  if (merged && (owner === 'main' || owner === 'worker')) {
    try { return new OffscreenBattlefield(parent, owner, query.get('worldBatch') !== '0', callbacks); }
    catch { return new NativeBattlefield(parent, false, callbacks); }
  }
  return new NativeBattlefield(parent, merged, callbacks);
}
