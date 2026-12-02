import { expect, test, vi } from 'vitest';
import { BattlePacketPool } from '../../runtime/ui/battle-packet-pool';
import { DirectBattleSink, DirectBattleSource, DirectVisualTape, type DirectBattleKey, type DirectPose, type DirectToRender, type DirectToRules } from '../../runtime/ui/direct-battle-port';

const key: DirectBattleKey = { session: 'rule-vm', epoch: 2, stageId: 78000021, route: 1 };
const pose = (id: number): DirectPose => ({ id, frame: id * 2, packet: new ArrayBuffer(16), leaseId: id,
  visualSequence: id, submitId: id });

test('direct source requires the same stage/generation handshake before transferring poses', () => {
  const sent: DirectToRender[] = [];
  const source = new DirectBattleSource(key, message => sent.push(message), () => {}, () => {});
  source.start(0);
  expect(source.active).toBe(false);
  expect(source.offer(pose(1))).toBe(false);
  source.receive({ kind: 'ready', key: { ...key, epoch: 1 } });
  expect(source.active).toBe(false);
  source.receive({ kind: 'ready', key });
  expect(source.offer(pose(1))).toBe(true);
  expect(sent.map(message => message.kind)).toEqual(['connect','pose']);
});

test('coalescing poses returns borrowed buffers while independent visual events remain ordered', () => {
  const sent: DirectToRender[] = [];
  const returned: number[] = [];
  const source = new DirectBattleSource(key, (message, transfer) => sent.push(structuredClone(message, { transfer: transfer ?? [] })),
    id => returned.push(id), () => {});
  source.start(0);
  source.receive({ kind: 'ready', key });
  source.visuals([{ sequence: 1, frame: 2, kind: 'effect-begin', instance: 9 }]);
  source.offer(pose(1));
  source.visuals([{ sequence: 2, frame: 3, kind: 'effect-end', instance: 9 }]);
  source.offer(pose(2));
  source.visuals([{ sequence: 3, frame: 6, kind: 'trail-frame', models: [] }]);
  source.offer(pose(3));
  expect(returned).toEqual([2]);
  expect(source.statistics).toEqual({ forwarded: 1, superseded: 1 });
  expect(sent.map(message => message.kind)).toEqual(['connect','visuals','pose','visuals','visuals']);
  const first = sent.find(message => message.kind === 'pose')!;
  source.receive({ kind: 'done', key: { ...key, route: 9 }, id: 1, packet: first.pose.packet });
  expect(returned).toEqual([2]);
  source.receive({ kind: 'done', key, id: 1, packet: first.pose.packet });
  expect(sent.at(-1)).toMatchObject({ kind: 'pose', pose: { id: 3, visualSequence: 3 } });
  source.close();
  const latest = sent.filter(message => message.kind === 'pose').at(-1)!;
  source.receive({ kind: 'done', key, id: 3, packet: latest.pose.packet });
  expect(returned).toEqual([2,1,3]);
});

test('a disconnected owner releases its pool slot and cannot return a stale lease into a new route', () => {
  const pool = new BattlePacketPool(1);
  const bytes = new Uint8Array(16);
  const sent: DirectToRender[] = [];
  const faults: string[] = [];
  const source = new DirectBattleSource(key, (message, transfer) => sent.push(structuredClone(message, { transfer: transfer ?? [] })),
    (id, packet) => { pool.release(id, packet); }, reason => faults.push(reason), undefined, undefined,
    id => { pool.abandon(id); });
  source.start(0);
  source.receive({ kind: 'ready', key });
  const first = pool.copy(bytes);
  expect(first.leaseId).toBe(1);
  source.offer({ ...pose(1), ...first });
  expect(pool.copy(bytes).leaseId).toBeUndefined();
  source.disconnect();
  source.disconnect();
  expect(source.active).toBe(false);
  expect(faults).toEqual(['Direct renderer port closed']);
  expect(pool.copy(bytes).leaseId).toBe(2);
  const transferred = sent.find(message => message.kind === 'pose')!;
  source.receive({ kind:'done', key, id:1, packet:transferred.pose.packet });
  expect(pool.copy(bytes).leaseId).toBeUndefined();
});

function nativeFrame(frame: number, stageId = key.stageId): ArrayBuffer {
  const packet = new ArrayBuffer(37);
  const view = new DataView(packet);
  view.setUint32(0, 0x31504253, true);
  view.setUint32(6, frame, true);
  view.setUint32(10, stageId, true);
  return packet;
}

