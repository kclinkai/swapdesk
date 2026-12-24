import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { hash, randomUUID } from 'node:crypto';
import fs, { appendFileSync, chmodSync, copyFileSync, lstatSync, readFileSync, mkdirSync, rmSync, writeFileSync, renameSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Worker } from 'node:worker_threads';
import { account, temporary } from './helpers';
import { AnalyticsService, isValidatedAnalyticsReport, markValidatedAnalyticsQuery } from '../electron/analytics-service';
import { ledgerBusy as remoteLedgerBusy } from '../electron/analytics-remote-ledger';
import { readPage } from '../electron/analytics-page';
import { StateFileWriter } from '../electron/state-file';
import { UsageLedger, ledgerBusy, usageKey } from '../electron/usage-ledger';
import { processBirth } from '../electron/external-sessions';
import { collectUsage } from '../electron/usage-collector';
import { directoryIdentity } from '../electron/file-publication';
import { WorkHistory } from '../electron/work-history';
import { canFilterUsage, usageAmount, usageExactAmount } from '../src/UsageCharts';
import type { ManagedSession, Provider } from '../shared/types';
import { responseTokenLimit, type UsageEvent } from '../shared/analytics';

const iso=(at:number)=>new Date(at).toISOString();
const query={from:0,to:86400000};
const jsonl=(rows:unknown[])=>rows.map(row=>JSON.stringify(row)).join('\n')+'\n';
const model='claude-haiku-5-5';
const claude=(sessionId:string,id:string,overrides={},at=1500)=>({
  type:'assistant',sessionId,timestamp:iso(at),cwd:'/transcript/project',
  message:{model,id,usage:{input_tokens:10,output_tokens:1,...overrides}},
});
const meta=(id:string,parent?:string)=>({
  type:'session_meta',timestamp:iso(1000),payload:{id,cwd:'/p',...(parent?{parent_thread_id:parent,subagent_history_start_ordinal:1}:{})},
});
const context={type:'turn_context',payload:{model:'gpt-6.1-sol'}};
const count=(at:number,input:number,last=100,cache=0)=>({
  type:'event_msg',timestamp:iso(at),payload:{type:'token_count',info:{
    total_token_usage:{input_tokens:input,output_tokens:input/10},
    last_token_usage:{input_tokens:last,output_tokens:last/10,cached_input_tokens:cache},
  }},
});
function setup(t:TestContext,provider:Provider='claude') {
  // A collection started while a report is returning can still open the ledger during teardown.
  const root=temporary(t,async()=>{try{await service.close();}finally{ledger.close();}});
  const owner=account(root,{provider}),native=randomUUID();
  const folder=join(owner.directory,provider==='claude'?'projects':'sessions');mkdirSync(folder);
  const source={id:owner.id,name:owner.name,provider,root:directoryIdentity(owner.directory)};
  const path=join(folder,native+'.jsonl');
  const ledger=new UsageLedger(root),sessions:ManagedSession[]=[];
  const service=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[source],()=>sessions,()=>{});
  const work={id:randomUUID(),provider,cwd:'/execution/project',startedAt:1000,nativeId:native};
  const write=(rows:unknown[],file=path)=>writeFileSync(file,jsonl(rows));
  return {root,owner,native,path,work,folder,ledger,service,sessions,write,collect:()=>collectUsage(root,[source]),events:()=>ledger.events(query)};
}

test('a longer same-inode rewrite preserves the inserted request and removes obsolete scan state on deletion',t=>{
  const p=setup(t),folder=join(p.folder,'nested');mkdirSync(folder);
  const file=join(folder,'usage.jsonl'),row=(id:string)=>claude(p.native,id);
  const filler={type:'user',body:'private'.repeat(12000)};
  p.write([filler,row('a'),filler],file);p.collect();
  p.write([filler,row('b'),filler,row('c')],file);
  assert.equal(p.collect().partial,false);
  assert.deepEqual(p.events().map(v=>v.requestId).sort(),['a','b','c']);
  assert.equal(p.collect().bytes,0);
  rmSync(folder,{recursive:true});p.collect();
  for(const table of ['scan_files','scan_proofs','sources'])assert.equal(p.ledger.db.prepare('SELECT count(*) n FROM '+table).get()!.n,0);
  assert.equal(p.ledger.db.prepare('SELECT count(*) n FROM scan_directories').get()!.n,1);
  assert.equal(p.events().length,3);
});

test('a single append commits its cursor directly and preserves contiguous proofs across dense pages',t=>{
  const p=setup(t);
  p.ledger.start(p.work,p.owner,0);
  writeFileSync(join(p.folder,'idle.jsonl'),'');
  let text=jsonl([claude(p.native,'first'),{type:'user',body:'x'.repeat(70000)}]);
  writeFileSync(p.path,text);
  assert.equal(p.collect().partial,false);
  const exec=DatabaseSync.prototype.exec;let writes=0;
  t.mock.method(DatabaseSync.prototype,'exec',function(this:DatabaseSync,sql:string){
    if(sql==='BEGIN IMMEDIATE')writes++;
    return exec.call(this,sql);
  });
  let total=1;
  for(const count of [1,1025,1]){
    const append=jsonl(Array.from({length:count},(_,i)=>claude(p.native,'추가-'+(total+i))));
    appendFileSync(p.path,append);text+=append;total+=count;writes=0;
    const result=p.collect(),bytes=Buffer.from(text);
    assert.equal(result.partial,false);assert.equal(result.bytes,bytes.length);assert.equal(result.processed,1);
    assert.ok(writes<=Math.ceil(count/1024)+1,`append used ${writes} write transactions`);
    assert.equal(p.events().length,total);
    const proofs=p.ledger.db.prepare('SELECT start,stop,digest FROM scan_proofs ORDER BY start').all();
    let offset=0;
    for(const proof of proofs){
      assert.equal(proof.start,offset);
      const stop=Number(proof.stop);
      assert.ok(stop>offset&&stop-offset<=64*1024);
      assert.equal(hash('sha256',bytes.subarray(offset,stop)),proof.digest);
      offset=stop;
    }
    assert.equal(offset,bytes.length);
  }
  assert.equal(p.collect().bytes,0);
});

test('simultaneous appends preserve each file’s SHA-256 proofs across block boundaries',t=>{
  const p=setup(t),block=64*1024;
  const files=[block-1,block,block+1,block*2-1].map(size=>{
    const name=size+'.jsonl',path=join(p.folder,name),event=claude(p.native,'before-'+size);
    const body=(text:string)=>jsonl([event,{type:'user',body:text}]);
    const text=body('x'.repeat(size-Buffer.byteLength(body(''))));
    writeFileSync(path,text);
    return {name,path,text};
  });
  assert.equal(p.collect().partial,false);
  const proofs=p.ledger.db.prepare('SELECT digest FROM scan_files JOIN scan_proofs USING(id) WHERE path=? ORDER BY start');
  for(const pass of [1,2]){
    for(const file of files){
      const suffix=jsonl([claude(p.native,`추가-${pass}-${file.name}`)]);
      appendFileSync(file.path,suffix);file.text+=suffix;
    }
    assert.equal(p.collect().partial,false);
    assert.equal(p.events().length,files.length*(pass+1));
    for(const file of files){
      const data=Buffer.from(file.text),expected=[];
      for(let start=0;start<data.length;start+=block)expected.push(hash('sha256',data.subarray(start,start+block)));
      assert.deepEqual(proofs.all(join('projects',file.name)).map(row=>row.digest),expected);
    }
  }
  assert.equal(p.collect().bytes,0);
});

test('an interrupted append restores its pending row and retries independently of inventory rotation',t=>{
  const p=setup(t);
  p.write([claude(p.native,'first')]);assert.equal(p.collect().partial,false);
  const cursor=()=>p.ledger.db.prepare('SELECT data FROM sources').get()!.data;
  const before=cursor(),proof=p.ledger.db.prepare('SELECT * FROM scan_proofs').all();
  appendFileSync(p.path,jsonl([claude(p.native,'next')]));
  p.ledger.db.exec(`CREATE TRIGGER stop_append BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'write failed'); END`);
  const result=p.collect();
  assert.equal(result.partial,true);assert.equal(result.pending,true);
  assert.equal(cursor(),before);assert.deepEqual(p.ledger.db.prepare('SELECT * FROM scan_proofs').all(),proof);
  assert.equal(p.events().length,1);
  p.ledger.db.exec('DROP TRIGGER stop_append');
  p.ledger.setMetadata('inventory-cursor','z');
  assert.equal(p.collect().partial,false);
  assert.deepEqual(p.events().map(row=>row.requestId).sort(),['first','next']);
  assert.equal(p.collect().bytes,0);
});

test('an append without a byte allowance stays queued alongside later changes',t=>{
  const p=setup(t),other=join(p.folder,'second.jsonl');
  p.write([claude(p.native,'first')]);p.write([claude(p.native,'second')],other);
  assert.equal(p.collect().partial,false);
  const source={id:p.owner.id,name:p.owner.name,provider:p.owner.provider,root:directoryIdentity(p.owner.directory)};
  appendFileSync(p.path,jsonl([claude(p.native,'queued')]));
  const pause=collectUsage(p.root,[source],0);
  assert.equal(pause.pending,true);assert.equal(pause.processed,0);assert.equal(pause.bytes,0);
  appendFileSync(other,jsonl([claude(p.native,'later')]));
  const next=p.collect();
  assert.equal(next.partial,false);assert.equal(next.processed,2);
  assert.deepEqual(p.events().map(row=>row.requestId).sort(),['first','later','queued','second']);
});

test('EOF work outside the rotating page and recent work behind two busy files make progress under one budget',t=>{
  const p=setup(t);p.ledger.start(p.work,p.owner,1);
  writeFileSync(p.path,'');p.collect();
  p.ledger.setMetadata('inventory-cursor','z');
  appendFileSync(p.path,jsonl([claude(p.native,'active')]));
  const filler=jsonl([{type:'user',body:'a'.repeat(520000)}]).repeat(5);
  p.write([claude(p.native,'recent')],join(p.folder,'recent.jsonl'));
  for(const name of ['busy-a','busy-b'])writeFileSync(join(p.folder,name+'.jsonl'),filler);
  const first=p.collect();
  assert.ok(first.bytes<=8*1024*1024);assert.ok(first.processed<=128);
  assert.deepEqual(p.events().map(v=>v.requestId).sort(),['active','recent']);
});

