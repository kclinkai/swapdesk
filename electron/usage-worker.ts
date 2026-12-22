import { parentPort, workerData } from 'node:worker_threads';
import * as z from 'zod';
import { UsageLedger, ledgerBusy } from './usage-ledger';
import { collectUsage } from './usage-collector';
import { liveProcessBirths } from './external-sessions';
import { runPageReader } from './analytics-page';
import { runRemoteLedger } from './analytics-remote-ledger';
import { analyticsReport, analyticsCsv } from './analytics-service';
import { explained } from './operation-error';
import { safeError } from './runtime';
import { errorMessage } from './system-error';
import { usageProblemsSchema } from '../shared/analytics';
import { analyticsQuerySchema } from '../shared/analytics-query';
const work=z.object({id:z.string().min(1).max(200),provider:z.enum(['claude','codex']),nativeId:z.string().min(1).max(200).nullable(),cwd:z.string().max(4096)}).strict();
const collectRequest=z.object({directory:z.string().min(1).max(4096)}).strict();
const collectLoopRequest=z.object({task:z.literal('collect'),directory:z.string().min(1).max(4096)}).strict();
const collectStartMessage=z.object({kind:z.literal('start'),sequence:z.number().int().positive()}).strict();
const scanRequest=z.object({startupBefore:z.number().int().nonnegative().safe().optional(),works:z.array(work).max(256).optional(),backfillComplete:z.boolean().optional(),sourceIncomplete:z.boolean(),sources:z.array(z.object({id:z.string().uuid(),name:z.string().max(160),provider:z.enum(['claude','codex']),root:z.object({requested:z.string().min(1).max(4096),path:z.string().min(1).max(4096),dev:z.string(),ino:z.string()}).strict()}).strict()).max(4096)}).strict();
const collectScanMessage=scanRequest.extend({kind:z.literal('scan'),sequence:z.number().int().positive()}).strict();
const reportRequest=z.object({sequence:z.number().int().positive(),activeWorks:z.array(work.pick({id:true,cwd:true})).optional(),query:analyticsQuerySchema,targets:z.array(z.object({id:z.string().uuid(),authorization:z.string().max(128).optional(),origin:z.string().uuid().nullable().optional(),name:z.string().max(160)}).strict()).max(4096),status:z.object({collecting:z.boolean(),error:z.string().max(600).optional(),problems:usageProblemsSchema.optional()}).strict()}).strict();
const csvRequest=z.object({task:z.literal('csv'),directory:z.string().min(1).max(4096),query:analyticsQuerySchema,targets:z.array(z.object({id:z.string().uuid(),authorization:z.string().max(128).optional(),origin:z.string().uuid().nullable().optional()}).strict()).max(4096)}).strict();
const ledgerFile=z.object({dev:z.number(),ino:z.number()}).strict();
if((workerData as {task?:unknown})?.task==='migrate') {
  const {directory,file}=z.object({task:z.literal('migrate'),directory:z.string().min(1).max(4096),
    file:ledgerFile}).strict().parse(workerData);
  const ledger=new UsageLedger(directory,3000,{source:file});
  try{ledger.compact();}finally{ledger.close();}
  parentPort!.postMessage(true);
} else if((workerData as {task?:unknown})?.task==='page') {
  const {directory}=z.object({task:z.literal('page'),directory:z.string().min(1).max(4096)}).strict().parse(workerData);
  runPageReader(parentPort!,directory);
} else if ((workerData as { task?: unknown })?.task === 'quota') {
  const { directory } = z.object({ task: z.literal('quota'), directory: z.string().min(1) }).strict().parse(workerData);
  parentPort!.on('message', ({batch,source}) => {
    for (let attempt = 0; ; attempt++) {
      try {
        // Samples have the same layout in every version, so a large ledger need not convert within the write deadline.
        const ledger = new UsageLedger(directory, 1000, {source:ledgerFile.optional().parse(source),keepVersion:true});
        try { ledger.writeSamples(batch); } finally { ledger.close(); }
        parentPort!.postMessage({ok:true});
        return;
      } catch (error) {
        if (attempt < 3 && ledgerBusy(error)) continue;
        parentPort!.postMessage({ok:false,error:safeError(error).slice(0,600)});
        return;
      }
    }
  });
} else if((workerData as {task?:unknown})?.task==='remote') {
  const {directory}=z.object({task:z.literal('remote'),directory:z.string().min(1).max(4096)}).strict().parse(workerData);
  runRemoteLedger(parentPort!,directory);
} else if((workerData as {task?:unknown})?.task==='csv') {
  try {const parsed=csvRequest.parse(workerData),csv=analyticsCsv(parsed.directory,parsed.query,parsed.targets);if(csv.length>32*1024*1024)throw new Error('CSV가 너무 큽니다. 기간이나 필터를 좁히세요.');parentPort!.postMessage({ok:true,csv});}
  catch(error) {parentPort!.postMessage({ok:false,error:error instanceof Error?errorMessage(error).slice(0,600):'CSV를 계산하지 못했습니다.'});}
} else if((workerData as {task?:unknown})?.task==='report') {
  const {directory}=z.object({task:z.literal('report'),directory:z.string().min(1).max(4096)}).strict().parse(workerData);
  parentPort!.on('message',raw=>{
    try {
      const {sequence,query,targets,status,activeWorks}=reportRequest.parse(raw);
      const report=analyticsReport(directory,query,targets,status,activeWorks);
      parentPort!.postMessage({sequence,ok:true,report});
    } catch(error) {
      parentPort!.postMessage({sequence:raw?.sequence,ok:false,error:error instanceof Error?errorMessage(error).slice(0,600):'사용량 보고서를 계산하지 못했습니다.'});
    }
  });
} else if((workerData as {task?:unknown})?.task==='collect') {
  runCollectLoop();
} else {
  void collect().catch(error=>parentPort!.postMessage({ok:false,error:unread(error)}));
}

