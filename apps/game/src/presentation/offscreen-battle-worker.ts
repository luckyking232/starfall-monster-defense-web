import '../platform/mobile-builtins';
import { setWorkerAssetBase } from '../platform/assets';
import { createOffscreenBattleOwner } from './offscreen-battle-owner';
import type { BattleRenderReply, BattleRenderRequest } from './offscreen-battle-channel';

const scope = self as unknown as {
  postMessage(reply: BattleRenderReply, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<BattleRenderRequest>) => void) | null;
};
const receive = createOffscreenBattleOwner((reply, transfer) => transfer ? scope.postMessage(reply, transfer) : scope.postMessage(reply), setWorkerAssetBase);
scope.onmessage = event => receive(event.data);
