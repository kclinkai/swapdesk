import { Worker, isMainThread } from 'node:worker_threads';
import { dirname, join } from 'node:path';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import * as z from 'zod';
import { AnalyticsPageReader, readPage } from './analytics-page';
import { UsageLedger, usageKey, quotaSnapshot, migrationFailure, ledgerBusy, ledgerDamaged, LedgerDamaged, namedDamage, keepDamagedLedger, type LedgerIdentity } from './usage-ledger';
import { RemoteUsageLedger, readRemotes, type Remote } from './analytics-remote-ledger';
import type { UsageSource } from './usage-collector';
import { explained } from './operation-error';
import { safeError } from './runtime';
import { costAt, equivalentCost, requestRate, PRICE_SOURCES, PRICE_VERSION } from './usage-pricing';
import { analyticsQuerySchema, type AnalyticsQuery } from '../shared/analytics-query';
import { analyticsReportSchema, analyticsPageRequestSchema, analyticsPageSchema, usageProblemsSchema, type AnalyticsReport, type UsageProblem, type AnalyticsRow, type CountedEvent, type AnalyticsPageRequest, type AnalyticsPage } from '../shared/analytics';
import type { Account, ManagedSession } from '../shared/types';
import { UsagePriceBook, type PriceBook } from './usage-price-book';
import { errorMessage } from './system-error';
import type { PriceOverride } from '../shared/pricing';
import { FORECAST_HISTORY, forecastQuotas } from '../shared/quota-forecast';

const collectPrompt=z.object({sequence:z.number().int().positive(),kind:z.literal('sources'),launchProblem:z.string().optional()}).strict();
const workerResult=z.discriminatedUnion('ok',[z.object({sequence:z.number().int().positive().optional(),ok:z.literal(true),collectedAt:z.number().int().nonnegative(),partial:z.boolean(),pending:z.boolean(),loss:z.boolean(),processed:z.number().int().nonnegative(),bytes:z.number().int().nonnegative(),remaining:z.number().int().nonnegative(),unseen:z.boolean(),problems:usageProblemsSchema}).strict(),z.object({sequence:z.number().int().positive().optional(),ok:z.literal(false),error:z.string().max(600),damaged:z.boolean()}).strict()]);
const csvResult=z.discriminatedUnion('ok',[z.object({ok:z.literal(true),csv:z.string().max(32*1024*1024)}).strict(),z.object({ok:z.literal(false),error:z.string().max(600),damaged:z.boolean()}).strict()]);
const reportResult=z.discriminatedUnion('ok',[z.object({sequence:z.number().int().positive(),ok:z.literal(true),report:analyticsReportSchema}).strict(),z.object({sequence:z.number().int().positive(),ok:z.literal(false),error:z.string().max(600),damaged:z.boolean()}).strict()]);
const quotaResult=z.discriminatedUnion('ok',[z.object({ok:z.literal(true)}).strict(),z.object({ok:z.literal(false),error:z.string().max(600),damaged:z.boolean()}).strict()]);
const workerFailure=({error,damaged}:{error:string;damaged:boolean})=>damaged?new LedgerDamaged(error):new Error(error);
const quotaFailure='한도 조회 이력을 저장하지 못했습니다. 사용량 기록 파일을 확인하세요.';
const reason=(error:unknown)=>safeError(error).slice(0,400);
const because=(message:string,error:unknown)=>explained(message,error).message.slice(0,600);
const calculationFailure=(message:string,error:unknown)=>(error as NodeJS.ErrnoException|undefined)?.code==='ERR_WORKER_OUT_OF_MEMORY'
  ?new Error('계산할 기록이 많아 메모리가 부족합니다. 기간이나 필터를 좁히세요.',{cause:error}):explained(message,error);
type PeerGrant={id:string;authorization?:string;grants?:string[];origin?:string|null};
type AnalyticsTarget=PeerGrant&{name:string;online:boolean};
// A device behind several relays has one grant for each route that is still allowed.
const permits=(target:PeerGrant,authorization?:string)=>target.authorization===authorization||authorization!==undefined&&!!target.grants?.includes(authorization);
const allows=(target:PeerGrant,remote:Remote)=>target.id===remote.id&&permits(target,remote.authorization)&&(target.origin===undefined||target.origin===remote.origin);
function pin(targets:AnalyticsTarget[],remotes:Remote[]) {
  const peers=new Map(remotes.map(peer=>[peer.id,peer]));
  return targets.map(target=>{
    const peer=peers.get(target.id);
    return peer&&allows(target,peer)?{...target,authorization:peer.authorization,origin:peer.origin}:{...target,origin:null};
  });
}
function reportPeers(query:AnalyticsQuery,targets:Array<PeerGrant&{name:string}>,stored:Remote[]) {
  if(!query.allDevices)return [];
  const active=new Set(targets.map(target=>target.id));
  const peers:Remote[]=targets.map(target=>{
    const old=stored.find(row=>allows(target,row));
    if(!old)return {id:target.id,name:target.name,status:'partial',fetchedAt:null,origin:null,from:query.from,to:query.to,cursor:null,revision:0,version:1};
    return old.status==='ready'&&(old.from>query.from||old.to<query.to)?{...old,status:'partial'}:old;
  });
  for(const row of stored)if(!active.has(row.id))peers.push({...row,status:'revoked'});
  return peers;
}
const peerSummary=(peers:Remote[])=>peers.slice(0,128).map(({id,name,status,fetchedAt,collectedAt,origin})=>
  ({id,name,status,fetchedAt,collectedAt:collectedAt??null,origin:status==='revoked'?null:origin}));
const indexed=(book:PriceBook)=>({...book,byModel:new Map(book.overrides.map(value=>[`${value.provider}:${value.model}`,value]))});
const quotaBatchUnits=4*1024*1024;
const quotaUnits=(sample:AnalyticsReport['quotaSamples'][number])=>sample.windows.reduce(
  (total,window)=>total+window.key.length+window.label.length+96,sample.accountName.length+96);
