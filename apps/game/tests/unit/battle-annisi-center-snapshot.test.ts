import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { adaptAnnisiCenterSnapshot } from '../../runtime/ui/battle-annisi-center-snapshot';

const runtime = path.resolve(import.meta.dirname, '../../public/assets/runtime/core-worker');
const original = readFileSync(path.join(runtime, 'combat-prefix/inputs/MiniGameBattleAction.lua'), 'utf8');
const helpers = readFileSync(path.join(runtime, 'combat-prefix/inputs/source-derived-helpers.lua'), 'utf8');

test('Annis centers preserve original RNG, callbacks, repeated geometry and private position values', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'starfall-annisi-center-'));
  try {
    const loader = path.join(dir, 'vendor.cjs');
    copyFileSync(path.join(runtime, 'inputs/vendor/index.js'), loader);
    const { LuaFactory } = createRequire(import.meta.url)(loader);
    const engine = await new LuaFactory(path.join(runtime, 'inputs/vendor/glue.wasm')).createEngine({ enableProxy: false });
    try {
      await engine.doString(helpers);
      async function exercise(source: string) {
        await engine.doString(source);
        return engine.doString(String.raw`
          local random, shuffle = math.random, table.randomSort
          local log,used={},0
          __HostCall=function(name,count) assert(name=='battle.annisiCenterSnapshot'); used=used+1 end
          local function note(...)
            local values={...}
            for i=1,#values do values[i]=tostring(values[i]) end
            log[#log+1]=table.concat(values,':')
          end
          local function check(label,monsters)
            math.randomseed(70441022)
            math.random=function(a,b) local n=random(a,b); note('rng',a,b,n); return n end
            local shared=type(monsters)=='table' and monsters[1] and monsters[1].position
            table.randomSort=function(list)
              for i,row in ipairs(list) do
                assert(row~=monsters[i] and row.position~=monsters[i].position)
                note('copy',row.position.x,row.position.y,1/row.position.z)
              end
              if list[2] and monsters[2].position==shared then assert(list[1].position~=list[2].position) end
              return shuffle(list)
            end
            MiniGameBattleScene={aliveMonsterList=monsters}
            MINI_GAME_SPECIAL_CARD={ANNISI=10}
            MINI_GAME_BUFF_EFFECT_ID={ANNISI_TALENT_SKILL_TARGET_ADD=20,ANNISI_TALENT_SKILL_RANGE_ADD=21}
            BATTLE_CONFIG_ENUM={SORTING_ORDER_TRAP=22}
            TableData={GetConfig=function() return {range_x=40,effect='trap',buff_list={'freeze'}} end}
            MiniGameBattleMgr={GetRandomNum=function(a,b) return math.random(a,b) end}
            local target={uid=40}
            MiniGameBattleChoose={GetSkillTargetUnitList=function(_,_,_,args)
              note('target',args.centerPosition.x,args.centerPosition.y,args.centerPosition.z,args.range)
              return {target,target}
            end}
            MiniGameBattleBuffMgr={GetValueById=function(_,effect) return effect==20 and 4 or 5 end,
              AnalysisBuffList=function(_,_,tos)
                note('freeze',#tos)
                for _,row in ipairs(tos) do assert(row.unitUid==40) end
              end}
            MiniGameBattleDataCount={GetSkillHurt=function() return 33 end}
            MiniGameBattleAction.DealHurt=function(_,who,damage)
              assert(who==target)
              note('hurt',damage)
            end
            MiniGameBattleActionDisplay={PlayEffect=function(_,position,scale)
              note('display',position.x,position.y,position.z,scale)
              -- The native skill applies multiple centers after this callback. None may read the live units again.
              if shared then shared.x,shared.y=999,998 end
              for _,row in pairs(monsters) do row.position={x=-1,y=-2,z=44} end
              monsters[2]=nil
              return {}
            end}
            SortingHelper={SetOrderInLayer=function() end}
            local hero={uid=30,id=10,talentSkillId=31,SaveTriggerSkill=function(_,skill) note('remember',skill) end}
            note(label)
            MiniGameBattleAction.DealUnitSkill(hero,31)
            math.random,table.randomSort=random,shuffle
          end
          local shared={x=10,y=20,z=-0.0}
          check('shared/repeated',{{position=shared,other={a=5}},{position=shared},{position={x=30,y=40,z=2}}})
          check('single',{{position={x=15,y=16,z=0}}})
          check('empty',{})
          check('missing',nil)
          check('non-table',false)
          local special=setmetatable({}, {__pairs=function() return next,{x=51,y=52,z=2},nil end})
          check('special fallback',{{position=special}})
          return tostring(used)..'\n'..table.concat(log,'\n')
        `);
      }
      const reference = String(await exercise(original));
      const candidate = String(await exercise(adaptAnnisiCenterSnapshot(original)));
      expect(reference.startsWith('0\n')).toBe(true);
      expect(candidate.startsWith('3\n')).toBe(true);
      expect(candidate.slice(2)).toBe(reference.slice(2));
      expect(reference).toContain('copy:10:20:-inf');
      expect(reference).toContain('freeze:10');
      expect(reference).toContain('freeze:0');
    } finally { engine.global.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
