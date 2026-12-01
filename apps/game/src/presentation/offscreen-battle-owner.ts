import { NativeBattlefield } from './native-world';
import { decodeBattlePacket } from '../../runtime/ui/battle-packet';
import { DirectBattleSink, sameDirectBattle, type DirectToRender } from '../../runtime/ui/direct-battle-port';
import type { BattleRenderReply, BattleRenderRequest } from './offscreen-battle-channel';

/** The same receiver runs on a local MessagePort and in the render Worker. */
export function createOffscreenBattleOwner(send: (reply: BattleRenderReply, transfer?: Transferable[]) => void,
  configureBase?: (base: string) => void): (request: BattleRenderRequest) => void {
  let battlefield: NativeBattlefield | undefined;
  let preparedStage: number | undefined;
  let preparation = 0;
  let direct: DirectBattleSink | undefined;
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
          request.surface.addEventListener('webglcontextlost', () => direct?.setGraphicsLost(true));
          battlefield = new NativeBattlefield(undefined, true, {
            restored: () => {
              direct?.setGraphicsLost(false);
              send({ kind: 'restored', batching: battlefield!.batching, api:battlefield!.api });
            }, fail,
          }, request.surface, request.batchEffects, request.preferWebGL2, request.particleAgeCache, request.omitUnusedEffectInverse);
          break;
        case 'prefetch':
          void battlefield!.prefetchStage(request.stageId).catch(() => {});
          break;
        case 'prepare': {
          const current = ++preparation;
          preparedStage = undefined;
          void battlefield!.prepareStage(request.stageId).then(() => {
            if (!closed) {
              if (preparation === current) preparedStage = request.stageId;
              send({ kind: 'prepared', id: request.id, batching: battlefield!.batching, api:battlefield!.api });
            }
          }, fail);
          break;
        }
        case 'direct-port': {
          const { key, port, measured } = request;
          if (!battlefield || preparedStage !== key.stageId) { port.close(); break; }
          if (typeof globalThis.requestAnimationFrame !== 'function') {
            port.close();
            fail(new Error('The battlefield renderer cannot schedule animation frames.'));
            break;
          }
          direct?.retire();
          const sink = new DirectBattleSink(key, (message, transfer = []) => port.postMessage(message, transfer),
            (state, history, submitId) => {
              const trails = history.flatMap(event => event.kind === 'trail-frame' ? [event.models] : []);
              if (trails.length) battlefield!.ingestHistory(trails);
              return battlefield!.render(state, measured ? submitId : undefined) ? performance.timeOrigin + performance.now() : undefined;
            }, receipt => send({ kind:'direct-drawn', receipt }), paint => {
              const frame = globalThis.requestAnimationFrame(paint);
              return () => globalThis.cancelAnimationFrame(frame);
            });
          direct = sink;
          port.onmessage = ({data}: MessageEvent<DirectToRender>) => {
            if (!data?.key) return;
            sink.receive(data);
            if (data.kind === 'end' && sameDirectBattle(key,data.key)) {
              port.close();
              if (direct === sink) direct = undefined;
            }
          };
          port.onmessageerror = () => fail(new Error('Direct battlefield data was unreadable'));
          break;
        }
        case 'retire-direct': {
          if (direct && sameDirectBattle(direct.key, request.key)) { direct.retire(); direct = undefined; }
          break;
        }
        case 'direct-suspend': {
          if (direct && sameDirectBattle(direct.key,request.key)) direct.setSuspended(request.suspended);
          break;
        }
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
        case 'reset': preparation++; preparedStage = undefined; direct?.retire(); direct=undefined; battlefield!.reset(); break;
        case 'dispose': closed = true; direct?.retire(); direct=undefined; battlefield?.dispose(); break;
      }
    } catch (error) { fail(error); }
  };
}
