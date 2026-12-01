import { copyFileSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { adaptLinkedBuffLedger, adaptNativeBuffLedgerRegistration } from '../../runtime/ui/battle-buff-ledger';
import { adaptTimedBattleBuffs } from '../../runtime/ui/battle-timed-buffs';

test('linked native timed snapshots preserve insertion order, reentrancy, reuse and fallback', async () => {
  const assets = process.env['STARFALL_TEST_PLAYER_ASSETS'] ?? resolve(import.meta.dirname, '../../public/assets');
  const runtime = join(assets, 'runtime/core-worker');
  const read = (file: string) => readFileSync(join(runtime, 'combat-prefix/inputs', file), 'utf8');
  const baseline = adaptTimedBattleBuffs(read('MiniGameBattleBuffMgr.lua'));
  const registration = read('MiniGameBattleBuff.lua');
  expect(adaptNativeBuffLedgerRegistration(registration)).toContain('__WebRegisterNativeBuff(self)');
  const directory = mkdtempSync(join(tmpdir(), 'battle-buff-ledger-'));
  const loader = join(directory, 'vendor.cjs');
  copyFileSync(join(runtime, 'inputs/vendor/index.js'), loader);
  try {
    const { LuaFactory } = createRequire(import.meta.url)(loader);
    const exercise = async (source: string) => {
      const engine = await new LuaFactory(join(runtime, 'inputs/vendor/glue.wasm')).createEngine({ enableProxy: false });
      try {
        await engine.doString(source);
        return String(await engine.doString(String.raw`
          local manager=MiniGameBattleBuffMgr
          local receipts,log={},{}
          __HostCall=function(op,route)
            assert(op=='battle.buffLedgerUsed')
            receipts[#receipts+1]=route
          end
          local function note(value) log[#log+1]=value end
          local function buff(uid,name,timed,update)
            return {uid=uid,name=name,deduceType=4,deducePerFrames=timed and 10 or nil,
              Update=function(self,frame) note(self.name..frame); if update then update(frame) end end,
              Remove=function(self,clear) assert(clear); note('clear:'..self.name); self.uid=nil end}
          end
          local function add(value)
            if __WebRegisterNativeBuff then __WebRegisterNativeBuff(value) else manager.AddToBuffList(value) end
          end
          local function remove(uid) manager.RemoveFromBuffList(uid) end
          manager.Init()
          MiniGameBattleControl={curFixedFrame=0}
          add(buff(98,'startup',false)); remove(98)
          assert(#receipts==0)
          MiniGameBattleControl.curFixedFrame=1
          add(buff(9,'a',true,function(frame)
            if frame==1 then
              remove(2); remove(90); add(buff(2,'replacement',true)); add(buff(3,'new',true))
            elseif frame==2 then
              manager.ClearAllBuff()
              add(buff(9,'second epoch',true))
            end
          end))
          add(buff(90,'untimed',false))
          add(buff(2,'old',true))
          manager.UpdateAllBuff(1)
          manager.UpdateAllBuff(2)
          manager.UpdateAllBuff(3)
          remove(9)
          add(buff(9,'reused',true))
          manager.UpdateAllBuff(4)
          add(buff(9,'duplicate fallback',true))
          manager.UpdateAllBuff(5)
          remove(9); manager.UpdateAllBuff(6)
          manager.Init()
          local cleared=buff(12,'cleared live',true)
          add(cleared)
          if __WebBeforeNativeBuffClear then __WebBeforeNativeBuffClear(cleared) end
          cleared.uid=nil; cleared.deduceType=nil; cleared.deducePerFrames=nil
          manager.UpdateAllBuff(7)
          remove(12)
          manager.Init()
          add(buff(20,'trusted',true))
          manager.AddToBuffList(buff(21,'external fallback',true))
          manager.UpdateAllBuff(8)
          return table.concat(receipts,',')..'\n'..table.concat(log,',')
        `));
      } finally { engine.global.close(); }
    };
    const [originalReceipt, originalOrder] = (await exercise(baseline)).split('\n');
    const [indexedReceipt = '', indexedOrder] = (await exercise(adaptLinkedBuffLedger(baseline))).split('\n');
    expect(originalReceipt).toBe('');
    expect(indexedOrder).toBe(originalOrder);
    expect(indexedOrder).toContain('a1,replacement1,a2');
    expect(indexedOrder).toContain('second epoch3,reused4,duplicate fallback5,duplicate fallback5');
    expect(indexedOrder).toContain('trusted8,external fallback8');
    expect(indexedReceipt).toContain('snapshot,remove');
    expect(indexedReceipt.match(/fallback/g)).toHaveLength(3);
  } finally { unlinkSync(loader); rmdirSync(directory); }
});