test('restoration can repaint the latest decoded active state without asking the rules to advance', () => {
  let drawable = false;
  const replies: DirectToRules[] = [];
  const draws: [number, number[], number][] = [];
  const stamps: [number, number][] = [];
  const sink = new DirectBattleSink(key, message => replies.push(message), (state, history, id) => {
    draws.push([state.fixedFrame, history.map(event => event.sequence), id]);
    return drawable ? 5400 : undefined;
  }, receipt => stamps.push([receipt.frame, receipt.at]));
  sink.receive({ kind: 'connect', key, visualBase: 0 });
  sink.receive({ kind: 'visuals', key, events: [
    { kind: 'effect-begin', instance: 7, frame: 1, sequence: 1 },
    { kind: 'effect-end', instance: 7, frame: 2, sequence: 2 },
  ] });
  const packet = nativeFrame(2);
  sink.receive({ kind: 'pose', key, pose: {...pose(1), packet, visualSequence: 2} });
  expect(replies.at(-1)).toMatchObject({ kind: 'done', id: 1, packet });
  expect(stamps).toEqual([]);
  drawable = true;
  sink.restore();
  expect(draws).toEqual([[2,[1,2],1],[2,[1,2],1]]);
  expect(stamps).toEqual([[2,5400]]);
  sink.retire();
  sink.receive({ kind:'pose', key, pose:{...pose(2), packet:nativeFrame(4)} });
  expect(replies.at(-1)).toMatchObject({ kind: 'done', id: 2 });
  expect(draws).toHaveLength(2);
});

test('the source retains its bounded recovery reserve until an actual restored paint', () => {
  const sent: DirectToRender[] = [];
  const replies: DirectToRules[] = [];
  const faults: string[] = [];
  let drawable=true;
  const source=new DirectBattleSource(key,message=>sent.push(message),()=>{},reason=>faults.push(reason),
    undefined,undefined,undefined,true);
  const sink=new DirectBattleSink(key,message=>{replies.push(message); source.receive(message);},
    ()=>drawable?100:undefined,()=>{});
  source.start(0);
  sink.receive(sent[0]!);
  const snapshot=(id: number)=>({...pose(id),visualSequence:0,packet:nativeFrame(id*2)});
  expect(source.offer(snapshot(1))).toBe(true);
  sink.receive(sent[1]!);

  sink.setGraphicsLost(true);
  drawable=false;
  sink.setGraphicsLost(false);
  for(let id=2;id<=42;id++) expect(source.offer(snapshot(id))).toBe(true);
  expect(replies.filter(message=>message.kind==='graphics')).toEqual([{kind:'graphics',key,lost:true}]);
  for(const message of sent.slice(2)) sink.receive(message);
  expect(faults).toEqual([]);
  drawable=true;
  sink.restore();
  expect(replies.at(-1)).toEqual({kind:'graphics',key,lost:false});
  for(let id=43;id<=74;id++) expect(source.offer(snapshot(id))).toBe(true);
  expect(source.offer(snapshot(75))).toBe(false);
  expect(faults).toEqual([expect.stringContaining('32 packets')]);
});

test('an intervening loss or suspension cannot acknowledge an unpainted context; exit discards it', () => {
  const replies: DirectToRules[]=[];
  const tasks: {paint:()=>void;cancelled:boolean}[]=[];
  const sink=new DirectBattleSink(key,message=>replies.push(message),()=>100,()=>{},paint=>{
    const task={paint,cancelled:false};
    tasks.push(task);
    return ()=>{task.cancelled=true;};
  });
  sink.receive({kind:'connect',key,visualBase:0});
  sink.receive({kind:'pose',key,pose:{...pose(1),visualSequence:0,packet:nativeFrame(2)}});
  tasks[0]!.paint();
  sink.setGraphicsLost(true);
  sink.setGraphicsLost(false);
  expect(tasks).toHaveLength(2);
  sink.setGraphicsLost(true);
  expect(tasks[1]!.cancelled).toBe(true);
  sink.setSuspended(true);
  sink.setGraphicsLost(false);
  expect(tasks).toHaveLength(2);
  expect(replies.filter(message=>message.kind==='graphics')).toEqual([
    {kind:'graphics',key,lost:true},{kind:'graphics',key,lost:true},
  ]);
  sink.setSuspended(false);
  expect(tasks).toHaveLength(3);
  sink.receive({kind:'end',key});
  expect(tasks[2]!.cancelled).toBe(true);
  sink.restore();
  expect(tasks).toHaveLength(3);
  expect(replies.at(-1)).toEqual({kind:'ended',key});
});

