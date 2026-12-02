// Original modules are executed in the window VM so buttons and rules share Lua objects.
export const BATTLE_BASE = ['BattleConst', 'MiniGameBattleConst', 'BaseShootMonsterGroup',
  'MiniGameBattleControl', 'MiniGameBattleData', 'MiniGameBattleMgr', 'MiniGameBattleScene'];
export const BATTLE_COMBAT = ['source-derived-helpers', 'BaseAttribute', 'BaseShootSkill',
  'BaseShootSkillBuff', 'BaseSkillParameter', 'CardAttribute', 'MathUtil', 'MiniGameBattleAction',
  'MiniGameBattleBuff', 'MiniGameBattleBuffEffect', 'MiniGameBattleBuffMgr', 'MiniGameBattleBullet',
  'MiniGameBattleChoose', 'MiniGameBattleDataCount', 'MiniGameBattleUnit'];

export const BATTLE_PLATFORM = String.raw`
local noop = function() end
local function vector(x,y,z) return {x=x or 0,y=y or 0,z=z or 0} end
local function f32(n) return string.unpack('f',string.pack('f',n)) end
local function scale(x,y,z) return vector(f32(x),f32(y),f32(z)) end
Vector3, typeof = vector, function(t) return t end
CS = {UnityEngine={Animator='Animator'}}
Application={platform='WebGLPlayer',targetFrameRate=60}
RuntimePlatform={WindowsEditor='WindowsEditor',OSXEditor='OSXEditor'}
Screen={width=1334,height=750}
MiniGameBattleCamera={enabled=false, orthographicSize=5}
MiniGameBattleCameraObject={}
CameraUtil={SetCameraCullingMask=function(_,mask) MiniGameBattleCamera.cullingMask=mask end}
SettingUtil={UpdateFPS=noop}
require('GlobalConst')
local originalUI=require('UIUtil')
UIUtil.SetBtnText=originalUI.SetBtnText
UIUtil.SetText=originalUI.SetText
UIUtil.GetResUrl=originalUI.GetResUrl
PlayerPrefsUtil={GetInt=function(key,default) return __HostCall('prefs.get',key,default) end,
                SetInt=function(key,value) __HostCall('prefs.set',key,value) end}
PLAYER_PREF_ENUM={MINI_GAME_BATTLE_SPEED='speed'}
PLAYER_PREF_DEFAULT_VALUE={MINI_GAME_BATTLE_SPEED=1}
LoginData.gameTimescale=1
local boundarySnapshot=false
LoginData.SetTimeScale=function(value)
  if LoginData.gameTimescale==value then return end
  LoginData.gameTimescale=value
  boundarySnapshot=true
  __HostCall('battle.clock',value,MiniGameBattleControl.curFixedFrame or 0)
end
SoundUtil={SetSfxSpeedInBattle=function(speed) __HostCall('audio.speed',speed) end, PlayLastMusic=noop,
  PlayMusic=function(id) local c=TableData.GetConfig(id,'BaseSoundPath'); __HostCall('audio.play','bgm',c.path) end,
  PlaySfxInBattle=function(path,bank,obj)
    return __HostCall('audio.play','sfx',path,MiniGameBattleControl.curFixedFrame or 0,obj and obj.instance)
  end,
  StopCurMusic=function() __HostCall('audio.stop','bgm') end,
  StopSoundEvent=function(id) __HostCall('audio.stop',id) end}
SkeletonAnimationUtil={TwinkleColor=noop}
local effects={}
local effectLifetimes=__JsonDecode(__HostCall('native.effectLifetimes'))
local function fixedFrame() return MiniGameBattleControl.curFixedFrame or 0 end
local compactWorld=__WebCompactWorld
local publishIntermediatePose=__WebPublishIntermediatePose
local publishStepPose=__WebPublishStepPose
local publishSourcePose=__WebPublishSourcePose
local publishSourceFull=__WebPublishSourceFull
local lastFullFrame
local encodeStepPose=publishStepPose and not publishSourcePose and newStepPoseEncoder()
local encodeSourcePose=publishSourcePose and newSourcePoseWire()
local animationStarts=(publishIntermediatePose or publishStepPose) and setmetatable({},{__mode='k'})
local trailPaths=compactWorld and __JsonDecode(__HostCall('native.trailModels'))
local trailHistoryDelta=compactWorld and __WebTrailHistoryDelta==true
local directTrailRecovery=trailHistoryDelta and __WebDirectTrailRecovery==true
local deltaTrails,deltaTrailAges
local trailCheckpoint,lastTrailCheckpoint
local visualRows,recordedEffects={}, {}
local recordVisual,sampleTrails,flushVisuals
local hadTrails,visualSequence=false,0
local poseJournal
local function trackEffect(object)
  effects[object.instance]=object
  if poseJournal then poseJournal.effect(object,true) end
  if compactWorld and not recordedEffects[object.instance] then
    recordedEffects[object.instance]=true
    recordVisual('effect-begin',object)
  end
end
local function destroyObject(obj)
  if compactWorld then
    if recordedEffects[obj.instance] then recordVisual('effect-end',obj) end
    recordedEffects[obj.instance]=nil
  end
  obj.destroyed=true
  effects[obj.instance]=nil
  if poseJournal then poseJournal.effect(obj,false) end
end
local function clearEffects()
  for _,obj in pairs(effects) do
    if compactWorld and recordedEffects[obj.instance] then recordVisual('effect-end',obj) end
    obj.destroyed=true
    if poseJournal then poseJournal.effect(obj,false) end
  end
  effects={}
  if compactWorld and flushVisuals then flushVisuals() end
end
EffectUtil={SetAutoDestroyCallback=function(object,callback)
    local lifetime=effectLifetimes[object.path:lower()]
    if lifetime and lifetime.loop then
      object.endFrame=nil
    else
      local seconds=lifetime and lifetime.seconds or 0
      object.endFrame=object.bornFrame+math.max(1,math.ceil(seconds*BATTLE_CONFIG_ENUM.FIXED_FPS))
    end
    object.onComplete=callback
    trackEffect(object)
  end,
  Overturn=function(effect,flip)
    effect.flipped=flip
    if poseJournal then poseJournal.model(effect) end
  end}
SoundManager={ClearTempBanks=noop}
BattleResourceManager={SetBattleRootScale=noop,ClearBattleResource=clearEffects,
  DestroyGameObject=function(_,obj) destroyObject(obj) end,
  AddGameObject=function(_,obj,x,y,z,sx,sy,sz)
    obj.transform.localPosition=vector(x,y,z)
    obj.transform.localScale=scale(sx or 1,sy or 1,sz or 1)
    if poseJournal then poseJournal.model(obj) end
  end}
local prefabs=__JsonDecode(__HostCall('native.models'))
ResourceManager={}
local resourceInstance=0
local transformOwners=setmetatable({},{__mode='k'})
if __WebUsePoseJournal then
  poseJournal=newPoseJournal(animationStarts,transformOwners,not publishSourcePose)
  __WebPoseUnit=function(unit) poseJournal.unit(unit) end
  __WebPoseBullet=function(bullet) poseJournal.bullet(bullet) end
  __WebPoseAlias=function(position) poseJournal.alias(position) end
  __WebPoseModel=function(model) poseJournal.model(model) end
  __WebSourcePoseCounters=function(reset) return __JsonEncode(poseJournal.counters(reset)) end
  local scene=MiniGameBattleSceneMgr
  local addUnit,removeUnit,addBullet,removeBullet=scene.AddUnit,scene.RemoveUnit,scene.AddBullet,scene.RemoveBullet
  function scene.AddUnit(...)
    local unit=addUnit(...)
    poseJournal.addUnit(unit)
    return unit
  end
  function scene.RemoveUnit(unit)
    removeUnit(unit)
    poseJournal.removeUnit(unit)
  end
  function scene.AddBullet(...)
    local bullet=addBullet(...)
    poseJournal.addBullet(bullet)
    return bullet
  end
  function scene.RemoveBullet(bullet)
    removeBullet(bullet)
    poseJournal.removeBullet(bullet)
  end
end
local transformMetatable={__newindex=function(transform,key,value)
  rawset(transform,key,value)
  if key=='parent' and transformOwners[value] then
    local object=transformOwners[transform]
    trackEffect(object)
  end
end}
function ResourceManager.Instantiate(path)
  local worldPath=path:lower()
  local source=prefabs[worldPath]
  local clips={Length=0}
  local sockets={}
  if source then
    for i,clip in ipairs(source.clips) do clips[i-1]=clip; clips.Length=i end
    for name,position in pairs(source.sockets) do sockets[name]={transform={localPosition=position}} end
  end
  local animator=source and #source.clips>0 and {speed=1,runtimeAnimatorController={animationClips=clips}} or nil
  resourceInstance=resourceInstance+1
  local object={path=path,worldPath=worldPath,instance=resourceInstance,bornFrame=fixedFrame(),
    transform={localPosition=vector(),localScale=scale(1,1,1)}, sockets=sockets, animator=animator,
    SetActive=function(self,visible)
      self.visible=visible
      if poseJournal then poseJournal.model(self) end
    end,
    GetComponentInChildren=function(_,kind) if kind=='Animator' then return animator end end,
    Get3DPositionToUIPosition=function(self,camera)
      local p=self.transform.localPosition
      local factor=Screen.height/(2*camera.orthographicSize)
      return {x=Screen.width/2+p.x*factor,y=Screen.height/2-p.y*factor}
    end}
  -- Original Lua recursively copies unit tables, so keep transform ownership outside them.
  transformOwners[object.transform]=object
  setmetatable(object.transform,transformMetatable)
  if poseJournal then poseJournal.model(object) end
  return object
end
ResourceManager.DestroyGameObject=destroyObject
LuaUtil={FindChild=function(obj,key) return obj.sockets[key] end, ChangeLayer=noop,
  SetLocalPos=function(obj,x,y,z)
    obj.transform.localPosition=vector(x,y,z)
    if poseJournal then poseJournal.model(obj) end
  end,
  SetScale=function(obj,x,y,z,multiply)
    local s=obj.transform.localScale
    if multiply then x,y,z=x*s.x,y*s.y,z*s.z end
    obj.transform.localScale=scale(x,y,z)
    if poseJournal then poseJournal.model(obj) end
  end,
  SetChildrenOrderInLayer=function(obj,n)
    obj.order=n
    if poseJournal then poseJournal.model(obj) end
  end,
  PlayAnimator=function(obj,state)
    if obj then
      obj.animation=state;obj.animationTime=0
      if animationStarts then animationStarts[obj]=fixedFrame() end
      if poseJournal then poseJournal.model(obj) end
    end
  end}
SortingHelper=require('SortingHelper')
CS.Launch={Singleton={transform={}}}
FairyGUI={GObjectPool=function()
  return {Clear=noop,GetObject=function(_,url) return __WebCreateFromUrl(url) end,
    ReturnObject=function(_,obj) obj:Dispose() end}
end}
-- The HUD window is queued at scene load. Resolve its live root when inserting a number.
UIMgr.GetLayerRoot=function()
  return {AddChild=function(_,obj) return __WebHudRoot():AddChild(obj) end}
end
-- HeadInfo is optional on the extracted prefabs. Its absence is supported by the original binding.
local instantiate=ResourceManager.Instantiate
ResourceManager.Instantiate=function(path)
  local model=instantiate(path)
  if prefabs[path:lower()] then
    local head=model.sockets.HeadInfo
    model.sockets.model={transform={Find=function(_,name) if name=='HeadInfo' then return head end end},GetComponentInChildren=function() return nil end}
    if head then
      head.gameObject={SetActiveSafe=function(_,active) if not active and model.headUi then model.headUi:Dispose();model.headUi=nil end end}
      head.gameObject.transform={GetComponent=function()
        local ui=__WebCreateFromUrl(UIMgr:GetItemUrl('CommonResource','Activity17_MonsterHP'))
        __WebHudRoot():AddChild(ui)
        model.headUi=ui
        model.headX,model.headY=nil,nil
        return {ui=ui}
      end}
    end
  end
  return model
end
print_battle=noop
print=noop
printError=function(...) error(table.concat({...},' ')) end
UILayer={Loading='Loading'}
WindowMsgEnum.BattleLoadingWindow={ADD_CALLBACK_IN=1,PLAY_ANIM_OUT=2}
UIUtil.ChangeBattleScreenEffectIn=originalUI.ChangeBattleScreenEffectIn
UIUtil.ChangeBattleScreenEffectOut=originalUI.ChangeBattleScreenEffectOut
Resources={UnloadUnusedAssets=noop}
LuaUtil.SetAlpha=function(object,alpha) object.alpha=alpha end
LuaUtil.ResetAlpha=function(object) object.alpha=1 end
IsUITransPlaying=function(object,name) return __HostCall('transition.active',object.__id,name) end
TimeUtil.GetTimeStr=require('TimeUtil').GetTimeStr
WindowMsgEnum.MiniGameBattleUIWindow={E_MSG_UPDATE_PER_FRAME=1,E_MSG_CHANGE_WAVE=6}
local fixed,display,accumulator
local pendingGameMs,stepBudget,foregroundScale,uiMs,uiScale
local measureRules=__WebRuleTelemetry
local flushAudioImpacts=__WebFlushAudioImpacts
local clockInWorker=__WebWorkerBattleClock
UpdateManager={
  AddFixedUpdateHandler=function(callback)
    fixed=callback;accumulator=0;pendingGameMs=nil
    if measureRules or clockInWorker then __HostCall('battle.ruleReady',true,fixedFrame()) end
  end,
  AddUpdateHandler=function(callback) display=callback end,
  RemoveFixedUpdateHandler=function(callback)
    if fixed==callback then
      fixed=nil
      if measureRules or clockInWorker then __HostCall('battle.ruleReady',false,fixedFrame()) end
    end
  end,
  RemoveUpdateHandler=function(callback) if display==callback then display=nil end end}
CardAttribute.InitAttrEnum()
local originalInit=MiniGameBattleMgr.InitBattle
function MiniGameBattleMgr.InitBattle(args)
  if MiniGameBattleCamera.enabled and not MiniGameBattleControl.isOver then return end
  pendingGameMs=nil
  lastFullFrame,boundarySnapshot=nil,true
  clearEffects()
  if compactWorld then
    visualRows,recordedEffects={}, {}
    hadTrails,visualSequence=false,0
  end
  if encodeStepPose then encodeStepPose=newStepPoseEncoder() end
  if encodeSourcePose then encodeSourcePose=newSourcePoseWire() end
  if poseJournal then poseJournal=newPoseJournal(animationStarts,transformOwners,not publishSourcePose) end
  if trailHistoryDelta then deltaTrails,deltaTrailAges={}, {} end
  trailCheckpoint,lastTrailCheckpoint=nil,nil
  __HostCall('battle.init',args.stageId,args.stress==true)
  math.randomseed(__HostCall('rng.seed'),args.stageId)
  originalInit(args)
  MiniGameBattleData.stress=args.stress==true
end
local sendResult=MiniGameBattleMgr.SendBattleOverMsg
function MiniGameBattleMgr.SendBattleOverMsg(stageId,param)
  local skipResult=__HostCall('battle.result',stageId,__JsonEncode({frame=MiniGameBattleControl.curFixedFrame,
    win=param.isBattleWin,loss=param.isBattleLoss,wave=param.wave,kills=param.killCount}))
  if skipResult~=true then sendResult(stageId,param) end
end
local function worldPose(obj,rulePositions,pixelsPerUnit,owners)
  if not obj or obj.destroyed or obj.visible==false then return nil end
  local transform=obj.transform
  local position,size,right=transform.localPosition,transform.localScale,transform.right
  local source=rulePositions and rulePositions[obj]
  if source then position=vector(source.x/pixelsPerUnit,source.y/pixelsPerUnit,source.z/pixelsPerUnit) end
  if obj.flipped then size=vector(-size.x,size.y,size.z) end
  local parent=(owners or transformOwners)[transform.parent]
  if parent then
    local parentPosition,parentSize,parentRight=worldPose(parent,rulePositions,pixelsPerUnit,owners)
    if not parentPosition then return nil end
    local cos,sin=1,0
    if parentRight then
      local length=math.sqrt(parentRight.x^2+parentRight.y^2)
      if length>0 then cos,sin=parentRight.x/length,parentRight.y/length end
    end
    local x,y=position.x*parentSize.x,position.y*parentSize.y
    position=vector(parentPosition.x+x*cos-y*sin,parentPosition.y+x*sin+y*cos,parentPosition.z+position.z*parentSize.z)
    size=vector(size.x*parentSize.x,size.y*parentSize.y,size.z*parentSize.z)
    if right then right=vector(right.x*cos-right.y*sin,right.x*sin+right.y*cos,right.z)
    else right=parentRight end
  end
  return position,size,right,not parent and source
end
local function modelState(obj,rulePositions,pixelsPerUnit)
  local position,size,right=worldPose(obj,rulePositions,pixelsPerUnit)
  if not position then return nil end
  -- See battle-snapshot.ts for the private Lua-to-Worker record format.
  return {obj.worldPath,position.x,position.y,position.z,size.x,size.y,size.z,
    obj.animation or false,obj.animationTime or 0,obj.order or 0,right and {right.x,right.y,right.z} or false,
    math.max(0,fixedFrame()-obj.bornFrame)/BATTLE_CONFIG_ENUM.FIXED_FPS,obj.instance}
end
if compactWorld then
  -- Trail rows have the fixed WireModel layout. Preserve Lua's original JSON number
  -- spelling while avoiding a recursive type/key scan for every model and coordinate.
  local quotedNames={}
  local function quoted(name)
    if not name then return 'false' end
    local value=quotedNames[name]
    if value==nil then value=__JsonEncode(name); quotedNames[name]=value end
    return value
  end
  local function trailJson(models)
    local parts={}
    for i,m in ipairs(models) do
      local right=m[11]
      parts[i]='['..table.concat({quoted(m[1]),m[2],m[3],m[4],m[5],m[6],m[7],
        quoted(m[8]),m[9],m[10],right and ('['..table.concat(right,',')..']') or 'false',m[12],m[13]},',')..']'
    end
    return '['..table.concat(parts,',')..']'
  end
  local function visualJson(rows)
    local parts={}
    for i,row in ipairs(rows) do
      if row[1]=='trail-frame' then
        parts[i]='["trail-frame",'..row[2]..','..row[3]..','..trailJson(row[4])..']'
      else
        parts[i]=__JsonEncode(row)
      end
    end
    return '['..table.concat(parts,',')..']'
  end
  local function append(kind,subject,data,extra,checkpoint)
    visualSequence=visualSequence+1
    visualRows[#visualRows+1]={kind,fixedFrame(),visualSequence,subject,data,extra,checkpoint}
  end
  recordVisual=function(kind,object)
    append(kind,object.instance,modelState(object) or false)
  end
  local function sameCoordinate(a,b)
    return a==b and (a~=0 or 1/a==1/b)
  end
  local function appendTrailDelta(world,positions,seen)
    local changed,removed,ages={}, {}, {}
    local frame,fps=fixedFrame(),BATTLE_CONFIG_ENUM.FIXED_FPS
    local checkpoint=directTrailRecovery and frame%150==1 and frame~=lastTrailCheckpoint
    if checkpoint then
      flushVisuals()
      deltaTrails,deltaTrailAges={},{}
      trailCheckpoint,lastTrailCheckpoint=frame,frame
    end
    for _,object in ipairs(world) do
      local instance=object.instance
      if seen[instance]==nil then
        local position,size=worldPose(object,positions,MiniGameBattleScene.pixelsPerUnit)
        seen[instance]=position and true or false
        if position then
          local path,born=object.worldPath,object.bornFrame
          -- The renderer retains live instances even when a zero world scale blocks this sample.
          local enabled=size.x~=0 and size.y~=0 and size.z~=0
          local ageSteps=math.max(0,frame-born)
          if not deltaTrailAges[ageSteps] then
            deltaTrailAges[ageSteps]=true
            ages[#ages+1]={ageSteps,ageSteps/fps}
          end
          local old=deltaTrails[instance]
          local x,y,z=position.x,position.y,position.z
          if not old or old[2]~=path or old[3]~=born then
            local added={instance,path,born,enabled,x,y,z}
            deltaTrails[instance]=added
            changed[#changed+1]=added
          elseif old[4]~=enabled or not sameCoordinate(old[5],x) or not sameCoordinate(old[6],y) or not sameCoordinate(old[7],z) then
            deltaTrails[instance]={instance,path,born,enabled,x,y,z}
            changed[#changed+1]={instance,enabled,x,y,z}
          end
        end
      end
    end
    for instance in pairs(deltaTrails) do
      if not seen[instance] then
        removed[#removed+1]=instance
        deltaTrails[instance]=nil
      end
    end
    local hasTrails=next(deltaTrails)~=nil
    if hasTrails or hadTrails or checkpoint then
      table.sort(changed,function(a,b) return a[1]<b[1] end)
      table.sort(removed)
      append('trail-delta',removed,changed,ages,checkpoint and true or nil)
      hadTrails=hasTrails
    end
  end
  sampleTrails=function()
    -- FixedUpdate moves units and projectiles before the batch's UpdateDisplay writes their transforms.
    local positions,world,seen={}, {}, {}
    local function find(model,pos)
      if model then
        positions[model]=pos
        if trailPaths[model.worldPath] then world[#world+1]=model end
      end
    end
    for _,unit in ipairs(MiniGameBattleScene.allUnit or {}) do
      if unit.model and unit.id and not unit:IsDestroy() then find(unit.model,unit.position) end
    end
    for _,bullet in ipairs(MiniGameBattleScene.allBullet or {}) do find(bullet.model,bullet.position) end
    for _,effect in pairs(effects) do
      if trailPaths[effect.worldPath] then world[#world+1]=effect end
    end
    if trailHistoryDelta then
      appendTrailDelta(world,positions,seen)
      return positions
    end
    local trails={}
    local function sample(object)
      if not seen[object.instance] then
        local model=modelState(object,positions,MiniGameBattleScene.pixelsPerUnit)
        if model then trails[#trails+1]=model end
        seen[object.instance]=true
      end
    end
    for _,object in ipairs(world) do sample(object) end
    if #trails>0 or hadTrails then
      table.sort(trails,function(a,b) return a[13]<b[13] end)
      append('trail-frame',trails)
      hadTrails=#trails>0
    end
    return positions
  end
  flushVisuals=function()
    if #visualRows>0 then
      if directTrailRecovery then
        __HostCall('battle.visualHistory',visualJson(visualRows),visualSequence,trailCheckpoint,fixedFrame())
      else
        __HostCall('battle.visualHistory',visualJson(visualRows),visualSequence)
      end
      visualRows={}
      trailCheckpoint=nil
    end
  end
  local forceState=MiniGameBattleAction.ForceChangeState
  function MiniGameBattleAction.ForceChangeState(unit,state,...)
    if state~=BATTLE_STATE_ENUM.DEAD or unit.curState==state then return forceState(unit,state,...) end
    forceState(unit,state,...)
    if unit.curState==state then append('unit-death',unit.uid,unit.model and unit.model.instance or false) end
  end
end
local function expireEffects()
  local expired={}
  for _,effect in pairs(effects) do
    if effect.endFrame and fixedFrame()>=effect.endFrame then expired[#expired+1]=effect end
  end
  for _,effect in ipairs(expired) do
    local callback=effect.onComplete
    destroyObject(effect)
    effect.onComplete=nil
    if callback then callback() end
  end
end
local function collectEffects()
  local live={}
  for _,effect in pairs(effects) do
    local model=modelState(effect)
    if model then live[#live+1]=model end
  end
  table.sort(live,function(a,b) return a[13]<b[13] end)
  return live
end
local function advanceWorld(seconds)
  for _,u in ipairs(MiniGameBattleScene.allUnit or {}) do
    if u.id and not u:IsDestroy() then
      if u.model and u.model.headUi and u.UIPosition then
        local x,y=u.UIPosition.x,u.UIPosition.y
        if x~=u.model.headX or y~=u.model.headY then
          u.model.headUi:SetXY(x,y)
          u.model.headX,u.model.headY=x,y
        end
      end
      if u.model and u.model.animation then
        u.model.animationTime=(u.model.animationTime or 0)+seconds*(u.modelTimeScale or 1)
        if poseJournal then poseJournal.model(u.model) end
      end
    end
  end
  expireEffects()
end
local function collectWorld(advancedDisplay)
  local data,scene,control=MiniGameBattleData,MiniGameBattleScene,MiniGameBattleControl
  if not data.stageId or data.stageId==0 then return 'null' end
  if compactWorld then
    flushVisuals()
    if publishSourceFull then
      local frame=fixedFrame()
      local useJournal=advancedDisplay and not boundarySnapshot and lastFullFrame~=nil and frame>lastFullFrame
      lastFullFrame,boundarySnapshot=frame,false
      if useJournal then
        local batch=poseJournal.capture(data,scene,control,MiniGameBattleBackground.model,0,true)
        __WebPackedBattleState=encodeSourcePose(batch,BATTLE_CONFIG_ENUM.FIXED_FPS,true)
        return 'packed-journal'
      end
      -- SBP1 has no journal rows or dictionary. Leave pending changes for the next journal packet.
    end
    __WebPackedBattleState=packBattleWorld(data,scene,control,worldPose,MiniGameBattleBackground.model,effects,BATTLE_CONFIG_ENUM.FIXED_FPS)
    return 'packed'
  end
  local units={}
  for _,u in ipairs(scene.allUnit or {}) do
    if u.id and not u:IsDestroy() then
      table.insert(units,{u.uid,u.id,u.position.x,u.position.y,u.position.z,u.camp,u.curState or false,
        u.isFlip==true,modelState(u.model) or false})
    end
  end
  local bullets={}
  for _,b in ipairs(scene.allBullet or {}) do
    local m=modelState(b.model)
    if m then table.insert(bullets,m) end
  end
  return __JsonEncode({control.curFixedFrame or 0,data.stageId,scene.curMonsterWave,data.killEnemyCount,
    data.curLevel or false,data.curExp or false,data.selfHp or false,data.selfMaxHp or false,data.speedIndex or false,
    control.isPause==true,units,modelState(MiniGameBattleBackground.model) or false,bullets,collectEffects()})
end
local function collectIntermediatePose(seconds,sourcePositions)
  local scene,control,data=MiniGameBattleScene,MiniGameBattleControl,MiniGameBattleData
  if encodeSourcePose then
    local batch=poseJournal.capture(data,scene,control,MiniGameBattleBackground.model,seconds,true)
    __WebPackedBattleState=encodeSourcePose(batch,BATTLE_CONFIG_ENUM.FIXED_FPS)
    return
  end
  local positions,scales=sourcePositions or {},{}
  for _,unit in ipairs(scene.allUnit or {}) do
    if unit.model and unit.id and not unit:IsDestroy() then
      if not sourcePositions then positions[unit.model]=unit.position end
      if unit.model.animation then scales[unit.model]=unit.modelTimeScale or 1 end
    end
  end
  if not sourcePositions then
    for _,bullet in ipairs(scene.allBullet or {}) do
      if bullet.model then positions[bullet.model]=bullet.position end
    end
  end
  local fps=BATTLE_CONFIG_ENUM.FIXED_FPS
  local function pose(object)
    return worldPose(object,positions,scene.pixelsPerUnit)
  end
  local function time(object)
    local scale=scales[object]
    if not scale then return object.animationTime or 0 end
    -- Pose time is read-only. Do not advance a native clip before it was started or rerun display callbacks.
    local clipSeconds=math.min(seconds,math.max(0,fixedFrame()-(animationStarts[object] or object.bornFrame))/fps)
    return (object.animationTime or 0)+clipSeconds*scale
  end
  if sourcePositions then
    __WebPackedBattleState=encodeStepPose(data,scene,control,pose,MiniGameBattleBackground.model,effects,fps,time)
    if poseJournal then
      local delta=poseJournal.capture(data,scene,control,MiniGameBattleBackground.model,seconds)
      local received=poseJournal.encode(delta,worldPose,fps)
      if received~=__WebPackedBattleState then
        local golden=__WebPackedBattleState
        local first=1
        while first<=math.min(#golden,#received) and golden:byte(first)==received:byte(first) do first=first+1 end
        error('Source pose journal differs from golden at rule frame '..fixedFrame()..', byte '..first..' ('..#golden..' / '..#received..' bytes)')
      end
      __WebPackedBattleState=received
    end
    return
  end
  __WebPackedBattleState=packBattleWorld(data,scene,control,pose,MiniGameBattleBackground.model,effects,fps,time)
  return 'packed-pose'
end
local function publishPose(seconds,positions)
  local started=measureRules and __HostCall('battle.stepPoseStart')
  flushVisuals()
  local capture=encodeSourcePose and measureRules and __HostCall('battle.stepPoseStart')
  collectIntermediatePose(seconds,positions)
  __HostCall('battle.stepPose',started,capture)
end
local originalPause=MiniGameBattleControl.Pause
function MiniGameBattleControl.Pause()
  boundarySnapshot=true
  if pendingGameMs and fixed and not MiniGameBattleControl.isPause and not MiniGameBattleSceneMgr.IsBattleOver() then
    -- Only commit the part already executed before an external pause between slices.
    local completedMs=math.max(0,pendingGameMs-accumulator)
    pendingGameMs=false -- Acknowledge the outstanding continuation with the paused snapshot.
    accumulator=0
    if display then display() end
    advanceWorld(completedMs/1000)
  end
  return originalPause()
end
local function clockScale(historicalScale)
  local currentScale=LoginData.gameTimescale or 1
  if historicalScale and currentScale>0 then return historicalScale end
  return currentScale
end
function __WebBattleTick(milliseconds)
  local gameMs=pendingGameMs
  local continuing=gameMs~=nil
  pendingGameMs=nil
  if gameMs==false then return collectWorld() end
  if not continuing then
    if __UiAdvanceTimers then
      if uiMs~=nil then __UiAdvanceTimers(uiMs,uiScale)
      else __UiAdvanceTimers(milliseconds,clockScale(foregroundScale)) end
    end
    gameMs=milliseconds*clockScale(foregroundScale)
  end
  local displayed=false
  if fixed and not MiniGameBattleControl.isPause then
    if not continuing then accumulator=accumulator+gameMs end
    local step=1000/BATTLE_CONFIG_ENUM.FIXED_FPS
    local advanced=0
    while fixed and accumulator+0.000001>=step and not MiniGameBattleControl.isPause do
      local previousFrame=publishStepPose and fixedFrame()
      accumulator=accumulator-step
      fixed()
      if measureRules or flushAudioImpacts then __HostCall('battle.ruleStep',fixedFrame()) end
      local positions=compactWorld and sampleTrails()
      advanced=advanced+1
      if fixed and not MiniGameBattleControl.isPause and accumulator+0.000001>=step then
        if publishStepPose and fixedFrame()>previousFrame then
          -- The final completed step already has the original full snapshot. Publish only true intervening poses.
          publishPose(math.max(0,gameMs-accumulator)/1000,positions)
        end
        if advanced==stepBudget then
          pendingGameMs=gameMs
          if publishIntermediatePose and encodeSourcePose then
            publishPose(math.max(0,gameMs-accumulator)/1000)
            return ''
          end
          if compactWorld then flushVisuals() end
          if publishIntermediatePose then return collectIntermediatePose(math.max(0,gameMs-accumulator)/1000) end
          return ''
        end
      end
    end
    if display and not MiniGameBattleControl.isPause then display(); displayed=true end
  else accumulator=0 end
  advanceWorld(fixed and not MiniGameBattleControl.isPause and gameMs/1000 or 0)
  return collectWorld(displayed)
end
function __WebBattleSlice(milliseconds,limit,resume,historicalScale,uiMilliseconds,uiTimeScale,controlBoundary)
  if resume and pendingGameMs==nil then return 'null' end
  assert(resume or pendingGameMs==nil,'unfinished foreground tick')
  stepBudget,foregroundScale=limit,historicalScale
  uiMs,uiScale=uiMilliseconds,uiTimeScale
  if controlBoundary then boundarySnapshot=true end
  local state=__WebBattleTick(milliseconds)
  stepBudget,foregroundScale=nil,nil
  uiMs,uiScale=nil,nil
  return state
end
__WebBattleFrame=fixedFrame
__WebCollectBattleWorld=collectWorld
function __WebResetDirectSource()
  if not encodeSourcePose or not poseJournal then return end
  encodeSourcePose=newSourcePoseWire()
  poseJournal.clearPending()
  for _,model in pairs(transformOwners) do
    if not model.destroyed then poseJournal.model(model) end
  end
  for _,unit in ipairs(MiniGameBattleScene.allUnit or {}) do poseJournal.unit(unit) end
  for _,bullet in ipairs(MiniGameBattleScene.allBullet or {}) do poseJournal.bullet(bullet) end
  for _,model in pairs(effects) do poseJournal.effect(model,true) end
end
`;