test('collector batches local rows and metadata, and rechecks only affected conversations',t=>{
  const p=setup(t);p.ledger.start(p.work,p.owner,1);
  p.write(Array.from({length:500},(_,n)=>claude(p.native,String(n))));
  const prototype=Object.getPrototypeOf(p.ledger.db.prepare('SELECT 1'));
  const calls={reads:0,writes:0,metadata:0};
  const begin=DatabaseSync.prototype.exec;let writes=0;
  t.mock.method(DatabaseSync.prototype,'exec',function(this:DatabaseSync,sql:string){if(sql==='BEGIN IMMEDIATE')writes++;return begin.call(this,sql);});
  for(const method of ['run','get','all']){
    const original=prototype[method];
    t.mock.method(prototype,method,function(this:{sourceSQL:string},...args:unknown[]){
      const sql=this.sourceSQL;
      if(/^SELECT .* FROM events e /s.test(sql))calls.reads++;
      if(sql.startsWith('INSERT INTO events'))calls.writes++;
      if(/(FROM|INTO) metadata/.test(sql))calls.metadata++;
      return original.apply(this,args);
    });
  }
  p.collect();
  assert.ok(writes<=3);assert.equal(calls.reads,1);assert.equal(calls.writes,5);assert.ok(calls.metadata<50);
  assert.equal(p.events().length,500);assert.equal(p.ledger.hasPendingReconciliation(),false);
  const other=p.ledger.start({...p.work,id:randomUUID(),nativeId:randomUUID()},p.owner,1);
  p.ledger.end(other.id,'stopped',1200);
  assert.equal(p.ledger.hasPendingReconciliation(),false);
  const overlapping=p.ledger.start({...p.work,id:randomUUID()},account(p.root),1);
  const pending=p.service.report(query);assert.equal(pending.partial,true);assert.equal(pending.pending,true);
  p.ledger.reconcile();
  const projectId=usageKey(p.ledger.origin+':/transcript/project');
  const report=p.service.report({...query,projectId});
  assert.equal(report.total.events,500);assert.equal(report.unknownAttributionEvents,500);
  assert.equal(report.pending,false);
  p.ledger.end(overlapping.id,'stopped',1500);assert.equal(p.ledger.hasPendingReconciliation(),false);
  writes=0;p.ledger.reconcile();assert.equal(writes,0);
});

function managedWork(p:ReturnType<typeof setup>,nativeId:string|null=null):ManagedSession {
  return {...p.work,kind:'work',accountId:p.owner.id,name:'Fixture',nativeId,transcript:null,state:'starting'};
}

function queueLaunch(p:ReturnType<typeof setup>) {
  p.ledger.db.exec('BEGIN IMMEDIATE');
  try{return new WorkHistory(p.root).start(managedWork(p),p.owner,5);}
  finally{p.ledger.db.exec('ROLLBACK');}
}

for(const position of [1,2])test(`a launch acknowledged during journal read ${position} still receives its conversation`,t=>{
  const p=setup(t),id=queueLaunch(p),journal=join(p.root,'usage-endings.json');
  const read=StateFileWriter.prototype.read;
  let reads=0;
  t.mock.method(StateFileWriter.prototype,'read',function(this:StateFileWriter,limit?:number){
    const result=read.call(this,limit);
    if(this.file===journal&&++reads===position){
      p.ledger.recoverEndings();
      throw new Error('journal replaced during read');
    }
    return result;
  });
  new WorkHistory(p.root).bind(id,p.native);
  assert.ok(reads>position);
  p.ledger.recoverEndings();
  assert.deepEqual(p.ledger.executions().map(e=>[e.id,e.nativeId]),[[id,p.native]]);
  assert.equal(p.ledger.hasDeferredHistory(),false);
});

test('a failed journal read with no replacement does not retry or overwrite the evidence',t=>{
  const p=setup(t),id=queueLaunch(p),journal=join(p.root,'usage-endings.json');
  const saved=readFileSync(journal),read=StateFileWriter.prototype.read;
  let failures=0;
  t.mock.method(StateFileWriter.prototype,'read',function(this:StateFileWriter,limit?:number){
    if(this.file===journal){failures++;throw new Error('unreadable history');}
    return read.call(this,limit);
  });
  assert.throws(()=>new WorkHistory(p.root).bind(id,p.native),/unreadable history/);
  assert.equal(failures,1);
  assert.deepEqual(readFileSync(journal),saved);
});

for(const view of ['report','page'])test(`a ${view} pinned before recovery cannot claim the previous snapshot is complete`,t=>{
  const p=setup(t),device=randomUUID();
  p.collect();
  queueLaunch(p);
  const reader=new UsageLedger(p.root);
  t.after(()=>reader.close());
  const read=()=>view==='report'?p.service.report(query):readPage(reader,{...query,version:3,cursor:null},device,'Peer',false);
  assert.equal(read().partial,true);
  const original=UsageLedger.prototype.hasPendingReconciliation;
  let ran=false;
  t.mock.method(UsageLedger.prototype,'hasPendingReconciliation',function(this:UsageLedger){
    const pending=original.call(this);
    if(!ran){ran=true;p.ledger.recoverEndings();}
    return pending;
  });
  const during=read();
  assert.equal(ran,true);
  if('executions' in during)assert.equal(during.executions.length,0);
  assert.equal(during.partial,true);
  p.ledger.reconcile();
  assert.equal(read().partial,false);
  assert.equal(p.service.report(query).executions.length,1);
});

test('a managed launch under a writer lock keeps the applied revision, later identity and exact exit through replay',t=>{
  const p=setup(t),history=new WorkHistory(p.root);
  const work=managedWork(p);
  const journal=join(p.root,'usage-endings.json');
  let id:string;
  p.ledger.db.exec('BEGIN IMMEDIATE');
  try {
    id=history.start(work,p.owner,12);
    assert.equal(p.ledger.hasDeferredHistory(),true);
    assert.equal(p.ledger.executions().length,0);
    history.bind(id,p.native);
  } finally {p.ledger.db.exec('ROLLBACK');}
  history.end(id,'stopped',1600);
  const pending=readFileSync(journal);
  assert.equal(pending.includes(work.cwd),false);
  assert.equal(lstatSync(journal).mode&0o777,0o600);
  p.ledger.interruptUnobserved(2000);
  assert.equal(p.ledger.hasDeferredHistory(),false);
  const actual=p.ledger.executions(work.id);
  assert.equal(actual.length,1);
  const run=actual[0];
  assert.deepEqual([run.id,run.accountId,run.nativeId,run.settingsRevision,run.startedAt,run.endedAt,run.state,run.external],
    [id,p.owner.id,p.native,12,1000,1600,'stopped',false]);
  writeFileSync(journal,pending);
  p.write([claude(p.native,'during'),claude(p.native,'after',{},1700)]);
  p.collect();
  assert.deepEqual(p.ledger.executions(work.id),actual);
  assert.deepEqual(p.events().map(row=>row.accountId),[p.owner.id,null]);
});

test('a waiting launch keeps its binding and cutoff with its ledger while a replacement recovers its own work',t=>{
  const p=setup(t),q=setup(t),journal=join(p.root,'usage-endings.json'),other=join(q.root,'usage-endings.json');
  const work=managedWork(p);
  p.ledger.db.exec('BEGIN IMMEDIATE');
  let id:string;
  try {id=new WorkHistory(p.root).start(work,p.owner,11);}
  finally {p.ledger.db.exec('ROLLBACK');}
  renameSync(journal,other);
  const history=new WorkHistory(q.root);
  history.bind(id,p.native);
  history.end(id,'interrupted',1550);
  const own=q.ledger.start(q.work,q.owner,3);
  UsageLedger.deferEnd(q.root,{id:own.id,state:'stopped',at:1800});
  q.ledger.recoverEndings();
  assert.deepEqual(q.ledger.executions(),[{...own,endedAt:1800,state:'stopped'}]);
  assert.equal(q.ledger.hasDeferredHistory(),false);
  renameSync(other,journal);
  p.ledger.recoverEndings();
  const [row]=p.ledger.executions();
  assert.deepEqual([row.id,row.nativeId,row.endedAt,row.state],[id,p.native,1550,'interrupted']);
});

test('a pending bind cannot replace the native ID of a later start in the same work',t=>{
  const p=setup(t),history=new WorkHistory(p.root),later=randomUUID();
  const work=managedWork(p);
  const id=history.start(work,p.owner,1);
  p.ledger.db.exec('BEGIN IMMEDIATE');
  try {history.bind(id,p.native);}
  finally {p.ledger.db.exec('ROLLBACK');}
  history.end(id,'stopped',1300);
  const next=history.start({...work,nativeId:later,startedAt:1500},p.owner,2);
  const journal=join(p.root,'usage-endings.json'),pending=readFileSync(journal);
  p.ledger.recoverEndings();
  assert.equal(p.ledger.workFor(work.provider,later)?.id,work.id);
  writeFileSync(journal,pending);
  p.ledger.recoverEndings();
  assert.equal(p.ledger.workFor(work.provider,later)?.id,work.id);
  assert.equal(p.ledger.executions().find(row=>row.id===next)?.nativeId,later);
  assert.equal(p.ledger.executions().find(row=>row.id===id)?.nativeId,p.native);
});

