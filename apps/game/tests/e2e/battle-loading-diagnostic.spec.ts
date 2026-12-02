import { expect, test } from '@playwright/test';
import { openChooser, originalClick } from './navigation';

test.use({viewport:{width:390,height:844}});

test('竖屏可读到过场贴图的失败原因，复制诊断后可重试进入战斗', async ({page}) => {
  test.setTimeout(90000);
  const texture = /\/effects\/textures\/-1762514740419280320\.png$/;
  let blocked = true;
  let failures = 0;
  await page.route(texture, async route => {
    if (!blocked) { await route.continue(); return; }
    failures++;
    await route.fulfill({status:503,contentType:'text/plain',body:'Temporary loading texture outage'});
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator,'clipboard',{value:{
      writeText:async (text: string) => { Object.assign(window,{copiedBattleDiagnosis:text}); },
    }});
  });

  await page.goto('./?irrelevant=private-diagnostic-marker');
  await openChooser(page);
  await expect(page.locator('.battle-wait-diagnostic')).toHaveCount(0);
  await originalClick(page,145,274);
  const failure = page.locator('.battle-wait-row').filter({hasText:'过场画面加载失败'});
  await expect(failure.locator('.battle-wait-reason')).toBeVisible({timeout:30000});
  await expect(failure.locator('.battle-wait-reason')).toContainText('原版过场特效');
  await expect(failure.getByRole('button',{name:'复制诊断'})).toBeHidden();
  const priorFailures = failures;
  expect(priorFailures).toBeGreaterThan(0);

  await failure.getByText('查看诊断',{exact:true}).click();
  await failure.getByRole('button',{name:'复制诊断'}).click();
  const copied = await page.evaluate(() => (window as Window & {copiedBattleDiagnosis?:string}).copiedBattleDiagnosis);
  const build = await page.locator('meta[name="game-build"]').getAttribute('content');
  expect(build).toBeTruthy();
  expect(copied).toContain(`构建 ${build}`);
  expect(copied).toContain('关卡 78000001');
  expect(copied).toContain('-1762514740419280320.png');
  expect(copied).not.toContain('private-diagnostic-marker');

  blocked = false;
  await failure.getByRole('button',{name:'重试画面'}).click();
  await expect(page.getByRole('region',{name:'魔物抵御战战场'})).toBeVisible({timeout:30000});
  await expect(page.locator('.battle-wait-diagnostic')).toHaveCount(0);
});
