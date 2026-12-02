import { copyFileSync, mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { BATTLE_PACKET_LUA, copyRawBattlePacket, decodeBattlePacket, rememberBattleRenderPacket, takeBattlePacket, takeBattleRenderPacket } from '../../runtime/ui/battle-packet';
import { BattlePacketPool } from '../../runtime/ui/battle-packet-pool';
import { BATTLE_POSE_JOURNAL_LUA } from '../../runtime/ui/battle-pose-journal';
import { BATTLE_SOURCE_POSE_WIRE_LUA } from '../../runtime/ui/battle-source-pose-wire';
import { decodeBattleSnapshot } from '../../runtime/ui/battle-snapshot';
import type { LuaEngineLike } from '../../runtime/ui/host';

const vendor = resolve(import.meta.dirname, '../../public/assets/runtime/core-worker/inputs/vendor');
let scratch: string;
let factory: { createEngine(options: object): Promise<LuaEngineLike> };
let lua: LuaEngineLike;

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), 'starfall-battle-packet-'));
  const index = join(scratch, 'vendor.cjs');
  copyFileSync(join(vendor, 'index.js'), index);
  const { LuaFactory } = createRequire(import.meta.url)(index) as {
    LuaFactory: new (wasmPath: string) => typeof factory;
  };
  factory = new LuaFactory(join(vendor, 'glue.wasm'));
});
beforeEach(async () => {
  lua = await factory.createEngine({ openStandardLibs: true, injectObjects: false, enableProxy: false });
});
afterEach(() => lua.global.close());
afterAll(() => {
  unlinkSync(join(scratch, 'vendor.cjs'));
  rmdirSync(scratch);
});

test('source journal borrows dirty rows and emits the same bytes after native vectors change', async () => {
  const borrowed = await lua.doString(String.raw`
    ${BATTLE_SOURCE_POSE_WIRE_LUA}
    ${BATTLE_POSE_JOURNAL_LUA}
    local function vector(x,y,z) return {x=x,y=y,z=z} end
    local owners,starts={},{}
    local parent={instance=18,transform={localPosition=vector(1,2,3),localScale=vector(1,1,1)},worldPath='parent',bornFrame=1}
    local model={instance=31,transform={localPosition=vector(0.0,2,3),localScale=vector(1,1,1),parent=parent.transform},
      worldPath='model',animation='move',animationTime=0.125,bornFrame=2}
    local unit={uid=4,id=78001111,camp=2,position=vector(0.0,5,7),model=model,curState='MOVE',
      IsDestroy=function(self) return self.curState=='DESTROY' end}
    local bullet={uid=7,position=vector(-2,4,8),model=parent}
    owners[parent.transform]=parent
    starts[model]=3
    local audit,wire=newPoseJournal(starts,owners,false),newPoseJournal(starts,owners,false)
    local original,fast=newSourcePoseWire(),newSourcePoseWire()
    local data,scene,control={stageId=78000021,killEnemyCount=7,curExp=25,speedIndex=2},
      {pixelsPerUnit=60,curMonsterWave=3},{curFixedFrame=10}
    local borrowed
    local function compare()
      local frame=control.curFixedFrame
      local snapshot=audit.capture(data,scene,control,parent,0.125)
      local live=wire.capture(data,scene,control,parent,0.125,true)
      if frame==10 then borrowed=live.models[31]==model and live.units[4]==unit and live.bullets[7]==bullet end
      assert(fast(live,30,frame%2==0)==original(snapshot,30,frame%2==0),'wire bytes at frame '..frame)
      control.curFixedFrame=frame+1
    end
    for _,journal in ipairs({audit,wire}) do journal.addUnit(unit); journal.addBullet(bullet); journal.effect(parent,true) end
    compare()
    model.transform.localPosition.x=-0.0
    model.transform.localScale.y=2
    model.transform.right=vector(0.125,-3.5,0)
    model.animationTime=0.49999999999999994
    unit.position.x=-0.0
    bullet.position.x=25
    for _,journal in ipairs({audit,wire}) do journal.model(model); journal.alias(unit.position); journal.bullet(bullet) end
    compare()
    model.transform.right=nil
    model.transform.parent=nil
    starts[model]=4
    unit.modelTimeScale=0
    unit.curState='DEAD'
    model.visible=false
    model.flipped=true
    model.order=-0.0
    for _,journal in ipairs({audit,wire}) do journal.model(model); journal.unit(unit) end
    compare()
    model.destroyed=true
    for _,journal in ipairs({audit,wire}) do journal.model(model); journal.removeUnit(unit); journal.removeBullet(bullet) end
    compare()
    return borrowed
  `);
  expect(borrowed).toBe(true);
});

const world = String.raw`
local p={x=1.234567890123,y=0,z=-99}
local s={x=-2,y=0.3,z=12}
local r={x=1,y=-4.123456789,z=0}
local m={worldPath='assets/技能.prefab', animation='run', animationTime=0.019993, instance=81, bornFrame=107, order=-10}
local n={worldPath=m.worldPath, instance=18, bornFrame=120}
local hidden={worldPath=m.worldPath, instance=24, bornFrame=120, visible=false}
local function pose(model)
  if model and model.visible ~= false then return p,s,model==m and r or nil end
end
local first={uid=8123456789012,id=10000151,position=p,camp=1,curState='DEAD',isFlip=true,model=m,IsDestroy=function() return false end}
local second={uid=8,id=10000002,position=p,camp=2,model=hidden,IsDestroy=first.IsDestroy}
local destroyed={uid=19,id=10000002,position=p,camp=2,model=n,IsDestroy=function() return true end}
local scene={curMonsterWave=3,allUnit={first,second,destroyed},allBullet={{model=hidden},{model=n},{model=m}}}
local data={stageId=78000021,killEnemyCount=11,curLevel=0,curExp=75.25,selfMaxHp=3456,speedIndex=2}
local control={curFixedFrame=120,isPause=false}
__WebPackedBattleState=packBattleWorld(data,scene,control,pose,n,{[81]=m,[18]=n,[24]=hidden},30)
`;

