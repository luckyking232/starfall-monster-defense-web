const SECOND = 1000;
const RULE_STEP_MS = SECOND / 30;
const WARMUP_MS = 30000;

function selectWindow(references, durationMs) {
  const ready = references.find(ref => ref.ready && !ref.closed);
  if (!ready) return null;
  const target = references.find(ref => ref.target === 300 && ref.battleEpoch === ready.battleEpoch && !ref.closed);
  if (!target) return null;
  const start = Math.max(ready.at + WARMUP_MS, target.at);
  return { readyAt: ready.at, targetAt: target.at, start, end: start + durationMs };
}

function nearestRank(sorted, quantile) {
  return sorted.length ? sorted[Math.ceil(quantile * sorted.length) - 1] : null;
}

function summarizeFrames(frames, { start, end }, evidenceIssues = []) {
  const issues = [...evidenceIssues];
  const durationMs = Math.round((end - start) * 1e6) / 1e6;
  const wholeSeconds = Math.floor(durationMs / SECOND);
  const seconds = Array.from({ length: Math.ceil(durationMs / SECOND) }, (_, index) => ({
    index, durationMs: Math.min(SECOND, durationMs - index * SECOND), frames: 0,
  }));
  const intervals = [];
  let previousAt;
  let firstAt;
  let framesInWindow = 0;
  let maxStallMs = 0;
  let stallsOverOneSecond = 0;
  function recordStall(gap) {
    maxStallMs = Math.max(maxStallMs, gap);
    if (gap > SECOND) stallsOverOneSecond++;
  }
  for (const { at } of frames) {
    if (!Number.isFinite(at) || (previousAt !== undefined && at < previousAt)) {
      if (!issues.includes('invalid or out-of-order frame timestamps')) issues.push('invalid or out-of-order frame timestamps');
      continue;
    }
    if (at >= end) break;
    if (at >= start) {
      firstAt ??= at;
      framesInWindow++;
      seconds[Math.floor((at - start) / SECOND)].frames++;
      if (previousAt !== undefined) intervals.push(at - previousAt);
      recordStall(at - Math.max(start, previousAt ?? start));
    }
    previousAt = at;
  }
  const finalUnclosedGapMs = end - Math.max(start, previousAt ?? start);
  recordStall(finalUnclosedGapMs);
  if (!framesInWindow) issues.push('no frames in the fixed window');
  else if (!intervals.length) issues.push('no adjacent frame interval with its right endpoint in the window');

  const sorted = intervals.sort((a, b) => a - b);
  const p99Ms = nearestRank(sorted, .99);
  const gapsOverBudget = sorted.reduce((total, gap) => total + (gap > RULE_STEP_MS ? 1 : 0), 0);
  const overBudgetFraction = sorted.length ? gapsOverBudget / sorted.length : null;
  const secondsAtBudget = seconds.filter(second => second.durationMs === SECOND && second.frames >= 30).length;
  const requiredSecondsAtBudget = Math.ceil(wholeSeconds * .99);
  const pass = overBudgetFraction <= .01 && p99Ms <= RULE_STEP_MS && secondsAtBudget >= requiredSecondsAtBudget &&
    stallsOverOneSecond === 0;
  return {
    status: issues.length ? 'insufficient' : pass ? 'pass' : 'fail', issues, frames: framesInWindow,
    intervals: sorted.length, p95Ms: nearestRank(sorted, .95), p99Ms, maxIntervalMs: sorted.at(-1) ?? null,
    budgetMs: RULE_STEP_MS, gapsOverBudget, overBudgetFraction, secondsAtBudget, requiredSecondsAtBudget, seconds,
    firstGapMs: (firstAt ?? end) - start, finalUnclosedGapMs, maxStallMs, stallsOverOneSecond,
  };
}

function calibrateMonotonic(brackets) {
  const shortest = brackets.reduce((best, sample) => {
    if (!best || sample.after - sample.before < best.after - best.before) return sample;
    return best;
  }, null);
  if (!shortest) throw new Error('No Chromium clock calibration samples');
  const { before, after, browserAt } = shortest;
  return { offsetMs: browserAt - (before + after) / 2, uncertaintyMs: (after - before) / 2, ...shortest };
}