test('a second collector cannot replay a stale binding over the acknowledged execution',t=>{
  const p=setup(t),history=new WorkHistory(p.root),next=randomUUID();
  const id=queueLaunch(p);
  history.bind(id,p.native);
  const other=new UsageLedger(p.root),exec=p.ledger.db.exec.bind(p.ledger.db);
  t.after(()=>other.close());
  let recovered=false;
  t.mock.method(p.ledger.db,'exec',(sql:string)=>{
    if(sql==='BEGIN IMMEDIATE'&&!recovered){
      recovered=true;
      other.recoverEndings();
      history.bind(id,next);
      history.end(id,'stopped',1500);
    }
    exec(sql);
  });
  p.ledger.recoverEndings();
  assert.ok(recovered);
  assert.deepEqual(p.ledger.executions().map(e=>[e.id,e.nativeId,e.endedAt]),[[id,next,1500]]);
  assert.equal(p.ledger.workFor(p.work.provider,next)?.id,p.work.id);
});

test('two acknowledgements keep the latest run even after several bindings in the first run',t=>{
  const p=setup(t),history=new WorkHistory(p.root),next=randomUUID();
  const id=queueLaunch(p);
  history.bind(id,randomUUID());
  history.bind(id,p.native);
  history.end(id,'stopped',1300);
  const later=history.start({...managedWork(p,next),startedAt:1500},p.owner,2);
  const other=new UsageLedger(p.root),exec=p.ledger.db.exec.bind(p.ledger.db);
  t.after(()=>other.close());
  let recovered=false;
  t.mock.method(p.ledger.db,'exec',(sql:string)=>{
    exec(sql);
    if(sql==='COMMIT'&&!recovered){recovered=true;other.recoverEndings();}
  });
  p.ledger.recoverEndings();
  assert.ok(recovered);
  assert.equal(p.ledger.hasDeferredHistory(),false);
  assert.equal(p.ledger.workFor(p.work.provider,next)?.id,p.work.id);
  const runs=p.ledger.executions();
  assert.equal(runs.length,2);
  assert.equal(runs.find(e=>e.id===id)?.nativeId,p.native);
  assert.equal(runs.find(e=>e.id===later)?.nativeId,next);
});

test('a PTY cutoff appended between managed SQL commit and acknowledgement survives the first collection',t=>{
  const p=setup(t),history=new WorkHistory(p.root);
  const work=managedWork(p,p.native);
  p.ledger.db.exec('BEGIN IMMEDIATE');
  let id:string;
  try {id=history.start(work,p.owner,3);}
  finally {p.ledger.db.exec('ROLLBACK');}
  let appended=false;
  const exec=p.ledger.db.exec.bind(p.ledger.db);
  t.mock.method(p.ledger.db,'exec',(sql:string)=>{
    exec(sql);
    if(sql==='COMMIT'&&!appended){
      appended=true;
      history.end(id,'stopped',1300);
    }
  });
  p.ledger.recoverEndings();
  assert.ok(appended);
  assert.equal(p.ledger.hasDeferredHistory(),false);
  p.ledger.interruptUnobserved(2000);
  assert.equal(p.ledger.hasDeferredHistory(),false);
  assert.deepEqual(p.ledger.executions(work.id).map(row=>[row.id,row.endedAt,row.state]),[[id,1300,'stopped']]);
});

test('the collection worker recovers an exit and a late native ID from one locked managed launch',async t=>{
  const p=setup(t),history=new WorkHistory(p.root);
  const work=managedWork(p);
  let id:string;
  p.ledger.db.exec('BEGIN IMMEDIATE');
  try {
    id=history.start(work,p.owner,2);
    history.end(id,'interrupted',1550);
    history.bind(id,p.native);
  } finally {p.ledger.db.exec('ROLLBACK');}
  p.write([claude(p.native,'first'),claude(p.native,'later',{},1650)]);
  const pending=p.service.report(query);
  assert.ok(pending.partial&&pending.pending);
  await p.service.collect();
  assert.equal(p.ledger.hasDeferredHistory(),false);
  assert.deepEqual(p.ledger.executions(work.id).map(v=>[v.id,v.nativeId,v.endedAt,v.state]),[[id,p.native,1550,'interrupted']]);
  assert.deepEqual(p.events().map(v=>v.executionId),[id,null]);
});

test('a recovered unbound work accepts a matching project backfill without storing its path in the journal',t=>{
  const p=setup(t),history=new WorkHistory(p.root);
  const work=managedWork(p);
  p.ledger.db.exec('BEGIN IMMEDIATE');
  try {history.start(work,p.owner,1);}
  finally {p.ledger.db.exec('ROLLBACK');}
  p.ledger.interruptUnobserved();
  const mismatched=randomUUID();
  p.ledger.backfillWorks([{...p.work,cwd:'/other/project',nativeId:mismatched}],false);
  assert.equal(p.ledger.workFor(p.owner.provider,mismatched),undefined);
  p.ledger.backfillWorks([p.work],true);
  assert.equal(p.ledger.workFor(p.owner.provider,p.native)?.id,work.id);
  assert.equal(p.ledger.workFor(p.owner.provider,p.native)?.cwd,work.cwd);
  assert.equal(p.ledger.executions(work.id)[0].nativeId,null);
});

test('a busy status reported after SQL commit does not enqueue a second launch',t=>{
  const p=setup(t),history=new WorkHistory(p.root);
  const work=managedWork(p,p.native);
  const exec=DatabaseSync.prototype.exec;
  let injected=false;
  t.mock.method(DatabaseSync.prototype,'exec',function(this:DatabaseSync,sql:string){
    exec.call(this,sql);
    if(sql==='COMMIT'&&!injected){
      injected=true;
      throw Object.assign(new Error('commit result unavailable'),{errcode:5});
    }
  });
  assert.throws(()=>history.start(work,p.owner,4),ledgerBusy);
  assert.equal(p.ledger.hasDeferredHistory(),false);
  assert.equal(p.ledger.executions(work.id).length,1);
});

test('a busy exit recovers the real PTY cutoff, and an external launch only confirms observations while alive',t=>{
  const p=setup(t),history=new WorkHistory(p.root),run=p.ledger.start(p.work,p.owner,0);
  t.mock.method(Date,'now',()=>1200);
  p.ledger.db.exec('BEGIN IMMEDIATE');
  try{
    assert.throws(()=>history.end(run.id,'interrupted'),ledgerBusy);
    assert.equal(p.ledger.hasDeferredEndings(),true);
  }finally{p.ledger.db.exec('ROLLBACK');}
  assert.equal(p.service.report(query).pending,true);
  p.write([claude(p.native,'later')]);p.collect();
  const recovered=p.ledger.executions()[0];
  assert.equal(recovered.state,'interrupted');assert.equal(recovered.endedAt,1200);assert.equal(p.events()[0].accountId,null);
  assert.equal(p.ledger.hasDeferredEndings(),false);
  const external=p.ledger.start({...p.work,id:randomUUID()},p.owner,1,true,{pid:123,birth:'fixture'});
  p.ledger.observeExternal([external],new Map([[123,'fixture']]),1400);
  p.ledger.reconcile();assert.equal(p.events()[0].accountId,null);
  p.ledger.observeExternal([external],new Map([[123,'fixture']]),1600);
  p.ledger.reconcile();assert.equal(p.events()[0].accountId,p.owner.id);
  p.ledger.observeExternal([external],new Map(),2800);
  assert.equal(p.ledger.executions(external.workId)[0].endedAt,1600);
  assert.equal(p.ledger.resolve({...p.events()[0],at:1700}).accountId,null);
});

function blockedTerminal(ledger:UsageLedger,root:string,owner:ReturnType<typeof account>,native:string|null,identity={pid:123,birth:'fixture'},kept=true) {
  const start=()=>UsageLedger.startTerminal(root,owner,native,'/private/work/location/project',7,identity);
  ledger.db.exec('BEGIN IMMEDIATE');
  try{if(kept)start();else assert.throws(start,ledgerBusy);}
  finally{ledger.db.exec('ROLLBACK');}
  return join(root,'usage-starts.json');
}

test('the first collection observes a deferred terminal resume from a different selected account',async t=>{
  const p=setup(t),selected=account(p.root,{name:'Selected',identity:'fixture-identity',email:'owned@example.invalid'});
  let now=1200;t.mock.method(Date,'now',()=>now);
  const path=blockedTerminal(p.ledger,p.root,selected,p.native,{pid:process.pid,birth:processBirth(process.pid)});
  const bytes=readFileSync(path,'utf8');
  assert.equal(lstatSync(path).mode&0o777,0o600);
  assert.doesNotMatch(bytes,/private\/work|fixture-identity|owned@example|\.claude-/);
  assert.equal(p.ledger.executions().length,0);
  assert.equal(p.service.report(query).pending,true);
  now=1600;p.write([claude(p.native,'one')]);
  await p.service.collect();
  assert.equal(p.service.error,undefined);
  const [execution]=p.ledger.executions(),[event]=p.events();
  assert.equal(execution.accountId,selected.id);assert.equal(execution.settingsRevision,7);
  assert.equal(execution.projectId,usageKey(p.ledger.origin+':/private/work/location/project'));
  assert.equal(execution.project,'project');assert.equal(execution.startedAt,1200);
  assert.equal(event.accountId,selected.id);assert.equal(event.executionId,execution.id);
  assert.equal(readFileSync(path,'utf8'),'[]');
});

for(const scope of ['uuid','profile']){
  test(`deferred Codex ${scope} cleanup holds survive recovery without attributing the requested thread`,t=>{
    const p=setup(t,'codex'),protect=scope==='uuid'?p.native:'profile';
    p.ledger.db.exec('BEGIN IMMEDIATE');
    try {
      UsageLedger.startTerminal(p.root,p.owner,null,'/private/work/location/project',7,
        {pid:123,birth:'fixture'},scope==='uuid'?p.native.toUpperCase():protect);
    } finally { p.ledger.db.exec('ROLLBACK'); }
    const file=join(p.root,'usage-starts.json'),bytes=readFileSync(file);
    assert.doesNotMatch(bytes.toString(),/private\/work/);
    const reader=UsageLedger.terminalReader(p.root);
    t.after(()=>reader.close());
    const check=()=>{
      const {launches}=reader.read();
      assert.equal(launches.length,1);
      assert.equal(launches[0].protect,protect);
      assert.equal(launches[0].nativeId,null);
      assert.equal(launches[0].directoryId,undefined);
      assert.equal(p.ledger.workFor('codex',p.native),undefined);
    };
    check();
    const [restored]=p.ledger.recoverStarts();
    check();
    assert.equal('protect' in restored,false);
    assert.equal('protect' in p.ledger.openExternal()[0],false);
    p.ledger.observeExternal([restored],new Map(),restored.startedAt+1);
    writeFileSync(file,bytes);
    assert.deepEqual(p.ledger.recoverStarts(),[]);
    assert.deepEqual(reader.read().launches,[]);
    assert.equal(p.ledger.db.prepare("SELECT value FROM metadata WHERE key=?").get('codex-storage:'+restored.id),undefined);
  });
}