test('Lua binary preserves legacy status, full precision transforms and source ordering', async () => {
  await lua.doString(`${BATTLE_PACKET_LUA}\n${world}`);
  const packet = takeBattlePacket(lua.global);
  const x = 1.234567890123;
  const m = ['assets/技能.prefab', x, 0, -99, -2, 0.3, 12, 'run', 0.019993, -10, [1, -4.123456789, 0], 0.43333333333333, 81];
  const n = ['assets/技能.prefab', x, 0, -99, -2, 0.3, 12, false, 0, 0, false, 0, 18];
  const rows = [[8123456789012, 10000151, x, 0, -99, 1, 'DEAD', true, m], [8, 10000002, x, 0, -99, 2, false, false, false]];
  const legacy = JSON.stringify([120, 78000021, 3, 11, 0, 75.25, false, 3456, 2, false, rows, n, [n,m], [n,m]]);
  expect(decodeBattlePacket(packet)).toEqual(decodeBattleSnapshot(legacy));
  const text = new TextDecoder().decode(packet);
  expect(text.split('assets/技能.prefab')).toHaveLength(2);
  expect(text.split('DEAD')).toHaveLength(2);
  expect(text.split('run')).toHaveLength(2);
});

test('a compact animation clock stays on the same side of an original sprite key', async () => {
  const nearKey = world.replace('animationTime=0.019993', 'animationTime=0.49999999999999994');
  await lua.doString(`${BATTLE_PACKET_LUA}\n${nearKey}`);
  const model = decodeBattlePacket(takeBattlePacket(lua.global)).units[0]?.model;
  expect(model).toMatchObject({ time: 0.5, age: 0.43333333333333 });
  expect(model?.position.x).toBe(1.234567890123);
});

test('the Lua byte read owns its buffer independently of Wasm stack operations', async () => {
  await lua.doString("__WebPackedBattleState=string.char(0, 255, 128, 0, 5)");
  const bytes = takeBattlePacket(lua.global);
  expect(Array.from(new Uint8Array(bytes))).toEqual([0,255,128,0,5]);
  expect(() => takeBattlePacket(lua.global)).toThrow(/missing/i);
  await lua.doString("__WebPackedBattleState=string.char(250, 0, 3)");
  expect(Array.from(new Uint8Array(takeBattlePacket(lua.global)))).toEqual([250,0,3]);
  await lua.doString("collectgarbage('collect')");
  expect(Array.from(new Uint8Array(bytes))).toEqual([0,255,128,0,5]);
});

test('a corrupt, truncated or trailing-data snapshot fails before rendering', async () => {
  await lua.doString(`${BATTLE_PACKET_LUA}\n${world}`);
  const packet = takeBattlePacket(lua.global);
  expect(() => decodeBattlePacket(packet.slice(0, packet.byteLength - 1))).toThrow();
  const bad = new Uint8Array(packet.byteLength + 1);
  bad.set(new Uint8Array(packet));
  expect(() => decodeBattlePacket(bad.buffer)).toThrow(/trailing/i);
  bad[0] = 0;
  expect(() => decodeBattlePacket(bad.buffer)).toThrow(/format/i);
});

test('a decoded snapshot hands the original transferable bytes to one render owner', async () => {
  await lua.doString(`${BATTLE_PACKET_LUA}\n${world}`);
  const packet = takeBattlePacket(lua.global);
  const state = decodeBattlePacket(packet);
  rememberBattleRenderPacket(state, packet);
  expect(takeBattleRenderPacket(state)).toBe(packet);
  expect(takeBattleRenderPacket(state)).toBeUndefined();
  expect(decodeBattlePacket(structuredClone(packet, { transfer: [packet] }))).toEqual(state);
  expect(packet.byteLength).toBe(0);
});

test('the pool can recover a transferred allocation without reading capacity padding', async () => {
  await lua.doString(`${BATTLE_PACKET_LUA}\n${world}`);
  const pool = new BattlePacketPool(1);
  const lease = copyRawBattlePacket(lua.global, bytes => pool.copy(bytes));
  expect(lease.leaseId).toBeDefined();
  expect(lease.packet.byteLength).toBeGreaterThan(lease.bytes);
  const remote = structuredClone(lease.packet, { transfer: [lease.packet] });
  const state = decodeBattlePacket(remote, lease.bytes);
  expect(state.fixedFrame).toBe(120);

  await lua.doString(`${BATTLE_PACKET_LUA}\n${world}`);
  const fallback = copyRawBattlePacket(lua.global, bytes => pool.copy(bytes));
  expect(fallback.leaseId).toBeUndefined();
  expect(decodeBattlePacket(fallback.packet)).toEqual(state);

  expect(pool.release(lease.leaseId!, new ArrayBuffer(4))).toBe(false);
  expect(pool.release(lease.leaseId!, remote)).toBe(true);
  expect(pool.release(lease.leaseId!, remote)).toBe(false);
  await lua.doString(`${BATTLE_PACKET_LUA}\n${world}`);
  const reused = copyRawBattlePacket(lua.global, bytes => pool.copy(bytes));
  expect(reused.packet).toBe(remote);
  expect(reused.leaseId).not.toBe(lease.leaseId);
  expect(decodeBattlePacket(reused.packet, reused.bytes)).toEqual(state);
});
