import {
  UI_PROTOCOL,
  type UiEvent,
  type UiHostMessage,
  type UiLevelUpResult,
  type UiReadyMessage,
} from '../../runtime/ui/protocol';
import { decodeBattlePacket, rememberBattleRenderPacket, releasePendingBattleRenderPacket } from '../../runtime/ui/battle-packet';
import { BattleStepPoseDecoder } from '../../runtime/ui/battle-step-pose';
import { BattleSourcePoseDecoder } from '../../runtime/ui/battle-source-pose-wire';
import type { RuleState } from '../engine/protocol';
import type { BattlePublishMode, BattlePublishSteps } from '../platform/foreground-clock';
import { BattleVisualJournal } from '../../runtime/ui/battle-visual-history';
import { sameDirectBattle, type DirectBattleKey } from '../../runtime/ui/direct-battle-port';
import { STAGES } from '../content/stages';
import { isEndlessStorageEvent, isProgressStorageEvent, ProgressStore, type StorageLike } from '../platform/progress';
import { localEventKey, scopedStorage } from '../platform/channel';
import { assetUrl } from '../platform/assets';

function browserStorage(): StorageLike | null {
  try {
    return typeof window === 'undefined' ? null : scopedStorage(window.localStorage);
  } catch {
    return null;
  }
}

export interface OriginalUiInitOptions {
  activityStartStamp: number;
  serverNowStamp: number;
  gameplay?: boolean;
  ruleTelemetry?: boolean;
  workerBattleClock?: boolean;
  publishSteps?: BattlePublishSteps;
  publishMode?: BattlePublishMode;
  sourcePosePackets?: boolean;
  sourceFullPackets?: boolean;
  semanticDamage?: boolean;
  damageCommands?: boolean;
  compactWorldPackets?: boolean;
  worldPacketPool?: boolean;
}

interface Pending {
  resolve: (value: never) => void;
  reject: (error: Error) => void;
  ready?: UiReadyMessage;
}

const ENDLESS_STAGE = STAGES.find(stage => stage.endless)!.id;

function newRunId(): string {
  return Array.from(crypto.getRandomValues(new Uint32Array(4)), word => word.toString(16).padStart(8, '0')).join('');
}

export class OriginalUiClient {
  private readonly worker: Worker;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Set<(message: UiHostMessage) => void>();
  private sequence = 0;
  private session = '';
  private battleEpoch = 0;
  private activeBattleEpoch: number | undefined;
  private lastWorldSequence = 0;
  private visualJournal: BattleVisualJournal | undefined;
  private stepPoseDecoder: BattleStepPoseDecoder | undefined;
  private sourcePoseDecoder: BattleSourcePoseDecoder | undefined;
  private pendingPacketState: RuleState | undefined;
  private directHandshake: { key: DirectBattleKey; finish: (ready: boolean) => void } | undefined;
  private workerBattleClock = false;
  private progressSlotId = '';
  private endlessRun: { runId: string; slotId: string } | null = null;
  private stress = false;
  private closed = false;
  private readonly onStorage = (event: StorageEvent): void => {
    const key = localEventKey(event.key);
    if (key === undefined || !this.session || this.closed) return;
    if (isEndlessStorageEvent(key, this.progressSlotId)) this.notify({ name: 'endless-record-change' });
    if (!isProgressStorageEvent(key, this.progressSlotId)) return;
    const { clearedStageIds, assistedStageIds } = this.progressStore.load(this.progressSlotId);
    void this.request('presentation', { session: this.session, signal: { kind: 'progress', clearedStageIds, assistedStageIds } })
      .catch(() => { /* The worker may have closed or been reinitialized. */ });
  };

