import { describe, expect, it } from 'vitest';
import { ConfirmedPoseQueue } from '../../src/presentation/confirmed-pose-queue';
import { BattleVisualJournal, takeBattleVisualHistory } from '../../runtime/ui/battle-visual-history';
import type { RuleState } from '../../src/engine/protocol';

type State = { fixedFrame: number; stageId: number };
const state = (fixedFrame: number, stageId = 1): State => ({ fixedFrame, stageId });
describe('bounded queue of source-confirmed display poses', () => {
  it('keeps at most the newest two frames and consumes each only once', () => {
    const queue = new ConfirmedPoseQueue<State>();
    const a = state(1), b = state(2), c = state(3);
    queue.receive(a, 1, 20, 20);
    queue.receive(b, 1, 24, 25);
    queue.receive(c, 1, 26, 27);
    expect(queue.takeEarlier(c, 29)).toBe(b);
    expect(queue.takeEarlier(c, 45)).toBeUndefined();
    queue.receive(state(4), 1, 46, 46);
    expect(queue.takeEarlier(c, 47)).toBeUndefined();
  });
  it('selects the latest pending world when the older one or the next slot is stale', () => {
    const queue = new ConfirmedPoseQueue<State>();
    const a = state(1), b = state(2);
    queue.receive(a, 1, 0, 22);
    queue.receive(b, 1, 45, 48);
    expect(queue.takeEarlier(b, 51)).toBeUndefined();
    queue.receive(a, 1, 100, 100);
    queue.receive(b, 1, 101, 102);
    expect(queue.takeEarlier(b, 120)).toBeUndefined();
  });
  it('clears prior state across controls, generations, stages and repeated or skipped frames', () => {
    for (const [frame, epoch, stage] of [[2,2,1], [2,1,2], [1,1,1], [3,1,1]] as const) {
      const queue = new ConfirmedPoseQueue<State>();
      const next = state(frame, stage);
      queue.receive(state(1), 1, 0, 0);
      queue.receive(next, epoch, 3, 4);
      expect(queue.takeEarlier(next, 5)).toBeUndefined();
    }
    const queue = new ConfirmedPoseQueue<State>();
    const a = state(1), b = state(2);
    queue.receive(a, 1, 0, 0);
    queue.clear();
    queue.receive(b, 1, 3, 4);
    expect(queue.takeEarlier(b, 5)).toBeUndefined();
  });
  it('invalidates earlier poses on an applied same-speed control receipt for the active epoch', () => {
    for (const [applied, battleEpoch, invalidates] of [[true, 1, true], [false, 1, false], [true, 2, false]] as const) {
      const queue = new ConfirmedPoseQueue<State>();
      const earlier = state(8), pending = state(9);
      queue.receive(earlier, 1, 0, 0);
      queue.receive(pending, 1, 3, 4);
      const receipt = { applied, battleEpoch, timeScale: 2 };
      queue.observeControl(receipt);
      expect(queue.takeEarlier(pending, 5)).toBe(invalidates ? undefined : earlier);
    }
  });
  it('does not buffer an already rendered frame even when a newer packet repeats it after a clear', () => {
    const queue = new ConfirmedPoseQueue<State>();
    queue.markDrawn(state(8), 1);
    queue.clear();
    const sameFrame = state(8), pending = state(9);
    queue.receive(sameFrame, 1, 0, 0);
    queue.receive(pending, 1, 3, 4);
    expect(queue.takeEarlier(pending, 5)).toBeUndefined();

    const newEpochStart = state(8), newEpochPending = state(9);
    queue.receive(newEpochStart, 2, 5, 6);
    queue.receive(newEpochPending, 2, 7, 8);
    expect(queue.takeEarlier(newEpochPending, 9)).toBe(newEpochStart);
  });
  it('delivers the skipped frame history before the two drawn frames, exactly once', () => {
    const journal = new BattleVisualJournal();
    const queue = new ConfirmedPoseQueue<RuleState>();
    const world = (fixedFrame: number): RuleState => ({ fixedFrame, stageId: 1, curMonsterWave: 2, killEnemyCount: 0,
      curLevel: 1, curExp: 0, selfHp: 1, selfMaxHp: 1, speedIndex: 2, elapsedMs: 0,
      terminal: null, choice: null, paused: false, units: [] });
    const last = world(3);
    for (const frame of [world(1), world(2), last]) {
      const n = frame.fixedFrame;
      journal.append([{ kind: 'trail-frame', frame: n, sequence: n, models: [] }]);
      journal.associate(frame, n);
      queue.receive(frame, 1, n, n + 1);
    }
    const earlier = queue.takeEarlier(last, 6)!;
    expect(earlier.fixedFrame).toBe(2);
    expect(takeBattleVisualHistory(earlier).map(event => event.sequence)).toEqual([1, 2]);
    expect(queue.takeEarlier(last, 20)).toBeUndefined();
    expect(takeBattleVisualHistory(last).map(event => event.sequence)).toEqual([3]);
    expect(takeBattleVisualHistory(last)).toEqual([]);
  });
});
