import type { Provider } from '../shared/types';
import { responseTokenLimit } from '../shared/analytics';

type TokenValues = { input: number; output: number; cacheRead: number; cacheWrite:number;cacheWrite5m: number; cacheWrite1h: number; cacheWriteUnknown: number; contextTokens: number | null };
export type RecordedUsage = TokenValues & { nativeId: string; parentNativeId:string|null;requestId: string; at: number; model: string | null; cwd: string | null; header?:string; turnAt?:number; enrichOnly?:boolean; checkpoint?: {previous:number[];totals:number[];at:number} };
export type ParserState = { nativeId?: string;parentNativeId?:string;inheritedBefore?:number; model?: string; cwd?: string; totals?: number[]; checkpointAt?: number; partial?: boolean; loss?:boolean; gap?:number[]; gapAt?:number; inheritedTotals?:number[]; inheritedAt?:number; inheritedRequest?:string; inheritedFrom?:string; header?:string; turnAt?:number; copied?:boolean; recorded?:number[]; base?:number[]; request?:{id:string;at:number} };
const object = (v: unknown): Record<string, any> | null => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : null;
const text = (v: unknown, max=200): string | null => typeof v === 'string' && v.length > 0 && v.length <= max ? v : null;
const number = (v: unknown): number | null => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
const optionalNumber=(v:unknown)=>v===undefined?0:number(v);
const counters=(usage:Record<string, any>|null)=>usage&&[number(usage.input_tokens),optionalNumber(usage.cached_input_tokens),number(usage.output_tokens),optionalNumber(usage.cache_write_input_tokens)];
const lost=(state:ParserState)=>{state.partial=true;state.loss=true;};
const codexRows=new Set(['session_meta','turn_context','token_usage_record','token_count','model_reroute','thread_settings_applied']);
// Large rows are not parsed. Their first fields still tell whether usage or a model could be lost.
export function skipLargeRow(provider: Provider, state: ParserState, head: string) {
  const [,row,event]=/^\{(?:"[^"\\]*":(?:null|true|false|\d+|"[^"\\]*"),)*?"type":"([^"\\]*)"(?:,"payload":\{"type":"([^"\\]*)")?/.exec(head)??[];
  const type=row==='event_msg'?event:row;
  if(!type||(provider==='claude'?type==='assistant':codexRows.has(type)))skipUsage(provider,state);
}
export function skipUsage(provider: Provider, state: ParserState) {
  lost(state);
  // A skipped Codex row may be the only record of a model change.
  if (provider === 'codex') delete state.model;
}
export const isNativeUuid = (value: string) => /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);
export const nativeKey = (value: string) => isNativeUuid(value)?value.toLowerCase():value;
// UUIDv7 starts with its creation time.
const createdAt = (id: string) => isNativeUuid(id)&&id[14]==='7'?parseInt(id.slice(0,8)+id.slice(9,13),16):undefined;
const time = (value: unknown) => {
  const at=typeof value==='string'?Date.parse(value):NaN;
  return Number.isFinite(at)&&at>=0?at:null;
};
// Returns the row's own request. A request that a fork only copied from its source goes to copies.
// A file that continues its conversation has a rollout ID of its own, and older turns were copied into it.
export function parseUsage(provider: Provider, raw: unknown, state: ParserState, coverage?: {totals:number[];checkpointAt:number}, copies?: RecordedUsage[], rollout?: string): RecordedUsage | null {
  const row=object(raw); if(!row)return null;
  if(provider==='claude') {
    const native=text(row.sessionId); if(native&&native!==state.nativeId)state.nativeId=nativeKey(native);
    const cwd=text(row.cwd,4096); if(cwd&&cwd!==state.cwd)state.cwd=cwd;
    if(row.type!=='assistant')return null;
    const message=object(row.message),usage=object(message?.usage); if(!message||!usage)return null;
    // Claude Code writes limit and interruption notices as zero-token responses.
    if(message.model==='<synthetic>')return null;
    const observed=time(row.timestamp),requestId=text(message.id),nativeId=state.nativeId;
    const input=number(usage.input_tokens),output=number(usage.output_tokens);
    if(observed===null||!requestId||!nativeId||input===null||output===null){lost(state);return null;}
    // One response spans several rows. The first one gives its time.
    if(state.request?.id!==requestId)state.request={id:requestId,at:observed};
    const at=Math.min(state.request.at,observed);
    const creation=object(usage.cache_creation),cacheWrite5m=optionalNumber(creation?.ephemeral_5m_input_tokens),cacheWrite1h=optionalNumber(creation?.ephemeral_1h_input_tokens),cacheRead=optionalNumber(usage.cache_read_input_tokens),totalWrite=usage.cache_creation_input_tokens===undefined&&cacheWrite5m!==null&&cacheWrite1h!==null?cacheWrite5m+cacheWrite1h:number(usage.cache_creation_input_tokens);
    if(cacheRead===null||totalWrite===null||cacheWrite5m===null||cacheWrite1h===null){lost(state);return null;}
    if(cacheWrite5m+cacheWrite1h>totalWrite){lost(state);return null;}
    const cacheWriteUnknown=totalWrite-cacheWrite5m-cacheWrite1h;
    if(Math.max(input,output,cacheRead,totalWrite)>responseTokenLimit){lost(state);return null;}
    const contextTokens=input+cacheRead+totalWrite;
    const model=text(message.model);
    return {nativeId,parentNativeId:null,requestId,at,model:model&&usage.speed==='fast'?text(`${model}:fast`):model,cwd:state.cwd??null,input,output,cacheRead,cacheWrite:0,cacheWrite5m,cacheWrite1h,cacheWriteUnknown,contextTokens};
  }
  const payload=object(row.payload);
  if(!payload){if(row.type==='turn_context')skipUsage(provider,state);return null;}
  const turn=text(payload.turn_id);
  if(turn&&state.nativeId){
    const started=createdAt(turn),conversation=createdAt(rollout??state.nativeId);
    // A turn older than its conversation was copied from the source.
    if(started!==undefined&&conversation!==undefined&&started<conversation)state.copied=true;else delete state.copied;
    if(started===undefined)delete state.turnAt;else state.turnAt=started;
  }
  if(row.type==='session_meta') {
    const id=text(payload.id),native=id&&nativeKey(id),cwd=text(payload.cwd,4096);
    // Forks and subagents can copy their source's rows, including its header.
    if(native&&state.nativeId&&native!==state.nativeId){state.header=native;return null;}
    if(native){state.nativeId=native;delete state.header;}
    if(cwd)state.cwd=cwd;
    const parent=text(payload.parent_thread_id)??text(object(object(object(payload.source)?.subagent)?.thread_spawn)?.parent_thread_id),root=text(payload.session_id);
    if(parent)state.parentNativeId=root&&nativeKey(root)!==native?nativeKey(root):nativeKey(parent);
    if(payload.history_base||payload.forked_from_id||number(payload.subagent_history_start_ordinal)){
      const created=time(payload.timestamp)??time(row.timestamp),from=text(payload.forked_from_id)??parent;
      if(created!==null)state.inheritedBefore=created;else lost(state);
      if(from)state.inheritedFrom=nativeKey(from);
      // This fork continues its source's counters without copying the rows.
      if(object(payload.history_base))state.recorded=[0,0,0,0];
    }
    return null;
  }
  if(row.type==='turn_context') {
    state.model=text(payload.model)??undefined;
    const cwd=text(payload.cwd,4096);if(cwd)state.cwd=cwd;
    return null;
  }
  if(row.type==='event_msg'&&payload.type==='model_reroute'){state.model=text(payload.to_model)??undefined;return null;}
  if(row.type==='event_msg'&&payload.type==='thread_settings_applied'){
    const settings=object(payload.thread_settings);
    if(!settings||'model' in settings)state.model=text(settings?.model)??undefined;
    return null;
  }
  if(row.type==='token_usage_record') {
    const thread=text(payload.thread_id),usage=counters(object(payload.usage));
    if(state.recorded&&thread&&nativeKey(thread)===state.nativeId&&usage?.every(v=>v!==null))state.recorded=usage as number[];
    return null;
  }
  if(row.type!=='event_msg'||payload.type!=='token_count')return null;
  const info=object(payload.info),total=object(info?.total_token_usage),last=object(info?.last_token_usage);
  if(!total){if(info?.last_token_usage!=null||info?.total_token_usage!=null)lost(state);return null;}
  const values=counters(total)!;
  if(values.some(v=>v===null)||values[1]!+values[3]!>values[0]!){lost(state);return null;}
  let current=values as number[];
  const at=time(row.timestamp),nativeId=state.nativeId;
  if(at===null||!nativeId){lost(state);return null;}
  const requestId=`${row.timestamp}:${current.join(':')}`;
  // Only the last response has the limit of one response. The total covers the whole conversation.
  const sizes=counters(last);
  if(sizes&&(sizes.some((v,i)=>v===null||v>current[i]||v>responseTokenLimit)||sizes[1]!+sizes[3]!>sizes[0]!)){lost(state);return null;}
  // Codex restarts its counters at zero when a conversation overflows the context window.
  if(current.every(v=>v===0)){if(state.totals)state.base=state.totals;return null;}
  if(state.base)current=current.map((v,i)=>v+state.base![i]);
  const usage=(delta:number[]):RecordedUsage=>({
    nativeId,parentNativeId:state.parentNativeId??null,requestId,at,model:state.model??null,cwd:state.cwd??null,
    ...(state.header?{header:state.header}:{}),...(state.turnAt===undefined?{}:{turnAt:state.turnAt}),
    input:delta[0]-delta[1]-delta[3],output:delta[2],cacheRead:delta[1],cacheWrite:delta[3],
    cacheWrite5m:0,cacheWrite1h:0,cacheWriteUnknown:0,contextTokens:delta[0],
  });
  // A complete copy may supply model evidence missing from a shorter one.
  // Use the shared checkpoint only for a continuation with a missing prefix.
  if(!state.totals&&coverage&&(!sizes||!current.every((v,i)=>v===sizes[i]))) {
    state.totals=coverage.totals;
    state.checkpointAt=coverage.checkpointAt;
  }
  const inherited=state.copied||state.inheritedBefore!==undefined&&at<=state.inheritedBefore;
  const copied=()=>{if(sizes&&state.inheritedBefore!==undefined&&at>state.inheritedBefore)copies?.push(usage(sizes as number[]));};
  // Without a recorded request of its own, the fork only repeated the source's counters.
  if(state.recorded&&!state.totals&&sizes){
    const own=sizes.every((v,i)=>v===state.recorded![i]);
    state.totals=state.inheritedTotals=own?current.map((v,i)=>v-sizes[i]!):current;
    state.inheritedAt=own?state.inheritedBefore:at;
    if(!own)copied();
  }
  delete state.recorded;
  const previous=state.totals?[...state.totals,0].slice(0,4):[0,0,0,0];
  if(current.every((v,i)=>v<=previous[i])){
    if(state.checkpointAt!==undefined&&at>state.checkpointAt&&current.some((v,i)=>v<previous[i]))lost(state);
    // A shortened copy can still corroborate an exact stored request. Never
    // advance its high-water mark or manufacture a charge from this evidence.
    if(coverage&&state.totals===coverage.totals&&sizes&&state.model&&at>(state.inheritedBefore??-1))
      return {...usage(sizes as number[]),enrichOnly:true};
    return null;
  }
  if(current.some((v,i)=>v<previous[i])){lost(state);return null;}
  state.totals=current;state.checkpointAt=Math.max(state.checkpointAt??0,at);
  if(inherited){
    state.inheritedTotals=current;state.inheritedAt=at;
    copied();
    if(!state.copied&&at===state.inheritedBefore){state.inheritedRequest=requestId;state.partial=true;}
    return null;
  }
  const delta=current.map((v,i)=>v-previous[i]);
  if(delta[1]+delta[3]>delta[0]){lost(state);return null;}
  if(!sizes||!delta.every((v,i)=>v===sizes[i])){state.partial=true;state.gap=current;state.gapAt=at;return null;}
  // Cumulative deltas disambiguate requests even when the clock steps back.
  // Reasoning output is already included in output_tokens.
  return {...usage(delta),checkpoint:{previous,totals:current,at:state.checkpointAt}};
}
