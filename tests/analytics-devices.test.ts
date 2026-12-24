import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { request } from 'node:http';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { setEnvironmentData } from 'node:worker_threads';
import { setTimeout as delay } from 'node:timers/promises';
import { localDeviceData, temporary } from './helpers';
import { eventRows, storeAsLegacy } from './legacy-ledger';
import { restore } from './stored-usage';
import { Store } from '../electron/store';
import { DeviceService } from '../electron/device-service';
import { AnalyticsService } from '../electron/analytics-service';
import { collectUsage } from '../electron/usage-collector';
import { UsageLedger, usageKey } from '../electron/usage-ledger';
import type { AnalyticsPage, AnalyticsPageRequest, UsageEvent } from '../shared/analytics';
const query={from:0,to:86400000,allDevices:true};
async function device(root: string, name: string, exporter = true, entry = join(process.cwd(), 'dist-electron/launcher.cjs')) {
  mkdirSync(root);
  const store = new Store(root), analytics = new AnalyticsService(root, entry, () => [], () => [], () => {});
  const service = new DeviceService(root, (id, label) => localDeviceData(store.state, [], id, label), () => analytics.refreshRemoteGrants(), true);
  analytics.attachDevices({ targets: () => service.analyticsTargets(), fetch: (id, query, signal) => service.fetchAnalytics(id, query, [], signal) });
  if (exporter) service.setAnalyticsExporter((query, id, name) => analytics.page(query, id, name));
  await service.configure({ enabled: true, name, address: '127.0.0.1', port: 0 });
  return { root, service, analytics };
}
async function pair(a:Awaited<ReturnType<typeof device>>,b:Awaited<ReturnType<typeof device>>) {b.service.createPairing();const snapshot=b.service.snapshot();await a.service.add('127.0.0.1',snapshot.port,snapshot.pairing!.code);await b.service.poll();await a.service.poll();}
function seed(root:string,n=1) {const ledger=new UsageLedger(root),origin=ledger.origin,native=randomUUID();ledger.transaction(()=>{ledger.setMetadata('collected-at','2000');for(let i=0;i<n;i++){const value:UsageEvent={id:usageKey(`claude:${native}:message-${i}`),origin,provider:'claude',nativeId:native,parentNativeId:null,requestId:`message-${i}`,at:1000+i,model:'claude-opus-4-6',accountId:randomUUID(),accountName:'Remote account',projectId:usageKey(`${origin}:private-project`),project:'Remote project',workId:null,executionId:randomUUID(),input:1000,output:100,cacheRead:0,cacheWrite:0,cacheWrite5m:0,cacheWrite1h:0,cacheWriteUnknown:0,contextTokens:1000,attribution:'confirmed'};ledger.event(value);}});ledger.close();return origin;}
const close=async(...items:Awaited<ReturnType<typeof device>>[])=>{for(const d of items)d.service.close();await Promise.all(items.flatMap(d=>[d.service.drain(),d.analytics.close()]));};
test('unfetched peers remain partial across bounded rounds and prior ranges cannot claim fresh coverage',async t=>{
  const root=temporary(t),targets=Array.from({length:17},(_,i)=>({id:randomUUID(),name:`Device ${i}`,online:true})),service=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{}),origins=new Map<string,string>(targets.map(value=>[value.id,randomUUID()]));
  service.attachDevices({targets:()=>targets,fetch:async(id)=>({version:1,deviceId:id,name:targets.find(value=>value.id===id)!.name,origin:origins.get(id)!,collectedAt:Date.now(),partial:false,events:[],next:null})});
  try{assert.equal(service.report(query).remote.filter(value=>value.status==='partial').length,17);await service.collectRemote(query,true);let report=service.report(query);assert.equal(report.partial,true);assert.equal(report.remote.filter(value=>value.status==='ready').length,16);await service.collectRemote(query,true);report=service.report(query);assert.equal(report.remote.filter(value=>value.status==='ready').length,17);assert.equal(report.partial,false);assert.equal(service.report({...query,to:2*86400000}).partial,true);}finally{await service.close();}
});
test('authenticated remote analytics paginate, persist and deduplicate; local-only analysis remains independent',async t=>{
  const root=temporary(t),a=await device(join(root,'a'),'A'),b=await device(join(root,'b'),'B');try {const origin=seed(b.root,303);await pair(a,b);await a.analytics.collectRemote(query,true);let report=a.analytics.report(query);assert.equal(report.total.events,300);assert.equal(report.remote[0].status,'partial');await a.analytics.collectRemote(query,true);report=a.analytics.report(query);assert.equal(report.total.events,303);assert.equal(report.remote[0].status,'ready');assert.equal(report.devices[0].label,'B');assert.equal(report.devices[0].key,origin);assert.equal(a.analytics.report({...query,allDevices:false}).total.events,0);await a.analytics.collectRemote(query,true);assert.equal(a.analytics.report(query).total.events,303);
    const fresh=new AnalyticsService(a.root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{});fresh.attachDevices({targets:()=>a.service.analyticsTargets(),fetch:(id,q,signal)=>a.service.fetchAnalytics(id,q,[],signal)});assert.equal(fresh.report(query).total.events,303);await fresh.close();assert.equal(JSON.stringify(report).includes(b.root),false);assert.equal(JSON.stringify(report).includes('Bearer'),false);
    seed(b.root);const widest={from:1,to:366*86400000+1,allDevices:true};await a.analytics.collectRemote(widest,true);await a.analytics.collectRemote(widest,true);assert.equal(a.analytics.report(widest).total.events,304);assert.equal(a.analytics.report(widest).partial,false);
  }finally{await close(a,b);}
});
test('authenticated analytics cannot claim the local origin or overwrite local requests, including unknown attribution',async t=>{
  const root=temporary(t),a=await device(join(root,'a'),'A'),b=await device(join(root,'b'),'B');
  try{
    const localOrigin=seed(a.root,2),remoteOrigin=seed(b.root),localLedger=new UsageLedger(a.root),locals=localLedger.events(query),unknown:UsageEvent={...locals[0],accountId:null,accountName:'계정 미확인',workId:null,executionId:null,attribution:'unknown'};
    localLedger.event(unknown,false,true);localLedger.close();locals[0]=unknown;
    const stored=()=>{const ledger=new UsageLedger(a.root);try{return eventRows(ledger.db);}finally{ledger.close();}},before=stored();
    await pair(a,b);
    b.service.setAnalyticsExporter((request,id,name)=>({...b.analytics.page(request,id,name),origin:localOrigin,events:locals.map(value=>({...value,input:999999})).sort((x,y)=>x.id.localeCompare(y.id)),next:null}));
    await a.analytics.collectRemote(query,true);assert.deepEqual(stored(),before);assert.equal(a.analytics.report({...query,allDevices:false}).total.events,2);const rejected=a.analytics.report(query);assert.equal(rejected.remote[0].status,'partial');assert.match(rejected.error!,/^B .*응답 형식/);
    let ledger=new UsageLedger(a.root);try{const remotes=JSON.parse(ledger.metadata('remote-devices')!),remote=remotes[0];assert.equal(remote.origin,null);assert.equal(remote.cursor,null);assert.equal(remote.revision,0);ledger.setMetadata('remote-devices',JSON.stringify([...remotes,{...remote,id:randomUUID(),origin:localOrigin,status:'revoked'}]));}finally{ledger.close();}
    b.service.setAnalyticsExporter((request,id,name)=>{const page=b.analytics.page(request,id,name);return {...page,events:[...page.events,...locals.map(value=>({...value,origin:remoteOrigin,input:999999,accountId:randomUUID(),executionId:randomUUID(),attribution:'confirmed' as const}))].sort((x,y)=>x.id.localeCompare(y.id)),next:null};});
    await a.analytics.collectRemote(query,true);assert.deepEqual(stored().filter(value=>value.remote===0),before);assert.equal(a.analytics.report(query).total.events,3);assert.equal(a.analytics.report({...query,allDevices:false}).total.events,2);assert.equal(a.analytics.report(query).remote[0].status,'ready');
    await a.analytics.collectRemote(query,true);assert.equal(a.analytics.report(query).total.events,3);ledger=new UsageLedger(a.root);try{assert.deepEqual(ledger.events({...query,allDevices:false}).sort((x,y)=>x.id.localeCompare(y.id)),locals.sort((x,y)=>x.id.localeCompare(y.id)));assert.equal(ledger.events(query).filter(value=>value.origin===remoteOrigin).length,1);}finally{ledger.close();}
  }finally{await close(a,b);}
});
test('authenticated peer origin ownership persists across ledger resets and refuses another peer without publishing its state',async t=>{
  const root=temporary(t),a=await device(join(root,'a'),'A'),b=await device(join(root,'b'),'B'),c=await device(join(root,'c'),'C');
  const given=(directory:string)=>{const ledger=new UsageLedger(directory);try{return ledger.pageRevision(query.from,query.to);}finally{ledger.close();}};
  try{
    const previousOrigin=seed(b.root,303),cOrigin=seed(c.root);await pair(a,b);await pair(a,c);await a.analytics.collectRemote(query,true);
    const bId=b.service.snapshot().id,cId=c.service.snapshot().id;let ledger=new UsageLedger(a.root),previousRemote:UsageEvent;
    try{previousRemote=ledger.events(query).find(value=>value.origin===previousOrigin)!;assert.ok(previousRemote);const remotes=JSON.parse(ledger.metadata('remote-devices')!),remote=remotes.find((value:{id:string})=>value.id===bId);assert.equal(remote.status,'partial');ledger.db.exec("DELETE FROM metadata WHERE key LIKE 'peer-owner:%'");const ambiguous=randomUUID();ledger.setMetadata('remote-devices',JSON.stringify([...remotes,{...remote,id:randomUUID(),origin:ambiguous,status:'revoked'},{...remote,id:randomUUID(),origin:ambiguous,status:'revoked'}]));ledger.setMetadata(`peer-revision:${ambiguous}`,'0');}finally{ledger.close();}
    renameSync(join(b.root,'usage.sqlite'),join(b.root,'usage.sqlite.before-reset'));const resetOrigin=seed(b.root);await a.analytics.collectRemote(query,true);assert.equal(a.analytics.report(query).total.events,2);assert.equal(a.analytics.report(query).remote.find(value=>value.id===bId)!.status,'ready');
    ledger=new UsageLedger(a.root);let before:unknown[];
    try{assert.equal(ledger.metadata(`peer-owner:${previousOrigin}`),bId);assert.equal(ledger.events(query).filter(value=>value.origin===previousOrigin).length,300);before=eventRows(ledger.db);}finally{ledger.close();}
    c.service.setAnalyticsExporter((request,id,name)=>({...c.analytics.page(request,id,name),origin:previousOrigin,events:[{...previousRemote,input:999999}],next:null,...(request.version===2?{revision:999,restart:false}:{})}));
    await a.analytics.collectRemote(query,true);ledger=new UsageLedger(a.root);try{assert.deepEqual(eventRows(ledger.db),before);const remote=JSON.parse(ledger.metadata('remote-devices')!).find((value:{id:string})=>value.id===cId);assert.equal(remote.origin,cOrigin);assert.equal(remote.revision,given(c.root));assert.equal(remote.cursor,null);assert.equal(remote.status,'partial');}finally{ledger.close();}assert.match(a.analytics.report(query).error!,/^C .*\(/);
    b.service.setAnalyticsExporter((request,id,name)=>({...b.analytics.page(request,id,name),origin:cOrigin,events:[],next:null,...(request.version===2?{revision:999,restart:false}:{})}));
    await a.analytics.collectRemote(query,true);ledger=new UsageLedger(a.root);try{assert.deepEqual(eventRows(ledger.db),before);const remote=JSON.parse(ledger.metadata('remote-devices')!).find((value:{id:string})=>value.id===bId);assert.equal(remote.origin,resetOrigin);assert.equal(remote.revision,given(b.root));assert.equal(remote.cursor,null);}finally{ledger.close();}
    a.service.revoke(bId);await a.analytics.collectRemote(query,true);assert.equal(a.analytics.report(query).total.events,1);ledger=new UsageLedger(a.root);try{assert.deepEqual(eventRows(ledger.db),before);assert.equal(ledger.metadata(`peer-owner:${previousOrigin}`),bId);}finally{ledger.close();}
  }finally{await close(a,b,c);}
});
test('a relay cannot replace a pinned direct device or correct its analytics under that device identity', async t => {
  const root=temporary(t),a=await device(join(root,'a'),'A'),b=await device(join(root,'b'),'Relay'),c=await device(join(root,'c'),'Pinned');
  try {
    const origin=seed(c.root);await pair(a,b);await pair(a,c);await pair(b,c);await a.service.poll();await a.analytics.collectRemote(query,true);
    const target=c.service.snapshot().id;
    const before=a.analytics.report(query).devices.find(row=>row.key===origin)!;assert.equal(before.input,1000);
    const wire=c.service.snapshot().devices.find(value=>value.local)!.data!,group=(b.service as any).groupData.bind(b.service);
    t.mock.method(b.service as any,'groupData',(viewer:string)=>({...group(viewer),relayed:[{data:{...wire,name:'Forged pinned device'},path:[target,b.service.snapshot().id],ageMs:0,online:true}]}));
    t.mock.method(b.service,'fetchAnalytics',async(id:string,input:AnalyticsPageRequest)=>{const page=c.analytics.page(input,id,'Forged pinned device');return {...page,events:page.events.map(event=>({...event,input:999999})),...(page.version===2?{revision:page.revision+1}:{})};});
    c.service.close();await a.service.poll();
    await a.analytics.collectRemote(query,true);
    assert.equal(a.analytics.report(query).devices.find(row=>row.key===origin)!.input,before.input);
    const pinned=a.service.snapshot().devices.find(value=>value.id===target)!;
    assert.equal(pinned.data!.name,'Pinned');assert.equal(pinned.via,undefined);assert.equal(pinned.online,false);
  }finally{await close(a,b,c);}
});
test('offline cached amounts are labeled and revoking a peer removes it from current aggregation',async t=>{const root=temporary(t),a=await device(join(root,'a'),'A'),b=await device(join(root,'b'),'B');try{seed(b.root);await pair(a,b);await a.analytics.collectRemote(query,true);b.service.close();await a.analytics.collectRemote(query,true);assert.equal(a.analytics.report(query).remote[0].status,'offline');assert.equal(a.analytics.report(query).total.events,1);const peer=a.service.snapshot().peers[0].id;a.service.revoke(peer);assert.equal(a.analytics.report(query).remote[0].status,'revoked');assert.equal(a.analytics.report(query).total.events,0);assert.equal(a.analytics.csv(query).includes('Remote account'),false);}finally{await close(a,b);}});
test('group relay exports only the target device own events and stops forwarding after route revocation',async t=>{const root=temporary(t),a=await device(join(root,'a'),'A'),b=await device(join(root,'b'),'B'),c=await device(join(root,'c'),'C');try{seed(c.root);await pair(a,b);await pair(b,c);await b.service.poll();await a.service.poll();const cid=c.service.snapshot().id;assert.ok(a.service.analyticsTargets().some(target=>target.id===cid));const page=await a.service.fetchAnalytics(cid,{version:1,from:0,to:86400000,cursor:null});assert.equal(page.deviceId,cid);assert.equal(page.events.length,1);assert.equal(JSON.stringify(page).includes(c.root),false);await a.analytics.collectRemote(query,true);assert.equal(a.analytics.report(query).total.events,1);b.service.revoke(cid);await b.service.poll();await a.service.poll();assert.equal(a.service.analyticsTargets().some(target=>target.id===cid),false);await assert.rejects(a.service.fetchAnalytics(cid,{version:1,from:0,to:86400000,cursor:null}));assert.equal(a.analytics.report(query).total.events,0);}finally{await close(a,b,c);}});
test('older peer analytics are explicitly unsupported without blocking local use or existing device sharing',async t=>{const root=temporary(t),a=await device(join(root,'a'),'A'),b=await device(join(root,'b'),'Old',false);try{seed(a.root);await pair(a,b);await a.analytics.collectRemote(query,true);assert.equal(a.analytics.report(query).remote[0].status,'unsupported');assert.equal(a.analytics.report(query).total.events,1);assert.equal(a.service.snapshot().devices.some(d=>d.name==='Old'),true);}finally{await close(a,b);}});
test('analytics endpoint rejects missing authorization, browser origin and unknown or repeated query fields',async t=>{const root=temporary(t),a=await device(join(root,'a'),'A'),b=await device(join(root,'b'),'B');try{await pair(a,b);const config=JSON.parse(readFileSync(join(a.root,'devices.json'),'utf8')),peer=config.peers[0],base=`/v3/analytics?version=1&from=0&to=86400000&cursor=&target=${peer.id}&trace=${config.id}`;
    const get=(path:string,headers:Record<string,string>)=>new Promise<number>((resolve,reject)=>{const req=request({hostname:'127.0.0.1',port:peer.port,path,headers},res=>{res.resume();res.on('end',()=>resolve(res.statusCode!));});req.on('error',reject);req.end();});
    assert.equal(await get(base,{}),401);assert.equal(await get(base,{Authorization:`Bearer ${peer.token}`,Origin:'http://untrusted.invalid'}),403);assert.equal(await get(base+'&secret=x',{Authorization:`Bearer ${peer.token}`}),400);assert.equal(await get(base+'&from=1',{Authorization:`Bearer ${peer.token}`}),400);assert.equal(await get(base,{Authorization:`Bearer ${peer.token}`}),200);
  }finally{await close(a,b);}
});

test('analysis pins the contributing device grant through report completion and CSV publication',async t=>{
  const directory=temporary(t),service=new AnalyticsService(directory,join(directory,'entry'),()=>[],()=>[],()=>{});
  const id=randomUUID(),other=randomUUID(),origin=randomUUID();
  let targets=[{id,name:'A',online:true,authorization:'first'},{id:other,name:'B',online:true,authorization:'another'}];
  service.attachDevices({targets:()=>targets,fetch:async()=>{throw new Error('offline');}});
  const ledger=new UsageLedger(directory);
  ledger.setMetadata('remote-devices',JSON.stringify([{id,name:'A',authorization:'first',status:'ready',fetchedAt:1000,origin,from:0,to:86400000,cursor:null}]));
  ledger.close();
  try{
    const verify=service.csvAuthorization({...query,origin}),pending=service.reportInWorker(query);
    targets=targets.slice(0,1);
    verify();
    await assert.rejects(pending,/권한/);
    targets=[{...targets[0],authorization:'repaired'}];
    assert.throws(verify,/권한/);
    const local=service.csvAuthorization({...query,allDevices:false});
    targets=[];
    local();
    assert.equal(service.report(query).partial,false);
  }finally{await service.close();}
});

test('completed v3 ranges check for changes without replay and publish current source coverage',async t=>{
  const root=temporary(t),peer=join(root,'peer'),viewer=join(root,'viewer');mkdirSync(peer);mkdirSync(viewer);
  const id=randomUUID(),problems:string[]=[],remote=new AnalyticsService(peer,'',()=>[],()=>[],()=>{},()=>problems);
  const local=new AnalyticsService(viewer,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{}),counts:number[]=[];
  local.attachDevices({targets:()=>[{id,name:'P',online:true}],fetch:async(_id,q)=>{const page=remote.page(q,id,'P');counts.push(page.events.length);return page;}});
  try{
    await local.collectRemote(query,true);
    assert.equal(local.report(query).remote[0].status,'partial');
    seed(peer,303);
    for(let i=0;i<3;i++)await local.collectRemote(query,true);
    assert.deepEqual(counts,[0,300,3,0]);assert.equal(local.report(query).remote[0].status,'ready');
    problems.push('local fixture source missing');
    await local.collectRemote(query,true);
    assert.equal(local.report(query).remote[0].status,'partial');assert.equal(counts.at(-1),0);
    seed(peer,1);problems.length=0;
    await local.collectRemote(query,true);
    seed(peer,1);
    // The pass under way goes on, then a new one reads the changes it could have missed.
    await local.collectRemote(query,true);assert.ok(counts.at(-1)!<300);
    await local.collectRemote(query,true);await local.collectRemote(query,true);
    assert.deepEqual(counts.slice(-2),[300,5]);assert.equal(local.report(query).total.events,305);
  }finally{await local.close();await remote.close();}
});

test('a finished revision withdraws moved requests from the old range and restores the source values in the new range',async t=>{
  const root=temporary(t),peer=join(root,'peer'),viewer=join(root,'viewer');mkdirSync(peer);mkdirSync(viewer);
  const id=randomUUID(),source=new AnalyticsService(peer,'',()=>[],()=>[],()=>{}),receiver=new AnalyticsService(viewer,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{});
  receiver.attachDevices({targets:()=>[{id,name:'Peer',online:true}],fetch:async(_id,q)=>source.page(q,id,'Peer')});
  try{
    seed(peer);let ledger=new UsageLedger(peer);
    const original=ledger.events(query)[0];
    const late={...original,id:usageKey('moving'),at:86400000+1500};
    ledger.event(late);ledger.close();
    const later={from:86400000,to:2*86400000,allDevices:true};
    await receiver.collectRemote(later,true);assert.equal(receiver.report(later).total.events,1);
    ledger=new UsageLedger(peer);ledger.event({...late,at:500},false,true);ledger.close();
    await receiver.collectRemote(later,true);
    assert.equal(receiver.report(later).total.events,0);
    const retained=new UsageLedger(viewer);assert.ok(eventRows(retained.db).some(row=>row.id===late.id));retained.close();
    await receiver.collectRemote(query,true);assert.equal(receiver.report(query).total.events,2);
    assert.equal(receiver.report(later).total.events,0);
  }finally{await receiver.close();await source.close();}
});

test('a peer drops the requests its source corrected, even while the source has an unreadable record',async t=>{
  const root=temporary(t),viewer=join(root,'viewer'),id=randomUUID();mkdirSync(viewer);
  const {ledger:peer,source:profile}=restore(root,'a Claude fork repeats the responses of its source');
  writeFileSync(join(root,'profile','projects','project','broken.jsonl'),'{"type":"assistant",\n');
  let ledger=new UsageLedger(peer);ledger.setMetadata('collected-at','2000');ledger.setMetadata('collection-loss','true');ledger.close();
  const source=new AnalyticsService(peer,'',()=>[],()=>[],()=>{}),receiver=new AnalyticsService(viewer,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{});
  receiver.attachDevices({targets:()=>[{id,name:'Peer',online:true}],fetch:async(_id,q)=>source.page(q,id,'Peer')});
  try{
    await receiver.collectRemote(query,true);assert.equal(receiver.report(query).total.events,7);
    ledger=new UsageLedger(peer);
    try{while(collectUsage(ledger,[profile()]).pending);assert.equal(ledger.metadata('collection-loss'),'true');}finally{ledger.close();}
    await receiver.collectRemote(query,true);
    assert.equal(receiver.report(query).total.events,4);assert.equal(receiver.report(query).remote[0].status,'partial');
  }finally{await receiver.close();await source.close();}
});

test('source exclusions persist across restart and a received timestamp does not stand in for source collection',async t=>{
  const root=temporary(t),peer=join(root,'peer'),viewer=join(root,'viewer');mkdirSync(peer);mkdirSync(viewer);
  let source=new AnalyticsService(peer,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{},()=>['unavailable fixture']);
  const receiver=new AnalyticsService(viewer,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{}),id=randomUUID();
  receiver.attachDevices({targets:()=>[{id,name:'P',online:true}],fetch:async(_id,q)=>source.page(q,id,'P')});
  try{
    await source.collect();assert.equal(source.report(query).partial,true);await source.close();
    source=new AnalyticsService(peer,'',()=>[],()=>[],()=>{});
    assert.equal(source.report(query).partial,true);
    await receiver.collectRemote(query,true);
    const remote=receiver.report(query).remote[0];
    assert.equal(remote.status,'partial');assert.ok(remote.collectedAt&&remote.fetchedAt&&remote.fetchedAt>=remote.collectedAt);
  }finally{await source.close();await receiver.close();}
});

test('a new grant for the same device must authenticate its origin before cached rows are visible',async t=>{
  const root=temporary(t),peer=join(root,'peer'),viewer=join(root,'viewer');mkdirSync(peer);mkdirSync(viewer);seed(peer);
  const source=new AnalyticsService(peer,'',()=>[],()=>[],()=>{}),receiver=new AnalyticsService(viewer,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{});
  const id=randomUUID();let authorization='first',online=true;
  receiver.attachDevices({targets:()=>[{id,name:'Peer',online,authorization}],fetch:async(_id,q)=>{if(!online)throw Error('offline');return source.page(q,id,'Peer');}});
  try{
    await receiver.collectRemote(query,true);assert.equal(receiver.report(query).total.events,1);
    authorization='second';online=false;
    assert.equal(receiver.report(query).total.events,0);assert.equal(receiver.csv(query).includes('Remote account'),false);
    await receiver.collectRemote(query,true);assert.equal(receiver.report(query).total.events,0);
    online=true;await receiver.collectRemote(query,true);assert.equal(receiver.report(query).total.events,1);
  }finally{await receiver.close();await source.close();}
});

test('CSV publication pins an authenticated origin across a same-grant ledger reset',async t=>{
  const root=temporary(t),id=randomUUID(),service=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{});
  let origin=randomUUID();
  service.attachDevices({targets:()=>[{id,name:'P',online:true,authorization:'current'}],fetch:async()=>({version:1,deviceId:id,origin,name:'P',collectedAt:1000,partial:false,events:[],next:null})});
  try{
    await service.collectRemote(query,true);
    const verify=service.csvAuthorization({...query,origin});verify();
    origin=randomUUID();await service.collectRemote(query,true);
    assert.throws(verify,/권한/);service.csvAuthorization({...query,origin})();
  }finally{await service.close();}
});

