import type { RuleState } from '../../src/engine/protocol';
import { decodeBattlePacket, readBattlePacketHeader } from './battle-packet';
import { BattleSourcePoseDecoder } from './battle-source-pose-wire';
import { BattleTrailDeltaDecoder, readBattleVisualEvents, type BattleVisualEvent } from './battle-visual-history';
import type { UiWorldPublication } from './protocol';

export interface DirectBattleKey { session: string; stageId: number; epoch: number; route: number }

export interface DirectPose extends UiWorldPublication {
  id: number;
  submitId: number;
  frame: number;
  packet: ArrayBuffer;
  packetBytes?: number;
  packetKind?: 'source-journal';
  leaseId?: number;
  visualSequence: number;
  eventSequence?: number;
  stateAt?: number;
}

export interface DirectDrawReceipt extends UiWorldPublication {
  key: DirectBattleKey;
  submitId: number;
  frame: number;
  paused: boolean;
  speedIndex: number | null;
  at: number;
  drawStartedAt: number;
  receivedAt: number;
  drawSequence: number;
  visualSequence: number;
  eventSequence?: number;
  stateAt?: number;
  counts: { opponents: number; live: number; dead: number; projectiles: number; effects: number; kills: number };
}

export type DirectToRender = { key: DirectBattleKey } & (
  | { kind: 'connect'; visualBase: number }
  | { kind: 'visuals'; events: BattleVisualEvent[] }
  | { kind: 'visual-packet'; rows: string; visualSequence: number }
  | { kind: 'suspend'; suspended: boolean }
  | { kind: 'boundary' }
  | { kind: 'pose'; pose: DirectPose }
  | { kind: 'end' }
);

export type DirectToRules = { key: DirectBattleKey } & (
  | { kind: 'ready' }
  | { kind: 'done'; id: number; packet?: ArrayBuffer }
  | { kind: 'graphics'; lost: boolean }
  | { kind: 'fault'; reason: string }
  | { kind: 'ended' }
);

export function sameDirectBattle(a: DirectBattleKey, b: DirectBattleKey): boolean {
  return a.session === b.session && a.stageId === b.stageId && a.epoch === b.epoch && a.route === b.route;
}

export function readDirectHeader(packet: ArrayBuffer, packetBytes: number | undefined, sourceJournal: boolean) {
  if (!sourceJournal) return readBattlePacketHeader(packet, packetBytes);
  const view = new DataView(packet, 0, packetBytes ?? packet.byteLength);
  if (view.getUint32(0,true) !== 0x31504a53) throw new Error('Expected a source-journal packet');
  let at = 16;
  const strings = view.getUint16(14,true);
  for (let i = 0; i < strings; i++) at += 2 + view.getUint16(at,true);
  const stageId = view.getUint32(at,true), flags = view.getUint8(at + 12);
  at += 33;
  for (let field = 0; field < 4; field++) if (flags & (1 << field)) at += 8;
  return { stageId, frame:view.getUint32(8,true), paused:Boolean(flags & 32),
    speedIndex:flags & 16 ? view.getFloat64(at,true) : null };
}

type VisualPacket = { rows: string; visualSequence: number };
const startupAckTimeoutMs = 1000;
export class DirectVisualTape {
  private blocks: { frame: number; base: number; packets: VisualPacket[] }[] = [];
  private through = 0;

  get baseSequence(): number { return this.blocks[0]?.base ?? this.through; }

  append(packet: VisualPacket, frame: number, checkpoint?: number): void {
    if (!this.blocks.length || checkpoint !== undefined) this.blocks.push({ frame:checkpoint ?? 0, base:this.through, packets:[] });
    this.blocks.at(-1)!.packets.push(packet);
    this.through = packet.visualSequence;
    while (this.blocks.length > 1 && this.blocks[1]!.frame < frame - 150) this.blocks.shift();
  }

  *packets(after = this.baseSequence): Iterable<VisualPacket> {
    for (const block of this.blocks) for (const packet of block.packets) if (packet.visualSequence > after) yield packet;
  }

  reset(): void { this.blocks.length = 0; this.through = 0; }
}

export function trimVisualRecovery(history: BattleVisualEvent[], frame: number): void {
  const oldestFrame = frame - 150; // The original mesh renderer keeps five seconds of trajectory.
  const firstCurrent = history.findIndex(event => event.frame >= oldestFrame);
  let keep = (firstCurrent === -1 ? history.length : firstCurrent) - 1;
  if (keep <= 0) return;
  const precedingFrame = history[keep]!.frame;
  while (keep > 0 && history[keep - 1]!.frame === precedingFrame) keep--;
  history.splice(0, keep);
}

