import { expect, test } from 'vitest';
import { BattleTrailDeltaDecoder, BattleVisualJournal, readBattleVisualEvents } from '../../runtime/ui/battle-visual-history';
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

test('delta frames preserve every ordered sample, exact Lua ages and the scale sampling gate', () => {
  const trailDecoder = new BattleTrailDeltaDecoder();
  const journal = new BattleVisualJournal();
  const first = { fixedFrame: 10, units: [] } as unknown as RuleState;
  const latest = { fixedFrame: 14, units: [] } as unknown as RuleState;
  journal.append(readBattleVisualEvents(
    '[["trail-delta",10,1,[],[[4,"moving",10,true,-0,1,2],[9,"still",9,false,5,0,8]],[[0,0],[1,0.033333333333333]]]]',
    trailDecoder,
  ));
  journal.associate(first, 1);
  journal.append(readBattleVisualEvents(
    '[["unit-death",11,2,45,4],["trail-delta",11,3,[],[[4,true,0,9,2]],[[2,0.066666666666667]]],' +
      '["trail-delta",12,4,[4],[],[[3,0.1]]],["trail-delta",13,5,[9],[],[]],' +
      '["trail-delta",14,6,[],[[9,"still",9,true,5,0,8]],[[5,0.16666666666667]]]]',
    trailDecoder,
  ));
  journal.associate(latest, 6);
  const frames = takeBattleTrailFrames(latest);
  expect(frames).toStrictEqual([
    { fixedFrame:10, models:[
      { path:'moving', instance:4, age:0, position:{ x:-0, y:1, z:2 }, sampleVisible:true },
      { path:'still', instance:9, age:0.033333333333333, position:{ x:5, y:0, z:8 }, sampleVisible:false },
    ] },
    { fixedFrame:11, models:[
      { path:'moving', instance:4, age:0.033333333333333, position:{ x:0, y:9, z:2 }, sampleVisible:true },
      { path:'still', instance:9, age:0.066666666666667, position:{ x:5, y:0, z:8 }, sampleVisible:false },
    ] },
    { fixedFrame:12, models:[
      { path:'still', instance:9, age:0.1, position:{ x:5, y:0, z:8 }, sampleVisible:false },
    ] },
    { fixedFrame:13, models:[] },
    { fixedFrame:14, models:[
      { path:'still', instance:9, age:0.16666666666667, position:{ x:5, y:0, z:8 }, sampleVisible:true },
    ] },
  ]);
  expect(takeBattleTrailFrames(first)).toEqual([]);
  expect(() => readBattleVisualEvents('[["trail-delta",1,1,[],[[4,true,1,2,3]],[]]]',
    new BattleTrailDeltaDecoder())).toThrow(/unknown trail/i);
});
