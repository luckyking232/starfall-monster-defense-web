import { beforeEach, describe, expect, test } from 'vitest';
import { OriginalUiClient } from '../../src/ui/client';
import { ProgressStore } from '../../src/platform/progress';
import { MemoryStorage } from '../support/memory-storage';
import { UI_PROTOCOL, type UiHostMessage, type UiTreeNode } from '../../runtime/ui/protocol';

const SESSION = 'session-1';

function tree(): UiTreeNode {
  return {
    id: 1,
    name: 'MiniGame2Window',
    type: 'Component',
    objectType: 'Component',
    packageId: 'aonql508',
    componentId: 'q3oh4p',
    x: 0,
    y: 0,
    width: 1334,
    height: 750,
    visible: true,
    touchable: true,
    controllers: {},
    children: [],
    clickHandlerCount: 0,
  };
}

class FakeWorker {
  static instances: FakeWorker[] = [];
  posted: Record<string, unknown>[] = [];
  terminated = false;
  private readonly listeners = new Map<string, ((event: never) => void)[]>();

  constructor(
    readonly url: string | URL,
    readonly options?: WorkerOptions,
  ) {
    FakeWorker.instances.push(this);
  }

  postMessage(message: Record<string, unknown>): void {
    this.posted.push(message);
    const requestId = message['requestId'] as number;
    const type = message['type'] as string;
    if (type === 'init') {
      this.emit({
        protocol: UI_PROTOCOL,
        session: SESSION,
        type: 'ready',
        requestId,
        entryPoint: 'Activity17MiniGame2MainWindow',
        windows: ['Activity17MiniGame2MainWindow'],
        excludedCapabilities: [],
      });
      this.emit({ protocol: UI_PROTOCOL, session: SESSION, type: 'open', window: 'Activity17MiniGame2MainWindow', rootId: 1, tree: tree() });
      this.emit({ protocol: UI_PROTOCOL, session: SESSION, type: 'settled', requestId });
    } else if (type === 'click' && message['componentId'] === 42) {
      this.emit({ protocol: UI_PROTOCOL, session: SESSION, type: 'ops', ops: [{ op: 'set', id: 9, key: 'text', value: 'x' }] });
      this.emit({ protocol: UI_PROTOCOL, session: SESSION, type: 'settled', requestId });
    } else if (type === 'dispose') {
      this.emit({ protocol: UI_PROTOCOL, session: SESSION, type: 'disposed', requestId });
    } else if (type === 'presentation' && ['start-stress', 'finish-stress'].includes(String((message['signal'] as { kind?: string })?.kind))) {
      this.emit({ protocol: UI_PROTOCOL, session: SESSION, type: 'settled', requestId });
    }
  }

  addEventListener(type: string, listener: (event: never) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  terminate(): void {
    this.terminated = true;
  }

  emit(data: UiHostMessage): void {
    for (const listener of this.listeners.get('message') ?? []) {
      (listener as (event: { data: UiHostMessage }) => void)({ data });
    }
  }
}

describe('OriginalUiClient', () => {
  beforeEach(() => {
    FakeWorker.instances = [];
    (globalThis as { Worker?: unknown }).Worker = FakeWorker;
  });

  test('init sends the protocol handshake and resolves with the ready payload', async () => {
    const client = new OriginalUiClient('https://app.test/assets/ui-host-worker.js');
    const worker = FakeWorker.instances[0]!;
    const ready = await client.init({ activityStartStamp: 1_700_000_000, serverNowStamp: 1_764_000_000 });
    expect(worker.posted[0]).toMatchObject({
      protocol: UI_PROTOCOL,
      type: 'init',
      activityStartStamp: 1_700_000_000,
      serverNowStamp: 1_764_000_000,
    });
    expect(ready.entryPoint).toBe('Activity17MiniGame2MainWindow');
    expect(client.sessionId).toBe(SESSION);
  });

  test.each(['', '?linearCatapult=0', '?linearCatapult=1'])('opts into linear catapult only with =1 (%s)', async search => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {
      configurable: true, value: Object.assign(new EventTarget(), { location: { search } }),
    });
    try {
      const client = new OriginalUiClient('https://app.test/assets/ui-host-worker.js', new ProgressStore(null));
      await client.init({ gameplay: true, activityStartStamp: 1_700_000_000, serverNowStamp: 1_764_000_000 });
      expect(FakeWorker.instances[0]?.posted[0]?.['linearCatapult']).toBe(search.endsWith('=1'));
    } finally {
      if (previous) Object.defineProperty(globalThis, 'window', previous);
      else Reflect.deleteProperty(globalThis, 'window');
    }
  });