export class DirectBattleSource {
  private ready = false;
  private closing = false;
  private waiting: DirectPose | undefined;
  private startupSnapshot: { id: number; visualSequence: number; bytes: Uint8Array; sentAt: number } | undefined;
  private readonly inFlight = new Map<number, { leaseId?: number; bytes: number }>();
  private inFlightBytes = 0;
  private contextLost = false;
  private recoveryBacklog = false;
  private forwarded = 0;
  private superseded = 0;

  constructor(readonly key: DirectBattleKey,
    private readonly send: (message: DirectToRender, transfer?: Transferable[]) => void,
    private readonly recycle: (leaseId: number, packet: ArrayBuffer, returnedByOwner: boolean) => void,
    private readonly onFault: (reason: string) => void,
    private readonly onReady?: () => void,
    private readonly onEnded?: () => void,
    private readonly abandonLease?: (leaseId: number) => void,
    private readonly reliableStream = false) {}

  get active(): boolean { return this.ready && !this.closing; }
  get statistics() { return { forwarded: this.forwarded, superseded: this.superseded }; }

  start(visualBase: number): void { this.send({ key: this.key, kind: 'connect', visualBase }); }

  receive(message: DirectToRules): void {
    if (!sameDirectBattle(this.key, message.key)) return;
    if (message.kind === 'done') {
      const loan = this.inFlight.get(message.id);
      if (!loan) return;
      if (loan.leaseId !== undefined) {
        if (message.packet) this.recycle(loan.leaseId, message.packet, true);
        else this.abandonLease?.(loan.leaseId);
      }
      this.inFlight.delete(message.id);
      this.inFlightBytes -= loan.bytes;
      if (!this.contextLost && this.inFlight.size < 32) this.recoveryBacklog = false;
      this.flush();
    } else if (message.kind === 'graphics' && this.active) {
      this.contextLost = message.lost;
      this.recoveryBacklog = message.lost || this.inFlight.size >= 32;
    } else if (message.kind === 'ready' && !this.ready && !this.closing) {
      this.ready = true;
      this.onReady?.();
    } else if (message.kind === 'fault' && !this.closing) {
      this.close();
      this.onFault(message.reason);
    } else if (message.kind === 'ended' && this.closing) this.onEnded?.();
  }

  visuals(events: BattleVisualEvent[]): void {
    if (this.active) this.send({ key: this.key, kind: 'visuals', events });
  }

  visualPacket(rows: string, visualSequence: number): void {
    if (this.active) this.send({ key: this.key, kind: 'visual-packet', rows, visualSequence });
  }

  boundary(): void {
    this.startupSnapshot = undefined;
    if (this.active) this.send({ key: this.key, kind: 'boundary' });
  }

  offer(pose: DirectPose): boolean {
    if (!this.active) return false;
    // A source journal is a chained delta. Drop paints after decode, never these packets.
    if (this.reliableStream || pose.packetKind === 'source-journal') {
      // The UI clock can publish many independent copies before native frame one.
      const startup = pose.frame === 0 && pose.publicationKind === 'full' && !pose.packetKind
        ? new Uint8Array(pose.packet, 0, pose.packetBytes ?? pose.packet.byteLength) : undefined;
      const previous = this.startupSnapshot;
      if (startup && previous && pose.visualSequence === previous.visualSequence && equalBytes(startup, previous.bytes)) {
        if (this.inFlight.has(previous.id) && performance.now() - previous.sentAt >= startupAckTimeoutMs) {
          return this.reject(`Direct renderer timed out acknowledging frame-zero snapshot ${previous.id} (${previous.bytes.byteLength} bytes)`);
        }
        this.superseded++;
        if (pose.leaseId !== undefined) this.recycle(pose.leaseId, pose.packet, false);
        return true;
      }
      this.startupSnapshot = undefined;
      const limit = this.recoveryBacklog ? 128 : 32;
      if (this.inFlight.size >= limit || this.inFlightBytes + pose.packet.byteLength > 4 * 1024 * 1024) {
        return this.reject(`Direct source journal exceeded its bounded transfer backlog (${this.inFlight.size} packets, ${this.inFlightBytes} bytes)`);
      }
      if (startup) this.startupSnapshot = { id: pose.id, visualSequence: pose.visualSequence,
        bytes: startup.slice(), sentAt: performance.now() };
      this.transfer(pose);
      return true;
    }
    if (this.waiting) this.superseded++;
    this.recycleWaiting();
    this.waiting = pose;
    this.flush();
    return true;
  }

