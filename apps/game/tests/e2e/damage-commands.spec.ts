import { expect, test } from '@playwright/test';
import { openFixture } from './fixture';
import { openChooser, originalClick } from './navigation';

for (const [renderer, staticHeal] of [['canvas', true], ['webgl', true], ['webgl', false]] as const) {
  test(`local compact damage commands match original ${renderer} popup pixels and cleanup (${staticHeal ? 'static' : 'animated'} heal)`, async ({ page }) => {
    await openFixture(page);
    const result = await page.evaluate(async ({ renderer, staticHeal }) => {
      const { FguiRuntime } = await import(/* @vite-ignore */ new URL('assets/fgui-probe.js', document.baseURI).href);
      const authored = await (await fetch('assets/fgui/ActivityDungeon1017Battle.json')).json();
      const healId = authored.componentIndex.GreenHpNumberTips;
      if (staticHeal) delete authored.components[healId].transitions;
      const names = ['NormalHitNumberTips','CritHitNumberTips','GreenHpNumberTips'];
      const summaries = [];
      for (const mode of ['original','compact','flatten','sampled']) {
        const compact = mode !== 'original';
        const flattened = mode === 'flatten' || mode === 'sampled';
        const pkg = structuredClone(authored);
        const container = document.createElement('div');
        document.getElementById('app')!.append(container);
        const runtime = new FguiRuntime(container, () => {}, true, undefined, true,
          { renderer, damageBatch:true, damageFlatten:flattened, damageTimeline:mode === 'sampled' });
        runtime.stepTransitions = () => {};
        let nextId = 0;
        const wrap = (source: any, componentId = '', overrides: object = {}) => ({
          id:++nextId, source, componentId, packageId:pkg.package.id, name:source.name, type:source.objectType,
          objectType:source.objectType, x:source.x??0, y:source.y??0, width:source.width??0, height:source.height??0,
          alpha:source.alpha??1, visible:true, touchable:true, controllers:{}, clickHandlerCount:0,
          text:source.text, transitions:source.transitions, children:[], ...overrides,
        });
        const open = async () => {
          const tree=wrap({name:'HUD',objectType:'Component',width:1334,height:750});
          return {id:tree.id, node:await runtime.showTree('MiniGameBattleUIWindow',tree)};
        };
        let hud = await open();
        // Exercise the valid no-transition branch after the original asset hash check.
        if (staticHeal) delete runtime.registry.package('ActivityDungeon1017Battle').components[healId].transitions;
        const stacks = new Map<number, Set<any>>();
        const add = async (rows: number[]) => {
          if (compact) {
            const op = {op:'damage-popups',id:hud.id,start:0,count:rows.length/5};
            await runtime.prepareOps([op]);
            runtime.addDamagePopups(hud.id,new Float64Array(rows),op.start,op.count);
            return;
          }
          for (let i = 0;i < rows.length;i += 5) {
            const [kind,target,text,x,y] = rows.slice(i,i+5);
            const original = pkg.components[pkg.componentIndex[names[kind!]!]];
            const body = original.children[0];
            const popup = wrap(original,original.id,{x,y,children:[wrap(body,body.src,{
              children:pkg.components[body.src].children.map((label:any)=>wrap(label,'',label.name==='NumberTxt'?{text:String(text)}:{})),
            })]});
            await runtime.prepareOps([{op:'child-add',id:hud.id,item:popup}]);
            const node = runtime.addChild(hud.id,popup);
            const same = stacks.get(target!) ?? new Set();
            for (const prior of same) runtime.setPosition(prior.path,prior.x,prior.y-prior.height/2);
            same.add(node);
            stacks.set(target!,same);
            if (original.transitions) runtime.playTransition(popup.id,'in',{scaled:true,onComplete:()=>{
              same.delete(node);
              runtime.removeChild(popup.id);
            }});
          }
        };
        const frames: Uint8ClampedArray[] = [];
        const sample = async (x=220, y=150, width=310, height=220) => {
          const image=await new Promise<HTMLImageElement>(resolve=>runtime.game.renderer.snapshotArea(x,y,width,height,resolve));
          const canvas=document.createElement('canvas');
          canvas.width=image.width;
          canvas.height=image.height;
          const context=canvas.getContext('2d')!;
          context.drawImage(image,0,0);
          frames.push(context.getImageData(0,0,canvas.width,canvas.height).data);
        };
        runtime.setTransitionTimeScale(2);
        await add([0,10,13295,330,250, 1,10,7954,341,255, 2,10,83,328,272, 0,20,19283,351,233]);
        const originals = [...hud.node.children.values()] as any[];
        if (flattened) for (const root of originals) {
          const [body] = root.children.values();
          if (![...body.children.values()].every((label: any, index: number) =>
            body.container.list[index] === label.content && label.container.list.length === 0)) throw new Error('Popup labels were not flattened in order');
        }
        await sample();
        runtime.updateTransitions(66.5);
        await sample();
        runtime.setTransitionTimeScale(0);
        runtime.updateTransitions(250);
        await sample();
        runtime.setTransitionTimeScale(2);
        runtime.updateTransitions(239);
        await sample();
        runtime.updateTransitions(115);
        const surviving = [...hud.node.children.values()].map((node: any) => node.source.name);
        const movedLabel = (data:any) => data.components[data.componentIndex.CritHitNumber].children.find((label:any) => label.name === 'NumberTxt');
        movedLabel(pkg).x += 0.75;
        movedLabel(runtime.registry.package('ActivityDungeon1017Battle')).x += 0.75;
        await add([1,10,658,346,260]);
        await sample();
        const replacement = [...hud.node.children.values()].find((node: any) => node.source.name === 'CritHitNumberTips');
        if (compact && replacement !== originals[1]) throw new Error('The same critical popup wrapper should be reused');
        await add([1,12,1234567890,-7,12, 0,13,97654321,21,22]);
        runtime.updateTransitions(51.2);
        await sample(0,0,120,95);
        runtime.close('MiniGameBattleUIWindow');
        stacks.clear();
        hud = await open();
        runtime.updateTransitions(900);
        await add([0,10,94,330,250]);
        await sample();
        summaries.push({ frames, surviving, children:hud.node.children.size, active:runtime.game.canvas.dataset.damageCommands,
          flattened:runtime.game.canvas.dataset.damageFlatten, timeline:runtime.game.canvas.dataset.damageTimeline });
        runtime.dispose();
        container.remove();
      }
      const [baseline,...candidates] = summaries;
      const differences = candidates.map(candidate=>baseline!.frames.map((frame,index)=>frame.reduce(
        (n,byte,i)=>n+Number(byte!==candidate.frames[index]![i]),0)));
      return { differences, surviving:summaries.map(s=>s.surviving), children:summaries.map(s=>s.children), active:summaries.map(s=>s.active),
        flattened:summaries.at(-1)?.flattened, timelines:summaries.map(s=>s.timeline),
        visible:baseline!.frames.every(frame=>frame.some(value=>value!==0)) };
    },{renderer,staticHeal});
    expect(result.active).toEqual(['0','1','1','1']);
    expect(result.timelines).toEqual(['original','original','original','sampled']);
    expect(result.flattened).toBe('1');
    expect(result.surviving).toEqual(Array.from({length:4}, () => staticHeal ? ['GreenHpNumberTips'] : []));
    expect(result.children).toEqual([1,1,1,1]);
    expect(result.visible).toBe(true);
    expect(result.differences).toEqual(Array.from({length:3}, () => [0,0,0,0,0,0,0]));
  });
}

test('the original player drives local damage commands from live combat', async ({ page }) => {
  test.setTimeout(150000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('./');
  await openChooser(page);
  await originalClick(page,145,274);
  const battle = page.getByRole('region',{name:'魔物抵御战战场'});
  // The WebGL2 worker prepares the full original stage before the HUD becomes active.
  await expect(battle).toBeVisible({timeout:60000});
  const fgui = page.locator('canvas[data-damage-commands]');
  await expect(fgui).toHaveAttribute('data-damage-commands','1',{timeout:30000});
  await originalClick(page,79,47);
  await expect(page.getByRole('region',{name:'确认退出战斗'})).toBeVisible();
  await originalClick(page,977,575);
  await expect(page.getByRole('region',{name:'战斗结算'})).toBeVisible();
  await originalClick(page,667,575);
  await expect(page.getByRole('region',{name:'选择关卡',exact:true})).toBeVisible();
  await originalClick(page,145,274);
  await expect(battle).toBeVisible({timeout:60000});
  expect(errors).toEqual([]);
});
