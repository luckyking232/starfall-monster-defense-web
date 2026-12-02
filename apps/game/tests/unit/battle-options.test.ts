import { describe, expect, it } from 'vitest';
import { resolvePlayerBattleOptions } from '../../src/platform/battle-options';

describe('player battle options', () => {
  it('uses the tested full desktop configuration at the ordinary entry', () => {
    const options = resolvePlayerBattleOptions('');
    expect(Object.fromEntries(options)).toEqual({
      world:'webgl', worldApi:'webgl2', worldBatch:'1', battleClock:'worker', clockWake:'message',
      worldPacket:'compact', worldPacketPool:'1', publishSteps:'4', publishMode:'step-pose',
      sourcePosePackets:'1', sourceFullPackets:'1', trailHistory:'delta', damageBatch:'1',
      damageCommands:'1', damageFlatten:'1', linearCatapult:'1', buffDispatch:'indexed',
      unitMaintenance:'lean', summonStorage:'weak', annisiCenterSnapshot:'1', audioImpactRepeats:'1',
      particleAgeCache:'1', rangeGeometry:'scalar', emptyTargetClear:'1', buffLedger:'linked',
      damageTimeline:'sampled', worldLink:'direct', renderOwner:'worker', effectInverse:'linked',
      buffTargetUidSnapshot:'1',
    });
  });

  it('keeps explicit overrides and diagnostics without turning off unrelated optimizations', () => {
    const options = resolvePlayerBattleOptions('?presentProbe=1&worldBatch=0&source=homepage');
    expect(options.get('worldBatch')).toBe('0');
    expect(options.get('worldLink')).toBe('direct');
    expect(options.get('presentProbe')).toBe('1');
    expect(options.get('source')).toBe('homepage');
  });

  it('isolates comparisons that deliberately supply their own engine configuration', () => {
    expect([...resolvePlayerBattleOptions('?battleProfile=custom&world=canvas')]).toEqual([
      ['battleProfile','custom'], ['world','canvas'],
    ]);
  });
});
