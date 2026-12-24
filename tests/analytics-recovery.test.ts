import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, appendFileSync, renameSync, rmSync, statSync, chmodSync } from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { account, temporary } from './helpers';
import { eventRows, retiredOrigins, storeAsLegacy } from './legacy-ledger';
import { UsageLedger, usageKey } from '../electron/usage-ledger';
import { collectUsage, type UsageSource } from '../electron/usage-collector';
import { directoryIdentity } from '../electron/file-publication';
import { AnalyticsService } from '../electron/analytics-service';
import { Controller } from '../electron/controller';
import { processBirth } from '../electron/external-sessions';
import { saveUsageCsv } from '../electron/usage-csv-file';
import { WorkHistory } from '../electron/work-history';
import { equivalentCost } from '../electron/usage-pricing';
import type { UsageEvent, AnalyticsPage, AnalyticsReport } from '../shared/analytics';
const range={from:0,to:86400000},iso=(at:number)=>new Date(at).toISOString();
const source=(a:ReturnType<typeof account>):UsageSource=>({id:a.id,name:a.name,provider:a.provider,root:directoryIdentity(a.directory)});
const event=(origin:string,values:Partial<UsageEvent>={}):UsageEvent=>({id:usageKey(randomUUID()),origin,provider:'claude',nativeId:randomUUID(),parentNativeId:null,requestId:randomUUID(),at:1500,model:'claude-opus-4-6',accountId:null,accountName:'계정 미확인',projectId:usageKey('project'),project:'Project',workId:null,executionId:null,input:100,output:10,cacheRead:0,cacheWrite:0,cacheWrite5m:0,cacheWrite1h:0,cacheWriteUnknown:0,contextTokens:100,attribution:'unknown',...values});
const claude=(native:string,id='request',at=1500)=>({type:'assistant',sessionId:native,cwd:'/owned/project',timestamp:iso(at),message:{id,model:'claude-opus-4-6',usage:{input_tokens:100,output_tokens:10,cache_creation_input_tokens:0}}});
const write=(path:string,rows:unknown[])=>writeFileSync(path,rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
function codexRows(native:string,short=false){const counter=(at:number,total:number,last:number)=>({type:'event_msg',timestamp:iso(at),payload:{type:'token_count',info:{total_token_usage:{input_tokens:total,cached_input_tokens:0,output_tokens:total/10},last_token_usage:{input_tokens:last,cached_input_tokens:0,output_tokens:last/10}}}});return [{type:'session_meta',payload:{id:native,cwd:'/owned/project'}},{type:'turn_context',payload:{model:'gpt-6.1-sol'}},...short?[counter(2500,300,200)]:[counter(1500,100,100),counter(2500,300,200)]];}

const kept=(ledger:UsageLedger,kind:string)=>[...ledger.originals()].filter(row=>row.kind===kind);

function migrationFixture(root:string) {
  const ledger=new UsageLedger(root);
  const local=event(ledger.origin),peer=event(randomUUID());
  ledger.event(local);ledger.event(peer,true);
  // Only WAL shows the v4 schema. The main file still has the current header.
  ledger.db.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE);');
  storeAsLegacy(ledger.db,4);
  ledger.db.exec('INSERT INTO peer_retired SELECT id FROM events WHERE remote=1');
  const rows=()=>eventRows(ledger.db);
  const version=()=>ledger.db.prepare('PRAGMA user_version').get()!.user_version;
  const service=()=>new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{});
  return {ledger,local,peer,rows,version,service};
}

test('a terminal can hand off a legacy WAL migration to the app without losing its launch',async t=>{
  const root=temporary(t),owner=account(root),native=randomUUID();
  const {ledger,service,rows,version}=migrationFixture(root),before=rows(),app=service();
  try {
    UsageLedger.startTerminal(root,owner,native,'/fixture/project',7,{pid:123,birth:'fixture'});
    assert.equal(version(),4);
    assert.deepEqual(rows(),before);
    assert.equal(UsageLedger.hasDeferredStarts(root),true);
    await app.collect();
    assert.equal(app.error,undefined);
    assert.equal(version(),7);
    assert.equal(UsageLedger.hasDeferredStarts(root),false);
    const [execution]=ledger.executions();
    assert.equal(execution.accountId,owner.id);
    assert.equal(execution.nativeId,native);
    assert.equal(execution.settingsRevision,7);
    assert.equal(execution.projectId,usageKey(ledger.origin+':/fixture/project'));
    await app.collect();
    assert.deepEqual(ledger.executions().map(row=>row.id),[execution.id]);
  } finally {await app.close();ledger.close();}
});

test('a full terminal queue must not silently drop a launch on an older ledger',t=>{
  const root=temporary(t),owner=account(root),native=randomUUID();
  const {ledger,version}=migrationFixture(root),path=join(root,'usage-starts.json');
  try {
    const launch=()=>UsageLedger.startTerminal(root,owner,native,'/fixture/project',7,{pid:123,birth:'fixture'});
    launch();
    const [record]=JSON.parse(readFileSync(path,'utf8'));
    const full=JSON.stringify(Array.from({length:64},()=>({...record,id:randomUUID()})));
    writeFileSync(path,full);
    launch();
    assert.equal(version(),7);
    assert.equal(ledger.executions().length,1);
    assert.equal(ledger.executions()[0].accountId,owner.id);
    assert.equal(readFileSync(path,'utf8'),full);
  } finally {ledger.close();}
});

test('a populated v4 WAL reuses event pages while an existing reader keeps its snapshot',t=>{
  const root=join(temporary(t),'사용량 #1 ?%20');mkdirSync(root);
  const {ledger,rows,version,peer}=migrationFixture(root);
  const pages=(db:DatabaseSync)=>Number(db.prepare('PRAGMA page_count').get()!.page_count);
  try{
    ledger.db.exec(`WITH RECURSIVE batch(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM batch WHERE i<2048)
      INSERT INTO events SELECT printf('%064x',i),at+i,provider,account,project,work,model,origin,
        json_set(data,'$.id',printf('%064x',i),'$.at',at+i),remote FROM events CROSS JOIN batch WHERE remote=0;
      BEGIN;`);
    const before=rows(),oldPages=pages(ledger.db);
    assert.equal(before.length,2050);assert.equal(version(),4);
    const upgraded=new UsageLedger(root);
    try{
      assert.equal(version(),4);assert.deepEqual(rows(),before);
      const newPages=pages(upgraded.db);
      assert.ok(newPages<oldPages*1.7,`event pages were duplicated: ${oldPages} → ${newPages}`);
      assert.equal(upgraded.db.prepare('PRAGMA integrity_check').get()!.integrity_check,'ok');
      assert.deepEqual(upgraded.db.prepare('PRAGMA database_list').all().map(row=>row.name).filter(name=>name!=='temp'),['main']);
      assert.deepEqual(upgraded.db.prepare('PRAGMA cache_size').get(),ledger.db.prepare('PRAGMA cache_size').get());
      ledger.db.exec('ROLLBACK');
      assert.equal(version(),7);assert.deepEqual(rows(),before);
      assert.deepEqual(retiredOrigins(ledger.db,peer.id),[peer.origin]);
    }finally{upgraded.close();}
  }finally{if(ledger.db.isTransaction)ledger.db.exec('ROLLBACK');ledger.close();}
});

test('a migrated ledger revisits lowercase events when only the execution UUID had uppercase letters',t=>{
  const root=temporary(t),first=account(root,{provider:'codex'}),second=account(root,{provider:'codex'});
  const native='abcdef10-0000-4234-8765-0123456789ab',ledger=new UsageLedger(root);
  try{
    const work={id:randomUUID(),provider:first.provider,cwd:'/project',startedAt:1000,nativeId:native};
    const upper=ledger.start(work,first,0);
    ledger.end(upper.id,'stopped',3000);
    ledger.start({...work,id:randomUUID(),startedAt:2000},second,0);
    // The older writer matched executions by exact case and had already drained its queue.
    ledger.db.prepare("UPDATE executions SET native=upper(native),data=json_set(data,'$.nativeId',upper(native)) WHERE id=?").run(upper.id);
    const single=event(ledger.origin,{provider:first.provider,nativeId:native,at:1500});
    const overlap=event(ledger.origin,{provider:first.provider,nativeId:randomUUID(),parentNativeId:native,at:2500,
      accountId:second.id,accountName:second.name,attribution:'confirmed'});
    ledger.event(single);ledger.event(overlap);
    ledger.db.exec('DELETE FROM reconcile_queue');
    ledger.setMetadata('normalize-v6','done');
  }finally{ledger.close();}
  collectUsage(root,[]);
  const reopened=new UsageLedger(root);
  try{
    const rows=reopened.events(range);
    assert.deepEqual(rows.map(row=>row.accountId),[first.id,null]);
    assert.deepEqual(rows.map(row=>row.attribution),['confirmed','unknown']);
    assert.equal(reopened.hasPendingReconciliation(),false);
  }finally{reopened.close();}
});

for(const empty of [false,true])test(`work preparation and an early report share worker initialization for a ${empty?'zero-byte':'missing'} ledger`,async t=>{
  const root=temporary(t),file=join(root,'usage.sqlite');
  if(empty)writeFileSync(file,'',{mode:0o600});
  const service=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{});
  const exec=DatabaseSync.prototype.exec;let schemas=0;
  t.mock.method(DatabaseSync.prototype,'exec',function(this:DatabaseSync,sql:string){
    if(/CREATE TABLE/i.test(sql))schemas++;
    return exec.call(this,sql);
  });
  try{
    const pending=service.prepareLedger('initialize');
    assert.ok(pending);
    const inode=statSync(file).ino;
    assert.equal(service.prepareLedger(),pending);
    const history=new WorkHistory(root),id=randomUUID();
    // Start as soon as the shared migration finishes. The first report can
    // write its price book, so finish it before testing an uncontended exit.
    const [report,execution]=await Promise.all([service.reportInWorker(range),pending.then(()=>{
      assert.equal(service.prepareLedger(),undefined);
      const owner=account(root);
      return history.start({id,accountId:owner.id,provider:owner.provider,kind:'work',name:'Test',cwd:root,
        nativeId:randomUUID(),transcript:null,state:'starting',startedAt:Date.now()},owner,0);
    })]);
    history.end(execution);
    const ledger=new UsageLedger(root,0,{deferMigration:true});
    try {
      assert.equal(ledger.db.prepare('PRAGMA page_size').get()!.page_size,8192);
      assert.equal(ledger.db.prepare('PRAGMA user_version').get()!.user_version,7);
      assert.equal(report.origin,ledger.origin);
      assert.equal(ledger.executions(id)[0].state,'stopped');
    } finally {ledger.close();}
    assert.equal(statSync(file).ino,inode);
    assert.equal(statSync(file).mode&0o777,0o600);
    assert.equal(schemas,0);
  }finally{await service.close();}
});

