import { expect, test, vi } from 'vitest';
import { MeshProjectiles } from '../../src/presentation/mesh-projectiles';
import type { NativeModel } from '../../src/presentation/native-world';

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function particleMatrixSampler(alignment: number) {
  const worldPoses = new Map<number,{ layers:{ pose:ArrayLike<number> }[] }>();
  const sampler = Object.create(MeshProjectiles.prototype) as MeshProjectiles;
  Object.assign(sampler, {
    canvas: { width: 1334, height: 750 }, history: new Map(), live: new Set(), draws: [], worldPoses,
    graphics: { cameras: {}, meshes: new Map([['m', { vertexCount: 3 }]]), materials: new Map([['s', { attributes: [] }]]),
      additive: new Set(), prefabs: { original: [{ mesh: 'm', material: 's', order: 10, color: [1, 1, 1, 1],
        transform: identity, inverse: identity, alignment,
        particle: { delay: 0, speed: 1, life: [2,2], size: [1,1], rate: 0, limit: 4, duration: 6, loop: false,
          world: false, ring: 0, ringRange: [0,1], bursts: [[0,4,1,0,1]], startSpeed: 0, gravity: 0,
          rotation: [0,0,0] } }] } },
  });
  const model: NativeModel = { path: 'original', instance: 4, position: { x: 5, y: 2, z: 1 },
    scale: { x: 1, y: 1, z: 1 }, order: 20, time: 0, age: 1 };
  return {sampler,model,worldPoses};
}

test('reuses immutable layer matrices only for the same live pose', () => {
  const sampler = Object.create(MeshProjectiles.prototype) as MeshProjectiles;
  Object.assign(sampler, {
    canvas: { width: 1334, height: 750 }, history: new Map(), live: new Set(), draws: [], worldPoses: new Map(),
    graphics: { cameras: {}, meshes: new Map([['m', { vertexCount: 3 }]]), materials: new Map([['s', { attributes: [] }]]),
      additive: new Set(), prefabs: { original: [{ mesh: 'm', material: 's', order: 10, color: [1, 1, 1, 1],
        transform: identity, inverse: identity }] } },
  });
  const model: NativeModel = { path: 'original', instance: 4, position: { x: 2, y: 3, z: 0 },
    scale: { x: 1, y: 1, z: 1 }, order: 20, time: 0, age: 0.3 };
  const first = sampler.layers([model], 0)[0]!.command.objectToWorld;
  const again = sampler.layers([{ ...model, position: { ...model.position }, age: 0.33 }], 1 / 30)[0]!.command.objectToWorld;
  expect(again).toBe(first);
  const moved = sampler.layers([{ ...model, position: { ...model.position, x: 5 } }], 2 / 30)[0]!.command.objectToWorld;
  expect(moved).not.toBe(first);
  expect(moved[12]).toBe(5);
  const moving = { ...model, position: { ...model.position } };
  sampler.layers([moving], 2 / 30);
  moving.position.x = 8;
  const updated = sampler.layers([moving], 2 / 30)[0]!.command.objectToWorld;
  expect(updated[12]).toBe(8);
  sampler.layers([], 3 / 30);
  const reentered = sampler.layers([model], 4 / 30)[0]!.command.objectToWorld;
  expect(reentered).not.toBe(first);
  expect([...Array.from(reentered)]).toEqual([...Array.from(first)]);
});

test('unrotated particles reuse original Number axes while keeping the exact frame matrices', () => {
  const {sampler,model} = particleMatrixSampler(0);
  const first = sampler.layers([model],1).map(({command})=>command.objectToWorld);
  const sine = vi.spyOn(Math,'sin');
  try {
    const second = sampler.layers([model],1).map(({command})=>command.objectToWorld);
    expect(sine).not.toHaveBeenCalled();
    expect(second).toEqual(first);
    expect(second[0]).not.toBe(first[0]);
  } finally { sine.mockRestore(); }
});

test('mesh particles compose the native matrix without projecting a point used only by billboards', () => {
  const {sampler,model,worldPoses} = particleMatrixSampler(2);
  const first = sampler.layers([model],1).map(({command})=>command.objectToWorld);
  const cached = worldPoses.get(4)!.layers[0]!;
  let translationReads = 0;
  cached.pose = new Proxy(cached.pose, { get(target, key) {
    if (key === '12') translationReads++;
    return Reflect.get(target, key, target);
  } });
  const second = sampler.layers([model],1).map(({command})=>command.objectToWorld);
  expect(translationReads).toBe(16);
  expect(second).toEqual(first);
  expect(second[0]).toBeInstanceOf(Float32Array);
  expect(second[0]).not.toBe(first[0]);
});

test('reuses only the caller-owned draw records and updates them in original submission order', () => {
  const {sampler,model} = particleMatrixSampler(0);
  const slots: ReturnType<MeshProjectiles['layers']> = [];
  const first = sampler.layers([model],1,slots).map(row=>row.command);
  const reference = sampler.layers([model],1.5).map(row=>({...row.command}));
  const second = sampler.layers([model],1.5,slots).map(row=>row.command);
  expect(second).toEqual(reference);
  expect(second[0]).toBe(first[0]);
  expect(second[0]).not.toBe(reference[0]);
  expect(sampler.layers([],2,slots)).toHaveLength(0);
});
