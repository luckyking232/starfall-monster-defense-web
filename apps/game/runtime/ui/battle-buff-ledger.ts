const LINKED_LEDGER = String.raw`
local nativeBuff,entries,timedFirst,timedLast,ordinal,receipts

local function resetLinkedLedger()
  nativeBuff,entries,timedFirst,timedLast,ordinal,receipts=nil,{},nil,nil,0,{}
end

local function ledgerReceipt(route,frame)
  frame=frame or MiniGameBattleControl and MiniGameBattleControl.curFixedFrame or 0
  if route~='fallback' and frame<1 then return end
  if not receipts[route] then
    receipts[route]=true
    __HostCall('battle.buffLedgerUsed',route,frame)
  end
end

local function readLedgerOrder()
  if not entries then return table.move(sortBuffList,1,#sortBuffList,1,{}) end
  local ordered={}
  for _,entry in pairs(entries) do ordered[#ordered+1]=entry end
  table.sort(ordered,function(a,b) return a.ordinal<b.ordinal end)
  for i,entry in ipairs(ordered) do ordered[i]=entry.buff end
  return ordered
end

local function restoreOriginalLedger(noteFallback)
  if not entries then return end
  sortBuffList=readLedgerOrder()
  nativeBuff,entries,timedFirst,timedLast=nil,nil,nil,nil
  if noteFallback then ledgerReceipt('fallback') end
end

function __WebRegisterNativeBuff(buff)
  if entries then nativeBuff=buff end
  return MiniGameBattleBuffMgr.AddToBuffList(buff)
end

function __WebBeforeNativeBuffClear(buff)
  if entries and savedBuffList[buff.uid]==buff then restoreOriginalLedger(true) end
end

-- Expose the logical order to native diagnostic tools without retaining a second live array.
MiniGameBattleBuffMgr.__WebReadBuffLedger=readLedgerOrder

local function addLinkedBuff(buff)
  local trusted=nativeBuff==buff and type(buff)=='table' and getmetatable(buff)==nil
  nativeBuff=nil
  local uid=trusted and buff.uid
  if type(uid)~='number' or uid<=0 or uid%1~=0 or entries[uid] or savedBuffList[uid] then
    restoreOriginalLedger(true)
    return false
  end
  ordinal=ordinal+1
  local entry={buff=buff,uid=uid,ordinal=ordinal}
  entries[uid]=entry
  savedBuffList[uid]=buff
  sortBuffListChanged=true
  if buff.deduceType and buff.deducePerFrames~=nil then
    entry.timed=true
    entry.previous=timedLast
    if timedLast then timedLast.next=entry else timedFirst=entry end
    timedLast=entry
  end
  return true
end

local function removeLinkedBuff(uid)
  local entry=entries[uid]
  if uid~=nil and entry==nil and savedBuffList[uid]==nil then return true end
  if not entry or savedBuffList[uid]~=entry.buff or entry.buff.uid~=uid then
    restoreOriginalLedger(true)
    return false
  end
  if entry.timed then
    local previous,nextEntry=entry.previous,entry.next
    if previous then previous.next=nextEntry else timedFirst=nextEntry end
    if nextEntry then nextEntry.previous=previous else timedLast=previous end
  end
  entries[uid]=nil
  savedBuffList[uid]=nil
  sortBuffListChanged=true
  ledgerReceipt('remove')
  return true
end

local function readLinkedTimedSnapshot()
  local uids={}
  local entry,previous=timedFirst,nil
  while entry do
    local buff=entry.buff
    if entry.previous~=previous or savedBuffList[entry.uid]~=buff or buff.uid~=entry.uid or
        not buff.deduceType or buff.deducePerFrames==nil then
      restoreOriginalLedger(true)
      return nil
    end
    uids[#uids+1]=entry.uid
    previous,entry=entry,entry.next
  end
  if previous~=timedLast then
    restoreOriginalLedger(true)
    return nil
  end
  return uids
end

resetLinkedLedger()
`;

function replaceOnce(source: string, before: string, after: string): string {
  if (source.split(before).length !== 2) throw new Error('Original linked buff ledger source changed');
  return source.replace(before, after);
}

export function adaptLinkedBuffLedger(timedSource: string): string {
  let code = timedSource.replaceAll('\r\n', '\n');
  for (const [anchor, addition] of [
    ['local buffGlobalIndex = 0', LINKED_LEDGER],
    ['  sortBuffList = {}', '  resetLinkedLedger()'],
    ['function MiniGameBattleBuffMgr.AddToBuffList(buff)', '  if entries and addLinkedBuff(buff) then return end'],
    ['function MiniGameBattleBuffMgr.RemoveFromBuffList(uid)', '  if entries and removeLinkedBuff(uid) then return end'],
    ['function MiniGameBattleBuffMgr.ClearAllBuff()', '  restoreOriginalLedger(false)'],
  ]) code = replaceOnce(code, anchor + '\n', anchor + '\n' + addition + '\n');
  const rebuild = '    tempUidList = {}\n    for i, buff in ipairs(sortBuffList) do\n' +
    '      if buff.deduceType and buff.deducePerFrames ~= nil then\n        table.insert(tempUidList, buff.uid)\n      end\n    end';
  return replaceOnce(code, rebuild, String.raw`    if entries then tempUidList=readLinkedTimedSnapshot() end
    if tempUidList then
      if #tempUidList>0 then ledgerReceipt('snapshot',curFixedFrame) end
    else
${rebuild.split('\n').map(line => '  ' + line).join('\n')}
    end`);
}

export function adaptNativeBuffLedgerRegistration(source: string): string {
  const code = replaceOnce(source.replaceAll('\r\n', '\n'), '    MiniGameBattleBuffMgr.AddToBuffList(self)',
    '    __WebRegisterNativeBuff(self)');
  return replaceOnce(code, '  function buff:Clear()\n', '  function buff:Clear()\n    __WebBeforeNativeBuffClear(self)\n');
}