test('a timed-out remote collection rotates past four unresponsive peers and drains on close',async t=>{
  const root=temporary(t),entry=join(process.cwd(),'dist-electron/launcher.cjs');
  const service=new AnalyticsService(root,entry,()=>[],()=>[],()=>{});
  const targets=Array.from({length:6},(_,index)=>({id:randomUUID(),name:String(index),online:true}));
  const origins=new Map<string,string>(targets.map(target=>[target.id,randomUUID()]));
  const started:string[]=[];
  let fourStarted!:()=>void;
  const held=new Promise<void>(resolve=>{fourStarted=resolve;});
  let hold=true;
  service.attachDevices({targets:()=>targets,fetch:async id=>{
    started.push(id);
    if(hold){
      if(started.length===4)fourStarted();
      return new Promise(()=>{});
    }
    return {version:1,deviceId:id,name:'Peer',origin:origins.get(id)!,collectedAt:1000,partial:false,events:[],next:null};
  }});
  t.mock.timers.enable({apis:['setTimeout']});
  try {
    const round=service.collectRemote(query,true);
    await held;
    assert.deepEqual(started,targets.slice(0,4).map(target=>target.id));
    t.mock.timers.tick(9001);
    await round;
    assert.equal(started.length,4);
    const ledger=new UsageLedger(root);
    try{assert.equal(ledger.metadata('remote-index'),'4');}finally{ledger.close();}
    hold=false;
    await service.collectRemote(query,true);
    assert.deepEqual(started.slice(4,6),targets.slice(4).map(target=>target.id));
    assert.equal(service.report(query).remote.filter(peer=>peer.status==='ready').length,6);
  }finally{await service.close();}
});

