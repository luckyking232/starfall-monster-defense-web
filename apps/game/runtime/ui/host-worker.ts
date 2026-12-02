import '../../src/platform/mobile-builtins';
import { createOriginalUiHost, type OriginalUiHost } from './host';
import { redactUiDiagnosticText, UI_PROTOCOL, type UiClientRequest, type UiDirectRenderRequest, type UiErrorMessage, type UiHostMessage } from './protocol';
import { MessageWake } from './worker-wake';
import { AudioImpactTransport } from './audio-impact-transport';

const scope = self as unknown as {
  location: Location;
  postMessage(message: UiHostMessage, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent) => void) | null;
};

let host: OriginalUiHost | null = null;
let serial: Promise<void> = Promise.resolve();
let battleTimer: ReturnType<typeof setTimeout> | undefined;
let dueWake: MessageWake | undefined;
let advancingBattle = false;
let battleFailed = false;
let audioImpacts: AudioImpactTransport | undefined;

function postDirect(message: UiHostMessage, transfer?: Transferable[]): void {
  if (transfer) scope.postMessage(message,transfer);
  else scope.postMessage(message);
}

function post(message: UiHostMessage, transfer?: Transferable[]): void {
  if (audioImpacts) audioImpacts.send(message,transfer);
  else postDirect(message,transfer);
}

function scheduleBattle(): void {
  const delay = battleFailed ? null : host?.battleTickDelay() ?? null;
  if (delay === null) {
    clearTimeout(battleTimer);
    battleTimer = undefined;
    dueWake?.cancel();
  } else if (battleTimer === undefined && !dueWake?.pending && !advancingBattle) {
    const advance = () => {
      battleTimer = undefined;
      advancingBattle = true;
      const scheduledHost = host;
      enqueue('battle-clock', async () => {
        try {
          if (scheduledHost === host) await host?.advanceBattle();
        } catch (error) {
          battleFailed = true;
          throw error;
        } finally {
          advancingBattle = false;
        }
      });
    };
    if (delay <= 0 && dueWake) dueWake.request(advance);
    else battleTimer = setTimeout(advance, delay);
  }
}

function enqueue(phase: string, run: () => Promise<void>): void {
  serial = serial.then(run).catch((error) => {
    post(errorMessage(error, phase));
  }).then(() => {
    audioImpacts?.flush();
    scheduleBattle();
  });
}

function errorMessage(error: unknown, phase: string, requestId?: number): UiErrorMessage {
  const err = error as (Error & { code?: string }) | null | undefined;
  const stack = typeof err?.stack === 'string' ? redactUiDiagnosticText(err.stack.slice(0, 2400)).split('\n', 12).join('\n') : undefined;
  const message: UiErrorMessage = {
    protocol: UI_PROTOCOL,
    type: 'error',
    code: err?.code ?? 'ui-host-failed',
    message: err?.message ?? String(error),
    diagnostic: { phase, ...(stack && { stack }) },
  };
  if (host) message.session = host.session;
  if (requestId !== undefined) message.requestId = requestId;
  return message;
}

function validStamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

