import type { RuleState } from '../engine/protocol';
import type { NativeModel } from './native-world';
import type { BattleRenderTransfer } from '../../runtime/ui/battle-packet';
import type { ProjectedTrailSample } from '../../runtime/ui/battle-visual-history';
import type { DirectBattleKey, DirectDrawReceipt } from '../../runtime/ui/direct-battle-port';

export type EffectBatching = 'instanced' | 'legacy';
type SnapshotPayload = { state: RuleState; packet?: never; packetBytes?: never } | { packet: ArrayBuffer; state?: never; packetBytes?: number };
export type BattleRenderRequest =
  | { kind: 'init'; surface: OffscreenCanvas; baseUrl: string; batchEffects: boolean; preferWebGL2?: boolean; particleAgeCache?: boolean;
      omitUnusedEffectInverse?: boolean }
  | { kind: 'prefetch'; stageId: number }
  | { kind: 'prepare'; id: number; stageId: number }
  | { kind: 'economy'; enabled: boolean }
  | { kind: 'direct-port'; key: DirectBattleKey; port: MessagePort; measured: boolean }
  | { kind: 'direct-suspend'; key: DirectBattleKey; suspended: boolean }
  | { kind: 'retire-direct'; key: DirectBattleKey }
  | ({ kind: 'draw'; id: number; markerId?: number; history?: readonly EffectHistoryFrame[] } & SnapshotPayload)
  | { kind: 'reset' }
  | { kind: 'dispose' };

export type BattleRenderReply =
  | { kind: 'prepared'; id: number; batching: EffectBatching; api?: 'webgl' | 'webgl2' }
  | { kind: 'drawn'; id: number; at?: number; returnedPacket?: ArrayBuffer }
  | { kind: 'direct-drawn'; receipt: DirectDrawReceipt }
  | { kind: 'restored'; batching: EffectBatching; api?: 'webgl' | 'webgl2' }
  | { kind: 'failed'; message: string };

type Loan = Pick<BattleRenderTransfer, 'bytes' | 'recycle'>;
type Snapshot = { state: RuleState; markerId?: number; packet?: ArrayBuffer; loan?: Loan };
type HistoryModel = Pick<NativeModel, 'path' | 'instance' | 'age' | 'position' | 'scale'>;
export type EffectHistoryFrame = readonly (HistoryModel | ProjectedTrailSample)[];
export type EffectHistorySample = { fixedFrame: number; models: EffectHistoryFrame };

function trackModels(state: RuleState): EffectHistoryFrame {
  const history: HistoryModel[] = [];
  const add = (model: NativeModel | undefined) => {
    if (model?.instance === undefined) return;
    const { path, instance, age, position, scale } = model;
    history.push({ path, instance, position, scale, ...(age === undefined ? {} : { age }) });
  };
  for (const unit of state.units) add(unit.model);
  for (const bullet of state.bullets ?? []) add(bullet);
  for (const effect of state.effects ?? []) add(effect);
  return history;
}

// The projectile layer retains five game seconds and the immediately preceding sample.
const retainedHistoryFrames = 5 * 30;

function pruneHistory(history: EffectHistorySample[], fixedFrame: number): void {
  while (history.length > 1 && history[1]!.fixedFrame < fixedFrame - retainedHistoryFrames) history.shift();
}

function mergeHistory(local: readonly EffectHistorySample[], source: readonly EffectHistorySample[]): EffectHistorySample[] {
  const merged: EffectHistorySample[] = [];
  let localIndex = 0;
  for (const sample of source) {
    while (localIndex < local.length && local[localIndex]!.fixedFrame < sample.fixedFrame) merged.push(local[localIndex++]!);
    if (local[localIndex]?.fixedFrame === sample.fixedFrame) localIndex++;
    merged.push(sample);
  }
  return merged.concat(local.slice(localIndex));
}

export class BattleRenderChannel {
  private sequence = 0;
  private generation = 0;
  private closed = false;
  private readonly preparations = new Map<number, {
    resolve: (batching: EffectBatching) => void; reject: (reason: Error) => void;
  }>();
  private waiting: Snapshot | undefined;
  private history: EffectHistorySample[] = [];
  private readonly beforeRaf: EffectHistorySample[] = [];
  private drawing: { id: number; generation: number; state: RuleState; history: EffectHistorySample[]; loan?: Loan } | undefined;

  constructor(private readonly send: (request: BattleRenderRequest, transfer?: Transferable[]) => void,
    private readonly rendered: (state: RuleState, at: number) => void) {}

  prefetchStage(stageId: number): void {
    if (!this.closed) this.send({ kind: 'prefetch', stageId });
  }

