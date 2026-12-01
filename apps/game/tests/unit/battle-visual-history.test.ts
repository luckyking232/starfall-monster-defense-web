import { expect, test } from 'vitest';
import type { RuleState } from '../../src/engine/protocol';
import { BattleVisualJournal, takeBattleVisualHistory } from '../../runtime/ui/battle-visual-history';

function snapshot(fixedFrame: number): RuleState {
  return { fixedFrame, stageId: 78000021, curMonsterWave: 1, killEnemyCount: 0, curLevel: null, curExp: null,
    selfHp: null, selfMaxHp: null, speedIndex: 2, elapsedMs: 0, paused: false, terminal: null, choice: null, units: [] };
}

test('replacing a pose keeps the entire preceding visual batch in order', () => {
  const journal = new BattleVisualJournal();
  const first = snapshot(12);
  const next = snapshot(14);
  const begin = { kind: 'effect-begin', frame: 12, sequence: 1, instance: 44 } as const;
  const end = { kind: 'effect-end', frame: 12, sequence: 2, instance: 44 } as const;
  const trail = { kind: 'trail-frame', frame: 14, sequence: 3, models: [] } as const;
  journal.append([begin, end]);
  journal.associate(first, 2);
  journal.append([{ ...trail, models: [] }]);
  journal.associate(next, 3);
  expect(takeBattleVisualHistory(next)).toEqual([begin, end, trail]);
  expect(takeBattleVisualHistory(first)).toEqual([]);
});

test('missing visual messages prevent a newer pose from passing the watermark', () => {
  const journal = new BattleVisualJournal();
  const state = snapshot(14);
  expect(() => journal.associate(state, 2)).toThrow(/ahead/);
  expect(() => journal.append([{ kind: 'unit-death', uid: 8, frame: 12, sequence: 2 }])).toThrow(/out-of-order/);
});
