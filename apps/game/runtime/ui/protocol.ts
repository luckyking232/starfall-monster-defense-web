import type { BattlePublishMode, BattlePublishSteps } from '../../src/platform/foreground-clock';
import type { DirectBattleKey } from './direct-battle-port';

export const UI_PROTOCOL = 'starfall.monster-defense.original-ui/1';

export interface UiControllerState {
  pages: { id: string; name: string }[];
  selected: number;
}

export interface UiTreeNode {
  id: number;
  name: string;
  type: string;
  objectType: string;
  packageId: string;
  componentId: string;
  refName?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
  touchable: boolean;
  text?: string;
  url?: string;
  controllers: Record<string, UiControllerState>;
  children: UiTreeNode[];
  source?: unknown;
  list?: { numItems: number; defaultItem: string | null; scrollX: number };
  transitions?: unknown[];
  clickHandlerCount: number;
}

export type UiOp =
  | { op: 'set'; id: number; key: string; value: string | number | boolean }
  | { op: 'damage-popups'; id: number; start: number; count: number }
  | { op: 'controller'; id: number; name: string; index: number }
  | { op: 'list-items'; id: number; items: UiTreeNode[] }
  | { op: 'list-add'; id: number; item: UiTreeNode }
  | { op: 'list-clear'; id: number }
  | { op: 'list-trim'; id: number; count: number }
  | { op: 'child-add'; id: number; item: UiTreeNode }
  | { op: 'child-remove'; id: number }
  | { op: 'transition-play'; id: number; name: string; playId: number; labels?: string[]; scaled?: boolean }
  | { op: 'transition-stop'; id: number; name: string }
  | { op: 'center'; id: number; x: number; y: number }
  | { op: 'scroll'; id: number; x: number }
  | { op: 'click-handlers'; id: number; count: number };

export type EndlessRunOrigin = Pick<import('../../src/platform/progress').EndlessRecord, 'source' | 'endedBy'>;

export interface UiStressLoadoutReport {
  upgrades: number;
  cards: {
    id: number;
    skills: {
      id: number;
      unlocked: boolean;
      options: { id: number; level: number; maxLevel?: number }[];
    }[];
  }[];
}

export type UiBattleControl = 'click' | 'shown' | 'transition' | 'presentation-ready' | 'environment' | 'debug-level' | 'start-stress' | 'finish-stress';
export type UiBuffDispatch = 'original' | 'indexed';

export type UiEvent =
  | { name: 'start-battle'; stageId: number; stress?: true; battleEpoch?: number }
  | { name: 'stress-loadout'; report: UiStressLoadoutReport }
  | { name: 'linear-catapult-used' }
  | { name: 'annisi-center-snapshot-used'; centers: number }
  | { name: 'buff-target-uid-snapshot-used'; buffId: 78040521 | 78040522; targetCount: number }
  | { name: 'range-geometry-used'; route: 'circle' | 'rect'; frame: number }
  | { name: 'buff-ledger-used'; route: 'remove' | 'snapshot' | 'fallback'; frame: number }
  | { name: 'unit-maintenance-used'; frame: number; summonSlots: number }
  | { name: 'empty-target-clear-used'; frame: number; units: number }
  | { name: 'summon-storage-used'; frame: number; uid: number }
  | { name: 'buff-dispatch-used'; route: 'bullet' | 'timed'; frame: number }
  | { name: 'battle-close'; battleEpoch?: number }
  | ({ name: 'world'; state: import('../../src/engine/protocol').RuleState; battleEpoch?: number; stateAt?: number; eventSequence?: number } & UiWorldPublication)
  | { name: 'visual-history'; battleEpoch: number; events: import('./battle-visual-history').BattleVisualEvent[] }
  | { name: 'visual-history-reset'; battleEpoch: number; baseSequence: number }
  | ({ name: 'world-direct-published'; battleEpoch: number; frame: number; paused: boolean; speedIndex: number | null;
      stateAt: number; eventSequence: number; wireBytes: number; trailDelta: boolean;
      pooled: boolean; ownerReturns: number; forwarded: number; superseded: number } & UiWorldPublication)
  | { name: 'direct-render-fallback'; key: DirectBattleKey; reason: string }
  | { name: 'direct-render-ready'; key: DirectBattleKey }
  | { name: 'clear-earned'; stageId: number; assisted?: true }
  | { name: 'progress-save-failed'; endless?: true }
  | { name: 'settlement'; stageId: number; frame: number; win: boolean; loss: boolean; wave: number; kills: number; endless?: EndlessRunOrigin }
  | { name: 'endless-record'; newRecord: boolean; runId: string; source: EndlessRunOrigin['source'] }
  | { name: 'endless-record-change' }
  | { name: 'audio-play'; id: number; kind: 'bgm' | 'sfx'; path: string; frame?: number; emitter?: number }
  | { name: 'audio-stop'; id: number | 'bgm' }
  | { name: 'audio-speed'; speed: number }
  | { name: 'battle-clock'; timeScale: number; at: number }
  | { name: 'rule-steps'; battleEpoch: number; firstStep: number; completedAt: number[] }
  | { name: 'rule-reference'; battleEpoch: number; at: number; step: number; ready: boolean; timeScale: number; target: number; closed: boolean }
  | { name: 'rule-control'; battleEpoch: number; inputSequence: number; step: number; at: number; control: UiBattleControl; timeScale: number; applied: boolean }

  | { name: 'warn-tips'; text: string }
  | { name: 'souvenir'; kind: 'gift' | 'task' | 'return' }
  | { name: 'item-tips'; itemId: number }
  | { name: 'item-rewards' }
  | { name: 'module-group'; group: string }
  | { name: 'unsupported'; capability: string; detail: string }
  | { name: 'stale-dropped'; what: string }
  | { name: 'log'; text: string };