type DeviceConnector={targets:()=>AnalyticsTarget[];fetch:(id:string,query:AnalyticsPageRequest,signal:AbortSignal)=>Promise<AnalyticsPage>};
const empty=(key:string,label:string,provider:AnalyticsRow['provider']=null):AnalyticsRow=>({key,label:label.slice(0,160),provider,input:0,output:0,cacheRead:0,cacheWrite:0,cacheWrite5m:0,cacheWrite1h:0,cacheWriteUnknown:0,events:0,unknownCostEvents:0,costUsd:null});
const modelKey=(e:CountedEvent)=>e.model===null?`unknown:${e.provider}`:`${e.provider}:${e.model}`;
type ActiveWork=Pick<ManagedSession,'id'|'cwd'>;
type Rows=Map<string,AnalyticsRow>;
function add(row:AnalyticsRow,event:CountedEvent,cost:number|null) {
  row.input+=event.input;row.output+=event.output;row.cacheRead+=event.cacheRead;row.cacheWrite+=event.cacheWrite;
  row.cacheWrite5m+=event.cacheWrite5m;row.cacheWrite1h+=event.cacheWrite1h;row.cacheWriteUnknown+=event.cacheWriteUnknown;
  row.events++;
  if(cost===null)row.unknownCostEvents++;else row.costUsd=(row.costUsd??0)+cost;
}
function rowOf(rows:Rows,id:string,label:string,provider:AnalyticsRow['provider']=null) {
  let row=rows.get(id);
  if(!row){row=empty(id,label,provider);rows.set(id,row);}
  return row;
}
const tokens=(row:AnalyticsRow)=>row.input+row.output+row.cacheRead+row.cacheWrite+row.cacheWrite5m+row.cacheWrite1h+row.cacheWriteUnknown;
const byCost=(a:AnalyticsRow,b:AnalyticsRow)=>(b.costUsd??-1)-(a.costUsd??-1)||b.events-a.events;
const byTokens=(a:AnalyticsRow,b:AnalyticsRow)=>tokens(b)-tokens(a)||a.key.localeCompare(b.key);
function rerank(report:AnalyticsReport,rank:typeof byTokens) {
  const next={...report};
  for(const group of ['projects','accounts','models','devices'] as const){
    const rows=report[group];
    // Every event contributes to each group. A capped list can hide a new leader.
    if(rows.reduce((count,row)=>count+row.events,0)!==report.total.events)return;
    const sorted=rows.slice().sort(rank);
    // Stable ties need the original first-seen order, lost in the previous ranking.
    if(sorted.some((row,i)=>i>0&&rank(sorted[i-1],row)===0))return;
    next[group]=sorted;
  }
  return next;
}
const comparisonKeys=(rows:AnalyticsRow[],keys?:string[])=>keys??rows.slice(0,3).map(row=>row.key);
// Equivalent rolling windows can diverge before a worker first reads the ledger.
const sameBounds=(a:AnalyticsQuery,b:AnalyticsQuery)=>a.from===b.from&&a.to===b.to;
const supersededQuery=()=>new Error('더 최근의 분석 조건으로 바뀌었습니다.');
const validatedQueries = new WeakSet<object>();
const validatedReports = new WeakSet<object>();
export function markValidatedAnalyticsQuery<T extends AnalyticsQuery>(query: T): T {
  validatedQueries.add(query);
  return query;
}
export function isValidatedAnalyticsReport(value: unknown): value is AnalyticsReport {
  return typeof value === 'object' && value !== null && validatedReports.has(value);
}
function parseAnalyticsQuery(input: AnalyticsQuery): AnalyticsQuery {
  if (typeof input === 'object' && input !== null && validatedQueries.has(input)) return { ...input };
  const parsed = analyticsQuerySchema.parse(input);
  validatedQueries.add(parsed);
  return parsed;
}
// Zone offsets change on quarter hours, so every moment within one shares its date.
function localDays(timeZone='UTC') {
  const format=new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'});
  let quarter=-1,day='';
  return (at:number)=>{
    const next=Math.floor(at/900000);
    if(quarter!==next){quarter=next;day=format.format(at);}
    return day;
  };
}
/** Builds the report from the ledger; it runs in the usage worker so large ranges do not block the main process. */
export function analyticsReport(directory:string,input:AnalyticsQuery,targets:Array<PeerGrant&{name:string}>,status:{collecting:boolean;error?:string;problems?:UsageProblem[]},activeWorks:ActiveWork[]=[]):AnalyticsReport {
    const query=isMainThread?parseAnalyticsQuery(input):input,ledger=new UsageLedger(directory);
    try {
      const prices=new UsagePriceBook(ledger);
      if(ledger.metadata(`price-book:${PRICE_VERSION}`)===null)prices.read(PRICE_VERSION);
      return ledger.readHistorySnapshot(hasDeferred=>{
        const book=indexed(prices.read(query.priceVersion));
        const remotes=reportPeers(query,targets,query.allDevices?readRemotes(ledger):[]);
        const allowedOrigins=remotes.filter(r=>r.status!=='revoked'&&r.origin).map(r=>r.origin!);
        const names=new Map(remotes.map(remote=>[remote.origin,remote.name]));
        names.set(ledger.origin,'이 기기');
        const total=empty('total','전체'),projectsById:Rows=new Map(),accountsById:Rows=new Map(),modelsById:Rows=new Map(),devicesById:Rows=new Map(),daily:Rows=new Map();
        const comparisonDays=new Map<string,Rows>(),compare=query.comparison;
        const dayOf=localDays(query.calendarZone);let unknownAttributionEvents=0,customPricedEvents=0,today=total,impossible=false;
        const scopes=new Map<CountedEvent,{price:ReturnType<typeof requestRate>;rows:AnalyticsRow[];series:Rows|null}>();
        for(const event of ledger.iterateEvents(query,allowedOrigins,()=>{impossible=true;})) {
          let scope=scopes.get(event);
          if(!scope) {
            const {provider}=event,device=names.get(event.origin)??event.origin;
            const model=modelKey(event),account=event.accountId??`unknown:${provider}:${event.origin}`;
            const rows=[rowOf(projectsById,event.projectId,`${device} · ${event.project}`,provider),rowOf(accountsById,account,event.accountName,provider),
              rowOf(modelsById,model,event.model??'모델 미확인',provider),rowOf(devicesById,event.origin,device)];
            let series:Rows|null=null;
            if(compare) {
              const key={projects:event.projectId,accounts:account,models:model,devices:event.origin}[compare.group];
              if(!compare.keys||compare.keys.includes(key)){series=comparisonDays.get(key)??new Map();comparisonDays.set(key,series);}
            }
            scopes.set(event,scope={price:requestRate(event,book),rows,series});
          }
          const day=dayOf(event.at);
          if(today.key!==day)today=rowOf(daily,day,day);
          const cost=scope.price&&costAt(scope.price.rate,event);
          if(event.attribution==='unknown')unknownAttributionEvents++;
          if(cost!==null&&scope.price!.custom)customPricedEvents++;
          add(total,event,cost);add(today,event,cost);
          for(const row of scope.rows)add(row,event,cost);
          if(scope.series)add(rowOf(scope.series,today.key,today.label),event,cost);
        }
        const rank=query.rankBy==='tokens'?byTokens:byCost;
        const projects=[...projectsById.values()].sort(rank),accounts=[...accountsById.values()].sort(rank);
        const models=[...modelsById.values()].sort(rank),devices=[...devicesById.values()].sort(rank),days=[...daily.values()];
        const activeWorkCosts=activeWorks.map(({id,cwd})=>({workId:id,total:projectsById.get(usageKey(`${ledger.origin}:${cwd}`))??null}));
        let comparison:AnalyticsReport['comparison'];
        if(compare) {
          const {group,keys}=compare,rows={projects,accounts,models,devices}[group];
          const indexed={projects:projectsById,accounts:accountsById,models:modelsById,devices:devicesById}[group];
          const selected=comparisonKeys(rows,keys);
          comparison={group,series:selected.flatMap(key=>{
            const total=indexed.get(key);return total?[{total,days:[...comparisonDays.get(key)!.values()]}]:[];
          })};
        }
        const executions=ledger.executionHistory(query),{rows:quotaSamples,truncated:quotaTruncated}=ledger.samples(query);
        const pending=ledger.metadata('collection-pending')==='true'||ledger.hasPendingReconciliation()||hasDeferred();
        const report:AnalyticsReport={origin:ledger.origin,collectedAt:Number(ledger.metadata('collected-at'))||null,collecting:status.collecting,pending,loss:impossible||ledger.metadata('collection-loss')==='true',...(status.error?{error:status.error}:{}),...(status.problems?{problems:status.problems}:{}),
          partial:pending||impossible||quotaTruncated||!!status.error||ledger.metadata('partial')==='true'||executions.length>100||projects.length>500||accounts.length>500||models.length>500||devices.length>128||!!query.allDevices&&(remotes.filter(r=>r.status!=='revoked').length>128||remotes.some(r=>r.status!=='ready'&&r.status!=='revoked')),
          total,projects:projects.slice(0,500),accounts:accounts.slice(0,500),models:models.slice(0,500),devices:devices.slice(0,128),days,...(comparison?{comparison}:{}),executions:executions.slice(0,100),quotaSamples,unknownAttributionEvents,
          activeWorkCosts,quotaTruncated,customPricedEvents,selectedOverrides:book.overrides,
          prices:PRICE_SOURCES,priceVersion:book.version,customModels:book.overrides.map(value=>`${value.provider}:${value.model}`),remote:peerSummary(remotes)};
        if(!isMainThread)return report;
        const parsed=analyticsReportSchema.parse(report);
        validatedReports.add(parsed);
        return parsed;
      });
    }finally{ledger.close();}
}
/** `names` holds what the accounts are called now. The ledger keeps the name that each had at the time. */
export function analyticsCsv(directory:string,input:AnalyticsQuery,targets:PeerGrant[],names:ReadonlyMap<string,string>):string {
  const query=isMainThread?parseAnalyticsQuery(input):input,ledger=new UsageLedger(directory);
  try{
    const book=indexed(new UsagePriceBook(ledger).read(query.priceVersion));
    return ledger.transaction(()=>{
      const origins=(query.allDevices?readRemotes(ledger):[]).filter(r=>r.origin&&targets.some(t=>allows(t,r))).map(r=>r.origin!);
      const escape=(v:unknown)=>{const value=String(v??'');return '"'+(/^[\t\r]|^\s*[=+\-@]/.test(value)?"'":'')+value.replaceAll('"','""')+'"';};
      const encode=(fields:unknown[])=>fields.map(escape).join(',');
      const header=['timestamp_utc','device_origin','provider','account','project','work_id','execution_id','model','input','output','cache_read','cache_write','cache_write_5m','cache_write_1h','cache_write_unknown','api_equivalent_usd','price_version','attribution','record_type','query_from_utc','query_to_utc_exclusive'];
      const bounds=[new Date(query.from).toISOString(),new Date(query.to).toISOString()];
      const lines=[encode(header)];
      for(const e of ledger.iterateEvents(query,origins)){
        if(lines.length>10000)throw new Error('CSV는 한 번에 10,000개 기록까지 내보냅니다. 기간이나 필터를 좁히세요.');
        lines.push(encode([new Date(e.at).toISOString(),e.origin,e.provider,e.accountId&&names.get(e.accountId)||e.accountName,e.project,e.workId,e.executionId,e.model,e.input,e.output,e.cacheRead,e.cacheWrite,e.cacheWrite5m,e.cacheWrite1h,e.cacheWriteUnknown,equivalentCost(e,book),book.version,e.attribution,'event',...bounds]));
      }
      if(lines.length===1){
        const metadata=header.map(()=> '');metadata[header.indexOf('price_version')]=book.version;
        metadata.splice(header.indexOf('record_type'),3,'range',...bounds);lines.push(encode(metadata));
      }
      return '\uFEFF'+lines.join('\r\n');
    },true);
  }finally{ledger.close();}
}
class LockedMigration extends Error {
  constructor(readonly file:LedgerIdentity){super(migrationFailure);}
}

