import {expect,test} from '@playwright/test';
import {writeFile} from 'node:fs/promises';
import type {UiClientRequest,UiHostMessage} from '../../runtime/ui/protocol';
import type {DirectDrawReceipt} from '../../runtime/ui/direct-battle-port';
import {openChooser,originalClick,originalPointMapper} from './navigation';

test('从空档设置进入全技能怪海，报告最慢时段并保留原存档',async({page},info)=>{
  test.setTimeout(240000);
  await page.addInitScript(()=>{
    const rows:unknown[]=[];
    Object.assign(window,{pauseSamples:rows});
    const add=(type:string,data:unknown)=>{rows.push({at:performance.now(),wall:Date.now(),type,data});if(rows.length>170)rows.shift();};
    window.addEventListener('qa-pause-sample',e=>add('fgui',(e as CustomEvent).detail));
    for(const kind of ['pointerdown','pointerup']) window.addEventListener(kind,(e:Event)=>{
      const p=e as PointerEvent, target=e.target as Element;
      add(kind,{x:p.clientX,y:p.clientY,buttons:p.buttons,id:p.pointerId,tag:target.tagName,aria:target.getAttribute('aria-label'),
        trusted:e.isTrusted,hit:document.elementFromPoint(p.clientX,p.clientY)?.outerHTML.slice(0,140)});
    },true);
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
        if(message.type==='click') {seen.clicks++;add('sent-click',{id:message.componentId,count:seen.clicks});}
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
    let throttle;
    if(expectedWindow==='战斗暂停' && Number(process.env['QA_PAUSE_SLOW'])>1) {
      throttle=await page.context().newCDPSession(page);
      await throttle.send('Emulation.setCPUThrottlingRate',{rate:Number(process.env['QA_PAUSE_SLOW'])});
    }
    const timing:Array<{name:string;at:number}>=[];
    Reflect.set(globalThis,'qaPointerTiming',timing);
    const cached=process.env['QA_PAUSE_METHOD']==='mapped'?(await originalPointMapper(page))(x,y):undefined;
    const before=(await observation()).clicks;
    const attempts:unknown[]=[];
    const inspect=()=>page.evaluate(()=>window.dispatchEvent(new Event('qa-inspect-pause')));
    await inspect();
    // An input before the authored transition is ready may be ignored. Once sent, let
    // the busy worker handle it. A second tap on the original pause screen resumes play.
    timing.push({name:'deadline-start',at:Date.now()});
    await expect(async()=>{
      const started=Date.now();
      try {
        const initial=await observation();
        if(initial.clicks===before) {
          if(cached) {
            timing.push({name:'mouse-click-start',at:Date.now()});
            await page.mouse.click(cached.x,cached.y);
            timing.push({name:'mouse-click-returned',at:Date.now()});
          } else await originalClick(page,x,y);
        }
        const after=await observation();
        attempts.push({started,finished:Date.now(),initial:{...initial},after:{...after}});
        expect(after.clicks).toBeGreaterThan(before);
      } catch(e) {attempts.push({started,error:String(e)});throw e;}
    }).toPass({timeout:15000}).catch(async error=>{
      await inspect();
      const evidence=await page.evaluate(()=>({
        vis:document.visibilityState,active:document.activeElement?.outerHTML.slice(0,100),focused:document.hasFocus(),
        view:[innerWidth,innerHeight,devicePixelRatio],seen:Reflect.get(window,'stressObservation'),rows:Reflect.get(window,'pauseSamples'),
        regions:[...document.querySelectorAll('[role="region"]')].map(n=>n.getAttribute('aria-label')),
        canvas:[...document.querySelectorAll('canvas')].map(c=>({rect:c.getBoundingClientRect().toJSON(),w:c.width,h:c.height,css:c.className,
          aria:c.getAttribute('aria-label'),pointer:getComputedStyle(c).pointerEvents,display:getComputedStyle(c).display})),
        live:document.querySelector('.stress-live')?.textContent}));
      const value=JSON.stringify({...evidence,attempts,timing},null,2);
      await writeFile(info.outputPath('native-pause-check.json'),value);
      console.log('NATIVE_PAUSE',JSON.stringify({before,x,y,expectedWindow,seen:evidence.seen,last:evidence.rows.slice(-12)}));
      await page.screenshot({path:info.outputPath('native-pause.png'),timeout:5000}).catch(()=>{});
      throw error;
    });
    await expect(page.getByRole('region',{name:expectedWindow,exact:true})).toBeVisible({timeout:25000});
    expect((await observation()).clicks).toBe(before+1);
    if(throttle){await throttle.send('Emulation.setCPUThrottlingRate',{rate:1});await throttle.detach();}
    await inspect();
    const success=await page.evaluate(()=>({seen:Reflect.get(window,'stressObservation'),rows:Reflect.get(window,'pauseSamples')}));
    await writeFile(info.outputPath('native-pause-ok-'+before+'.json'),JSON.stringify({...success,timing,attempts},null,2));
  }
  const openTab=async()=>{
    await page.getByRole('button',{name:'网页设置'}).click();
    await page.getByRole('button',{name:'压测',exact:true}).click();
  };
  const saveKeys=()=>page.evaluate(()=>Object.keys(localStorage).filter(k=>k.includes('progress')).sort().map(k=>[k,localStorage.getItem(k)]));
  await page.goto('./');
  await expect(page.getByRole('region',{name:'魔物抵御战活动主页'})).toBeVisible({timeout:45000});
  await expect(page.locator('#startup')).toHaveCount(0);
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
