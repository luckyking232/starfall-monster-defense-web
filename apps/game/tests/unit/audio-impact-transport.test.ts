import { expect, test } from 'vitest';
import { AudioImpactTransport } from '../../runtime/ui/audio-impact-transport';
import { UI_PROTOCOL, type UiEventMessage, type UiHostMessage } from '../../runtime/ui/protocol';

const env = {protocol:UI_PROTOCOL,session:'current'} as const;
const path = (name:string) => `event:/sfx/sfx_btl/MiniGame022/MiniGame022_${name}`;
const impact = path('10000104_hit');
const play = (id:number, frame:number|undefined = 3, cue=impact, emitter?:number):UiEventMessage => ({
  ...env,type:'event',event:{name:'audio-play',kind:'sfx',id,path:cue,
    ...(frame === undefined ? {} : {frame}),...(emitter === undefined ? {} : {emitter})},
});

test('only repeat requests are batched and the first, next path, and stop stay in order', () => {
  const sent:UiHostMessage[]=[];
  const transport=new AudioImpactTransport(message=>sent.push(message));
  const first=play(8,3,impact,12), next=play(11,3,path('10000118_hit'),15);
  transport.send(first);
  expect(sent).toEqual([first]);
  transport.send(play(9,3,impact,13));
  transport.send(play(10,3,impact));
  expect(sent).toEqual([first]);
  transport.send(next);
  expect(sent).toEqual([first,{
    ...env,type:'audio-impact-repeats',path:impact,frame:3,hits:[[9,13],[10]],
  },next]);
  const fallback=play(12,3,path('10000118_hit'));
  transport.send(fallback);
  const stop:UiHostMessage={...env,type:'event',event:{name:'audio-stop',id:11}};
  transport.send(stop);
  expect(sent.slice(-2)).toEqual([fallback,stop]);
});

test('every non-impact message and explicit step boundary flushes and resets the run', () => {
  const wire: { message:UiHostMessage; transfers?:Transferable[] }[]=[];
  const transport=new AudioImpactTransport((message, transfers) => wire.push({message,...(transfers && {transfers})}));
  transport.send(play(1));
  transport.send(play(2));
  transport.flush();
  transport.send(play(3));
  transport.send(play(4));
  transport.send(play(5));
  const world:UiHostMessage={...env,type:'world-packet',battleEpoch:1,
    packet:new ArrayBuffer(4),stateAt:10,eventSequence:8,visualSequence:0};
  transport.send(world,[world.packet]);
  transport.send(play(6));
  transport.flush();
  expect(wire.map(row=>row.message.type)).toEqual(['event','event','event','audio-impact-repeats','world-packet','event']);
  expect(wire[4]).toEqual({message:world, transfers:[world.packet]});
});

test('weighted, looping, cue stops, unknown paths, BGM and uncertain frame IDs are immediate', () => {
  const sent:UiHostMessage[]=[];
  const transport=new AudioImpactTransport(message=>sent.push(message));
  const rows = [path('10000134_tianfu_hit'),path('10000101_tianfu_loop'),path('10000101_tianfu_stop'),'unknown_hit']
    .flatMap((cue,index)=>[play(index*2,3,cue),play(index*2+1,3,cue)]);
  const direct:UiHostMessage[]=[...rows,play(40,NaN),play(41,-1),play(42,.5),
    {...env,type:'event',event:{name:'audio-play',id:31,kind:'bgm',path:impact,frame:3}},
    {...env,type:'event',event:{name:'audio-play',id:32,kind:'sfx',path:impact}},
    play(33,3),play(34,4)];
  for (const value of direct) transport.send(value);
  expect(sent).toStrictEqual(direct);
});