test('revoking a paired device during an actual remote event write hides both cached and in-flight data', async t => {
  const root = temporary(t), workerKey = randomUUID();
  const gate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  setEnvironmentData(workerKey, gate.buffer);
  t.after(() => setEnvironmentData(workerKey, undefined));

  // Pause inside SQLite's first new remote row, after the insert and before the page transaction commits.
  writeFileSync(join(root, 'usage-worker.cjs'), `
    const { workerData, getEnvironmentData } = require('node:worker_threads');
    if (workerData.task === 'remote') {
      const { DatabaseSync } = require('node:sqlite');
      const exec = DatabaseSync.prototype.exec;
      const gate = new Int32Array(getEnvironmentData(${JSON.stringify(workerKey)}));
      DatabaseSync.prototype.exec = function(sql) {
        if (sql === 'BEGIN IMMEDIATE' && Atomics.load(gate, 0) === 1) {
          DatabaseSync.prototype.exec = exec;
          this.function('pause_owned_import', () => {
            if (Atomics.compareExchange(gate, 0, 1, 2) === 1) {
              if (Atomics.wait(gate, 0, 2, 15000) === 'timed-out') {
                Atomics.store(gate, 0, -1);
                throw Error('Remote import gate timed out');
              }
            }
            return 0;
          });
          exec.call(this, 'CREATE TEMP TRIGGER hold_owned_import AFTER INSERT ON events WHEN (SELECT remote FROM event_scopes WHERE id = NEW.scope) = 1 BEGIN SELECT pause_owned_import(); END');
        }
        return exec.call(this, sql);
      };
    }
    require(${JSON.stringify(join(process.cwd(), 'dist-electron/usage-worker.cjs'))});
  `);
  const viewer = await device(join(root, 'viewer'), 'Viewer', true, join(root, 'launcher.cjs'));
  const source = await device(join(root, 'source'), 'Peer');
  const id = source.service.snapshot().id;
  let collecting: Promise<void> | undefined;
  const release = () => { Atomics.store(gate, 0, 3); Atomics.notify(gate, 0); };
  async function verifyHidden() {
    const [report, csv] = await Promise.all([viewer.analytics.reportInWorker(query), viewer.analytics.csvInWorker(query)]);
    assert.equal(report.total.events, 0);
    assert.ok(!csv.includes('Remote account'));
  }
  function persistedPage(origin: string) {
    const ledger = new UsageLedger(viewer.root);
    try {
      return {
        rows: eventRows(ledger.db).filter(row => row.remote && row.origin === origin).length,
        revision: ledger.metadata(`peer-revision:${origin}`),
      };
    } finally { ledger.close(); }
  }
  try {
    await pair(viewer, source);
    const origin = seed(source.root);
    await viewer.analytics.collectRemote(query, true);
    assert.equal((await viewer.analytics.reportInWorker(query)).total.events, 1);
    assert.ok((await viewer.analytics.csvInWorker(query)).includes('Remote account'));

    const before = persistedPage(origin);
    assert.equal(before.rows, 1);
    assert.ok(Number(before.revision) > 0);
    seed(source.root);
    Atomics.store(gate, 0, 1);
    collecting = viewer.analytics.collectRemote(query, true);
    const deadline = performance.now() + 10000;
    while (Atomics.load(gate, 0) !== 2 && performance.now() < deadline) await delay(5);
    assert.equal(Atomics.load(gate, 0), 2, 'SQLite entered the remote row trigger');

    viewer.service.revoke(id);
    assert.equal(viewer.service.analyticsTargets().length, 0);
    await verifyHidden();
    assert.equal(Atomics.load(gate, 0), 2, 'revoked reports returned before the write resumed');
    release();
    await collecting;
    await verifyHidden();
    assert.deepEqual(persistedPage(origin), before, 'the revoked page and revision rolled back together');

    await pair(viewer, source);
    await verifyHidden();
    await viewer.analytics.collectRemote(query, true);
    assert.equal((await viewer.analytics.reportInWorker(query)).total.events, 2);
  } finally {
    release();
    await collecting;
    await close(viewer, source);
  }
});