async function workExit(t:Parameters<typeof temporary>[0]){
  const home=mkdtempSync(join(tmpdir(),'swapdesk-exit-')),root=join(home,'.swapdesk'),owner=account(home,{provider:'codex'});
  const c=new Controller(home,root,{openFolder:async()=>{},pickDirectory:async()=>null,setLaunchAtLogin(){},copyText:async()=>{},readText:async()=>''},()=>{});
  c.store.state.accounts.push(owner);
  t.mock.method(c.providers,'binary',()=>join(process.cwd(),'tests/fixtures/fake-cli.mjs'));
  t.mock.method(c.providers,'assertExecutionIdentity',async()=>{});
  let exit!:(result:{exitCode:number})=>void;
  t.mock.method(c.sessions as any,'spawnTerminal',()=>({
    onData(){},onExit(fn:typeof exit){exit=fn;},kill(){exit({exitCode:0});}
  }));
  const ledger=new UsageLedger(root),file=join(root,'usage-endings.json');
  t.after(async()=>{try{ledger.close();await c.shutdown();}finally{rmSync(home,{recursive:true,force:true});}});
  const session=await c.sessions.start(owner,home,'Test');
  return {c,session,ledger,file};
}
const rejectExit="CREATE TRIGGER reject_exit BEFORE UPDATE OF ended ON executions BEGIN SELECT RAISE(ABORT,'rejected exit'); END";

test('a busy PTY exit is pending only until its saved cutoff is recovered',async t=>{
  const {c,session,ledger,file}=await workExit(t);
  ledger.db.exec('BEGIN IMMEDIATE');
  try{await c.sessions.stop(session.id);}finally{ledger.db.exec('ROLLBACK');}
  assert.equal(session.state,'stopped');
  const saved=readFileSync(file),[cutoff]=JSON.parse(saved.toString());
  assert.equal(cutoff.id,ledger.executions(session.id)[0].id);
  const pending=await c.invoke({type:'analytics.get',query:range}) as AnalyticsReport;
  assert.equal(pending.pending,true);assert.equal(pending.partial,true);assert.equal(pending.error,undefined);

  // A failed recovery must leave the original cutoff available to retry.
  ledger.db.exec(rejectExit);
  const failed=await c.invoke({type:'analytics.collect',query:range}) as AnalyticsReport;
  assert.ok(failed.error);assert.equal(failed.pending,true);assert.deepEqual(readFileSync(file),saved);
  ledger.db.exec('DROP TRIGGER reject_exit');
  const recovered=await c.invoke({type:'analytics.collect',query:range}) as AnalyticsReport;
  assert.equal(recovered.error,undefined);assert.equal(recovered.pending,false);assert.equal(recovered.partial,false);
  assert.equal(ledger.executions(session.id)[0].endedAt,cutoff.at);
  assert.equal(ledger.hasDeferredEndings(),false);
});

for(const fault of ['rejected SQL update','invalid cutoff journal'])test(`a PTY exit warns about ${fault}`,async t=>{
  const {c,session,ledger,file}=await workExit(t);
  if(fault==='rejected SQL update')ledger.db.exec(rejectExit);
  else{writeFileSync(file,'broken');ledger.db.exec('BEGIN IMMEDIATE');}
  try{await c.sessions.stop(session.id);}finally{if(ledger.db.isTransaction)ledger.db.exec('ROLLBACK');}
  assert.equal(session.state,'stopped');
  assert.equal(ledger.executions(session.id)[0].endedAt,null);
  if(fault==='invalid cutoff journal')assert.equal(readFileSync(file,'utf8'),'broken');
  else assert.equal(JSON.parse(readFileSync(file,'utf8'))[0].id,ledger.executions(session.id)[0].id);
  const report=await c.invoke({type:'analytics.get',query:range}) as AnalyticsReport;
  assert.ok(report.error);assert.equal(report.partial,true);
});

test('an empty replacement cannot inherit a worker acknowledgement or be initialized in work history',async t=>{
  const root=temporary(t),file=join(root,'usage.sqlite');
  const service=new AnalyticsService(root,join(root,'launcher.cjs'),()=>[],()=>[],()=>{});
  writeFileSync(join(root,'usage-worker.cjs'),`
    const {workerData,parentPort}=require('node:worker_threads'),fs=require('node:fs');
    const file=require('node:path').join(workerData.directory,'usage.sqlite');
    fs.renameSync(file,file+'.original');
    fs.writeFileSync(file,'',{mode:0o600});
    parentPort.postMessage(true);
  `);
  try {
    await assert.rejects(service.prepareLedger('initialize')!,/기존 기록 파일을 보존/);
    assert.throws(()=>new WorkHistory(root).bind(randomUUID(),randomUUID()),/기존 기록 파일을 보존/);
    assert.equal(statSync(file).size,0);
    assert.equal(statSync(file+'.original').size,0);
  }finally{await service.close();}
});

test('CSV export keeps file paths out of save errors and preserves publication warnings',async t=>{
  const home=temporary(t),root=join(home,'.swapdesk');
  let path=join(home,'missing-folder','usage.csv');
  const app=new Controller(home,root,{openFolder:async()=>{},pickDirectory:async()=>null,setLaunchAtLogin(){},copyText:async()=>{},readText:async()=>'',
    saveUsageCsv:(text,verify)=>saveUsageCsv(path,text,verify)},()=>{});
  const save=()=>app.invoke({type:'analytics.export',query:range});
  try{
    await assert.rejects(save(),error=>error instanceof Error&&/쓰기 권한/.test(error.message)&&!error.message.includes(home));
    path=home;
    await assert.rejects(save(),/일반 파일/);
  }finally{await app.shutdown();}
});

test('CSV export names each account as it is called now and tells repeated names apart without an email',async t=>{
  const home=temporary(t),root=join(home,'.swapdesk');let csv='';
  const app=new Controller(home,root,{openFolder:async()=>{},pickDirectory:async()=>null,setLaunchAtLogin(){},copyText:async()=>{},readText:async()=>'',
    saveUsageCsv:async text=>{csv=text;return null;}},()=>{});
  const first=account(home,{name:'Company',email:'one@example.com'}),second=account(home,{name:'Home',email:'two@example.com'});
  const exported=async()=>{await app.invoke({type:'analytics.export',query:range});return csv.split('\r\n').slice(1).map(row=>row.split(',')[3].slice(1,-1));};
  try{
    app.store.commit({accounts:[first,second]});
    const ledger=new UsageLedger(root);
    // The ledger keeps the name of the time. The second name belonged to the other account then.
    for(const [index,[owner,name]] of ([[first,'Work'],[first,'Home'],[second,'Company'],[account(home),'Removed']] as const).entries())
      ledger.event(event(ledger.origin,{at:1500+index,accountId:owner.id,accountName:name}));
    ledger.close();
    assert.deepEqual(await exported(),['Company','Company','Home','Removed']);
    app.store.commit({accounts:[first,{...second,name:'Company'}]});
    const [one,,two]=await exported();
    assert.notEqual(one,two);assert.match(one,/^Company \(/);assert.match(two,/^Company \(/);assert.doesNotMatch(csv,/example\.com/);
  }finally{await app.shutdown();}
});

test('quiet usage collection checks current roots and keeps the recurring SQLite read in the scan worker',async t=>{
  const root=temporary(t),owner=account(root),folder=join(owner.directory,'projects','project');
  mkdirSync(folder,{recursive:true});
  let checks=0;
  const service=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>{
    checks++;
    return [source(owner)];
  },()=>[],()=>{});
  try{
    await service.collect();
    assert.equal(service.error,undefined);
    const close=t.mock.method(DatabaseSync.prototype,'close');
    const native=randomUUID();
    write(join(folder,native+'.jsonl'),[claude(native)]);
    await service.collect();
    assert.equal(service.error,undefined);
    assert.equal(checks,2);
    assert.equal(close.mock.callCount(),0);
    assert.equal(service.report(range).total.events,1);
  }finally{await service.close();}
});

test('the usage worker closes finished launches before requesting sources and leaves the ledger alone on the main thread',async t=>{
  const root=temporary(t),owner=account(root),id=randomUUID();
  const ledger=new UsageLedger(root);t.after(()=>ledger.close());
  ledger.start({id,provider:'claude',nativeId:null,cwd:root},owner,0,true,{pid:123,birth:'fixture'});
  const states:string[]=[];
  const service=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>{states.push(ledger.executions(id)[0].state);return [];},()=>[],()=>{});
  try{
    await service.collect();
    assert.equal(service.error,undefined);assert.deepEqual(states,['stopped']);
    ledger.start({id:randomUUID(),provider:'claude',nativeId:null,cwd:root},owner,0,true,{pid:process.pid,birth:processBirth(process.pid)});
    const opened=t.mock.method(DatabaseSync.prototype,'exec');
    await service.collect();
    assert.equal(service.error,undefined);assert.equal(opened.mock.callCount(),0);
    assert.equal(ledger.openExternal().length,1);
  }finally{await service.close();}
});

test('a ledger conversion that outlasts any deadline commits instead of starting over',async t=>{
  const root=temporary(t),{ledger,rows,version,service}=migrationFixture(root),before=rows(),app=service();
  t.mock.timers.enable({apis:['setTimeout']});
  try{
    const migration=app.prepareLedger()!;
    // A large ledger converts in one transaction for many minutes. Abandoning it
    // rolls everything back, and the next request would start the same work again.
    t.mock.timers.tick(60*60*1000);
    await migration;
    assert.equal(version(),7);assert.deepEqual(rows(),before);
  }finally{t.mock.timers.reset();await app.close();ledger.close();}
});

test('startup and early analytics commands share a background WAL migration without blocking a snapshot',async t=>{
  const home=temporary(t),root=join(home,'.swapdesk');mkdirSync(root);
  const {ledger,rows,version,peer}=migrationFixture(root),before=rows();
  assert.equal(readFileSync(ledger.file).readUInt32BE(60),7);assert.equal(version(),4);
  const c=new Controller(home,root,{openFolder:async()=>{},pickDirectory:async()=>null,setLaunchAtLogin(){},copyText:async()=>{},readText:async()=>'',
    saveUsageCsv:async(text,verify)=>{verify();assert.match(text,/claude-opus-4-6/);return null;}},()=>{});
  const exec=DatabaseSync.prototype.exec;let mainMigrations=0;
  t.mock.method(DatabaseSync.prototype,'exec',function(this:DatabaseSync,sql:string){
    if(sql.includes('CREATE TABLE event_scopes'))mainMigrations++;
    return exec.call(this,sql);
  });
  try{
    ledger.db.exec('BEGIN IMMEDIATE');
    const prices=c.invoke({type:'analytics.prices.get'}),migration=c.analytics.prepareLedger();
    assert.ok(migration);
    c.analytics.start();
    const report=c.invoke({type:'analytics.get',query:range}),csv=c.invoke({type:'analytics.export',query:range});
    const collected=c.analytics.collect();
    assert.equal(migration,c.analytics.prepareLedger());
    await c.invoke({type:'snapshot'});assert.equal(version(),4);
    ledger.db.exec('ROLLBACK');
    const [,result]=await Promise.all([prices,report,csv,collected]);
    assert.equal((result as AnalyticsReport).total.events,1);
    assert.equal(mainMigrations,0);assert.equal(version(),7);assert.deepEqual(rows(),before);
    assert.deepEqual(retiredOrigins(ledger.db,peer.id),[peer.origin]);
  }finally{if(ledger.db.isTransaction)ledger.db.exec('ROLLBACK');await c.shutdown();ledger.close();}
});