  close(): void {
    if (this.closing) return;
    this.closing = true;
    this.startupSnapshot = undefined;
    this.recycleWaiting();
    this.send({ key: this.key, kind: 'end' });
  }

  disconnect(): void {
    const failed = !this.closing;
    this.closing = true;
    this.startupSnapshot = undefined;
    this.recycleWaiting();
    for (const loan of this.inFlight.values()) if (loan.leaseId !== undefined) this.abandonLease?.(loan.leaseId);
    this.inFlight.clear();
    this.inFlightBytes = 0;
    if (failed) this.onFault('Direct renderer port closed');
  }

  private reject(reason: string): false {
    this.close();
    this.onFault(reason);
    return false;
  }

  private recycleWaiting(): void {
    const waiting = this.waiting;
    this.waiting = undefined;
    if (waiting?.leaseId !== undefined) this.recycle(waiting.leaseId, waiting.packet, false);
  }

  private flush(): void {
    if (!this.active || this.inFlight.size || !this.waiting) return;
    const pose = this.waiting;
    this.waiting = undefined;
    this.transfer(pose);
  }

  private transfer(pose: DirectPose): void {
    const bytes = pose.packet.byteLength;
    this.send({ key: this.key, kind: 'pose', pose }, [pose.packet]);
    this.forwarded++;
    this.inFlight.set(pose.id, { bytes, ...(pose.leaseId !== undefined && { leaseId: pose.leaseId }) });
    this.inFlightBytes += bytes;
  }
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let at = 0; at < a.length; at++) if (a[at] !== b[at]) return false;
  return true;
}

export class DirectBattleSink {
  private connected = false;
  private retired = false;
  private visualThrough = 0;
  private drawnThrough = 0;
  private drawSequence = 0;
  private lastPaintedId = 0;
  private suspended = false;
  private contextLost = false;
  private awaitingRestoredPaint = false;
  private repaintHistory = false;
  private cancelPaint: (() => void) | undefined;
  private readonly sourceDecoder = new BattleSourcePoseDecoder();
  private readonly trailDecoder = new BattleTrailDeltaDecoder();
  private readonly history: BattleVisualEvent[] = [];
  private latest: { state: RuleState; receivedAt: number; metadata: Omit<DirectPose, 'packet'> } | undefined;

  constructor(readonly key: DirectBattleKey,
    private readonly send: (message: DirectToRules, transfer?: Transferable[]) => void,
    private readonly draw: (state: RuleState, history: readonly BattleVisualEvent[], submitId: number) => number | undefined,
    private readonly submitted: (receipt: DirectDrawReceipt) => void,
    private readonly schedule?: (paint: () => void) => () => void) {}

  receive(message: DirectToRender): void {
    if (!sameDirectBattle(this.key, message.key)) return;
    try {
      if (message.kind === 'end') {
        this.retire();
        this.send({ key: this.key, kind: 'ended' });
      } else if (message.kind === 'connect' && !this.connected && !this.retired) {
        this.connected = true;
        this.visualThrough = this.drawnThrough = message.visualBase;
        this.send({ key: this.key, kind: 'ready' });
      } else if ((message.kind === 'visuals' || message.kind === 'visual-packet') && this.connected && !this.retired) {
        const events = message.kind === 'visuals' ? message.events : readBattleVisualEvents(message.rows, this.trailDecoder);
        if (message.kind === 'visual-packet' && events.at(-1)?.sequence !== message.visualSequence) throw new Error('Incomplete direct visual packet');
        this.append(events);
      } else if (message.kind === 'suspend') {
        this.setSuspended(message.suspended);
      } else if (message.kind === 'boundary') {
        this.cancelPaint?.();
        this.cancelPaint = undefined;
        this.latest = undefined;
      } else if (message.kind === 'pose') {
        const { pose } = message;
        const { packet, ...metadata } = pose;
        try {
          if (!this.connected || this.retired || (this.latest && this.latest.metadata.id >= pose.id)) return;
          if (pose.visualSequence > this.visualThrough) throw new Error('Direct pose arrived before its visual history');
          const state = pose.packetKind === 'source-journal' ? this.sourceDecoder.decode(packet, pose.packetBytes) :
            decodeBattlePacket(packet, pose.packetBytes);
          if (state.stageId !== this.key.stageId || state.fixedFrame !== pose.frame) throw new Error('Direct pose has the wrong native stage or frame');
          this.latest = { state, metadata, receivedAt: performance.timeOrigin + performance.now() };
          this.schedulePaint();
        } finally {
          const done = { key: this.key, kind: 'done' as const, id: pose.id };
          if (pose.leaseId === undefined) this.send(done);
          else this.send({ ...done, packet }, [packet]);
        }
      }
    } catch (error) {
      this.fault(error);
    }
  }

