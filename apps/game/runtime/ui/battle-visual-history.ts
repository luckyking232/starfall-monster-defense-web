import type { RuleState } from '../../src/engine/protocol';
import type { NativeModel } from '../../src/presentation/native-world';
import type { Point3 } from '../../src/presentation/orthographic';
import { decodeBattleModel, type WireModel } from './battle-snapshot';

interface VisualBoundary {
  frame: number;
  sequence: number;
}

export type BattleVisualEvent = VisualBoundary & (
  | { kind: 'effect-begin' | 'effect-end'; instance: number; model?: NativeModel }
  | { kind: 'unit-death'; uid: number; instance?: number }
  | { kind: 'trail-frame'; models: NativeModel[] | ProjectedTrailSample[] }
);

export interface ProjectedTrailSample {
  instance: number;
  path: string;
  position: Point3;
  age: number;
  sampleVisible: boolean;
}

type TrailAddition = [instance: number, path: string, bornFrame: number, sampleVisible: boolean, x: number, y: number, z: number];
type TrailChange = [instance: number, sampleVisible: boolean, x: number, y: number, z: number];
type TrailAge = [elapsedSteps: number, seconds: number];
type TrailDelta = [kind: 'trail-delta', frame: number, sequence: number, removed: number[],
  changed: (TrailAddition | TrailChange)[], ages: TrailAge[], checkpoint?: true];

type VisualRow =
  | [kind: 'effect-begin' | 'effect-end', frame: number, sequence: number, instance: number, model: WireModel | false]
  | [kind: 'unit-death', frame: number, sequence: number, uid: number, instance: number | false]
  | [kind: 'trail-frame', frame: number, sequence: number, models: WireModel[]]
  | TrailDelta;

export class BattleTrailDeltaDecoder {
  private readonly active = new Map<number, Omit<ProjectedTrailSample, 'age'> & { bornFrame: number }>();
  private readonly ages = new Map<number, number>();
  private orderedInstances: number[] = [];

  decode([, frame, sequence, removed, changes, ages, checkpoint]: TrailDelta): BattleVisualEvent {
    if (checkpoint) {
      this.active.clear();
      this.ages.clear();
      this.orderedInstances = [];
    }
    for (const [elapsedSteps, seconds] of ages) this.ages.set(elapsedSteps, seconds);
    let membershipChanged = removed.length > 0;
    for (const instance of removed) {
      if (!this.active.delete(instance)) throw new Error('Removal of unknown trail instance');
    }
    for (const change of changes) {
      if (change.length === 7) {
        const [instance, path, bornFrame, sampleVisible, x, y, z] = change;
        if (!this.active.has(instance)) membershipChanged = true;
        this.active.set(instance, { instance, path, bornFrame, sampleVisible, position: { x, y, z } });
      } else {
        const [instance, sampleVisible, x, y, z] = change;
        const previous = this.active.get(instance);
        if (!previous) throw new Error('Update for unknown trail instance');
        previous.sampleVisible = sampleVisible;
        previous.position = { x, y, z };
      }
    }
    if (membershipChanged) this.orderedInstances = [...this.active.keys()].sort((a, b) => a - b);
    // Returned samples can outlive the current packet in the visual journal while a paint is coalesced.
    const models = this.orderedInstances.map(instance => {
      const { path, position, sampleVisible, bornFrame } = this.active.get(instance)!;
      const age = this.ages.get(Math.max(0, frame - bornFrame));
      if (age === undefined) throw new Error('Missing native trail age');
      return { instance, path, age, position, sampleVisible };
    });
    return { kind: 'trail-frame', frame, sequence, models };
  }
}

export function readBattleVisualEvents(raw: string, trailDelta?: BattleTrailDeltaDecoder): BattleVisualEvent[] {
  return decodeVisualRows(JSON.parse(raw) as VisualRow[], trailDelta);
}

function decodeVisualRows(rows: readonly VisualRow[], trailDelta?: BattleTrailDeltaDecoder): BattleVisualEvent[] {
  return rows.map(row => {
    if (row[0] === 'trail-delta') {
      if (!trailDelta) throw new Error('Missing battle trail delta decoder');
      return trailDelta.decode(row);
    }
    const [kind, frame, sequence, value, detail] = row;
    if (kind === 'trail-frame') return { kind, frame, sequence, models: value.map(decodeBattleModel) };
    if (kind === 'unit-death') return { kind, frame, sequence, uid: value, ...(detail !== false && { instance: detail }) };
    return { kind, frame, sequence, instance: value, ...(detail !== false && { model: decodeBattleModel(detail) }) };
  });
}

const cursors = new WeakMap<RuleState, { journal: BattleVisualJournal; sequence: number }>();

export class BattleVisualJournal {
  private readonly pending: BattleVisualEvent[] = [];
  private readonly trailDelta = new BattleTrailDeltaDecoder();
  constructor(private sequence = 0) {}

  readPacket(raw: string, through: number): BattleVisualEvent[] {
    const rows = JSON.parse(raw) as VisualRow[];
    if (rows.at(-1)?.[2] !== through) throw new Error('Incomplete battle visual history');
    if (rows.some((row, index) => row[2] !== this.sequence + index + 1)) {
      throw new Error('Missing or out-of-order battle visual event');
    }
    return decodeVisualRows(rows, this.trailDelta);
  }

  append(events: BattleVisualEvent[]): void {
    for (const event of events) {
      if (event.sequence !== this.sequence + 1) throw new Error('Missing or out-of-order battle visual event');
      this.sequence = event.sequence;
      this.pending.push(event);
    }
  }

  associate(state: RuleState, sequence: number): void {
    if (sequence !== this.sequence) throw new Error('Battle snapshot arrived ahead of its visual events');
    cursors.set(state, { journal: this, sequence });
  }

  take(through: number): BattleVisualEvent[] {
    const index = this.pending.findIndex(event => event.sequence > through);
    return this.pending.splice(0, index === -1 ? this.pending.length : index);
  }
}

/** A coalesced state can be dropped without dropping events up to its successor's watermark. */
export function takeBattleVisualHistory(state: RuleState): BattleVisualEvent[] {
  const cursor = cursors.get(state);
  cursors.delete(state);
  return cursor?.journal.take(cursor.sequence) ?? [];
}
