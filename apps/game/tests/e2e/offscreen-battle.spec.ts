import { expect, test, type Page } from '@playwright/test';
import type { DirectDrawReceipt } from '../../runtime/ui/direct-battle-port';
import type { UiEvent } from '../../runtime/ui/protocol';
import { openChooser, originalClick } from './navigation';

interface OffscreenProbe {
  gl?: WebGLRenderingContext | WebGL2RenderingContext;
  extension?: WEBGL_lose_context;
  lost: number;
  restored: number;
}

declare global {
  var offscreenBattleProbe: OffscreenProbe;
  var offscreenStressClock: { timerPending(): boolean; runTimer(): void; resumeWallTime(): void };
  interface Window {
    offscreenBattleSubmissions: number[];
    offscreenDirectEvidence: { uiPackets: number; directPublications: number; sourcePoses: number;
      sourceFulls: number; trailDelta: boolean; received: number[]; workerDraws: number[];
      lastDraw: Pick<DirectDrawReceipt, 'key' | 'speedIndex' | 'paused' | 'visualSequence'> | null;
      lastRuleStep: number; lastRuleEpoch: number; restoredApis: string[];
      domWorldDraws: number; domWorldApi: string | null; fallbackPacketEpoch: number | null;
      fallbackReasons: string[]; workerFailures: string[]; workerErrors: string[] };
  }
}

async function installStressClock(page: Page) {
  const rules = page.workers().find(worker => /\/ui-host-worker\.js$/.test(worker.url()));
  if (!rules) throw new Error('Cannot control the stress clock without its native rules Worker');
  await rules.evaluate(() => {
    const scope = self as unknown as Pick<Window, 'setTimeout' | 'clearTimeout'> & {
      postMessage(data: { event?: UiEvent }, transfer?: Transferable[]): void;
    };
    const nativeNow = performance.now.bind(performance);
    const nativeSetTimeout = scope.setTimeout.bind(scope);
    const nativeClearTimeout = scope.clearTimeout.bind(scope);
    const nativePostMessage = scope.postMessage.bind(scope);
    let now: number | undefined;
    let id = 0;
    const timers = new Map<number, { at:number; run():void }>();
    const resumedTimers = new Map<number, number>();
    scope.postMessage = (data, transfer) => {
      // Let the original loading windows run on normal time until Lua registers its fixed update handler.
      if (data.event?.name === 'rule-reference' && data.event.ready && !data.event.closed) now ??= nativeNow();
      if (transfer) nativePostMessage(data, transfer);
      else nativePostMessage(data);
    };
    performance.now = () => now ?? nativeNow();
    scope.setTimeout = (handler, delay = 0, ...args) => {
      if (now === undefined || typeof handler !== 'function') return nativeSetTimeout(handler, delay, ...args);
      const timerId = --id;
      timers.set(timerId, { at:now + delay, run:() => handler(...args) });
      return timerId;
    };
    scope.clearTimeout = timerId => {
      if (timerId === undefined || timers.delete(timerId)) return;
      const resumed = resumedTimers.get(timerId);
      resumedTimers.delete(timerId);
      nativeClearTimeout(resumed ?? timerId);
    };
    globalThis.offscreenStressClock = {
      timerPending: () => timers.size > 0,
      runTimer() {
        const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) throw new Error('No original rule timer was scheduled');
        const [timerId, timer] = next;
        timers.delete(timerId);
        // Only a batch with an intervening fixed step can emit both a pose and a full packet.
        now = Math.max(timer.at, (now ?? timer.at) + 1000 / 30);
        timer.run();
      },
      resumeWallTime() {
        if (now === undefined) throw new Error('The controlled rules clock has not started');
        const held = now;
        const resumedAt = nativeNow();
        performance.now = () => held + nativeNow() - resumedAt;
        scope.postMessage = nativePostMessage;
        scope.setTimeout = nativeSetTimeout;
        for (const [timerId, timer] of timers) {
          resumedTimers.set(timerId, nativeSetTimeout(() => {
            resumedTimers.delete(timerId);
            timer.run();
          }, Math.max(0, timer.at - held)));
        }
        timers.clear();
      },
    };
  });
  return {
    timerPending: () => rules.evaluate(() => globalThis.offscreenStressClock.timerPending()),
    runTimer: () => rules.evaluate(() => globalThis.offscreenStressClock.runTimer()),
    resumeWallTime: () => rules.evaluate(() => globalThis.offscreenStressClock.resumeWallTime()),
  };
}