test('late launch evidence reverses a competing confirmation and a retry never reopens the ended execution',t=>{
  const p=setup(t),other=account(p.root),resident=p.ledger.start(p.work,p.owner,1);
  p.write([claude(p.native,'one')]);p.collect();
  assert.equal(p.events()[0].executionId,resident.id);
  t.mock.method(Date,'now',()=>1200);
  const path=blockedTerminal(p.ledger,p.root,other,p.native);
  const delayed=readFileSync(path);
  p.collect();
  const [external]=p.ledger.openExternal();
  assert.equal(external.workId,resident.workId);
  assert.equal(p.events()[0].attribution,'unknown');
  p.ledger.observeExternal([external],new Map([[123,'new-process']]),1800);p.ledger.reconcile();
  assert.equal(p.events()[0].attribution,'unknown');
  assert.equal(p.ledger.resolve({...p.events()[0],at:1801}).executionId,resident.id);
  writeFileSync(path,delayed);
  const otherReader=new UsageLedger(p.root);
  try{
    otherReader.recoverStarts();
    otherReader.observeExternal([external],new Map([[123,'fixture']]),2200);
    assert.equal(otherReader.openExternal().length,0);
    assert.equal(otherReader.executions().length,2);
    assert.equal(otherReader.executions().find(run=>run.id===external.id)?.endedAt,1200);
  }finally{otherReader.close();}
  assert.equal(readFileSync(path,'utf8'),'[]');
  p.collect();assert.equal(p.events().length,1);assert.equal(p.events()[0].attribution,'unknown');
});

test('deferred starts are bounded and a failed recovery keeps the original evidence',t=>{
  const p=setup(t),path=blockedTerminal(p.ledger,p.root,p.owner,p.native),prior=readFileSync(path);
  const [record]=JSON.parse(prior.toString());
  const full=JSON.stringify(Array.from({length:64},()=>({...record,id:randomUUID()})));
  writeFileSync(path,full);
  blockedTerminal(p.ledger,p.root,p.owner,p.native,undefined,false);
  assert.equal(readFileSync(path,'utf8'),full);
  for(const invalid of [full+' '.repeat(128*1024),JSON.stringify(Array(65).fill(record))]){
    writeFileSync(path,invalid);assert.throws(()=>p.ledger.recoverStarts());
    assert.equal(readFileSync(path,'utf8'),invalid);
  }
  writeFileSync(path,prior);chmodSync(path,0o644);
  assert.throws(()=>p.ledger.recoverStarts());chmodSync(path,0o600);
  p.ledger.db.exec("CREATE TRIGGER stop BEFORE INSERT ON executions BEGIN SELECT RAISE(ABORT,'fixture'); END;");
  assert.throws(()=>p.ledger.recoverStarts(),/fixture/);
  assert.deepEqual(readFileSync(path),prior);assert.equal(p.ledger.executions().length,0);
  p.ledger.db.exec('DROP TRIGGER stop');
  assert.equal(p.ledger.recoverStarts().length,1);assert.equal(p.ledger.recoverStarts().length,0);
});

test('launches that start together all keep their record while the app takes the earlier ones over',async t=>{
  const p=setup(t),queue=(pid:number)=>UsageLedger.queueTerminal(p.root,p.owner,randomUUID(),'/project',7,{pid,birth:'fixture'});
  const pids=(runs:readonly {process?:{pid:number}|null}[])=>runs.map(run=>run.process!.pid).sort((a,b)=>a-b);
  await queue(1);
  await Promise.all([...Array.from({length:20},(_,index)=>queue(index+2)),p.service.collect()]);
  assert.equal(p.service.error,undefined);
  p.ledger.recoverStarts();
  assert.deepEqual(pids(p.ledger.executions()),Array.from({length:21},(_,index)=>index+1));
  assert.equal(readFileSync(join(p.root,'usage-starts.json'),'utf8'),'[]');
});

test('an early terminal exit can exclude another account but cannot establish a positive window',t=>{
  const p=setup(t),other=account(p.root),resident=p.ledger.start(p.work,p.owner,1);
  const terminal=p.ledger.start({...p.work,startedAt:1200},other,0,true,{pid:123,birth:'fixture'});
  p.ledger.observeExternal([terminal],new Map(),1550,1600);
  p.write([claude(p.native,'one')]);p.collect();
  const at=(at:number)=>p.ledger.resolve({...p.events()[0],at}).executionId;
  assert.equal(at(1199),resident.id);assert.equal(at(1200),null);assert.equal(at(1600),null);assert.equal(at(1601),resident.id);
  p.ledger.end(resident.id,'stopped',1100);
  assert.equal(at(1200),null);assert.equal(at(1500),null);
  const legacy=p.ledger.start({...p.work,startedAt:1700},other,0,true,{pid:124,birth:'old'});
  p.ledger.end(legacy.id,'stopped',1750);
  const next=p.ledger.start({...p.work,startedAt:1800},p.owner,1);
  p.ledger.observeExternal([legacy],new Map(),2300);
  assert.equal(at(1900),next.id);
});

test('a pending terminal start stays with its original ledger even if replaced by a copy',t=>{
  const root=temporary(t),owner=account(root),original=new UsageLedger(root),file=original.file;
  const path=blockedTerminal(original,root,owner,null);
  original.close();
  const saved=readFileSync(path);
  renameSync(file,file+'.saved');copyFileSync(file+'.saved',file);
  const replacement=new UsageLedger(root);
  try{replacement.recoverStarts();assert.equal(replacement.executions().length,0);assert.deepEqual(readFileSync(path),saved);}
  finally{replacement.close();}
  rmSync(file);renameSync(file+'.saved',file);
  const restored=new UsageLedger(root);
  try{
    restored.recoverStarts();restored.recoverStarts();
    assert.equal(restored.executions().length,1);
    assert.equal(restored.executions()[0].nativeId,null);
    assert.equal(readFileSync(path,'utf8'),'[]');
  }finally{restored.close();}
});

test('duplicate Claude context and conflicting TTLs stay coherent in reports and CSV after replay',t=>{
  const p=setup(t);
  const tier=(id:string,input:number)=>claude(p.native,id,{input_tokens:input});
  const ttl=(field:string)=>claude(p.native,'cache',{cache_creation_input_tokens:100,cache_creation:{[field]:100}});
  p.write([tier('up',50000),tier('up',100001),tier('down',100001),tier('down',50000),ttl('ephemeral_5m_input_tokens'),ttl('ephemeral_1h_input_tokens')]);
  p.collect();appendFileSync(p.path,jsonl([ttl('ephemeral_5m_input_tokens')]));p.collect();
  const rows=p.events(),cache=rows.find(v=>v.requestId==='cache')!;
  assert.equal(cache.cacheWriteUnknown,100);assert.equal(cache.cacheWrite5m+cache.cacheWrite1h,0);assert.equal(cache.contextTokens,110);
  assert.deepEqual(rows.filter(v=>v!==cache).map(v=>v.contextTokens),[100001,100001]);
  assert.equal(p.service.report(query).total.unknownCostEvents,1);
  const amounts=p.service.csv(query).split('\r\n').slice(1).map(row=>row.split(',')[15]);
  assert.deepEqual(amounts.sort(),['""','"0.050003"','"0.050003"'].sort());
});

test('Codex keeps loss before coverage, rejects invalid last counters and counts valid deltas as the clock steps back',t=>{
  const p=setup(t,'codex');
  p.write([meta(p.native),context,count(1500,100),count(1499,200)]);
  p.collect();assert.equal(p.service.report(query).total.input,200);
  const copy=join(p.folder,'copy.jsonl');
  writeFileSync(copy,'{broken\n'+jsonl([meta(p.native),context,count(1600,300)]));
  assert.equal(p.collect().loss,true);assert.equal(p.events().length,3);
  appendFileSync(copy,jsonl([count(1700,400,100,-1)]));
  assert.equal(p.collect().loss,true);assert.equal(p.events().length,3);
  appendFileSync(copy,jsonl([{type:'turn_context',payload:{model:'changed',body:'x'.repeat(1024*1024)}},count(1800,400)]));
  assert.equal(p.collect().loss,true);assert.equal(p.events().at(-1)?.model,null);assert.equal(p.events().length,4);
});

test('a token count that no response can have is left out as a loss while the other responses count',t=>{
  const p=setup(t),huge=9e15;
  p.write([claude(p.native,'usual'),claude(p.native,'largest',{input_tokens:responseTokenLimit}),
    ...['input_tokens','output_tokens','cache_read_input_tokens','cache_creation_input_tokens'].flatMap(field=>[1,2].map(n=>claude(p.native,`${field}-${n}`,{[field]:huge})))]);
  assert.equal(p.collect().loss,true);
  const report=p.service.report(query);
  assert.equal(report.total.events,2);assert.equal(report.total.input,responseTokenLimit+10);
  assert.equal(report.loss,true);assert.equal(report.partial,true);

  const codex=setup(t,'codex'),total=2*responseTokenLimit;
  codex.write([meta(codex.native),context,count(1500,100),count(1600,huge,huge),count(1700,huge,huge),count(1800,200)]);
  assert.equal(codex.collect().loss,true);
  const counted=codex.service.report(query);
  assert.equal(counted.total.events,2);assert.equal(counted.total.input,200);assert.equal(counted.loss,true);
  // The total of a long conversation is no response's own count.
  codex.write([meta(codex.native),context,count(1500,total),count(1600,total+100)],join(codex.folder,'long.jsonl'));
  codex.collect();
  assert.ok(codex.events().some(event=>event.requestId.includes(String(total+100))&&event.input===100));
});

