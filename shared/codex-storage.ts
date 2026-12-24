import * as z from 'zod';

const count = z.number().int().nonnegative().safe();
const time = count.max(8_640_000_000_000_000);
const key = z.string().regex(/^[a-f0-9]{64}$/);
const ticket = z.string().uuid();
const days = z.number().int().min(1).max(3650);
const keys = z.array(key).max(10000).refine(items => items.length === new Set(items).size);
const selection = keys.refine(items => items.length > 0);
const resultCounts = {
  deleted: count, skipped: count, bytes: count, allocatedBytes: count,
};
const receipt = z.object({
  ...resultCounts, at: time, status: z.enum(['done', 'partial', 'unavailable', 'uncertain', 'paused']),
}).strict();

export const codexRuleSchema = z.object({
  location: key, revision: ticket, days: days.nullable(), enabledAt: time.nullable(), kept: keys,
  last: receipt.optional(),
}).strict().refine(rule => (rule.days === null) === (rule.enabledAt === null));
export type CodexRule = z.infer<typeof codexRuleSchema>;

export { protectedThreads } from './codex-storage-helpers';

const receiptSpaceError = z.enum(['before', 'after']).optional();
const location = z.object({
  receiptSpaceError,
  /** Why the clock of this Mac cannot decide which conversations are old. A due check waits. */
  clockIssue: z.enum(['ahead', 'unconfirmed']).optional(),
  id: key, kind: z.enum(['default', 'environment', 'account', 'shared', 'unavailable']),
  manualOnly: z.literal(true).optional(),
  path: z.string().max(4096), accounts: z.array(z.string().max(512)), rule: codexRuleSchema.optional(),
}).strict();
const reason = z.enum([
  'kept', 'active', 'terminal', 'terminal-check', 'recent', 'dependent', 'duplicate', 'unrecognized', 'recovery',
  'changed', 'incomplete', 'unavailable', 'failed', 'uncertain', 'restored', 'cancelled', 'unattempted',
]);
const entry = z.object({
  key, thread: z.guid().optional(), name: z.string().max(512).optional(),
  project: z.string().max(4096).optional(), archived: z.boolean(), modifiedAt: time,
  bytes: count, allocatedBytes: count, kept: z.boolean(), pinLocked: z.literal(true).optional(), reason: reason.optional(),
}).strict();
const detail = z.string().max(8192).optional();
const omitted = z.object({ key, reason }).strict();
const locations = z.object({ locations: z.array(location) }).strict();
const inventory = z.object({
  scan: ticket, location, checkedAt: time, rows: z.array(entry), totalAllocatedBytes: count, unreadable: count, detail,
  issue: z.enum(['connect', 'cli-unavailable', 'cli-unsupported', 'unsupported', 'unavailable', 'index', 'incomplete']).optional(),
}).strict();
const review = z.object({
  ticket, expiresAt: time, keys, skipped: z.array(omitted), bytes: count, allocatedBytes: count,
}).strict();
const result = z.object({
  receiptSpaceError, detail,
  ...resultCounts, deletedKeys: keys, omitted: z.array(omitted), at: time,
  status: z.enum(['done', 'partial', 'uncertain', 'cancelled']),
}).strict();
const progress = z.object({
  operation: ticket.optional(), automatic: z.boolean().optional(), location: key.optional(),
  phase: z.enum(['idle', 'scanning', 'checking', 'deleting']), total: count, processed: count,
  scanStep: z.enum(['files', 'connect', 'index', 'references', 'dates']).optional(),
  filesFound: count.optional(),
}).strict().refine(value => value.phase === 'scanning' || (value.scanStep === undefined && value.filesFound === undefined))
  .refine(value => value.phase === 'idle'
  ? value.operation === undefined && value.automatic === undefined
  : value.operation !== undefined && value.automatic !== undefined && value.processed <= value.total);

export const storageCommands = [
  z.object({ type: z.literal('codexStorage.locations'), open: z.literal(true).optional() }).strict(),
  z.object({ type: z.literal('codexStorage.scan'), location: key }).strict(),
  z.object({ type: z.literal('codexStorage.release'), scan: ticket.optional(), view: ticket.optional() }).strict()
    .refine(value => !!value.scan !== !!value.view),
  z.object({ type: z.literal('codexStorage.touch'), scan: ticket.optional(), view: ticket.optional() }).strict()
    .refine(value => !!value.scan || !!value.view),
  z.object({ type: z.literal('codexStorage.review'), scan: ticket, keys: selection, days: days.optional() }).strict(),
  z.object({ type: z.literal('codexStorage.delete'), ticket }).strict(),
  z.object({ type: z.literal('codexStorage.policy'), location: key, expected: ticket.nullable(), days: days.nullable() }).strict(),
  z.object({ type: z.literal('codexStorage.keep'), scan: ticket, expected: ticket.nullable(), keys: selection, keep: z.boolean() }).strict(),
  z.object({ type: z.literal('codexStorage.progress') }).strict(),
  z.object({ type: z.literal('codexStorage.cancel'), operation: ticket }).strict(),
] as const;
export const storageResponses = {
  'codexStorage.locations': locations.extend({ view: ticket.optional() }),
  'codexStorage.scan': inventory,
  'codexStorage.release': z.null(),
  'codexStorage.touch': z.boolean(),
  'codexStorage.review': review,
  'codexStorage.delete': result,
  'codexStorage.policy': locations,
  'codexStorage.keep': locations,
  'codexStorage.progress': progress,
  'codexStorage.cancel': z.null(),
} as const;
export type StorageCommand = z.infer<(typeof storageCommands)[number]>;
export type StorageResult<C extends StorageCommand> = z.infer<(typeof storageResponses)[C['type']]>;
export type StorageLocation = z.infer<typeof location>;
export type StorageEntry = z.infer<typeof entry>;
export type StorageReason = z.infer<typeof reason>;
export type StorageScan = z.infer<typeof inventory>;
export type StorageReview = z.infer<typeof review>;
export type StorageOutcome = z.infer<typeof result>;
export type StorageProgress = z.infer<typeof progress>;