test('a rebuilt source can send the same IDs and withdraw them without hiding another origin',async t=>{
  const root=temporary(t),peer=join(root,'peer'),viewer=join(root,'viewer');mkdirSync(peer);mkdirSync(viewer);
  const id=randomUUID(),other=randomUUID(),otherOrigin=randomUUID();
  const source=new AnalyticsService(peer,'',()=>[],()=>[],()=>{}),receiver=new AnalyticsService(viewer,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{});
  const targets=[{id,name:'Peer',online:true}];
  seed(peer,3);
  let ledger=new UsageLedger(peer);
  const originals=ledger.events(query);ledger.close();
  receiver.attachDevices({targets:()=>targets,fetch:async(target,request)=>target===id?source.page(request,id,'Peer'):{
    version:3,origin:otherOrigin,revision:1,restart:false,unchanged:false,name:'Other',deviceId:other,collectedAt:2,partial:false,
    events:[{...originals[0],origin:otherOrigin,input:125}],next:null,
  }});
  try{
    await receiver.collectRemote(query,true);
    assert.equal(receiver.report(query).total.events,3);
    renameSync(join(peer,'usage.sqlite'),join(peer,'before'));
    ledger=new UsageLedger(peer);
    const origin=ledger.origin;
    for(const row of originals)ledger.event({...row,origin,input:200});
    ledger.setMetadata('collected-at','1234');ledger.close();
    await receiver.collectRemote(query,true);
    assert.equal(receiver.report(query).total.input,600);
    assert.equal(receiver.csv(query).split('\r\n').length,4);
    assert.equal(receiver.csv(query).includes(originals[0].origin),false);
    targets.push({id:other,name:'Other',online:true});
    await receiver.collectRemote(query,true);
    assert.equal(receiver.report(query).total.events,3);
    ledger=new UsageLedger(viewer);
    try{
      ledger.transaction(()=>ledger.recordPeerPage(id,origin,query.from,query.to,4,null,[],null));
      ledger.transaction(()=>ledger.recordPeerPage(other,otherOrigin,query.from,query.to,1,null,[originals[0]],null));
      assert.equal(ledger.events(query,10,[origin]).length,0);
      assert.equal(ledger.events(query,10,[otherOrigin])[0].input,125);
    }finally{ledger.close();}
    assert.equal(receiver.report(query).total.input,125);
  }finally{await source.close();await receiver.close();}
});