test('recovery cannot exceed the four MiB cap or retain loans when the owner closes', () => {
  const faults: string[]=[];
  const abandoned: number[]=[];
  const source=new DirectBattleSource(key,()=>{},()=>{},reason=>faults.push(reason),undefined,undefined,
    id=>abandoned.push(id),true);
  source.start(0);
  source.receive({kind:'ready',key});
  source.receive({kind:'graphics',key,lost:true});
  const large=(id: number)=>({...pose(id),packet:new ArrayBuffer(2*1024*1024+1),packetKind:'source-journal' as const});
  expect(source.offer(large(1))).toBe(true);
  expect(source.offer(large(2))).toBe(false);
  expect(faults).toEqual([expect.stringContaining('1 packets')]);
  source.disconnect();
  expect(abandoned).toEqual([1]);
});

test('a failed recovery paint reports a fault without acknowledging recovered graphics', () => {
  const replies: DirectToRules[]=[];
  let fail=false;
  const sink=new DirectBattleSink(key,message=>replies.push(message),()=>{
    if(fail) throw new Error('recovery paint failed');
    return 100;
  },()=>{});
  sink.receive({kind:'connect',key,visualBase:0});
  sink.receive({kind:'pose',key,pose:{...pose(1),visualSequence:0,packet:nativeFrame(2)}});
  sink.setGraphicsLost(true);
  fail=true;
  sink.setGraphicsLost(false);
  expect(replies.slice(-2)).toEqual([
    {kind:'graphics',key,lost:true},{kind:'fault',key,reason:'recovery paint failed'},
  ]);
});

test('an owner that cannot draw keeps the entire ordered backlog until the next real draw', () => {
  let drawable = false;
  const delivered: number[][] = [];
  const sink = new DirectBattleSink(key, () => {}, (_state, history) => {
    if (!drawable) return undefined;
    delivered.push(history.map(event => event.sequence));
    return 10;
  }, () => {});
  sink.receive({ kind:'connect', key, visualBase:0 });
  sink.receive({ kind:'visuals', key, events:[
    {kind:'effect-begin', frame:2, sequence:1, instance:7},
    {kind:'effect-end', frame:10, sequence:2, instance:7},
    {kind:'trail-frame', frame:400, sequence:3, models:[]},
  ] });
  sink.receive({ kind:'pose', key, pose:{...pose(1), visualSequence:3, frame:400, packet:nativeFrame(400)} });
  expect(delivered).toEqual([]);
  drawable = true;
  sink.restore();
  expect(delivered).toEqual([[1,2,3]]);
  sink.restore();
  expect(delivered.at(-1)).toEqual([2,3]);
});

test('a wrong-stage pose returns its lease and faults before painting', () => {
  const replies: DirectToRules[] = [];
  const sink = new DirectBattleSink(key, message => replies.push(message), () => {
    throw new Error('Wrong state must not reach renderer');
  }, () => {});
  sink.receive({ kind: 'connect', key, visualBase: 0 });
  sink.receive({ kind: 'pose', key, pose: {...pose(1), visualSequence:0, packet:nativeFrame(2, 78000020)} });
  expect(replies.slice(1).map(message => message.kind)).toEqual(['done','fault']);
  expect(replies.at(-1)).toMatchObject({ reason:'Direct pose has the wrong native stage or frame' });
});

test('all source packets transfer while paint is coalesced separately', () => {
  const sent: DirectToRender[] = [];
  const source = new DirectBattleSource(key, (message, transfer) => sent.push(structuredClone(message, {transfer:transfer ?? []})),
    () => {}, () => {});
  source.start(0);
  source.receive({kind:'ready',key});
  for(const id of [1,2,3]) expect(source.offer({...pose(id),packetKind:'source-journal'})).toBe(true);
  expect(sent.flatMap(message=>message.kind==='pose'?[message.pose.id]:[])).toEqual([1,2,3]);
});

function journalFrame(previous: number, frame: number): ArrayBuffer {
  const packet = new ArrayBuffer(65);
  const view = new DataView(packet);
  view.setUint32(0, 0x31504a53, true);
  view.setUint32(4, previous, true);
  view.setUint32(8, frame, true);
  view.setUint16(12, 30, true);
  view.setUint32(16, key.stageId, true);
  view.setFloat64(29, 75, true);
  return packet;
}