test('an early manual collection after migration closes abandoned work before advancing the last observed time',async t=>{
  const home=temporary(t),root=join(home,'.swapdesk');mkdirSync(root);
  const owner=account(home,{directory:join(home,'.claude')}),native=randomUUID(),workId=randomUUID();
  const folder=join(owner.directory,'projects','sample');mkdirSync(folder,{recursive:true});
  write(join(folder,`${native}.jsonl`),[claude(native,'before-exit',1200),claude(native,'after-exit',1500)]);
  const old=new UsageLedger(root);
  try{
    old.start({id:workId,provider:'claude',nativeId:native,cwd:home,startedAt:1000},owner,0);
    old.setMetadata('collected-at','1300');
  }finally{old.close();}
  const {ledger,version}=migrationFixture(root);
  const controller=new Controller(home,root,{openFolder:async()=>{},pickDirectory:async()=>null,setLaunchAtLogin(){},copyText:async()=>{},readText:async()=>''},()=>{});
  try{
    const manual=controller.invoke({type:'analytics.collect',query:range});
    await controller.analytics.prepareLedger();
    const next=ledger.start({id:randomUUID(),provider:'claude',nativeId:randomUUID(),cwd:home,startedAt:Date.now()},owner,0);
    await manual;
    controller.analytics.start();
    await controller.analytics.collect();
    assert.equal(version(),7);
    const prior=ledger.executions(workId)[0],events=ledger.events(range);
    assert.equal(prior.state,'interrupted');
    assert.equal(ledger.executions(next.workId)[0].state,'running');
    assert.equal(events.find(row=>row.requestId==='before-exit')!.accountId,owner.id);
    assert.equal(events.find(row=>row.requestId==='after-exit')!.accountId,null);
    assert.equal(prior.endedAt,1300);
  }finally{await controller.shutdown();ledger.close();}
});

test('a sample arriving first shares the startup migration before its write deadline starts',async t=>{
  const root=temporary(t),{ledger,service,rows,version}=migrationFixture(root),before=rows();
  const first=service(),owner=account(root);
  const send=Worker.prototype.postMessage,versions:number[]=[];
  t.mock.method(Worker.prototype,'postMessage',function(this:Worker,...args:Parameters<Worker['postMessage']>){
    if(Array.isArray(args[0]?.batch))versions.push(Number(version()));
    return send.apply(this,args);
  });
  try{
    first.sample(owner,'unknown');
    await Promise.resolve();
    const migration=first.prepareLedger('initialize');
    assert.ok(migration);
    assert.equal(first.prepareLedger(),migration);
    await migration;
    await first.close();
    assert.deepEqual(versions,[7]);
    assert.deepEqual(rows(),before);
    assert.equal(ledger.db.prepare('SELECT count(*) n FROM quota').get()!.n,1);
  }finally{await first.close();ledger.close();}
});

test('immediate shutdown flushes an accepted first sample and rejects later samples',async t=>{
  const root=temporary(t),owner=account(root);
  const service=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{});
  service.sample(owner,'unknown');
  const closing=service.close();
  service.sample(owner,'failed');
  await closing;
  const ledger=new UsageLedger(root,0,{deferMigration:true});
  try{
    assert.deepEqual(ledger.samples({from:0,to:Date.now()+1000}).rows.map(row=>row.status),['unknown']);
  }finally{ledger.close();}
});

test('a writer blocking the initial schema read cannot discard a pending sample',async t=>{
  const root=temporary(t),owner=account(root),{ledger,service}=migrationFixture(root);
  ledger.close();
  const first=service(),writer=new DatabaseSync(join(root,'usage.sqlite'));
  try{
    writer.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE');
    first.sample(owner,'unknown');
    await Promise.resolve();
  }finally{writer.close();await first.close();}
  // Quitting does not convert the ledger, so the sample waits in the older one.
  const current=new DatabaseSync(join(root,'usage.sqlite'));
  try{
    assert.equal(current.prepare('SELECT count(*) n FROM quota').get()!.n,1);
  }finally{current.close();}
});

test('replacing the prepared ledger before quota handoff leaves the replacement untouched',async t=>{
  const root=temporary(t),owner=account(root),file=join(root,'usage.sqlite');
  const service=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{});
  await service.prepareLedger('initialize');
  const send=Worker.prototype.postMessage;
  t.mock.method(Worker.prototype,'postMessage',function(this:Worker,...args:Parameters<Worker['postMessage']>){
    if(Array.isArray(args[0]?.batch)){
      renameSync(file,join(root,'original'));
      writeFileSync(file,'',{mode:0o600});
    }
    return send.apply(this,args);
  });
  service.sample(owner,'unknown');
  await service.close();
  assert.ok(statSync(join(root,'original')).size>0);
  assert.equal(statSync(file).size,0);
});

test('an accepted sample survives a transient migration lock through shutdown and the next startup',async t=>{
  const root=temporary(t),{ledger,service,rows,version}=migrationFixture(root),before=rows();
  const first=service(),second=service(),owner=account(root);
  try{
    ledger.db.exec('BEGIN IMMEDIATE');
    const migration=first.prepareLedger();
    assert.ok(migration);
    first.sample(owner,'unknown');
    const closing=first.close();
    await assert.rejects(migration,/기존 기록 파일을 보존/);
    ledger.db.exec('ROLLBACK');
    await closing;
    await second.prepareLedger();
    assert.equal(version(),7);assert.deepEqual(rows(),before);
    const samples=ledger.samples({from:Date.now()-60000,to:Date.now()+60000}).rows;
    assert.deepEqual(samples.map(row=>[row.accountId,row.status]),[[owner.id,'unknown']]);
  }finally{if(ledger.db.isTransaction)ledger.db.exec('ROLLBACK');await first.close();await second.close();ledger.close();}
});

test('a late migration failure rolls back copied events and a second worker can safely retry',async t=>{
  const root=temporary(t),{ledger,service,rows,version}=migrationFixture(root),before=rows();
  const first=service(),second=service();
  try{
    ledger.db.exec(`CREATE TRIGGER stop_upgrade BEFORE INSERT ON metadata WHEN NEW.key='source-change-floor'
      BEGIN SELECT RAISE(ABORT,'metadata write failed'); END;`);
    first.start();await first.collect();
    assert.match(first.error!,/기존 기록 파일을 보존/);
    assert.equal(version(),4);assert.deepEqual(rows(),before);
    assert.equal(ledger.db.prepare("SELECT name FROM sqlite_schema WHERE name='event_scopes'").get(),undefined);
    ledger.db.exec('DROP TRIGGER stop_upgrade');
    // Work history opens the older ledger without converting it.
    assert.throws(()=>new WorkHistory(root).bind(randomUUID(),randomUUID()),/연결할 실행 이력을 확인할 수 없습니다/);
    assert.equal(version(),4);
    await Promise.all([first.collect(),second.prepareLedger()]);
    assert.equal(first.error,undefined);assert.equal(version(),7);assert.deepEqual(rows(),before);
    assert.equal(ledger.db.prepare('PRAGMA integrity_check').get()!.integrity_check,'ok');
  }finally{await first.close();await second.close();ledger.close();}
});

test('closing an analytics worker waiting for a migration lock leaves a retryable ledger',async t=>{
  const root=temporary(t),{ledger,service,rows,version}=migrationFixture(root),before=rows();
  const first=service(),second=service(),third=service();
  try{
    ledger.db.exec('BEGIN IMMEDIATE');
    const report=assert.rejects(first.reportInWorker(range),/사용량 기록|종료/);
    await first.close();await report;
    assert.equal(version(),4);assert.deepEqual(rows(),before);
    ledger.db.exec('ROLLBACK');
    const abandoned=second.prepareLedger()!.catch(()=>{});
    second.sample(account(root),'unknown');
    // Closing ends the conversion instead of waiting for it. The sample is already in the older ledger.
    await second.close();await abandoned;
    assert.equal(ledger.db.prepare('SELECT count(*) AS n FROM quota').get()!.n,1);
    await third.prepareLedger();
    assert.equal(version(),7);assert.deepEqual(rows(),before);
    assert.equal(ledger.db.prepare('SELECT count(*) AS n FROM quota').get()!.n,1);
  }finally{if(ledger.db.isTransaction)ledger.db.exec('ROLLBACK');await third.close();ledger.close();}
});

test('a newer WAL schema is left untouched by startup and analysis readers',async t=>{
  const root=temporary(t),{ledger,service,rows}=migrationFixture(root),before=rows(),reader=service();
  try{
    ledger.db.exec('PRAGMA user_version=99');
    const files=()=>[ledger.file,ledger.file+'-wal'].map(path=>readFileSync(path));
    const original=files();
    assert.throws(()=>UsageLedger.startTerminal(root,account(root),null,'/project',1,{pid:123,birth:'fixture'}),/새로운 사용량 기록/);
    assert.equal(UsageLedger.hasDeferredStarts(root),false);
    reader.start();await reader.collect();
    assert.match(reader.error!,/새로운 사용량 기록/);
    await assert.rejects(reader.reportInWorker(range),/새로운 사용량 기록/);
    assert.deepEqual(files(),original);assert.deepEqual(rows(),before);
  }finally{await reader.close();ledger.close();}
});

test('late old unknown rows and equal-millisecond pages survive reopening and bind without skipping ambiguous rows',t=>{
  const root=temporary(t),a=account(root),native=randomUUID();let ledger=new UsageLedger(root);
  const execution=ledger.start({id:randomUUID(),provider:'claude',nativeId:native,cwd:root,startedAt:1000},a,0);
  ledger.event(event(ledger.origin,{at:5000}));ledger.reconcile();
  const late=event(ledger.origin,{nativeId:native,at:1500});ledger.event(late);
  for(let i=0;i<13;i++)ledger.event(event(ledger.origin,{id:usageKey(`same-time-${i}`),nativeId:i===12?native:randomUUID(),at:2000}));
  ledger.close();ledger=new UsageLedger(root);for(let i=0;i<6;i++)ledger.reconcile(3);
  assert.equal(ledger.events(range).find(value=>value.id===late.id)?.executionId,execution.id);
  assert.equal(ledger.events(range).find(value=>value.id===usageKey('same-time-12'))?.executionId,execution.id);
  assert.equal(ledger.db.prepare('SELECT COUNT(*) AS count FROM reconcile_queue').get()!.count,0);ledger.close();
});

