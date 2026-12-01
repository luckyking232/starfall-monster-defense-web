const sceneFile = '/MiniGameBattleScene.lua';
const unitFile = '/MiniGameBattleUnit.lua';
const targetSetter = `  function unit:SetAttackTargetUid(attackTargetUid)
    self.attackTargetUid = attackTargetUid
  end`;
const originalClear = `function MiniGameBattleSceneMgr.DealClearTarget(battleUnit)
  local uid = battleUnit.uid
  local v
  local _allAliveUnit = MiniGameBattleScene.allAliveUnit
  for i = 1, #_allAliveUnit do
    v = _allAliveUnit[i]
    if v.uid ~= uid and v.attackTargetUid == uid then
      v:SetAttackTargetUid(nil)
    end
  end
end`;

const initializationEnd = '    cachedMonsterGroupTime = 0\n  }\nend';
const registration = '  local unit = MiniGameBattleUnit.NewUnit(data)\n  table.insert(MiniGameBattleScene.allUnit, 1, unit)';
const unitTargetLines = [
  'self.attackTargetUid = nil',
  'if self.attackTargetUid then',
  'local targetUnit = MiniGameBattleSceneMgr.GetUnitByUid(self.attackTargetUid)',
  'self.attackTargetUid = nil',
  'self.attackTargetUid = nil',
  'if self.attackTargetUid == nil then',
  'function unit:SetAttackTargetUid(attackTargetUid)',
  'self.attackTargetUid = attackTargetUid',
];

/** An unfamiliar script layout keeps the original scan. */
export function supportsEmptyTargetClear(paths: readonly string[], scripts: readonly string[]): boolean {
  let scene = false, unit = false;
  for (const [index, path] of paths.entries()) {
    const script = scripts[index]?.replaceAll('\r\n', '\n');
    if (script === undefined) return false;
    const targetLines = script.split('\n').filter(line => /attackTargetUid|SetAttackTargetUid/.test(line)).map(line => line.trim());
    if (path.endsWith(sceneFile)) {
      scene = targetLines.join('\n') === 'if v.uid ~= uid and v.attackTargetUid == uid then\nv:SetAttackTargetUid(nil)' &&
        [originalClear, initializationEnd, registration].every(anchor => script.split(anchor).length === 2);
      if (!scene) return false;
    } else if (path.endsWith(unitFile)) {
      unit = targetLines.join('\n') === unitTargetLines.join('\n') && script.split(targetSetter).length === 2;
      if (!unit) return false;
    } else if (targetLines.length) return false;
  }
  return scene && unit;
}

const trackTargets = String.raw`
local nativeAliveLists = setmetatable({}, {__mode='k'})
local targetAssigned = false
function __WebMarkAttackTargetAssigned()
  targetAssigned = true
end
`;

function replaceOriginal(source: string, original: string, update: string): string {
  if (source.split(original).length !== 2) throw new Error('Original empty-target clear anchor changed');
  return source.replace(original, update);
}

export function adaptEmptyTargetClear(source: string, path: string): string {
  if (!path.endsWith(sceneFile) && !path.endsWith(unitFile)) return source;
  let adapted = source.replaceAll('\r\n', '\n');
  if (path.endsWith(unitFile)) {
    return replaceOriginal(adapted, targetSetter,
      targetSetter.replace('    self.attackTargetUid',
        '    if attackTargetUid ~= nil then __WebMarkAttackTargetAssigned() end\n    self.attackTargetUid'));
  }
  adapted = replaceOriginal(adapted, initializationEnd,
    '    cachedMonsterGroupTime = 0\n  }\n  nativeAliveLists[MiniGameBattleScene.allAliveUnit] = true\nend');
  adapted = replaceOriginal(adapted, registration,
    `  local unit = MiniGameBattleUnit.NewUnit(data)
  if not targetAssigned and (type(unit) ~= 'table' or getmetatable(unit) ~= nil or rawget(unit, 'attackTargetUid') ~= nil) then
    targetAssigned = true
  end
  table.insert(MiniGameBattleScene.allUnit, 1, unit)`);
  return trackTargets + replaceOriginal(adapted, originalClear,
    originalClear.replace('  for i = 1, #_allAliveUnit do', `  -- The original factories and direct assignments only clear target UIDs.
  -- After a non-nil assignment, callbacks and same-frame reentry use the original loop.
  if not targetAssigned and type(uid) == 'number' and nativeAliveLists[_allAliveUnit] and getmetatable(_allAliveUnit) == nil then
    if nativeAliveLists[_allAliveUnit] == true then
      nativeAliveLists[_allAliveUnit] = 'reported'
      __HostCall('battle.emptyTargetClear.used', MiniGameBattleControl.curFixedFrame or 0, #_allAliveUnit)
    end
    return
  end
  for i = 1, #_allAliveUnit do`));
}