interface Envelope {
  protocol: typeof UI_PROTOCOL;
  session: string;
  battleEpoch?: number;
}

export interface UiReadyMessage extends Envelope {
  type: 'ready';
  clockWake?: 'message' | 'timer';
  linearCatapult?: boolean;
  annisiCenterSnapshot?: boolean;
  buffTargetUidSnapshot?: boolean;
  rangeGeometry?: 'original' | 'scalar';
  buffLedger?: 'original' | 'linked';
  unitMaintenance?: 'lean' | 'original';
  emptyTargetClear?: boolean;
  summonStorage?: 'strong' | 'weak';
  buffDispatch?: UiBuffDispatch;
  requestId: number;
  entryPoint: string;
  windows: string[];
  excludedCapabilities: string[];
}

export interface UiOpenMessage extends Envelope {
  type: 'open';
  window: string;
  rootId: number;
  tree: UiTreeNode;
}

export interface UiOpsMessage extends Envelope {
  type: 'ops';
  ops: UiOp[];
  damage?: Float64Array<ArrayBuffer>;
}

export interface UiCloseMessage extends Envelope {
  type: 'close';
  window: string;
}

export interface UiEventMessage extends Envelope {
  type: 'event';
  event: UiEvent;
}

export interface UiAudioImpactRepeatsMessage extends Envelope {
  type: 'audio-impact-repeats';
  path: string;
  frame: number;
  hits: readonly (readonly [id: number, emitter?: number])[];
}

export interface UiVisualPacketMessage extends Envelope {
  type: 'visual-packet';
  battleEpoch: number;
  visualSequence: number;
  rows: string;
}

export interface UiWorldPublication {
  publishSteps?: BattlePublishSteps;
  publishMode?: BattlePublishMode;
  publicationKind?: 'full' | 'pose';
  publishedAt?: number;
  packetKind?: 'step-pose' | 'source-journal';
  wireBytes?: number;
  stepPoseCost?: { bytes: number; captureMs: number; copyMs: number; sourceMs?: number; decodeMs?: number };
}

export interface UiWorldPacketMessage extends Envelope, UiWorldPublication {
  type: 'world-packet';
  packet: ArrayBuffer;
  packetBytes?: number;
  leaseId?: number;
  battleEpoch: number;
  stateAt: number;
  eventSequence: number;
  visualSequence: number;
}

export interface UiLevelUpResult {
  applied: boolean;
  text: string;
}

export interface UiSettledMessage extends Envelope {
  type: 'settled';
  requestId: number;
  levelUp?: UiLevelUpResult;
  moreSteps?: true;
}

export interface UiErrorMessage {
  protocol: typeof UI_PROTOCOL;
  session?: string;
  type: 'error';
  requestId?: number;
  code: string;
  message: string;
  diagnostic?: { phase: string; stack?: string };
}

