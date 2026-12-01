const targetSelection = '        unitList, camp = MiniGameBattleChoose.GetBuffTargetUnitList(from, tos, targetId, buffConfig, extraParams)';

const UID_SNAPSHOT_LUA = String.raw`
local nativeChoose, nativeBuffTargets, nativeTargets, nativeCopy, nativePairs, reported

function __WebBindBuffTargetUidSnapshot()
  nativeChoose = MiniGameBattleChoose
  nativeBuffTargets = nativeChoose.GetBuffTargetUnitList
  nativeTargets = nativeChoose.GetTargetUnitList
  nativeCopy, nativePairs = SimpleCopy, pairs
  reported = {}
end

local function snapshotCardUids()
  local scene = MiniGameBattleScene
  if type(scene) ~= 'table' or getmetatable(scene) ~= nil then return end
  local cards = rawget(scene, 'cardList')
  if type(cards) ~= 'table' or getmetatable(cards) ~= nil then return end
  local count, length, targets = 0, #cards, {}
  for index, card in nativePairs(cards) do
    if math.type(index) ~= 'integer' or index < 1 or index > length or
      type(card) ~= 'table' or getmetatable(card) ~= nil then return end
    local uid = rawget(card, 'uid')
    if type(uid) ~= 'number' or uid ~= uid then return end
    targets[index] = {uid = uid}
    count = count + 1
  end
  if count == length then return targets end
end

local function selectBuffTargets(id, from, tos, targetId, buffConfig, extraParams)
  local choose = MiniGameBattleChoose
  if targetId == 3004 and (id == 78040521 or id == 78040522) and
    nativeChoose and choose == nativeChoose and getmetatable(choose) == nil and
    choose.GetBuffTargetUnitList == nativeBuffTargets and choose.GetTargetUnitList == nativeTargets and
    SimpleCopy == nativeCopy and pairs == nativePairs then
    -- One fresh copy per native config, before the first NewBuff callback.
    local targets = snapshotCardUids()
    if targets then
      if #targets > 0 and not reported[id] then
        reported[id] = true
        __HostCall('battle.buffTargetUidSnapshot.used', id, #targets)
      end
      return targets
    end
  end
  return choose.GetBuffTargetUnitList(from, tos, targetId, buffConfig, extraParams)
end
`;

export function adaptBuffTargetUidSnapshot(source: string): string {
  if (source.split(targetSelection).length !== 2) throw new Error('Original Buff target selection changed');
  return UID_SNAPSHOT_LUA + source.replace(targetSelection,
    '        unitList, camp = selectBuffTargets(id, from, tos, targetId, buffConfig, extraParams)');
}
