import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import {
  createOriginalUiHost,
  type LuaEngineLike,
  type OriginalUiHost,
  type UiHostIo,
} from '../../runtime/ui/host';
import { UI_PRELUDE_LUA } from '../../runtime/ui/prelude';
import { AudioImpactTransport } from '../../runtime/ui/audio-impact-transport';
import { STRESS_LOADOUT_LUA } from '../../runtime/ui/stress-loadout';
import { stressMonsterTarget } from '../../src/content/stress-stage';
import type { RuleState } from '../../src/engine/protocol';
import { UI_TIMERS_LUA } from '../../runtime/ui/timers';
import type {
  UiEvent,
  UiOpenMessage,
  UiOp,
  UiTreeNode,
} from '../../runtime/ui/protocol';
import { UI_PROTOCOL, type UiHostMessage } from '../../runtime/ui/protocol';
import { decodeBattlePacket } from '../../runtime/ui/battle-packet';
import { BattleTrailDeltaDecoder, BattleVisualJournal, readBattleVisualEvents, takeBattleVisualHistory } from '../../runtime/ui/battle-visual-history';
import { BattleStepPoseDecoder } from '../../runtime/ui/battle-step-pose';
import { BattleSourcePoseDecoder, normalizeSourcePoseClock } from '../../runtime/ui/battle-source-pose-wire';
import { DirectBattleSink, type DirectDrawReceipt, type DirectToRender } from '../../runtime/ui/direct-battle-port';
import type { BattleVisualEvent } from '../../runtime/ui/battle-visual-history';
import stageOracle from '../support/stage-outcomes.json';

// 显式测试时间（仅测试用，不代表产品排期）：活动开始于 2023-11-14T22:13:20Z，
// “服务器现在”为 2025-11-25T09:20:00Z，相对开始时间的全部 unlock_day(0..10) 均已到期。
const TEST_ACTIVITY_START = 1_700_000_000;
const TEST_SERVER_NOW = 1_764_000_000;

const PUBLIC_DIR = path.resolve(import.meta.dirname, '../../public');
const PLAYER_ASSETS = process.env['STARFALL_TEST_PLAYER_ASSETS'];

