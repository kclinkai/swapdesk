import { _electron as electron, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { ownedUIEnvironment, observeOwnedCommands, captureOwnedUIFailure, ownedSwitchButton, previewOwnedSwitch, openOwnedDetails, sendOwnedInput } from './owned-ui-harness.mjs';
import { installOwnedClipboard, cleanupOwnedResources } from './owned-clipboard.mjs';
const root=realpathSync(mkdtempSync(join(tmpdir(),'swapdesk-analytics-ui-'))),output='artifacts/ui/analytics';mkdirSync(output,{recursive:true});writeFileSync(join(root,'.claude.json'),' {"hasCompletedOnboarding":true,"lastOnboardingVersion":"2.1.292"}');
const fixture=resolve('tests/fixtures/fake-cli.mjs'),env=ownedUIEnvironment(root);let app,page,failure;const errors=[];
const invoke=command=>page.evaluate(command=>window.relay.invoke(command),command),query=()=>({from:Date.now()-86400000,to:Date.now()+1000});
async function launch(){app=await electron.launch({executablePath:process.env.SWAPDESK_APP,args:process.env.SWAPDESK_APP?[]:[resolve('.')],env,timeout:30000});await installOwnedClipboard(app);await observeOwnedCommands(app);page=await app.firstWindow();page.setDefaultTimeout(15000);page.on('pageerror',e=>errors.push(e.message));await expect(page.getByRole('heading',{name:'대시보드.'})).toBeVisible();}
async function collect(){return invoke({type:'analytics.collect',query:query()});}
async function waitForIdle(id, provider) {
  // Discovery runs every two seconds. A one-second polling backoff can
  // miss its last notification inside the five-second assertion window.
  const timeout = 5000, deadline = performance.now() + timeout;
  await expect.poll(() => page.evaluate(async ({ id, remaining }) => {
    const read = async () => (await window.relay.invoke({ type: 'snapshot' })).sessions.find(s => s.id === id);
    let stop, timer;
    const changed = new Promise(resolve => {
      stop = window.relay.subscribe(event => {
        if (event.type === 'state' && event.snapshot.sessions.some(s => s.id === id && s.state === 'idle')) resolve(true);
      }, { type: 'application' });
      timer = setTimeout(() => { stop(); resolve(false); }, remaining);
    });
    try {
      const current = await read();
      if (current?.state !== 'starting' || !(await changed)) return current;
      return await read();
    } finally { clearTimeout(timer); stop(); }
  }, { id, remaining: Math.max(0, deadline - performance.now()) }), { timeout }).toMatchObject({
    id, state: 'idle', ...(provider === 'codex' && { codexBinding: { status: 'verified' } }),
  });
}
try {
  await launch();await invoke({type:'settings.update',settings:{claudePath:fixture,codexPath:fixture}});
  await page.getByRole('navigation', { name: '주 메뉴' }).getByRole('button',{name:'사용량·비용',exact:true}).click();await expect(page.getByText('이 조건에 해당하는 기록이 없습니다.',{exact:true}).first()).toBeVisible();
  const converting=page.getByText('사용량 기록을 새 형식으로 정리하고 있습니다. 몇 분 걸릴 수 있으며 그동안에도 작업할 수 있습니다.',{exact:true}),snapshot=await invoke({type:'snapshot'});
  const showState=snapshot=>app.evaluate(({BrowserWindow},snapshot)=>BrowserWindow.getAllWindows()[0].webContents.send('relay:event',{type:'state',snapshot}),snapshot);
  await expect(async()=>{await showState({...snapshot,convertingUsage:true});await expect(converting).toBeVisible({timeout:500});}).toPass({timeout:10000});
  await page.screenshot({path:join(output,'converting.png')});
  await showState(snapshot);await expect(converting).toHaveCount(0);
  const workIds=[];
  for(const provider of ['claude','codex']) {
    const a=await invoke({type:'account.add',provider,name:`${provider} Usage A`}),b=await invoke({type:'account.add',provider,name:`${provider} Usage B`});
    for(const account of [a,b]){writeFileSync(join(account.directory,'.fixture-auth.json'),'{}');writeFileSync(join(account.directory,'.fixture-token-usage.json'),JSON.stringify({model:provider==='claude'?'claude-opus-4-6':'gpt-6.1-sol',input:1000,output:100,cacheRead:200,cacheWrite:50,cacheWrite5m:300,cacheWrite1h:400}));await invoke({type:'account.refresh',id:account.id});}
    const session=await invoke({type:'session.start',id:a.id,cwd:root,name:`${provider} Continued work`});workIds.push(session.id);await waitForIdle(session.id,provider);await sendOwnedInput(invoke, session.id, 'owned first turn\r');
    await expect.poll(async()=>(await collect()).accounts.find(row=>row.key===a.id)?.output).toBe(100);await expect.poll(async()=>(await invoke({type:'snapshot'})).sessions.find(s=>s.id===session.id)?.nativeId).toMatch(/^[a-f0-9-]{36}$/);
    const native=(await invoke({type:'snapshot'})).sessions.find(s=>s.id===session.id).nativeId;
    await page.getByRole('button',{name:/^계정 \d+$/}).click();const card=page.locator('.account-card').filter({has:page.getByRole('heading',{name:b.name,exact:true})});await card.getByRole('button',{name:'작업 가져오기',exact:true}).click();const preview=await previewOwnedSwitch(page);await expect(preview.getByText(session.name,{exact:true})).toBeVisible();await expect(preview.getByText(`선택한 작업의 전체 대화 기록과 Claude가 읽은 파일 내용이 ${b.name} 계정과 그 조직에 전달됩니다.`,{exact:true})).toHaveCount(provider==='claude'?1:0);await ownedSwitchButton(page).click();await expect(page.locator('.toast')).toContainText(`전환 완료 · ${b.name}`,{timeout:15000});await expect(page.getByRole('dialog')).toHaveCount(0);assert.equal((await invoke({type:'snapshot'})).sessions.find(s=>s.id===session.id)?.accountId,b.id);await waitForIdle(session.id,provider);assert.equal((await invoke({type:'snapshot'})).sessions.find(s=>s.id===session.id).nativeId,native);
    await sendOwnedInput(invoke, session.id, 'owned continued turn\r');await expect.poll(async()=>(await collect()).accounts.find(row=>row.key===b.id)?.output).toBe(100);const report=await collect(),executions=report.executions.filter(e=>e.workId===session.id);assert.equal(executions.length,2);assert.deepEqual(new Set(executions.map(e=>e.accountId)),new Set([a.id,b.id]));assert.ok(executions.every(e=>e.nativeId===native));assert.equal(report.accounts.find(row=>row.key===a.id).output,100);if(provider==='codex')assert.equal(report.total.cacheWrite,100);await page.getByRole('navigation', { name: '주 메뉴' }).getByRole('button',{name:'사용량·비용',exact:true}).click();await expect(page.getByRole('heading',{name:'현재 실행 중인 프로젝트',exact:true})).toBeVisible();const running=page.locator('.panel').filter({has:page.getByRole('heading',{name:'현재 실행 중인 프로젝트',exact:true})}).locator('.activity-row').filter({has:page.getByRole('button',{name:session.name,exact:true})});await expect(running).toBeVisible();await expect(running).toContainText(/\$[\d.]+프로젝트 합계$/);await invoke({type:'session.stop',id:session.id});
  }
  await page.getByRole('navigation', { name: '주 메뉴' }).getByRole('button',{name:'사용량·비용',exact:true}).click();const analytics=page.getByLabel('사용량과 비용 분석',{exact:true});await analytics.getByLabel('분석 서비스').selectOption('claude');await expect.poll(async()=>(await invoke({type:'analytics.get',query:{...query(),provider:'claude'}})).total.output).toBe(200);await openOwnedDetails(page,'추가 필터');await analytics.getByLabel('분석 대화').selectOption(workIds[0]);await expect(analytics.getByRole('heading',{name:'대화 실행 이력',exact:true})).toBeVisible();await analytics.screenshot({path:join(output,'conversation-and-cost.png')});
  await analytics.getByRole('button',{name:'필터 초기화',exact:true}).click();await expect(analytics.getByRole('heading',{name:'계산에 사용할 가격',exact:true})).toBeVisible();await analytics.locator('summary').filter({hasText:'사용자 단가 조정'}).click();await analytics.getByLabel('사용자 단가 모델').fill('claude-opus-4-6');for(const [label,value] of [['입력 단가','1'],['출력 단가','2'],['캐시 읽기 단가','0.1'],['5분 캐시 쓰기 단가','1.25'],['1시간 캐시 쓰기 단가','2']])await analytics.getByLabel(label,{exact:true}).fill(value);await analytics.getByRole('button',{name:'사용자 단가 저장',exact:true}).click();await expect.poll(async()=>(await invoke({type:'analytics.prices.get'})).revision).toBe(1);await expect(analytics.getByText('claude-opus-4-6 · 사용자 단가',{exact:true})).toBeVisible();
  const saved=await invoke({type:'analytics.prices.get'});await invoke({type:'analytics.prices.update',overrides:[...saved.overrides,{...saved.overrides[0],model:'claude-opus-5-5'}],expected:saved.revision});await analytics.getByRole('button',{name:'최신 단가 불러오기',exact:true}).click();
  const fast=analytics.getByText(/^빠른 모드\(공식 배율 적용\)/);await expect(fast).toHaveCount(1);await expect(fast).toContainText('입력 $2.00 · 출력 $4.00 · 읽기 $0.20 · 5분 쓰기 $2.50 · 1시간 쓰기 $4.00');
  const official=await invoke({type:'analytics.get',query:{...query(),provider:'claude',priceVersion:'standard-usd-2026-12-22'}}),custom=await invoke({type:'analytics.get',query:{...query(),provider:'claude'}});assert.ok(official.total.costUsd>custom.total.costUsd);await analytics.getByLabel('분석 가격 버전').selectOption('standard-usd-2026-12-22');await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(980,700));await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);await analytics.getByLabel('사용자 단가 서비스').selectOption('codex');await expect(analytics.getByLabel('캐시 쓰기 단가',{exact:true})).toBeVisible();await expect(analytics.getByLabel('1시간 캐시 쓰기 단가',{exact:true})).toHaveCount(0);await page.screenshot({path:join(output,'minimum-window.png')});
  const csv=join(root,'owned-usage.csv');await app.evaluate(({dialog},path)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath:path});},csv);await analytics.getByRole('button',{name:'CSV 저장',exact:true}).click();await expect.poll(()=>existsSync(csv)?readFileSync(csv,'utf8'):'').toContain('standard-usd-2026-12-22');const bytes=readFileSync(csv,'utf8');assert.equal(bytes.includes('owned first turn'),false);assert.equal(bytes.includes('owned continued turn'),false);
  const limits=analytics.locator('details').filter({has:page.getByRole('heading',{name:'한도 조회 이력',exact:true})});await limits.locator('summary').click();await expect(limits.getByRole('columnheader')).toContainText(['계정','5시간 / 리셋','주간 / 리셋','조회 시각']);await expect(limits.locator('tbody tr').first().locator('td').nth(1)).toHaveText(/^\d+% \d+\. \d+\. \d\d:\d\d$/);await expect(limits).not.toContainText('% 사용');
  const pastDirectory=join(root,'.claude','projects','historical-project');mkdirSync(pastDirectory,{recursive:true});
  const past=JSON.stringify({type:'assistant',sessionId:randomUUID(),cwd:join(root,'historical-project'),timestamp:new Date(Date.now()-3600000).toISOString(),message:{id:'owned-historical-request',model:'claude-opus-4-6',usage:{input_tokens:50,output_tokens:7},content:[{type:'text',text:'owned private historical text'}]}})+'\n';
  writeFileSync(join(pastDirectory,'past.jsonl'),past);
  await expect.poll(async()=>(await collect()).unknownAttributionEvents).toBe(1);
  assert.equal(readFileSync(join(pastDirectory,'past.jsonl'),'utf8'),past);
  const before=await collect();assert.equal(before.total.output,407);await app.close();app=null;await launch();const after=await collect();assert.equal(after.total.output,407);assert.equal(after.unknownAttributionEvents,1);assert.equal(after.accounts.find(row=>row.key.startsWith('unknown:claude:')).output,7);assert.equal(after.executions.length,4);assert.equal((await invoke({type:'analytics.prices.get'})).revision,2);await page.getByRole('navigation', { name: '주 메뉴' }).getByRole('button',{name:'사용량·비용',exact:true}).click();await expect(page.getByRole('heading',{name:'대화 실행 이력',exact:true})).toBeVisible();await page.screenshot({path:join(output,'restart.png')});assert.deepEqual(errors,[]);
  console.log('PASS: owned Electron native conversation survives Claude/Codex account switch, execution attribution and deduplication, analytics filters, immutable price versions, CSV privacy, default-profile historical collection without invented attribution and restart readback; provider requests 0.');
}catch(error){failure=error;await captureOwnedUIFailure({app,page,root,output,error,rendererErrors:errors});throw error;}finally{await cleanupOwnedResources([()=>app?.close()],()=>rmSync(root,{recursive:true,force:true}),failure);}