function expectedClock(references, end) {
  const spans = [];
  let wallMs = 0;
  let gameMs = 0;
  for (let i = 0; i < references.length; i++) {
    const ref = references[i];
    if (ref.at >= end) break;
    const to = Math.min(end, references[i + 1]?.at ?? end);
    if (!ref.ready || ref.closed || ref.timeScale <= 0 || to <= ref.at) continue;
    spans.push({ from: ref.at, to, timeScale: ref.timeScale, wallMs, gameMs });
    wallMs += to - ref.at;
    gameMs += (to - ref.at) * ref.timeScale;
  }
  function evaluate(at, input, convert) {
    let lo = 0;
    let hi = spans.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (input(spans[mid]) <= at) lo = mid + 1;
      else hi = mid;
    }
    return lo ? convert(spans[lo - 1]) : 0;
  }
  return {
    at(time) {
      return evaluate(time, span => span.from, span => span.gameMs + (Math.min(time, span.to) - span.from) * span.timeScale);
    },
    elapsedAt(time) {
      return evaluate(time, span => span.from, span => span.wallMs + Math.min(time, span.to) - span.from);
    },
    owedFromGameTime(time) {
      return evaluate(time, span => span.gameMs, span =>
        span.wallMs + Math.min(span.to - span.from, (time - span.gameMs) / span.timeScale));
    },
    dueAt(gameTime) {
      const span = spans.find(({ gameMs, from, to, timeScale }) => gameMs + (to - from) * timeScale >= gameTime - 1e-7);
      return span ? Math.min(span.to, span.from + (gameTime - span.gameMs) / span.timeScale) : Infinity;
    },
  };
}

function walkAges({ start, end }, records, ageAt) {
  let index = 0;
  let value = null;
  while (index < records.length && records[index].at < start) value = records[index++].value;
  const startAge = value === null ? null : ageAt(start, value);
  let max = startAge;
  let missingMs = 0;
  const samples = [];
  function advanceTo(time) {
    while (index < records.length && records[index].at <= time && records[index].at < end) {
      if (value !== null) max = Math.max(max ?? 0, ageAt(records[index].at, value));
      value = records[index++].value;
    }
  }
  // Sample at the midpoint of each fixed external millisecond. Maxima use exact event boundaries.
  for (let elapsed = 0; elapsed < end - start; elapsed++) {
    const from = start + elapsed;
    const width = Math.min(1, end - from);
    const midpoint = from + width / 2;
    advanceTo(midpoint);
    if (value === null) missingMs += width;
    else samples.push({ age: ageAt(midpoint, value), width });
    if (width < 1) break;
  }
  advanceTo(end);
  if (value !== null) max = Math.max(max ?? 0, ageAt(end, value));
  const weight = end - start - missingMs;
  let accumulated = 0;
  const p99 = samples.sort((a, b) => a.age - b.age).find(({ width }) => (accumulated += width) >= weight * .99)?.age ?? null;
  return { startAge, p99, max, missingMs, samplePeriodMs: 1,
    status: missingMs || max === null ? 'insufficient' : p99 <= 50 && max <= 100 ? 'pass' : 'fail' };
}

