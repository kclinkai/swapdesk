import * as z from 'zod';
import { analyticsComparisonSchema, count, groupKey, id } from './analytics-query';
import { priceOverridesSchema } from './pricing';

const name = z.string().max(160);
/**
 * No token count of one response can be larger. The context window holds the input, the cache and the output,
 * and the largest one of Claude takes 1M tokens. This leaves a thousandfold for other and later models, and
 * millions of responses at the limit still add up to an exact number.
 */
export const responseTokenLimit = 1_000_000_000;
export const usageEventSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/), origin: z.string().uuid(), provider: z.enum(['claude', 'codex']), nativeId: id,parentNativeId:id.nullable(),
  requestId: id, at: count, model: id.nullable(), accountId: z.string().uuid().nullable(), accountName: name,
  projectId: z.string().regex(/^[a-f0-9]{64}$/), project: name, workId: id.nullable(), executionId: z.string().uuid().nullable(),
  input: count, output: count, cacheRead: count, cacheWrite:count, cacheWrite5m: count, cacheWrite1h: count, cacheWriteUnknown: count, contextTokens: count.nullable(),
  attribution: z.enum(['confirmed', 'unknown']),
}).strict();
export type UsageEvent = z.infer<typeof usageEventSchema>;
/** What totals and prices need of an event. */
export type CountedEvent = Omit<UsageEvent, 'id' | 'requestId'>;
export const executionSchema = z.object({ id: z.string().uuid(), workId: id, provider: z.enum(['claude', 'codex']), accountId: z.string().uuid(), accountName: name, nativeId: id.nullable(), projectId: id, project: name, startedAt: count, endedAt: count.nullable(), settingsRevision: count, state: z.enum(['running', 'stopped', 'interrupted']), external: z.boolean(), process: z.object({ pid: z.number().int().positive(), birth: z.string().min(1).max(100) }).strict().optional() }).strict();
export type WorkExecution = z.infer<typeof executionSchema>;
const tokens = { input: count, output: count, cacheRead: count, cacheWrite:count, cacheWrite5m: count, cacheWrite1h: count, cacheWriteUnknown: count };
const analyticsRowSchema = z.object({ key: groupKey, label: name, provider: z.enum(['claude', 'codex']).nullable(), ...tokens, events: count, unknownCostEvents: count, costUsd: z.number().finite().nonnegative().nullable() }).strict();
export type AnalyticsRow = z.infer<typeof analyticsRowSchema>;
export const quotaWindowsSchema = z.array(z.object({ key: z.string(), label: z.string(), usedPercent: z.number().finite(), resetsAt: z.number().nonnegative().max(8_640_000_000_000_000).nullable() }).strict());
export const quotaSampleSchema = z.object({ accountId: z.string().uuid(), accountName: z.string(), provider: z.enum(['claude','codex']), at: count, status: z.enum(['ready','failed','unknown']), windows: quotaWindowsSchema }).strict();
export type QuotaSample = z.infer<typeof quotaSampleSchema>;
// Records left out of the totals, with the path and reason when known.
export const usageProblemsSchema = z.array(z.object({ path: z.string().max(4096), reason: z.string().max(400) }).strict()).max(5);
export type UsageProblem = z.infer<typeof usageProblemsSchema>[number];
export const analyticsReportSchema = z.object({
  origin: z.string().uuid(), collectedAt: count.nullable(), collecting: z.boolean(), pending:z.boolean().optional(), remaining: count.optional(), loss:z.boolean().optional(), error: z.string().max(4096).optional(), problems: usageProblemsSchema.optional(), partial: z.boolean(),
  total: analyticsRowSchema, projects: z.array(analyticsRowSchema).max(500), accounts: z.array(analyticsRowSchema).max(500), models: z.array(analyticsRowSchema).max(500), devices: z.array(analyticsRowSchema).max(128), days: z.array(analyticsRowSchema).max(367),
  comparison: z.object({ group: analyticsComparisonSchema.shape.group, series: z.array(z.object({ total: analyticsRowSchema, days: z.array(analyticsRowSchema).max(367) }).strict()).max(6) }).strict().optional(),
  activeWorkCosts:z.array(z.object({workId:id,total:analyticsRowSchema.nullable()}).strict()).optional(),
  quotaTruncated:z.boolean().optional(),customPricedEvents:count.optional(),selectedOverrides:priceOverridesSchema.optional(),
  executions: z.array(executionSchema).max(100), quotaSamples: z.array(quotaSampleSchema).max(100), unknownAttributionEvents: count,
  prices: z.array(z.object({ version: id, provider: z.enum(['claude','codex']), source: z.string().url(), effectiveAt: count }).strict()).max(32),
  priceVersion:id,customModels:z.array(id).max(128),
  remote: z.array(z.object({ id: z.string().uuid(), name, status: z.enum(['ready','offline','unsupported','partial','revoked']), fetchedAt: count.nullable(),collectedAt:count.nullable().optional(),origin:z.string().uuid().nullable().optional() }).strict()).max(128),
}).strict();
export type AnalyticsReport = z.infer<typeof analyticsReportSchema>;
const pageRequestFields={from:count,to:count,cursor:z.string().regex(/^[a-f0-9]{64}$/).nullable()};
export const analyticsPageRequestSchema = z.discriminatedUnion('version',[
  z.object({version:z.literal(1),...pageRequestFields}).strict(),
  z.object({version:z.literal(2),...pageRequestFields,revision:count.optional()}).strict(),
  z.object({version:z.literal(3),...pageRequestFields,revision:count.optional(),knownOrigin:z.string().uuid().optional(),completed:z.boolean().optional()}).strict(),
]).refine(q=>q.to>q.from&&q.to-q.from<=(q.version===3?367:366)*86400000);
export type AnalyticsPageRequest = z.infer<typeof analyticsPageRequestSchema>;
const pageFields={deviceId:z.string().uuid(),name,origin:z.string().uuid(),collectedAt:count.nullable(),partial:z.boolean(),events:z.array(usageEventSchema).max(300),next:z.string().regex(/^[a-f0-9]{64}$/).nullable()};
export const analyticsPageSchema = z.discriminatedUnion('version',[
  z.object({version:z.literal(1),...pageFields}).strict(),
  z.object({version:z.literal(2),...pageFields,revision:count,restart:z.boolean()}).strict(),
  z.object({version:z.literal(3),...pageFields,revision:count,restart:z.boolean(),unchanged:z.boolean()}).strict(),
]);
export type AnalyticsPage = z.infer<typeof analyticsPageSchema>;