  test('decodes ordered visual rows only for the current battle and checks the last sequence', async () => {
    const client = new OriginalUiClient('https://app.test/assets/ui-host-worker.js',new ProgressStore(new MemoryStorage()));
    await client.init({gameplay:true,activityStartStamp:1,serverNowStamp:2});
    const worker = FakeWorker.instances[0]!;
    worker.emit({protocol:UI_PROTOCOL, session:SESSION, type:'event',
      event:{name:'start-battle',battleEpoch:4,stageId:78000021,stress:true}});
    const received: UiHostMessage[] = [];
    client.onMessage(message => received.push(message));
    const packet = {protocol:UI_PROTOCOL, session:SESSION, type:'visual-packet', battleEpoch:4, visualSequence:2,
      rows:'[["unit-death",21,1,80,false],["trail-frame",21,2,[]]]'} as const;
    worker.emit({...packet,battleEpoch:3,rows:'expired'});
    expect(received).toHaveLength(0);
    worker.emit(packet);
    expect(received).toMatchObject([{type:'event',event:{name:'visual-history',events:[
      {kind:'unit-death',sequence:1,uid:80},{kind:'trail-frame',sequence:2,models:[]},
    ]}}]);
    expect(()=>worker.emit({...packet,visualSequence:3})).toThrow('Incomplete battle visual history');
    await client.dispose();
  });