async function handle(message: Exclude<UiClientRequest, { type: 'return-world-packet' } | UiDirectRenderRequest>): Promise<void> {
  if (message?.protocol !== UI_PROTOCOL) return;
  const { type, requestId } = message;
  try {
    if (type === 'init') {
      dueWake?.close();
      dueWake = message.workerBattleClock && message.clockWake === 'message' ? new MessageWake() : undefined;
      battleFailed = false;
      if (host) {
        await host.dispose();
        host = null;
      }
      audioImpacts?.flush();
      audioImpacts = undefined;
      if (!validStamp(message.activityStartStamp)) {
        const error = new Error('activityStartStamp (seconds) must be provided by the caller') as Error & { code?: string };
        error.code = 'bad-time';
        throw error;
      }
      if (!validStamp(message.serverNowStamp)) {
        const error = new Error('serverNowStamp (seconds) must be provided by the caller (platform time)') as Error & { code?: string };
        error.code = 'bad-time';
        throw error;
      }
      const baseUrl = typeof message.baseUrl === 'string' ? message.baseUrl : new URL('./', scope.location.href).href;
      const base = new URL(baseUrl);
      if (base.origin !== scope.location.origin) {
        const error = new Error('Runtime must share the app origin') as Error & { code?: string };
        error.code = 'runtime-origin';
        throw error;
      }
      const impactTransport = message.audioImpactRepeats ? new AudioImpactTransport(postDirect) : undefined;
      audioImpacts = impactTransport;
      host = createOriginalUiHost({
        postMessage: (outgoing, transfer) => {
          if (outgoing.type === 'ready') post({...outgoing,clockWake:dueWake ? 'message' : 'timer'});
          else post(outgoing, transfer);
        },
        ...(impactTransport && {flushAudioImpacts:() => impactTransport.flush()}),
        runtimeBase: base.href,
        activityStartStamp: message.activityStartStamp,
        serverNowStamp: message.serverNowStamp,
        clearedStageIds: message.clearedStageIds ?? [],
        assistedStageIds: message.assistedStageIds ?? [],
        allUnlocked: message.allUnlocked === true,
        gameplay: message.gameplay === true,
        ruleTelemetry: message.ruleTelemetry === true,
        workerBattleClock: message.workerBattleClock === true,
        ...(message.publishSteps === 2 || message.publishSteps === 4 ? { publishSteps: message.publishSteps } : {}),
        publishMode: message.publishMode === 'pose' || message.publishMode === 'step-pose' ? message.publishMode : 'full',
        sourcePosePackets: message.sourcePosePackets === true,
        sourceFullPackets: message.sourceFullPackets === true,
        semanticDamage: message.semanticDamage === true,
        damageCommands: message.damageCommands === true,
        linearCatapult: message.linearCatapult === true,
        annisiCenterSnapshot: message.annisiCenterSnapshot === true,
        buffTargetUidSnapshot: message.buffTargetUidSnapshot === true,
        scalarRangeGeometry: message.scalarRangeGeometry === true,
        linkedBuffLedger: message.linkedBuffLedger === true,
        leanUnitMaintenance: message.leanUnitMaintenance === true,
        emptyTargetClear: message.emptyTargetClear === true,
        weakSummonStorage: message.weakSummonStorage === true,
        buffDispatch: message.buffDispatch === 'indexed' ? 'indexed' : 'original',
        compactWorldPackets: message.compactWorldPackets === true,
        serializedVisuals: message.compactWorldPackets === true,
        trailHistoryDelta: message.trailHistoryDelta === true,
        worldPacketPool: message.worldPacketPool === true,
        directBattleRender: message.directBattleRender === true,
      });
      await host.init(requestId);
      return;
    }
    if (type === 'click') {
      if (!host) {
        const error = new Error('ui host is not initialised') as Error & { code?: string };
        error.code = 'not-ready';
        throw error;
      }
      const target = host;
      await target.runBattleControl(requestId, message.battleEpoch, 'click',
        () => target.click(requestId, message.session, message.componentId));
      return;
    }
    if (type === 'presentation') {
      if (!host) throw new Error('UI host is not initialised');
      const target = host;
      const { kind } = message.signal;
      const present = () => target.present(requestId, message.session, message.signal);
      if (kind === 'progress' || kind === 'tick' || kind === 'background' ||
          (message.signal.kind === 'transition' && message.signal.playId < 0)) await present();
      else await target.runBattleControl(requestId, message.battleEpoch, kind, present);
      return;
    }
    if (type === 'dispose') {
      dueWake?.close();
      dueWake = undefined;
      if (host) {
        await host.dispose(requestId);
        host = null;
      } else {
        post({ protocol: UI_PROTOCOL, session: '', type: 'disposed', requestId });
      }
      audioImpacts?.flush();
      audioImpacts = undefined;
      return;
    }
    const error = new Error(`Unknown request: ${String(type)}`) as Error & { code?: string };
    error.code = 'bad-action';
    throw error;
  } catch (error) {
    const phase = type === 'presentation' && message.signal?.kind ? `presentation.${message.signal.kind}` : type;
    post(errorMessage(error, phase, requestId));
  }
}

scope.onmessage = (event) => {
  const message = event.data as UiClientRequest;
  if (message?.type === 'return-world-packet') {
    if (message.protocol === UI_PROTOCOL) host?.returnWorldPacket(message.session, message.leaseId, message.packet);
  } else if (message?.type === 'bind-direct-render' || message?.type === 'unbind-direct-render') {
    enqueue(message.type, async () => {
      if (message.protocol !== UI_PROTOCOL) return;
      if (message.type === 'bind-direct-render') {
        if (host) host.bindDirectRender(message.key, message.port, message.submitSeed);
        else message.port.close();
      } else host?.unbindDirectRender(message.key);
    });
  } else enqueue('request', () => handle(message));
};