test('counts above the limit that the ledger already holds keep neither reports nor CSV from opening',async t=>{
  const p=setup(t),peer=randomUUID(),device=randomUUID(),all={...query,allDevices:true};
  p.write([claude(p.native,'usual')]);assert.equal(p.collect().partial,false);
  const [usual]=p.events(),huge=(n:number,origin:string):UsageEvent=>({...usual,id:usageKey(`huge-${n}`),origin,requestId:`huge-${n}`,input:9e15,contextTokens:9e15});
  const clean=p.service.report(query);assert.equal(clean.loss,false);assert.equal(clean.partial,false);
  for(const n of [1,2])p.ledger.event(huge(n,p.ledger.origin));
  p.ledger.importRemote([huge(3,peer),huge(4,peer),{...usual,id:usageKey('remote'),origin:peer}],peer,1,3,device);
  p.service.attachDevices({targets:()=>[{id:device,name:'Peer',online:true}],fetch:async()=>{throw Error('offline');}});
  p.ledger.setMetadata('remote-devices',JSON.stringify([{id:device,name:'Peer',status:'ready',fetchedAt:2000,collectedAt:2000,origin:peer,...query,cursor:null,revision:1,version:3,tracked:true,scoped:true}]));
  for(const [range,events] of [[query,1],[all,2]] as const){
    for(const report of [p.service.report(range),await p.service.reportInWorker(range)]){
      assert.equal(report.total.events,events);assert.equal(report.total.input,events*10);
      assert.equal(report.loss,true);assert.equal(report.partial,true);
    }
    assert.equal(p.service.csv(range).split('\r\n').length,events+1);
  }
  const later={from:query.to,to:2*query.to};
  assert.equal(p.service.report(later).loss,false,'a period without such a count is complete');
});

test('case-equivalent Codex copies enrich missing model evidence without another charge, including legacy local IDs',t=>{
  const p=setup(t,'codex'),upper=p.native.toUpperCase();
  p.ledger.start(p.work,p.owner,0);
  p.write([meta(upper),count(1400,100)],join(p.folder,'case.JSONL'));
  p.collect();const initial=p.events()[0];assert.equal(initial.accountId,p.owner.id);assert.equal(initial.model,null);
  const old={...initial,nativeId:upper,id:usageKey('codex:'+upper+':'+initial.requestId)};
  p.ledger.event(old);
  p.ledger.setMetadata('normalize-v6','');
  p.write([meta(p.native),context,count(1400,100)]);
  p.collect();
  assert.equal(p.events().length,1);assert.equal(p.events()[0].model,'gpt-6.1-sol');
  p.write([meta(p.native),context,count(1450,100)],join(p.folder,'retimed.jsonl'));
  p.collect();assert.equal(p.events().length,1);
  assert.equal(p.ledger.db.prepare("SELECT data FROM correction_before WHERE kind='v6-events'").get()!.data,JSON.stringify(old));
});

test('an inherited checkpoint in the creation millisecond waits for a matching parent without losing the next child delta',t=>{
  const p=setup(t,'codex'),child=randomUUID();
  p.write([meta(child,p.native),context,count(1000,100),count(1550,200)],join(p.folder,'child.jsonl'));
  assert.equal(p.collect().partial,true);
  assert.equal(p.events().length,1);assert.equal(p.events()[0].input,100);
  p.write([meta(p.native),context,count(1000,100)]);
  p.collect();assert.equal(p.collect().partial,false);assert.equal(p.events().length,2);
  assert.equal(p.service.report(query).total.input,200);
});

test('report queue settles both owners independently when preparing the next snapshot fails',async t=>{
  const p=setup(t);
  const first=p.service.reportInWorker(query);
  const pending=p.service.reportInWorker({...query,from:1});
  const failed=assert.rejects(pending,{code:'ENOENT'});
  const worker=(p.service as unknown as {reportWorker:Worker}).reportWorker;
  const moved=p.root+'.moved';
  worker.once('message',()=>renameSync(p.root,moved));
  try{assert.equal((await first).total.events,0);}finally{renameSync(moved,p.root);}
  await failed;assert.equal((await p.service.reportInWorker({...query,from:2})).total.events,0);
});

test('cache refreshes collection time without another worker and resolves active project costs before clipping rankings',async t=>{
  const p=setup(t);
  p.write([...Array.from({length:501},(_,i)=>({...claude(p.native,'r'+i,{input_tokens:100}),cwd:'/other/'+i})),claude(p.native,'tail')]);
  p.collect();
  const first=await p.service.reportInWorker(query);
  assert.equal(first.projects.length,500);assert.equal(first.total.events,502);
  assert.deepEqual(first.activeWorkCosts,[]);
  p.ledger.setMetadata('collected-at',String(first.collectedAt!+10));
  const next=await p.service.reportInWorker(query);
  assert.equal(next.total,first.total);assert.equal(next.collectedAt,first.collectedAt!+10);
  const tail=usageKey(`${p.ledger.origin}:/transcript/project`);
  assert.ok(!first.projects.some(row=>row.key===tail));
  const selected={...query,comparison:{group:'projects' as const,keys:[tail,first.projects[0].key]}};
  const complete=await p.service.reportInWorker(selected);
  assert.equal(complete.comparison!.series[0].total.key,tail);
  assert.deepEqual(complete,p.service.report(selected));
  p.sessions.push({...p.work,cwd:'/transcript/project',kind:'work',state:'busy',accountId:p.owner.id,name:'Active',transcript:null});
  const active=await p.service.reportInWorker(query);
  assert.equal(active.executions.length,0);
  assert.equal(active.activeWorkCosts?.[0].total?.events,1);assert.equal(active.activeWorkCosts?.[0].total?.input,10);
  p.sessions[0].cwd='/another/project';
  assert.equal((await p.service.reportInWorker(query)).activeWorkCosts?.[0].total,null);
});

test('a matching report in flight shares totals but observes collection status at each request',async t=>{
  const p=setup(t);
  await p.service.collect();
  const input={...query,comparison:{group:'projects' as const}};
  const stamp=Number(p.ledger.metadata('collected-at'))+1;
  const first=p.service.reportInWorker(input);
  const worker=(p.service as unknown as {reportWorker:Worker}).reportWorker;
  let joined!:typeof first,changed!:typeof first;
  worker.once('message',()=>{
    // The report is calculated but the worker has not exited yet.
    p.ledger.setMetadata('collected-at',String(stamp));
    void p.service.collect();
    joined=p.service.reportInWorker(input);
    p.ledger.start(p.work,p.owner,1);
    changed=p.service.reportInWorker(input);
  });
  const original=await first, current=await joined, updated=await changed;
  assert.equal(original.collecting,false);assert.equal(original.collectedAt,stamp-1);
  assert.equal(current.total,original.total);assert.equal(current.executions.length,0);
  assert.equal(current.collecting,true);assert.equal(current.collectedAt,stamp);
  assert.equal(updated.executions[0].workId,p.work.id);
});

test('a joined request cannot rewind a newer ledger snapshot read during calculation',async t=>{
  const p=setup(t);
  // The local fallback starts reading in the next microtask, after both requests.
  const service=new AnalyticsService(p.root,join(p.root,'launcher.cjs'),()=>[],()=>[],()=>{});
  try{
    const first=service.reportInWorker(query);
    p.ledger.setMetadata('collected-at','2000');
    const joined=service.reportInWorker(query);
    p.ledger.start(p.work,p.owner,1);
    p.ledger.setMetadata('collected-at','3000');
    const result=await joined;
    assert.equal(result.total,(await first).total);
    assert.equal(result.executions[0].workId,p.work.id);
    assert.equal(result.collectedAt,3000);
  }finally{await service.close();}
});

test('comparison lines reuse one current report in selection order and reload missing or corrected data',async t=>{
  const p=setup(t);
  p.write(Array.from({length:4},(_,i)=>({...claude(p.native,'request'+i,{input_tokens:100-i}),cwd:'/projects/'+i})));
  p.collect();
  const compare=(keys?:string[])=>({...query,comparison:{group:'projects' as const,keys}});
  const first=await p.service.reportInWorker(compare());
  const [a,b,c,d]=first.projects.map(row=>row.key);
  const saved=structuredClone(first.comparison);
  p.ledger.setMetadata('collected-at',String(first.collectedAt!+100));
  const reordered=await p.service.reportInWorker(compare([c,a]));
  assert.equal(reordered.total,first.total);
  assert.deepEqual(reordered,p.service.report(compare([c,a])));
  assert.deepEqual(reordered.comparison!.series.map(item=>item.total.key),[c,a]);
  const cleared=await p.service.reportInWorker(compare([]));
  assert.equal(cleared.total,first.total);
  assert.deepEqual(cleared.comparison!.series,[]);
  assert.deepEqual(first.comparison,saved);

  const all=await p.service.reportInWorker({...compare([d,b,c,a]),rankBy:'tokens'});
  const ranked={...compare(),rankBy:'tokens' as const};
  const top=await p.service.reportInWorker(ranked);
  assert.equal(top.total,all.total);
  assert.deepEqual(top,p.service.report(ranked));

  const more=await p.service.reportInWorker(compare([d,b]));
  assert.equal(more.total,first.total);
  assert.deepEqual(more.comparison!.series.map(item=>item.total.key),[d,b]);
  // The controller can append a work history warning after a worker completes.
  more.error='Work history unavailable';more.partial=true;
  assert.deepEqual(await p.service.reportInWorker(compare([d])),p.service.report(compare([d])));
  const filtered=await p.service.reportInWorker({...compare([a]),projectId:b});
  assert.equal(filtered.total.events,1);
  assert.deepEqual(filtered.comparison!.series,[]);
  const source=p.events().find(event=>event.projectId===a)!;
  p.ledger.localEvents([{...source,output:source.output+10}]);
  const updated=await p.service.reportInWorker(compare([a]));
  assert.equal(updated.total.output,first.total.output+10);
  assert.deepEqual(updated,p.service.report(compare([a])));
});