test('a peer that keeps working is read to the end and its changes follow in the next pass',async t=>{
  const root=temporary(t),id=randomUUID(),peer=join(root,'peer'),viewer=join(root,'viewer');mkdirSync(peer);mkdirSync(viewer);
  const entry=join(process.cwd(),'dist-electron/launcher.cjs'),sizes:number[]=[];
  const source=new AnalyticsService(peer,entry,()=>[],()=>[],()=>{}),receiver=new AnalyticsService(viewer,entry,()=>[],()=>[],()=>{});
  receiver.attachDevices({targets:()=>[{id,name:'Peer',online:true}],fetch:async(_id,request)=>{const page=source.page(request,id,'Peer');sizes.push(page.events.length);return page;}});
  const collect=async(work?:()=>void)=>{await receiver.collectRemote(query,true);work?.();const report=receiver.report(query);return [report.total.events,report.remote[0].status];};
  const remove=()=>{const ledger=new UsageLedger(peer);ledger.transaction(()=>{ledger.db.exec('DELETE FROM events WHERE id=(SELECT MAX(id) FROM events)');ledger.setMetadata('origin-revision',String(ledger.revision()+1));});ledger.close();};
  seed(peer,850);
  try{
    // Every round finds that the peer recorded another request since the last page.
    await collect(()=>seed(peer));await collect(()=>seed(peer));
    const [events,status]=await collect(()=>seed(peer));
    assert.ok(Number(events)>=850);assert.equal(status,'ready');
    for(let i=0;i<4;i++)await collect();
    assert.deepEqual(await collect(),[853,'ready']);
    assert.equal(sizes.at(-1),0);
    // A row that disappears before the pass reaches it is no longer counted.
    seed(peer);await collect(remove);
    for(let i=0;i<3;i++)await collect();
    assert.deepEqual(await collect(),[853,'ready']);
  }finally{await receiver.close();await source.close();}
});

