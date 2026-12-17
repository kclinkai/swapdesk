import { DatabaseSync } from 'node:sqlite';
import { constants, openSync, closeSync, lstatSync, realpathSync, chmodSync, type Stats } from 'node:fs';
import { join, basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { hash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import * as z from 'zod';
import { StateFileWriter, StatePublicationError, STATE_FILE_MAX_BYTES } from './state-file';
import { stableDirectoryIdentity } from './volume-identity';
import { isNativeUuid, nativeKey } from './usage-parser';
import type { Account, ManagedSession } from '../shared/types';
import type { AnalyticsQuery } from '../shared/analytics-query';
import { usageEventSchema, executionSchema, quotaSampleSchema, type UsageEvent, type WorkExecution, type QuotaSample } from '../shared/analytics';

export const usageKey = (value: string) => hash('sha256', value);
const entry = (path: string) => { try { return lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; } };
export type LedgerIdentity = Pick<Stats,'dev'|'ino'>;
const same = (a: LedgerIdentity, b: LedgerIdentity) => a.dev === b.dev && a.ino === b.ino;
const currentVersion = 6;
export const migrationFailure = '사용량 원장을 업데이트하지 못했습니다. 기존 원장 파일을 보존하고 저장 공간과 잠금 상태를 확인한 뒤 다시 시도하세요.';
class MigrationRequired extends Error {
  constructor(readonly version:number){super(migrationFailure);}
}
export function ledgerBusy(error:unknown) {
  const code=((error as {errcode?:number}|undefined)?.errcode??0)&0xff;
  return code===5||code===6;
}
function ledgerVersion(db:DatabaseSync) {
  const version=Number(db.prepare('PRAGMA user_version').get()!.user_version);
  if(version>currentVersion)throw new Error('이 앱보다 새로운 사용량 원장입니다. 앱을 업데이트하세요.');
  return version;
}
function ledgerFile(file:string) {
  const before=entry(file);
  if(before&&(!before.isFile()||before.nlink!==1))throw new Error('사용량 원장 파일이 변경되었습니다. 원본을 보존한 뒤 확인하세요.');
  return before;
}
function reserveFile(file:string) {
  try { closeSync(openSync(file,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600)); }
  catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
  const reserved=ledgerFile(file);
  if(!reserved)throw new Error('사용량 원장 파일이 변경되었습니다.');
  return reserved;
}
// SQLite can unlink a sidecar as another connection finishes closing. A zero-link
// observation is valid only if the directory entry is gone or regular on recheck.
function sidecar(path:string) {
  let current=entry(path);
  if(current?.isFile()&&current.nlink===0)current=entry(path);
  if(current&&(!current.isFile()||current.nlink!==1))throw new Error('사용량 원장의 보조 파일이 변경되었습니다.');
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
function startFields(origin:string,account:Account,nativeId:string|null,cwd:string,revision:number) {
  return {provider:account.provider,accountId:account.id,accountName:account.name,nativeId:nativeId&&nativeKey(nativeId),
    projectId:usageKey(`${origin}:${cwd}`),project:basename(cwd).slice(0,160),settingsRevision:revision};
}
const codexStorageScope=z.union([z.literal('profile'),z.string().refine(isNativeUuid).transform(nativeKey)]);
const terminalStart = executionSchema.omit({workId:true,endedAt:true,state:true,external:true}).extend({
  protect:codexStorageScope.optional(),
  process:executionSchema.shape.process.unwrap(), origin:z.string().uuid(), dev:z.number().int(), ino:z.number().int(),
});
const maxStarts = 64;
const pendingStarts = z.array(terminalStart).max(maxStarts);
const maxStartBytes = 128 * 1024;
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
function deferStart(directory:string,record:z.infer<typeof terminalStart>) {
  const file=new StateFileWriter(join(directory,'usage-starts.json'));
  for(let attempt=0;;attempt++){
    try{
      const {bytes,records}=readStarts(file);
      if(records.some(item=>item.id===record.id))return true;
      if(records.length>=maxStarts)return false;
      const next=Buffer.from(JSON.stringify(pendingStarts.parse([...records,record])));
      if(next.length>maxStartBytes)return false;
      file.write(next,bytes,{beforeReplace:()=>UsageLedger.assertPrepared(directory,record)});
      return true;
    }catch(error){if(attempt===2)throw error;}
  }
}
const eventNative="lower(coalesce(data->>'parentNativeId',data->>'nativeId'))";
type StoredUsageEvent = { id: string; origin: string; data: string; remote: number; at: number };
type LocalRow=StoredUsageEvent & {project_id:string|null;title:string|null;cache:number|null;model:number|null};
type Conflict={cache:boolean;model:boolean};
type Candidate=WorkExecution & {confirmedThrough?:number};
type Boundary={at:number;execution:Candidate|null};
type Candidates={rows:Candidate[];timeline?:Boundary[]};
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
const localSelect=`SELECT e.id,e.origin,e.data,e.remote,e.at,p.project_id,p.project AS title,c.cache,c.model`;
const localJoin=`LEFT JOIN transcript_projects p ON p.id=e.id LEFT JOIN usage_conflicts c ON c.id=e.id`;
type UsageEventWrite = StoredUsageEvent & { bindings: (string | number | null)[]; correction: boolean };
const writeBatchSize = 100; // 900 bindings fit even SQLite builds with a 999-variable limit.
const eventUpdate = 'at=excluded.at,account=excluded.account,project=excluded.project,work=excluded.work,model=excluded.model,origin=excluded.origin,data=excluded.data,remote=excluded.remote';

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
      return {file:identity,upgrade:ledgerVersion(db)<currentVersion};
    }catch(error){
      // An exclusive writer can hide even the version. Let the worker check
      // this same file under its bounded busy timeout before deciding to migrate.
      if(!ledgerBusy(error))throw error;
      return {file:identity,upgrade:true};
    }finally{db?.close();}
  }
  constructor(directory: string, busyTimeout = 750, options?:{source?:LedgerIdentity; deferMigration?:boolean; synchronous?:'FULL'|'NORMAL'}) {
    const migration=options?.source;
    this.requested = directory; this.root = realpathSync(directory); this.rootIdentity = lstatSync(this.root); this.file = join(this.root, 'usage.sqlite');
    const before = ledgerFile(this.file);
    if(migration&&(!before||!same(migration,before)))throw new Error('사용량 원장의 저장 위치가 변경되었습니다. 원본을 보존하고 앱을 다시 시작하세요.');
    this.fileIdentity = before ? lstatSync(this.file) : reserveFile(this.file);
    if(!this.fileIdentity.isFile()||this.fileIdentity.nlink!==1||migration&&!same(migration,this.fileIdentity))throw new Error('사용량 원장 파일이 변경되었습니다.');
    this.check(); this.db = new DatabaseSync(this.file);
    try {
      this.db.exec(`PRAGMA busy_timeout=${Math.max(0, Math.floor(busyTimeout))}`);
      // A larger page reduces the number of page writes for dense imports.
      // Set it only on an empty file, before WAL. Existing ledgers keep their
      // original format and never need a startup rewrite.
      if(this.fileIdentity.size===0)this.db.exec('PRAGMA page_size=8192');
      const version=ledgerVersion(this.db);
      if(options?.deferMigration&&version<currentVersion&&before)throw new MigrationRequired(version);
      if(this.sql('PRAGMA journal_mode').get()?.journal_mode!=='wal')this.db.exec('PRAGMA journal_mode=WAL');
      const syncMode = options?.synchronous === 'NORMAL' && version === currentVersion ? 'NORMAL' : 'FULL';
      this.db.exec(`PRAGMA synchronous=${syncMode}`);
      let detachSnapshot:(()=>void)|undefined;
      if(version<currentVersion)this.transaction(()=>{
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
        if(!this.sql('PRAGMA table_info(events)').all().some(column=>column.name==='origin' && column.pk)) {
          // BEGIN IMMEDIATE excludes other writers. A separate read-only WAL
          // snapshot still sees the committed rows after main frees their pages.
          // Only main is written. A fresh ledger has no committed events table.
          if(schemaVersion>0&&this.sql('PRAGMA journal_mode').get()?.journal_mode==='wal'){
            this.db.prepare('ATTACH DATABASE ? AS prior').run(pathToFileURL(this.file).href+'?mode=ro&cache=private');
            this.guard();
            if(this.db.location('prior')!==this.db.location()||this.db.prepare('PRAGMA prior.user_version').get()?.user_version!==schemaVersion)
              throw new Error(migrationFailure);
            // Hold hot index pages during the rebuild. The reader can detach
            // only after commit. Rollback closes the whole connection.
            const cacheSize=Number(this.db.prepare('PRAGMA main.cache_size').get()!.cache_size);
            this.db.exec('PRAGMA main.cache_size=-4096');
            detachSnapshot=()=>this.db.exec(`DETACH DATABASE prior; PRAGMA main.cache_size=${cacheSize}`);
          }
          const moveEvents=detachSnapshot
            ? 'DROP TABLE main.events; INSERT INTO main.events_v5 SELECT * FROM prior.events;'
            : 'INSERT INTO events_v5 SELECT * FROM events; DROP TABLE events;';
          this.db.exec(`CREATE TABLE events_v5(id TEXT NOT NULL,at INTEGER NOT NULL,provider TEXT NOT NULL,account TEXT,project TEXT NOT NULL,work TEXT,model TEXT,origin TEXT NOT NULL,data TEXT NOT NULL,remote INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(id,origin));
            CREATE TABLE peer_retired_v5(id TEXT NOT NULL,origin TEXT NOT NULL,PRIMARY KEY(id,origin)) WITHOUT ROWID;
            INSERT INTO peer_retired_v5 SELECT id,origin FROM events WHERE remote=1 AND id IN (SELECT id FROM peer_retired);
            DROP TABLE peer_retired;
            ALTER TABLE peer_retired_v5 RENAME TO peer_retired;
            ${moveEvents}
            ALTER TABLE events_v5 RENAME TO events;`);
        }
        this.db.exec(`CREATE INDEX IF NOT EXISTS events_time ON events(at,id);
          CREATE INDEX IF NOT EXISTS events_work ON events(work,at);
          CREATE UNIQUE INDEX IF NOT EXISTS events_local ON events(id) WHERE remote=0;
          CREATE INDEX IF NOT EXISTS events_page ON events(id,at) WHERE remote=0;
          CREATE INDEX IF NOT EXISTS events_peer_time ON events(origin,at,id) WHERE remote=1;
          CREATE TABLE IF NOT EXISTS source_changes(at INTEGER PRIMARY KEY,revision INTEGER NOT NULL);
          PRAGMA user_version=5;`);
        this.setMetadata('source-change-floor',String(this.revision() + Number(this.metadata('content-revision')||0)));
        }
        this.db.exec(`CREATE INDEX IF NOT EXISTS events_execution ON events(provider,${eventNative},at) WHERE remote=0;
          CREATE INDEX IF NOT EXISTS events_provider_time ON events(provider,at);
          CREATE INDEX IF NOT EXISTS events_account_time ON events(account,at);
          CREATE TABLE IF NOT EXISTS transcript_projects(id TEXT PRIMARY KEY,project_id TEXT NOT NULL,project TEXT NOT NULL) WITHOUT ROWID;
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
      });
      detachSnapshot?.();
      if(version===currentVersion&&!options?.deferMigration){
        const existingIndexes=Number((this.sql("SELECT count(*) AS count FROM sqlite_master WHERE type='index' AND name IN ('events_provider_time','events_account_time')").get() as {count?:number}|undefined)?.count??0);
        if(existingIndexes<2){
          try{
            this.transaction(()=>{
              this.db.exec(`CREATE INDEX IF NOT EXISTS events_provider_time ON events(provider,at);
                CREATE INDEX IF NOT EXISTS events_account_time ON events(account,at);`);
            });
          }catch(error){if(!ledgerBusy(error))throw error;}
        }
      }
      this.origin = this.metadata('origin')!;
      for (const file of [this.file, this.file+'-wal', this.file+'-shm']) {
        const current = file===this.file?lstatSync(file):sidecar(file);
        if(!current)continue;
        if(!current.isFile() || current.nlink !== 1) throw new Error('사용량 원장의 보조 파일이 변경되었습니다.');
        if((current.mode&0o777)!==0o600){
          try{chmodSync(file,0o600);}catch(error){if(file===this.file||(error as NodeJS.ErrnoException).code!=='ENOENT'||sidecar(file))throw error;}
        }
      }
      this.check();
    } catch (error) { this.db.close(); throw error; }
  }
  guard() {
    if (realpathSync(this.requested) !== this.root || realpathSync(this.root) !== this.root || !same(lstatSync(this.root), this.rootIdentity) || !same(lstatSync(this.file), this.fileIdentity)) throw new Error('사용량 원장의 저장 위치가 변경되었습니다. 원본을 보존하고 앱을 다시 시작하세요.');
    sidecar(this.file+'-wal');sidecar(this.file+'-shm');
  }
  close() { this.db.close(); }
  transaction<T>(task: () => T,readOnly=false): T {
    if(this.depth)return task();
    this.guard(); this.db.exec(readOnly?'BEGIN':'BEGIN IMMEDIATE');this.depth++;
    try {if(this.origin){const version=this.metadata('execution-revision');if(version!==this.candidateVersion){this.candidateCache=null;this.candidateVersion=version;}}const result = task(); this.guard(); this.db.exec('COMMIT'); return result; } catch (error) { try { this.db.exec('ROLLBACK'); } catch {} throw error; }finally{this.depth--;}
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
    if(!pending){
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
  static startTerminal(directory:string,account:Account,nativeId:string|null,cwd:string,revision:number,process:NonNullable<WorkExecution['process']>,protect?:string) {
    const path=join(directory,'usage.sqlite'),source=ledgerFile(path),id=randomUUID();
    let ledger:UsageLedger|undefined;
    const start=(origin:string)=>({...startFields(origin,account,nativeId,cwd,revision),id,startedAt:Date.now(),process});
    const defer=()=>{
      if(!source?.size)return false;
      try{
        // A schema writer may have blocked the constructor. The committed WAL
        // snapshot still identifies the origin without waiting for that writer.
        UsageLedger.assertPrepared(directory,source);
        const db=ledger?undefined:new DatabaseSync(path,{readOnly:true});
        let origin:string;
        try{origin=ledger?.origin??z.string().uuid().parse(db!.prepare("SELECT value FROM metadata WHERE key='origin'").get()?.value);}
        finally{db?.close();}
        return deferStart(directory,{...start(origin),origin,protect,dev:source.dev,ino:source.ino});
      }catch{return false;}
    };
    try {
      try{
        ledger=new UsageLedger(directory,100,source?{source,deferMigration:!!source.size,synchronous:'NORMAL'}:{synchronous:'NORMAL'});
      }catch(error){
        if(!source||!(error instanceof MigrationRequired))throw error;
        // A terminal should not take the app's migration lock before exec.
        // Keep the synchronous path if this launch cannot be durably queued.
        if(error.version>0&&defer())return;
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
      if(ledgerBusy(error))defer();
      throw error;
    } finally {ledger?.close();}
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
  recoverStarts():WorkExecution[] {
    if(!UsageLedger.hasDeferredStarts(this.root))return [];
    const {file,bytes,records,pending}=this.pendingStarts();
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
    try {file.write(JSON.stringify(records.filter(item=>!pending.includes(item))),bytes,{beforeReplace:()=>this.guard()});}
    catch{/* A concurrent publication stays intact for the next collection. */}
    return restored;
  }
  // Changed execution windows can invalidate previously confirmed rows as well.
  private windowsChanged(values:WorkExecution[],observation=false) {
    this.candidateCache=null;
    this.setMetadata('execution-revision',String((Number(this.metadata('execution-revision'))||0)+1));
    if(!observation)this.changed();
    const windows=values.filter(value=>value.nativeId).map(value=>[value.provider,value.nativeId,value.startedAt,value.endedAt??Number.MAX_SAFE_INTEGER]);
    if(!windows.length)return;
    const result=this.sql(`INSERT OR IGNORE INTO reconcile_queue
      SELECT e.id FROM json_each(?) w CROSS JOIN events e INDEXED BY events_execution
      WHERE remote=0 AND provider=w.value->>0 AND ${eventNative}=lower(w.value->>1)
      AND at BETWEEN w.value->>2 AND w.value->>3`).run(JSON.stringify(windows));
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
    if(!this.depth&&this.pendingManaged(id)){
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
  observeExternal(open:WorkExecution[],live:ReadonlyMap<number,string>,at:number,checkedAt=at) {
    this.transaction(()=>{
      const windows:WorkExecution[]=[];
      const previous=new Map(this.sql(`SELECT e.id,coalesce(o.at,e.started) AS at FROM executions e
        LEFT JOIN external_observation o ON o.id=e.id WHERE e.ended IS NULL AND e.id IN (SELECT value FROM json_each(?))`)
        .all(JSON.stringify(open.map(value=>value.id))).map(r=>[r.id,Number(r.at)]));
      for(const value of open) {
        const last=previous.get(value.id);
        if(last===undefined||last>at)continue;
        if(!value.process||live.get(value.process.pid)!==value.process.birth) {
          this.end(value.id,'stopped',last);
          // After closure the row records the first observed absence. The gap
          // can rule out a competing attribution, never prove this one.
          if(value.nativeId)this.sql('INSERT INTO external_observation VALUES(?,?)').run(value.id,Math.max(at,checkedAt));
          continue;
        }
        if(last>=at)continue;
        windows.push({...value,startedAt:last===value.startedAt?last:last+1,endedAt:at});
      }
      if(windows.length){
        this.sql('INSERT OR REPLACE INTO external_observation SELECT id,? FROM executions WHERE ended IS NULL AND id IN (SELECT value FROM json_each(?))')
          .run(at,JSON.stringify(windows.map(value=>value.id)));
        this.windowsChanged(windows,true);
      }
    });
  }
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
    if(candidates.rows.length===1){
      const run=candidates.rows[0];
      return run.startedAt<=at&&(run.endedAt===null||run.endedAt>=at)&&(run.confirmedThrough===undefined||at<=run.confirmedThrough)?run:null;
    }
    const timeline=candidates.timeline??=executionBoundaries(candidates.rows);
    let lo=0,hi=timeline.length;
    while(lo<hi){
      const mid=(lo+hi)>>>1;
      if(timeline[mid].at<=at)lo=mid+1;else hi=mid;
    }
    const run=timeline[lo-1]?.execution;
    return run&&(run.confirmedThrough===undefined||at<=run.confirmedThrough)?run:null;
  }
  private loadCandidates(nativeIds:string[]) {
    const cache=this.candidateCache??=new Map<string,Candidates>();
    const missing=new Set<string>();
    for(const id of new Set(nativeIds)){
      const key=nativeKey(id);
      if(!cache.has(`claude:${key}`))missing.add(key);
    }
    if(!missing.size)return;
    for(const key of missing){cache.set(`claude:${key}`,{rows:[]});cache.set(`codex:${key}`,{rows:[]});}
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
    const content=Number(this.metadata('content-revision')||0)+count;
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
    const old = (remote
      ? this.sql('SELECT id,origin,data,remote,at FROM events WHERE id=? AND origin=?').get(parsed.id,parsed.origin)
      : this.sql('SELECT id,origin,data,remote,at FROM events WHERE id=? AND remote=0').get(parsed.id)) as StoredUsageEvent | undefined;
    const row = this.mergeEvent(parsed, old, remote, authoritative);
    if (!row) return;
    this.sql(`INSERT INTO events VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET ${eventUpdate}`)
      .run(...row.bindings, row.remote);
    if(!remote&&!old&&parsed.attribution==='confirmed')this.sql("INSERT OR IGNORE INTO transcript_projects VALUES(?,'','')").run(row.id);
    if (!remote && parsed.attribution === 'unknown') this.sql('INSERT OR IGNORE INTO reconcile_queue VALUES(?)').run(row.id);
    this.changed(row.correction,remote);
    if (!remote) this.recordContentChange(old?[old.at,row.at]:[row.at],1);
  }
  // One existing-row lookup, one revision and bounded multi-row writes per page.
  localEvents(values:UsageEvent[],existing?:LocalRow[],enrichOnly?:ReadonlySet<string>):void {
    if(!values.length)return;
    if(!this.depth)return this.transaction(()=>this.localEvents(values,existing,enrichOnly));
    // Adjacent equal IDs preserve input order within a request. Grouping them
    // lets us release serialized events after each SQL batch, while keeping
    // all the rows and the cursor in the enclosing transaction.
    const ordered=values.slice().sort((a,b)=>a.id===b.id?0:a.id<b.id?-1:1);
    this.loadCandidates(ordered.map(value=>value.parentNativeId??value.nativeId));
    const rows=existing??this.sql(`${localSelect} FROM events e ${localJoin}
      WHERE e.remote=0 AND e.id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(ordered.map(value=>value.id))) as LocalRow[];
    const originals=new Map(rows.map(row=>[row.id,row]));
    const projects:Array<[string,string,string]>=[],conflicts:Array<[string,boolean,boolean]>=[];
    const writes:UsageEventWrite[]=[],times:number[]=[];
    let correction=false,changed=0;
    for(let index=0;index<ordered.length;){
      const id=ordered[index].id,original=originals.get(id);
      const conflict={cache:!!original?.cache,model:!!original?.model};
      let evidence=original?.project_id!=null?[id,original.project_id,original.title!] as [string,string,string]:undefined;
      let pending:UsageEventWrite|undefined;
      do {
        const value=ordered[index++],old=pending??original;
        if(enrichOnly?.has(id)){
          if(!old)continue;
          const previous=usageEventSchema.parse(JSON.parse(old.data));
          if(previous.input!==value.input||previous.output!==value.output||previous.cacheRead!==value.cacheRead||previous.cacheWrite!==value.cacheWrite)continue;
        }
        // The execution normally has the same project as the transcript.
        // Exceptions include an explicitly missing transcript cwd.
        let source=value;
        if(value.attribution==='confirmed'||value.project==='프로젝트 미확인'){
          if(evidence?.[1])source={...value,projectId:evidence[1],project:evidence[2],attribution:'unknown'};
          else if(!evidence&&old){
            const prior=value.attribution==='confirmed'?value:usageEventSchema.parse(JSON.parse(old.data));
            source={...value,projectId:prior.projectId,project:prior.project,attribution:'unknown'};
          }
        }
        const parsed=this.resolve(source);
        if(parsed.attribution==='confirmed'){
          const known=source.attribution==='unknown'&&source.project!=='프로젝트 미확인';
          const project=known?source.projectId:'';
          if((evidence?evidence[1]:parsed.projectId)!==project)evidence=[id,project,known?source.project:''];
        }
        const row=this.mergeEvent(usageEventSchema.parse(parsed),old,false,true,conflict);
        if(row)pending=original?.at===row.at&&original.data===row.data?undefined:row;
      }while(index<ordered.length&&ordered[index].id===id);
      if(evidence&&evidence[1]!==original?.project_id)projects.push(evidence);
      if((conflict.cache&&!original?.cache)||(conflict.model&&!original?.model))conflicts.push([id,conflict.cache,conflict.model]);
      if(!pending)continue;
      correction ||= pending.correction;changed++;
      times.push(pending.at);
      if(original&&original.at!==pending.at)times.push(original.at);
      writes.push(pending);
      if(writes.length===writeBatchSize){this.writeEvents(writes,false);writes.length=0;}
    }
    if(writes.length)this.writeEvents(writes,false);
    if(projects.length){
      for(let offset=0;offset<projects.length;offset+=300){
        const batch=projects.slice(offset,offset+300);
        const query='INSERT OR REPLACE INTO transcript_projects VALUES '+batch.map(()=>'(?,?,?)').join(',');
        const statement=batch.length===300||batch.length===1?this.sql(query):this.db.prepare(query);
        statement.run(...batch.flat());
      }
    }
    if(conflicts.length)this.sql('INSERT OR REPLACE INTO usage_conflicts SELECT value->>0,value->>1,value->>2 FROM json_each(?)')
      .run(JSON.stringify(conflicts));
    if(!changed)return;
    this.changed(correction);
    this.recordContentChange(times,changed);
  }
  private writeEvents(writes:UsageEventWrite[],remote:boolean){
    for(let offset=0;offset<writes.length;offset+=writeBatchSize){
      const batch=writes.slice(offset,offset+writeBatchSize);
      const [, ,provider,account,project,work,model,origin]=batch[0].bindings;
      const common=batch.length>1&&batch.every(({bindings:b})=>b[2]===provider&&b[3]===account&&b[4]===project&&b[5]===work&&b[6]===model&&b[7]===origin);
      const tuple=`(?,?,${common?'@provider,@account,@project,@work,@model,@origin':'?,?,?,?,?,?'},?,${remote?1:0})`;
      const query=`INSERT INTO events VALUES ${Array(batch.length).fill(tuple).join(',')} ON CONFLICT(id,origin) DO UPDATE SET ${eventUpdate}`;
      const statement=batch.length===writeBatchSize||batch.length===1?this.sql(query):this.db.prepare(query);
      const args:Array<string|number|null>=[];
      if(common){
        for(const row of batch)args.push(row.id,row.at,row.data);
        statement.run({provider,account,project,work,model,origin},...args);
      }else{
        for(const row of batch)args.push(...row.bindings);
        statement.run(...args);
      }
    }
  }
  private mergeEvent(parsed: UsageEvent, old: StoredUsageEvent | undefined, remote: boolean, authoritative: boolean, conflict:Conflict={cache:false,model:false}): UsageEventWrite | undefined {
    if(remote&&parsed.origin===this.origin)throw new Error('원격 기기가 이 기기의 분석 원본을 사용할 수 없습니다.');
    if(remote&&old?.remote===0)return;
    const previous = old && !(remote && authoritative) ? usageEventSchema.parse(JSON.parse(old.data)) : null;
    if (previous && old) {
      if(!authoritative&&previous.attribution==='confirmed'&&parsed.attribution!=='confirmed')return;
      if(previous.origin!==parsed.origin&&!(previous.attribution==='unknown'&&parsed.attribution==='confirmed'))return;
      if(!authoritative&&previous.attribution==='confirmed'&&parsed.attribution==='confirmed'&&previous.executionId!==parsed.executionId)return;
      const observed=parsed.at;if(!remote||!authoritative)parsed.at=Math.min(observed,previous.at,old.at);
      if(!remote&&observed!==parsed.at)Object.assign(parsed,this.resolve(parsed));
      if(!remote&&parsed.project==='프로젝트 미확인'&&previous.attribution==='unknown'){
        parsed.project=previous.project;parsed.projectId=previous.projectId;
      }
      const totalWrite=Math.max(parsed.cacheWrite5m+parsed.cacheWrite1h+parsed.cacheWriteUnknown,previous.cacheWrite5m+previous.cacheWrite1h+previous.cacheWriteUnknown);
      for(const key of ['input','output','cacheRead','cacheWrite','cacheWrite5m','cacheWrite1h'] as const)parsed[key]=Math.max(parsed[key],previous[key]);
      conflict.cache ||= parsed.cacheWrite5m+parsed.cacheWrite1h>totalWrite;
      if(conflict.cache){parsed.cacheWrite5m=0;parsed.cacheWrite1h=0;}
      parsed.cacheWriteUnknown=totalWrite-parsed.cacheWrite5m-parsed.cacheWrite1h;
      conflict.model ||= !!parsed.model&&!!previous.model&&parsed.model!==previous.model;
      parsed.model=conflict.model?null:parsed.model??previous.model;
      if(parsed.provider==='claude'&&(parsed.contextTokens!==null||previous.contextTokens!==null)){
        parsed.contextTokens=parsed.input+parsed.cacheRead+totalWrite;
        if(!Number.isSafeInteger(parsed.contextTokens))throw new Error('사용량 기록의 토큰 합계를 확인할 수 없습니다.');
      }else if(parsed.contextTokens===null)parsed.contextTokens=previous.contextTokens;
    }
    const data = JSON.stringify(parsed);
    if(old&&old.at===parsed.at&&old.data===data&&old.remote===(remote?1:0))return;
    const correction = (!remote && previous?.origin === parsed.origin && (previous.executionId !== parsed.executionId || previous.attribution !== parsed.attribution));
    const bindings = [parsed.id, parsed.at, parsed.provider, parsed.accountId, parsed.projectId, parsed.workId, parsed.model, parsed.origin, data];
    return { id: parsed.id, at: parsed.at, origin: parsed.origin, data, remote: remote ? 1 : 0, correction, bindings };
  }
  importRemote(values:UsageEvent[],origin:string,revision:number,version:number,deviceId:string,knownPeers:ReadonlyArray<{id:string;origin:string|null}>=[]) {
    return this.transaction(()=>{
      if(origin===this.origin)throw new Error('원격 기기가 이 기기의 분석 원본을 사용할 수 없습니다.');
      const key = `peer-revision:${origin}`, versionKey = `peer-version:${origin}`;
      const storedRevision = this.metadata(key), storedVersion = this.metadata(versionKey);
      const previous = Number(storedRevision) || 0, knownVersion = Number(storedVersion) || 1;
      if(revision<previous||version<knownVersion)return false;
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
        const rows = this.sql('SELECT id,origin,data,remote,at FROM events WHERE origin=? AND id IN (SELECT value FROM json_each(?))')
          .all(origin, JSON.stringify(values.map(value => value.id))) as StoredUsageEvent[];
        const existing = new Map(rows.map(row => [row.id, row]));
        const changes = new Map<string, UsageEventWrite>();
        for (const value of values) {
          if (value.origin !== origin) throw new Error('기기 분석 원본이 일치하지 않습니다.');
          const original = existing.get(value.id);
          const old = changes.get(value.id) ?? original;
          const authoritative = version >= 2 && old?.origin === origin && old.remote === 1;
          const row = this.mergeEvent(usageEventSchema.parse(value), old, true, authoritative);
          if (!row) continue;
          if (original && original.at === row.at && original.remote === row.remote && original.data === row.data) changes.delete(row.id);
          else changes.set(row.id, row);
        }
        if (changes.size) {
          this.writeEvents([...changes.values()],true);
          this.changed(false,true);
        }
      }
      if (owner !== deviceId) this.setMetadata(ownerKey, deviceId);
      if (storedRevision !== String(revision)) this.setMetadata(key, String(revision));
      if (storedVersion !== String(version)) this.setMetadata(versionKey, String(version));
      return true;
    });
  }
  recordPeerPage(device:string,origin:string,from:number,to:number,revision:number,cursor:string|null,values:UsageEvent[],next:string|null,complete:boolean){
    const scanKey=`peer-scan:${device}`;
    const scope=JSON.stringify([origin,from,to,revision]);
    if(cursor===null)this.sql('DELETE FROM peer_scan WHERE device=?').run(device);
    else if(this.metadata(scanKey)!==JSON.stringify([scope,cursor]))return false;
    const ids=JSON.stringify(values.map(value=>value.id));
    this.sql('INSERT OR IGNORE INTO peer_scan SELECT ?,value FROM json_each(?)').run(device,ids);
    if(this.sql('DELETE FROM peer_retired WHERE origin=? AND id IN (SELECT value FROM json_each(?))').run(origin,ids).changes)this.changed(false,true);
    if(next===null&&complete){
      const retired=this.sql(`INSERT OR IGNORE INTO peer_retired SELECT id,origin FROM events
        WHERE origin=? AND remote=1 AND at>=? AND at<? AND NOT EXISTS(SELECT 1 FROM peer_scan s WHERE s.device=? AND s.id=events.id)`).run(origin,from,to,device);
      if(retired.changes)this.changed(false,true);
    }
    this.setMetadata(scanKey,JSON.stringify([scope,next]));
    if(next===null)this.sql('DELETE FROM peer_scan WHERE device=?').run(device);
    return true;
  }
  rangeKey(from:number,to:number) {
    this.check();
    const before=(table:string,column:string,at:number)=>this.sql(`SELECT MAX(${column}) AS boundary FROM ${table} WHERE ${column}<?`).get(at)?.boundary;
    return [before('events','at',from),before('events','at',to),before('quota','at',from),before('quota','at',to),before('executions','ended',from),before('executions','started',to)];
  }
  events(query: AnalyticsQuery,limit=100000,allowedOrigins?:string[]): UsageEvent[] {
    return [...this.iterateEvents(query,limit,allowedOrigins)];
  }
  *iterateEvents(query: AnalyticsQuery,limit=100000,allowedOrigins?:string[]): Generator<UsageEvent> {
    this.check();const clauses=['at>=?','at<?'],args:Array<string|number>=[query.from,query.to];
    for(const [key,column] of [['provider','provider'],['accountId','account'],['projectId','project'],['model','model'],['workId','work'],['origin','origin']] as const)if(query[key]){clauses.push(`${column}=?`);args.push(query[key]!);}
    if(!query.allDevices||allowedOrigins?.length===0)clauses.push('remote=0');
    else {
      // Keep one copy even when two devices share transcripts. Resolve before filtering
      // counters by time/account, so a local correction cannot reappear via another copy.
      const active=(alias:string)=>{
        const conditions=[`NOT EXISTS(SELECT 1 FROM peer_retired r WHERE r.id=${alias}.id AND r.origin=${alias}.origin)`];
        if(allowedOrigins){
          conditions.push(`${alias}.origin IN (${allowedOrigins.map(()=>'?').join(',')})`);
          args.push(...allowedOrigins);
        }
        if(query.origin){conditions.push(`${alias}.origin=?`);args.push(query.origin);}
        return conditions.join(' AND ');
      };
      clauses.push(`(remote=0 OR (${active('events')} AND NOT EXISTS(
        SELECT 1 FROM events p WHERE p.id=events.id AND (p.remote=0 OR
          (p.origin<>events.origin AND ${active('p')} AND
          ((p.account IS NOT NULL)>(events.account IS NOT NULL) OR
           ((p.account IS NULL)=(events.account IS NULL) AND p.origin<events.origin)))))))`);
    }
    const rows=this.sql(`SELECT data FROM events WHERE ${clauses.join(' AND ')} ORDER BY at,id LIMIT ?`).iterate(...args,limit);
    for(const row of rows)yield usageEventSchema.parse(JSON.parse(row.data as string));
  }
  page(from:number,to:number,cursor:string|null) {
    this.check();
    return this.sql('SELECT data FROM events INDEXED BY events_page WHERE remote=0 AND id>? AND at>=? AND at<? ORDER BY id LIMIT 301')
      .all(cursor??'',from,to).map(row=>usageEventSchema.parse(JSON.parse(row.data as string)));
  }
  reconcile(limit=2000) {
    if(!this.hasPendingReconciliation())return;
    this.transaction(()=>{
      const rows=this.sql(`${localSelect},q.id AS queued FROM reconcile_queue q LEFT JOIN events e ON e.id=q.id AND e.remote=0
        ${localJoin} ORDER BY q.id LIMIT ?`).all(limit) as Array<LocalRow & {queued:string}>;
      if(!rows.length)return;
      const existing=rows.filter(row=>row.data!==null);
      this.localEvents(existing.map(row=>usageEventSchema.parse(JSON.parse(row.data))),existing);
      this.sql('DELETE FROM reconcile_queue WHERE id IN (SELECT value FROM json_each(?))').run(JSON.stringify(rows.map(row=>row.queued)));
      if(existing.length)this.setMetadata('reconcile-from',String(existing.at(-1)!.at+1));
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
        SELECT e.id FROM (
          SELECT data->>'provider' AS service,native,started,ended FROM executions
          WHERE verified=1 AND length(native)=36 AND native<>lower(native)
        ) x CROSS JOIN events e INDEXED BY events_execution
        WHERE e.remote=0 AND e.provider=x.service AND ${eventNative}=lower(x.native)
          AND e.at BETWEEN x.started AND coalesce(x.ended,?)`).run(Number.MAX_SAFE_INTEGER);
      this.setMetadata('execution-case-v6','done');
    });
    if(cursor==='done')return false;
    return this.transaction(()=>{
      const rows=this.sql('SELECT id,data FROM events WHERE remote=0 AND id>? ORDER BY id LIMIT ?').all(cursor,limit);
      const replacements:UsageEvent[]=[],removed:number[]=[];
      const normalizedCoverage=new Set<string>();
      for(const row of rows) {
        const value=usageEventSchema.parse(JSON.parse(String(row.data)));
        const native=nativeKey(value.nativeId),parent=value.parentNativeId&&nativeKey(value.parentNativeId);
        if(native===value.nativeId&&parent===value.parentNativeId)continue;
        const request=(id:string)=>usageKey(`${value.provider}:${id}:${value.requestId}`);
        const id=request(value.nativeId)===value.id?request(native):value.id;
        this.sql('INSERT OR IGNORE INTO correction_before VALUES(?,?,?)').run('v6-events',value.id,row.data);
        if(id!==value.id){
          this.sql('DELETE FROM events WHERE id=? AND remote=0').run(value.id);
          this.sql('DELETE FROM reconcile_queue WHERE id=?').run(value.id);
          this.sql('DELETE FROM transcript_projects WHERE id=?').run(value.id);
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
      this.setMetadata('normalize-v6',more?String(rows.at(-1)!.id):'done');
      return more;
    });
  }
  correctUnverified(limit=256) {
    const cursor=this.metadata('correction-v3');
    if(cursor===null||cursor==='done')return false;
    return this.transaction(()=>{
      const rows=this.sql('SELECT id,data,at FROM events WHERE remote=0 AND id>? ORDER BY id LIMIT ?').all(cursor,limit);
      for(const row of rows){
        const original=String(row.data),event=usageEventSchema.parse(JSON.parse(original));
        this.sql('INSERT OR IGNORE INTO correction_before VALUES(?,?,?)').run('v3-events',row.id,original);
        if(event.at!==Number(row.at))this.sql('INSERT OR IGNORE INTO correction_before VALUES(?,?,?)').run('v3-event-time',row.id,String(row.at));
        event.at=Math.min(event.at,Number(row.at));
        this.event(this.resolve(event),false,true);
      }
      const more=rows.length===limit;
      this.setMetadata('correction-v3',more?String(rows.at(-1)!.id):'done');
      return more;
    });
  }
  /** Each committed page preserves its original bytes and its next durable position. */
  correctLegacy(limit=256) {
    const raw=this.metadata('correction-v2');if(!raw)return false;
    const state=JSON.parse(raw) as {phase:string;cursor:string;processed:number};if(!['events','sources','counters','done'].includes(state.phase)||typeof state.cursor!=='string'||!Number.isSafeInteger(state.processed)||state.processed<0)throw new Error('사용량 보정 진행 기록이 손상됐습니다. 원본을 보존하세요.');if(state.phase==='done')return false;
    this.transaction(()=>{
      const table=state.phase==='events'?'events':state.phase==='sources'?'sources':'metadata',column=table==='metadata'?'key':'id';
      const where=table==='events'?' AND remote=0':table==='metadata'?" AND key LIKE 'counter:%'":'';
      const rows=this.sql(`SELECT ${column} AS id,${table==='metadata'?'value':'data'} AS data FROM ${table} WHERE ${column}>?${where} ORDER BY ${column} LIMIT ?`).all(state.cursor,limit);
      for(const row of rows){this.sql('INSERT OR IGNORE INTO correction_before VALUES(?,?,?)').run(state.phase,row.id,row.data);
        if(table==='events'){const value=usageEventSchema.parse(JSON.parse(row.data as string));this.event(this.resolve(value),false,true);}
        else this.sql(`DELETE FROM ${table} WHERE ${column}=?`).run(row.id);
        state.cursor=row.id as string;state.processed++;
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
