import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { adaptBuffTargetUidSnapshot } from '../../runtime/ui/battle-buff-target-uid';
import type { LuaEngineLike } from '../../runtime/ui/host';

const runtime = join(process.env['STARFALL_TEST_PLAYER_ASSETS'] ?? resolve(import.meta.dirname, '../../public/assets'), 'runtime/core-worker');
const native = (file: string) => readFileSync(join(runtime, 'combat-prefix/inputs', file), 'utf8');
const manager = native('MiniGameBattleBuffMgr.lua');
const choiceHelpers = readFileSync(join(runtime, 'skill-choice/inputs/choice-original-helpers.lua'), 'utf8');

async function runBoth(scenario: string) {
  const dir = mkdtempSync(join(tmpdir(), 'battle-buff-target-uids-'));
  const loader = join(dir, 'vendor.cjs');
  try {
    copyFileSync(join(runtime, 'inputs/vendor/index.js'), loader);
    const { LuaFactory } = createRequire(import.meta.url)(loader) as {
      LuaFactory: new (wasm: string) => { createEngine(options: object): Promise<LuaEngineLike> };
    };
    const factory = new LuaFactory(join(runtime, 'inputs/vendor/glue.wasm'));
    async function run(enabled: boolean) {
      const engine = await factory.createEngine({ enableProxy: false });
      try {
        await engine.doString(native('source-derived-helpers.lua'));
        await engine.doString(choiceHelpers);
        await engine.doString(native('MiniGameBattleChoose.lua'));
        await engine.doString(enabled ? adaptBuffTargetUidSnapshot(manager) : manager);
        if (enabled) await engine.doString('__WebBindBuffTargetUidSnapshot()');
        const result = String(await engine.doString(scenario));
        const separator = result.indexOf('\n');
        if (separator < 0) throw new Error('Missing original Buff trace separator');
        return { writes: result.slice(0, separator), trace: result.slice(separator + 1) };
      } finally { engine.global.close(); }
    }
    return [await run(false), await run(true)] as const;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const fixture = String.raw`
local calls, snapshots, count = {}, {}, 0
local from, tos, extra = {unitUid=31}, {}, {randomAdd=0}
local rolls = {1,10000}
MiniGameBattleMgr={GetRandom=function()
  count=count+1
  local roll=assert(rolls[count])
  calls[#calls+1]='rng:'..roll
  return roll
end}
TableData={GetConfig=function(id, name)
  assert(name=='BaseShootSkillBuff')
  calls[#calls+1]='config:'..id
  return {id=id}
end}
__HostCall=function(name,id,targets)
  assert(name=='battle.buffTargetUidSnapshot.used')
  snapshots[#snapshots+1]=id..':'..targets
end
local function apply(id,source,unit,settle,args)
  assert(source==from and args==extra and settle==true)
  calls[#calls+1]=id..':'..tostring(unit.unitUid)
end
MiniGameBattleBuff={NewBuff=apply}
local function exercise(list)
  MiniGameBattleBuffMgr.AnalysisBuffList(list,from,tos,true,extra)
end
local function result()
  return table.concat(snapshots,',')..'\n'..table.concat(calls,',')
end
`;

test('takes a fresh ordered UID snapshot after each original random gate and before NewBuff callbacks', async () => {
  const ids = ['78040521:3004:10000', '78040522:3004:10000'];
  for (const source of ids) expect(native('BaseShootSkill.lua')).toContain(`"${source}"`);
  const [baseline, candidate] = await runBoth(fixture + String.raw`
    local second={uid=20,history={visits={7}}}
    local first={uid=10}
    MiniGameBattleScene={cardList={first,second,first}}
    MiniGameBattleBuff.NewBuff=function(id,source,unit,settle,args)
      apply(id,source,unit,settle,args)
      if id==78040521 and unit.unitUid==10 then
        second.uid=90
        MiniGameBattleScene.cardList={second,{uid=40}}
      end
    end
    exercise({'78040521:3004:10000','78040522:3004:10000'})
    return result()
  `);
  expect(candidate.trace).toBe(baseline.trace);
  expect(candidate.trace).toBe('rng:1,config:78040521,78040521:10,78040521:20,78040521:10,rng:10000,config:78040522,78040522:90,78040522:40');
  expect(baseline.writes).toBe('');
  expect(candidate.writes).toBe('78040521:3,78040522:2');
});

test('keeps the public copy and falls back on unsupported shapes, modified selectors and unrelated configs', async () => {
  const [baseline, candidate] = await runBoth(fixture + String.raw`
    local copy, choose = SimpleCopy, MiniGameBattleChoose
    local nativeTarget,nativeBuff=choose.GetTargetUnitList,choose.GetBuffTargetUnitList
    local plain={uid=10,history={counter={7}}}
    MiniGameBattleScene={cardList={plain}}
    local public=choose.GetTargetUnitList(3004,from,tos,nil,{},extra)
    assert(public[1]~=plain and public[1].history.counter~=plain.history.counter)
    local function one(id,targets,rng)
      MiniGameBattleScene.cardList=targets
      local list={id..':3004:10000'}
      if rng then rolls[count+1]=rng end
      exercise(list)
    end
    one(78040521,setmetatable({}, {__pairs=function() return next,{{uid=51}} end}),1)
    one(78040521,{setmetatable({uid=10},{__pairs=function() return next,{uid=52} end})},1)
    one(78040521,{[1]={uid=61},[3]={uid=63}},1)
    one(78040523,{plain},1)
    choose.GetTargetUnitList=function(...) return {{uid=53}} end
    one(78040521,{plain},1)
    choose.GetTargetUnitList=nativeTarget
    choose.GetBuffTargetUnitList=function(...) return {{uid=54}} end
    one(78040522,{plain},1)
    choose.GetBuffTargetUnitList=nativeBuff
    SimpleCopy=function(cards)
      local targets=copy(cards)
      targets[1].uid=55
      return targets
    end
    one(78040522,{plain},1)
    rolls[count+1]=10000
    exercise({'78040521:3004:9999'})
    return result()
  `);
  expect(candidate).toEqual(baseline);
  expect(candidate.trace).toContain('78040521:51');
  expect(candidate.trace).toContain('78040521:52');
  expect(candidate.trace).toContain('78040521:53');
  expect(candidate.trace).toContain('78040522:54');
  expect(candidate.trace).toContain('78040522:55');
  expect(candidate.trace.endsWith('rng:10000')).toBe(true);
});
