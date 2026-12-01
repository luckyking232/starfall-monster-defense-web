import { copyFileSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { BATTLE_RANGE_GEOMETRY_LUA } from '../../runtime/ui/battle-range-geometry';

test('native area targeting preserves boundaries, zero direction, fallback and monster order', async () => {
  const assets = process.env['STARFALL_TEST_PLAYER_ASSETS'] ?? resolve(import.meta.dirname, '../../public/assets');
  const runtime = join(assets, 'runtime/core-worker');
  const source = (name: string) => readFileSync(join(runtime, 'combat-prefix/inputs', name), 'utf8');
  const directory = mkdtempSync(join(tmpdir(), 'battle-range-geometry-'));
  const loader = join(directory, 'vendor.cjs');
  copyFileSync(join(runtime, 'inputs/vendor/index.js'), loader);
  try {
    const { LuaFactory } = createRequire(import.meta.url)(loader);
    const engine = await new LuaFactory(join(runtime, 'inputs/vendor/glue.wasm')).createEngine({ enableProxy: false });
    try {
      await engine.doString('MathUtil=(function()\n' + source('MathUtil.lua') + '\nend)()');
      await engine.doString(source('MiniGameBattleChoose.lua'));
      await engine.doString(String.raw`
        BATTLE_RANGE_TYPE={CIRCLE=1,RECT_SELF_2_TARGET=3}
        local units={}
        for i,x in ipairs({-10,-3,0,3,9,10,10.00009,10.00011,13,417}) do
          for j,y in ipairs({-5,0,3,5,5.00011}) do
            units[#units+1]={uid=i*10+j,coverRadiusR=i%3,position={x=x,y=y,z=j%2}}
          end
        end
        units[#units+1]=units[2]
        MiniGameBattleScene={aliveMonsterList=units}
        RangeRoutes={}
        __HostCall=function(name,route)
          assert(name=='battle.rangeGeometryUsed')
          RangeRoutes[route]=(RangeRoutes[route] or 0)+1
        end
        __WebRangeGeometry=function()
          local rows={}
          local center={x=0,y=0,z=0}
          local lines={{x=10,y=0,z=0},{x=-10,y=0,z=0},{x=3,y=4,z=12},center,{x=0.00009,y=0,z=0}}
          local function append(rangeType,x,y,target,c)
            local row={}
            for _,unit in ipairs(MiniGameBattleChoose.GetInRangeMonsterByPosition(c or center,rangeType,x,y,target)) do
              row[#row+1]=unit.uid
            end
            rows[#rows+1]=table.concat(row,',')
          end
          for _,x in ipairs({-2,0,1,3,9,10,10.0001,12,500}) do
            append(1,x,x)
            for _,endPos in ipairs(lines) do append(3,x,10,endPos) end
          end
          append(2,10,10)
          append(1,10,10,nil,setmetatable({}, {__index=center}))
          local reads=0
          table.insert(units,3,{uid=901,coverRadiusR=1,position=setmetatable({y=0,z=0},{__index=function()
            reads=reads+1
            center.x=12
            return 2
          end})})
          append(1,10,10)
          assert(reads==1)
          table.remove(units,3)
          center.x=0
          MiniGameBattleScene.aliveMonsterList={}
          append(1,10,10)
          MiniGameBattleScene.aliveMonsterList=units
          return table.concat(rows,'\n')
        end
      `);
      const baseline = await engine.doString('return __WebRangeGeometry()');
      await engine.doString(BATTLE_RANGE_GEOMETRY_LUA);
      expect(await engine.doString('return __WebRangeGeometry()')).toBe(baseline);
      expect(await engine.doString("return RangeRoutes.circle and RangeRoutes.rect and not RangeRoutes[2]")).toBe(true);
    } finally { engine.global.close(); }
  } finally { unlinkSync(loader); rmdirSync(directory); }
});