function nodeIo(): UiHostIo {
  return {
    async loadBytes(filePath: string): Promise<Uint8Array> {
      const file = PLAYER_ASSETS
        ? path.join(PLAYER_ASSETS, filePath.slice('assets/'.length))
        : path.join(PUBLIC_DIR, filePath);
      const bytes = readFileSync(file);
      return new Uint8Array(filePath.endsWith('.gz') ? gunzipSync(bytes) : bytes);
    },
    async createLuaEngine(vendor: Uint8Array, wasm: Uint8Array): Promise<LuaEngineLike> {
      const dir = mkdtempSync(path.join(tmpdir(), 'ui-host-lua-'));
      try {
        writeFileSync(path.join(dir, 'vendor.cjs'), vendor);
        writeFileSync(path.join(dir, 'glue.wasm'), wasm);
        const require = createRequire(import.meta.url);
        const { LuaFactory } = require(path.join(dir, 'vendor.cjs')) as {
          LuaFactory: new (wasmUri: string) => { createEngine(options: object): Promise<LuaEngineLike> };
        };
        const factory = new LuaFactory(path.join(dir, 'glue.wasm'));
        return await factory.createEngine({
          openStandardLibs: true,
          injectObjects: false,
          enableProxy: false,
          functionTimeout: 30000,
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

class Collector {
  readonly messages: UiHostMessage[] = [];
  readonly post = (message: UiHostMessage): void => {
    this.messages.push(message);
  };
  byType<T extends UiHostMessage['type']>(type: T): Extract<UiHostMessage, { type: T }>[] {
    return this.messages.filter((message) => message.type === type) as Extract<UiHostMessage, { type: T }>[];
  }
  events(): UiEvent[] {
    return this.byType('event').map((message) => message.event);
  }
  ops(): UiOp[] {
    return this.byType('ops').flatMap((message) => message.ops);
  }
  lastOpen(window: string): UiOpenMessage {
    const opens = this.byType('open').filter((message) => message.window === window);
    const last = opens[opens.length - 1];
    if (!last) throw new Error(`no open message for ${window}`);
    return last;
  }
  lastListItems(listId: number): UiTreeNode[] {
    const ops = this.ops().filter((op) => op.op === 'list-items' && op.id === listId);
    const last = ops[ops.length - 1];
    if (!last || last.op !== 'list-items') throw new Error(`no list-items for ${listId}`);
    return last.items;
  }
  setOps(id: number): Extract<UiOp, { op: 'set' }>[] {
    return this.ops().filter((op): op is Extract<UiOp, { op: 'set' }> => op.op === 'set' && op.id === id);
  }
  controllerOps(id: number, name: string): Extract<UiOp, { op: 'controller' }>[] {
    return this.ops().filter(
      (op): op is Extract<UiOp, { op: 'controller' }> => op.op === 'controller' && op.id === id && op.name === name,
    );
  }
  clickCount(id: number): number {
    const ops = this.ops().filter((op) => op.op === 'click-handlers' && op.id === id);
    const last = ops[ops.length - 1];
    if (!last || last.op !== 'click-handlers') return 0;
    return last.count;
  }
}

function child(node: UiTreeNode, name: string): UiTreeNode {
  const found = node.children.find((entry) => entry.name === name);
  if (!found) throw new Error(`missing child ${name} under ${node.name}`);
  return found;
}

function pathOf(root: UiTreeNode, ...names: string[]): UiTreeNode {
  let node = root;
  for (const name of names) node = child(node, name);
  return node;
}

async function makeHost(collector: Collector, overrides: Partial<Parameters<typeof createOriginalUiHost>[0]> = {}) {
  const host = createOriginalUiHost({
    postMessage: collector.post,
    runtimeBase: 'https://ui-host.test/',
    activityStartStamp: TEST_ACTIVITY_START,
    serverNowStamp: TEST_SERVER_NOW,
    io: nodeIo(),
    ...overrides,
  });
  await host.init(1);
  return host;
}

test('ordinary Lua fixed steps flush repeated impacts with telemetry off and preserve native sound IDs', async () => {
  const collector=new Collector();
  const transport=new AudioImpactTransport(collector.post);
  const io=nodeIo(), create=io.createLuaEngine;
  let lua!:LuaEngineLike;
  let flushed=0;
  io.createLuaEngine=async (vendor,wasm)=>lua=await create(vendor,wasm);
  const host=await makeHost(collector,{gameplay:true,ruleTelemetry:false,io,
    postMessage:(message,transfers)=>transport.send(message,transfers),
    flushAudioImpacts:()=>{flushed++;transport.flush();}});
  try {
    await host.click(81,host.session,pathOf(collector.lastOpen('Activity17MiniGame2MainWindow').tree,'Main','StartBtn').id);
    const chooser=pathOf(collector.lastOpen('Activity17MiniGameChoice2Window').tree,'Main','TipsList');
    await host.click(82,host.session,child(collector.lastListItems(chooser.id)[0]!,'Tips1Btn').id);
    await finishIntro(collector,host);
    expect(collector.events().some(event=>event.name==='start-battle' && !event.stress)).toBe(true);
    await lua.doString(`
      TestImpactIds={}
      UpdateManager.AddFixedUpdateHandler(function()
        MiniGameBattleControl.curFixedFrame=MiniGameBattleControl.curFixedFrame+1
        local path='event:/sfx/sfx_btl/MiniGame022/MiniGame022_10000104_hit'
        for i=1,3 do
          local id=SoundUtil.PlaySfxInBattle(path,nil,{instance=20+i})
          TestImpactIds[#TestImpactIds+1]=id
        end
      end)
    `);
    const before=collector.messages.length, startingFlush=flushed;
    await host.present(83,host.session,{kind:'tick',ms:70});
    type Impact = Extract<UiEvent,{name:'audio-play'}> | Extract<UiHostMessage,{type:'audio-impact-repeats'}>;
    const impacts=collector.messages.slice(before).flatMap<Impact>(message=>message.type==='audio-impact-repeats' ? [message] :
      message.type==='event' && message.event.name==='audio-play' ? [message.event] : []);
    expect(impacts.map(row=>row.frame)).toEqual([1,1,2,2]);
    expect(impacts[1]).toMatchObject({type:'audio-impact-repeats',hits:[[expect.any(Number),22],[expect.any(Number),23]]});
    const ids=impacts.flatMap(row=>'hits' in row ? row.hits.map(hit=>hit[0]) : [row.id]);
    expect(ids).toEqual(JSON.parse(String(await lua.doString('return __JsonEncode(TestImpactIds)'))));
    expect(flushed-startingFlush).toBe(2);
    expect(collector.events().some(event=>event.name==='rule-steps')).toBe(false);
  } finally { await host.dispose(); }
},15000);

test.each([false, true])('reports installed and exercised linear catapult separately (%s)', async linearCatapult => {
  const collector = new Collector();
  const io = nodeIo(), create = io.createLuaEngine;
  let lua!: LuaEngineLike, installed = false;
  io.createLuaEngine = async (vendor, wasm) => {
    lua = await create(vendor, wasm);
    return {
      global: lua.global,
      doString(source) {
        if (source.includes('local nextUnit = __WebFindFeinisiCatapultTarget(unit, tempBuff)')) installed = true;
        return lua.doString(source);
      },
    };
  };
  const host = await makeHost(collector, { gameplay: true, linearCatapult, io });
  try {
    const uses = () => collector.events().filter(event => event.name === 'linear-catapult-used');
    expect(collector.byType('ready')[0]?.linearCatapult).toBe(linearCatapult);
    expect(installed).toBe(linearCatapult);
    expect(uses()).toEqual([]);
    await lua.doString(`
      ClearMiniGameBattleScene()
      MiniGameBattleScene.aliveMonsterList={{uid=1,position={x=1,y=0,z=0}}}
      local center={position={x=0,y=0,z=0}}
      local buff={cachedTargetArray={},IsAlreadyInTarget=function() return false end}
      assert(__WebFindFeinisiCatapultTarget(center,buff).uid==1)
      assert(__WebFindFeinisiCatapultTarget(center,buff).uid==1)
    `);
    expect(uses()).toHaveLength(linearCatapult ? 1 : 0);
  } finally { await host.dispose(); }
}, 30000);

test.each([false, true])('reports real Leticia UID snapshots separately from installing them (%s)', async buffTargetUidSnapshot => {
  const collector = new Collector();
  const io = nodeIo(), create = io.createLuaEngine;
  let lua!: LuaEngineLike;
  io.createLuaEngine = async (vendor, wasm) => lua = await create(vendor, wasm);
  const host = await makeHost(collector, { gameplay: true, buffTargetUidSnapshot, buffDispatch: 'indexed', linkedBuffLedger: true, io });
  try {
    expect(collector.byType('ready')[0]?.buffTargetUidSnapshot).toBe(buffTargetUidSnapshot);
    const uses = () => collector.events().filter(event => event.name === 'buff-target-uid-snapshot-used');
    expect(uses()).toEqual([]);
    await lua.doString(`
      MiniGameBattleScene={cardList={{uid=11},{uid=21}}}
      local applied={}
      MiniGameBattleMgr.GetRandom=function() return 10000 end
      TableData.GetConfig=function(id) return {id=id} end
      MiniGameBattleBuff.NewBuff=function(id,from,to)
        applied[#applied+1]=id..':'..to.unitUid
      end
      local buffs={'78040521:3004:10000','78040522:3004:10000'}
      MiniGameBattleBuffMgr.AnalysisBuffList(buffs,{unitUid=11},{},true,{})
      assert(table.concat(applied,',')=='78040521:11,78040521:21,78040522:11,78040522:21')
      MiniGameBattleBuffMgr.AnalysisBuffList(buffs,{unitUid=11},{},true,{})
    `);
    expect(uses()).toEqual(buffTargetUidSnapshot ? [
      { name: 'buff-target-uid-snapshot-used', buffId: 78040521, targetCount: 2 },
      { name: 'buff-target-uid-snapshot-used', buffId: 78040522, targetCount: 2 },
    ] : []);
  } finally { await host.dispose(); }
}, 15000);

test('mounted list resizes keep the common prefix and release discarded nodes and their Lua work', async () => {
  const collector = new Collector();
  const io = nodeIo();
  const { createLuaEngine } = io;
  let engine!: LuaEngineLike;
  io.createLuaEngine = async (vendor, wasm) => {
    engine = await createLuaEngine(vendor, wasm);
    return {
      global: engine.global,
      doString: (source) => engine.doString(source === UI_PRELUDE_LUA ? source + `
        function __TestListState(listId)
          local list = __GetProxy(listId)
          local rows = {}
          list.itemRenderer = function(index, item) rows[index + 1] = item end
          local keptId = __HostCall('list.itemAt', listId, 0)
          local kept = __GetProxy(keptId)
          list.numItems = list.numItems
          assert(rows[1] == kept, 'refresh replaced the first row')
          local removed = rows[#rows]
          local removedId = removed.__id
          assert(removed:GetController('lock') ~= nil, 'fixture row has no controller')
          local clicked = 0
          removed.onClick:Set(function() clicked = clicked + 1 end)
          removed.itemRenderer = function() end
          PlayUITrans(removed, 'test', function() clicked = clicked + 1 end)
          removed:TweenValue(10, 0.1)
          list.numItems = 2
          __HostDispatch('click', removedId)
          assert(clicked == 0, 'click closure survived row release')
          assert(__Proxies[removedId] == nil and __CtrlProxies[removedId] == nil and __ListRenderers[removedId] == nil,
            'Lua caches retained the removed row')
          for _, play in pairs(__Animations) do assert(play.owner ~= removedId, 'transition retained the removed row') end
          __UiAdvanceTimers(100, 1)
          list.numItems = 3
          assert(rows[1] == kept and rows[3] ~= removed, 'resize did not preserve only the common prefix')
          list:RemoveChildrenToPool()
          assert(list.numItems == 0 and __Proxies[keptId] == nil, 'clear retained list items')
        end

        function __TestWindowRelease(rootId, window)
          __UiSetTimerContext(function() return rootId end, function(_, callback, ...) callback(...) end)
          LeanTween.delayedCall(0.1, function() error('callback survived window close') end)
          __GetProxy(rootId).onClick:Set(function() UIMgr:CloseWindow(window) end)
        end
      ` : source),
    };
  };
  const host = await makeHost(collector, { io });
  try {
    const main = child(collector.lastOpen('Activity17MiniGame2MainWindow').tree, 'Main');
    await host.click(2, host.session, child(main, 'StartBtn').id);
    const chooser = collector.lastOpen('Activity17MiniGameChoice2Window');
    const listId = pathOf(chooser.tree, 'Main', 'CardRegion', 'HeadList').id;
    const rows = collector.lastListItems(listId);
    const initialOps = collector.ops().length;
    await engine.doString(UI_TIMERS_LUA);
    await engine.doString(`__TestListState(${listId})`);
    await host.present(3, host.session, { kind: 'shown', rootId: chooser.rootId });

    const listOps = collector.ops().slice(initialOps).filter((op) => op.id === listId);
    expect(listOps.map((op) => op.op)).toEqual(['list-trim', 'list-add', 'list-clear']);
    expect(listOps[0]).toEqual({ op: 'list-trim', id: listId, count: 2 });
    await expect(host.click(4, host.session, rows[4]!.id)).rejects.toThrow(/unknown-component/);
    await engine.doString(`__TestWindowRelease(${chooser.rootId}, ${JSON.stringify(chooser.window)})`);
    await host.click(5, host.session, chooser.rootId);
    await engine.doString('__UiAdvanceTimers(100, 1)');
  } finally {
    await host.dispose();
  }
});

async function completeOriginalTransition(host:OriginalUiHost, collector:Collector, name:string) {
  const op=collector.ops().filter(o=>o.op==='transition-play' && o.name===name).at(-1);
  if(op?.op!=='transition-play') throw new Error('Missing original transition '+name+': '+JSON.stringify(collector.byType('error')));
  await host.present(880,host.session,{kind:'transition',playId:op.playId});
}
test('gameplay opens the original HUD and registers the fixed clock only after Sign and up', async () => {
  const collector = new Collector();
  const host = await makeHost(collector, { gameplay: true });
  try {
    expect(collector.byType('error')).toEqual([]);
    await host.click(2, host.session, pathOf(collector.lastOpen('Activity17MiniGame2MainWindow').tree, 'Main','StartBtn').id);
    expect(collector.byType('error')).toEqual([]);
    const chooser = pathOf(collector.lastOpen('Activity17MiniGameChoice2Window').tree,'Main','TipsList');
    const map = collector.lastListItems(chooser.id)[0]!;
    await host.click(3, host.session, child(map,'Tips1Btn').id);
    expect(collector.byType('error')).toEqual([]);
    await completeOriginalTransition(host,collector,'in1');
    const hud = collector.lastOpen('MiniGameBattleUIWindow');
    await host.present(4, host.session, {kind:'shown',rootId:hud.rootId});
    await completeOriginalTransition(host,collector,'out1');
    const intro = collector.ops().find((op) => op.op === 'transition-play' && op.name === 'in');
    if (intro?.op !== 'transition-play') throw new Error('No original intro');
    expect(intro.labels).toEqual(['Sign']);
    await host.present(5,host.session,{kind:'tick',ms:200});
    const lastWorld = () => collector.events().filter((e) => e.name === 'world').at(-1);
    expect(lastWorld()?.state.fixedFrame).toBe(0);
    await host.present(6,host.session,{kind:'transition',playId:intro.playId,label:'Sign'});
    await host.present(7,host.session,{kind:'transition',playId:intro.playId});
    const rise = collector.ops().find((op) => op.op === 'transition-play' && op.name === 'up');
    if (rise?.op !== 'transition-play') throw new Error('No HUD up transition');
    await host.present(8,host.session,{kind:'transition',playId:rise.playId});
    await host.present(9,host.session,{kind:'tick',ms:200});
    expect(collector.byType('error')).toEqual([]);
    expect(lastWorld()?.state.fixedFrame).toBe(6);
    expect(lastWorld()?.state.units.length).toBeGreaterThanOrEqual(3);
  } finally { await host.dispose(); }
},120000);

async function enterGameplay(collector: Collector, stage: number, io = nodeIo()) {
  const host = await makeHost(collector, {gameplay:true, io:{...io,randomSeed:()=>70441022},
    clearedStageIds:Array.from({length:stage-1},(_,i)=>78000001+i)});
  const session = host.session;
  await host.click(2,session,pathOf(collector.lastOpen('Activity17MiniGame2MainWindow').tree,'Main','StartBtn').id);
  const list=pathOf(collector.lastOpen('Activity17MiniGameChoice2Window').tree,'Main','TipsList');
  await host.click(3,session,child(collector.lastListItems(list.id)[0]!,stage===21?'SpecialBtn':'Tips'+stage+'Btn').id);
  await finishIntro(collector, host);
  return host;
}

test('a bounded tick yields between fixed steps, advances timers and display once, and resumes precisely', async () => {
  async function sample(bounded:boolean) {
    const collector=new Collector();
    const io=nodeIo();
    let engine!:LuaEngineLike;
    const host=await enterGameplay(collector,1,{...io,async createLuaEngine(vendor,wasm){
      engine=await io.createLuaEngine(vendor,wasm); return engine;
    }});
    try {
      await engine.doString(`
        local timer,display=__UiAdvanceTimers,MiniGameBattleSceneMgr.UpdateDisplay
        TimerCalls,DisplayCalls=0,0
        __UiAdvanceTimers=function(...) TimerCalls=TimerCalls+1; return timer(...) end
        MiniGameBattleSceneMgr.UpdateDisplay=function(...) DisplayCalls=DisplayCalls+1; return display(...) end
      `);
      const send=(id:number,ms:number,resume=false)=>host.present(id,host.session,
        {kind:'tick',ms,...(bounded?{stepBudget:2,resume}:{})});
      await send(810,250);
      if(bounded) {
        expect(collector.byType('settled').at(-1)).toMatchObject({moreSteps:true});
        expect(await engine.doString('return MiniGameBattleControl.curFixedFrame')).toBe(2);
        for(let id=811;collector.byType('settled').at(-1)?.moreSteps;id++) {
          expect(id).toBeLessThan(820);
          await send(id,0,true);
        }
      }
      const world=collector.events().filter(event=>event.name==='world').at(-1)?.state;
      expect(world?.fixedFrame).toBe(7);
      expect(await engine.doString('return TimerCalls*10+DisplayCalls')).toBe(11);
      await send(822,17);
      expect(collector.events().filter(event=>event.name==='world').at(-1)?.state.fixedFrame).toBe(8);
      return world;
    } finally { await host.dispose(); }
  }
  expect(await sample(true)).toEqual(await sample(false));
},30000);

test('a native pause takes effect between slices and no suspended battle steps run while paused', async () => {
  const collector = new Collector();
  const host = await enterGameplay(collector,1);
  try {
    const hud = collector.lastOpen('MiniGameBattleUIWindow').tree;
    await host.present(901,host.session,{kind:'tick',ms:250,stepBudget:2});
    expect(collector.byType('settled').at(-1)?.moreSteps).toBe(true);
    await host.click(902,host.session,pathOf(hud,'Main','Top','PauseBtn').id);
    const pause = collector.lastOpen('MiniGameBattlePauseWindow').tree;
    await host.present(903,host.session,{kind:'tick',ms:0,stepBudget:2,resume:true});
    const world = () => collector.events().filter(event=>event.name==='world').at(-1)?.state;
    expect(world()).toMatchObject({fixedFrame:2,paused:true});
    expect(collector.byType('settled').at(-1)?.moreSteps).toBeUndefined();
    await host.present(904,host.session,{kind:'tick',ms:500,stepBudget:2});
    expect(world()?.fixedFrame).toBe(2);
    await host.click(905,host.session,pathOf(pause,'Main','TouchScreenBtn').id);
    await host.present(906,host.session,{kind:'tick',ms:34,stepBudget:2});
    expect(world()).toMatchObject({fixedFrame:3,paused:false});
  } finally { await host.dispose(); }
},30000);

test('interrupting a sliced tick displays the already performed movement before pausing', async () => {
  const collector = new Collector();
  const io = nodeIo();
  let engine!: LuaEngineLike;
  const host = await enterGameplay(collector, 1, { ...io, async createLuaEngine(vendor, wasm) {
    engine = await io.createLuaEngine(vendor, wasm);
    return engine;
  } });
  try {
    const uid = await engine.doString(`
      MiniGameBattleSceneMgr.AddMonster(78000201, 2005, 0, 0)
      local moving = MiniGameBattleScene.aliveMonsterList[1]
      moving:SetState(BATTLE_STATE_ENUM.MOVE)
      return moving.uid
    `);
    const world = () => collector.events().filter(event => event.name === 'world').at(-1)!.state;
    const moving = () => world().units.find(unit => unit.uid === uid)!;
    const hud = collector.lastOpen('MiniGameBattleUIWindow').tree;
    await host.present(921,host.session,{kind:'tick',ms:0,stepBudget:2});
    const initial = moving();
    await host.present(922,host.session,{kind:'tick',ms:100,stepBudget:2});
    expect(collector.byType('settled').at(-1)?.moreSteps).toBe(true);
    await host.click(923,host.session,pathOf(hud,'Main','Top','PauseBtn').id);
    await host.present(924,host.session,{kind:'tick',ms:0,stepBudget:2,resume:true});
    expect(world()).toMatchObject({fixedFrame:2,paused:true});
    expect(moving().x).toBeLessThan(initial.x);
    expect(moving().model!.position.x).toBeCloseTo(moving().x / 75);
    expect(moving().model!.time - initial.model!.time).toBeCloseTo(2/30);
  } finally { await host.dispose(); }
},30000);

test('a rapid pause and continue discards only the unfinished tail, even before the continuation acknowledges it', async () => {
  const collector = new Collector();
  const host = await enterGameplay(collector, 1);
  try {
    const hud = collector.lastOpen('MiniGameBattleUIWindow').tree;
    const world = () => collector.events().filter(event => event.name === 'world').at(-1)!.state;
    await host.present(925,host.session,{kind:'tick',ms:250,stepBudget:2});
    await host.click(926,host.session,pathOf(hud,'Main','Top','PauseBtn').id);
    const pause = collector.lastOpen('MiniGameBattlePauseWindow').tree;
    await host.click(927,host.session,pathOf(pause,'Main','TouchScreenBtn').id);
    await host.present(928,host.session,{kind:'tick',ms:0,stepBudget:2,resume:true});
    expect(world()).toMatchObject({fixedFrame:2,paused:false});
    expect(collector.byType('settled').at(-1)?.moreSteps).toBeUndefined();
    await host.present(929,host.session,{kind:'tick',ms:34,stepBudget:2});
    expect(world()).toMatchObject({fixedFrame:3,paused:false});
  } finally { await host.dispose(); }
},30000);

test('changing speeds between slices leaves the admitted batch and its animation on the original clock', async () => {
  const collector = new Collector();
  const host = await enterGameplay(collector, 1);
  try {
    const world = () => collector.events().filter(event => event.name === 'world').at(-1)!.state;
    const idleCard = () => world().units.find(unit => unit.cardId === 78000101)!;
    const hud = collector.lastOpen('MiniGameBattleUIWindow').tree;
    const speed = pathOf(hud,'Main','Top','SpeedBtn').id;
    await host.present(931,host.session,{kind:'tick',ms:100});
    const initial = idleCard().model!;
    const initialFrame = world().fixedFrame;
    await host.click(932,host.session,speed);
    await host.present(933,host.session,{kind:'tick',ms:200/3,stepBudget:2});
    expect(collector.byType('settled').at(-1)?.moreSteps).toBe(true);
    await host.click(934,host.session,speed);
    await host.present(935,host.session,{kind:'tick',ms:0,stepBudget:2,resume:true});
    expect(world()).toMatchObject({fixedFrame:initialFrame+4,speedIndex:1});
    expect(idleCard().model!.time - initial.time).toBeCloseTo(4/30);
    await host.present(936,host.session,{kind:'tick',ms:34,stepBudget:2});
    expect(world().fixedFrame).toBe(initialFrame+5);
  } finally { await host.dispose(); }
},30000);

test('settling an old foreground batch preserves its scaled time and the native pause still uses zero', async () => {
  const collector = new Collector();
  const io = nodeIo();
  let engine!: LuaEngineLike;
  const host = await enterGameplay(collector, 1, { ...io, async createLuaEngine(vendor, wasm) {
    engine = await io.createLuaEngine(vendor, wasm);
    return engine;
  } });
  try {
    await engine.doString(`
      local advance=__UiAdvanceTimers
      __UiAdvanceTimers=function(ms,scale)
        LastClockInput=tostring(ms)..':'..tostring(scale)
        return advance(ms,scale)
      end
    `);
    const world = () => collector.events().filter(event => event.name === 'world').at(-1)!.state;
    const idleCard = () => world().units.find(unit => unit.cardId === 78000101)!;
    const top = pathOf(collector.lastOpen('MiniGameBattleUIWindow').tree,'Main','Top');
    await host.present(941,host.session,{kind:'tick',ms:100});
    const initial = idleCard().model!;
    const initialFrame = world().fixedFrame;
    await host.present(942,host.session,{kind:'tick',ms:50,stepBudget:2,timeScale:2});
    expect(collector.byType('settled').at(-1)?.moreSteps).toBe(true);
    await host.present(943,host.session,{kind:'tick',ms:0,stepBudget:2,resume:true});
    expect(world()).toMatchObject({fixedFrame:initialFrame+3,speedIndex:1});
    expect(await engine.doString('return LastClockInput')).toBe('50:2');
    expect(idleCard().model!.time - initial.time).toBeCloseTo(.1);
    await host.click(944,host.session,child(top,'PauseBtn').id);
    await host.present(945,host.session,{kind:'tick',ms:100,stepBudget:2,timeScale:2});
    expect(await engine.doString('return LastClockInput')).toBe('100:0');
    expect(world()).toMatchObject({fixedFrame:initialFrame+3,paused:true});
  } finally { await host.dispose(); }
},30000);

async function finishIntro(collector: Collector, host: OriginalUiHost): Promise<void> {
  const session = host.session;
  expect(collector.byType('error')).toEqual([]);
  await completeOriginalTransition(host,collector,'in1');
  const hud=collector.lastOpen('MiniGameBattleUIWindow');
  await host.present(4,session,{kind:'shown',rootId:hud.rootId});
  const latest=(name:string)=>{
    const op=collector.ops().filter(op=>op.op==='transition-play' && op.name===name).at(-1);
    if(op?.op!=='transition-play') throw new Error('Missing transition '+name);
    return op.playId;
  };
  await completeOriginalTransition(host,collector,'out1');
  const intro=latest('in');
  await host.present(5,session,{kind:'transition',playId:intro,label:'Sign'});
  await host.present(6,session,{kind:'transition',playId:intro});
  await host.present(7,session,{kind:'transition',playId:latest('up')});
}

test('the original cold start can cross the snapshot backlog while the render owner is busy', async () => {
  const collector = new Collector();
  let now = 0;
  const host = await makeHost(collector, { gameplay:true, workerBattleClock:true, publishSteps:4, publishMode:'step-pose',
    sourcePosePackets:true, sourceFullPackets:true, serializedVisuals:true, trailHistoryDelta:true,
    compactWorldPackets:true, directBattleRender:true, worldPacketPool:true, monotonicNow:() => now });
  const {port1,port2}=new MessageChannel();
  const key={ session:host.session, stageId:78000021, epoch:1, route:1 };
  const deferred: DirectToRender[]=[];
  const drawn: DirectDrawReceipt[]=[];
  let busy=true;
  const sink=new DirectBattleSink(key,(message,transfer=[])=>port2.postMessage(message,transfer),
    ()=>performance.timeOrigin+performance.now(),receipt=>drawn.push(receipt));
  port2.onmessage=({data}:MessageEvent<DirectToRender>)=>{
    if(busy&&data.kind!=='connect') deferred.push(data);
    else sink.receive(data);
  };
  try {
    await host.present(810,host.session,{kind:'start-stress'});
    host.bindDirectRender(key,port1,0);
    await vi.waitFor(()=>expect(collector.events().some(event=>event.name==='direct-render-ready')).toBe(true));
    await host.present(811,host.session,{kind:'presentation-ready'});
    for(let i=0;i<48;i++) {
      now+=1000/60;
      await host.advanceBattle();
    }
    const boundaries=collector.events().filter(event=>event.name==='world-direct-published');
    expect(boundaries).toHaveLength(48);
    expect(boundaries.every(event=>event.frame===0&&event.packetKind===undefined)).toBe(true);
    expect(boundaries.at(-1)).toMatchObject({ superseded:47, forwarded:1, ownerReturns:0 });
    expect(collector.events().some(event=>event.name==='direct-render-fallback')).toBe(false);
    await vi.waitFor(()=>expect(deferred.filter(message=>message.kind==='pose')).toHaveLength(1));
    busy=false;
    for(const message of deferred) sink.receive(message);

    await finishIntro(collector,host);
    now+=1000/15;
    while(await host.advanceBattle()) { /* Send every original step to the now responsive owner. */ }
    await vi.waitFor(()=>expect(drawn.at(-1)?.frame).toBeGreaterThan(0));
    expect(drawn[0]).toMatchObject({frame:0,drawSequence:1});
    expect(collector.byType('world-packet')).toEqual([]);
    expect(collector.events().some(event=>event.name==='rule-steps'||event.name==='direct-render-fallback')).toBe(false);
  } finally {
    port1.close();
    port2.close();
    await host.dispose();
  }
});

test.each([false,true])('the original Worker transfers direct poses once and returns to shared packets (damage commands %s)', async damageCommands => {
  const collector = new Collector();
  const io = nodeIo(), create = io.createLuaEngine;
  let now = 0;
  let lua!: LuaEngineLike;
  io.createLuaEngine = async (vendor, wasm) => lua = await create(vendor, wasm);
  const host = await makeHost(collector, { gameplay:true, workerBattleClock:true, publishSteps:4, publishMode:'step-pose',
    sourcePosePackets:true, sourceFullPackets:true, serializedVisuals:true, trailHistoryDelta:true,
    compactWorldPackets:true, directBattleRender:true, worldPacketPool:true, semanticDamage:!damageCommands, damageCommands, ruleTelemetry:true,
    io, monotonicNow:() => now });
  const { port1, port2 } = new MessageChannel();
  const receipt: DirectDrawReceipt[] = [];
  const key = { session:host.session, stageId:78000021, epoch:1, route:2 };
  const visual: BattleVisualEvent[] = [];
  const sink = new DirectBattleSink(key, (message, transfer = []) => port2.postMessage(message, transfer), (_state, history) => {
    visual.push(...history);
    return performance.timeOrigin + performance.now();
  }, draw => receipt.push(draw));
  port2.onmessage = ({data}: MessageEvent<DirectToRender>) => sink.receive(data);
  try {
    await host.present(810, host.session, { kind:'start-stress' });
    host.bindDirectRender(key, port1, 50);
    await vi.waitFor(() => expect(collector.events().some(event => event.name === 'direct-render-ready')).toBe(true));
    await host.present(811, host.session, { kind:'presentation-ready' });
    await finishIntro(collector, host);
    const opsAtStart = collector.ops().length;
    const batchesAtStart = collector.byType('ops').length;
    const native = JSON.parse(String(await lua.doString(`
      DirectExpiryCount=0
      local base='assets/art/effects/prefab/ui_prefab/minigame/minigame022/'
      local target={uid=100000,UIPosition={x=313.99,y=181.5},cachedDisplayHurtTips={}}
      MiniGameBattleHurtNum.ShowHurtNum(HURT_NUM_ENUM.NOR_HURT,-12.9,target)
      MiniGameBattleHurtNum.ShowHurtNum(HURT_NUM_ENUM.CRI_HURT,456,target)
      MiniGameBattleHurtNum.ShowHurtNum(HURT_NUM_ENUM.NOR_TREATMENT,78,target)
      local effect=ResourceManager.Instantiate(base..'minigame022_10000118_frost.prefab')
      EffectUtil.SetAutoDestroyCallback(effect,function() end)
      ResourceManager.DestroyGameObject(effect)
      local expiring=ResourceManager.Instantiate(base..'minigame022_10000118_frost.prefab')
      EffectUtil.SetAutoDestroyCallback(expiring,function()
        DirectExpiryCount=DirectExpiryCount+1
        local next=ResourceManager.Instantiate(base..'minigame022_monster_appear.prefab')
        DirectFollowup=next.instance
        EffectUtil.SetAutoDestroyCallback(next,function() end)
        MiniGameBattleActionDisplay.PlaySound(70940054, MiniGameBattleScene.allUnit[1].model)
      end)
      expiring.endFrame=4
      return __JsonEncode({transient=effect.instance,expiring=expiring.instance})
    `)));
    now = 100;
    while (await host.advanceBattle()) { /* Let the independent owner decode every source delta. */ }
    await vi.waitFor(() => expect(receipt.at(-1)?.frame).toBe(6));
    expect(receipt.map(row => row.frame)).toEqual([1,2,3,4,5,6]);
    expect(receipt[0]).toMatchObject({ key, submitId:51, counts:{opponents:expect.any(Number)} });
    expect(visual.filter(event => 'instance' in event && event.instance === native.transient).map(event => event.kind)).toEqual(['effect-begin','effect-end']);
    expect(await lua.doString('return DirectExpiryCount')).toBe(1);
    const followup = await lua.doString('return DirectFollowup');
    const expiration = visual.find(event => event.kind === 'effect-end' && event.instance === native.expiring)!;
    expect(expiration.frame).toBe(4);
    expect(visual.find(event => event.kind === 'effect-begin' && event.instance === followup)).toMatchObject({ frame:4, sequence:expiration.sequence+1 });
    expect(collector.events().filter(event => event.name === 'audio-play' && event.frame === 4 &&
      event.path === 'event:/sfx/sfx_btl/MiniGame022/MiniGame022_10000118_tianfu')).toHaveLength(1);
    expect(collector.byType('world-packet')).toEqual([]);
    expect(collector.events().some(event => event.name === 'visual-history')).toBe(false);
    const published = () => collector.events().filter(event => event.name === 'world-direct-published');
    expect(published().map(event => event.frame)).toEqual([1,2,3,4,5,6]);
    expect(published().filter(event=>event.packetKind==='source-journal').length).toBeGreaterThan(2);
    const popups = collector.ops().slice(opsAtStart).filter(op => op.op === 'child-add').filter(op =>
      ['12','456','78'].includes(op.item.children[0]?.children.find(label => label.name === 'NumberTxt')?.text ?? ''));
    if (damageCommands) {
      expect(popups).toEqual([]);
      const batch = collector.byType('ops').slice(batchesAtStart).find(message => message.ops.some(op => op.op === 'damage-popups'));
      expect(Array.from(batch!.damage!).slice(0,15)).toEqual([
        0,100000,12,313,141, 1,100000,456,313,141, 2,100000,78,313,141,
      ]);
      expect(batch!.ops).toContainEqual({ op:'damage-popups', id:collector.lastOpen('MiniGameBattleUIWindow').rootId, start:0, count:3 });
    } else expect(popups.map(op => op.item.name)).toEqual(['NormalHitNumberTips','CritHitNumberTips','GreenHpNumberTips']);
    now += 1000/30;
    while (await host.advanceBattle()) { /* Advance after both pooled leases came back. */ }
    expect(published().at(-1)).toMatchObject({ pooled:true, ownerReturns:6 });
    await vi.waitFor(() => expect(receipt.at(-1)?.frame).toBe(8));
    port2.postMessage({ kind:'fault', key, reason:'simulated owner failure' });
    await vi.waitFor(() => expect(collector.events().at(-1)).toMatchObject({ name:'direct-render-fallback', key }));
    host.unbindDirectRender({...key, route:1});
    expect(collector.byType('world-packet')).toEqual([]);
    host.unbindDirectRender(key);
    const fallback = collector.byType('world-packet').at(-1)!;
    expect(fallback.battleEpoch).toBe(1);
    const resumedState = decodeBattlePacket(fallback.packet, fallback.packetBytes);
    expect(resumedState.fixedFrame).toBe(8);
    expect(resumedState.effects?.some(effect => effect.instance === followup)).toBe(true);
    expect(collector.events().filter(event => event.name === 'visual-history-reset')).toEqual([
      { name:'visual-history-reset', battleEpoch:1, baseSequence:0 },
    ]);
    const fallbackVisuals = new BattleVisualJournal();
    for (const packet of collector.byType('visual-packet')) fallbackVisuals.append(fallbackVisuals.readPacket(packet.rows,packet.visualSequence));
    fallbackVisuals.associate(resumedState,fallback.visualSequence);
    expect(takeBattleVisualHistory(resumedState)).toEqual(visual);
    expect(collector.events().filter(event => event.name === 'start-battle')).toHaveLength(1);
    const steps = collector.events().filter(event => event.name === 'rule-steps');
    expect(steps.reduce((sum, row) => sum + row.completedAt.length, 0)).toBe(8);
    const hud = collector.lastOpen('MiniGameBattleUIWindow').tree;
    const changeSpeed = pathOf(hud, 'Main', 'Top', 'SpeedBtn').id;
    const sourceRestart = new BattleSourcePoseDecoder();
    await host.runBattleControl(812, 1, 'click', () => host.click(812, host.session, changeSpeed));
    expect(collector.events().filter(event => event.name === 'rule-control').at(-1)).toMatchObject({ timeScale:1, step:8 });
    now += 100;
    while (await host.advanceBattle()) { /* Continue the same battle after the direct receiver is detached. */ }
    const resumed = collector.byType('world-packet').slice(1).map(message=>message.packetKind==='source-journal'
      ? sourceRestart.decode(message.packet,message.packetBytes) : decodeBattlePacket(message.packet,message.packetBytes));
    expect(resumed.at(-1)).toMatchObject({ fixedFrame:11, speedIndex:1 });

    await host.present(813, host.session, { kind:'finish-stress' });
    await host.present(814, host.session, { kind:'start-stress' });
    const nextKey = { ...key, epoch:2, route:3 };
    const next = new MessageChannel();
    try {
      const nextSink = new DirectBattleSink(nextKey, (message, transfer = []) => next.port2.postMessage(message, transfer),
        () => performance.timeOrigin + performance.now(), draw => receipt.push(draw));
      next.port2.onmessage = ({data}: MessageEvent<DirectToRender>) => nextSink.receive(data);
      host.bindDirectRender(nextKey, next.port1, 90);
      await vi.waitFor(() => expect(collector.events().at(-1)).toMatchObject({ name:'direct-render-ready', key:nextKey }));
      host.unbindDirectRender(key);
      await host.present(815, host.session, { kind:'presentation-ready' });
      await finishIntro(collector, host);
      now += 1000/30;
      await host.advanceBattle();
      await vi.waitFor(() => expect(receipt.at(-1)).toMatchObject({ key:nextKey, frame:2, submitId:92 }));
      await host.present(816, host.session, { kind:'finish-stress' });
    } finally { next.port1.close(); next.port2.close(); }
  } finally { await host.dispose(); port1.close(); port2.close(); }
}, 30000);

test('compact stress snapshots match the live legacy Worker while reliable window and sound events keep their order', async () => {
  async function run(compactWorldPackets: boolean) {
    const collector = new Collector();
    const postMessage = (message: UiHostMessage, transfer?: Transferable[]) => {
      if (message.type === 'world-packet') {
        expect(transfer).toEqual([message.packet]);
        collector.post(structuredClone(message, { transfer: [message.packet] }));
        expect(message.packet.byteLength).toBe(0);
      } else collector.post(message);
    };
    const host = await makeHost(collector, { gameplay: true, compactWorldPackets, postMessage });
    try {
      await host.present(860, host.session, { kind: 'start-stress' });
      await finishIntro(collector, host);
      for (let i = 0; i < 300; i++) await host.present(900+i,host.session,{kind:'tick',ms:50});
      const snapshots = collector.messages.flatMap((message) => message.type === 'world-packet' ? [decodeBattlePacket(message.packet)] :
        message.type === 'event' && message.event.name === 'world' ? [message.event.state] : []);
      expect(snapshots.at(-1)?.fixedFrame).toBe(900);
      const packets = collector.byType('world-packet');
      expect(packets.length).toBe(compactWorldPackets ? snapshots.length : 0);
      expect(packets.every((packet,i) => packet.battleEpoch === 1 && (i === 0 || packet.eventSequence > packets[i-1]!.eventSequence))).toBe(true);
      const orderedEvents = collector.messages.flatMap((message) => {
        if (message.type === 'open' || message.type === 'close') return [`${message.type}:${message.window}`];
        if (message.type === 'event' && message.event.name === 'audio-play') return [`sound:${message.event.frame}:${message.event.path}`];
        return [];
      });
      const activeModels = new Set(snapshots.flatMap(snapshot => (snapshot.effects ?? []).map(model => model.path)));
      const expectedEffects = ['minigame022_10000118_frost.prefab', 'minigame022_10000198_skill3_heal.prefab'];
      for (const effect of expectedEffects) expect([...activeModels].some(model => model.endsWith(`/${effect}`)), effect).toBe(true);
      return { snapshots, orderedEvents };
    } finally { await host.dispose(); }
  }
  const compact = await run(true);
  const legacy = await run(false);
  expect(compact.orderedEvents).toEqual(legacy.orderedEvents);
  // Lua tostring rounds legacy floats to 14 significant digits. Compact packets keep the original double.
  function compare(actual: unknown, expected: unknown, path: string): void {
    if (Object.is(actual, expected)) return;
    if (typeof actual === 'number' && typeof expected === 'number' && (!Number.isInteger(actual) || !Number.isInteger(expected))) {
      if (Math.abs(actual - expected) > Math.abs(expected) * 5e-14) throw new Error(`${path}: ${actual} differs from the legacy value ${expected}`);
    } else if (actual && expected && typeof actual === 'object' && typeof expected === 'object') {
      const value = actual as Record<string, unknown>;
      const original = expected as Record<string, unknown>;
      const keys = Object.keys(original);
      if (Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
        throw new Error(`${path}: compact and legacy fields differ`);
      }
      for (const key of keys) compare(value[key], original[key], `${path}.${key}`);
    } else expect(actual, path).toEqual(expected);
  }
  compare(compact.snapshots, legacy.snapshots, 'world snapshots');
}, 120000);

test('indexed buff dispatcher reports both live battle paths only after execution', async () => {
  const collector = new Collector();
  const host = await makeHost(collector, { gameplay: true, buffDispatch: 'indexed', damageCommands: true });
  try {
    const uses = () => collector.events().flatMap(event => event.name === 'buff-dispatch-used' ? [event] : []);
    expect(collector.byType('ready')[0]?.buffDispatch).toBe('indexed');
    expect(uses()).toEqual([]);
    await host.present(855, host.session, { kind: 'start-stress' });
    await finishIntro(collector, host);
    for (let i=0; i<10; i++) {
      await host.present(856+i, host.session, { kind: 'tick', ms: 500 });
      if (uses().length === 2 && i >= 3) break;
    }
    expect(uses().map(event => event.route).sort()).toEqual(['bullet','timed']);
    expect(uses().every(event => event.frame > 0)).toBe(true);
  } finally { await host.dispose(); }
}, 30000);

test('unit maintenance preserves the native expiry order, revival and summon tombstones', async () => {
  async function run(leanUnitMaintenance: boolean, weakSummonStorage = false) {
    const collector = new Collector();
    const io = nodeIo(), create = io.createLuaEngine;
    let lua!: LuaEngineLike;
    io.createLuaEngine = async (vendor, wasm) => lua = await create(vendor, wasm);
    const host = await makeHost(collector, { gameplay: true, leanUnitMaintenance, weakSummonStorage, compactWorldPackets: true,
      damageCommands: true, linearCatapult: true, buffDispatch: 'indexed', io });
    try {
      await host.present(851, host.session, { kind: 'start-stress' });
      await finishIntro(collector, host);
      await lua.doString(`
        local scene=MiniGameBattleScene
        local caster
        for _,unit in ipairs(scene.cardList) do if unit.id==MINI_GAME_SPECIAL_CARD.DINA then caster=unit; break end end
        assert(caster,'stress loadout requires Dina')
        local function summon()
          return MiniGameBattleSceneMgr.AddUnit({id=78000301,position=caster.position,camp=BATTLE_CAMP_FLAG.LEFT,
            state=BATTLE_STATE_ENUM.START,summonFromUnitUid=caster.uid,summonFromUnitId=caster.id,range=40})
        end
        local historical,held,older,revived,recent=summon(),summon(),summon(),summon(),summon()
        older.fixtureName,revived.fixtureName,recent.fixtureName,historical.fixtureName,held.fixtureName='older','revived','recent','historical','held'
        older.remainTime,revived.remainTime,recent.remainTime=1,1,3
        revived:SetState(BATTLE_STATE_ENUM.DEAD)
        revived.waitFrameDestroy=600
        historical:SetStateToDead()
        historical.waitFrameDestroy=0
        held:SetStateToDead()
        held.waitFrameDestroy=0
        scene.cardSummonList={}
        local function insert(unit)
          if __WebAddSummonSlot then __WebAddSummonSlot(unit)
          else table.insert(scene.cardSummonList,1,unit) end
        end
        for _,unit in ipairs({historical,held,older,revived,recent}) do insert(unit) end
        UnitExpiryTrace,UnitExpiryRevive,UnitExpiryHeld={},revived,held
        UnitExpiryHistoricalUid=historical.uid
        local die=MiniGameBattleAction.DealDying
        MiniGameBattleAction.DealDying=function(unit)
          if unit.fixtureName then UnitExpiryTrace[#UnitExpiryTrace+1]=unit.fixtureName end
          return die(unit)
        end
      `);
      const states = [];
      for (let frame = 1; frame <= 4; frame++) {
        if (frame === 2) {
          await lua.doString(`
            UnitExpiryRevive:SetState(BATTLE_STATE_ENUM.STAND)
            UnitExpiryHeld:Init()
            UnitExpiryHeld.remainTime=1
            UnitExpiryHeld:Update()
            UnitExpiryHeld=nil
          `);
          await lua.doString("collectgarbage('collect'); collectgarbage('collect')");
        }
        await host.present(851 + frame, host.session, { kind: 'tick', ms: 17 });
        states.push(JSON.parse(String(await lua.doString(`
          local slots={}
          local list=MiniGameBattleScene.cardSummonList
          for i=1,#list do
            if __WebResolveSummonSlot then
              local unit,uid=__WebResolveSummonSlot(list,i,true)
              slots[i]=unit and (unit.fixtureName or unit.uid) or uid==UnitExpiryHistoricalUid and 'historical' or false
            else
              local unit=list[i]
              slots[i]=unit.fixtureName or unit.uid or false
            end
          end
          return __JsonEncode({frame=MiniGameBattleControl.curFixedFrame,slots=slots,expired=UnitExpiryTrace})
        `))));
      }
      expect(collector.events().some(event => event.name === 'unit-maintenance-used')).toBe(leanUnitMaintenance);
      expect(collector.events().some(event => event.name === 'summon-storage-used')).toBe(weakSummonStorage);
      const events = collector.events().filter(event => event.name.startsWith('audio-') || event.name === 'visual-history');
      const damage = collector.byType('ops').flatMap(message => message.damage ? [Array.from(message.damage)] : []);
      const world = collector.byType('world-packet').map(packet => createHash('sha256').update(new Uint8Array(packet.packet)).digest('hex'));
      return { states, events, damage, world };
    } finally { await host.dispose(); }
  }
  const reference = await run(false);
  expect(reference.states.map(step => step.expired)).toEqual([['older'], ['older', 'held', 'revived'], ['older', 'held', 'revived', 'recent'],
    ['older', 'held', 'revived', 'recent']]);
  expect(reference.states.at(-1)?.slots.filter((entry: unknown) => typeof entry === 'string')).toEqual(['historical']);
  expect(await run(true)).toEqual(reference);
  expect(await run(true, true)).toEqual(reference);
}, 30000);

test.each([[false,false], [true,false], [true,true]])(
  'a born-and-destroyed effect survives the compact snapshot boundary (serialized=%s, delta=%s)', async (serializedVisuals, trailHistoryDelta) => {
  const collector = new Collector();
  const io = nodeIo(), create = io.createLuaEngine;
  let lua!: LuaEngineLike;
  io.createLuaEngine = async (vendor, wasm) => lua = await create(vendor, wasm);
  const host = await makeHost(collector, { gameplay: true, compactWorldPackets: true, serializedVisuals, trailHistoryDelta, io });
  const readHistory = () => {
    if (!serializedVisuals) return collector.events().filter(event => event.name === 'visual-history').flatMap(event => event.events);
    const decoder = new BattleTrailDeltaDecoder();
    return collector.byType('visual-packet').flatMap(packet => {
      const events = readBattleVisualEvents(packet.rows, decoder);
      expect(events.at(-1)?.sequence).toBe(packet.visualSequence);
      return events;
    });
  };
  try {
    await host.present(860, host.session, { kind: 'start-stress' });
    await finishIntro(collector, host);
    const instance = await lua.doString(`
      local obj=ResourceManager.Instantiate('assets/art/effects/prefab/ui_prefab/minigame/minigame022/minigame022_10000118_skill3.prefab')
      BattleResourceManager.AddGameObject(nil,obj,1,2,3,1,1,1)
      EffectUtil.SetAutoDestroyCallback(obj,function() end)
      ResourceManager.DestroyGameObject(obj)
      return obj.instance
    `);
    const moving = await lua.doString(`
      local obj=ResourceManager.Instantiate('assets/art/effects/prefab/ui_prefab/minigame/minigame022/minigame022_20010_skill1_bullet.prefab')
      local ratio=MiniGameBattleScene.pixelsPerUnit
      local bullet={model=obj,position={x=0,y=0,z=0},inited=true,
        Update=function(self) self.position.x=self.position.x+ratio end,
        UpdateDisplay=function(self) LuaUtil.SetLocalPos(obj,self.position.x/ratio,0,0) end}
      table.insert(MiniGameBattleScene.allBullet,bullet)
      return obj.instance
    `);
    const expiring = await lua.doString(`
      DVisualCallbackCount=0
      local effect=ResourceManager.Instantiate('assets/art/effects/prefab/ui_prefab/minigame/minigame022/minigame022_10000118_frost.prefab')
      EffectUtil.SetAutoDestroyCallback(effect,function()
        DVisualCallbackCount=DVisualCallbackCount+1
        local followup=ResourceManager.Instantiate('assets/art/effects/prefab/ui_prefab/minigame/minigame022/minigame022_monster_appear.prefab')
        DVisualCallbackInstance=followup.instance
        EffectUtil.SetAutoDestroyCallback(followup,function() end)
      end)
      return effect.instance
    `);
    await host.present(861, host.session, { kind: 'tick', ms: 50 });
    const history = readHistory();
    if (serializedVisuals) expect(collector.byType('visual-packet').some(packet => packet.rows.includes('["trail-delta",'))).toBe(trailHistoryDelta);
    const transient = history.filter(event => 'instance' in event && event.instance === instance);
    expect(transient).toMatchObject([
      { kind: 'effect-begin', frame: 0, model: { position: { x: 1, y: 2, z: 3 } } },
      { kind: 'effect-end', frame: 0 },
    ]);
    expect(transient[1]!.sequence).toBe(transient[0]!.sequence + 1);
    const trajectory = history.flatMap(event => event.kind === 'trail-frame' ?
      event.models.filter(model => model.instance === moving).map(model => model.position.x) : []);
    expect(trajectory).toEqual([1, 2, 3]);
    const message = collector.byType('world-packet').at(-1)!;
    expect(decodeBattlePacket(message.packet).effects?.some(effect => effect.instance === instance)).toBe(false);
    expect(message.visualSequence).toBe(history.at(-1)?.sequence);
    await host.present(862, host.session, { kind: 'tick', ms: 500 });
    expect(await lua.doString('return DVisualCallbackCount')).toBe(1);
    const callbackEffect = await lua.doString('return DVisualCallbackInstance');
    const orderedEffects = readHistory();
    const expiration = orderedEffects.find(event => event.kind === 'effect-end' && event.instance === expiring)!;
    const followup = orderedEffects.find(event => event.kind === 'effect-begin' && event.instance === callbackEffect)!;
    expect([expiration.frame, followup.frame]).toEqual([33, 33]);
    expect(followup.sequence).toBe(expiration.sequence + 1);
  } finally { await host.dispose(); }
}, 30000);

test('projected trail samples match original Lua through a parent transform, zero scale, and disappearance', async () => {
  async function run(trailHistoryDelta: boolean) {
    const collector = new Collector();
    const io = nodeIo(), create = io.createLuaEngine;
    let lua!: LuaEngineLike;
    io.createLuaEngine = async (vendor, wasm) => lua = await create(vendor, wasm);
    const host = await makeHost(collector, { gameplay: true, compactWorldPackets: true, serializedVisuals: true, trailHistoryDelta, io });
    try {
      await host.present(992, host.session, { kind: 'start-stress' });
      await finishIntro(collector, host);
      const [instance, signedZeroInstance] = JSON.parse(String(await lua.doString(`
        TrailParent=ResourceManager.Instantiate('effects/test.parent.prefab')
        LuaUtil.SetLocalPos(TrailParent,5,6,7)
        LuaUtil.SetScale(TrailParent,-2,3,4)
        TrailParent.transform.right={x=0,y=1,z=0}
        TrailChild=ResourceManager.Instantiate('assets/art/effects/prefab/ui_prefab/minigame/minigame022/minigame022_monster_appear.prefab')
        LuaUtil.SetLocalPos(TrailChild,1,2,3)
        TrailChild.transform.parent=TrailParent.transform
        SignedZeroTrail=ResourceManager.Instantiate(TrailChild.worldPath)
        LuaUtil.SetLocalPos(SignedZeroTrail,-0.0,0,0)
        EffectUtil.SetAutoDestroyCallback(SignedZeroTrail,function() end)
        return __JsonEncode({TrailChild.instance,SignedZeroTrail.instance})
      `))) as [number, number];
      await host.present(993, host.session, { kind: 'tick', ms: 17 });
      await lua.doString('LuaUtil.SetLocalPos(SignedZeroTrail,0.0,0,0)');
      await host.present(994, host.session, { kind: 'tick', ms: 17 });
      await lua.doString('LuaUtil.SetScale(TrailParent,0,3,4)');
      await host.present(995, host.session, { kind: 'tick', ms: 17 });
      await lua.doString('LuaUtil.SetScale(TrailParent,-2,3,4); LuaUtil.SetLocalPos(TrailParent,10,6,7)');
      await host.present(996, host.session, { kind: 'tick', ms: 17 });
      await lua.doString('ResourceManager.DestroyGameObject(TrailChild)');
      await host.present(997, host.session, { kind: 'tick', ms: 17 });
      expect(collector.byType('visual-packet').some(packet => packet.rows.includes('["trail-delta",'))).toBe(trailHistoryDelta);
      const decoder = new BattleTrailDeltaDecoder();
      const history = collector.byType('visual-packet').flatMap(packet => readBattleVisualEvents(packet.rows, decoder))
        .map(event => event.kind !== 'trail-frame' ? event : {
          ...event, models: event.models.map(model => ({
            instance: model.instance, path: model.path, position: model.position, age: model.age,
            sampleVisible: 'sampleVisible' in model ? model.sampleVisible : Boolean(model.scale.x && model.scale.y && model.scale.z),
          })),
        });
      const samples = history.flatMap(event => event.kind === 'trail-frame'
        ? event.models.filter(model => model.instance === instance).map(model => ({ frame:event.frame, ...model })) : []);
      expect(samples.map(sample => [sample.frame, sample.position, sample.sampleVisible])).toEqual([
        [1, { x:-1, y:4, z:19 }, true], [2, { x:-1, y:4, z:19 }, true],
        [3, { x:-1, y:6, z:19 }, false], [4, { x:4, y:4, z:19 }, true],
      ]);
      const zeros = history.flatMap(event => event.kind === 'trail-frame'
        ? event.models.filter(model => model.instance === signedZeroInstance).map(model => model.position.x) : []);
      expect(zeros).toStrictEqual([-0, 0, 0, 0, 0]);
      return history;
    } finally { await host.dispose(); }
  }
  expect(await run(true)).toStrictEqual(await run(false));
}, 15000);

test('pool return messages transfer ownership and ignore stale sessions', async () => {
  const collector = new Collector();
  const host = await makeHost(collector, { gameplay: true, compactWorldPackets: true, worldPacketPool: true,
    postMessage(message, transfer) {
      if (message.type === 'world-packet') {
        expect(transfer).toEqual([message.packet]);
        collector.post(structuredClone(message, { transfer: [message.packet] }));
      } else collector.post(message);
    } });
  try {
    await host.present(868, host.session, { kind: 'start-stress' });
    await finishIntro(collector, host);
    await host.present(869, host.session, { kind: 'tick', ms: 50 });
    const world = collector.byType('world-packet').at(-1)!;
    expect(world.leaseId).toBeTypeOf('number');
    expect(world.packetBytes).toBeLessThan(world.packet.byteLength);
    expect(decodeBattlePacket(world.packet, world.packetBytes).fixedFrame).toBe(3);
    expect(host.returnWorldPacket('previous-session', world.leaseId!, world.packet)).toBe(false);
    const buffer = structuredClone(world.packet, { transfer: [world.packet] });
    expect(host.returnWorldPacket(host.session, world.leaseId!, buffer)).toBe(true);
    expect(host.returnWorldPacket(host.session, world.leaseId!, buffer)).toBe(false);
  } finally { await host.dispose(); }
}, 30000);

test('opt-in rule telemetry reports completed steps before a world snapshot and authoritative clock boundaries', async () => {
  const collector = new Collector();
  const host = await makeHost(collector, { gameplay: true, ruleTelemetry: true });
  const references = () => collector.events().filter(event => event.name === 'rule-reference');
  const samples = () => collector.events().filter(event => event.name === 'rule-steps');
  try {
    await host.present(800, host.session, { kind: 'start-stress' });
    expect(references()[0]).toMatchObject({ battleEpoch: 1, step: 0, ready: false, timeScale: 0, closed: false });
    await finishIntro(collector, host);
    expect(references().at(-1)).toMatchObject({ battleEpoch: 1, step: 0, ready: true, timeScale: 2, closed: false });
    await host.present(801, host.session, { kind: 'tick', ms: 65, stepBudget: 2 });
    expect(samples().at(-1)).toMatchObject({ battleEpoch: 1, firstStep: 1, completedAt: [expect.any(Number), expect.any(Number)] });
    expect(collector.events().some(event => event.name === 'world')).toBe(false);
    await host.present(802, host.session, { kind: 'tick', ms: 0, stepBudget: 2, resume: true });
    const world = collector.events().filter(event => event.name === 'world').at(-1);
    expect(world).toMatchObject({ battleEpoch: 1, state: { fixedFrame: 3 }, stateAt: samples().at(-1)?.completedAt.at(-1), eventSequence: expect.any(Number) });

    const hud = collector.lastOpen('MiniGameBattleUIWindow').tree;
    await host.click(803, host.session, pathOf(hud, 'Main', 'Top', 'PauseBtn').id);
    const pause = collector.lastOpen('MiniGameBattlePauseWindow').tree;
    const paused = references().at(-1);
    expect(paused).toMatchObject({ battleEpoch: 1, step: 3, ready: true, timeScale: 0 });
    await host.present(804, host.session, { kind: 'tick', ms: 200, stepBudget: 2 });
    expect(samples().at(-1)).toMatchObject({ firstStep: 3 });
    await host.click(805, host.session, pathOf(pause, 'Main', 'TouchScreenBtn').id);
    expect(references().at(-1)).toMatchObject({ battleEpoch: 1, step: 3, ready: true, timeScale: 2 });
    expect(references().at(-1)!.at).toBeGreaterThanOrEqual(paused!.at);

    await host.present(806, host.session, { kind: 'finish-stress' });
    expect(references().at(-1)).toMatchObject({ battleEpoch: 1, step: 3, timeScale: 0, closed: true });
    await host.present(807, host.session, { kind: 'start-stress' });
    expect(references().at(-1)).toMatchObject({ battleEpoch: 2, step: 0, ready: false, closed: false });
  } finally { await host.dispose(); }
}, 30000);

test('the Worker can advance the original rules across delayed window feedback and discard stale controls', async () => {
  const collector = new Collector();
  let now = 0;
  const host = await makeHost(collector, { gameplay: true, workerBattleClock: true, monotonicNow: () => now });
  const world = () => collector.events().filter(event => event.name === 'world').at(-1)?.state;
  const advance = async () => {
    while (await host.advanceBattle()) { /* Each continuation runs as a separate Worker task in the player. */ }
  };
  try {
    await host.present(820, host.session, { kind: 'start-stress' });
    await host.present(821, host.session, { kind: 'presentation-ready' });
    await finishIntro(collector, host);
    now = 100;
    expect(await host.advanceBattle()).toBe(true);
    const hud = collector.lastOpen('MiniGameBattleUIWindow').tree;
    const pauseComponent = pathOf(hud, 'Main', 'Top', 'PauseBtn').id;
    await host.runBattleControl(822, 1, 'click', () => host.click(822, host.session, pauseComponent));
    await advance();
    expect(world()).toMatchObject({ fixedFrame: 2, paused: true });
    const pause = collector.lastOpen('MiniGameBattlePauseWindow').tree;
    now = 350;
    await advance();
    now = 500;
    // Intentionally leave the host's close message unmounted in this test.
    await host.runBattleControl(823, 1, 'click', () => host.click(823, host.session, pathOf(pause, 'Main', 'TouchScreenBtn').id));
    expect(collector.events().filter(event => event.name === 'rule-control').at(-1)).toMatchObject({ battleEpoch: 1, inputSequence: 823, step: 2, timeScale: 2, applied: true });
    now = 510;
    await advance();
    expect(world()).toMatchObject({ fixedFrame: 4, paused: false });

    await host.present(824, host.session, { kind: 'finish-stress' });
    await host.present(825, host.session, { kind: 'start-stress' });
    let staleInvoked = false;
    await host.runBattleControl(826, 1, 'click', async () => { staleInvoked = true; });
    expect(staleInvoked).toBe(false);
    expect(collector.events().filter(event => event.name === 'rule-control').at(-1)).toMatchObject({ battleEpoch: 1, inputSequence: 826, applied: false });
  } finally { await host.dispose(); }
}, 30000);

test('publishes two steps at a time after 2x stalls and drains each native step once', async () => {
  const collector = new Collector();
  let now = 0;
  const host = await makeHost(collector, { gameplay: true, workerBattleClock: true, publishSteps: 2, ruleTelemetry: true,
    monotonicNow: () => now });
  try {
    await host.present(830, host.session, { kind: 'start-stress' });
    await host.present(831, host.session, { kind: 'presentation-ready' });
    await finishIntro(collector, host);
    now = 200;
    let calls = 0;
    while (await host.advanceBattle()) {
      if (++calls > 7) throw new Error('Two-step batches failed to clear a finite debt');
    }
    const worlds = collector.events().filter(event => event.name === 'world');
    expect(worlds.map(event => event.state.fixedFrame)).toEqual([2, 4, 6, 8, 10, 12]);
    expect(worlds.every(event => event.publishSteps === 2 && Number.isFinite(event.publishedAt))).toBe(true);
    const batches = collector.events().filter(event => event.name === 'rule-steps');
    expect(batches.map(event => [event.firstStep, event.completedAt.length])).toEqual([[1,2],[3,2],[5,2],[7,2],[9,2],[11,2]]);
    expect(collector.events().filter(event => event.name === 'world' || event.name === 'rule-steps')
      .map(event => event.name)).toEqual(Array.from({ length: 6 }, () => ['rule-steps','world']).flat());
  } finally { await host.dispose(); }
}, 30000);

test('two-step compact publications preserve pause debt and native effect callback order', async () => {
  const collector = new Collector();
  const io = nodeIo(), create = io.createLuaEngine;
  let now = 0;
  let lua!: LuaEngineLike;
  io.createLuaEngine = async (vendor, wasm) => lua = await create(vendor, wasm);
  const host = await makeHost(collector, { gameplay: true, workerBattleClock: true, publishSteps: 2, compactWorldPackets: true,
    ruleTelemetry: true, io, monotonicNow: () => now });
  function world(): RuleState {
    const message = collector.byType('world-packet').at(-1)!;
    expect(message.publishSteps).toBe(2);
    expect(message.publishedAt).toBeTypeOf('number');
    return decodeBattlePacket(message.packet);
  }
  try {
    await host.present(870, host.session, { kind: 'start-stress' });
    await host.present(871, host.session, { kind: 'presentation-ready' });
    await finishIntro(collector, host);
    const original = await lua.doString(`
      PublishCallbackCount=0
      local base='assets/art/effects/prefab/ui_prefab/minigame/minigame022/'
      local frost=ResourceManager.Instantiate(base..'minigame022_10000118_frost.prefab')
      EffectUtil.SetAutoDestroyCallback(frost,function()
        PublishCallbackCount=PublishCallbackCount+1
        local next=ResourceManager.Instantiate(base..'minigame022_monster_appear.prefab')
        PublishCallbackFollowup=next.instance
        EffectUtil.SetAutoDestroyCallback(next,function() end)
      end)
      return frost.instance
    `);
    now = 100;
    expect(await host.advanceBattle()).toBe(true);
    expect(world()).toMatchObject({ fixedFrame: 2, paused: false });
    const hud = collector.lastOpen('MiniGameBattleUIWindow').tree;
    await host.click(872, host.session, pathOf(hud, 'Main', 'Top', 'PauseBtn').id);
    now = 350;
    expect(await host.advanceBattle()).toBe(false);
    expect(world()).toMatchObject({ fixedFrame: 2, paused: true });
    const pause = collector.lastOpen('MiniGameBattlePauseWindow').tree;
    now = 500;
    await host.click(873, host.session, pathOf(pause, 'Main', 'TouchScreenBtn').id);
    now = 1000;
    let calls = 0;
    while (await host.advanceBattle()) {
      if (++calls > 20) throw new Error('Two-step batches failed to clear resumed debt');
    }
    expect(world()).toMatchObject({ fixedFrame: 36, paused: false });
    expect(await lua.doString('return PublishCallbackCount')).toBe(1);
    const followupId = await lua.doString('return PublishCallbackFollowup');
    const history = collector.events().filter(event => event.name === 'visual-history').flatMap(event => event.events);
    const expired = history.find(event => event.kind === 'effect-end' && event.instance === original)!;
    const followup = history.find(event => event.kind === 'effect-begin' && event.instance === followupId)!;
    expect([expired.frame, followup.frame]).toEqual([30, 30]);
    expect(followup.sequence).toBe(expired.sequence + 1);
    const completion = collector.events().filter(event => event.name === 'rule-steps');
    expect(completion.flatMap(batch => batch.completedAt).length).toBe(36);
  } finally { await host.dispose(); }
}, 30000);

test('an intermediate pose uses native motion and animation time without running display or expiry twice', async () => {
  const collector = new Collector();
  const io = nodeIo(), create = io.createLuaEngine;
  let now = 0;
  let lua!: LuaEngineLike;
  io.createLuaEngine = async (vendor, wasm) => lua = await create(vendor, wasm);
  const host = await makeHost(collector, { gameplay: true, workerBattleClock: true, publishSteps: 2, publishMode: 'pose',
    compactWorldPackets: true, io, monotonicNow: () => now });
  const read = () => {
    const packet = collector.byType('world-packet').at(-1)!;
    return { ...packet, state: decodeBattlePacket(packet.packet) };
  };
  try {
    await host.present(880, host.session, { kind: 'start-stress' });
    await host.present(881, host.session, { kind: 'presentation-ready' });
    await finishIntro(collector, host);
    const physical = JSON.parse(String(await lua.doString(`
      PoseDisplayCalls,PoseTimerCalls,PoseExpiryCalls=0,0,0
      local display=MiniGameBattleSceneMgr.UpdateDisplay
      MiniGameBattleSceneMgr.UpdateDisplay=function() PoseDisplayCalls=PoseDisplayCalls+1; return display() end
      local timers=__UiAdvanceTimers
      __UiAdvanceTimers=function(...) PoseTimerCalls=PoseTimerCalls+1; return timers(...) end
      local catalog='assets/art/effects/prefab/ui_prefab/minigame/minigame022/'
      local actor=MiniGameBattleScene.allUnit[1]
      LuaUtil.PlayAnimator(actor.model,'stand')
      actor.model.animationTime=1
      local model=ResourceManager.Instantiate(catalog..'minigame022_20010_skill1_bullet.prefab')
      local ratio=MiniGameBattleScene.pixelsPerUnit
      local bullet={model=model,position={x=0,y=0,z=0},inited=true,
        Update=function(self) self.position.x=self.position.x+ratio end,
        UpdateDisplay=function(self) LuaUtil.SetLocalPos(model,self.position.x/ratio,0,0) end}
      table.insert(MiniGameBattleScene.allBullet,bullet)
      local attached=ResourceManager.Instantiate(catalog..'minigame022_10000118_frost.prefab')
      attached.transform.parent=model.transform
      LuaUtil.SetLocalPos(attached,1,2,0)
      EffectUtil.SetAutoDestroyCallback(attached,function() PoseExpiryCalls=PoseExpiryCalls+1 end)
      attached.endFrame=2
      return __JsonEncode({actor=actor.uid,bullet=model.instance,effect=attached.instance})
    `)));
    now = 200 / 3;
    expect(await host.advanceBattle()).toBe(true);
    const pose = read();
    expect(pose).toMatchObject({ publishSteps: 2, publishMode: 'pose', publicationKind: 'pose', state: { fixedFrame: 2 } });
    expect(pose.state.bullets?.find(model => model.instance === physical.bullet)?.position.x).toBe(2);
    expect(pose.state.effects?.find(model => model.instance === physical.effect)?.position).toEqual({ x: 3, y: 2, z: 0 });
    expect(pose.state.units.find(unit => unit.uid === physical.actor)?.model).toMatchObject({ clip: 'stand' });
    expect(pose.state.units.find(unit => unit.uid === physical.actor)?.model?.time).toBeCloseTo(1 + 2 / 30);
    expect(await lua.doString('return PoseDisplayCalls..":"..PoseTimerCalls..":"..PoseExpiryCalls')).toBe('0:1:0');
    expect(await host.advanceBattle()).toBe(false);
    const full = read();
    expect(full).toMatchObject({ publishSteps: 2, publishMode: 'pose', publicationKind: 'full', state: { fixedFrame: 4 } });
    expect(full.state.bullets?.find(model => model.instance === physical.bullet)?.position.x).toBe(4);
    expect(full.state.effects?.some(model => model.instance === physical.effect)).toBe(false);
    expect(await lua.doString('return PoseDisplayCalls..":"..PoseTimerCalls..":"..PoseExpiryCalls')).toBe('1:1:1');
  } finally { await host.dispose(); }
}, 30000);

test('300-tier intermediate poses keep all full boundaries and original UI/audio stable', async () => {
  type Phase = 'fixed' | 'display' | 'ui-timers';
  async function run(publishSteps: 2 | 4, publishMode: 'full' | 'pose' | 'step-pose', sourcePosePackets = false) {
    const collector = new Collector();
    const io = nodeIo(), create = io.createLuaEngine;
    let now = 0;
    let lua!: LuaEngineLike;
    io.createLuaEngine = async (vendor, wasm) => lua = await create(vendor, wasm);
    const host = await makeHost(collector, { gameplay: true, workerBattleClock: true, publishSteps, publishMode, sourcePosePackets,
      compactWorldPackets: true, ruleTelemetry: true, io, monotonicNow: () => now });
    const decoder = new BattleStepPoseDecoder();
    const source = new BattleSourcePoseDecoder();
    const decode = (message: ReturnType<typeof collector.byType<'world-packet'>>[number]) =>
      message.packetKind === 'step-pose' ? decoder.decode(message.packet, message.packetBytes) :
        message.packetKind === 'source-journal' ? source.decode(message.packet, message.packetBytes) :
          decodeBattlePacket(message.packet, message.packetBytes);
    const byPhase = Object.fromEntries((['fixed', 'display', 'ui-timers'] as const).map(phase =>
      [phase, { calls: 0, ms: 0, start: 0 }])) as Record<Phase, { calls: number; ms: number; start: number }>;
    const drain = async () => {
      let calls = 0;
      while (await host.advanceBattle()) {
        if (++calls > 600) throw new Error('Worker failed to drain bounded combat debt');
      }
    };
    try {
      await host.present(885, host.session, { kind: 'start-stress' });
      await host.present(886, host.session, { kind: 'presentation-ready' });
      await finishIntro(collector, host);
      now = 9000;
      await drain();
      for (const packet of collector.byType('world-packet')) if (packet.packetKind) decode(packet);
      const dense = decodeBattlePacket(collector.byType('world-packet').at(-1)!.packet);
      expect(dense.fixedFrame).toBe(540);
      const live = dense.units.filter(unit => unit.camp === 2 && unit.stateName !== 'DEAD').length;
      expect(live).toBeGreaterThanOrEqual(295);
      collector.messages.length = 0;
      if (sourcePosePackets) await lua.doString('return __WebSourcePoseCounters(true)');
      lua.global.set('__PhaseMark', (name: Phase, begin: boolean) => {
        const phase = byPhase[name];
        if (begin) phase.start = performance.now();
        else { phase.calls++; phase.ms += performance.now() - phase.start; }
      });
      await lua.doString(`
        local function probe(original,phase)
          return function(...)
            __PhaseMark(phase,true)
            original(...)
            __PhaseMark(phase,false)
          end
        end
        MiniGameBattleSceneMgr.UpdateProcess=probe(MiniGameBattleSceneMgr.UpdateProcess,'fixed')
        MiniGameBattleSceneMgr.UpdateDisplay=probe(MiniGameBattleSceneMgr.UpdateDisplay,'display')
        __UiAdvanceTimers=probe(__UiAdvanceTimers,'ui-timers')
      `);
      now = 10000;
      const start = performance.now();
      await drain();
      const totalMs = performance.now() - start;
      const packets = collector.byType('world-packet');
      const fullPackets = packets.filter(packet => packet.publicationKind === 'full');
      const full = fullPackets.map(packet => createHash('sha256').update(new Uint8Array(packet.packet)).digest('hex'));
      const fullVisible = fullPackets.flatMap(packet => decode(packet).effects?.map(effect => effect.instance!) ?? []);
      const decodeCosts: number[] = [];
      const poses = new Map(packets.filter(packet => packet.publicationKind === 'pose').map(packet => {
        const began = performance.now();
        const state = decode(packet);
        decodeCosts.push(performance.now() - began);
        return [state.fixedFrame, state] as const;
      }));
      const ordered = collector.messages.flatMap<UiEvent | UiOp[]>(message => {
        if (message.type === 'ops') return [message.ops];
        if (message.type === 'event' && message.event.name !== 'visual-history' && !message.event.name.startsWith('rule-'))
          return [message.event];
        return [];
      });
      const visual = collector.events().flatMap(event => event.name === 'visual-history' ? event.events : []);
      expect(decodeBattlePacket(packets.at(-1)!.packet).fixedFrame).toBe(600);
      const metrics = Object.fromEntries(Object.entries(byPhase).map(([name, row]) => [name, { calls: row.calls, ms: row.ms }]));
      const journalRows = sourcePosePackets ? JSON.parse(String(await lua.doString('return __WebSourcePoseCounters(false)'))) : null;
      const profile = { publishSteps, publishMode, sourcePosePackets, frames: [540, 600], live, totalMs, metrics,
        fullPublications: full.length, posePublications: poses.size,
        poseWireBytes: packets.filter(packet => packet.publicationKind === 'pose').map(packet => packet.packetBytes ?? packet.packet.byteLength),
        stepPoseCost: packets.flatMap(packet => packet.stepPoseCost ? [packet.stepPoseCost] : []), decodeCosts };
      return { full, fullVisible, poses, ordered, visual, metrics, profile, journalRows };
    } finally { await host.dispose(); }
  }
  const journal = await run(4, 'step-pose', true);
  const baseline = await run(4, 'full');
  const candidate = await run(2, 'pose');
  const pairJournal = await run(2, 'pose', true);
  expect(pairJournal.journalRows.frames).toBe(15);
  expect(pairJournal.full).toEqual(candidate.full);
  expect(pairJournal.ordered).toEqual(candidate.ordered);
  expect(pairJournal.visual).toEqual(candidate.visual);
  expect(pairJournal.poses).toEqual(candidate.poses);
  expect(candidate.full).toEqual(baseline.full);
  expect(candidate.ordered).toEqual(baseline.ordered);
  expect(candidate.visual).toEqual(baseline.visual);
  expect(candidate.poses.size).toBe(15);
  expect(candidate.metrics['display']?.calls).toBe(baseline.metrics['display']?.calls);
  expect(candidate.metrics['ui-timers']?.calls).toBe(baseline.metrics['ui-timers']?.calls);
  expect(candidate.metrics['fixed']?.calls).toBe(60);
  const step = await run(4, 'step-pose');
  expect(step.full).toEqual(baseline.full);
  expect(step.ordered).toEqual(baseline.ordered);
  expect(step.visual).toEqual(baseline.visual);
  expect(step.poses.size).toBe(45);
  expect([...step.poses.keys()]).toEqual(Array.from({ length: 60 }, (_, index) => 541 + index).filter(frame => frame % 4 !== 0));
  for (const [frame, state] of candidate.poses) expect(step.poses.get(frame)).toEqual(state);
  expect(step.metrics['display']?.calls).toBe(baseline.metrics['display']?.calls);
  expect(step.metrics['ui-timers']?.calls).toBe(baseline.metrics['ui-timers']?.calls);
  expect(step.metrics['fixed']?.calls).toBe(60);
  expect(journal.full).toEqual(step.full);
  expect(journal.ordered).toEqual(step.ordered);
  expect(journal.visual).toEqual(step.visual);
  expect([...journal.poses.keys()]).toEqual([...step.poses.keys()]);
  for (const [frame, expected] of step.poses) expect(journal.poses.get(frame), `source pose frame ${frame}`).toEqual(expected);
  expect(journal.journalRows.frames).toBe(45);
  const journalOutput = process.env['STARFALL_SOURCE_POSE_EVIDENCE'];
  if (journalOutput) {
    const visible = (run: { fullVisible: number[]; poses: Map<number, RuleState> }) => new Set([...run.fullVisible,
      ...[...run.poses.values()].flatMap(state => state.effects?.map(effect => effect.instance!) ?? [])]);
    const two = visible(candidate), four = visible(baseline), one = visible(journal);
    const begins = new Map<number, { frame: number; path: string | undefined }>();
    const ended: { instance: number; born: number; ended: number; path: string | undefined; one: boolean; two: boolean; four: boolean; trail: boolean }[] = [];
    const trail = new Set(journal.visual.flatMap(event => event.kind === 'trail-frame' ? event.models.map(effect => effect.instance!) : []));
    for (const event of journal.visual) {
      if (event.kind === 'effect-begin') begins.set(event.instance, { frame: event.frame, path: event.model?.path });
      if (event.kind === 'effect-end') {
        const begin = begins.get(event.instance);
        if (begin && (!two.has(event.instance) || !four.has(event.instance))) ended.push({
          instance: event.instance, born: begin.frame, ended: event.frame, path: begin.path ?? event.model?.path,
          one: one.has(event.instance), two: two.has(event.instance), four: four.has(event.instance), trail: trail.has(event.instance),
        });
      }
    }
    writeFileSync(journalOutput, JSON.stringify({
      reference: 'SPP1', candidate: 'SJP1', comparedFixedFrames: journal.profile.frames, liveMonsters: journal.profile.live,
      fullPublications: journal.full.length, exactPosePublications: journal.poses.size,
      uiAndAudioRecords: journal.ordered.length, visualHistoryEvents: journal.visual.length, rawJournalRows: journal.journalRows,
      shortLived: { sameStep: ended.filter(effect => effect.born === effect.ended), differentSteps: ended.filter(effect => effect.born !== effect.ended) },
      twoStepJournal: { captured: pairJournal.journalRows.frames, fullPublications: pairJournal.full.length,
        uiAndAudioRecords: pairJournal.ordered.length, visualHistoryEvents: pairJournal.visual.length },
      profiles: [step.profile, journal.profile, candidate.profile, pairJournal.profile],
    }, null, 2));
  }
  const profileOutput = process.env['STARFALL_PUBLISH_PROFILE_OUTPUT'];
  if (profileOutput) {
    const twoFull = await run(2, 'full');
    writeFileSync(profileOutput, JSON.stringify({ kind: 'cpu-only original Lua/host phase probes',
      samples: [baseline.profile, candidate.profile, step.profile, twoFull.profile] }, null, 2));
  }
}, 120000);

test('source poses normalize the original Lua clock across exact ties', () => {
  expect(normalizeSourcePoseClock(1 + 1 / 16384)).toBe(1.0000610351562);
  expect(normalizeSourcePoseClock(-1 - 1 / 16384)).toBe(-1.0000610351562);
  expect(normalizeSourcePoseClock(1 + 3 / 16384)).toBe(1.0001831054688);
  expect(normalizeSourcePoseClock(-0)).toBe(0);
});

test('the enabled Annisi center snapshot runs in the original opening stress step', async () => {
  let now = 0;
  const collector = new Collector();
  const host = await makeHost(collector, { gameplay: true, workerBattleClock: true, publishSteps: 4, publishMode: 'step-pose',
    sourcePosePackets: true, sourceFullPackets: true, compactWorldPackets: true, serializedVisuals: true,
    trailHistoryDelta: true, annisiCenterSnapshot: true, leanUnitMaintenance: true, linearCatapult: true,
    buffDispatch: 'indexed', monotonicNow: () => now });
  try {
    await host.present(887, host.session, { kind: 'start-stress' });
    await host.present(888, host.session, { kind: 'presentation-ready' });
    await finishIntro(collector, host);
    now = 1000 / 30;
    while (await host.advanceBattle()) { /* Drain the bounded original slice. */ }
    const witnesses = collector.events().filter(event => event.name === 'annisi-center-snapshot-used');
    expect(witnesses).toHaveLength(1);
    expect(witnesses[0]!.centers).toBeGreaterThan(0);
  } finally { await host.dispose(); }
});

test('two-step source poses publish a journal only at the intermediate boundary', async () => {
  const collector = new Collector();
  let now = 0;
  const host = await makeHost(collector, { gameplay: true, workerBattleClock: true, publishSteps: 2,
    publishMode: 'pose', sourcePosePackets: true, compactWorldPackets: true, ruleTelemetry: true, monotonicNow: () => now });
  try {
    await host.present(887, host.session, { kind: 'start-stress' });
    await host.present(888, host.session, { kind: 'presentation-ready' });
    await finishIntro(collector, host);
    collector.messages.length = 0;
    now = 200 / 3;
    expect(await host.advanceBattle()).toBe(true);
    expect(await host.advanceBattle()).toBe(false);
    const packets = collector.byType('world-packet');
    expect(packets.map(p => [p.publicationKind, p.packetKind])).toEqual([['pose', 'source-journal'], ['full', undefined]]);
    const [pose, full] = packets;
    expect(new BattleSourcePoseDecoder().decode(pose!.packet, pose!.packetBytes).fixedFrame).toBe(2);
    expect(decodeBattlePacket(full!.packet, full!.packetBytes).fixedFrame).toBe(4);
  } finally { await host.dispose(); }
});

test.each([
  ['reference', false, false, false], ['oracle', false, false, false], ['wire', false, false, false], ['full-wire', false, false, false],
  ['reference', true, false, false], ['full-wire', true, false, false], ['full-wire', true, true, false], ['full-wire', true, true, true],
] as const)('one-step poses preserve attached trails and full boundaries (%s, delta=%s, lean=%s, weak=%s)', async (mode, trailHistoryDelta, leanUnitMaintenance, weakSummonStorage) => {
  const collector = new Collector();
  const io = nodeIo(), create = io.createLuaEngine;
  let now = 0;
  let lua!: LuaEngineLike;
  io.createLuaEngine = async (vendor, wasm) => lua = await create(vendor, wasm);
  const sourcePosePackets = mode === 'wire' || mode === 'full-wire';
  const host = await makeHost(collector, { gameplay: true, workerBattleClock: true, publishMode: 'step-pose',
    sourcePoseJournal: mode === 'oracle', sourcePosePackets, sourceFullPackets: mode === 'full-wire',
    compactWorldPackets: true, serializedVisuals: true, trailHistoryDelta, linearCatapult: true, buffDispatch: 'indexed', damageCommands: true,
    ruleTelemetry: true, leanUnitMaintenance, weakSummonStorage, io, monotonicNow: () => now });
  const decoder = sourcePosePackets ? new BattleSourcePoseDecoder() : new BattleStepPoseDecoder();
  try {
    await host.present(887, host.session, { kind: 'start-stress' });
    await host.present(888, host.session, { kind: 'presentation-ready' });
    await finishIntro(collector, host);
    if (mode === 'full-wire') {
      expect(await host.advanceBattle()).toBe(false);
      const initial = collector.byType('world-packet').at(-1)!;
      expect(initial.packetKind).toBeUndefined();
      expect(decodeBattlePacket(initial.packet, initial.packetBytes).fixedFrame).toBe(0);
    }
    const instances = JSON.parse(String(await lua.doString(`
      local catalog='assets/art/effects/prefab/ui_prefab/minigame/minigame022/'
      local projectile=ResourceManager.Instantiate(catalog..'minigame022_20010_skill1_bullet.prefab')
      local trail=ResourceManager.Instantiate(catalog..'minigame022_10000118_frost.prefab')
      trail.transform.parent=projectile.transform
      LuaUtil.SetLocalPos(trail,1,2,0)
      local ratio=MiniGameBattleScene.pixelsPerUnit
      local actor
      for _,unit in ipairs(MiniGameBattleScene.allUnit) do
        if unit.id and unit.model and unit.model.animator then actor=unit; break end
      end
      assert(actor,'fixture requires a native animated unit')
      actor:SetFreeze(true)
      local short
      local bullet={model=projectile,position={x=0,y=0,z=0},inited=true,
        Update=function(self)
          local frame=MiniGameBattleControl.curFixedFrame
          self.position.x=self.position.x+ratio
          if frame==2 then
            self.position.y=self.position.y+ratio
            actor:SetFreeze(false)
          end
          if frame==3 then
            self.position.z=ratio/16
            short=ResourceManager.Instantiate(catalog..'minigame022_10000118_frost.prefab')
            short.transform.parent=projectile.transform
            ResourceManager.DestroyGameObject(short)
          end
          if __WebPoseBullet then __WebPoseBullet(self) end
        end,
        UpdateDisplay=function(self) LuaUtil.SetLocalPos(projectile,self.position.x/ratio+0.25,self.position.y/ratio,self.position.z/ratio) end}
      local newBullet=MiniGameBattleBullet.NewBullet
      MiniGameBattleBullet.NewBullet=function() bullet.uid=MiniGameBattleScene.unitGlobalIndex; return bullet end
      MiniGameBattleSceneMgr.AddBullet()
      MiniGameBattleBullet.NewBullet=function()
        return {uid=MiniGameBattleScene.unitGlobalIndex,
          Update=function(self)
            if MiniGameBattleControl.curFixedFrame==2 then MiniGameBattleSceneMgr.RemoveBullet(self) end
          end,
          UpdateDisplay=function() end}
      end
      MiniGameBattleSceneMgr.AddBullet()
      MiniGameBattleBullet.NewBullet=newBullet
      return __JsonEncode({projectile=projectile.instance,trail=trail.instance,actor=actor.uid})
    `)));
    let receivedVisual = collector.byType('visual-packet').at(-1)?.visualSequence ?? 0;
    const trailDecoder = new BattleTrailDeltaDecoder();
    for (const packet of collector.byType('visual-packet')) readBattleVisualEvents(packet.rows, trailDecoder);
    collector.messages.length = 0;
    now = 200 / 3;
    expect(await host.advanceBattle()).toBe(true);
    expect(collector.byType('world-packet').map(packet => packet.packetKind)).toEqual(Array(2).fill(sourcePosePackets ? 'source-journal' : 'step-pose'));
    expect(await host.advanceBattle()).toBe(false);
    const packets = collector.byType('world-packet');
    expect(packets.at(-1)?.packetKind).toBe(mode === 'full-wire' ? 'source-journal' : undefined);
    const worlds = packets.map(packet => packet.packetKind ? decoder.decode(packet.packet, packet.packetBytes) :
      decodeBattlePacket(packet.packet, packet.packetBytes));
    expect(worlds.map(world => world.fixedFrame)).toEqual([1, 2, 3, 4]);
    expect(worlds.map(world => world.bullets?.find(model => model.instance === instances.projectile)?.position))
      .toEqual([{ x: 1, y: 0, z: 0 }, { x: 2, y: 1, z: 0 }, { x: 3, y: 1, z: 1 / 16 }, { x: 4.25, y: 1, z: 1 / 16 }]);
    expect(worlds.map(world => world.effects?.find(model => model.instance === instances.trail)?.position))
      .toEqual([{ x: 2, y: 2, z: 0 }, { x: 3, y: 3, z: 0 }, { x: 4, y: 3, z: 1 / 16 }, { x: 5.25, y: 3, z: 1 / 16 }]);
    const actor = worlds.map(world => world.units.find(unit => unit.uid === instances.actor)?.model);
    expect(actor[0]?.clip).toBeDefined();
    expect(actor[0]!.time).toBe(actor[1]!.time);
    expect(actor[2]!.time).toBeGreaterThan(actor[1]!.time);
    const visual = collector.messages.flatMap(message => {
      if (message.type === 'visual-packet') {
        const events = readBattleVisualEvents(message.rows, trailDecoder);
        expect(events[0]?.sequence).toBe(receivedVisual + 1);
        expect(events.at(-1)?.sequence).toBe(message.visualSequence);
        receivedVisual = message.visualSequence;
        return events;
      }
      if (message.type === 'world-packet') expect(message.visualSequence).toBe(receivedVisual);
      return [];
    });
    const short = visual.filter(event => event.frame === 3 && event.kind === 'effect-begin').at(-1);
    if (short?.kind !== 'effect-begin') throw new Error('The fixture did not emit its transient effect');
    expect(visual.some(event => event.frame === 3 && event.kind === 'effect-end' && event.instance === short.instance &&
      event.sequence > short.sequence)).toBe(true);
    expect(worlds[2]?.effects?.some(model => model.instance === short.instance)).toBe(false);
    expect(packets.map(packet => packet.publicationKind)).toEqual(['pose', 'pose', 'pose', 'full']);
    expect(packets.slice(0, 3).map(packet => packet.stepPoseCost?.bytes))
      .toEqual(packets.slice(0, 3).map(packet => packet.packetBytes ?? packet.packet.byteLength));
    expect(packets.every(packet => Number.isFinite(packet.stateAt))).toBe(true);
  } finally { await host.dispose(); }
}, 30000);

test('full display journal resumes across standalone snapshots and resets on reentry', async () => {
  const collector = new Collector();
  let now = 0;
  const host = await makeHost(collector, { gameplay: true, workerBattleClock: true, publishMode: 'pose', publishSteps: 2,
    sourcePosePackets: true, sourceFullPackets: true, compactWorldPackets: true, ruleTelemetry: true,
    monotonicNow: () => now });
  let decoder = new BattleSourcePoseDecoder();
  const advance = async () => {
    collector.messages.length = 0;
    while (await host.advanceBattle()) { /* Drain each continuation at the same monotonic boundary. */ }
    return collector.byType('world-packet').map(message => ({ message, state: message.packetKind === 'source-journal' ?
      decoder.decode(message.packet, message.packetBytes) : decodeBattlePacket(message.packet, message.packetBytes) }));
  };
  const start = async (request: number) => {
    await host.present(request, host.session, { kind: 'start-stress' });
    await host.present(request + 1, host.session, { kind: 'presentation-ready' });
    await finishIntro(collector, host);
  };
  const full = (rows: Awaited<ReturnType<typeof advance>>) => rows.filter(row => row.message.publicationKind === 'full').at(-1)!;
  try {
    await start(9200);
    const pauseButton = pathOf(collector.lastOpen('MiniGameBattleUIWindow').tree, 'Main', 'Top', 'PauseBtn');
    expect(full(await advance()).message.packetKind).toBeUndefined();
    now = 200 / 3;
    const active = full(await advance());
    expect(active.message.packetKind).toBe('source-journal');
    expect(active.state).toMatchObject({ fixedFrame: 4, paused: false });
    const repeated = full(await advance());
    expect(repeated.message.packetKind).toBeUndefined();
    expect(repeated.state).toStrictEqual(active.state);

    await host.runBattleControl(9202, 1, 'click', () => host.click(9202, host.session, pauseButton.id));
    const resumeButton = pathOf(collector.lastOpen('MiniGameBattlePauseWindow').tree, 'Main', 'TouchScreenBtn');
    now = 100;
    const paused = full(await advance());
    expect(paused.message.packetKind).toBeUndefined();
    expect(paused.state).toMatchObject({ fixedFrame: 4, paused: true });
    await host.runBattleControl(9203, 1, 'click', () => host.click(9203, host.session, resumeButton.id));
    expect(collector.events().filter(event => event.name === 'rule-control').at(-1)).toMatchObject({
      battleEpoch: 1, inputSequence: 9203, timeScale: 2, applied: true,
    });
    now += 200 / 3;
    const resumed = full(await advance());
    expect(resumed.message.packetKind).toBeUndefined();
    expect(resumed.state).toMatchObject({ fixedFrame: 8, paused: false });
    now += 200 / 3;
    const afterResume = full(await advance());
    expect(afterResume.message.packetKind).toBe('source-journal');
    expect(afterResume.state).toMatchObject({ fixedFrame: 12, paused: false });

    await host.present(9204, host.session, { kind: 'finish-stress' });
    await start(9205);
    let staleInvoked = false;
    await host.runBattleControl(9207, 1, 'click', async () => { staleInvoked = true; });
    expect(staleInvoked).toBe(false);
    expect(collector.events().filter(event => event.name === 'rule-control').at(-1)).toMatchObject({
      battleEpoch: 1, inputSequence: 9207, applied: false,
    });
    decoder = new BattleSourcePoseDecoder();
    const initial = full(await advance());
    expect(initial.message.battleEpoch).toBe(2);
    expect(initial.message.packetKind).toBeUndefined();
    now += 200 / 3;
    const reopened = full(await advance());
    expect(reopened.message).toMatchObject({ battleEpoch: 2, packetKind: 'source-journal' });
    expect(reopened.state).toMatchObject({ fixedFrame: 4, paused: false });
  } finally { await host.dispose(); }
}, 30000);

test('semantic damage production matches original normal, critical, heal and late playback operations', async () => {
  async function run(semanticDamage: boolean, animateHeal: boolean) {
    const collector = new Collector();
    const io = nodeIo();
    let lua!: LuaEngineLike;
    const host = await makeHost(collector, { gameplay: true, semanticDamage, io: {
      async loadBytes(path) {
        const bytes = await io.loadBytes(path);
        if (animateHeal || !path.endsWith('/ActivityDungeon1017Battle.json')) return bytes;
        const pkg = JSON.parse(new TextDecoder().decode(bytes));
        delete pkg.components[pkg.componentIndex.GreenHpNumberTips].transitions;
        return new TextEncoder().encode(JSON.stringify(pkg));
      },
      async createLuaEngine(vendor, wasm) {
        lua = await io.createLuaEngine(vendor, wasm);
        return lua;
      },
    } });
    const normalize = (ops: UiOp[]) => ops.map(op => op.op === 'transition-play' ? { ...op, playId: 0 } : op);
    try {
      const present = (id: number, signal: Parameters<OriginalUiHost['present']>[2]) => host.present(id, host.session, signal);
      await present(830, { kind: 'start-stress' });
      await finishIntro(collector, host);
      let from = collector.ops().length;
      await lua.doString(`
        HurtFixture={uid=100000,UIPosition={x=313.99,y=181.5},cachedDisplayHurtTips={}}
        HurtFixtureCalls=0
        local hostCall=__HostCall
        __HostCall=function(...) HurtFixtureCalls=HurtFixtureCalls+1; return hostCall(...) end
        local show=MiniGameBattleHurtNum.ShowHurtNum
        show(HURT_NUM_ENUM.NOR_HURT,-12.9,HurtFixture)
        show(HURT_NUM_ENUM.CRI_HURT,456,HurtFixture)
        show(HURT_NUM_ENUM.NOR_TREATMENT,78,HurtFixture)
        show(HURT_NUM_ENUM.NOR_HURT,90,{uid=100001,cachedDisplayHurtTips={}})
        __HostCall=hostCall
      `);
      const bridgeCalls = await lua.doString('return HurtFixtureCalls');
      expect(bridgeCalls).toBe(semanticDamage ? 3 : animateHeal ? 39 : 37);
      await present(831, { kind: 'tick', ms: 0 });
      const creation = collector.ops().slice(from);
      const popups = creation.filter(op => op.op === 'child-add').filter(op =>
        ['12', '456', '78'].includes(op.item.children[0]?.children.find(label => label.name === 'NumberTxt')?.text ?? ''));
      expect(popups.map(op => op.item.name)).toEqual(['NormalHitNumberTips', 'CritHitNumberTips', 'GreenHpNumberTips']);
      expect(popups.map(op => child(op.item.children[0]!, 'NumberTxt').text)).toEqual(['12', '456', '78']);
      const plays = creation.filter(op => op.op === 'transition-play').filter(op => popups.some(popup => popup.item.id === op.id));
      expect(plays).toHaveLength(animateHeal ? 3 : 2);
      expect(plays.every(op => op.scaled === true && (semanticDamage ? op.playId < 0 : op.playId > 0))).toBe(true);

      from = collector.ops().length;
      const criticalId = plays[1]!.playId;
      await present(832, { kind: 'transition', playId: criticalId, label: 'unused' });
      expect(collector.ops()).toHaveLength(from);
      await present(833, { kind: 'transition', playId: criticalId });
      await present(834, { kind: 'transition', playId: criticalId });
      const release = collector.ops().slice(from);
      expect(release).toEqual([{ op: 'child-remove', id: popups[1]!.item.id }]);
      from = collector.ops().length;
      await lua.doString('MiniGameBattleHurtNum.ShowHurtNum(HURT_NUM_ENUM.NOR_HURT,90,HurtFixture)');
      await present(835, { kind: 'tick', ms: 0 });
      const next = collector.ops().slice(from);
      expect(next).not.toContainEqual(expect.objectContaining({ id: popups[1]!.item.id }));
      await present(836, { kind: 'tick', ms: 250 });
      const state = collector.events().filter(event => event.name === 'world').at(-1);
      await present(837, { kind: 'finish-stress' });
      from = collector.ops().length;
      await present(838, { kind: 'transition', playId: plays[0]!.playId });
      expect(collector.ops()).toHaveLength(from);
      return { creation: normalize(creation), release, next: normalize(next), state,
        audio: collector.events().filter(event => event.name === 'audio-play') };
    } finally { await host.dispose(); }
  }
  expect(await run(true, true)).toEqual(await run(false, true));
  expect(await run(true, false)).toEqual(await run(false, false));
}, 30000);

test('compact damage popups emit ordered anchors without Worker node trees or playback IDs', async () => {
  const collector = new Collector();
  const io = nodeIo();
  let lua!: LuaEngineLike;
  const transfers: ArrayBuffer[] = [];
  const host = await makeHost(collector, {
    gameplay: true, damageCommands: true,
    postMessage(message, transferred) {
      collector.post(message);
      for (const item of transferred ?? []) if (item instanceof ArrayBuffer) transfers.push(item);
    },
    io: { ...io, async createLuaEngine(vendor, wasm) {
      lua = await io.createLuaEngine(vendor, wasm);
      return lua;
    } },
  });
  try {
    await host.present(850, host.session, { kind: 'start-stress' });
    await finishIntro(collector, host);
    const from = collector.byType('ops').length;
    await lua.doString(`
      local target={uid=17654, UIPosition={x=291.9,y=383.9}, cachedDisplayHurtTips={}}
      local hostCall = __HostCall
      __HostCall = function(name,...)
        assert(name ~= 'battle.hurt.show', 'numeric popups crossed the generic string dispatch')
        return hostCall(name,...)
      end
      MiniGameBattleHurtNum.ShowHurtNum(HURT_NUM_ENUM.NOR_HURT,-136.9,target)
      __HostCall('obj.set',__HostCall('hud.root'),'x',0)
      MiniGameBattleHurtNum.ShowHurtNum(HURT_NUM_ENUM.CRI_HURT,389,target)
      MiniGameBattleHurtNum.ShowHurtNum(HURT_NUM_ENUM.NOR_TREATMENT,122,target)
      __HostCall = hostCall
      return #target.cachedDisplayHurtTips
    `).then(count => expect(count).toBe(0));
    await host.present(851, host.session, { kind: 'tick', ms: 0 });
    const batches = collector.byType('ops').slice(from).filter(message => message.damage);
    expect(batches).toHaveLength(1);
    const batch = batches[0]!;
    expect(batch.damage).toBeInstanceOf(Float64Array);
    expect(Array.from(batch.damage!).slice(0, 15)).toEqual([
      0,17654,136,291,343, 1,17654,389,291,343, 2,17654,122,291,343,
    ]);
    expect(transfers).toContain(batch.damage!.buffer);
    const root = collector.lastOpen('MiniGameBattleUIWindow').rootId;
    expect(batch.ops.slice(0,3)).toMatchObject([
      { op:'damage-popups', id:root, start:0, count:1 },
      { op:'set', id:root, key:'x', value:0 },
      { op:'damage-popups', id:root, start:1, count:expect.any(Number) },
    ]);
    expect(batch.ops.some(op => op.op === 'transition-play' && op.playId < 0)).toBe(false);
    expect(batch.ops.some(op => op.op === 'child-add' && /NumberTips$/.test(op.item.name))).toBe(false);
  } finally { await host.dispose(); }
}, 30000);

test('the stress loadout applies all 135 original enhancements and their combat effects before the first tick', async () => {
  const collector = new Collector();
  const io = nodeIo(), create = io.createLuaEngine;
  let engine!: LuaEngineLike;
  io.createLuaEngine = async (vendor, wasm) => engine = await create(vendor, wasm);
  const host = await enterGameplay(collector, 21, io);
  try {
    await engine.doString(STRESS_LOADOUT_LUA);
    const result = await engine.doString(`
      local scene = MiniGameBattleScene
      local buffs = MiniGameBattleBuffMgr
      local function assertLiveBuffs(unit, skillId, level)
        for _, spec in ipairs(BaseShootSkill[skillId].active_buff_list or {}) do
          local buffId, targetId = spec:match('^(%d+):(%d+):10000$')
          local buff = BaseShootSkillBuff[tonumber(buffId)]
          if buff.deduce_type ~= MINI_GAME_BUFF_DEDUCE_TYPE.NOW then
            local targets = MiniGameBattleChoose.GetBuffTargetUnitList({unitUid=unit.uid}, nil, tonumber(targetId), buff)
            assert(#targets > 0, 'no live targets for skill ' .. skillId)
            for _, target in ipairs(targets) do
              local liveTarget = MiniGameBattleSceneMgr.GetUnitByUid(target.uid)
              assert(buffs.GetSettledBuffByUnitAndId(liveTarget, buff.id) == level,
                'settled combat buff stack mismatch: ' .. skillId)
            end
          end
        end
      end
      assert(#scene.cardList == 5 and MiniGameBattleControl.curFixedFrame == 0)
      for _, unit in ipairs(scene.cardList) do
        assert(unit:GetTotalSkillLevel() == 1, 'the original Endless battle should start with the normal skill')
      end
      local wall = scene.wallUnit
      local maxHp = wall:GetAttr(ATTR_ENUM.max_hp)
      wall:ChangeAttr(ATTR_ENUM.hp, -math.floor(maxHp / 2))
      local hpBefore = wall:GetHp()
      local report = StressLoadoutApply()
      local expected = {{16,2,1},{1,2,1},{1,1,2}}
      local expectedHud = {20,5,5}
      for i, unit in ipairs(scene.cardList) do
        assert(unit.id == 78000100 + i and report.cards[i].id == unit.id)
        assert(unit:GetTotalSkillLevel() == 30, 'the three base skill unlocks count separately')
        local hud = unit:GetSkillListForUI()
        for j, skill in ipairs(report.cards[i].skills) do
          local config = BaseShootSkill[skill.id]
          assert(skill.unlocked and unit:GetSkillLevel(skill.id) == 1)
          assert(hud[j].id == skill.id and hud[j].level == expectedHud[j])
          assertLiveBuffs(unit, skill.id, 1)
          for _, condition in ipairs(config.trigger_condition or {}) do
            local registered = false
            for _, trigger in ipairs(unit.skillTriggerTable[condition] or {}) do
              if trigger.skillId == skill.id and trigger.enable then registered = true end
            end
            assert(registered, 'base skill trigger was not registered: ' .. skill.id)
          end
          for k, option in ipairs(skill.options) do
            local level = expected[j][k]
            assert(option.level == level and unit:GetSkillLevel(option.id) == level)
            assertLiveBuffs(unit, option.id, level)
          end
        end
        assert(unit:GetAttr(ATTR_ENUM.atk) == unit:GetBaseAttr(ATTR_ENUM.atk) + 480,
          '16 uncapped upgrades should each add 30% of the original 100 ATK')
        assert(unit:GetAttr(ATTR_ENUM.crt) == unit:GetBaseAttr(ATTR_ENUM.crt) + 1500,
          'talent team critical chance should apply to all five heroes')
      end
      assert(wall:GetHp() - hpBefore == math.ceil(maxHp * 2000 / 10000), 'instant wall heal did not apply')
      return report.upgrades
    `);
    expect(result).toBe(135);
  } finally {
    await host.dispose();
  }
}, 30000);

test('the original chooser advances through all twenty ordinary victories and exposes the loop', async () => {
  const collector = new Collector();
  const io = nodeIo(), create = io.createLuaEngine;
  let engine: LuaEngineLike | undefined;
  io.createLuaEngine = async (vendor, wasm) => engine = await create(vendor, wasm);
  const host = await makeHost(collector, { gameplay: true, io });
  try {
    await host.click(2, host.session, pathOf(collector.lastOpen('Activity17MiniGame2MainWindow').tree, 'Main', 'StartBtn').id);
    const list = pathOf(collector.lastOpen('Activity17MiniGameChoice2Window').tree, 'Main', 'TipsList');
    const map = collector.lastListItems(list.id)[0]!;
    for (let stage = 1; stage <= 20; stage += 1) {
      const stageId = 78000000 + stage;
      const button = child(map, 'Tips' + stage + 'Btn');
      const next = child(map, stage === 20 ? 'SpecialBtn' : 'Tips' + (stage + 1) + 'Btn');
      expect(collector.controllerOps(button.id, 'lock').at(-1)?.index).toBe(0);
      expect(collector.controllerOps(next.id, 'lock').at(-1)?.index).toBe(1);
      collector.messages.length = 0;
      await host.click(3, host.session, button.id);
      expect(collector.events()).toContainEqual({ name: 'start-battle', stageId });
      await finishIntro(collector, host);
      // Exercise every real Lua settlement and selector path with a scripted terminal state.
      await engine!.doString('MiniGameBattleScene.isBattleWin = true; MiniGameBattleControl.Stop()');
      await host.present(8, host.session, { kind: 'tick', ms: 0 });
      expect(collector.events().filter(event => event.name === 'clear-earned')).toEqual([{ name: 'clear-earned', stageId }]);
      const result = collector.lastOpen('MiniGameBattleEndWindow');
      await host.click(9, host.session, pathOf(result.tree, 'Main', 'EndBtn').id);
      expect(collector.controllerOps(button.id, 'c2').at(-1)?.index).toBe(1);
      expect(collector.controllerOps(next.id, 'lock').at(-1)?.index).toBe(0);
      expect(collector.ops().filter(op => op.op === 'scroll' && op.id === list.id).at(-1)).toMatchObject({ x: -190 * stage });
      expect(collector.byType('error')).toEqual([]);
    }
    await host.click(10, host.session, child(map, 'SpecialBtn').id);
    expect(collector.events()).toContainEqual({ name: 'start-battle', stageId: 78000021 });
  } finally {
    await host.dispose();
  }
}, 120000);

test('an original stage-two victory after LEVELUP still opens stage three', async () => {
  const collector = new Collector();
  const io = nodeIo(), create = io.createLuaEngine;
  let engine: LuaEngineLike | undefined;
  io.createLuaEngine = async (vendor, wasm) => engine = await create(vendor, wasm);
  const host = await enterGameplay(collector, 2, io);
  try {
    const chooser = pathOf(collector.lastOpen('Activity17MiniGameChoice2Window').tree, 'Main', 'TipsList');
    const next = child(collector.lastListItems(chooser.id)[0]!, 'Tips3Btn');
    await host.present(8, host.session, { kind: 'debug-level' });
    expect(collector.events()).toContainEqual({ name: 'warn-tips', text: '已升一级' });
    await engine!.doString('MiniGameBattleScene.isBattleWin = true; MiniGameBattleControl.Stop()');
    await host.present(9, host.session, { kind: 'tick', ms: 0 });
    expect(collector.events().filter(event => event.name === 'settlement')).toMatchObject([{ stageId: 78000002, win: true }]);
    const result = collector.lastOpen('MiniGameBattleEndWindow');
    await host.click(10, host.session, pathOf(result.tree, 'Main', 'EndBtn').id);
    expect(collector.events().filter(event => event.name === 'clear-earned')).toEqual([{ name: 'clear-earned', stageId: 78000002, assisted: true }]);
    expect(collector.controllerOps(next.id, 'lock').at(-1)?.index).toBe(0);
    await host.click(11, host.session, next.id);
    expect(collector.events()).toContainEqual({ name: 'start-battle', stageId: 78000003 });
    await finishIntro(collector, host);
    await engine!.doString('MiniGameBattleScene.isBattleWin = true; MiniGameBattleControl.Stop()');
    await host.present(12, host.session, { kind: 'tick', ms: 0 });
    expect(collector.events().filter(event => event.name === 'clear-earned')).toEqual([
      { name: 'clear-earned', stageId: 78000002, assisted: true },
      { name: 'clear-earned', stageId: 78000003 },
    ]);
  } finally {
    await host.dispose();
  }
}, 30000);

test('stress starts on a fresh save, respects pause and exit, and leaves the normal chooser intact', async () => {
  const collector = new Collector();
  const io = nodeIo(), create = io.createLuaEngine;
  let engine!: LuaEngineLike;
  io.createLuaEngine = async (vendor, wasm) => engine = await create(vendor, wasm);
  const host = await makeHost(collector, { gameplay: true, io });
  const present = (signal: Parameters<OriginalUiHost['present']>[2]) => host.present(9, host.session, signal);
  let requestId = 10;
  const click = (node: UiTreeNode) => host.click(requestId++, host.session, node.id);
  // The worker queues commands in posting order even if the renderer still shows the old window.
  const queueClicks = (...targets: UiTreeNode[]) =>
    targets.reduce((pending, target) => pending.then(() => click(target)), Promise.resolve());
  try {
    const start = pathOf(collector.lastOpen('Activity17MiniGame2MainWindow').tree, 'Main', 'StartBtn');
    await present({ kind: 'start-stress' });
    expect(collector.events()).toContainEqual({ name: 'start-battle', stageId: 78000021, stress: true });
    await finishIntro(collector, host);
    expect(collector.events().find(event => event.name === 'stress-loadout')).toMatchObject({
      name: 'stress-loadout',
      report: { upgrades: 135, cards: [78000101, 78000102, 78000103, 78000104, 78000105].map(id => ({ id })) },
    });
    await present({ kind: 'tick', ms: 200 });
    const latest = () => collector.events().filter(event => event.name === 'world').at(-1)!.state;
    const entrants = () => latest().units.filter(unit => unit.camp === 2).map(({ cardId, x, y }) => [cardId, x, y]);
    expect(latest()).toMatchObject({ fixedFrame: 12, speedIndex: 2, curLevel: 0 });
    const firstEntrants = entrants();
    expect(firstEntrants.length).toBeGreaterThan(40);
    expect(await engine.doString(`
      local wall = MiniGameBattleScene.wallUnit
      MiniGameBattleAction.DealHurt(MiniGameBattleScene.aliveMonsterList[1], wall, wall:GetHp() + 100)
      return wall:GetHp() == wall:GetAttr(ATTR_ENUM.max_hp)
    `)).toBe(true);
    const hud = collector.lastOpen('MiniGameBattleUIWindow').tree;
    await click(start);
    expect(collector.byType('open').some(message => message.window === 'Activity17MiniGameChoice2Window')).toBe(false);
    await expect(present({ kind: 'start-stress' })).rejects.toThrow(/stress-unavailable/);
    await present({ kind: 'debug-level' });
    expect(collector.byType('settled').at(-1)?.levelUp?.applied).toBe(false);

    const hudExit = pathOf(hud, 'Main', 'Top', 'ReturnBtn');
    const speed = pathOf(hud, 'Main', 'Top', 'SpeedBtn');
    await queueClicks(hudExit, hudExit, speed);
    expect(collector.byType('open').filter(message => message.window === 'MiniGameBattleExitWindow')).toHaveLength(1);
    await present({ kind: 'tick', ms: 200 });
    expect(latest()).toMatchObject({ fixedFrame: 12, paused: true, speedIndex: 2 });
    const cancel = pathOf(collector.lastOpen('MiniGameBattleExitWindow').tree, 'Main', 'CancelBtn');
    await queueClicks(cancel, cancel);
    await present({ kind: 'tick', ms: 200 });
    expect(latest()).toMatchObject({ fixedFrame: 24, paused: false });

    // The speed control remains available, with an independent preference.
    await click(speed);
    await present({ kind: 'tick', ms: 200 });
    expect(latest()).toMatchObject({ fixedFrame: 30, speedIndex: 1 });
    await click(speed);
    await click(hudExit);
    const confirm = pathOf(collector.lastOpen('MiniGameBattleExitWindow').tree, 'Main', 'ExitBtn');
    await queueClicks(confirm, confirm, speed);
    expect(collector.events().filter(event => event.name === 'battle-close')).toHaveLength(1);
    expect(collector.events().filter(event => event.name === 'settlement' || event.name === 'clear-earned')).toEqual([]);
    expect(collector.byType('open').some(message => message.window === 'MiniGameBattleEndWindow')).toBe(false);

    await click(start);
    const chooser = pathOf(collector.lastOpen('Activity17MiniGameChoice2Window').tree, 'Main', 'TipsList');
    const map = collector.lastListItems(chooser.id)[0]!;
    expect(collector.controllerOps(child(map, 'SpecialBtn').id, 'lock').at(-1)?.index).toBe(1);
    await present({ kind: 'start-stress' });
    await finishIntro(collector, host);
    await present({ kind: 'tick', ms: 200 });
    expect(entrants()).toEqual(firstEntrants);
    await present({ kind: 'finish-stress' });
    await click(child(map, 'Tips1Btn'));
    expect(collector.events().filter(event => event.name === 'start-battle').at(-1)).toEqual({
      name: 'start-battle', stageId: 78000001,
    });
    await finishIntro(collector, host);
    await present({ kind: 'tick', ms: 200 });
    expect(latest()).toMatchObject({ fixedFrame: 6, speedIndex: 1 });
    expect(latest().units.filter(unit => unit.camp === 1)).toHaveLength(3);
    expect(collector.byType('error')).toEqual([]);
  } finally {
    await host.dispose();
  }
}, 120000);

test('stress from the chooser fills, replenishes and caps native active monsters while attacks continue', async () => {
  const collector = new Collector();
  const io = nodeIo(), create = io.createLuaEngine;
  let engine!: LuaEngineLike;
  io.createLuaEngine = async (vendor, wasm) => engine = await create(vendor, wasm);
  const host = await makeHost(collector, { gameplay: true, io });
  const present = (signal: Parameters<OriginalUiHost['present']>[2]) => host.present(9, host.session, signal);
  try {
    await engine.doString(`
      local paths, instantiate = {}, ResourceManager.Instantiate
      local enemyHits, dealHurt = 0, MiniGameBattleAction.DealHurt
      function ResourceManager.Instantiate(path)
        local key = path:lower()
        if key:find('minigame022_10000', 1, true) then paths[key] = true end
        return instantiate(path)
      end
      function MiniGameBattleAction.DealHurt(from, target, ...)
        local hurt = dealHurt(from, target, ...)
        if from and from.camp == BATTLE_CAMP_FLAG.RIGHT and target == MiniGameBattleScene.wallUnit and hurt > 0 then
          enemyHits = enemyHits + 1
        end
        return hurt
      end
      function __TestStressModels() return __JsonEncode(paths) end
      function __TestStressEnemyHits() return enemyHits end
    `);
    await host.click(2, host.session, pathOf(collector.lastOpen('Activity17MiniGame2MainWindow').tree, 'Main', 'StartBtn').id);
    await present({ kind: 'start-stress' });
    await finishIntro(collector, host);
    const states: RuleState[] = [];
    const counts: number[] = [];
    for (let i = 0; i < 13; i += 1) {
      await present({ kind: 'tick', ms: 1000 });
      states.push(collector.events().filter(event => event.name === 'world').at(-1)!.state);
      counts.push(Number(await engine.doString('return #MiniGameBattleScene.aliveMonsterList')));
      expect(collector.byType('error')).toEqual([]);
      expect(collector.byType('open').some(message => message.window === 'MiniGameSkillChoiceWindow')).toBe(false);
      collector.messages.length = 0;
    }
    expect(counts[0]).toBe(100);
    expect(counts.every((count, index) => count <= stressMonsterTarget(states[index]!.fixedFrame)), String(counts)).toBe(true);
    expect(counts.slice(4, 7).every(count => count >= 190), String(counts)).toBe(true);
    expect(counts.slice(8).every(count => count >= 200), String(counts)).toBe(true);
    expect(counts.slice(8).filter(count => count >= 285).length, String(counts)).toBeGreaterThanOrEqual(3);
    const peak = states[8]!;
    expect(peak.units.filter(unit => unit.camp === 2 && unit.model && Math.abs(unit.x) < 600 && Math.abs(unit.y) < 350).length)
      .toBeGreaterThanOrEqual(280);
    const earlyMaxUid = Math.max(...peak.units.map(unit => unit.uid));
    const last = states.at(-1)!;
    expect(last.killEnemyCount).toBeGreaterThan(peak.killEnemyCount);
    expect(last.units.some(unit => unit.camp === 2 && unit.uid > earlyMaxUid)).toBe(true);
    expect(await engine.doString('return __TestStressEnemyHits()')).toBeGreaterThan(0);
    expect(states.some(state => (state.bullets?.length ?? 0) > 0)).toBe(true);
    expect(states.some(state => (state.effects?.length ?? 0) > 0)).toBe(true);
    const paths = Object.keys(JSON.parse(String(await engine.doString('return __TestStressModels()'))));
    const skills = effectRoles.flatMap(({ normal, passive, talent }) => [normal, passive, talent]);
    expect(skills.filter(skill => !paths.some(path => path.endsWith(`minigame022_${skill}.prefab`)))).toEqual([]);
    expect(states.some(state => (state.selfHp ?? 0) < (state.selfMaxHp ?? 0))).toBe(true);
    expect(last.selfHp).toBeGreaterThan(0);
    expect(last.curLevel).toBe(0);
    expect(last.fixedFrame).toBe(780);
    await present({ kind: 'finish-stress' });
    await present({ kind: 'finish-stress' });
    expect(collector.events().filter(event => event.name === 'battle-close')).toHaveLength(1);
    expect(collector.events().filter(event => event.name === 'settlement' || event.name === 'clear-earned')).toEqual([]);
    expect(collector.byType('close').map(message => message.window)).toContain('MiniGameBattleUIWindow');
    expect(collector.byType('close').map(message => message.window)).not.toContain('Activity17MiniGameChoice2Window');
  } finally {
    await host.dispose();
  }
}, 120000);

test('endless classifies a real debug level as practice and distinguishes cancelling, exiting and a natural end', async () => {
  const collector = new Collector();
  const io = nodeIo(), create = io.createLuaEngine;
  let engine!: LuaEngineLike;
  io.createLuaEngine = async (vendor, wasm) => engine = await create(vendor, wasm);
  const host = await enterGameplay(collector, 21, io);
  try {
    const hud = collector.lastOpen('MiniGameBattleUIWindow');
    const hudExit = pathOf(hud.tree, 'Main', 'Top', 'ReturnBtn');
    const clickExit = () => host.click(20, host.session, hudExit.id);
    const settlement = () => collector.events().filter(event => event.name === 'settlement');
    await clickExit();
    await host.present(21, host.session, {kind: 'debug-level'});
    const firstPrompt = collector.lastOpen('MiniGameBattleExitWindow');
    await host.click(22, host.session, pathOf(firstPrompt.tree, 'Main', 'CancelBtn').id);
    expect(settlement()).toEqual([]);
    await clickExit();
    const secondPrompt = collector.lastOpen('MiniGameBattleExitWindow');
    await host.click(23, host.session, pathOf(secondPrompt.tree, 'Main', 'ExitBtn').id);
    expect(settlement()).toMatchObject([{ stageId: 78000021, endless: {source: 'natural', endedBy: 'exit'}, wave: 1 }]);

    await host.click(24, host.session, pathOf(collector.lastOpen('MiniGameBattleEndWindow').tree, 'Main', 'EndBtn').id);
    const list = pathOf(collector.lastOpen('Activity17MiniGameChoice2Window').tree, 'Main', 'TipsList');
    await host.click(25, host.session, child(collector.lastListItems(list.id)[0]!, 'SpecialBtn').id);
    await finishIntro(collector, host);
    await host.present(26, host.session, {kind: 'debug-level'});
    expect(collector.events()).toContainEqual({ name: 'warn-tips', text: '已升一级' });
    await engine.doString('MiniGameBattleData.killEnemyCount=45; MiniGameBattleScene.curMonsterWave=4; MiniGameBattleControl.Continue(); MiniGameBattleScene.isBattleLoss=true');
    await host.present(27, host.session, {kind: 'tick', ms: 34});
    expect(settlement()).toMatchObject([
      { endless: {source: 'natural', endedBy: 'exit'} },
      { stageId: 78000021, endless: {source: 'practice', endedBy: 'natural'}, kills: 45, wave: 4 },
    ]);
  } finally {
    await host.dispose();
  }
}, 120000);

test('the original audio bridge supplies the fixed rule frame and emitting model', async () => {
  const collector = new Collector();
  const io = nodeIo(), create = io.createLuaEngine;
  let engine!: LuaEngineLike;
  io.createLuaEngine = async (vendor, wasm) => engine = await create(vendor, wasm);
  const host = await enterGameplay(collector, 1, io);
  try {
    await host.present(8, host.session, {kind: 'tick', ms: 34});
    const fixedFrame = collector.events().filter(event => event.name === 'world').at(-1)?.state.fixedFrame;
    await engine.doString(`
      local model = {instance=729}
      MiniGameBattleActionDisplay.PlaySound(70940032, model)
    `);
    expect(collector.events().filter(event => event.name === 'audio-play' && event.kind === 'sfx').at(-1))
      .toMatchObject({ frame: fixedFrame, emitter: 729 });
  } finally {
    await host.dispose();
  }
}, 30000);

test('battle effect snapshots follow the parent and fixed clock and release completed effects', async () => {
  const collector = new Collector();
  const io = nodeIo();
  const { createLuaEngine, loadBytes } = io;
  const path = 'effects/test.one-shot.prefab';
  io.loadBytes = async (file) => {
    const bytes = await loadBytes(file);
    if (file !== 'assets/effects/manifest.json') return bytes;
    const manifest = JSON.parse(new TextDecoder().decode(bytes));
    manifest.lifetimes = { ...manifest.lifetimes, [path]: { seconds: 0.2, loop: false } };
    return new TextEncoder().encode(JSON.stringify(manifest));
  };
  let lua!: LuaEngineLike;
  io.createLuaEngine = async (vendor, wasm) => (lua = await createLuaEngine(vendor, wasm));
  const host = await enterGameplay(collector, 1, io);
  const tick = async (ms: number) => {
    await host.present(100, host.session, { kind: 'tick', ms });
    return collector.events().filter((event) => event.name === 'world').at(-1)!.state;
  };
  try {
    await lua.doString(`
      local scene = MiniGameBattleScene
      local card
      for _, unit in ipairs(scene.allUnit) do
        if unit.id == MINI_GAME_SPECIAL_CARD.DINA then card = unit; break end
      end
      __TestParent = card.model
      __TestAttached = card:CreateEffect('effects/test.attached.prefab', 2)
      __TestFree = MiniGameBattleActionDisplay.PlayEffect('${path}', {x=150,y=75,z=0}, 1.75)
      SortingHelper.SetOrderInLayer(__TestFree, 22)
      __TestFinished = false
      local destroy = __TestFree.onComplete
      EffectUtil.SetAutoDestroyCallback(__TestFree, function() __TestFinished = true; destroy() end)
    `);
    const initial = await tick(0);
    expect(initial.effects?.filter((effect) => effect.path.startsWith('effects/test.'))).toHaveLength(2);
    const detached = initial.effects!.find((effect) => effect.path === path)!;
    expect(detached).toMatchObject({ scale: {x: 1.75, y: 1.75, z: 1}, order: 22, age: 0 });
    const parent = initial.units.find((unit) => unit.cardId === 78000102)!.model!;
    const attached = initial.effects!.find((effect) => effect.path === 'effects/test.attached.prefab')!;
    expect(attached.position).toEqual(parent.position);
    expect(attached.scale.x).toBeCloseTo(parent.scale.x * 2);
    expect(attached.order).toBe(parent.order + 1);

    await lua.doString(`
      MiniGameBattleControl.Pause()
      LuaUtil.SetLocalPos(__TestParent, 3, 4, 0)
      LuaUtil.SetScale(__TestParent, -2, 3, 1)
      __TestParent.transform.right = Vector3(0, 1, 0)
      LuaUtil.SetLocalPos(__TestAttached, 1, 2, 0)
    `);
    const paused = await tick(700);
    expect(paused.effects?.find((effect) => effect.instance === detached.instance)?.age).toBe(0);
    expect(paused.effects?.find((effect) => effect.instance === attached.instance)).toMatchObject({
      position: {x: -3, y: 2, z: 0}, scale: {x: -4, y: 6, z: 1}, right: {x: 0, y: 1, z: 0}, age: 0,
    });

    await lua.doString('MiniGameBattleControl.Continue()');
    expect((await tick(100)).effects?.find((effect) => effect.instance === detached.instance)?.age).toBe(0.1);
    expect((await tick(100)).effects?.some((effect) => effect.instance === detached.instance)).toBe(false);
    expect(await lua.doString('return __TestFinished')).toBe(true);
    await lua.doString('ResourceManager.DestroyGameObject(__TestAttached)');
    expect((await tick(0)).effects?.some((effect) => effect.instance === attached.instance)).toBe(false);
  } finally {
    await host.dispose();
  }
}, 20000);

const effectRoles = [
  { name: '安妮斯', card: 78000101, normal: '10000118_skill1_bullet', passive: '10000118_skill2_bullet', talent: '10000118_skill3' },
  { name: '蒂娜', card: 78000102, normal: '10000134_skill1_bullet', passive: '10000134_skill2_summon', talent: '10000134_skill3_bullet' },
  { name: '尼莉莎', card: 78000103, normal: '10000104_skill1_bullet', passive: '10000104_skill2_bullet', talent: '10000104_skill3_summon' },
  { name: '菲尼斯', card: 78000104, normal: '10000101_skill1_bullet', passive: '10000101_skill2_buff', talent: '10000101_skill3_summon' },
  { name: '列蒂西雅', card: 78000105, normal: '10000198_skill1_bullet', passive: '10000198_skill2', talent: '10000198_skill3_buff' },
] as const;

test.each(effectRoles)('$name sends its three original combat effects into the world', async ({card, normal, passive, talent}) => {
  const collector = new Collector();
  const io = nodeIo();
  const createLuaEngine = io.createLuaEngine;
  let lua!: LuaEngineLike;
  io.createLuaEngine = async (vendor, wasm) => (lua = await createLuaEngine(vendor, wasm));
  const host = await enterGameplay(collector, 18, io);
  const frame = async (script: string, ms = 0) => {
    await lua.doString(script);
    await host.present(100, host.session, { kind: 'tick', ms });
    expect(collector.byType('error')).toEqual([]);
    return collector.events().filter((event) => event.name === 'world').at(-1)!.state;
  };
  type World = Awaited<ReturnType<typeof frame>>;
  const models = (state: World, suffix: string) => [
    ...(state.bullets ?? []), ...(state.effects ?? []), ...state.units.flatMap((unit) => unit.model ? [unit.model] : []),
  ].filter((model) => model.path.endsWith(`minigame022_${suffix}.prefab`));
  try {
    const spawn = await frame(`
    local scene=MiniGameBattleScene
    for _,card in ipairs(scene.cardList) do
      if card.id == ${card} then __TestCard=card; break end
    end
    local function spawn(id,x,y)
      local monster=MiniGameBattleSceneMgr.AddUnit({id=id, position={x=x,y=y,z=0},
        camp=BATTLE_CAMP_FLAG.RIGHT, state=BATTLE_STATE_ENUM.START})
      table.insert(scene.aliveMonsterList,monster)
      return monster
    end
    __TestTarget=spawn(78000201,100,0)
    spawn(78000201,180,50)
    spawn(78000201,270,-50)
    assert(__TestTarget.childModel)
    local twinkle=SkeletonAnimationUtil.TwinkleColor
    SkeletonAnimationUtil.TwinkleColor=function(model,value)
      if model==__TestTarget.childModel then __TestHurtTwinkle=value end
      return twinkle(model,value)
    end
    MiniGameBattleMgr.GetRandom=function() return 1 end
    function __TestFire()
      __TestCard.curSkillFrame=__TestCard.curSkillHurtPointFrame-1
      MiniGameBattleAction.DealAttack(__TestCard)
    end
    function __TestImpact()
      while #scene.allBullet>0 do scene.allBullet[1]:Destroy() end
      __TestFire()
      local shot=scene.allBullet[1]
      local target=__TestTarget.position
      shot.position={x=target.x-shot.speedV3.x,y=target.y-shot.speedV3.y,z=0}
      shot:DealMove()
    end
    function __TestTalent()
      MiniGameBattleAction.DealUnitSkill(__TestCard,__TestCard.talentSkillId)
    end
    `);
    expect(models(spawn, 'monster_appear')).toHaveLength(3);
    const base = await frame('__TestFire()');
    const normalShots = models(base, normal);
    expect(normalShots.length).toBeGreaterThan(0);
    expect(normalShots[0]!.right!.x).toBeGreaterThan(0);
    const passiveState = await frame('__TestCard:SaveSkill(__TestCard.passiveSkillId); __TestImpact()');
    expect(await lua.doString('return __TestHurtTwinkle')).toBe(20);
    const passiveModels = models(passiveState, passive);
    expect(passiveModels.length).toBeGreaterThan(0);
    const talentState = await frame('__TestCard:SaveSkill(__TestCard.talentSkillId); __TestTalent()');
    const talentModels = models(talentState, talent);
    expect(talentModels.length).toBeGreaterThan(0);

    switch (card) {
      case 78000101: {
        expect(models(talentState, '10000118_frost')[0]!.scale.x).toBeCloseTo(-1);
        expect(passiveModels[0]!.scale.x).toBeCloseTo(0.5);
        expect(talentModels[0]!.scale.x).toBeCloseTo(0.4);
        const immobilized = await frame('__TestCard:SaveSkill(78010113); __TestImpact()');
        expect(models(immobilized, 'slowmotion_buff')).toHaveLength(1);
        const upgraded = await frame('__TestCard:SaveSkill(78010132); __TestCard:SaveSkill(78010133); __TestTalent()');
        const double = models(upgraded, talent).filter((effect) => effect.scale.x > 0.7);
        expect(double).toHaveLength(2);
        const final = await frame('__TestCard:SaveSkill(78010133); __TestTalent()');
        expect(models(final, talent).filter((effect) => effect.scale.x > 0.7 && !double.some((seen) => seen.instance === effect.instance))).toHaveLength(3);
        break;
      }
      case 78000102: {
        expect(talentModels[0]!.scale.x).toBeCloseTo(0.4);
        const upgraded = await frame('__TestCard:SaveSkill(78010231); __TestCard:SaveSkill(78010233); __TestTalent()');
        const double = models(upgraded, talent).filter((effect) => effect.scale.x > 0.5);
        expect(double).toHaveLength(2);
        const final = await frame('__TestCard:SaveSkill(78010233); __TestTalent()');
        const boulders = models(final, talent).filter((effect) => effect.scale.x > 0.5 && !double.some((seen) => seen.instance === effect.instance));
        expect(boulders).toHaveLength(3);
        const moving = await frame('', 100);
        for (const first of boulders) {
          const second = models(moving, talent).find((effect) => effect.instance === first.instance)!;
          expect(second.position.x).toBeGreaterThan(first.position.x);
          expect(second.position.y).toBe(first.position.y);
          expect(second.scale.x).toBeCloseTo(0.6);
          expect(second.age).toBe(0.1);
        }
        break;
      }
      case 78000103: {
        const summon = talentState.units.find((unit) => unit.cardId === 78000302)!;
        const farthest = talentState.units.filter((unit) => unit.cardId === 78000201)
          .reduce((previous, unit) => unit.x > previous.x ? unit : previous);
        expect(summon.model!.right).toEqual({ x: farthest.x-summon.x, y: farthest.y-summon.y, z: 0 });
        expect(summon.model!.scale.x).toBeGreaterThan(0);
        const second = await frame('__TestCard:SaveSkill(78010333); __TestTalent()');
        const third = await frame('__TestCard:SaveSkill(78010333); __TestTalent()');
        expect(models(second, talent)[0]!.scale.x).toBeCloseTo(talentModels[0]!.scale.x);
        expect(models(second, talent)[0]!.scale.y).toBeGreaterThan(talentModels[0]!.scale.y);
        expect(models(third, talent)[0]!.scale.y).toBeGreaterThan(models(second, talent)[0]!.scale.y);
        break;
      }
      case 78000104: {
        expect(passiveModels[0]!.scale.x).toBeCloseTo(-1);
        const larger = await frame('__TestCard:SaveSkill(78010432); __TestTalent()');
        expect(models(larger, talent)[0]!.scale.x).toBeCloseTo(talentModels[0]!.scale.x * 1.6);
        break;
      }
      case 78000105: {
        expect(talentModels).toHaveLength(5);
        const heal = await frame('__TestCard:SaveSkill(78010531)');
        expect(models(heal, '10000198_skill3_heal')).toHaveLength(1);
        const expanded = await frame('__TestCard:SaveSkill(78010522); __TestCard:SaveSkill(78010522); __TestImpact()');
        expect(models(expanded, passive).some((effect) => Math.abs(effect.scale.x - 50/30) < 0.001)).toBe(true);
        break;
      }
    }
  } finally {
    await host.dispose();
  }
}, 20000);

test('the four ranged enemies fire their distinct world projectiles toward the wall', async () => {
  const collector = new Collector();
  const io = nodeIo();
  const createLuaEngine = io.createLuaEngine;
  let lua!: LuaEngineLike;
  io.createLuaEngine = async (vendor, wasm) => (lua = await createLuaEngine(vendor, wasm));
  const host = await enterGameplay(collector, 18, io);
  const frame = async (ms: number) => {
    await host.present(100, host.session, { kind: 'tick', ms });
    return collector.events().filter((event) => event.name === 'world').at(-1)!.state;
  };
  try {
    await lua.doString(`
      local scene=MiniGameBattleScene
      for i,id in ipairs({78000203,78000204,78000206,78000207}) do
        local monster=MiniGameBattleSceneMgr.AddUnit({id=id,position={x=250,y=i*40,z=0},
          camp=BATTLE_CAMP_FLAG.RIGHT,state=BATTLE_STATE_ENUM.START})
        table.insert(scene.aliveMonsterList,monster)
        monster.curSkillFrame=monster.curSkillHurtPointFrame-1
        MiniGameBattleAction.DealAttack(monster)
      end
    `);
    const initial = await frame(0);
    const spawns = initial.effects!.map((effect) => effect.instance);
    expect(spawns).toHaveLength(4);
    const projectiles = initial.bullets!;
    expect(projectiles.map((bullet) => bullet.path.match(/_(\d+)_skill1_bullet/)?.[1]).sort()).toEqual([
      '20010', '20108', '20306', '20411',
    ]);
    const moved = await frame(100);
    for (const bullet of projectiles) {
      expect(bullet.right!.x).toBeLessThan(0);
      const next = moved.bullets!.find((model) => model.instance === bullet.instance)!;
      expect(next.position.x).toBeLessThan(bullet.position.x);
      expect(next.age).toBe(0.1);
    }
    await frame(1000);
    const tail = await frame(700);
    expect(tail.effects!.filter((effect) => spawns.includes(effect.instance))).toHaveLength(4);
    const expired = await frame(100);
    expect(expired.effects!.some((effect) => spawns.includes(effect.instance))).toBe(false);
    expect(collector.byType('error')).toEqual([]);
  } finally {
    await host.dispose();
  }
}, 20000);

test.each(Array.from({length:21},(_,i)=>i+1))('original stage %i opens its own map, roster and first spawn',async(stage)=>{
  const collector=new Collector();
  const host=await enterGameplay(collector,stage);
  try {
    for(let i=0;i<4;i++) await host.present(10+i,host.session,{kind:'tick',ms:1000});
    expect(collector.byType('error')).toEqual([]);
    const latest=collector.events().filter(e=>e.name==='world').at(-1)!.state;
    expect(latest.stageId).toBe(78000000+stage);
    expect(latest.background?.path).toMatch(/map[123]\.prefab$/);
    expect(latest.fixedFrame).toBe(120);
    expect(latest.units.some(u=>u.cardId>=78000200)).toBe(true);
  } finally {await host.dispose();}
},20000);

// Extended rule matrix, opt in with STARFALL_FULL_MATRIX=1. The limit belongs to this test.
test.runIf(process.env['STARFALL_FULL_MATRIX']==='1').each(Array.from({length:21},(_,i)=>i+1))(
  'extended matrix stage %i reaches a natural result or the endless observation horizon',async(stage)=>{
  const collector=new Collector();
  const host=await enterGameplay(collector,stage);
  const session=host.session;
  let choices=0,frame=0,kills=0,wave=0;
  try {
    const hud = collector.lastOpen('MiniGameBattleUIWindow');
    await host.click(9,session,pathOf(hud.tree,'Main','Top','SpeedBtn').id);
    for(let turn=0; turn<900; turn++) {
      collector.messages.length=0;
      await host.present(10+turn,session,{kind:'tick',ms:1000});
      expect(collector.byType('error')).toEqual([]);
      const state=collector.events().find(e=>e.name==='world')?.state;
      if(state) {frame=state.fixedFrame;kills=state.killEnemyCount;wave=state.curMonsterWave;}
      const opens=collector.byType('open');
      const close=opens.find(w=>w.window==='MiniGameBattleEndWindow');
      if(close) {
        frame=collector.events().find(e=>e.name==='settlement')!.frame;
        const main=child(close.tree,'Main');
        const outcome=collector.setOps(child(main,'TitleTxt').id).at(-1)?.value;
        wave=Number(collector.setOps(pathOf(main,'Info1','NumberTxt').id).at(-1)?.value);
        kills=Number(collector.setOps(pathOf(main,'Info2','NumberTxt').id).at(-1)?.value);
        await host.click(3000,session,child(main,'EndBtn').id);
        expect(collector.byType('error')).toEqual([]);
        expect(collector.events().some(e=>e.name==='clear-earned')).toBe(outcome==='胜利' && stage!==21);
        expect({stage,frame,wave,kills,choices,outcome}).toEqual(stageOracle.results[stage-1]);
        return;
      }
      const choice=opens.find(w=>w.window==='MiniGameSkillChoiceWindow');
      if(choice){
        const list=pathOf(choice.tree,'Main','TipsList');
        const cards=collector.ops().filter(op=>op.op==='list-add' && op.id===list.id);
        const pick=cards[0];
        expect(pick?.op).toBe('list-add');
        await host.present(2001,session,{kind:'tick',ms:701});
        if(pick?.op==='list-add') await host.click(2002,session,pick.item.id);
        await host.click(2003,session,pathOf(choice.tree,'Main','Time','SureBtn').id);
        expect(collector.byType('error')).toEqual([]);
        choices++;
      }
      if(stage===21 && frame>=15000) {
        expect(wave).toBeGreaterThan(1);
        expect({stage,frame,wave,kills,choices,outcome:'endless-observation'}).toEqual(stageOracle.results[stage-1]);
        return;
      }
    }
    throw new Error('test observation horizon without outcome at frame '+frame);
  }finally{await host.dispose();}
},180000);

test('one VM reaches the original deterministic settlement via all eleven choice windows',async()=>{
  const collector=new Collector();
  const io=nodeIo(),create=io.createLuaEngine;
  io.createLuaEngine=async(v,w)=>{
    const lua=await create(v,w);
    const run=lua.doString.bind(lua);
    lua.doString=async source=>{
      await run(source);
      if(source.includes('function __WebBattleTick(milliseconds)')) await run(`
        local init=MiniGameBattleMgr.InitBattle
        MiniGameBattleMgr.InitBattle=function(args)
          local random, seed=math.random,math.randomseed
          local draws=0
          math.randomseed=function() return seed(70441022,78000001) end
          math.random=function(a,b)
            if draws<50 then assert(a==1 and b==10000);draws=draws+1;return 5000 end
            return random(a,b)
          end
          init(args)
          math.random,math.randomseed=random,seed
        end`);
    };
    return lua;
  };
  const host=await enterGameplay(collector,1,io);
  const session=host.session;
  try {
    const chooser = child(collector.lastOpen('Activity17MiniGameChoice2Window').tree, 'Main');
    const map = collector.lastListItems(child(chooser, 'TipsList').id)[0]!;
    const picks=[0,0,0,1,0,1,1,1,1,1,1], frames:number[]=[];
    let frame=0;
    let result: UiOpenMessage | undefined;
    for(let i=0;i<250 && !result;i++) {
      collector.messages.length=0;
      await host.present(100+i,session,{kind:'tick',ms:1000});
      expect(collector.byType('error')).toEqual([]);
      const open=collector.byType('open');
      const state=collector.events().find(e=>e.name==='world')?.state;
      if(state) frame=state.fixedFrame;
      result=open.find(w=>w.window==='MiniGameBattleEndWindow');
      const choice=open.find(w=>w.window==='MiniGameSkillChoiceWindow');
      if(choice){
        const list=pathOf(choice.tree,'Main','TipsList');
        const cards=collector.ops().filter(op=>op.op==='list-add' && op.id===list.id);
        const pick=cards[picks[frames.length]!];
        expect(pick?.op).toBe('list-add');
        frames.push(frame);
        await host.present(501,session,{kind:'tick',ms:701});
        if(pick?.op==='list-add') await host.click(502,session,pick.item.id);
        await host.click(503,session,pathOf(choice.tree,'Main','Time','SureBtn').id);
        expect(collector.byType('error')).toEqual([]);
      }
    }
    expect(frames).toEqual([344,654,1052,1660,1842,2022,2308,2645,3042,3423,3822]);
    expect(result).toBeDefined();
    expect(collector.events()).toContainEqual({name:'settlement',stageId:78000001,frame:4181,
      win:true,loss:false,wave:2,kills:205});
    const main=child(result!.tree,'Main');
    expect(collector.setOps(pathOf(main,'Info1','NumberTxt').id).at(-1)?.value).toBe('2');
    expect(collector.setOps(pathOf(main,'Info2','NumberTxt').id).at(-1)?.value).toBe('205');
    expect(collector.events().filter((event) => event.name === 'clear-earned')).toEqual([{name:'clear-earned',stageId:78000001}]);
    await host.click(504,session,child(main,'EndBtn').id);
    expect(collector.events().filter((event) => event.name === 'clear-earned')).toHaveLength(1);
    expect(collector.controllerOps(child(map, 'Tips1Btn').id, 'c2').at(-1)?.index).toBe(1);
    expect(collector.controllerOps(child(map, 'Tips2Btn').id, 'lock').at(-1)?.index).toBe(0);
    await host.click(505,session,child(map,'Tips2Btn').id);
    expect(collector.events()).toContainEqual({name:'start-battle',stageId:78000002});
    expect(collector.byType('error')).toEqual([]);
  }finally{await host.dispose();}
},120000);

describe('settled local progress in the original Lua windows', () => {
  test('retains the original day boundary for stage three when stage two was already passed', async () => {
    const collector = new Collector();
    const host = await makeHost(collector, { clearedStageIds: [78000001, 78000002], serverNowStamp: TEST_ACTIVITY_START });
    try {
      const start = pathOf(collector.lastOpen('Activity17MiniGame2MainWindow').tree, 'Main', 'StartBtn');
      await host.click(2, host.session, start.id);
      const list = pathOf(collector.lastOpen('Activity17MiniGameChoice2Window').tree, 'Main', 'TipsList');
      const third = child(collector.lastListItems(list.id)[0]!, 'Tips3Btn');
      expect(collector.controllerOps(third.id, 'lock').at(-1)?.index).toBe(1);
      await host.click(3, host.session, third.id);
      expect(collector.events()).toContainEqual({ name: 'warn-tips', text: '1天后解锁' });
      expect(collector.events().filter(event => event.name === 'start-battle')).toEqual([]);
    } finally {
      await host.dispose();
    }
  });

  test('all-unlocked opens the original stages and roster while showing only real clears', async () => {
    const collector = new Collector();
    const host = await makeHost(collector, { allUnlocked: true, clearedStageIds: [78000001, 78000013], serverNowStamp: TEST_ACTIVITY_START });
    try {
      const main = child(collector.lastOpen('Activity17MiniGame2MainWindow').tree, 'Main');
      expect(collector.setOps(pathOf(main, 'Top', 'Integral', 'NumberTxt').id).at(-1)?.value).toBe('1');
      await host.click(2, host.session, child(main, 'StartBtn').id);
      const chooser = child(collector.lastOpen('Activity17MiniGameChoice2Window').tree, 'Main');
      const map = collector.lastListItems(child(chooser, 'TipsList').id)[0]!;
      for (const index of [1, 2, 13, 20, 21]) {
        const button = child(map, index === 21 ? 'SpecialBtn' : 'Tips' + index + 'Btn');
        expect(collector.controllerOps(button.id, 'lock').at(-1)?.index).toBe(0);
        if (index !== 21) expect(collector.controllerOps(button.id, 'c2').at(-1)?.index).toBe([1, 13].includes(index) ? 1 : 0);
        await host.click(3 + index, host.session, button.id);
        expect(collector.events()).toContainEqual({ name: 'start-battle', stageId: 78000000 + index });
      }
      const heads = collector.lastListItems(pathOf(chooser, 'CardRegion', 'HeadList').id);
      expect(heads).toHaveLength(5);
      for (const head of heads) expect(collector.controllerOps(head.id, 'lock').at(-1)?.index).toBe(0);
    } finally {
      await host.dispose();
    }
  });

  test.each([
    { clearedStageIds: [78000002], highScore: '0', entry: 'Tips1Btn', expectedStage: 78000001 },
    { clearedStageIds: [78000001, 78000003], highScore: '1', entry: 'Tips2Btn', expectedStage: 78000002 },
    {
      clearedStageIds: Array.from({ length: 21 }, (_, index) => 78000001 + index),
      highScore: '20',
      entry: 'SpecialBtn',
      expectedStage: 78000021,
    },
  ])('opens $entry at a high score of $highScore', async ({ clearedStageIds, highScore, entry, expectedStage }) => {
    const collector = new Collector();
    // Pass a named input so this regression can exercise the old host, which ignored saved clears.
    const initOptions = { activityStartStamp: TEST_ACTIVITY_START, clearedStageIds };
    const host = await makeHost(collector, initOptions);
    try {
      const main = child(collector.lastOpen('Activity17MiniGame2MainWindow').tree, 'Main');
      const score = pathOf(main, 'Top', 'Integral', 'NumberTxt');
      expect(collector.setOps(score.id).at(-1)?.value).toBe(highScore);

      await host.click(2, host.session, child(main, 'StartBtn').id);
      const chooser = child(collector.lastOpen('Activity17MiniGameChoice2Window').tree, 'Main');
      const map = collector.lastListItems(child(chooser, 'TipsList').id)[0]!;
      if (highScore === '1') {
        const first = child(map, 'Tips1Btn');
        expect(collector.controllerOps(first.id, 'c2').at(-1)?.index).toBe(1);
        await host.click(3, host.session, first.id);
        expect(collector.events()).toContainEqual({ name: 'warn-tips', text: '已通关' });

        const third = child(map, 'Tips3Btn');
        expect(collector.controllerOps(third.id, 'lock').at(-1)?.index).toBe(1);
        await host.click(4, host.session, third.id);
        expect(collector.events()).toContainEqual({ name: 'warn-tips', text: '前置关卡未通过' });
        expect(collector.events()).not.toContainEqual(expect.objectContaining({ name: 'start-battle' }));
      }

      const next = child(map, entry);
      expect(collector.controllerOps(next.id, 'lock').at(-1)?.index).toBe(0);
      await host.click(5, host.session, next.id);
      expect(collector.events()).toContainEqual({ name: 'start-battle', stageId: expectedStage });
    } finally {
      await host.dispose(999);
    }
  }, 180000);
});

describe('original Lua window host (real Lua engine + original FGUI data)', () => {
  const collector = new Collector();
  let host: OriginalUiHost;
  let session: string;

  beforeAll(async () => {
    host = await makeHost(collector);
    const ready = collector.byType('ready')[0];
    if (!ready) throw new Error('missing ready message');
    session = ready.session;
  }, 180000);

  afterAll(async () => {
    await host.dispose(999);
  });

  test('init executes the original main window OnInit against the real FGUI tree', () => {
    const ready = collector.byType('ready')[0]!;
    expect(ready.protocol).toBe(UI_PROTOCOL);
    expect(ready.entryPoint).toBe('Activity17MiniGame2MainWindow');
    for (const name of [
      'Activity17MiniGame2MainWindow',
      'Activity17MiniGameChoice2Window',
      'Activity17MiniGameChoice2_InfoSkillWindow',
      'MiniGameBattleUIWindow',
    ]) {
      expect(ready.windows).toContain(name);
    }
    for (const capability of ['red-dot', 'task-system', 'daily-reward', 'battle', 'item-icon', 'account-save']) {
      expect(ready.excludedCapabilities).toContain(capability);
    }

    const open = collector.lastOpen('Activity17MiniGame2MainWindow');
    expect(open.tree.name).toBe('MiniGame2Window');
    const main = child(open.tree, 'Main');
    const startBtn = child(main, 'StartBtn');
    expect(startBtn.objectType).toBe('Button');
    expect(startBtn.refName).toBe('MiniMain2_StartBtn');

    // 原 InitBtn 通过 onClick:Add 注册（host 回报 click-handlers 操作）
    expect(collector.clickCount(startBtn.id)).toBe(1);
    expect(collector.clickCount(child(main, 'ReturnBtn').id)).toBe(1);
    expect(collector.clickCount(child(main, 'Botton').children.find((c) => c.name === 'TaskBtn')!.id)).toBe(1);

    // 原 RefreshPanelInfo 设置的真实文本（T 来自原 BaseWord_cn）
    const startWord = child(startBtn, 'WordTxt');
    expect(collector.setOps(startWord.id).map((op) => op.value)).toContain('前往'); // T(11918)
    const integral = pathOf(main, 'Top', 'Integral');
    expect(collector.setOps(child(integral, 'WordTxt').id).map((op) => op.value)).toContain('最高关卡数'); // T(1981)
    expect(collector.setOps(child(integral, 'NumberTxt').id).map((op) => op.value)).toContain('0'); // miniHighScore=0
    const todayTask = pathOf(main, 'Botton', 'TodayTask');
    expect(collector.setOps(child(todayTask, 'WordTxt').id).map((op) => op.value)).toContain('前往参与1次  0/1'); // T(1982,0)
    expect(collector.controllerOps(todayTask.id, 'c1').map((op) => op.index)).toContain(0);

    // UIMgr:GetItemUrl 返回真实 FGUI 包项 url
    const bgLoader = pathOf(main, 'BackGround', 'BackGroundLoader');
    expect(collector.setOps(bgLoader.id).map((op) => op.value)).toContain('ui://aonql508q3oheq');

    // 红点按批准范围显式排除（不静默伪造）
    const redDots = collector.events().filter((event) => event.name === 'unsupported' && event.capability === 'red-dot');
    expect(redDots.length).toBeGreaterThanOrEqual(2);
  });

  test('clicking the original start button runs the original choice window OnInit', async () => {
    const main = child(collector.lastOpen('Activity17MiniGame2MainWindow').tree, 'Main');
    const startBtn = child(main, 'StartBtn');
    await host.click(2, session, startBtn.id);

    const open = collector.lastOpen('Activity17MiniGameChoice2Window');
    expect(open.tree.name).toBe('MiniGameChoice2Window');
    const choiceMain = child(open.tree, 'Main');

    // TipsList 生成 1 个地图项，含 21 个关卡入口（Tips1..Tips20 + SpecialBtn）
    const tipsList = child(choiceMain, 'TipsList');
    expect(tipsList.list?.defaultItem).toBe('ui://aonql508q3ohh5');
    const mapItems = collector.lastListItems(tipsList.id);
    expect(mapItems).toHaveLength(1);
    const map = mapItems[0]!;
    const stageButtons: UiTreeNode[] = [];
    for (let index = 1; index <= 20; index += 1) stageButtons.push(child(map, `Tips${index}Btn`));
    stageButtons.push(child(map, 'SpecialBtn'));
    expect(stageButtons).toHaveLength(21);

    // 关卡 1：pre=0 且时间已到 → 解锁；其余关 pre 未满足 → 锁定（全部来自原逻辑）
    expect(collector.controllerOps(stageButtons[0]!.id, 'lock').map((op) => op.index)).toContain(0);
    for (const button of stageButtons.slice(1)) {
      expect(collector.controllerOps(button.id, 'lock').map((op) => op.index)).toContain(1);
    }
    // 原 NumberTxt 文本 T(11917, n) = 第n关
    const numberTxt1 = child(stageButtons[0]!, 'NumberTxt');
    expect(collector.setOps(numberTxt1.id).map((op) => op.value)).toContain('第1关');
    const numberTxt20 = child(stageButtons[19]!, 'NumberTxt');
    expect(collector.setOps(numberTxt20.id).map((op) => op.value)).toContain('第20关');
    // 原 scrollPane:SetPosX(-190 * (78000001 % 100 - 1)) = 0
    const scrollOps = collector.ops().filter((op) => op.op === 'scroll' && op.id === tipsList.id);
    expect(scrollOps.map((op) => (op.op === 'scroll' ? op.x : null))).toContain(0);

    // HeadList 生成 5 个头像；cardList={78000110,78000101,78000102} → 锁 [0,0,1,1,1]
    const headList = pathOf(choiceMain, 'CardRegion', 'HeadList');
    const heads = collector.lastListItems(headList.id);
    expect(heads).toHaveLength(5);
    const expectedLocks = [0, 0, 1, 1, 1];
    heads.forEach((head, index) => {
      expect(collector.controllerOps(head.id, 'lock').map((op) => op.index)).toContain(expectedLocks[index]);
    });
    // 头像 url 来自 UIUtil.GetResUrl(cardConfig.head_icon_ui) 的真实包项
    const picLoader = pathOf(heads[0]!, 'Bg', 'PicLoader');
    expect(collector.setOps(picLoader.id).map((op) => op.value)).toContain('ui://aonql508spxeid');
  });

  test('clicking a locked stage warns through the original branch and never starts a battle', async () => {
    const map = collector.lastListItems(child(child(collector.lastOpen('Activity17MiniGameChoice2Window').tree, 'Main'), 'TipsList').id)[0]!;
    const stage2 = child(map, 'Tips2Btn');
    const battlesBefore = collector.events().filter((event) => event.name === 'start-battle').length;
    await host.click(3, session, stage2.id);
    const events = collector.events();
    const warns = events.filter((event) => event.name === 'warn-tips');
    expect(warns.map((event) => (event.name === 'warn-tips' ? event.text : ''))).toContain('前置关卡未通过'); // T(11926)
    expect(events.filter((event) => event.name === 'start-battle')).toHaveLength(battlesBefore);
  });

  test('clicking stage one crosses the original InitBattle boundary as a start-battle event', async () => {
    const map = collector.lastListItems(child(child(collector.lastOpen('Activity17MiniGameChoice2Window').tree, 'Main'), 'TipsList').id)[0]!;
    const stage1 = child(map, 'Tips1Btn');
    await host.click(4, session, stage1.id);
    const events = collector.events();
    expect(events).toContainEqual({ name: 'module-group', group: 'MiniGameBattle' });
    expect(events).toContainEqual({ name: 'start-battle', stageId: 78000001 });
  });

  test('head click reaches the original info window and fails loudly on the missing skill table', async () => {
    const headListId = pathOf(
      child(collector.lastOpen('Activity17MiniGameChoice2Window').tree, 'Main'),
      'CardRegion',
      'HeadList',
    ).id;
    const heads = collector.lastListItems(headListId);
    await host.click(5, session, heads[0]!.id);
    const failures = collector
      .byType('error')
      .filter((message) => message.requestId === undefined && /BaseShootSkill/.test(message.message));
    expect(failures.length).toBeGreaterThanOrEqual(1);
    // 半开的 InfoSkill 窗口被显式关闭，不留残骸
    expect(collector.byType('close').map((message) => message.window)).toContain(
      'Activity17MiniGameChoice2_InfoSkillWindow',
    );
    // 选择状态仍按原逻辑更新（UpdateCardHead 重渲染后 c1 选中第 1 个头像）
    const headsAfter = collector.lastListItems(headListId);
    expect(collector.controllerOps(headsAfter[0]!.id, 'c1').map((op) => op.index)).toContain(1);
  });

  test('task window is explicitly unsupported instead of silently faked', async () => {
    const main = child(collector.lastOpen('Activity17MiniGame2MainWindow').tree, 'Main');
    const taskBtn = child(child(main, 'Botton'), 'TaskBtn');
    await host.click(6, session, taskBtn.id);
    const failures = collector
      .byType('error')
      .filter((message) => message.requestId === undefined && /Activity17MiniTask2Window/.test(message.message));
    expect(failures.length).toBeGreaterThanOrEqual(1);
  });

  test('clicking an unknown component rejects the request', async () => {
    await expect(host.click(7, session, 999999)).rejects.toThrow(/unknown-component/);
  });

  test('closing the main window invalidates its components and callbacks', async () => {
    const main = child(collector.lastOpen('Activity17MiniGame2MainWindow').tree, 'Main');
    const returnBtn = child(main, 'ReturnBtn');
    const startBtn = child(main, 'StartBtn');
    await host.click(8, session, returnBtn.id);
    expect(collector.byType('close').map((message) => message.window)).toContain('Activity17MiniGame2MainWindow');
    await expect(host.click(9, session, startBtn.id)).rejects.toThrow(/unknown-component/);
  });

  test('re-init starts a clean session and drops stale-session clicks', { timeout: 180000 }, async () => {
    const second = new Collector();
    const hostB = await makeHost(second);
    const readyB = second.byType('ready')[0]!;
    expect(readyB.session).not.toBe(session);
    const startBtn = child(child(second.lastOpen('Activity17MiniGame2MainWindow').tree, 'Main'), 'StartBtn');
    await expect(hostB.click(10, session, startBtn.id)).rejects.toThrow(/stale-session/);
    await hostB.click(11, readyB.session, startBtn.id);
    expect(second.lastOpen('Activity17MiniGameChoice2Window').tree.name).toBe('MiniGameChoice2Window');
    await hostB.dispose(12);
    await expect(hostB.click(13, readyB.session, startBtn.id)).rejects.toThrow(/disposed/);
    const countAfterDispose = second.messages.length;
    await expect(hostB.click(14, readyB.session, startBtn.id)).rejects.toThrow();
    expect(second.messages.length).toBe(countAfterDispose);
  });

  test(
    'time-locked stages show the original countdown branch (and the original nil-stage edge)',
    { timeout: 180000 },
    async () => {
    // 显式测试时间：活动 3 天后才开始 → 第 1 关 pre 满足但时间未到
    const timeCollector = new Collector();
    const hostC = await makeHost(timeCollector, { activityStartStamp: TEST_SERVER_NOW + 3 * 86400 });
    const readyC = timeCollector.byType('ready')[0]!;
    const main = child(timeCollector.lastOpen('Activity17MiniGame2MainWindow').tree, 'Main');
    await hostC.click(20, readyC.session, child(main, 'StartBtn').id);
    const map = timeCollector.lastListItems(
      child(child(timeCollector.lastOpen('Activity17MiniGameChoice2Window').tree, 'Main'), 'TipsList').id,
    )[0]!;
    const stage1 = child(map, 'Tips1Btn');
    expect(timeCollector.controllerOps(stage1.id, 'lock').map((op) => op.index)).toContain(1);
    expect(timeCollector.controllerOps(stage1.id, 'c1').map((op) => op.index)).toContain(1);
    const timeWord = child(child(stage1, 'Time'), 'WordTxt');
    const timeTexts = timeCollector.setOps(timeWord.id).map((op) => op.value);
    expect(timeTexts.some((value) => typeof value === 'string' && /天后解锁$/.test(value))).toBe(true); // T(11925)
    // 原 GetCurUnlockStage 在首关时间未到时取 stageTable[0] → 原逻辑自身的 nil 边界，显式上报并关闭窗口
    expect(
      timeCollector.byType('error').some((message) => message.requestId === undefined && /nil/.test(message.message)),
    ).toBe(true);
    expect(timeCollector.events().filter((event) => event.name === 'start-battle')).toHaveLength(0);
    await hostC.dispose(21);
    },
  );

  test('missing platform or activity time is an explicit error, never a fabricated default', async () => {
    type HostOptions = Parameters<typeof createOriginalUiHost>[0];
    const badCollector = new Collector();
    const base = {
      postMessage: badCollector.post,
      runtimeBase: 'https://ui-host.test/',
      io: nodeIo(),
    };
    const noServer = createOriginalUiHost({ ...base, activityStartStamp: TEST_ACTIVITY_START } as unknown as HostOptions);
    await expect(noServer.init(1)).rejects.toThrow(/serverNowStamp/);
    const noActivity = createOriginalUiHost({ ...base, serverNowStamp: TEST_SERVER_NOW } as unknown as HostOptions);
    await expect(noActivity.init(1)).rejects.toThrow(/activityStartStamp/);
  });
});
