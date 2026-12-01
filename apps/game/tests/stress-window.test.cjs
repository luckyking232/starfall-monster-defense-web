const assert = require('node:assert/strict');
const test = require('node:test');
const meter = require('../scripts/lib/stress-window.cjs');

const framesAt = (times) => times.map(at => ({ at }));
const reference = (at, timeScale, overrides = {}) => ({ at, timeScale, ready: true, target: 300, ...overrides });
const stepBatch = (firstStep, completedAt) => ({ firstStep, completedAt });

test('the external window starts at the later of warmup and entering the 300 target tier', () => {
  assert.deepEqual(meter.selectWindow([reference(10, 2, { target: 100 }), reference(40010, 2)], 600000),
    { readyAt: 10, targetAt: 40010, start: 40010, end: 640010 });
  assert.deepEqual(meter.selectWindow([reference(10, 2, { target: 100 }), reference(1010, 2)], 3000),
    { readyAt: 10, targetAt: 1010, start: 30010, end: 33010 });
  assert.equal(meter.selectWindow([reference(0, 0, { ready: false })], 600000), null);
});

test('frame intervals use the pre-window timestamp and half-open right endpoints', () => {
  const metrics = meter.summarizeFrames(framesAt([-40, 0, 14, 999, 1000, 2000]), { start: 0, end: 2000 });
  assert.equal(metrics.frames, 4);
  assert.equal(metrics.intervals, 4);
  assert.equal(metrics.p99Ms, 985);
  assert.equal(metrics.finalUnclosedGapMs, 1000);
  assert.deepEqual(metrics.seconds.map(second => second.frames), [3, 1]);
});

test('nearest rank and over-budget frame interval ratio use raw milliseconds', () => {
  const budget = 1000 / 30;
  const times = [0];
  for (let i = 0; i < 99; i++) times.push(times.at(-1) + budget - .001);
  times.push(times.at(-1) + budget + .001);
  const metrics = meter.summarizeFrames(framesAt(times), { start: 1, end: 4001 });
  assert(Math.abs(metrics.p99Ms - (budget - .001)) < 1e-9);
  assert.equal(metrics.gapsOverBudget, 1);
  assert.equal(metrics.overBudgetFraction, .01);
});

test('the full window passes at 594 seconds at 30 frames and fails at 593', () => {
  const makeFrames = secondsAtBudget => framesAt([
    ...Array.from({ length: Math.ceil(secondsAtBudget * 1000 / 32) }, (_, frame) => frame * 32),
    ...Array.from({ length: 600 - secondsAtBudget }, (_, second) =>
      Array.from({ length: 29 }, (_, frame) => (secondsAtBudget + second) * 1000 + frame * 32)).flat(),
  ]);
  const window = { start: 0, end: 600000 };
  const good = meter.summarizeFrames(makeFrames(594), window);
  assert.equal(good.seconds.length, 600);
  assert.equal(good.secondsAtBudget, 594);
  assert.equal(good.status, 'pass');
  const bad = meter.summarizeFrames(makeFrames(593), window);
  assert.equal(bad.secondsAtBudget, 593);
  assert.equal(bad.status, 'fail');
});

test('a missed first frame and a terminal freeze remain visible in the whole-window score', () => {
  const metrics = meter.summarizeFrames(framesAt([1400, 1416, 1999]), { start: 0, end: 4000 });
  assert.equal(metrics.firstGapMs, 1400);
  assert.equal(metrics.finalUnclosedGapMs, 2001);
  assert.equal(metrics.maxStallMs, 2001);
  assert.equal(metrics.stallsOverOneSecond, 2);
  assert.deepEqual(metrics.seconds.map(second => second.frames), [0, 3, 0, 0]);
});