export class AnalyticsService {
  private static readonly MAX_QUOTA_QUEUE = 1000;
  error?:string;
  private worker:Worker|null=null;
  private collectIdle?:NodeJS.Timeout;
  private collectSequence=0;
  // Longer than the pause between quiet collections. A waiting thread holds 3 to 8 MB,
  // while a new one every minute costs several times the collection it runs.
  private collectIdleMs=90000;
  private readonly retiringWorkers=new Set<Worker>();
  private schemaReady?:LedgerIdentity;
  private migration?:Promise<void>;
  private migrationWorker?:Worker;
  /** An existing ledger is changing its format, which can take minutes. Work starts meanwhile. */
  converting=false;
  private closeTimeoutMs=15000;
  private quotaWorker?: Worker;
  private quotaStopping?: Promise<void>;
  private quotaQueue: ReturnType<typeof quotaSnapshot>[] = [];
  private quotaFlight?: Promise<void>;
  private quotaIdle?: NodeJS.Timeout;
  private quotaUnsaved: ReturnType<typeof quotaSnapshot>[] = [];
  private quotaError?: string;
  private workBackfill?:Pick<ManagedSession,'id'|'provider'|'nativeId'|'cwd'>[];
  private workOffset=0;
  private flight:Promise<void>|null=null;
  private sourcesSent=false;
  private damaged?:LedgerIdentity&{collecting:boolean};
  private closed=false;
  private timer:NodeJS.Timeout|null=null;
  private started=false;
  // A manual collection can arrive before start() enables polling. Recover
  // previous runs before any collector advances the last observed timestamp.
  private startupBefore:number|undefined=Date.now();
  private collectionActive=false;
  private terminalUntil=0;
  private remaining=0;
  private inventory:'continue'|'restart'='continue';
  private unseen=false;
  private backlogPause?:number;
  private nextCollectionAt=0;
  private devices?:DeviceConnector;
  private remoteFlight:Promise<void>|null=null;
  private remoteRange?:string;
  private remotePending?:{range:string;query:AnalyticsQuery;promise:Promise<void>;resolve:()=>void;reject:(error:Error)=>void};
  private remoteError?:string;
  private problems?:UsageProblem[];
  private pageReader?:AnalyticsPageReader;
  private remoteAbort?:AbortController;
  private remoteLedger?:RemoteUsageLedger;
  private remoteAt=0;
  private csvWorker:Worker|null=null;
  private csvActive:{key:string;promise:Promise<string>}|null=null;
  private reportWorker:Worker|null=null;
  private reportIdle?:NodeJS.Timeout;
  private reportSequence=0;
  private reportActive:{key:string;query:AnalyticsQuery;collectedAt:number|null;collecting:boolean;promise:Promise<AnalyticsReport>}|null=null;
  private reportOrder=0;
  private reportPending:{key:string;order:number;query:AnalyticsQuery;resolve:(value:AnalyticsReport)=>void;reject:(error:Error)=>void;promise:Promise<AnalyticsReport>}|null=null;
  private reportCache=new Map<string,AnalyticsReport>();
  private cachedLocalRevision?:string;
  private reportReadDb?:{db:DatabaseSync;dataVersion:ReturnType<DatabaseSync['prepare']>;root:string;rootDev:bigint;rootIno:bigint;fileDev:bigint;fileIno:bigint};
  private reportReadIdle?:NodeJS.Timeout;
  private reportLedgerCache?:{stamp:string;queries:Map<string,{ranges:Remote[];sortedRanges:Remote[];localRevision:string;rangeKey:unknown;priceActive:string|null;pendingReconciliation:boolean;deferred:boolean;quotaKey:unknown;peerChanges:string|null;metaFlags:(string|null)[];collectedAt:number|null}>};
  private activeWorks() {
    return this.sessions().filter(session=>session.kind==='work'&&['starting','idle','busy'].includes(session.state)).map(({id,cwd})=>({id,cwd}));
  }
  private closeReportReadDb() {
    if(this.reportReadIdle){clearTimeout(this.reportReadIdle);this.reportReadIdle=undefined;}
    this.reportLedgerCache=undefined;
    const handle=this.reportReadDb;
    this.reportReadDb=undefined;
    if(handle){try{handle.db.close();}catch{/* Best-effort read-only handle cleanup. */}}
  }
  private statReportFiles() {
    try{
      const root=realpathSync(this.directory);
      const rootStat=lstatSync(root,{bigint:true});
      if(!rootStat.isDirectory())return null;
      const file=join(root,'usage.sqlite');
      const main=lstatSync(file,{bigint:true,throwIfNoEntry:false});
      if(!main||!main.isFile()||main.nlink!==1n||main.size===0n||(main.mode&0o777n)!==0o600n)return null;
      const sidecarStamp=(path:string)=>{
        const st=lstatSync(path,{bigint:true,throwIfNoEntry:false});
        if(!st)return 'missing';
        if(!st.isFile()||st.nlink!==1n||(st.mode&0o777n)!==0o600n)return null;
        return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
      };
      const wal=sidecarStamp(file+'-wal'),shm=sidecarStamp(file+'-shm');
      if(wal===null||shm===null)return null;
      const journalStamp=(name:string)=>{
        const st=lstatSync(join(root,name),{bigint:true,throwIfNoEntry:false});
        if(!st)return 'missing';
        if(!st.isFile()||st.nlink!==1n)return null;
        return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.mode}`;
      };
      const endings=journalStamp('usage-endings.json'),starts=journalStamp('usage-starts.json');
      if(endings===null||starts===null)return null;
      const journals=`${endings}|${starts}`;
      const files=`${root}|${rootStat.dev}:${rootStat.ino}|${main.dev}:${main.ino}:${main.size}:${main.mtimeNs}:${main.ctimeNs}|${wal}|${shm}|${journals}`;
      return {root,rootStat,file,main,files,journals};
    }catch{return null;}
  }
  private readReportStamp(openIfMissing:boolean):{stamp:string;version:unknown;journals:string}|null {
    const info=this.statReportFiles();
    if(!info){this.closeReportReadDb();return null;}
    let handle=this.reportReadDb;
    if(handle&&(handle.root!==info.root||handle.rootDev!==info.rootStat.dev||handle.rootIno!==info.rootStat.ino
        ||handle.fileDev!==info.main.dev||handle.fileIno!==info.main.ino)){
      this.closeReportReadDb();
      handle=undefined;
    }
    if(!handle){
      if(!openIfMissing)return null;
      try{
        const db=new DatabaseSync(info.file,{readOnly:true});
        const dataVersion=db.prepare('PRAGMA data_version');
        handle={db,dataVersion,root:info.root,rootDev:info.rootStat.dev,rootIno:info.rootStat.ino,fileDev:info.main.dev,fileIno:info.main.ino};
        this.reportReadDb=handle;
      }catch{return null;}
    }
    try{
      const version=handle.dataVersion.get()?.data_version;
      if(this.reportReadIdle)clearTimeout(this.reportReadIdle);
      this.reportReadIdle=setTimeout(()=>this.closeReportReadDb(),5000);
      this.reportReadIdle.unref();
      return {stamp:`${info.files}|${String(version)}`,version,journals:info.journals};
    }catch{
      this.closeReportReadDb();
      return null;
    }
  }
  private buildReportKey(
    query:AnalyticsQuery,
    db:{ranges:Remote[];sortedRanges:Remote[];localRevision:string;rangeKey:unknown;priceActive:string|null;pendingReconciliation:boolean;deferred:boolean;quotaKey:unknown;peerChanges:string|null;metaFlags:(string|null)[];collectedAt:number|null},
    deviceError?:string,
  ) {
    const targets=query.allDevices?pin(this.targets(),db.ranges):[];
    const remote=peerSummary(reportPeers(query,targets,db.ranges));
    const priceVersion=query.priceVersion??db.priceActive??PRICE_VERSION;
    const activeWorks=this.activeWorks(),status=this.status(query,deviceError);
    // Keep ranking and comparison separate from the underlying ledger snapshot.
    const scope=JSON.stringify([{...query,rankBy:undefined,comparison:undefined,priceVersion:undefined,from:undefined,to:undefined},priceVersion,db.rangeKey,targets.map(({id,name,authorization,origin})=>[id,name,authorization,origin]),status.error,status.problems,activeWorks,
      db.pendingReconciliation,db.deferred,
      db.sortedRanges.map(({fetchedAt,collectedAt,...r})=>[r,r.from>query.from||r.to<query.to]),
      db.localRevision,db.quotaKey,db.peerChanges,
      ...db.metaFlags])+'\n';
    // Peer clocks refresh on unchanged pages. Only completed reports can
    // reuse totals across observations; in-flight requests keep exact clocks.
    const ranking=scope+(query.rankBy??'cost')+'\n';
    const cacheKey=ranking+JSON.stringify(query.comparison??null);
    const key=cacheKey+JSON.stringify(remote.map(row=>[row.id,row.fetchedAt,row.collectedAt]));
    return {key,cacheKey,scope,ranking,remote,priceVersion,localRevision:db.localRevision,targets,activeWorks,status,collectedAt:db.collectedAt};
  }
  private reportKey(query:AnalyticsQuery,deviceError?:string) {
    const queryScope=JSON.stringify([!!query.allDevices,!!query.rolling,query.from,query.to,query.origin??null,query.accountId??null]);
    const existing=this.readReportStamp(false);
    if(existing&&this.reportLedgerCache?.stamp===existing.stamp){
      const cached=this.reportLedgerCache.queries.get(queryScope);
      if(cached)return this.buildReportKey(query,cached,deviceError);
    }
    let before:{stamp:string;version:unknown;journals:string}|null=null;
    const ledger=new UsageLedger(this.directory);
    let db;
    try{
      // Open the lightweight read-only observer while UsageLedger holds the WAL
      // open so closing UsageLedger does not unlink -wal/-shm before stamping.
      before=this.readReportStamp(true);
      db=ledger.readHistorySnapshot(hasDeferred=>{
        const ranges=query.allDevices?readRemotes(ledger):[];
        // Publishing moves each peer to the end in reply order. Keep display order
        // above, but compare stored ranges by peer so unchanged pages share totals.
        const sortedRanges=ranges.slice().sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
        const localRevision=JSON.stringify(ledger.localReportRevision());
        const rangeKey=query.rolling?ledger.rangeKey(query.from,query.to):[query.from,query.to];
        const priceActive=ledger.metadata('price-active');
        const pendingReconciliation=ledger.hasPendingReconciliation();
        const deferred=hasDeferred();
        const quotaKey=ledger.quotaReportKey(query);
        const peerChanges=query.allDevices?ledger.metadata('peer-changes'):null;
        const metaFlags=['partial','collection-pending','collection-loss','correction-v2','correction-v3','normalize-v6'].map(key=>ledger.metadata(key));
        const collectedAt=Number(ledger.metadata('collected-at'))||null;
        return {ranges,sortedRanges,localRevision,rangeKey,priceActive,pendingReconciliation,deferred,quotaKey,peerChanges,metaFlags,collectedAt};
      });
    }finally{ledger.close();}
    if(before){
      const after=this.readReportStamp(false);
      if(after&&after.version===before.version&&after.journals===before.journals){
        if(this.reportLedgerCache?.stamp!==after.stamp){
          this.reportLedgerCache={stamp:after.stamp,queries:new Map()};
        }
        if(this.reportLedgerCache.queries.size>=16){
          this.reportLedgerCache.queries.delete(this.reportLedgerCache.queries.keys().next().value!);
        }
        this.reportLedgerCache.queries.set(queryScope,db);
      }
    }
    return this.buildReportKey(query,db,deviceError);
  }
  attachDevices(connector:DeviceConnector) {this.devices=connector;this.refreshRemoteGrants();}
  refreshRemoteGrants() {this.remoteLedger?.refreshGrants();}
  /** Uses the ledger for one request. A request that meets damage shows the same notice as a collection. */
  private withLedger<T>(task:(ledger:UsageLedger)=>T):T {
    try{const ledger=new UsageLedger(this.directory);try{return task(ledger);}finally{ledger.close();}}
    catch(error){throw this.noteDamage(error);}
  }
  prices(beforeRevision?: number) {return this.withLedger(ledger=>new UsagePriceBook(ledger).view(beforeRevision));}
  forecast(accountId: string) {return this.withLedger(ledger=>forecastQuotas(ledger.recentSamples(accountId,Date.now()-FORECAST_HISTORY)));}
  updatePrices(values:PriceOverride[],expected:number) {this.reportLedgerCache=undefined;return this.withLedger(ledger=>new UsagePriceBook(ledger).update(values,expected));}
  private targets() {return this.devices?.targets()??[];}
  private verifyGrants(targets:AnalyticsTarget[]) {
    const pinned=targets.map(({id,authorization,origin})=>({id,authorization,origin}));
    return ()=>{
      if(this.closed)throw new Error('사용량 분석이 종료되었습니다.');
      if(!pinned.length)return;
      const current=new Map(this.targets().map(target=>[target.id,target]));
      const valid=pinned.every(({id,authorization})=>current.has(id)&&permits(current.get(id)!,authorization));
      const bindings=pinned.filter(target=>!!target.origin);
      let bound=true;
      if(valid&&bindings.length){const remotes=this.withLedger(readRemotes);bound=bindings.every(target=>remotes.some(remote=>allows(target,remote)));}
      if(!valid||!bound)throw new Error('기기 조회 권한이 변경됐습니다. 최신 조건으로 다시 시도하세요.');
    };
  }
  private csvTargets(query:AnalyticsQuery):AnalyticsTarget[] {
    if(!query.allDevices)return [];
    const targets=this.targets();
    if(!targets.length)return [];
    return pin(targets,this.withLedger(readRemotes)).filter(target=>!query.origin||target.origin===query.origin);
  }
  csvAuthorization(query:AnalyticsQuery) {return this.verifyGrants(this.csvTargets(parseAnalyticsQuery(query)));}
  collectRemote(input:AnalyticsQuery,force=false):Promise<void> {
    if(this.closed||!input.allDevices||!this.devices)return Promise.resolve();
    const query=parseAnalyticsQuery(input),roundedFrom=Math.floor(query.from/86400000)*86400000,roundedTo=Math.ceil(query.to/86400000)*86400000;
    const rounded=roundedTo-roundedFrom<=366*86400000,from=rounded?roundedFrom:query.from,to=rounded?roundedTo:query.to;
    const range=`${from}:${to}`;
    if(this.remoteFlight){
      if(!force||range===this.remoteRange)return this.remoteFlight;
      if(this.remotePending?.range===range)return this.remotePending.promise;
      this.remotePending?.reject(supersededQuery());
      let resolve!:()=>void,reject!:(error:Error)=>void;
      const promise=new Promise<void>((yes,no)=>{resolve=yes;reject=no;});
      this.remotePending={range,query,promise,resolve,reject};
      return promise;
    }
    if(!force&&this.remoteRange===range&&Date.now()-this.remoteAt<4500)return Promise.resolve();
    let targets:AnalyticsTarget[];
    // The report reads the same device settings and shows why they cannot be used.
    try{targets=this.targets();}catch{return Promise.resolve();}
    if(!targets.length){this.remoteError=undefined;return Promise.resolve();}
    this.remoteAt=Date.now();
    this.remoteRange=range;
    this.remoteFlight=(async()=>{
      const abort=new AbortController();
      const ledger=new RemoteUsageLedger(this.workerPath(),this.directory,abort.signal);
      this.remoteAbort=abort;this.remoteLedger=ledger;
      const timer=setTimeout(()=>abort.abort(),9000);
      const stopped=new Promise<never>((_,reject)=>abort.signal.addEventListener('abort',()=>reject(new Error('기기 분석 수집이 중단되었습니다.')),{once:true}));
      // A stopped round can finish without starting any network requests.
      void stopped.catch(()=>{});
      let requests=0;
      let failure:string|undefined;
      try {
        const {origin:localOrigin,offset,known,revisions}=await ledger.initial();
        const byId=new Map(known.map(remote=>[remote.id,remote]));
        const interrupted=new Map<number,Pick<Remote,'id'|'authorization'>>();
        const queue=Array.from({length:Math.min(targets.length,16)},(_,i)=>targets[(offset+i)%targets.length]);let index=0;
        await Promise.all(Array.from({length:Math.min(4,queue.length)},async()=>{while(index<queue.length&&!abort.signal.aborted&&!this.closed){const target=queue[index++];
          const authorized=()=>{
            if(this.closed||abort.signal.aborted)return false;
            try{return this.targets().some(value=>value.id===target.id&&value.authorization===target.authorization);}catch{return false;}
          };
          let answered=false;
          const position=requests++;
          const prior=byId.get(target.id),changedGrant=!!prior&&prior.authorization!==target.authorization,kept=changedGrant&&permits(target,prior.authorization)?prior:undefined;
          interrupted.set(position,{id:target.id,authorization:(kept??target).authorization});
          const old=changedGrant?undefined:prior,sameRange=old?.from===from&&old.to===to;let next:Remote={id:target.id,authorization:target.authorization,name:target.name,status:'offline',fetchedAt:old?.fetchedAt??null,collectedAt:old?.collectedAt??null,scoped:true,origin:old?.origin??null,from,to,cursor:sameRange&&(old.version!==3||old.tracked)?old.cursor:null,tracked:old?.tracked,segmentFrom:sameRange?old?.segmentFrom:undefined,segmentPartial:sameRange?old?.segmentPartial:undefined,completed:old?.completed,revision:old?.revision??0,version:old?.version??1};
          try {
            const fetchAuthorized=async(request:AnalyticsPageRequest)=>{
              if(!authorized())throw new Error('기기 조회 권한이 변경됐습니다.');
              answered=false;
              const response=await Promise.race([this.devices!.fetch(target.id,request,abort.signal),stopped])
                .catch(error=>{answered=(error as {status?:number}).status!==undefined||error instanceof z.ZodError;throw error;});
              answered=true;
              if(!authorized())throw new Error('기기 조회 권한이 변경됐습니다.');
              return analyticsPageSchema.parse(response);
            };
            let pageFrom=from,pageTo=to;
            const fetchPage=async(cursor:string|null,revision?:number):Promise<AnalyticsPage>=>{
              try{return await fetchAuthorized({version:3,from,to,cursor,...(old?.origin?{knownOrigin:old.origin}:{}),...(revision!==undefined?{revision}:{}),completed:cursor===null&&old?.tracked===true&&old.completed?.from===from&&old.completed.to===to&&old.completed.revision===revision&&old.completed.origin===old.origin});}
              catch(error){if(![400,404].includes((error as {status?:number}).status??0))throw error;}
              pageFrom=next.segmentFrom??from;pageTo=Math.min(to,pageFrom+366*86400000);
              try{return await fetchAuthorized({version:2,from:pageFrom,to:pageTo,cursor,...(revision!==undefined?{revision}:{})});}
              catch(error){if(![400,404].includes((error as {status?:number}).status??0))throw error;return await fetchAuthorized({version:1,from:pageFrom,to:pageTo,cursor});}
            };
            let page=await fetchPage(next.cursor,old?.origin?old.revision:undefined),requestCursor=next.cursor;
            if(old?.origin&&(old.origin!==page.origin&&(requestCursor!==null||pageFrom>from)||pageFrom>from&&page.version!==1&&old.revision!==page.revision)){
              next.segmentFrom=undefined;next.segmentPartial=undefined;requestCursor=null;pageFrom=from;pageTo=to;page=await fetchPage(null);
            }
            if(page.version!==1&&page.restart)requestCursor=null;
            if(!authorized())continue;
            if(page.deviceId!==target.id||page.origin===localOrigin||page.events.some((e,i)=>e.origin!==page.origin||requestCursor!==null&&e.id<=requestCursor||e.at<pageFrom||e.at>=pageTo||i>0&&e.id<=page.events[i-1].id)||page.next!==null&&(page.events.length===0||page.next!==page.events.at(-1)!.id||requestCursor!==null&&page.next<=requestCursor))throw new Error('기기 분석 응답 형식을 확인할 수 없습니다.');
            if(old?.origin===page.origin&&(page.version<old.version||(page.version===2&&page.revision<old.revision)))throw new Error('이전 버전의 기기 분석 응답입니다.');
            if(page.version===3&&page.unchanged&&(!old?.completed||old.completed.origin!==page.origin||old.completed.revision!==page.revision||old.completed.from!==from||old.completed.to!==to||page.events.length||page.next||requestCursor!==null))throw new Error('기기 분석 범위를 확인할 수 없습니다.');
            const revision=page.version===1?0:page.revision;
            const segmentMore=page.next===null&&pageTo<to,partial=page.partial||page.collectedAt===null;
            const received:Remote={...next,authorization:target.authorization,name:page.name,origin:page.origin,revision,version:page.version,status:partial||page.next||segmentMore||next.segmentPartial?'partial':'ready',fetchedAt:Date.now(),collectedAt:page.collectedAt,cursor:page.next,segmentFrom:page.next?(pageFrom>from?pageFrom:undefined):segmentMore?pageTo:undefined,segmentPartial:segmentMore?partial||next.segmentPartial:page.next?next.segmentPartial:undefined,
              tracked:page.version===3,completed:page.version===3&&page.next===null&&!partial?{from,to,origin:page.origin,revision}:old?.completed};
            await ledger.publish(received,authorized,target.origin,{page,from,to,requestCursor,partial,...(page.version===3?{askedAt:revisions.get(page.origin)}:{})});
          }catch(error){
            // The device answered. This ledger cannot take the answer.
            if(ledgerDamaged(error))throw error;
            if(changedGrant&&!kept||!authorized())continue;
            next.status=(error as {status?:number}).status===404?'unsupported':answered?'partial':'offline';
            if(next.status==='partial')failure??=because(`${target.name} 기기의 분석 기록을 확인하지 못했습니다.`,error);
            const stillKept=()=>authorized()&&this.targets().some(value=>value.id===target.id&&permits(value,kept!.authorization));
            await ledger.publish(kept?{...kept,status:next.status}:next,kept?stillKept:authorized,target.origin);
          }finally{
            if(!abort.signal.aborted)interrupted.delete(position);
          }
        }}));
        if(!this.closed){
          // Retry the interrupted tail first, or advance past a completely stalled batch.
          const first=interrupted.keys().next().value;
          const advance=first!==undefined&&interrupted.size<requests?Math.max(1,first):requests;
          await ledger.rotate((offset+advance)%targets.length,[...interrupted.values()]);
          this.remoteError=failure;
        }
      }finally{clearTimeout(timer);abort.abort();this.remoteAbort=undefined;this.remoteLedger=undefined;await ledger.close();}
    })().catch(error=>{if(!this.closed)this.remoteError=ledgerDamaged(error)?reason(this.noteDamage(error)):because('연결 기기의 분석 기록을 확인하지 못했습니다.',error);}).finally(()=>{
      this.remoteFlight=null;
      const pending=this.remotePending;
      this.remotePending=undefined;
      if(pending){
        if(this.closed)pending.reject(new Error('사용량 분석이 종료되었습니다.'));
        else this.collectRemote(pending.query,true).then(pending.resolve,pending.reject);
      }
      if(!this.closed)this.changed();
    });
    return this.remoteFlight;
  }
  page(input:AnalyticsPageRequest,deviceId:string,name:string):AnalyticsPage {
    const query=analyticsPageRequestSchema.parse(input),ledger=new UsageLedger(this.directory);
    try{return readPage(ledger,query,deviceId,name,!!this.error||!!this.sourceProblems().length);}
    finally{ledger.close();}
  }
  pageInWorker(input:AnalyticsPageRequest,deviceId:string,name:string):Promise<AnalyticsPage>{
    if(this.closed)return Promise.reject(new Error('사용량 분석이 종료되었습니다.'));
    const migration=this.prepareLedger();
    if(migration)return migration.then(()=>this.pageInWorker(input,deviceId,name));
    this.pageReader??=new AnalyticsPageReader(this.workerPath(),this.directory);
    return this.pageReader.read(analyticsPageRequestSchema.parse(input),deviceId,name,!!this.error||!!this.sourceProblems().length);
  }
  constructor(readonly directory:string,private entry:string,private sources:()=>UsageSource[],private sessions:()=>ManagedSession[],private changed:()=>void,private sourceProblems:()=>string[]=()=>[],
    private historicalWork?:(cursor:string)=>Pick<ManagedSession,'id'|'provider'|'nativeId'|'cwd'>[]|undefined,private accounts:()=>Pick<Account,'id'|'provider'|'directory'>[]=()=>[]) {}
  // An IPC request may reach the ledger before application startup finishes.
  // The first schema and older schemas share one worker across early requests.
  get pendingMigration() { return this.migration; }
  prepareLedger(mode:'existing'|'initialize'='existing'):Promise<void>|undefined {
    if(this.closed)return Promise.reject(new Error('사용량 분석이 종료되었습니다.'));
    return this.prepareLedgerFile(mode);
  }
  private prepareLedgerFile(mode:'existing'|'initialize'):Promise<void>|undefined {
    if(this.migration)return this.migration;
    let schema;
    try{schema=UsageLedger.inspectSchema(this.directory,this.schemaReady,mode==='initialize');}
    catch(error){return Promise.reject((error as NodeJS.ErrnoException).code==='ERR_SQLITE_ERROR'?this.ledgerFailure(error):error);}
    if(!schema?.upgrade){this.schemaReady=schema?.file;return;}
    const {file}=schema;
    this.setConverting(!!schema.converts);
    let cause:unknown;
    const migration=new Promise<void>((resolve,reject)=>{
      const worker=new Worker(this.workerPath(),{workerData:{task:'migrate',directory:this.directory,file},resourceLimits:{maxOldGenerationSizeMb:256}});
      this.migrationWorker=worker;
      // No deadline: a large ledger converts in one transaction for many minutes.
      // Abandoning it rolls everything back, and the next request starts over.
      // Closing the app still terminates the worker.
      let committed=false;
      worker.once('message',value=>{committed=value===true;});
      worker.once('error',error=>{committed=false;cause=error;});
      worker.once('exit',code=>{if(code===0&&committed)resolve();else reject();});
    });
    this.migration=migration.then(()=>{
      // A replacement cannot inherit the worker's successful initialization.
      UsageLedger.assertPrepared(this.directory,file);
      this.schemaReady=file;
    },()=>{throw ledgerBusy(cause)?new LockedMigration(file):this.ledgerFailure(cause);})
      .finally(()=>{this.migrationWorker=undefined;this.migration=undefined;this.setConverting(false);});
    return this.migration;
  }
  private ledgerFailure(error:unknown) {return ledgerDamaged(error)?this.noteDamage(error):explained(migrationFailure,error);}
  private setConverting(value:boolean) {
    if(this.converting===value)return;
    this.converting=value;
    if(!this.closed)this.changed();
  }
  start() {
    if(this.closed||this.started)return;
    this.started=true;
    if(this.flight)void this.flight.then(()=>{if(this.startupBefore!==undefined)void this.collect();});
    else void this.collect();
  }
  private recoverStartup() {
    try {
      const ledger=new UsageLedger(this.directory,0);
      try{
        ledger.interruptUnobserved(this.startupBefore);this.startupBefore=undefined;
        new UsagePriceBook(ledger).read(PRICE_VERSION);
      }finally{ledger.close();}
    }catch{
      // A writer can own the startup lock. The collector must finish recovery
      // before it can attribute new records, without closing later app starts.
      this.error='이전 실행 상태를 확인하지 못했습니다. 사용량 기록 파일을 확인하세요.';
    }
  }
  private schedule() {
    if(this.closed||!this.started)return;
    if(this.timer)clearTimeout(this.timer);
    const delay=this.backlogPause??(this.collectionActive||this.working()?5000:60000);
    this.nextCollectionAt=Date.now()+delay;
    this.timer=setTimeout(()=>{this.timer=null;void this.collect();},delay);this.timer.unref();
  }
  private working() {return Date.now()<this.terminalUntil||this.sessions().some(session=>session.kind==='work'&&['starting','busy'].includes(session.state));}
  /** A CLI in a terminal opens its conversation shortly after it starts, and a short run is over soon after. */
  terminalStarted() {this.terminalUntil=Date.now()+60_000;this.wake();}
  wake() {
    if(this.closed||!this.started||!this.timer||this.nextCollectionAt<=Date.now()+5000||!this.working())return;
    clearTimeout(this.timer);this.nextCollectionAt=Date.now();this.timer=setTimeout(()=>{this.timer=null;void this.collect();},0);this.timer.unref();
  }
  private trackRetiring(worker:Worker) {
    if(this.retiringWorkers.has(worker))return;
    this.retiringWorkers.add(worker);
    worker.once('exit',()=>{this.retiringWorkers.delete(worker);});
  }
  private terminateWorker(worker:Worker):Promise<void> {
    this.trackRetiring(worker);
    return worker.terminate().then(()=>{},()=>{}).finally(()=>{
      this.retiringWorkers.delete(worker);
    });
  }
  private collectThread(path:string) {
    clearTimeout(this.collectIdle);
    this.collectIdle=undefined;
    if(this.worker){this.worker.ref();return this.worker;}
    const worker=new Worker(path,{workerData:{task:'collect',directory:this.directory},resourceLimits:{maxOldGenerationSizeMb:96}});
    this.worker=worker;
    const stopped=()=>{
      if(this.worker===worker){
        clearTimeout(this.collectIdle);
        this.collectIdle=undefined;
        this.worker=null;
      }
    };
    worker.on('error',()=>{stopped();void this.terminateWorker(worker);});
    worker.once('exit',stopped);
    return worker;
  }
  private retireCollectWorker(worker:Worker) {
    this.trackRetiring(worker);
    try{worker.postMessage(null);}
    catch{void this.terminateWorker(worker);}
  }
  private idleCollectThread(worker:Worker) {
    if(this.worker!==worker||this.closed)return;
    worker.unref();
    clearTimeout(this.collectIdle);
    this.collectIdle=setTimeout(()=>{
      this.collectIdle=undefined;
      if(this.worker!==worker)return;
      this.worker=null;
      this.retireCollectWorker(worker);
    },this.collectIdleMs);
    this.collectIdle.unref();
  }
  collect():Promise<void> {
    if(this.closed)return Promise.resolve();if(this.flight)return this.flight;
    if(this.timer)clearTimeout(this.timer);this.timer=null;this.collectionActive=false;this.backlogPause=undefined;
    this.sourcesSent=this.unseen=false;
    this.flight=(async()=>{
      try {
        const migration=this.prepareLedger('initialize');
        if(migration)await migration;
        if(this.closed)return;
        if(this.startupBefore!==undefined)this.recoverStartup();
        const startupBefore=this.startupBefore;
        await new Promise<void>((resolve,reject)=>{
          const worker=this.collectThread(this.workerPath());
          const sequence=++this.collectSequence;
          let launchProblem:string|undefined;
          let transmitted:number|undefined,failure:Error|undefined;
          let completed=false,settled=false;
          const budget=15000,started=performance.now();
          let timeout:NodeJS.Timeout|undefined;
          const settle=(err?:Error)=>{
            if(settled)return;
            settled=true;
            clearTimeout(timeout);
            worker.off('message',onMessage);
            worker.off('error',onError);
            worker.off('exit',onExit);
            if(err)reject(err);else resolve();
          };
          const fail=(err:Error)=>{
            failure??=err;
            clearTimeout(timeout);
            if(this.worker===worker){clearTimeout(this.collectIdle);this.collectIdle=undefined;this.worker=null;}
            void this.terminateWorker(worker).finally(()=>{settle(failure);});
          };
          const expire=()=>fail(new Error('사용량 수집 시간이 초과됐습니다. 다음 수집에서 이어갑니다.'));
          timeout=setTimeout(expire,budget);
          const prepare=(remaining:number)=>{
            const sources=this.sources();
            if(!this.workBackfill){
              const ledger=new UsageLedger(this.directory,0);
              try{const cursor=ledger.metadata('work-backfill-v3')??'';
                this.workBackfill=ledger.metadata('work-backfill-v3-complete')==='true'?[]:(this.historicalWork?.(cursor)??this.sessions().filter(s=>s.kind==='work'&&s.id>cursor)
                  .map(({id,provider,nativeId,cwd})=>({id,provider,nativeId,cwd}))).sort((a,b)=>a.id<b.id?-1:1);
              }finally{ledger.close();}
            }
            const works=this.workBackfill.length?this.workBackfill.slice(this.workOffset,this.workOffset+256):undefined;
            const backfillComplete=!!works&&this.workOffset+works.length>=this.workBackfill.length;
            transmitted=works?.length??0;
            timeout=setTimeout(expire,remaining);
            worker.postMessage({kind:'scan',sequence,restart:this.inventory==='restart',sources,sourceIncomplete:this.sourceProblems().length>0,startupBefore,works,backfillComplete});
            this.sourcesSent=true;this.inventory='continue';
          };
          const onMessage=(raw:unknown)=>{
            if(this.closed||failure||completed)return;
            const prompt=collectPrompt.safeParse(raw).data;
            if(transmitted===undefined&&prompt){
              if(prompt.sequence!==sequence){fail(new Error('사용량 수집 작업을 시작하지 못했습니다.'));return;}
              // Keep the worker's original budget, excluding controller preparation.
              const remaining=budget-(performance.now()-started);
              clearTimeout(timeout);
              if(remaining<=0)return expire();
              launchProblem=prompt.launchProblem;
              try{prepare(remaining);}
              catch(error){fail(error instanceof Error?error:new Error('사용량 수집 작업을 시작하지 못했습니다.'));}
              return;
            }
            try{
              const result=workerResult.parse(raw);
              if(result.sequence!==undefined&&result.sequence!==sequence)throw new Error('사용량 수집 작업을 시작하지 못했습니다.');
              if(!result.ok)throw workerFailure(result);
              if(transmitted===undefined)throw new Error('사용량 수집 작업을 시작하지 못했습니다.');
              if(startupBefore===this.startupBefore)this.startupBefore=undefined;
              if(this.damaged?.collecting)this.damaged=undefined;
              this.workOffset+=transmitted;
              this.collectionActive=this.workOffset<this.workBackfill!.length||result.bytes>0||result.pending;
              if(this.workOffset>=this.workBackfill!.length){this.workBackfill=[];this.workOffset=0;}
              this.remaining=result.remaining;this.unseen=result.unseen;
              // Resting three times as long as the last round took keeps a backlog to a quarter of one core and of the disk time.
              if(result.remaining&&result.bytes)this.backlogPause=Math.min(5000,Math.max(500,Math.round(3*(performance.now()-started))));
              this.problems=result.problems;
              this.error=[launchProblem,...this.sourceProblems()].filter(Boolean).join(' · ').slice(0,600)||undefined;
              completed=true;
              this.idleCollectThread(worker);
              settle();
            }catch(error){fail(error as Error);}
          };
          const onError=(error:unknown)=>{fail(explained('사용량 수집 작업을 시작하지 못했습니다.',error));};
          const onExit=(code:number)=>{
            clearTimeout(timeout);
            if(completed)return;
            settle(failure??new Error(`사용량 수집이 중단됐습니다 (${code}).`));
          };
          worker.on('message',onMessage);
          worker.once('error',onError);
          worker.once('exit',onExit);
          try{worker.postMessage({kind:'start',sequence,homes:this.accounts().map(({id,provider,directory})=>[id,{provider,directory}])});}
          catch(error){fail(error instanceof Error?error:new Error('사용량 수집 작업을 시작하지 못했습니다.'));}
        });
      }catch(error){this.noteDamage(error,true);if(this.startupBefore!==undefined)this.collectionActive=true;if(!this.closed)this.error=error instanceof Error?errorMessage(error).slice(0,600):'사용량 기록을 확인하지 못했습니다.';}
    })().finally(()=>{this.flight=null;if(!this.closed){this.schedule();this.changed();}});return this.flight;
  }
  sample(account: Account, status: 'ready' | 'failed' | 'unknown') {
    if (this.closed) return;
    if (this.quotaQueue.length >= AnalyticsService.MAX_QUOTA_QUEUE) {
      this.quotaQueue.splice(0, this.quotaQueue.length - AnalyticsService.MAX_QUOTA_QUEUE + 1);
      if (!this.quotaError) {
        this.quotaError = quotaFailure;
        this.changed();
      }
    }
    this.quotaQueue.push(...this.quotaUnsaved.splice(0));
    this.quotaQueue.push(quotaSnapshot(account, status));
    void this.flushSamples();
  }
  // An accepted batch may be the first ledger user. Share startup's migration
  // before starting the quota write deadline. close() ends that migration, and
  // the batch then goes into the ledger as it is.
  private async sampleLedger():Promise<LedgerIdentity|undefined> {
    try{await (this.closed?this.migration:this.prepareLedgerFile('initialize'));}
    catch(error){
      // Only a writer lock permits a bounded retry against the same file.
      if(error instanceof LockedMigration)return error.file;
      if(!this.closed)throw error;
    }
    return this.closed?UsageLedger.inspectSchema(this.directory,this.schemaReady,true)?.file:this.schemaReady;
  }
  /** Why limit samples were still unsaved when the service closed. */
  get unsavedSamples() {return this.closed&&this.quotaUnsaved.length?this.quotaError??quotaFailure:undefined;}
  private async writeSamples(batch: ReturnType<typeof quotaSnapshot>[]): Promise<void> {
    const source=await this.sampleLedger();
    if (this.quotaStopping) await this.quotaStopping;
    if (!this.quotaWorker) {
      const worker = new Worker(this.workerPath(), { workerData: { task: 'quota', directory: this.directory }, resourceLimits: { maxOldGenerationSizeMb: 128 } });
      const stopped = () => { if (worker === this.quotaWorker) this.quotaWorker = undefined; };
      worker.on('error', () => { stopped(); void this.terminateWorker(worker); }); worker.once('exit', stopped);
      this.quotaWorker = worker;
    }
    const worker = this.quotaWorker;
    worker.ref();
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const detach = () => { worker.off('message', done); worker.off('error', finish); worker.off('exit', exited); };
      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        detach();
        if (error === undefined) resolve(); else reject(error);
      };
      const exited = () => finish(new Error('한도 조회 이력을 저장하던 작업이 중단됐습니다.'));
      const done = (raw: unknown) => {
        const result = quotaResult.safeParse(raw);
        finish(result.success ? result.data.ok ? undefined : workerFailure(result.data) : result.error);
      };
      const deadline = setTimeout(() => {
        detach();
        void this.stopQuotaWorker().finally(() => finish(new Error('한도 조회 이력의 저장 시간이 초과됐습니다.')));
      }, 10000);
      deadline.unref();
      worker.once('message', done); worker.once('error', finish); worker.once('exit', exited);
      try { worker.postMessage({batch,source}); } catch (error) { finish(error); }
    });
  }
  private stopQuotaWorker(): Promise<void> {
    clearTimeout(this.quotaIdle);
    this.quotaIdle = undefined;
    const worker = this.quotaWorker;
    this.quotaWorker = undefined;
    const stop = worker ? this.terminateWorker(worker) : Promise.resolve();
    const previous = this.quotaStopping;
    const next = (previous ? previous.then(() => stop, () => stop) : stop).finally(() => {
      if (this.quotaStopping === next) this.quotaStopping = undefined;
    });
    this.quotaStopping = next;
    return next;
  }
  private flushSamples():Promise<void> {
    if (this.quotaFlight) return this.quotaFlight;
    if (!this.quotaQueue.length) return Promise.resolve();
    clearTimeout(this.quotaIdle);
    this.quotaFlight = Promise.resolve().then(async () => {
      while (this.quotaQueue.length) {
        // Keep a very large provider response intact without sending a burst of them together.
        let size = 0, count = 0;
        while (count < Math.min(32, this.quotaQueue.length)) {
          const units = quotaUnits(this.quotaQueue[count].value);
          if (count && size + units > quotaBatchUnits) break;
          size += units; count++;
        }
        const batch = this.quotaQueue.splice(0, count);
        const error = await this.writeSamples(batch).then(() => undefined, error => {
          // The next observation carries these again. The ledger keeps one copy of each.
          this.quotaUnsaved = [...this.quotaUnsaved, ...batch].slice(-32);
          this.noteDamage(error);
          return because(quotaFailure, error);
        });
        if (error !== this.quotaError) {
          this.quotaError = error;
          if (!this.closed) this.changed();
        }
      }
    }).finally(() => {
      this.quotaFlight = undefined;
      if(this.quotaQueue.length)return this.flushSamples();
      if (!this.closed) {
        this.quotaIdle = setTimeout(() => { void this.stopQuotaWorker().catch(() => {}); }, 25_000);
        this.quotaWorker?.unref(); this.quotaIdle.unref();
      }
    });
    return this.quotaFlight;
  }
  report(input:AnalyticsQuery):AnalyticsReport {
    const {query,error}=this.reachable(parseAnalyticsQuery(input));
    return analyticsReport(this.directory,query,query.allDevices?this.targets():[],this.status(query,error),this.activeWorks());
  }
  // Records from other devices need current device settings. Without them, count this Mac only.
  private reachable(query:AnalyticsQuery):{query:AnalyticsQuery;error?:string} {
    if(!query.allDevices)return {query};
    try{this.targets();return {query};}
    catch(error){return {query:{...query,allDevices:false},error:reason(error)};}
  }
  private status(query:AnalyticsQuery,deviceError?:string) {
    const error=deviceError??this.error??this.quotaError??(query.allDevices?this.remoteError:undefined);
    return {collecting:!!this.flight,...(error?{error}:{}),...(this.problems?.length?{problems:this.problems}:{})};
  }
  reportInWorker(input:AnalyticsQuery,mode:'read'|'collect'='read'):Promise<AnalyticsReport> {
    // A manual collection can finish after a newer filter has reached the queue.
    const order=++this.reportOrder;
    if(mode==='collect'){
      return Promise.all([this.collectAll(),this.collectRemote(input,true)]).then(()=>this.withRemaining(this.queueReport(input,order)));
    }
    return this.withRemaining(this.queueReport(input,order));
  }
  // A round looks at 256 known files. Only a request waits until every file had its turn.
  private async collectAll():Promise<void> {
    // The worker may already have enumerated the sources. Late requests
    // share the next collection through collect() once this one exits.
    if(this.flight&&this.sourcesSent)await this.flight;
    this.inventory='restart';
    do await this.collect();while(this.unseen&&!this.closed);
  }
  private withRemaining(report:Promise<AnalyticsReport>):Promise<AnalyticsReport> {
    const {remaining}=this;
    return remaining?report.then(value=>({...value,remaining})):report;
  }
  private ledgerIdentity() {return lstatSync(join(this.directory,'usage.sqlite'),{throwIfNoEntry:false});}
  private noteDamage(error:unknown,collecting=false) {
    if(this.closed||!ledgerDamaged(error))return error;
    const known=this.damaged,file=this.ledgerIdentity();
    this.damaged=file&&{dev:file.dev,ino:file.ino,collecting:collecting||!!known?.collecting};
    if(!known)this.changed();
    return namedDamage(error);
  }
  /** SQLite found the present ledger broken. It stays so until another file takes its place or a collection succeeds again. */
  get ledgerDamaged() {
    const current=this.damaged&&this.ledgerIdentity();
    if(!current||current.dev!==this.damaged!.dev||current.ino!==this.damaged!.ino)this.damaged=undefined;
    return !!this.damaged;
  }
  /** Keeps the damaged ledger under another name and prepares a new one for the next collection. Unread says why CLIs in external terminals lost their account. */
  async startOver():Promise<{file:string;unread?:unknown}|undefined> {
    for(;;){
      const running=[this.migration,this.flight,this.remoteFlight,this.reportActive?.promise,this.csvActive?.promise,this.quotaFlight].filter(task=>!!task);
      if(!running.length)break;
      await Promise.allSettled(running);
    }
    if(this.closed)throw new Error('사용량 분석이 종료되었습니다.');
    if(!this.ledgerDamaged)return;
    const {dev,ino}=this.damaged!;
    let file='',running:ReturnType<typeof UsageLedger.runningTerminals>=[],unread:unknown;
    // Every later request waits here, as it does for a new format.
    const replaced=(async()=>{
      const reader=this.pageReader;
      this.pageReader=undefined;
      this.closeReportReadDb();
      await Promise.all([reader?.close(),this.stopQuotaWorker(),...[this.worker,this.reportWorker].map(worker=>worker&&this.terminateWorker(worker))]);
      try{running=UsageLedger.runningTerminals(this.directory);}catch(error){unread=error;}
      file=keepDamagedLedger(this.directory,{dev,ino});
      this.damaged=this.schemaReady=this.workBackfill=this.error=this.quotaError=this.problems=this.cachedLocalRevision=undefined;
      this.workOffset=this.remoteAt=this.remaining=0;this.reportCache.clear();
    })().finally(()=>{this.migration=undefined;});
    this.migration=replaced;
    await replaced;
    await this.prepareLedger('initialize');
    if(running.length)try{
      const ledger=new UsageLedger(this.directory);
      try{ledger.continueTerminals(running);}finally{ledger.close();}
    }catch(error){unread=error;}
    return {file,unread};
  }
  private queueReport(input:AnalyticsQuery,order:number):Promise<AnalyticsReport> {
    if(this.closed)return Promise.reject(new Error('사용량 분석이 종료되었습니다.'));
    const migration=this.prepareLedger();
    if(migration)return migration.then(()=>this.queueReport(input,order));
    if (this.quotaFlight || this.quotaQueue.length) return this.flushSamples().then(() => this.queueReport(input,order));
    const {query,error:deviceError}=this.reachable(parseAnalyticsQuery(input));
    let snapshot;
    try{snapshot=this.reportKey(query,deviceError);}catch(error){return Promise.reject(this.noteDamage(error));}
    if(snapshot.localRevision!==this.cachedLocalRevision){
      this.reportCache.clear();this.cachedLocalRevision=snapshot.localRevision;
    }
    // Pin the selected version before either queueing or starting a worker.
    query.priceVersion=snapshot.priceVersion;
    const {key,cacheKey,remote,status,collectedAt}=snapshot,cached=this.reportCache.get(cacheKey);
    // A cache hit or a return to the active view also replaces an older pending selection.
    const pending=this.reportPending;
    if(pending?.key===key&&sameBounds(pending.query,query)){
      pending.order=Math.max(pending.order,order);
      return pending.promise;
    }
    if(pending&&pending.order<order){
      this.reportPending=null;
      pending.reject(supersededQuery());
    }
    if(cached) {
      if(cached.collectedAt===collectedAt&&cached.collecting===status.collecting&&isDeepStrictEqual(cached.remote,remote))return Promise.resolve(cached);
      const current={...cached,remote,collectedAt,collecting:status.collecting};
      if(validatedReports.has(cached))validatedReports.add(current);
      this.reportCache.set(cacheKey,current);
      return Promise.resolve(current);
    }
    const active=this.reportActive;
    if(active?.key===key&&sameBounds(active.query,query)){
      if(active.collectedAt===collectedAt&&active.collecting===status.collecting)return active.promise;
      // An unchanged collection can finish while the worker returns. Use the
      // joiner's observation unless the calculation read a later collection.
      return active.promise.then(report=>{
        const later=report.collectedAt!==active.collectedAt&&(report.collectedAt??0)>(collectedAt??0);
        const updated={...report,collectedAt:later?report.collectedAt:collectedAt,collecting:status.collecting};
        if(validatedReports.has(report))validatedReports.add(updated);
        return updated;
      });
    }
    if(query.comparison){
      const {group}=query.comparison;
      // A selection can span multiple cached reports for the same snapshot.
      const prior:NonNullable<AnalyticsReport['comparison']>['series']=[];
      for(const [source,previous] of this.reportCache){
        if(previous.error||!source.startsWith(snapshot.scope))continue;
        const report=source.startsWith(snapshot.ranking)?previous:rerank(previous,query.rankBy==='tokens'?byTokens:byCost);
        if(!report)continue;
        if(report.comparison?.group===group)prior.push(...report.comparison.series);
        const rows=report[group],keys=comparisonKeys(rows,query.comparison.keys);
        const series=keys.flatMap(key=>{
          const saved=prior.find(item=>item.total.key===key);
          if(saved)return [saved];
          // Each event contributes once per group and once per day in ledger order.
          // A single group shares the daily rows. On a single day each group total is its daily row.
          if(rows.length!==1&&report.days.length!==1)return [];
          const total=rows.find(row=>row.key===key);
          if(!total)return []; // An explicitly selected row can be outside the ranking.
          if(rows.length===1)return [{total,days:report.days}];
          const [day]=report.days;
          return [{total,days:[{...total,key:day.key,label:day.label,provider:null}]}];
        });
        if(series.length===keys.length){
          const derived={...report,remote,collectedAt,collecting:status.collecting,comparison:{group,series}};
          if(validatedReports.has(previous))validatedReports.add(derived);
          return Promise.resolve(derived);
        }
      }
    }
    if(this.reportActive){
      if(this.reportPending)return Promise.reject(supersededQuery());
      let resolve!:(value:AnalyticsReport)=>void,reject!:(error:Error)=>void;
      const promise=new Promise<AnalyticsReport>((yes,no)=>{resolve=yes;reject=no;});this.reportPending={key,order,query:deviceError?{...query,allDevices:true}:query,resolve,reject,promise};return promise;
    }
    return this.beginReport(query,snapshot);
  }
  // Keep only the thread between filters. Each calculation closes its ledger
  // before replying and the queue admits one calculation at a time.
  private reportThread(path:string) {
    clearTimeout(this.reportIdle);
    this.reportIdle=undefined;
    if(this.reportWorker){this.reportWorker.ref();return this.reportWorker;}
    const worker=this.reportWorker=new Worker(path,{workerData:{task:'report',directory:this.directory},resourceLimits:{maxOldGenerationSizeMb:512}});
    const stopped=()=>{if(this.reportWorker===worker){clearTimeout(this.reportIdle);this.reportIdle=undefined;this.reportWorker=null;}};
    worker.on('error',()=>{stopped();void this.terminateWorker(worker);});
    worker.once('exit',stopped);
    return worker;
  }
  // A timer in the request closure can retain the resolved report even when
  // its quota history is too large for the report cache.
  private idleReportThread(worker:Worker) {
    worker.unref();
    this.reportIdle=setTimeout(()=>{
      this.reportIdle=undefined;
      if(this.reportWorker===worker)this.reportWorker=null;
      void this.terminateWorker(worker);
    },20000).unref();
  }
  private calculateReport(query:AnalyticsQuery,{targets,activeWorks,status}:ReturnType<AnalyticsService['reportKey']>):Promise<AnalyticsReport> {
    const path=this.workerPath();
    if(!existsSync(path))return Promise.resolve().then(()=>analyticsReport(this.directory,query,targets,status,activeWorks));
    return new Promise<AnalyticsReport>((resolve,reject)=>{
      const worker=this.reportThread(path),sequence=++this.reportSequence;
      let failure:Error|undefined;
      const fail=(error:Error)=>{
        failure??=error;
        if(this.reportWorker===worker){clearTimeout(this.reportIdle);this.reportIdle=undefined;this.reportWorker=null;}
        void this.terminateWorker(worker);
      };
      const timeout=setTimeout(()=>fail(new Error('사용량 보고서 계산 시간이 초과됐습니다. 기간이나 필터를 좁히세요.')),30000);
      timeout.unref();
      const interrupted=()=>{
        clearTimeout(timeout);
        reject(failure??new Error('사용량 보고서 계산이 중단되었습니다.'));
      };
      const failed=(error:unknown)=>{failure??=calculationFailure('사용량 보고서를 계산하지 못했습니다.',error);};
      worker.once('error',failed);
      worker.once('exit',interrupted);
      worker.once('message',(raw:unknown)=>{
        if(failure||this.closed)return;
        try{
          const result=reportResult.parse(raw);
          if(result.sequence!==sequence)throw new Error('사용량 보고서를 계산하지 못했습니다.');
          if(!result.ok)throw workerFailure(result);
          clearTimeout(timeout);
          worker.off('error',failed);
          worker.off('exit',interrupted);
          this.idleReportThread(worker);
          validatedReports.add(result.report);
          resolve(result.report);
        }catch(error){fail(error as Error);}
      });
      try{worker.postMessage({sequence,query,targets:targets.map(({id,name,authorization,origin})=>({id,name,authorization,origin})),status,activeWorks});}
      catch(error){fail(error as Error);}
    });
  }
  private beginReport(query:AnalyticsQuery,snapshot:ReturnType<AnalyticsService['reportKey']>):Promise<AnalyticsReport> {
    const {key,localRevision,targets,status,collectedAt}=snapshot,verify=this.verifyGrants(targets);
    // The next request reads the ledger revisions and range boundaries before looking up this entry.
    const promise=this.calculateReport(query,snapshot).then(report=>{
      verify();
      // Oversized history still reaches the caller intact. Avoid retaining up
      // to eight copies of large, identical provider labels across filters.
      const units=report.quotaSamples.reduce((total,sample)=>total+quotaUnits(sample),0);
      if(localRevision===this.cachedLocalRevision&&units<=quotaBatchUnits&&isDeepStrictEqual(report.remote,snapshot.remote)){
        this.reportCache.set(snapshot.cacheKey,report);
        while(this.reportCache.size>8)this.reportCache.delete(this.reportCache.keys().next().value!);
      }
      return report;
    },error=>{throw this.noteDamage(error);}).finally(()=>{
      this.reportActive=null;const pending=this.reportPending;this.reportPending=null;
      if(pending) {
        try{this.queueReport(pending.query,pending.order).then(pending.resolve,pending.reject);}
        catch(error){pending.reject(error as Error);}
      }
    });
    this.reportActive={key,query,promise,collectedAt,collecting:status.collecting};return promise;
  }
  private workerPath() {return join(dirname(this.entry.replace(/\/app\.asar\//,'/app.asar.unpacked/')),'usage-worker.cjs');}
  csv(query:AnalyticsQuery) {return analyticsCsv(this.directory,query,query.allDevices?this.targets():[],new Map());}
  csvInWorker(input:AnalyticsQuery,names:ReadonlyMap<string,string>=new Map()):Promise<string> {
    if(this.closed)return Promise.reject(new Error('사용량 분석이 종료되었습니다.'));
    const migration=this.prepareLedger();
    if(migration)return migration.then(()=>this.csvInWorker(input,names));
    const query=parseAnalyticsQuery(input),targets=this.csvTargets(query),verify=this.verifyGrants(targets);
    query.priceVersion??=this.withLedger(ledger=>ledger.metadata('price-active'))??PRICE_VERSION;
    const key=JSON.stringify([query,targets.map(({id,authorization,origin})=>[id,authorization,origin]).sort(),[...names]]);
    if(this.csvActive)return this.csvActive.key===key?this.csvActive.promise:Promise.reject(new Error('CSV를 내보내는 중입니다. 완료한 뒤 다시 시도하세요.'));
    if(!existsSync(this.workerPath()))return Promise.reject(new Error('CSV 작업 파일을 찾지 못했습니다. 앱을 다시 설치하세요.'));
    const calculation=new Promise<string>((resolve,reject)=>{
      const worker=new Worker(this.workerPath(),{workerData:{task:'csv',directory:this.directory,query,names,targets:targets.map(({id,authorization,origin})=>({id,authorization,origin}))},resourceLimits:{maxOldGenerationSizeMb:256}});this.csvWorker=worker;
      let value:string|undefined,failure:Error|undefined;
      const timeout=setTimeout(()=>{failure=new Error('CSV 계산 시간이 초과됐습니다. 기간이나 필터를 좁히세요.');void this.terminateWorker(worker);},30000);
      timeout.unref();
      worker.once('message',(raw:unknown)=>{try{const result=csvResult.parse(raw);if(!result.ok)throw workerFailure(result);value=result.csv;}catch(error){failure=error as Error;void this.terminateWorker(worker);}});
      worker.once('error',error=>{failure=calculationFailure('CSV를 계산하지 못했습니다.',error);});
      worker.once('exit',code=>{
        clearTimeout(timeout);this.csvWorker=null;
        if(this.closed)failure=new Error('사용량 분석이 종료되었습니다.');
        else try{verify();}catch(error){failure=error as Error;}
        if(failure||value===undefined||code!==0)reject(this.noteDamage(failure??new Error('CSV 계산이 중단되었습니다.')));else resolve(value);
      });
    });
    const promise=calculation.finally(()=>{this.csvActive=null;});this.csvActive={key,promise};return promise;
  }
  async close() {
    this.closed=true;this.remoteAbort?.abort();this.reportCache.clear();
    clearTimeout(this.reportIdle);
    this.reportIdle=undefined;
    clearTimeout(this.collectIdle);
    this.collectIdle=undefined;
    if(this.timer)clearTimeout(this.timer);
    this.timer=null;
    this.reportPending?.reject(new Error('사용량 분석이 종료되었습니다.'));this.reportPending=null;
    this.closeReportReadDb();
    const deadline=performance.now()+this.closeTimeoutMs;
    this.quotaQueue.push(...this.quotaUnsaved.splice(0));
    const pending=Promise.allSettled([this.migration,this.flight,this.remoteFlight,this.reportActive?.promise,this.csvActive?.promise,
      this.pageReader?.close(),this.flushSamples()]);
    const collectWorker=this.worker;
    this.worker=null;
    const retiring=[...this.retiringWorkers];
    const stopped=await Promise.allSettled([this.migrationWorker?.terminate(),this.csvWorker?.terminate(),this.reportWorker?.terminate(),collectWorker?.terminate(),...retiring.map(worker=>this.terminateWorker(worker))]);
    let timer:NodeJS.Timeout|undefined;
    const timedOut=await Promise.race([
      pending.then(()=>false),
      new Promise<boolean>(resolve=>{
        timer=setTimeout(()=>resolve(true),Math.max(0,deadline-performance.now()));
        timer.unref();
      }),
    ]);
    if(timer)clearTimeout(timer);
    if(timedOut){
      this.quotaQueue.length=0;
      const lateCollectWorker=this.worker as Worker|null;
      this.worker=null;
      await Promise.allSettled([
        this.stopQuotaWorker().then(()=>this.quotaFlight),
        this.csvWorker ? this.terminateWorker(this.csvWorker) : undefined,
        this.reportWorker ? this.terminateWorker(this.reportWorker) : undefined,
        lateCollectWorker ? this.terminateWorker(lateCollectWorker) : undefined,
        ...[...this.retiringWorkers].map(worker=>this.terminateWorker(worker)),
      ]);
    } else {
      await Promise.allSettled([
        this.stopQuotaWorker(),
        ...[...this.retiringWorkers].map(worker=>this.terminateWorker(worker)),
      ]);
    }
    for(const result of stopped)if(result.status==='rejected')throw result.reason;
  }
}