test('the render owner decodes all SJP1 and trail dependencies before one real scheduled draw', () => {
  const callbacks: (()=>void)[] = [];
  const receipts: unknown[] = [];
  const replies: DirectToRules[] = [];
  const drawn: [number,number[]][] = [];
  const sink = new DirectBattleSink(key, message=>replies.push(message), (state,history)=>{
    drawn.push([state.fixedFrame,history.map(row=>row.sequence)]);
    return 110;
  }, receipt=>receipts.push(receipt), callback=>{callbacks.push(callback);return ()=>{};});
  sink.receive({kind:'connect',key,visualBase:0});
  for(const frame of [1,2,3]) {
    sink.receive({kind:'visual-packet',key,visualSequence:frame,
      rows:JSON.stringify([['trail-delta',frame,frame,[],[],[]]])});
    sink.receive({kind:'pose',key,pose:{...pose(frame),frame,packet:journalFrame(frame-1,frame),packetKind:'source-journal'}});
  }
  expect(replies.filter(message=>message.kind==='done').map(message=>message.id)).toEqual([1,2,3]);
  expect(callbacks).toHaveLength(1);
  expect(receipts).toEqual([]);
  callbacks[0]!();
  expect(drawn).toEqual([[3,[1,2,3]]]);
  expect(receipts).toMatchObject([{frame:3,submitId:3,at:110,drawSequence:1}]);
});

test('ordinary draws inspect only new visual events while a restore replays the retained prefix', () => {
  let retainedReads = 0;
  let paint: (() => void) | undefined;
  const draws: [number, number[]][] = [];
  const sink = new DirectBattleSink(key, () => {}, (state, events) => {
    draws.push([state.fixedFrame, events.map(event => event.sequence)]);
    return 100;
  }, () => {}, callback => { paint = callback; return () => { paint = undefined; }; });
  sink.receive({kind:'connect',key,visualBase:50});
  sink.receive({kind:'visuals',key,events:Array.from({length:100},(_,index) => ({
    get sequence() { retainedReads++; return 51 + index; },
    frame:1 + index,kind:'trail-frame',models:[],
  }))});
  sink.receive({kind:'pose',key,pose:{...pose(1),frame:100,packet:nativeFrame(100),visualSequence:150}});
  paint!();
  retainedReads = 0;
  sink.receive({kind:'visuals',key,events:[
    {kind:'trail-frame',frame:101,sequence:151,models:[]},
    {kind:'effect-begin',frame:102,sequence:152,instance:7},
    {kind:'trail-frame',frame:103,sequence:153,models:[]},
    {kind:'effect-end',frame:104,sequence:154,instance:7},
  ]});
  sink.receive({kind:'pose',key,pose:{...pose(2),frame:101,packet:nativeFrame(101),visualSequence:151}});
  sink.receive({kind:'pose',key,pose:{...pose(3),frame:103,packet:nativeFrame(103),visualSequence:153}});
  paint!();
  expect(draws.at(-1)).toEqual([103,[151,152,153]]);
  expect(retainedReads).toBeLessThanOrEqual(1);
  sink.restore();
  paint!();
  expect(draws.at(-1)).toEqual([103,Array.from({length:103},(_,index) => 51 + index)]);
});

test('the recovery tape retains a complete reset before the required 150 native step history', () => {
  const tape = new DirectVisualTape();
  for(let frame=1;frame<=302;frame++) {
    const checkpoint=(frame-1)%150===0;
    tape.append({rows:String(frame),visualSequence:frame},frame,checkpoint?frame:undefined);
  }
  expect(tape.baseSequence).toBe(150);
  expect([...tape.packets()].map(x=>x.visualSequence)).toEqual(Array.from({length:152},(_,i)=>151+i));
  tape.reset();
  expect(tape.baseSequence).toBe(0);
  expect([...tape.packets()]).toEqual([]);
});

test('reliable transport sends a control boundary packet before its following SJP1, and falls back on overflow', () => {
  const sent: DirectToRender[] = [];
  const errors: string[] = [];
  const abandoned: number[] = [];
  const source = new DirectBattleSource(key, message=>sent.push(message), () => {}, reason=>errors.push(reason),
    undefined, undefined, id=>abandoned.push(id), true);
  source.start(0);
  source.receive({kind:'ready',key});
  expect(source.offer({...pose(1),packetKind:'source-journal'})).toBe(true);
  source.boundary();
  expect(source.offer(pose(2))).toBe(true);
  expect(source.offer({...pose(3),packetKind:'source-journal'})).toBe(true);
  expect(sent.map(message=>message.kind)).toEqual(['connect','pose','boundary','pose','pose']);
  for(let id=4;id<=32;id++) expect(source.offer({...pose(id),packetKind:'source-journal'})).toBe(true);
  expect(source.offer({...pose(33),packetKind:'source-journal'})).toBe(false);
  expect(source.active).toBe(false);
  expect(sent.at(-1)?.kind).toBe('end');
  expect(errors).toHaveLength(1);
  source.disconnect();
  expect(abandoned).toEqual(Array.from({length:32},(_,i)=>i+1));
});