test('the last two frozen battlefield seconds fail while authoritative rules continue', () => {
  const window = { start: 1000, end: 5000 };
  const completedAt = Array.from({ length: 302 }, (_, i) => (i + 1) * 1000 / 60);
  const displayed = completedAt.slice(0, 179).map((at, i) => ({ at, frame: i + 1 }));
  const rule = meter.summarizeRuleWindow(window, [reference(0, 2), reference(5100, 0, { closed: true })],
    [stepBatch(1, completedAt)], displayed);
  const frames = meter.summarizeFrames(displayed, window);
  assert.equal(rule.status, 'pass');
  assert.equal(rule.actualSteps, rule.expectedSteps);
  assert.equal(rule.freshnessMs.status, 'fail');
  assert.equal(frames.status, 'fail');
  assert.equal(frames.stallsOverOneSecond, 1);
  assert.deepEqual(frames.seconds.slice(-2).map(second => second.frames), [0, 0]);
});

test('empty or compromised measurements carry an explicit missing-evidence reason', () => {
  const window = { start: 0, end: 2000 };
  const empty = meter.summarizeFrames([], window);
  assert.equal(empty.status, 'insufficient');
  assert.equal(empty.p99Ms, null);
  assert.equal(empty.maxStallMs, 2000);
  assert.deepEqual(empty.seconds.map(second => second.frames), [0, 0]);
  assert.match(empty.issues.join(' '), /no frame/);
  const hidden = meter.summarizeFrames(framesAt([-1, 0, 16, 32]), window, ['document hidden']);
  assert.equal(hidden.status, 'insufficient');
  assert.deepEqual(hidden.issues, ['document hidden']);
});

test('clock calibration uses the shortest bracket and reports its uncertainty', () => {
  const calibration = meter.calibrateMonotonic([
    { before: 20, after: 30, browserAt: 1025 },
    { before: 40, after: 42, browserAt: 1041 },
    { before: 50, after: 60, browserAt: 1055 },
  ]);
  assert.deepEqual(calibration, { offsetMs: 1000, uncertaintyMs: 1, before: 40, after: 42, browserAt: 1041 });
});

test('authoritative step counting includes the left boundary and excludes the right', () => {
  const window = { start: 100, end: 2100 };
  const completedAt = Array.from({ length: 126 }, (_, i) => (i + 1) * 1000 / 60);
  const frames = Array.from({ length: 6 }, (_, i) => ({ at: (i + 1) * 1000 / 60, frame: i + 1 }));
  const result = meter.summarizeRuleWindow(window, [reference(0, 2), reference(2110, 0, { closed: true })],
    [stepBatch(1, completedAt)], frames);
  assert.equal(result.expectedSteps, 120);
  assert.equal(result.actualSteps, 120);
  assert.equal(result.advanceRatio, 1);
  assert(result.debtMs.max < 17);
  assert(result.freshnessMs.max >= 1999);
});

test('pre-existing debt persists through a two-second message freeze', () => {
  const window = { start: 1000, end: 3000 };
  const refs = [reference(0, 2), reference(3010, 0, { closed: true })];
  const hudSubmissions = Array.from({ length: 120 }, (_, i) => ({ at: 1000 + i * 1000 / 60, frame: 54 }));
  const result = meter.summarizeRuleWindow(window, refs, [stepBatch(1, Array.from({ length: 54 }, (_, i) => 16 * (i + 1)))],
    [{ at: 999, frame: 54 }, ...hudSubmissions]);
  assert.equal(result.expectedSteps, 120);
  assert.equal(result.actualSteps, 0);
  assert.equal(result.startDebtMs, 100);
  assert.equal(result.debtMs.max, 2100);
  assert(result.debtMs.p99 > 2079 && result.debtMs.p99 < 2081);
  assert.equal(result.freshnessMs.max, 2100);
  assert.equal(result.freshnessMs.status, 'fail');
});

