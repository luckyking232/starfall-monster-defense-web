const assert = require('node:assert/strict');
const test = require('node:test');
const { inspectDesktopContract, auditSubmittedFrames } = require('../scripts/lib/desktop-contract.cjs');
const { installDesktopObserver } = require('../scripts/lib/desktop-stress.cjs');
const { summarizeFrames, summarizeRuleWindow } = require('../scripts/lib/stress-window.cjs');
const vm = require('node:vm');

const window = { start: 1000, end: 6000 };

test('preserves natural native stops while the player-selected speed stays 2x', () => {
  const result = inspectDesktopContract(window, [{ at: 900, speedIndex: 2 }], [
    { at: 999, source: 'original-click' }, { at: 6000, source: 'trusted-pointer' },
  ]);
  assert.equal(result.status, 'valid');
  assert.equal(result.speedAtStart, 2);
  assert.deepEqual(result.issues, []);
  const references = [{ at: 900, timeScale: 2 }, { at: 2200, timeScale: 0 },
    { at: 3200, timeScale: 2 }, { at: 6100, timeScale: 0, closed: true }]
    .map(sample => ({ ...sample, ready: true }));
  assert.equal(summarizeRuleWindow(window, references, [], []).expectedSteps, 240);
});

test('reports both a selected 1x interval and in-window original input while retaining the window', () => {
  const result = inspectDesktopContract(window, [{ at: 900, speedIndex: 2 }, { at: 3100, speedIndex: 1 },
    { at: 3200, speedIndex: 2 }], [{ at: 3095, source: 'trusted-pointer' }, { at: 3098, source: 'original-click' }]);
  assert.equal(result.status, 'invalid');
  assert.deepEqual(result.offSpeed, [{ start: 3100, end: 3200, speedIndex: 1 }]);
  assert.deepEqual(result.inputCounts, { 'trusted-pointer': 1, 'original-click': 1 });
});

test('requires proof of the selected speed and distinguishes input recorder overflow', () => {
  assert.equal(inspectDesktopContract(window, [], []).status, 'insufficient');
  assert.equal(inspectDesktopContract(window, [{ at: 900, speedIndex: 2 }], [], 4000).status, 'insufficient');
  assert.equal(inspectDesktopContract(window, [{ at: 900, speedIndex: 2 }], [], 6000).status, 'valid');
});

test('observes the lifecycle of a detached effect context exactly once across repeated lookups', () => {
  class DetachedCanvas extends EventTarget {
    width = 1334;
    height = 750;
    isConnected = false;
    getAttribute() { return null; }
    getContext() { return {}; }
  }
  const browser = Object.assign(new EventTarget(), { Worker: class {} });
  const document = Object.assign(new EventTarget(), { hidden: false, hasFocus: () => true });
  vm.runInNewContext(`(${installDesktopObserver})()`, { window: browser, document, performance, HTMLCanvasElement: DetachedCanvas });
  const canvas = new DetachedCanvas();
  canvas.getContext('webgl');
  canvas.getContext('webgl');
  canvas.dispatchEvent(new Event('webglcontextlost'));
  canvas.dispatchEvent(new Event('webglcontextrestored'));
  const graphics = browser.desktopStress(true).graphics.map(record => ({ ...record })).map(({ at, ...rest }) => rest);
  assert.deepEqual(Array.from(graphics), ['created', 'lost', 'restored'].map(event => ({
    event, context: 1, owner: 'dom', api: 'webgl', width: 1334, height: 750, attached: false, battlefield: false,
  })));
});

test('attests actual submissions despite skipped preassigned rule-state IDs', () => {
  const frames = [
    { at: 1000, submitId: 4, frame: 60, submissionSequence: 1 },
    { at: 1016, submitId: 4, frame: 60, submissionSequence: 2 },
    { at: 1033, submitId: 8, frame: 64, submissionSequence: 3 },
  ];
  const result = auditSubmittedFrames(frames);
  assert.deepEqual(result.frames, [frames[0], frames[2]]);
  assert.deepEqual(result.issues, []);
  assert.equal(result.repeated, 1);
  assert.equal(result.sequenceAttested, true);
  assert.equal(summarizeFrames(result.frames, { start: 1000, end: 2500 }).stallsOverOneSecond, 1);
});

