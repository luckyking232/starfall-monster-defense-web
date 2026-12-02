const test = require('node:test');
const assert = require('node:assert/strict');
const { readPresentations } = require('../scripts/lib/desktop-presentation.cjs');

test('recovered Desktop Duplication loss leaves a local outage and never re-counts the last marker', () => {
  const result = readPresentations(['focus 995 already-foreground','ready','frame 1000 9 1',
    'capture-fault-injected 1009','capture-lost 1000 dxgi-access-lost','capture-lost 1020 dxgi-access-lost',
    'capture-restored 1040 9','frame 1040 9 1','frame 1056 10 1','done']);
  assert.deepEqual(result.frames,[{at:1000,submitId:9},{at:1056,submitId:10}]);
  assert.deepEqual(result.gaps,[{at:1000,until:1040,reason:'dxgi-access-lost'}]);
  assert.equal(result.unavailableReason,null);
  assert.equal(result.injectedFault,true);
});

test('a loss that cannot recover leaves an open outage and permanent capture status', () => {
  const result = readPresentations(['ready','frame 1000 9 1','capture-lost 1000 dxgi-access-lost','done']);
  assert.deepEqual(result.frames,[{at:1000,submitId:9}]);
  assert.deepEqual(result.gaps,[{at:1000,until:null,reason:'dxgi-access-lost'}]);
  assert.match(result.unavailableReason,/did not recover.*dxgi-access-lost/);
});

test('only new attributable battle IDs count when the desktop keeps presenting the HUD', () => {
  const result = readPresentations(['ready', 'frame 1001.125 4 1', 'frame 1017.8 4 1', 'frame 1034 5 1', 'done']);
  assert.deepEqual(result.frames, [{ at: 1001.125, submitId: 4 }, { at: 1034, submitId: 5 }]);
  assert.equal(result.unavailableReason, null);
});

test('an observer outage or an accumulated desktop frame leaves an evidence gap', () => {
  const result = readPresentations(['ready', 'frame 1111 7 1', 'lost 1120', 'frame 1140 10 2', 'done']);
  assert.deepEqual(result.gaps, [{at:1120,until:1140,reason:'marker-unavailable'}, {at:1140,reason:'desktop-coalesced'}]);
  assert.ok(readPresentations(['ready','done']).unavailableReason);
  assert.ok(readPresentations(['ready','frame 1111 7 1']).unavailableReason);
});

test('coalesced HUD updates between two identical tags cannot conceal a newer battle frame', () => {
  const result=readPresentations(['ready','frame 1000 3 1','frame 1040 3 2','lost 1050','done']);
  assert.deepEqual(result.gaps,[{at:1050,until:null,reason:'marker-unavailable'}]);
});

test('captures bounded target-only reasons and the actual tag loss interval', () => {
  const result = readPresentations(['ready', 'frame 1000 3 1', 'probe 1000 tag-present 1 0 0 0 0 1',
    'lost 1050', 'probe 1050 tail-sentinel-missing 1 0 0 1 0 1',
    'probe 1060 target-not-foreground 0 0 0 0 1 2', 'frame 1100 4 1',
    'probe 1100 tag-present 1 0 1 0 1 1', 'finished arbitrary-caption', 'done']);
  assert.deepEqual(result.gaps, [{ at: 1050, until: 1100, reason: 'marker-unavailable' }]);
  assert.deepEqual(result.calibration, [
    { at: 1000, reason: 'tag-present', targetForeground: true, minimized: false, moved: false,
      dpiChanged: false, wideScan: false, accumulatedFrames: 1 },
    { at: 1050, reason: 'tail-sentinel-missing', targetForeground: true, minimized: false, moved: false,
      dpiChanged: true, wideScan: false, accumulatedFrames: 1 },
    { at: 1060, reason: 'target-not-foreground', targetForeground: false, minimized: false, moved: false,
      dpiChanged: false, wideScan: true, accumulatedFrames: 2 },
    { at: 1100, reason: 'tag-present', targetForeground: true, minimized: false, moved: true,
      dpiChanged: false, wideScan: true, accumulatedFrames: 1 },
  ]);
  assert.equal(JSON.stringify(result).includes('arbitrary-caption'), false);
});

test('retains capped native status evidence even if a marker never decodes', () => {
  const probes = Array.from({ length: 520 }, (_, index) => `probe ${1000 + index} target-not-foreground 0 0 0 0 1 1`);
  const result = readPresentations(['ready', ...probes, 'done']);
  assert.ok(result.unavailableReason);
  assert.equal(result.frames.length, 0);
  assert.equal(result.calibration.length, 512);
  assert.equal(result.calibration.at(-1).reason, 'target-not-foreground');
});

test('reports a native foreground refusal without granting physical evidence', () => {
  const result = readPresentations(['focus 995 refused', 'ready', 'frame 1000 3 1', 'done']);
  assert.deepEqual(result.foregroundRequest, { at: 995, status: 'refused' });
  assert.equal(result.frames.length, 1);
  assert.match(result.unavailableReason, /foreground request was refused/);
});
