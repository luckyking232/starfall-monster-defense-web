import { decodeBattlePacket } from '../../runtime/ui/battle-packet';
import { BattleSourcePoseDecoder } from '../../runtime/ui/battle-source-pose-wire';
import type { DirectToRender } from '../../runtime/ui/direct-battle-port';
import type { BattleRenderRequest } from '../../src/presentation/offscreen-battle-channel';
import type { RuleState } from '../../src/engine/protocol';

export function describeWorld(world: RuleState) {
  const cast = world.units.filter(unit => unit.cardId >= 78000101 && unit.cardId <= 78000105 && unit.model);
  const enemies = cast.length ? world.units.filter(unit => unit.camp !== cast[0]!.camp && unit.model) : [];
  return {
    stage:world.stageId, frame:world.fixedFrame, wave:world.curMonsterWave, kills:world.killEnemyCount,
    exp:world.curExp, level:world.curLevel, hp:world.selfHp, maxHp:world.selfMaxHp, map:world.background?.path ?? null,
    cast:cast.map(unit => ({ id:unit.cardId, x:unit.x, y:unit.y, model:unit.model!.path })),
    enemies:enemies.length, enemyIds:[...new Set(enemies.map(unit => unit.cardId))], projectiles:world.bullets?.length ?? 0,
  };
}

export type Stage18World = ReturnType<typeof describeWorld>;
export type Stage18ProbeReply = {kind:'stage18-native-world'; world:Stage18World} | {kind:'stage18-probe-error'; message:string};

const scope = globalThis as unknown as {
  addEventListener(type:'message', listener:(event:MessageEvent<BattleRenderRequest>)=>void):void;
  postMessage(reply:Stage18ProbeReply):void;
};

// The drawing Worker receives its own transferred port. Register before the owner consumes and returns the buffers.
if (typeof self !== 'undefined') scope.addEventListener('message', ({data}) => {
  if (data.kind !== 'direct-port' || data.key.stageId !== 78000018) return;
  const decoder = new BattleSourcePoseDecoder();
  let sampledFrame = -5;
  data.port.addEventListener('message', ({data: message}:MessageEvent<DirectToRender>) => {
    if (message.kind !== 'pose') return;
    const {pose} = message;
    try {
      const world = pose.packetKind === 'source-journal' ? decoder.decode(pose.packet,pose.packetBytes) :
        decodeBattlePacket(pose.packet,pose.packetBytes);
      if (world.fixedFrame < sampledFrame + 5) return;
      sampledFrame = world.fixedFrame;
      scope.postMessage({kind:'stage18-native-world',world:describeWorld(world)});
    } catch (error) {
      scope.postMessage({kind:'stage18-probe-error',message:String(error)});
    }
  });
});