export function redactUiDiagnosticText(text: string): string {
  return text.replace(/\b(?:blob:|data:|file:\/\/|wasm:)[^\s<>"'()]+/gi, address => {
    const position = address.match(/(?::\d+:\d+|:wasm-function\[\d+\]:0x[\da-f]+)$/i)?.[0] ?? '';
    return '[地址省略]' + position;
  })
    .replace(/(\bhttps?:\/\/)[^\s/@]+@/gi, '$1')
    .replace(/((?:\bhttps?:\/\/|(?:^|[\s('"=])(?:\.{1,2}\/|\/|assets\/))[^\s<>"'?#]*)[?#][^\s<>"'()]*/gi, '$1');
}

export interface UiDisposedMessage extends Envelope {
  type: 'disposed';
  requestId: number;
}

export type UiHostMessage =
  | (Envelope & { type: 'startup'; percent: number; phase: string })
  | UiReadyMessage
  | UiOpenMessage
  | UiOpsMessage
  | UiCloseMessage
  | UiEventMessage
  | UiAudioImpactRepeatsMessage
  | UiVisualPacketMessage
  | UiWorldPacketMessage
  | UiSettledMessage
  | UiErrorMessage
  | UiDisposedMessage;

export interface UiInitRequest {
  protocol: typeof UI_PROTOCOL;
  type: 'init';
  requestId: number;
  baseUrl?: string;
  activityStartStamp: number;
  serverNowStamp: number;
  clearedStageIds?: readonly number[];
  assistedStageIds?: readonly number[];
  allUnlocked?: boolean;
  gameplay?: boolean;
  ruleTelemetry?: boolean;
  workerBattleClock?: boolean;
  clockWake?: 'message' | 'timer';
  publishSteps?: BattlePublishSteps;
  publishMode?: BattlePublishMode;
  sourcePosePackets?: boolean;
  sourceFullPackets?: boolean;
  semanticDamage?: boolean;
  damageCommands?: boolean;
  audioImpactRepeats?: boolean;
  linearCatapult?: boolean;
  annisiCenterSnapshot?: boolean;
  buffTargetUidSnapshot?: boolean;
  scalarRangeGeometry?: boolean;
  linkedBuffLedger?: boolean;
  leanUnitMaintenance?: boolean;
  emptyTargetClear?: boolean;
  weakSummonStorage?: boolean;
  buffDispatch?: UiBuffDispatch;
  compactWorldPackets?: boolean;
  trailHistoryDelta?: boolean;
  worldPacketPool?: boolean;
  directBattleRender?: boolean;
}

export interface UiWorldPacketReturn extends Envelope {
  type: 'return-world-packet';
  leaseId: number;
  packet: ArrayBuffer;
}

export type UiDirectRenderRequest = { protocol: typeof UI_PROTOCOL; key: DirectBattleKey } & (
  | { type: 'bind-direct-render'; port: MessagePort; submitSeed: number }
  | { type: 'unbind-direct-render' }
);

export interface UiClickRequest {
  protocol: typeof UI_PROTOCOL;
  type: 'click';
  requestId: number;
  session: string;
  componentId: number;
  battleEpoch?: number;
}

export interface UiDisposeRequest {
  protocol: typeof UI_PROTOCOL;
  type: 'dispose';
  requestId: number;
}

export interface UiPresentationRequest {
  protocol: typeof UI_PROTOCOL;
  type: 'presentation';
  session: string;
  requestId: number;
  battleEpoch?: number;
  signal: { kind: 'shown'; rootId: number } | { kind: 'transition'; playId: number; label?: string }
    | { kind: 'tick'; ms: number; stepBudget?: number; resume?: boolean; timeScale?: number } | { kind: 'background' } | { kind: 'debug-level' }
    | { kind: 'presentation-ready' } | { kind: 'environment'; hidden: boolean; settings: boolean }
    | { kind: 'start-stress' } | { kind: 'finish-stress' }
    | { kind: 'progress'; clearedStageIds: number[]; assistedStageIds: number[] };
}

export type UiClientRequest = UiInitRequest | UiClickRequest | UiPresentationRequest | UiDisposeRequest | UiWorldPacketReturn | UiDirectRenderRequest;