// A device whose ledger can go back to an earlier copy, and another one that reads it.
function restorable(t:TestContext) {
  const root=temporary(t),id=randomUUID(),peer=join(root,'peer'),viewer=join(root,'viewer'),backup=join(root,'backup');mkdirSync(peer);mkdirSync(viewer);
  const source=new AnalyticsService(peer,'',()=>[],()=>[],()=>{}),receiver=new AnalyticsService(viewer,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{});
  const grant={authorization:'first'},read=<T>(directory:string,get:(ledger:UsageLedger)=>T)=>{const ledger=new UsageLedger(directory);try{return get(ledger);}finally{ledger.close();}};
  receiver.attachDevices({targets:()=>[{id,name:'Peer',online:true,...grant}],fetch:async(_id,request)=>source.page(request,id,'Peer')});
  return {root,peer,viewer,id,source,receiver,grant,
    save(){rmSync(backup,{recursive:true,force:true});cpSync(peer,backup,{recursive:true});},
    restore(){rmSync(peer,{recursive:true});cpSync(backup,peer,{recursive:true});},
    // Reads until the ledger of the peer is complete and compares what counts on both sides.
    async matches(rounds=1){
      for(let i=0;i<rounds;i++)await receiver.collectRemote(query,true);
      const report=receiver.report(query);
      assert.equal(report.error,undefined);assert.equal(report.remote[0].status,'ready');
      const {origin,ids}=read(peer,ledger=>({origin:ledger.origin,ids:ledger.events(query).map(event=>event.id).sort()}));
      assert.equal(report.total.events,ids.length);
      assert.deepEqual(read(viewer,ledger=>ledger.events(query,1000,[origin]).map(event=>event.id).sort()),ids);
    },
    async close(){await receiver.close();await source.close();}};
}

test('a peer that went back to a backup is read again, also when it recorded as much as before',async t=>{
  const p=restorable(t);
  try{
    seed(p.peer,5);await p.matches();p.save();
    seed(p.peer,20);await p.matches();
    p.restore();await p.matches();
    seed(p.peer,3);await p.matches();
    // Nothing was read between going back and recording the same number of requests, or more.
    for(const recorded of [3,20]){p.restore();seed(p.peer,recorded);await p.matches();}
    p.restore();p.grant.authorization='second';await p.matches();
    // Going back in the middle of a longer reading.
    seed(p.peer,601);await p.receiver.collectRemote(query,true);
    assert.equal(p.receiver.report(query).remote[0].status,'partial');
    p.restore();seed(p.peer,2);await p.matches(3);
  }finally{await p.close();}
});

test('a peer that starts a new ledger and later returns to the old one is read from the ledger it has',async t=>{
  const p=restorable(t);
  try{
    seed(p.peer,5);await p.matches();p.save();seed(p.peer,2);await p.matches();
    rmSync(p.peer,{recursive:true});mkdirSync(p.peer);seed(p.peer,3);await p.matches();
    p.restore();await p.matches();
  }finally{await p.close();}
});

test('a late reply of a peer cannot undo a newer one, while its next reply can go back',async t=>{
  const root=temporary(t),id=randomUUID(),origin=randomUUID(),entry=join(process.cwd(),'dist-electron/launcher.cjs');
  const row=(input:number):UsageEvent=>({id:usageKey('shared'),origin,provider:'claude',nativeId:randomUUID(),parentNativeId:null,requestId:'message',at:1000,model:'claude-opus-4-6',accountId:null,accountName:'계정 미확인',projectId:usageKey('project'),project:'Project',workId:null,executionId:null,input,output:0,cacheRead:0,cacheWrite:0,cacheWrite5m:0,cacheWrite1h:0,cacheWriteUnknown:0,contextTokens:input,attribution:'unknown'});
  // Versions up to 0.3.38 count their changes, so the number of a restored ledger is lower.
  const page=(revision:number)=>({version:3 as const,deviceId:id,name:'Peer',origin,collectedAt:2000,partial:false,revision,restart:false,unchanged:false,events:[row(revision)],next:null});
  const reader=(fetch:()=>Promise<AnalyticsPage>)=>{const service=new AnalyticsService(root,entry,()=>[],()=>[],()=>{});service.attachDevices({targets:()=>[{id,name:'Peer',online:true}],fetch});return service;};
  let answer!:(page:AnalyticsPage)=>void,asked!:()=>void;
  const waiting=new Promise<void>(resolve=>{asked=resolve;}),late=new Promise<AnalyticsPage>(resolve=>{answer=resolve;});
  let revision=10;
  const usual=reader(async()=>page(revision)),slow=reader(()=>{asked();return late;});
  try{
    await usual.collectRemote(query,true);assert.equal(usual.report(query).total.input,10);
    const round=slow.collectRemote(query,true);await waiting;
    revision=25;await usual.collectRemote(query,true);assert.equal(usual.report(query).total.input,25);
    answer(page(8));await round;
    assert.equal(usual.report(query).total.input,25);assert.match(slow.report(query).error!,/이전 기기 분석 보정 응답입니다/);
    revision=8;await usual.collectRemote(query,true);
    assert.equal(usual.report(query).total.input,8);assert.equal(usual.report(query).remote[0].status,'ready');
  }finally{await usual.close();await slow.close();}
});

