import type { RuleState } from '../engine/protocol';
import type { Point3 } from './orthographic';

export const MAX_INTERPOLATION_DELAY_MS = 1000 / 30;

export interface PublishedBattlePose {
  state: RuleState;
  /** Last completed rule step on the browser epoch clock. */
  at: number;
  publishedAt: number;
  battleEpoch: number;
  publishSteps: number;
}

interface UnitMotion {
  index: number;
  position: Point3;
}

export interface BattlePosePair {
  previous: PublishedBattlePose;
  latest: PublishedBattlePose;
  delayMs: number;
  moving: readonly UnitMotion[];
}

export interface BattlePoseSample {
  state: RuleState;
  displayFrame: number;
  poseAt: number;
  delayMs: number;
}

function samePoint(a: Point3 | undefined, b: Point3 | undefined): boolean {
  return a === b || (!!a && !!b && a.x === b.x && a.y === b.y && a.z === b.z);
}

function hasFreeze(state: RuleState): boolean {
  return state.effects?.some(effect => effect.path.endsWith('/minigame022_10000118_frost.prefab')) ?? false;
}

export function battlePosePair(previous: PublishedBattlePose, latest: PublishedBattlePose): BattlePosePair | undefined {
  const a = previous.state, b = latest.state;
  const span = latest.at - previous.at;
  const delivery = latest.publishedAt - previous.publishedAt;
  if (previous.battleEpoch !== latest.battleEpoch || previous.publishSteps !== 2 || latest.publishSteps !== 2 ||
      !(span > 0 && span <= MAX_INTERPOLATION_DELAY_MS) || !(delivery > 0 && Number.isFinite(delivery)) ||
      b.fixedFrame - a.fixedFrame !== 2 || a.stageId !== b.stageId || a.speedIndex !== 2 || b.speedIndex !== 2 ||
      a.paused || b.paused || a.terminal || b.terminal || a.choice || b.choice ||
      a.killEnemyCount !== b.killEnemyCount || a.selfHp !== b.selfHp || a.curLevel !== b.curLevel ||
      a.units.length !== b.units.length || hasFreeze(a) || hasFreeze(b)) return undefined;

  const previousUnits = new Map(a.units.map(unit => [unit.uid, unit]));
  const moving: UnitMotion[] = [];
  for (const [index, unit] of b.units.entries()) {
    const oldUnit = previousUnits.get(unit.uid);
    if (!oldUnit || oldUnit.cardId !== unit.cardId || oldUnit.camp !== unit.camp) return undefined;
    const old = oldUnit.model, model = unit.model;
    if (oldUnit.stateName !== 'MOVE' || unit.stateName !== 'MOVE' || oldUnit.flipped !== unit.flipped ||
        !old || !model || model.instance === undefined || old.instance !== model.instance ||
        old.path !== model.path || !model.clip || old.clip !== model.clip || !(old.time < model.time) ||
        old.order !== model.order || old.position.z !== model.position.z ||
        !samePoint(old.scale, model.scale) || !samePoint(old.right, model.right)) continue;
    if (old.position.x !== model.position.x || old.position.y !== model.position.y) moving.push({ index, position: old.position });
  }
  return moving.length ? { previous, latest, moving, delayMs: Math.min(span, delivery) } : undefined;
}

/** At or after the latest endpoint the normal authoritative draw takes over. */
export function sampleBattlePose(pair: BattlePosePair, now: number): BattlePoseSample | undefined {
  const { previous, latest, delayMs } = pair;
  const poseAt = now - delayMs;
  if (now < latest.publishedAt || !(poseAt > previous.at && poseAt < latest.at)) return undefined;
  const phase = (poseAt - previous.at) / (latest.at - previous.at);
  const state = latest.state;
  const units = state.units.slice();
  for (const { index, position: from } of pair.moving) {
    const unit = units[index]!;
    const model = unit.model!;
    const to = model.position;
    const position = { x: from.x + (to.x - from.x) * phase, y: from.y + (to.y - from.y) * phase, z: to.z };
    units[index] = { ...unit, model: { ...model, position } };
  }
  return { state: { ...state, units }, displayFrame: previous.state.fixedFrame + phase * 2, poseAt, delayMs };
}