test('wall-clock debt accounts for native pauses and the speed of each owed span', () => {
  const window = { start: 800, end: 1500 };
  const refs = [reference(0, 1), reference(1000, 0), reference(1200, 2), reference(1510, 0, { closed: true })];
  const completedAt = Array.from({ length: 18 }, (_, i) => 30 * (i + 1));
  const result = meter.summarizeRuleWindow(window, refs, [stepBatch(1, completedAt)], [{ at: 540, frame: 18 }],
    { interpolationDelayMs: 30 });
  assert.equal(result.expectedSteps, 24);
  assert.equal(result.startDebtMs, 200);
  assert.equal(result.debtMs.max, 700);
  assert.equal(result.freshnessMs.max, 670);
});

test('missing Worker step sequence or boundary evidence prevents a rule pass', () => {
  const window = { start: 500, end: 1500 };
  const result = meter.summarizeRuleWindow(window, [reference(0, 2)], [stepBatch(2, [30])], [{ at: 30, frame: 2 }]);
  assert.equal(result.status, 'insufficient');
  assert.match(result.issues.join(' '), /step sequence/);
  assert.match(result.issues.join(' '), /window end/);
});

test('a closing Worker watermark detects dropped terminal steps', () => {
  const window = { start: 10, end: 90 };
  const result = meter.summarizeRuleWindow(window, [reference(0, 2), reference(100, 0, { closed: true, step: 3 })],
    [stepBatch(1, [20, 40])], [{ at: 20, frame: 1 }]);
  assert.equal(result.status, 'insufficient');
  assert.match(result.issues.join(' '), /closing Worker step/);
});

test('an expected step due at original pause entry still counts before the next window', () => {
  const window = { start: 200, end: 1200 };
  const refs = [reference(0, 1), reference(100, 0), reference(1000, 1), reference(1210, 0, { closed: true })];
  const result = meter.summarizeRuleWindow(window, refs, [stepBatch(1, [30, 60, 90])], [{ at: 90, frame: 3 }]);
  assert.equal(result.expectedSteps, 5);
});

test('presentation evidence counts one correlated presentation per submitted world frame', () => {
  const result = meter.correlatePresentations([{ at: 1, submitId: 1 }, { at: 50, submitId: 2 }, { at: 100, submitId: 1 }],
    [{ at: 12, submitId: 1 }, { at: 20, submitId: 1 }, { at: 25, submitId: 7 }, { at: 49, submitId: 2 }]);
  assert.deepEqual(result.frames, [{ at: 12, submitId: 1, submittedAt: 1 }]);
  assert.equal(result.repeated, 1);
  assert.equal(result.unmatched, 1);
  assert.equal(result.reversed, 1);
});

test('a renderer fallback is a configuration mismatch even when the final canvas recovers', () => {
  const actual = { renderer: 'webgl', renderOwner: 'worker', worldApi: 'webgl2', worldBatch: 'instanced',
    worldPacket: 'compact', worldTransport: 'compact', damageBatch: '1' };
  const requested = { renderer: 'webgl', renderOwner: 'worker', worldApi: 'webgl2', worldBatch: 'instanced',
    worldPacket: 'compact', damageBatch: '1' };
  const result = meter.auditBenchmarkVariants(requested, [
    { ...actual, damageBatch: '0' }, { ...actual, renderer: 'canvas', renderOwner: 'dom-main' }, actual,
  ]);
  assert.equal(result.status, 'mismatched');
  assert.deepEqual(result.mismatches.map(issue => issue.field), ['renderer', 'renderOwner']);
  assert.equal(meter.auditBenchmarkVariants(requested, [{ ...actual, damageBatch: '0' }, actual]).status, 'matched');
  assert.deepEqual(meter.auditBenchmarkVariants(requested, [{ ...actual, worldTransport: 'state' }]).mismatches.map(issue => issue.field),
    ['worldTransport']);
});

test('the benchmark requires the requested linear catapult route to run', () => {
  assert.equal(meter.auditBenchmarkVariants({ linearCatapult: '1' }, [{ linearCatapult: 'unused' }]).status, 'mismatched');
  assert.equal(meter.auditBenchmarkVariants({ linearCatapult: '1' }, [{ linearCatapult: '1' }]).status, 'matched');
  assert.equal(meter.auditBenchmarkVariants({ linearCatapult: '0' }, [{ linearCatapult: '0' }]).status, 'matched');
});