function summarizeRuleWindow(window, references, stepBatches, displayFrames, { interpolationDelayMs = 0, evidenceIssues = [] } = {}) {
  const issues = [...evidenceIssues];
  const { start, end } = window;
  if (!references.some(ref => ref.ready && ref.at <= start)) issues.push('missing authoritative rule reference before window start');
  if (references.some(ref => !Number.isFinite(ref.at) || !Number.isFinite(ref.timeScale) || ref.timeScale < 0) ||
      references.some((ref, index) => index && ref.at < references[index - 1].at)) issues.push('invalid authoritative rule reference clock');
  if (references.some(ref => ref.closed && ref.at < end)) issues.push('battle closed before window end');
  const steps = [];
  for (const { firstStep, completedAt } of stepBatches) {
    if (firstStep !== steps.length + 1) {
      issues.push('missing or out-of-order Worker step sequence');
      break;
    }
    for (const at of completedAt) steps.push({ at, value: steps.length + 1 });
  }
  if (steps.some(({ at }, index) => !Number.isFinite(at) || (index && at < steps[index - 1].at))) {
    issues.push('invalid Worker step completion timestamps');
  }
  if (!steps.length) issues.push('no Worker step completion evidence');
  if (!references.some(ref => ref.at >= end) && !(steps.at(-1)?.at >= end)) issues.push('missing Worker evidence at or after window end');
  const closing = references.find(ref => ref.closed && Number.isSafeInteger(ref.step));
  if (closing && closing.step !== steps.length) issues.push('closing Worker step count does not match captured completions');
  const clock = expectedClock(references, end);
  // Count original steps with completion/expected due time in [start,end).
  const expectedBefore = at => {
    const steps = Math.floor(clock.at(at) / RULE_STEP_MS + 1e-9);
    return steps > 0 && clock.dueAt(steps * SECOND / 30) >= at - 1e-7 ? steps - 1 : steps;
  };
  const expectedSteps = expectedBefore(end) - expectedBefore(start);
  const actualSteps = steps.filter(step => step.at >= start && step.at < end).length;
  const advanceRatio = expectedSteps > 0 ? actualSteps / expectedSteps : null;
  if (advanceRatio === null) issues.push('no positive expected advancement in the fixed window');

  const ageAt = (at, step) => Math.max(0, clock.elapsedAt(at) - clock.owedFromGameTime(step * SECOND / 30));
  const debtMs = walkAges(window, [{ at: -Infinity, value: 0 }, ...steps], ageAt);
  const displayRecords = displayFrames.filter(frame => Number.isFinite(frame.at) && Number.isFinite(frame.frame))
    .map(({ at, frame, displayFrame, interpolationDelayMs: sampleDelay }) => ({ at,
      value: { frame:displayFrame ?? frame, delayMs:sampleDelay ?? interpolationDelayMs } }));
  const freshnessMs = walkAges(window, displayRecords, (at, { frame, delayMs }) => Math.max(0, ageAt(at, frame) - delayMs));
  const windowDisplays = displayRecords.filter(record => record.at >= start && record.at < end);
  const observedDelayMs = windowDisplays.reduce((max, record) => Math.max(max, record.value.delayMs), interpolationDelayMs);
  if (!displayRecords.length || freshnessMs.missingMs) freshnessMs.reason = 'missing display rule frame at window start';
  if (issues.length) {
    debtMs.status = 'insufficient';
    freshnessMs.status = 'insufficient';
  }
  return {
    status: issues.length ? 'insufficient' : advanceRatio >= .99 && debtMs.status === 'pass' ? 'pass' : 'fail',
    issues, expectedSteps, actualSteps, advanceRatio, startDebtMs: debtMs.startAge, debtMs, freshnessMs,
    interpolationDelayMs:observedDelayMs,
  };
}

function correlatePresentations(submissions, presentations) {
  const byId = new Map();
  for (const frame of submissions) {
    if (Number.isSafeInteger(frame.submitId) && !byId.has(frame.submitId)) byId.set(frame.submitId, frame);
  }
  const seen = new Set();
  const frames = [];
  let repeated = 0;
  let unmatched = 0;
  let reversed = 0;
  const issues = [];
  for (const presentation of presentations) {
    const submission = byId.get(presentation.submitId);
    if (!submission) {
      unmatched++;
      issues.push({ at: presentation.at, reason: 'unmatched-world-submission' });
    }
    else if (seen.has(presentation.submitId)) repeated++;
    else if (presentation.at < submission.at) {
      reversed++;
      issues.push({ at: presentation.at, reason: 'world-submit-after-presentation' });
    }
    else {
      seen.add(presentation.submitId);
      frames.push({ ...submission, at: presentation.at, submittedAt: submission.at });
    }
  }
  return { frames, repeated, unmatched, reversed, issues };
}

