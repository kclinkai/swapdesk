import type { Provider } from '../shared/types';

export type TokenValues = { input: number; output: number; cacheRead: number; cacheWrite:number;cacheWrite5m: number; cacheWrite1h: number; cacheWriteUnknown: number; contextTokens: number | null };
export type RecordedUsage = TokenValues & { nativeId: string; parentNativeId:string|null;requestId: string; at: number; model: string | null; cwd: string | null; enrichOnly?:boolean; checkpoint?: {previous:number[];totals:number[];at:number} };
export type ParserState = { nativeId?: string;parentNativeId?:string;inheritedBefore?:number; model?: string; cwd?: string; totals?: number[]; checkpointAt?: number; partial?: boolean; loss?:boolean; gap?:number[]; gapAt?:number; inheritedTotals?:number[]; inheritedAt?:number; inheritedRequest?:string; inheritedFrom?:string };
const object = (v: unknown): Record<string, any> | null => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : null;
const text = (v: unknown, max=200): string | null => typeof v === 'string' && v.length > 0 && v.length <= max ? v : null;
const number = (v: unknown): number | null => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
const optionalNumber=(v:unknown)=>v===undefined?0:number(v);
const lost=(state:ParserState)=>{state.partial=true;state.loss=true;};
export function skipUsage(provider: Provider, state: ParserState) {
  lost(state);
  // A skipped Codex row may be the only record of a model change.
  if (provider === 'codex') delete state.model;
}
export const isNativeUuid = (value: string) => /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);
export const nativeKey = (value: string) => isNativeUuid(value)?value.toLowerCase():value;
const time = (value: unknown) => {
  const at=typeof value==='string'?Date.parse(value):NaN;
  return Number.isFinite(at)&&at>=0?at:null;
};
export function parseUsage(provider: Provider, raw: unknown, state: ParserState, coverage?: {totals:number[];checkpointAt:number}): RecordedUsage | null {
  const row=object(raw); if(!row)return null;
  if(provider==='claude') {
    const native=text(row.sessionId); if(native&&native!==state.nativeId)state.nativeId=nativeKey(native);
    const cwd=text(row.cwd,4096); if(cwd&&cwd!==state.cwd)state.cwd=cwd;
    if(row.type!=='assistant')return null;
    const message=object(row.message),usage=object(message?.usage); if(!message||!usage)return null;
    const at=time(row.timestamp),requestId=text(message.id),nativeId=state.nativeId;
    const input=number(usage.input_tokens),output=number(usage.output_tokens);
    if(at===null||!requestId||!nativeId||input===null||output===null){lost(state);return null;}
    const creation=object(usage.cache_creation),cacheWrite5m=optionalNumber(creation?.ephemeral_5m_input_tokens),cacheWrite1h=optionalNumber(creation?.ephemeral_1h_input_tokens),cacheRead=optionalNumber(usage.cache_read_input_tokens),totalWrite=usage.cache_creation_input_tokens===undefined&&cacheWrite5m!==null&&cacheWrite1h!==null?cacheWrite5m+cacheWrite1h:number(usage.cache_creation_input_tokens);
    if(cacheRead===null||totalWrite===null||cacheWrite5m===null||cacheWrite1h===null){lost(state);return null;}
    if(cacheWrite5m+cacheWrite1h>totalWrite){lost(state);return null;}
    const cacheWriteUnknown=totalWrite-cacheWrite5m-cacheWrite1h;
    const contextTokens=input+cacheRead+totalWrite;if(!Number.isSafeInteger(contextTokens)){lost(state);return null;}
    return {nativeId,parentNativeId:null,requestId,at,model:text(message.model),cwd:state.cwd??null,input,output,cacheRead,cacheWrite:0,cacheWrite5m,cacheWrite1h,cacheWriteUnknown,contextTokens};
  }
  const payload=object(row.payload);
  if(!payload){if(row.type==='turn_context')skipUsage(provider,state);return null;}
  if(row.type==='session_meta') {
    const id=text(payload.id),native=id&&nativeKey(id),cwd=text(payload.cwd,4096);
    if(native&&state.nativeId&&native!==state.nativeId){
      delete state.totals;delete state.checkpointAt;delete state.model;delete state.parentNativeId;delete state.cwd;
      delete state.inheritedBefore;delete state.inheritedTotals;delete state.inheritedAt;delete state.inheritedRequest;delete state.inheritedFrom;delete state.gap;delete state.gapAt;
    }
    if(native)state.nativeId=native;
    if(cwd)state.cwd=cwd;
    const parent=text(payload.parent_thread_id)??text(object(object(object(payload.source)?.subagent)?.thread_spawn)?.parent_thread_id),root=text(payload.session_id);
    if(parent)state.parentNativeId=root&&nativeKey(root)!==native?nativeKey(root):nativeKey(parent);
    if(payload.history_base||payload.forked_from_id||number(payload.subagent_history_start_ordinal)){
      const created=time(payload.timestamp)??time(row.timestamp),from=text(payload.forked_from_id)??parent;
      if(created!==null)state.inheritedBefore=created;else lost(state);
      if(from)state.inheritedFrom=nativeKey(from);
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
  if(row.type!=='event_msg'||payload.type!=='token_count')return null;
  const info=object(payload.info),total=object(info?.total_token_usage),last=object(info?.last_token_usage);
  if(!total){if(info?.last_token_usage!=null||info?.total_token_usage!=null)lost(state);return null;}
  const values=[number(total.input_tokens),optionalNumber(total.cached_input_tokens),number(total.output_tokens),optionalNumber(total.cache_write_input_tokens)];
  if(values.some(v=>v===null)||values[1]!+values[3]!>values[0]!){lost(state);return null;}
  const current=values as number[],at=time(row.timestamp),nativeId=state.nativeId;
  if(at===null||!nativeId){lost(state);return null;}
  const requestId=`${row.timestamp}:${current.join(':')}`;
  const sizes=last&&[number(last.input_tokens),optionalNumber(last.cached_input_tokens),number(last.output_tokens),optionalNumber(last.cache_write_input_tokens)];
  if(sizes&&(sizes.some((v,i)=>v===null||v>current[i])||sizes[1]!+sizes[3]!>sizes[0]!)){lost(state);return null;}
  const usage=(delta:number[]):RecordedUsage=>({
    nativeId,parentNativeId:state.parentNativeId??null,requestId,at,model:state.model??null,cwd:state.cwd??null,
    input:delta[0]-delta[1]-delta[3],output:delta[2],cacheRead:delta[1],cacheWrite:delta[3],
    cacheWrite5m:0,cacheWrite1h:0,cacheWriteUnknown:0,contextTokens:delta[0],
  });
  // A complete copy may supply model evidence missing from a shorter one.
  // Use the shared checkpoint only for a continuation with a missing prefix.
  if(!state.totals&&coverage&&(!sizes||!current.every((v,i)=>v===sizes[i]))) {
    state.totals=coverage.totals;
    state.checkpointAt=coverage.checkpointAt;
  }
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
  if(state.inheritedBefore!==undefined&&at<=state.inheritedBefore){
    state.inheritedTotals=current;state.inheritedAt=at;
    if(at===state.inheritedBefore){state.inheritedRequest=requestId;state.partial=true;}
    return null;
  }
  const delta=current.map((v,i)=>v-previous[i]);
  if(delta[1]+delta[3]>delta[0]){lost(state);return null;}
  if(!sizes||!delta.every((v,i)=>v===sizes[i])){state.partial=true;state.gap=current;state.gapAt=at;return null;}
  // Cumulative deltas disambiguate requests even when the clock steps back.
  // Reasoning output is already included in output_tokens.
  return {...usage(delta),checkpoint:{previous,totals:current,at:state.checkpointAt}};
}
