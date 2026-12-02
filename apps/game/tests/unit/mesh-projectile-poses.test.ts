import { expect, test } from 'vitest';
import { MeshProjectiles } from '../../src/presentation/mesh-projectiles';
import type { NativeModel } from '../../src/presentation/native-world';

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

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

test('locates the original particle emission position without scanning older trail samples', () => {
  let reads = 0;
  const history = Array.from({ length: 151 }, (_, index) => ({
    get age() { reads++; return index / 30; },
    position: { x: index / 30, y: 0, z: 0 },
  }));
  const sampler = Object.create(MeshProjectiles.prototype) as MeshProjectiles;
  Object.assign(sampler, {
    canvas: { width: 1334, height: 750 }, history: new Map([[4, history]]), live: new Set(), draws: [], worldPoses: new Map(),
    graphics: { cameras: {}, meshes: new Map([['m', { vertexCount: 3 }]]), materials: new Map([['s', { attributes: [] }]]),
      additive: new Set(), prefabs: { original: [{ mesh: 'm', material: 's', order: 10, color: [1, 1, 1, 1],
        transform: identity, inverse: identity, alignment: 0,
        particle: { delay: 0, speed: 1, life: [2, 2], size: [1, 1], rate: 0, limit: 1, duration: 6, loop: false,
          world: true, ring: 0, ringRange: [0, 1], bursts: [[4.21, 1, 1, 0, 1]], startSpeed: 0, gravity: 0,
          rotation: [0, 0, 0] } }] } },
  });
  const model: NativeModel = { path: 'original', instance: 4, position: { x: 5, y: 0, z: 0 },
    scale: { x: 1, y: 1, z: 1 }, order: 20, time: 0, age: 5 };
  expect(sampler.layers([model], 5)[0]!.command.objectToWorld[12]).toBe(4.21);
  expect(reads).toBeLessThanOrEqual(16);
});
