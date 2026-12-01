import { particleSamples, type ParticleEmitter, type ParticleSample, type ParticleSpawnCache } from './particle-sampling';

function fixedCurve(curve: ParticleEmitter['startSpeed'] | undefined): boolean {
  return curve === undefined || typeof curve === 'number' || typeof curve[0] !== 'number' || Object.is(curve[0], curve[1]);
}

/** A sample may outlive its instance only when every authored random input is fixed. */
export function canShareParticleSamples(emitter: ParticleEmitter): boolean {
  if (emitter.shape || emitter.noise || emitter.minColor || emitter.flipbook?.randomRow ||
    !Object.is(emitter.life[0], emitter.life[1]) || !Object.is(emitter.size[0], emitter.size[1]) ||
    (emitter.trail && emitter.trail.ratio !== 1) ||
    emitter.bursts.some(([, count, , , chance]) => chance !== 1 || !fixedCurve(count))) return false;

  return [emitter.startSpeed, emitter.gravity, ...emitter.rotation, ...(emitter.velocity ?? []), emitter.velocityModifier,
    emitter.velocityLimit?.magnitude, emitter.velocityLimit?.drag, ...(emitter.velocityLimit?.axes ?? []),
    ...(emitter.sizeOverLife ?? []), emitter.spin, ...(emitter.spinXY ?? []), ...(emitter.custom ?? []),
    emitter.flipbook?.frame, emitter.flipbook?.start, emitter.trail?.life, emitter.trail?.width].every(fixedCurve);
}

const negativeZero = Symbol('negative particle age zero');
type Age = number | typeof negativeZero;
type Samples = Map<Age, readonly ParticleSample[]>;
interface LayerSamples { emitter: ParticleEmitter; color: number[]; ages: Samples | undefined }
export interface ParticleAgeStats { hits: number; misses: number; ineligible: number }

const ageCapacity = 512;
const particleCapacityPerAge = 64;

export class ParticleAgeCache {
  private readonly layers = new WeakMap<object, LayerSamples>();
  private readonly ages: Array<{ samples: Samples; age: Age } | undefined> = new Array(ageCapacity);
  private next = 0;

  constructor(private readonly stats?: ParticleAgeStats) {}

  clear(): void {
    for (const entry of this.ages) entry?.samples.clear();
    this.ages.fill(undefined);
    this.next = 0;
  }

  sample(layer: object, emitter: ParticleEmitter, color: number[], seconds: number, instance: number, index: number,
    spawns?: ParticleSpawnCache): readonly ParticleSample[] {
    let group = this.layers.get(layer);
    if (!group || group.emitter !== emitter || group.color !== color) {
      group = { emitter, color, ages: canShareParticleSamples(emitter) ? new Map() : undefined };
      this.layers.set(layer, group);
    }
    const samples = group.ages;
    if (!samples || !Number.isFinite(seconds)) {
      if (this.stats) this.stats.ineligible++;
      return particleSamples(emitter, color, seconds, instance, index, spawns);
    }

    // Map normally merges the two zero values, including for the source age.
    const age = Object.is(seconds, -0) ? negativeZero : seconds;
    const cached = samples.get(age);
    if (cached) {
      if (this.stats) this.stats.hits++;
      return cached;
    }
    if (this.stats) this.stats.misses++;
    const result = particleSamples(emitter, color, seconds, instance, index, spawns);
    if (result.length <= particleCapacityPerAge) {
      const old = this.ages[this.next];
      old?.samples.delete(old.age);
      this.ages[this.next] = { samples, age };
      this.next = (this.next + 1) % this.ages.length;
      samples.set(age, result);
    }
    return result;
  }
}