test('byte-identical frame-zero snapshots cannot crowd out the first original journal', () => {
  const sent: DirectToRender[] = [];
  const returned: [number, boolean][] = [];
  const errors: string[] = [];
  const source = new DirectBattleSource(key, (message, transfer) =>
    sent.push(structuredClone(message, { transfer: transfer ?? [] })),
  (id, _packet, owner) => returned.push([id, owner]), reason => errors.push(reason), undefined, undefined, undefined, true);
  source.start(0);
  source.receive({ kind:'ready', key });
  const startup = (id: number, visualSequence = 1, paused = 0): DirectPose => {
    const packet = new ArrayBuffer(64);
    new Uint8Array(packet).set(new Uint8Array(nativeFrame(0)));
    // Bytes outside the logical packet can vary between leases.
    new Uint8Array(packet)[63] = id;
    const view = new DataView(packet);
    view.setUint8(22, paused ? 32 : 0);
    return { ...pose(id), frame:0, packet, packetBytes:37, visualSequence, publicationKind:'full' };
  };
  for(let id=1;id<=40;id++) expect(source.offer(startup(id))).toBe(true);
  expect(source.statistics).toEqual({ forwarded:1, superseded:39 });
  expect(returned).toEqual(Array.from({length:39},(_,i)=>[i+2,false]));
  expect(source.offer(startup(41,1,1))).toBe(true); // An actual snapshot byte changed at frame zero.
  expect(source.offer(startup(42,2,1))).toBe(true); // A new reliable visual watermark must be kept.
  source.boundary();
  expect(source.offer(startup(43,2,1))).toBe(true);
  expect(source.offer({...startup(44,2,1),packet:journalFrame(0,0),packetBytes:65,packetKind:'source-journal'})).toBe(true);
  expect(source.offer(startup(45,2,1))).toBe(true);
  expect(source.offer({...startup(46,2,1),frame:1})).toBe(true);
  expect(source.offer({...startup(47,2,1),frame:1})).toBe(true);
  expect(errors).toEqual([]);
  expect(sent.flatMap(message=>message.kind==='pose'?[message.pose.id]:[])).toEqual([1,41,42,43,44,45,46,47]);
  expect(sent.map(message=>message.kind)).toContain('boundary');
});

test('exact frame-zero repetitions still fail over if the owner never processes the original', () => {
  vi.useFakeTimers({toFake:['performance']});
  try {
    const faults: string[] = [];
    const sent: DirectToRender[] = [];
    const source = new DirectBattleSource(key,message=>sent.push(message),()=>{},reason=>faults.push(reason),
      undefined,undefined,undefined,true);
    source.start(0);
    source.receive({kind:'ready',key});
    const snapshot = (id: number): DirectPose => ({...pose(id),frame:0,visualSequence:0,packet:nativeFrame(0),publicationKind:'full'});
    expect(source.offer(snapshot(1))).toBe(true);
    vi.advanceTimersByTime(700);
    expect(source.offer(snapshot(2))).toBe(true);
    vi.advanceTimersByTime(400);
    expect(source.offer(snapshot(3))).toBe(false);
    expect(source.active).toBe(false);
    expect(faults).toEqual([expect.stringContaining('timed out')]);
    expect(sent.map(message=>message.kind)).toEqual(['connect','pose','end']);
  } finally { vi.useRealTimers(); }
});

test('a real context recovery grants a bounded reserve until ACK backlog is small again', () => {
  const source=new DirectBattleSource(key,()=>{},()=>{},()=>{},undefined,undefined,undefined,true);
  source.start(0);
  source.receive({kind:'ready',key});
  for(let id=1;id<=32;id++) expect(source.offer(pose(id))).toBe(true);
  source.receive({kind:'graphics',key,lost:true});
  expect(source.offer(pose(33))).toBe(true);
  source.receive({kind:'graphics',key,lost:false});
  expect(source.offer(pose(34))).toBe(true);
  for(let id=1;id<=4;id++) source.receive({kind:'done',key,id});
  expect(source.offer(pose(35))).toBe(true);
  expect(source.offer(pose(36))).toBe(true);
  expect(source.offer(pose(37))).toBe(false);
});
