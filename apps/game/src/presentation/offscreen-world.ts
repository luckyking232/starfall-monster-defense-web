import { battleOptions } from '../platform/battle-options';
import type { RuleState } from '../engine/protocol';
import { takeBattleRenderTransfer } from '../../runtime/ui/battle-packet';
import { sameDirectBattle, type DirectBattleKey, type DirectDrawReceipt } from '../../runtime/ui/direct-battle-port';
import { NativeBattlefield } from './native-world';
import { createOffscreenBattleOwner } from './offscreen-battle-owner';
import { takeBattleTrailFrames } from './battle-trail-frames';
import { BattleRenderChannel, type BattleRenderReply, type BattleRenderRequest } from './offscreen-battle-channel';

interface BattlefieldCallbacks {
  restored(): void;
  fail(reason: unknown): void;
  rendered?(state: RuleState, submittedAt: number): void;
  renderedDirect?(receipt: DirectDrawReceipt): void;
}

interface DirectOwnerBinding {
  key: DirectBattleKey;
  measured: boolean;
  attach(port: MessagePort): Promise<boolean>;
  detach(): void;
}

interface ActiveDirectBinding {
  binding: DirectOwnerBinding;
  fallback?: Promise<void>;
}

export interface Battlefield {
  readonly asynchronous?: boolean;
  setEconomy(enabled: boolean): void;
  prefetchStage(stageId: number): Promise<void>;
  prepareStage(stageId: number): Promise<void>;
  bindDirect?(binding: DirectOwnerBinding): Promise<void>;
  disableDirect?(key: DirectBattleKey): void;
  suspendDirect?(suspended: boolean): void;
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
  private fallenBack = false;
  private fallback: NativeBattlefield | undefined;
  private fallbackLoad: {stage: number | undefined; promise: Promise<void>} | undefined;
  private preparing = 0;
  private prefetchedStage: number | undefined;
  private stage: number | undefined;
  private economy = false;
  private disposed = false;
  private direct: ActiveDirectBinding | undefined;

