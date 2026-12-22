import * as z from 'zod';

// Input validation is shared with the renderer, which does not construct report or ledger schemas.
export const groupKey = z.string().min(1).max(207);
export const id = z.string().min(1).max(200);
export const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const analyticsComparisonSchema = z.object({ group: z.enum(['projects', 'accounts', 'models', 'devices']), keys: z.array(groupKey).max(6).refine(keys => new Set(keys).size === keys.length).optional() }).strict();
export type AnalyticsComparison = z.infer<typeof analyticsComparisonSchema>;
export const analyticsQuerySchema = z.object({ from: count, to: count, provider: z.enum(['claude', 'codex']).optional(), accountId: z.string().uuid().optional(), projectId: id.optional(), model: id.optional(), workId: id.optional(),rankBy:z.enum(['cost','tokens']).optional(),rolling:z.boolean().optional(),calendarZone:z.string().min(1).max(100).optional(), origin: z.string().uuid().optional(), allDevices: z.boolean().optional(), priceVersion:id.optional(), comparison: analyticsComparisonSchema.optional() }).strict().refine(q=>{
  if(q.to<=q.from)return false;
  const short=q.to-q.from<=366*86400000;
  if(!q.calendarZone)return short;
  try{
    const date=new Intl.DateTimeFormat('en-CA',{timeZone:q.calendarZone,year:'numeric',month:'2-digit',day:'2-digit'});
    if(q.rolling)return short;
    const localDay=(at:number)=>{
      if(date.format(at)===date.format(at-1))return NaN;
      const parts=Object.fromEntries(date.formatToParts(at).map(part=>[part.type,part.value]));
      return Date.UTC(Number(parts.year),Number(parts.month)-1,Number(parts.day))/86400000;
    };
    const days=localDay(q.to)-localDay(q.from);return days>=1&&days<=366;
  }catch{return false;}
}, '조회 기간은 최대 366일입니다.');
export type AnalyticsQuery = z.infer<typeof analyticsQuerySchema>;
