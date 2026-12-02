import { copyFileSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { adaptEmptyTargetClear, supportsEmptyTargetClear } from '../../runtime/ui/battle-empty-target-clear';
import type { LuaEngineLike } from '../../runtime/ui/host';

const runtime = resolve(import.meta.dirname, '../../public/assets/runtime/core-worker');
const scenePath = 'inputs/lua/MiniGameBattleScene.lua';
const unitPath = 'combat-prefix/inputs/MiniGameBattleUnit.lua';
const read = (file: string) => readFileSync(join(runtime, file), 'utf8').replaceAll('\r\n', '\n');
let scratch: string, vendor: string;
let factory: { createEngine(options: object): Promise<LuaEngineLike> };

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), 'battle-target-clear-'));
  vendor = join(scratch, 'vendor.cjs');
  const vendorDir = join(runtime, 'inputs/vendor');
  copyFileSync(join(vendorDir, 'index.js'), vendor);
  const { LuaFactory } = createRequire(import.meta.url)(vendor) as { LuaFactory: new (file: string) => typeof factory };
  factory = new LuaFactory(join(vendorDir, 'glue.wasm'));
});

afterAll(() => { unlinkSync(vendor); rmdirSync(scratch); });

test('only the audited native target reads and writes can enable the shortcut', () => {
  const files = [scenePath, unitPath, 'inputs/lua/MiniGameBattleAction.lua'];
  const originals = [read(scenePath), read(unitPath), 'return 0'];
  expect(supportsEmptyTargetClear(files, originals)).toBe(true);
  expect(supportsEmptyTargetClear(files, [...originals.slice(0, 2), 'unit.attackTargetUid = target.uid'])).toBe(false);
  const altered = originals[1]!.replace('self.attackTargetUid = nil', 'self.attackTargetUid = self.uid');
  expect(supportsEmptyTargetClear(files, [originals[0]!, altered, originals[2]!])).toBe(false);
});

async function run(enabled: boolean, scenario: string) {
  const lua = await factory.createEngine({ enableProxy:false, functionTimeout:5000 });
  const witnesses: number[][] = [];
  try {
    const scene = read(scenePath), units = read(unitPath);
    const candidateUnit = enabled ? adaptEmptyTargetClear(units, unitPath) : units;
    const setter = candidateUnit.match(/  function unit:SetAttackTargetUid\(attackTargetUid\)\n[\s\S]+?\n  end/)?.[0];
    expect(setter).toBeDefined();
    lua.global.set('__HostCall', (name: string, frame: number, units: number) => {
      expect(name).toBe('battle.emptyTargetClear.used'); witnesses.push([frame, units]);
    });
    await lua.doString(enabled ? adaptEmptyTargetClear(scene, scenePath) : scene);
    await lua.doString(`
      MiniGameBattleControl={curFixedFrame=71}
      MiniGameBattleUnit={NewUnit=function(data)
        local unit={uid=data.uid,attackTargetUid=data.injected,DealBasicBuff=function() end}
        ${setter}
        if data.metatable then setmetatable(unit,data.metatable) end
        return unit
      end}
      ClearMiniGameBattleScene()
      local arena=MiniGameBattleSceneMgr
      local order={}
      local function observe(unit, before)
        local native=unit.SetAttackTargetUid
        function unit:SetAttackTargetUid(target)
          if target==nil then order[#order+1]=self.uid end
          native(self,target)
          if before then before() end
        end
      end
      ${scenario}
      function getOrder() return table.concat(order,',') end
    `);
    const order = lua.global.get('getOrder') as () => string;
    return { order:order(), witnesses };
  } finally { lua.global.close(); }
}

test('native births, removals and a fresh stage use the empty-list proof', async () => {
  const scenario = `
    local dying=arena.AddUnit({})
    for i=1,300 do observe(arena.AddUnit({})) end
    arena.RemoveFromAliveList(dying); arena.DealClearTarget(dying); arena.RemoveUnit(dying)
    assert(MiniGameBattleScene.allAliveUnit[1].uid==10301 and #MiniGameBattleScene.allAliveUnit==300)
    ClearMiniGameBattleScene()
    observe(arena.AddUnit({})); arena.DealClearTarget({uid=20000})
  `;
  expect(await run(false,scenario)).toEqual({order:'',witnesses:[]});
  expect(await run(true,scenario)).toEqual({order:'',witnesses:[[71,300],[71,1]]});
});

test('an original setter write preserves live newest-first callbacks and same-frame reentry', async () => {
  const scenario = `
    local first=arena.AddUnit({}); local middle=arena.AddUnit({}); local last=arena.AddUnit({})
    first:SetAttackTargetUid(1002); middle:SetAttackTargetUid(1001); last:SetAttackTargetUid(1001)
    observe(first); observe(middle)
    observe(last,function()
      arena.DealClearTarget({uid=1002})
    end)
    arena.DealClearTarget({uid=1001})
    assert(first.attackTargetUid==nil and middle.attackTargetUid==nil and last.attackTargetUid==nil)
  `;
  const original=await run(false,scenario);
  expect(original.order).toBe('10003,10001,10002');
  expect(await run(true,scenario)).toEqual(original);
});

test('original traversal still handles externally replaced lists, nil UID arguments and unusual initial unit fields', async () => {
  const scenario = `
    local natural=arena.AddUnit({}); observe(natural)
    arena.DealClearTarget({})
    local outside={uid=101,attackTargetUid=44,SetAttackTargetUid=function(self,target) self.attackTargetUid=target end}
    observe(outside); MiniGameBattleScene.allAliveUnit={outside}; arena.DealClearTarget({uid=44})
    ClearMiniGameBattleScene()
    observe(arena.AddUnit({injected=55})); arena.DealClearTarget({uid=55})
    ClearMiniGameBattleScene()
    observe(arena.AddUnit({metatable={__index={attackTargetUid=66}}})); arena.DealClearTarget({uid=66})
  `;
  const original = await run(false,scenario);
  expect(original.order).toBe('10001,101,10001,10001');
  expect(await run(true,scenario)).toEqual(original);
});