test('returning to a cached comparison drops only the superseded waiting calculation',async t=>{
  const p=setup(t);
  p.write([claude(p.native,'selected')]);p.collect();
  const previous=await p.service.reportInWorker({...query,comparison:{group:'projects'}});
  const active=p.service.reportInWorker({...query,from:1});
  const waiting=p.service.reportInWorker({...query,from:2});
  const returned=await p.service.reportInWorker({...query,comparison:{group:'projects',keys:[previous.projects[0].key]}});
  assert.equal(returned.total,previous.total);
  await assert.rejects(waiting,/최근/);
  assert.equal((await active).total.events,1);
});

test('quota truncation is filter-aware, historical prices retain custom zero and the UI distinguishes tiny nonzero amounts',t=>{
  const p=setup(t);
  t.mock.method(Date,'now',()=>1300);
  p.write([claude(p.native,'price')]);p.collect();
  p.ledger.transaction(()=>{for(let i=0;i<100;i++)p.ledger.sample(p.owner,'unknown');});
  assert.equal(p.service.report(query).quotaTruncated,false);
  const bounded=p.ledger.samples(query,1);assert.equal(bounded.truncated,true);assert.equal(bounded.rows.length,1);
  p.ledger.sample(account(p.root),'failed');
  const full=p.service.report(query);
  assert.equal(full.quotaTruncated,true);assert.equal(full.partial,true);assert.equal(full.quotaSamples.length,100);
  assert.equal(p.service.report({...query,accountId:p.owner.id}).partial,false);
  const price={provider:'claude' as const,model,input:0,output:0,cacheRead:0,cacheWrite5m:0,cacheWrite1h:0};
  const previous=p.service.updatePrices([price],0).activeVersion;
  p.service.updatePrices([{...price,input:.01}],1);
  const historical=p.service.report({...query,priceVersion:previous});
  assert.equal(historical.customPricedEvents,1);assert.equal(historical.total.costUsd,0);assert.deepEqual(historical.selectedOverrides,[price]);
  const latest=p.service.report(query);
  assert.equal(usageAmount(historical.total),'$0.00');
  assert.equal(usageAmount(latest.total),'<$0.01');
  assert.equal(usageExactAmount(latest.total),'<$0.000001');
  assert.equal(canFilterUsage('accounts',latest.accounts[0]),false);assert.equal(canFilterUsage('models',latest.models[0]),true);
  assert.equal(canFilterUsage('models',{...latest.models[0],key:'unknown:claude'}),false);
});

test('a failed dense page resumes from the last committed cursor and later ingestion does not repeat earlier rows',t=>{
  const p=setup(t);
  p.write(Array.from({length:2049},(_,i)=>claude(p.native,String(i))));
  const save=UsageLedger.prototype.localEvents;let calls=0;
  const fault=t.mock.method(UsageLedger.prototype,'localEvents',function(this:UsageLedger,...args:Parameters<typeof save>){
    if(++calls===2)throw new Error('interrupted page');
    return save.apply(this,args);
  });
  assert.equal(p.collect().partial,true);fault.mock.restore();
  assert.equal(p.events().length,1024);
  assert.equal(p.collect().partial,false);
  assert.equal(p.events().length,2049);
  appendFileSync(p.path,jsonl([claude(p.native,'next')]));
  assert.equal(p.collect().partial,false);assert.equal(p.events().length,2050);
});

test('when overlapping execution evidence arrives, preserve a matching transcript project but never invent a missing cwd',t=>{
  const p=setup(t);
  p.ledger.start(p.work,p.owner,0);
  const noCwd={...claude(p.native,'missing'),cwd:undefined};
  p.write([noCwd,{...claude(p.native,'matching'),cwd:p.work.cwd}]);
  p.collect();
  p.ledger.start({...p.work,id:randomUUID()},account(p.root),0);
  p.ledger.reconcile();
  const rows=p.events();assert.ok(rows.every(v=>v.attribution==='unknown'));
  assert.equal(rows.find(v=>v.requestId==='matching')!.projectId,usageKey(p.ledger.origin+':'+p.work.cwd));
  assert.equal(rows.find(v=>v.requestId==='missing')!.project,'프로젝트 미확인');
});

test('a shortened Codex copy can restore the model only on an exact existing checkpoint',t=>{
  const p=setup(t,'codex');
  p.write([meta(p.native),count(1200,100),count(1400,200)]);p.collect();
  p.write([meta(p.native),context,count(1400,200)],join(p.folder,'short.jsonl'));p.collect();
  assert.deepEqual(p.events().map(row=>[row.input,row.model]),[[100,null],[100,'gpt-6.1-sol']]);
  p.write([meta(p.native),context,count(1401,200)],join(p.folder,'retimed.jsonl'));p.collect();
  assert.equal(p.events().length,2);
});

test('an open report service never reuses another ledger with the same revision',async t=>{
  const root=temporary(t),current=join(root,'current'),replacement=join(root,'replacement');
  mkdirSync(current);mkdirSync(replacement);
  const service=new AnalyticsService(current,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{});
  try {
    const first=await service.reportInWorker(query);
    const fresh=new UsageLedger(replacement),origin=fresh.origin;fresh.close();
    renameSync(current,join(root,'old'));renameSync(replacement,current);
    const next=await service.reportInWorker(query);
    assert.notEqual(first.origin,origin);assert.equal(next.origin,origin);
  }finally{await service.close();}
});

test('local reports survive unrelated peer ingestion, and pinned prices survive a new active rate',async t=>{
  const p=setup(t);
  p.write([claude(p.native,'local')]);p.collect();
  const selected={...query,comparison:{group:'projects' as const},priceVersion:p.service.prices().activeVersion};
  const first=await p.service.reportInWorker(selected);
  assert.equal(await p.service.reportInWorker({...query,comparison:selected.comparison}),first);
  const origin=randomUUID();
  p.ledger.importRemote([{...p.events()[0],origin,id:usageKey('peer')}],origin,1,2,randomUUID());
  assert.equal(await p.service.reportInWorker(selected),first);
  p.service.updatePrices([{provider:'claude',model,input:0,output:0,cacheRead:0,cacheWrite5m:0,cacheWrite1h:0}],0);
  assert.equal(await p.service.reportInWorker(selected),first);
  assert.equal((await p.service.reportInWorker(query)).total.costUsd,0);
});

test('manual collection before source handoff shares the automatic scan',async t=>{
  const p=setup(t);
  const sources=t.mock.method(p.service as unknown as {sources:()=>unknown[]},'sources');
  p.write([claude(p.native,'first')]);
  p.service.start();
  const reports=await Promise.all([p.service.reportInWorker(query,'collect'),p.service.reportInWorker(query,'collect')]);
  assert.deepEqual(reports.map(report=>report.total.events),[1,1]);
  assert.equal(sources.mock.callCount(),1);
});

for(const closing of [false,true])test(`manual collection after an automatic scan ${closing?'does not restart on close':'shares one follow-up scan'}`,async t=>{
  const p=setup(t);
  const state=p.service as unknown as {sources:()=>unknown[];worker:Worker};
  const sources=t.mock.method(state,'sources');
  p.write([claude(p.native,'first')]);
  p.service.start();
  const automatic=p.service.collect();
  let pending!:Promise<void>,triggered=false;
  state.worker.on('message',result=>{
    if(!result.ok||triggered)return;
    triggered=true;
    // The worker has committed its scan, but the collection still owns the flight until exit.
    const next=randomUUID();
    p.write([claude(next,'second')],join(p.folder,next+'.jsonl'));
    const manual=Promise.all([p.service.reportInWorker(query,'collect'),p.service.reportInWorker(query,'collect')]);
    pending=closing
      ? Promise.all([assert.rejects(manual,/종료/),p.service.close()]).then(()=>{})
      : manual.then(reports=>{assert.deepEqual(reports.map(report=>report.total.events),[2,2]);});
  });
  await automatic;
  assert.ok(pending);
  await pending;
  assert.equal(sources.mock.callCount(),closing?1:2);
  assert.equal(p.events().length,closing?1:2);
});

test('closing during launch observation never starts a new collector',async t=>{
  const root=temporary(t);let scans=0;
  const service=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>{scans++;return [];},()=>[],()=>{});
  await Promise.all([service.collect(),service.close()]);
  assert.equal(scans,0);
});

test('a transient writer at startup cannot leave an old app execution open or close a new one on retry',async t=>{
  const p=setup(t);
  p.ledger.start(p.work,p.owner,1);p.ledger.setMetadata('collected-at','1300');
  p.write([claude(p.native,'later')]);
  p.ledger.db.exec('BEGIN IMMEDIATE');
  try{p.service.start();}finally{p.ledger.db.exec('ROLLBACK');}
  const fresh=p.ledger.start({...p.work,id:randomUUID(),nativeId:randomUUID(),startedAt:Date.now()+1},p.owner,1);
  await p.service.collect();
  assert.equal(p.service.error,undefined);
  assert.equal(p.ledger.executions(p.work.id)[0].state,'interrupted');
  assert.equal(p.ledger.executions(fresh.workId)[0].state,'running');
  assert.equal(p.events()[0].accountId,null);
});

test('a report pins its selected rate before another save can race worker startup',async t=>{
  const p=setup(t);
  p.write([claude(p.native,'priced')]);p.collect();
  const expected=p.service.report(query),first=p.service.reportInWorker(query);
  p.service.updatePrices([{provider:'claude',model,input:0,output:0,cacheRead:0,cacheWrite5m:0,cacheWrite1h:0}],0);
  assert.equal((await first).priceVersion,expected.priceVersion);
  assert.equal((await first).total.costUsd,expected.total.costUsd);
  assert.equal((await p.service.reportInWorker(query)).total.costUsd,0);
});

