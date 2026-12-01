import { takeBattleVisualHistory } from '../../runtime/ui/battle-visual-history';
import type { RuleState } from '../engine/protocol';
import type { EffectHistorySample } from './offscreen-battle-channel';

export function takeBattleTrailFrames(state: RuleState): EffectHistorySample[] {
  const frames: EffectHistorySample[] = [];
  for (const event of takeBattleVisualHistory(state)) {
    if (event.kind === 'trail-frame') frames.push({ fixedFrame: event.frame, models: event.models });
  }
  return frames;
}
