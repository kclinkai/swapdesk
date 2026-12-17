import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync, appendFileSync, readFileSync, statSync, renameSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { temporary, account } from './helpers';
import { UsageLedger, usageKey } from '../electron/usage-ledger';
import { collectUsage, type UsageSource } from '../electron/usage-collector';
import { parseUsage, type ParserState } from '../electron/usage-parser';
import { equivalentCost } from '../electron/usage-pricing';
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
    service.start();await service.collect();assert.equal(scans,1);
    t.mock.timers.tick(59999);assert.equal(scans,1);
    t.mock.timers.tick(1);await service.collect();assert.equal(scans,2);
    sessions.push({id:randomUUID(),accountId:a.id,provider:'claude',kind:'work',name:'Work',cwd:root,nativeId:randomUUID(),transcript:null,startedAt:Date.now(),state:'busy'});
    service.wake();t.mock.timers.tick(0);await service.collect();assert.equal(scans,3);
    sessions[0].state='idle';writeFileSync(join(folder,'usage.jsonl'),JSON.stringify(claudeRow(randomUUID()))+'\n');
    await service.collect();assert.equal(scans,4);
    t.mock.timers.tick(4999);assert.equal(scans,4);t.mock.timers.tick(1);await service.collect();assert.equal(scans,5);
    t.mock.timers.tick(59999);assert.equal(scans,5);
    await service.close();t.mock.timers.tick(60001);assert.equal(scans,5);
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
test('multiple model requests in one Codex turn retain separate cumulative checkpoints',()=>{const state:ParserState={nativeId:randomUUID(),model:'gpt-6.1-sol'},row=(at:number,total:number)=>({type:'event_msg',timestamp:iso(at),payload:{type:'token_count',turn_id:'one-agent-turn',info:{total_token_usage:{input_tokens:total,cached_input_tokens:0,output_tokens:total/10},last_token_usage:{input_tokens:100,cached_input_tokens:0,output_tokens:10}}}}),first=parseUsage('codex',row(1000,100),state)!,second=parseUsage('codex',row(1100,200),state)!;assert.notEqual(first.requestId,second.requestId);assert.equal(first.input+second.input,200);});
test('Codex cache writes use their own recorded counter without charging them again as ordinary input',()=>{const state:ParserState={nativeId:randomUUID(),model:'gpt-6.1-sol'},usage={input_tokens:1200,cached_input_tokens:200,cache_write_input_tokens:300,output_tokens:100},value=parseUsage('codex',{type:'event_msg',timestamp:iso(1500),payload:{type:'token_count',info:{total_token_usage:usage,last_token_usage:usage}}},state)!;assert.equal(value.input,700);assert.equal(value.cacheRead,200);assert.equal(value.cacheWrite,300);assert.equal(value.contextTokens,1200);assert.equal(equivalentCost(event({...value,provider:'codex',cacheWrite5m:0,cacheWrite1h:0})),.00317);});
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
test('oversized transcript content advances in bounded chunks while later usage stays readable and private',t=>{const root=temporary(t),a=account(root),native=randomUUID(),folder=join(a.directory,'projects','p');mkdirSync(folder,{recursive:true});writeFileSync(join(folder,`${native}.jsonl`),JSON.stringify({type:'user',content:'private-large-tool-body'.repeat(150000)})+'\n'+JSON.stringify(claudeRow(native))+'\n');const source:UsageSource={id:a.id,name:a.name,provider:'claude',root:directoryIdentity(a.directory)};for(let i=0;i<3;i++)assert.ok(collectUsage(root,[source]).bytes<=8*1024*1024);const ledger=new UsageLedger(root);assert.equal(ledger.events(query).length,1);assert.equal(readFileSync(ledger.file).includes(Buffer.from('private-large-tool-body')),false);assert.equal(ledger.metadata('partial'),'true');ledger.close();});
test('cached-write breakdown can become known without retaining an extra unknown cost or double tokens',t=>{const ledger=new UsageLedger(temporary(t)),value=event({cacheWriteUnknown:700,cacheWrite5m:0,cacheWrite1h:0});ledger.event(value);ledger.event({...value,cacheWriteUnknown:0,cacheWrite5m:300,cacheWrite1h:400});assert.equal(ledger.events(query)[0].cacheWriteUnknown,0);assert.equal(ledger.events(query)[0].cacheWrite1h,400);ledger.close();});
test('remote imports preserve local request rows and reject the local origin at the ledger owner',t=>{
  const root=temporary(t),ledger=new UsageLedger(root),local=event({origin:ledger.origin}),confirmed=event({...local,id:usageKey('confirmed-local'),attribution:'confirmed',accountId:randomUUID(),executionId:randomUUID()}),origin=randomUUID(),peer=randomUUID();
  try{
    ledger.event(local);ledger.event(confirmed);const before=ledger.db.prepare('SELECT data,remote FROM events ORDER BY id').all(),revision=ledger.metadata('ledger-revision');
    assert.throws(()=>ledger.event({...local,input:999999},true),/원격/);
    assert.throws(()=>ledger.importRemote([],ledger.origin,0,2,peer),/원격/);
    assert.throws(()=>ledger.importRemote([{...local,input:999999}],ledger.origin,0,2,peer),/원격/);
    assert.deepEqual(ledger.db.prepare('SELECT data,remote FROM events ORDER BY id').all(),before);assert.equal(ledger.metadata('ledger-revision'),revision);
    const remote={...local,id:usageKey('remote-only'),origin},collisions:UsageEvent[]=[local,confirmed].map(value=>({...value,origin,input:999999,accountId:randomUUID(),executionId:randomUUID(),attribution:'confirmed'}));
    assert.equal(ledger.importRemote([...collisions,remote],origin,0,2,peer),true);
    assert.deepEqual(ledger.db.prepare('SELECT data,remote FROM events WHERE remote=0 ORDER BY id').all(),before);assert.equal(ledger.events(query).length,2);assert.equal(ledger.events({...query,allDevices:true}).length,3);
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
      assert.equal(ledger.events({...query,allDevices:true}).length,1);assert.equal(ledger.db.prepare('SELECT remote FROM events WHERE id=? AND remote=0').get(id)!.remote,0);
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
    const read = (value: UsageEvent) => JSON.parse(String(ledger.db.prepare('SELECT data FROM events WHERE id=? AND origin=?').get(value.id,value.origin)!.data));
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
    ledger.importRemote([value],origin,3,2,peer);const before=ledger.db.prepare('SELECT data,remote FROM events').all(),revision=ledger.metadata('ledger-revision');
    assert.throws(()=>ledger.importRemote([{...value,input:999999}],origin,4,2,other),/다른 기기/);assert.deepEqual(ledger.db.prepare('SELECT data,remote FROM events').all(),before);assert.equal(ledger.metadata('ledger-revision'),revision);
    assert.throws(()=>ledger.importRemote([{...value,id:usageKey('valid-first'),origin:reset},{...value,id:usageKey('invalid-last')}],reset,0,2,peer),/원본/);assert.deepEqual(ledger.db.prepare('SELECT data,remote FROM events').all(),before);assert.equal(ledger.metadata(`peer-revision:${reset}`),null);assert.equal(ledger.metadata('ledger-revision'),revision);
    ledger.importRemote([{...value,id:usageKey('reset-event'),origin:reset}],reset,0,2,peer);ledger.close();ledger=new UsageLedger(root);
    assert.throws(()=>ledger.importRemote([{...value,input:999999}],origin,4,2,other),/다른 기기/);assert.equal(ledger.importRemote([{...value,accountId:null,executionId:null,attribution:'unknown'}],origin,4,2,peer),true);assert.equal(ledger.events({...query,allDevices:true}).find(row=>row.id===value.id)!.attribution,'unknown');assert.equal(ledger.importRemote([value],origin,3,2,peer),false);assert.equal(ledger.importRemote([value],origin,4,1,peer),false);assert.equal(ledger.events({...query,allDevices:true}).length,2);
  }finally{ledger.close();}
});
test('legacy cached origins require an attributable peer and preserve ambiguous or orphaned history',t=>{
  const ledger=new UsageLedger(temporary(t)),origin=randomUUID(),peer=randomUUID(),other=randomUUID(),value=event({origin});
  try{
    ledger.event(value,true);ledger.setMetadata(`peer-revision:${origin}`,'2');ledger.setMetadata(`peer-version:${origin}`,'2');const before=ledger.db.prepare('SELECT data,remote FROM events').all();
    assert.throws(()=>ledger.importRemote([{...value,input:999999}],origin,3,2,peer),/소유 기기/);assert.deepEqual(ledger.db.prepare('SELECT data,remote FROM events').all(),before);assert.equal(ledger.metadata(`peer-owner:${origin}`),null);assert.equal(ledger.metadata(`peer-revision:${origin}`),'2');
    assert.throws(()=>ledger.importRemote([{...value,input:999999}],origin,3,2,peer,[{id:peer,origin},{id:other,origin}]),/다른 기기/);assert.deepEqual(ledger.db.prepare('SELECT data,remote FROM events').all(),before);assert.equal(ledger.metadata(`peer-owner:${origin}`),null);
    const unrelated=event({id:usageKey('unrelated-peer'),origin:randomUUID()});assert.equal(ledger.importRemote([unrelated],unrelated.origin,0,2,randomUUID(),[{id:peer,origin},{id:other,origin},{id:other,origin:ledger.origin}]),true);assert.deepEqual(ledger.db.prepare('SELECT data,remote FROM events WHERE id=?').all(value.id),before);assert.equal(ledger.metadata(`peer-owner:${origin}`),null);assert.equal(ledger.metadata(`peer-owner:${ledger.origin}`),null);
    assert.equal(ledger.importRemote([value],origin,3,2,peer,[{id:peer,origin}]),true);assert.deepEqual(ledger.db.prepare('SELECT data,remote FROM events WHERE id=?').all(value.id),before);assert.equal(ledger.metadata(`peer-owner:${origin}`),peer);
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
  ledger.reconcile();const row=ledger.db.prepare('SELECT account,data FROM events').get() as {account:string;data:string};
  assert.equal(row.account,a.id);assert.equal(JSON.parse(row.data).executionId,execution.id);assert.equal(Number(ledger.metadata('reconcile-from')),1501);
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
  await (new AnalyticsService(root,'',()=>[],()=>[],()=>{}) as unknown as {closeFinishedLaunches:()=>Promise<void>}).closeFinishedLaunches();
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
  writeFileSync(join(root,'usage-worker.cjs'),`require('node:worker_threads').parentPort.postMessage({ok:false,error:'fixture CSV failure'});`);await assert.rejects(service.csvInWorker(query),/fixture CSV failure/);
  writeFileSync(join(root,'usage-worker.cjs'),`setInterval(()=>{},1000);`);t.mock.timers.enable({apis:['setTimeout']});const timed=service.csvInWorker(query);const rejection=assert.rejects(timed,/초과/);t.mock.timers.tick(30000);await rejection;t.mock.timers.reset();await service.close();assert.equal((service as unknown as {csvWorker:unknown}).csvWorker,null);
});