function auditBenchmarkVariants(requested, observations) {
  const end = observations.at(-1) ?? {};
  const enforceThroughout = new Set(['renderer', 'renderOwner', 'worldApi', 'worldBatch', 'worldLink']);
  const expected = { ...requested };
  if (expected.renderOwner && expected.worldPacket) expected.worldTransport = expected.worldPacket === 'compact' ? 'compact' : 'state';
  const mismatches = [];
  for (const [field, wanted] of Object.entries(expected)) {
    if (wanted === undefined) continue;
    const samples = enforceThroughout.has(field) ? observations : [end];
    const observed = [...new Set(samples.map(sample => sample[field]).filter(value => value != null))];
    if (!observed.length || observed.some(value => value !== wanted)) mismatches.push({ field, requested: wanted, observed });
  }
  return { status: mismatches.length ? 'mismatched' : 'matched', actual: end, mismatches };
}

function summarizePublicationCadence(records, { start, end }, browserToNodeOffsetMs = 0) {
  const byRuleSteps = {};
  const byKind = {};
  const caps = new Set();
  const cost = { fullBytes: [], poseBytes: [], captureMs: [], sourceMs: [], copyMs: [], decodeMs: [],
    poseReceiveMs: [], poseRuleToReceiveMs: [] };
  let previous;
  let publications = 0;
  let advancingPublications = 0;
  let overCap = 0;
  let maxRuleSteps = null;
  for (const record of records) {
    const windowTime = record.at - browserToNodeOffsetMs;
    if (windowTime >= end) break;
    if (windowTime >= start) {
      publications++;
      const kind = record.publicationKind ?? 'unclassified';
      byKind[kind] = (byKind[kind] ?? 0) + 1;
      if (Number.isFinite(record.wireBytes) && (kind === 'full' || kind === 'pose')) cost[`${kind}Bytes`].push(record.wireBytes);
      for (const key of ['captureMs', 'sourceMs', 'copyMs', 'decodeMs']) {
        if (Number.isFinite(record.stepPoseCost?.[key])) cost[key].push(record.stepPoseCost[key]);
      }
      if (kind === 'pose' && Number.isFinite(record.receivedAt)) {
        cost.poseReceiveMs.push(record.receivedAt - record.at);
        if (Number.isFinite(record.stateAt)) cost.poseRuleToReceiveMs.push(record.receivedAt - record.stateAt);
      }
      const cap = record.publishMode === 'step-pose' ? 1 : record.publishSteps;
      if (cap !== undefined) caps.add(cap);
      if (previous && previous.battleEpoch === record.battleEpoch) {
        const steps = record.frame - previous.frame;
        if (steps >= 0) {
          byRuleSteps[steps] = (byRuleSteps[steps] ?? 0) + 1;
          maxRuleSteps = Math.max(maxRuleSteps ?? 0, steps);
          if (steps > 0) advancingPublications++;
          if (steps > cap) overCap++;
        }
      }
    }
    previous = record;
  }
  const declaredCap = caps.size === 1 ? caps.values().next().value : null;
  const status = maxRuleSteps === null ? 'insufficient' : overCap ? 'over-cap' : 'observed';
  const observedCost = Object.fromEntries(Object.entries(cost).filter(([, values]) => values.length).map(([key, values]) => {
    values.sort((a, b) => a - b);
    return [key, { count: values.length, p50: nearestRank(values, .5), p95: nearestRank(values, .95), p99: nearestRank(values, .99), max: values.at(-1) }];
  }));
  return { status, publications, advancingPublications, declaredCap, maxRuleSteps, byRuleSteps, byKind, overCap,
    ...(Object.keys(observedCost).length && { cost: observedCost }) };
}

module.exports = { auditBenchmarkVariants, calibrateMonotonic, correlatePresentations, selectWindow, summarizeFrames,
  summarizePublicationCadence, summarizeRuleWindow };
