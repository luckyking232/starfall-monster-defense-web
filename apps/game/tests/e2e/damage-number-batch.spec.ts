import { expect, test } from '@playwright/test';
import { openFixture } from './fixture';
import { openChooser, originalClick } from './navigation';

for (const renderer of ['canvas', 'webgl'] as const) {
  test(`batched damage digits preserve ${renderer} pixels across the original transitions`, async ({ page }) => {
    await openFixture(page);
    const result = await page.evaluate(async (renderer) => {
      const { FguiRuntime } = await import(/* @vite-ignore */ new URL('assets/fgui-probe.js', document.baseURI).href);
      const pkg = await (await fetch('assets/fgui/ActivityDungeon1017Battle.json')).json();
      const types = ['NormalHitNumberTips', 'CritHitNumberTips', 'GreenHpNumberTips'];
      const samples = [];
      for (const damageBatch of [false, true]) {
        const element = document.createElement('div');
        document.getElementById('app')!.append(element);
        const runtime = new FguiRuntime(element, () => {}, true, undefined, false, { renderer, damageBatch });
        runtime.stepTransitions = () => {};
        let id = 0;
        const wrap = (source: any, componentId = '', overrides: object = {}) => ({
          id: ++id, source, componentId, packageId: pkg.package.id, name: source.name, type: source.objectType,
          objectType: source.objectType, x: source.x ?? 0, y: source.y ?? 0, width: source.width ?? 0, height: source.height ?? 0,
          alpha: source.alpha ?? 1, visible: true, touchable: true, controllers: {}, clickHandlerCount: 0,
          text: source.text, transitions: source.transitions, children: [], ...overrides,
        });
        const hud = wrap({ name: 'HUD', objectType: 'Component', width: 1334, height: 750 });
        await runtime.showTree('MiniGameBattleUIWindow', hud);
        const completed: number[] = [];
        const pop = (type: string, text: string, x: number, y: number) => {
          const rootDefinition = pkg.components[pkg.componentIndex[type]];
          const number = rootDefinition.children[0];
          const definition = pkg.components[number.src];
          const popup = wrap(rootDefinition, rootDefinition.id, { x, y, children: [wrap(number, number.src, {
            children: definition.children.map((label: any) => wrap(label, '', label.name === 'NumberTxt' ? { text } : {})),
          })] });
          const node = runtime.addChild(hud.id, popup);
          runtime.playTransition(popup.id, 'in', { scaled: true, onComplete: () => completed.push(popup.id) });
          const numberNode = node.children.values().next().value;
          return { id: popup.id, node, number: numberNode.children.get('NumberTxt'), icon: numberNode.children.get('PicLeft') };
        };
        const normal = pop(types[0]!, '0123456789', 341, 260);
        const critical = pop(types[1]!, '987654', 378, 262);
        const healing = pop(types[2]!, '80509', 364, 284);
        const frames: Uint8ClampedArray[] = [];
        const capture = async () => {
          const image = await new Promise<HTMLImageElement>(resolve => runtime.game.renderer.snapshotArea(200, 135, 380, 220, resolve));
          const canvas = document.createElement('canvas');
          canvas.width = image.width;
          canvas.height = image.height;
          const context = canvas.getContext('2d')!;
          context.drawImage(image, 0, 0);
          frames.push(context.getImageData(0, 0, canvas.width, canvas.height).data);
        };
        runtime.setTransitionTimeScale(2);
        await capture();
        runtime.updateTransitions(36.5);
        await capture();
        runtime.updateTransitions(88.5);
        await capture();
        runtime.setTransitionTimeScale(0);
        runtime.updateTransitions(240);
        await capture();
        runtime.setTransitionTimeScale(2);
        runtime.setPosition(runtime.componentPath(healing.id), 364, 270);
        runtime.updateTransitions(173);
        await capture();
        runtime.removeChild(normal.id);
        const reused = pop(types[0]!, '7', 344, 266);
        runtime.updateTransitions(35.5);
        await capture();
        runtime.updateTransitions(500);
        const details = { renderer: runtime.game.renderer.type, content: critical.number.content.type, icon: critical.icon.content.type,
          reuse: reused.node.container === normal.node.container, completed };
        samples.push({ frames, details });
        runtime.dispose();
        element.remove();
      }
      const legacy = samples[0]!;
      const batch = samples[1]!;
      const differences = legacy.frames.map((frame, index) => frame.reduce((count, value, pixel) =>
        count + Number(value !== batch.frames[index]![pixel]), 0));
      const visible = batch.frames.map(frame => frame.some(value => value !== 0));
      return { differences, visible, legacy: legacy.details, batch: batch.details };
    }, renderer);
    expect(result.legacy.renderer).toBe(renderer === 'canvas' ? 1 : 2);
    expect(result.batch.renderer).toBe(result.legacy.renderer);
    expect(result.legacy.content).toBe('Container');
    expect(result.batch).toEqual({ ...result.legacy, content: 'Blitter', reuse: true, icon: 'Container' });
    expect(result.visible).toEqual([true, true, true, true, true, true]);
    expect(result.differences).toEqual([0, 0, 0, 0, 0, 0]);
  });
}

test('live battle hits activate the selected damage producer and glyph batch', async ({ page }) => {
  await page.goto('./?battleProfile=custom&damageBatch=1&damageSemantic=1');
  await openChooser(page);
  await originalClick(page, 145, 274);
  await expect(page.getByRole('region', { name: '魔物抵御战战场' })).toBeVisible();
  const fgui = page.locator('canvas[data-damage-batch][data-damage-semantic]');
  await expect(fgui).toHaveAttribute('data-damage-batch', '1', { timeout: 30000 });
  await expect(fgui).toHaveAttribute('data-damage-semantic', '1');
});
