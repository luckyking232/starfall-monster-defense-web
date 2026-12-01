import { expect, test } from 'vitest';
import type { RuleState } from '../../src/engine/protocol';
import { BattleRenderChannel, type BattleRenderRequest } from '../../src/presentation/offscreen-battle-channel';

const state = (fixedFrame: number) => ({ fixedFrame, units: [] } as unknown as RuleState);

test('allows one draw in flight and submits only the newest waiting snapshot', () => {
  const sent: BattleRenderRequest[] = [];
  const received: [RuleState, number][] = [];
  const channel = new BattleRenderChannel(message => sent.push(message), (snapshot, at) => received.push([snapshot, at]));
  const first = state(1), next = state(2), last = state(3);
  channel.render(first, 100);
  channel.render(next, 101);
  channel.render(last, 102);
  expect(sent).toEqual([{ kind: 'draw', id: 1, state: first, markerId: 100 }]);
  channel.received({ kind: 'drawn', id: 1, at: 1000 });
  expect(received).toEqual([[first, 1000]]);
  expect(received[0]?.[0]).toBe(first);
  expect(sent[1]).toEqual({ kind: 'draw', id: 2, state: last, markerId: 102, history: [[]] });
  channel.received({ kind: 'drawn', id: 2 });
  expect(received).toEqual([[first, 1000]]);
});

test('keeps a coalesced frame’s trail transforms without cloning the whole snapshot', () => {
  const sent: BattleRenderRequest[] = [];
  const channel = new BattleRenderChannel(message => sent.push(message), () => {});
  const position = { x: 2, y: 3, z: 0 }, scale = { x: 1, y: 1, z: 1 };
  const second = { ...state(2), effects: [{ path: 'trail', instance: 12, age: 0.25, position, scale,
    order: 5, time: 1.7 }] };
  channel.render(state(1));
  channel.render(second);
  channel.render(state(3));
  channel.received({ kind: 'drawn', id: 1, at: 500 });
  expect(sent[1]).toEqual({ kind: 'draw', id: 2, state: state(3),
    history: [[{ path: 'trail', instance: 12, age: 0.25, position, scale }]] });
});

test('combines pre-rAF and in-flight trajectory history in order through a turn and disappearance', () => {
  const sent: BattleRenderRequest[] = [];
  const channel = new BattleRenderChannel(message => sent.push(message), () => {});
  const scale = { x: 1, y: 1, z: 1 };
  const sample = (frame: number, x: number, y: number) => ({ ...state(frame), bullets: [{ path: 'trail', instance: 12,
    age: frame / 30, position: { x, y, z: 0 }, scale, order: 5, time: 0 }] });
  channel.render(state(1));
  channel.render(sample(2, 2, 0));
  channel.remember(sample(3, 2, 8));
  channel.remember(state(4));
  channel.render(sample(5, 5, 8));
  channel.received({ kind: 'drawn', id: 1, at: 500 });
  expect(sent[1]).toMatchObject({ kind: 'draw', id: 2, state: state(5), history: [
    [{ instance: 12, age: 2 / 30, position: { x: 2, y: 0, z: 0 } }],
    [{ instance: 12, age: 3 / 30, position: { x: 2, y: 8, z: 0 } }],
    [],
  ] });
});

test('transfers a compact packet once while retaining the original state for its receipt', () => {
  const sent: BattleRenderRequest[] = [];
  const received: RuleState[] = [];
  const channel = new BattleRenderChannel((message, transfer) => sent.push(structuredClone(message, { transfer: transfer ?? [] })),
    snapshot => received.push(snapshot));
  const first = state(1);
  const packet = Uint8Array.from([2, 3, 4, 5]).buffer;
  channel.render(first, 9, packet);
  expect(packet.byteLength).toBe(0);
  const message = sent[0];
  expect(message).toEqual({ kind: 'draw', id: 1, markerId: 9, packet: Uint8Array.from([2, 3, 4, 5]).buffer });
  channel.received({ kind: 'drawn', id: 1, at: 77 });
  expect(received).toHaveLength(1);
  expect(received[0]).toBe(first);
});

