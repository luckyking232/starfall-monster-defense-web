function change(source: string, before: string, after: string, occurrences = 1): string {
  if (source.split(before).length !== occurrences + 1) throw new Error('Original pose journal anchor changed');
  return source.replaceAll(before, after);
}

export function adaptPoseJournalSource(source: string, path: string): string {
  if (!path.endsWith('/MiniGameBattleUnit.lua') && !path.endsWith('/MiniGameBattleBullet.lua')) return source;
  let code = source.replaceAll('\r\n', '\n');
  if (path.endsWith('/MiniGameBattleUnit.lua')) {
    code = change(code, '      self:SavePosition(position.x, position.y, position.z)',
      '      __WebPoseAlias(position)\n      self:SavePosition(position.x, position.y, position.z)');
    code = change(code, '      z = z\n    }\n  end\n  \n  function unit:UpdateModelPosition',
      '      z = z\n    }\n    __WebPoseUnit(self)\n  end\n  \n  function unit:UpdateModelPosition');
    for (const line of ['      self.isFlip = self.savedFlip', '    self.curState = state', '      self.modelTimeScale = timeScale']) {
      code = change(code, line + '\n', line + '\n    __WebPoseUnit(self)\n');
    }
    code = change(code, '      self.model = nil\n    end\n    self.childModel',
      '      self.model = nil\n      __WebPoseUnit(self)\n    end\n    self.childModel');
    const parent = 'effect.transform.parent = self.model.transform';
    code = change(code, parent, parent + '\n      __WebPoseModel(effect)', 4);
    const right = '          self.model.transform.right = Vector3(direction.x, direction.y, direction.z)';
    code = change(code, right, right + '\n          __WebPoseModel(self.model)', 2);
  } else if (path.endsWith('/MiniGameBattleBullet.lua')) {
    const line = '      transform.right = Vector3(direction.x, direction.y, 0)';
    code = change(code, line, line + '\n      __WebPoseModel(self.model)');
    code = change(code, '    self:DealMove()\n', '    self:DealMove()\n    __WebPoseBullet(self)\n');
  }
  return code;
}

