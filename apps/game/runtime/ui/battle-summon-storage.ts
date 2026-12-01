export const BATTLE_SUMMON_STORAGE_LUA = String.raw`
-- The original array still owns each slot and its insertion order. A stage index
-- is scoped to that array, and the retired map cannot keep an old stage alive.
local stages=setmetatable({},{__mode='k'})
local retired=setmetatable({},{__mode='kv'})
local slotTag={}

local function fullyReset(unit)
  return unit.uid==nil and unit.id==nil and unit.curState==nil and unit.needDestroy==nil and
    unit.model==nil and unit.remainTime==nil and unit.battleUnitType==nil
end

function __WebAddSummonSlot(unit)
  local list=MiniGameBattleScene.cardSummonList
  if type(unit.uid)~='number' or type(unit.id)~='number' then
    table.insert(list,1,unit)
    return
  end
  local stage=stages[list]
  if not stage then
    stage={byUnit=setmetatable({},{__mode='k'})}
    stages[list]=stage
  end
  local previous=stage.byUnit[unit]
  if previous then
    -- Multiple original slots for the same unit make removal ownership ambiguous.
    previous.pinned=true
    previous.unit=unit
    retired[previous]=nil
    table.insert(list,1,unit)
    return
  end
  local slot={[slotTag]=true,unit=unit,uid=unit.uid,id=unit.id}
  stage.byUnit[unit]=slot
  table.insert(list,1,slot)
end

function __WebRetireSummonSlot(unit)
  local list=MiniGameBattleScene.cardSummonList
  local stage=stages[list]
  local slot=stage and stage.byUnit[unit]
  if not slot or slot.pinned or slot.unit~=unit or not fullyReset(unit) then return end
  retired[slot]=unit
  slot.unit=nil
  if not stage.reported then
    stage.reported=true
    __HostCall('battle.summonStorage.used',MiniGameBattleControl.curFixedFrame,slot.uid)
  end
end

function __WebRestoreSummonSlot(unit)
  local scene=MiniGameBattleScene
  local stage=scene and stages[scene.cardSummonList]
  local slot=stage and stage.byUnit[unit]
  if slot and retired[slot]==unit then
    slot.unit=unit
    retired[slot]=nil
  end
end

function __WebResolveSummonSlot(list,index,observeOnly)
  local slot=list[index]
  if type(slot)~='table' or not slot[slotTag] then return slot end
  local unit=slot.unit
  if not unit then
    unit=retired[slot]
    if unit and not observeOnly and not fullyReset(unit) then
      slot.unit=unit
      retired[slot]=nil
    end
  end
  return unit,slot.uid,slot.id
end

function __WebRemoveSummonSlot(list,index)
  -- Earlier native callbacks may have inserted at the front. Remove the original
  -- numeric index after those callbacks, even if it now names another slot.
  local slot=table.remove(list,index)
  if type(slot)~='table' or not slot[slotTag] then return end
  local unit=slot.unit or retired[slot]
  local stage=stages[list]
  if unit and stage and stage.byUnit[unit]==slot then stage.byUnit[unit]=nil end
end
`;

function replaceOriginal(source: string, original: string, update: string, count = 1): string {
  if (source.split(original).length !== count + 1) throw new Error('Original summon storage anchor changed');
  return source.replaceAll(original, update);
}

export function adaptBattleSummonStorage(source: string, path: string, lean: boolean): string {
  if (path.endsWith('/MiniGameBattleScene.lua')) {
    let code = source.replaceAll('\r\n', '\n');
    code = replaceOriginal(code, 'local summon = cardSummonList[i]', 'local summon = __WebResolveSummonSlot(cardSummonList, i)');
    code = replaceOriginal(code, 'if summon:IsDead() == false and', 'if summon and summon:IsDead() == false and');
    code = replaceOriginal(code, 'table.remove(cardSummonList, i)', '__WebRemoveSummonSlot(cardSummonList, i)');
    if (lean) code = replaceOriginal(code, 'for _,unit in ipairs(list) do\n    if unit.needDestroy==true',
      'for i=1,#list do\n    local unit=__WebResolveSummonSlot(list,i)\n    if unit and unit.needDestroy==true');
    return code;
  }
  if (path.endsWith('/MiniGameBattleUnit.lua')) {
    let code = source.replaceAll('\r\n', '\n');
    code = replaceOriginal(code, '    MiniGameBattleSceneMgr.RemoveUnit(self)\n    self:Destroy()\n',
      '    MiniGameBattleSceneMgr.RemoveUnit(self)\n    self:Destroy()\n    __WebRetireSummonSlot(self)\n');
    code = replaceOriginal(code, '  function unit:Init()\n', '  function unit:Init()\n    __WebRestoreSummonSlot(self)\n');
    code = replaceOriginal(code, '    self.curState = state\n', '    self.curState = state\n    __WebRestoreSummonSlot(self)\n');
    return replaceOriginal(code, '        self.needDestroy = true\n', '        self.needDestroy = true\n        __WebRestoreSummonSlot(self)\n');
  }
  if (path.endsWith('/MiniGameBattleAction.lua') || path.endsWith('/MiniGameBattleBullet.lua')) {
    return replaceOriginal(source, 'table.insert(MiniGameBattleScene.cardSummonList, 1, summonUnit)',
      '__WebAddSummonSlot(summonUnit)', path.endsWith('/MiniGameBattleAction.lua') ? 2 : 1);
  }
  return source;
}
