import { expect, test } from 'vitest';
import type { RuleState } from '../../src/engine/protocol';
import { battlePosePair, sampleBattlePose, type PublishedBattlePose } from '../../src/presentation/battle-interpolation';

function pose(frame: number, at: number, x: number): PublishedBattlePose {
  const model = { instance: 7, path: 'original-mover', clip: 'Move', time: frame / 30, order: 123,
    position: { x, y: 4, z: 2 }, scale: { x: 1, y: 1, z: 1 } };
  const state: RuleState = { fixedFrame: frame, stageId: 1, killEnemyCount: 0, curMonsterWave: 1,
    curLevel: 1, curExp: 0, selfHp: 100, selfMaxHp: 100, speedIndex: 2, elapsedMs: 0, paused: false, terminal: null,
    choice: null, units: [{ uid: 10, cardId: 1, x, y: 4, z: 2, camp: 2, flipped: false, stateName: 'MOVE', model }],
    bullets: [], effects: [] };
  return { state, at, publishedAt: at, battleEpoch: 1, publishSteps: 2 };
}

test('interpolates verified unit transforms within one observed publication period', () => {
  const from = pose(10, 1000, 2), to = pose(12, 1032, 4);
  const pair = battlePosePair(from, to);
  expect(pair?.delayMs).toBe(32);
  const sample = sampleBattlePose(pair!, 1048);
  expect(sample?.displayFrame).toBe(11);
  expect(sample?.state.fixedFrame).toBe(12);
  expect(sample?.state.units[0]?.model?.position.x).toBe(3);
  expect(sample?.state.units[0]?.model?.time).toBe(to.state.units[0]?.model?.time);
  expect(sample?.state.bullets).toBe(to.state.bullets);
  expect(sample?.state.effects).toBe(to.state.effects);
});

test('leaves paused, stale, nonadjacent and repeated static states to their authoritative pose', () => {
  const from = pose(10, 1000, 2), to = pose(12, 1032, 4);
  const pair = battlePosePair(from, to)!;
  expect(sampleBattlePose(pair, 1031)).toBeUndefined();
  expect(sampleBattlePose(pair, 1064)).toBeUndefined();
  expect(sampleBattlePose(pair, 2000)).toBeUndefined();
  expect(battlePosePair(from, pose(14, 1032, 4))).toBeUndefined();
  expect(battlePosePair(from, pose(12, 1100, 4))).toBeUndefined();
  expect(battlePosePair(from, pose(12, 1032, 2))).toBeUndefined();
  expect(battlePosePair(from, { ...to, state: { ...to.state, paused: true } })).toBeUndefined();
  expect(battlePosePair(from, { ...to, battleEpoch: 2 })).toBeUndefined();
});

test('keeps original positions around birth, death, freeze, pose order, and clip boundaries', () => {
  const from = pose(10, 1000, 2), to = pose(12, 1032, 4);
  const unit = to.state.units[0]!, model = unit.model!;
  const unitCases = [
    { ...unit, stateName: 'BEAT_BACK' }, { ...unit, uid: 42 }, { ...unit, flipped: true },
    { ...unit, model: { ...model, instance: 99 } }, { ...unit, model: { ...model, clip: 'Dead' } },
    { ...unit, model: { ...model, order: 789 } }, { ...unit, model: { ...model, time: 10 / 30 } },
    { ...unit, model: { ...model, position: { ...model.position, z: 3 } } },
  ];
  for (const boundary of unitCases) {
    expect(battlePosePair(from, { ...to, state: { ...to.state, units: [boundary] } })).toBeUndefined();
  }
  expect(battlePosePair(from, { ...to, state: { ...to.state, killEnemyCount: 1 } })).toBeUndefined();
  expect(battlePosePair(from, { ...to, state: { ...to.state, selfHp: 99 } })).toBeUndefined();
  expect(battlePosePair(from, { ...to, state: { ...to.state,
    effects: [{ ...model, path: 'original/minigame022_10000118_frost.prefab' }] } })).toBeUndefined();
});