test('returns replaced and previously submitted leases without treating an old draw as current', () => {
  const sent: BattleRenderRequest[] = [];
  const rendered: number[] = [];
  const recycled: ArrayBuffer[] = [];
  const channel = new BattleRenderChannel((message, transfer) => sent.push(structuredClone(message, { transfer: transfer ?? [] })),
    snapshot => rendered.push(snapshot.fixedFrame));
  const loan = { bytes: 32, recycle: (buf: ArrayBuffer) => recycled.push(buf) };
  const first = new ArrayBuffer(64), dropped = new ArrayBuffer(64), reset = new ArrayBuffer(64);
  channel.render(state(1), undefined, first, undefined, loan);
  channel.render(state(2), undefined, dropped, undefined, loan);
  channel.render(state(3), undefined, reset, undefined, loan);
  expect(recycled).toEqual([dropped]);
  const draw = sent[0];
  expect(draw).toMatchObject({ kind: 'draw', packetBytes: 32 });
  expect(first.byteLength).toBe(0);
  const returned = draw?.kind === 'draw' && draw.packet;
  expect(returned).toBeInstanceOf(ArrayBuffer);
  channel.reset();
  expect(recycled).toEqual([dropped, reset]);
  channel.received({ kind: 'drawn', id: 1, at: 800, returnedPacket: returned as ArrayBuffer });
  expect(recycled).toEqual([dropped, reset, returned]);
  expect(rendered).toEqual([]);
});

test('uses authoritative trail points for fixed steps that never produced a snapshot', () => {
  const sent: BattleRenderRequest[] = [];
  const channel = new BattleRenderChannel(message => sent.push(message), () => {});
  const model = { path: 'trail', instance: 12, age: 0.1, position: { x: 2, y: 8, z: 0 }, scale: { x: 1, y: 1, z: 1 } };
  channel.render(state(1));
  channel.remember(state(3));
  channel.render(state(5), undefined, undefined, [{ fixedFrame: 2, models: [model] },
    { fixedFrame: 3, models: [model] }, { fixedFrame: 4, models: [] }]);
  channel.received({ kind: 'drawn', id: 1, at: 700 });
  expect(sent[1]).toEqual({ kind: 'draw', id: 2, state: state(5), history: [[model], [model], []] });
});

test('ignores a receipt from the prior battle while releasing its in-flight slot', () => {
  const sent: BattleRenderRequest[] = [];
  const received: RuleState[] = [];
  const channel = new BattleRenderChannel(message => sent.push(message), snapshot => received.push(snapshot));
  channel.render(state(1));
  channel.render(state(2));
  channel.reset();
  const reopened = state(1);
  channel.render(reopened);
  channel.received({ kind: 'drawn', id: 404, at: 1000 });
  expect(sent).toHaveLength(2);
  channel.received({ kind: 'drawn', id: 1, at: 1100 });
  expect(sent).toEqual([{ kind: 'draw', id: 1, state: state(1) }, { kind: 'reset' },
    { kind: 'draw', id: 2, state: reopened }]);
  channel.received({ kind: 'drawn', id: 2, at: 1200 });
  expect(received).toEqual([reopened]);
  expect(received[0]).toBe(reopened);
});

test('carries trajectory samples into the next successful draw after context loss', () => {
  const sent: BattleRenderRequest[] = [];
  const channel = new BattleRenderChannel(message => sent.push(message), () => {});
  const position = { x: 2, y: 3, z: 0 }, scale = { x: 1, y: 1, z: 1 };
  const first = { ...state(1), bullets: [{ path: 'trail', instance: 12, age: 0.25, position, scale,
    order: 5, time: 1.7 }] };
  channel.render(first);
  channel.received({ kind: 'drawn', id: 1 });
  channel.render(state(2));
  expect(sent[1]).toEqual({ kind: 'draw', id: 2, state: state(2),
    history: [[{ path: 'trail', instance: 12, age: 0.25, position, scale }]] });
  channel.received({ kind: 'drawn', id: 2, at: 500 });
  channel.render(state(3));
  expect(sent[2]).toEqual({ kind: 'draw', id: 3, state: state(3) });
});

test('resolves stage preparation by request ID and rejects outstanding requests on transport failure', async () => {
  const sent: BattleRenderRequest[] = [];
  const channel = new BattleRenderChannel(message => sent.push(message), () => {});
  const stage1 = channel.prepareStage(1);
  const stage2 = channel.prepareStage(2);
  expect(sent).toEqual([{ kind: 'prepare', id: 1, stageId: 1 }, { kind: 'prepare', id: 2, stageId: 2 }]);
  channel.received({ kind: 'prepared', id: 2, batching: 'instanced' });
  await expect(stage2).resolves.toBe('instanced');
  channel.close(new Error('transport closed'));
  await expect(stage1).rejects.toThrow('transport closed');
});

test('prefetch sends an independent hint without consuming a preparation or draw ID', async () => {
  const sent: BattleRenderRequest[] = [];
  const channel = new BattleRenderChannel(message => sent.push(message), () => {});
  channel.prefetchStage(1);
  const prepared = channel.prepareStage(1);
  expect(sent).toEqual([{ kind: 'prefetch', stageId: 1 }, { kind: 'prepare', id: 1, stageId: 1 }]);
  channel.received({ kind: 'prepared', id: 1, batching: 'instanced' });
  await expect(prepared).resolves.toBe('instanced');
  channel.close();
  channel.prefetchStage(2);
  expect(sent).toHaveLength(2);
});