test('initial collection compares accounts and work identities together and revisits confirmed rows after overlap',t=>{
  const root=temporary(t),a=account(root),b=account(root),native=randomUUID(),folder=join(a.directory,'projects','p');mkdirSync(folder,{recursive:true});write(join(folder,'usage.jsonl'),[claude(native)]);
  let ledger=new UsageLedger(root);const first=ledger.start({id:randomUUID(),provider:'claude',nativeId:native,cwd:'/owned/project',startedAt:1000},a,0);ledger.close();
  collectUsage(root,[source(a)]);ledger=new UsageLedger(root);assert.equal(ledger.events(range)[0].workId,first.workId);
  const second=ledger.start({id:randomUUID(),provider:'claude',nativeId:native,cwd:'/owned/project',startedAt:1200},b,0);ledger.reconcile();assert.equal(ledger.events(range)[0].accountId,null);assert.equal(ledger.events(range)[0].workId,null);ledger.close();
  collectUsage(root,[source(a)]);ledger=new UsageLedger(root);assert.equal(ledger.events(range)[0].attribution,'unknown');t.mock.method(Date,'now',()=>1400);ledger.end(second.id);ledger.reconcile();const value=ledger.events(range)[0];assert.equal(value.executionId,first.id);assert.equal(value.workId,first.workId);assert.equal(value.accountId,a.id);ledger.close();
});

test('independent CLI requests in the same directory cannot claim an unbound launch', t => {
  const root = temporary(t), managed = account(root), independent = account(root);
  const ledger = new UsageLedger(root), workId = randomUUID(), nativeId = randomUUID();
  try {
    const execution = ledger.start({id:workId,provider:'claude',nativeId:null,cwd:'/owned/project',startedAt:1000},managed,0,true);
    const folder = join(independent.directory,'projects','p');
    mkdirSync(folder,{recursive:true}); write(join(folder,'independent.jsonl'),[claude(nativeId)]);
    collectUsage(root,[source(independent)]);
    assert.equal(ledger.executionHistory(range)[0].nativeId,null);
    assert.equal(ledger.events(range)[0].attribution,'unknown');
    ledger.bind(execution.id,randomUUID()); ledger.reconcile();
    assert.equal(ledger.events(range)[0].accountId,null);
    const binding = ledger.executionHistory(range)[0].nativeId!;
    const revision = ledger.metadata('execution-revision');
    ledger.bind(execution.id,binding);
    assert.equal(ledger.metadata('execution-revision'),revision);
    assert.equal(ledger.db.prepare('SELECT COUNT(*) AS n FROM reconcile_queue').get()!.n,0);
  } finally { ledger.close(); }
});

test('a collection transaction refreshes an execution index changed by another ledger connection',t=>{
  const root=temporary(t),a=account(root),native=randomUUID(),reader=new UsageLedger(root),value=event(reader.origin,{nativeId:native});
  reader.transaction(()=>assert.equal(reader.resolve(value).attribution,'unknown'));
  const writer=new UsageLedger(root),execution=writer.start({id:randomUUID(),provider:'claude',nativeId:native,cwd:root,startedAt:1000},a,0);writer.close();
  reader.transaction(()=>assert.equal(reader.resolve(value).executionId,execution.id));reader.close();
});

test('a shortened Codex copy has no ledger coverage and full copies restore identical requests in either order',t=>{
  const results:Array<Array<Pick<UsageEvent,'id'|'input'|'output'|'attribution'>>> = [];
  const native=randomUUID();
  for(const shortenedFirst of [true,false]){const root=join(temporary(t),shortenedFirst?'short':'full');mkdirSync(root);const a=account(root,{provider:'codex'}),b=account(root,{provider:'codex'});mkdirSync(join(a.directory,'sessions'));mkdirSync(join(b.directory,'sessions'));write(join(a.directory,'sessions','short.jsonl'),codexRows(native,true));write(join(b.directory,'sessions','full.jsonl'),codexRows(native));
    const first=shortenedFirst?a:b,second=shortenedFirst?b:a;collectUsage(root,[source(first)]);let ledger=new UsageLedger(root);if(shortenedFirst){assert.equal(ledger.events(range).length,0);assert.equal(ledger.metadata(`coverage:${usageKey(native)}`),null);}ledger.close();
    collectUsage(root,[source(first),source(second)]);collectUsage(root,[source(first),source(second)]);ledger=new UsageLedger(root);assert.equal(ledger.metadata('partial'),'false');const values=ledger.events(range);assert.equal(values.length,2);assert.equal(values.reduce((sum,value)=>sum+value.input,0),300);assert.equal(values.reduce((sum,value)=>sum+(equivalentCost(value)??0),0),.0009);results.push(values.map(({id,input,output,attribution})=>({id,input,output,attribution})));ledger.close();
  }
  assert.deepEqual(results[0],results[1]);
});

test('inherited Codex baselines survive a shortened replacement without billing copied parent history',t=>{
  const root=temporary(t),a=account(root,{provider:'codex'}),native=randomUUID(),folder=join(a.directory,'sessions');mkdirSync(folder);const path=join(folder,'child.jsonl'),meta={type:'session_meta',timestamp:iso(1000),payload:{id:native,parent_thread_id:randomUUID(),history_base:'inherited',cwd:'/owned/project'}},counter=(at:number,total:number,last:number)=>({type:'event_msg',timestamp:iso(at),payload:{type:'token_count',info:{total_token_usage:{input_tokens:total,cached_input_tokens:0,output_tokens:total/10},last_token_usage:{input_tokens:last,cached_input_tokens:0,output_tokens:last/10}}}});
  write(path,[meta,{type:'turn_context',payload:{model:'gpt-6.1-sol'}},counter(500,100,100),counter(1500,200,100)]);collectUsage(root,[source(a)]);renameSync(path,path+'.retained');write(path,[meta,{type:'turn_context',payload:{model:'gpt-6.1-sol'}},counter(2000,250,50)]);collectUsage(root,[source(a)]);const ledger=new UsageLedger(root),events=ledger.events(range);assert.equal(events.length,2);assert.equal(events.reduce((sum,value)=>sum+value.input,0),150);assert.equal(events.reduce((sum,value)=>sum+value.output,0),15);ledger.close();
});

test('v1 correction preserves before states and durable progress, reparses surviving Codex files and leaves peer originals intact',t=>{
  const root=temporary(t),a=account(root),b=account(root),codex=account(root,{provider:'codex'}),native=randomUUID(),codexNative=randomUUID(),folder=join(codex.directory,'sessions');mkdirSync(folder);const path=join(folder,'surviving.jsonl');write(path,codexRows(codexNative));
  let ledger=new UsageLedger(root);const origin=ledger.origin,first=ledger.start({id:randomUUID(),provider:'claude',nativeId:native,cwd:root,startedAt:1000},a,0);ledger.start({id:randomUUID(),provider:'claude',nativeId:native,cwd:root,startedAt:1000},b,0);
  const wrong=event(origin,{nativeId:native,accountId:a.id,accountName:a.name,workId:first.workId,executionId:first.id,attribution:'confirmed'}),peer=event(randomUUID(),{accountId:randomUUID(),executionId:randomUUID(),attribution:'confirmed'});
  ledger.transaction(()=>{for(let i=0;i<23;i++)ledger.event({...wrong,id:usageKey(`legacy-${i}`),requestId:`legacy-${i}`});ledger.event(peer,true);ledger.saveSource(usageKey(`${codex.id}:${relative(codex.directory,path)}`),{dev:'old',ino:'old',offset:999999,state:{nativeId:codexNative,totals:[300,0,30,0],checkpointAt:2500},skip:false});ledger.setMetadata(`counter:${usageKey(codexNative)}`,JSON.stringify({totals:[300,0,30,0],checkpointAt:2500,partial:true}));});
  storeAsLegacy(ledger.db,4);ledger.db.exec('DROP TABLE correction_before; DROP TABLE reconcile_queue; DROP TABLE scan_files; DROP TABLE scan_directories; PRAGMA user_version=1;');ledger.close();
  ledger=new UsageLedger(root);ledger.correctLegacy(7);const progress=ledger.metadata('correction-v2')!;assert.equal(JSON.parse(progress).processed,7);assert.equal(kept(ledger,'events').length,7);ledger.close();
  ledger=new UsageLedger(root);assert.equal(ledger.metadata('correction-v2'),progress);for(let i=0;i<20&&JSON.parse(ledger.metadata('correction-v2')!).phase!=='done';i++)ledger.correctLegacy(7);assert.equal(JSON.parse(ledger.metadata('correction-v2')!).phase,'done');assert.equal(ledger.origin,origin);assert.deepEqual(ledger.events({...range,allDevices:true}).find(value=>value.id===peer.id),peer);assert.ok(ledger.events(range).every(value=>value.attribution==='unknown'));assert.ok(ledger.revision()>0);assert.equal(kept(ledger,'events').length,23);assert.equal(kept(ledger,'sources').length,1);assert.equal(kept(ledger,'counters').length,1);ledger.close();
  collectUsage(root,[source(codex)]);ledger=new UsageLedger(root);assert.equal(ledger.events(range).filter(value=>value.provider==='codex').length,2);assert.equal(ledger.events(range).length,25);ledger.close();collectUsage(root,[source(codex)]);ledger=new UsageLedger(root);assert.equal(ledger.events(range).length,25);ledger.close();
});

test('directory discovery resumes beyond 2,048 directories and twelve levels after every collector reopening',t=>{
  const root=temporary(t),a=account(root),projects=join(a.directory,'projects');mkdirSync(projects);for(let i=0;i<2050;i++)mkdirSync(join(projects,`p${String(i).padStart(4,'0')}`));const deep=join(projects,'p2049',...Array.from({length:20},(_,i)=>`level${i}`));mkdirSync(deep,{recursive:true});write(join(deep,'tail.jsonl'),[claude(randomUUID())]);
  const execute=DatabaseSync.prototype.exec;let last,rounds=0,commits=0;
  t.mock.method(DatabaseSync.prototype,'exec',function(this:DatabaseSync,text:string){if(text==='COMMIT')commits++;return execute.call(this,text);});
  for(;rounds<20;){last=collectUsage(root,[source(a)]);rounds++;if(!last.partial)break;}
  assert.equal(last?.partial,false);assert.ok(commits<rounds*32);t.diagnostic(`${rounds} collections, ${commits} explicit commits for 2,050 directories`);
  const ledger=new UsageLedger(root);assert.equal(ledger.events(range).length,1);assert.ok(Number(ledger.db.prepare('SELECT COUNT(*) AS count FROM scan_directories').get()!.count)>2050);ledger.close();
});

test('129 EOF files complete, and rotation observes append, deletion and replacement without permanent partial',t=>{
  const root=temporary(t),a=account(root),folder=join(a.directory,'projects','p');mkdirSync(folder,{recursive:true});for(let i=0;i<129;i++)writeFileSync(join(folder,`${i}.jsonl`),'');const first=collectUsage(root,[source(a)]);assert.equal(first.partial,false);const second=collectUsage(root,[source(a)]);assert.equal(second.partial,false);assert.equal(second.pending,false);assert.equal(second.loss,false);
  write(join(folder,'0.jsonl'),[claude(randomUUID(),'appended')]);rmSync(join(folder,'1.jsonl'));renameSync(join(folder,'2.jsonl'),join(folder,'2.saved'));write(join(folder,'2.jsonl'),[claude(randomUUID(),'replacement')]);let final;for(let i=0;i<4;i++)final=collectUsage(root,[source(a)]);assert.equal(final?.partial,false);const ledger=new UsageLedger(root);assert.equal(ledger.events(range).length,2);ledger.close();
});