  constructor(
    workerUrl?: string | URL,
    private readonly progressStore = new ProgressStore(browserStorage()),
  ) {
    if (workerUrl === undefined && typeof document === 'undefined') {
      throw new Error('OriginalUiClient: workerUrl is required outside a document context');
    }
    this.worker = new Worker(workerUrl ?? assetUrl('ui-host-worker.js'), { type: 'classic' });
    this.worker.addEventListener('message', ({ data }) => this.receive(data as UiHostMessage));
    this.worker.addEventListener('error', (event) => {
      this.fail(new Error(event.message || 'UI worker failed'));
    });
    if (typeof window !== 'undefined') window.addEventListener('storage', this.onStorage);
  }

  get sessionId(): string {
    return this.session;
  }

  bindDirectRender(key: DirectBattleKey, port: MessagePort, submitSeed: number): Promise<boolean> {
    this.directHandshake?.finish(false);
    if (this.closed || key.session !== this.session) { port.close(); return Promise.resolve(false); }
    return new Promise(resolve => {
      const timer = setTimeout(() => this.unbindDirectRender(key), 1500);
      const finish = (ready: boolean) => {
        clearTimeout(timer);
        this.directHandshake = undefined;
        resolve(ready);
      };
      this.directHandshake = { key, finish };
      this.worker.postMessage({ protocol:UI_PROTOCOL, type:'bind-direct-render', key, port, submitSeed }, [port]);
    });
  }

  unbindDirectRender(key: DirectBattleKey): void {
    if (this.directHandshake && sameDirectBattle(this.directHandshake.key, key)) this.directHandshake.finish(false);
    if (!this.closed) this.worker.postMessage({ protocol:UI_PROTOCOL, type:'unbind-direct-render', key });
  }

  endlessRecords() {
    return this.progressStore.loadEndless(this.progressSlotId || undefined);
  }

