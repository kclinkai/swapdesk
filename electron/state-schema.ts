import { constants as bufferConstants } from 'node:buffer';
import { StateValidationError } from '../shared/operation-error';
import * as z from 'zod';
import type { AppState, Provider, Settings, Usage } from '../shared/types';
import { quotaWindowsSchema } from '../shared/analytics';
import { localeSchema } from '../shared/locale';

export type StateReadFailure = 'damaged' | 'missing' | 'newer' | 'unavailable';
/** Why the saved state did not open. An older copy may replace only a damaged or missing one. */
export class StateReadError extends StateValidationError {
  /** What was read from state.json. */
  contents: Buffer | null = null;
  constructor(readonly kind: StateReadFailure, message: string, cause?: unknown) { super(message, { cause }); }
}

export const defaultSettings: Settings = { automaticUpdateChecks: true, autoDownloadUpdates: true, language: 'en', unifiedStatusline: true, accountBanner: true, sharedSkills: true, claudePath: '', codexPath: '', launchAtLogin: false, closeToTray: true, quotaAlerts: true, trayQuota: false, workAlerts: true, hideEmails: false, terminalScreenReaderMode: 'auto' };
const text = z.string();
const id = z.string().uuid();
const provider = z.enum(['claude', 'codex']);
export const timeSchema = z.number().finite().nonnegative().max(8_640_000_000_000_000);
const time = timeSchema;
const nullableTime = time.nullable();
const credit = z.object({ id: text, title: text, expiresAt: nullableTime, status: text, resetType: z.enum(['codexRateLimits', 'unknown']).optional(), source: z.enum(['server', 'manual']) }).strict();
const usage = z.object({
  windows: quotaWindowsSchema, extraUsage: z.literal(true).optional(),
  updatedAt: nullableTime, error: text.optional(),
  source: z.enum(['codex', 'claude', 'claude-work', 'manual', 'none']), resetCount: z.number().finite().nullable(), credits: z.array(credit), resetCreditDetailsProvided: z.boolean().optional(),
  codexAccess: z.object({ accountId: text.nullable(), ordinaryUsageAllowed: z.boolean().nullable(), spendControlReached: z.boolean().nullable(), rateLimitReachedType: z.enum(['rate_limit_reached', 'workspace_owner_credits_depleted', 'workspace_member_credits_depleted', 'workspace_owner_usage_limit_reached', 'workspace_member_usage_limit_reached']).nullable() }).strict().optional(),
}).strict();
export const organizationSchema = z.object({ id: text.min(1), name: text.nullable() }).strict().optional();
const providerIdentity = z.object({ connected: z.boolean(), subscription: z.boolean(), email: text.nullable(), identity: text.nullable(), organization: organizationSchema, plan: text.nullable() }).strict();

