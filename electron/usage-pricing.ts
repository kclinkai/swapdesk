import type { CountedEvent } from '../shared/analytics';
import type { PriceOverride } from '../shared/pricing';
import { fastPrice, OFFICIAL_RATES, undatedModel, type Rate } from '../shared/usage-pricing';

export { OFFICIAL_RATES, OFFICIAL_RATE_ROWS, PRICE_SOURCES, PRICE_VERSION, SUGGESTED_MODELS, type OfficialRateRow, type Rate } from '../shared/usage-pricing';

type Prices={rates:Record<string,Rate>;overrides:PriceOverride[];byModel?:ReadonlyMap<string,PriceOverride>};
type Priced=Pick<CountedEvent,'provider'|'model'>;
function customPrice(event:Priced,book?:Prices):PriceOverride|undefined {
  if(!event.model||!book)return;
  const exact=(model:string)=>book.byModel?book.byModel.get(`${event.provider}:${model}`):book.overrides.find(v=>v.provider===event.provider&&v.model===model);
  const find=(model:string)=>exact(model)??exact(undatedModel(model));
  const saved=find(event.model);if(saved||!event.model.endsWith(':fast'))return saved;
  const standard=find(event.model.slice(0,-':fast'.length));return standard&&fastPrice(standard);
}
/** The provider and model choose the rate. The counters of each request decide the rest. */
export function requestRate(event:Priced,book?:Prices):{rate:Rate;custom:boolean}|null {
  if(!event.model)return null;
  const custom=customPrice(event,book),model=undatedModel(event.model),rates=book?.rates??OFFICIAL_RATES;
  if(custom)return {custom:true,rate:{input:custom.input,output:custom.output,read:custom.cacheRead,write5m:custom.cacheWrite5m,write1h:custom.cacheWrite1h}};
  if(!Object.hasOwn(rates,model)||(event.provider==='claude')!==model.startsWith('claude-'))return null;
  return {custom:false,rate:rates[model]};
}
export function costAt(rate:Rate,event:CountedEvent):number|null {
  if(event.cacheWriteUnknown>0)return null;
  if(rate.threshold!==undefined){if(event.contextTokens===null)return null;if(event.contextTokens>rate.threshold)rate=rate.long!;}
  if(rate.contextLimit!==undefined&&(event.contextTokens===null||event.contextTokens>rate.contextLimit))return null;
  if(rate.writeUnknown&&(event.cacheWrite+event.cacheWrite5m+event.cacheWrite1h)>0)return null;
  return (event.input*rate.input+event.output*rate.output+event.cacheRead*rate.read+event.cacheWrite*rate.write5m+event.cacheWrite5m*rate.write5m+event.cacheWrite1h*rate.write1h)/1_000_000;
}
export function equivalentCost(event:CountedEvent,book?:Prices):number|null {
  const price=requestRate(event,book);
  return price&&costAt(price.rate,event);
}
