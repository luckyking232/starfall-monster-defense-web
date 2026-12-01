/** Verify selected speed and unattended controls without rewriting any native time stops. */
function inspectDesktopContract(window, speeds, inputs, inputOverflowAt) {
  const { start, end } = window;
  const speedAtStart = speeds.findLast(sample => sample.at <= start)?.speedIndex ?? null;
  const changes = speeds.filter(sample => sample.at > start && sample.at < end);
  const offSpeed = [];
  let current = { at: start, speedIndex: speedAtStart };
  for (const next of [...changes, { at: end, speedIndex: null }]) {
    if (current.speedIndex !== null && current.speedIndex !== 2 && current.at < next.at) {
      offSpeed.push({ start: current.at, end: next.at, speedIndex: current.speedIndex });
    }
    current = next;
  }
  const inputCounts = {};
  for (const sample of inputs) {
    if (sample.at >= start && sample.at < end) inputCounts[sample.source] = (inputCounts[sample.source] ?? 0) + 1;
  }
  const issues = [];
  const invalid = offSpeed.length > 0 || Object.keys(inputCounts).length > 0;
  if (offSpeed.length) issues.push('player-selected battle speed differed from 2× within the fixed window');
  if (Object.keys(inputCounts).length) issues.push('game input occurred within the unattended fixed window');
  if (speedAtStart === null) issues.push('no observed player-selected speed at the fixed-window start');
  if (inputOverflowAt != null && inputOverflowAt < end) issues.push('game input observation exceeded its bounded recorder');
  return { status: invalid ? 'invalid' : issues.length ? 'insufficient' : 'valid',
    issues, speedAtStart, offSpeed, inputCounts };
}

/** Marker IDs belong to world states. An independent ordinal is required to attest submission delivery. */
function auditSubmittedFrames(submissions) {
  const frames = [];
  const issues = new Set();
  let repeated = 0;
  const hasSequence = submissions.some(frame => frame.submissionSequence !== undefined);
  let sequenceAttested = hasSequence;
  for (let index = 0; index < submissions.length; index++) {
    const source = submissions[index];
    let record = source;
    if (source.displaySampleId !== undefined) {
      const { displayFrame, interpolationDelayMs, poseAt, stateAt, frame } = source;
      if (!Number.isFinite(displayFrame) || displayFrame > frame || displayFrame < frame - 2 ||
          !Number.isFinite(interpolationDelayMs) || interpolationDelayMs < 0 || interpolationDelayMs > 1000 / 30 ||
          !Number.isFinite(poseAt) || !Number.isFinite(stateAt) || poseAt > stateAt ||
          (interpolationDelayMs === 0 ? displayFrame !== frame : displayFrame === frame)) {
        issues.add('invalid interpolated display sample');
        continue;
      }
      record = { ...source, authoritativeId: source.submitId, submitId: source.displaySampleId };
    }
    if (hasSequence && record.submissionSequence !== index + 1) {
      issues.add('missing or out-of-order actual submission sequence');
      sequenceAttested = false;
    }
    const previous = frames.at(-1);
    if (!Number.isSafeInteger(record.submitId) || record.submitId <= 0 || !Number.isFinite(record.at) ||
        (previous && (record.submitId < previous.submitId || record.at < previous.at))) {
      issues.add('invalid or out-of-order submitted marker identifier');
      continue;
    }
    if (previous?.submitId === record.submitId) {
      if (previous.frame !== record.frame || previous.displayFrame !== record.displayFrame ||
          previous.authoritativeId !== record.authoritativeId) issues.add('a marker identifier was reused for a different display sample');
      repeated++;
    } else frames.push(record);
  }
  return { frames, repeated, sequenceAttested, issues: [...issues] };
}

module.exports = { inspectDesktopContract, auditSubmittedFrames };