test('density samples count every compact popup and ordinary damage-number insertion', () => {
  const browser = Object.assign(new EventTarget(), { Worker: class extends EventTarget {} });
  const document = Object.assign(new EventTarget(), { hidden: false, hasFocus: () => true });
  vm.runInNewContext(`(${installDesktopObserver})()`, { window: browser, document, performance });
  const worker = new browser.Worker();
  const protocol = 'starfall.monster-defense.original-ui/1';
  worker.dispatchEvent(new MessageEvent('message', { data: { protocol, type: 'ops', ops: [
    { op: 'child-add', item: { name: 'NormalHitNumberTips' } },
    { op: 'damage-popups', start: 0, count: 5 },
    { op: 'child-add', item: { name: 'Other' } },
    { op: 'damage-popups', start: 5, count: 2 },
    { op: 'child-add', item: { refName: 'CritHitNumberTips' } },
  ] } }));
  browser.dispatchEvent(new CustomEvent('starfall:compact-world', { detail: { state: { fixedFrame: 30, units: [] } } }));
  worker.dispatchEvent(new MessageEvent('message', { data: { protocol, type: 'event',
    event: { name: 'world', state: { fixedFrame: 60, units: [] } },
  } }));
  assert.deepEqual(Array.from(browser.desktopStress(true).density, row => row.damageNumbers), [9, 0]);
});

test('reports missing actual submissions independently of marker IDs and flags historic records', () => {
  const frames = [
    { at: 1000, submitId: 2, frame: 60, submissionSequence: 1 },
    { at: 1040, submitId: 3, frame: 61, submissionSequence: 3 },
  ];
  assert.match(auditSubmittedFrames(frames).issues.join(' '), /actual submission sequence/);
  const legacy = auditSubmittedFrames(frames.map(({ submissionSequence, ...frame }) => frame));
  assert.deepEqual(legacy.issues, []);
  assert.equal(legacy.sequenceAttested, false);
});

test('counts distinct interpolated displays with the same authoritative rule state', () => {
  const base = { at: 1050, stateAt: 1030, submitId: 8, frame: 62 };
  const first = { ...base, displaySampleId: 11, displayFrame: 61, poseAt: 1020, interpolationDelayMs: 30 };
  const final = { ...base, at: 1065, displaySampleId: 12, displayFrame: 62, poseAt: 1030, interpolationDelayMs: 0 };
  const audit = auditSubmittedFrames([first, final, { ...final, at: 1080 }]);
  assert.deepEqual(audit.frames.map(frame => [frame.submitId, frame.authoritativeId, frame.displayFrame]),
    [[11, 8, 61], [12, 8, 62]]);
  assert.deepEqual(audit.issues, []);
  assert.equal(audit.repeated, 1);
  assert.match(auditSubmittedFrames([{ ...first, displayFrame: 63 }]).issues.join(' '), /display sample/);
  assert.match(auditSubmittedFrames([{ ...first, interpolationDelayMs: 34 }]).issues.join(' '), /display sample/);
});

test('uses fractional displayed position and deducts only that sample’s disclosed delay', () => {
  const scope = { start: 1000, end: 1100 };
  const references = [{ at: 0, ready: true, timeScale: 2 }, { at: 1300, ready: true, timeScale: 0, closed: true }];
  const complete = Array.from({ length: 78 }, (_, index) => (index + 1) * 1000 / 60);
  const result = summarizeRuleWindow(scope, references, [{ firstStep: 1, completedAt: complete }], [
    { at: 1000, frame: 60, displayFrame: 59, interpolationDelayMs: 1000 / 60 },
    { at: 1020, frame: 61, displayFrame: 61, interpolationDelayMs: 0 },
  ]);
  assert(Math.abs(result.freshnessMs.max - (1100 - 61 * 1000 / 60)) < 1e-8);
  assert.equal(result.actualSteps, 6);
  assert.equal(result.expectedSteps, 6);
  assert.equal(result.interpolationDelayMs, 1000 / 60);
});