  prepareStage(stageId: number): Promise<EffectBatching> {
    if (this.closed) return Promise.reject(new Error('The battlefield renderer is closed.'));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      this.preparations.set(id, { resolve, reject });
      this.send({ kind: 'prepare', id, stageId });
    });
  }

  setEconomy(enabled: boolean): void {
    if (!this.closed) this.send({ kind: 'economy', enabled });
  }

  remember(state: RuleState): void {
    if (this.closed) return;
    const { fixedFrame } = state;
    const sample = { fixedFrame, models: trackModels(state) };
    if (this.beforeRaf.at(-1)?.fixedFrame === fixedFrame) this.beforeRaf[this.beforeRaf.length - 1] = sample;
    else this.beforeRaf.push(sample);
    pruneHistory(this.beforeRaf, fixedFrame);
  }

  render(state: RuleState, markerId?: number, packet?: ArrayBuffer, source?: readonly EffectHistorySample[], loan?: Loan): void {
    if (this.closed) {
      if (packet) loan?.recycle?.(packet);
      return;
    }
    if (this.waiting && this.waiting.state.fixedFrame !== state.fixedFrame) {
      const previous = this.waiting.state;
      if (previous.fixedFrame > (this.history.at(-1)?.fixedFrame ?? -1)) {
        this.history.push({ fixedFrame: previous.fixedFrame, models: trackModels(previous) });
      }
    }
    for (const sample of this.beforeRaf) {
      if (sample.fixedFrame > (this.history.at(-1)?.fixedFrame ?? -1) && sample.fixedFrame < state.fixedFrame) {
        this.history.push(sample);
      }
    }
    this.beforeRaf.length = 0;
    if (source?.length) this.history = mergeHistory(this.history, source);
    pruneHistory(this.history, state.fixedFrame);
    this.recycleWaiting();
    this.waiting = { state, ...(markerId === undefined ? {} : { markerId }), ...(packet ? { packet } : {}), ...(loan && { loan }) };
    this.flushDraw();
  }

  reset(): void {
    this.generation++;
    this.recycleWaiting();
    this.waiting = undefined;
    this.history.length = 0;
    this.beforeRaf.length = 0;
    if (!this.closed) this.send({ kind: 'reset' });
  }

  received(reply: BattleRenderReply): void {
    if (this.closed) return;
    if (reply.kind === 'prepared') {
      this.preparations.get(reply.id)?.resolve(reply.batching);
      this.preparations.delete(reply.id);
    } else if (reply.kind === 'drawn') {
      const drawn = this.drawing;
      if (drawn?.id !== reply.id) return;
      this.drawing = undefined;
      if (reply.returnedPacket) drawn.loan?.recycle?.(reply.returnedPacket);
      if (drawn.generation === this.generation) {
        if (reply.at !== undefined) this.rendered(drawn.state, reply.at);
        else {
          const { fixedFrame } = drawn.state;
          const history = drawn.history;
          if (history.at(-1)?.fixedFrame !== fixedFrame && this.waiting?.state.fixedFrame !== fixedFrame) {
            history.push({ fixedFrame, models: trackModels(drawn.state) });
          }
          this.history = history.concat(this.history);
          pruneHistory(this.history, this.waiting?.state.fixedFrame ?? fixedFrame);
        }
      }
      this.flushDraw();
    }
  }

  close(reason?: Error): void {
    this.closed = true;
    this.recycleWaiting();
    this.drawing = this.waiting = undefined;
    this.history.length = 0;
    this.beforeRaf.length = 0;
    for (const prepared of this.preparations.values()) {
      if (reason) prepared.reject(reason);
      else prepared.resolve('legacy');
    }
    this.preparations.clear();
  }

  private recycleWaiting(): void {
    const waiting = this.waiting;
    if (waiting?.packet) waiting.loan?.recycle?.(waiting.packet);
  }

  private flushDraw(): void {
    if (!this.waiting || this.drawing) return;
    const snapshot = this.waiting;
    this.waiting = undefined;
    const id = ++this.sequence;
    this.drawing = { id, generation: this.generation, state: snapshot.state, history: this.history,
      ...(snapshot.loan && { loan: snapshot.loan }) };
    const history = this.history.length ? this.history.map(frame => frame.models) : undefined;
    this.history = [];
    const { packet, markerId, state } = snapshot;
    const fields = { kind: 'draw' as const, id, ...(markerId === undefined ? {} : { markerId }), ...(history ? { history } : {}) };
    if (packet?.byteLength) {
      const bytes = snapshot.loan?.bytes;
      this.send({ ...fields, packet, ...(bytes !== undefined && { packetBytes: bytes }) }, [packet]);
    }
    else this.send({ ...fields, state });
  }
}
