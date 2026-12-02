import { describe, expect, it, vi } from 'vitest';
import { particleSamples, type ParticleEmitter } from '../../src/presentation/particle-sampling';

const emitter: ParticleEmitter = {
  delay: 0,
  speed: 1,
  life: [2, 2],
  size: [1, 1],
  rate: 0,
  limit: 1,
  duration: 5,
  loop: false,
  world: false,
  ring: 1,
  ringRange: [0, 1],
  bursts: [[0, 1, 1, 0, 1]],
  startSpeed: 1,
  gravity: 0,
  rotation: [0, 0, 0],
};
const color = [1, 1, 1, 1];

describe('particle angular velocity', () => {
  it('only samples random properties used by the authored particle curves', () => {
    const source: ParticleEmitter = { ...emitter, bursts:[[0,1,1,0,1]], rotation:[0,0,0], spin:0 };
    const hash = vi.spyOn(Math, 'imul');
    try {
      const sample = particleSamples(source, color, .25, 7, 1)[0]!;
      expect(sample.rotation).toEqual([0,0,0]);
      expect(sample.position).toEqual([0,0,.25]);
      expect(hash.mock.calls.length).toBeLessThan(35);
    } finally { hash.mockRestore(); }
  });
  it('reuses only birth properties across movement, backwards sampling and emitter cycles', () => {
    const source: ParticleEmitter = { ...emitter, loop:true, rate:4, limit:3, life:[.2,.8], size:[.3,1.8],
      startSpeed:[.1,.9], spin:2, shape:{kind:0,radius:1,thickness:.4,coneAngle:25,arc:145,
        scale:[1,2,1],position:[.5,.25,0],rotation:[0,0,35],randomDirection:.3,sphericalDirection:.1} };
    const cache = new Map();
    for (const time of [0,.1,.3,1,1.5,2.5,4,6,20,2.5]) {
      expect(particleSamples(source,color,time,59,2,cache)).toEqual(particleSamples(source,color,time,59,2));
      expect(cache.size).toBeLessThanOrEqual(2 * source.limit);
    }
  });

  it('rotates a retained particle without restarting emission or position', () => {
    const source = { ...emitter, spin: 2 };
    const first = particleSamples(source, color, 2, 1, 0)[0]!;
    const later = particleSamples(source, color, 4, 1, 0)[0]!;
    expect(first.rotation[2]).toBeCloseTo(4);
    expect(later.rotation[2]).toBeCloseTo(8);
    expect(later.position).toEqual(first.position);
    expect(later.emittedAt).toBe(0);
  });

  it('accumulates the serialized angular-velocity curve before holding its final velocity', () => {
    const source: ParticleEmitter = {
      ...emitter,
      spinXY: [[{ scale: 2, keys: [[0, 0, 1, 1], [1, 1, 1, 1]] }], -1],
    };
    expect(particleSamples(source, color, 1, 1, 0)[0]?.rotation).toEqual([0.5, -1, 0]);
    expect(particleSamples(source, color, 2.5, 1, 0)[0]?.rotation).toEqual([3, -2.5, 0]);
  });

  it('accumulates repeated velocity intervals and preserves expiry for non-retained particles', () => {
    const source: ParticleEmitter = {
      ...emitter,
      ring: 2,
      ringRange: [0.25, 0.75],
      spin: [{ scale: 2, keys: [[0, 0, 1, 1], [1, 1, 1, 1]] }],
    };
    expect(particleSamples(source, color, 3.5, 1, 0)[0]?.rotation[2]).toBeCloseTo(3.375);
    expect(particleSamples({ ...source, ring: 0 }, color, 3.5, 1, 0)).toEqual([]);
  });
});

describe('a single authored burst without a continuous emission', () => {
  const source: ParticleEmitter = { ...emitter, limit: 4, life: [1,2], size: [.5,1.5], bursts: [[.2,40,1,0,1]] };
  const general = (value: ParticleEmitter): ParticleEmitter => ({...value,bursts:[...value.bursts,[4,0,1,0,1]]});

  it('keeps the original seeded tail of a retained burst without sampling the discarded births', () => {
    const imul = vi.spyOn(Math,'imul');
    try {
      const expected = particleSamples(general(source),color,1.8,59,2);
      const genericCalls = imul.mock.calls.length;
      imul.mockClear();
      const actual = particleSamples(source,color,1.8,59,2);
      const singleBurstCalls = imul.mock.calls.length;
      expect(actual).toEqual(expected);
      expect(actual).toHaveLength(4);
      expect(singleBurstCalls).toBeLessThan(genericCalls * .6);
    } finally { imul.mockRestore(); }
  });

  it('preserves ordinary limits before expiry and repeated ring rotation', () => {
    for (const ring of [0,2]) {
      const value = { ...source, ring, spin: 2, ringRange: [.25,.75] as [number,number] };
      for (const time of [.1999995,.2,1.8,2.1,4.2]) {
        expect(particleSamples(value,color,time,59,2)).toEqual(particleSamples(general(value),color,time,59,2));
      }
    }
  });
});