test('completed profile discovery shares a commit and is recoverable before the final progress checkpoint',t=>{
  const root=temporary(t),ledger=new UsageLedger(root);
  t.after(()=>ledger.close());
  const sources=Array.from({length:32},(_,index)=>{
    const owner=account(root,{provider:index%2?'codex':'claude'});
    return {id:owner.id,name:owner.name,provider:owner.provider,root:directoryIdentity(owner.directory)};
  });
  const folder=join(sources[0].root.path,'projects');mkdirSync(folder);
  writeFileSync(join(folder,'usage.jsonl'),jsonl([claude(randomUUID(),'first')]));
  const set=UsageLedger.prototype.setMetadata,exec=DatabaseSync.prototype.exec;let writes=0;
  const error=t.mock.method(UsageLedger.prototype,'setMetadata',function(this:UsageLedger,key:string,value:string){
    if(key==='collected-at')throw new Error('interrupted before checkpoint');
    return set.call(this,key,value);
  });
  t.mock.method(DatabaseSync.prototype,'exec',function(this:DatabaseSync,sql:string){if(sql==='BEGIN IMMEDIATE')writes++;return exec.call(this,sql);});
  assert.throws(()=>collectUsage(root,sources),/interrupted before checkpoint/);error.mock.restore();
  const first=writes;writes=0;
  assert.equal(ledger.events(query).length,1);
  const recovery=collectUsage(root,sources);
  assert.equal(recovery.partial,false);assert.equal(recovery.bytes,0);
  assert.equal(collectUsage(root,sources).partial,false);assert.equal(ledger.events(query).length,1);
  assert.ok(first<=3,`first collection used ${first} write transactions`);
  assert.ok(writes<=4,`recovery and idle collection used ${writes} write transactions`);
});

test('external launch observations update all still-live processes with one write statement',t=>{
  const p=setup(t),births=new Map<number,string>();
  const open=p.ledger.transaction(()=>Array.from({length:30},(_,n)=>{
    births.set(n+1,'fixture');
    return p.ledger.start({...p.work,id:randomUUID(),nativeId:randomUUID()},p.owner,0,true,{pid:n+1,birth:'fixture'});
  }));
  const prototype=Object.getPrototypeOf(p.ledger.db.prepare('SELECT 1')),run=prototype.run;let writes=0;
  t.mock.method(prototype,'run',function(this:{sourceSQL:string},...args:unknown[]){
    if(this.sourceSQL.startsWith('INSERT OR REPLACE INTO external_observation'))writes++;
    return run.apply(this,args);
  });
  p.ledger.observeExternal(open,births,1200);p.ledger.observeExternal(open.slice(0,5),births,1300);
  const count=(at:number)=>p.ledger.db.prepare('SELECT COUNT(*) n FROM external_observation WHERE at=?').get(at)!.n;
  assert.equal(count(1200),25);assert.equal(count(1300),5);assert.equal(writes,2);
});

test('an accepted quota sample in the handoff between batches cannot get stranded until a new refresh',async t=>{
  const p=setup(t);
  const queue=p.service as unknown as {writeSamples(batch:unknown[]):Promise<boolean>;quotaFlight?:Promise<void>;quotaQueue:unknown[]};
  let written=0;
  t.mock.method(queue,'writeSamples',(batch:unknown[])=>{
    written+=batch.length;
    if(written===1)queueMicrotask(()=>queueMicrotask(()=>queueMicrotask(()=>p.service.sample(p.owner,'unknown'))));
    return Promise.resolve(true);
  });
  p.service.sample(p.owner,'unknown');
  await queue.quotaFlight;
  assert.equal(written,2);assert.equal(queue.quotaQueue.length,0);
});

test('oversized quota history is returned intact without retaining another copy per report filter',async t=>{
  const p=setup(t);
  const label='x'.repeat(4*1024*1024);
  p.ledger.writeSamples([{id:randomUUID(),value:{at:1000,accountId:p.owner.id,accountName:p.owner.name,provider:p.owner.provider,
    status:'ready',windows:[{key:'window',label,usedPercent:1,resetsAt:null}]}}]);
  const report=await p.service.reportInWorker(query);
  assert.equal(report.quotaSamples[0].windows[0].label,label);assert.equal(report.quotaTruncated,false);
  const state=p.service as unknown as {reportCache:Map<string,unknown>};
  assert.equal(state.reportCache.size,0);
});

test('bulk statement failure rolls back the entire cursor page and retry preserves mixed projects and duplicate IDs',t=>{
  const p=setup(t);
  const rows=Array.from({length:251},(_,i)=>({...claude(p.native,String(i)),cwd:i%2?'/one':'/two'}));
  p.write([...rows,claude(p.native,'5',{output_tokens:8}),claude(p.native,'10',{input_tokens:20})]);
  p.ledger.db.exec(`CREATE TRIGGER stop_page BEFORE INSERT ON events WHEN (SELECT COUNT(*) FROM events)>=140
    BEGIN SELECT RAISE(ABORT,'late write failed'); END`);
  assert.equal(p.collect().partial,true);
  assert.equal(p.events().length,0);
  assert.equal(p.ledger.db.prepare('SELECT COUNT(*) AS n FROM scan_proofs').get()!.n,0);
  assert.equal(p.ledger.db.prepare('SELECT COUNT(*) AS n FROM sources').get()!.n,0);
  assert.equal(p.ledger.metadata('content-revision'),null);
  p.ledger.db.exec('DROP TRIGGER stop_page');
  assert.equal(p.collect().partial,false);
  const events=p.events();
  assert.equal(events.length,251);
  assert.equal(events.find(e=>e.requestId==='5')!.output,8);
  assert.equal(events.find(e=>e.requestId==='10')!.input,20);
  for(const row of events)if(row.requestId!=='5'&&row.requestId!=='10')assert.equal(row.project,Number(row.requestId)%2?'one':'two');
  assert.deepEqual(p.ledger.db.prepare('SELECT DISTINCT revision FROM source_changes').all().map(row=>row.revision),[Number(p.ledger.metadata('content-revision'))]);
});

test('dense pages carry split UTF-8 lines through buffer reuse, a long sparse section and restart',t=>{
  const p=setup(t);
  const rows=Array.from({length:2400},(_,i)=>({...claude(p.native,String(i)),cwd:'/분석/새 프로젝트'}));
  const extra={type:'user',body:'a'.repeat(370000)};
  const tail='추가 사용량';
  const pending=jsonl([claude(p.native,tail)]);
  writeFileSync(p.path,jsonl([...rows.slice(0,1250),extra,...rows.slice(1250)])+pending.slice(0,-5));
  const first=p.collect();
  assert.equal(first.partial,true);assert.equal(first.loss,false);assert.equal(p.events().length,2400);
  assert.ok(p.events().every(row=>row.project==='새 프로젝트'));
  appendFileSync(p.path,pending.slice(-5));
  assert.equal(p.collect().partial,false);
  const after=p.events();assert.equal(after.length,2401);assert.ok(after.some(row=>row.requestId===tail));
  assert.equal(p.collect().bytes,0);
});

test('unchanged inventory keeps its generation and still detects a newly created archive',t=>{
  const p=setup(t,'codex');
  p.write([meta(p.native),context,count(1200,100)]);
  assert.equal(p.collect().partial,false);
  const generation=()=>p.ledger.metadata('discovery:'+p.owner.id);
  const prior=generation();
  assert.equal(p.collect().bytes,0);assert.equal(generation(),prior);
  const archive=join(p.owner.directory,'archived_sessions');mkdirSync(archive);
  p.write([meta(randomUUID()),context,count(1400,100)],join(archive,'new.jsonl'));
  assert.equal(p.collect().partial,false);assert.equal(p.events().length,2);
});

test('a collection looks up only what changed instead of every folder and stored file',t=>{
  const p=setup(t),folders=70;
  for(let i=0;i<folders;i++){
    const folder=join(p.folder,'project-'+i);mkdirSync(folder);
    for(let n=0;n<5;n++){const native=randomUUID();p.write([claude(native,native)],join(folder,native+'.jsonl'));}
  }
  for(let i=0;i<8;i++)p.collect();
  assert.equal(p.collect().partial,false);
  const calls={lstat:0,realpath:0,updates:0,commits:0},queries=new Set<string>(),{lstatSync:lstat,realpathSync:realpath}=fs;
  const prepare=DatabaseSync.prototype.prepare,exec=DatabaseSync.prototype.exec;
  t.mock.method(DatabaseSync.prototype,'prepare',function(this:DatabaseSync,sql:string){
    const statement=prepare.call(this,sql);queries.add(sql);
    if(/^UPDATE scan_/.test(sql)){const run=statement.run;t.mock.method(statement,'run',function(this:typeof statement,...args:Parameters<typeof run>){calls.updates++;return run.apply(this,args);});}
    return statement;
  });
  t.mock.method(DatabaseSync.prototype,'exec',function(this:DatabaseSync,sql:string){if(sql==='COMMIT')calls.commits++;return exec.call(this,sql);});
  t.mock.method(fs,'lstatSync',(...args:Parameters<typeof lstat>)=>{calls.lstat++;return lstat(...args);});
  t.mock.method(fs,'realpathSync',Object.assign((...args:Parameters<typeof realpath>)=>{calls.realpath++;return realpath(...args);},{native:realpath.native}));
  syncBuiltinESMExports();
  try{
    assert.equal(p.collect().bytes,0);
    // One look at each folder and at one page of 256 files. The rest belongs to the ledger and the profile.
    assert.ok(calls.lstat<folders+256+80,`lstat: ${calls.lstat}`);
    assert.ok(calls.realpath<30,`realpath: ${calls.realpath}`);
    assert.equal(calls.updates,0);assert.equal(calls.commits,1);
    // A new file in one folder saves that folder, not the other folders of the profile.
    const native=randomUUID();p.write([claude(native,'new')],join(p.folder,'project-3',native+'.jsonl'));
    calls.updates=0;assert.equal(p.collect().processed,1);
    assert.equal(p.events().length,folders*5+1);assert.ok(calls.updates<=3,`updates: ${calls.updates}`);
  }finally{t.mock.restoreAll();syncBuiltinESMExports();}
  const plans=[...queries].filter(sql=>/\bscan_files\b/.test(sql)&&!/^(INSERT|CREATE)/.test(sql)).flatMap(sql=>
    p.ledger.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row=>`${row.detail}: ${sql}`));
  assert.ok(plans.length>5);
  assert.deepEqual(plans.filter(plan=>/^(SCAN (f|scan_files)\b|SEARCH (f|scan_files) USING INDEX scan_source_path \(source=\?\):)/.test(plan)),[]);
});

