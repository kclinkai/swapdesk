import type { CountedEvent } from '../shared/analytics';
import { requestRate, type Prices, type Rate } from '../shared/usage-pricing';

export { requestRate, OFFICIAL_RATES, OFFICIAL_RATE_ROWS, PRICE_SOURCES, PRICE_VERSION, SUGGESTED_MODELS, type OfficialRateRow, type Rate } from '../shared/usage-pricing';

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
