const sceneExpiry = String.raw`
-- The original summon list includes units destroyed by a contract outside its expiry loop.
-- Track whether the original loop can act. Keep its list and its callback/removal order.
local pendingSummonExpiry=setmetatable({},{__mode='k'})
local reportedSummonExpiry=setmetatable({},{__mode='k'})

function __WebMarkSummonExpiry()
  local list=MiniGameBattleScene.cardSummonList
  pendingSummonExpiry[list]=true
end

local function shouldSweepSummons(list)
  if pendingSummonExpiry[list] then
    pendingSummonExpiry[list]=nil
    return true
  end
  if #list>0 and not reportedSummonExpiry[list] then
    reportedSummonExpiry[list]=true
    __HostCall('battle.unitMaintenance.used',MiniGameBattleControl.curFixedFrame,#list)
  end
  return false
end

local function retainSummonExpiry(list,dead,destroy)
  -- A callback can change the original list while the numeric loop is in progress.
  for _,unit in ipairs(list) do
    if unit.needDestroy==true and unit.curState~=dead and unit.curState~=destroy then
      pendingSummonExpiry[list]=true
      return
    end
  end
end
`;

const originalSummonSweep = `  local cardSummonList = MiniGameBattleScene.cardSummonList
  for i = #cardSummonList, 1, -1 do
    local summon = cardSummonList[i]
    if summon:IsDead() == false and false == summon:IsDestroy() and summon.needDestroy == true then
      summon.needDestroy = nil
      MiniGameBattleAction.DealDying(summon)
      table.remove(cardSummonList, i)
    end
  end`;

const originalFreezeUpdate = `    if true == self.isTimePause or true == self.isFreeze then
      self:SetModelTimeScale(0)
      return
    else
      self:SetModelTimeScale(1)
    end
    self:DealTriggerSkill(MINI_GAME_TRIGGER_CONDITION.CD)`;

const leanFreezeUpdate = `    local frozen = self.isTimePause == true or self.isFreeze == true
    local timeScale = frozen and 0 or 1
    if self.savedModelTimeScale ~= timeScale or self.modelTimeScale ~= timeScale then
      self:SetModelTimeScale(timeScale)
    end
    if frozen then return end
    local condition = MINI_GAME_TRIGGER_CONDITION.CD
    if self.skillTriggerTable[condition] ~= nil then self:DealTriggerSkill(condition) end`;

function replaceOriginal(source: string, original: string, next: string): string {
  if (source.split(original).length !== 2) throw new Error('Original unit maintenance anchor changed');
  return source.replace(original, next);
}

export function adaptBattleUnitMaintenance(source: string, path: string, lean = true): string {
  if (lean && path.endsWith('/MiniGameBattleScene.lua')) {
    let adapted = source.replaceAll('\r\n', '\n');
    const monsterSweep = '  local allMonsterList = MiniGameBattleScene.aliveMonsterList';
    adapted = replaceOriginal(adapted, monsterSweep,
      `  local dead, destroy, hp = BATTLE_STATE_ENUM.DEAD, BATTLE_STATE_ENUM.DESTROY, ATTR_ENUM.hp\n${monsterSweep}`);
    adapted = replaceOriginal(adapted,
      '    if monster:IsDead() == false and false == monster:IsDestroy() and (monster.needDestroy == true or monster.tempHpPer and monster:GetHp() <= 0) then',
      '    if monster.curState ~= dead and monster.curState ~= destroy and (monster.needDestroy == true or monster.tempHpPer and (monster.attrMap[hp] or 0) <= 0) then');
    const [list, ...loop] = originalSummonSweep.split('\n');
    adapted = replaceOriginal(adapted, originalSummonSweep,
      `${list}\n  if shouldSweepSummons(cardSummonList) then\n${loop.map(line => `  ${line}`).join('\n')}\n    retainSummonExpiry(cardSummonList,dead,destroy)\n  end`);
    return `${sceneExpiry}\n${adapted}`;
  }
  if (path.endsWith('/MiniGameBattleUnit.lua')) {
    let adapted = source.replaceAll('\r\n', '\n');
    for (const [effect, present] of [
      ['MOVE_SPD_CHANGE_WITH_EFFECT', 'hasMoveSpeedEffect'],
      ['ANNISI_TALENT_FREEZE', 'hasFreezeEffect'],
      ['FEINISI_PASSIVE_BLEEDING', 'hasBleedEffect'],
    ] as const) {
      const query = `self:ContainEffectId(MINI_GAME_BUFF_EFFECT_ID.${effect})`;
      const originalRemove = effect === 'MOVE_SPD_CHANGE_WITH_EFFECT' ? `${query} == false` : `false == ${query}`;
      // The native query only reads the cache. Keep it beside its own effect so
      // creation or destruction can still affect the later checks.
      adapted = replaceOriginal(adapted, `    if ${query} and `,
        `    local ${present} = ${query}\n    if ${present} and `);
      adapted = replaceOriginal(adapted, `    elseif ${originalRemove} and `,
        `    elseif ${present} == false and `);
    }
    if (!lean) return adapted;
    adapted = replaceOriginal(adapted, '        self.needDestroy = true', '        self.needDestroy = true\n        __WebMarkSummonExpiry()');
    adapted = replaceOriginal(adapted, '    self.curState = state\n',
      '    self.curState = state\n    if self.needDestroy == true then __WebMarkSummonExpiry() end\n');
    adapted = replaceOriginal(adapted, '  function unit:Update()\n    if self:IsDestroy() == true then',
      '  function unit:Update()\n    if self.curState == BATTLE_STATE_ENUM.DESTROY then');
    return replaceOriginal(adapted, originalFreezeUpdate, leanFreezeUpdate);
  }
  return source;
}
