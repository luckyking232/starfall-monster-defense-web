import { describe, expect, it } from 'vitest';
import { ParticleAgeCache, canShareParticleSamples } from '../../src/presentation/particle-age-cache';
import { particleSamples, type ParticleEmitter } from '../../src/presentation/particle-sampling';

const source: ParticleEmitter = {
  delay:0, speed:1, life:[1,1], size:[1,1], rate:3, limit:8, duration:2, loop:true, world:true,
  ring:0, ringRange:[0,1], bursts:[[0,1,1,0,1]], startSpeed:1, gravity:.6, rotation:[0,0,0],
  spin:[{scale:1,keys:[[0,0,0,1],[1,1,1,0]]}],
};
const color = [1,.25,.5,1];
const counts = () => ({ hits:0, misses:0, ineligible:0 });

describe('cross-instance particle ages', () => {
  it('shares the original ordered samples at the exact age for the same authored layer and color', () => {
    const stats = counts(), cache = new ParticleAgeCache(stats), layer = {};
    const age = .5000000000000001;
    const first = cache.sample(layer, source, color, age, 501, 2);
    expect(first).toStrictEqual(particleSamples(source,color,age,900,7));
    expect(cache.sample(layer,source,color,age,900,7)).toBe(first);
    expect(cache.sample(layer,source,color,.5,900,7)).not.toBe(first);
    expect(cache.sample({},source,color,age,900,7)).not.toBe(first);
    expect(cache.sample(layer,source,[.7,.7,.7,1],age,900,7)).not.toBe(first);
    const zero = cache.sample(layer,source,color,0,1,0);
    expect(cache.sample(layer,source,color,-0,2,0)).not.toBe(zero);
    expect(stats).toEqual({hits:1,misses:6,ineligible:0});
  });

  it('uses the original instance-dependent path for authored random inputs', () => {
    const variants: Partial<ParticleEmitter>[] = [
      {life:[1,2]}, {size:[1,2]}, {minColor:[0,0,0,1]}, {bursts:[[0,1,1,0,.5]]}, {bursts:[[0,[0,3],1,0,1]]},
      {startSpeed:[.1,1]}, {gravity:[0,1]}, {rotation:[0,[0,1],0]}, {velocity:[0,0,[0,1]]}, {spinXY:[[0,1],0]},
      {noise:{strength:1,frequency:1,scroll:1,position:1,rotation:1,size:1}},
      {shape:{kind:0,radius:1,thickness:1,coneAngle:0,arc:360,scale:[1,1,1],position:[0,0,0],rotation:[0,0,0],randomDirection:0,sphericalDirection:0}},
      {tiles:[4,4,1],flipbook:{frame:1,start:0,cycles:1,row:null,randomRow:true}},
      {tiles:[4,4,1],flipbook:{frame:[0,1],start:0,cycles:1,row:0,randomRow:false}},
      {tiles:[4,4,1],flipbook:{frame:1,start:[0,1],cycles:1,row:0,randomRow:false}},
    ];
    const stats = counts(), cache = new ParticleAgeCache(stats);
    for (const fields of variants) {
      const emitter = { ...source,...fields }, layer = {};
      expect(canShareParticleSamples(emitter)).toBe(false);
      for (const id of [2,3]) expect(cache.sample(layer,emitter,color,.6,id,1)).toStrictEqual(particleSamples(emitter,color,.6,id,1));
    }
    expect(stats).toEqual({hits:0,misses:0,ineligible:variants.length*2});
  });

  it('evicts old ages across authored layers and declines to retain oversized sample lists', () => {
    const stats = counts(), cache = new ParticleAgeCache(stats), oldest = {};
    const first = cache.sample(oldest,source,color,.5,1,0);
    for (let index = 0; index < 512; index++) cache.sample({},source,color,.5,1,0);
    expect(cache.sample(oldest,source,color,.5,2,0)).not.toBe(first);
    const big: ParticleEmitter = { ...source, rate:0, limit:80, bursts:[[0,80,1,0,1]] }, layer = {};
    const many = cache.sample(layer,big,color,.5,1,0);
    expect(many.length).toBe(80);
    expect(cache.sample(layer,big,color,.5,2,0)).not.toBe(many);
    expect(stats.hits).toBe(0);
    const beforeReentry = cache.sample(oldest,source,color,.5,1,0);
    cache.clear();
    expect(cache.sample(oldest,source,color,.5,2,0)).not.toBe(beforeReentry);
  });
});
