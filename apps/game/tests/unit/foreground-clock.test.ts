import {expect,test} from 'vitest';
import {ForegroundClock, WorkerBattleClock} from '../../src/platform/foreground-clock';

test('foreground time is conserved across short batches and a hidden interval starts a new segment',()=>{
  const clock=new ForegroundClock();
  clock.reset(100);
  expect(clock.take(116)).toEqual({milliseconds:16});
  const windows=Array.from({length:20},()=>clock.take(916).milliseconds);
  expect(windows.reduce((sum,ms)=>sum+ms,0)).toBeCloseTo(800);
  expect(Math.max(...windows)).toBeLessThanOrEqual(100);
  clock.take(1216);
  clock.reset(91216);
  expect(clock.take(91236)).toEqual({milliseconds:20});
});

test('closing settings keeps pre-existing foreground debt and excludes time in the modal',()=>{
  const clock=new ForegroundClock();
  clock.reset(100);
  const sent=clock.take(500).milliseconds;
  clock.suspend(510);
  clock.resume(2510);
  const rest=Array.from({length:10},()=>clock.take(2520).milliseconds);
  expect(sent+rest.reduce((a,b)=>a+b,0)).toBeCloseTo(420);
});

test('late speed notifications split unpaid foreground time at the effective timestamp', () => {
  const clock = new ForegroundClock();
  clock.reset(0);
  clock.setTimeScale(0, 2);
  const first = clock.take(400);
  clock.setTimeScale(350, 1);
  const after = Array.from({ length: 20 }, () => clock.take(600));
  const old = after.filter(batch => batch.timeScale === 2).reduce((sum, batch) => sum + batch.milliseconds, 0);
  const current = after.filter(batch => batch.timeScale === undefined).reduce((sum, batch) => sum + batch.milliseconds, 0);
  expect(first.milliseconds + old).toBeCloseTo(350);
  expect(current).toBeCloseTo(250);
  expect(after.findIndex(batch => batch.timeScale === undefined)).toBeGreaterThan(0);
});

test('a 2x native resume pays only combat time even if the paused UI elapsed for 250 ms', () => {
  const clock = new WorkerBattleClock();
  clock.start(0);
  clock.setPresentationReady(0);
  clock.setNativeReady(0, true);
  clock.setNativeScale(0, 2);
  const first = clock.take(100);
  expect(first.milliseconds).toBeCloseTo(200 / 3);
  clock.setNativeScale(100, 0);
  expect(clock.take(350)).toMatchObject({ uiMilliseconds: 250, uiScale: 0, milliseconds: 0 });
  clock.setNativeScale(500, 2);
  const resumed = clock.take(510);
  expect(resumed.milliseconds).toBeCloseTo(100 - 200 / 3);
  expect(clock.take(510).milliseconds).toBeCloseTo(10);
  expect(resumed.uiMilliseconds).toBe(10);
  expect(resumed.uiScale).toBe(2);
});

test('settings and visibility independently suspend the Worker clocks', () => {
  const clock = new WorkerBattleClock();
  clock.start(0);
  clock.setPresentationReady(0);
  clock.setNativeReady(0, true);
  clock.setEnvironment(10, false, true);
  clock.setEnvironment(20, true, true);
  clock.setEnvironment(1000, true, false);
  expect(clock.canTick).toBe(false);
  clock.setEnvironment(3000, false, false);
  expect(clock.take(3020)).toMatchObject({ milliseconds: 10, uiMilliseconds: 20 });
  expect(clock.take(3020)).toMatchObject({ milliseconds: 20, uiMilliseconds: 0 });
  clock.setWindowPending(3020, true);
  expect(clock.canTick).toBe(false);
  clock.setWindowPending(4000, false);
  expect(clock.take(4010)).toMatchObject({ milliseconds: 10, uiMilliseconds: 10 });
});

test('two-step publications consume historical spans at their own speed', () => {
  const clock = new WorkerBattleClock(2);
  clock.start(0);
  clock.setPresentationReady(0);
  clock.setNativeReady(0, true);
  clock.setNativeScale(0, 2);
  clock.setNativeScale(125, 1);
  clock.setNativeScale(225, 2);
  const batches = Array.from({ length: 12 }, () => clock.take(300));
  // 125 ms at 2×, 100 ms at 1× and 75 ms at 2×, including obsolete-speed debt.
  expect(batches.reduce((sum, batch) => sum + batch.milliseconds, 0)).toBeCloseTo(300);
  expect(batches.reduce((sum, batch) => sum + batch.milliseconds * (batch.timeScale ?? 2), 0)).toBeCloseTo(500);
  expect(batches.filter(batch => batch.timeScale === 1).reduce((sum, batch) => sum + batch.milliseconds, 0)).toBeCloseTo(100);
  expect(batches.every(batch => batch.milliseconds * (batch.timeScale ?? 2) <= 200 / 3 + 1e-9)).toBe(true);
  expect(Math.max(...batches.filter(batch => batch.timeScale === 1).map(batch => batch.milliseconds))).toBeCloseTo(200 / 3);
});

test('the two-step cap preserves pre-existing combat debt through native pause and settings', () => {
  const clock = new WorkerBattleClock(2);
  clock.start(0);
  clock.setPresentationReady(0);
  clock.setNativeReady(0, true);
  clock.setNativeScale(0, 2);
  expect(clock.take(100).milliseconds).toBeCloseTo(100 / 3);
  clock.setNativeScale(100, 0);
  expect(clock.take(600)).toMatchObject({ milliseconds: 0, uiMilliseconds: 250, uiScale: 0 });
  clock.setEnvironment(700, false, true);
  clock.setNativeScale(700, 1);
  clock.setEnvironment(900, false, false);
  const first = clock.take(920);
  expect(first).toMatchObject({ timeScale: 2, uiMilliseconds: 20, uiScale: 1 });
  expect(first.milliseconds).toBeCloseTo(100 / 3);
  expect(clock.take(920).milliseconds).toBeCloseTo(100 / 3);
  expect(clock.take(920)).toEqual({ milliseconds: 20, uiMilliseconds: 0, uiScale: 1 });
});
