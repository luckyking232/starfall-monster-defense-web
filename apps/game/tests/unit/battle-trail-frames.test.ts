import { expect, test } from 'vitest';
import { BattleVisualJournal } from '../../runtime/ui/battle-visual-history';
import type { RuleState } from '../../src/engine/protocol';
import { takeBattleTrailFrames } from '../../src/presentation/battle-trail-frames';

test('keeps tracked turns and disappearance from the native step stream in source order', () => {
  const state = { fixedFrame: 12, units: [] } as unknown as RuleState;
  const model = { path: 'trail', scale: { x: 1, y: 1, z: 1 }, order: 15, time: 1, instance: 10, age: 0.1 };
  const first = { ...model, position: { x: 2, y: 1, z: 0 } };
  const turn = { ...model, age: 0.13, position: { x: 2, y: 9, z: 0 } };
  const journal = new BattleVisualJournal();
  journal.append([
    { kind: 'effect-begin', frame: 10, sequence: 1, instance: 10, model: first },
    { kind: 'trail-frame', frame: 10, sequence: 2, models: [first] },
    { kind: 'trail-frame', frame: 11, sequence: 3, models: [turn] },
    { kind: 'effect-end', frame: 12, sequence: 4, instance: 10 },
    { kind: 'trail-frame', frame: 12, sequence: 5, models: [] },
  ]);
  journal.associate(state, 5);
  expect(takeBattleTrailFrames(state)).toEqual([
    { fixedFrame: 10, models: [first] }, { fixedFrame: 11, models: [turn] }, { fixedFrame: 12, models: [] },
  ]);
  expect(takeBattleTrailFrames(state)).toEqual([]);
});
