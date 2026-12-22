import * as z from 'zod';
const rate=z.number().finite().nonnegative().max(100000),base={input:rate,output:rate,read:rate,write5m:rate,write1h:rate};
export const rateSchema=z.object({...base,writeUnknown:z.boolean().optional(),threshold:z.number().int().positive().optional(),contextLimit:z.number().int().positive().optional(),long:z.object(base).strict().optional()}).strict().refine(r=>r.threshold===undefined||r.long!==undefined);
const priceOverrideSchema=z.object({provider:z.enum(['claude','codex']),model:z.string().regex(/^[a-zA-Z0-9._:/-]{1,100}$/),input:rate,output:rate,cacheRead:rate,cacheWrite5m:rate,cacheWrite1h:rate}).strict();
export const priceOverridesSchema=z.array(priceOverrideSchema).max(128).refine(values=>new Set(values.map(v=>`${v.provider}:${v.model}`)).size===values.length,'같은 모델의 단가가 중복됐습니다.');
export type PriceOverride=z.infer<typeof priceOverrideSchema>;
export const priceViewSchema=z.object({nextBeforeRevision:z.number().int().positive().optional(),revision:z.number().int().nonnegative(),activeVersion:z.string().max(200),overrides:priceOverridesSchema,savedRates:z.record(z.string().max(200),rateSchema),versions:z.array(z.object({version:z.string().max(200),createdAt:z.number().int().nonnegative(),customModels:z.array(z.string().max(200)).max(128)}).strict()).max(128)}).strict();
export type PriceView=z.infer<typeof priceViewSchema>;
