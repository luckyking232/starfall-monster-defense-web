export const BATTLE_RANGE_GEOMETRY_LUA = String.raw`
local choose=MiniGameBattleChoose
local original=choose.GetInRangeMonsterByPosition
local truncate=MathUtil.TruncateFloat
local sqrt,acos,sin=math.sqrt,math.acos,math.sin
local reports=setmetatable({},{__mode='k'})

local function plainVector(v)
  return type(v)=='table' and getmetatable(v)==nil and
    type(v.x)=='number' and type(v.y)=='number' and type(v.z)=='number'
end

local function magnitude(x,y,z)
  return truncate(sqrt(x*x + y*y + z*z))
end

local function prepare(center,kind,rangeX,rangeY,target)
  if type(rangeX)~='number' or not plainVector(center) then return end
  local cx,cy,cz=center.x,center.y,center.z
  if kind==BATTLE_RANGE_TYPE.CIRCLE then
    return function(p,radius)
      return rangeX>=magnitude(p.x-cx,p.y-cy,p.z-cz)-radius
    end,'circle'
  end
  if kind~=BATTLE_RANGE_TYPE.RECT_SELF_2_TARGET or type(rangeY)~='number' or not plainVector(target) then return end
  local dx,dy,dz=target.x-cx,target.y-cy,target.z-cz
  local length=magnitude(dx,dy,dz)
  if not (length>0) then return end
  local halfWidth=rangeY/2
  return function(p,radius)
    local x,y,z=p.x-cx,p.y-cy,p.z-cz
    -- GetDistanceToLine uses direction dot point. GetProjection uses point dot direction.
    local pointLength=magnitude(x,y,z)
    local directionDot=dx*x + dy*y + dz*z
    local h=pointLength
    if directionDot~=0 then
      local angle=acos(truncate(directionDot/length/pointLength))
      h=truncate(sin(angle)*pointLength)
    end
    if h>radius+halfWidth then return false end
    local dot=x*dx + y*dy + z*dz
    local ratio=truncate(dot/length/length)
    local projected=magnitude(dx*ratio,dy*ratio,dz*ratio)
    if dot>0 then return rangeX>=projected-radius end
    if dot<0 then return projected-radius<=0 end
    if dot==0 then return true end
  end,'rect'
end

function choose.GetInRangeMonsterByPosition(center,kind,rangeX,rangeY,target)
  local scene=MiniGameBattleScene
  local monsters=scene.aliveMonsterList
  if type(monsters)~='table' or getmetatable(monsters)~=nil then return original(center,kind,rangeX,rangeY,target) end
  local matches,route=prepare(center,kind,rangeX,rangeY,target)
  if not matches then return original(center,kind,rangeX,rangeY,target) end
  local result={}
  for i=1,#monsters do
    local unit=monsters[i]
    if type(unit)~='table' or getmetatable(unit)~=nil or type(unit.coverRadiusR)~='number' or not plainVector(unit.position) then
      -- A custom accessor can affect subsequent inputs. Run the original entire walk before invoking any accessor.
      return original(center,kind,rangeX,rangeY,target)
    end
    if matches(unit.position,unit.coverRadiusR) then table.insert(result,unit) end
  end
  if #monsters>0 then
    local reported=reports[scene]
    if not reported then reported={}; reports[scene]=reported end
    if not reported[route] then
      reported[route]=true
      __HostCall('battle.rangeGeometryUsed',route,MiniGameBattleControl and MiniGameBattleControl.curFixedFrame or 0)
    end
  end
  return result
end
`;
