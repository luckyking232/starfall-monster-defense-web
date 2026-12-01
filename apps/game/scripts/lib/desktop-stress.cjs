const fs = require('node:fs');
const { performance } = require('node:perf_hooks');
const { setTimeout: sleep } = require('node:timers/promises');
const { calibrateMonotonic, correlatePresentations, selectWindow, summarizeFrames, summarizeRuleWindow } = require('./stress-window.cjs');
const { inspectDesktopContract, auditSubmittedFrames } = require('./desktop-contract.cjs');

function installDesktopObserver() {
  const protocol = 'starfall.monster-defense.original-ui/1';
  const references = [];
  const controls = [];
  const steps = [];
  const submissions = [];
  const foreground = [];
  const density = [];
  const speeds = [];
  const inputs = [];
  const graphics = [];
  let inputOverflowAt = null;
  const damageTips = new Set(['NormalHitNumberTips', 'CritHitNumberTips', 'GreenHpNumberTips']);
  let damageNumbers = 0;
  let loadout = null;
  let lastDensityFrame = -30;
  const now = () => performance.timeOrigin + performance.now();
  const presence = () => foreground.push({ at: now(), hidden: document.hidden, focused: document.hasFocus() });
  presence();
  document.addEventListener('visibilitychange', presence);
  window.addEventListener('focus', presence);
  window.addEventListener('blur', presence);
  const input = source => {
    if (inputs.length < 512) inputs.push({ at: now(), source });
    else inputOverflowAt ??= now();
  };
  window.addEventListener('pointerdown', event => { if (event.isTrusted) input('trusted-pointer'); }, true);
  window.addEventListener('keydown', event => { if (event.isTrusted) input('trusted-key'); }, true);

  const watchedCanvases = new WeakSet();
  let contextCount = 0;
  function recordContexts(canvasPrototype, owner) {
    const getContext = canvasPrototype.getContext;
    canvasPrototype.getContext = function (api, ...options) {
      const handle = getContext.call(this, api, ...options);
      if (handle && (api === 'webgl' || api === 'webgl2' || api === 'experimental-webgl') &&
          !watchedCanvases.has(this)) {
        watchedCanvases.add(this);
        const context = ++contextCount;
        const record = event => {
          if (graphics.length >= 256) return;
          graphics.push({ at: now(), event, context, owner, api, width: this.width, height: this.height,
            attached: this.isConnected ?? null, battlefield: this.getAttribute?.('aria-label') === '战场画面' });
        };
        this.addEventListener('webglcontextlost', () => record('lost'));
        this.addEventListener('webglcontextrestored', () => record('restored'));
        record('created');
      }
      return handle;
    };
  }
  if (typeof HTMLCanvasElement === 'function') recordContexts(HTMLCanvasElement.prototype, 'dom');
  if (typeof OffscreenCanvas === 'function') recordContexts(OffscreenCanvas.prototype, 'offscreen-main');

  window.addEventListener('starfall:world-submit', ({ detail }) => submissions.push(detail));
  function recordSpeed(battleEpoch, frame, speedIndex) {
    const lastSpeed = speeds.at(-1);
    if (Number.isInteger(speedIndex) && (!lastSpeed || lastSpeed.battleEpoch !== battleEpoch || lastSpeed.speedIndex !== speedIndex)) {
      speeds.push({ at: now(), frame, battleEpoch, speedIndex });
    }
  }
  function captureWorld({ battleEpoch, eventSequence, stateAt, state }) {
    recordSpeed(battleEpoch, state.fixedFrame, state.speedIndex);
    if (state.fixedFrame - lastDensityFrame < 30) return;
    let live = 0, deadOnField = 0;
    for (const unit of state.units) {
      if (unit.camp !== 2) continue;
      if (unit.stateName === 'DEAD') deadOnField++;
      else live++;
    }
    density.push({ at: now(), stateAt, battleEpoch, eventSequence, frame: state.fixedFrame, logicMs: state.elapsedMs,
      speed: state.speedIndex, paused: state.paused, kills: state.killEnemyCount, live, deadOnField,
      projectiles: state.bullets?.length ?? 0, effects: state.effects?.length ?? 0, damageNumbers });
    lastDensityFrame = state.fixedFrame;
    damageNumbers = 0;
  }
  window.addEventListener('starfall:compact-world', ({ detail }) => captureWorld(detail));
  window.addEventListener('starfall:direct-drawn', ({ detail }) => {
    const {key,frame,speedIndex,paused,counts,eventSequence,stateAt}=detail;
    if (frame - lastDensityFrame < 30) return;
    density.push({ at: now(), stateAt, battleEpoch:key.epoch, eventSequence, frame, logicMs:frame * 1000 / 30,
      speed:speedIndex, paused, kills:counts.kills, live:counts.live, deadOnField:counts.dead,
      projectiles:counts.projectiles, effects:counts.effects, damageNumbers });
    lastDensityFrame=frame;
    damageNumbers=0;
  });
  const NativeWorker = window.Worker;
  window.Worker = class extends NativeWorker {
    postMessage(message, ...rest) {
      if (message?.protocol === protocol && message.type === 'click') input('original-click');
      super.postMessage(message, ...rest);
    }
    constructor(...args) {
      super(...args);
      this.addEventListener('message', ({ data }) => {
        if (data?.protocol !== protocol) return;
        if (data.type === 'ops') {
          for (const op of data.ops) {
            if (op.op === 'damage-popups') damageNumbers += op.count;
            else if (op.op === 'child-add' && (damageTips.has(op.item.name) || damageTips.has(op.item.refName))) damageNumbers++;
          }
        }
        if (data.type !== 'event') return;
        if (data.event.name === 'rule-reference') references.push(data.event);
        if (data.event.name === 'rule-steps') steps.push(data.event);
        if (data.event.name === 'rule-control') controls.push(data.event);
        if (data.event.name === 'stress-loadout') loadout = data.event.report;
        if (data.event.name === 'world') captureWorld(data.event);
        if (data.event.name === 'world-direct-published') recordSpeed(data.event.battleEpoch, data.event.frame, data.event.speedIndex);
      });
    }
  };

  window.desktopStress = (all = false) => all
    ? { references, steps, controls, submissions, foreground, density, speeds, inputs, inputOverflowAt,
      graphics, loadout, collectedAt: now() }
    : { references };
}