test('page reader keeps its place through unrelated writes and relevant corrections',async t=>{
  const root=temporary(t),id=randomUUID(),source=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{});
  const origin=seed(root,601),ledger=new UsageLedger(root);
  const sample=ledger.events(query,1)[0],range={from:500,to:2000};
  try{
    let cursor:string|null=null,revision:number|undefined;
    for(const count of [300,300,1]){
      const page:ReturnType<AnalyticsService['page']>=await source.pageInWorker({version:3,...range,cursor,revision,knownOrigin:origin},id,'Peer');
      assert.ok(page.version===3);
      assert.equal(page.events.length,count);
      assert.equal(page.restart,false);
      cursor=page.next;revision=page.revision;
      ledger.event({...sample,id:usageKey(randomUUID()),at:2001});
    }
    assert.equal(cursor,null);
    const quiet=await source.pageInWorker({version:3,...range,cursor,revision,knownOrigin:origin,completed:true},id,'Peer');
    assert.ok(quiet.version===3&&quiet.unchanged);
    ledger.event({...sample,at:100},false,true);
    const later=await source.pageInWorker({version:3,...range,cursor:sample.id,revision,knownOrigin:origin},id,'Peer');
    assert.ok(later.version===3&&!later.restart&&later.revision!==revision&&later.events.every(value=>value.id>sample.id));
    const replaced=await source.pageInWorker({version:3,...range,cursor:sample.id,revision,knownOrigin:randomUUID()},id,'Peer');
    assert.ok(replaced.version===3&&replaced.restart);
  }finally{ledger.close();await source.close();}
});

test('local reports and CSV skip malformed peer state and an empty remote round does not set collecting',async t=>{
  const root=temporary(t),service=new AnalyticsService(root,join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{});
  seed(root,1);
  service.attachDevices({targets:()=>[],fetch:async()=>{throw Error('unused');}});
  try{
    const round=service.collectRemote(query);
    assert.equal((await service.reportInWorker(query)).collecting,false);
    await round;
    const ledger=new UsageLedger(root);
    ledger.setMetadata('remote-devices','invalid');ledger.close();
    const local={...query,allDevices:false};
    assert.equal((await service.reportInWorker(local)).total.events,1);
    assert.equal((await service.csvInWorker(local)).split('\r\n').length,2);
    assert.throws(()=>service.report(query),/손상/);
  }finally{await service.close();}
});

test('a forced new period waits for the active period, and offline history keeps its source timestamp',async t=>{
  const service=new AnalyticsService(temporary(t),join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{});
  const id=randomUUID(),origin=randomUUID(),starts:number[]=[];
  let release!:()=>void,online=true;
  const held=new Promise<void>(resolve=>{release=resolve;});
  service.attachDevices({targets:()=>[{id,name:'Peer',online}],fetch:async(_id,input)=>{
    starts.push(input.from);await held;
    if(!online)throw Error('offline');
    return {version:1,deviceId:id,origin,name:'Peer',collectedAt:2500,partial:false,events:[],next:null};
  }});
  const later={...query,from:query.to,to:query.to*2};
  try{
    const first=service.collectRemote(query,true),second=service.collectRemote(later,true);
    assert.notEqual(first,second);
    assert.equal(service.collectRemote(later,true),second);
    release();await Promise.all([first,second]);
    assert.deepEqual(starts,[0,query.to]);
    assert.equal(service.report(later).remote[0].status,'ready');
    online=false;await service.collectRemote(later,true);
    const remote=service.report(later).remote[0];
    assert.equal(remote.status,'offline');
    assert.equal(remote.collectedAt,2500);
  }finally{release();await service.close();}
});

test('an interrupted tail loses ready status and leads the next collection round',async t=>{
  const service=new AnalyticsService(temporary(t),join(process.cwd(),'dist-electron/launcher.cjs'),()=>[],()=>[],()=>{});
  const targets=Array.from({length:12},(_,i)=>({id:randomUUID(),name:String(i),online:true}));
  const origins=new Map<string,string>(targets.map(target=>[target.id,randomUUID()]));
  let held=false,release!:()=>void;
  const allStarted=new Promise<void>(resolve=>{release=resolve;}),starts:string[]=[];
  service.attachDevices({targets:()=>targets,fetch:async id=>{
    starts.push(id);
    if(held&&targets.slice(8).some(peer=>peer.id===id)){
      if(starts.length===targets.length)release();
      return new Promise(()=>{});
    }
    return {version:1,deviceId:id,origin:origins.get(id)!,name:'Peer',collectedAt:1,partial:false,events:[],next:null};
  }});
  t.mock.timers.enable({apis:['setTimeout']});
  try{
    await service.collectRemote(query,true);
    starts.length=0;held=true;
    const round=service.collectRemote(query,true);
    await allStarted;t.mock.timers.tick(9001);
    await round;
    const interrupted=service.report(query).remote.filter(r=>r.status==='partial');
    assert.deepEqual(interrupted.map(r=>r.id),targets.slice(8).map(r=>r.id));
    starts.length=0;held=false;
    await service.collectRemote(query,true);
    assert.deepEqual(starts.slice(0,4),targets.slice(8).map(r=>r.id));
    assert.ok(service.report(query).remote.every(r=>r.status==='ready'));
  }finally{await service.close();}
});

test('v4 migration preserves rows and only retires the owning origin',t=>{
  const root=temporary(t),id=randomUUID(),origin=randomUUID();
  seed(root);
  let ledger=new UsageLedger(root);
  const local=ledger.events(query)[0],remote={...local,id:usageKey('peer'),origin};
  ledger.importRemote([remote],origin,1,3,id);
  storeAsLegacy(ledger.db,4);
  ledger.db.exec('INSERT INTO peer_retired SELECT id FROM events WHERE remote=1');
  ledger.close();
  ledger=new UsageLedger(root);
  try{
    assert.deepEqual(ledger.events(query),[local]);
    const newer={...remote,origin:randomUUID(),input:123};
    ledger.importRemote([newer],newer.origin,1,3,randomUUID());
    assert.deepEqual(ledger.events(query,20,[origin]),[local]);
    assert.equal(ledger.events(query,20,[newer.origin]).find(event=>event.id===remote.id)?.input,123);
    assert.equal(ledger.db.prepare('SELECT count(*) AS n FROM events').get()?.n,3);
  }finally{ledger.close();}
});

test('legacy owner reservations are batched without a peer lookup per known device',t=>{
  const ledger=new UsageLedger(temporary(t));
  const peers=Array.from({length:127},()=>({id:randomUUID(),origin:randomUUID()}));
  const metadata=t.mock.method(ledger,'metadata');
  try{
    for(const peer of peers.slice(0,16))ledger.importRemote([],peer.origin,1,3,peer.id,peers);
    const reads=metadata.mock.calls.filter(call=>String(call.arguments[0]).startsWith('peer-owner:')).length;
    assert.equal(reads,16);
    for(const peer of peers)assert.equal(ledger.metadata('peer-owner:'+peer.origin),peer.id);
  }finally{ledger.close();}
});