export function parseProviderIdentity(value: unknown) {
  const result = providerIdentity.safeParse(value);
  if (!result.success) throw new Error('서비스 로그인 응답 형식을 확인하지 못했습니다. 다시 조회하세요.');
  return result.data;
}
export function parseProviderUsage(value: unknown): Usage {
  const result = usage.safeParse(value);
  if (!result.success) throw new Error('서비스 사용량 응답 형식을 확인하지 못했습니다. 다시 조회하세요.');
  return result.data;
}
const schedule = z.object({ enabled: z.boolean(), model: text, nextRunAt: nullableTime, lastRunAt: nullableTime, lastWindow: text.nullable(), state: z.enum(['off', 'scheduled', 'running', 'waiting', 'error', 'uncertain']), error: text.optional() }).strict();
export const pendingRedemptionSchema = z.object({ idempotencyKey: text.min(1), creditId: text.optional(), verifyWorkspace: z.literal(true).optional() }).strict();
const account = z.object({
  id, provider, name: text, slug: text, directory: text, owned: z.boolean(), email: text.nullable(), identity: text.nullable(), organization: organizationSchema, plan: text.nullable(),
  auth: z.enum(['unknown', 'connected', 'signed-out', 'error']), authError: text.optional(), subscription: z.boolean(), createdAt: time, renewalAt: nullableTime,
  usage: usage.extend({ unreportedExhausted: quotaWindowsSchema.refine(windows => windows.every(w => w.usedPercent >= 100)).optional() }),
  schedule, browserProfile: text.optional(), manualCredits: z.array(credit),
  pendingRedemption: pendingRedemptionSchema.optional(),
}).strict();
const session = z.object({
  id, kind: z.enum(['work', 'login']), accountId: id, provider, name: text, cwd: text, nativeId: text.nullable(), transcript: text.nullable(),
  state: z.enum(['starting', 'idle', 'busy', 'stopped', 'error', 'switching']), startedAt: time, hasInput: z.boolean().optional(),
  // Legacy binding bytes stay quarantined; validBinding gates every managed Codex restart.
  codexBinding: z.unknown().optional(), error: text.optional(), archivedAt: time.optional(), switched: z.literal(true).optional(), usedAt: time.optional(), autoName: z.boolean().optional(), loginState: z.enum(['waiting', 'checking', 'complete', 'cancelled', 'error']).optional(),
}).strict();
const resumeDescriptor = z.object({ accountId: id, nativeId: text.max(128).nullable(), transcript: text.max(4096).nullable(), codexBinding: z.object({ version: z.literal(1), executionId: id, originator: text.max(128), status: z.enum(['pending', 'verified', 'blocked']), invalid: z.literal(true).optional(), error: text.max(1000).optional() }).strict().optional() }).strict();
const switchOperation = z.object({
  id, previewId: id, targetId: id, provider, revision: z.number().int().nonnegative(), createdAt: time, updatedAt: time,
  status: z.enum(['running', 'complete', 'partial', 'recovery-required']),
  entries: z.array(z.object({ sessionId: id, name: text.max(80), source: resumeDescriptor, target: resumeDescriptor.optional(), phase: z.enum(['planned', 'source-stopped', 'prepared', 'target-starting', 'completed', 'failed', 'not-attempted', 'recovery-required', 'source-restored']), error: text.max(1000).optional() }).strict()).min(1).max(64),
}).strict();
const settings = z.object({ automaticUpdateChecks: z.boolean(), autoDownloadUpdates: z.boolean(), language: localeSchema, unifiedStatusline: z.boolean(), accountBanner: z.boolean(), sharedSkills: z.boolean(), claudePath: text, codexPath: text, launchAtLogin: z.boolean(), closeToTray: z.boolean(), quotaAlerts: z.boolean(), trayQuota: z.boolean(), workAlerts: z.boolean(), hideEmails: z.boolean(), terminalScreenReaderMode: z.enum(['auto', 'on', 'off']) }).partial().strict();
const state = z.object({
  version: z.union([z.literal(1), z.literal(2)]), accounts: z.array(account), sessions: z.array(session), active: z.object({ claude: id.optional(), codex: id.optional() }).strict(),
  activities: z.array(z.object({ id, at: time, accountId: id.optional(), provider: provider.optional(), level: z.enum(['info', 'success', 'error']), title: text, detail: text.optional() }).strict()), settings,
  settingsApplication: z.object({ pending: settings, error: text.optional() }).strict().optional(),
  cliDetachment: z.object({ status: z.enum(['detaching', 'detached']), error: text.optional() }).strict().optional(),
  notifications: z.array(z.object({ id, accountId: id, kind: z.enum(['access', 'auth', 'usage', 'schedule']), message: text.min(1), at: time, read: z.boolean(), dismissed: z.boolean() }).strict()).optional(),
  switchOperations: z.array(switchOperation).max(100).optional(),
  recentProjects: z.array(z.object({ cwd: text.min(1).max(4096), lastUsedAt: time }).strict()).max(12).optional(),
  folderAccounts: z.array(z.object({ cwd: text.startsWith('/').max(4096), accountId: id }).strict()).optional(),
  scheduleUsed: z.literal(true).optional(),
  pausedStarts: z.array(id).min(1).optional(),
  interruptedWork: z.array(id).min(1).optional(),
}).strict();

