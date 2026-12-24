import { DatabaseSync } from 'node:sqlite';
import { constants, openSync, closeSync, fsyncSync, lstatSync, realpathSync, renameSync, chmodSync, statfsSync, type Stats } from 'node:fs';
import { join, basename } from 'node:path';
import { hash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import * as z from 'zod';
import { StateFileWriter, StatePublicationError, STATE_FILE_MAX_BYTES } from './state-file';
import { stableDirectoryIdentity } from './volume-identity';
import { explained } from './operation-error';
import { sqliteDamaged } from './sqlite-readonly';
import { isNativeUuid, nativeKey } from './usage-parser';
import type { Account, ManagedSession } from '../shared/types';
import type { OpenConversations, Visit } from './external-conversations';
import type { AnalyticsQuery } from '../shared/analytics-query';
import { responseTokenLimit, usageEventSchema, executionSchema, quotaSampleSchema, type UsageEvent, type CountedEvent, type WorkExecution, type QuotaSample } from '../shared/analytics';

export const usageKey = (value: string) => hash('sha256', value);
const entry = (path: string) => { try { return lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; } };
export type LedgerIdentity = Pick<Stats,'dev'|'ino'>;
const same = (a: LedgerIdentity, b: LedgerIdentity) => a.dev === b.dev && a.ino === b.ino;
const currentVersion = 7;
export const migrationFailure = '사용량 기록을 새 형식으로 바꾸지 못했습니다. 기존 기록 파일을 보존하고 저장 공간과 잠금 상태를 확인한 뒤 다시 시도하세요.';
export class MigrationRequired extends Error {
  constructor(readonly version:number){super(migrationFailure);}
}
export function ledgerBusy(error:unknown) {
  const code=((error as {errcode?:number}|undefined)?.errcode??0)&0xff;
  return code===5||code===6;
}
export const damagedLedger='사용량 기록 파일이 손상되었습니다. SwapDesk 창 위쪽 안내에서 원본을 보관하고 다시 만드세요.';
export class LedgerDamaged extends Error {}
export function ledgerDamaged(error:unknown):boolean {
  return sqliteDamaged(error)||error instanceof LedgerDamaged||error instanceof Error&&ledgerDamaged(error.cause);
}
/** Damage names the way out before the reason. Every other error stays as it is. */
export const namedDamage=(error:unknown)=>ledgerDamaged(error)&&!(error as Error).message.startsWith(damagedLedger)?explained(damagedLedger,error):error;
/** Keeps a damaged database under another name, with its log for recovery tools. The log moves first, because SQLite would write a leftover one into the next database. */
export function keepDamagedLedger(directory:string,damaged:LedgerIdentity,name:'usage'|'codex-goals'='usage') {
  const root=realpathSync(directory),file=join(root,`${name}.sqlite`),current=ledgerFile(file);
  if(!current||!same(current,damaged))throw new Error('확인하는 동안 파일이 바뀌어 다시 만들지 않았습니다. 바뀐 파일은 그대로 두었습니다. 다시 시도하세요.');
  const target=(suffix:string)=>{
    for(let copy=1;;copy++){const path=join(root,`${name}-damaged-${current.ino}${copy>1?`-${copy}`:''}.sqlite${suffix}`);if(!entry(path))return path;}
  };
  const sync=()=>{const fd=openSync(root,constants.O_RDONLY);try{fsyncSync(fd);}finally{closeSync(fd);}};
  const keepLog=()=>{for(const suffix of ['-wal','-shm','-journal'])if(sidecar(file+suffix))renameSync(file+suffix,target(suffix));};
  keepLog();sync();
  const kept=target('');
  renameSync(file,kept);
  // Another process can have opened the damaged ledger in between.
  if(!entry(file))keepLog();
  sync();
  return kept;
}
function ledgerVersion(db:DatabaseSync) {
  const version=Number(db.prepare('PRAGMA user_version').get()!.user_version);
  if(version>currentVersion)throw new Error('이 앱보다 새로운 사용량 기록입니다. 앱을 업데이트하세요.');
  return version;
}
// Unused space worth returning to the disk: only a conversion leaves most of a large file empty.
function emptyBytes(db:DatabaseSync) {
  const read=(name:string)=>Number(Object.values(db.prepare(`PRAGMA ${name}`).get()!)[0]);
  const free=read('freelist_count'),bytes=free*read('page_size');
  return free*2>read('page_count')&&bytes>=32*1024*1024?bytes:0;
}
function freeSpace(root:string) {const {bavail,bsize}=statfsSync(root);return bavail*bsize;}
function ledgerFile(file:string) {
  const before=entry(file);
  if(before&&(!before.isFile()||before.nlink!==1))throw new Error('사용량 기록 파일이 변경되었습니다. 원본을 보존한 뒤 확인하세요.');
  return before;
}
function reserveFile(file:string) {
  try { closeSync(openSync(file,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600)); }
  catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
  const reserved=ledgerFile(file);
  if(!reserved)throw new Error('사용량 기록 파일이 변경되었습니다. 원본을 보존한 뒤 확인하세요.');
  return reserved;
}
// SQLite can unlink a sidecar as another connection finishes closing. A zero-link
// observation is valid only if the directory entry is gone or regular on recheck.
function sidecar(path:string) {
  let current=entry(path);
  if(current?.isFile()&&current.nlink===0)current=entry(path);
  if(current&&(!current.isFile()||current.nlink!==1))throw new Error('사용량 기록의 보조 파일이 변경되었습니다.');
  return current;
}
const endSchema=z.object({id:z.string().uuid(),state:z.enum(['stopped','interrupted']),at:z.number().int().nonnegative().safe()}).strict();
const managedLaunch=executionSchema.omit({process:true}).extend({
  external:z.literal(false), state:z.literal('running'), endedAt:z.null(),
});
const managedBinding=z.object({
  id:endSchema.shape.id,workId:executionSchema.shape.workId,bind:executionSchema.shape.nativeId.unwrap(),
}).strict();
const managedChange=z.object({
  origin:z.string().uuid(),volume:z.string().uuid(),ino:z.number().int(),
  change:z.union([managedLaunch,managedBinding]),
}).strict();
const historyEntry=z.union([endSchema,managedChange]);
const historyEntries=z.array(historyEntry);
const endings=(raw:Buffer|null)=>raw?historyEntries.parse(JSON.parse(raw.toString('utf8'))):[];
function readHistory(file:StateFileWriter) {
  for(let attempt=0;;attempt++){
    const before=entry(file.file);
    try{return file.read();}
    catch(error){
      // Recovery publishes a new file after SQL commit. Re-read only a complete
      // replacement in this directory, never an in-place edit or a partial read.
      const current=entry(file.file);
      if(attempt>=2||!before?.isFile()||!current?.isFile()||same(before,current)||
          [before,current].some(stat=>stat.nlink!==1||stat.uid!==process.getuid?.()||(stat.mode&0o7777)!==0o600))throw error;
    }
  }
}
const projectFields=(origin:string,cwd:string)=>({projectId:usageKey(`${origin}:${cwd}`),project:basename(cwd).slice(0,160)});
function startFields(origin:string,account:Account,nativeId:string|null,cwd:string,revision:number) {
  return {provider:account.provider,accountId:account.id,accountName:account.name,nativeId:nativeId&&nativeKey(nativeId),
    ...projectFields(origin,cwd),settingsRevision:revision};
}
const codexStorageScope=z.union([z.literal('profile'),z.string().refine(isNativeUuid).transform(nativeKey)]);
const terminalStart = executionSchema.omit({workId:true,endedAt:true,state:true,external:true}).extend({
  protect:codexStorageScope.optional(),
  process:executionSchema.shape.process.unwrap(), origin:z.string().uuid(), dev:z.number().int(), ino:z.number().int(),
});
const maxStarts = 64;
const pendingStarts = z.array(terminalStart).max(maxStarts);
const maxStartBytes = 128 * 1024;
const maxTerminalConversion = 32 * 1024 * 1024;
type TerminalLaunch = Pick<WorkExecution,'provider'|'accountId'|'nativeId'|'projectId'|'process'> & { directoryId?: string; protect?: string };
export type TerminalSnapshot = {origin:string; launches:TerminalLaunch[]};
function readStarts(file:StateFileWriter) {
  const current=entry(file.file);
  if(current&&(!current.isFile()||current.nlink!==1||current.uid!==process.getuid?.()||(current.mode&0o7777)!==0o600))
    throw new Error('터미널 실행 이력의 임시 저장 파일을 확인하세요.');
  const bytes=file.read(maxStartBytes);
  const records=bytes?pendingStarts.parse(JSON.parse(bytes.toString('utf8'))):[];
  return {bytes,records};
}
function appendStart(file:StateFileWriter,record:z.infer<typeof terminalStart>) {
  const {bytes,records}=readStarts(file);
  if(records.some(item=>item.id===record.id))return true;
  if(records.length>=maxStarts)return false;
  const next=Buffer.from(JSON.stringify(pendingStarts.parse([...records,record])));
  return next.length<=maxStartBytes&&{next,bytes};
}
// Terminals that start together and the collection that takes their starts over change this file one after another.
function deferStart(directory:string,record:z.infer<typeof terminalStart>) {
  const file=new StateFileWriter(join(directory,'usage-starts.json'));
  return file.withFileLockSync(()=>{
    const change=appendStart(file,record);
    if(typeof change==='boolean')return change;
    file.write(change.next,change.bytes,{beforeReplace:()=>UsageLedger.assertPrepared(directory,record)});
    return true;
  },true);
}
// The app answers a waiting terminal from its main thread, so its disk syncs run elsewhere.
async function deferStartAsync(directory:string,record:z.infer<typeof terminalStart>) {
  const file=new StateFileWriter(join(directory,'usage-starts.json'));
  return file.inTurn(async()=>{
    const change=appendStart(file,record);
    if(typeof change==='boolean')return change;
    await file.writeAsync(change.next,change.bytes,{beforeReplace:()=>UsageLedger.assertPrepared(directory,record)});
    return true;
  });
}
// Requests of one conversation repeat the same names and owners. Each distinct
// combination is stored once. A stored scope is never changed or removed. Its
// remote column is 0 for this device, 1 for a peer and 2 for a withdrawn local event.
const scopeColumns={provider:'provider',nativeId:'native',parentNativeId:'parent',model:'model',accountId:'account',accountName:'account_name',
  projectId:'project',project:'project_name',workId:'work',executionId:'execution',attribution:'attribution',origin:'origin'} as const;
const scopeFields=Object.keys(scopeColumns) as Array<keyof typeof scopeColumns>;
// What the transcript itself named as the project. An empty ID means it named none.
type Transcript=[projectId:string,project:string];
type Scope=Pick<UsageEvent,keyof typeof scopeColumns> & {remote:boolean;transcript:Transcript|null};
type EventRow={n:number;id:Uint8Array;at:number;scope:number;request:string;input:number;output:number;cache_read:number;cache_write:number;
  cache_write_5m:number;cache_write_1h:number;cache_write_unknown:number;context:number|null};
type Counters=Pick<UsageEvent,'input'|'output'|'cacheRead'|'cacheWrite'|'cacheWrite5m'|'cacheWrite1h'|'cacheWriteUnknown'|'contextTokens'>;
type StoredEvent={n:number;value:UsageEvent;remote:boolean;transcript:Transcript|null;cache:boolean;model:boolean};
// A request read from a Codex file. A fork can copy its source's header and rows.
export type CodexRow={event:UsageEvent;header?:string};
type EventWrite=Pick<StoredEvent,'n'|'value'|'remote'|'transcript'>;
type Conflict={cache:boolean;model:boolean};
const threadOf=(alias='')=>`lower(coalesce(${alias}parent,${alias}native))`;
const eventId=(value:string)=>Buffer.from(value,'hex');
const eventHex=(value:Uint8Array)=>Buffer.from(value.buffer,value.byteOffset,value.byteLength).toString('hex');
// A Codex request ID starts with the time of its own event. Store only the rest,
// which starts with a colon. Other IDs with a special first character are marked.
const encodeRequest=(id:string,at:number)=>{
  const time=new Date(at).toJSON();
  return time&&id.startsWith(time+':')?id.slice(time.length):/^[:=]/.test(id)?'='+id:id;
};
const decodeRequest=(value:string,at:number)=>value[0]===':'?new Date(at).toJSON()+value:value[0]==='='?value.slice(1):value;
const contextSum=(v:Omit<Counters,'contextTokens'>)=>v.input+v.cacheRead+v.cacheWrite+v.cacheWrite5m+v.cacheWrite1h+v.cacheWriteUnknown;
// NULL is the sum of the input counters, as in almost every event, and -1 is unknown.
const encodeCounters=(v:Counters)=>[v.input,v.output,v.cacheRead,v.cacheWrite,v.cacheWrite5m,v.cacheWrite1h,v.cacheWriteUnknown,
  v.contextTokens===contextSum(v)?null:v.contextTokens??-1];
const decodeContext=(context:number|null,counters:Omit<Counters,'contextTokens'>)=>context===null?contextSum(counters):context<0?null:context;
function decodeCounters(row:Omit<EventRow,'n'|'id'|'request'>):Counters {
  const counters={input:row.input,output:row.output,cacheRead:row.cache_read,cacheWrite:row.cache_write,
    cacheWrite5m:row.cache_write_5m,cacheWrite1h:row.cache_write_1h,cacheWriteUnknown:row.cache_write_unknown};
  return {...counters,contextTokens:decodeContext(row.context,counters)};
}
// The key order is that of the schema, so a restored original matches byte for byte.
const usageEvent=(id:string,requestId:string,at:number,scope:Pick<UsageEvent,keyof typeof scopeColumns>,counters:Counters):UsageEvent=>({
  id,origin:scope.origin,provider:scope.provider,nativeId:scope.nativeId,parentNativeId:scope.parentNativeId,requestId,at,model:scope.model,
  accountId:scope.accountId,accountName:scope.accountName,projectId:scope.projectId,project:scope.project,workId:scope.workId,executionId:scope.executionId,
  input:counters.input,output:counters.output,cacheRead:counters.cacheRead,cacheWrite:counters.cacheWrite,cacheWrite5m:counters.cacheWrite5m,
  cacheWrite1h:counters.cacheWrite1h,cacheWriteUnknown:counters.cacheWriteUnknown,contextTokens:counters.contextTokens,attribution:scope.attribution});
const eventFields=Object.keys(usageEventSchema.shape) as Array<keyof UsageEvent>;
const sameEvent=(a:UsageEvent,b:UsageEvent)=>eventFields.every(key=>a[key]===b[key]);
type Candidate=WorkExecution & {confirmedThrough?:number};
type Boundary={at:number;execution:Candidate|null};
type Candidates={rows:Candidate[];visits:Omit<Visit,'seen'>[];timeline?:Boundary[]};
// A conversation can survive many restarts. Build its attribution boundaries
// once per execution revision. The last observed millisecond is inclusive.
function executionBoundaries(rows:Candidate[]) {
  const changes:Array<{at:number;run:Candidate;start:boolean}>=[];
  for(const run of rows){
    if(run.endedAt!==null&&run.endedAt<run.startedAt)continue;
    changes.push({at:run.startedAt,run,start:true});
    if(run.endedAt!==null&&run.endedAt<Number.MAX_SAFE_INTEGER)changes.push({at:run.endedAt+1,run,start:false});
  }
  changes.sort((a,b)=>a.at-b.at);
  const active=new Set<Candidate>(),timeline:Boundary[]=[];
  for(let i=0;i<changes.length;i++){
    const {at,run,start}=changes[i];
    if(start)active.add(run);else active.delete(run);
    if(changes[i+1]?.at===at)continue;
    const execution=active.size===1?active.values().next().value!:null;
    if(execution!==(timeline.at(-1)?.execution??null))timeline.push({at,execution});
  }
  return timeline;
}
const counterColumns='input INTEGER NOT NULL,output INTEGER NOT NULL,cache_read INTEGER NOT NULL,cache_write INTEGER NOT NULL,cache_write_5m INTEGER NOT NULL,cache_write_1h INTEGER NOT NULL,cache_write_unknown INTEGER NOT NULL,context INTEGER';
// The index holds the first 8 bytes of an ID. The full comparison settles the rare equal prefix.
const eventKey='substr(e.id,1,8)';
const storedEvent=`SELECT e.*,c.cache,c.model FROM events e INDEXED BY events_id CROSS JOIN event_scopes s ON s.id=e.scope LEFT JOIN usage_conflicts c ON c.event=e.n`;
const listedEvent=`${eventKey} IN (SELECT substr(unhex(value),1,8) FROM json_each(?)) AND e.id IN (SELECT unhex(value) FROM json_each(?))`;
const writeBatchSize = 100;
const eventUpdate = 'at,scope,request,input,output,cache_read,cache_write,cache_write_5m,cache_write_1h,cache_write_unknown,context'.split(',').map(name=>`${name}=excluded.${name}`).join(',');
// Attribution as it was before a correction. The bits name every correction that found the same row.
const correctionKinds=['events','v3-events','v3-event-time'];

export function quotaSnapshot(account: Account, status: QuotaSample['status']) {
  return { id: randomUUID(), value: { accountId: account.id, accountName: account.name, provider: account.provider,
    at: Date.now(), status, windows: status === 'ready' ? account.usage.windows.map(window => ({ ...window })) : [] } };
}

export class UsageLedger {
  readonly db: DatabaseSync;
  readonly origin: string;
  private readonly root: string;
  private readonly requested: string;
  private readonly rootIdentity: Stats;
  private readonly fileIdentity: Stats;
  readonly file: string;
  private depth=0;
  private statements=new Map<string, ReturnType<DatabaseSync['prepare']>>();
  private candidateVersion:string|null=null;
  private candidateCache: Map<string,Candidates>|null=null;
  private readonly scopeIds=new Map<string,number>();
  private readonly scopes=new Map<number,Scope>();
  private sql(query:string) {let statement=this.statements.get(query);if(!statement){statement=this.db.prepare(query);this.statements.set(query,statement);}return statement;}
  private check() {if(!this.depth)this.guard();}
  static assertPrepared(directory:string,file:LedgerIdentity) {
    const current=ledgerFile(join(directory,'usage.sqlite'));
    if(!current?.size||!same(current,file))throw new Error(migrationFailure);
  }
  // Read the live schema through SQLite, including any committed WAL pages.
  // Pin even an empty ledger before handing off schema creation and its
  // durable commits. A worker must never initialize a replacement file.
  static inspectSchema(directory:string,ready?:LedgerIdentity,initialize=false) {
    const file=join(directory,'usage.sqlite'),existing=ledgerFile(file);
    if(!initialize&&!existing?.size)return;
    const before=existing??reserveFile(file);
    const identity={dev:before.dev,ino:before.ino};
    if(!before.size)return {file:identity,upgrade:true};
    if(ready&&same(ready,before))return {file:ready,upgrade:false};
    sidecar(file+'-wal');sidecar(file+'-shm');
    let db:DatabaseSync|undefined;
    try{
      db=new DatabaseSync(file,{readOnly:true});
      const version=ledgerVersion(db);
      return {file:identity,upgrade:version<currentVersion||emptyBytes(db)>0,converts:version>0};
    }catch(error){
      // An exclusive writer can hide even the version. Let the worker check
      // this same file under its bounded busy timeout before deciding to migrate.
      if(!ledgerBusy(error))throw error;
      return {file:identity,upgrade:true};
    }finally{db?.close();}
  }
  // Set only with keepVersion. The event tables of an older ledger have another layout.
  readonly older: boolean;
  constructor(directory: string, busyTimeout = 750, options?:{source?:LedgerIdentity; deferMigration?:boolean; keepVersion?:boolean; synchronous?:'FULL'|'NORMAL'}) {
    const migration=options?.source;
    this.requested = directory; this.root = realpathSync(directory); this.rootIdentity = lstatSync(this.root); this.file = join(this.root, 'usage.sqlite');
    const before = ledgerFile(this.file);
    if(migration&&(!before||!same(migration,before)))throw new Error('사용량 기록의 저장 위치가 변경되었습니다. 원본을 보존하고 앱을 다시 시작하세요.');
    this.fileIdentity = before ? lstatSync(this.file) : reserveFile(this.file);
    if(!this.fileIdentity.isFile()||this.fileIdentity.nlink!==1||migration&&!same(migration,this.fileIdentity))throw new Error('사용량 기록 파일이 변경되었습니다. 원본을 보존한 뒤 확인하세요.');
    this.check(); this.db = new DatabaseSync(this.file);
    try {
      this.db.exec(`PRAGMA busy_timeout=${Math.max(0, Math.floor(busyTimeout))}`);
      // A larger page reduces the number of page writes for dense imports.
      // Set it only on an empty file, before WAL. Existing ledgers keep theirs.
      if(this.fileIdentity.size===0)this.db.exec('PRAGMA page_size=8192');
      const version=ledgerVersion(this.db);
      this.older=!!options?.keepVersion&&version>0&&version<currentVersion;
      if(options?.deferMigration&&version<currentVersion&&before&&!this.older)throw new MigrationRequired(version);
      if(this.sql('PRAGMA journal_mode').get()?.journal_mode!=='wal')this.db.exec('PRAGMA journal_mode=WAL');
      const syncMode = options?.synchronous === 'NORMAL' && version === currentVersion ? 'NORMAL' : 'FULL';
      this.db.exec(`PRAGMA synchronous=${syncMode}`);
      if(version>0&&version<currentVersion&&!this.older){
        const needed=this.fileIdentity.size/3,free=freeSpace(this.root),size=(bytes:number)=>`${Math.round(bytes/1e6)} MB`;
        if(free<needed)throw new Error(`ENOSPC: ${size(needed)} needed, ${size(free)} free`);
      }
      if(version<currentVersion&&!this.older)this.transaction(()=>{
        const schemaVersion=ledgerVersion(this.db);
        if(schemaVersion===currentVersion)return;
        if (schemaVersion === 0) {
          this.db.exec(`CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS works(id TEXT PRIMARY KEY,provider TEXT NOT NULL,native TEXT,project_id TEXT NOT NULL,project TEXT NOT NULL,cwd TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS works_native ON works(provider,native);
            CREATE TABLE IF NOT EXISTS executions(id TEXT PRIMARY KEY,work TEXT NOT NULL,native TEXT,account TEXT NOT NULL,started INTEGER NOT NULL,ended INTEGER,data TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS executions_native ON executions(native,started);
            CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY,at INTEGER NOT NULL,provider TEXT NOT NULL,account TEXT,project TEXT NOT NULL,work TEXT,model TEXT,origin TEXT NOT NULL,data TEXT NOT NULL,remote INTEGER NOT NULL DEFAULT 0);
            CREATE INDEX IF NOT EXISTS events_time ON events(at); CREATE INDEX IF NOT EXISTS events_work ON events(work,at);
            CREATE TABLE IF NOT EXISTS sources(id TEXT PRIMARY KEY,data TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS quota(id TEXT PRIMARY KEY,account TEXT NOT NULL,at INTEGER NOT NULL,data TEXT NOT NULL);
            PRAGMA user_version=1;`);
          this.sql('INSERT OR IGNORE INTO metadata VALUES(?,?)').run('origin', randomUUID());
          this.setMetadata('claude-copies','done');
        }
        if(schemaVersion<2){
          this.db.exec(`CREATE TABLE IF NOT EXISTS correction_before(kind TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(kind,id));
            CREATE TABLE IF NOT EXISTS reconcile_queue(id TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS scan_directories(source TEXT NOT NULL,path TEXT NOT NULL,position INTEGER NOT NULL DEFAULT 0,generation INTEGER NOT NULL DEFAULT 0,signature TEXT NOT NULL DEFAULT '',error INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(source,path));
            CREATE TABLE IF NOT EXISTS scan_files(id TEXT PRIMARY KEY,source TEXT NOT NULL,path TEXT NOT NULL,pending INTEGER NOT NULL DEFAULT 1,checked INTEGER NOT NULL DEFAULT 0,modified REAL NOT NULL DEFAULT 0,loss INTEGER NOT NULL DEFAULT 0,error INTEGER NOT NULL DEFAULT 0);
            CREATE INDEX IF NOT EXISTS scan_pending ON scan_files(pending,id);
            PRAGMA user_version=2;`);
          if(schemaVersion===1){this.setMetadata('correction-v2',JSON.stringify({phase:'events',cursor:'',processed:0}));this.setMetadata('partial','true');this.setMetadata('collection-pending','true');}
        }
        if(schemaVersion<3){
          for(const table of ['executions','works']){
            if(!this.sql(`PRAGMA table_info(${table})`).all().some(column=>column.name==='verified'))
              this.db.exec(`ALTER TABLE ${table} ADD COLUMN verified INTEGER NOT NULL DEFAULT 0`);
          }
          this.db.exec('CREATE INDEX IF NOT EXISTS scan_file_path ON scan_files(path); CREATE INDEX IF NOT EXISTS scan_native_hint ON scan_files(substr(path,-42,36)) WHERE pending=1; CREATE INDEX IF NOT EXISTS executions_work_start ON executions(work,started); CREATE INDEX IF NOT EXISTS executions_start ON executions(started); CREATE INDEX IF NOT EXISTS executions_end ON executions(ended); CREATE INDEX IF NOT EXISTS quota_time ON quota(at); CREATE INDEX IF NOT EXISTS quota_account_time ON quota(account,at); PRAGMA user_version=3;');
          if(schemaVersion>0&&this.metadata('correction-v3')===null){
            this.setMetadata('correction-v3','');
            this.setMetadata('partial','true');this.setMetadata('collection-pending','true');
          }
        }
        if(schemaVersion<4)this.db.exec(`CREATE TABLE IF NOT EXISTS peer_scan(device TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(device,id));
          CREATE TABLE IF NOT EXISTS peer_retired(id TEXT PRIMARY KEY);
          PRAGMA user_version=4;`);
        // Request IDs identify copies, while the source owns its counters and withdrawals.
        if(schemaVersion<5){
          if(!this.sql('PRAGMA table_info(peer_retired)').all().some(column=>column.name==='origin'))
            this.db.exec(`CREATE TABLE peer_retired_v5(id TEXT NOT NULL,origin TEXT NOT NULL,PRIMARY KEY(id,origin)) WITHOUT ROWID;
              INSERT INTO peer_retired_v5 SELECT id,origin FROM events WHERE remote=1 AND id IN (SELECT id FROM peer_retired);
              DROP TABLE peer_retired;
              ALTER TABLE peer_retired_v5 RENAME TO peer_retired;`);
          this.db.exec('CREATE TABLE IF NOT EXISTS source_changes(at INTEGER PRIMARY KEY,revision INTEGER NOT NULL); PRAGMA user_version=5;');
          this.setMetadata('source-change-floor',String(this.revision() + Number(this.metadata('content-revision')||0)));
        }
        if(schemaVersion<6){
          this.db.exec(`CREATE TABLE IF NOT EXISTS transcript_projects(id TEXT PRIMARY KEY,project_id TEXT NOT NULL,project TEXT NOT NULL) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS external_observation(id TEXT PRIMARY KEY,at INTEGER NOT NULL) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS usage_conflicts(id TEXT PRIMARY KEY,cache INTEGER NOT NULL,model INTEGER NOT NULL) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS scan_proofs(id TEXT NOT NULL,start INTEGER NOT NULL,stop INTEGER NOT NULL,digest TEXT NOT NULL,PRIMARY KEY(id,start)) WITHOUT ROWID;
            CREATE TRIGGER IF NOT EXISTS remove_proofs AFTER DELETE ON scan_files BEGIN DELETE FROM scan_proofs WHERE id=old.id; END;
            DROP INDEX IF EXISTS scan_native_hint;
            CREATE INDEX scan_native_hint ON scan_files(lower(substr(path,-42,36)));
            CREATE INDEX IF NOT EXISTS executions_lower_native ON executions(lower(native));
            CREATE INDEX IF NOT EXISTS scan_source_path ON scan_files(source,path);
            CREATE INDEX IF NOT EXISTS scan_rotation ON scan_files(checked,id) WHERE pending=1;
            CREATE INDEX IF NOT EXISTS scan_recent ON scan_files(modified DESC,id) WHERE pending=1;
            CREATE INDEX IF NOT EXISTS scan_generation ON scan_directories(source,generation,path);
            CREATE TRIGGER IF NOT EXISTS remove_cursor AFTER DELETE ON scan_files BEGIN DELETE FROM sources WHERE id=old.id; END;
            PRAGMA user_version=6;`);
          if(schemaVersion>0) {
            this.setMetadata('normalize-v6','');
            this.setMetadata('partial','true');this.setMetadata('collection-pending','true');
            // Older confirmed events stored only the execution project. Empty
            // evidence prevents treating that value as a transcript observation.
            // Scan once and sort the IDs instead of fetching each row by ID.
            this.db.exec(`INSERT OR IGNORE INTO transcript_projects SELECT id,'','' FROM events NOT INDEXED WHERE remote=0 AND account IS NOT NULL ORDER BY id;
              DELETE FROM sources WHERE NOT EXISTS(SELECT 1 FROM scan_files f WHERE f.id=sources.id) AND NOT EXISTS(SELECT 1 FROM metadata WHERE key='correction-v2');
              UPDATE scan_directories SET signature='' WHERE signature<>'';`);
          }
        }
        this.storeCompactly();
      });
      this.origin = this.metadata('origin')!;
      for (const file of [this.file, this.file+'-wal', this.file+'-shm']) {
        const current = file===this.file?lstatSync(file):sidecar(file);
        if(!current)continue;
        if(!current.isFile() || current.nlink !== 1) throw new Error('사용량 기록의 보조 파일이 변경되었습니다.');
        if((current.mode&0o777)!==0o600){
          try{chmodSync(file,0o600);}catch(error){if(file===this.file||(error as NodeJS.ErrnoException).code!=='ENOENT'||sidecar(file))throw error;}
        }
      }
      this.check();
    } catch (error) { this.db.close(); throw error; }
  }
  guard() {
    if (realpathSync(this.requested) !== this.root || this.requested !== this.root && realpathSync(this.root) !== this.root || !same(lstatSync(this.root), this.rootIdentity) || !same(lstatSync(this.file), this.fileIdentity)) throw new Error('사용량 기록의 저장 위치가 변경되었습니다. 원본을 보존하고 앱을 다시 시작하세요.');
    sidecar(this.file+'-wal');sidecar(this.file+'-shm');
  }
  close() { this.db.close(); }
  // Rebuild the event tables in the caller's transaction. The previous tables
  // go only once every row and token total has been found again.
  private storeCompactly() {
    const cacheSize=this.db.prepare('PRAGMA cache_size').get()!.cache_size;
    const previous={events:'events_v6',correction_before:'corrections_v6',reconcile_queue:'queue_v6',usage_conflicts:'conflicts_v6',
      peer_scan:'scan_v6',peer_retired:'retired_v6',transcript_projects:'transcripts_v6'};
    this.db.exec(`PRAGMA cache_size=-131072;
      ${Object.entries(previous).map(([name,old])=>`ALTER TABLE ${name} RENAME TO ${old};`).join('')}
      CREATE TABLE event_scopes(id INTEGER PRIMARY KEY,provider TEXT NOT NULL,native TEXT NOT NULL,parent TEXT,model TEXT,account TEXT,account_name TEXT NOT NULL,
        project TEXT NOT NULL,project_name TEXT NOT NULL,work TEXT,execution TEXT,attribution TEXT NOT NULL,origin TEXT NOT NULL,remote INTEGER NOT NULL,transcript TEXT,transcript_name TEXT);
      CREATE INDEX event_scopes_thread ON event_scopes(${threadOf()});
      CREATE TABLE events(n INTEGER PRIMARY KEY,id BLOB NOT NULL,at INTEGER NOT NULL,scope INTEGER NOT NULL,request TEXT NOT NULL,${counterColumns});
      CREATE TABLE event_corrections(event INTEGER NOT NULL,kind INTEGER NOT NULL,at INTEGER NOT NULL,scope INTEGER NOT NULL,${counterColumns},PRIMARY KEY(event,kind)) WITHOUT ROWID;
      CREATE TABLE correction_before(kind TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(kind,id)) WITHOUT ROWID;
      CREATE TABLE reconcile_queue(event INTEGER PRIMARY KEY);
      CREATE TABLE usage_conflicts(event INTEGER PRIMARY KEY,cache INTEGER NOT NULL,model INTEGER NOT NULL);
      CREATE TABLE peer_scan(device TEXT NOT NULL,event INTEGER NOT NULL,PRIMARY KEY(device,event)) WITHOUT ROWID;
      CREATE TABLE peer_retired(event INTEGER PRIMARY KEY);`);
    const count=(from:string)=>Number(this.db.prepare(`SELECT count(*) AS n FROM ${from}`).get()!.n);
    const totals=new Map<string,number[]>(),writes:EventWrite[]=[];
    const keepText=this.db.prepare('INSERT OR IGNORE INTO corrections_v6 VALUES(?,?,?)');
    let n=0;
    for(const row of this.db.prepare(`SELECT e.id,e.at,e.data,e.remote,p.project_id,p.project AS title FROM events_v6 e
      LEFT JOIN transcripts_v6 p ON p.id=e.id AND e.remote=0 ORDER BY e.at,e.id`).iterate()) {
      const value=JSON.parse(String(row.data)) as UsageEvent,at=Number(row.at);
      if(value.at!==at){
        keepText.run('v3-events',value.id,String(row.data));keepText.run('v3-event-time',value.id,String(at));
        value.at=Math.min(value.at,at);
      }
      const key=JSON.stringify([value.provider,value.accountId,value.model,value.projectId,Math.floor(value.at/86400000)]);
      let sums=totals.get(key);
      if(!sums)totals.set(key,sums=[0,0,0,0,0,0,0,0]);
      [1,value.input,value.output,value.cacheRead,value.cacheWrite,value.cacheWrite5m,value.cacheWrite1h,value.cacheWriteUnknown].forEach((amount,i)=>{sums[i]+=amount;});
      writes.push({n:++n,value,remote:row.remote===1,transcript:row.project_id===null?null:[String(row.project_id),String(row.title)]});
      if(writes.length===writeBatchSize){this.writeEvents(writes);writes.length=0;}
    }
    this.writeEvents(writes);
    this.db.exec(`CREATE INDEX events_id ON events(substr(id,1,8),at);
      CREATE INDEX events_at ON events(at);
      CREATE INDEX events_scope ON events(scope,at);`);
    const stored=this.db.prepare(`SELECT s.provider,s.account,s.model,s.project,e.at/86400000,count(*),total(input),total(output),total(cache_read),
      total(cache_write),total(cache_write_5m),total(cache_write_1h),total(cache_write_unknown)
      FROM events e JOIN event_scopes s ON s.id=e.scope GROUP BY 1,2,3,4,5`);
    stored.setReturnArrays(true);
    // Above the exact integer range the order of addition can change the last digits.
    const equal=(a:number,b:number)=>a===b||a>Number.MAX_SAFE_INTEGER&&Math.abs(a-b)<a*1e-9;
    for(const row of stored.iterate() as unknown as Iterable<unknown[]>) {
      const key=JSON.stringify(row.slice(0,5)),sums=totals.get(key);
      if(!sums?.every((sum,i)=>equal(sum,Number(row[i+5]))))throw new Error(migrationFailure);
      totals.delete(key);
    }
    if(totals.size||n!==count('events_v6')||n!==count('events'))throw new Error(migrationFailure);
    const byId=(table:string)=>`${table} q CROSS JOIN events e INDEXED BY events_id ON ${eventKey}=substr(unhex(q.id),1,8) AND e.id=unhex(q.id) CROSS JOIN event_scopes s ON s.id=e.scope`;
    this.db.exec(`INSERT INTO reconcile_queue SELECT e.n FROM ${byId('queue_v6')} WHERE s.remote=0;
      INSERT INTO usage_conflicts SELECT e.n,q.cache,q.model FROM ${byId('conflicts_v6')} WHERE s.remote=0;
      INSERT INTO peer_scan SELECT q.device,e.n FROM ${byId('scan_v6')} WHERE s.remote=1;
      INSERT INTO peer_retired SELECT e.n FROM ${byId('retired_v6')} WHERE s.remote=1 AND s.origin=q.origin;`);
    for(const row of this.db.prepare('SELECT kind,id,data FROM corrections_v6').iterate())this.keepOriginal(String(row.kind),String(row.id),String(row.data));
    const kept=Number(this.db.prepare(`SELECT total((kind&1>0)+(kind&2>0)+(kind&4>0)) AS n FROM event_corrections`).get()!.n);
    if(kept+count('correction_before')!==count('corrections_v6'))throw new Error(migrationFailure);
    this.db.exec(`${Object.values(previous).map(old=>`DROP TABLE ${old};`).join('')} PRAGMA user_version=7; PRAGMA cache_size=${cacheSize};`);
  }
  // An original that its event can restore exactly keeps only what a correction
  // can change. Everything else, such as an original without its event, stays whole.
  private keepOriginal(kind:string,id:string,data:string) {
    if(this.sql('SELECT 1 FROM correction_before WHERE kind=? AND id=?').get(kind,id))return;
    const bit=1<<correctionKinds.indexOf(kind);
    const event=correctionKinds.includes(kind)?this.sql(`SELECT e.* FROM events e INDEXED BY events_id CROSS JOIN event_scopes s ON s.id=e.scope
      WHERE ${eventKey}=? AND e.id=? AND s.remote=0`).get(eventId(id).subarray(0,8),eventId(id)) as EventRow|undefined:undefined;
    const value=event&&(kind==='v3-event-time'?{...this.stored(event).value,at:Number(data)}:JSON.parse(data) as UsageEvent);
    if(!event||!value||this.originalText(bit,usageEvent(id,decodeRequest(event.request,event.at),value.at,value,value))!==data){
      this.sql('INSERT INTO correction_before VALUES(?,?,?)').run(kind,id,data);
      return;
    }
    if(this.sql('SELECT 1 FROM event_corrections WHERE event=? AND kind&?').get(event.n,bit))return;
    const row=[value.at,this.scopeId(value,false,null),...encodeCounters(value)];
    const merged=bit<4&&this.sql(`UPDATE event_corrections SET kind=kind|? WHERE event=? AND kind<4 AND at=? AND scope=? AND input=? AND output=? AND cache_read=?
      AND cache_write=? AND cache_write_5m=? AND cache_write_1h=? AND cache_write_unknown=? AND context IS ?`).run(bit,event.n,...row).changes;
    if(!merged)this.sql(`INSERT INTO event_corrections VALUES(?,?,${row.map(()=>'?').join(',')})`).run(event.n,bit,...row);
  }
  private originalText(bit:number,value:UsageEvent) {return bit===4?String(value.at):JSON.stringify(value);}
  /** Every value as it was before a correction, in the exact text first stored for it. */
  *originals():Generator<{kind:string;id:string;data:string}> {
    this.check();
    for(const row of this.sql('SELECT kind,id,data FROM correction_before').iterate())yield {kind:String(row.kind),id:String(row.id),data:String(row.data)};
    yield* this.eventOriginals('');
  }
  private *eventOriginals(where:string,...args:number[]):Generator<{kind:string;id:string;data:string}> {
    for(const row of this.sql(`SELECT c.*,e.id,e.request,e.at AS event_at FROM event_corrections c JOIN events e ON e.n=c.event ${where}`).iterate(...args)) {
      const original=row as unknown as EventRow&{kind:number;event_at:number},id=eventHex(original.id);
      const value=usageEvent(id,decodeRequest(original.request,original.event_at),original.at,this.scope(original.scope),decodeCounters(original));
      for(const [index,kind] of correctionKinds.entries())if(original.kind&1<<index)yield {kind,id,data:this.originalText(1<<index,value)};
    }
  }
  /** Returns the space a conversion freed. A busy or crowded disk leaves it for the next start. */
  compact() {
    const free=emptyBytes(this.db),pragma=(name:string)=>Number(this.db.prepare(`PRAGMA ${name}`).get()![name]);
    if(!free||freeSpace(this.root)<2*(pragma('page_count')*pragma('page_size')-free))return;
    try{this.db.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE)');}
    catch(error){if(!ledgerBusy(error)&&(error as {errcode?:number}).errcode!==13)throw error;}
  }
  private scopeId(value:UsageEvent,remote:boolean|2,transcript:Transcript|null):number {
    const fields=[...scopeFields.map(field=>value[field]),Number(remote),...transcript??[null,null]] as Array<string|number|null>;
    const key=JSON.stringify(fields);
    let id=this.scopeIds.get(key);
    if(id===undefined){
      const saved=this.sql(`SELECT id FROM event_scopes WHERE ${threadOf()}=lower(?) AND ${Object.values(scopeColumns).map(name=>`${name} IS ?`).join(' AND ')}
        AND remote=? AND transcript IS ? AND transcript_name IS ?`).get(value.parentNativeId??value.nativeId,...fields)?.id;
      id=Number(saved??this.sql(`INSERT INTO event_scopes VALUES(NULL${',?'.repeat(fields.length)})`).run(...fields).lastInsertRowid);
      this.scopeIds.set(key,id);
    }
    return id;
  }
  private scope(id:number):Scope {
    let scope=this.scopes.get(id);
    if(!scope){
      const row=this.sql('SELECT * FROM event_scopes WHERE id=?').get(id);
      if(!row)throw new LedgerDamaged(damagedLedger);
      scope={...Object.fromEntries(scopeFields.map(field=>[field,row[scopeColumns[field]]])) as Pick<UsageEvent,keyof typeof scopeColumns>,
        remote:row.remote===1,transcript:row.transcript===null?null:[String(row.transcript),String(row.transcript_name)]};
      this.scopes.set(id,scope);
    }
    return scope;
  }
  private stored(row:EventRow&{cache?:number|null;model?:number|null}):StoredEvent {
    const scope=this.scope(row.scope);
    return {n:row.n,value:usageEvent(eventHex(row.id),decodeRequest(row.request,row.at),row.at,scope,decodeCounters(row)),
      remote:scope.remote,transcript:scope.transcript,cache:!!row.cache,model:!!row.model};
  }
  private storedEvents(ids:string[],where:string,...args:string[]):StoredEvent[] {
    const list=JSON.stringify(ids);
    return this.sql(`${storedEvent} WHERE ${listedEvent} AND ${where}`).all(list,list,...args).map(row=>this.stored(row as unknown as EventRow));
  }
  // Local events in ID order, after the last ID of the previous page.
  private eventsAfter(cursor:string,limit:number,from=0,to=Number.MAX_SAFE_INTEGER):StoredEvent[] {
    const last=eventId(cursor||'00');
    return this.sql(`${storedEvent} WHERE ${eventKey}>=? AND e.id>? AND e.at BETWEEN ? AND ? AND s.remote=0
      ORDER BY ${eventKey},e.id LIMIT ?`).all(last.subarray(0,8),last,from,to,limit).map(row=>this.stored(row as unknown as EventRow));
  }
  hasEvent(id:string) {return this.storedEvents([id],'s.remote=0').length>0;}
  private lastEvent() {return Number(this.sql('SELECT max(n) AS n FROM events').get()!.n);}
  transaction<T>(task: () => T,readOnly=false): T {
    if(this.depth)return task();
    this.guard(); this.db.exec(readOnly?'BEGIN':'BEGIN IMMEDIATE');this.depth++;
    try {if(this.origin){const version=this.metadata('execution-revision');if(version!==this.candidateVersion){this.candidateCache=null;this.candidateVersion=version;}}const result = task(); this.guard(); this.db.exec('COMMIT'); return result; } catch (error) { this.scopeIds.clear();this.scopes.clear();try { this.db.exec('ROLLBACK'); } catch {} throw error; }finally{this.depth--;}
  }
  metadata(key: string) { this.check(); return (this.sql('SELECT value FROM metadata WHERE key=?').get(key) as { value: string } | undefined)?.value ?? null; }
  setMetadata(key: string,value: string) { this.check(); this.sql('INSERT INTO metadata VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value<>excluded.value').run(key,value); }
  source<T>(id: string): T | null { this.check(); const row=this.sql('SELECT data FROM sources WHERE id=?').get(id) as {data:string}|undefined; return row ? JSON.parse(row.data) as T : null; }
  saveSource(id: string,value: unknown) { this.check(); this.sql('INSERT INTO sources VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(id,JSON.stringify(value)); }
  backfillWorks(works:Pick<ManagedSession,'id'|'provider'|'nativeId'|'cwd'>[],complete:boolean) {
    const records=JSON.stringify(works.map(work=>({...work,nativeId:work.nativeId&&nativeKey(work.nativeId),uuid:!!work.nativeId&&isNativeUuid(work.nativeId),projectId:usageKey(`${this.origin}:${work.cwd}`),project:basename(work.cwd).slice(0,160)})));
    this.transaction(()=>{
      this.sql(`INSERT INTO works(id,provider,native,project_id,project,cwd,verified)
        SELECT value->>'id', value->>'provider', value->>'nativeId', value->>'projectId', value->>'project', value->>'cwd', value->>'nativeId' IS NOT NULL
        FROM json_each(?) WHERE true
        ON CONFLICT(id) DO UPDATE SET native=excluded.native,verified=1,cwd=excluded.cwd
        WHERE excluded.verified=1 AND works.verified=0 AND works.provider=excluded.provider
          AND (works.cwd=excluded.cwd OR (works.cwd='' AND works.project_id=excluded.project_id))`).run(records);
      const restored=this.sql(`UPDATE executions SET verified=1 FROM json_each(?) AS session
        WHERE executions.work=session.value->>'id' AND (executions.native=session.value->>'nativeId' OR session.value->>'uuid' AND lower(executions.native)=session.value->>'nativeId') AND executions.verified=0
          AND executions.data->>'provider'=session.value->>'provider' AND executions.data->>'external'=0 RETURNING data`).all(records);
      if(restored.length)this.windowsChanged(restored.map(row=>executionSchema.parse(JSON.parse(String(row.data)))));
      if(works.length)this.setMetadata('work-backfill-v3',works.at(-1)!.id);
      if(complete)this.setMetadata('work-backfill-v3-complete','true');
    });
  }
  private saveStart(value:WorkExecution,cwd:string,protect?:string) {
    const execution=executionSchema.parse(value);
    this.transaction(()=>{
      this.sql(`INSERT INTO works(id,provider,native,project_id,project,cwd,verified) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET native=excluded.native,verified=1
        WHERE excluded.verified=1 AND (works.native IS NOT excluded.native OR works.verified=0)`)
        .run(execution.workId,execution.provider,execution.nativeId,execution.projectId,execution.project,cwd,execution.nativeId?1:0);
      this.sql('INSERT INTO executions(id,work,native,account,started,ended,data,verified) VALUES(?,?,?,?,?,?,?,?)')
        .run(execution.id,execution.workId,execution.nativeId,execution.accountId,execution.startedAt,null,JSON.stringify(execution),execution.nativeId?1:0);
      // An unverified request is not a usage identity. Keep its cleanup
      // scope local and commit it together with the live execution.
      if(protect !== undefined) {
        if(execution.provider!=='codex'||!execution.external||execution.nativeId)throw new Error('대화 정리 보호 범위를 확인할 수 없습니다.');
        this.setMetadata(`codex-storage:${execution.id}`,codexStorageScope.parse(protect));
      }
      this.windowsChanged([execution]);
    });
    return execution;
  }
  start(session: Pick<ManagedSession,'id'|'provider'|'nativeId'|'cwd'> & {startedAt?:number},account: Account,revision: number,external=false,process?: {pid:number;birth:string}): WorkExecution {
    return this.saveStart({...startFields(this.origin,account,session.nativeId,session.cwd,revision),
      id:randomUUID(),workId:session.id,startedAt:session.startedAt??Date.now(),endedAt:null,state:'running',external,
      ...(process?{process}:{})},session.cwd);
  }
  private volume?:string;
  private historyVolume() { return this.volume??=stableDirectoryIdentity(this.root).volume; }
  private ownsChange(item:z.infer<typeof managedChange>) {
    return item.origin===this.origin&&item.ino===this.fileIdentity.ino&&item.volume===this.historyVolume();
  }
  private pendingManaged(id:string,workId?:string) {
    if(!this.hasJournal())return;
    const bytes=readHistory(new StateFileWriter(join(this.root,'usage-endings.json')));
    for(const item of endings(bytes)){
      if('change' in item&&(item.change.id===id||item.change.workId===workId&&this.ownsChange(item)))return item;
    }
  }
  private recordManaged(change:z.infer<typeof managedLaunch>|{id:string;bind:string},save:()=>void) {
    const pending=this.pendingManaged(change.id,'workId' in change?change.workId:undefined);
    if(!pending&&!this.older){
      let entered=false;
      try {
        this.transaction(()=>{entered=true;save();});
        return;
      } catch(error) {
        // Defer only a failed BEGIN. A commit or a close can have an ambiguous result.
        if(entered||!ledgerBusy(error))throw error;
      }
    }
    this.guard();
    const {origin,ino,volume}=pending??{origin:this.origin,ino:this.fileIdentity.ino,volume:this.historyVolume()};
    if('bind' in change){
      const workId=pending?.change.workId??this.sql('SELECT work FROM executions WHERE id=?').get(change.id)?.work;
      if(typeof workId!=='string')throw new Error('작업과 연결할 실행 이력을 확인할 수 없습니다.');
      UsageLedger.appendHistory(this.root,{origin,ino,volume,change:{...change,workId}},()=>this.guard());
    }else UsageLedger.appendHistory(this.root,{origin,ino,volume,change},()=>this.guard());
  }
  startManaged(session:ManagedSession,account:Account,revision:number) {
    const start={...startFields(this.origin,account,session.nativeId,session.cwd,revision),
      id:randomUUID(),workId:session.id,startedAt:session.startedAt,endedAt:null,state:'running',external:false} as const;
    this.recordManaged(start,()=>this.saveStart(start,session.cwd));
    return start.id;
  }
  bindManaged(id:string,nativeId:string) {
    this.recordManaged({id,bind:nativeId},()=>this.bind(id,nativeId));
  }
  // Queue a launch when the ledger cannot be written now. The app imports it later.
  private static queuedStart(directory:string,account:Account,nativeId:string|null,cwd:string,revision:number,process:NonNullable<WorkExecution['process']>,known:{id?:string;origin?:string;source?:LedgerIdentity;protect?:string}={}) {
    const path=join(directory,'usage.sqlite'),source=known.source??ledgerFile(path);
    if(!source)throw new Error(migrationFailure);
    // A schema writer may have blocked the constructor. The committed WAL
    // snapshot still identifies the origin without waiting for that writer.
    UsageLedger.assertPrepared(directory,source);
    const db=known.origin?undefined:new DatabaseSync(path,{readOnly:true});
    let origin:string;
    try{origin=known.origin??z.string().uuid().parse(db!.prepare("SELECT value FROM metadata WHERE key='origin'").get()?.value);}
    finally{db?.close();}
    return {...startFields(origin,account,nativeId,cwd,revision),id:known.id??randomUUID(),startedAt:Date.now(),process,
      origin,protect:known.protect,dev:source.dev,ino:source.ino};
  }
  static async queueTerminal(directory:string,account:Account,nativeId:string|null,cwd:string,revision:number,process:NonNullable<WorkExecution['process']>) {
    if(!await deferStartAsync(directory,UsageLedger.queuedStart(directory,account,nativeId,cwd,revision,process)))throw new Error('작업의 실행 이력 임시 저장 한도를 초과했습니다.');
  }
  static startTerminal(directory:string,account:Account,nativeId:string|null,cwd:string,revision:number,process:NonNullable<WorkExecution['process']>,protect?:string) {
    const path=join(directory,'usage.sqlite'),source=ledgerFile(path),id=randomUUID();
    let ledger:UsageLedger|undefined;
    const start=(origin:string)=>({...startFields(origin,account,nativeId,cwd,revision),id,startedAt:Date.now(),process});
    const defer=()=>{
      try{return !!source?.size&&deferStart(directory,UsageLedger.queuedStart(directory,account,nativeId,cwd,revision,process,{id,origin:ledger?.origin,source,protect}));}
      catch{return false;}
    };
    try {
      try{
        ledger=new UsageLedger(directory,100,source?{source,deferMigration:!!source.size,synchronous:'NORMAL'}:{synchronous:'NORMAL'});
      }catch(error){
        if(!source||!(error instanceof MigrationRequired))throw error;
        // A terminal should not take the app's migration lock before exec.
        // Convert here only if this launch cannot be durably queued and the
        // ledger is small. A large one would hold the command for minutes.
        if(error.version>0&&defer())return;
        if(source.size>maxTerminalConversion)throw error;
        ledger=new UsageLedger(directory,100,{source,synchronous:'NORMAL'});
      }
      const workId=nativeId&&ledger.workFor(account.provider,nativeId)?.id;
      // Only the launcher resolves its requested directory. Keep the input
      // spelling for usage attribution and never resolve historical paths on cleanup.
      let directoryCwd=cwd;
      if(account.provider==='codex'&&!nativeId) {
        try { directoryCwd=realpathSync.native(cwd); } catch { /* Retain the exact project when unavailable. */ }
      }
      ledger.saveStart({...start(ledger.origin),workId:workId||randomUUID(),external:true,state:'running',endedAt:null},directoryCwd,protect);
    } catch(error) {
      // The next collection imports a queued start, so nothing was lost.
      if(!ledgerBusy(error)||!defer())throw error;
    } finally {ledger?.close();}
  }
  /** The CLIs in external terminals that a ledger still names as running. No other record knows their accounts. */
  static runningTerminals(directory:string) {
    const db=new DatabaseSync(join(directory,'usage.sqlite'),{readOnly:true});
    try{
      return db.prepare(`SELECT e.data,w.cwd,m.value AS protect FROM executions e LEFT JOIN works w ON w.id=e.work
        LEFT JOIN metadata m ON m.key='codex-storage:'||e.id WHERE e.ended IS NULL`).all().flatMap(row=>{
        const run=executionSchema.parse(JSON.parse(String(row.data)));
        return run.external&&run.process?[{run,cwd:String(row.cwd??''),protect:row.protect===null?undefined:String(row.protect)}]:[];
      });
    }finally{db.close();}
  }
  /** Goes on with the CLIs that the replaced ledger named, so their later requests keep their account. A project is named after the origin of its ledger. */
  continueTerminals(running:ReturnType<typeof UsageLedger.runningTerminals>) {
    this.transaction(()=>{for(const {run,cwd,protect} of running)
      this.saveStart({...run,projectId:cwd?usageKey(`${this.origin}:${cwd}`):run.projectId},cwd,protect);});
  }
  static hasDeferredStarts(directory:string) {return (entry(join(directory,'usage-starts.json'))?.size??0)>2;}
  // A cleanup pass must not create, migrate or recover the usage ledger. Keep
  // the connection for change detection but never pin a WAL snapshot across ps.
  static terminalReader(directory:string) {
    const file=join(directory,'usage.sqlite'),queue=new StateFileWriter(join(directory,'usage-starts.json'));
    const empty:TerminalSnapshot={origin:'',launches:[]};
    let db:DatabaseSync|undefined,changes:ReturnType<DatabaseSync['prepare']>|undefined;
    let source:LedgerIdentity|undefined,stamp='',snapshot:TerminalSnapshot|undefined;
    const inspect=()=>{
      queue.assertRoot();
      const current=ledgerFile(file),wal=sidecar(file+'-wal'),shm=sidecar(file+'-shm');
      const pending=lstatSync(queue.file,{bigint:true,throwIfNoEntry:false});
      if(!current){
        if(source||wal||shm||pending&&readStarts(queue).records.length)throw new Error(migrationFailure);
        return;
      }
      if(!current.size||source&&!same(source,current))throw new Error(migrationFailure);
      source=current;
      db??=new DatabaseSync(file,{readOnly:true});
      changes??=db.prepare('PRAGMA data_version');
      const version=changes.get()!.data_version;
      const key=[version,pending?.dev,pending?.ino,pending?.ctimeNs,pending?.size].join(':');
      return {db,current,pending,key};
    };
    // After asynchronous file checks, a changed ledger needs fresh process
    // verification. Never reload execution rows on the final send path.
    const isCurrent=(checked:TerminalSnapshot)=>{
      const state=inspect();
      return state?checked===snapshot&&state.key===stamp:checked===empty;
    };
    const read=()=>{
      const state=inspect();
      if(!state)return empty;
      const {db,current,pending,key}=state;
      if(snapshot&&key===stamp)return snapshot;
      // Recovery commits the SQL row before removing the queued launch.
      // Read the queue first so neither side of that handoff can be missed.
      const records=pending?readStarts(queue).records:[];
      db.exec('BEGIN');
      try{
        if(ledgerVersion(db)!==currentVersion)throw new Error(migrationFailure);
        const origin=z.string().uuid().parse(db.prepare("SELECT value FROM metadata WHERE key='origin'").get()?.value);
        if(snapshot&&snapshot.origin!==origin)throw new Error(migrationFailure);
        const launches:TerminalLaunch[]=[];
        const add=({provider,accountId,nativeId,projectId,process}:TerminalLaunch,cwd?:unknown,protect?:unknown)=>{
          // Normalize only the transient removal hold. Keep the original usage key and stored path intact.
          const directoryId=provider==='codex'&&!nativeId&&typeof cwd==='string'&&cwd ? usageKey(`${origin}:${cwd.normalize()}`) : undefined;
          launches.push({provider,accountId,nativeId,projectId,process,directoryId,
            protect:protect===undefined ? undefined : codexStorageScope.parse(protect)});
        };
        if(records.length){
          const saved=new Set(db.prepare('SELECT id FROM executions WHERE id IN (SELECT value FROM json_each(?))')
            .all(JSON.stringify(records.map(item=>item.id))).map(row=>row.id));
          for(const item of records)if(item.origin===origin&&same(current,item)&&!saved.has(item.id))add(item,undefined,item.protect);
        }
        let count=0;
        for(const row of db.prepare(`SELECT e.data,w.cwd,m.value AS protect FROM executions AS e INDEXED BY executions_end
          LEFT JOIN works AS w ON e.native IS NULL AND w.id=e.work
          LEFT JOIN metadata AS m ON m.key='codex-storage:'||e.id WHERE e.ended IS NULL`).iterate()){
          if(++count>1000)throw new Error(migrationFailure);
          const value=executionSchema.parse(JSON.parse(String(row.data)));
          if(value.external)add(value,row.cwd,row.protect??undefined);
        }
        UsageLedger.assertPrepared(directory,current);
        queue.assertRoot();
        stamp=key;
        return snapshot={origin,launches};
      }finally{db.exec('ROLLBACK');}
    };
    return {read,isCurrent,close:()=>db?.close()};
  }
  private pendingStarts() {
    const file=new StateFileWriter(join(this.root,'usage-starts.json')),{bytes,records}=readStarts(file);
    const pending=records.filter(item=>item.origin===this.origin&&same(item,this.fileIdentity));
    return {file,bytes,records,pending};
  }
  hasDeferredHistory() {
    if(this.hasJournal()){
      try{if(this.pendingHistory().records.length)return true;}catch{return true;}
    }
    if(!UsageLedger.hasDeferredStarts(this.root))return false;
    try{return this.pendingStarts().pending.length>0;}catch{return true;}
  }
  readHistorySnapshot<T>(read:(hasDeferred:()=>boolean)=>T) {
    // Recovery commits SQL before it clears its journal. An older SQL snapshot
    // must keep the pending flag even if the collector finishes during the read.
    const pending=this.hasDeferredHistory();
    return this.transaction(()=>read(()=>pending||this.hasDeferredHistory()),true);
  }
  startsFailure?:unknown;
  recoverStarts():WorkExecution[] {
    if(!UsageLedger.hasDeferredStarts(this.root))return [];
    const {file,pending}=this.pendingStarts();
    if(!pending.length)return [];
    if(this.depth)throw new Error('터미널 실행 이력의 복구를 다시 시도하세요.');
    // The execution ID survives a crash between SQL commit and acknowledgement.
    // A retry must never reopen an execution that another collector has ended.
    const restored:WorkExecution[]=[];
    this.transaction(()=>{
      for(const {origin,dev,ino,protect,...start} of pending){
        if(this.sql('SELECT 1 FROM executions WHERE id=?').get(start.id))continue;
        const workId=start.nativeId&&this.workFor(start.provider,start.nativeId)?.id;
        restored.push(this.saveStart({...start,workId:workId||randomUUID(),external:true,state:'running',endedAt:null},'',protect));
      }
    });
    this.startsFailure=undefined;
    const taken=new Set(pending.map(item=>item.id));
    // Starts queued during the save above stay. After a failure these are found again and not opened twice.
    try {file.withFileLockSync(()=>{
      const {bytes,records}=readStarts(file);
      file.write(JSON.stringify(records.filter(item=>!taken.has(item.id))),bytes,{beforeReplace:()=>this.guard()});
    },true);}
    catch(error) {this.startsFailure=error;}
    return restored;
  }
  // Changed execution windows can invalidate previously confirmed rows as well.
  private windowsChanged(values:Pick<WorkExecution,'provider'|'nativeId'|'startedAt'|'endedAt'>[],observation=false) {
    this.candidateCache=null;
    this.setMetadata('execution-revision',String((Number(this.metadata('execution-revision'))||0)+1));
    if(!observation)this.changed();
    const windows=values.filter(value=>value.nativeId).map(value=>[value.provider,value.nativeId,value.startedAt,value.endedAt??Number.MAX_SAFE_INTEGER]);
    if(!windows.length)return;
    const result=this.sql(`INSERT OR IGNORE INTO reconcile_queue
      SELECT e.n FROM json_each(?) w CROSS JOIN event_scopes s CROSS JOIN events e INDEXED BY events_scope ON e.scope=s.id
      WHERE s.remote=0 AND s.provider=w.value->>0 AND ${threadOf('s.')}=lower(w.value->>1)
      AND e.at BETWEEN w.value->>2 AND w.value->>3`).run(JSON.stringify(windows));
    if(!result.changes)return;
    const at=values.reduce((min,value)=>Math.min(min,value.startedAt),Infinity),current=this.metadata('reconcile-from');
    if(current===null||Number(current)>at)this.setMetadata('reconcile-from',String(at));
  }
  bind(id: string,nativeId: string) {
    this.check();nativeId=nativeKey(nativeId);
    const lookup = this.sql(`SELECT e.data FROM executions e JOIN works w ON w.id=e.work
      WHERE e.id=? AND (e.native IS NOT ? OR w.native IS NOT ? OR e.verified=0 OR w.verified=0)`);
    if (!lookup.get(id,nativeId,nativeId)) return;
    this.transaction(() => {
      const row = lookup.get(id,nativeId,nativeId);
      if (!row) return;
      const value = executionSchema.parse(JSON.parse(String(row.data)));
      const prior={...value};value.nativeId = nativeId;
      this.sql('UPDATE executions SET native=?,data=?,verified=1 WHERE id=?').run(nativeId,JSON.stringify(value),id);
      this.sql('UPDATE works SET native=?,verified=1 WHERE id=?').run(nativeId,value.workId);
      this.windowsChanged([prior,value]);
    });
  }
  end(id: string,state: 'stopped'|'interrupted'='stopped',at=Date.now()) {
    if(!this.depth&&(this.older||this.pendingManaged(id))){
      UsageLedger.appendHistory(this.root,{id,state,at},()=>this.guard());
      return;
    }
    this.transaction(() => {
      const row=this.sql('SELECT data FROM executions WHERE id=?').get(id);
      if(!row)return;
      const value=executionSchema.parse(JSON.parse(String(row.data)));
      // A late submission receipt can prove an interruption after the PTY
      // cutoff was saved. Journal replay may deliver the two states in either order.
      if(value.endedAt===at&&value.id===id&&!value.external&&value.state==='stopped'&&state==='interrupted'){
        value.state=state;
        this.sql('UPDATE executions SET data=? WHERE id=?').run(JSON.stringify(value),id);
        this.changed();
        return;
      }
      if(value.endedAt!==null&&value.endedAt<=at)return;
      const until=value.endedAt;
      value.endedAt=Math.max(value.startedAt,at);value.state=state;
      this.sql('UPDATE executions SET ended=?,data=? WHERE id=?').run(value.endedAt,JSON.stringify(value),id);
      if(value.external) {
        this.sql('DELETE FROM external_observation WHERE id=?').run(id);
        if(value.provider==='codex')this.sql('DELETE FROM metadata WHERE key=?').run(`codex-storage:${id}`);
      }
      this.windowsChanged([{...value,startedAt:value.endedAt+1,endedAt:until}]);
    });
  }
  // A PTY exit cannot be repeated. Preserve its exact timestamp outside a busy
  // database and acknowledge only the bytes whose SQL update was committed.
  static deferEnd(directory:string,record:z.infer<typeof endSchema>) {
    UsageLedger.appendHistory(directory,endSchema.parse(record));
  }
  private static appendHistory(directory:string,record:z.infer<typeof historyEntry>,guard?:()=>void) {
    const file=new StateFileWriter(join(directory,'usage-endings.json'));
    for(let attempt=0;;attempt++) {
      const bytes=readHistory(file),prior=endings(bytes);
      const next=Buffer.from(JSON.stringify([...prior,historyEntry.parse(record)]));
      if(next.length>STATE_FILE_MAX_BYTES)throw new Error('작업의 실행 이력 임시 저장 한도를 초과했습니다.');
      try{file.write(next,bytes,guard?{beforeReplace:guard}:undefined);return;}
      catch(error){if(attempt===2)throw error;}
    }
  }
  private pendingHistory() {
    const file=new StateFileWriter(join(this.root,'usage-endings.json'));
    const bytes=readHistory(file),all=endings(bytes);
    const foreign=new Set<string>();
    for(const item of all)if('change' in item&&!this.ownsChange(item))foreign.add(item.change.id);
    const records:typeof all=[],retained:typeof all=[];
    for(const item of all){
      const id='change' in item?item.change.id:item.id;
      (foreign.has(id)?retained:records).push(item);
    }
    return {file,bytes,records,retained,all};
  }
  recoverEndings() { this.replayHistory(2); }
  private replayHistory(retries:number):void {
    this.check();
    const {file,bytes,records,retained,all}=this.pendingHistory();
    if(!bytes||!records.length)return;
    if(this.depth)throw new Error('실행 이력의 복구를 다시 시도하세요.');
    // The PTY can discover its native ID and exit while the first writer is still busy.
    // Acknowledging one ordered snapshot keeps the cutoff with its launch across crashes.
    const applied=this.transaction(()=>{
      // Another collector could have committed, acknowledged and accepted a
      // newer binding before we obtained the writer lock.
      if(!readHistory(file)?.equals(bytes))return false;
      const finalBindings=new Map<string,typeof records[number]>();
      for(const item of records)if('change' in item&&'bind' in item.change)finalBindings.set(item.change.id,item);
      for(const item of records){
        if(!('change' in item)){this.end(item.id,item.state,item.at);continue;}
        const {change}=item;
        const saved=this.sql('SELECT work,native,verified FROM executions WHERE id=?').get(change.id);
        if(saved&&saved.work!==change.workId)throw new Error('대기 중인 실행 이력의 작업이 변경되었습니다.');
        if('bind' in change){
          if(!saved)throw new Error('작업과 연결할 실행 이력을 확인할 수 없습니다.');
          // A later run may have changed the work's current conversation since this binding committed.
          if(finalBindings.get(change.id)===item&&(!saved.verified||saved.native!==nativeKey(change.bind)))this.bind(change.id,change.bind);
        }else if(!saved)this.saveStart(change,'');
      }
      return true;
    });
    if(!applied){
      if(!retries)throw new Error('대기 중인 실행 이력이 변경되었습니다. 다시 시도하세요.');
      return this.replayHistory(retries-1);
    }
    try { file.write(JSON.stringify(retained),bytes,{beforeReplace:()=>this.guard()}); }
    catch(error) {
      if(!(error instanceof StatePublicationError)||error.publication!=='not-published')throw error;
      this.guard();
      const latest=readHistory(file);
      if(!latest)throw error;
      const current=endings(latest);
      if(isDeepStrictEqual(current,retained))return;
      if(!retries||current.length<=all.length||!isDeepStrictEqual(current.slice(0,all.length),all))throw error;
      this.replayHistory(retries-1);
    }
  }
  private hasJournal(){return (entry(join(this.root,'usage-endings.json'))?.size??0)>2;}
  hasDeferredEndings(){return this.hasJournal()&&this.pendingHistory().records.length>0;}
  interruptUnobserved(startedBefore=Number.MAX_SAFE_INTEGER) {
    this.recoverEndings();
    this.transaction(()=>{
      const last=Number(this.metadata('collected-at'))||0;
      for(const row of this.sql('SELECT data FROM executions WHERE ended IS NULL AND started<?').all(startedBefore)){
        const value=executionSchema.parse(JSON.parse(row.data as string));
        if(value.external&&value.process)continue;
        this.end(value.id,'interrupted',Math.min(Date.now(),last||value.startedAt));
      }
    });
  }
  /** `at` precedes every check. `found` holds what the CLIs record as open, so an absent conversation was left. */
  observeExternal(open:WorkExecution[],live:ReadonlyMap<number,string>,at:number,checkedAt=at,found:readonly OpenConversations[]=[]) {
    this.transaction(()=>{
      const windows:WorkExecution[]=[],left:WorkExecution[]=[],waiting=new Map<number,WorkExecution>();
      const processes=new Map(found.map(item=>[item.process.pid,item]));
      const previous=new Map(this.sql(`SELECT e.id,coalesce(o.at,e.started) AS at FROM executions e
        LEFT JOIN external_observation o ON o.id=e.id WHERE e.ended IS NULL AND e.id IN (SELECT value FROM json_each(?))`)
        .all(JSON.stringify(open.map(value=>value.id))).map(r=>[r.id,Number(r.at)]));
      for(const value of open) {
        const last=previous.get(value.id);
        if(last===undefined||last>at)continue;
        const named=({conversations}:OpenConversations)=>conversations.find(item=>item.nativeId===value.nativeId);
        const alive=!!value.process&&live.get(value.process.pid)===value.process.birth,holder=alive?processes.get(value.process!.pid):undefined;
        const held=holder&&named(holder),until=held?.until??at,startedAt=last===value.startedAt?last:last+1;
        if(!alive||holder&&value.nativeId&&!held) {
          this.end(value.id,'stopped',last);
          // After closure the row records the first observed absence. The gap
          // can rule out a competing attribution, never prove this one.
          // A server that still has the conversation shows what was written in the gap.
          if(value.nativeId&&!found.some(item=>item.server&&item.run.accountId===value.accountId&&named(item)))
            this.sql('INSERT INTO external_observation VALUES(?,?)').run(value.id,Math.max(at,checkedAt));
        }else {
          // Codex also holds back the cleanup of the folder by its launch row, so only Claude names it later.
          if(!value.nativeId&&value.provider==='claude')waiting.set(value.process!.pid,value);
          if(last<until)windows.push({...value,startedAt,endedAt:until});
          if(until===at)continue;
          this.end(value.id,'stopped',until);
        }
        if(alive&&!holder?.server)left.push(value);
      }
      for(const {run,process,conversations} of found)for(const {nativeId,startedAt,cwd,until:last=at} of conversations){
        const own=this.sql('SELECT max(ended) AS ended,min(CASE WHEN ended IS NULL THEN started END) AS open FROM executions WHERE lower(native)=? AND account=?').get(nativeId,run.accountId)!;
        // Another run of the account that opened the conversation later has it from there on.
        const from=Math.max(startedAt,Number(own.ended??-1)+1),until=own.open===null?last:Math.min(last,Number(own.open)-1);
        if(from>until)continue;
        const launch=waiting.get(process.pid);
        if(launch){waiting.delete(process.pid);this.sql('DELETE FROM executions WHERE id=?').run(launch.id);}
        const value=this.saveStart({...run,...(cwd?projectFields(this.origin,cwd):{}),process,nativeId,startedAt:from,
          id:launch?.id??randomUUID(),workId:this.workFor(run.provider,nativeId)?.id??launch?.workId??randomUUID()},cwd??this.workFolder(run));
        if(until!==at)this.end(value.id,'stopped',until);
        windows.push({...value,endedAt:until});
      }
      // A running terminal keeps one open row, which cleanup and later checks find it by.
      for(const value of left){
        if(this.sql("SELECT 1 FROM executions WHERE ended IS NULL AND data->'process'->>'pid'=?").get(value.process!.pid))continue;
        this.saveStart({...value,id:randomUUID(),workId:randomUUID(),nativeId:null,startedAt:at},this.workFolder(value));
      }
      if(windows.length){
        this.sql('INSERT OR REPLACE INTO external_observation SELECT id,? FROM executions WHERE ended IS NULL AND id IN (SELECT value FROM json_each(?))')
          .run(at,JSON.stringify(windows.map(value=>value.id)));
        this.windowsChanged(windows,true);
      }
    });
  }
  visitsCheckedAt() {return Number(this.metadata('visits-checked')??this.metadata('collected-at')??0);}
  /** Conversations with a run in which something after `since` can be confirmed. */
  conversationsSince(since:number) {
    return this.sql(`SELECT DISTINCT data->>'provider' AS provider,account AS accountId,lower(native) AS nativeId FROM executions
      WHERE native IS NOT NULL AND (ended IS NULL OR ended>=?)`).all(since) as Pick<Visit,'provider'|'accountId'|'nativeId'>[];
  }
  /** Takes away the proof of other accounts for the time of a visit. It never gives the account of the visit any usage. */
  contest(visits:readonly Visit[],checkedAt:number) {
    this.transaction(()=>{
      const windows=[];
      for(const {provider,accountId,nativeId,from,seen,until} of visits){
        // A run of the same account already shows how long the account could write there, also after a switch.
        if(this.sql(`SELECT 1 FROM executions e LEFT JOIN external_observation o ON o.id=e.id
          WHERE lower(e.native)=? AND e.account=? AND e.started<=? AND (e.ended IS NULL OR max(e.ended,coalesce(o.at,0))>=?)`).get(nativeId,accountId,seen,from))continue;
        const key=`visit:${provider}:${nativeId??''}:${accountId}:${from}`,known=this.metadata(key);
        const startedAt=known===null?from:Number(known)+1;
        const others=startedAt>until?[]:this.sql(`SELECT DISTINCT native AS nativeId FROM executions WHERE native IS NOT NULL AND data->>'provider'=? AND account<>?
          AND lower(native)=coalesce(?,lower(native)) AND started<=? AND (ended IS NULL OR ended>=?)`).all(provider,accountId,nativeId,until,startedAt);
        if(!others.length)continue;
        this.setMetadata(key,String(until));
        for(const row of others)windows.push({provider,nativeId:String(row.nativeId),startedAt,endedAt:until});
      }
      if(windows.length)this.windowsChanged(windows,true);
      this.setMetadata('visits-checked',String(checkedAt));
    });
  }
  private workFolder(run:WorkExecution) {return String(this.sql('SELECT cwd FROM works WHERE id=?').get(run.workId)?.cwd??'');}
  /** Terminal launches still recorded as running, with the process identity that started them. */
  openExternal() {this.check();return this.sql('SELECT data FROM executions WHERE ended IS NULL').all().map(row=>executionSchema.parse(JSON.parse(row.data as string))).filter(value=>value.external&&value.process);}
  executions(workId?: string): WorkExecution[] { this.check();const rows=workId?this.sql('SELECT data FROM executions WHERE work=? ORDER BY started DESC LIMIT 100').all(workId):this.sql('SELECT data FROM executions ORDER BY started DESC LIMIT 100').all();return rows.map(row=>executionSchema.parse(JSON.parse(row.data as string))); }
  executionHistory(query:AnalyticsQuery,limit=101):WorkExecution[] {
    this.check();if(query.origin&&query.origin!==this.origin)return [];
    const clauses=['started<?','(ended IS NULL OR ended>=?)'],args:Array<string|number>=[query.to,query.from];
    for(const [key,column] of [['workId','work'],['accountId','account']] as const)if(query[key]){clauses.push(`${column}=?`);args.push(query[key]!);}
    for(const [key,field] of [['provider','provider'],['projectId','projectId']] as const)if(query[key]){clauses.push(`json_extract(data,'$.${field}')=?`);args.push(query[key]!);}
    return this.sql(`SELECT data FROM executions WHERE ${clauses.join(' AND ')} ORDER BY started DESC LIMIT ?`).all(...args,limit).map(row=>executionSchema.parse(JSON.parse(row.data as string)));
  }
  workFor(provider: string,nativeId: string) { this.check();return this.sql(`SELECT id,cwd,project_id,project FROM works WHERE provider=? AND ${isNativeUuid(nativeId)?'lower(native)':'native'}=? AND verified=1 LIMIT 1`).get(provider,nativeKey(nativeId)) as {id:string;cwd:string;project_id:string;project:string}|undefined; }
  private executionAt(provider: string, nativeId: string, at: number) {
    this.check();
    if (!this.depth) {
      const revision = this.metadata('execution-revision');
      if (revision !== this.candidateVersion) {
        this.candidateCache = null;
        this.candidateVersion = revision;
      }
    }
    const key=`${provider}:${nativeKey(nativeId)}`;
    if(!this.candidateCache?.has(key))this.loadCandidates([nativeId]);
    const candidates=this.candidateCache!.get(key);
    if(!candidates?.rows.length)return null;
    const proven=(run:Candidate)=>(run.confirmedThrough===undefined||at<=run.confirmedThrough)&&
      !candidates.visits.some(visit=>visit.accountId!==run.accountId&&visit.from<=at&&at<=visit.until);
    if(candidates.rows.length===1){
      const run=candidates.rows[0];
      return run.startedAt<=at&&(run.endedAt===null||run.endedAt>=at)&&proven(run)?run:null;
    }
    const timeline=candidates.timeline??=executionBoundaries(candidates.rows);
    let lo=0,hi=timeline.length;
    while(lo<hi){
      const mid=(lo+hi)>>>1;
      if(timeline[mid].at<=at)lo=mid+1;else hi=mid;
    }
    const run=timeline[lo-1]?.execution;
    return run&&proven(run)?run:null;
  }
  private loadCandidates(nativeIds:string[]) {
    const cache=this.candidateCache??=new Map<string,Candidates>();
    const missing=new Set<string>();
    for(const id of new Set(nativeIds)){
      const key=nativeKey(id);
      if(!cache.has(`claude:${key}`))missing.add(key);
    }
    if(!missing.size)return;
    for(const key of missing){cache.set(`claude:${key}`,{rows:[],visits:[]});cache.set(`codex:${key}`,{rows:[],visits:[]});}
    const rows=this.sql(`SELECT data,(SELECT at FROM external_observation o WHERE o.id=executions.id) AS seen
      FROM executions WHERE native IS NOT NULL AND verified=1 AND lower(native) IN (SELECT lower(value) FROM json_each(?))`)
      .all(JSON.stringify([...missing]));
    for(const row of rows){
      const value:Candidate=executionSchema.parse(JSON.parse(String(row.data)));
      if(value.external&&value.process) {
        if(value.endedAt===null)value.confirmedThrough=Number(row.seen??value.startedAt-1);
        else if(row.seen!==null) {
          value.confirmedThrough=value.endedAt===value.startedAt?value.startedAt-1:value.endedAt;
          value.endedAt=Math.max(value.endedAt,Number(row.seen));
        }
      }
      const native=nativeKey(value.nativeId!);
      if(missing.has(native))cache.get(`${value.provider}:${native}`)!.rows.push(value);
    }
    for(const {key,value} of this.sql("SELECT key,value FROM metadata WHERE key GLOB 'visit:*'").all()){
      const [,provider,nativeId,accountId,from]=String(key).split(':'),visit={provider,nativeId,accountId,from:Number(from),until:Number(value)} as Omit<Visit,'seen'>;
      for(const native of nativeId?[nativeId]:missing)if(missing.has(native))cache.get(`${provider}:${native}`)!.visits.push(visit);
    }
  }
  resolve(value:UsageEvent):UsageEvent {
    const execution=this.executionAt(value.provider,value.parentNativeId??value.nativeId,value.at);
    return execution?{...value,accountId:execution.accountId,accountName:execution.accountName,executionId:execution.id,workId:execution.workId,projectId:execution.projectId,project:execution.project,attribution:'confirmed'}:{...value,accountId:null,accountName:'계정 미확인',executionId:null,workId:null,...(value.attribution==='confirmed'?{projectId:usageKey(`${this.origin}:unknown:${value.parentNativeId??value.nativeId}`),project:'프로젝트 미확인'}:{}),attribution:'unknown'};
  }
  revision() {return Number(this.metadata('origin-revision'))||0;}
  private changed(correction=false,remote=false) {
    this.setMetadata('ledger-revision',String((Number(this.metadata('ledger-revision'))||0)+1));
    if(remote)this.setMetadata('peer-changes',String((Number(this.metadata('peer-changes'))||0)+1));
    if(correction)this.setMetadata('origin-revision',String(this.revision()+1));
  }
  // Peer updates and chronological quota appends have their own report keys.
  // Older writers increment only the shared revision, conservatively invalidating all reports.
  localReportRevision() {
    const revision=Number(this.metadata('ledger-revision'))||0;
    const local=revision-(Number(this.metadata('peer-changes'))||0)-(Number(this.metadata('quota-appends'))||0);
    return [this.origin,this.fileIdentity.dev,this.fileIdentity.ino,local];
  }
  private recordContentChange(times:number[],count:number) {
    if (!count) return;
    // A ledger restored from a backup records this change under a number above all those it gave out before.
    const content=Math.max(Number(this.metadata('content-revision')||0)+count,Date.now()-this.revision());
    this.setMetadata('content-revision',String(content));
    // Both sides of a corrected timestamp must invalidate a reader's in-progress range.
    this.sql('INSERT OR REPLACE INTO source_changes SELECT value,? FROM json_each(?)')
      .run(this.revision()+content,JSON.stringify([...new Set(times)]));
  }
  pageRevision(from:number,to:number,prior?:number) {
    this.check();
    const current=this.revision()+Number(this.metadata('content-revision')||0);
    if(prior===undefined||prior>=current||prior<Number(this.metadata('source-change-floor')))return current;
    const changed=this.sql('SELECT 1 FROM source_changes WHERE at>=? AND at<? AND revision>? LIMIT 1').get(from,to,prior);
    return changed?current:prior;
  }
  event(value: UsageEvent,remote=false,authoritative=false):void {
    if(!this.depth)return this.transaction<void>(()=>this.event(value,remote,authoritative));
    this.check();
    const parsed = usageEventSchema.parse(value);
    const [old]=remote?this.storedEvents([parsed.id],'s.origin=?',parsed.origin):this.storedEvents([parsed.id],'s.remote=0');
    const row = this.mergeEvent(parsed, old, remote, authoritative);
    if (!row) return;
    const n=old?.n??this.lastEvent()+1,transcript:Transcript|null=!remote&&!old&&parsed.attribution==='confirmed'?['','']:old?.transcript??null;
    this.writeEvents([{n,value:row.value,remote,transcript}]);
    if (!remote && parsed.attribution === 'unknown') this.sql('INSERT OR IGNORE INTO reconcile_queue VALUES(?)').run(n);
    this.changed(row.correction,remote);
    if (!remote) this.recordContentChange(old?[old.value.at,row.value.at]:[row.value.at],1);
  }
  // Claude Code copies earlier responses into a fork under its session ID. The
  // message ID and time still identify the one request that was charged.
  recognizeCopies(values:UsageEvent[]):UsageEvent[] {
    const rows=this.sql(`SELECT v.value->>0 AS own,e.* FROM json_each(?) v CROSS JOIN events e INDEXED BY events_at ON e.at=v.value->>1 AND e.request=v.value->>2
      CROSS JOIN event_scopes s ON s.id=e.scope WHERE s.remote=0 AND s.provider='claude' ORDER BY e.id=unhex(v.value->>0),e.id`)
      .all(JSON.stringify(values.map(value=>[value.id,value.at,encodeRequest(value.requestId,value.at)])));
    const stored=new Map(rows.map(row=>[row.own,this.stored(row as unknown as EventRow).value]));
    return values.map(value=>{
      const kept=stored.get(value.id);
      if(!kept)return value;
      const attributed=kept.attribution==='unknown'&&this.resolve(value).attribution==='confirmed';
      return {...value,id:kept.id,...(attributed?{}:{nativeId:kept.nativeId,parentNativeId:kept.parentNativeId})};
    });
  }
  // A withdrawn event keeps its row and originals, but no total, page or lookup includes it.
  // It still hides the same event of a peer that has not corrected its own ledger.
  private withdraw(rows:StoredEvent[]) {
    if(!rows.length)return;
    for(const {n,value,transcript} of rows)this.sql('UPDATE events SET scope=? WHERE n=?').run(this.scopeId(value,2,transcript),n);
    this.sql('DELETE FROM reconcile_queue WHERE event IN (SELECT value FROM json_each(?))').run(JSON.stringify(rows.map(row=>row.n)));
    this.changed(true);
    this.recordContentChange(rows.map(row=>row.value.at),rows.length);
  }
  // Versions up to 0.3.31 stored every copy of a Claude response in a fork as another
  // request, and limit notices as requests without tokens. The stored rows prove both.
  correctClaude(limit=50_000,groups=1000) {
    const cursor=this.metadata('claude-copies');
    if(cursor==='done')return false;
    return this.transaction(()=>{
      const from=Number(cursor),end=this.sql('SELECT at FROM events WHERE at>? ORDER BY at LIMIT 1 OFFSET ?').get(from,limit)?.at;
      const tokens='e.input+e.output+e.cache_read+e.cache_write+e.cache_write_5m+e.cache_write_1h+e.cache_write_unknown';
      const wrong=this.sql(`SELECT e.at,e.request FROM events e INDEXED BY events_at CROSS JOIN event_scopes s ON s.id=e.scope
        WHERE e.at>=? AND e.at<? AND s.remote=0 AND s.provider='claude' GROUP BY e.at,e.request
        HAVING count(*)>1 OR max(s.model='<synthetic>' AND ${tokens}=0) ORDER BY e.at LIMIT ?`).all(from,Number(end??Number.MAX_SAFE_INTEGER),groups);
      const rows=this.sql(`SELECT e.* FROM json_each(?) v CROSS JOIN events e INDEXED BY events_at ON e.at=v.value->>0 AND e.request=v.value->>1
        CROSS JOIN event_scopes s ON s.id=e.scope WHERE s.remote=0 AND s.provider='claude' ORDER BY v.key,s.attribution='confirmed' DESC,s.native`)
        .all(JSON.stringify(wrong.map(row=>[row.at,row.request]))).map(row=>this.stored(row as unknown as EventRow));
      const withdrawn:StoredEvent[]=[],merged:UsageEvent[]=[];
      let kept:UsageEvent|undefined;
      for(const row of rows) {
        const {id,nativeId,parentNativeId,...copy}=row.value;
        if(copy.model==='<synthetic>'&&!contextSum(copy)&&!copy.output)withdrawn.push(row);
        else if(kept?.at!==copy.at||kept.requestId!==copy.requestId)kept=row.value;
        else {
          withdrawn.push(row);
          const {projectId,project,accountId,accountName,workId,executionId,attribution}=kept;
          const value={...copy,id:kept.id,nativeId:kept.nativeId,parentNativeId:kept.parentNativeId,projectId,project,accountId,accountName,workId,executionId,attribution};
          if(!sameEvent(kept,value))merged.push(value);
        }
      }
      this.withdraw(withdrawn);
      if(merged.length)this.localEvents(merged);
      const next=wrong.length===groups?wrong.at(-1)!.at:end;
      this.setMetadata('claude-copies',next===undefined?'done':String(next));
      return next!==undefined;
    });
  }
  // Versions up to 0.3.31 took the last header in a Codex file for its conversation. Requests
  // of a fork that copied its source's rows went to the source, and the copies got the time of
  // the fork. Returns the stored events, the conversations that may lack requests of their own
  // because of it, and whether a stored copy is still the only evidence of a request.
  correctCopies(own:CodexRow[],copied:CodexRow[],sources:string[],covered:ReadonlySet<string>) {
    const misplacedId=({event,header}:CodexRow)=>usageKey(`codex:${header}:${event.requestId}`);
    const all=[...own,...copied],ids=all.flatMap(row=>row.header?[row.event.id,misplacedId(row)]:[row.event.id]);
    const stored=new Map(this.storedEvents(ids,'s.remote=0').map(row=>[row.value.id,row]));
    const withdrawn=new Map<number,StoredEvent>(),affected=new Set<string>();
    const withdraw=(row:StoredEvent)=>{withdrawn.set(row.n,row);affected.add(row.value.nativeId);};
    const charged=own.filter(({event})=>stored.has(event.id)||!covered.has(event.id)),known=new Set(charged.map(row=>row.event.id));
    for(const row of charged){const misplaced=stored.get(misplacedId(row));if(misplaced)withdraw(misplaced);}
    for(const [,copy] of this.sameTotals(charged.filter(row=>!stored.has(row.event.id)),({event,header})=>[event.nativeId,header],true))
      if(!known.has(copy.value.id))withdraw(copy);
    const copies=new Map(copied.map(row=>[row,[row.event.id,misplacedId(row)].flatMap(id=>stored.get(id)??[])]));
    for(const [row,events] of copies)if(events.length)for(const {value} of events)affected.add(value.nativeId);else copies.delete(row);
    for(const [row] of this.sameTotals([...copies.keys()],({header})=>[header,...sources],false)){copies.get(row)?.forEach(withdraw);copies.delete(row);}
    for(const {event} of all)affected.delete(event.nativeId);
    this.withdraw([...withdrawn.values()]);
    return {existing:[...stored.values()].filter(row=>!withdrawn.has(row.n)),affected,unproven:copies.size>0};
  }
  // Codex writes copied rows at once, while a real request takes far longer than a millisecond.
  hasCopiedTimes(native:string,parent?:string) {
    return !!this.sql(`SELECT 1 FROM (SELECT e.at-lag(e.at) OVER (ORDER BY e.at) AS gap FROM event_scopes s CROSS JOIN events e INDEXED BY events_scope ON e.scope=s.id
      WHERE ${threadOf('s.')}=lower(?) AND s.remote=0 AND s.provider='codex' AND s.native=?) WHERE gap<=1 LIMIT 1`).get(parent??native,native);
  }
  // A Codex request ID is its time and cumulative totals. A copy has the same totals and a later time.
  // A withdrawn event was itself a copy, so it proves an earlier request too.
  private sameTotals(rows:CodexRow[],natives:(row:CodexRow)=>Array<string|undefined>,later:boolean):Array<[CodexRow,StoredEvent]> {
    const wanted=new Map<string,CodexRow[]>(),threads=new Set<string>(),requests=new Set<string>();
    let from=later?Number.MAX_SAFE_INTEGER:0,to=later?Number.MAX_SAFE_INTEGER:0;
    for(const row of rows) {
      const {requestId,at,parentNativeId}=row.event,request=encodeRequest(requestId,at);
      requests.add(request);if(parentNativeId)threads.add(parentNativeId);
      if(later)from=Math.min(from,at+1);else to=Math.max(to,at);
      for(const native of natives(row))if(native){threads.add(native);const key=native+request;wanted.set(key,[...wanted.get(key)??[],row]);}
    }
    if(from>=to)return [];
    return this.sql(`SELECT e.* FROM json_each(?) t CROSS JOIN event_scopes s ON ${threadOf('s.')}=lower(t.value) CROSS JOIN events e INDEXED BY events_scope ON e.scope=s.id
      WHERE s.remote IN (0,?) AND s.provider='codex' AND e.at>=? AND e.at<? AND e.request IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify([...threads]),later?0:2,from,to,JSON.stringify([...requests])).flatMap(found=>{
        const event=this.stored(found as unknown as EventRow),at=event.value.at;
        return (wanted.get(event.value.nativeId+String(found.request))??[]).filter(row=>later?at>row.event.at:at<row.event.at).map((row):[CodexRow,StoredEvent]=>[row,event]);
      });
  }
  // One existing-row lookup, one revision and bounded multi-row writes per page.
  localEvents(values:UsageEvent[],existing?:StoredEvent[],enrichOnly?:ReadonlySet<string>):void {
    if(!values.length)return;
    if(!this.depth)return this.transaction(()=>this.localEvents(values,existing,enrichOnly));
    // Adjacent equal IDs preserve input order within a request. Grouping them
    // lets us release serialized events after each SQL batch, while keeping
    // all the rows and the cursor in the enclosing transaction.
    const ordered=values.slice().sort((a,b)=>a.id===b.id?0:a.id<b.id?-1:1);
    this.loadCandidates(ordered.map(value=>value.parentNativeId??value.nativeId));
    const rows=existing??this.storedEvents(ordered.map(value=>value.id),'s.remote=0');
    const originals=new Map(rows.map(row=>[row.value.id,row]));
    const conflicts:Array<[number,boolean,boolean]>=[];
    const writes:EventWrite[]=[],times:number[]=[];
    let correction=false,changed=0,last=this.lastEvent();
    for(let index=0;index<ordered.length;){
      const id=ordered[index].id,original=originals.get(id);
      const conflict={cache:!!original?.cache,model:!!original?.model};
      let transcript=original?.transcript??null;
      let pending:{value:UsageEvent;correction:boolean}|undefined;
      do {
        const value=ordered[index++],old=pending?{value:pending.value,remote:false}:original;
        if(enrichOnly?.has(id)){
          if(!old)continue;
          const previous=old.value;
          if(previous.input!==value.input||previous.output!==value.output||previous.cacheRead!==value.cacheRead||previous.cacheWrite!==value.cacheWrite)continue;
        }
        // The execution normally has the same project as the transcript.
        // Exceptions include an explicitly missing transcript cwd.
        let source=value;
        if(value.attribution==='confirmed'||value.project==='프로젝트 미확인'){
          if(transcript?.[0])source={...value,projectId:transcript[0],project:transcript[1],attribution:'unknown'};
          else if(!transcript&&old){
            const prior=value.attribution==='confirmed'?value:old.value;
            source={...value,projectId:prior.projectId,project:prior.project,attribution:'unknown'};
          }
        }
        const parsed=this.resolve(source);
        if(parsed.attribution==='confirmed'){
          const known=source.attribution==='unknown'&&source.project!=='프로젝트 미확인';
          const project=known?source.projectId:'';
          if((transcript?transcript[0]:parsed.projectId)!==project)transcript=[project,known?source.project:''];
        }
        const row=this.mergeEvent(usageEventSchema.parse(parsed),old,false,true,conflict);
        if(row)pending=original&&sameEvent(original.value,row.value)?undefined:row;
      }while(index<ordered.length&&ordered[index].id===id);
      if(!original&&!pending)continue;
      const n=original?.n??++last;
      if((conflict.cache&&!original?.cache)||(conflict.model&&!original?.model))conflicts.push([n,conflict.cache,conflict.model]);
      if(pending){
        correction ||= pending.correction;changed++;
        times.push(pending.value.at);
        if(original&&original.value.at!==pending.value.at)times.push(original.value.at);
      }else if(transcript?.[0]===original!.transcript?.[0])continue;
      writes.push({n,value:pending?.value??original!.value,remote:false,transcript});
      if(writes.length===writeBatchSize){this.writeEvents(writes);writes.length=0;}
    }
    this.writeEvents(writes);
    if(conflicts.length)this.sql('INSERT OR REPLACE INTO usage_conflicts SELECT value->>0,value->>1,value->>2 FROM json_each(?)')
      .run(JSON.stringify(conflicts));
    if(!changed)return;
    this.changed(correction);
    this.recordContentChange(times,changed);
  }
  private writeEvents(writes:EventWrite[]){
    for(let offset=0;offset<writes.length;offset+=writeBatchSize){
      const batch=writes.slice(offset,offset+writeBatchSize);
      const query=`INSERT INTO events VALUES ${Array(batch.length).fill('(?,?,?,?,?,?,?,?,?,?,?,?,?)').join(',')} ON CONFLICT(n) DO UPDATE SET ${eventUpdate}`;
      const statement=batch.length===writeBatchSize||batch.length===1?this.sql(query):this.db.prepare(query);
      statement.run(...batch.flatMap(({n,value,remote,transcript})=>[n,eventId(value.id),value.at,this.scopeId(value,remote,transcript),
        encodeRequest(value.requestId,value.at),...encodeCounters(value)]));
    }
  }
  private mergeEvent(parsed: UsageEvent, old: Pick<StoredEvent,'value'|'remote'> | undefined, remote: boolean, authoritative: boolean, conflict:Conflict={cache:false,model:false}): {value:UsageEvent;correction:boolean} | undefined {
    if(remote&&parsed.origin===this.origin)throw new Error('원격 기기가 이 기기의 분석 원본을 사용할 수 없습니다.');
    if(remote&&old&&!old.remote)return;
    const previous = old && !(remote && authoritative) ? {...old.value} : null;
    if (previous) {
      if(!authoritative&&previous.attribution==='confirmed'&&parsed.attribution!=='confirmed')return;
      if(previous.origin!==parsed.origin&&!(previous.attribution==='unknown'&&parsed.attribution==='confirmed'))return;
      if(!authoritative&&previous.attribution==='confirmed'&&parsed.attribution==='confirmed'&&previous.executionId!==parsed.executionId)return;
      const observed=parsed.at;if(!remote||!authoritative)parsed.at=Math.min(observed,previous.at);
      if(!remote&&observed!==parsed.at)Object.assign(parsed,this.resolve(parsed));
      if(!remote&&parsed.project==='프로젝트 미확인'&&previous.attribution==='unknown'){
        parsed.project=previous.project;parsed.projectId=previous.projectId;
      }
      const totalWrite=Math.max(parsed.cacheWrite5m+parsed.cacheWrite1h+parsed.cacheWriteUnknown,previous.cacheWrite5m+previous.cacheWrite1h+previous.cacheWriteUnknown);
      for(const key of ['input','output','cacheRead','cacheWrite','cacheWrite5m','cacheWrite1h'] as const)parsed[key]=Math.max(parsed[key],previous[key]);
      conflict.cache ||= parsed.cacheWrite5m+parsed.cacheWrite1h>totalWrite;
      if(conflict.cache){parsed.cacheWrite5m=0;parsed.cacheWrite1h=0;}
      parsed.cacheWriteUnknown=totalWrite-parsed.cacheWrite5m-parsed.cacheWrite1h;
      // Rows stored before the speed was read gain it when the response is read again.
      if(parsed.model===`${previous.model}:fast`)previous.model=parsed.model;
      else if(previous.model===`${parsed.model}:fast`)parsed.model=previous.model;
      conflict.model ||= !!parsed.model&&!!previous.model&&parsed.model!==previous.model;
      parsed.model=conflict.model?null:parsed.model??previous.model;
      if(parsed.provider==='claude'&&(parsed.contextTokens!==null||previous.contextTokens!==null)){
        parsed.contextTokens=parsed.input+parsed.cacheRead+totalWrite;
        if(!Number.isSafeInteger(parsed.contextTokens))throw new Error('사용량 기록의 토큰 합계를 확인할 수 없습니다.');
      }else if(parsed.contextTokens===null)parsed.contextTokens=previous.contextTokens;
    }
    if(old&&old.remote===remote&&sameEvent(old.value,parsed))return;
    const correction = (!remote && previous?.origin === parsed.origin && (previous.executionId !== parsed.executionId || previous.attribution !== parsed.attribution));
    return { value: parsed, correction };
  }
  peerRevisions() {
    return new Map(this.sql("SELECT substr(key,15) AS origin,value FROM metadata WHERE key GLOB 'peer-revision:*'").all().map(row=>[String(row.origin),Number(row.value)]));
  }
  // The peer was asked while its stored revision was askedAt. If that is still the stored one, a lower
  // revision comes from a ledger that went back to a backup. Otherwise the reply is late.
  importRemote(values:UsageEvent[],origin:string,revision:number,version:number,deviceId:string,knownPeers:ReadonlyArray<{id:string;origin:string|null}>=[],askedAt?:number) {
    return this.transaction(()=>{
      if(origin===this.origin)throw new Error('원격 기기가 이 기기의 분석 원본을 사용할 수 없습니다.');
      const key = `peer-revision:${origin}`, versionKey = `peer-version:${origin}`;
      const storedRevision = this.metadata(key), storedVersion = this.metadata(versionKey);
      const previous = Number(storedRevision) || 0, knownVersion = Number(storedVersion) || 1;
      if(revision<previous&&previous!==askedAt||version<knownVersion)return false;
      const ownerKey=`peer-owner:${origin}`,owner=this.metadata(ownerKey);
      if(owner!==null&&owner!==deviceId||knownPeers.some(peer=>peer.origin===origin&&peer.id!==deviceId))throw new Error('다른 기기의 분석 원본을 사용할 수 없습니다.');
      if(owner===null&&(storedRevision!==null||storedVersion!==null)&&!knownPeers.some(peer=>peer.id===deviceId&&peer.origin===origin))throw new Error('기존 분석 원본의 소유 기기를 확인할 수 없습니다. 원본을 보존하세요.');
      if (knownPeers.length) {
        this.sql(`INSERT OR IGNORE INTO metadata(key,value)
          SELECT 'peer-owner:' || (value->>'origin'), MIN(value->>'id') FROM json_each(?)
          WHERE value->>'origin' IS NOT NULL AND value->>'origin'<>?
          GROUP BY value->>'origin' HAVING MIN(value->>'id')=MAX(value->>'id')`)
          .run(JSON.stringify(knownPeers.map(({id,origin})=>({id,origin}))),this.origin);
      }
      if (values.length) {
        const existing = new Map(this.storedEvents(values.map(value => value.id), 's.origin=?', origin).map(row => [row.value.id, row]));
        const changes = new Map<string, EventWrite>();
        let last = this.lastEvent();
        for (const value of values) {
          if (value.origin !== origin) throw new Error('기기 분석 원본이 일치하지 않습니다.');
          const original = existing.get(value.id);
          const old = changes.get(value.id) ?? original;
          const authoritative = version >= 2 && old?.value.origin === origin && old.remote;
          const row = this.mergeEvent(usageEventSchema.parse(value), old, true, authoritative);
          if (!row) continue;
          if (original?.remote && sameEvent(original.value, row.value)) changes.delete(value.id);
          else changes.set(value.id, { n: old?.n ?? ++last, value: row.value, remote: true, transcript: null });
        }
        if (changes.size) {
          this.writeEvents([...changes.values()]);
          this.changed(false,true);
        }
      }
      if (owner !== deviceId) this.setMetadata(ownerKey, deviceId);
      if (storedRevision !== String(revision)) this.setMetadata(key, String(revision));
      if (storedVersion !== String(version)) this.setMetadata(versionKey, String(version));
      return true;
    });
  }
  // Return the revision at which the scan started, or null when the page does not continue it.
  recordPeerPage(device:string,origin:string,from:number,to:number,revision:number,cursor:string|null,values:UsageEvent[],next:string|null):number|null{
    const scanKey=`peer-scan:${device}`;
    if(cursor===null)this.sql('DELETE FROM peer_scan WHERE device=?').run(device);
    else {
      const [scope,position]=JSON.parse(this.metadata(scanKey)??'["[]",null]');
      revision=JSON.parse(scope)[3];
      if(position!==cursor||scope!==JSON.stringify([origin,from,to,revision]))return null;
    }
    const scope=JSON.stringify([origin,from,to,revision]);
    const ids=JSON.stringify(values.map(value=>value.id));
    const listed=`SELECT e.n FROM events e INDEXED BY events_id CROSS JOIN event_scopes s ON s.id=e.scope WHERE ${listedEvent} AND s.origin=?`;
    this.sql(`INSERT OR IGNORE INTO peer_scan SELECT ?,n FROM (${listed})`).run(device,ids,ids,origin);
    if(this.sql(`DELETE FROM peer_retired WHERE event IN (${listed})`).run(ids,ids,origin).changes)this.changed(false,true);
    if(next===null){
      const retired=this.sql(`INSERT OR IGNORE INTO peer_retired SELECT e.n FROM event_scopes s CROSS JOIN events e INDEXED BY events_scope ON e.scope=s.id
        WHERE s.origin=? AND s.remote=1 AND e.at>=? AND e.at<? AND NOT EXISTS(SELECT 1 FROM peer_scan p WHERE p.device=? AND p.event=e.n)`).run(origin,from,to,device);
      if(retired.changes)this.changed(false,true);
    }
    this.setMetadata(scanKey,JSON.stringify([scope,next]));
    if(next===null)this.sql('DELETE FROM peer_scan WHERE device=?').run(device);
    return revision;
  }
  rangeKey(from:number,to:number) {
    this.check();
    const before=(table:string,column:string,at:number)=>this.sql(`SELECT MAX(${column}) AS boundary FROM ${table} WHERE ${column}<?`).get(at)?.boundary;
    return [before('events','at',from),before('events','at',to),before('quota','at',from),before('quota','at',to),before('executions','ended',from),before('executions','started',to)];
  }
  events(query: AnalyticsQuery,limit=100000,allowedOrigins?:string[]): UsageEvent[] {
    const {range,args}=this.eventRange(query,allowedOrigins);
    return this.sql(`SELECT e.* ${range} ORDER BY e.at,e.id LIMIT ?`).all(...args,limit).map(row=>this.stored(row as unknown as EventRow).value);
  }
  // Every event of a scope arrives in the same object with new counters, so a
  // caller can prepare each scope once. Copy it to keep it. Earlier versions stored counts that
  // no response can have, and still send them. They stay in the ledger but out of every total.
  *iterateEvents(query: AnalyticsQuery,allowedOrigins?:string[],leftOut?:()=>void): Generator<CountedEvent> {
    const {range,args}=this.eventRange(query,allowedOrigins);
    const statement=this.sql(`SELECT e.scope,e.at,e.input,e.output,e.cache_read,e.cache_write,e.cache_write_5m,e.cache_write_1h,e.cache_write_unknown,e.context ${range} ORDER BY e.at,e.n`);
    statement.setReturnArrays(true);
    const events=new Map<number,CountedEvent>();
    for(const row of statement.iterate(...args) as unknown as Iterable<number[]>) {
      if(Math.max(row[2],row[3],row[4],row[5],row[6],row[7],row[8])>responseTokenLimit){leftOut?.();continue;}
      let event=events.get(row[0]);
      if(!event){
        const {remote,transcript,...scope}=this.scope(row[0]);
        events.set(row[0],event={...scope,at:0,input:0,output:0,cacheRead:0,cacheWrite:0,cacheWrite5m:0,cacheWrite1h:0,cacheWriteUnknown:0,contextTokens:0});
      }
      event.at=row[1];event.input=row[2];event.output=row[3];event.cacheRead=row[4];event.cacheWrite=row[5];
      event.cacheWrite5m=row[6];event.cacheWrite1h=row[7];event.cacheWriteUnknown=row[8];
      event.contextTokens=decodeContext(row[9],event);
      yield event;
    }
  }
  private eventRange(query:AnalyticsQuery,allowedOrigins?:string[]) {
    this.check();const clauses=['e.at>=?','e.at<?'],args:Array<string|number>=[query.from,query.to];
    for(const [key,column] of [['provider','provider'],['accountId','account'],['projectId','project'],['model','model'],['workId','work'],['origin','origin']] as const)if(query[key]){clauses.push(`s.${column}=?`);args.push(query[key]!);}
    if(!query.allDevices||allowedOrigins?.length===0)clauses.push('s.remote=0');
    else {
      // Keep one copy even when two devices share transcripts. Resolve before filtering
      // counters by time/account, so a local correction cannot reappear via another copy.
      const active=(event:string,scope:string)=>{
        const conditions=[`${scope}.remote=1 AND NOT EXISTS(SELECT 1 FROM peer_retired r WHERE r.event=${event}.n)`];
        if(allowedOrigins){
          conditions.push(`${scope}.origin IN (${allowedOrigins.map(()=>'?').join(',')})`);
          args.push(...allowedOrigins);
        }
        if(query.origin){conditions.push(`${scope}.origin=?`);args.push(query.origin);}
        return conditions.join(' AND ');
      };
      clauses.push(`(s.remote=0 OR (${active('e','s')} AND NOT EXISTS(
        SELECT 1 FROM events p INDEXED BY events_id CROSS JOIN event_scopes o ON o.id=p.scope WHERE substr(p.id,1,8)=${eventKey} AND p.id=e.id AND (o.remote<>1 OR
          (o.origin<>s.origin AND ${active('p','o')} AND
          ((o.account IS NOT NULL)>(s.account IS NOT NULL) OR
           ((o.account IS NULL)=(s.account IS NULL) AND o.origin<s.origin)))))))`);
    }
    // One work or account usually owns few of the events in a period.
    const tables=query.workId||query.accountId?'event_scopes s CROSS JOIN events e INDEXED BY events_scope':'events e INDEXED BY events_at CROSS JOIN event_scopes s';
    return {range:`FROM ${tables} ON s.id=e.scope WHERE ${clauses.join(' AND ')}`,args};
  }
  page(from:number,to:number,cursor:string|null) {
    this.check();
    return this.eventsAfter(cursor??'',301,from,to-1).map(row=>row.value);
  }
  reconcile(limit=2000) {
    if(!this.hasPendingReconciliation())return;
    this.transaction(()=>{
      const rows=this.sql(`SELECT q.event AS queued,e.*,c.cache,c.model FROM reconcile_queue q LEFT JOIN events e ON e.n=q.event
        LEFT JOIN usage_conflicts c ON c.event=e.n ORDER BY q.event LIMIT ?`).all(limit);
      if(!rows.length)return;
      const existing=rows.filter(row=>row.n!==null).map(row=>this.stored(row as unknown as EventRow));
      this.localEvents(existing.map(row=>row.value),existing);
      this.sql('DELETE FROM reconcile_queue WHERE event<=?').run(rows.at(-1)!.queued);
      if(existing.length)this.setMetadata('reconcile-from',String(existing.at(-1)!.value.at+1));
    });
  }
  hasPendingReconciliation() {this.check();return !!this.sql('SELECT 1 FROM reconcile_queue LIMIT 1').get();}
  normalizeConversations(limit=2048) {
    const cursor=this.metadata('normalize-v6');
    if(cursor===null)return false;
    // Earlier v6 passes only revisited events whose own IDs changed. A legacy
    // execution can be the only uppercase UUID, including on a parent thread.
    if(this.metadata('execution-case-v6')===null)this.transaction(()=>{
      this.sql(`INSERT OR IGNORE INTO reconcile_queue
        SELECT e.n FROM (
          SELECT data->>'provider' AS service,native,started,ended FROM executions
          WHERE verified=1 AND length(native)=36 AND native<>lower(native)
        ) x CROSS JOIN event_scopes s CROSS JOIN events e INDEXED BY events_scope ON e.scope=s.id
        WHERE s.remote=0 AND s.provider=x.service AND ${threadOf('s.')}=lower(x.native)
          AND e.at BETWEEN x.started AND coalesce(x.ended,?)`).run(Number.MAX_SAFE_INTEGER);
      this.setMetadata('execution-case-v6','done');
    });
    if(cursor==='done')return false;
    return this.transaction(()=>{
      const rows=this.eventsAfter(cursor,limit);
      const replacements:UsageEvent[]=[],removed:number[]=[];
      const normalizedCoverage=new Set<string>();
      for(const {n,value} of rows) {
        const native=nativeKey(value.nativeId),parent=value.parentNativeId&&nativeKey(value.parentNativeId);
        if(native===value.nativeId&&parent===value.parentNativeId)continue;
        const request=(id:string)=>usageKey(`${value.provider}:${id}:${value.requestId}`);
        const id=request(value.nativeId)===value.id?request(native):value.id;
        const keep=this.sql('INSERT OR IGNORE INTO correction_before VALUES(?,?,?)');
        keep.run('v6-events',value.id,JSON.stringify(value));
        if(id!==value.id){
          // Its originals can no longer refer to this event.
          for(const original of [...this.eventOriginals('WHERE c.event=?',n)])keep.run(original.kind,original.id,original.data);
          for(const [table,column] of [['events','n'],['event_corrections','event'],['reconcile_queue','event'],['usage_conflicts','event']])
            this.sql(`DELETE FROM ${table} WHERE ${column}=?`).run(n);
          removed.push(value.at);
        }
        if(value.provider==='codex'&&native!==value.nativeId&&!normalizedCoverage.has(value.nativeId)){
          normalizedCoverage.add(value.nativeId);
          const old=this.metadata(`coverage:${usageKey(value.nativeId)}`),key=`coverage:${usageKey(native)}`,saved=this.metadata(key);
          if(old&&(!saved||JSON.parse(saved).totals.every((v:number,i:number)=>v<=JSON.parse(old).totals[i])))this.setMetadata(key,old);
        }
        replacements.push({...value,id,nativeId:native,parentNativeId:parent});
      }
      if(replacements.length){
        this.localEvents(replacements);
        if(removed.length){this.changed(true);this.recordContentChange(removed,removed.length);}
      }
      const more=rows.length===limit;
      this.setMetadata('normalize-v6',more?rows.at(-1)!.value.id:'done');
      return more;
    });
  }
  correctUnverified(limit=256) {
    const cursor=this.metadata('correction-v3');
    if(cursor===null||cursor==='done')return false;
    return this.transaction(()=>{
      const rows=this.eventsAfter(cursor,limit);
      for(const {value} of rows){
        this.keepOriginal('v3-events',value.id,JSON.stringify(value));
        this.event(this.resolve(value),false,true);
      }
      const more=rows.length===limit;
      this.setMetadata('correction-v3',more?rows.at(-1)!.value.id:'done');
      return more;
    });
  }
  /** Each committed page preserves its original bytes and its next durable position. */
  correctLegacy(limit=256) {
    const raw=this.metadata('correction-v2');if(!raw)return false;
    const state=JSON.parse(raw) as {phase:string;cursor:string;processed:number};if(!['events','sources','counters','done'].includes(state.phase)||typeof state.cursor!=='string'||!Number.isSafeInteger(state.processed)||state.processed<0)throw new Error('사용량 보정 진행 기록이 손상됐습니다. 원본을 보존하세요.');if(state.phase==='done')return false;
    this.transaction(()=>{
      const table=state.phase==='sources'?'sources':'metadata',column=table==='metadata'?'key':'id';
      const rows=state.phase==='events'?this.eventsAfter(state.cursor,limit).map(({value})=>({id:value.id,data:JSON.stringify(value),value})):
        this.sql(`SELECT ${column} AS id,${table==='metadata'?'value':'data'} AS data FROM ${table} WHERE ${column}>?${table==='metadata'?" AND key LIKE 'counter:%'":''} ORDER BY ${column} LIMIT ?`)
          .all(state.cursor,limit).map(row=>({id:String(row.id),data:String(row.data),value:undefined}));
      for(const row of rows){this.keepOriginal(state.phase,row.id,row.data);
        if(row.value)this.event(this.resolve(row.value),false,true);
        else this.sql(`DELETE FROM ${table} WHERE ${column}=?`).run(row.id);
        state.cursor=row.id;state.processed++;
      }
      if(rows.length<limit){state.phase=state.phase==='events'?'sources':state.phase==='sources'?'counters':'done';state.cursor='';}
      this.setMetadata('correction-v2',JSON.stringify(state));this.changed(true);
    });return true;
  }
  sample(account: Account, status: QuotaSample['status']) {
    this.writeSamples([quotaSnapshot(account, status)]);
  }
  writeSamples(batch: { id: string; value: QuotaSample }[]) {
    this.transaction(() => {
      const insert = this.sql('INSERT INTO quota VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING');
      const latest = Number(this.sql('SELECT max(at) AS at FROM quota').get()!.at);
      let changed = false, backdated = false;
      for (const entry of batch) {
        const sample = quotaSampleSchema.parse(entry.value);
        if (!insert.run(entry.id, sample.accountId, sample.at, JSON.stringify(sample)).changes) continue;
        changed = true;
        if (sample.at < latest) backdated = true;
      }
      if (!changed) return;
      this.changed();
      // An earlier sample can change history without changing its newest row.
      if (!backdated) this.setMetadata('quota-appends',String((Number(this.metadata('quota-appends'))||0)+1));
    });
  }
  quotaReportKey(query:AnalyticsQuery) {
    this.check();
    if(query.origin&&query.origin!==this.origin)return null;
    // A rolling key can serve other bounds. Count appends even outside today's
    // window, since the worker can observe one after we compute this key.
    if(query.rolling&&!query.accountId)return this.metadata('quota-appends');
    const from=query.rolling?0:query.from, last=query.rolling?Number.MAX_SAFE_INTEGER:query.to-1;
    // Provider filtering here would require parsing an unbounded number of samples.
    return this.sql(`SELECT id FROM quota WHERE at>=? AND at<=? ${query.accountId?'AND account=?':''}
      ORDER BY at DESC,rowid DESC LIMIT 1`).get(from,last,...(query.accountId?[query.accountId]:[]))?.id??null;
  }
  recentSamples(accountId: string, from: number) {
    this.check();
    return this.sql('SELECT data FROM quota WHERE account=? AND at>=? ORDER BY at,rowid').all(accountId,from).map(row=>quotaSampleSchema.parse(JSON.parse(String(row.data))));
  }
  samples(query: AnalyticsQuery,maxBytes=32*1024*1024) {
    this.check();
    const rows:QuotaSample[]=[];
    if(query.origin&&query.origin!==this.origin)return {rows,truncated:false};
    const samples=this.sql(`SELECT data FROM quota WHERE at>=? AND at<?
      ${query.accountId?' AND account=?':''}${query.provider?" AND json_extract(data,'$.provider')=?":''}
      ORDER BY at DESC,rowid DESC LIMIT 101`).iterate(query.from,query.to,...(query.accountId?[query.accountId]:[]),...(query.provider?[query.provider]:[]));
    // Bound the IPC page without dropping or modifying stored provider windows.
    let bytes=0;
    for(const sample of samples) {
      const data=String(sample.data);
      bytes+=Buffer.byteLength(data);
      if(rows.length>=100||rows.length>0&&bytes>maxBytes)return {rows,truncated:true};
      rows.push(quotaSampleSchema.parse(JSON.parse(data)));
    }
    return {rows,truncated:false};
  }
}
