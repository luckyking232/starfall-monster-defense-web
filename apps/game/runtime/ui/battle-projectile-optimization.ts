const originalCatapultSelection = String.raw`              local nearUnitList = MiniGameBattleChoose.GetNearestMonsterForCenterUnit(unit, 20)
              local nextUnit
              for i = 1, #nearUnitList do
                if tempBuff:IsAlreadyInTarget(nearUnitList[i].uid) == false then
                  nextUnit = nearUnitList[i]
                  break
                end
              end`;

export function adaptFeinisiCatapult(source: string): string {
  const normalized = source.replaceAll('\r\n', '\n');
  if (normalized.split(originalCatapultSelection).length !== 2) {
    throw new Error('Original Feinisi catapult target selection has changed');
  }
  return normalized.replace(originalCatapultSelection,
    '              local nextUnit = __WebFindFeinisiCatapultTarget(unit, tempBuff)');
}

// Install after the verified original combat modules and the browser platform.
export const BATTLE_PROJECTILE_OPTIMIZATION = String.raw`
local PROJECTILE_GRID_CELL = 64
local GRID_STRIDE = 256
local MIN_MONSTERS, MIN_BULLETS = 32, 12
local MAX_COORDINATE, MAX_RADIUS = 4096, 128
-- Native TruncateFloat drops four fractional digits of the 3D distance.
-- Allow twice that rounding interval, including floating-point rounding at cell boundaries.
local DISTANCE_MARGIN = 0.0002
local floor, sort = math.floor, table.sort
local sceneMgr = MiniGameBattleSceneMgr
local choose = MiniGameBattleChoose
local originalProcess, originalAddUnit = sceneMgr.UpdateProcess, sceneMgr.AddUnit
local originalNewUnit = MiniGameBattleUnit.NewUnit
local originalNewBullet = MiniGameBattleBullet.NewBullet
local originalNearest = choose.GetNearestMonsterForCenterUnit
local cells, ranks = {}, {}
local processing, indexedList, indexedCount, indexedMaxRadius, usable
local gridVersion = 0

local function descending(a, b) return a > b end

local function supported(position, radius, radiusLimit)
  return type(radius) == 'number' and radius >= 0 and radius <= radiusLimit
    and math.abs(position.x) <= MAX_COORDINATE and math.abs(position.y) <= MAX_COORDINATE
    and math.abs(position.z) <= MAX_COORDINATE
end

local function rebuild(list, count)
  indexedList, indexedCount = list, count
  gridVersion = gridVersion + 1
  local maxRadius = 0
  for i = count, 1, -1 do
    local monster = list[i]
    local radius, position = monster.coverRadiusR, monster.position
    if radius then
      if not supported(position, radius, MAX_RADIUS) then return false end
      if radius > maxRadius then maxRadius = radius end
      local key = floor(position.y / PROJECTILE_GRID_CELL) * GRID_STRIDE + floor(position.x / PROJECTILE_GRID_CELL)
      local bucket = cells[key]
      if not bucket then
        bucket = {version = gridVersion, count = 0}
        cells[key] = bucket
      elseif bucket.version ~= gridVersion then
        bucket.version, bucket.count = gridVersion, 0
      end
      local index = bucket.count + 1
      bucket[index], bucket.count = i, index
    end
  end
  indexedMaxRadius = maxRadius
  return true
end

local function findHits(bullet, list, count)
  local position, radius = bullet.position, bullet.coverRadiusR
  if not supported(position, radius, PROJECTILE_GRID_CELL) then return nil end
  if indexedList ~= list or indexedCount ~= count then usable = rebuild(list, count) end
  if not usable then return nil end

  local padded = radius + DISTANCE_MARGIN
  local reach = padded + indexedMaxRadius
  local x, y = position.x, position.y
  local minX = floor((x - reach) / PROJECTILE_GRID_CELL)
  local maxX = floor((x + reach) / PROJECTILE_GRID_CELL)
  local minY = floor((y - reach) / PROJECTILE_GRID_CELL)
  local maxY = floor((y + reach) / PROJECTILE_GRID_CELL)
  local left, right, bottom, top = x - padded, x + padded, y - padded, y + padded
  local previousHits = bullet.hurtUidList
  local n = 0
  for y = minY, maxY do
    local offset = y * GRID_STRIDE
    for x = minX, maxX do
      local bucket = cells[offset + x]
      if bucket and bucket.version == gridVersion then
        for i = 1, bucket.count do
          local index = bucket[i]
          local monster = list[index]
          if previousHits[monster.uid] == nil then
            local p, r = monster.position, monster.coverRadiusR
            if p.x >= left - r and p.x <= right + r and p.y >= bottom - r and p.y <= top + r and bullet:IsTargetHit(monster) then
              n = n + 1
              ranks[n] = index
            end
          end
        end
      end
    end
  end
  -- IsTargetHit only reads coordinates and radii. Only successful ranks need ordering before native hit effects.
  if n > 1 and (minX ~= maxX or minY ~= maxY) then
    for i = #ranks, n + 1, -1 do ranks[i] = nil end
    sort(ranks, descending)
  end
  local hits = {}
  for i = 1, n do hits[i] = list[ranks[i]] end
  return hits
end

function sceneMgr.UpdateProcess()
  -- Projectiles run after unit movement and before the original monster cleanup.
  processing = true
  originalProcess()
  processing, indexedList = false, nil
end

function MiniGameBattleUnit.NewUnit(...)
  local unit = originalNewUnit(...)
  if unit.camp == BATTLE_CAMP_FLAG.RIGHT then
    local savePosition = unit.SavePosition
    function unit:SavePosition(...)
      indexedList = nil
      return savePosition(self, ...)
    end
  end
  return unit
end

function sceneMgr.AddUnit(data)
  -- A native right-side summon can clamp the caller's position table in place.
  local clampsPosition = data.position and data.camp == BATTLE_CAMP_FLAG.RIGHT and data.summonFromUnitId
  if clampsPosition then indexedList = nil end
  local unit = originalAddUnit(data)
  if clampsPosition then indexedList = nil end
  return unit
end

function MiniGameBattleBullet.NewBullet(...)
  local bullet = originalNewBullet(...)
  local scan = bullet.GetHurtMonsterList
  function bullet:GetHurtMonsterList()
    local scene = MiniGameBattleScene
    local list = scene.aliveMonsterList
    local count = #list
    if processing and count >= MIN_MONSTERS and #scene.allBullet >= MIN_BULLETS then
      -- Original spawns and boss summons insert at the front. Cleanup removes entries.
      local hits = findHits(self, list, count)
      if hits then return hits end
    end
    return scan(self)
  end
  return bullet
end

local function closer(a, b)
  if a.distance == b.distance then return a.x < b.x end
  return a.distance < b.distance
end

function choose.GetNearestMonsterForCenterUnit(center, limit, excluded)
  local monsters = MiniGameBattleScene.aliveMonsterList
  if #monsters < 2 then return originalNearest(center, limit, excluded) end
  local candidates = {}
  local position = center.position
  for i = 1, #monsters do
    local monster = monsters[i]
    local target = monster.position
    candidates[i] = {monster = monster, x = target.x,
      distance = MathUtil.GetVector3Module(MathUtil.GetVector3Subtract(target, position))}
  end
  -- Keep the sort's original initial order and comparison for equal keys.
  sort(candidates, closer)
  local result = {}
  limit = limit or 1
  for i = 1, #candidates do
    local monster = candidates[i].monster
    if excluded == nil or table.contain(excluded, monster.uid) == false then
      result[#result + 1] = SimpleCopy(monster)
      if limit <= #result then break end
    end
  end
  return result
end

local CATAPULT_LIMIT = 20
local function originalCatapultTarget(center, buff)
  for _, monster in ipairs(choose.GetNearestMonsterForCenterUnit(center, CATAPULT_LIMIT)) do
    if buff:IsAlreadyInTarget(monster.uid) == false then return monster end
  end
end

function __WebFindFeinisiCatapultTarget(center, buff)
  -- Native sorting keeps only twenty entries before checking visited UIDs. With
  -- fewer than twenty visited UIDs, a uniquely best unvisited unit is inside that limit.
  if #buff.cachedTargetArray >= CATAPULT_LIMIT then return originalCatapultTarget(center, buff) end
  local monsters = MiniGameBattleScene.aliveMonsterList
  local position = center.position
  local best, bestDistance, bestX, tied
  for i = 1, #monsters do
    local monster = monsters[i]
    if buff:IsAlreadyInTarget(monster.uid) == false then
      local target = monster.position
      local x = target.x
      local distance = MathUtil.GetVector3Module(MathUtil.GetVector3Subtract(target, position))
      if not best or distance < bestDistance or (distance == bestDistance and x < bestX) then
        best, bestDistance, bestX, tied = monster, distance, x, false
      elseif distance == bestDistance and x == bestX then
        tied = true
      end
    end
  end
  -- Equal keys are ordered by native table.sort on the original full sequence.
  if tied then return originalCatapultTarget(center, buff) end
  if best then return SimpleCopy(best), true end
end
`;

export const REPORT_LINEAR_CATAPULT_USE = String.raw`
local find=__WebFindFeinisiCatapultTarget
function __WebFindFeinisiCatapultTarget(...)
  local target, usedLinear=find(...)
  if usedLinear then
    __WebFindFeinisiCatapultTarget=find
    __HostCall('battle.catapult.used')
  end
  return target
end
`;