// Writes with a validated provider index can defer UUID checks to indexSessions.
const indexedState = state.extend({ sessions: z.array(session.extend({ id: text, accountId: text })) });

type SessionIndex = { providers: ReadonlyMap<string, Provider>; accounts: Map<string, Provider> };
function sameSessionProviders(rows: z.infer<typeof session>[], providers: SessionIndex['providers']) {
  if (providers.size !== rows.length) return false;
  // Published IDs are unique. Matching insertion order also rules out a repeated ID replacing a missing one.
  let index = 0;
  for (const [id, provider] of providers) {
    const row = rows[index++];
    if (row.id !== id || row.provider !== provider) return false;
  }
  return true;
}
function indexSessions(rows: z.infer<typeof session>[], invalid: (path: string) => never, previous?: SessionIndex['providers']): SessionIndex {
  const matched = previous && sameSessionProviders(rows, previous) ? previous : undefined;
  const providers = new Map<string, Provider>(), accounts = new Map<string, Provider>();
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    if (!matched) {
      // Reordering or appending preserves known UUID strings, but uniqueness and providers must be rebuilt.
      if (previous && !previous.has(row.id) && !id.safeParse(row.id).success) invalid(`sessions.${index}.id`);
      if (providers.has(row.id)) invalid('sessions.id');
      providers.set(row.id, row.provider);
    }
    const provider = accounts.get(row.accountId);
    if (provider && provider !== row.provider) invalid('sessions.accountId');
    if (!provider) {
      if (previous && !id.safeParse(row.accountId).success) invalid(`sessions.${index}.accountId`);
      accounts.set(row.accountId, row.provider);
    }
  }
  return { providers: matched ?? providers, accounts };
}

const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
/** 0.3.31 and earlier could read Claude limits with the stored login. The setting and those values end here. */
function withoutStoredLoginReads(value: unknown): unknown {
  if (!record(value) || !record(value.settings) || !Array.isArray(value.accounts)) return value;
  if (!Object.hasOwn(value.settings, 'claudeUsageEnabled') && !value.accounts.some(account => record(account) && record(account.usage) && account.usage.source === 'claude-oauth')) return value;
  const { claudeUsageEnabled, ...settings } = value.settings, application = value.settingsApplication;
  const accounts = value.accounts.map(account => {
    if (!record(account) || account.provider !== 'claude' || !record(account.usage)) return account;
    const usage: Usage = { windows: [], updatedAt: null, source: 'none', resetCount: null, credits: [] };
    // Turning the setting off paused these starts. They must not send again without a new decision.
    const paused = claudeUsageEnabled !== true && record(account.schedule) && account.schedule.enabled === true && account.schedule.state !== 'running';
    return { ...account, usage, ...(paused ? { schedule: { ...account.schedule as object, enabled: false, state: 'error', nextRunAt: null, error: '일시 정지된 자동 개시를 껐습니다. 이제 공식 Claude Code로 한도를 확인합니다. 계속 쓰려면 다시 켜세요.' } } : {}) };
  });
  const { settingsApplication: _, ...rest } = value;
  if (!record(application) || !record(application.pending)) return { ...value, settings, accounts };
  const { claudeUsageEnabled: __, ...pending } = application.pending;
  return { ...rest, settings, accounts, ...(Object.keys(pending).length ? { settingsApplication: { ...application, pending } } : {}) };
}

export function parseStoredState(value: unknown, operation: 'read' | 'write' = 'read'): AppState {
  return validate(value, operation).data;
}