test('the benchmark rejects an installed buff dispatcher without both use receipts', () => {
  assert.equal(meter.auditBenchmarkVariants({ buffDispatch: 'indexed' }, [{ buffDispatch: 'unused' }]).status, 'mismatched');
  assert.equal(meter.auditBenchmarkVariants({ buffDispatch: 'indexed' }, [{ buffDispatch: 'indexed' }]).status, 'matched');
  assert.equal(meter.auditBenchmarkVariants({ buffDispatch: 'original' }, [{ buffDispatch: 'original' }]).status, 'matched');
});

test('publication cadence uses Worker frame deltas and preserves zero-advance messages', () => {
  const publications = [-2, 0, 8, 16, 24, 32].map((at, index) => ({ at, frame: [10, 12, 12, 14, 18, 20][index], publishSteps: 2 }));
  const result = meter.summarizePublicationCadence(publications, { start: 0, end: 32 });
  assert.deepEqual(result.byRuleSteps, { 0: 1, 2: 2, 4: 1 });
  assert.equal(result.publications, 4);
  assert.equal(result.advancingPublications, 3);
  assert.equal(result.maxRuleSteps, 4);
  assert.equal(result.declaredCap, 2);
  assert.equal(result.overCap, 1);
  assert.equal(result.status, 'over-cap');
});

test('step poses declare one authoritative step and retain observed encoding and decoding costs', () => {
  const publications = [1, 2, 3, 4, 6].map(frame => ({
    at: frame * 20, receivedAt: frame * 20 + 5, stateAt: frame * 20 - 4, frame, publishSteps: 4, publishMode: 'step-pose',
    publicationKind: frame === 4 ? 'full' : 'pose', wireBytes: frame === 4 ? 240 : 60,
    ...(frame !== 4 && { stepPoseCost: { bytes: 60, captureMs: frame, sourceMs: .5, copyMs: .1, decodeMs: .2 } }),
  }));
  const result = meter.summarizePublicationCadence(publications, { start: 20, end: 110 });
  assert.equal(result.declaredCap, 1);
  assert.equal(result.status, 'observed');
  assert.deepEqual(result.cost.captureMs, { count: 3, p50: 2, p95: 3, p99: 3, max: 3 });
  assert.equal(result.cost.fullBytes.p50, 240);
  assert.equal(result.cost.poseBytes.p50, 60);
  assert.equal(result.cost.sourceMs.p50, .5);
  assert.equal(result.cost.poseReceiveMs.p50, 5);
  assert.equal(result.cost.poseRuleToReceiveMs.p50, 9);
  assert.equal(meter.summarizePublicationCadence(publications, { start: 20, end: 130 }).status, 'over-cap');
});

test('selects the external window without changing the origin of publication latency', () => {
  const origin = 1_790_000_000_000;
  const records = [10, 30, 50].map((at, frame) => ({
    frame, at: origin + at, receivedAt: origin + at + 5, stateAt: origin + at - 4,
    publishMode: 'step-pose', publishSteps: 4, publicationKind: 'pose',
  }));
  const result = meter.summarizePublicationCadence(records, { start: 20, end: 50 }, origin);
  assert.equal(result.publications, 1);
  assert.equal(result.cost.poseReceiveMs.p50, 5);
  assert.equal(result.cost.poseRuleToReceiveMs.p50, 9);
});

test('a sampled fallback invalidates a direct-render benchmark even after the direct path recovers', () => {
  const requested = { worldLink:'direct' };
  const direct = { worldLink:'direct' };
  assert.deepEqual(meter.auditBenchmarkVariants(requested, [direct, {worldLink:'relayed'}, direct]).mismatches,
    [{ field:'worldLink', requested:'direct', observed:['direct','relayed'] }]);
});
