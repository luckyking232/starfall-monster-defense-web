import {expect,test} from '@playwright/test';
import type {UiClientRequest,UiHostMessage} from '../../runtime/ui/protocol';
import type {DirectDrawReceipt} from '../../runtime/ui/direct-battle-port';
import {openChooser,originalPointMapper} from './navigation';

test('从空档设置进入全技能怪海，报告最慢时段并保留原存档',async({page},info)=>{
  test.setTimeout(240000);
  await page.addInitScript(()=>{
    const seen={starts:0,frame:0,opponents:0,heroes:[] as number[],choiceWindows:0,clicks:0};
    Object.assign(window,{stressObservation:seen});
    const remember = (frame:number,opponents:number) => {
      seen.frame=frame;
      seen.opponents=Math.max(seen.opponents,opponents);
    };
    window.addEventListener('starfall:direct-drawn',event=>{
      const {frame,counts}=(event as CustomEvent<DirectDrawReceipt>).detail;
      remember(frame,counts.opponents);
    });
    window.addEventListener('starfall:compact-world',event=>{
      const {state}=(event as CustomEvent<{state:{fixedFrame:number;units:{camp:number}[]}}>).detail;
      remember(state.fixedFrame,state.units.filter(unit=>unit.camp===2).length);
    });
    const Base=window.Worker;
    window.Worker=class extends Base {
      override postMessage(message:UiClientRequest,options?:StructuredSerializeOptions|Transferable[]) {
        if(message.type==='click') seen.clicks++;
        super.postMessage(message,options as StructuredSerializeOptions);
      }
      constructor(url:string|URL,options?:WorkerOptions){
        super(url,options);
        this.addEventListener('message',({data}:MessageEvent<UiHostMessage>)=>{
          if(data.type==='event' && data.event.name==='start-battle') { seen.starts++; seen.frame=0; seen.opponents=0; }
          if(data.type==='event' && data.event.name==='stress-loadout') seen.heroes=data.event.report.cards.map(card=>card.id);
          if(data.type==='open' && data.window==='MiniGameSkillChoiceWindow') seen.choiceWindows++;
          if(data.type==='event' && data.event.name==='world'){
            const s=data.event.state;
            remember(s.fixedFrame,s.units.filter(u=>u.camp===2).length);
          }
        });
      }
    };
  });
  const observation=()=>page.evaluate(()=>(window as Window & {stressObservation?:{starts:number;frame:number;opponents:number;heroes:number[];choiceWindows:number;clicks:number}}).stressObservation!);
  // A received rule frame can precede its actual draw during a graphics fallback.
  // Pausing freezes the report, so wait for a completed second and a measured interval first.
  const waitForTimedDraws = () => expect(page.locator('.stress-live')).toHaveText(
    /最差一秒 \d+ FPS.*P95 \d+ ms/, {timeout:30000});
  async function pressOriginalOnce(x:number,y:number,expectedWindow:string) {
    const before=(await observation()).clicks;
    const point=mapOriginalPoint(x,y);
    const tap=()=>page.mouse.click(point.x,point.y);
    await tap();
    // Layout and the first input dispatch may take seconds on a software renderer.
    // A native transition can ignore an early tap. Retry only while no action was sent.
    if ((await observation()).clicks===before) {
      await expect(async()=>{
        if ((await observation()).clicks===before) await tap();
        expect((await observation()).clicks).toBe(before+1);
      }).toPass({timeout:15000});
    }
    await expect(page.getByRole('region',{name:expectedWindow,exact:true})).toBeVisible({timeout:25000});
    expect((await observation()).clicks).toBe(before+1);
  }
  const openTab=async()=>{
    await page.getByRole('button',{name:'网页设置'}).click();
    await page.getByRole('button',{name:'压测',exact:true}).click();
  };
  const saveKeys=()=>page.evaluate(()=>Object.keys(localStorage).filter(k=>k.includes('progress')).sort().map(k=>[k,localStorage.getItem(k)]));
  await page.goto('./');
  await expect(page.getByRole('region',{name:'魔物抵御战活动主页'})).toBeVisible({timeout:45000});
  await expect(page.locator('#startup')).toHaveCount(0);
  // This scenario uses one fixed viewport. Measure its FGUI canvas before starting the dense battle.
  const mapOriginalPoint=await originalPointMapper(page);
  const before=await saveKeys();
  await openTab();
  await expect(page.getByLabel('压测渲染方式')).toHaveCount(0);
  await page.getByRole('button',{name:'开始怪海压测'}).click();
  const battlefield = page.getByRole('region',{name:'魔物抵御战战场'});
  await expect(battlefield).toBeVisible({timeout:90000});
  await expect.poll(async()=>(await observation()).opponents,{timeout:25000}).toBeGreaterThanOrEqual(60);
  await expect.poll(async()=>(await observation()).frame,{timeout:20000}).toBeGreaterThan(125);
  expect((await observation()).heroes.sort((a,b)=>a-b)).toEqual([78000101,78000102,78000103,78000104,78000105]);
  await waitForTimedDraws();
  await pressOriginalOnce(163,47,'战斗暂停');
  await openTab();
  await expect(page.getByRole('dialog')).toContainText('P99');
  const report = page.getByRole('region',{name:'压测统计'});
  await expect(report.getByText('最差一秒',{exact:true}).locator('..').locator('dd')).toHaveText(/^\d+ FPS$/);
  await expect(report.getByText('帧间隔 P99',{exact:true}).locator('..').locator('dd')).toHaveText(/\d+\.\d ms/);
  const simulated = await report.getByText('游戏时间推进',{exact:true}).locator('..').locator('dd').innerText();
  expect(parseFloat(simulated)).toBeGreaterThan(0);
  await expect(page.getByText('实际配置 · 15 项技能 · 135 次强化')).toBeVisible();
  await page.getByText('实际配置 · 15 项技能 · 135 次强化').click();
  await expect(page.getByRole('cell',{name:'16 / 2 / 1'})).toHaveCount(5);
  await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{
    configurable:true,value:{writeText:async(value:string)=>{document.documentElement.dataset['copiedReport']=value;}},
  }));
  await page.getByRole('button',{name:'复制压测结果'}).click();
  const copied=await page.locator('html').getAttribute('data-copied-report');
  expect(copied).toContain('游戏时间推进');
  expect(copied).toContain(simulated);
  expect(copied).toContain(await page.locator('meta[name="game-build"]').getAttribute('content'));
  await page.screenshot({path:info.outputPath('stress-report.png')});
  await page.getByRole('button',{name:'结束压测',exact:true}).click();
  await expect(page.getByRole('button',{name:'开始怪海压测'})).toBeEnabled();
  await expect(page.getByRole('dialog')).toContainText('上次采样');
  expect(await saveKeys()).toEqual(before);
  await page.getByRole('button',{name:'关闭',exact:true}).click();
  await openChooser(page);
  await openTab();
  await page.getByRole('button',{name:'开始怪海压测'}).click();
  await expect(battlefield).toBeVisible({timeout:90000});
  await expect.poll(async()=>(await observation()).frame,{timeout:20000}).toBeGreaterThan(100);
  const surface = page.locator('canvas[aria-label="战场画面"]');
  const renderer = await surface.getAttribute('data-renderer');
  expect(['canvas','webgl']).toContain(renderer);
  await waitForTimedDraws();
  await openTab();
  await expect(report).toContainText(renderer === 'webgl' ? 'WebGL' : 'Canvas');
  await expect(report.getByText('最差一秒',{exact:true}).locator('..').locator('dd')).toHaveText(/^\d+ FPS$/);
  await page.getByRole('button',{name:'关闭',exact:true}).click();
  await pressOriginalOnce(79,47,'确认退出战斗');
  await pressOriginalOnce(977,575,'选择关卡');
  await openTab();
  await expect(page.getByRole('button',{name:'开始怪海压测'})).toBeEnabled();
  await expect(page.getByRole('dialog')).toContainText('P99');
  expect((await observation()).choiceWindows).toBe(0);
  expect((await observation()).starts).toBe(2);
  expect(await saveKeys()).toEqual(before);
});
