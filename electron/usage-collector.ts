import { constants, openSync, closeSync, readSync, fstatSync, lstatSync, readdirSync, realpathSync, type Stats } from 'node:fs';
import { createHash, hash, type Hash } from 'node:crypto';
import { join, basename, dirname, relative, sep } from 'node:path';
import * as z from 'zod';
import { UsageLedger, usageKey, ledgerDamaged, type CodexRow } from './usage-ledger';
import { parseUsage, nativeKey, skipLargeRow, skipUsage, type RecordedUsage } from './usage-parser';
import { verifyDirectory, type DirectoryIdentity } from './file-publication';
import { rolloutCopyId } from './codex-rollout';
import { safeError } from './runtime';
import type { UsageEvent, UsageProblem } from '../shared/analytics';
import type { Provider } from '../shared/types';

export type UsageSource = { id: string; name: string; provider: Provider; root: DirectoryIdentity };
const parserSchema=z.object({nativeId:z.string().max(200).optional(),parentNativeId:z.string().max(200).optional(),inheritedBefore:z.number().int().nonnegative().safe().optional(),model:z.string().max(200).optional(),cwd:z.string().max(4096).optional(),totals:z.array(z.number().int().nonnegative().safe()).min(3).max(4).optional(),checkpointAt:z.number().int().nonnegative().safe().optional(),partial:z.boolean().optional(),loss:z.boolean().optional(),gap:z.array(z.number().int().nonnegative().safe()).length(4).optional(),gapAt:z.number().int().nonnegative().safe().optional(),inheritedTotals:z.array(z.number().int().nonnegative().safe()).length(4).optional(),inheritedAt:z.number().int().nonnegative().safe().optional(),inheritedRequest:z.string().max(200).optional(),inheritedFrom:z.string().max(200).optional(),header:z.string().max(200).optional(),turnAt:z.number().int().nonnegative().safe().optional(),copied:z.boolean().optional(),recorded:z.array(z.number().int().nonnegative().safe()).length(4).optional(),base:z.array(z.number().int().nonnegative().safe()).length(4).optional(),request:z.object({id:z.string().max(200),at:z.number().int().nonnegative().safe()}).strict().optional()}).strict();
const counterSchema=z.object({totals:z.array(z.number().int().nonnegative().safe()).min(3).max(4),checkpointAt:z.number().int().nonnegative().safe(),partial:z.boolean()}).strict();
const cursorSchema=z.object({dev:z.string(),ino:z.string(),offset:z.number().int().nonnegative().safe(),skip:z.boolean(),reader:z.number().int().optional(),waitingSize:z.number().int().nonnegative().optional(),modified:z.number().nonnegative().optional(),size:z.number().int().nonnegative().optional(),audit:z.object({start:z.number().int().nonnegative(),stop:z.number().int().positive(),next:z.number().int().nonnegative().optional()}).optional(),state:parserSchema}).strict();
type Cursor=z.infer<typeof cursorSchema>;
type Coverage=z.infer<typeof counterSchema>;
// Cursors from versions up to 0.3.31 have no reader. Those versions misread some files.
// Reader 1 took all files of a Codex conversation for copies of one file.
const reader=2;
const fromStart=({dev,ino}:{dev:number|string;ino:number|string}):Cursor=>({dev:String(dev),ino:String(ino),offset:0,skip:false,reader,state:{}});
const fastResponse=Buffer.from('"speed":"fast"');
function includesFastResponse(path:string,size:number) {
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK),buffer=Buffer.allocUnsafe(Math.min(size,1024*1024));
  try{
    for(let start=0;start<size;start+=buffer.length-fastResponse.length+1){
      const count=readSync(fd,buffer,0,buffer.length,start);
      if(buffer.subarray(0,count).includes(fastResponse))return true;
      if(count<buffer.length)break;
    }
    return false;
  }finally{closeSync(fd);}
}
const coverageKey=(id:string)=>`coverage:${usageKey(id)}`;
function readCoverage(ledger:UsageLedger,id:string) {
  const raw=ledger.metadata(coverageKey(id));return raw?counterSchema.parse(JSON.parse(raw)):undefined;
}
function recoverGap(ledger:UsageLedger,cursor:Cursor,path:string){
  const state=cursor.state;
  if(!state.nativeId)return;
  if(!state.gap&&!state.inheritedRequest){if(state.loss)state.partial=true;return;}
  if(state.gap&&state.gapAt!==undefined) {
    const coverage=readCoverage(ledger,rolloutCopyId(path,state.nativeId));
    if(coverage&&coverage.checkpointAt>=state.gapAt&&state.gap.every((v,i)=>v<=(coverage.totals[i]??0))){
      delete state.gap;delete state.gapAt;
    }
  }
  const from=state.inheritedFrom??state.parentNativeId;
  if(state.inheritedRequest&&from){
    const parent=usageKey(`codex:${from}:${state.inheritedRequest}`);
    if(ledger.hasEvent(parent))delete state.inheritedRequest;
  }
  state.partial=!!(state.loss||state.gap||state.inheritedRequest);
}
type Inventory={id:string;source:string;path:string;pending:number;data?:string;checked:number;modified:number;loss:number;error:number};
// The file is still as its cursor and inventory row describe it, so there is nothing to read or save.
function isCurrent(item:Inventory,cursor:Partial<Cursor>|null,stat:Stats) {
  const state=cursor?.state;
  return !!state&&stat.isFile()&&stat.size>0&&cursor.offset===stat.size&&cursor.modified===stat.mtimeMs&&cursor.dev===String(stat.dev)&&cursor.ino===String(stat.ino)&&
    !!cursor.reader&&!cursor.audit&&cursor.waitingSize===undefined&&!state.gap&&!state.inheritedRequest&&
    !item.pending&&!item.error&&item.modified===stat.mtimeMs&&item.loss===(state.partial||state.loss?1:0);
}
function fileAttribution(ledger:UsageLedger,source:UsageSource,path:string) {
  const folder=dirname(path),parent=basename(dirname(folder));
  const subagent=source.provider==='claude'&&basename(folder)==='subagents'&&/^[a-f0-9-]{36}$/i.test(parent)?nativeKey(parent):undefined;
  let last:string|undefined,projectId='',project='';
  return (record:RecordedUsage):UsageEvent=>{
    const native=subagent??record.parentNativeId??record.nativeId,key=record.cwd??`unknown:${native}`;
    if(last!==key) {
      last=key;projectId=usageKey(`${ledger.origin}:${key}`);
      project=record.cwd?basename(record.cwd).slice(0,160):'프로젝트 미확인';
    }
    return {id:usageKey(`${source.provider}:${record.nativeId}:${record.requestId}`),origin:ledger.origin,provider:source.provider,nativeId:record.nativeId,parentNativeId:native!==record.nativeId?native:null,requestId:record.requestId,at:record.at,model:record.model,accountId:null,accountName:'계정 미확인',projectId,project,workId:null,executionId:null,input:record.input,output:record.output,cacheRead:record.cacheRead,cacheWrite:record.cacheWrite,cacheWrite5m:record.cacheWrite5m,cacheWrite1h:record.cacheWrite1h,cacheWriteUnknown:record.cacheWriteUnknown,contextTokens:record.contextTokens,attribution:'unknown' as const};
  };
}
// Shared checkpoints describe contiguous coverage only. Keep partial and loss
// flags local to each cursor even when several files describe one conversation.
// Copies of a Codex file share its checkpoint. A conversation that went back to an
// earlier request continues in another file, where its totals go on from that request.
function saveCoverage(ledger:UsageLedger,records:RecordedUsage[],state:Cursor['state'],path:string) {
  const counters=new Map<string,Coverage|undefined>(),changed=new Set<string>();
  function current(id:string){
    if(!counters.has(id))counters.set(id,readCoverage(ledger,id));
    return counters.get(id);
  }
  if(state.nativeId&&state.inheritedTotals&&state.inheritedAt!==undefined){
    const id=rolloutCopyId(path,state.nativeId),saved=current(id);
    if(!saved||saved.totals.every((v,i)=>v<=state.inheritedTotals![i])&&saved.checkpointAt<state.inheritedAt){
      counters.set(id,{totals:state.inheritedTotals,checkpointAt:state.inheritedAt,partial:false});changed.add(id);
    }
  }
  for(const {nativeId,checkpoint} of records){
    if(!checkpoint)continue;
    const id=rolloutCopyId(path,nativeId),previous=current(id);
    if(checkpoint.previous.every((v,i)=>v===(previous?.totals[i]??0))){
      counters.set(id,{totals:checkpoint.totals,checkpointAt:Math.max(previous?.checkpointAt??0,checkpoint.at),partial:false});
      changed.add(id);
    }
  }
  for(const id of changed)ledger.setMetadata(coverageKey(id),JSON.stringify(counters.get(id)));
}
const moved=()=>new Error('확인하는 동안 위치가 바뀌었거나 일반 파일·폴더가 아닙니다.');
const digest=(bytes:Buffer)=>hash('sha256',bytes);
const block=64*1024;
type Proof={start:number;stop:number;digest:string};
/** With `restart` the rounds until `unseen` is false look into every folder and at every known file, whatever earlier rounds have seen. */
export function collectUsage(target:string|UsageLedger,sources:UsageSource[],budget=8*1024*1024,sourceIncomplete=false,workBackfillPending=false,restart=false) {
  const ledger=typeof target==='string'?new UsageLedger(target):target;let bytes=0,processed=0,failed=sourceIncomplete;
  const unread=new Map<string,string>(),fail=(path:string,error:unknown)=>{
    // A broken ledger is not the fault of the file being read, and no other file can be saved either.
    if(ledgerDamaged(error))throw error;
    failed=true;unread.set(path,safeError(error).slice(0,400));};
  const statements=new Map<string,ReturnType<typeof ledger.db.prepare>>(),sql=(query:string)=>{let value=statements.get(query);if(!value){value=ledger.db.prepare(query);statements.set(query,value);}return value;};
  try {
    // Retain a small working set between pages and let a dense write keep its
    // dirty indexes until commit, bounded by a separate spill threshold.
    const pageSize=Number(sql('PRAGMA page_size').get()!.page_size);
    const cacheKiB=pageSize>=8192?2048:3072;
    const dirtyPages=Math.ceil(Math.max(cacheKiB,2560)*1024/pageSize);
    const checkpointPages=Math.ceil(24*1024*1024/pageSize);
    ledger.db.exec(`PRAGMA cache_size=-${cacheKiB}; PRAGMA cache_spill=${dirtyPages}; PRAGMA wal_autocheckpoint=${checkpointPages}`);
    // Any change to which files have loss drops the list saved by the previous collection.
    ledger.db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS loss_changed AFTER UPDATE OF loss,error ON scan_files WHEN new.loss<>old.loss OR new.error<>old.error
        BEGIN DELETE FROM metadata WHERE key='files-with-loss'; END;
      CREATE TEMP TRIGGER IF NOT EXISTS loss_removed AFTER DELETE ON scan_files WHEN old.loss>0 OR old.error>0
        BEGIN DELETE FROM metadata WHERE key='files-with-loss'; END;`);
    ledger.recoverEndings();
    ledger.correctLegacy();
    const migration=ledger.metadata('correction-v2');if(migration&&JSON.parse(migration).phase!=='done'){
      ledger.transaction(()=>{ledger.setMetadata('partial','true');ledger.setMetadata('collection-pending','true');});return {collectedAt:Date.now(),partial:true,pending:true,loss:false,processed,bytes,remaining:0,unseen:false,problems:[]};
    }
    const correcting=ledger.correctUnverified()||ledger.normalizeConversations()||ledger.correctClaude();
    const decoder=new TextDecoder('utf-8',{fatal:true});
    const valid=new Map<string,UsageSource>();
    for(const source of sources){try{verifyDirectory(source.root);valid.set(source.id,source);}catch(error){fail(source.root.path,error);}}
    const conversationFiles=(native:string)=>sql(`SELECT f.id,s.data FROM scan_files f INDEXED BY scan_native_hint LEFT JOIN sources s ON s.id=f.id
      WHERE lower(substr(f.path,-42,36))=?`).all(native).map(row=>({id:String(row.id),cursor:row.data?cursorSchema.safeParse(JSON.parse(String(row.data))).data:undefined}));
    // No file reached the shared checkpoint, so it also counted a file that is not among them.
    const pastFiles=(native:string)=>{
      const totals=readCoverage(ledger,native)?.totals;
      return !!totals&&!conversationFiles(native).some(({cursor})=>cursor?.state.totals?.every((v,i)=>v===(totals[i]??0)));
    };
    // The shared checkpoint would leave out requests that the previous reading missed.
    const readAgain=(native:string)=>{
      const files=conversationFiles(native);
      if(files.length)sql('DELETE FROM metadata WHERE key=?').run(coverageKey(native));
      for(const {id,cursor} of files){
        if(cursor)ledger.saveSource(id,fromStart(cursor));
        sql('UPDATE scan_files SET pending=1 WHERE id=?').run(id);
      }
    };
    // Reader 1 left out requests of conversations that went back to an earlier request. Only its stored paths and
    // checkpoints show which ones, and the inventory below drops the paths of files that moved or are gone.
    if(ledger.metadata('reader')!==String(reader)&&sql("SELECT 1 FROM sources WHERE json_extract(data,'$.reader')=1 LIMIT 1").get())ledger.transaction(()=>{
      const misread=new Set<string>();
      const rows=sql(`SELECT f.path,json_extract(s.data,'$.state.nativeId') AS native FROM sources s JOIN scan_files f ON f.id=s.id
        WHERE json_extract(s.data,'$.reader')=1 AND (substr(f.path,-43,1)='_' OR json_extract(s.data,'$.state.totals') IS NOT NULL)`).all() as Array<{path:string;native:string|null}>;
      for(const {path,native} of rows){
        if(!native)continue;
        const copy=rolloutCopyId(path,native);
        if(copy!==native)misread.add(native).add(copy);
        else if(pastFiles(native))misread.add(native);
      }
      sql(`UPDATE sources SET data=json_set(data,'$.reader',${reader}) WHERE json_extract(data,'$.reader')=1`).run();
      for(const native of misread)readAgain(native);
    });
    let directoryBudget=256,entryBudget=4096;
    // A folder is where its path says when no folder between it and the verified root is a link.
    // Sibling folders share the answer for their parents within one discovery.
    const folders=new Map<string,boolean>();
    const inPlace=(root:string,directory:string):boolean=>{
      if(directory===root)return true;
      let value=folders.get(directory);
      if(value===undefined)folders.set(directory,value=lstatSync(directory).isDirectory()&&inPlace(root,dirname(directory)));
      return value;
    };
    const ordered=[...valid.values()],sourceIndex=(Number(ledger.metadata('discovery-source-index'))||0)%Math.max(1,ordered.length);
    // Discovery and inventory progress take effect together with the collection
    // status. A crash can repeat bounded inspections but cannot skip unseen data.
    const progress=new Map<string,string>(),completed:Array<()=>void>=[];
    const generations=new Map(sql("SELECT key,value FROM metadata WHERE key IN (SELECT 'discovery:'||value FROM json_each(?))")
      .all(JSON.stringify(ordered.map(source=>source.id))).map(row=>[row.key,Number(row.value)]));
    // What a request still has to see. It outlives its round, and a timed round goes on with it.
    const savedRequest=ledger.metadata('collection-request');
    const request:{files:boolean;folders:string[]}=restart?{files:true,folders:ordered.map(source=>source.id)}:savedRequest?JSON.parse(savedRequest):{files:false,folders:[]};
    const wanted=new Set(request.folders.filter(id=>valid.has(id)));
    // Folders that the unfinished pass has already seen are due again.
    if(restart)ledger.transaction(()=>{for(const id of wanted){const generation=generations.get(`discovery:${id}`)||0;sql('UPDATE scan_directories SET generation=? WHERE source=? AND generation>?').run(generation,id,generation);}});
    const rotated=[...ordered.slice(sourceIndex),...ordered.slice(0,sourceIndex)];
    let nextSource=sourceIndex;
    for(const source of wanted.size?[...rotated.filter(({id})=>wanted.has(id)),...rotated.filter(({id})=>!wanted.has(id))]:rotated) {
      if(!directoryBudget||!entryBudget)break;
      nextSource=(nextSource+1)%ordered.length;
      const generationKey=`discovery:${source.id}`,generation=generations.get(generationKey)||0;
      const roots=source.provider==='claude'?['projects']:['sessions','archived_sessions'];
      let register=!generation&&!sql('SELECT 1 FROM scan_directories WHERE source=? LIMIT 1').get(source.id);
      while(directoryBudget>0&&entryBudget>0){
        const updates:Array<(next:number)=>void>=[],unchanged:string[]=[],limit=directoryBudget;
        const tasks=register?roots.slice(0,limit).map(path=>({path,position:0,signature:''})):
          sql('SELECT path,position,signature FROM scan_directories WHERE source=? AND generation<=? ORDER BY generation,path LIMIT ?')
            .all(source.id,generation,limit) as Array<{path:string;position:number;signature:string}>;
        let complete=register?roots.length<=limit:tasks.length<limit;
        const known=!register&&generation>0&&tasks.length>0;
        if(register){
          updates.push(()=>{for(const path of roots)sql('INSERT OR IGNORE INTO scan_directories(source,path,generation) VALUES(?,?,?)').run(source.id,path,generation);});
          register=false;
        }
        for(const task of tasks){
          if(entryBudget===0){complete=false;break;}
          directoryBudget--;const directory=join(source.root.path,task.path);
          try {
            const stat=lstatSync(directory);if(!stat.isDirectory()||!inPlace(source.root.path,dirname(directory)))throw moved();
            const signature=`${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}`;
            if(task.position===0&&task.signature===signature){unchanged.push(task.path);continue;}
            const entries=readdirSync(directory).sort();
            const prior=task.position>0&&task.signature.startsWith('[')?JSON.parse(task.signature) as [string,string,string,boolean]:null;
            let revisit=prior?.[3]??false;
            const prefix=(position:number)=>usageKey(entries.slice(0,position).join('\0'));
            if(prior&&prior[0]!==signature){
              const resume=entries.findIndex(name=>name>prior[1]);
              task.position=resume<0?entries.length:resume;
              revisit ||= prefix(task.position)!==prior[2];
            }else if(!prior)task.position=0;
            const page=entries.slice(task.position,task.position+entryBudget);entryBudget-=page.length;
            const directories:string[]=[],files:Array<{path:string;modified:number;cursor:Cursor|null}>=[];
            for(const name of page){
              const path=join(directory,name),rel=relative(source.root.path,path);
              try{
                const item=lstatSync(path);
                if(item.isDirectory())directories.push(rel);
                else if(item.isFile()&&name.toLowerCase().endsWith('.jsonl')){
                  const cursor=item.nlink===1&&item.size===0?{...fromStart(item),modified:item.mtimeMs}:null;
                  files.push({path:rel,modified:item.mtimeMs,cursor});
                }
              }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')fail(path,error);}
            }
            if(directories.length||task.position+page.length<entries.length)complete=false;
            const current=lstatSync(directory);
            if(!current.isDirectory()||current.dev!==stat.dev||current.ino!==stat.ino||realpathSync(directory)!==directory)throw moved();
            verifyDirectory(source.root);
            revisit ||= current.mtimeMs!==stat.mtimeMs||current.ctimeMs!==stat.ctimeMs;
            updates.push(next=>{
              for(const path of directories)sql('INSERT OR IGNORE INTO scan_directories(source,path,generation) VALUES(?,?,?)').run(source.id,path,generation);
              for(const file of files){
                const id=usageKey(`${source.id}:${file.path}`);
                const inserted=sql('INSERT OR IGNORE INTO scan_files(id,source,path,modified,pending) VALUES(?,?,?,?,?)').run(id,source.id,file.path,file.modified,file.cursor?0:1);
                if(inserted.changes&&file.cursor)ledger.saveSource(id,file.cursor);
              }
              const position=task.position+page.length,done=position>=entries.length;
              sql('UPDATE scan_directories SET position=?,generation=?,signature=?,error=0 WHERE source=? AND path=?').run(done?0:position,done?next:generation,done?(revisit?'revisit':signature):JSON.stringify([signature,page.at(-1),prefix(position),revisit]),source.id,task.path);
            });
          }catch(error){
            const missing=(error as NodeJS.ErrnoException).code==='ENOENT';
            if(!missing)fail(directory,error);
            if(missing&&task.signature==='absent'&&!task.path.includes(sep)){unchanged.push(task.path);continue;}
            updates.push(next=>{
              if(missing){
                sql('DELETE FROM scan_files WHERE source=? AND path>=? AND path<?').run(source.id,task.path+sep,task.path+'0');
                if(task.path.includes(sep)){
                  sql('DELETE FROM scan_directories WHERE source=? AND path=?').run(source.id,task.path);return;
                }
              }
              sql("UPDATE scan_directories SET position=0,generation=?,signature=?,error=? WHERE source=? AND path=?").run(next,missing?'absent':'',missing?0:1,source.id,task.path);
            });
          }
        }
        if(updates.length)verifyDirectory(source.root);
        // If the whole profile fits in this page, its generation stays and only
        // changed folders are saved. Earlier partial pages must still advance.
        const keep=complete&&known&&!sql('SELECT 1 FROM scan_directories WHERE source=? AND generation>? LIMIT 1').get(source.id,generation);
        const next=keep?generation:generation+1;
        if(!keep&&unchanged.length)updates.push(()=>{for(const path of unchanged)sql('UPDATE scan_directories SET generation=? WHERE source=? AND path=?').run(next,source.id,path);});
        const save=()=>{for(const update of updates)update(next);};
        // Only nested or paged discoveries need to be visible to the next
        // scan query. Completed profiles can share one durable write.
        if(complete){
          wanted.delete(source.id);
          if(updates.length)completed.push(save);
          if(!keep)progress.set(generationKey,String(next));
          if(!generation)progress.set(`discovered:${source.id}`,'true');
          break;
        }
        ledger.transaction(save);
      }
    }
    if(completed.length)ledger.transaction(()=>{for(const update of completed)update();});
    if(nextSource===sourceIndex&&ordered.length>1&&(!directoryBudget||!entryBudget))nextSource=(sourceIndex+1)%ordered.length;
    if(nextSource!==sourceIndex)progress.set('discovery-source-index',String(nextSource));
    // Versions up to 0.3.31 read a fork with copied rows as its source, also when that file is gone now.
    // The shared checkpoint then went past the source, or the source has the copies.
    const mixedWithFork=(native:string,{state}:Cursor)=>pastFiles(native)||ledger.hasCopiedTimes(native,state.parentNativeId);
    // A fork without requests of its own can repeat a request of any earlier source.
    const sourcesOf=(native:string)=>{
      const found=new Set([native]);
      for(const id of found)for(const {cursor} of conversationFiles(id))if(cursor?.state.inheritedFrom)found.add(cursor.state.inheritedFrom);
      return [...found];
    };
    // Forks with a stored copy whose source was not read yet. They are read once more at the end.
    const forkCopies=new Map(JSON.parse(ledger.metadata('fork-copies')??'[]') as Array<[string,boolean]>);
    const saveForkCopies=()=>ledger.setMetadata('fork-copies',JSON.stringify([...forkCopies]));
    const ids=[...valid.keys()],placeholders=ids.map(()=>'?').join(',');
    request.files&&=ids.length>0;
    if(ids.length){
      // Stat only a rotating bounded inventory page; persistent pending rows own unread work.
      // The plus sign keeps the page in ID order. The source index would read and sort every file.
      const saved=ledger.metadata('inventory-cursor')??'',previous=restart?'':saved;
      const rows=sql(`SELECT f.*,s.data FROM scan_files f LEFT JOIN sources s ON s.id=f.id
        WHERE +f.source IN (${placeholders}) AND f.id>? ORDER BY f.id LIMIT 257`).all(...ids,previous) as Inventory[];
      const more=rows.length>256;if(more)rows.pop();
      request.files&&=more;
      if(saved||more)progress.set('inventory-cursor',more?rows.at(-1)!.id:'');
      // Include active conversations at EOF even when the inventory cursor is
      // visiting other files. The native ID expression is indexed regardless of case.
      const loadActive=()=>sql(`SELECT f.*,s.data FROM executions e CROSS JOIN scan_files f INDEXED BY scan_native_hint
        ON lower(substr(f.path,-42,36))=lower(e.native) LEFT JOIN sources s ON s.id=f.id
        WHERE e.ended IS NULL AND e.verified=1 AND f.source IN (${placeholders})
        GROUP BY f.id ORDER BY f.id<=?,f.id LIMIT 16`).all(...ids,ledger.metadata('active-cursor')??'') as Inventory[];
      const complete=!previous&&!more;
      let active=complete?[]:loadActive();
      const inspect=complete?rows:new Map([...rows,...active].map(item=>[item.id,item]));
      const refresh:Array<()=>void>=[],misread=new Set<string>();
      let changed:Inventory|undefined,reviewBudget=64*1024*1024;
      for(const item of inspect.values()){const source=valid.get(item.source)!;try{
        const path=join(source.root.path,item.path),stat=lstatSync(path),stored=item.data?JSON.parse(item.data):null;
        if(isCurrent(item,stored,stat))continue;
        const saved=stored?cursorSchema.safeParse(stored):null;
        let cursor=saved?.success?saved.data:null;
        if(cursor&&!cursor.reader&&stat.isFile()){
          if(realpathSync(dirname(path))!==dirname(path))throw moved();
          const {offset,state}=cursor,native=nativeKey(item.path.slice(-42,-6));let reviewed=true;
          if(source.provider==='codex'){
            if(state.nativeId&&rolloutCopyId(item.path,state.nativeId)!==state.nativeId)misread.add(state.nativeId);
            if(state.partial||state.loss||state.inheritedBefore!==undefined||state.nativeId&&state.nativeId!==native||mixedWithFork(native,cursor))misread.add(native);
          }else if(state.partial||state.loss)cursor=fromStart(cursor);
          else if(reviewBudget>0){reviewBudget-=offset;if(includesFastResponse(path,offset))cursor=fromStart(cursor);}
          else reviewed=false;
          if(reviewed){const marked=cursor={...cursor,reader};refresh.push(()=>ledger.saveSource(item.id,marked));}
        }
        const waiting=!cursor?.audit&&cursor?.waitingSize===stat.size&&cursor.modified===stat.mtimeMs&&cursor.dev===String(stat.dev)&&cursor.ino===String(stat.ino);
        const pending=!cursor||cursor.audit||!stat.isFile()||cursor.dev!==String(stat.dev)||cursor.ino!==String(stat.ino)||cursor.offset!==stat.size||cursor.modified!==undefined&&cursor.modified!==stat.mtimeMs;
        if(stat.isFile()&&stat.nlink===1&&stat.size===0&&realpathSync(dirname(path))===dirname(path)){
          const clear=pending||cursor?.skip||cursor&&Object.keys(cursor.state).length;
          if(clear||item.pending||item.modified!==stat.mtimeMs||item.loss||item.error)refresh.push(()=>{
            if(clear){
              ledger.saveSource(item.id,{...fromStart(stat),modified:stat.mtimeMs});
              sql('DELETE FROM scan_proofs WHERE id=?').run(item.id);
            }
            sql('UPDATE scan_files SET pending=0,modified=?,loss=0,error=0 WHERE id=?').run(stat.mtimeMs,item.id);
          });
        }else{
          const next=waiting?2:pending?1:0,loss=()=>cursor?.state.partial||cursor?.state.loss?1:0;
          const recovery=cursor?.state.gap||cursor?.state.inheritedRequest;
          if(complete&&!recovery&&next===1&&!item.pending)changed={...item,modified:stat.mtimeMs};
          if(recovery||next!==item.pending||stat.mtimeMs!==item.modified||loss()!==item.loss||item.error)refresh.push(()=>{
            if(recovery&&cursor){
              recoverGap(ledger,cursor,item.path);
              if(JSON.stringify(cursor)!==item.data)ledger.saveSource(item.id,cursor);
            }
            if(next!==item.pending||stat.mtimeMs!==item.modified||loss()!==item.loss||item.error)
              sql('UPDATE scan_files SET pending=?,modified=?,loss=?,error=0 WHERE id=?').run(next,stat.mtimeMs,loss(),item.id);
          });
        }
      }catch(error){
        const missing=(error as NodeJS.ErrnoException).code==='ENOENT';
        if(!missing)fail(join(source.root.path,item.path),error);
        refresh.push(()=>{sql(missing?'DELETE FROM scan_files WHERE id=?':'UPDATE scan_files SET error=1 WHERE id=?').run(item.id);});
      }}
      for(const native of misread)refresh.push(()=>readAgain(native));
      // With a complete inventory and no backlog, a sole change is always first.
      // Save its new timestamp and actual pending state with the cursor instead of
      // enqueueing then dequeuing it. An interruption leaves the old cursor visible
      // on the next complete scan. Rotating inventories keep their durable queue.
      let priority:Inventory[],history:Inventory[]=[];
      const soleChange=refresh.length===1&&changed&&budget>0;
      if(complete&&(!refresh.length||soleChange)&&!rows.some(item=>item.pending===1)){
        priority=changed?[changed]:[];
      }else{
        if(complete)active=loadActive();
        if(active.length===16)progress.set('active-cursor',active.at(-1)!.id);
        if(refresh.length)ledger.transaction(()=>{for(const update of refresh)update();});
        history=sql(`SELECT * FROM scan_files WHERE source IN (${placeholders}) AND pending=1 ORDER BY checked,id LIMIT 128`).all(...ids) as Inventory[];
        const recent=sql(`SELECT * FROM scan_files WHERE source IN (${placeholders}) AND pending=1 ORDER BY modified DESC,id LIMIT 16`).all(...ids) as Inventory[];
        const running=sql('SELECT * FROM scan_files WHERE id IN (SELECT value FROM json_each(?)) AND pending=1 ORDER BY checked,id')
          .all(JSON.stringify(active.map(item=>item.id))) as Inventory[];
        priority=[...running,...recent.sort((a,b)=>a.checked-b.checked)];
      }
      const ambiguous=new Map<Inventory,Cursor>();
      let auditBuffer:Buffer|undefined;
      const visited=new Set<string>(),half=Math.max(1,Math.floor(budget/2));
      for(const [index,item] of [...priority,...history].entries()){
        if(bytes>=budget||processed>=128)break;
        if(visited.has(item.id))continue;
        const allowance=Math.min(2*1024*1024,(index<priority.length?half:budget)-bytes);
        if(allowance<=0)continue;
        visited.add(item.id);
        const source=valid.get(item.source)!,path=join(source.root.path,item.path);let fd:number|undefined;processed++;
        try {
          const parent=realpathSync(dirname(path));if(parent!==dirname(path)||!parent.startsWith(source.root.path+sep))throw moved();
          fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);const identity=fstatSync(fd);if(!identity.isFile())throw moved();if(identity.nlink!==1)throw new Error('하드 링크가 여러 개인 파일은 원본을 확인할 수 없습니다.');
          let raw=ledger.source<unknown>(item.id);
          if(!raw){
            const prior=sql(`SELECT DISTINCT s.data FROM scan_files f JOIN sources s ON s.id=f.id WHERE f.path=? AND f.source<>?
              AND json_extract(s.data,'$.dev')=? AND json_extract(s.data,'$.ino')=? AND json_extract(s.data,'$.modified')=? LIMIT 2`)
              .all(item.path,item.source,String(identity.dev),String(identity.ino),identity.mtimeMs);
            if(prior.length===1)raw=JSON.parse(String(prior[0].data));
          }
          const saved=raw?cursorSchema.safeParse(raw):null;
          let cursor:Cursor=saved?.success?saved.data:fromStart(identity);
          if(cursor.dev!==String(identity.dev)||cursor.ino!==String(identity.ino)||cursor.offset>identity.size||cursor.offset===identity.size&&cursor.modified!==undefined&&cursor.modified!==identity.mtimeMs)cursor=fromStart(identity);
          if(cursor.state.nativeId)cursor.state.nativeId=nativeKey(cursor.state.nativeId);
          if(cursor.state.parentNativeId)cursor.state.parentNativeId=nativeKey(cursor.state.parentNativeId);
          // Growth on the same inode is not proof of append. Verify the join
          // immediately and rotate through older blocks within the byte budget.
          let remaining=allowance;
          const modified=cursor.modified!==identity.mtimeMs||cursor.size!==undefined&&cursor.size!==identity.size;
          if(cursor.offset&&modified){
            if(cursor.audit)cursor.audit.next=cursor.offset;
            else cursor.audit={start:0,stop:cursor.offset};
          }
          let tail:{start:number;hash:Hash}|undefined;
          const verify=(proof:Proof)=>{
            const size=proof.stop-proof.start;
            if(size<1||size>block||size>remaining)return false;
            if(!auditBuffer||auditBuffer.length<size)auditBuffer=Buffer.allocUnsafe(Math.min(block,Math.max(size,identity.size)));
            const count=readSync(fd!,auditBuffer,0,size,proof.start);
            bytes+=count;remaining-=count;
            if(count!==size)return false;
            const data=auditBuffer.subarray(0,size);
            if(proof.stop!==cursor.offset||size===block||cursor.offset===identity.size)return digest(data)===proof.digest;
            // Verify a copy so an append can extend the partial block's hash
            // even after earlier blocks have overwritten the audit buffer.
            const state=createHash('sha256').update(data);
            if(state.copy().digest('hex')!==proof.digest)return false;
            tail={start:proof.start,hash:state};
            return true;
          };
          if(cursor.audit) {
            const last=sql('SELECT start,stop,digest FROM scan_proofs WHERE id=? ORDER BY start DESC LIMIT 1').get(item.id) as Proof|undefined;
            if(last&&last.stop-last.start>allowance&&allowance<half)continue;
            let valid=!!last&&last.stop===cursor.offset&&verify(last);
            const audit=cursor.audit;
            if(valid){
              const proofs=sql('SELECT start,stop,digest FROM scan_proofs WHERE id=? AND start>=? AND start<? ORDER BY start LIMIT 128')
                .all(item.id,audit.start,audit.stop) as Proof[];
              if(!proofs.length)valid=false;
              const reserve=Math.min(identity.size-cursor.offset,1024*1024+1,allowance/2+1);
              for(const proof of proofs){
                if(proof.start!==audit.start){valid=false;break;}
                if(proof.start!==last!.start){
                  if(remaining-proof.stop+proof.start<reserve)break;
                  if(!verify(proof)){valid=false;break;}
                }
                audit.start=proof.stop;
              }
            }
            if(!valid) {
              tail=undefined;
              cursor=fromStart(identity);
            }else if(audit.start>=audit.stop)cursor.audit=audit.next?{start:0,stop:audit.next}:undefined;
          }
          const initial=cursor.offset,stop=Math.min(identity.size,initial+remaining);
          let base=initial,read=0,storage=Buffer.allocUnsafe(Math.min(256*1024,stop-initial));
          const records:RecordedUsage[]=[],coverage=new Map<string,Coverage|undefined>();
          const events:UsageEvent[]=[],enrichOnly=new Set<string>();
          const copies:RecordedUsage[]=[],own:CodexRow[]=[];
          const attributed=fileAttribution(ledger,source,path);
          let rollout:string|undefined;
          let begin=0,committed=initial;
          const flush=(final:boolean)=>{
            const after=fstatSync(fd!),current=lstatSync(path);
            if(after.dev!==identity.dev||after.ino!==identity.ino||after.size<identity.size||current.dev!==identity.dev||current.ino!==identity.ino||!current.isFile()||realpathSync(dirname(path))!==parent)throw moved();
            verifyDirectory(source.root);cursor.modified=identity.mtimeMs;cursor.size=identity.size;
            const proofs:Proof[]=[];
            if(cursor.offset>committed){
              const data=storage.subarray(committed-base,cursor.offset-base);
              let offset=0;
              if(tail){
                offset=Math.min(data.length,block-(committed-tail.start));
                proofs.push({start:tail.start,stop:committed+offset,digest:tail.hash.update(data.subarray(0,offset)).digest('hex')});
              }
              for(;offset<data.length;offset+=block){
                const chunk=data.subarray(offset,offset+block);
                proofs.push({start:committed+offset,stop:committed+offset+chunk.length,digest:digest(chunk)});
              }
            }
            if(final&&cursor.offset<after.size&&base+read===after.size)cursor.waitingSize=after.size;
            else delete cursor.waitingSize;
            ledger.transaction(()=>{
              if(!committed)sql('DELETE FROM scan_proofs WHERE id=?').run(item.id);
              for(const proof of proofs)sql('INSERT OR REPLACE INTO scan_proofs VALUES(?,?,?,?)').run(item.id,proof.start,proof.stop,proof.digest);
              if(source.provider==='claude')ledger.localEvents(ledger.recognizeCopies(events));
              else {
                const sources=copies.length&&cursor.state.inheritedFrom?sourcesOf(cursor.state.inheritedFrom):[];
                const {existing,affected,unproven}=ledger.correctCopies(own,copies.map(record=>({event:attributed(record),header:record.header})),sources,enrichOnly);
                if(unproven)forkCopies.set(cursor.state.nativeId!,forkCopies.get(cursor.state.nativeId!)??false);
                ledger.localEvents(events,existing,enrichOnly);
                saveCoverage(ledger,records,cursor.state,path);
                for(const native of affected)readAgain(native);
                if(unproven)saveForkCopies();
              }
              recoverGap(ledger,cursor,path);
              if(cursor.state.inheritedRequest)ambiguous.set(item,cursor);
              if(!final&&committed===initial)ledger.setMetadata('collection-pending','true');
              ledger.saveSource(item.id,cursor);
              const pending=cursor.audit?1:cursor.waitingSize!==undefined?2:cursor.offset<after.size?1:0;
              const loss=cursor.state.partial?1:0;
              if(!pending&&!item.pending&&committed===initial)
                sql('UPDATE scan_files SET checked=?,modified=?,loss=?,error=0 WHERE id=?').run(Date.now(),identity.mtimeMs,loss,item.id);
              else sql('UPDATE scan_files SET checked=?,pending=?,modified=?,loss=?,error=0 WHERE id=?').run(Date.now(),pending,identity.mtimeMs,loss,item.id);
            });
            events.length=0;records.length=0;own.length=0;copies.length=0;enrichOnly.clear();tail=undefined;committed=cursor.offset;
          };
          for(;;){
            const length=Math.min(storage.length-read,stop-base-read);
            const count=length?readSync(fd,storage,read,length,base+read):0;
            bytes+=count;read+=count;
            const buffer=storage.subarray(0,read),more=count===length&&base+read<stop;
            for(let end=buffer.indexOf(10,begin);end>=0&&end<read;end=buffer.indexOf(10,begin)){
              if(!cursor.skip){
                if(end-begin>1024*1024)skipLargeRow(source.provider,cursor.state,buffer.toString('latin1',begin,begin+4096));
                else {
                  if(source.provider==='codex'&&cursor.state.nativeId)rollout??=rolloutCopyId(path,cursor.state.nativeId);
                  if(rollout&&!cursor.state.totals&&!coverage.has(rollout))coverage.set(rollout,readCoverage(ledger,rollout));
                  let record:RecordedUsage|null=null;
                  try{
                    record=parseUsage(source.provider,JSON.parse(decoder.decode(buffer.subarray(begin,end))),cursor.state,rollout?coverage.get(rollout):undefined,copies,rollout);
                  }catch{skipUsage(source.provider,cursor.state);}
                  if(record){
                    const event=attributed(record);events.push(event);
                    if(source.provider==='codex'){
                      own.push({event,header:record.header});
                      const saved=coverage.get(rollout!);
                      // Covered requests can clarify an exact charge but must never manufacture a new one from a retimestamped copy.
                      // A copy keeps its turns, so a turn started after the checkpoint is new: the file went back to an older version.
                      const covered=saved&&!(record.turnAt!==undefined&&record.turnAt>saved.checkpointAt)&&record.checkpoint?.totals.every((v,i)=>v<=(saved.totals[i]??0));
                      if(record.enrichOnly||covered)enrichOnly.add(event.id);
                      if(record.checkpoint)records.push(record);
                    }
                  }
                }
              }
              cursor.skip=false;begin=end+1;cursor.offset=base+begin;
              if(events.length>=1024&&(begin<read||more))flush(false);
            }
            if(!more)break;
            // Keep the unread suffix and any rows awaiting the next durable
            // checkpoint. Sparse files still get their entire byte allowance.
            if(committed>base){
              const done=committed-base;
              storage.copyWithin(0,done,read);
              base=committed;begin-=done;read-=done;
            }else{
              storage=Buffer.allocUnsafe(stop-base);
              buffer.copy(storage);
            }
          }
          if(read-begin>1024*1024||cursor.skip){
            if(!cursor.skip)skipLargeRow(source.provider,cursor.state,storage.toString('latin1',begin,begin+4096));
            cursor.offset=base+read;cursor.skip=true;
          }
          flush(true);
        }catch(error){
          if((error as NodeJS.ErrnoException).code==='ENOENT')ledger.transaction(()=>{sql('DELETE FROM scan_files WHERE id=?').run(item.id);});
          else{
            fail(path,error);
            ledger.transaction(()=>{sql('UPDATE scan_files SET error=1,checked=?,pending=1,modified=? WHERE id=?').run(Date.now(),item.modified,item.id);});
          }
        }finally{if(fd!==undefined)closeSync(fd);}
      }
      if(ambiguous.size)ledger.transaction(()=>{
        for(const [{id,path},cursor] of ambiguous) {
          recoverGap(ledger,cursor,path);
          if(!cursor.state.inheritedRequest){
            ledger.saveSource(id,cursor);
            sql('UPDATE scan_files SET loss=? WHERE id=?').run(cursor.state.partial?1:0,id);
          }
        }
      });
    }
    for(const source of valid.values())verifyDirectory(source.root);
    // A launcher may have encountered this collection's own write lock.
    const lateStarts=ledger.recoverStarts();
    if(ledger.startsFailure)fail(join(dirname(ledger.file),'usage-starts.json'),ledger.startsFailure);
    if(ledger.hasDeferredEndings())ledger.recoverEndings();
    ledger.reconcile();
    let pending=false,waiting=false,discovery=false,lostFolder=false,remaining=0;
    if(ids.length){
      const hasFiles=(state:number)=>!!sql(`SELECT 1 FROM scan_files INDEXED BY scan_pending WHERE pending=? AND source IN (${placeholders}) LIMIT 1`).get(state,...ids);
      pending=hasFiles(1);waiting=hasFiles(2);
      // A file that failed to open waits for its cause, not for its turn.
      if(pending)remaining=Number(sql(`SELECT count(*) AS n FROM scan_files INDEXED BY scan_pending WHERE pending=1 AND error=0 AND source IN (${placeholders})`).get(...ids)!.n);
      lostFolder=!!sql(`SELECT 1 FROM scan_directories WHERE error>0 AND source IN (${placeholders}) LIMIT 1`).get(...ids);
      const prior=ids.filter(id=>!progress.has(`discovered:${id}`));
      discovery=prior.length>0&&sql("SELECT count(*) AS n FROM metadata WHERE value='true' AND key IN (SELECT 'discovered:'||value FROM json_each(?))")
        .get(JSON.stringify(prior))!.n!==prior.length||
        !!sql(`SELECT 1 FROM scan_directories WHERE (position>0 OR signature='revisit') AND source IN (${placeholders}) LIMIT 1`).get(...ids);
    }
    const unseen=request.files||wanted.size>0;
    if(unseen||savedRequest)progress.set('collection-request',unseen?JSON.stringify({files:request.files,folders:[...wanted]}):'');
    return ledger.transaction(()=>{
      for(const [key,value] of progress)ledger.setMetadata(key,value);
      // No index finds these files. A version up to 0.3.38 leaves the list as it is, but its collection moves the time.
      const known=JSON.parse(ledger.metadata('files-with-loss')??'null') as {at:string|null;sources:string[];files:Array<{source:string;path:string;loss:number}>}|null;
      const lost=known&&known.at===ledger.metadata('collected-at')&&known.sources.join()===ids.join()?known.files:
        sql(`SELECT source,path,loss FROM scan_files WHERE (loss>0 OR error>0) AND +source IN (${placeholders}) LIMIT 10`).all(...ids) as Array<{source:string;path:string;loss:number}>;
      const loss=lostFolder||lost.length>0;
      const problems:UsageProblem[]=[...unread].slice(0,5).map(([path,reason])=>({path,reason}));
      for(const row of lost){
        const path=join(valid.get(row.source)!.root.path,row.path);
        if(problems.length<5&&!unread.has(path))problems.push({path,reason:row.loss?'읽지 못한 줄이나 빠진 구간이 있어 일부 사용량을 합계에서 뺐습니다.':'파일을 확인하지 못했습니다.'});
      }
      let outstanding=workBackfillPending||pending||discovery||correcting||lateStarts.length>0||ledger.hasPendingReconciliation();
      const forks=[...forkCopies].filter(([,again])=>!again);
      if(!outstanding&&ids.length&&(forks.length||ledger.metadata('reader')!==String(reader))){
        outstanding=!!sql(`SELECT 1 FROM scan_files f JOIN sources s ON s.id=f.id WHERE f.source IN (${placeholders}) AND f.error=0 AND json_extract(s.data,'$.reader') IS NULL LIMIT 1`).get(...ids);
        if(!outstanding){
          for(const [native] of forks){forkCopies.set(native,true);readAgain(native);}
          if(forks.length)saveForkCopies();
          ledger.setMetadata('reader',String(reader));outstanding=forks.length>0;
        }
      }
      const collectedAt=Date.now(),partial=failed||outstanding||waiting||loss;
      ledger.setMetadata('collected-at',String(collectedAt));ledger.setMetadata('partial',String(partial));
      ledger.setMetadata('collection-pending',String(outstanding));ledger.setMetadata('collection-loss',String(failed||loss));
      ledger.setMetadata('files-with-loss',JSON.stringify({at:String(collectedAt),sources:ids,files:lost}));
      return {collectedAt,partial,pending:outstanding,loss:failed||loss,processed,bytes,remaining,unseen,problems};
    });
  }finally{if(typeof target==='string')ledger.close();}
}