// Producer reads dirty originals. The separate in-process receiver proves its scene can
// be rebuilt from copied rows before choosing a production wire format.
export const BATTLE_POSE_JOURNAL_LUA = String.raw`
local function newPoseJournal(starts, originalOwners, audit)
  local activeUnits, activeBullets, positionsByTable = {},{},setmetatable({},{__mode='k'})
  local pendingUnits,pendingBullets,pendingModels,pendingEffects={},{},{},{}
  local unitRows,bulletRows,effectRows={},{},{}
  local modelRows=setmetatable({},{__mode='v'})
  local transformRows=setmetatable({},{__mode='k'})
  local backgroundRow
  local encoder=audit and newStepPoseEncoder()
  local function newCounters() return {frames=0,models=0,units=0,bullets=0,effects=0} end
  local counters=newCounters()
  local function vec(p) return p and {x=p.x,y=p.y,z=p.z} end
  local function modelChanged(model)
    if model then pendingModels[model.instance]=model end
  end
  local function unitChanged(unit)
    local uid=activeUnits[unit]
    if not uid then return end
    if unit.position then positionsByTable[unit.position]=unit end
    pendingUnits[uid]=unit
  end
  local function bulletChanged(bullet)
    local uid=activeBullets[bullet]
    if uid then pendingBullets[uid]=bullet end
  end
  local function capture(data,scene,control,background,seconds,borrowSource)
    local frame={curFixedFrame=control.curFixedFrame,isPause=control.isPause}
    local stage={stageId=data.stageId,killEnemyCount=data.killEnemyCount,curLevel=data.curLevel,
      curExp=data.curExp,selfHp=data.selfHp,selfMaxHp=data.selfMaxHp,speedIndex=data.speedIndex,
      pixelsPerUnit=scene.pixelsPerUnit,curMonsterWave=scene.curMonsterWave}
    local batch={frame=frame,stage=stage,seconds=seconds,background=background and background.instance,
      models={},units={},bullets={},effects=pendingEffects}
    if borrowSource then
      -- This batch is encoded synchronously, before the next Lua mutation.
      batch.owners,batch.starts=originalOwners,starts
    end
    counters.frames=counters.frames+1
    for instance,model in pairs(pendingModels) do
      counters.models=counters.models+1
      if borrowSource then
        batch.models[instance]=model
      else
        local t=model.transform
        local parent=originalOwners[t.parent]
        batch.models[instance]={parent=parent and parent.instance,localPosition=vec(t.localPosition),
          localScale=vec(t.localScale),right=vec(t.right),worldPath=model.worldPath,animation=model.animation,
          animationTime=model.animationTime,bornFrame=model.bornFrame,clipStart=starts[model],
          destroyed=model.destroyed,visible=model.visible,flipped=model.flipped,order=model.order}
      end
    end
    for uid,unit in pairs(pendingUnits) do
      counters.units=counters.units+1
      batch.units[uid]=unit and unit.id and not unit:IsDestroy() and
        (borrowSource and unit or {uid=uid,id=unit.id,position=vec(unit.position),camp=unit.camp,
          curState=unit.curState,isFlip=unit.isFlip,model=unit.model and unit.model.instance,
          modelTimeScale=unit.modelTimeScale}) or false
    end
    for uid,bullet in pairs(pendingBullets) do
      counters.bullets=counters.bullets+1
      batch.bullets[uid]=bullet and (borrowSource and bullet or
        {uid=uid,position=vec(bullet.position),model=bullet.model and bullet.model.instance}) or false
    end
    for _ in pairs(pendingEffects) do counters.effects=counters.effects+1 end
    pendingUnits,pendingBullets,pendingModels,pendingEffects={},{},{},{}
    return batch
  end
  local function modelRow(instance)
    local old=modelRows[instance]
    if old then return old end
    local value={instance=instance,transform={}}
    modelRows[instance]=value
    transformRows[value.transform]=value
    return value
  end
  local function receiveModel(instance,model)
    local row=modelRow(instance)
    row.transform.localPosition,row.transform.localScale,row.transform.right=model.localPosition,model.localScale,model.right
    row.transform.parent=model.parent and modelRow(model.parent).transform or nil
    row.worldPath,row.animation,row.animationTime,row.bornFrame=model.worldPath,model.animation,model.animationTime,model.bornFrame
    row.clipStart,row.destroyed,row.visible,row.flipped,row.order=model.clipStart,model.destroyed,model.visible,model.flipped,model.order
    return row
  end
  local function ordered(rows,desc)
    local values={}
    for _,row in pairs(rows) do values[#values+1]=row end
    table.sort(values,desc)
    return values
  end
  local function newestFirst(a,b) return a.uid>b.uid end
  local function isDestroyed() return false end
  return {
    model=modelChanged,unit=unitChanged,bullet=bulletChanged,capture=capture,
    clearPending=function() pendingUnits,pendingBullets,pendingModels,pendingEffects={},{},{},{} end,
    counters=function(reset)
      local previous=counters
      if reset then counters=newCounters() end
      return previous
    end,
    alias=function(position) local unit=positionsByTable[position]; if unit and unit.position==position then unitChanged(unit) end end,
    addUnit=function(unit)
      activeUnits[unit]=unit.uid
      unitChanged(unit)
      modelChanged(unit.model)
    end,
    removeUnit=function(unit)
      local uid=activeUnits[unit]
      if uid then pendingUnits[uid]=false; activeUnits[unit]=nil end
    end,
    addBullet=function(bullet)
      activeBullets[bullet]=bullet.uid
      bulletChanged(bullet)
      modelChanged(bullet.model)
    end,
    removeBullet=function(bullet)
      local uid=activeBullets[bullet]
      if uid then pendingBullets[uid]=false; activeBullets[bullet]=nil end
    end,
    effect=function(model,active)
      pendingEffects[model.instance]=active
      modelChanged(model)
    end,
    encode=function(batch,worldPose,fps)
      local frame=batch.frame.curFixedFrame or 0
      local receivedModels={}
      for instance,model in pairs(batch.models) do receivedModels[instance]=receiveModel(instance,model) end
      local function model(instance)
        if instance then return receivedModels[instance] or modelRow(instance) end
      end
      for uid,unit in pairs(batch.units) do
        if unit then
          unitRows[uid]={uid=uid,id=unit.id,position=unit.position,camp=unit.camp,
            curState=unit.curState,isFlip=unit.isFlip,model=model(unit.model),
            modelTimeScale=unit.modelTimeScale,IsDestroy=isDestroyed}
        else unitRows[uid]=nil end
      end
      for uid,bullet in pairs(batch.bullets) do
        bulletRows[uid]=bullet and {uid=uid,position=bullet.position,model=model(bullet.model)} or nil
      end
      for instance,active in pairs(batch.effects) do effectRows[instance]=active and model(instance) or nil end
      backgroundRow=model(batch.background)
      local units,bullets=ordered(unitRows,newestFirst),ordered(bulletRows,newestFirst)
      local positions,scales={},{}
      for _,unit in ipairs(units) do
        if unit.model then
          positions[unit.model]=unit.position
          if unit.model.animation then scales[unit.model]=unit.modelTimeScale or 1 end
        end
      end
      for _,bullet in ipairs(bullets) do if bullet.model then positions[bullet.model]=bullet.position end end
      local ppu=batch.stage.pixelsPerUnit
      local function pose(model) return worldPose(model,positions,ppu,transformRows) end
      local function time(model)
        local scale=scales[model]
        if not scale then return model.animationTime or 0 end
        local clipSeconds=math.min(batch.seconds,math.max(0,frame-(model.clipStart or model.bornFrame))/fps)
        return (model.animationTime or 0)+clipSeconds*scale
      end
      local shadow={pixelsPerUnit=ppu,curMonsterWave=batch.stage.curMonsterWave,allUnit=units,allBullet=bullets}
      return encoder(batch.stage,shadow,batch.frame,pose,backgroundRow,effectRows,fps,time)
    end,
  }
end
`;