function observeOffscreenContext(): void {
  const probe: OffscreenProbe = globalThis.offscreenBattleProbe = { lost: 0, restored: 0 };
  const getContext = OffscreenCanvas.prototype.getContext;
  OffscreenCanvas.prototype.getContext = function (this: OffscreenCanvas, id, options) {
    const context = getContext.call(this, id, options);
    if ((id === 'webgl' || id === 'webgl2') && context && !probe.gl) {
      probe.gl = context as WebGLRenderingContext | WebGL2RenderingContext;
      this.addEventListener('webglcontextlost', () => probe.lost++);
      this.addEventListener('webglcontextrestored', () => probe.restored++);
    }
    return context;
  } as typeof getContext;
}

function lose(): void {
  const probe = globalThis.offscreenBattleProbe;
  const extension = probe.gl?.getExtension('WEBGL_lose_context');
  if (!extension) throw new Error('Could not lose the transferred battle context.');
  probe.extension = extension;
  extension.loseContext();
}

function restore(): void { globalThis.offscreenBattleProbe.extension!.restoreContext(); }

interface WorkerReply { error?: { message:string }; result?: { exceptionDetails?: unknown } }

async function pauseRuleWorker(page: Page): Promise<() => Promise<void>> {
  const ruleUrls = page.workers().map(worker => worker.url()).filter(url => /\/ui-host-worker\.js$/.test(url));
  expect(ruleUrls).toHaveLength(1);
  const cdp = await page.context().newCDPSession(page);
  const { targetInfo } = await cdp.send('Target.getTargetInfo');
  const { targetInfos } = await cdp.send('Target.getTargets');
  const targets = targetInfos.filter(target => target.type === 'worker' && ruleUrls.includes(target.url)
    && (!targetInfo.browserContextId || target.browserContextId === targetInfo.browserContextId));
  expect(targets).toHaveLength(1);
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId:targets[0]!.targetId, flatten:false });
  const pending = new Map<number, (message: WorkerReply) => void>();
  let nextId = 0;
  let paused!: (callFrameId:string) => void;
  const pauseReceipt = new Promise<string>(resolve => { paused = resolve; });
  cdp.on('Target.receivedMessageFromTarget', ({ sessionId:sender, message:raw }) => {
    if (sender !== sessionId) return;
    const message = JSON.parse(raw);
    pending.get(message.id)?.(message);
    if (message.method === 'Debugger.paused') paused(message.params.callFrames[0].callFrameId);
  });
  async function send(method: string, params: object = {}): Promise<void> {
    const id = ++nextId;
    const response = new Promise<WorkerReply>(resolve => pending.set(id, resolve));
    try {
      await cdp.send('Target.sendMessageToTarget', { sessionId, message:JSON.stringify({ id, method, params }) });
      const message = await response;
      if (message.error || message.result?.exceptionDetails) throw new Error(`${method}: ${JSON.stringify(message)}`);
    } finally { pending.delete(id); }
  }
  await send('Debugger.enable');
  await send('Debugger.pause');
  const callFrameId = await pauseReceipt;
  const evaluate = (expression: string) => send('Debugger.evaluateOnCallFrame', { callFrameId, expression });
  await evaluate('globalThis.offscreenPauseStarted = performance.now()');
  return async () => {
    try {
      // A test breakpoint must not become extra gameplay time on the next native tick.
      await evaluate(`(() => {
        const now = performance.now.bind(performance);
        const held = now() - globalThis.offscreenPauseStarted;
        delete globalThis.offscreenPauseStarted;
        performance.now = () => now() - held;
      })()`);
    } finally {
      await send('Debugger.resume');
      await cdp.send('Target.detachFromTarget', { sessionId });
      await cdp.detach();
    }
  };
}