async function clockCalibration(page) {
  const brackets = [];
  for (let i = 0; i < 7; i++) {
    const before = performance.now();
    const browserAt = await page.evaluate(() => performance.timeOrigin + performance.now());
    brackets.push({ before, after: performance.now(), browserAt });
  }
  return { ...calibrateMonotonic(brackets), brackets };
}

async function runDesktopWindow({ page, durationMs, output, calibration, legacyReadyAt, capturePresentation = true }) {
  const display = await page.evaluate(() => ({
    viewport: { width: innerWidth, height: innerHeight, deviceScaleFactor: devicePixelRatio },
    window: { x: screenX, y: screenY, width: outerWidth, height: outerHeight },
    screen: { width: screen.width, height: screen.height, availWidth: screen.availWidth, availHeight: screen.availHeight },
  }));
  let probe;
  let probeIssue;
  try {
    const { startPresentationProbe } = require('./desktop-presentation.cjs');
    if (capturePresentation) probe = await startPresentationProbe({ page, output });
    else probeIssue = 'Headless application diagnostic; desktop presentation was not requested';
  } catch (error) {
    probeIssue = error.message;
  }
  let epoch;
  let window;
  let presentationCapture;
  let timerFiredAt;
  const toNodeTime = epochMs => epochMs - calibration.offsetMs;
  const toNodeRecord = record => ({ ...record, at: toNodeTime(record.at) });
  const readGates = () => page.evaluate(() => window.desktopStress());
  const gateIssues = [];

  try {
    const initialGates = await readGates();
    epoch = initialGates.references[0]?.battleEpoch;
    if (epoch === undefined) {
      // The historical production package predates the Worker and render hooks.
      await page.waitForFunction(() => window.builtinSoak().lastFrame >= 480, undefined, { timeout: 240000, polling: 200 });
      const targetAt = performance.now();
      const start = Math.max(legacyReadyAt + 30000, targetAt);
      window = { readyAt: legacyReadyAt, targetAt, start, end: start + durationMs };
      gateIssues.push('historical package lacks authoritative Worker and world submission hooks; start uses sampled legacy gates');
    } else {
      const deadline = performance.now() + 240000;
      let current = initialGates;
      while (true) {
        const refs = current.references.filter(ref => ref.battleEpoch === epoch).map(toNodeRecord);
        window = selectWindow(refs, durationMs);
        if (window) break;
        if (refs.some(ref => ref.closed) || performance.now() >= deadline) {
          gateIssues.push('battle ended or timed out before readiness and the 300 target tier were observed');
          break;
        }
        await sleep(200);
        current = await readGates();
      }
    }
    if (window) {
      while (performance.now() < window.end) await sleep(Math.max(1, window.end - performance.now()));
      timerFiredAt = performance.now();
    }
  } catch (error) {
    gateIssues.push(error.message);
  } finally {
    if (probe) presentationCapture = probe.stop().catch(error => ({ unavailableReason: error.message }));
  }

  return {
    window,
    async readEvidence(failure) {
      const presentation = await presentationCapture ?? { unavailableReason: probeIssue ?? 'presentation collector unavailable' };
      const issues = [...gateIssues];
      if (failure) issues.push(failure);
      const raw = await page.evaluate(() => window.desktopStress(true)).catch(error => {
        issues.push(`error reading browser evidence: ${error.message}`);
        return null;
      });
      const endCalibration = await clockCalibration(page).catch(error => {
        issues.push(`end clock calibration unavailable: ${error.message}`);
        return null;
      });
      if (endCalibration && Math.abs(endCalibration.offsetMs - calibration.offsetMs) >
          endCalibration.uncertaintyMs + calibration.uncertaintyMs + 1) issues.push('monotonic clock calibrations disagree');
      const clock = { nodeTimeOrigin: performance.timeOrigin, start: calibration, end: endCalibration,
        mapping: 'browser epoch-relative monotonic milliseconds minus start.offsetMs gives external Node monotonic milliseconds' };
      const evidenceFile = output('-desktop-evidence.json');
      fs.writeFileSync(evidenceFile, JSON.stringify({ window, epoch, clock, display, timerFiredAt, issues, browser: raw, presentation }));
      if (!window || !raw) return { window, display, clock, evidenceFile, complete: false, issues };

      const presence = raw.foreground.map(toNodeRecord);
      const priorPresence = presence.findLast(record => record.at <= window.start);
      if (!priorPresence || [priorPresence, ...presence.filter(record => record.at > window.start && record.at < window.end)]
        .some(record => record.hidden || !record.focused)) issues.push('document was hidden or did not have foreground focus within the fixed window');
      if (toNodeTime(raw.collectedAt) < window.end) issues.push('browser evidence ended before the fixed window');
      const references = raw.references.filter(ref => ref.battleEpoch === epoch).map(toNodeRecord);
      if (raw.references.some(ref => ref.battleEpoch !== epoch && toNodeTime(ref.at) < window.end)) {
        issues.push('multiple battle generations observed before the window ended');
      }
      if (references.some(ref => ref.closed && ref.at < window.end)) issues.push('battle closed before the fixed window ended');
      const stepBatches = raw.steps.filter(batch => batch.battleEpoch === epoch).map(batch => ({
        ...batch, completedAt: batch.completedAt.map(toNodeTime),
      }));
      const submissions = raw.submissions.filter(frame => frame.battleEpoch === epoch).map(toNodeRecord);
      const { frames: submittedFrames, issues: submissionIssues, sequenceAttested, repeated } = auditSubmittedFrames(submissions);
      const submitIssues = [...issues, ...submissionIssues];
      const application = summarizeFrames(submittedFrames, window, submitIssues);
      const correlated = correlatePresentations(submittedFrames, (presentation.frames ?? []).map(toNodeRecord));
      const presentIssues = [...submitIssues];
      if (presentation.unavailableReason) presentIssues.push(presentation.unavailableReason);
      if (presentation.injectedFault) presentIssues.push('an injected DXGI recovery fault makes this a diagnostic run');
      const nativeGaps = (presentation.gaps ?? []).map(gap => ({...toNodeRecord(gap),
        end:gap.until === null ? Infinity : toNodeTime(gap.until ?? gap.at)}));
      const presentationGaps = [...nativeGaps, ...correlated.issues]
        .filter(gap => gap.at < window.end && (gap.end ?? gap.at) >= window.start);
      for (const reason of new Set(presentationGaps.map(gap => gap.reason))) {
        presentIssues.push(`${presentationGaps.filter(gap => gap.reason === reason).length} ${reason} observations in the fixed window`);
      }
      const presented = summarizeFrames(correlated.frames, window, presentIssues);
      const rule = summarizeRuleWindow(window, references, stepBatches, submittedFrames, { evidenceIssues: issues });
      const runContract = inspectDesktopContract(window, (raw.speeds ?? []).filter(sample => sample.battleEpoch === epoch).map(toNodeRecord),
        (raw.inputs ?? []).map(toNodeRecord), raw.inputOverflowAt == null ? null : toNodeTime(raw.inputOverflowAt));
      const graphics = (raw.graphics ?? []).map(toNodeRecord);
      const losses = new Map();
      const graphicsOutages = [];
      for (const record of graphics) {
        if (record.event === 'lost') losses.set(record.context, record);
        if (record.event !== 'restored' || !losses.has(record.context)) continue;
        const loss = losses.get(record.context);
        if (loss.at < window.end && record.at > window.start) graphicsOutages.push({ ...loss, restoredAt: record.at });
        losses.delete(record.context);
      }
      for (const loss of losses.values()) {
        if (loss.at < window.end) graphicsOutages.push({ ...loss, restoredAt: null });
      }
      if (submitIssues.length && !issues.length) {
        rule.freshnessMs.status = 'insufficient';
        rule.freshnessMs.reason = submitIssues.join('; ');
      }
      const presentedFreshnessMs = presented.status === 'insufficient' ? null :
        summarizeRuleWindow(window, references, stepBatches, correlated.frames, { evidenceIssues: issues }).freshnessMs;
      return { window, display, clock, timerFiredAt, evidenceFile,
        complete: !issues.length && runContract.status === 'valid', issues: [...issues, ...runContract.issues],
        runContract, graphicsOutages, application, presented, rule,
        submissionAudit: { observed: submissions.length, repeated, sequenceAttested, issues: submissionIssues },
        displayedPoses: submittedFrames.filter(frame => frame.at >= window.start && frame.at < window.end && frame.interpolationDelayMs > 0).length,
        presentation: { kind: presentation.kind, injectedFault:presentation.injectedFault === true,
          correlated: correlated.frames.length, repeated: correlated.repeated,
          unmatched: correlated.unmatched, reversed: correlated.reversed, gapsInWindow: presentationGaps.length,
          freshnessMs: presentedFreshnessMs } };
    },
  };
}

module.exports = { clockCalibration, installDesktopObserver, runDesktopWindow };