function unread(error:unknown) {
  return explained('사용량 기록을 읽지 못했습니다. 저장 위치와 원장 상태를 확인하세요.',error).message.slice(0,600);
}

async function runScan(directory:string,ledger:UsageLedger,parsed:z.infer<typeof scanRequest>) {
  ledger.guard();
  const pending=UsageLedger.hasDeferredStarts(directory);
  if(parsed.startupBefore!==undefined)ledger.interruptUnobserved(parsed.startupBefore);
  if(parsed.works)ledger.backfillWorks(parsed.works,parsed.backfillComplete===true);
  if(pending){
    const restored=ledger.recoverStarts();
    // These launches missed the app's preceding process check. Sample them
    // before the first scan, without moving durable writes onto the UI thread.
    if(restored.length){
      const at=Date.now();
      const live=await liveProcessBirths(restored.map(value=>value.process!.pid).join(',')).catch(()=>null);
      if(live)ledger.observeExternal(restored,live,at,Date.now());
    }
  }
  // Later work pages can still change account attribution for events read in this scan.
  const workBackfillPending=!!parsed.works&&!parsed.backfillComplete;
  return collectUsage(ledger,parsed.sources,undefined,parsed.sourceIncomplete,workBackfillPending);
}

function runCollectLoop() {
  const {directory}=collectLoopRequest.parse(workerData);
  let active:{sequence:number;ledger:UsageLedger}|null=null;
  const closeLedger=()=>{
    const current=active;
    active=null;
    if(current){try{current.ledger.close();}catch{/* Best-effort ledger cleanup. */}}
  };
  parentPort!.once('close',closeLedger);
  parentPort!.on('message',async(raw:unknown)=>{
    if(raw===null){
      closeLedger();
      parentPort!.close();
      return;
    }
    const seq=raw&&typeof raw==='object'&&'sequence' in raw&&typeof (raw as {sequence?:unknown}).sequence==='number'
      ?(raw as {sequence:number}).sequence:undefined;
    try{
      if(raw&&typeof raw==='object'&&(raw as {kind?:unknown}).kind==='start'){
        const {sequence}=collectStartMessage.parse(raw);
        if(active)throw new Error('concurrent collect round');
        const ledger=new UsageLedger(directory);
        active={sequence,ledger};
        // Ask for current source identities after the launch check. No transaction
        // is pinned while the controller verifies any live terminal processes.
        let observe=true;
        try{observe=ledger.openExternal().length>0;}catch{ /* The controller retries an uncertain observation. */ }
        parentPort!.postMessage({sequence,kind:observe?'observe-launches':'sources'});
        return;
      }
      const parsed=collectScanMessage.parse(raw);
      if(!active||active.sequence!==parsed.sequence)throw new Error('unexpected collect scan');
      const {ledger,sequence}=active;
      active=null;
      let result;
      try{result=await runScan(directory,ledger,parsed);}
      finally{ledger.close();}
      parentPort!.postMessage({sequence,ok:true,...result});
    }catch(error){
      closeLedger();
      parentPort!.postMessage({...(seq!==undefined?{sequence:seq}:{}),ok:false,error:unread(error)});
    }
  });
}

async function collect() {
  const {directory}=collectRequest.parse(workerData);
  const ledger=new UsageLedger(directory);
  let result;
  try{
    // Ask for current source identities after the launch check. No transaction
    // is pinned while the controller verifies any live terminal processes.
    let observe=true;
    try{observe=ledger.openExternal().length>0;}catch{ /* The controller retries an uncertain observation. */ }
    const response=new Promise<unknown>(resolve=>parentPort!.once('message',resolve));
    parentPort!.postMessage(observe?'observe-launches':'sources');
    const parsed=scanRequest.parse(await response);
    result=await runScan(directory,ledger,parsed);
  }finally{ledger.close();}
  parentPort!.postMessage({ok:true,...result});
}