// A field that one shape rejects can belong to another shape of this version.
const unknownToAll = (shapes: z.core.$ZodIssue[][]) => {
  const [first, ...others] = shapes.map(issues => issues.flatMap(issue => issue.code === 'unrecognized_keys' ? issue.keys : []));
  return first?.find(key => others.every(keys => keys.includes(key)));
};
/** The first part that only a newer version can have written: a higher version number, or added fields while every known one is valid. */
export function newerPart(value: unknown, issues: z.core.$ZodIssue[], version = 2): string | undefined {
  if (record(value) && Number.isInteger(value.version) && value.version as number > version) return 'version';
  const added = issues.flatMap(issue => {
    const key = issue.code === 'unrecognized_keys' ? issue.keys[0]
      : issue.code === 'invalid_union' && issue.errors.some(errors => newerPart(undefined, errors)) ? unknownToAll(issue.errors) : undefined;
    return key === undefined ? [] : [[...issue.path, key].join('.')];
  });
  return added.length === issues.length ? added[0] : undefined;
}

function validate(value: unknown, operation: 'read' | 'write', history?: { providers?: SessionIndex['providers']; serialized?: SessionIndex }) {
  const result = (history?.providers ? indexedState : state).safeParse(operation === 'read' ? withoutStoredLoginReads(value) : value);
  const invalid = (path: string): never => {
    throw operation === 'read' ? new StateReadError('damaged', `저장된 데이터에 잘못된 값이 있습니다 (${path}).`)
      : new StateValidationError(`저장할 데이터 형식을 확인할 수 없습니다 (${path}). 기존 state.json을 보존했습니다.`);
  };
  if (!result.success) {
    const { issues } = result.error, [first] = issues;
    const added = operation === 'read' && newerPart(value, issues);
    if (added) throw new StateReadError('newer', `저장된 데이터에 이 버전이 모르는 항목이 있습니다 (${added}).`);
    invalid(first?.path.join('.') || 'state');
  }
  const parsed = result.data!;
  const accounts = new Map(parsed.accounts.map(a => [a.id, a]));
  if (accounts.size !== parsed.accounts.length) invalid('accounts.id');
  const sessions = history?.serialized ?? indexSessions(parsed.sessions, invalid, history?.providers);
  if (new Set(parsed.activities.map(a => a.id)).size !== parsed.activities.length) invalid('activities.id');
  if (new Set(parsed.notifications?.map(n => n.id)).size !== (parsed.notifications?.length ?? 0)) invalid('notifications.id');
  if (new Set(parsed.notifications?.map(n => `${n.accountId}:${n.kind}`)).size !== (parsed.notifications?.length ?? 0)) invalid('notifications.kind');
  for (const n of parsed.notifications ?? []) if (!accounts.has(n.accountId)) invalid('notifications.accountId');
  for (const [accountId, provider] of sessions.accounts) if (accounts.get(accountId)?.provider !== provider) invalid('sessions.accountId');
  for (const p of ['claude', 'codex'] as const) if (parsed.active[p] && accounts.get(parsed.active[p]!)?.provider !== p) invalid(`active.${p}`);
  if (parsed.version === 1 && (parsed.switchOperations !== undefined || parsed.recentProjects !== undefined || parsed.folderAccounts !== undefined || parsed.scheduleUsed !== undefined || parsed.pausedStarts !== undefined || parsed.interruptedWork !== undefined || parsed.sessions.some(row => row.archivedAt !== undefined))) invalid('version');
  if (new Set(parsed.switchOperations?.map(item => item.id)).size !== (parsed.switchOperations?.length ?? 0)) invalid('switchOperations.id');
  if (new Set(parsed.switchOperations?.map(item => item.previewId)).size !== (parsed.switchOperations?.length ?? 0)) invalid('switchOperations.previewId');
  for (const item of parsed.switchOperations ?? []) {
    if (accounts.get(item.targetId)?.provider !== item.provider || new Set(item.entries.map(entry => entry.sessionId)).size !== item.entries.length) invalid('switchOperations.targetId');
    for (const entry of item.entries) {
      if (sessions.providers.get(entry.sessionId) !== item.provider || accounts.get(entry.source.accountId)?.provider !== item.provider || (entry.target && entry.target.accountId !== item.targetId)) invalid('switchOperations.entries');
    }
    if (item.status === 'complete' && item.entries.some(entry => !['completed', 'source-restored'].includes(entry.phase))) invalid('switchOperations.status');
  }
  if (new Set(parsed.recentProjects?.map(item => item.cwd)).size !== (parsed.recentProjects?.length ?? 0)) invalid('recentProjects.cwd');
  if (new Set(parsed.folderAccounts?.map(item => item.cwd)).size !== (parsed.folderAccounts?.length ?? 0)) invalid('folderAccounts.cwd');
  for (const item of parsed.folderAccounts ?? []) if (!accounts.has(item.accountId)) invalid('folderAccounts.accountId');
  if (new Set(parsed.pausedStarts).size !== (parsed.pausedStarts?.length ?? 0) || parsed.pausedStarts?.some(id => !accounts.has(id))) invalid('pausedStarts');
  if (new Set(parsed.interruptedWork).size !== (parsed.interruptedWork?.length ?? 0)) invalid('interruptedWork');
  const data = { ...parsed, settings: { ...defaultSettings, ...parsed.settings, language: parsed.settings.language ?? 'ko' } } as AppState;
  return { data, sessions };
}