test('an in-place equal-length replacement is re-read and original request ids remain deduplicated',t=>{
  const root=temporary(t),a=account(root),folder=join(a.directory,'projects','p');mkdirSync(folder,{recursive:true});const path=join(folder,'same.jsonl'),native=randomUUID();write(path,[claude(native,'request-a')]);collectUsage(root,[source(a)]);write(path,[claude(native,'request-b')]);collectUsage(root,[source(a)]);collectUsage(root,[source(a)]);const ledger=new UsageLedger(root);assert.equal(ledger.events(range).length,2);ledger.close();
});

test('the inventory progresses past 20,000 files without rescanning every file or retaining an EOF warning',t=>{
  const root=temporary(t),a=account(root),folder=join(a.directory,'projects','p');mkdirSync(folder,{recursive:true});for(let i=0;i<20001;i++)writeFileSync(join(folder,`${String(i).padStart(5,'0')}.jsonl`),'');write(join(folder,'20001.jsonl'),[claude(randomUUID(),'after-20000')]);
  let last,rounds=0,opened=0,commits=0;
  const execute=DatabaseSync.prototype.exec;
  t.mock.method(DatabaseSync.prototype,'exec',function(this:DatabaseSync,text:string){if(text==='COMMIT')commits++;return execute.call(this,text);});
  for(;rounds<180;){last=collectUsage(root,[source(a)]);rounds++;opened+=last.processed;assert.ok(last.processed<=128);if(!last.partial)break;}
  assert.equal(last?.partial,false);assert.equal(opened,1);assert.ok(commits<=rounds*16);
  t.diagnostic(`${rounds} collections, ${opened} file content read, ${commits} explicit commits`);
  const ledger=new UsageLedger(root);assert.equal(ledger.events(range).length,1);assert.equal(ledger.db.prepare('SELECT COUNT(*) AS count FROM scan_files').get()!.count,20002);ledger.close();
});

test('collecting on request looks at every known conversation, while a timed round keeps its share',async t=>{
  const root=temporary(t),a=account(root),folder=join(a.directory,'projects','p');mkdirSync(folder,{recursive:true});
  const natives=Array.from({length:700},()=>randomUUID()),file=(native:string)=>join(folder,`${native}.jsonl`);
  for(const native of natives)write(file(native),[claude(native,`first-${native}`)]);
  const service=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[source(a)],()=>[],()=>{});
  try{
    for(let round=0;round<20&&service.report(range).total.events<700;round++)await service.collect();
    assert.equal(service.report(range).total.events,700);
    // Files are looked at in the order of their stored IDs.
    const order=natives.sort((x,y)=>{const id=(native:string)=>usageKey(`${a.id}:${join('projects','p',`${native}.jsonl`)}`);return id(x)<id(y)?-1:1;});
    for(let pass=1;pass<=3;pass++){
      // Every pass starts where another timed round left off.
      if(pass>1)await service.collect();
      for(const native of [order[0],order[350],order[699]])appendFileSync(file(native),JSON.stringify(claude(native,`later-${pass}-${native}`,1500+pass))+'\n');
      assert.equal((await service.reportInWorker(range,'collect')).total.events,700+3*pass,`pass ${pass}`);
    }
  }finally{await service.close();}
});

test('collecting on request looks into every folder, also while a timed pass is between two folders',async t=>{
  const root=temporary(t),accounts=[account(root),account(root)],natives:string[]=[];
  // A conversation of Claude Code can have folders of its own, so an account has more folders than files.
  const add=(a:ReturnType<typeof account>,project:string)=>{
    const native=randomUUID(),folder=join(a.directory,'projects',project);natives.push(native);
    mkdirSync(join(folder,native,'tool-results'),{recursive:true});write(join(folder,`${native}.jsonl`),[claude(native,`r-${native}`)]);
  };
  for(const a of accounts)for(let i=0;i<150;i++)add(a,`p${i%3}`);
  const service=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>accounts.map(source),()=>[],()=>{});
  try{
    for(let round=0;round<20&&service.report(range).total.events<300;round++)await service.collect();
    for(let pass=1;pass<=5;pass++){
      // Every pass starts where another timed round left off.
      for(let round=1;round<pass;round++)await service.collect();
      for(const a of accounts)for(const project of ['p0','p2'])add(a,project);
      assert.equal((await service.reportInWorker(range,'collect')).total.events,natives.length,`pass ${pass}`);
    }
  }finally{await service.close();}
});

test('closing the app ends a collection on request between its rounds',async t=>{
  const root=temporary(t),a=account(root),folder=join(a.directory,'projects','p');mkdirSync(folder,{recursive:true});
  for(let i=0;i<700;i++)writeFileSync(join(folder,`${randomUUID()}.jsonl`),'');
  const sources=t.mock.fn(()=>[source(a)]);
  let closed:Promise<void>|undefined;
  const service=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),sources,()=>[],()=>{closed??=service.close();});
  await assert.rejects(service.reportInWorker(range,'collect'),/종료/);
  await closed;
  assert.equal(sources.mock.callCount(),1);
});

test('one thousand events reuse the execution index and transaction guards instead of querying executions per event',t=>{
  const root=temporary(t),a=account(root),folder=join(a.directory,'projects','p');mkdirSync(folder,{recursive:true});write(join(folder,'batch.jsonl'),Array.from({length:1000},(_,i)=>claude(randomUUID(),`r${i}`)));
  let executions=0,guards=0;const prepare=DatabaseSync.prototype.prepare,guard=UsageLedger.prototype.guard;
  t.mock.method(DatabaseSync.prototype,'prepare',function(this:DatabaseSync,query:string){const statement=prepare.call(this,query);if(/FROM executions/.test(query)){const all=statement.all;t.mock.method(statement,'all',function(this:typeof statement,...args:Parameters<typeof all>){executions++;return all.apply(this,args);});}return statement;});
  t.mock.method(UsageLedger.prototype,'guard',function(this:UsageLedger){guards++;return guard.call(this);});
  collectUsage(root,[source(a)]);assert.ok(executions<=3,`execution reads: ${executions}`);assert.ok(guards<80,`root guards: ${guards}`);t.diagnostic(`1,000 events: ${executions} execution reads, ${guards} root guards`);const ledger=new UsageLedger(root);assert.equal(ledger.events(range).length,1000);ledger.close();
});

test('origin corrections replace remote confirmed attribution and older wire versions or revisions cannot undo them',async t=>{
  const root=temporary(t),id=randomUUID(),origin=randomUUID(),initial=event(origin,{accountId:randomUUID(),executionId:randomUUID(),attribution:'confirmed'}),service=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{});let version=2,revision=0;
  service.attachDevices({targets:()=>[{id,name:'Peer',online:true}],fetch:async()=>({version,deviceId:id,name:'Peer',origin,collectedAt:Date.now(),partial:false,events:[revision===1?{...initial,accountId:null,accountName:'계정 미확인',executionId:null,workId:null,attribution:'unknown'}:initial],next:null,...(version===2?{revision,restart:false}:{})} as AnalyticsPage)});
  try{await service.collectRemote({...range,allDevices:true},true);assert.equal(service.report({...range,allDevices:true}).unknownAttributionEvents,0);revision=1;await service.collectRemote({...range,allDevices:true},true);assert.equal(service.report({...range,allDevices:true}).unknownAttributionEvents,1);revision=0;await service.collectRemote({...range,allDevices:true},true);assert.equal(service.report({...range,allDevices:true}).unknownAttributionEvents,1);version=1;await service.collectRemote({...range,allDevices:true},true);assert.equal(service.report({...range,allDevices:true}).unknownAttributionEvents,1);}finally{await service.close();}
});

test('v2 pagination restarts at the corrected origin revision and preserves v1 page compatibility',t=>{
  const root=temporary(t),id=randomUUID(),ledger=new UsageLedger(root);ledger.transaction(()=>{for(let i=0;i<303;i++)ledger.event(event(ledger.origin,{id:usageKey(`page${i}`)}));});ledger.close();const service=new AnalyticsService(root,'',()=>[],()=>[],()=>{}),first=service.page({version:2,...range,cursor:null},id,'Local');assert.equal(first.version,2);if(first.version!==2)return;assert.equal(first.events.length,300);
  const writer=new UsageLedger(root);writer.setMetadata('origin-revision',String(first.revision+1));writer.close();const restarted=service.page({version:2,...range,cursor:first.next,revision:first.revision},id,'Local');assert.equal(restarted.version,2);if(restarted.version!==2)return;assert.equal(restarted.restart,true);assert.deepEqual(restarted.events.map(value=>value.id),first.events.map(value=>value.id));const last=service.page({version:2,...range,cursor:restarted.next,revision:restarted.revision},id,'Local');assert.equal(last.events.length,3);assert.equal(service.page({version:1,...range,cursor:null},id,'Local').version,1);
});

for(const pending of [false,true])test(`rolling filters recheck the requested bounds before sharing an ${pending?'enqueued':'active'} calculation`,async t=>{
  const root=temporary(t),ledger=new UsageLedger(root);
  // Use the next-microtask calculation to insert a newly collected event
  // between request time and the first ledger read, without a timer race.
  const service=new AnalyticsService(root,join(root,'entry'),()=>[],()=>[],()=>{});
  try{
    const other=pending?service.reportInWorker({...range,provider:'codex'}):undefined;
    const old=service.reportInWorker({from:100,to:1500,rolling:true});
    const latest=service.reportInWorker({from:101,to:1501,rolling:true});
    ledger.event(event(ledger.origin,{at:1500}));
    const previous=pending?assert.rejects(old,/최근/):old.then(r=>assert.equal(r.total.events,0));
    const [result]=await Promise.all([latest,previous,other]);
    assert.equal(result.total.events,1);
  }finally{ledger.close();await service.close();}
});

test('a delayed manual collection cannot displace a later filter that joined the pending report',async t=>{
  const home=temporary(t),root=join(home,'.swapdesk');
  const controller=new Controller(home,root,{openFolder:async()=>{},pickDirectory:async()=>null,setLaunchAtLogin(){},copyText:async()=>{},readText:async()=>''},()=>{});
  const ledger=new UsageLedger(root),row=event(ledger.origin);
  let release!:()=>void;
  const collecting=new Promise<void>(resolve=>{release=resolve;});
  t.mock.method(controller.analytics,'collect',()=>collecting);
  try{
    const filter=()=>controller.invoke({type:'analytics.get',query:{...range,projectId:row.projectId}});
    const active=controller.invoke({type:'analytics.get',query:{...range,from:1}});
    const pending=filter();
    const manual=controller.invoke({type:'analytics.collect',query:range});
    const latest=filter();
    ledger.event(row);
    release();
    const [,first,,last]=await Promise.all([active,pending,assert.rejects(manual,/최근/),latest]);
    assert.equal((last as AnalyticsReport).total.events,1);
    assert.equal(last,first);
  }finally{release();ledger.close();await controller.shutdown();}
});

