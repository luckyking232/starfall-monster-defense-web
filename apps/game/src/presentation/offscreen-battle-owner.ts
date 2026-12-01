import { NativeBattlefield } from './native-world';
import { decodeBattlePacket } from '../../runtime/ui/battle-packet';
import type { BattleRenderReply, BattleRenderRequest } from './offscreen-battle-channel';

/** The same receiver runs on a local MessagePort and in the render Worker. */
export function createOffscreenBattleOwner(send: (reply: BattleRenderReply, transfer?: Transferable[]) => void,
  configureBase?: (base: string) => void): (request: BattleRenderRequest) => void {
  let battlefield: NativeBattlefield | undefined;
  let closed = false;
  const fail = (reason: unknown) => {
    if (!closed) send({ kind: 'failed', message: reason instanceof Error ? reason.message : String(reason) });
  };

  return request => {
    if (closed) return;
    try {
      switch (request.kind) {
        case 'init':
          configureBase?.(request.baseUrl);
          battlefield = new NativeBattlefield(undefined, true, {
            restored: () => send({ kind: 'restored', batching: battlefield!.batching, api:battlefield!.api }), fail,
          }, request.surface, request.batchEffects, request.preferWebGL2);
          break;
        case 'prepare':
          void battlefield!.prepareStage(request.stageId).then(() => {
            if (!closed) send({ kind: 'prepared', id: request.id, batching: battlefield!.batching, api:battlefield!.api });
          }, fail);
          break;
        case 'economy': battlefield!.setEconomy(request.enabled); break;
        case 'draw': {
          let at: number | undefined;
          const returnedPacket = request.packetBytes !== undefined ? request.packet : undefined;
          try {
            if (request.history) battlefield!.ingestHistory(request.history);
            const state = request.packet ? decodeBattlePacket(request.packet, request.packetBytes) : request.state;
            if (battlefield!.render(state, request.markerId)) at = performance.timeOrigin + performance.now();
          } finally {
            const reply = { kind: 'drawn' as const, id: request.id, ...(at !== undefined && { at }) };
            if (returnedPacket) send({ ...reply, returnedPacket }, [returnedPacket]);
            else send(reply);
          }
          break;
        }
        case 'reset': battlefield!.reset(); break;
        case 'dispose': closed = true; battlefield?.dispose(); break;
      }
    } catch (error) { fail(error); }
  };
}