  constructor(private readonly parent: HTMLElement, owner: RenderOwner, batchEffects: boolean,
    private readonly callbacks: BattlefieldCallbacks) {
    const { canvas } = this;
    const query = battleOptions();
    canvas.width = 1334;
    canvas.height = 750;
    canvas.style.cssText = 'width:100%;height:100%;display:block';
    canvas.setAttribute('aria-label', '战场画面');
    canvas.dataset['renderer'] = 'webgl';
    canvas.dataset['renderOwner'] = owner;
    canvas.dataset['effectBatching'] = 'legacy';
    const particleAgeCache = query.get('particleAgeCache') === '1';
    const omitUnusedEffectInverse = query.get('effectInverse') === 'linked';
    canvas.dataset['particleAgeCache'] = particleAgeCache ? '1' : '0';
    canvas.dataset['effectInverse'] = omitUnusedEffectInverse ? 'linked' : 'full';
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
        preferWebGL2:query.get('worldApi') === 'webgl2', particleAgeCache, omitUnusedEffectInverse }, [surface]);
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

  async prefetchStage(stageId: number): Promise<void> {
    if (this.disposed) return;
    if (this.fallback) return this.fallback.prefetchStage(stageId);
    this.prefetchedStage = stageId;
    if (!this.fallenBack) this.channel.prefetchStage(stageId);
  }

  prepareStage(stageId: number): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.prefetchedStage = undefined;
    this.stage = stageId;
    if (this.fallenBack) return this.trackPreparation(this.prepareFallback(stageId));
    const preparation = this.channel.prepareStage(stageId).then(batching => {
      if (stageId === this.stage) this.canvas.dataset['effectBatching'] = batching;
    }, reason => this.recover(reason));
    return this.trackPreparation(preparation);
  }

  bindDirect(binding: DirectOwnerBinding): Promise<void> {
    if (this.disposed || this.stage !== binding.key.stageId) return Promise.resolve();
    return this.trackPreparation(this.attachDirect(binding));
  }

  private trackPreparation(preparation: Promise<void>): Promise<void> {
    this.preparing++;
    return preparation.finally(() => { this.preparing--; });
  }

  private async attachDirect(binding: DirectOwnerBinding): Promise<void> {
    if (this.fallenBack) return this.fallbackLoad?.promise;
    this.stopDirect();
    const direct: ActiveDirectBinding = {binding};
    this.direct = direct;
    const { port1, port2 } = new MessageChannel();
    try {
      this.transport.postMessage({ kind:'direct-port', key:binding.key, measured:binding.measured, port:port2 }, [port2]);
      if (!await binding.attach(port1) && this.direct === direct) void this.recover(new Error('Direct source connection unavailable'));
    } catch {
      port1.close();
      port2.close();
      if (this.direct === direct) void this.recover(new Error('Could not transfer the direct source port'));
    }
    await direct.fallback;
  }

  disableDirect(key: DirectBattleKey): void {
    if (this.direct && sameDirectBattle(this.direct.binding.key, key)) void this.recover(new Error('Direct source connection failed'));
  }

  suspendDirect(suspended: boolean): void {
    if (!this.direct || this.fallback) return;
    try { this.transport.postMessage({kind:'direct-suspend',key:this.direct.binding.key,suspended}); }
    catch (reason) { void this.recover(reason); }
  }

  private stopDirect(): void {
    const binding = this.direct?.binding;
    this.direct = undefined;
    if (!binding) return;
    binding.detach();
    if (!this.fallback) {
      try { this.transport.postMessage({ kind:'retire-direct', key:binding.key }); }
      catch { /* The source already reverts when its detach reaches the rules Worker. */ }
    }
    this.canvas.dataset['worldLink'] = 'relayed';
  }

  render(state: RuleState, markerId?: number): boolean {
    if (this.disposed) return false;
    if (this.fallback) return this.fallback.render(state);
    if (this.direct) return false;
    const measure = this.canvas.dataset['presentationMarker'] !== undefined;
    const transfer = takeBattleRenderTransfer(state);
    this.channel.render(state, measure ? markerId : undefined, transfer?.packet, takeBattleTrailFrames(state), transfer);
    return false;
  }

  remember(state: RuleState): void {
    if (!this.fallback && !this.direct) this.channel.remember(state);
  }

  reset(): void {
    this.stopDirect();
    this.prefetchedStage = undefined;
    this.stage = undefined;
    this.fallbackLoad = undefined;
    if (this.fallback) this.fallback.reset();
    else this.channel.reset();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.fallbackLoad = undefined;
    this.stopDirect();
    this.channel.close();
    this.transport.close();
    this.fallback?.dispose();
    this.canvas.remove();
  }

  private readonly receive = (reply: BattleRenderReply) => {
    if (this.disposed || this.fallenBack) return;
    if (reply.kind === 'direct-drawn') {
      if (this.direct && sameDirectBattle(this.direct.binding.key, reply.receipt.key)) {
        this.canvas.dataset['worldLink'] = 'direct';
        this.canvas.dataset['worldTransport'] = 'compact';
        this.callbacks.renderedDirect?.(reply.receipt);
      }
      return;
    }
    if ((reply.kind === 'prepared' || reply.kind === 'restored') && reply.api) this.canvas.dataset['worldApi'] = reply.api;
    if (reply.kind === 'failed') void this.recover(new Error(reply.message));
    else if (reply.kind === 'restored') {
      this.canvas.dataset['effectBatching'] = reply.batching;
      this.callbacks.restored();
    } else this.channel.received(reply);
  };

  private recover(reason: unknown): Promise<void> | undefined {
    if (this.disposed || this.fallenBack) return this.fallbackLoad?.promise;
    this.fallenBack = true;
    const load = this.prepareFallback(this.stage, reason instanceof Error ? reason : new Error(String(reason)));
    if (this.direct) this.direct.fallback = load;
    void load.catch(() => {});
    return load;
  }

  private readonly reportUnobservedFailure = (error: unknown) => {
    if (!this.disposed && this.stage !== undefined && !this.preparing) this.callbacks.fail(error);
  };

  private prepareFallback(stage: number | undefined, transportError?: Error): Promise<void> {
    const active = this.fallbackLoad;
    if (active && active.stage === stage) return active.promise;
    const current = () => !this.disposed && this.fallbackLoad?.promise === load;
    const load = Promise.resolve().then(async () => {
      if (this.disposed) return;
      if (transportError) {
        this.channel.close(transportError);
        try { this.stopDirect(); }
        finally { this.transport.close(); }
      }
      if (!current()) return;
      const world = this.fallback ??= new NativeBattlefield(this.parent, true, {...this.callbacks, fail: this.reportUnobservedFailure});
      try { await world.ready; }
      catch (error) {
        if (this.fallback === world) {
          this.fallback = undefined;
          if (!this.disposed) world.dispose();
        }
        throw error;
      }
      if (!current()) return;
      world.setEconomy(this.economy);
      if (stage !== undefined) await world.prepareStage(stage);
      else if (this.prefetchedStage !== undefined) void world.prefetchStage(this.prefetchedStage).catch(() => {});
      if (current()) this.callbacks.restored();
    }).catch(error => {
      // A preparation tracking this promise owns the retry UI.
      if (transportError && current()) this.reportUnobservedFailure(error);
      throw error;
    }).finally(() => {
      if (this.fallbackLoad?.promise === load) this.fallbackLoad = undefined;
    });
    this.fallbackLoad = {stage, promise:load};
    return load;
  }
}

export function createBattlefield(parent: HTMLElement, merged: boolean, callbacks: BattlefieldCallbacks): Battlefield {
  const query = battleOptions();
  const owner = query.get('renderOwner');
  if (merged && (owner === 'main' || owner === 'worker')) {
    try { return new OffscreenBattlefield(parent, owner, query.get('worldBatch') !== '0', callbacks); }
    catch { /* Try the same renderer on the DOM canvas. */ }
  }
  return new NativeBattlefield(parent, merged, callbacks);
}
