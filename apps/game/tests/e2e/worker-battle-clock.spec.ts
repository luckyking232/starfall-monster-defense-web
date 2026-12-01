import { expect, test, type Page } from '@playwright/test';
import type { UiClientRequest, UiEvent, UiHostMessage } from '../../runtime/ui/protocol';
import { openChooser, originalClick } from './navigation';

type Control = Extract<UiEvent, { name: 'rule-control' }>;
interface Observation {
  epoch: number;
  step: number;
  timeScale: number;
  ticks: number;
  controls: Control[];
  held: boolean;
  choiceCards: { id: number; revealed: boolean }[];
}
interface ProbeWindow extends Window {
  clockObservation: Observation;
  releaseWindowFeedback(): void;
}

async function enter(page: Page, delay: 'pause-close' | 'choice-shown') {
  await page.addInitScript((delay) => {
    const probe = window as unknown as ProbeWindow;
    const state: Observation = { epoch: 0, step: 0, timeScale: 0, ticks: 0, controls: [], held: false, choiceCards: [] };
    probe.clockObservation = state;
    let choiceRoot: number | undefined;
    let choiceListId: number | undefined;
    let released = false;
    let pending: (() => void) | undefined;
    probe.releaseWindowFeedback = () => {
      released = true;
      pending?.();
      pending = undefined;
    };
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        const add = this.addEventListener.bind(this);
        add('message', ({ data }: MessageEvent<UiHostMessage>) => {
          if (data.type === 'open' && data.window === 'MiniGameSkillChoiceWindow') {
            choiceRoot = data.rootId;
            choiceListId = data.tree.children.find(node => node.name === 'Main')?.children.find(node => node.name === 'TipsList')?.id;
            state.choiceCards = [];
          } else if (data.type === 'close' && data.window === 'MiniGameSkillChoiceWindow') {
            choiceListId = undefined;
            state.choiceCards = [];
          } else if (data.type === 'ops' && choiceListId !== undefined) {
            for (const op of data.ops) {
              if (op.op === 'list-clear' && op.id === choiceListId) state.choiceCards = [];
              if (op.op === 'list-add' && op.id === choiceListId) state.choiceCards.push({ id: op.item.id, revealed: false });
              if (op.op === 'transition-play' && op.name === 'up') {
                const card = state.choiceCards.find(card => card.id === op.id);
                if (card) card.revealed = true;
              }
            }
          }
          if (data.type !== 'event') return;
          const event = data.event;
          if (event.name === 'start-battle') {
            state.epoch = event.battleEpoch ?? 0;
            state.step = 0;
          } else if (event.name === 'rule-steps') {
            state.step = event.firstStep + event.completedAt.length - 1;
          } else if (event.name === 'battle-clock') {
            state.timeScale = event.timeScale;
          } else if (event.name === 'rule-control') {
            state.controls.push(event);
          }
        });
        this.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
          if (type !== 'message' || typeof listener !== 'function') return add(type, listener, options);
          add(type, (event: Event) => {
            const data = (event as MessageEvent<UiHostMessage>).data;
            if (delay === 'pause-close' && !released && data.type === 'close' && data.window === 'MiniGameBattlePauseWindow') {
              state.held = true;
              pending = () => listener.call(this, event);
            } else listener.call(this, event);
          }, options);
        }) as typeof this.addEventListener;
      }

      override postMessage(message: UiClientRequest, options?: StructuredSerializeOptions | Transferable[]): void {
        if (message.type === 'presentation' && message.signal.kind === 'tick') state.ticks++;
        if (delay === 'choice-shown' && !released && message.type === 'presentation' &&
            message.signal.kind === 'shown' && message.signal.rootId === choiceRoot) {
          state.held = true;
          pending = () => super.postMessage(message, options as StructuredSerializeOptions);
          return;
        }
        super.postMessage(message, options as StructuredSerializeOptions);
      }
    };
  }, delay);
  await page.goto('./?battleClock=worker&ruleTelemetry=1');
  await openChooser(page);
  await originalClick(page, 145, 274);
  await expect.poll(async () => (await observe(page)).step, { timeout: 30000 }).toBeGreaterThan(0);
  await originalClick(page, 247, 47);
  await expect.poll(async () => (await observe(page)).timeScale).toBe(2);
}

