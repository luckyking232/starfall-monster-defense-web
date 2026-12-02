import { battleOptions } from './platform/battle-options';
import { ACTIVITY_START_STAMP, getStage, isStageUnlocked, STAGES } from './content/stages';
import { ProgressStore } from './platform/progress';
import { scopedStorage } from './platform/channel';
import { installViewportTracking } from './platform/viewport';
import { createBattlefield, type Battlefield } from './presentation/offscreen-world';
import { battlePosePair, sampleBattlePose, type BattlePosePair, type PublishedBattlePose } from './presentation/battle-interpolation';
import { ConfirmedPoseQueue } from './presentation/confirmed-pose-queue';
import { WorldFrameTime } from './presentation/world-frame-time';
import { ForegroundClock } from './platform/foreground-clock';
import { StressSession } from './presentation/stress-session';
import { StressReport } from './ui/stress-report';
import type { RuleState } from './engine/protocol';
import { BattleAudio } from './presentation/battle-audio';
import { LoadingEffect } from './presentation/loading-effect';
import { OriginalUiClient, UiHostError } from './ui/client';
import { OriginalUiWindow } from './ui/original-window';
import { element } from './scenes/dom';
import { WebSettings } from './ui/web-settings';
import { appendBattleFailureDiagnostic, BattleWait, prepareBattleResource } from './ui/battle-wait';
import { EndlessRecordView } from './ui/endless-record-view';
import type { UiEvent, UiStressLoadoutReport } from '../runtime/ui/protocol';
import type { DirectDrawReceipt } from '../runtime/ui/direct-battle-port';
import { showStartup, finishStartup, failStartup } from './app/startup';
import './styles/main.css';

const names: Record<string,string> = {
  Activity17MiniGame2MainWindow: '魔物抵御战活动主页',
  Activity17MiniGameChoice2Window: '选择关卡',
  MiniGameBattleUIWindow: '魔物抵御战战场',
  MiniGameSkillChoiceWindow: '选择强化',
  MiniGameBattlePauseWindow: '战斗暂停',
  MiniGameBattleExitWindow: '确认退出战斗',
  MiniGameBattleEndWindow: '战斗结算',
  BattleLoadingWindow: '战斗加载中',
};

const loadingWindow = [['Loading', 'BattleLoadingWindow']] as const;
const battleWindows = [
  ['ActivityDungeon1017Battle', 'BattleUIWindow'],
  ['ActivityDungeon1017Battle', 'SkillChoiceWindow'],
] as const;