test('report ownership keeps one active worker and newest pending query, caches stable inputs and drains on close',async t=>{
  const root=temporary(t),entry=join(root,'launcher.cjs'),history=join(root,'workers.log'),service=new AnalyticsService(root,entry,()=>[],()=>[],()=>{});const base:AnalyticsReport=service.report(range);
  writeFileSync(join(root,'usage-worker.cjs'),`
    const {parentPort}=require('node:worker_threads'),fs=require('node:fs');
    const history=${JSON.stringify(history)};
    parentPort.on('message',({query,sequence})=>{
      fs.appendFileSync(history,'start '+query.from+'\\n');
      setTimeout(()=>{
        fs.appendFileSync(history,'end '+query.from+'\\n');
        const report=${JSON.stringify(base)};
        report.total.input=query.from;
        parentPort.postMessage({sequence,ok:true,report});
      },100);
    });`);
  const first=service.reportInWorker({...range,from:1});assert.equal(service.reportInWorker({...range,from:1}),first);
  const superseded=service.reportInWorker({...range,from:2}).catch(error=>error);const newest=service.reportInWorker({...range,from:3});assert.equal(service.reportInWorker({...range,from:3}),newest);
  assert.match((await superseded).message,/최근/);assert.equal((await first).total.input,1);assert.equal((await newest).total.input,3);assert.deepEqual(readFileSync(history,'utf8').trim().split('\n'),['start 1','end 1','start 3','end 3']);
  await service.reportInWorker({...range,from:3});assert.equal(readFileSync(history,'utf8').trim().split('\n').length,4);let ledger=new UsageLedger(root);ledger.event(event(ledger.origin));ledger.close();await service.reportInWorker({...range,from:3});assert.equal(readFileSync(history,'utf8').trim().split('\n').length,6);
  const active=service.reportInWorker({...range,from:4}).catch(error=>error),pending=service.reportInWorker({...range,from:5}).catch(error=>error);await service.close();assert.ok((await active) instanceof Error);assert.ok((await pending) instanceof Error);assert.equal((service as unknown as {reportWorker:unknown}).reportWorker,null);assert.equal((service as unknown as {reportActive:unknown}).reportActive,null);
});

test('report bursts reuse a thread, reopen the ledger and recover queued requests after a failed read',async t=>{
  const root=temporary(t),entry=join(process.cwd(),'dist-electron/launcher.cjs');
  const service=new AnalyticsService(root,entry,()=>[],()=>[],()=>{});
  const state=service as unknown as {reportWorker:Worker|null;reportIdle?:NodeJS.Timeout};
  const ledger=new UsageLedger(root);
  t.mock.timers.enable({apis:['setTimeout']});
  try{
    assert.equal((await service.reportInWorker(range)).total.events,0);
    const thread=state.reportWorker;
    assert.ok(thread);
    ledger.event(event(ledger.origin));
    assert.equal((await service.reportInWorker(range)).total.events,1);
    assert.equal(state.reportWorker,thread);
    const failed=service.reportInWorker({...range,priceVersion:'missing'});
    const next=service.reportInWorker({...range,provider:'claude'});
    await assert.rejects(failed,/가격 버전/);
    assert.equal((await next).total.events,1);
    assert.equal(thread.threadId,-1);
    const recovered=state.reportWorker;
    assert.ok(recovered&&recovered!==thread);
    const exited=new Promise<void>(resolve=>recovered.once('exit',()=>resolve()));
    t.mock.timers.tick(20000);
    await exited;
    assert.equal(state.reportWorker,null);
    assert.equal(state.reportIdle,undefined);
  }finally{ledger.close();await service.close();t.mock.timers.reset();}
});

test('v2 attribution correction requires corroboration and preserves prior rows while repairing their time index',t=>{
  const directory=temporary(t),owner=account(directory),native=randomUUID(),guessed=randomUUID();
  let ledger=new UsageLedger(directory);
  const work={id:randomUUID(),provider:'claude' as const,nativeId:native,cwd:directory,startedAt:1};
  const genuine=ledger.start(work,owner,0),other=ledger.start({...work,id:randomUUID(),nativeId:guessed},owner,0);
  const values=[genuine,other].map(execution=>ledger.resolve(event(ledger.origin,{nativeId:execution.nativeId!})));
  for(const value of values)ledger.event(value);
  storeAsLegacy(ledger.db,4);ledger.db.exec("ALTER TABLE executions DROP COLUMN verified; ALTER TABLE works DROP COLUMN verified; PRAGMA user_version=2;");
  ledger.db.prepare('UPDATE events SET at=100 WHERE id=?').run(values[1].id);ledger.close();
  ledger=new UsageLedger(directory);
  ledger.backfillWorks([work],true);
  assert.equal(ledger.correctUnverified(1),true);ledger.close();
  ledger=new UsageLedger(directory);
  while(ledger.correctUnverified(1)){}
  const verified=ledger.events(range).find(row=>row.id===values[0].id)!;
  assert.equal(verified.executionId,genuine.id);
  assert.equal(ledger.workFor('claude',guessed),undefined);
  const repaired=ledger.events({from:100,to:101})[0];
  assert.equal(repaired.at,100);assert.equal(repaired.attribution,'unknown');
  assert.equal(kept(ledger,'v3-events').find(row=>row.id===values[1].id)?.data,JSON.stringify(values[1]));
  assert.deepEqual(kept(ledger,'v3-event-time').map(row=>[row.id,row.data]),[[values[1].id,'100']]);
  assert.equal(ledger.metadata('work-backfill-v3-complete'),'true');
  ledger.close();
});

test('unchanged trailing JSON waits for more bytes without re-reading or claiming complete coverage',t=>{
  const directory=temporary(t),a=account(directory),folder=join(a.directory,'projects','p');
  mkdirSync(folder,{recursive:true});
  const path=join(folder,'tail.jsonl');
  const line=JSON.stringify({type:'assistant',sessionId:randomUUID(),timestamp:iso(1200),cwd:'/p',message:{id:'tail',usage:{input_tokens:1,output_tokens:1}}});
  writeFileSync(path,line);
  const first=collectUsage(directory,[source(a)]);assert.equal(first.bytes,line.length);assert.equal(first.partial,true);
  const unchanged=collectUsage(directory,[source(a)]);assert.equal(unchanged.bytes,0);assert.equal(unchanged.pending,false);assert.equal(unchanged.partial,true);
  appendFileSync(path,'\n');
  const completed=collectUsage(directory,[source(a)]);assert.equal(completed.partial,false);assert.equal(completed.bytes,line.length+1);
});

function comparisonFixture(t:TestContext) {
  const root=temporary(t,async()=>{try{await service.close();}finally{ledger.close();}});
  const service=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{});
  const ledger=new UsageLedger(root);
  return {service,ledger};
}

test('comparison reuses one local day across UTC midnight or one group and recomputes across local midnight',async t=>{
  const {service,ledger}=comparisonFixture(t);
  // The clocks move forward on the first of these two days.
  const q={from:Date.parse('2026-03-08T00:00:00-05:00'),to:Date.parse('2026-03-10T00:00:00-04:00'),calendarZone:'America/New_York'};
  const models={...q,comparison:{group:'models' as const}};
  const zero=event(ledger.origin,{at:Date.parse('2026-03-08T06:59Z'),input:0,output:0,accountId:randomUUID(),attribution:'confirmed'});
  const unknown=event(ledger.origin,{at:Date.parse('2026-03-08T07:01Z'),model:null,provider:'codex',cacheWriteUnknown:7});
  ledger.event(zero);ledger.event(unknown);
  ledger.event(event(ledger.origin,{at:unknown.at+1,model:'claude-haiku-5-5',cacheRead:4,cacheWrite:2,cacheWrite5m:3,cacheWrite1h:1}));
  const base=await service.reportInWorker(q);
  const first=await service.reportInWorker(models);
  assert.equal(first.total,base.total);
  assert.deepEqual(first,service.report(models));
  assert.equal(first.total.unknownCostEvents,1);
  assert.equal(first.unknownAttributionEvents,2);

  ledger.event(event(ledger.origin,{at:Date.parse('2026-03-09T03:59Z')}));
  const evening=await service.reportInWorker(q);
  assert.deepEqual(evening.days.map(day=>[day.key,day.events]),[['2026-03-08',4]]);
  assert.deepEqual(await service.reportInWorker(models),service.report(models));
  ledger.event(event(ledger.origin,{at:Date.parse('2026-03-09T04:00Z')}));
  const updated=await service.reportInWorker(q);
  assert.deepEqual(updated.days.map(day=>[day.key,day.events]),[['2026-03-08',4],['2026-03-09',1]]);
  const split=await service.reportInWorker(models);
  assert.notEqual(split.total,updated.total);
  assert.deepEqual(split,service.report(models));
  const devices={...q,comparison:{group:'devices' as const}};
  const single=await service.reportInWorker(devices);
  assert.equal(single.total,updated.total);
  assert.deepEqual(single,service.report(devices));
});

test('multi-day comparisons combine cached selections only within the same ledger snapshot and filters',async t=>{
  const {service,ledger}=comparisonFixture(t);
  const compare=(keys?:string[])=>({from:0,to:2*range.to,comparison:{group:'projects' as const,keys}});
  const [a,b,c,d]=['a','b','c','d'].map(key=>usageKey(key));
  for(const [i,projectId] of [a,b,c,d].entries()){
    for(const at of [1500,range.to])ledger.event(event(ledger.origin,{at,projectId,output:40-i}));
  }
  const first=await service.reportInWorker(compare());
  assert.deepEqual(first.comparison!.series.map(row=>row.total.key),[a,b,c]);
  const fourth=await service.reportInWorker(compare([d]));
  const pair=await service.reportInWorker(compare([d,a]));
  assert.deepEqual(pair,service.report(compare([d,a])));
  assert.equal(pair.comparison!.series[0],fourth.comparison!.series[0]);
  assert.equal(pair.comparison!.series[1],first.comparison!.series[0]);
  assert.deepEqual((await service.reportInWorker(compare([]))).comparison!.series,[]);
  const missing=compare([a,usageKey('absent'),d]);
  assert.deepEqual(await service.reportInWorker(missing),service.report(missing));
  const filtered={...compare([d,a]),projectId:a};
  assert.deepEqual(await service.reportInWorker(filtered),service.report(filtered));
  ledger.event(event(ledger.origin,{projectId:d}));
  assert.deepEqual(await service.reportInWorker(compare([d,a])),service.report(compare([d,a])));
});