export function serializeStoredState(value: AppState): string {
  parseStoredState(value, 'write');
  let bytes: string;
  let serialized: unknown;
  try { bytes = JSON.stringify(value); serialized = JSON.parse(bytes); }
  catch { throw new StateValidationError('데이터를 직렬화하지 못했습니다. 기존 state.json을 보존했습니다.'); }
  parseStoredState(serialized, 'write');
  return bytes;
}

// A changed row must parse in isolation on both sides. Separators only
// suggest boundaries: every character outside the row must match as well.
function reusableHistory(history: string, prefix: Buffer, index: SessionIndex) {
  const prior = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(prefix);
  if (history === prior) return { chunks: [prefix], index };
  if (!prior.endsWith(']') || !history.endsWith(']')) return;
  // A single append replaces only the final ASCII bracket. Parse the whole
  // addition independently, including any changes made by serialization hooks.
  if (history[prior.length - 1] === ',' && history.slice(0, prior.length - 1) === prior.slice(0, -1)) {
    const tail = history.slice(prior.length - 1);
    let row: z.infer<typeof session>;
    try { row = session.parse(JSON.parse(tail.slice(1, -1))); }
    catch { return; }
    const owner = index.accounts.get(row.accountId);
    if (index.providers.has(row.id) || (owner && owner !== row.provider)) return;
    // A failed or superseded write must leave the published index intact.
    const providers = new Map(index.providers).set(row.id, row.provider);
    const accounts = new Map(index.accounts).set(row.accountId, row.provider);
    return { chunks: [prefix.subarray(0, -1), Buffer.from(tail)], index: { providers, accounts } };
  }
  const separator = '},{"id":"';
  const boundary = prior.lastIndexOf(separator);
  if (boundary < 0) return;
  let start = boundary + 2, end = prior.length - 1;
  // Compare whole slices so V8 can use bulk equality for long matching runs.
  if (history.slice(0, start) !== prior.slice(0, start)) {
    const limit = Math.min(prior.length, history.length), chunk = 8192;
    let diff = 0;
    while (diff + chunk <= limit && history.slice(diff, diff + chunk) === prior.slice(diff, diff + chunk)) diff += chunk;
    while (diff < limit && prior.charCodeAt(diff) === history.charCodeAt(diff)) diff++;
    // Adding a final field first differs at the old closing brace itself.
    const previous = prior.lastIndexOf(separator, diff - 1);
    start = previous < 0 ? '{"sessions":['.length : previous + 2;
    end = prior.indexOf(separator, diff) + 1;
    if (start > diff || end <= diff) return;
  }
  const nextEnd = history.length - (prior.length - end);
  if (nextEnd <= start || history.slice(nextEnd) !== prior.slice(end)) return;
  try {
    const before = session.safeParse(JSON.parse(prior.slice(start, end)));
    const after = session.safeParse(JSON.parse(history.slice(start, nextEnd)));
    if (!before.success || !after.success) return;
    const a = before.data, b = after.data;
    // The published index summarizes precisely these fields.
    if (a.id !== b.id || a.provider !== b.provider || a.accountId !== b.accountId) return;
  } catch { return; }
  // Count UTF-8 bytes from the nearer edge so a new session at the end
  // still avoids scanning the entire history.
  const offset = start < prior.length / 2 ? Buffer.byteLength(prior.slice(0, start))
    : prefix.length - Buffer.byteLength(prior.slice(start));
  return { index, chunks: [prefix.subarray(0, offset), Buffer.from(history.slice(start, nextEnd)),
    prefix.subarray(offset + Buffer.byteLength(prior.slice(start, end)))] };
}