const cases = [
  {owner:'main', link:'relayed'}, {owner:'worker', link:'relayed'},
  {owner:'worker', link:'direct'}, {owner:'worker', link:'direct-stress'},
] as const;
for (const { owner, link } of cases) {
  const stressOnly = link === 'direct-stress';
  const direct = link !== 'relayed';
  const activeSpeed = stressOnly ? 2 : 1;
  test(stressOnly ? 'worker presents original source journals in the 2× stress stage (direct-stress)'
    : `${owner} presents and restores the transferred battle canvas (${link})`, async ({ page }) => {
    test.setTimeout(direct ? 210000 : 120000);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(direct => {
      window.offscreenBattleSubmissions = [];
      window.addEventListener('starfall:world-submit', event => {
        const { frame } = (event as CustomEvent<{ frame: number }>).detail;
        window.offscreenBattleSubmissions.push(frame);
      });
      if (!direct) return;
      const evidence: Window['offscreenDirectEvidence'] = window.offscreenDirectEvidence = {
        uiPackets:0,directPublications:0,sourcePoses:0,sourceFulls:0,trailDelta:false,received:[],workerDraws:[],
        lastDraw:null,lastRuleStep:0,lastRuleEpoch:0,restoredApis:[],
        domWorldDraws:0,domWorldApi:null,fallbackPacketEpoch:null,
        fallbackReasons:[],workerFailures:[],workerErrors:[],
      };
      const getContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, id, options) {
        const gl = getContext.call(this, id, options);
        if (this.getAttribute('aria-label') === '战场画面' && gl instanceof WebGL2RenderingContext) {
          evidence.domWorldApi = 'webgl2';
          const drawArrays = gl.drawArrays.bind(gl);
          const drawElements = gl.drawElements.bind(gl);
          gl.drawArrays = (...args) => { drawArrays(...args); evidence.domWorldDraws++; };
          gl.drawElements = (...args) => { drawElements(...args); evidence.domWorldDraws++; };
        }
        return gl;
      } as typeof getContext;
      window.addEventListener('starfall:direct-drawn', event => {
        const { frame, drawSequence, key, speedIndex, paused, visualSequence } = (event as CustomEvent<DirectDrawReceipt>).detail;
        evidence.received.push(frame);
        evidence.workerDraws.push(drawSequence);
        evidence.lastDraw = { key, speedIndex, paused, visualSequence };
      });
      const NativeWorker = window.Worker;
      window.Worker = class extends NativeWorker {
        constructor(...args: ConstructorParameters<typeof Worker>) {
          super(...args);
          const renderer = /offscreen-battle-worker/.test(String(args[0]));
          this.addEventListener('error', event => {
            if (renderer) evidence.workerErrors.push(event.message);
          });
          this.addEventListener('message', ({data}) => {
            if (renderer && data?.kind === 'failed') evidence.workerFailures.push(data.message);
            if (renderer && data?.kind === 'restored') evidence.restoredApis.push(data.api);
            if (data?.type === 'world-packet') {
              evidence.uiPackets++;
              evidence.fallbackPacketEpoch = data.battleEpoch;
            }
            const event = data?.event as UiEvent | undefined;
            if (event?.name === 'rule-steps') {
              evidence.lastRuleStep = event.firstStep + event.completedAt.length - 1;
              evidence.lastRuleEpoch = event.battleEpoch;
            }
            if (event?.name === 'direct-render-fallback') evidence.fallbackReasons.push(event.reason);
            if (event?.name === 'world-direct-published') {
              evidence.directPublications++;
              if(event.packetKind==='source-journal') {
                if(event.publicationKind==='pose') evidence.sourcePoses++;
                else evidence.sourceFulls++;
              }
              evidence.trailDelta ||= event.trailDelta;
            }
          });
        }

      };
    }, direct);
    if (owner === 'main') await page.addInitScript(observeOffscreenContext);
    else await page.route(/offscreen-battle-worker.*\.js$/, async route => {
      const response = await route.fetch();
      await route.fulfill({ response, body: `(${observeOffscreenContext.toString()})();\n${await response.text()}` });
    });
    const options = new URLSearchParams(direct
      ? { ruleTelemetry:'1', presentProbe:'1' }
      : { battleProfile:'custom', world:'webgl', renderOwner:owner, worldPacket:'compact', ruleTelemetry:'1' });
    await page.goto(`./?${options}`);
    await openChooser(page);
    const stressClock = stressOnly ? await installStressClock(page) : undefined;
    if (direct && !stressOnly) {
      await originalClick(page, 145, 274);
    } else {
      await page.getByRole('button', { name: '网页设置' }).click();
      await page.getByRole('button', { name: '压测', exact: true }).click();
      if (direct) await expect(page.getByLabel('压测渲染方式')).toHaveCount(0);
      else await page.getByLabel('压测渲染方式').selectOption('webgl');
      await page.getByRole('button', { name: '开始怪海压测' }).click();
    }
    const world = page.getByLabel('战场画面');
    // A cold WebGL2 software renderer can spend over 45 seconds preparing the stage.
    await expect(world).toBeVisible({ timeout: direct ? 120000 : 45000 });
    await world.evaluate(canvas => (canvas as HTMLElement).dataset['presentationMarker'] = '1');
    const frame = () => page.evaluate(() => window.offscreenBattleSubmissions.at(-1) ?? 0);
    const battleWorker = () => page.workers().find(worker => /offscreen-battle-worker/.test(worker.url()));
    const directStatus = async (after = 5) => ({
      ...await page.evaluate(after => {
        const canvas = document.querySelector<HTMLCanvasElement>('canvas[aria-label="战场画面"]');
        const { renderOwner, renderer, worldTransport, worldLink, worldApi, particleAgeCache, effectInverse } = canvas?.dataset ?? {};
        const { received, lastDraw, fallbackReasons, workerFailures, workerErrors } = window.offscreenDirectEvidence;
        return { renderOwner, renderer, worldTransport, worldLink, worldApi, particleAgeCache, effectInverse,
          advanced: (received.at(-1) ?? 0) > after, lastFrame:received.at(-1), lastDraw, fallbackReasons, workerFailures, workerErrors };
      }, after),
      workerLive: battleWorker() !== undefined,
    });
    const expectDirectFrame = (after: number, timeout: number, message: string) =>
      expect.poll(() => directStatus(after), { timeout, message }).toMatchObject({
        renderOwner:'worker', renderer:'webgl', worldTransport:'compact', worldLink:'direct', worldApi:'webgl2',
        particleAgeCache:'1', effectInverse:'linked', advanced:true, workerLive:true, lastDraw:{ speedIndex:activeSpeed, paused:false },
        fallbackReasons:[], workerFailures:[], workerErrors:[],
      });
    if (stressClock) {
      const evidence = () => page.evaluate(() => window.offscreenDirectEvidence);
      const timer = () => expect.poll(stressClock.timerPending, { timeout:20000, message:'The native battle must schedule its next tick' }).toBe(true);
      await timer();
      let nativeStep = 0;
      // Give each real rules wake enough time for two 2× fixed steps, then wait for the drawing Worker.
      for (let tick = 0; tick < 180; tick++) {
        await stressClock.runTimer();
        await timer();
        const state = await evidence();
        if (state.lastRuleStep <= nativeStep) continue;
        nativeStep = state.lastRuleStep;
        await expectDirectFrame(nativeStep - 1, 25000, `The real WebGL2 Worker must draw native stress step ${nativeStep}`);
        if (nativeStep > 5 && state.sourceFulls > 0 && state.sourcePoses > 0 && state.trailDelta) break;
      }
    }
    if (direct) {
      await expectDirectFrame(5, 25000, 'A live WebGL2 Worker must draw the original battle directly');
    } else {
      await expect(world).toHaveAttribute('data-render-owner', owner);
      await expect(world).toHaveAttribute('data-renderer', 'webgl');
      await expect(world).toHaveAttribute('data-world-transport', 'compact', { timeout: 20000 });
      await expect.poll(frame, { timeout: 25000 }).toBeGreaterThan(5);
    }

    const worker = battleWorker();
    const evaluate = async <T>(f: () => T): Promise<T> => {
      if (owner === 'main') return page.evaluate(f);
      try {
        if (!worker) throw new Error('The transferred canvas has no live drawing Worker');
        return await worker.evaluate(f);
      } catch (error) {
        if (!direct) throw error;
        throw new Error(`Drawing Worker probe failed: ${JSON.stringify(await directStatus())}`, { cause:error });
      }
    };
    const directEvidence = () => page.evaluate(() => window.offscreenDirectEvidence);
    const marker = async () => {
      const size = await evaluate(() => {
        const gl = globalThis.offscreenBattleProbe.gl;
        return gl && !gl.isContextLost() ? { width:gl.drawingBufferWidth, height:gl.drawingBufferHeight } : null;
      });
      const bounds = await world.boundingBox();
      if (!size || !bounds) return [];
      // A transferred canvas can discard its back buffer once the compositor owns
      // the image. Sample the center of the diagnostic tile on the displayed page.
      const x = Math.floor(bounds.x + 5 * bounds.width / size.width);
      const y = Math.floor(bounds.y + (Math.floor(size.height * 0.43) + 3) * bounds.height / size.height);
      const screenshot = await page.screenshot({ clip:{ x,y,width:1,height:1 },scale:'css' });
      return page.evaluate(async bytes => {
        const bitmap = await createImageBitmap(new Blob([Uint8Array.from(bytes)],{type:'image/png'}));
        try {
          const context = new OffscreenCanvas(1,1).getContext('2d')!;
          context.drawImage(bitmap,0,0);
          return [...context.getImageData(0,0,1,1).data];
        } finally { bitmap.close(); }
      }, [...screenshot]);
    };
    const markerPixel = [244, 32, 161, 255];
    if (direct) {
      expect(await evaluate(() => {
        const gl = globalThis.offscreenBattleProbe?.gl;
        return gl instanceof WebGL2RenderingContext && !gl.isContextLost();
      }), 'The live drawing Worker must hold a real WebGL2 context').toBe(true);
    }
    if (direct && !stressOnly) {
      const { lastDraw } = await directEvidence();
      expect(lastDraw?.key.stageId).toBe(78000001);
      // Pause only the rules Worker. A gameplay pause would discard the last native pose.
      const resumeRules = await pauseRuleWorker(page);
      let heldStep = 0;
      try {
        await evaluate(lose);
        await expect.poll(() => evaluate(() => globalThis.offscreenBattleProbe.lost)).toBe(1);
        const held = await directEvidence();
        heldStep = held.lastRuleStep;
        await evaluate(restore);
        await expect.poll(async () => {
          const { restoredApis, lastRuleStep, fallbackReasons, workerFailures, workerErrors, workerDraws, lastDraw:repaint } = await directEvidence();
          // The context event and the first real repaint can follow slow shader work.
          const contextRestored = restoredApis.length ? await evaluate(() => globalThis.offscreenBattleProbe.restored) : 0;
          return { contextRestored, restoredApis, lastRuleStep, fallbackReasons, workerFailures, workerErrors,
            repainted:workerDraws.length > held.workerDraws.length, key:repaint?.key, sameWorker:battleWorker() === worker };
        }, { timeout:60000, message:'The original WebGL2 Worker must rebuild and repaint its native pose while the rules are held' })
          .toEqual({ contextRestored:1, restoredApis:['webgl2'], lastRuleStep:heldStep, key:lastDraw?.key,
            repainted:true, fallbackReasons:[], workerFailures:[], workerErrors:[], sameWorker:true });
        await expect.poll(marker, { timeout:15000 }).toEqual(markerPixel);
      } finally {
        await resumeRules();
      }
      await expectDirectFrame(heldStep + 2, 20000, 'The WebGL2 Worker must draw new native frames after the rules continue');
      expect(battleWorker()).toBe(worker);
      expect((await directEvidence()).lastDraw?.key).toEqual(lastDraw?.key);
    } else if (!direct) {
      await evaluate(lose);
      await expect.poll(() => evaluate(() => globalThis.offscreenBattleProbe.lost)).toBe(1);
      const before = await frame();
      await evaluate(restore);
      await expect.poll(() => evaluate(() => globalThis.offscreenBattleProbe.restored), { timeout: 20000 }).toBe(1);
      await expect.poll(frame, { timeout: 20000 }).toBeGreaterThan(before + 2);
    }
    await expect(world).toHaveAttribute('data-render-owner', owner);
    if (direct) {
      await expect(world).toHaveAttribute('data-world-link', 'direct');
      await expect(world).toHaveAttribute('data-world-api', 'webgl2');
      await expect(world).toHaveAttribute('data-particle-age-cache', '1');
      if (stressOnly) {
        await expect.poll(async () => {
          const { sourceFulls, sourcePoses, trailDelta, lastDraw } = await directEvidence();
          return { full:sourceFulls > 0, poses:sourcePoses > 0, trailDelta, visual:(lastDraw?.visualSequence ?? 0) > 0 };
        }).toEqual({ full:true, poses:true, trailDelta:true, visual:true });
      }
      const evidence = await directEvidence();
      expect(evidence.fallbackReasons).toEqual([]);
      expect(evidence.workerFailures).toEqual([]);
      expect(evidence.workerErrors).toEqual([]);
      expect(evidence.uiPackets).toBe(0);
      expect(evidence.directPublications).toBeGreaterThan(1);
      expect(evidence.workerDraws.every((draw,index,all)=>index===0||draw>all[index-1]!)).toBe(true);
    }
    await expect.poll(marker, { timeout:15000 }).toEqual(markerPixel);
    if (direct && !stressOnly) {
      const beforeFallback = await directEvidence();
      await evaluate(() => setTimeout(() => { throw new Error('test-only render owner failure'); }, 0));
      await expect.poll(async () => {
        const fallback = await page.evaluate(() => {
          const canvas = document.querySelector<HTMLCanvasElement>('canvas[aria-label="战场画面"]');
          const { workerErrors, domWorldApi, domWorldDraws, fallbackPacketEpoch, lastRuleEpoch, lastRuleStep, uiPackets } = window.offscreenDirectEvidence;
          return { workerErrors, domWorldApi, domWorldDraws, fallbackPacketEpoch, lastRuleEpoch, lastRuleStep, uiPackets,
            replacedCanvas:canvas?.dataset['renderer'] === 'webgl' && canvas.dataset['renderOwner'] !== 'worker' };
        });
        return { workerErrors:fallback.workerErrors, domWorldApi:fallback.domWorldApi, replacedCanvas:fallback.replacedCanvas,
          drew:fallback.domWorldDraws > beforeFallback.domWorldDraws,
          fallbackPacketEpoch:fallback.fallbackPacketEpoch, lastRuleEpoch:fallback.lastRuleEpoch,
          advanced:fallback.lastRuleStep > beforeFallback.lastRuleStep + 3, resumedPackets:fallback.uiPackets > beforeFallback.uiPackets };
      }, { timeout:60000, message:'The native DOM WebGL2 canvas must draw the same battle after the Worker fails' })
        .toEqual({ workerErrors:[expect.stringContaining('test-only render owner failure')],
          domWorldApi:'webgl2', replacedCanvas:true, drew:true, fallbackPacketEpoch:beforeFallback.lastDraw?.key.epoch,
          lastRuleEpoch:beforeFallback.lastDraw?.key.epoch, advanced:true, resumedPackets:true });
    }
    expect(errors).toEqual([]);

    await originalClick(page, 79, 47);
    await expect(page.getByRole('region', { name: '确认退出战斗' })).toBeVisible({ timeout: 15000 });
    if (stressClock) await stressClock.resumeWallTime();
    await originalClick(page, 977, 575);
    if (direct && !stressOnly) {
      await expect(page.getByRole('region', { name:'战斗结算' })).toBeVisible({ timeout:15000 });
      await originalClick(page, 667, 575);
    }
    await expect(page.getByRole('region', { name: '选择关卡' })).toBeVisible({ timeout: 15000 });
  });
}
