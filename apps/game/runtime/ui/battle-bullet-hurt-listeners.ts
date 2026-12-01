// Mirror the native registrations by owner while retaining the original lifecycle.
export const BATTLE_BULLET_HURT_LISTENERS = String.raw`
local manager=MiniGameBattleBuffMgr
local bulletHurt=MINI_GAME_BUFF_DEDUCE_TYPE.BULLET_HURT
local originalInit,originalRegister=manager.Init,manager.RegisterDeduceListener
local originalUnregister,originalRefresh=manager.UnRegisterDeduceListener,manager.RefreshRegisterDeduceListener
local originalGet=manager.GetListenerDeduceList
local byBuff,byBullet,sequence,started={},{},0,false

local function detach(record)
  local owner=record.bulletUid
  if not owner then return end
  local bucket=byBullet[owner]
  for i,entry in ipairs(bucket) do
    if entry==record then table.remove(bucket,i); break end
  end
  if #bucket==0 then byBullet[owner]=nil end
end

local function attach(record,owner)
  record.bulletUid=owner
  if not owner then return end
  local bucket=byBullet[owner] or {}
  local index=#bucket+1
  -- Retargeting changes the owner on the original row, leaving its registration order intact.
  while index>1 and bucket[index-1].sequence>record.sequence do
    bucket[index]=bucket[index-1]
    index=index-1
  end
  bucket[index]=record
  byBullet[owner]=bucket
end

function manager.Init()
  originalInit()
  byBuff,byBullet,sequence,started={},{},0,false
end

function manager.RegisterDeduceListener(buff)
  originalRegister(buff)
  if buff.deduceType~=bulletHurt then return end
  started=true
  local uid=buff.uid
  if uid==nil then return end
  sequence=sequence+1
  local record={uid=uid,sequence=sequence}
  local registrations=byBuff[uid] or {}
  registrations[#registrations+1]=record
  byBuff[uid]=registrations
  attach(record,buff.toBulletUid)
end

function manager.UnRegisterDeduceListener(uid,deduceType)
  originalUnregister(uid,deduceType)
  if deduceType~=bulletHurt then return end
  local registrations=byBuff[uid]
  if not registrations then return end
  detach(table.remove(registrations,1))
  if #registrations==0 then byBuff[uid]=nil end
end

function manager.RefreshRegisterDeduceListener(buff)
  originalRefresh(buff)
  if buff.deduceType~=bulletHurt then return end
  local registrations=byBuff[buff.uid]
  local record=registrations and registrations[1]
  if record and record.bulletUid~=buff.toBulletUid then
    detach(record)
    attach(record,buff.toBulletUid)
  end
end

function manager.GetListenerDeduceList(deduceType,toUnitUid,toBulletUid,...)
  if deduceType~=bulletHurt or toUnitUid or not toBulletUid then
    return originalGet(deduceType,toUnitUid,toBulletUid,...)
  end
  if not started then return nil end
  -- Native dispatch snapshots UIDs first, then resolves each still-live buff before calling it.
  local copy={}
  local bucket=byBullet[toBulletUid]
  if bucket then
    for i,record in ipairs(bucket) do copy[i]=record.uid end
  end
  return copy
end
`;

export const REPORT_BULLET_HURT_USE = String.raw`
local manager=MiniGameBattleBuffMgr
local bulletHurt=MINI_GAME_BUFF_DEDUCE_TYPE.BULLET_HURT
local trigger=manager.TriggerBulletListener
function manager.TriggerBulletListener(bullet,deduceType,...)
  if deduceType==bulletHurt and bullet and bullet.uid then
    local ordered=manager.GetListenerDeduceList(deduceType,nil,bullet.uid)
    for _,uid in ipairs(ordered or {}) do
      if manager.savedBuffList[uid] then
        manager.TriggerBulletListener=trigger
        trigger(bullet,deduceType,...)
        __HostCall('battle.buffDispatch.used','bullet',MiniGameBattleControl.curFixedFrame)
        return
      end
    end
  end
  return trigger(bullet,deduceType,...)
end
`;