type PrivateEdit = { revision: symbol; before: AppState['sessions'][number]; after: AppState['sessions'][number] };
type PrivateRemoval = { revision: symbol; total: number; removed: ReadonlySet<number>; remaining: AppState['sessions'] };

function utf16Length(bytes: Buffer, start: number, end: number) {
  let count = 0;
  for (let i = start; i < end; i++) {
    const byte = bytes[i];
    if ((byte & 0xc0) === 0x80) continue;
    count += byte >= 0xf0 ? 2 : 1;
  }
  return count;
}

function privateRemovalChange(prefix: Buffer, removal: PrivateRemoval) {
  if (removal.removed.size === 0) {
    return { chunks: [prefix], index: undefined, length: undefined as number | undefined };
  }
  if (removal.remaining.length === 0) {
    return {
      chunks: [Buffer.from('{"sessions":[]')],
      index: { providers: new Map<string, Provider>(), accounts: new Map<string, Provider>() },
      length: '{"sessions":[]'.length,
    };
  }
  const sessionsPrefix = Buffer.from('{"sessions":[');
  if (prefix.length < 14 || prefix.compare(sessionsPrefix, 0, 13, 0, 13) !== 0 || prefix[prefix.length - 1] !== 0x5d) return;
  const limit = prefix.length - 1;
  const runs: [number, number][] = [];
  let count = 0, runStart = -1, runEnd = -1, i = 13;
  while (i < limit) {
    if (count > 0) {
      if (prefix[i] !== 0x2c) return;
      i++;
    }
    if (i >= limit || prefix[i] !== 0x7b) return;
    const elemStart = i;
    let depth = 0, inString = false, escaped = false;
    while (i < limit) {
      const byte = prefix[i++];
      if (inString) {
        if (escaped) escaped = false;
        else if (byte === 0x5c) escaped = true;
        else if (byte === 0x22) inString = false;
      } else if (byte === 0x22) {
        inString = true;
      } else if (byte === 0x7b || byte === 0x5b) {
        depth++;
      } else if (byte === 0x7d || byte === 0x5d) {
        depth--;
        if (depth === 0) break;
      }
    }
    if (depth !== 0 || inString) return;
    const elemEnd = i;
    const keep = !removal.removed.has(count);
    count++;
    if (keep) {
      if (runStart < 0) runStart = elemStart;
      runEnd = elemEnd;
    } else if (runStart >= 0) {
      runs.push([runStart, runEnd]);
      runStart = -1;
    }
  }
  if (runStart >= 0) runs.push([runStart, runEnd]);
  if (count !== removal.total || count - removal.removed.size !== removal.remaining.length) return;
  const comma = Buffer.from(',');
  const chunks: Buffer[] = [sessionsPrefix];
  let length = sessionsPrefix.length;
  for (let r = 0; r < runs.length; r++) {
    if (r > 0) { chunks.push(comma); length += 1; }
    const [start, end] = runs[r];
    chunks.push(prefix.subarray(start, end));
    length += utf16Length(prefix, start, end);
  }
  chunks.push(Buffer.from(']'));
  length += 1;
  const providers = new Map<string, Provider>(), accounts = new Map<string, Provider>();
  for (const row of removal.remaining) {
    providers.set(row.id, row.provider);
    accounts.set(row.accountId, row.provider);
  }
  return { chunks, index: { providers, accounts }, length };
}