  restore(): void {
    try {
      this.repaintHistory = true;
      this.schedulePaint();
    }
    catch (error) { this.fault(error); }
  }

  setSuspended(suspended: boolean): void {
    this.suspended = suspended;
    if (suspended) {
      this.cancelPaint?.();
      this.cancelPaint = undefined;
    } else this.schedulePaint();
  }

  setGraphicsLost(lost: boolean): void {
    if (this.retired || this.contextLost === lost) return;
    this.contextLost = lost;
    if (lost) {
      this.awaitingRestoredPaint = false;
      if (this.connected) this.send({kind:'graphics',key:this.key,lost:true});
      this.cancelPaint?.();
      this.cancelPaint = undefined;
    } else {
      // The first draw on rebuilt graphics can still occupy the render Worker.
      // The source keeps its bounded recovery reserve until that draw returns.
      this.awaitingRestoredPaint = this.connected;
      this.restore();
    }
  }

  private fault(error: unknown): void {
    this.retire();
    this.send({ key: this.key, kind: 'fault', reason: error instanceof Error ? error.message : String(error) });
  }

  retire(): void {
    this.retired = true;
    this.awaitingRestoredPaint = false;
    this.cancelPaint?.();
    this.cancelPaint = undefined;
    this.history.length = 0;
    this.latest = undefined;
  }

  private append(events: BattleVisualEvent[]): void {
    for (const event of events) {
      if (event.sequence !== this.visualThrough + 1) throw new Error('Direct renderer missed a visual event');
      this.visualThrough = event.sequence;
      this.history.push(event);
    }
  }

  private schedulePaint(): void {
    if (this.retired || this.suspended || this.contextLost || this.cancelPaint || !this.latest) return;
    const paint = () => {
      const restoring = this.repaintHistory;
      this.repaintHistory = false;
      this.paint(restoring);
    };
    if (!this.schedule) { paint(); return; }
    this.cancelPaint = this.schedule(() => {
      this.cancelPaint = undefined;
      try { paint(); }
      catch (error) { this.fault(error); }
    });
  }

  private paint(restoring: boolean): void {
    if (!this.latest || this.retired || this.suspended || this.contextLost) return;
    const { state, metadata, receivedAt } = this.latest;
    if (!restoring && metadata.id <= this.lastPaintedId) return;
    // append enforces contiguous sequences. A failed draw keeps its watermark,
    // and restoration must also replay the already drawn part of the history.
    const firstSequence = this.history[0]?.sequence ?? this.visualThrough + 1;
    const from = restoring ? 0 : Math.max(0, this.drawnThrough + 1 - firstSequence);
    const through = Math.max(0, metadata.visualSequence + 1 - firstSequence);
    const events = this.history.slice(from, through);
    const drawStartedAt = performance.timeOrigin + performance.now();
    const at = this.draw(state, events, metadata.submitId);
    if (at === undefined) return;
    if (this.awaitingRestoredPaint) {
      this.awaitingRestoredPaint = false;
      this.send({kind:'graphics',key:this.key,lost:false});
    }
    this.lastPaintedId = metadata.id;
    this.drawnThrough = metadata.visualSequence;
    trimVisualRecovery(this.history, state.fixedFrame);
    let live = 0, dead = 0;
    for (const unit of state.units) if (unit.camp === 2) {
      if (unit.stateName === 'DEAD') dead++;
      else live++;
    }
    const { submitId, visualSequence, eventSequence, stateAt, publishSteps, publishMode, publicationKind, publishedAt } = metadata;
    this.submitted({ key: this.key, submitId, at, drawStartedAt, receivedAt, drawSequence: ++this.drawSequence,
      visualSequence, frame: state.fixedFrame, paused: state.paused, speedIndex: state.speedIndex,
      ...(eventSequence !== undefined && { eventSequence }), ...(stateAt !== undefined && { stateAt }),
      ...(publishSteps !== undefined && { publishSteps }), ...(publishMode && { publishMode }),
      ...(publicationKind && { publicationKind }), ...(publishedAt !== undefined && { publishedAt }),
      counts: { opponents: live + dead, live, dead, projectiles: state.bullets?.length ?? 0,
        effects: state.effects?.length ?? 0, kills: state.killEnemyCount } });
  }
}
