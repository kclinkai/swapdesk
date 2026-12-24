import { _electron as electron, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { tsImport } from 'tsx/esm/api';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { installOwnedNetwork, macLanguage, ownedUIEnvironment, captureOwnedUIFailure } from './owned-ui-harness.mjs';
import { cleanupOwnedResources } from './owned-clipboard.mjs';
const root=mkdtempSync(join(tmpdir(),'swapdesk-language-help-')), output=resolve('artifacts/ui/localization-help');
mkdirSync(output,{recursive:true});let app,page,failure;const errors=[];
const invoke=command=>page.evaluate(command=>window.relay.invoke(command),command);
async function launch(){app=await electron.launch({executablePath:process.env.SWAPDESK_APP,args:process.env.SWAPDESK_APP?[]:[resolve('.'),...macLanguage('en-US')],env:ownedUIEnvironment(root,{},process.env.SWAPDESK_APP?'en':null),timeout:30000});await installOwnedNetwork(app); page=await app.firstWindow();page.setDefaultTimeout(12000);page.on('pageerror',error=>errors.push(error.message));}
async function firstLanguage(tag,language,heading){
  const home=mkdtempSync(join(tmpdir(),'swapdesk-first-language-')),first=await electron.launch({args:[resolve('.'),...macLanguage(tag)],env:ownedUIEnvironment(home,{},null),timeout:30000});
  try{
    await installOwnedNetwork(first);const shown=await first.firstWindow();
    await expect(shown.getByRole('heading',{name:heading,exact:true})).toBeVisible();await expect(shown.locator('html')).toHaveAttribute('lang',language);
    assert.equal(JSON.parse(readFileSync(join(home,'.swapdesk/state.json'),'utf8')).settings.language,language);
  }finally{await first.close();rmSync(home,{recursive:true,force:true});}
}
try {
  if(!process.env.SWAPDESK_APP)for(const first of [['ko-KR','ko','대시보드.'],['zh-Hans-CN','zh-CN','仪表盘.'],['ja-JP','en','Dashboard.']])await firstLanguage(...first);
  await launch();
  await expect(page.getByRole('heading',{name:'Dashboard.',exact:true})).toBeVisible();
  const choose=()=>page.getByLabel('Language / 语言 / 언어',{exact:true});
  await expect(choose()).toHaveValue('en');assert.equal((await invoke({type:'snapshot'})).settings.language,'en');
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(980,740));
  await page.screenshot({path:join(output,'english-first-install.png')});
  await choose().selectOption('zh-CN');await expect(page.locator('html')).toHaveAttribute('lang','zh-CN');
  await expect(page.getByRole('button',{name:'帮助',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'帮助',exact:true}).click();
  const dialog=()=>page.getByRole('dialog');
  await expect(dialog()).toBeVisible();await expect(dialog().getByRole('article')).toContainText('仪表盘');
  await dialog().getByRole('searchbox').fill('账号');
  await expect(dialog().getByRole('list').getByRole('button').first()).toHaveAttribute('aria-pressed','true');
  await expect(dialog().getByRole('article',{name:'账号',exact:true})).toBeVisible();
  await dialog().getByRole('searchbox').fill('계정 미확인');
  await expect(dialog().getByRole('button',{name:/历史用量与账号归属/})).toBeVisible();
  await dialog().getByRole('button',{name:/历史用量与账号归属/}).click();
  await expect(dialog().getByRole('article')).toContainText('账号总量低不表示文件没有令牌');
  await page.screenshot({path:join(output,'chinese-history-help.png')});
  await page.keyboard.press('Escape');await expect(dialog()).toHaveCount(0);await expect(page.getByRole('button',{name:'帮助',exact:true})).toBeFocused();
  await choose().selectOption('ko');await expect(page.locator('html')).toHaveAttribute('lang','ko');
  await app.close();app=null;await launch();
  await expect(page.getByRole('heading',{name:'대시보드.',exact:true})).toBeVisible();await expect(choose()).toHaveValue('ko');
  const pages=['대시보드','계정','작업 세션','사용량·비용','자동 개시','리셋권','활동 기록'];
  for(const name of pages){await page.locator('nav').getByRole('button',{name,exact:false}).click();await page.locator('.topbar').getByRole('button',{name:'도움말',exact:true}).click();await expect(dialog().getByRole('article')).toBeVisible();await expect(dialog().getByRole('button',{name:'이 페이지',exact:true})).toHaveAttribute('aria-pressed','true');await page.keyboard.press('Escape');}
  await page.getByRole('button',{name:/^설정 v/}).click();await page.locator('.topbar').getByRole('button',{name:'도움말',exact:true}).click();
  await dialog().getByRole('button',{name:'용어',exact:true}).click();await dialog().getByRole('searchbox').fill('ＣＡＣＨＥ');await expect(dialog().getByRole('list')).toContainText('캐시');
  await dialog().getByRole('searchbox').fill('zzzz-no-such-feature');await expect(dialog().getByText('검색 결과가 없습니다.',{exact:true})).toBeVisible();
  await dialog().getByRole('button',{name:'전체 보기',exact:true}).click();
  const { helpEntries } = await tsImport('../src/help-content.ts', import.meta.url);
  const restored = dialog().getByRole('list').getByRole('button');
  await expect(restored).toHaveCount(helpEntries.length);
  assert.deepEqual((await restored.locator('strong').allTextContents()).sort(), helpEntries.map(entry => entry.title.ko).sort());
  await dialog().getByRole('searchbox').fill('디스크 용량 정리');
  await restored.filter({ hasText: 'Codex 대화 저장 공간' }).click();
  await expect(dialog().getByRole('article')).toHaveAccessibleName('Codex 대화 저장 공간');
  await dialog().getByRole('searchbox').fill('token');await dialog().getByRole('button',{name:/토큰/}).first().click();await dialog().getByRole('button',{name:'페이지 열기',exact:true}).click();
  await expect(dialog()).toHaveCount(0);await expect(page.getByRole('heading',{name:'사용량·비용.',exact:true})).toBeVisible();
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(980,740));
  await page.locator('.topbar').getByRole('button',{name:'도움말',exact:true}).click();await page.screenshot({path:join(output,'korean-usage-help.png')});
  const overflow=await dialog().evaluate(el=>({width:el.getBoundingClientRect().width,viewport:innerWidth,overflow:el.scrollWidth-el.clientWidth}));assert.ok(overflow.width<=overflow.viewport&&overflow.overflow<=1);
  await page.keyboard.press('Escape');await page.screenshot({path:join(output,'korean-usage.png')});
  await page.getByRole('button',{name:/^설정 v/}).click();await choose().selectOption('en');
  await expect(page.locator('html')).toHaveAttribute('lang','en');await expect(page.getByRole('heading',{name:'Settings.',exact:true})).toBeVisible();
  await page.locator('.topbar').getByRole('button',{name:'Help',exact:true}).click();
  const article=dialog().getByRole('article'), results=dialog().getByRole('list').getByRole('button');
  await dialog().locator('.segmented').getByRole('button',{name:'Help',exact:true}).click();
  await results.filter({hasText:'Settings, CLI integration and devices'}).click();
  // Only what has to be done in order is a list. Paragraphs stay whole.
  const settings=helpEntries.find(entry=>entry.id==='settings');
  assert.deepEqual(await article.getByRole('listitem').allTextContents(),settings.sections.flatMap(section=>(section.steps??[]).map(step=>step.en)));
  assert.deepEqual(await article.getByRole('heading',{level:4}).allTextContents(),settings.sections.map(section=>section.title.en));
  await article.evaluate(element=>{element.scrollTop=500;});
  assert.ok(await article.evaluate(element=>element.scrollTop)>0);
  const usage=results.filter({hasText:'Usage, costs and charts'});
  await usage.click();
  await expect(usage).toBeFocused();
  await expect(article).toHaveAccessibleName('Usage, costs and charts');
  assert.equal(await article.evaluate(element=>element.scrollTop),0);
  await page.keyboard.press('Escape');
  const state=JSON.parse(readFileSync(join(root,'.swapdesk/state.json'),'utf8'));assert.equal(state.settings.language,'en');assert.deepEqual(state.accounts,[]);
  assert.equal(existsSync(join(root,'.claude')),false);assert.equal(existsSync(join(root,'.codex/auth.json')),false);assert.deepEqual(errors,[]);
  console.log(`PASS: ${process.env.SWAPDESK_APP ? 'packaged English fixture' : 'first language of the Mac or English'}, three saved languages, restart, eight page help buttons, offline global/glossary multilingual search, empty recovery, page navigation, focus and minimum-window layout; owned home, no provider traffic.`);
} catch(error){failure=error;await captureOwnedUIFailure({app,page,root,output,error,rendererErrors:errors});throw error;}
finally{await cleanupOwnedResources([()=>app?.close()],()=>rmSync(root,{recursive:true,force:true}),failure);}