function privateRowChange(prefix: Buffer, edit: PrivateEdit) {
  const { before, after } = edit;
  if (before.id !== after.id || before.accountId !== after.accountId || before.provider !== after.provider ||
      !session.safeParse(after).success) return;
  // Bound the two transient row buffers. Oversized legacy fields use the
  // normal encoder and never allocate a second full-history index.
  const limit = 64 * 1024;
  let oldText: string, nextText: string;
  try {
    oldText = JSON.stringify(before);
    if (Buffer.byteLength(oldText) > limit) return;
    nextText = JSON.stringify(after);
    if (Buffer.byteLength(nextText) > limit) return;
  } catch { throw new StateValidationError('데이터를 직렬화하지 못했습니다. 기존 state.json을 보존했습니다.'); }
  const old = Buffer.from(oldText), start = prefix.indexOf(old);
  // The exact old row occurs in this canonical revision. An opaque binding
  // could contain a second copy, so ambiguous matches require full encoding.
  if (start < 0 || prefix.lastIndexOf(old) !== start) return;
  const end = start + old.length;
  const beforeByte = start > 0 ? prefix[start - 1] : 0, afterByte = prefix[end];
  if ((beforeByte !== 0x5b && beforeByte !== 0x2c) || (afterByte !== 0x2c && afterByte !== 0x5d)) return;
  const replacement = Buffer.from(nextText);
  return { chunks: [prefix.subarray(0, start), replacement, prefix.subarray(end)],
    chars: nextText.length - oldText.length, bytes: replacement.length - old.length };
}

// Only the published, validated UTF-8 prefix is eligible for reuse. It shares the
// Store's original bytes, not another copy of every session or transcript path.
export class StoredStateEncoder {
  constructor(private readonly privateRevision?: (sessions: AppState['sessions']) => symbol | undefined,
    private readonly privateEdit?: (sessions: AppState['sessions']) => PrivateEdit | undefined,
    private readonly privateRemoval?: (sessions: AppState['sessions']) => PrivateRemoval | undefined) {}
  private previous?: { prefix: Buffer; index: SessionIndex; revision?: symbol; length?: number };

  bindPrivateRevision(revision: symbol) {
    if (this.previous && this.previous.length !== undefined) this.previous.revision = revision;
  }