function observe(page: Page): Promise<Observation> {
  return page.evaluate(() => (window as unknown as ProbeWindow).clockObservation);
}

function environment(page: Page, hidden: boolean): Promise<void> {
  return page.evaluate(hidden => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

test('Worker Rules resume at two times speed while the old pause is still visible', async ({ page }) => {
  await enter(page, 'pause-close');
  const hud = page.getByRole('region', { name: '魔物抵御战战场' });
  const pause = page.getByRole('region', { name: '战斗暂停' });
  const exit = page.getByRole('region', { name: '确认退出战斗' });
  const choice = page.getByRole('region', { name: '选择强化' });
  const openExit = async () => {
    while (!(await exit.isVisible())) {
      await expect(hud.or(choice)).toBeVisible();
      if (await choice.isVisible()) {
        // Rules may reach a natural upgrade before the HUD receives the exit click.
        await expect.poll(async () => {
          const { choiceCards } = await observe(page);
          return choiceCards.length > 0 && choiceCards.every(card => card.revealed);
        }).toBe(true);
        const count = (await observe(page)).choiceCards.length;
        const width = count * 280 + (count - 1) * 40;
        await originalClick(page, 207 + Math.floor((920 - width) / 2) + 140, 355);
        await originalClick(page, 667, 654);
        await expect(choice).toBeHidden();
      } else {
        await originalClick(page, 79, 47);
        await expect(exit.or(choice)).toBeVisible();
      }
    }
  };
  await page.getByRole('button', { name: '网页设置' }).click();
  await expect.poll(async () => (await observe(page)).controls.at(-1)).toMatchObject({ control: 'environment', timeScale: 0 });
  const suspended = (await observe(page)).step;
  let commands = (await observe(page)).controls.length;
  await environment(page, true);
  await expect.poll(async () => (await observe(page)).controls.length).toBeGreaterThan(commands);
  commands = (await observe(page)).controls.length;
  await environment(page, false);
  await expect.poll(async () => (await observe(page)).controls.length).toBeGreaterThan(commands);
  expect((await observe(page)).step).toBe(suspended);
  await page.getByRole('button', { name: '关闭' }).click();
  await expect(pause).toBeVisible();
  await originalClick(page, 660, 380);
  await expect.poll(async () => (await observe(page)).held).toBe(true);
  const resumed = (await observe(page)).controls.filter(control => control.control === 'click' && control.timeScale === 2).at(-1);
  expect(resumed).toMatchObject({ battleEpoch: 1, step: suspended, applied: true });
  await expect.poll(async () => (await observe(page)).step).toBeGreaterThan(suspended + 2);
  expect((await observe(page)).ticks).toBe(0);
  await expect(pause).toBeVisible();
  await page.evaluate(() => (window as unknown as ProbeWindow).releaseWindowFeedback());

  await openExit();
  await originalClick(page, 356, 575);
  await expect(exit).toBeHidden();
  await openExit();
  await originalClick(page, 977, 575);
  await expect(page.getByRole('region', { name: '战斗结算' })).toBeVisible();
  await originalClick(page, 667, 575);
  await expect(page.getByRole('region', { name: '选择关卡', exact: true })).toBeVisible();
  await originalClick(page, 145, 274);
  await expect.poll(async () => (await observe(page)).epoch).toBe(2);
  await expect.poll(async () => (await observe(page)).step).toBeGreaterThan(0);
});

test('the natural choice waits for its window receipt while the Worker owns rule time', async ({ page }) => {
  test.setTimeout(90000);
  await enter(page, 'choice-shown');
  await expect.poll(async () => (await observe(page)).held, { timeout: 50000 }).toBe(true);
  const choice = page.getByRole('region', { name: '选择强化' });
  await expect(choice).toBeVisible();
  const boundary = (await observe(page)).step;
  await page.waitForTimeout(350);
  expect(await observe(page)).toMatchObject({ step: boundary, timeScale: 0, ticks: 0 });
  await page.evaluate(() => (window as unknown as ProbeWindow).releaseWindowFeedback());
  await page.waitForTimeout(550);
  await originalClick(page, 365, 340);
  await originalClick(page, 667, 654);
  await expect(choice).toBeHidden();
  await expect.poll(async () => (await observe(page)).step).toBeGreaterThan(boundary);
});
