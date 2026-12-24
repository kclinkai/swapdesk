import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync, appendFileSync, readFileSync, statSync, renameSync, symlinkSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { temporary, account } from './helpers';
import { eventRows } from './legacy-ledger';
import { UsageLedger, usageKey } from '../electron/usage-ledger';
import { collectUsage, type UsageSource } from '../electron/usage-collector';
import { parseUsage, type ParserState } from '../electron/usage-parser';
import { equivalentCost, OFFICIAL_RATES, PRICE_VERSION } from '../electron/usage-pricing';
import { AnalyticsService } from '../electron/analytics-service';
import { directoryIdentity } from '../electron/file-publication';
import { commandSchema } from '../electron/controller';
import { processBirth } from '../electron/external-sessions';
import { unwrapCommandResult } from '../shared/response-schema';
import { analyticsQuerySchema } from '../shared/analytics-query';
import type { UsageEvent } from '../shared/analytics';
const query={from:0,to:86400000};
const event=(values:Partial<UsageEvent>={}):UsageEvent=>({id:usageKey('event'),origin:randomUUID(),provider:'claude',nativeId:randomUUID(),parentNativeId:null,requestId:'message-1',at:1500,model:'claude-opus-4-6',accountId:null,accountName:'계정 미확인',projectId:usageKey('project'),project:'Project',workId:null,executionId:null,input:1000,output:100,cacheRead:200,cacheWrite:0,cacheWrite5m:300,cacheWrite1h:400,cacheWriteUnknown:0,contextTokens:1900,attribution:'unknown',...values});
const iso=(at:number)=>new Date(at).toISOString();
test('calendar limits agree in the analytics view and all three command paths', () => {
  const year = { from: Date.UTC(2024, 0, 1), to: Date.UTC(2025, 0, 1), calendarZone: 'UTC' };
  for (const [range, valid] of [
    [year, true],
    [{ ...year, from: year.from + 1 }, false],
    [{ ...year, to: year.to + 86_400_000 }, false],
    [{ ...year, calendarZone: 'Invalid/Zone' }, false],
    [{ from: year.from, to: year.to + 1 }, false],
    [{ ...year, from: year.from + 1, rolling: true }, true],
    [{ ...year, to: year.to + 1, rolling: true }, false],
    [{ ...year, rolling: true, calendarZone: 'Invalid/Zone' }, false],
  ] as const) {
    assert.equal(analyticsQuerySchema.safeParse(range).success, valid);
    for (const type of ['analytics.get', 'analytics.collect', 'analytics.export']) {
      assert.equal(commandSchema.safeParse({ type, query: range }).success, valid, type);
    }
  }
});
const claudeRow=(native:string,at=1500,output=100)=>({type:'assistant',sessionId:native,cwd:'/owned/Project',timestamp:iso(at),message:{id:'message-1',model:'claude-opus-4-6',content:[{type:'text',text:'private response never retained'}],usage:{input_tokens:1000,output_tokens:output,cache_read_input_tokens:200,cache_creation_input_tokens:700,cache_creation:{ephemeral_5m_input_tokens:300,ephemeral_1h_input_tokens:400}}}});
test('selected comparison series retain per-account and per-model daily values, gaps, unknown prices and historical unknown accounts',async t=>{
  const root=temporary(t),ledger=new UsageLedger(root),a=randomUUID(),b=randomUUID(),p=usageKey('A'),q=usageKey('B');
  const values=[event({id:usageKey('a0'),origin:ledger.origin,accountId:a,accountName:'A',attribution:'confirmed',projectId:p,at:1500,output:100}),event({id:usageKey('b1'),origin:ledger.origin,accountId:b,accountName:'B',attribution:'confirmed',projectId:q,at:86400000+1500,output:200}),event({id:usageKey('a2'),origin:ledger.origin,accountId:a,accountName:'A',attribution:'confirmed',projectId:p,at:2*86400000+1500,model:'unpriced-model',output:300}),event({id:usageKey('unknown3'),origin:ledger.origin,projectId:q,at:3*86400000+1500,output:400})];
  values.forEach(value=>ledger.event(value));ledger.close();
  const service=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{}),range={from:0,to:4*86400000};
  try {
    const accounts=service.report({...range,comparison:{group:'accounts',keys:[a,b]}}).comparison!;
    assert.equal(accounts.series.length,2);assert.equal(accounts.series[0].total.output,400);assert.equal(accounts.series[1].total.output,200);assert.deepEqual(accounts.series[0].days.map(row=>row.key),['1970-01-01','1970-01-03']);assert.equal(accounts.series[0].days[1].costUsd,null);
    const all=service.report({...range,comparison:{group:'accounts'}});assert.ok(all.comparison!.series.some(item=>item.total.key.startsWith('unknown:')));assert.equal(all.unknownAttributionEvents,1);
    const models=service.report({...range,comparison:{group:'models',keys:['claude:claude-opus-4-6','claude:unpriced-model']}}).comparison!;
    assert.equal(models.series[0].total.output,700);assert.equal(models.series[1].total.costUsd,null);assert.equal(models.series[1].total.output,300);
    const projects=service.report({...range,comparison:{group:'projects',keys:[p,q]}}).comparison!;assert.equal(projects.series[0].days[0].costUsd,equivalentCost(values[0]));assert.equal(projects.series[1].total.output,600);
    const devices=service.report({...range,comparison:{group:'devices'}}).comparison!;assert.equal(devices.series.length,1);assert.equal(devices.series[0].total.output,1000);
    assert.equal(service.report({...range,comparison:{group:'projects',keys:[]}}).comparison!.series.length,0);
    assert.equal(analyticsQuerySchema.safeParse({...range,comparison:{group:'projects',keys:[p,p]}}).success,false);
    assert.equal(analyticsQuerySchema.safeParse({...range,comparison:{group:'projects',keys:Array.from({length:7},(_,i)=>String(i))}}).success,false);
  }finally{await service.close();}
});
test('Claude recorded counters preserve cache categories and deduplicate streaming updates without content',t=>{
  const root=temporary(t),a=account(root),native=randomUUID(),folder=join(a.directory,'projects','owned');mkdirSync(folder,{recursive:true});const path=join(folder,`${native}.jsonl`),source:UsageSource={id:a.id,name:a.name,provider:a.provider,root:directoryIdentity(a.directory)};
  writeFileSync(path,JSON.stringify(claudeRow(native))+'\n');collectUsage(root,[source]);let ledger=new UsageLedger(root);assert.equal(ledger.events(query).length,1);assert.equal(ledger.events(query)[0].output,100);ledger.close();
  appendFileSync(path,JSON.stringify(claudeRow(native,1500,180))+'\n');collectUsage(root,[source]);ledger=new UsageLedger(root);const values=ledger.events(query);assert.equal(values.length,1);assert.equal(values[0].output,180);assert.equal(values[0].cacheWrite1h,400);assert.equal(values[0].attribution,'unknown');assert.equal(JSON.stringify(values).includes('private response'),false);ledger.close();assert.equal(readFileSync(join(root,'usage.sqlite')).includes(Buffer.from('private response')),false);assert.equal(statSync(join(root,'usage.sqlite')).mode&0o777,0o600);
});
test('Codex cumulative usage counts deltas once, excludes cached input and does not double reasoning output',()=>{
  const state:ParserState={},native=randomUUID();parseUsage('codex',{type:'session_meta',payload:{id:native,cwd:'/Project'}},state);parseUsage('codex',{type:'turn_context',payload:{model:'gpt-6.1-sol'}},state);
  const row=(input:number,cached:number,output:number,lastInput=input,lastCached=cached,lastOutput=output)=>({type:'event_msg',timestamp:iso(1500+input),payload:{type:'token_count',info:{total_token_usage:{input_tokens:input,cached_input_tokens:cached,output_tokens:output,reasoning_output_tokens:5},last_token_usage:{input_tokens:lastInput,cached_input_tokens:lastCached,output_tokens:lastOutput,reasoning_output_tokens:5}}}});
  const first=parseUsage('codex',row(100,40,20),state)!;assert.equal(first.input,60);assert.equal(first.cacheRead,40);assert.equal(first.output,20);assert.equal(first.contextTokens,100);assert.equal(parseUsage('codex',row(100,40,20),state),null);
  const next=parseUsage('codex',row(300,100,50,200,60,30),state)!;assert.equal(next.input,140);assert.equal(next.output,30);assert.equal(next.model,'gpt-6.1-sol');assert.equal(parseUsage('codex',{...row(10,0,1),timestamp:iso(2000)},state),null);assert.equal(state.partial,true);
});
test('Codex missing cumulative turns are marked partial without inventing a request, date or price',()=>{
  const state:ParserState={nativeId:randomUUID(),model:'gpt-6.1-sol'};const value=parseUsage('codex',{type:'event_msg',timestamp:iso(2000),payload:{type:'token_count',info:{total_token_usage:{input_tokens:1000,cached_input_tokens:0,output_tokens:100},last_token_usage:{input_tokens:200,cached_input_tokens:0,output_tokens:10}}}},state)!;assert.equal(value,null);assert.equal(state.totals?.[0],1000);assert.equal(state.partial,true);
});
test('incremental collector retries incomplete lines, survives replacement and copied transcripts without duplicate costs',t=>{
  const root=temporary(t),a=account(root),b=account(root),native=randomUUID(),folder=join(a.directory,'projects','p');mkdirSync(folder,{recursive:true});const path=join(folder,`${native}.jsonl`),json=JSON.stringify(claudeRow(native)),source=(a:ReturnType<typeof account>):UsageSource=>({id:a.id,name:a.name,provider:a.provider,root:directoryIdentity(a.directory)});
  writeFileSync(path,json.slice(0,80));assert.equal(collectUsage(root,[source(a)]).partial,true);let ledger=new UsageLedger(root);assert.equal(ledger.events(query).length,0);ledger.close();appendFileSync(path,json.slice(80)+'\n');collectUsage(root,[source(a)]);
  renameSync(path,path+'.retained');writeFileSync(path,json+'\n');const copy=join(b.directory,'projects','p');mkdirSync(copy,{recursive:true});writeFileSync(join(copy,`${native}.jsonl`),json+'\n');collectUsage(root,[source(a),source(b)]);ledger=new UsageLedger(root);assert.equal(ledger.events(query).length,1);ledger.close();
});
test('late native binding and account switch keep the same conversation with separate execution attribution',t=>{
  let now=1000;t.mock.method(Date,'now',()=>now);const root=temporary(t),a=account(root,{name:'A',provider:'codex'}),b=account(root,{name:'B',provider:'codex'}),work=randomUUID(),native=randomUUID();let ledger=new UsageLedger(root);
  const first=ledger.start({id:work,provider:'codex',nativeId:null,cwd:root},a,1);ledger.event(event({provider:'codex',nativeId:native,model:'gpt-6.1-sol',workId:null,origin:ledger.origin,cacheWrite5m:0,cacheWrite1h:0}));ledger.bind(first.id,native);ledger.reconcile();assert.equal(ledger.events(query)[0].accountId,a.id);
  now=2000;ledger.end(first.id);now=2100;const second=ledger.start({id:work,provider:'codex',nativeId:native,cwd:root},b,2);ledger.event(event({id:usageKey('second'),provider:'codex',nativeId:native,at:2500,model:'gpt-6.1-sol',origin:ledger.origin,cacheWrite5m:0,cacheWrite1h:0}));ledger.reconcile();const values=ledger.events(query);assert.deepEqual(values.map(e=>e.accountId),[a.id,b.id]);assert.deepEqual(new Set(values.map(e=>e.workId)),new Set([work]));assert.equal(ledger.executions(work).length,2);assert.equal(ledger.executions(work)[0].settingsRevision,2);ledger.close();ledger=new UsageLedger(root);assert.equal(ledger.executions(work).find(e=>e.id===second.id)!.accountId,b.id);assert.equal(ledger.events(query)[0].accountId,a.id);ledger.close();
});
test('overlapping executions leave attribution unknown rather than selecting an arbitrary account',t=>{const root=temporary(t),a=account(root),b=account(root),native=randomUUID(),work=randomUUID(),ledger=new UsageLedger(root);ledger.start({id:work,provider:'claude',nativeId:native,cwd:root,startedAt:1000},a,0);ledger.start({id:work,provider:'claude',nativeId:native,cwd:root,startedAt:1000},b,0);ledger.event(event({nativeId:native,origin:ledger.origin}));ledger.reconcile();assert.equal(ledger.events(query)[0].accountId,null);ledger.close();});
test('official price calculation applies cache duration and the full long-context tier at the exact boundary',()=>{
  assert.equal(equivalentCost(event()),(1000*5+100*25+200*.5+300*6.25+400*10)/1e6);
  const base=event({provider:'codex',model:'gpt-6.1-sol',input:1000,output:100,cacheRead:200,cacheWrite:0,cacheWrite5m:0,cacheWrite1h:0,contextTokens:272000});assert.equal(equivalentCost(base),.00302);assert.equal(equivalentCost({...base,contextTokens:272001}),.00554);
  assert.equal(equivalentCost({...base,contextTokens:null}),null);assert.equal(equivalentCost(event({cacheWriteUnknown:1})),null);assert.equal(equivalentCost(event({model:'opus'})),null);assert.equal(equivalentCost(event({model:'unreleased-model'})),null);
  assert.equal(equivalentCost({...base,model:'gpt-5.3-codex',cacheWrite:10}),null);
});
test('unobserved app executions stop attribution at last collection while external starts stay distinct',t=>{
  const root=temporary(t),a=account(root),ledger=new UsageLedger(root),work=randomUUID(),native=randomUUID();
  const own=ledger.start({id:work,provider:'claude',nativeId:native,cwd:root,startedAt:1000},a,0),external=ledger.start({id:randomUUID(),provider:'claude',nativeId:randomUUID(),cwd:root,startedAt:1200},a,0,true,{pid:process.pid,birth:processBirth(process.pid)});
  ledger.setMetadata('collected-at','1800');ledger.interruptUnobserved();
  assert.equal(ledger.executions(work)[0].state,'interrupted');assert.equal(ledger.executions(work)[0].endedAt,1800);
  assert.equal(ledger.executions().find(value=>value.id===external.id)!.endedAt,null);assert.equal(ledger.resolve(event({origin:ledger.origin,nativeId:native,at:2000})).executionId,null);assert.equal(ledger.resolve(event({origin:ledger.origin,nativeId:native,at:1500})).executionId,own.id);ledger.close();
});
test('idle collection backs off, wakes for work, and resumes promptly when history advances',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const root=temporary(t),a=account(root),folder=join(a.directory,'projects','p');mkdirSync(folder,{recursive:true});
  const sessions: import('../shared/types').ManagedSession[]=[],source:UsageSource={id:a.id,name:a.name,provider:'claude',root:directoryIdentity(a.directory)};
  let scans=0;const service=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>{scans++;return [source];},()=>sessions,()=>{});
  try {
    const thread=()=>(service as unknown as {worker:object|null}).worker;
    service.start();await service.collect();assert.equal(scans,1);
    const first=thread();assert.ok(first);
    t.mock.timers.tick(59999);assert.equal(scans,1);
    t.mock.timers.tick(1);await service.collect();assert.equal(scans,2);
    assert.equal(thread(),first,'a quiet minute must not start another thread');
    sessions.push({id:randomUUID(),accountId:a.id,provider:'claude',kind:'work',name:'Work',cwd:root,nativeId:randomUUID(),transcript:null,startedAt:Date.now(),state:'busy'});
    service.wake();t.mock.timers.tick(0);await service.collect();assert.equal(scans,3);
    sessions[0].state='idle';writeFileSync(join(folder,'usage.jsonl'),JSON.stringify(claudeRow(randomUUID()))+'\n');
    await service.collect();assert.equal(scans,4);
    t.mock.timers.tick(4999);assert.equal(scans,4);t.mock.timers.tick(1);await service.collect();assert.equal(scans,5);
    t.mock.timers.tick(59999);assert.equal(scans,5);t.mock.timers.tick(1);await service.collect();assert.equal(scans,6);
    // A terminal started a CLI: collect now, then every 5 seconds for a minute.
    service.terminalStarted();t.mock.timers.tick(0);await service.collect();assert.equal(scans,7);
    for(let n=8;n<=19;n++){t.mock.timers.tick(5000);await service.collect();assert.equal(scans,n);}
    t.mock.timers.tick(59999);assert.equal(scans,19);
    await service.close();t.mock.timers.tick(60001);assert.equal(scans,19);
  } finally {await service.close();t.mock.timers.reset();}
});
test('bounded background collection leaves the main event loop available and marks unfinished history',async t=>{
  const root=temporary(t),a=account(root),native=randomUUID(),folder=join(a.directory,'projects','p');mkdirSync(folder,{recursive:true});
  writeFileSync(join(folder,`${native}.jsonl`),(JSON.stringify({type:'user',content:'private-body'.repeat(70000)})+'\n').repeat(20)+JSON.stringify(claudeRow(native))+'\n');
  let ticks=0;const timer=setInterval(()=>ticks++,1);const service=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[{id:a.id,name:a.name,provider:'claude',root:directoryIdentity(a.directory)}],()=>[],()=>{},()=>['다른 프로필을 확인하지 못했습니다.']);
  try{await service.collect();assert.ok(ticks>0);const report=service.report(query);assert.equal(report.partial,true);assert.match(report.error!,/다른 프로필/);assert.equal(report.total.events,0);const ledger=new UsageLedger(root),cursor=ledger.db.prepare('SELECT data FROM sources LIMIT 1').get()!;assert.ok(JSON.parse(cursor.data as string).offset<=2*1024*1024);ledger.close();}finally{clearInterval(timer);await service.close();}
});
test('price overrides create immutable versions and stale writes cannot change earlier cost calculations',t=>{
  const root=temporary(t),ledger=new UsageLedger(root);ledger.event(event({origin:ledger.origin}));ledger.close();const service=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{}),official=service.report(query);
  const values={provider:'claude' as const,model:'claude-opus-4-6',input:1,output:2,cacheRead:.1,cacheWrite5m:1.25,cacheWrite1h:2},first=service.updatePrices([values],0),cost=service.report(query).total.costUsd;assert.ok(cost!<official.total.costUsd!);assert.equal(service.report({...query,priceVersion:official.priceVersion}).total.costUsd,official.total.costUsd);
  service.updatePrices([{...values,input:3}],first.revision);assert.equal(service.report({...query,priceVersion:first.activeVersion}).total.costUsd,cost);assert.throws(()=>service.updatePrices([],first.revision),/변경/);assert.match(service.csv({...query,priceVersion:first.activeVersion}),new RegExp(first.activeVersion));assert.equal(service.prices().versions.length,3);assert.deepEqual(service.report(query).customModels,['claude:claude-opus-4-6']);
  const fresh=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{});assert.equal(fresh.report({...query,priceVersion:first.activeVersion}).total.costUsd,cost);assert.equal(fresh.prices().revision,2);
});
test('fast mode requests use the fast mode price and stay separate from standard requests',t=>{
  const root=temporary(t),a=account(root),folder=join(a.directory,'projects','p'),native=randomUUID();mkdirSync(folder,{recursive:true});
  const row=(id:string,at:number,speed?:string,model='claude-opus-5-6')=>({type:'assistant',sessionId:native,cwd:'/owned/project',timestamp:iso(at),message:{id,model,usage:{input_tokens:1_000_000,output_tokens:0,cache_read_input_tokens:1_000_000,cache_creation_input_tokens:0,...(speed?{speed}:{})}}});
  const write=(name:string,rows:unknown[])=>writeFileSync(join(folder,name),rows.map(row=>JSON.stringify(row)).join('\n')+'\n'),collect=()=>collectUsage(root,[{id:a.id,name:a.name,provider:'claude',root:directoryIdentity(a.directory)}]);
  const costs=()=>{const report=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{}).report(query);return Object.fromEntries(report.models.map(row=>[row.label,row.costUsd]));};
  write(`${native}.jsonl`,[row('msg_1',1000,'standard'),row('msg_2',2000,'fast'),row('msg_3',3000,'fast','claude-fable-5-2-20261201')]);collect();
  assert.deepEqual(costs(),{'claude-opus-5-6':4.2,'claude-opus-5-6:fast':8.4,'claude-fable-5-2-20261201:fast':16.4});
  // Earlier releases stored fast requests without their speed.
  const ledger=new UsageLedger(root);ledger.db.exec("UPDATE event_scopes SET model='claude-opus-5-6' WHERE model='claude-opus-5-6:fast'");ledger.close();
  assert.equal(costs()['claude-opus-5-6'],8.4);
  write('copy.jsonl',[row('msg_2',2000,'fast')]);collect();
  assert.deepEqual(costs(),{'claude-opus-5-6':4.2,'claude-opus-5-6:fast':8.4,'claude-fable-5-2-20261201:fast':16.4});
});
test('a price saved under the suggested model name applies to the dated model that Claude Code records',t=>{
  const root=temporary(t),ledger=new UsageLedger(root);
  ledger.event(event({origin:ledger.origin,model:'claude-haiku-4-5-20251001',input:1_000_000,output:0,cacheRead:0,cacheWrite5m:0,cacheWrite1h:0,contextTokens:1_000_000}));ledger.close();
  const service=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{}),values={provider:'claude' as const,output:7,cacheRead:7,cacheWrite5m:7,cacheWrite1h:7};
  const undated=service.updatePrices([{...values,model:'claude-haiku-4-5',input:7}],0),report=service.report(query);
  assert.equal(report.total.costUsd,7);assert.equal(report.customPricedEvents,1);
  service.updatePrices([{...values,model:'claude-haiku-4-5',input:7},{...values,model:'claude-haiku-4-5-20251001',input:9}],undated.revision);
  assert.equal(service.report(query).total.costUsd,9);
});
const modelCosts=(service:AnalyticsService)=>Object.fromEntries(service.report(query).models.map(row=>[row.label,row.costUsd]));
function pricedModels(t:TestContext,...models:string[]){
  const root=temporary(t),ledger=new UsageLedger(root);
  for(const model of models)ledger.event(event({id:usageKey(model),requestId:model,origin:ledger.origin,model,input:1_000_000,output:0,cacheRead:0,cacheWrite5m:0,cacheWrite1h:0,contextTokens:1_000_000}));
  return {ledger,service:new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{})};
}
test('a price saved by an earlier release keeps its rates and prices the models listed since then',t=>{
  const {ledger,service}=pricedModels(t,'claude-opus-5-5','claude-opus-5-5:fast','claude-opus-5-6','claude-opus-4-8');
  // 0.3.31 saved its whole official list with the user price, before these names were listed.
  const {'claude-opus-5-6':_model,'claude-opus-5-5:fast':_fast,...earlier}=OFFICIAL_RATES,version='user-usd-1-aaaaaaaaaaaa';
  const overrides=[{provider:'codex',model:'gpt-6.1-sol',input:1,output:1,cacheRead:1,cacheWrite5m:1,cacheWrite1h:1}],kept={...earlier['claude-opus-4-8'],input:7};
  ledger.setMetadata(`price-book:${version}`,JSON.stringify({version,createdAt:1,revision:1,rates:{...earlier,'claude-opus-4-8':kept},overrides}));
  ledger.setMetadata('price-active',version);ledger.setMetadata('price-revision','1');ledger.close();
  assert.deepEqual(modelCosts(service),{'claude-opus-5-5':4,'claude-opus-5-5:fast':8,'claude-opus-5-6':4,'claude-opus-4-8':7});
  // The price screen marks the one rate that differs from the current official list.
  assert.deepEqual(service.prices().savedRates,{'claude-opus-4-8':kept});
  const restored=service.updatePrices([],1);
  assert.deepEqual(restored.savedRates,{});
  assert.deepEqual(modelCosts(service),{'claude-opus-5-5':4,'claude-opus-5-5:fast':8,'claude-opus-5-6':4,'claude-opus-4-8':5});
});
test('prices that were restored to the official ones follow the official list of a later release',t=>{
  const {ledger,service}=pricedModels(t,'claude-opus-5-5'),version='user-usd-2-aaaaaaaaaaaa';
  // An earlier release saved the list of its time when the last user price was removed.
  ledger.setMetadata(`price-book:${version}`,JSON.stringify({version,createdAt:1,revision:2,rates:{...OFFICIAL_RATES,'claude-opus-5-5':{...OFFICIAL_RATES['claude-opus-5-5'],input:9}},overrides:[]}));
  ledger.setMetadata('price-active',version);ledger.setMetadata('price-revision','2');ledger.close();
  assert.deepEqual(modelCosts(service),{'claude-opus-5-5':4});
  const view=service.prices();assert.equal(view.activeVersion,PRICE_VERSION);assert.deepEqual(view.savedRates,{});
  assert.equal(service.report({...query,priceVersion:version}).total.costUsd,9);
  assert.equal(service.updatePrices([],2).revision,3);
});
test('a saved price applies to fast mode only by the multiple that the official list confirms',t=>{
  const {ledger,service}=pricedModels(t,'claude-opus-5-5','claude-opus-5-5-20261001:fast','claude-opus-4-8','claude-opus-4-8:fast');ledger.close();
  const price=(model:string,input:number)=>({provider:'claude' as const,model,input,output:3,cacheRead:3,cacheWrite5m:3,cacheWrite1h:3}),saved=[price('claude-opus-5-5',3),price('claude-opus-4-8',3)];
  const {revision}=service.updatePrices(saved,0);
  // Official Opus 5.5 fast mode costs twice its standard price. Opus 4.8 has no official fast mode price.
  assert.deepEqual(modelCosts(service),{'claude-opus-5-5':3,'claude-opus-5-5-20261001:fast':6,'claude-opus-4-8':3,'claude-opus-4-8:fast':null});
  assert.equal(service.report(query).customPricedEvents,3);
  service.updatePrices([...saved,price('claude-opus-5-5:fast',5)],revision);
  assert.equal(modelCosts(service)['claude-opus-5-5-20261001:fast'],5);
});
test('multiple model requests in one Codex turn retain separate cumulative checkpoints',()=>{const state:ParserState={nativeId:randomUUID(),model:'gpt-6.1-sol'},row=(at:number,total:number)=>({type:'event_msg',timestamp:iso(at),payload:{type:'token_count',turn_id:'one-agent-turn',info:{total_token_usage:{input_tokens:total,cached_input_tokens:0,output_tokens:total/10},last_token_usage:{input_tokens:100,cached_input_tokens:0,output_tokens:10}}}}),first=parseUsage('codex',row(1000,100),state)!,second=parseUsage('codex',row(1100,200),state)!;assert.notEqual(first.requestId,second.requestId);assert.equal(first.input+second.input,200);});
test('Codex cache writes use their own recorded counter without charging them again as ordinary input',()=>{const state:ParserState={nativeId:randomUUID(),model:'gpt-6.1-sol'},usage={input_tokens:1200,cached_input_tokens:200,cache_write_input_tokens:300,output_tokens:100},value=parseUsage('codex',{type:'event_msg',timestamp:iso(1500),payload:{type:'token_count',info:{total_token_usage:usage,last_token_usage:usage}}},state)!;assert.equal(value.input,700);assert.equal(value.cacheRead,200);assert.equal(value.cacheWrite,300);assert.equal(value.contextTokens,1200);assert.equal(equivalentCost(event({...value,provider:'codex',cacheWrite5m:0,cacheWrite1h:0})),.00317);});
test('a period with more than 100,000 requests keeps its most recent usage in every total',t=>{
  const root=temporary(t),ledger=new UsageLedger(root),rows=100_500,day=86400000,last=event({origin:ledger.origin,at:day+1,input:1_000_000,output:0,cacheRead:0,cacheWrite5m:0,cacheWrite1h:0,contextTokens:1_000_000});
  ledger.event(last);
  ledger.db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?)
    INSERT INTO events(id,at,scope,request,input,output,cache_read,cache_write,cache_write_5m,cache_write_1h,cache_write_unknown)
    SELECT unhex(printf('%064x',i)),1,scope,request,1,output,cache_read,cache_write,cache_write_5m,cache_write_1h,cache_write_unknown FROM events,n WHERE events.n=1`).run(rows);
  ledger.close();
  const service=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{}),report=service.report({from:0,to:2*day});
  assert.equal(report.total.events,rows+1);assert.equal(report.total.input,1_000_000+rows);
  assert.deepEqual(report.days.map(row=>row.events),[rows,1]);
});
test('invalid optional cache counters are missing evidence, never a silent zero',()=>{const state:ParserState={},row=claudeRow(randomUUID());row.message.usage.cache_read_input_tokens=-1;assert.equal(parseUsage('claude',row,state),null);assert.equal(state.partial,true);const codex:ParserState={nativeId:randomUUID()},usage={input_tokens:100,cached_input_tokens:-1,output_tokens:10};assert.equal(parseUsage('codex',{type:'event_msg',timestamp:iso(1500),payload:{type:'token_count',info:{total_token_usage:usage,last_token_usage:usage}}},codex),null);assert.equal(codex.partial,true);});
test('Codex truncated and copied rollouts use the persisted checkpoint instead of recounting lifetime usage',t=>{
  const root=temporary(t),a=account(root,{provider:'codex'}),b=account(root,{provider:'codex'}),native=randomUUID(),folder=join(a.directory,'sessions');mkdirSync(folder);const path=join(folder,`rollout-${native}.jsonl`),source=(a:ReturnType<typeof account>):UsageSource=>({id:a.id,name:a.name,provider:a.provider,root:directoryIdentity(a.directory)}),meta={type:'session_meta',timestamp:iso(0),payload:{id:native,cwd:root}},context={type:'turn_context',timestamp:iso(0),payload:{model:'gpt-6.1-sol',cwd:root}};
  const row=(at:number,total:number,last:number)=>({type:'event_msg',timestamp:iso(at),payload:{type:'token_count',info:{total_token_usage:{input_tokens:total,cached_input_tokens:total/10,output_tokens:total/10},last_token_usage:{input_tokens:last,cached_input_tokens:last/10,output_tokens:last/10}}}}),write=(file:string,rows:unknown[])=>writeFileSync(file,rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
  write(path,[meta,context,row(1500,100,100)]);collectUsage(root,[source(a)]);renameSync(path,path+'.retained');write(path,[meta,context,row(2500,300,200)]);collectUsage(root,[source(a)]);mkdirSync(join(b.directory,'sessions'));write(join(b.directory,'sessions',`rollout-${native}.jsonl`),[meta,context,row(2500,300,200)]);collectUsage(root,[source(a),source(b)]);appendFileSync(path,JSON.stringify(row(3000,350,50))+'\n');collectUsage(root,[source(a),source(b)]);const ledger=new UsageLedger(root);assert.equal(ledger.events(query).length,3);assert.equal(ledger.events(query).reduce((sum,e)=>sum+e.output,0),35);assert.equal(ledger.events(query).reduce((sum,e)=>sum+e.input,0),315);ledger.close();
});
test('Claude and Codex subagent requests follow recorded parent conversations without copying parent usage',t=>{
  const root=temporary(t),claude=account(root),parent=randomUUID(),child=randomUUID(),work=randomUUID(),ledger=new UsageLedger(root);ledger.start({id:work,provider:'claude',nativeId:parent,cwd:root,startedAt:1000},claude,0);const subagents=join(claude.directory,'projects','p',parent,'subagents');mkdirSync(subagents,{recursive:true});const row=claudeRow(child);writeFileSync(join(subagents,'agent-a.jsonl'),JSON.stringify(row)+'\n');ledger.close();collectUsage(root,[{id:claude.id,name:claude.name,provider:'claude',root:directoryIdentity(claude.directory)}]);let fresh=new UsageLedger(root);assert.equal(fresh.events(query)[0].workId,work);assert.equal(fresh.events(query)[0].nativeId,child);assert.equal(fresh.events(query)[0].parentNativeId,parent);fresh.close();
  const state:ParserState={},rootId=randomUUID();parseUsage('codex',{type:'session_meta',timestamp:iso(1000),payload:{id:child,session_id:rootId,parent_thread_id:parent,cwd:root,source:{subagent:{thread_spawn:{parent_thread_id:parent}}},subagent_history_start_ordinal:12}},state);parseUsage('codex',{type:'turn_context',payload:{model:'gpt-6.1-sol'}},state);const usage={input_tokens:100,cached_input_tokens:0,output_tokens:10},inherited={type:'event_msg',timestamp:iso(500),payload:{type:'token_count',info:{total_token_usage:usage,last_token_usage:usage}}};assert.equal(parseUsage('codex',inherited,state),null);const own=parseUsage('codex',{...inherited,timestamp:iso(1500),payload:{...inherited.payload,info:{total_token_usage:{input_tokens:200,cached_input_tokens:0,output_tokens:20},last_token_usage:usage}}},state)!;assert.equal(own.parentNativeId,rootId);assert.equal(own.input,100);
});
// Claude Code 2.1.354 copies message IDs, UUIDs and timestamps into a fork and changes only the session ID.
const claudeResponse=(native:string,id:string,at:number,extra={})=>[0,120,240].map(delay=>({type:'assistant',sessionId:native,cwd:'/owned/project',timestamp:iso(at+delay),...extra,message:{id,model:'claude-opus-4-6',usage:{input_tokens:100,output_tokens:10,cache_read_input_tokens:0,cache_creation_input_tokens:0}}}));
for(const first of ['source','fork'])test(`a forked Claude conversation charges each response once when the ${first} is read first`,t=>{
  const root=temporary(t),a=account(root),folder=join(a.directory,'projects','p'),original=randomUUID(),fork=randomUUID(),work=randomUUID();mkdirSync(folder,{recursive:true});
  const ledger=new UsageLedger(root);ledger.start({id:work,provider:'claude',nativeId:original,cwd:'/owned/project',startedAt:500},a,0);ledger.close();
  // The last copied response crosses the 1,024-row commit boundary.
  const history=(native:string,extra={})=>Array.from({length:342},(_,i)=>claudeResponse(native,`msg_${i}`,1000+i*1000,extra)).flat();
  const files={source:[original,history(original)],fork:[fork,[...history(fork,{forkedFrom:{sessionId:original}}),...claudeResponse(fork,'msg_own',900_000)]]} as const;
  const source:UsageSource={id:a.id,name:a.name,provider:'claude',root:directoryIdentity(a.directory)};
  for(const name of first==='source'?['source','fork'] as const:['fork','source'] as const){
    const [id,rows]=files[name];writeFileSync(join(folder,`${id}.jsonl`),rows.map(row=>JSON.stringify(row)).join('\n')+'\n');collectUsage(root,[source]);
  }
  const fresh=new UsageLedger(root),events=fresh.events(query);fresh.close();
  assert.equal(events.length,343);
  assert.equal(events.reduce((sum,e)=>sum+e.input,0),34_300);
  // The copies stay with the conversation and account that paid for them.
  assert.equal(events.filter(e=>e.nativeId===original&&e.workId===work&&e.accountId===a.id).length,342);
});
test('Claude limit and interruption notices are not counted as requests',t=>{
  const root=temporary(t),a=account(root),folder=join(a.directory,'projects','p'),native=randomUUID(),usage={input_tokens:0,output_tokens:0,cache_creation_input_tokens:0,cache_read_input_tokens:0,cache_creation:{ephemeral_1h_input_tokens:0,ephemeral_5m_input_tokens:0}};mkdirSync(folder,{recursive:true});
  const notice={type:'assistant',sessionId:native,cwd:'/owned/project',timestamp:iso(2000),error:'rate_limit',isApiErrorMessage:true,message:{id:randomUUID(),model:'<synthetic>',role:'assistant',stop_reason:'stop_sequence',usage}};
  writeFileSync(join(folder,`${native}.jsonl`),[...claudeResponse(native,'msg_1',1000),notice].map(row=>JSON.stringify(row)).join('\n')+'\n');
  collectUsage(root,[{id:a.id,name:a.name,provider:'claude',root:directoryIdentity(a.directory)}]);
  const service=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{}),report=service.report(query);
  assert.equal(report.total.events,1);assert.equal(report.total.unknownCostEvents,0);assert.equal(report.partial,false);
});
// Row shapes and order follow rollouts written by Codex 0.169.0, 0.177.3 and 0.179.0.
// Codex stamps IDs and rows with one clock.
const v7=(at:number)=>{const hex=at.toString(16).padStart(12,'0');return `${hex.slice(0,8)}-${hex.slice(8)}-7${randomUUID().slice(15)}`;};
const codexUsage=(input:number)=>({input_tokens:input,cached_input_tokens:0,output_tokens:input/10,reasoning_output_tokens:0,total_tokens:input+input/10});
const codexMeta=(id:string,at:number,extra={})=>({type:'session_meta',timestamp:iso(at),payload:{id,timestamp:iso(at),cwd:'/owned/project',...extra}});
const codexCount=(at:number,total:number,last:number)=>({type:'event_msg',timestamp:iso(at),payload:{type:'token_count',info:{total_token_usage:codexUsage(total),last_token_usage:codexUsage(last)}}});
const codexTurn=(at:number,turn=v7(at))=>[{type:'event_msg',timestamp:iso(at),payload:{type:'task_started',turn_id:turn}},{type:'turn_context',timestamp:iso(at),payload:{turn_id:turn,model:'gpt-6.1-sol'}}];
const codexRequest=(thread:string,at:number,total:number,last:number,turn=v7(at))=>[...codexTurn(at,turn),{type:'token_usage_record',timestamp:iso(at),payload:{thread_id:thread,turn_id:turn,usage:codexUsage(last)}},codexCount(at,total,last)];
function codexTotals(t:Parameters<typeof temporary>[0],files:Record<string,unknown[]>,ids=Object.keys(files)) {
  const root=temporary(t),a=account(root,{provider:'codex'}),folder=join(a.directory,'sessions');mkdirSync(folder);
  for(const [id,rows] of Object.entries(files))writeFileSync(join(folder,`rollout-${id}.jsonl`),rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
  const collect=()=>{collectUsage(root,[{id:a.id,name:a.name,provider:a.provider,root:directoryIdentity(a.directory)}]);const ledger=new UsageLedger(root),events=ledger.events(query),partial=ledger.metadata('partial');ledger.close();return {partial,input:Object.fromEntries(ids.map(id=>[id,events.filter(e=>e.nativeId===id).map(e=>e.input)]))};};
  return {collect,folder};
}
test('a Codex fork that continues its source counters is charged for each of its own requests',t=>{
  const parent=v7(1000),child=v7(5000),failed=v7(6000),fork=(id:string,at:number)=>codexMeta(id,at,{forked_from_id:parent,forked_from_ordinal_exclusive:27,history_base:{thread_id:parent,end_ordinal_exclusive:27,end_byte_offset:900}});
  const {collect}=codexTotals(t,{
    [parent]:[codexMeta(parent,1000),...codexRequest(parent,1100,1000,1000),...codexRequest(parent,2000,3000,2000),...codexRequest(parent,8000,6000,3000)],
    [child]:[fork(child,5000),...codexRequest(child,5100,3500,500),...codexRequest(child,7000,4200,700)],
    // The first request failed, so Codex only repeated the source's counters.
    [failed]:[fork(failed,6000),...codexTurn(6100),codexCount(6200,3000,2000),...codexRequest(failed,6300,3040,40)],
  });
  assert.deepEqual(collect(),{partial:'false',input:{[parent]:[1000,2000,3000],[child]:[500,700],[failed]:[40]}});
});
test('Codex forks and subagents do not charge again for the source rows they copied',t=>{
  const parent=v7(1000),turns=[v7(1100),v7(2000)],child=v7(5000),agent=v7(5500),header=codexMeta(parent,1000);
  const {collect}=codexTotals(t,{
    [parent]:[header,...codexRequest(parent,1100,1000,1000,turns[0]),...codexRequest(parent,2000,3000,2000,turns[1])],
    // Codex writes the copies with new timestamps, later than the fork itself.
    [child]:[codexMeta(child,5000,{forked_from_id:parent}),{...header,timestamp:iso(5030)},...codexRequest(parent,5040,1000,1000,turns[0]),...codexRequest(parent,5050,3000,2000,turns[1]),...codexRequest(child,5100,3500,500)],
    [agent]:[codexMeta(agent,5500,{forked_from_id:parent,parent_thread_id:parent}),{...header,timestamp:iso(5510)},...codexTurn(5520,turns[0]),codexCount(5530,1000,1000),...codexRequest(agent,5600,3000,2000)],
  });
  assert.deepEqual(collect(),{partial:'false',input:{[parent]:[1000,2000],[child]:[500],[agent]:[2000]}});
});
// Going back to an earlier request (Esc twice) continues the conversation in `<conversation>_<file>`. The header names the
// file that has the rows before that request, or none before the first one, and the totals go on from there.
const codexBack=(id:string,at:number,file?:string)=>codexMeta(id,at,{history_mode:'paginated',...(file?{history_base:{thread_id:file,end_ordinal_exclusive:15,end_byte_offset:900}}:{})});
test('a Codex conversation that goes back to earlier requests is charged once for each request in any reading order',t=>{
  const id=v7(1000),[one,two,three]=[v7(4000),v7(7000),v7(9000)],expected={partial:'false',input:{[id]:[1000,1020,1030,1040,1050,1060,1070,1080]}};
  const files:Array<[string,unknown[]]>=[
    [id,[codexMeta(id,1000,{history_mode:'paginated'}),...codexRequest(id,1100,1000,1000),...codexRequest(id,2000,2020,1020),...codexRequest(id,3000,3050,1030)]],
    [`${id}_${one}`,[codexBack(id,4000,id),...codexRequest(id,5000,2040,1040),...codexRequest(id,6000,3090,1050)]],
    // The first request failed, so Codex only repeated the totals.
    [`${id}_${two}`,[codexBack(id,7000,one),...codexTurn(7100),codexCount(7200,2040,1040),...codexRequest(id,8000,3100,1060)]],
    [`${id}_${three}`,[codexBack(id,9000),...codexRequest(id,9100,1070,1070),...codexRequest(id,9200,2150,1080)]],
  ];
  for(const order of [files,[...files].reverse(),[files[2],files[0],files[3],files[1]]]){
    const {collect,folder}=codexTotals(t,{},[id]),path=(name:string)=>join(folder,`rollout-${name}.jsonl`),write=(name:string,rows:unknown[])=>writeFileSync(path(name),rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
    for(const [name,rows] of order){write(name,rows);collect();}
    assert.deepEqual(collect(),expected);
    // The same rows in a new, a shortened or a second file are the same requests.
    for(const [name,rows] of files){renameSync(path(name),path(name)+'.retained');write(name,rows);}
    assert.deepEqual(collect(),expected);
    write(files[1][0],files[1][1].slice(0,5));assert.deepEqual(collect(),expected);
    write(files[1][0],files[1][1]);mkdirSync(join(folder,'copy'));for(const [name] of files)copyFileSync(path(name),join(folder,'copy',`rollout-${name}.jsonl`));
    assert.deepEqual(collect(),expected);
  }
});
test('Codex totals that decrease without a file for the earlier request are not charged',t=>{
  const id=v7(1000),turns=[v7(1100),v7(2000)],first=[codexMeta(id,1000),...codexRequest(id,1100,1000,1000,turns[0]),...codexRequest(id,2000,3000,2000,turns[1])];
  assert.deepEqual(codexTotals(t,{[id]:[...first,...codexRequest(id,3000,2500,1500)]}).collect(),{partial:'true',input:{[id]:[1000,2000]}});
});
test('rows of an earlier file that a Codex conversation writes again are not charged again',t=>{
  // Their turns are older than the file.
  const id=v7(1000),turns=[v7(1100),v7(2000)],rows=(at:number)=>[...codexRequest(id,at,1000,1000,turns[0]),...codexRequest(id,at+10,3000,2000,turns[1])];
  const files:Array<[string,unknown[]]>=[[id,[codexMeta(id,1000),...rows(1100)]],[`${id}_${v7(4000)}`,[codexBack(id,4000),...rows(4100),...codexRequest(id,5000,3500,500)]]];
  for(const [[first,firstRows],[second,secondRows]] of [files,[...files].reverse()]){
    const {collect,folder}=codexTotals(t,{[first]:firstRows},[id]);collect();
    writeFileSync(join(folder,`rollout-${second}.jsonl`),secondRows.map(row=>JSON.stringify(row)).join('\n')+'\n');
    assert.deepEqual(collect(),{partial:'false',input:{[id]:[1000,2000,500]}});
  }
});
test('new requests in a Codex file that went back to an older version are charged, and copied ones are not',t=>{
  const id=v7(1000),turns=[v7(1100),v7(2000),v7(3000)],header=codexMeta(id,1000);
  const first=[...codexRequest(id,1100,1000,1000,turns[0]),...codexRequest(id,2000,2020,1020,turns[1])],lost=codexRequest(id,3000,7050,5030,turns[2]);
  // The totals go on from the older version: below, across and past those of the lost request.
  const added=[...codexRequest(id,60000,2720,700),...codexRequest(id,61000,3530,810),...codexRequest(id,62000,12550,9020),...codexRequest(id,63000,12580,30)];
  const {collect,folder}=codexTotals(t,{[id]:[header,...first,...lost]}),path=join(folder,`rollout-${id}.jsonl`),expected={partial:'false',input:{[id]:[1000,1020,5030,700,810,9020,30]}};
  const replace=(rows:unknown[])=>{renameSync(path,path+'.retained');writeFileSync(path,rows.map(row=>JSON.stringify(row)).join('\n')+'\n');};
  assert.deepEqual(collect(),{partial:'false',input:{[id]:[1000,1020,5030]}});
  replace([header,...first,...added]);assert.deepEqual(collect(),expected);
  replace([header,...first,...added]);assert.deepEqual(collect(),expected);
  // A copy with new timestamps keeps the turns.
  replace([header,...codexRequest(id,90000,1000,1000,turns[0]),...codexRequest(id,90010,2020,1020,turns[1])]);assert.deepEqual(collect(),expected);
});
test('Codex requests after a context overflow are charged once even when the file is read again',t=>{
  const native=v7(1000),rows=[codexMeta(native,1000),...codexRequest(native,1100,1000,1000),...codexRequest(native,2000,3000,2000),...codexTurn(3000),codexCount(3100,3000,2000),codexCount(3200,0,0),codexCount(3300,0,0),...codexRequest(native,4000,400,400),...codexRequest(native,5000,900,500)];
  const {collect,folder}=codexTotals(t,{[native]:rows}),expected={partial:'false',input:{[native]:[1000,2000,400,500]}};
  assert.deepEqual(collect(),expected);
  const path=join(folder,`rollout-${native}.jsonl`);renameSync(path,path+'.retained');writeFileSync(path,rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
  assert.deepEqual(collect().input,expected.input);
});
test('oversized transcript content advances in bounded chunks while later usage stays readable and private',t=>{const root=temporary(t),a=account(root),native=randomUUID(),folder=join(a.directory,'projects','p');mkdirSync(folder,{recursive:true});writeFileSync(join(folder,`${native}.jsonl`),JSON.stringify({type:'user',content:'private-large-tool-body'.repeat(150000)})+'\n'+JSON.stringify(claudeRow(native))+'\n');const source:UsageSource={id:a.id,name:a.name,provider:'claude',root:directoryIdentity(a.directory)};for(let i=0;i<3;i++)assert.ok(collectUsage(root,[source]).bytes<=8*1024*1024);const ledger=new UsageLedger(root);assert.equal(ledger.events(query).length,1);assert.equal(readFileSync(ledger.file).includes(Buffer.from('private-large-tool-body')),false);assert.equal(ledger.metadata('partial'),'false');ledger.close();});
test('a row over 1 MiB reports missing usage only when it could hold usage or a model',t=>{
  // Field order follows rows written by Claude Code 2.1.354 and Codex 0.179.0.
  const image='A'.repeat(1_200_000),claude=(native:string,type:string)=>({parentUuid:null,isSidechain:false,promptId:randomUUID(),type,message:{role:type,content:[{type:'image',source:{type:'base64',data:image}},{type:'text',text:'"type":"assistant"'}]},sessionId:native});
  const codex=(type:string,payload:object)=>({timestamp:iso(1500),ordinal:11,type,payload:{...payload,image}});
  const run=(provider:'claude'|'codex',large:(native:string)=>object)=>{
    const root=temporary(t),a=account(root,{provider}),native=randomUUID(),folder=join(a.directory,provider==='claude'?'projects/p':'sessions');mkdirSync(folder,{recursive:true});
    const rows=provider==='claude'?[...claudeResponse(native,'msg_1',1000),large(native),...claudeResponse(native,'msg_2',2000)]
      :[codexMeta(native,500),...codexTurn(600),codexCount(1000,1000,1000),large(native),codexCount(2000,3000,2000)];
    writeFileSync(join(folder,`${native}.jsonl`),rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
    for(let i=0;i<3;i++)collectUsage(root,[{id:a.id,name:a.name,provider,root:directoryIdentity(a.directory)}]);
    const ledger=new UsageLedger(root),result=[ledger.metadata('collection-loss'),...ledger.events(query).map(value=>value.model)];ledger.close();return result;
  };
  const opus='claude-opus-4-6',sol='gpt-6.1-sol';
  assert.deepEqual(run('claude',native=>claude(native,'user')),['false',opus,opus]);
  assert.deepEqual(run('claude',native=>claude(native,'assistant')),['true',opus,opus]);
  assert.deepEqual(run('codex',()=>codex('response_item',{type:'message'})),['false',sol,sol]);
  assert.deepEqual(run('codex',()=>codex('event_msg',{type:'item_completed'})),['false',sol,sol]);
  assert.deepEqual(run('codex',()=>codex('event_msg',{type:'model_reroute'})),['true',sol,null]);
  assert.deepEqual(run('codex',()=>codex('turn_context',{turn_id:'x'})),['true',sol,null]);
});
test('cached-write breakdown can become known without retaining an extra unknown cost or double tokens',t=>{const ledger=new UsageLedger(temporary(t)),value=event({cacheWriteUnknown:700,cacheWrite5m:0,cacheWrite1h:0});ledger.event(value);ledger.event({...value,cacheWriteUnknown:0,cacheWrite5m:300,cacheWrite1h:400});assert.equal(ledger.events(query)[0].cacheWriteUnknown,0);assert.equal(ledger.events(query)[0].cacheWrite1h,400);ledger.close();});
test('remote imports preserve local request rows and reject the local origin at the ledger owner',t=>{
  const root=temporary(t),ledger=new UsageLedger(root),local=event({origin:ledger.origin}),confirmed=event({...local,id:usageKey('confirmed-local'),attribution:'confirmed',accountId:randomUUID(),executionId:randomUUID()}),origin=randomUUID(),peer=randomUUID();
  try{
    ledger.event(local);ledger.event(confirmed);const before=eventRows(ledger.db),revision=ledger.metadata('ledger-revision');
    assert.throws(()=>ledger.event({...local,input:999999},true),/원격/);
    assert.throws(()=>ledger.importRemote([],ledger.origin,0,2,peer),/원격/);
    assert.throws(()=>ledger.importRemote([{...local,input:999999}],ledger.origin,0,2,peer),/원격/);
    assert.deepEqual(eventRows(ledger.db),before);assert.equal(ledger.metadata('ledger-revision'),revision);
    const remote={...local,id:usageKey('remote-only'),origin},collisions:UsageEvent[]=[local,confirmed].map(value=>({...value,origin,input:999999,accountId:randomUUID(),executionId:randomUUID(),attribution:'confirmed'}));
    assert.equal(ledger.importRemote([...collisions,remote],origin,0,2,peer),true);
    assert.deepEqual(eventRows(ledger.db).filter(row=>!row.remote),before);assert.equal(ledger.events(query).length,2);assert.equal(ledger.events({...query,allDevices:true}).length,3);
    ledger.importRemote([remote],origin,0,2,peer);assert.equal(ledger.events({...query,allDevices:true}).length,3);
    const fresh=new UsageLedger(root);try{assert.deepEqual(fresh.events(query),ledger.events(query));assert.equal(fresh.events({...query,allDevices:true}).length,3);}finally{fresh.close();}
  }finally{ledger.close();}
});
test('local transcript collection replaces a peer request preclaim without inheriting its counters or indexes',t=>{
  const base=temporary(t);
  for(const attribution of ['unknown','confirmed'] as const)for(const localAttribution of ['unknown','confirmed'] as const){
    const root=join(base,`${attribution}-${localAttribution}`);mkdirSync(root);const a=account(root),native=randomUUID(),folder=join(a.directory,'projects','p');mkdirSync(folder,{recursive:true});writeFileSync(join(folder,'usage.jsonl'),JSON.stringify(claudeRow(native))+'\n');
    let ledger=new UsageLedger(root);const origin=ledger.origin,remote=randomUUID(),id=usageKey(`claude:${native}:message-1`);
    try{ledger.importRemote([event({id,origin:remote,provider:'codex',nativeId:native,at:5000,input:999999,output:999999,cacheRead:999999,cacheWrite5m:999999,cacheWrite1h:999999,attribution,accountId:attribution==='confirmed'?randomUUID():null,executionId:attribution==='confirmed'?randomUUID():null})],remote,0,2,randomUUID());if(localAttribution==='confirmed')ledger.start({id:randomUUID(),provider:'claude',nativeId:native,cwd:'/owned/Project',startedAt:1000},a,0);}finally{ledger.close();}
    collectUsage(root,[{id:a.id,provider:'claude',name:a.name,root:directoryIdentity(a.directory)}]);
    ledger=new UsageLedger(root);
    try{
      const local=ledger.events({...query,from:1000,to:2000,provider:'claude'});assert.equal(local.length,1,`${attribution} peer preclaim must not hide the locally recorded request`);
      assert.equal(local[0].origin,origin);assert.equal(local[0].id,id);assert.equal(local[0].input,1000);assert.equal(local[0].output,100);assert.equal(local[0].cacheRead,200);assert.equal(local[0].cacheWrite5m,300);assert.equal(local[0].cacheWrite1h,400);assert.equal(local[0].attribution,localAttribution);
      assert.equal(ledger.events({...query,allDevices:true}).length,1);assert.ok(eventRows(ledger.db).some(row=>row.id===id&&!row.remote));
    }finally{ledger.close();}
  }
});
test('a remote page publishes one revision for changed rows and preserves identical replay and peer collisions', t => {
  const ledger = new UsageLedger(temporary(t)), origin = randomUUID(), peer = randomUUID();
  try {
    ledger.db.exec(`CREATE TEMP TABLE event_writes(id TEXT);
      CREATE TEMP TRIGGER inserted AFTER INSERT ON events BEGIN INSERT INTO event_writes VALUES(NEW.id); END;
      CREATE TEMP TRIGGER updated AFTER UPDATE ON events BEGIN INSERT INTO event_writes VALUES(NEW.id); END;`);
    const rows = Array.from({ length: 299 }, (_, i) => event({
      origin, id: usageKey('remote-page-' + i), attribution: 'confirmed', executionId: randomUUID(), project: '프로젝트 "A" \\ B'
    }));
    const revised = { ...rows[0], input: 7, at: 700 };
    const page = [...rows, revised];
    const writes = () => ledger.db.prepare('SELECT COUNT(*) AS n FROM event_writes').get()!.n;
    const revision = () => Number(ledger.metadata('ledger-revision'));
    const read = (value: UsageEvent) => {
      const { remote, ...stored } = eventRows(ledger.db).find(row => row.id === value.id && row.origin === value.origin)!;
      return stored;
    };
    const before = revision();
    ledger.db.exec(`CREATE TEMP TRIGGER reject_late BEFORE INSERT ON events WHEN (SELECT COUNT(*) FROM event_writes)=150
      BEGIN SELECT RAISE(ABORT, 'late row rejected'); END;`);
    assert.throws(() => ledger.importRemote(page, origin, 2, 3, peer), /late row rejected/);
    assert.equal(ledger.db.prepare('SELECT COUNT(*) AS n FROM events').get()!.n, 0);
    assert.equal(writes(), 0);
    assert.equal(revision(), before);
    assert.equal(ledger.metadata(`peer-owner:${origin}`), null);
    ledger.db.exec('DROP TRIGGER reject_late');
    assert.equal(ledger.importRemote(page, origin, 2, 3, peer), true);
    assert.equal(revision(), before + 1);
    assert.equal(writes(), 299);
    assert.deepEqual(read(revised), revised);
    assert.equal(ledger.importRemote(page, origin, 2, 3, peer), true);
    assert.equal(writes(), 299);
    assert.equal(revision(), before + 1);
    const foreign = { ...revised, origin: randomUUID(), input: 999 };
    assert.equal(ledger.importRemote([foreign], foreign.origin, 0, 3, randomUUID()), true);
    assert.deepEqual(read(revised), revised);
    assert.deepEqual(read(foreign), foreign);
    assert.equal(ledger.events({...query,allDevices:true},300,[origin,foreign.origin]).length,299);
    assert.deepEqual(ledger.events({...query,allDevices:true},300,[foreign.origin]),[foreign]);
    assert.equal(writes(), 300);
    assert.equal(revision(), before + 2);
    const corrected = { ...rows[50], input: 0, output: 4, at: 400 };
    assert.equal(ledger.importRemote([revised, corrected], origin, 3, 3, peer), true);
    assert.equal(writes(), 301);
    assert.equal(revision(), before + 3);
    assert.deepEqual(read(corrected), corrected);
  } finally { ledger.close(); }
});
test('remote origin ownership survives reset and an invalid page cannot partially commit',t=>{
  const root=temporary(t),origin=randomUUID(),reset=randomUUID(),peer=randomUUID(),other=randomUUID(),value=event({origin,attribution:'confirmed',accountId:randomUUID(),executionId:randomUUID()});let ledger=new UsageLedger(root);
  try{
    ledger.importRemote([value],origin,3,2,peer);const before=eventRows(ledger.db),revision=ledger.metadata('ledger-revision');
    assert.throws(()=>ledger.importRemote([{...value,input:999999}],origin,4,2,other),/다른 기기/);assert.deepEqual(eventRows(ledger.db),before);assert.equal(ledger.metadata('ledger-revision'),revision);
    assert.throws(()=>ledger.importRemote([{...value,id:usageKey('valid-first'),origin:reset},{...value,id:usageKey('invalid-last')}],reset,0,2,peer),/원본/);assert.deepEqual(eventRows(ledger.db),before);assert.equal(ledger.metadata(`peer-revision:${reset}`),null);assert.equal(ledger.metadata('ledger-revision'),revision);
    ledger.importRemote([{...value,id:usageKey('reset-event'),origin:reset}],reset,0,2,peer);ledger.close();ledger=new UsageLedger(root);
    assert.throws(()=>ledger.importRemote([{...value,input:999999}],origin,4,2,other),/다른 기기/);assert.equal(ledger.importRemote([{...value,accountId:null,executionId:null,attribution:'unknown'}],origin,4,2,peer),true);assert.equal(ledger.events({...query,allDevices:true}).find(row=>row.id===value.id)!.attribution,'unknown');assert.equal(ledger.importRemote([value],origin,3,2,peer),false);assert.equal(ledger.importRemote([value],origin,4,1,peer),false);assert.equal(ledger.events({...query,allDevices:true}).length,2);
  }finally{ledger.close();}
});
test('legacy cached origins require an attributable peer and preserve ambiguous or orphaned history',t=>{
  const ledger=new UsageLedger(temporary(t)),origin=randomUUID(),peer=randomUUID(),other=randomUUID(),value=event({origin});
  try{
    ledger.event(value,true);ledger.setMetadata(`peer-revision:${origin}`,'2');ledger.setMetadata(`peer-version:${origin}`,'2');const before=eventRows(ledger.db);
    assert.throws(()=>ledger.importRemote([{...value,input:999999}],origin,3,2,peer),/소유 기기/);assert.deepEqual(eventRows(ledger.db),before);assert.equal(ledger.metadata(`peer-owner:${origin}`),null);assert.equal(ledger.metadata(`peer-revision:${origin}`),'2');
    assert.throws(()=>ledger.importRemote([{...value,input:999999}],origin,3,2,peer,[{id:peer,origin},{id:other,origin}]),/다른 기기/);assert.deepEqual(eventRows(ledger.db),before);assert.equal(ledger.metadata(`peer-owner:${origin}`),null);
    const unrelated=event({id:usageKey('unrelated-peer'),origin:randomUUID()});assert.equal(ledger.importRemote([unrelated],unrelated.origin,0,2,randomUUID(),[{id:peer,origin},{id:other,origin},{id:other,origin:ledger.origin}]),true);assert.deepEqual(eventRows(ledger.db).filter(row=>row.id===value.id),before);assert.equal(ledger.metadata(`peer-owner:${origin}`),null);assert.equal(ledger.metadata(`peer-owner:${ledger.origin}`),null);
    assert.equal(ledger.importRemote([value],origin,3,2,peer,[{id:peer,origin}]),true);assert.deepEqual(eventRows(ledger.db).filter(row=>row.id===value.id),before);assert.equal(ledger.metadata(`peer-owner:${origin}`),peer);
  }finally{ledger.close();}
});
test('analysis filters, incomplete prices, quota history and CSV preserve removed accounts and reject extra IPC fields',t=>{
  const root=temporary(t),a=account(root,{name:'=formula'}),ledger=new UsageLedger(root);ledger.event(event({origin:ledger.origin,accountId:a.id,accountName:a.name,attribution:'confirmed',executionId:randomUUID()}));ledger.event(event({id:usageKey('unknown'),origin:ledger.origin,model:null,at:1800}));ledger.sample(a,'failed');const origin=ledger.origin;ledger.close();
  const service=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{});const report=service.report(query);assert.equal(report.total.events,2);assert.equal(report.total.unknownCostEvents,1);assert.equal(report.unknownAttributionEvents,1);assert.equal(service.report({...query,accountId:a.id}).total.events,1);assert.equal(service.report({...query,origin}).total.events,2);assert.match(service.csv(query),/"'=formula"/);assert.equal(service.csv(query).includes('private response'),false);
  assert.equal(commandSchema.safeParse({type:'analytics.get',query:{...query,secret:'no'}}).success,false);unwrapCommandResult({type:'analytics.get',query},{ok:true,value:report});assert.throws(()=>unwrapCommandResult({type:'analytics.get',query},{ok:true,value:{...report,token:'no'}}));
});
test('symlink transcript and redirected ledger cannot escape owned storage; newer ledger versions remain untouched',t=>{
  const root=temporary(t),a=account(root),folder=join(a.directory,'projects','p');mkdirSync(folder,{recursive:true});const outside=join(root,'private.jsonl');writeFileSync(outside,JSON.stringify(claudeRow(randomUUID()))+'\n');symlinkSync(outside,join(folder,'linked.jsonl'));collectUsage(root,[{id:a.id,name:a.name,provider:'claude',root:directoryIdentity(a.directory)}]);let ledger=new UsageLedger(root);assert.equal(ledger.events(query).length,0);const file=ledger.file;ledger.close();renameSync(file,file+'.saved');symlinkSync(file+'.saved',file);assert.throws(()=>new UsageLedger(root),/변경/);
  const other=join(root,'newer');mkdirSync(other);const db=new DatabaseSync(join(other,'usage.sqlite'));db.exec('PRAGMA user_version=99; CREATE TABLE preserved(v); INSERT INTO preserved VALUES(42)');db.close();const before=readFileSync(join(other,'usage.sqlite'));assert.throws(()=>new UsageLedger(other),/새로운/);assert.deepEqual(readFileSync(join(other,'usage.sqlite')),before);
});

test('execution history applies period and account before limiting and hides local rows for remote origin',t=>{
  const root=temporary(t),a=account(root,{name:'Older'}),b=account(root,{name:'Recent'}),ledger=new UsageLedger(root),work=randomUUID();
  const first=ledger.start({id:work,provider:'claude',nativeId:randomUUID(),cwd:root,startedAt:1000},a,0);
  for(let i=0;i<110;i++)ledger.start({id:randomUUID(),provider:'claude',nativeId:randomUUID(),cwd:root,startedAt:2000+i},b,0);
  ledger.close();const service=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{});
  const older=service.report({from:900,to:1500,accountId:a.id});assert.equal(older.executions.length,1);assert.equal(older.executions[0].id,first.id);
  assert.equal(service.report({...query,origin:randomUUID(),allDevices:true}).executions.length,0);assert.equal(service.report(query).executions.length,100);assert.equal(service.report(query).partial,true);
});

test('reconciliation visits unknown events once and revisits a window only after its executions change',t=>{
  const root=temporary(t),a=account(root),native=randomUUID(),ledger=new UsageLedger(root);t.after(()=>ledger.close());
  ledger.event(event({nativeId:native,at:1500,origin:ledger.origin}));
  ledger.reconcile();assert.equal(Number(ledger.metadata('reconcile-from')),1501);
  const execution=ledger.start({id:randomUUID(),provider:'claude',nativeId:native,cwd:root,startedAt:1200},a,1,true);
  assert.equal(Number(ledger.metadata('reconcile-from')),1200);
  ledger.reconcile();const [row]=eventRows(ledger.db);
  assert.equal(row.accountId,a.id);assert.equal(row.executionId,execution.id);assert.equal(Number(ledger.metadata('reconcile-from')),1501);
});
test('restart closes legacy terminal launches and keeps process-identified launches for liveness checks',t=>{
  const root=temporary(t),a=account(root),ledger=new UsageLedger(root);t.after(()=>ledger.close());
  const legacy=ledger.start({id:randomUUID(),provider:'claude',nativeId:null,cwd:root},a,1,true);
  const live=ledger.start({id:randomUUID(),provider:'claude',nativeId:null,cwd:root},a,1,true,{pid:process.pid,birth:processBirth(process.pid)});
  ledger.interruptUnobserved();const states=Object.fromEntries(ledger.executions().map(value=>[value.id,value.state]));
  assert.equal(states[legacy.id],'interrupted');assert.equal(states[live.id],'running');assert.deepEqual(ledger.openExternal().map(value=>value.id),[live.id]);
});
test('collection ends terminal launches whose process is gone or whose PID was reused',async t=>{
  const root=temporary(t),a=account(root);let ledger=new UsageLedger(root);
  const reused=ledger.start({id:randomUUID(),provider:'claude',nativeId:null,cwd:root},a,1,true,{pid:process.pid,birth:'Thu Jan  1 00:00:00 1970'});
  const running=ledger.start({id:randomUUID(),provider:'claude',nativeId:null,cwd:root},a,1,true,{pid:process.pid,birth:processBirth(process.pid)});ledger.close();
  const service=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{});
  try{await service.collect();assert.equal(service.error,undefined);}finally{await service.close();}
  ledger=new UsageLedger(root);t.after(()=>ledger.close());const states=Object.fromEntries(ledger.executions().map(value=>[value.id,value.state]));
  assert.equal(states[reused.id],'stopped');assert.equal(states[running.id],'running');
});
test('the usage worker builds the same report as the in-process calculation',async t=>{
  const root=temporary(t),ledger=new UsageLedger(root);for(let index=0;index<50;index++)ledger.event(event({id:usageKey(`worker-${index}`),at:1000+index,origin:ledger.origin}));ledger.close();
  const service=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{}),query={from:0,to:5000,comparison:{group:'models' as const}};
  assert.deepEqual(await service.reportInWorker(query),service.report(query));
});


test('CSV worker preserves the pinned price and formula escaping while 10,000-event export yields the main loop',async t=>{
  const root=temporary(t),entry=join(root,'launcher.cjs');await build({entryPoints:['electron/usage-worker.ts'],outfile:join(root,'usage-worker.cjs'),bundle:true,platform:'node',format:'cjs'});
  const ledger=new UsageLedger(root),native=randomUUID();ledger.transaction(()=>{for(let i=0;i<10000;i++)ledger.event(event({id:usageKey(`csv-worker-${i}`),origin:ledger.origin,nativeId:native,requestId:`csv-worker-${i}`,accountName:'=formula',at:1000+i}));});ledger.close();
  const service=new AnalyticsService(root,entry,()=>[],()=>[],()=>{}),overrides={provider:'claude' as const,model:'claude-opus-4-6',input:1,output:2,cacheRead:.1,cacheWrite5m:1.25,cacheWrite1h:2},pinned=service.updatePrices([overrides],0),expected=service.csv({...query,priceVersion:pinned.activeVersion});
  try {
    let finished=false;const started=performance.now(),csv=service.csvInWorker(query).finally(()=>{finished=true;});const tick=await new Promise<number>(resolve=>setImmediate(()=>resolve(performance.now()-started)));
    assert.equal(finished,false,'the main loop must run before CSV calculation completes');service.updatePrices([{...overrides,input:3}],pinned.revision);
    const exported=await csv;assert.equal(exported,expected);assert.equal(exported.split('\r\n').length,10001);assert.match(exported,/"'=formula"/);t.diagnostic(`10,000-event CSV queued setImmediate: ${tick.toFixed(3)}ms, ${Buffer.byteLength(exported)} bytes`);
  }finally{await service.close();}
});

test('CSV export owns one worker, coalesces matching requests, rejects concurrent filters and drains on close',async t=>{
  const root=temporary(t),entry=join(root,'launcher.cjs'),history=join(root,'csv-workers.log');writeFileSync(join(root,'usage-worker.cjs'),`const {parentPort}=require('node:worker_threads');require('node:fs').appendFileSync(${JSON.stringify(history)},'started\\n');setTimeout(()=>parentPort.postMessage({ok:true,csv:'exported'}),100);`);
  const service=new AnalyticsService(root,entry,()=>[],()=>[],()=>{});
  const first=service.csvInWorker(query);assert.equal(service.csvInWorker(query),first);await assert.rejects(service.csvInWorker({...query,from:1}),/내보내는 중/);assert.equal(await first,'exported');assert.equal(readFileSync(history,'utf8').trim().split('\n').length,1);
  const active=service.csvInWorker(query).catch(error=>error);await service.close();assert.ok((await active) instanceof Error);assert.equal((service as unknown as {csvWorker:unknown}).csvWorker,null);assert.equal((service as unknown as {csvActive:unknown}).csvActive,null);await assert.rejects(service.csvInWorker(query),/종료/);
});

test('CSV completion rejects revoked peer permissions and preserves worker failures and timeout cancellation',async t=>{
  const root=temporary(t),entry=join(root,'launcher.cjs'),peer=randomUUID(),targets=[{id:peer,name:'Peer',online:true}],service=new AnalyticsService(root,entry,()=>[],()=>[],()=>{});service.attachDevices({targets:()=>targets,fetch:async()=>{throw new Error('unused');}});
  writeFileSync(join(root,'usage-worker.cjs'),`const {parentPort}=require('node:worker_threads');setTimeout(()=>parentPort.postMessage({ok:true,csv:'private remote export'}),50);`);
  const pending=service.csvInWorker({...query,allDevices:true});targets.splice(0);await assert.rejects(pending,/권한/);
  writeFileSync(join(root,'usage-worker.cjs'),`require('node:worker_threads').parentPort.postMessage({ok:false,damaged:false,error:'fixture CSV failure'});`);await assert.rejects(service.csvInWorker(query),/fixture CSV failure/);
  writeFileSync(join(root,'usage-worker.cjs'),`setInterval(()=>{},1000);`);t.mock.timers.enable({apis:['setTimeout']});const timed=service.csvInWorker(query);const rejection=assert.rejects(timed,/초과/);t.mock.timers.tick(30000);await rejection;t.mock.timers.reset();await service.close();assert.equal((service as unknown as {csvWorker:unknown}).csvWorker,null);
});