test('metric changes reuse complete grouped totals and verify the requested daily series',async t=>{
  const {service,ledger}=comparisonFixture(t);
  const cost={from:0,to:2*range.to,rolling:true,rankBy:'cost' as const,comparison:{group:'projects' as const}};
  const tokens={...cost,rankBy:'tokens' as const};
  const unknown=usageKey('unknown');
  ledger.event(event(ledger.origin,{at:range.to,projectId:unknown,model:null,cacheWriteUnknown:1000}));
  ledger.event(event(ledger.origin));
  const first=await service.reportInWorker(cost),second=await service.reportInWorker(tokens);
  assert.equal(second.total,first.total);
  assert.equal(second.partial,true);
  assert.equal(second.total.unknownCostEvents,1);
  assert.equal(second.projects[0].key,unknown);
  assert.deepEqual(second,service.report(tokens));
  assert.deepEqual(first,service.report(cost));
  const earlier={...tokens,to:range.to};
  assert.deepEqual(await service.reportInWorker(earlier),service.report(earlier));
  service.updatePrices([{provider:'claude',model:'claude-opus-4-6',input:0,output:0,cacheRead:0,cacheWrite5m:0,cacheWrite1h:0}],0);
  const repriced=await service.reportInWorker(tokens);
  assert.equal(repriced.total.costUsd,0);
  assert.deepEqual(repriced,service.report(tokens));
  assert.deepEqual(await service.reportInWorker({...tokens,priceVersion:first.priceVersion}),second);
  for(let i=0;i<2;i++)ledger.event(event(ledger.origin,{projectId:usageKey('more'+i),output:20+i}));
  const updated=await service.reportInWorker(cost),expanded=await service.reportInWorker(tokens);
  assert.notEqual(expanded.total,updated.total);
  assert.deepEqual(expanded,service.report(tokens));
  assert.equal(expanded.comparison!.series[0].total.key,unknown);
});

test('metric changes preserve ledger order for ties and rank rows outside a prior top 500',async t=>{
  const {service,ledger}=comparisonFixture(t);
  const cost={...range,rankBy:'cost' as const,comparison:{group:'projects' as const}};
  const tokens={...cost,rankBy:'tokens' as const};
  ledger.event(event(ledger.origin,{at:1,projectId:'f'.repeat(64)}));
  ledger.event(event(ledger.origin,{at:2,projectId:'a'.repeat(64)}));
  const first=await service.reportInWorker(tokens),tied=await service.reportInWorker(cost);
  assert.notEqual(tied.total,first.total);
  assert.deepEqual(tied,service.report(cost));
  ledger.transaction(()=>{
    for(let i=0;i<498;i++)ledger.event(event(ledger.origin,{projectId:usageKey('group'+i)}));
    ledger.event(event(ledger.origin,{projectId:usageKey('outside'),input:5000,model:null}));
  });
  const limited=await service.reportInWorker(cost),all=await service.reportInWorker(tokens);
  assert.equal(limited.projects.length,500);
  assert.equal(all.projects[0].key,usageKey('outside'));
  assert.deepEqual(all,service.report(tokens));
});

test('ranking uses the full group set and model comparison accepts canonical 200-character identities',t=>{
  const directory=temporary(t),service=new AnalyticsService(directory,'',()=>[],()=>[],()=>{}),ledger=new UsageLedger(directory);
  const model='m'.repeat(200);
  ledger.transaction(()=>{
    for(let i=0;i<500;i++)ledger.event(event(ledger.origin,{projectId:usageKey('project'+i)}));
    for(const provider of ['claude','codex'] as const)ledger.event(event(ledger.origin,{provider,model,input:1000000,projectId:usageKey('largest')}));
  });ledger.close();
  const report=service.report({...range,rankBy:'tokens',comparison:{group:'models',keys:['claude:'+model,'codex:'+model]}});
  assert.equal(report.projects[0].key,usageKey('largest'));assert.equal(report.comparison!.series.length,2);
  assert.equal(service.report({...range,provider:'codex',model}).total.events,1);
  assert.match(service.csv({...range,provider:'claude',model}),new RegExp(model));
});

test('a 366-local-day DST range splits exactly at the legacy peer limit',async t=>{
  const from=Date.parse('2023-11-05T00:00:00-04:00'),to=Date.parse('2024-11-05T00:00:00-05:00');
  const directory=temporary(t),service=new AnalyticsService(directory,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{}),id=randomUUID(),origin=randomUUID();
  const ranges:number[][]=[],q={from,to,calendarZone:'America/New_York',allDevices:true};
  service.attachDevices({targets:()=>[{id,name:'Legacy',online:true}],fetch:async(_id,input)=>{
    if(input.version===3)throw Object.assign(new Error('legacy'),{status:400});
    ranges.push([input.from,input.to]);
    return {version:2,revision:1,restart:false,deviceId:id,origin,name:'Legacy',collectedAt:2000,partial:false,events:[],next:null};
  }});
  try{
    await service.collectRemote(q,true);assert.equal(service.report(q).remote[0].status,'partial');
    await service.collectRemote(q,true);assert.equal(service.report(q).remote[0].status,'ready');
    assert.deepEqual(ranges,[[from,from+366*86400000],[from+366*86400000,to]]);
    assert.throws(()=>service.report({...q,to:to+86400000}),/366/);
  }finally{await service.close();}
});

test('a transient work history warning stays out of cached usage reports',async t=>{
  const home=temporary(t),root=join(home,'.swapdesk');
  const controller=new Controller(home,root,{openFolder:async()=>{},pickDirectory:async()=>null,setLaunchAtLogin(){},copyText:async()=>{},readText:async()=>''},()=>{});
  t.mock.method(controller.analytics,'collect',async()=>{});
  try{
    const read=()=>controller.invoke({type:'analytics.get',query:range}) as Promise<AnalyticsReport>;
    const first=await read();
    assert.equal(first.partial,false);
    const history=t.mock.getter(controller.sessions,'workHistoryError',()=>'history unavailable' as string|undefined);
    for(const type of ['analytics.get','analytics.collect']){
      const warned=await controller.invoke({type,query:range}) as AnalyticsReport;
      assert.equal(warned.error,'history unavailable');
      assert.equal(warned.partial,true);
    }
    history.mock.mockImplementation(()=>undefined);
    const recovered=await read();
    assert.equal(recovered.error,undefined);
    assert.equal(recovered.partial,false);
    assert.equal(first.error,undefined);
  }finally{await controller.shutdown();}
});

test('unchanged peer replies in a different order refresh clocks without reaggregating events',async t=>{
  const root=temporary(t),service=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{});
  const peers=['A','B'].map(name=>({id:randomUUID(),name,online:true,row:event(randomUUID())}));
  const query={...range,allDevices:true,rolling:true};
  let reverse=false;
  service.attachDevices({targets:()=>peers,fetch:async(id,request)=>{
    const peer=peers.find(p=>p.id===id)!;
    if(reverse&&peer===peers[0])await new Promise<void>(resolve=>setImmediate(resolve));
    const unchanged=request.version===3&&!!request.completed;
    return {version:3,deviceId:id,name:peer.name,origin:peer.row.origin,collectedAt:reverse?2001:2000,
      revision:1,restart:false,unchanged,partial:false,next:null,events:unchanged?[]:[peer.row]};
  }});
  try{
    await service.collectRemote(query,true);
    const first=await service.reportInWorker(query);
    assert.equal(first.total.events,2);
    reverse=true;
    await service.collectRemote(query,true);
    const next=await service.reportInWorker(query);
    assert.equal(next.total,first.total);
    assert.deepEqual(next.remote.map(row=>[row.name,row.collectedAt]),[['A',2001],['B',2001]]);
    assert.deepEqual(next,service.report(query));
    peers.length=0;
    const revoked=await service.reportInWorker(query);
    assert.equal(revoked.total.events,0);
    assert.deepEqual(revoked.remote.map(row=>row.name),['B','A']);
  }finally{await service.close();}
});

test('unchanged peer pages refresh cached clocks without reusing totals after grant or data changes',async t=>{
  const root=temporary(t),id=randomUUID(),origin=randomUUID(),row=event(origin);
  const service=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{});
  const query={...range,allDevices:true,rolling:true,comparison:{group:'projects' as const}};
  let authorization='first',collectedAt=2000,revision=1;
  service.attachDevices({targets:()=>[{id,name:'Peer',online:true,authorization}],fetch:async(_,request)=>{
    const unchanged=request.version===3&&request.completed&&request.revision===revision;
    return {version:3,deviceId:id,name:'Peer',origin,collectedAt,revision,restart:false,unchanged:!!unchanged,partial:false,
      next:null,events:unchanged?[]:[{...row,input:revision*100}]};
  }});
  try{
    await service.collectRemote(query,true);
    const first=await service.reportInWorker(query);
    assert.equal(first.total.input,100);
    collectedAt++;
    await service.collectRemote(query,true);
    const latest=await service.reportInWorker(query);
    assert.equal(latest.total,first.total);
    assert.equal(first.remote[0].collectedAt,2000);
    assert.deepEqual(latest.remote,service.report(query).remote);
    const subset=await service.reportInWorker({...query,comparison:{group:'projects',keys:[row.projectId]}});
    assert.equal(subset.total,first.total);
    assert.equal(subset.remote[0].collectedAt,collectedAt);
    revision++;
    await service.collectRemote(query,true);
    assert.equal((await service.reportInWorker(query)).total.input,200);
    const pending=service.reportInWorker({...query,provider:'claude'});
    authorization='second';
    await assert.rejects(pending,/권한/);
    const hidden=await service.reportInWorker(query);
    assert.equal(hidden.total.events,0);
    assert.equal(hidden.remote[0].fetchedAt,null);
    assert.equal(hidden.remote[0].collectedAt,null);
    let notify!:()=>void,release!:()=>void;
    const started=new Promise<void>(resolve=>{notify=resolve;}),held=new Promise<void>(resolve=>{release=resolve;});
    service.attachDevices({targets:()=>[{id,name:'Peer',online:true,authorization}],fetch:async()=>{
      notify();
      await held;
      return {version:3,deviceId:id,name:'Peer',origin,collectedAt,revision:3,restart:false,unchanged:false,
        partial:false,next:null,events:[{...row,input:300}]};
    }});
    const late=service.collectRemote(query,true);
    assert.ok(await Promise.race([started.then(()=>true),late.then(()=>false)]),'remote fetch did not start');
    authorization='third';
    release();
    await late;
    assert.equal((await service.reportInWorker(query)).total.events,0);
    authorization='first';
    assert.equal((await service.reportInWorker(query)).total.input,200);
  }finally{await service.close();}
});

test('rolling report cache reuses quiet ranges and expires as an event leaves the window',async t=>{
  const directory=temporary(t),ledger=new UsageLedger(directory);
  ledger.event(event(ledger.origin,{at:1500}));ledger.close();
  const service=new AnalyticsService(directory,join(directory,'entry'),()=>[],()=>[],()=>{});
  try{
    const first=await service.reportInWorker({from:1000,to:2000,rolling:true});
    const quiet=await service.reportInWorker({from:1200,to:2200,rolling:true});
    assert.equal(quiet,first);assert.equal(quiet.total.events,1);
    const expired=await service.reportInWorker({from:1501,to:2501,rolling:true});
    assert.equal(expired.total.events,0);
  }finally{await service.close();}
});

