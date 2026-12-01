const original = '      local allMonster = SimpleCopy(MiniGameBattleScene.aliveMonsterList)';

const SNAPSHOT_LUA = String.raw`
local function snapshotAnnisiCenters(monsters)
  if type(monsters) ~= 'table' or getmetatable(monsters) ~= nil then return SimpleCopy(monsters) end
  local centers = {}
  for key, monster in pairs(monsters) do
    if type(monster) ~= 'table' or getmetatable(monster) ~= nil then return SimpleCopy(monsters) end
    local position = monster.position
    if type(position) ~= 'table' or getmetatable(position) ~= nil then return SimpleCopy(monsters) end
    local x, y, z = position.x, position.y, position.z
    if type(x) ~= 'number' or type(y) ~= 'number' or (z ~= nil and type(z) ~= 'number') then
      return SimpleCopy(monsters)
    end
    -- Copy each center before RNG or a hit callback can change the original units.
    centers[key] = {position = {x = x, y = y, z = z}}
  end
  __HostCall('battle.annisiCenterSnapshot',#centers)
  return centers
end
`;

export function adaptAnnisiCenterSnapshot(source: string): string {
  if (source.split(original).length !== 2) throw new Error('Original Annisi center snapshot anchor changed');
  return SNAPSHOT_LUA + source.replace(original,
    '      local allMonster = snapshotAnnisiCenters(MiniGameBattleScene.aliveMonsterList)');
}
