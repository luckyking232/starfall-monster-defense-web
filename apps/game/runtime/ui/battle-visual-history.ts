import type { RuleState } from '../../src/engine/protocol';
import type { NativeModel } from '../../src/presentation/native-world';
import { decodeBattleModel, type WireModel } from './battle-snapshot';

interface VisualBoundary {
  frame: number;
  sequence: number;
}

export type BattleVisualEvent = VisualBoundary & (
  | { kind: 'effect-begin' | 'effect-end'; instance: number; model?: NativeModel }
  | { kind: 'unit-death'; uid: number; instance?: number }
  | { kind: 'trail-frame'; models: NativeModel[] }
);

type VisualRow =
  | [kind: 'effect-begin' | 'effect-end', frame: number, sequence: number, instance: number, model: WireModel | false]
  | [kind: 'unit-death', frame: number, sequence: number, uid: number, instance: number | false]
  | [kind: 'trail-frame', frame: number, sequence: number, models: WireModel[]];

export function readBattleVisualEvents(raw: string): BattleVisualEvent[] {
  const rows = JSON.parse(raw) as VisualRow[];
  return rows.map(row => {
    const [kind, frame, sequence, value, detail] = row;
    if (kind === 'trail-frame') return { kind, frame, sequence, models: value.map(decodeBattleModel) };
    if (kind === 'unit-death') return { kind, frame, sequence, uid: value, ...(detail !== false && { instance: detail }) };
    return { kind, frame, sequence, instance: value, ...(detail !== false && { model: decodeBattleModel(detail) }) };
  });
}

const cursors = new WeakMap<RuleState, { journal: BattleVisualJournal; sequence: number }>();

export class BattleVisualJournal {
  private readonly pending: BattleVisualEvent[] = [];
  private sequence = 0;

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
