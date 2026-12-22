import { Worker, type MessagePort } from 'node:worker_threads';
import * as z from 'zod';
import { analyticsPageRequestSchema, analyticsPageSchema, type AnalyticsPageRequest, type AnalyticsPage } from '../shared/analytics';
import { UsageLedger } from './usage-ledger';

const request=z.object({sequence:z.number().int().positive(),input:analyticsPageRequestSchema,deviceId:z.string().uuid(),name:z.string().max(160),incomplete:z.boolean()}).strict();
type Request=z.infer<typeof request>;
type Response={sequence:number;page?:AnalyticsPage};

export function readPage(ledger:UsageLedger,query:AnalyticsPageRequest,deviceId:string,name:string,incomplete:boolean):AnalyticsPage {
  return ledger.readHistorySnapshot(hasDeferred=>{
    const collectedAt=Number(ledger.metadata('collected-at'))||null;
    const partial=!collectedAt||incomplete||ledger.hasPendingReconciliation()||hasDeferred()||ledger.metadata('partial')==='true'||ledger.metadata('collection-pending')==='true'||ledger.metadata('collection-loss')==='true';
    const revision=query.version===3
      ?ledger.pageRevision(query.from,query.to,query.knownOrigin===ledger.origin?query.revision:undefined)
      :ledger.revision();
    const matching=query.version!==1&&query.revision===revision&&(query.version===2||query.knownOrigin===ledger.origin);
    // Rows keep their order while new ones arrive, so a version 3 scan can go on.
    const restart=query.cursor!==null&&(query.version===3?query.knownOrigin!==ledger.origin:query.version===2&&!matching);
    const unchanged=query.version===3&&query.completed===true&&matching&&query.cursor===null;
    const events=unchanged?[]:ledger.page(query.from,query.to,restart?null:query.cursor),more=events.length>300;
    if(more)events.pop();
    return analyticsPageSchema.parse({version:query.version,deviceId,name,origin:ledger.origin,collectedAt,partial,events,next:more?events.at(-1)!.id:null,...(query.version!==1?{revision,restart}:{}),...(query.version===3?{unchanged}:{})});
  });
}

// A single reader services all viewers. Keep the database open only during bursts.
export function runPageReader(port:MessagePort,directory:string) {
  let ledger:UsageLedger|undefined;
  port.on('message',(raw:Request)=>{
    if(!raw){port.close();return;}
    try{
      const {sequence,input,deviceId,name,incomplete}=request.parse(raw);
      ledger??=new UsageLedger(directory);
      port.postMessage({sequence,page:readPage(ledger,input,deviceId,name,incomplete)} satisfies Response);
    }catch{
      ledger?.close();ledger=undefined;
      port.postMessage({sequence:raw.sequence} satisfies Response);
    }
  });
  port.once('close',()=>ledger?.close());
}

export class AnalyticsPageReader {
  private sequence=0;
  private worker?:Worker;
  private idle?:NodeJS.Timeout;
  private readonly retiring=new Set<Worker>();
  private readonly exits=new Map<Worker,Promise<void>>();
  private pending=new Map<number,{resolve:(page:AnalyticsPage)=>void;reject:(error:Error)=>void;timer:NodeJS.Timeout}>();
  constructor(private path:string,private directory:string){}
  private scheduleIdle(worker:Worker) {
    clearTimeout(this.idle);
    this.idle=setTimeout(()=>{
      this.idle=undefined;
      if(this.worker!==worker||this.pending.size)return;
      this.worker=undefined;
      this.retiring.add(worker);
      try{worker.postMessage(null);}
      catch{void worker.terminate().catch(()=>{});}
    },12000).unref();
  }
  read(input:AnalyticsPageRequest,deviceId:string,name:string,incomplete:boolean):Promise<AnalyticsPage>{
    if(this.pending.size>=32)return Promise.reject(new Error('기기 분석 요청이 많습니다. 잠시 후 다시 시도하세요.'));
    clearTimeout(this.idle);
    this.idle=undefined;
    if(!this.worker){
      const worker=this.worker=new Worker(this.path,{workerData:{task:'page',directory:this.directory},resourceLimits:{maxOldGenerationSizeMb:96}});
      const exited=new Promise<void>(resolve=>{
        worker.once('exit',()=>{
          this.retiring.delete(worker);
          this.exits.delete(worker);
          this.failed(worker);
          resolve();
        });
      });
      this.exits.set(worker,exited);
      worker.on('message',({sequence,page}:Response)=>{
        if(worker!==this.worker)return;
        const task=this.pending.get(sequence);
        if(!task)return;
        clearTimeout(task.timer);
        this.pending.delete(sequence);
        if(page)task.resolve(page);
        else task.reject(new Error('기기 분석을 읽지 못했습니다.'));
        if(!this.pending.size)this.scheduleIdle(worker);
      });
      worker.on('error',()=>this.failed(worker));
    }
    const worker=this.worker,sequence=++this.sequence;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.failed(worker);void worker.terminate().catch(()=>{});},4000);
      this.pending.set(sequence,{resolve,reject,timer});
      try{
        worker.postMessage({sequence,input,deviceId,name,incomplete} satisfies Request);
      }catch(error){
        clearTimeout(timer);
        this.pending.delete(sequence);
        if(!this.pending.size&&this.worker===worker)this.scheduleIdle(worker);
        reject(error);
      }
    });
  }
  private failed(worker:Worker) {
    if(worker!==this.worker)return;
    clearTimeout(this.idle);
    this.idle=undefined;
    this.worker=undefined;
    for(const task of this.pending.values()){
      clearTimeout(task.timer);
      task.reject(new Error('기기 분석 조회가 중단되었습니다.'));
    }
    this.pending.clear();
  }
  async close() {
    clearTimeout(this.idle);
    this.idle=undefined;
    const worker=this.worker;
    if(worker){this.failed(worker);await worker.terminate().catch(()=>{});}
    const retiring=[...this.retiring];
    if(retiring.length){
      await Promise.allSettled(retiring.map(w=>{
        const exited=this.exits.get(w);
        if(!exited)return w.terminate().catch(()=>{});
        const timer=setTimeout(()=>{void w.terminate().catch(()=>{});},1500);
        timer.unref();
        return exited.finally(()=>clearTimeout(timer));
      }));
    }
  }
}