async function bootstrap(root: HTMLElement): Promise<void> {
  root.className = 'game-frame';
  installViewportTracking();
  showStartup(3,'正在读取资源目录');
  const worldLayer = element('div','screen');
  const uiLayer = element('section','screen');
  const notice = element('output','game-notice');
  notice.setAttribute('role','status');
  root.replaceChildren(worldLayer,uiLayer,notice);
  let storage = null;
  try { storage = scopedStorage(window.localStorage); } catch { /* Private browsing can disable storage. */ }
  const progress = new ProgressStore(storage);
  const progressSlotId = progress.listSlots().activeSlotId;
  const client = new OriginalUiClient(undefined,progress);
  const audio = new BattleAudio();
  const frameTime = new WorldFrameTime();
  const stress = new StressSession();
  const stressReport = new StressReport(root);
  let loadout: UiStressLoadoutReport | null = null;
  const battleWait = new BattleWait();
  const endlessRecords = new EndlessRecordView(root);
  root.append(battleWait.root);
  worldLayer.hidden = true;
  let world: Battlefield | null = null;
  const options = battleOptions();
  const normalRenderer = options.get('world') === 'webgl' ? 'webgl' : 'canvas';
  let stressRenderer: 'webgl' | 'canvas' = normalRenderer;
  const workerBattleClock = options.get('battleClock') === 'worker';
  const timeQueuedDraws = options.has('poseQueue') && options.get('ruleTelemetry') === '1';
  const directRequested = workerBattleClock && options.get('worldPacket') === 'compact' && options.get('worldLink') === 'direct' &&
    options.get('renderOwner') === 'worker' && options.get('publishMode') === 'step-pose' &&
    options.get('sourceFullPackets') === '1' && options.get('sourcePosePackets') === '1' && options.get('trailHistory') === 'delta';
  const interpolate = workerBattleClock && options.get('publishSteps') === '2' && options.get('interpolate') === '1';
  const confirmedPoses = workerBattleClock && options.get('poseQueue') === 'two' &&
    options.get('publishMode') === 'step-pose' && options.get('sourceFullPackets') === '1' &&
    !options.has('renderOwner') ? new ConfirmedPoseQueue<RuleState>() : undefined;
  if (confirmedPoses) {
    const invalidate = () => confirmedPoses.clear();
    document.addEventListener('pointerdown', invalidate, true);
    document.addEventListener('keydown', invalidate, true);
    worldLayer.addEventListener('webglcontextlost', invalidate, true);
  }
  let worldRenderer = normalRenderer;
  let economy = false;
  let generation = 0;
  let running = false;
  let entering = false;
  let musicSkipped = false;
  let queuedMusic: Extract<UiEvent,{name:'audio-play'}> | undefined;
  let modalOpen = false;
  let scheduled = 0;
  let worldFrame = 0;
  let drewWorld = false;
  let latestWorld: RuleState | undefined;
  let pendingWorld: RuleState | undefined;
  let ordinaryBattle: { stageId: number; epoch: number | undefined } | undefined;
  const measuredWorlds = new WeakMap<RuleState,{event: Extract<UiEvent,{name:'world'}>; submitId: number}>();
  let measuredEpoch: number | undefined;
  let measuredFrame = -1;
  let submissionId = 0;
  let submissionSequence = 0;
  let nativeTimeScale = 0;
  let publishedPose: PublishedBattlePose | undefined;
  let posePair: BattlePosePair | undefined;
  let continuePose = false;
  let displaySampleId = 0;
  let lastDisplay: { authoritativeId: number; frame: number; id: number } | undefined;
  let clockEpoch = 0;
  const clock = new ForegroundClock();
  let tickBusy = false;
  let unfinishedTick = false;
  let noticeTimer = 0;
  let stopped = false;
  let activeKey = '';
  let waitingForWorld: Promise<void> = Promise.resolve();
  let waitingForCurtain: Promise<void> = Promise.resolve();
  function battlefieldFor(renderer: 'webgl' | 'canvas'): Battlefield {
    if (world && worldRenderer !== renderer) {
      world.dispose();
      world = null;
    }
    worldRenderer = renderer;
    if (!world) {
      world = createBattlefield(worldLayer,renderer === 'webgl',
        {restored:redrawWorld, rendered:recordWorld, renderedDirect:recordDirectWorld, fail});
      world.setEconomy(economy);
    }
    return world;
  }

  function prepareWorld(stageId: number, battleEpoch?: number): Promise<void> {
    const preparedGeneration = generation;
    const prepared = battlefieldFor(stress.metrics ? stressRenderer : normalRenderer);
    return prepared.prepareStage(stageId).then(async () => {
      if (!directRequested || battleEpoch === undefined || world !== prepared || generation !== preparedGeneration) return;
      const key = { session:client.sessionId, stageId, epoch:battleEpoch, route:preparedGeneration };
      await prepared.bindDirect?.({ key, measured:options.get('presentProbe') === '1',
        attach:port => client.bindDirectRender(key, port, submissionId), detach:() => client.unbindDirectRender(key) });
    }).catch(error => {
      if (world === prepared && generation === preparedGeneration) {
        prepared.dispose();
        world = null;
      }
      throw error;
    });
  }

  async function prepareCurtain(): Promise<void> {
    await Promise.all([
      prepareBattleResource('原版过场特效', () => loading.prepare()),
      prepareBattleResource('原版过场界面（FGUI）', () => view.runtime.prepareWindows(loadingWindow)),
    ]);
  }

  function prefetchBattle(): void {
    // A failed speculative request is retried by the foreground loading screen.
    const save = progress.load(progressSlotId);
    const completed = [...save.clearedStageIds, ...save.assistedStageIds];
    const next = STAGES.find(stage => stage.endless || !completed.includes(stage.id))!;
    const previous = STAGES.find(stage => stage.id === next.pre);
    const suggested = save.allUnlocked || isStageUnlocked(next, completed, Date.now() / 1000) ? next : previous;
    void Promise.allSettled([
      Promise.resolve().then(prepareCurtain),
      suggested ? Promise.resolve().then(() => battlefieldFor(normalRenderer).prefetchStage(suggested.id)) : undefined,
      Promise.resolve().then(() => view.runtime.prepareWindows(battleWindows)),
      Promise.resolve().then(() => audio.prepareMusic()),
    ]);
  }
  function fail(reason: unknown): void {
    if (stopped) return;
    stopped = true;
    cancelAnimationFrame(scheduled);
    cancelAnimationFrame(worldFrame);
    battleWait.close();
    world?.dispose();
    loading.dispose();
    audio.dispose();
    void view.dispose().catch(() => {});
    if (document.getElementById('startup')) { failStartup(reason); return; }
    const panel = element('section','fatal-panel');
    const retry = element('button','primary-button','重新加载');
    retry.onclick = () => location.reload();
    panel.setAttribute('role','alert');
    panel.append(element('h1',undefined,'游戏加载失败'),element('p',undefined,reason instanceof Error ? reason.message : String(reason)),retry);
    if (ordinaryBattle && reason instanceof UiHostError) {
      const sharedFrame = latestWorld?.stageId === ordinaryBattle.stageId ? latestWorld.fixedFrame : -1;
      const directFrame = ordinaryBattle.epoch !== undefined && measuredEpoch === ordinaryBattle.epoch ? measuredFrame : -1;
      const lastFrame = Math.max(sharedFrame, directFrame);
      appendBattleFailureDiagnostic(panel, reason.failure, ordinaryBattle.stageId, lastFrame >= 0 ? lastFrame : undefined);
    }
    root.replaceChildren(panel);
  }
  function syncLayers(): void {
    const windows = [...view.runtime.views];
    const previousKey = activeKey;
    activeKey = view.runtime.topWindow ?? '';
    if (previousKey !== activeKey) confirmedPoses?.clear();
    world?.suspendDirect?.(activeKey !== 'MiniGameBattleUIWindow' || document.hidden || modalOpen);
    const loadingVisible = view.runtime.views.has('BattleLoadingWindow');
    loading.show(loadingVisible);
    battleWait.nativeVisible(loadingVisible);
    if (running && loadingVisible) battleWait.close();
    if (activeKey === 'Activity17MiniGameChoice2Window' && previousKey !== activeKey) prefetchBattle();
    const fighting = windows.some(([key]) => key.startsWith('MiniGameBattle') || key === 'MiniGameSkillChoiceWindow');
    const currentMenu = windows.filter(([key]) => key.startsWith('Activity')).at(-1)?.[0];
    for (const [key,window] of windows) {
      window.root.container.visible = key.startsWith('Activity') ? !fighting && key === currentMenu : true;
    }
    if (activeKey) uiLayer.setAttribute('aria-label',names[activeKey] ?? activeKey);
    else uiLayer.removeAttribute('aria-label');
    if (stress.metrics && activeKey !== 'MiniGameBattleUIWindow') {
      stress.interrupt(performance.now());
      stressReport.setLive(false);
    }
    syncEndlessRecords();
  }
  function syncEndlessRecords(): void {
    endlessRecords.sync(view.runtime, () => client.endlessRecords());
  }
  async function tick(now: number): Promise<void> {
    scheduled = 0;
    if (tickBusy || !running || stopped || document.hidden || modalOpen) return;
    tickBusy = true;
    const battle = generation;
    const epoch = clockEpoch;
    try {
      do {
        const batch = unfinishedTick ? undefined : clock.take(now, activeKey === 'MiniGameBattleUIWindow');
        const more = await client.tick(batch?.milliseconds ?? 0, 2, unfinishedTick, batch?.timeScale);
        if (generation !== battle) return;
        unfinishedTick = more === true;
      } while (unfinishedTick && epoch === clockEpoch && !document.hidden && !modalOpen && running);
      await view.idle();
    } catch (error) { fail(error); }
    finally {
      tickBusy = false;
      if (!scheduled && running && !document.hidden && !modalOpen && !stopped) scheduled = requestAnimationFrame(tick);
    }
  }
  interface DisplayMetadata { displaySampleId: number; displayFrame: number; poseAt: number; interpolationDelayMs: number }
  interface DrawTrace { bufferedPose?: true; drawStartedAt?: number }
  function recordDirectWorld(receipt: DirectDrawReceipt): void {
    if (receipt.key.route !== generation) return;
    submissionId = Math.max(submissionId, receipt.submitId);
    measuredEpoch = receipt.key.epoch;
    measuredFrame = receipt.frame;
    if (!running || stopped || document.hidden || modalOpen) return;
    const now = receipt.at - performance.timeOrigin;
    drewWorld = true;
    if (receipt.paused) frameTime.reset();
    else frameTime.rendered(now);
    window.dispatchEvent(new CustomEvent('starfall:direct-drawn', { detail:receipt }));
    if (!stress.metrics) return;
    if (receipt.paused || receipt.frame <= 0 || activeKey !== 'MiniGameBattleUIWindow') {
      stress.interrupt(now);
      stressReport.setLive(false);
      return;
    }
    const canvas = worldLayer.firstElementChild as HTMLCanvasElement | null;
    if (!canvas) return;
    if (receipt.stateAt !== undefined && options.get('ruleTelemetry') === '1') {
      const { at, frame, submitId, eventSequence, visualSequence, stateAt, drawStartedAt, receivedAt, drawSequence } = receipt;
      window.dispatchEvent(new CustomEvent('starfall:world-submit', {detail: {
        at, frame, submitId, submissionSequence:++submissionSequence, battleEpoch:receipt.key.epoch, eventSequence, visualSequence,
        stateAt, drawStartedAt, receivedAt, ownerDrawSequence:drawSequence,
      }}));
    }
    stress.renderedCounts(now, receipt.frame, receipt.counts, {renderer:canvas.dataset['renderer'] ?? 'webgl',
      width:canvas.width, height:canvas.height, speed:receipt.speedIndex ?? 1});
    stressReport.setLive(true);
    stressReport.frame(now,stress.metrics);
  }
  function recordWorld(state: RuleState, submittedAt: number, display?: DisplayMetadata | DrawTrace): void {
    if (!running || stopped || document.hidden || modalOpen) return;
    drewWorld = true;
    const now = submittedAt - performance.timeOrigin;
    if (state.paused) frameTime.reset();
    else frameTime.rendered(now);
    if (!stress.metrics) return;
    if (state.paused || state.fixedFrame <= 0 || activeKey !== 'MiniGameBattleUIWindow') {
      stress.interrupt(now);
      stressReport.setLive(false);
      return;
    }
    const canvas = worldLayer.firstElementChild as HTMLCanvasElement | null;
    if (!canvas) return;
    const measured = measuredWorlds.get(state);
    if (measured) {
      const {battleEpoch,eventSequence,stateAt} = measured.event;
      window.dispatchEvent(new CustomEvent('starfall:world-submit', {detail: {
        at:submittedAt, frame:state.fixedFrame, submitId:measured.submitId, submissionSequence:++submissionSequence,
        battleEpoch, eventSequence, stateAt, ...display,
      }}));
    }
    stress.rendered(now,state,{renderer:canvas.dataset['renderer'] ?? 'canvas',
      width:canvas.width,height:canvas.height,speed:state.speedIndex ?? 1});
    stressReport.setLive(true);
    stressReport.frame(now,stress.metrics);
  }
  function scheduleWorldFrame(): void {
    if (worldFrame || (!pendingWorld && !continuePose) || !running || stopped || document.hidden || modalOpen) return;
    worldFrame = requestAnimationFrame(() => {
      worldFrame = 0;
      const earlier = confirmedPoses?.takeEarlier(pendingWorld, performance.timeOrigin + performance.now());
      const state = earlier ?? pendingWorld ?? (continuePose ? latestWorld : undefined);
      const hasPublication = !!pendingWorld;
      if (!earlier) pendingWorld = undefined;
      continuePose = false;
      if (!state || !running || stopped || document.hidden || modalOpen) return;
      try {
        const measured = measuredWorlds.get(state);
        const markerId = measured?.submitId;
        const surface = worldLayer.firstElementChild as HTMLCanvasElement | null;
        const canInterpolate = interpolate && surface?.dataset['renderer'] === 'webgl' && !world?.asynchronous &&
          measured?.event.publishSteps === 2 && measured.event.stateAt !== undefined && markerId !== undefined;
        const drawStartedAt = timeQueuedDraws && !canInterpolate ? performance.timeOrigin + performance.now() : undefined;
        if (canInterpolate) {
          if (surface.dataset['interpolate'] !== '1') surface.dataset['interpolate'] = '1';
          const instant = performance.timeOrigin + performance.now();
          const pair = nativeTimeScale === 2 && activeKey === 'MiniGameBattleUIWindow' && posePair?.latest.state === state
            ? posePair : undefined;
          const sample = pair ? sampleBattlePose(pair, instant) : undefined;
          const frame = sample?.displayFrame ?? state.fixedFrame;
          const previous = lastDisplay;
          const repeated = previous?.authoritativeId === markerId && previous.frame === frame;
          if (!hasPublication && repeated) return;
          const id = repeated ? previous.id : ++displaySampleId;
          if (world?.render(sample?.state ?? state, id, state)) {
            if (!sample && measured.event.battleEpoch !== undefined) confirmedPoses?.markDrawn(state, measured.event.battleEpoch);
            lastDisplay = { authoritativeId: markerId, frame, id };
            recordWorld(state, performance.timeOrigin + performance.now(), {
              displaySampleId:id, displayFrame:frame, poseAt:sample?.poseAt ?? measured.event.stateAt!,
              interpolationDelayMs:sample?.delayMs ?? 0,
            });
            continuePose = !!sample;
            if (continuePose) scheduleWorldFrame();
          }
        } else if (world?.render(state, markerId)) {
          if (measured?.event.battleEpoch !== undefined) confirmedPoses?.markDrawn(state, measured.event.battleEpoch);
          if (earlier && surface && surface.dataset['poseQueue'] !== 'two') surface.dataset['poseQueue'] = 'two';
          const trace: DrawTrace | undefined = drawStartedAt === undefined && !earlier ? undefined :
            { ...(drawStartedAt !== undefined && { drawStartedAt }), ...(earlier && { bufferedPose: true }) };
          recordWorld(state, performance.timeOrigin + performance.now(), trace);
        }
        else if (!world?.asynchronous) {
          drewWorld = false;
          if (state.paused) frameTime.reset();
          // A render outage during visible battle is part of the next real frame interval.
          stressReport.setLive(false);
        }
      }
      catch (error) { fail(error); }
      if (earlier) scheduleWorldFrame();
    });
  }
  function redrawWorld(): void {
    confirmedPoses?.clear();
    pendingWorld ??= latestWorld;
    scheduleWorldFrame();
  }
  function stopWorldFrame(): void {
    confirmedPoses?.clear();
    publishedPose = posePair = undefined;
    continuePose = false;
    drewWorld = false;
    frameTime.reset();
    if (stress.metrics) {
      stress.interrupt(performance.now());
      stressReport.setLive(false);
    }
    cancelAnimationFrame(worldFrame);
    worldFrame = 0;
  }
  const view = new OriginalUiWindow(uiLayer,client,(event) => {
    if (event.name === 'audio-play' && event.kind === 'bgm' && entering && !running) queuedMusic = event;
    else if (!(event.name === 'audio-play' && event.kind === 'bgm' && musicSkipped)) audio.handle(event);
    if (event.name === 'souvenir') {
      settings.souvenir(event.kind);
    } else if (event.name === 'stress-loadout') {
      loadout = event.report;
    } else if (event.name === 'linear-catapult-used') {
      root.dataset['linearCatapultUsed'] = 'true';
    } else if (event.name === 'buff-dispatch-used') {
      root.dataset[event.route === 'bullet' ? 'buffBulletUsed' : 'buffTimedUsed'] = 'true';
    } else if (event.name === 'endless-record') {
      endlessRecords.setResult(event);
      syncEndlessRecords();
    } else if (event.name === 'endless-record-change') {
      syncEndlessRecords();
    } else if (event.name === 'warn-tips' || event.name === 'progress-save-failed') {
      notice.textContent = event.name === 'warn-tips' ? event.text :
        event.endless ? '浏览器未能保存本次无尽纪录。' : '本次通关已生效，但浏览器未能保存进度。';
      clearTimeout(noticeTimer);
      noticeTimer = window.setTimeout(() => { notice.textContent = ''; },2200);
    } else if (event.name === 'start-battle') {
      ordinaryBattle = event.stress ? undefined : { stageId: event.stageId, epoch: event.battleEpoch };
      submissionSequence = 0;
      displaySampleId = 0;
      lastDisplay = undefined;
      if (event.stress) {
        loadout = null;
        stress.begin();
        stressReport.reset();
        root.dataset['stressActive'] = 'true';
      }
      endlessRecords.setResult(undefined);
      root.ownerDocument.body.dataset['map'] = getStage(event.stageId).map;
      const id = ++generation;
      notice.textContent = '';
      entering = true;
      musicSkipped = false;
      queuedMusic = undefined;
      battleWait.open();
      waitingForCurtain = battleWait.prepare({label:'过场画面',stageId:event.stageId,prepare:prepareCurtain});
      waitingForWorld = Promise.all([
        waitingForCurtain,
        battleWait.prepare({label:'战场画面',prepare:() => prepareWorld(event.stageId,event.battleEpoch)}),
        battleWait.prepare({label:'战斗界面',prepare:() => view.runtime.prepareWindows(battleWindows)}),
        battleWait.prepare({label:'战斗音乐',prepare:() => audio.prepareMusic(),skip:() => { musicSkipped = true; }}),
      ]).then(() => {
        if (id !== generation || stopped) return;
        worldLayer.hidden = false;
        running = true;
        if (queuedMusic && !musicSkipped) audio.handle(queuedMusic);
        queuedMusic = undefined;
        if (view.runtime.views.has('BattleLoadingWindow')) battleWait.close();
        scheduleWorldFrame();
        if (workerBattleClock && event.battleEpoch !== undefined) {
          void client.presentationReady(event.battleEpoch).catch(fail);
        } else {
          clock.reset(performance.now());
          unfinishedTick = false;
          if (!document.hidden && !modalOpen) scheduled = requestAnimationFrame(tick);
        }
      }).catch(fail);
    } else if (event.name === 'direct-render-ready') {
      if (event.key.route === generation) {
        pendingWorld = latestWorld = undefined;
        stopWorldFrame();
      }
    } else if (event.name === 'direct-render-fallback') {
      if (event.key.route === generation) world?.disableDirect?.(event.key);
    } else if (event.name === 'world-direct-published') {
      if (!event.packetKind) view.setTransitionTimeScale(event.paused ? 0 : event.speedIndex ?? 1);
    } else if (event.name === 'world') {
      if (event.stateAt !== undefined) {
        if (event.battleEpoch !== measuredEpoch || event.state.fixedFrame !== measuredFrame) submissionId++;
        measuredEpoch = event.battleEpoch;
        measuredFrame = event.state.fixedFrame;
        measuredWorlds.set(event.state,{event,submitId:submissionId});
      }
      if (interpolate && nativeTimeScale === 2 && !event.state.paused && !event.state.choice && !event.state.terminal &&
          event.publishSteps === 2 && event.battleEpoch !== undefined && event.stateAt !== undefined && event.publishedAt !== undefined) {
        const pose = { state:event.state, at:event.stateAt, publishedAt:event.publishedAt,
          battleEpoch:event.battleEpoch, publishSteps:event.publishSteps };
        posePair = publishedPose ? battlePosePair(publishedPose, pose) : undefined;
        publishedPose = pose;
      } else {
        publishedPose = posePair = undefined;
        continuePose = false;
      }
      if (!event.packetKind) view.setTransitionTimeScale(event.state.paused ? 0 : event.state.speedIndex ?? 1);
      if (confirmedPoses) {
        const surface = worldLayer.firstElementChild as HTMLCanvasElement | null;
        // Uninstrumented compact packets stamp stateAt at publication in the rule Worker.
        const sentAt = event.publishedAt ?? event.stateAt;
        if (running && !stopped && !document.hidden && !modalOpen && activeKey === 'MiniGameBattleUIWindow' &&
          nativeTimeScale === 2 && event.state.speedIndex === 2 && !event.state.paused && !event.state.choice &&
          !event.state.terminal && event.packetKind === 'source-journal' && event.battleEpoch !== undefined &&
          sentAt !== undefined && surface?.dataset['renderer'] === 'webgl' && !world?.asynchronous) {
          confirmedPoses.receive(event.state, event.battleEpoch, sentAt, performance.timeOrigin + performance.now());
        } else confirmedPoses.clear();
      }
      if (pendingWorld && pendingWorld !== event.state) world?.remember?.(pendingWorld);
      pendingWorld = latestWorld = event.state;
      scheduleWorldFrame();
    } else if (event.name === 'battle-close') {
      ordinaryBattle = undefined;
      const finishedStress = stress.metrics !== null;
      if (finishedStress) {
        stress.end(performance.now());
        stressReport.setLive(false);
        delete root.dataset['stressActive'];
        notice.textContent = '压测已结束，可在网页设置的「压测」中查看结果。';
        clearTimeout(noticeTimer);
        noticeTimer = window.setTimeout(() => { notice.textContent = ''; },3500);
      }
      endlessRecords.setResult(undefined);
      delete root.ownerDocument.body.dataset['map'];
      ++generation;
      ++clockEpoch;
      unfinishedTick = false;
      running = false;
      entering = false;
      queuedMusic = undefined;
      musicSkipped = false;
      battleWait.close();
      cancelAnimationFrame(scheduled);
      stopWorldFrame();
      pendingWorld = latestWorld = undefined;
      worldLayer.hidden = true;
      world?.reset();
      audio.clear();
    }
  },fail,async (key) => {
    if (key === 'BattleLoadingWindow') await waitingForCurtain;
    if (key === 'MiniGameBattleUIWindow') await waitingForWorld;
  }, fraction => showStartup(75 + fraction * 24, '正在装配界面图集'));
  const loading = new LoadingEffect(
    () => view.runtime.views.get('BattleLoadingWindow')?.root.children.get('EffectAni')?.container.alpha ?? 0,
    () => modalOpen || document.hidden, fail);
  root.insertBefore(loading.canvas,notice);
  const settings = new WebSettings(root,storage,progress,{
    applyVolume: (music,effects) => audio.setVolumes(music,effects),
    applyEconomy: enabled => { economy = enabled; world?.setEconomy(enabled); },
    getFps: () => view.runtime.renderFps,
    battleFrameTime: () => running && drewWorld ? frameTime.summary() : null,
    inBattle: () => entering || activeKey === 'BattleLoadingWindow',
    canLevel: () => !stress.metrics && running && activeKey === 'MiniGameBattleUIWindow',
    levelUp: () => client.levelUp(),
    canStartStress: () => !entering && !stopped &&
      (activeKey === 'Activity17MiniGame2MainWindow' || activeKey === 'Activity17MiniGameChoice2Window'),
    startStress: renderer => {
      stressRenderer = renderer;
      return client.startStress();
    },
    canFinishStress: () => stress.metrics !== null && running && !stopped &&
      ['MiniGameBattleUIWindow','MiniGameBattlePauseWindow','MiniGameBattleExitWindow'].includes(activeKey),
    finishStress: async () => {
      await client.finishStress();
      await view.idle();
      syncLayers();
    },
    stressLoadout: () => loadout,
    stressSummary: () => stress.summary(),
    modalChanged(open) {
      modalOpen = open;
      world?.suspendDirect?.(open || document.hidden || activeKey !== 'MiniGameBattleUIWindow');
      if (workerBattleClock) syncWorkerEnvironment();
      else if (open && running) clock.suspend(performance.now(), activeKey === 'MiniGameBattleUIWindow');
      uiLayer.inert = open;
      worldLayer.inert = open;
      clockEpoch++;
      cancelAnimationFrame(scheduled);
      stopWorldFrame();
      view.setPaused(open || document.hidden);
      if (!open && running && !document.hidden && !stopped) {
        scheduleWorldFrame();
        if (!workerBattleClock) {
          clock.resume(performance.now());
          scheduled = requestAnimationFrame(tick);
        }
      }
    },
  });
  // The original Lua opens BattleLoadingWindow in UILayer.Loading, above the HUD.
  view.runtime.setWindowLayer('BattleLoadingWindow', 1);
  client.onMessage((message) => {
    if (message.type === 'event' && message.event.name === 'rule-control') confirmedPoses?.observeControl(message.event);
    if (message.type === 'event' && message.event.name === 'battle-clock') {
      const { at, timeScale } = message.event;
      if (timeScale !== nativeTimeScale) confirmedPoses?.clear();
      nativeTimeScale = timeScale;
      if (timeScale !== 2) {
        publishedPose = posePair = undefined;
        continuePose = false;
      }
      if (!workerBattleClock) clock.setTimeScale(at - performance.timeOrigin, timeScale,
        running && !document.hidden && !modalOpen && activeKey === 'MiniGameBattleUIWindow');
    }
    if (stress.metrics && running && !document.hidden && !modalOpen && activeKey === 'MiniGameBattleUIWindow' && message.type === 'ops') {
      stress.observe(message.ops);
    }
    if (message.type === 'startup') showStartup(message.percent,message.phase);
    if (message.type === 'ops' && activeKey === 'Activity17MiniGameChoice2Window' &&
        message.ops.some(op => op.op === 'list-items')) void view.idle().then(syncEndlessRecords).catch(fail);
    if (message.type !== 'open' && message.type !== 'close') return;
    confirmedPoses?.clear();
    void view.idle().then(syncLayers).catch(fail);
  });
  function syncWorkerEnvironment(): void {
    if (client.sessionId) void client.environment(document.hidden, modalOpen).catch(fail);
  }
  document.addEventListener('visibilitychange',() => {
    if (stopped) return;
    clockEpoch++;
    world?.suspendDirect?.(document.hidden || modalOpen || activeKey !== 'MiniGameBattleUIWindow');
    view.setPaused(document.hidden || modalOpen);
    cancelAnimationFrame(scheduled);
    stopWorldFrame();
    if (workerBattleClock) {
      syncWorkerEnvironment();
      if (!document.hidden && !modalOpen) scheduleWorldFrame();
      return;
    }
    if (!running) return;
    if (document.hidden) {
      clock.suspend(performance.now(), activeKey === 'MiniGameBattleUIWindow');
      void client.background().catch(fail);
      return;
    }
    if (modalOpen) return;
    clock.resume(performance.now());
    scheduleWorldFrame();
    scheduled = requestAnimationFrame(tick);
  });
  const ready = await view.init({gameplay:true,workerBattleClock,...(interpolate && {ruleTelemetry:true}),
    activityStartStamp:ACTIVITY_START_STAMP,serverNowStamp:Math.floor(Date.now()/1000)}).catch(fail);
  if (ready?.linearCatapult !== undefined) root.dataset['linearCatapult'] = ready.linearCatapult ? '1' : '0';
  if (ready?.buffDispatch) root.dataset['buffDispatch'] = ready.buffDispatch;
  if (workerBattleClock && !stopped) syncWorkerEnvironment();
  await waitingForWorld;
  if (!stopped) finishStartup();
}
export async function startGame(): Promise<void> {
  const root = document.getElementById('app');
  if (!root) throw new Error('Missing #app');
  await bootstrap(root);
}
