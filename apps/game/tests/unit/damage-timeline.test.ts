import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import type { FguiTransition, FguiTransitionValue } from '../../src/fgui/package';
import { FguiTransitionPlayback } from '../../src/fgui/transition';
import { compileDamageTimeline, DamageTimelinePlayback } from '../../src/fgui/damage-timeline';

const bundle = JSON.parse(readFileSync(new URL('../../public/assets/fgui/ActivityDungeon1017Battle.json', import.meta.url), 'utf8'));
const ease = (value: number) => value * (2 - value);
const names = ['NormalHitNumberTips', 'CritHitNumberTips', 'GreenHpNumberTips'];
const initial = () => ({x:0, y:0, sx:1, sy:1, alpha:1});

test.each(names)('%s uses the authored pose at every cue, at intermediate times and on completion', name => {
  const def = bundle.components[bundle.componentIndex[name]].transitions[0] as FguiTransition;
  const program = compileDamageTimeline(def, () => ease)!;
  expect(program).toBeDefined();
  const expected = initial(), observed = initial();
  let finishes = 0;
  function apply(type: string, value: FguiTransitionValue) {
    if (type === 'XY') { expected.x = value.f1!; expected.y = value.f2!; }
    else if (type === 'Scale') { expected.sx = value.f1!; expected.sy = value.f2!; }
    else expected.alpha = value.f1!;
  }
  const generic = new FguiTransitionPlayback({}, def, {
    child: () => ({}), definition: () => def, position: () => [0,0],
    apply: (_owner, _target, type, value) => apply(type, value),
    tween: (_owner, _target, track) => progress => {
      const {startValue:a, endValue:b} = track.tween!;
      const f = ease(progress);
      apply(track.type, { f1:a.f1! + (b.f1! - a.f1!) * f, f2:a.f2! + (b.f2! - a.f2!) * f });
    },
  }, {});
  const sampled = new DamageTimelinePlayback(program, (x,y,sx,sy,alpha) => Object.assign(observed,{x,y,sx,sy,alpha}), () => {finishes++;});
  const times = [0,.004,.05,.19,.294,.42,.58,.66,.73,.76,1];
  for (const track of def.items) for (const time of [track.time,track.time+(track.tween?.duration??0)]) {
    times.push(Math.max(0,time-1e-8),time,time+1e-8);
  }
  let previous = 0;
  for (const time of times.sort((a,b) => a-b)) {
    expect(sampled.advance(time-previous)).toBe(generic.advance(time-previous));
    expect(observed).toEqual(expected);
    previous = time;
  }
  expect(finishes).toBe(1);
  const stopped = new DamageTimelinePlayback(program, () => { throw Error('sampled after stop'); }, () => {finishes++;});
  stopped.stop();
  expect(stopped.advance(1)).toBe(true);
  expect(finishes).toBe(1);
});

test('returns unsupported authored callbacks and relative tracks to generic playback', () => {
  const original = bundle.components[bundle.componentIndex[names[0]!]].transitions[0] as FguiTransition;
  for (const edit of [
    (d: FguiTransition) => { d.items[0]!.label = 'cue'; },
    (d: FguiTransition) => { d.items[0]!.targetIndex = -1; },
    (d: FguiTransition) => { d.items[2]!.tween!.startValue.b1 = false; },
    (d: FguiTransition) => { d.items[1]!.tween!.repeat = 2; },
  ]) {
    const changed = structuredClone(original);
    edit(changed);
    expect(compileDamageTimeline(changed, () => ease)).toBeUndefined();
  }
});