test('alternating fresh relay status does not reset a healthy analytics route',async t=>{
  const root=temporary(t),viewer=await device(join(root,'viewer'),'Viewer'),a=await device(join(root,'a'),'A'),
    b=await device(join(root,'b'),'B'),source=await device(join(root,'source'),'Source');
  try{
    seed(source.root,301);
    for (const [left, right] of [[viewer, a], [viewer, b], [a, source], [b, source]]) {
      try { await pair(left, right); }
      catch (cause) { throw new Error(`Relay fixture setup failed: ${left.service.snapshot().name} → ${right.service.snapshot().name}`, { cause }); }
    }
    const target=source.service.snapshot().id,grants=new Set<string>();
    const pages = t.mock.method(source.analytics, 'page');
    for (const [step, relay] of [a, b, a].entries()) {
      await relay.service.poll();
      await viewer.service.poll();
      const observed = viewer.service.snapshot().devices.find(peer => peer.id === target);
      assert.equal(observed?.via, relay.service.snapshot().name);
      const route = viewer.service.analyticsTargets().find(peer => peer.id === target);
      assert.ok(route?.online);
      grants.add(route.authorization);
      await viewer.analytics.collectRemote(query,true);
      assert.equal(viewer.analytics.report(query).total.events, step === 0 ? 300 : 301);
    }
    assert.equal(grants.size,1);
    assert.deepEqual(pages.mock.calls.map(call => call.arguments[0].cursor !== null), [false, true, false]);
    const final = pages.mock.calls[2].arguments[0];
    assert.ok(final.version === 3 && final.completed);
    viewer.service.remove(a.service.snapshot().id);
    viewer.service.remove(b.service.snapshot().id);
    assert.equal(viewer.analytics.report(query).total.events,0);
  }finally{await close(viewer,a,b,source);}
});

/** Receives one event of a device over the second of two relays. Then the first relay and the device go offline. */
async function receivedOverSecondRelay(root:string){
  const viewer=await device(join(root,'viewer'),'Viewer'),source=await device(join(root,'source'),'Source'),id=(value:typeof viewer)=>value.service.snapshot().id;
  const [first,second]=[await device(join(root,'a'),'A'),await device(join(root,'b'),'B')].sort((a,b)=>id(a)<id(b)?-1:1);
  seed(source.root);
  for(const [left,right] of [[viewer,first],[viewer,second],[first,source],[second,source]])await pair(left,right);
  const poll=async()=>{for(const value of [first,second,viewer])await value.service.poll();};
  const events=()=>viewer.analytics.report(query).total.events,status=()=>viewer.analytics.report(query).remote.find(peer=>peer.id===id(source))?.status;
  await poll();await viewer.analytics.collectRemote(query,true);
  first.service.close();await viewer.service.poll();await viewer.analytics.collectRemote(query,true);
  assert.deepEqual([events(),status()],[1,'ready']);
  source.service.close();await poll();
  return {viewer,source,first,second,id,poll,events,status};
}

test('usage received from a device behind two relays stays in the total when every route is offline',async t=>{
  const {viewer,source,first,second,events,status}=await receivedOverSecondRelay(temporary(t));
  try{
    second.service.close();await viewer.service.poll();
    for(let round=0;round<2;round++){
      await viewer.analytics.collectRemote(query,true);
      assert.deepEqual([events(),status()],[1,'offline']);
    }
    assert.equal((await viewer.analytics.reportInWorker(query)).total.events,1);
    assert.match(await viewer.analytics.csvInWorker(query),/Remote project/);
  }finally{await close(viewer,source,first,second);}
});

for(const revoked of ['the relay is removed','the relay no longer shares the device','the relay is paired again'])test(`usage received over a relay leaves the total when ${revoked}, even with another route left`,async t=>{
  const {viewer,source,first,second,id,poll,events,status}=await receivedOverSecondRelay(temporary(t));
  try{
    assert.equal(events(),1);
    if(revoked==='the relay no longer shares the device')second.service.remove(id(source));
    else viewer.service.remove(id(second));
    if(revoked==='the relay is paired again')await pair(viewer,second);
    await poll();
    const target=viewer.service.analyticsTargets().find(peer=>peer.id===id(source));
    assert.equal(target?.online,false);
    for(let round=0;round<2;round++){
      assert.deepEqual([events(),status()],[0,'partial']);
      assert.equal((await viewer.analytics.reportInWorker(query)).total.events,0);
      assert.doesNotMatch(await viewer.analytics.csvInWorker(query),/Remote project/);
      await viewer.analytics.collectRemote(query,true);
    }
  }finally{await close(viewer,source,first,second);}
});

test('a relay passes on a failing device without making the requester try older formats',async t=>{
  const root=temporary(t),a=await device(join(root,'a'),'A'),b=await device(join(root,'b'),'B'),c=await device(join(root,'c'),'C');
  try{
    seed(c.root);await pair(a,b);await pair(b,c);await b.service.poll();await a.service.poll();
    const versions:number[]=[],target=c.service.snapshot().id;
    c.service.setAnalyticsExporter(async request=>{versions.push(request.version);throw new Error('fixture ledger is locked');});
    await assert.rejects(a.service.fetchAnalytics(target,{version:3,from:0,to:86400000,cursor:null}),(error:unknown)=>(error as {status?:number}).status===503);
    assert.deepEqual(versions,[3]);
    // The device that owns the records learns that it is not providing them.
    assert.match(c.service.snapshot().error!,/^다른 기기에 분석 기록을 제공하지 못했습니다\. \(fixture ledger is locked\)$/);
    c.service.setAnalyticsExporter((request,id,name)=>c.analytics.page(request,id,name));
    assert.equal((await a.service.fetchAnalytics(target,{version:3,from:0,to:86400000,cursor:null})).events.length,1);
    assert.equal(c.service.snapshot().error,undefined);
  }finally{await close(a,b,c);}
});

for(const relay of ['current','0.3.31'])test(`a device behind a ${relay} relay is offline when switched off and reports its own failure when it answers`,async t=>{
  const root=temporary(t),a=await device(join(root,'a'),'A'),b=await device(join(root,'b'),'B'),c=await device(join(root,'c'),'C');
  try{
    // 0.3.31 answers 400 whenever it could not pass on the page, whether or not the device answered.
    if(relay==='0.3.31'){
      const service=b.service as any,reply=service.reply;
      t.mock.method(service,'reply',(res:unknown,status:number,...rest:unknown[])=>reply.call(service,res,status===503||status===504?400:status,...rest));
    }
    seed(c.root);await pair(a,b);await pair(b,c);await b.service.poll();await a.service.poll();
    const id=c.service.snapshot().id,collect=async()=>{
      await b.service.poll();await a.service.poll();await a.analytics.collectRemote(query,true);
      const report=a.analytics.report(query);return {status:report.remote.find(value=>value.id===id)?.status,error:report.error};
    };
    assert.deepEqual(await collect(),{status:'ready',error:undefined});
    c.service.setAnalyticsExporter(async()=>{throw new Error('fixture ledger is locked');});
    const failed=await collect();
    assert.equal(failed.status,'partial');assert.match(failed.error!,/^C 기기의 분석 기록을 확인하지 못했습니다\./);
    c.service.close();await c.service.drain();
    assert.deepEqual(await collect(),{status:'offline',error:undefined});
  }finally{await close(a,b,c);}
});