  onMessage(listener: (message: UiHostMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(event: UiEvent): void {
    const envelope = { protocol: UI_PROTOCOL, session: this.session, type: 'event', event } as const;
    for (const listener of this.listeners) listener(envelope);
  }

  private retirePendingPacket(): void {
    if (this.pendingPacketState) releasePendingBattleRenderPacket(this.pendingPacketState);
    this.pendingPacketState = undefined;
  }

  private receive(message: UiHostMessage): void {
    if (message.protocol !== UI_PROTOCOL) return;
    if (message.type === 'ready') {
      this.session = message.session;
      const pending = this.pending.get(message.requestId);
      if (pending) pending.ready = message;
      return;
    }
    if (message.type === 'settled') {
      const pending = this.pending.get(message.requestId);
      if (!pending) return;
      this.pending.delete(message.requestId);
      (pending.resolve as (value: UiReadyMessage | UiLevelUpResult | true | void) => void)(pending.ready ?? message.levelUp ?? message.moreSteps);
      return;
    }
    if (message.type === 'disposed') {
      const pending = this.pending.get(message.requestId);
      if (pending) {
        this.pending.delete(message.requestId);
        (pending.resolve as (value: void) => void)();
      }
      return;
    }
    if (message.type === 'error') {
      if (message.requestId !== undefined) {
        const pending = this.pending.get(message.requestId);
        if (pending) {
          this.pending.delete(message.requestId);
          pending.reject(new Error(`${message.code}: ${message.message}`));
          return;
        }
      }
    }
    if (this.session && message.session && message.session !== this.session) return;
    if (message.type === 'audio-impact-repeats') {
      const { protocol,session,battleEpoch,frame,path } = message;
      for (const [id,emitter] of message.hits) {
        this.receive({protocol,session,type:'event',...(battleEpoch !== undefined && {battleEpoch}),
          event:{name:'audio-play',kind:'sfx',id,path,frame,...(emitter !== undefined && {emitter})}});
      }
      return;
    }
    if (message.type === 'visual-packet') {
      if (message.battleEpoch !== this.activeBattleEpoch) return;
      const events = (this.visualJournal ??= new BattleVisualJournal()).readPacket(message.rows, message.visualSequence);
      message = { protocol: UI_PROTOCOL, session: message.session, type: 'event',
        event: { name: 'visual-history', battleEpoch: message.battleEpoch, events } };
    }
    if (message.type === 'world-packet') {
      const { battleEpoch, eventSequence, visualSequence, stateAt, packet, packetBytes, leaseId, session,
        publishSteps, publishMode, publicationKind, publishedAt, packetKind, stepPoseCost } = message;
      const recycle = leaseId === undefined ? undefined : (returned: ArrayBuffer) => {
        if (!this.closed && returned.byteLength) this.worker.postMessage({
          protocol: UI_PROTOCOL, type: 'return-world-packet', session, leaseId, packet: returned,
        }, [returned]);
      };
      if (battleEpoch !== this.activeBattleEpoch || eventSequence <= this.lastWorldSequence) {
        recycle?.(packet);
        return;
      }
      const startedAt = stepPoseCost ? performance.now() : 0;
      const state = packetKind === 'step-pose' ? (this.stepPoseDecoder ??= new BattleStepPoseDecoder()).decode(packet, packetBytes) :
        packetKind === 'source-journal' ? (this.sourcePoseDecoder ??= new BattleSourcePoseDecoder()).decode(packet, packetBytes) :
          decodeBattlePacket(packet, packetBytes);
      const event = { name: 'world', state, battleEpoch, eventSequence, stateAt, wireBytes: packetBytes ?? packet.byteLength,
        ...(publishSteps !== undefined && { publishSteps }), ...(publishMode && { publishMode }),
        ...(publicationKind && { publicationKind }), ...(publishedAt !== undefined && { publishedAt }),
        ...(packetKind && { packetKind }), ...(stepPoseCost && { stepPoseCost: { ...stepPoseCost, decodeMs: performance.now() - startedAt } }) } as const;
      (this.visualJournal ??= new BattleVisualJournal()).associate(event.state, visualSequence);
      this.retirePendingPacket();
      if (packetKind) recycle?.(packet);
      else {
        if (recycle) this.pendingPacketState = event.state;
        rememberBattleRenderPacket(event.state, packet, packetBytes, recycle);
      }
      this.lastWorldSequence = eventSequence;
      if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('starfall:compact-world', { detail: event }));
      message = { type: 'event', protocol: UI_PROTOCOL, session: message.session, event };
    }
    if (message.type === 'event' && this.session && this.progressSlotId) {
      const event = message.event;
      if (event.name === 'direct-render-ready' || event.name === 'direct-render-fallback') {
        if (this.directHandshake && sameDirectBattle(this.directHandshake.key, event.key)) {
          this.directHandshake.finish(event.name === 'direct-render-ready');
        }
      } else if (event.name === 'visual-history-reset') {
        if (event.battleEpoch === this.activeBattleEpoch) {
          this.visualJournal = new BattleVisualJournal(event.baseSequence);
          this.sourcePoseDecoder = undefined;
        }
      } else if (event.name === 'visual-history') {
        if (event.battleEpoch === this.activeBattleEpoch) (this.visualJournal ??= new BattleVisualJournal()).append(event.events);
      } else if (event.name === 'clear-earned' && !this.stress) {
        const saved = this.progressStore.commitClear(event.stageId, this.progressSlotId, event.assisted ? 'assisted' : 'natural');
        if (!saved.persistent) this.notify({ name: 'progress-save-failed' });
      } else if (event.name === 'start-battle') {
        this.activeBattleEpoch = event.battleEpoch;
        this.retirePendingPacket();
        this.lastWorldSequence = 0;
        this.visualJournal = undefined;
        this.stepPoseDecoder = undefined;
        this.sourcePoseDecoder = undefined;
        if (event.battleEpoch !== undefined) this.battleEpoch = event.battleEpoch;
        this.stress = event.stress === true;
        this.endlessRun = event.stageId === ENDLESS_STAGE && !this.stress ? {
          runId: newRunId(), slotId: this.progressSlotId,
        } : null;
      } else if (event.name === 'settlement' && event.stageId === ENDLESS_STAGE && event.endless && this.endlessRun) {
        const { runId, slotId } = this.endlessRun;
        this.endlessRun = null;
        const saved = this.progressStore.commitEndless({
          version: 1, runId, ...event.endless, kills: event.kills, wave: event.wave, settledAt: Date.now(),
        }, slotId);
        this.notify({ name: 'endless-record', runId, source: event.endless.source, newRecord: saved.newRecord });
        if (!saved.persistent) this.notify({ name: 'progress-save-failed', endless: true });
      } else if (event.name === 'battle-close') {
        this.activeBattleEpoch = undefined;
        this.retirePendingPacket();
        this.visualJournal = undefined;
        this.stepPoseDecoder = undefined;
        this.sourcePoseDecoder = undefined;
        this.endlessRun = null;
        this.stress = false;
      }
    }
    for (const listener of this.listeners) listener(message);
  }

  private fail(error: Error): void {
    this.directHandshake?.finish(false);
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    this.closed = true;
    if (typeof window !== 'undefined') window.removeEventListener('storage', this.onStorage);
    this.worker.terminate();
  }

  private request(type: string, fields: Record<string, unknown>): Promise<never> {
    if (this.closed) return Promise.reject(new Error('OriginalUiClient is disposed'));
    const requestId = ++this.sequence;
    return new Promise((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject });
      const battle = this.workerBattleClock && (type === 'click' || type === 'presentation') ? { battleEpoch: this.battleEpoch } : {};
      this.worker.postMessage({ protocol: UI_PROTOCOL, type, requestId, ...battle, ...fields });
    });
  }

  init(options: OriginalUiInitOptions): Promise<UiReadyMessage> {
    if (this.closed) return Promise.reject(new Error('OriginalUiClient is disposed'));
    this.session = '';
    this.battleEpoch = 0;
    this.activeBattleEpoch = undefined;
    this.retirePendingPacket();
    this.lastWorldSequence = 0;
    this.visualJournal = undefined;
    this.stepPoseDecoder = undefined;
    this.sourcePoseDecoder = undefined;
    this.workerBattleClock = options.workerBattleClock === true;
    this.endlessRun = null;
    this.stress = false;
    this.progressSlotId = this.progressStore.listSlots().activeSlotId;
    const progress = this.progressStore.load(this.progressSlotId);
    const query = typeof window === 'undefined' ? undefined : new URLSearchParams(window.location.search);
    const requestedMode = query?.get('publishMode');
    const publishMode = options.publishMode ?? (requestedMode === 'pose' || requestedMode === 'step-pose' ? requestedMode : 'full');
    const querySteps = query?.get('publishSteps');
    const fields: Record<string, unknown> = {
      gameplay: options.gameplay === true,
      ruleTelemetry: options.ruleTelemetry ?? (typeof window !== 'undefined' &&
        new URLSearchParams(window.location.search).get('ruleTelemetry') === '1'),
      workerBattleClock: this.workerBattleClock,
      clockWake: query?.get('clockWake') === 'message' ? 'message' : 'timer',
      publishSteps: options.publishSteps ?? (querySteps === '4' ? 4 : querySteps === '2' || publishMode === 'pose' ? 2 : 4),
      publishMode,
      sourcePosePackets: options.sourcePosePackets ?? query?.get('sourcePosePackets') === '1',
      sourceFullPackets: options.sourceFullPackets ?? query?.get('sourceFullPackets') === '1',
      semanticDamage: options.semanticDamage ?? (typeof window !== 'undefined' &&
        new URLSearchParams(window.location.search).get('damageSemantic') === '1'),
      damageCommands: options.damageCommands ?? (typeof window !== 'undefined' &&
        new URLSearchParams(window.location.search).get('damageCommands') === '1'),
      linearCatapult: query?.get('linearCatapult') === '1',
      annisiCenterSnapshot: query?.get('annisiCenterSnapshot') === '1',
      buffTargetUidSnapshot: query?.get('buffTargetUidSnapshot') === '1',
      emptyTargetClear: query?.get('emptyTargetClear') === '1',
      scalarRangeGeometry: query?.get('rangeGeometry') === 'scalar',
      linkedBuffLedger: query?.get('buffLedger') === 'linked',
      leanUnitMaintenance: query?.get('unitMaintenance') === 'lean',
      weakSummonStorage: query?.get('summonStorage') === 'weak',
      buffDispatch: query?.get('buffDispatch') === 'indexed' ? 'indexed' : 'original',
      compactWorldPackets: options.compactWorldPackets ?? (typeof window !== 'undefined' &&
        new URLSearchParams(window.location.search).get('worldPacket') === 'compact'),
      trailHistoryDelta: query?.get('trailHistory') === 'delta',
      audioImpactRepeats: query?.get('audioImpactRepeats') === '1',
      worldPacketPool: options.worldPacketPool ?? (typeof window !== 'undefined' &&
        new URLSearchParams(window.location.search).get('worldPacketPool') === '1'),
      directBattleRender: query?.get('worldLink') === 'direct',
      activityStartStamp: options.activityStartStamp,
      serverNowStamp: options.serverNowStamp,
      clearedStageIds: progress.clearedStageIds,
      assistedStageIds: progress.assistedStageIds,
      allUnlocked: progress.allUnlocked,
    };
    if (typeof document !== 'undefined') fields['baseUrl'] = assetUrl('').href;
    return this.request('init', fields) as Promise<UiReadyMessage>;
  }

  click(componentId: number, battleEpoch?: number): Promise<void> {
    return this.request('click', { session: this.session, componentId, ...(battleEpoch !== undefined && { battleEpoch }) });
  }

  tick(ms: number, stepBudget?: number, resume = false, timeScale?: number): Promise<true | undefined> {
    return this.request('presentation', { session: this.session, signal: { kind: 'tick', ms, stepBudget, resume, timeScale } });
  }

  startStress(): Promise<void> {
    return this.request('presentation', { session: this.session, signal: { kind: 'start-stress' } });
  }

  finishStress(): Promise<void> {
    return this.request('presentation', { session: this.session, signal: { kind: 'finish-stress' } });
  }

  async levelUp(): Promise<UiLevelUpResult> {
    const result = await this.request('presentation', { session: this.session, signal: { kind: 'debug-level' } }) as UiLevelUpResult | undefined;
    if (!result) throw new Error('战斗未返回调试结果。');
    return result;
  }

  background(): Promise<void> {
    return this.request('presentation', { session: this.session, signal: { kind: 'background' } });
  }

  environment(hidden: boolean, settings: boolean): Promise<void> {
    return this.request('presentation', { session: this.session, signal: { kind: 'environment', hidden, settings } });
  }

  presentationReady(battleEpoch: number): Promise<void> {
    return this.request('presentation', { session: this.session, battleEpoch, signal: { kind: 'presentation-ready' } });
  }

  windowShown(rootId: number, battleEpoch?: number): Promise<void> {
    return this.request('presentation', { session: this.session, ...(battleEpoch !== undefined && { battleEpoch }), signal: { kind: 'shown', rootId } });
  }

  transition(playId: number, label?: string, battleEpoch?: number): Promise<void> {
    return this.request('presentation', { session: this.session, ...(battleEpoch !== undefined && { battleEpoch }), signal: { kind: 'transition', playId, label } });
  }

  async dispose(): Promise<void> {
    if (this.closed) return;
    this.directHandshake?.finish(false);
    try {
      await this.request('dispose', {});
    } finally {
      this.closed = true;
      if (typeof window !== 'undefined') window.removeEventListener('storage', this.onStorage);
      this.worker.terminate();
    }
  }
}