test('local and shared reports stay pending across a restart until the last work page restores attribution',async t=>{
  const home=temporary(t),root=join(home,'.swapdesk');
  const owner=account(home,{slug:'default',owned:false,directory:join(home,'.claude')});
  const sessions=Array.from({length:257},(_,i)=>({
    id:`00000000-0000-4000-8000-${String(i).padStart(12,'0')}`,kind:'work' as const,accountId:owner.id,provider:owner.provider,
    name:'Fixture',nativeId:randomUUID(),cwd:'/owned/project',transcript:null,state:'stopped' as const,startedAt:100,
  }));
  const last=sessions.at(-1)!,folder=join(owner.directory,'projects','p');
  mkdirSync(folder,{recursive:true});
  write(join(folder,last.nativeId+'.jsonl'),[claude(last.nativeId)]);
  const open=()=>new Controller(home,root,{openFolder:async()=>{},pickDirectory:async()=>null,setLaunchAtLogin(){},copyText:async()=>{},readText:async()=>''},()=>{});
  let app=open();
  try {
    app.store.commit({accounts:[owner],sessions});
    const ledger=new UsageLedger(root);
    try {
      const execution=ledger.start(last,owner,0);
      ledger.end(execution.id,'stopped',3000);
      ledger.db.exec('UPDATE executions SET verified=0; UPDATE works SET verified=0');
    } finally {ledger.close();}
    for(const pending of [true,false]){
      const report=await app.invoke({type:'analytics.collect',query:range}) as AnalyticsReport;
      assert.equal(report.total.events,1);
      assert.equal(report.unknownAttributionEvents,pending?1:0);
      assert.equal(report.loss,false);
      assert.equal(report.pending,pending);
      assert.equal(report.partial,pending);
      const page=app.analytics.page({...range,version:3,cursor:null},randomUUID(),'Peer');
      assert.equal(page.partial,pending);
      assert.equal(page.events[0].accountId,pending?null:owner.id);
      if(pending){await app.shutdown();app=open();}
    }
  } finally {await app.shutdown();}
});

test('a 256-work backfill uses one bulk works insert and one execution update',t=>{
  const directory=temporary(t),ledger=new UsageLedger(directory);
  const prototype=Object.getPrototypeOf(ledger.db.prepare('SELECT 1')),writes:string[]=[];
  for(const method of ['run','all'] as const){
    const original=prototype[method];
    t.mock.method(prototype,method,function(this:{sourceSQL:string},...args:unknown[]){
      if(/^(INSERT INTO works|UPDATE executions SET verified)/.test(this.sourceSQL))writes.push(this.sourceSQL);
      return original.apply(this,args);
    });
  }
  const works=Array.from({length:256},()=>({id:randomUUID(),provider:'codex' as const,nativeId:randomUUID(),cwd:'/p'}));
  ledger.backfillWorks(works,true);
  assert.equal(ledger.db.prepare('SELECT count(*) AS n FROM works').get()?.n,256);
  assert.equal(writes.length,2);ledger.close();
});

test('CSV records the actual half-open time range and price version even for an empty result',t=>{
  const root=temporary(t),service=new AnalyticsService(root,'',()=>[],()=>[],()=>{});
  const csv=service.csv({from:1001,to:2002});
  assert.match(csv,/query_from_utc/);assert.match(csv,/query_to_utc_exclusive/);
  assert.match(csv,/"range","1970-01-01T00:00:01.001Z","1970-01-01T00:00:02.002Z"/);
  assert.match(csv,/standard-usd-/);
});

test('collection remains pending until a second attribution page commits',t=>{
  const directory=temporary(t),owner=account(directory),native=randomUUID(),ledger=new UsageLedger(directory);
  ledger.transaction(()=>{for(let i=0;i<2010;i++)ledger.event(event(ledger.origin,{nativeId:native}));});
  ledger.start({id:randomUUID(),provider:'claude',nativeId:native,cwd:'/p',startedAt:1},owner,0);ledger.close();
  const service=new AnalyticsService(directory,'',()=>[],()=>[],()=>{}),page={version:3 as const,...range,cursor:null};
  const first=collectUsage(directory,[]);assert.equal(first.pending,true);assert.equal(first.partial,true);
  assert.equal(service.report({...range,accountId:owner.id}).total.events,2000);assert.equal(service.page(page,randomUUID(),'P').partial,true);
  assert.equal(collectUsage(directory,[]).pending,false);assert.equal(service.report({...range,accountId:owner.id}).total.events,2010);
  assert.equal(service.page(page,randomUUID(),'P').partial,false);
});

test('streamed requests crossing UTC midnight have a single earliest day in both input orders',t=>{
  for(const reverse of [false,true]){
    const directory=temporary(t),owner=account(directory),folder=join(owner.directory,'projects','p'),native=randomUUID();
    mkdirSync(folder,{recursive:true});
    const rows=[{at:86400000-1,output:2},{at:86400000+1,output:5}].map(({at,output})=>({type:'assistant',sessionId:native,timestamp:iso(at),cwd:'/p',message:{id:'same',model:'claude-opus-4-6',usage:{input_tokens:1,output_tokens:output}}}));
    write(join(folder,'stream.jsonl'),reverse?rows.reverse():rows);collectUsage(directory,[source(owner)]);
    const service=new AnalyticsService(directory,'',()=>[],()=>[],()=>{}),earlier=service.report(range),later=service.report({from:86400000,to:2*86400000});
    assert.equal(earlier.total.events,1);assert.equal(earlier.total.output,5);assert.equal(earlier.days[0].key,'1970-01-01');assert.equal(later.total.events,0);
    assert.match(service.csv(range),/1970-01-01T23:59:59.999Z/);assert.equal(service.page({version:3,...range,cursor:null},randomUUID(),'P').events[0].at,86400000-1);
  }
});

test('rolling project comparisons follow equal-time quota appends, account switches and UTC day boundaries',async t=>{
  const {service,ledger}=comparisonFixture(t);
  const day=range.to,owner=randomUUID(),other=randomUUID(),a=usageKey('a'),b=usageKey('b');
  for(const accountId of [owner,other])for(const projectId of [a,b])for(const at of [day,2*day,3*day]){
    ledger.event(event(ledger.origin,{at,accountId,projectId,attribution:'confirmed'}));
  }
  const append=(at:number,accountId=owner)=>ledger.writeSamples([{id:randomUUID(),value:{
    at,accountId,accountName:'test',provider:'claude',status:'unknown',windows:[],
  }}]);
  const check=async(accountId:string,keys:string[],from=day,to=3*day)=>{
    const query={from,to,rolling:true,accountId,comparison:{group:'projects' as const,keys}};
    const report=await service.reportInWorker(query);
    assert.deepEqual(report,service.report(query));
    return report.quotaSamples.length;
  };
  append(day);
  await check(owner,[a]);
  await check(owner,[b]);
  assert.equal(await check(owner,[b,a]),1);
  append(day);
  assert.equal(await check(owner,[b,a]),2);
  append(day,other);
  assert.equal(await check(other,[b,a]),1);
  append(3*day);
  assert.equal(await check(owner,[b,a]),2);
  assert.equal(await check(owner,[b,a],day+1,3*day+1),1);
  assert.equal(await check(other,[b,a],day+1,3*day+1),0);
});

test('AnalyticsService bounds shutdown on hung quota worker, caps quotaQueue, and caches reportKey until ledger changes',async t=>{
  const root=temporary(t),owner=account(root);
  const ledger=new UsageLedger(root);
  ledger.event(event(ledger.origin,{at:1500,output:42}));
  ledger.close();

  // 1) reportKey caches DB reads on unchanged ledger and invalidates immediately when another connection writes.
  const service=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{});
  try {
    // Seed initial price-book metadata and warm the reportKey cache.
    const first=await service.reportInWorker(range);
    assert.equal(first.total.events,1);
    const warmed=await service.reportInWorker(range);
    assert.equal(warmed.total.events,1);
    const snapshotRead=t.mock.method(UsageLedger.prototype,'readHistorySnapshot');
    const cached1=await service.reportInWorker(range);
    const cached2=await service.reportInWorker({...range,rankBy:'tokens'});
    assert.equal(cached1.total.events,1);
    assert.equal(cached2.total.events,1);
    assert.equal(snapshotRead.mock.callCount(),0,'unchanged polls must hit reportKey cache without reopening UsageLedger');
    // Another connection commits a new event: PRAGMA data_version invalidates the cached reportKey.
    const writer=new UsageLedger(root);
    try { writer.event(event(writer.origin,{at:1600,output:7})); } finally { writer.close(); }
    const afterWrite=await service.reportInWorker(range);
    assert.equal(afterWrite.total.events,2);
    assert.ok(snapshotRead.mock.callCount()>=1);
    snapshotRead.mock.restore();

    // 2) quotaQueue is capped at 1,000 entries and sets quotaError on overflow.
    let releaseFlight!:()=>void;
    (service as unknown as {quotaFlight:Promise<void>}).quotaFlight=new Promise<void>(resolve=>{releaseFlight=resolve;});
    for(let i=0;i<1050;i++) service.sample(owner,'unknown');
    assert.equal((service as unknown as {quotaQueue:unknown[]}).quotaQueue.length,1000);
    assert.ok((service as unknown as {quotaError?:string}).quotaError);
    (service as unknown as {quotaQueue:unknown[]}).quotaQueue.length=0;
    releaseFlight();
    await (service as unknown as {quotaFlight?:Promise<void>}).quotaFlight;

    // 3) Bounded close() terminates a hung quotaWorker within closeTimeoutMs.
    (service as unknown as {closeTimeoutMs:number}).closeTimeoutMs=200;
    const originalPost=Worker.prototype.postMessage;
    const hangQuota=t.mock.method(Worker.prototype,'postMessage',function(this:Worker,message:unknown,...rest:unknown[]){
      if(message&&typeof message==='object'&&'batch' in message)return;
      return originalPost.apply(this,[message,...rest as []]);
    });
    try {
      service.sample(owner,'unknown');
      const start=performance.now();
      await service.close();
      assert.ok(performance.now()-start<1500,'AnalyticsService.close() must honor bounded shutdown timeout');
      assert.equal((service as unknown as {quotaWorker?:unknown}).quotaWorker,undefined);
    } finally { hangQuota.mock.restore(); }
  } finally { await service.close(); }
});

test('saveUsageCsv preserves the original failure even if temporary file cleanup fails',async t=>{
  const directory=temporary(t),target=join(directory,'usage.csv');
  t.after(()=>{try{chmodSync(directory,0o700);}catch{}});
  await assert.rejects(
    saveUsageCsv(target,'a,b\n',()=>{
      chmodSync(directory,0o500);
      throw new Error('original-verify-failure');
    }),
    /original-verify-failure/,
  );
  chmodSync(directory,0o700);
  await saveUsageCsv(target,'ok,1\n',()=>{});
  assert.equal(readFileSync(target,'utf8'),'ok,1\n');
});
