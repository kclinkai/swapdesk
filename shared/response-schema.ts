import { RelayOperationError } from './operation-error';
import { workspaceCopySidesSchema } from './workspace-copy';
import { workspaceGoalSidesSchema } from './workspace-goal';
import { appUpdateSchema } from './app-updates';
import * as z from 'zod';
import { parseStoredState, defaultSettings, organizationSchema } from '../electron/state-schema';
import { DEVICE_LIMITS, deviceWireSchema, deviceWorkSchema } from './devices';
import { cliSettingsViewSchema } from './cli-settings';
import { analyticsReportSchema } from './analytics';
import { priceViewSchema } from './pricing';
import { terminalBufferLimit } from './terminal-control';
import type { AppEvent, Command, CommandResult, Snapshot } from './types';
import { storageResponses } from './codex-storage';
import { rebuildReportSchema, recordProblemSchema } from './state-records';
import { conversationId } from './conversation-id';
import { pastConversationsSchema } from './past-conversations';
import { quotaForecastSchema } from './quota-forecast';

const text = z.string();
const id = text.uuid();
const time = z.number().finite().nonnegative();
const integer = time.int();
const terminalBuffer = z.object({
  data: text.max(terminalBufferLimit), sequence: integer, generation: integer.positive().optional(), modes: text.max(128).regex(/^(?:\x1b\[\?\d{1,4}[hl])+$/).optional(),
  replyRanges: z.array(z.tuple([integer, integer])).min(1).max(terminalBufferLimit / 2).optional(),
}).strict().refine(({ replyRanges, data, generation }) => !replyRanges || generation !== undefined &&
  replyRanges.every(([start, end], index) => end <= data.length && end - start >= 2 && (!index || replyRanges[index - 1][1] < start)));
const provider = z.enum(['claude', 'codex']);
const sessionState = z.enum(['starting', 'idle', 'busy', 'stopped', 'error', 'switching']);
const refreshRow = z.object({ accountId: id, error: text.optional() }).strict();
const refreshReport = z.object({ results: z.array(z.discriminatedUnion('status', [
  refreshRow.extend({ status: z.enum(['success', 'error']) }),
  refreshRow.extend({ status: z.literal('skipped'), reason: z.enum(['login', 'unchecked', 'busy', 'unavailable', 'startup']).optional() }),
])) }).strict();
const errorSchema = z.object({ code: z.enum(['auth', 'cli-unavailable', 'unsupported', 'conflict', 'capacity', 'uncertain', 'storage', 'recovery', 'invalid', 'failed']), message: text.min(1).max(4096), retryable: z.boolean() }).strict();
const envelope = z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), value: z.unknown() }).strict().refine(value => Object.hasOwn(value, 'value')), z.object({ ok: z.literal(false), error: errorSchema }).strict()]);
const shell = z.enum(['zsh', 'bash', 'fish']);
const separation = z.object({ status: z.enum(['connected', 'detaching', 'detached', 'unavailable']), portableRoots: z.array(z.object({ provider, directory: text.min(1) }).strict()).max(2), linkedAccounts: integer, error: text.optional(), warnings: z.array(z.object({ accountId: id, field: text.min(1) }).strict()).optional() }).strict();
const devices = z.object({ configStatus: z.enum(['ready', 'invalid']), enabled: z.boolean(), id, name: text, address: text, port: integer.max(65535), addresses: z.array(text), listening: z.boolean(), error: text.optional(), omittedRoutes: integer.optional(), pendingPair: z.object({ attempt:id, requiresPairing:z.boolean(), address: text, port: integer.max(65535), expiresAt: time.nullable() }).strict().optional(), pairing: z.object({ code: text, expiresAt: time }).strict().nullable(), pairingBlocked: z.literal(true).optional(), peers: z.array(z.object({ id, name: text, address: text, port: integer.max(65535), group: z.boolean().optional(), requiresPairing:z.boolean().optional() }).strict()), viewers: z.array(z.object({ id, name: text, createdAt: time,requiresPairing:z.boolean().optional() }).strict()), devices: z.array(z.object({ id, name: text, local: z.boolean(), online: z.boolean(), fetchedAt: time.nullable(), error: text.optional(), data: deviceWireSchema.optional(), via: text.optional() }).strict()) }).strict();
const cliStatus = z.object({ available: z.boolean(), path: text, version: text.optional(), reason: text.optional(), unsupported: z.boolean().optional(), blocked: z.record(id, z.object({ kind: z.enum(['record', 'folder']), reason: text.min(1) }).strict()).optional() }).strict();
const switchStage = z.union([
  z.object({ kind: z.literal('waiting'), for: z.enum(['switch', 'schedule', 'account', 'work']), accountId: id.optional() }).strict(),
  z.object({ kind: z.enum(['checking', 'moving']) }).strict(),
]);
const runtime = {
  sessionCache: z.object({
    id, size: integer.positive(), omitted: z.boolean(),
    change: z.object({ baseId: id, id, index: integer }).strict().optional(),
  }).strict().optional(),
  refreshProgress: z.object({ processed: integer, total: integer.positive() }).strict()
    .refine(progress => progress.processed <= progress.total).optional(),
  updates: appUpdateSchema,
  appVersion: text.min(1), storageCapacity: z.object({ bytes: integer, maxBytes: integer.positive().nullable(), reservedBytes: integer, availableBytes: integer.nullable() }).strict(), storageError: text.optional(), devices,
  recordProblems: z.array(recordProblemSchema).optional(), cli: z.object({ claude: cliStatus, codex: cliStatus }).strict(), home: text, dataDirectory: text, earlierData: text.optional(),
  appearance: z.object({ mode: z.enum(['dark', 'light', 'system']), density: z.enum(['compact', 'comfortable', 'spacious']), reduceMotion: z.boolean(), css: text, digest: text, error: text.optional(), recovery: z.enum(['save', 'restart']).optional(), savedWithWarning: z.boolean().optional() }).strict(),
  terminalIntegration: z.object({ installed: z.boolean(), registered: z.boolean().optional(), shells: z.array(shell), defaultShell: shell, bin: text, error: text.optional(), recoveryRequired: z.boolean().optional(), checking: z.boolean().optional(), routing: z.enum(['managed', 'native', 'mixed']).optional(), routingByProvider: z.object({ claude: z.enum(['managed', 'native']), codex: z.enum(['managed', 'native']) }).strict().optional(), nativeCommands: z.object({ claude: text.optional(), codex: text.optional() }).strict().optional(), nativeDisableCommand: text.optional(), shellFiles: z.object({ zsh: z.array(text), bash: z.array(text), fish: z.array(text) }).strict().optional() }).strict(),
  cliSeparation: separation,
  skillLinks: z.array(z.object({ accountId: id, checking: z.literal(true).optional(), status: z.enum(['shared', 'local', 'conflict']), error: text.optional(), backup: text.optional() }).strict()), terminalAccessibilitySupported: z.boolean(), terminalGenerations: z.record(id, integer.positive()).optional(), refreshingAccountIds: z.array(id),
  switches: z.array(z.object({ id, kind: z.enum(['preview', 'move', 'restore']), targetId: id, sessionIds: z.array(id).max(64), stage: switchStage }).strict()).optional(),
  waitingSessions: z.array(id).optional(),
  emptySessions: z.array(id).optional(),
  backgroundWork: z.array(z.object({ accountId: id, jobs: z.array(z.object({ id: text.min(1), nativeIds: z.array(conversationId) }).strict()).optional() }).strict()).optional(),
  convertingUsage: z.literal(true).optional(),
  externalWork: z.array(deviceWorkSchema).max(DEVICE_LIMITS.work).optional(),
};
const stateKeys = ['version', 'accounts', 'sessions', 'active', 'activities', 'settings', 'settingsApplication', 'cliDetachment', 'notifications', 'switchOperations', 'recentProjects', 'folderAccounts', 'scheduleUsed', 'pausedStarts', 'interruptedWork'];
const runtimeSchema = z.object(runtime).strict();
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid response');
  return value as Record<string, unknown>;
}
export function validateSnapshot(value: unknown) {
  const object = record(value);
  const state = Object.fromEntries(stateKeys.filter(key => Object.hasOwn(object, key)).map(key => [key, object[key]]));
  const parsed = parseStoredState(state);
  const extras = Object.fromEntries(Object.entries(object).filter(([key]) => !stateKeys.includes(key)));
  const { sessionCache } = runtimeSchema.parse(extras);
  if (sessionCache) {
    const { change } = sessionCache;
    if (!sessionCache.omitted && (change || sessionCache.size !== parsed.sessions.length)) throw new Error('invalid session count');
    if (sessionCache.omitted) {
      const referenced = new Set(parsed.switchOperations?.flatMap(operation => operation.entries.map(entry => entry.sessionId)));
      if (change) {
        const row = parsed.sessions.find(session => session.id === change.id);
        if (change.baseId === sessionCache.id || change.index >= sessionCache.size || row?.kind !== 'work' || row.loginState || row.state === 'switching') throw new Error('invalid session change');
        referenced.add(change.id);
      }
      if (parsed.sessions.length > sessionCache.size || parsed.sessions.length !== referenced.size) throw new Error('invalid session references');
    }
  }
  return value;
}
const empty = { version: 2, accounts: [], sessions: [], active: {}, activities: [], settings: defaultSettings };
function validateAccount(value: unknown) { parseStoredState({ ...empty, accounts: [value] }); return value; }
function validateSession(value: unknown) {
  const session = record(value);
  // Full durable session schema and references are checked with an independently valid synthetic account.
  const account = { id: session.accountId, provider: session.provider, name: '', slug: '', directory: '', owned: true, email: null, identity: null, plan: null, auth: 'unknown', subscription: false, createdAt: 0, renewalAt: null, usage: { windows: [], updatedAt: null, source: 'none', resetCount: null, credits: [] }, schedule: { enabled: false, model: '', nextRunAt: null, lastRunAt: null, lastWindow: null, state: 'off' }, manualCredits: [] };
  parseStoredState({ ...empty, accounts: [account], sessions: [value] }); return value;
}
const descriptor = z.object({ accountId: id, nativeId: text.nullable(), transcript: text.nullable(), codexBinding: z.unknown().optional() }).strict();
const operation = z.object({ id, previewId: id, targetId: id, provider, revision: integer, createdAt: time, updatedAt: time, status: z.enum(['running', 'complete', 'partial', 'recovery-required']), entries: z.array(z.object({ sessionId: id, name: text.max(80), source: descriptor, target: descriptor.optional(), phase: z.enum(['planned', 'source-stopped', 'prepared', 'target-starting', 'completed', 'failed', 'not-attempted', 'recovery-required', 'source-restored']), error: text.max(1000).optional() }).strict()).min(1).max(64) }).strict().refine(value => new Set(value.entries.map(entry => entry.sessionId)).size === value.entries.length && value.entries.every(entry => (!entry.target || entry.target.accountId === value.targetId) && (value.status !== 'complete' || ['completed', 'source-restored'].includes(entry.phase))));
const stamp = z.object({ dev: text, ino: text, volume: z.string().uuid().optional(), digest: text, metadata: text, mode: integer, uid: integer, gid: integer, flags: integer, nlink: integer, size: integer, ctimeNs: text }).strict();
const recovery = z.object({ revision: text, transactions: z.array(z.object({ id: text, phase: z.enum(['preparing', 'prepared', 'applying', 'files-ready', 'config-attempted', 'committed', 'rolling-back', 'rolled-back', 'conflict', 'resolved']), error: text.optional(), recoverable: z.boolean(), choices: z.array(z.enum(['restore-original', 'keep-current'])), files: z.array(z.object({ path: text, retained: text.nullable(), snapshot: text.nullable(), current: stamp.nullable(), original: stamp.nullable(), retainedState: stamp.nullable() }).strict()) }).strict()) }).strict();
export function unwrapCommandResult<C extends Command>(command: C, response: unknown, knownSessions?: unknown): CommandResult<C> {
  const parsed = envelope.safeParse(response);
  if (!parsed.success) throw new RelayOperationError({ code: 'invalid', message: '앱 응답 형식을 확인하지 못했습니다. 다시 시도하세요.', retryable: true });
  if (!parsed.data.ok) throw new RelayOperationError(parsed.data.error);
  const value = parsed.data.value;
  try {
    if (Object.hasOwn(storageResponses, command.type)) {
      storageResponses[command.type as keyof typeof storageResponses].parse(value);
    } else switch (command.type) {
      case 'analytics.forecast': z.array(quotaForecastSchema).parse(value); break;
      case 'analytics.prices.get': case 'analytics.prices.update': priceViewSchema.parse(value); break;
      case 'analytics.get': case 'analytics.collect': analyticsReportSchema.parse(value); break;
      case 'analytics.export': text.max(4096).nullable().parse(value); break;
      case 'cliSettings.get': case 'cliSettings.update': case 'cliSettings.account': case 'cliSettings.resolve': case 'cliSettings.follow': cliSettingsViewSchema.parse(value); break;
      case 'account.folders': z.object({ original: z.literal(true).optional(), create: text.min(1).optional(), removed: z.array(z.object({ id, directory: text.min(1) }).strict()) }).strict().parse(value); break;
      case 'account.folders.inspect': z.object({ revision: text.regex(/^[a-f0-9]{64}$/), connected: z.boolean(), email: text.nullable(), organization: organizationSchema }).strict().parse(value); break;
      case 'account.add': {
        const { settingsMissing, settingsReplaced, ...account } = record(value);
        z.literal(true).optional().parse(settingsMissing); z.array(text).optional().parse(settingsReplaced); validateAccount(account); break;
      }
      case 'account.login': case 'session.start': case 'session.restart': validateSession(value); break;
      case 'session.switch.preview': z.object({ id, revision: text.min(1), targetId: id, expiresAt: time, sessions: z.array(z.object({ id, name: text, cwd: text, accountId: id, state: sessionState, eligible: z.boolean(), reason: text.optional() }).strict()).max(64) }).strict().parse(value); break;
      case 'session.switch.execute': case 'session.switch.retry': case 'session.switch.recover': operation.nullable().parse(value); break;
      case 'session.switch.cancel': z.boolean().parse(value); break;
      case 'accounts.refresh': refreshReport.parse(value); break;
      case 'record.rebuild': rebuildReportSchema.parse(value); break;
      case 'account.permissions.preview': z.object({ revision: text.min(1), summary: z.array(text) }).strict().parse(value); break;
      case 'account.workspace.inspect': z.object({ revision: text.regex(/^[a-f0-9]{64}$/), incomplete: z.boolean().optional(), originals: text.min(1).optional(), conflicts: z.array(z.object({ path: text.min(1), original: text.min(1), shared: text.min(1), missingShared: z.boolean().optional(), kind: z.enum(['file', 'transcript', 'goal']).optional(), goal: workspaceGoalSidesSchema.optional(), copies: workspaceCopySidesSchema.optional() }).strict()) }).strict().parse(value); break;
      case 'account.reconnect.preview': z.object({ revision: text.min(1), directory: text, identity: text, backup: z.object({ directory: text.min(1), files: z.number().int().nonnegative(), differences: z.number().int().nonnegative() }).strict().optional(), shared: z.array(z.object({ directory: text.min(1), conversations: integer, missing: integer }).strict()).optional(), accounts: z.array(z.object({ name: text, error: text.optional() }).strict()).optional(), terminal: z.literal(true).optional() }).strict().parse(value); break;
      case 'directory.pick': case 'folder.resolve': case 'cli.choose': case 'account.webProfile': text.nullable().parse(value); break;
      case 'clipboard.read': text.parse(value); break;
      case 'conversation.list': pastConversationsSchema.parse(value); break;
      case 'session.buffer': terminalBuffer.parse(value); break;
      case 'terminal.recovery.inspect': recovery.parse(value); break;
      case 'separation.inspect': separation.extend({ revision: text.regex(/^[a-f0-9]{64}$/) }).parse(value); break;
      case 'separation.reconnect.preview': separation.extend({ revision: text.regex(/^[a-f0-9]{64}$/), altered: z.array(z.object({ directory: text.min(1), reason: text.min(1) }).strict()) }).parse(value); break;
      case 'separation.reconnect.apply': case 'app.restart': case 'conversation.close': case 'link.open': case 'clipboard.copy': case 'terminal.nativeQuit': case 'terminal.copyActivation': case 'terminal.copyCommand': case 'separation.copyCommand': case 'session.input': case 'session.resize': case 'session.loginCode': case 'session.folder': case 'session.prepare': z.null().parse(value); break;
      default: {
        validateSnapshot(value);
        const cache = (value as Snapshot).sessionCache;
        if (cache?.omitted && (command.type === 'snapshot' || (cache.change?.baseId ?? cache.id) !== knownSessions)) throw new Error('unknown session revision');
      }
    }
  } catch (error) {
    // Name the field, never its value: a response can hold account data or terminal output.
    console.error(`SwapDesk rejected the ${command.type} response:`, error instanceof z.ZodError
      ? error.issues.slice(0, 5).map(({ path, code }) => `${path.join('.')} (${code})`).join(', ') : (error as Error).message);
    throw new RelayOperationError({ code: 'invalid', message: '앱 응답 형식을 확인하지 못했습니다. 다시 조회하세요.', retryable: true });
  }
  return value as CommandResult<C>;
}
const stateEvent = z.object({ type: z.literal('state'), snapshot: z.unknown() }).strict();
const visibilityEvent = z.object({ type: z.literal('visibility'), visible: z.boolean() }).strict();
const creditReminderEvent = z.object({ type: z.literal('show-expiring-credits') }).strict();
const showAccountsEvent = z.object({ type: z.literal('show-accounts') }).strict();
const openSettingsEvent = z.object({ type: z.literal('open-settings') }).strict();
const openQuickJumpEvent = z.object({ type: z.literal('open-quick-jump') }).strict();
const newSessionEvent = z.object({ type: z.literal('new-session') }).strict();
const openHelpEvent = z.object({ type: z.literal('open-help') }).strict();
const refreshAllEvent = z.object({ type: z.literal('refresh-all') }).strict();
const openSessionEvent = z.object({ type: z.literal('open-session'), id }).strict();
const openAccountEvent = z.object({ type: z.literal('open-account'), id }).strict();
const openTerminalIntegrationEvent = z.object({ type: z.literal('open-terminal-integration') }).strict();
const terminalEvent = z.object({ type: z.literal('terminal'), id, data: text, sequence: integer, generation: integer.positive().optional() }).strict();
export const appEventSchema = z.discriminatedUnion('type', [
  stateEvent,
  visibilityEvent,
  creditReminderEvent,
  showAccountsEvent,
  openSettingsEvent,
  openQuickJumpEvent,
  newSessionEvent,
  openHelpEvent,
  refreshAllEvent,
  openSessionEvent,
  openAccountEvent,
  openTerminalIntegrationEvent,
  terminalEvent,
]).superRefine((event, ctx) => {
  if (event.type === 'state') {
    try { validateSnapshot(event.snapshot); }
    catch (error) { ctx.addIssue({ code: 'custom', path: ['snapshot'], message: error instanceof Error ? error.message : 'invalid snapshot' }); }
  }
});
export const terminalStreams = z.array(z.union([id, z.object({ id, background: z.literal(true) }).strict()])).nullable();
export const eventSelection = z.discriminatedUnion('type', [
  z.object({ type: z.literal('application') }).strict(),
  z.object({ type: z.literal('terminal'), id, background: z.boolean().optional() }).strict(),
]).optional();
export function parseAppEvent(value: unknown): AppEvent {
  const event = record(value);
  switch (event.type) {
    case 'state': stateEvent.parse(event); validateSnapshot(event.snapshot); break;
    case 'visibility': visibilityEvent.parse(event); break;
    case 'show-expiring-credits': creditReminderEvent.parse(event); break;
    case 'show-accounts': showAccountsEvent.parse(event); break;
    case 'open-settings': openSettingsEvent.parse(event); break;
    case 'open-quick-jump': openQuickJumpEvent.parse(event); break;
    case 'new-session': newSessionEvent.parse(event); break;
    case 'open-help': openHelpEvent.parse(event); break;
    case 'refresh-all': refreshAllEvent.parse(event); break;
    case 'open-session': openSessionEvent.parse(event); break;
    case 'open-account': openAccountEvent.parse(event); break;
    case 'open-terminal-integration': openTerminalIntegrationEvent.parse(event); break;
    default: terminalEvent.parse(event); break;
  }
  return value as AppEvent;
}
