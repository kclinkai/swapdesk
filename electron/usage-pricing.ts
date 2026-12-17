import type { UsageEvent } from '../shared/analytics';
import type { PriceOverride } from '../shared/pricing';
import { OFFICIAL_RATES, type Rate } from '../shared/usage-pricing';

export { OFFICIAL_RATES, OFFICIAL_RATE_ROWS, PRICE_SOURCES, PRICE_VERSION, SUGGESTED_MODELS, type OfficialRateRow, type Rate } from '../shared/usage-pricing';

export function equivalentCost(event: UsageEvent,book?:{rates:Record<string,Rate>;overrides:PriceOverride[];byModel?:ReadonlyMap<string,PriceOverride>}): number|null {
  if(!event.model || event.cacheWriteUnknown>0)return null;
  // Dated native model IDs are accepted only for an otherwise listed version.
  const custom=book?.byModel?book.byModel.get(`${event.provider}:${event.model}`):book?.overrides.find(v=>v.provider===event.provider&&v.model===event.model),model=event.model.replace(/-\d{8}$/,'');let rate:Rate=custom?{input:custom.input,output:custom.output,read:custom.cacheRead,write5m:custom.cacheWrite5m,write1h:custom.cacheWrite1h}:(book?.rates??OFFICIAL_RATES)[model];if(!rate||(!custom&&!Object.hasOwn(book?.rates??OFFICIAL_RATES,model)))return null;
  if(!custom&&(event.provider==='claude'&&!model.startsWith('claude-')||event.provider==='codex'&&model.startsWith('claude-')))return null;
  if(rate.threshold!==undefined){if(event.contextTokens===null)return null;if(event.contextTokens>rate.threshold)rate=rate.long!;}
  if(rate.contextLimit!==undefined&&(event.contextTokens===null||event.contextTokens>rate.contextLimit))return null;
  if(rate.writeUnknown&&(event.cacheWrite+event.cacheWrite5m+event.cacheWrite1h)>0)return null;
  return (event.input*rate.input+event.output*rate.output+event.cacheRead*rate.read+event.cacheWrite*rate.write5m+event.cacheWrite5m*rate.write5m+event.cacheWrite1h*rate.write1h)/1_000_000;
}
