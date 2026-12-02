const originalSnapshotFilter = '    for i, buff in ipairs(sortBuffList) do\n      if buff.deduceType then\n';
const timedSnapshotFilter = '    for i, buff in ipairs(sortBuffList) do\n      if buff.deduceType and buff.deducePerFrames ~= nil then\n';

function replaceOnce(source: string, before: string, after: string): string {
  if (source.split(before).length !== 2) throw new Error('Original timed buff source has changed');
  return source.replace(before, after);
}

export function adaptTimedBattleBuffs(source: string, report = false): string {
  // Native Init sets deducePerFrames before registration. Native Update does
  // no work for the event-driven listeners without that period.
  const scheduled = replaceOnce(source.replaceAll('\r\n','\n'), originalSnapshotFilter, timedSnapshotFilter);
  if (!report) return scheduled;
  const signature = 'function MiniGameBattleBuffMgr.UpdateAllBuff(curFixedFrame)';
  const update = '    if buff then\n      buff:Update(curFixedFrame)\n    end';
  const audited = String.raw`    if buff then
      local due = observeTimedBuff and buff.curState == BUFF_STATE_ENUM.SETTLED and buff.deduceType
        and buff.deducePerFrames ~= nil and curFixedFrame >= buff.deducePerFrames + buff.lastDeduceFrame
      if due then observeTimedBuff = false end
      buff:Update(curFixedFrame)
      if due then __HostCall('battle.buffDispatch.used','timed',curFixedFrame) end
    end`;
  return replaceOnce(replaceOnce(scheduled, signature, 'local observeTimedBuff = true\n' + signature), update, audited);
}