  test.each(['', '?buffTargetUidSnapshot=0', '?buffTargetUidSnapshot=1'])('opts into private Leticia recipients only with =1 (%s)', async search => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {
      configurable: true, value: Object.assign(new EventTarget(), { location: { search } }),
    });
    try {
      const client = new OriginalUiClient('https://app.test/assets/ui-host-worker.js', new ProgressStore(null));
      await client.init({ gameplay: true, activityStartStamp: 1_700_000_000, serverNowStamp: 1_764_000_000 });
      expect(FakeWorker.instances[0]?.posted[0]?.['buffTargetUidSnapshot']).toBe(search.endsWith('=1'));
    } finally {
      if (previous) Object.defineProperty(globalThis, 'window', previous);
      else Reflect.deleteProperty(globalThis, 'window');
    }
  });

  test('expands repeated audio into the exact original listener order and ignores old sessions', async () => {
    const client=new OriginalUiClient('https://app.test/assets/ui-host-worker.js',new ProgressStore(new MemoryStorage()));
    await client.init({gameplay:true,activityStartStamp:1,serverNowStamp:2});
    const worker=FakeWorker.instances[0]!;
    const heard:UiHostMessage[]=[];
    client.onMessage(message=>heard.push(message));
    const env={protocol:UI_PROTOCOL,session:SESSION} as const;
    const repeat={...env,type:'audio-impact-repeats',frame:24,path:'cue_hit',hits:[[12,17],[13]]} as const;
    worker.emit({...repeat,session:'expired'});
    worker.emit({...env,type:'event',event:{name:'audio-play',kind:'sfx',id:11,frame:24,path:'cue_hit'}});
    worker.emit(repeat);
    worker.emit({...env,type:'event',event:{name:'audio-stop',id:11}});
    expect(heard).toStrictEqual([
      {...env,type:'event',event:{name:'audio-play',kind:'sfx',id:11,frame:24,path:'cue_hit'}},
      {...env,type:'event',event:{name:'audio-play',kind:'sfx',id:12,emitter:17,frame:24,path:'cue_hit'}},
      {...env,type:'event',event:{name:'audio-play',kind:'sfx',id:13,frame:24,path:'cue_hit'}},
      {...env,type:'event',event:{name:'audio-stop',id:11}},
    ]);
    await client.dispose();
  });

  test('a new battle starts with an independent delta history and rejects stale rows', async () => {
    const client = new OriginalUiClient('https://app.test/assets/ui-host-worker.js',new ProgressStore(new MemoryStorage()));
    await client.init({gameplay:true,activityStartStamp:1,serverNowStamp:2});
    const worker = FakeWorker.instances[0]!;
    const env = {protocol:UI_PROTOCOL, session:SESSION} as const;
    const start = (battleEpoch: number) => worker.emit({...env, type:'event',
      event:{name:'start-battle',battleEpoch,stageId:78000021,stress:true}});
    const visual = (battleEpoch: number, visualSequence: number, rows: string) =>
      worker.emit({...env, type:'visual-packet', battleEpoch, visualSequence, rows});
    const received: UiHostMessage[] = [];
    client.onMessage(message => received.push(message));
    start(4);
    visual(4,1,'[["trail-delta",1,1,[],[[6,"old",1,true,3,0,0]],[[0,0]]]]');
    expect(() => visual(4,3,'[["trail-delta",2,3,[6],[],[]]]')).toThrow(/out-of-order/);
    visual(4,2,'[["trail-delta",2,2,[],[],[[1,0.033333333333333]]]]');
    start(5);
    visual(4,3,'expired');
    expect(() => visual(5,1,'[["trail-delta",1,1,[],[[6,true,3,0,0]],[]]]')).toThrow(/unknown trail/);
    visual(5,1,'[["trail-delta",1,1,[],[[6,"new",1,true,4,0,0]],[[0,0]]]]');
    expect(received.at(-1)).toMatchObject({type:'event',event:{name:'visual-history',battleEpoch:5,events:[
      {kind:'trail-frame',frame:1,sequence:1,models:[{instance:6,path:'new',age:0,position:{x:4,y:0,z:0}}]},
    ]}});
    await client.dispose();
  });

  test.each(['', '?buffDispatch=original', '?buffDispatch=indexed', '?buffDispatch=unknown'])(
    'selects the indexed buff dispatcher only on exact opt-in (%s)', async search => {
      const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
      Object.defineProperty(globalThis, 'window', {
        configurable: true, value: Object.assign(new EventTarget(), { location: { search } }),
      });
      try {
        const client = new OriginalUiClient('https://app.test/assets/ui-host-worker.js', new ProgressStore(null));
        await client.init({ gameplay: true, activityStartStamp: 1_700_000_000, serverNowStamp: 1_764_000_000 });
        expect(FakeWorker.instances[0]?.posted[0]?.['buffDispatch']).toBe(
          search === '?buffDispatch=indexed' ? 'indexed' : 'original');
      } finally {
        if (previous) Object.defineProperty(globalThis, 'window', previous);
        else Reflect.deleteProperty(globalThis, 'window');
      }
    });

  test('each initialization reads the supplied session progress store', async () => {
    const progress = new ProgressStore(null);
    const client = new OriginalUiClient('https://app.test/assets/ui-host-worker.js', progress);
    const worker = FakeWorker.instances[0]!;
    const time = { activityStartStamp: 1_700_000_000, serverNowStamp: 1_764_000_000 };

    await client.init(time);
    expect(worker.posted[0]?.['clearedStageIds']).toEqual([]);

    progress.commitClear(78000001);
    await client.init(time);
    expect(worker.posted[1]?.['clearedStageIds']).toEqual([78000001]);
  });

  test('persists earned progress before delivering the event and keeps the original slot bound', async () => {
    const storage = new MemoryStorage();
    const progress = new ProgressStore(storage);
    const client = new OriginalUiClient('https://app.test/assets/ui-host-worker.js', progress);
    const worker = FakeWorker.instances[0]!;
    const startingSlot = progress.listSlots().activeSlotId;
    await client.init({ activityStartStamp: 1, serverNowStamp: 2 });
    const nextSlot = new ProgressStore(storage).createSlot('另一个标签使用的档');
    const reloaded = new ProgressStore(storage);
    const saved: number[][] = [];
    client.onMessage((message) => {
      if (message.type === 'event' && message.event.name === 'clear-earned') saved.push(reloaded.load(startingSlot).clearedStageIds);
    });
    worker.emit({ protocol: UI_PROTOCOL, session: 'outdated', type: 'event', event: { name: 'clear-earned', stageId: 78000002 } });
    worker.emit({ protocol: UI_PROTOCOL, session: SESSION, type: 'event', event: { name: 'clear-earned', stageId: 78000001 } });
    expect(saved).toEqual([[78000001]]);
    expect(reloaded.load(nextSlot).clearedStageIds).toEqual([]);
  });

  test('passes all-unlocked separately and emits a persistence error when a win is session-only', async () => {
    const storage = new MemoryStorage();
    const progress = new ProgressStore(storage);
    progress.unlockAll();
    const client = new OriginalUiClient('https://app.test/assets/ui-host-worker.js', progress);
    const worker = FakeWorker.instances[0]!;
    await client.init({ activityStartStamp: 1, serverNowStamp: 2 });
    expect(worker.posted[0]).toMatchObject({ allUnlocked: true, clearedStageIds: [] });
    const seen: UiHostMessage[] = [];
    client.onMessage((message) => seen.push(message));
    storage.setItem = () => { throw new Error('quota'); };
    worker.emit({ protocol: UI_PROTOCOL, session: SESSION, type: 'event', event: { name: 'clear-earned', stageId: 78000001 } });
    expect(seen).toContainEqual({ protocol: UI_PROTOCOL, session: SESSION, type: 'event', event: { name: 'progress-save-failed' } });
    expect(new ProgressStore(storage).load().clearedStageIds).toEqual([]);
  });

  test('persists the assisted source and sends it back to a newly opened worker', async () => {
    const storage = new MemoryStorage();
    const original = new OriginalUiClient('https://app.test/assets/ui-host-worker.js', new ProgressStore(storage));
    const time = { activityStartStamp: 1, serverNowStamp: 2 };
    await original.init(time);
    FakeWorker.instances[0]!.emit({ protocol: UI_PROTOCOL, session: SESSION, type: 'event',
      event: { name: 'clear-earned', stageId: 78000002, assisted: true } });
    await original.dispose();

    const reopened = new OriginalUiClient('https://app.test/assets/ui-host-worker.js', new ProgressStore(storage));
    await reopened.init(time);
    expect(FakeWorker.instances[1]!.posted[0]).toMatchObject({ clearedStageIds: [], assistedStageIds: [78000002] });
    await reopened.dispose();
  });

  test('binds an endless record to its starting slot and persists it before presenting the result', async () => {
    const storage = new MemoryStorage();
    const progress = new ProgressStore(storage);
    const client = new OriginalUiClient('https://app.test/assets/ui-host-worker.js', progress);
    const worker = FakeWorker.instances[0]!;
    const emit = (event: Extract<UiHostMessage, {type: 'event'}>['event']) =>
      worker.emit({ protocol: UI_PROTOCOL, session: SESSION, type: 'event', event });
    const startingSlot = progress.listSlots().activeSlotId;
    await client.init({ activityStartStamp: 1, serverNowStamp: 2 });
    emit({ name: 'start-battle', stageId: 78000021 });
    const nextSlot = new ProgressStore(storage).createSlot('另一档');
    const results: UiHostMessage[] = [];
    client.onMessage(message => {
      if (message.type === 'event' && message.event.name === 'endless-record') {
        results.push(message);
        expect(new ProgressStore(storage).loadEndless(startingSlot).practice?.kills).toBe(45);
      }
    });
    const event = { name: 'settlement', stageId: 78000021, frame: 800, win: false, loss: false, wave: 5, kills: 45,
      endless: { source: 'practice', endedBy: 'exit' } } as const;
    emit(event);
    emit(event);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({event: {newRecord: true}});
    expect(progress.loadEndless(nextSlot).practice).toBeNull();
    await client.dispose();
  });

  test('starts stress through the session without reserving or updating a progress record', async () => {
    const progress = new ProgressStore(new MemoryStorage());
    const client = new OriginalUiClient('https://app.test/assets/ui-host-worker.js', progress);
    const worker = FakeWorker.instances[0]!;
    const emit = (event: Extract<UiHostMessage, {type: 'event'}>['event']) =>
      worker.emit({ protocol: UI_PROTOCOL, session: SESSION, type: 'event', event });
    await client.init({ activityStartStamp: 1, serverNowStamp: 2 });
    await client.startStress();
    expect(worker.posted[1]).toMatchObject({
      type: 'presentation', session: SESSION, signal: { kind: 'start-stress' },
    });
    emit({ name: 'start-battle', stageId: 78000021, stress: true });
    emit({ name: 'clear-earned', stageId: 78000001 });
    const result = { name: 'settlement', stageId: 78000021, frame: 90, win: false, loss: false,
      kills: 450, wave: 3, endless: { source: 'natural', endedBy: 'exit' } } as const;
    emit(result);
    await client.finishStress();
    expect(worker.posted[2]).toMatchObject({
      type: 'presentation', session: SESSION, signal: { kind: 'finish-stress' },
    });
    emit({ name: 'battle-close' });
    expect(progress.load().clearedStageIds).toEqual([]);
    expect(progress.loadEndless().natural).toBeNull();
    emit({ name: 'start-battle', stageId: 78000021 });
    emit({ ...result, kills: 42 });
    expect(progress.loadEndless().natural?.kills).toBe(42);
    await client.dispose();
  });

  test('view messages reach listeners while stale-session messages are dropped', async () => {
    const client = new OriginalUiClient('https://app.test/assets/ui-host-worker.js');
    const worker = FakeWorker.instances[0]!;
    const seen: UiHostMessage[] = [];
    client.onMessage((message) => seen.push(message));
    await client.init({ activityStartStamp: 1_700_000_000, serverNowStamp: 1_764_000_000 });
    expect(seen.map((message) => message.type)).toEqual(['open']);

    worker.emit({ protocol: UI_PROTOCOL, session: 'old-session', type: 'ops', ops: [] });
    expect(seen).toHaveLength(1);

    await client.click(42);
    expect(worker.posted[1]).toMatchObject({ type: 'click', componentId: 42, session: SESSION });
    expect(seen.map((message) => message.type)).toEqual(['open', 'ops']);
  });

  test('request-scoped errors reject and asynchronous errors reach listeners', async () => {
    const client = new OriginalUiClient('https://app.test/assets/ui-host-worker.js');
    const worker = FakeWorker.instances[0]!;
    await client.init({ activityStartStamp: 1_700_000_000, serverNowStamp: 1_764_000_000 });
    const seen: UiHostMessage[] = [];
    client.onMessage((message) => seen.push(message));

    const clickPromise = client.click(7);
    const clickRequest = worker.posted[1]!;
    worker.emit({
      protocol: UI_PROTOCOL,
      session: SESSION,
      type: 'error',
      requestId: clickRequest['requestId'] as number,
      code: 'unknown-component',
      message: 'unknown-component: 7',
    });
    await expect(clickPromise).rejects.toThrow(/unknown-component/);

    worker.emit({ protocol: UI_PROTOCOL, session: SESSION, type: 'error', code: 'task-failed', message: 'boom' });
    expect(seen.some((message) => message.type === 'error' && message.message === 'boom')).toBe(true);
  });

  test('dispose notifies the worker, terminates it and blocks further use', async () => {
    const client = new OriginalUiClient('https://app.test/assets/ui-host-worker.js');
    const worker = FakeWorker.instances[0]!;
    await client.init({ activityStartStamp: 1_700_000_000, serverNowStamp: 1_764_000_000 });
    await client.dispose();
    expect(worker.posted[1]).toMatchObject({ type: 'dispose' });
    expect(worker.terminated).toBe(true);
    await expect(client.click(1)).rejects.toThrow(/disposed|closed/);
    await expect(client.init({ activityStartStamp: 1, serverNowStamp: 2 })).rejects.toThrow(/disposed|closed/);
  });
});
