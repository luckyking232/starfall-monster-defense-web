import { mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { BATTLE_SUMMON_STORAGE_LUA } from '../../runtime/ui/battle-summon-storage';
import type { LuaEngineLike } from '../../runtime/ui/host';

test('summon slots hold until destruction, preserve aliases and recycle across epochs in place', async () => {
  const assets=process.env['STARFALL_TEST_PLAYER_ASSETS'] ?? resolve(import.meta.dirname,'../../public/assets');
  const vendor=join(assets,'runtime/core-worker/inputs/vendor');
  const directory=mkdtempSync(join(tmpdir(),'summon-storage-lua-'));
  const loader=join(directory,'vendor.cjs');
  writeFileSync(loader,readFileSync(join(vendor,'index.js')));
  const { LuaFactory }=createRequire(import.meta.url)(loader) as {
    LuaFactory: new (wasm:string)=>{ createEngine(options:object):Promise<LuaEngineLike> };
  };
  try {
    const engine=await new LuaFactory(join(vendor,'glue.wasm')).createEngine({openStandardLibs:true,injectObjects:false,enableProxy:false});
    try {
      const valid=await engine.doString(BATTLE_SUMMON_STORAGE_LUA+String.raw`
        local receipts=0
        __HostCall=function(op,frame,uid)
          assert(op=='battle.summonStorage.used' and frame==1 and uid==12)
          receipts=receipts+1
        end
        MiniGameBattleControl={curFixedFrame=1}
        MiniGameBattleScene={cardSummonList={}}
        local list=MiniGameBattleScene.cardSummonList
        local function add(uid)
          local unit={uid=uid,id=78000301,curState='DEAD',model={}}
          __WebAddSummonSlot(unit)
          return unit
        end
        local function reset(unit) unit.uid,unit.id,unit.curState,unit.model=nil,nil,nil,nil end
        local function collect() collectgarbage('collect'); collectgarbage('collect') end
        local held=add(12)
        local unowned=add(13)
        local dead=add(14)
        __WebRetireSummonSlot(dead)
        dead=nil
        collect()
        assert(__WebResolveSummonSlot(list,1).uid==14 and receipts==0)
        reset(held); __WebRetireSummonSlot(held)
        reset(unowned); __WebRetireSummonSlot(unowned)
        unowned=nil
        collect()
        local unit,uid,id=__WebResolveSummonSlot(list,2)
        assert(unit==nil and uid==13 and id==78000301 and #list==3)
        held.curState,held.needDestroy='STAND',true
        assert(__WebResolveSummonSlot(list,3)==held and __WebResolveSummonSlot(list,3).needDestroy)
        add(15)
        __WebRemoveSummonSlot(list,3) -- Numeric reverse-loop index remains the native one after a front insertion.
        assert(#list==3 and __WebResolveSummonSlot(list,1).uid==15 and __WebResolveSummonSlot(list,2).uid==14)
        assert(__WebResolveSummonSlot(list,3)==held)
        local raw={uid=90,id=78000301}
        table.insert(list,1,raw)
        reset(raw); __WebRetireSummonSlot(raw)
        local weak=setmetatable({raw},{__mode='v'})
        raw=nil; collect()
        assert(weak[1] and __WebResolveSummonSlot(list,1)==weak[1])
        MiniGameBattleScene={cardSummonList={}}
        add(12)
        assert(#MiniGameBattleScene.cardSummonList==1 and __WebResolveSummonSlot(MiniGameBattleScene.cardSummonList,1)~=held)
        held.needDestroy,held.curState=nil,nil
        __WebRetireSummonSlot(held) -- An alias from an earlier epoch cannot retire the new unit at the same UID.
        assert(__WebResolveSummonSlot(MiniGameBattleScene.cardSummonList,1).uid==12 and receipts==1)
        return true
      `);
      expect(valid).toBe(true);
    } finally { engine.global.close(); }
  } finally { unlinkSync(loader); rmdirSync(directory); }
});