test('the files with loss are listed again after any change to them, also by a version that keeps no list',t=>{
  const p=setup(t),lists=t.mock.method(DatabaseSync.prototype,'prepare');
  const searched=()=>{const count=lists.mock.calls.filter(call=>/loss>0 OR error>0/.test(String(call.arguments[0]))).length;lists.mock.resetCalls();return count;};
  p.write([claude(p.native,'kept')]);assert.equal(p.collect().loss,false);searched();
  assert.equal(p.collect().loss,false);assert.equal(searched(),0);
  appendFileSync(p.path,'{broken\n');
  let result=p.collect();
  assert.equal(result.loss,true);assert.deepEqual(result.problems.map(problem=>problem.path),[p.path]);assert.equal(searched(),1);
  result=p.collect();
  assert.deepEqual(result.problems.map(problem=>problem.path),[p.path]);assert.equal(searched(),0);
  const other=join(p.folder,randomUUID()+'.jsonl');p.write([claude(randomUUID(),'other')],other);assert.equal(p.collect().problems.length,1);
  // A collection of an older version finds the second file and leaves the list as it was.
  const list=p.ledger.metadata('files-with-loss')!;
  appendFileSync(other,'{broken\n');assert.equal(p.collect().problems.length,2);
  p.ledger.setMetadata('files-with-loss',list);searched();
  assert.deepEqual(p.collect().problems.map(problem=>problem.path).sort(),[p.path,other].sort());assert.equal(searched(),1);
  rmSync(p.path);rmSync(other);
  for(let i=0;i<2;i++)result=p.collect();
  assert.equal(result.loss,false);assert.deepEqual(result.problems,[]);
});

test('a previously initialized SQLite ledger retains its page size and full synchronization',t=>{
  const root=temporary(t);
  const db=new DatabaseSync(join(root,'usage.sqlite'));
  db.exec("PRAGMA page_size=4096; CREATE TABLE retained(value INTEGER); INSERT INTO retained VALUES(17)");
  db.close();
  const ledger=new UsageLedger(root);
  try {
    assert.equal(ledger.db.prepare('PRAGMA page_size').get()!.page_size,4096);
    assert.equal(ledger.db.prepare('PRAGMA synchronous').get()!.synchronous,2);
    assert.equal(ledger.db.prepare('SELECT value FROM retained').get()!.value,17);
  }finally{ledger.close();}
});

test('conversation restarts and inclusive overlap boundaries agree with every candidate window',t=>{
  const p=setup(t);
  p.write([claude(p.native,'check')]);p.collect();
  const value=p.events()[0];
  const intervals=p.ledger.transaction(()=>Array.from({length:96},(_,index)=>{
    const start=1000+(index*39)%220;
    const stop=start+index%5;
    const {id}=p.ledger.start({...p.work,id:randomUUID(),startedAt:start},p.owner,1);
    p.ledger.end(id,'stopped',stop);
    return {id,start,stop};
  }));
  const check=()=>p.ledger.transaction(()=>{
    for(let at=999;at<=1225;at++){
      const active=intervals.filter(v=>v.start<=at&&at<=v.stop);
      assert.equal(p.ledger.resolve({...value,at}).executionId,active.length===1?active[0].id:null,`at ${at}`);
    }
  },true);
  check();
  const update=p.ledger.start({...p.work,id:randomUUID(),startedAt:1100},p.owner,1);
  intervals.push({id:update.id,start:1100,stop:Number.MAX_SAFE_INTEGER});check();
  p.ledger.end(update.id,'stopped',1122);intervals.at(-1)!.stop=1122;
  check();
});

test('loading a distinct non-UUID spelling never duplicates an already indexed execution',t=>{
  const p=setup(t);
  p.write([claude(p.native,'check')]);p.collect();
  const event=p.events()[0];
  const upper=p.ledger.start({...p.work,nativeId:'Case'},p.owner,1);
  const lower=p.ledger.start({...p.work,id:randomUUID(),nativeId:'case'},p.owner,1);
  p.ledger.transaction(()=>{
    const found=(nativeId:string)=>p.ledger.resolve({...event,nativeId}).executionId;
    assert.equal(found('Case'),upper.id);assert.equal(found('case'),lower.id);assert.equal(found('Case'),upper.id);
  },true);
});

test('quota appends preserve historical and unrelated account reports but refresh equal-time and backdated samples',async t=>{
  const p=setup(t);
  p.write([claude(p.native,'request')]);p.collect();
  const sample=(at:number,accountId=p.owner.id)=>({id:randomUUID(),value:{at,accountId,accountName:p.owner.name,provider:p.owner.provider,status:'unknown' as const,windows:[]}});
  const selected={...query,accountId:p.owner.id};
  const first=await p.service.reportInWorker(query),filtered=await p.service.reportInWorker(selected);
  assert.equal(first.total.events,1);
  p.ledger.writeSamples([sample(1000,randomUUID())]);
  assert.equal((await p.service.reportInWorker(selected)).total,filtered.total);
  p.ledger.writeSamples([sample(1000)]);
  const one=await p.service.reportInWorker(selected);
  assert.equal(one.quotaSamples.length,1);
  p.ledger.writeSamples([sample(1000)]);
  assert.equal((await p.service.reportInWorker(selected)).quotaSamples.length,2);
  const historical=await p.service.reportInWorker(query);
  assert.equal(historical.quotaSamples.length,3);
  p.ledger.writeSamples([sample(query.to)]);
  assert.equal((await p.service.reportInWorker(query)).total,historical.total);
  p.ledger.writeSamples([sample(query.to+1),sample(500)]);
  assert.deepEqual(await p.service.reportInWorker(query),p.service.report(query));
  assert.deepEqual(await p.service.reportInWorker(selected),p.service.report(selected));
});

test('a quota append between the cache key and the report cannot leak into a shorter rolling window',async t=>{
  const p=setup(t);
  const service=new AnalyticsService(p.root,join(p.root,'entry'),()=>[],()=>[],()=>{});
  try{
    const first=service.reportInWorker({from:100,to:1501,rolling:true});
    p.ledger.writeSamples([{id:randomUUID(),value:{at:1500,accountId:p.owner.id,accountName:p.owner.name,provider:p.owner.provider,status:'unknown',windows:[]}}]);
    assert.equal((await first).quotaSamples.length,1);
    assert.equal((await service.reportInWorker({from:100,to:1500,rolling:true})).quotaSamples.length,0);
  }finally{await service.close();}
});

test('remote ledgerBusy handles busy/locked numeric, extended and string SQLite codes',()=>{
  for (const err of [
    { errcode: 5 },
    { errcode: 6 },
    { errcode: 261 },
    { errcode: 517 },
    { code: 'SQLITE_BUSY' },
    { code: 'SQLITE_LOCKED' },
    { code: 'SQLITE_BUSY_RECOVERY' },
    { code: 'SQLITE_BUSY_SNAPSHOT' },
    { errstr: 'database is locked' },
    { errstr: 'database table is locked' },
  ]) {
    assert.equal(remoteLedgerBusy(err), true, `expected busy for ${JSON.stringify(err)}`);
  }
  for (const err of [null, undefined, 'SQLITE_BUSY', { errcode: 1 }, { errcode: 19 }, { code: 'ENOENT' }, { errstr: 'disk I/O error' }]) {
    assert.equal(remoteLedgerBusy(err), false, `expected non-busy for ${JSON.stringify(err)}`);
  }
});

test('validated analytics reports skip redundant re-parsing and close drains retiring workers and serialized quota stops',async t=>{
  const p=setup(t);
  p.write([claude(p.native,'req-1')]);p.collect();
  const validatedQuery=markValidatedAnalyticsQuery({ ...query });
  const first=await p.service.reportInWorker(validatedQuery);
  assert.equal(isValidatedAnalyticsReport(first),true);
  const cached=await p.service.reportInWorker(validatedQuery);
  assert.equal(isValidatedAnalyticsReport(cached),true);

  const internals=p.service as unknown as {
    retiringWorkers:Set<Worker>;
    quotaWorker?:Worker;
    stopQuotaWorker():Promise<void>;
    terminateWorker(worker:Worker):Promise<void>;
  };
  let retiredTerminated=0,quotaTerminated=0;
  let releaseQuota!:()=>void;
  const quotaGate=new Promise<void>(resolve=>{releaseQuota=resolve;});
  const fakeRetiring={ once:()=>fakeRetiring, terminate: async()=>{ retiredTerminated++; return 0; } } as unknown as Worker;
  const fakeQuota={ once:()=>fakeQuota, terminate: async()=>{ await quotaGate; quotaTerminated++; return 0; } } as unknown as Worker;

  internals.retiringWorkers.add(fakeRetiring);
  internals.quotaWorker=fakeQuota;
  try{
    const firstStop=internals.stopQuotaWorker();
    const secondStop=internals.stopQuotaWorker();
    releaseQuota();
    await Promise.all([firstStop,secondStop]);
  }finally{releaseQuota();}
  assert.equal(quotaTerminated,1,'stopQuotaWorker must serialize termination of the same worker');
  assert.equal(internals.quotaWorker,undefined);

  await p.service.close();
  assert.equal(retiredTerminated,1,'close() must terminate tracked retiringWorkers once');
  assert.equal(internals.retiringWorkers.size,0);
});
