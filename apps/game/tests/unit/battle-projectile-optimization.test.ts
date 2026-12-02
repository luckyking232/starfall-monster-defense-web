import { copyFileSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { BATTLE_PROJECTILE_OPTIMIZATION } from '../../runtime/ui/battle-projectile-optimization';
import type { LuaEngineLike } from '../../runtime/ui/host';

const runtime = resolve(import.meta.dirname, '../../public/assets/runtime/core-worker');
const inputs = resolve(runtime, 'combat-prefix/inputs');
const originalMath = readFileSync(join(inputs, 'MathUtil.lua'), 'utf8');
const originalBullet = readFileSync(join(inputs, 'MiniGameBattleBullet.lua'), 'utf8');
const originalChoose = readFileSync(join(inputs, 'MiniGameBattleChoose.lua'), 'utf8');
const originalHelpers = readFileSync(join(inputs, 'source-derived-helpers.lua'), 'utf8');
const originalScene = readFileSync(join(runtime, 'inputs/lua/MiniGameBattleScene.lua'), 'utf8');

const fixtures = String.raw`
MiniGameBattleControl = {curFixedFrame = 1}
MiniGameBattleBuffMgr = {UpdateAllBuff = function() end}
MiniGameBattleDataMgr = {DealExpAdd = function() end}
MiniGameBattleAction = {DealDying = function() end}
BATTLE_CAMP_FLAG = {RIGHT = 2}
MiniGameBattleUnit = {NewUnit = function(data)
  local pos = data.position
  if data.summonFromUnitId then pos.x = data.clampedX end
  return {
    uid = data.uid, camp = data.camp or BATTLE_CAMP_FLAG.RIGHT, coverRadiusR = data.radius, position = pos,
    Update = function() end, DealBasicBuff = function() end,
    IsDead = function() return data.dead or false end, IsDestroy = function() return false end,
    SavePosition = function(self, x, y, z) self.position = {x=x, y=y, z=z} end,
  }
end}

local newOriginalBullet = MiniGameBattleBullet.NewBullet
OriginalNearest = MiniGameBattleChoose.GetNearestMonsterForCenterUnit
local module = MathUtil.GetVector3Module
MathUtil.GetVector3Module = function(vector)
  ExactChecks = ExactChecks + 1
  return module(vector)
end

function Monster(uid, x, y, z, radius, dead)
  return MiniGameBattleUnit.NewUnit({uid=uid, position={x=x, y=y, z=z}, radius=radius, dead=dead})
end

function MakeBattle(monsters, action)
  ClearMiniGameBattleScene()
  local scene = MiniGameBattleScene
  scene.aliveMonsterList = monsters
  for i = 1, 19 do scene.allBullet[i] = {Update = function() end} end
  scene.allBullet[20] = {Update = action}
  return scene
end

function DenseMonsters()
  local monsters = {}
  for i = 1, 80 do monsters[i] = Monster(i, 960 + i * 3, 550, 0, 20) end
  return monsters
end

function Compare(x, y, z, radius, hits)
  local position = {x=x, y=y, z=z}
  local original = newOriginalBullet({}, {}, {}, {delayFrame=1})
  local candidate = MiniGameBattleBullet.NewBullet({}, {}, {}, {delayFrame=1})
  original.position, original.coverRadiusR, original.hurtUidList = position, radius, hits or {}
  candidate.position, candidate.coverRadiusR, candidate.hurtUidList = position, radius, hits or {}

  local function uids(bullet)
    local uids = {}
    for i, unit in ipairs(bullet:GetHurtMonsterList()) do uids[i] = unit.uid end
    return table.concat(uids, ',')
  end
  ExactChecks = 0
  local expected = uids(original)
  ExactChecks = 0
  local actual = uids(candidate)
  assert(actual == expected, 'Reordered or changed native hits: expected ' .. expected .. ', got ' .. actual)
  return actual, ExactChecks
end`;

describe('original projectile collision', () => {
  let scratch: string;
  let vendor: string;
  let factory: { createEngine(options: object): Promise<LuaEngineLike> };
  let lua: LuaEngineLike;

  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), 'battle-projectile-lua-'));
    vendor = join(scratch, 'vendor.cjs');
    const vendorDir = join(runtime, 'inputs/vendor');
    copyFileSync(join(vendorDir, 'index.js'), vendor);
    const { LuaFactory } = createRequire(import.meta.url)(vendor) as {
      LuaFactory: new (wasmPath: string) => typeof factory;
    };
    factory = new LuaFactory(join(vendorDir, 'glue.wasm'));
  });

  afterAll(() => {
    unlinkSync(vendor);
    rmdirSync(scratch);
  });

  beforeEach(async () => {
    lua = await factory.createEngine({ enableProxy: false, functionTimeout: 5000 });
    await lua.doString(`MathUtil=(function()\n${originalMath}\nend)()`);
    await lua.doString(originalBullet);
    await lua.doString(originalScene);
    await lua.doString(originalChoose);
    await lua.doString(originalHelpers);
    await lua.doString(fixtures);
    await lua.doString(BATTLE_PROJECTILE_OPTIMIZATION);
  });

  afterEach(() => lua?.global.close());

  test('reduces exact checks while preserving negative cell boundaries, truncation, Z distance and list order', async () => {
    const result = await lua.doString(`
      local monsters = DenseMonsters()
      monsters[12] = Monster(12, -53.99995, -64, 0, 0)
      monsters[14] = Monster(14, -64, -74, 0, 0)
      monsters[15] = Monster(15, -64, -53.9997, 0, 0)
      monsters[20] = Monster(20, -64, -64, 10.00005, 0)
      monsters[21] = Monster(21, -64, -64, 10.0002, 0)
      monsters[34] = Monster(34, -110, -64, 0, 60)
      monsters[55] = Monster(55, -64, -64, 0, 20, true)
      monsters[64] = Monster(64, -64, -64, 0, 20)
      monsters[70] = Monster(70, -64.00005, -128, 0, 0)
      monsters[71] = Monster(71, -64.0002, -128, 0, 0)
      local hits, exact
      MakeBattle(monsters, function()
        hits, exact = Compare(-64, -64, 0, 10, {[64]=1})
        assert(Compare(-54, -128, 0, 10) == '70', 'Native rounding crosses into an adjacent cell')
      end)
      MiniGameBattleSceneMgr.UpdateProcess()
      assert(hits == '55,34,20,14,12', 'Fixture must contain all edge hits')
      return exact
    `);
    expect(result).toBeLessThan(12);
  });

  test('uses the current list and coordinates after motion, a summon clamp and a same-frame append', async () => {
    const compared = await lua.doString(`
      local monsters = DenseMonsters()
      monsters[8] = Monster(8, 0, 0, 0, 10)
      local hits = {}
      MakeBattle(monsters, function()
        hits[1] = Compare(0, 0, 0, 10)
        monsters[8]:SavePosition(-129, 0, 0)
        hits[2] = Compare(-129, 0, 0, 10)
        hits[3] = Compare(0, 0, 0, 10)
        local summon = MiniGameBattleSceneMgr.AddUnit({position=monsters[8].position,
          camp=BATTLE_CAMP_FLAG.RIGHT, summonFromUnitId=1, clampedX=0, radius=20})
        -- The original summon code inserts at the beginning of the live list.
        table.insert(monsters, 1, summon)
        hits[4] = Compare(0, 0, 0, 10)
        hits[5] = Compare(-129, 0, 0, 10)
      end)
      MiniGameBattleSceneMgr.UpdateProcess()
      return table.concat(hits, ';')
    `);
    expect(compared).toBe('8;8;;8,10001;');
  });

  test('updates native ranks and radius coverage after cleanup and same-length refill before the next fixed step', async () => {
    const compared = await lua.doString(`
      local monsters = DenseMonsters()
      monsters[8] = Monster(8, -64, 0, 0, 20)
      monsters[22] = Monster(22, -30, 0, 0, 20, true)
      monsters[60] = Monster(60, 20, 0, 0, 20)
      local actual, turns
      turns=0
      MakeBattle(monsters, function()
        turns=turns+1
        if turns==1 then
          assert(Compare(-40, 0, 0, 12) == '22,8', 'Native order before cleanup')
          monsters[8].needDestroy = true
        else
          actual = Compare(-40, 0, 0, 12)
        end
      end)
      MiniGameBattleSceneMgr.UpdateProcess()
      assert(#monsters == 79, 'Original post-projectile cleanup removed the defeated monster')
      local replacement = MiniGameBattleSceneMgr.AddUnit({position={x=-104,y=0,z=0},
        camp=BATTLE_CAMP_FLAG.RIGHT, radius=60})
      table.insert(monsters, 1, replacement) -- Original AddMonster places entrants at the front before UpdateProcess.
      assert(#monsters == 80, 'The next fixed step starts at the previous size')
      MiniGameBattleControl.curFixedFrame=2
      MiniGameBattleSceneMgr.UpdateProcess()
      return actual
    `);
    expect(compared).toBe('22,10001');
  });

  test('retains the original scan when one monster invalidates the center grid', async () => {
    expect(await lua.doString(`
      local monsters = DenseMonsters()
      monsters[5] = Monster(5, 129, 0, 0, 129)
      MakeBattle(monsters, function()
        local hits, exact = Compare(0, 0, 0, 1)
        assert(hits == '5' and exact == #monsters, 'Unsupported native radius must select the original scan')
      end)
      MiniGameBattleSceneMgr.UpdateProcess()
      return true
    `)).toBe(true);
  });

  test('keeps lightweight battles on the original scan', async () => {
    expect(await lua.doString(`
      local monsters = {Monster(2, 80, 0, 0, 0), Monster(1, 15, 0, 0, 0)}
      MakeBattle(monsters, function()
        local hits, exact = Compare(0, 0, 0, 16)
        assert(hits == '1' and exact == 2, 'Lightweight native scan')
      end)
      MiniGameBattleSceneMgr.UpdateProcess()
      return true
    `)).toBe(true);
  });

  test('handles a wider boulder query and falls back for a radius wider than the grid allows', async () => {
    expect(await lua.doString(`
      local monsters = DenseMonsters()
      monsters[3] = Monster(3, 15, 0, 0, 0)
      monsters[5] = Monster(5, 80, 0, 0, 0)
      MakeBattle(monsters, function()
        assert(Compare(0, 0, 0, 10) == '', 'Smaller projectile radius')
        local hits, exact = Compare(0, 0, 0, 32)
        assert(hits == '3' and exact < 10, 'Widened boulder radius')
        hits, exact = Compare(0, 0, 0, 100)
        assert(hits == '5,3' and exact == #monsters, 'Native scan collects both targets')
      end)
      MiniGameBattleSceneMgr.UpdateProcess()
      return true
    `)).toBe(true);
  });

  test('preserves native catapult order and independent snapshots while computing each distance once', async () => {
    const exact = await lua.doString(`
      local monsters = DenseMonsters()
      monsters[2] = Monster(2, 0, 10.00005, 0, 20)
      monsters[5] = Monster(5, 0, 10, 0, 20)
      monsters[10] = Monster(10, 0, -10, 0, 20)
      monsters[11] = Monster(11, -3, 0, 4, 20)
      monsters[12] = Monster(12, 3, 0, 4, 20)
      monsters[16] = Monster(16, -2, 3, 0, 20)
      MakeBattle(monsters, function() end)
      local center = {position={x=0,y=0,z=0}}
      local excluded = {lastBounce=16, [1]=2}
      ExactChecks = 0
      local expected = OriginalNearest(center, 20, excluded)
      ExactChecks = 0
      local actual = MiniGameBattleChoose.GetNearestMonsterForCenterUnit(center, 20, excluded)
      assert(#expected == 20 and #actual == 20, 'Twenty catapult candidates')
      assert(actual[1].uid == 11 and actual[2].uid == 12, 'Distance ties consider X')
      for i, enemy in ipairs(actual) do assert(enemy.uid == expected[i].uid, 'Native tie order') end
      assert(actual[1] ~= monsters[11] and actual[1].position ~= monsters[11].position, 'Deep copies')
      actual[1].position.x = -100
      assert(monsters[11].position.x == -3, 'Original position survives copy mutation')
      return ExactChecks
    `);
    expect(exact).toBe(80);
  });

  test('chooses the same first unvisited catapult destination within the original twenty', async () => {
    expect(await lua.doString(`
      local center = {position={x=0,y=0,z=0}}
      local choose = MiniGameBattleChoose
      local monsters = {}
      for i=1,40 do
        local monster=Monster(i,i,0,0,20)
        monster.hitPosition={x=i,y=2,z=0}
        monsters[i]=monster
      end
      MakeBattle(monsters, function() end)
      local function visited(...)
        local buff={cachedTargetArray={...},cachedTargetUid={}}
        for _,uid in ipairs(buff.cachedTargetArray) do buff.cachedTargetUid[uid]=1 end
        function buff:IsAlreadyInTarget(uid) return self.cachedTargetUid[uid]==1 end
        return buff
      end
      local nearest, sort, copy = choose.GetNearestMonsterForCenterUnit, table.sort, SimpleCopy
      local fallbackCalls, sorts, copies = 0, 0, 0
      function choose.GetNearestMonsterForCenterUnit(...)
        fallbackCalls=fallbackCalls+1
        return nearest(...)
      end
      function table.sort(...) sorts=sorts+1; return sort(...) end
      function SimpleCopy(value) copies=copies+1; return copy(value) end
      local function compare(buff,expectedUid,expectedFallback)
        ExactChecks=0
        fallbackCalls,sorts,copies=0,0,0
        local found=__WebFindFeinisiCatapultTarget(center,buff)
        assert(fallbackCalls==expectedFallback, 'Only uncertain native ordering uses full sort')
        local actualCopies,actualSorts=copies,sorts
        local original
        for _,candidate in ipairs(OriginalNearest(center,20)) do
          if not buff:IsAlreadyInTarget(candidate.uid) then original=candidate; break end
        end
        assert((found and found.uid)==(original and original.uid), 'Native target, exact order and cutoff')
        if expectedUid then assert(found.uid==expectedUid, 'Fixture target') end
        if original then
          assert(found.position.x==original.position.x and found.hitPosition.x==original.hitPosition.x)
          assert(found.position~=monsters[found.uid].position and found.hitPosition~=monsters[found.uid].hitPosition)
        end
        if expectedFallback==0 then
          assert(actualSorts==0 and actualCopies==(found and 1 or 0), 'Only deep-copy the selected target')
        end
        return found
      end
      compare(visited(1,2,4),3,0)
      local firstN={}
      for i=1,19 do firstN[i]=i end
      compare(visited(table.unpack(firstN)),20,0)
      firstN[20]=20
      assert(compare(visited(table.unpack(firstN)),nil,1)==nil, 'Rank 21 is excluded')
      firstN[20]=31
      compare(visited(table.unpack(firstN)),20,1)

      -- Equal distance and distinct X still have a unique native ordering.
      monsters[1].position={x=0.6,y=0.8,z=0}
      monsters[2].position={x=-0.6,y=0.8,z=0}
      compare(visited(),2,0)
      -- Equal X joins a distance tie created by the original four-decimal truncation.
      monsters[1].position={x=-0.6,y=-0.800001,z=0}
      compare(visited(),nil,1)
      compare(visited(2),1,0)
      return true
    `)).toBe(true);
  });
});