  decodePublished(bytes: Buffer) {
    let text: string, value: unknown;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      value = JSON.parse(text);
    } catch { throw new StateReadError('damaged', bytes.length ? '저장된 데이터의 형식이 깨졌습니다 (state.json).' : '저장된 데이터가 비어 있습니다 (state.json).'); }
    const { data, sessions: index } = validate(value, 'read');
    this.previous = undefined;
    if (data.version === 2 && data.sessions.length >= 128 && text.startsWith('{"sessions":[')) {
      // Verify the entire suffix from the parsed file. Searching for an array
      // terminator could associate a duplicate sessions key with the wrong index.
      const { sessions, ...rest } = value as AppState;
      try {
        const suffix = ',' + JSON.stringify(rest).slice(1);
        if (text.endsWith(suffix)) {
          const prefix = bytes.subarray(0, bytes.length - Buffer.byteLength(suffix));
          this.previous = { prefix, index, length: text.length - suffix.length };
        }
      } catch { /* A readable file need not be serializable in the preferred layout. */ }
    }
    return { value, data };
  }

  encode(value: AppState) {
    const revision = this.privateRevision?.(value.sessions);
    const saved = this.previous;
    const edit = revision && saved?.revision && saved.revision !== revision ? this.privateEdit?.(value.sessions) : undefined;
    const change = edit && saved && edit.revision === saved.revision ? privateRowChange(saved.prefix, edit) : undefined;
    const removal = !change && revision && saved?.revision && saved.revision !== revision ? this.privateRemoval?.(value.sessions) : undefined;
    const pruned = removal && saved && removal.revision === saved.revision ? privateRemovalChange(saved.prefix, removal) : undefined;
    if (revision && saved && (saved.revision === revision || change || pruned) && saved.length !== undefined) {
      const length = pruned ? (pruned.length ?? saved.length) : saved.length + (change?.chars ?? 0);
      const index = pruned?.index ?? saved.index;
      const { sessions, ...rest } = value;
      validate({ ...rest, sessions: [] }, 'write', { serialized: index });
      let fields: string, metadata: unknown;
      try {
        fields = ',' + JSON.stringify(rest).slice(1);
        if (length + fields.length > bufferConstants.MAX_STRING_LENGTH) throw RangeError();
        metadata = JSON.parse('{"sessions":[]' + fields);
      } catch { throw new StateValidationError('데이터를 직렬화하지 못했습니다. 기존 state.json을 보존했습니다.'); }
      validate(metadata, 'write', { serialized: index });
      const chunks = pruned ? pruned.chunks : (change?.chunks ?? [saved.prefix]);
      const fieldsBytes = Buffer.from(fields);
      const bytes = Buffer.concat([...chunks, fieldsBytes]);
      const prefix = bytes.subarray(0, bytes.length - fieldsBytes.length);
      return { bytes, published: () => {
        this.previous = value.sessions.length >= 128 ? { index, revision, length, prefix } : undefined;
      } };
    }
    if (!Array.isArray(value.sessions) || value.sessions.length < 128 || 'toJSON' in value) {
      return { bytes: Buffer.from(serializeStoredState(value)), published: () => { this.previous = undefined; } };
    }
    // Check the live objects even when non-JSON values would serialize away.
    const providers = validate(value, 'write', { providers: this.previous?.index.providers }).sessions.providers;
    const { sessions, ...rest } = value;
    let bytes: Buffer, prefix: Buffer, serialized: unknown;
    let index: SessionIndex | undefined, length: number | undefined;
    try {
      const history = JSON.stringify({ sessions }).slice(0, -1);
      length = history.length;
      const fields = ',' + JSON.stringify(rest).slice(1);
      // Startup decodes the entire file as one string. Keep that size check
      // even when the two parts will be encoded separately.
      const text = history + fields;
      // Strict UTF-8 decoding preserves every character, including a BOM. An
      // exact match lets us copy the verified prefix without encoding it again.
      const previous = this.previous;
      const reuse = previous && reusableHistory(history, previous.prefix, previous.index);
      if (reuse) {
        bytes = Buffer.concat([...reuse.chunks, Buffer.from(fields)]);
        prefix = bytes.subarray(0, bytes.length - Buffer.byteLength(fields));
        // Only v2 permits archived rows. A serialized v1 must check the full
        // array, even if the live rows had no archivedAt before serialization.
        const metadata = JSON.parse('{"sessions":[]' + fields);
        if (metadata.version === 2) {
          index = reuse.index;
          serialized = metadata;
        } else serialized = JSON.parse(text);
      } else {
        bytes = Buffer.from(text);
        prefix = bytes.subarray(0, bytes.length - Buffer.byteLength(fields));
        serialized = JSON.parse(text);
      }
    } catch {
      throw new StateValidationError('데이터를 직렬화하지 못했습니다. 기존 state.json을 보존했습니다.');
    }
    // Every other field and all references are checked again after serialization.
    const checked = validate(serialized, 'write', { serialized: index, providers });
    return { bytes, published: () => { this.previous = { prefix, index: checked.sessions, revision, length }; } };
  }
}
