import { noticeAccountName } from '../shared/account-label';
import { accountRemoved, accountRemovalRecords, accountRemovalScope, removalIssues, removalNotice } from '../shared/account-removal';
import { stopBackgroundCommand } from '../shared/background-work';
import { conversationId } from '../shared/conversation-id';
import { isRunning } from '../shared/running-work';
import { initialAppUpdate, updateUnavailableMessages, type UpdateBlocker } from '../shared/app-updates';
import type { AppUpdatesPort } from './app-updates';
import { randomUUID, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { TerminalRouting, nativeCliExecutor, noteOriginalAccount, terminalRoutingSelection } from './terminal-routing';
import { OperationError, StateValidationError } from '../shared/operation-error';
import { explained, failureDetail, operationError } from './operation-error';
import { volumeAddonFailure } from './native-volume';
import { currentCliStatus, resolveCliCapabilities, type CliCapability, type CliStatus } from './cli-capabilities';
import { TerminalIntegration, shellQuote } from './terminal-integration';
import { existsSync, mkdirSync, lstatSync, readdirSync, rmdirSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { spawn } from 'node:child_process';
import * as z from 'zod';
import { storageCommands, type StorageCommand } from '../shared/codex-storage';
import { CodexStorage } from './codex-storage';
import type { BackgroundWork, SwitchOperation, SwitchProgress, SwitchStage, Account, Usage, Command, AppEvent, Snapshot, Provider, ManagedSession, RefreshReport, Settings, CliSeparationView, CliSeparationInspection, CliReconnectInspection, ProfileReconnect, SkillLink } from '../shared/types';
import { pendingLogin, Store } from './store';
import { identityCompatible, blankUsage, slugify, assertSubscription, assertNewCodexRedemption, scheduleReadback, mergeUsageReadback, sampledUsage, codexAccessBlockReason } from './domain';
import type { LimitSample } from './limit-samples';
import { Providers, RECENT_CHECK_MS, ProviderReadUnavailableError, ClaudeIdentityUnavailableError, CodexUsageConflict, SignedOutError, loginMismatch, type ProviderAccountRead } from './providers';
import { Sessions, sessionProjectDirectory } from './sessions';
import { backgroundClaudeJobs } from './claude-process';
import { Scheduler } from './scheduler';
import { safeError, ChildScope, cliCandidates, cliNodeDirectory, type run } from './runtime';
import { removedCopies } from './shared-profile-settings';
import { pluginFolderKept } from './plugin-folder';
import { SharedSkills } from './shared-skills';
import { AppearanceStore } from './appearance';
import { DeviceService } from './device-service';
import { ExternalSessions } from './external-sessions';
import { inheritClaudeOnboarding } from './claude-onboarding';
import { initialProfileSettings, profilePermissionChange } from './profile-settings';
import { localDevicePayload } from './device-local';
import { ProfileRoots, rebindRevision, unprovenReason, type ProfileGuard, type ProfileRebind } from './profile-roots';
import { prepareFilePublication, rebindRestoredPublications, verifyDirectory, directoryIdentity } from './file-publication';
import { rebindConversationRecords } from './conversation-job-records';
import { ConversationList } from './conversation-list';
import { scheduleMatches, shortResetRefusal, unconfirmedStart, type ScheduleChange } from '../shared/schedule-change';
import { resetTarget, resetTargetMatches, unconfirmedReset } from '../shared/reset-credits';
import { usageStatus } from '../shared/usage-status';
import { timeSchema, parseProviderIdentity, parseProviderUsage } from './state-schema';
import { damagedCopy, StateFileBusyError, StateFileWriter, StatePublicationError } from './state-file';
import { StateRecords } from './record-recovery';
import { stateRecordSchema, type RebuildReport, type StateRecord } from '../shared/state-records';
import { displayPath } from '../shared/display-path';
import { systemErrorMessage } from './system-error';
import { publicWorkName } from '../shared/work-name';
import type { DirectoryIdentity } from './file-publication';
import type { NativeRunner } from './conversation-jobs';
import { TERMINAL_MIN_DIMENSION, TERMINAL_MAX_DIMENSION } from '../shared/terminal-size';
import { ClaudeSettingsOverlays } from './claude-settings';
import { CliSettings } from './cli-settings';
import { inspectCliSettings, runCliSettings, savesCliSettings, workspaceStatus, type SettingsCommand } from './cli-settings-job';
import { settingAvailable, workspaceReadError } from '../shared/settings-availability';
import { SharedWorkspace, type RestoredWorkspace } from './shared-workspace';
import { cliObservations, settingsChoices, type CliSettingsView } from '../shared/cli-settings';
import { cliValuesSchema } from '../shared/cli-values';
import { analyticsQuerySchema } from '../shared/analytics-query';
import { AnalyticsService, markValidatedAnalyticsQuery } from './analytics-service';
import { keepDamagedLedger, namedDamage } from './usage-ledger';
import { analyticsSources, cliHomes } from './analytics-sources';
import { priceOverridesSchema } from '../shared/pricing';
import { localeSchema, type Locale } from '../shared/locale';
import { pastConversationLimit, pastConversationTime } from '../shared/past-conversations';
import { DEFAULT_CLAUDE_AUTOMATION_MODEL, DEFAULT_CODEX_AUTOMATION_MODEL } from '../shared/provider-defaults';
import { LauncherDaemon } from './launcher-daemon';
import { saveUsageCsv } from './usage-csv-file';
import { workspaceFolders } from './workspace-folders';

function pathStamp(path: string): string {
  const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return st ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.mode}` : 'missing';
}

const id = z.string().uuid();
const sessionCacheId = id.optional();
const initialCols = z.number().int().min(20).max(500).optional();
const initialRows = z.number().int().min(5).max(200).optional();
const chromiumBrowsers: ReadonlyArray<readonly [name: string, relativePath: string]> = [
  ['Google Chrome', 'Google Chrome.app/Contents/MacOS/Google Chrome'],
  ['Google Chrome Canary', 'Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary'],
  ['Brave Browser', 'Brave Browser.app/Contents/MacOS/Brave Browser'],
  ['Microsoft Edge', 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
  ['Arc', 'Arc.app/Contents/MacOS/Arc'],
  ['Chromium', 'Chromium.app/Contents/MacOS/Chromium'],
  ['Vivaldi', 'Vivaldi.app/Contents/MacOS/Vivaldi'],
];
export function findChromiumBrowser(home: string, roots: readonly string[] = [join(home, 'Applications'), '/Applications']) {
  for (const root of roots) {
    for (const [browserName, relativePath] of chromiumBrowsers) {
      const candidate = join(root, relativePath);
      if (existsSync(candidate)) return { name: browserName, path: candidate };
    }
  }
  return null;
}
async function realFolder(cwd: string) {
  if (!isAbsolute(cwd)) return null;
  try {
    const path = await realpath(cwd);
    return (await stat(path)).isDirectory() ? path : null;
  } catch { return null; } // Starting work or setting an account there reports the reason.
}
function newAccount({ id, provider, slug, directory, owned }: Pick<Account, 'id' | 'provider' | 'slug' | 'directory' | 'owned'>, name: string): Account {
  return { id, provider, name, slug, directory, owned, email: null, identity: null, plan: null, auth: 'unknown', subscription: false, createdAt: Date.now(), renewalAt: null, usage: blankUsage(), schedule: { enabled: false, model: provider === 'claude' ? DEFAULT_CLAUDE_AUTOMATION_MODEL : DEFAULT_CODEX_AUTOMATION_MODEL, nextRunAt: null, lastRunAt: null, lastWindow: null, state: 'off' }, manualCredits: [] };
}
function storageCommand(command: Command): command is StorageCommand {
  return command.type.startsWith('codexStorage.');
}
/** `provider` marks a change that reaches files or records of the other accounts of the same provider. */
type AccountLock = 'read' | 'account' | 'provider';
type SwitchRequest = {
  kind: 'preview' | 'move' | 'restore'; sessionIds: string[];
  /** The account chosen for the switch, when the work returns to its original account instead. */
  targetId?: string;
  command?: Extract<Command, { type: 'session.switch.execute' | 'session.switch.retry' }>;
};
type ActiveSwitch = SwitchProgress & { provider: Provider; account: Account; stop: AbortController };
const sharedAccountCommands = new Set<Command['type']>(['account.workspace.resolve', 'account.reconnect.apply', 'account.permissions.apply', 'account.remove', 'account.login']);
/** The work continues without the result. An official CLI is not stopped, because it can be saving a renewed login. */
async function unlessAborted<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    work().then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}
function limitsJustRead({ provider, usage, authError }: Account, now = Date.now()) {
  return usage.source === provider && !usage.error && !authError && usage.updatedAt !== null && usage.updatedAt <= now && now - usage.updatedAt <= RECENT_CHECK_MS;
}
const profileCommands = new Set<Command['type']>([
  'account.add', 'account.remove', 'account.update', 'account.reconnect.apply', 'account.permissions.apply',
  'account.workspace.resolve', 'account.login', 'separation.apply', 'separation.reconnect.apply', 'session.start', 'session.restart',
  'session.switch.execute', 'session.switch.retry', 'session.switch.recover', 'cli.refresh', 'record.rebuild',
]);
const skillLinksInvalidatingCommands = new Set<Command['type']>([
  'account.add', 'account.remove', 'account.update', 'account.reconnect.apply', 'account.permissions.apply',
  'account.workspace.resolve', 'account.login',
  'settings.update',
  'cliSettings.update', 'cliSettings.account', 'cliSettings.resolve', 'cliSettings.follow',
  'separation.apply', 'separation.reconnect.apply',
  'terminal.install', 'terminal.uninstall', 'terminal.native', 'terminal.nativeQuit', 'terminal.recovery.resolve', 'terminal.select',
  'cli.refresh', 'record.rebuild',
]);
const name = z.string().trim().min(1).max(80);
const folderPath = z.string().min(1).max(4096);
const timestamp = timeSchema.nullable();
const model = z.string().regex(/^[a-zA-Z0-9._:-]{1,100}$/);
const immediateSettings: (keyof Settings)[] = ['language', 'unifiedStatusline', 'accountBanner', 'closeToTray', 'quotaAlerts', 'trayQuota', 'workAlerts', 'hideEmails', 'terminalScreenReaderMode'];
const settingsPatch = z.object({ automaticUpdateChecks: z.boolean().optional(), autoDownloadUpdates: z.boolean().optional(), language: localeSchema.optional(), unifiedStatusline: z.boolean().optional(), accountBanner: z.boolean().optional(), sharedSkills: z.boolean().optional(), claudePath: z.string().max(4096).optional(), codexPath: z.string().max(4096).optional(), launchAtLogin: z.boolean().optional(), closeToTray: z.boolean().optional(), quotaAlerts: z.boolean().optional(), trayQuota: z.boolean().optional(), workAlerts: z.boolean().optional(), hideEmails: z.boolean().optional(), terminalScreenReaderMode: z.enum(['auto', 'on', 'off']).optional() }).strict();
const scheduleFields = {
  expected: z.object({ enabled: z.boolean(), model, state: z.enum(['off', 'scheduled', 'running', 'waiting', 'error', 'uncertain']), nextRunAt: timestamp, lastRunAt: timestamp, lastWindow: z.string().nullable() }).strict(),
  enabled: z.boolean().optional(), model: model.optional(), acknowledgeUncertain: z.literal(true).optional(),
};
export const commandSchema = z.discriminatedUnion('type', [
  ...storageCommands,
  z.object({ type: z.literal('analytics.forecast'), id }).strict(),
  z.object({ type: z.literal('analytics.prices.get'), beforeRevision: z.number().int().positive().safe().optional() }).strict(),
  z.object({type:z.literal('analytics.prices.update'),overrides:priceOverridesSchema,expected:z.number().int().nonnegative()}).strict(),
  z.object({ type: z.literal('analytics.get'), query: analyticsQuerySchema }).strict(),
  z.object({ type: z.literal('analytics.collect'), query: analyticsQuerySchema }).strict(),
  z.object({ type: z.literal('analytics.export'), query: analyticsQuerySchema }).strict(),
  z.object({ type: z.literal('cliSettings.get') }).strict(),
  z.object({ type: z.literal('cliSettings.update'), provider: z.enum(['claude', 'codex']), values: cliValuesSchema, expected: z.number().int().nonnegative(), observations: cliObservations.optional(), applyAll: z.boolean().optional() }).strict(),
  z.object({ type: z.literal('cliSettings.account'), provider: z.enum(['claude', 'codex']), id, values: cliValuesSchema, expected: z.number().int().nonnegative(), observations: cliObservations.optional(), adoptCurrent: z.boolean().optional() }).strict(),
  z.object({ type: z.literal('cliSettings.resolve'), provider: z.enum(['claude', 'codex']), revision: z.string().regex(/^[a-f0-9]{64}$/), choices: settingsChoices }).strict(),
  z.object({ type: z.literal('cliSettings.follow'), provider: z.enum(['claude', 'codex']), id }).strict(),
  z.object({ type: z.literal('snapshot') }).strict(),
  z.object({ type: z.literal('conversation.list'), query: z.object({
    text: z.string().max(200), provider: z.enum(['claude', 'codex']).optional(), since: pastConversationTime.optional(), until: pastConversationTime.optional(),
    limit: z.number().int().min(1).max(pastConversationLimit), fresh: z.literal(true).optional(),
  }).strict() }).strict(),
  z.object({ type: z.literal('conversation.close') }).strict(),
  z.object({ type: z.literal('storage.folder') }).strict(),
  z.object({ type: z.literal('record.rebuild'), record: stateRecordSchema }).strict(),
  z.object({ type: z.literal('app.restart') }).strict(),
  ...(['updates.check', 'updates.download', 'updates.cancel', 'updates.install'] as const).map(type => z.object({ type: z.literal(type) }).strict()),
  z.object({ type: z.literal('accounts.refresh'), first: z.array(id).max(64).optional() }).strict(),
  z.object({ type: z.literal('cli.refresh') }).strict(),
  z.object({ type: z.literal('cli.choose'), provider: z.enum(['claude', 'codex']) }).strict(),
  z.object({ type: z.literal('account.reconnect.preview'), id }).strict(),
  z.object({ type: z.literal('account.reconnect.apply'), id, revision: z.string().regex(/^[a-f0-9]{64}$/), acceptBackup: z.boolean().optional() }).strict(),
  ...(['session.archive', 'session.restore', 'session.remove'] as const).map(type => z.object({ type: z.literal(type), id }).strict()),
  z.object({ type: z.literal('session.rename'), id, name }).strict(),
  z.object({ type: z.literal('session.relocate'), id, cwd: folderPath }).strict(),
  z.object({ type: z.enum(['session.archiveMany', 'session.restoreMany']), ids: z.array(id).min(1).max(10000).refine(ids => new Set(ids).size === ids.length) }).strict(),
  z.object({ type: z.literal('session.removeMany'), ids: z.array(id).min(1).max(10000).refine(ids => new Set(ids).size === ids.length) }).strict(),
  z.object({ type: z.literal('session.folder'), sessionId: id }).strict(),
  ...(['project.recent.remove', 'folder.account.clear'] as const).map(type => z.object({ type: z.literal(type), cwd: folderPath }).strict()),
  z.object({ type: z.literal('folder.resolve'), cwd: folderPath, typedCwd: z.literal(true).optional() }).strict(),
  z.object({ type: z.literal('folder.account.set'), id, cwd: folderPath, typedCwd: z.literal(true).optional() }).strict(),
  z.object({ type: z.literal('session.switch.preview'), targetId: id, sessionIds: z.array(id).max(64).refine(ids => new Set(ids).size === ids.length) }).strict(),
  z.object({ type: z.literal('session.switch.execute'), previewId: id, revision: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  z.object({ type: z.literal('session.switch.retry'), operationId: id, sessionIds: z.array(id).min(1).max(64).refine(ids => new Set(ids).size === ids.length), revision: z.number().int().nonnegative() }).strict(),
  z.object({ type: z.literal('session.switch.cancel'), id }).strict(),
  z.object({ type: z.literal('session.switch.recover'), operationId: id, sessionId: id, action: z.enum(['source', 'target']), revision: z.number().int().nonnegative() }).strict(),
  z.object({ type: z.literal('notifications.read'), ids: z.array(id).min(1).max(32768) }).strict(),
  z.object({ type: z.literal('notifications.dismiss'), ids: z.array(id).min(1).max(32768) }).strict(),
  z.object({ type: z.literal('devices.configure'), enabled: z.boolean(), name, address: z.string().max(64), port: z.number().int().min(1024).max(65535) }).strict(),
  z.object({ type: z.literal('devices.pairing') }).strict(),
  z.object({ type: z.literal('devices.resumePair') }).strict(),
  z.object({ type: z.literal('devices.cancelPair'), attempt:id }).strict(),
  z.object({ type: z.literal('devices.refresh') }).strict(),
  z.object({ type: z.literal('devices.add'), address: z.string().trim().min(1).max(64), port: z.number().int().min(1024).max(65535), code: z.string().trim().min(1).max(64) }).strict(),
  z.object({ type: z.literal('devices.remove'), id }).strict(),
  z.object({ type: z.literal('devices.revoke'), id }).strict(),
  z.object({ type: z.literal('directory.pick') }).strict(),
  z.object({ type: z.literal('clipboard.copy'), text: z.string().min(1).max(32768) }).strict(),
  z.object({ type: z.literal('link.open'), url: z.url({ protocol: /^https?$/ }).max(8192) }).strict(),
  z.object({ type: z.literal('clipboard.read') }).strict(),
  z.object({ type: z.literal('terminal.install'), shell: z.enum(['zsh', 'bash', 'fish']) }).strict(),
  z.object({ type: z.literal('terminal.uninstall') }).strict(),
  z.object({ type: z.literal('terminal.native'), provider: z.enum(['claude', 'codex']).optional() }).strict(),
  z.object({ type: z.literal('terminal.nativeQuit') }).strict(),
  z.object({ type: z.literal('separation.inspect') }).strict(),
  z.object({ type: z.literal('separation.apply'), revision: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  z.object({ type: z.literal('separation.reconnect.preview') }).strict(),
  z.object({ type: z.literal('separation.reconnect.apply'), revision: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  z.object({ type: z.literal('separation.copyCommand'), id }).strict(),
  z.object({ type: z.literal('terminal.recovery.inspect') }).strict(),
  z.object({ type: z.literal('terminal.recovery.resolve'), id, revision: z.string().regex(/^[a-f0-9]{64}$/), action: z.enum(['restore-original', 'keep-current']) }).strict(),
  z.object({ type: z.literal('terminal.copyActivation'), shell: z.enum(['zsh', 'bash', 'fish']) }).strict(),
  z.object({ type: z.literal('terminal.select'), id }).strict(),
  z.object({ type: z.literal('terminal.copyCommand'), id, resume: z.boolean().optional(), sourceId: id.optional(), nativeId: conversationId.optional(), cwd: folderPath.optional() }).strict().refine(value => value.sourceId === undefined && value.nativeId === undefined && value.cwd === undefined || value.resume === true && value.sourceId !== undefined && value.nativeId !== undefined),
  z.object({ type: z.literal('session.loginCode'), id, generation: z.number().int().positive(), code: z.string().trim().min(1).max(4096).regex(/^[^\x00-\x20\x7f]+$/) }).strict(),
  z.object({ type: z.literal('appearance.update'), appearance: z.object({ mode: z.enum(['dark', 'light', 'system']), density: z.enum(['compact', 'comfortable', 'spacious']), reduceMotion: z.boolean() }).partial().strict() }).strict(),
  z.object({ type: z.literal('account.remove'), id, revision: z.string().regex(/^[a-f0-9]{64}$/), nextDefault: id.optional() }).strict(),
  ...(['account.refresh', 'account.login', 'account.folder', 'account.webProfile', 'account.usagePage', 'session.prepare', 'session.stop', 'session.buffer'] as const).map(type => z.object({ type: z.literal(type), id }).strict()),
  z.object({ type: z.literal('account.folders'), provider: z.enum(['claude', 'codex']), name: name.optional() }).strict(),
  z.object({ type: z.literal('account.folders.inspect'), id }).strict(),
  z.object({ type: z.literal('account.add'), provider: z.enum(['claude', 'codex']), name, existing: z.boolean().optional(), settingsSource: z.union([z.literal('default'), id]).optional(), directory: folderPath.optional(), removed: z.object({ id, revision: z.string().regex(/^[a-f0-9]{64}$/) }).strict().optional() }).strict(),
  z.object({ type: z.literal('account.permissions.preview'), id, source: z.union([z.literal('default'), z.literal('shared'), id]) }).strict(),
  z.object({ type: z.literal('account.permissions.apply'), id, source: z.union([z.literal('default'), z.literal('shared'), id]), revision: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  z.object({ type: z.literal('account.workspace.inspect'), id }).strict(),
  z.object({
    type: z.literal('account.workspace.resolve'), id, revision: z.string().regex(/^[a-f0-9]{64}$/),
    selections: z.array(z.object({ path: z.string().min(1).max(4096), use: z.enum(['original', 'shared']) }).strict()).refine(rows => new Set(rows.map(row => row.path)).size === rows.length).optional(),
  }).strict(),
  z.object({
    type: z.literal('account.update'), id, name: name.optional(), renewalAt: timestamp.optional(),
    expected: z.object({ createdAt: timeSchema, name: z.string(), renewalAt: timestamp }).strict().optional(),
    schedule: z.object(scheduleFields).strict().optional(),
  }).strict(),
  z.object({ type: z.literal('schedule.update'), id, ...scheduleFields, paused: z.literal(true).optional() }).strict(),
  z.object({ type: z.literal('schedule.adoptPaused'), ids: z.array(id).min(1) }).strict(),
  z.object({ type: z.literal('session.leaveClosed'), ids: z.array(id).min(1) }).strict(),
  z.object({ type: z.literal('schedule.run'), id, expected: scheduleFields.expected.optional(), acknowledgeUncertain: scheduleFields.acknowledgeUncertain }).strict(),
  z.object({
    type: z.literal('reset.use'), id, creditId: z.string().min(1).optional(), expectedKey: z.string().min(1).optional(),
    expectedTarget: z.object({ identity: z.string().nullable(), workspaceId: z.string().nullable() }).strict().optional(),
  }).strict().refine(value => !value.expectedKey || !value.expectedTarget),
  z.object({ type: z.literal('reset.add'), id, title: z.string().trim().min(1).max(100), expiresAt: timestamp }).strict(),
  z.object({ type: z.literal('reset.update'), id, creditId: z.string().min(1).max(500), title: z.string().trim().min(1).max(100), expiresAt: timestamp }).strict(),
  z.object({ type: z.literal('reset.remove'), id, creditId: z.string().min(1).max(500) }).strict(),
  z.object({ type: z.literal('reset.mark'), id, creditId: z.string().min(1).max(500), undo: z.literal(true).optional() }).strict(),
  z.object({ type: z.literal('session.start'), id, cwd: folderPath, typedCwd: z.literal(true).optional(), name, nativeId: conversationId.optional(), cols: initialCols, rows: initialRows }).strict().refine(value => (value.cols === undefined) === (value.rows === undefined)),
  z.object({ type: z.literal('session.restart'), id, cwd: folderPath.optional(), cols: initialCols, rows: initialRows }).strict().refine(value => (value.cols === undefined) === (value.rows === undefined)),
  z.object({ type: z.literal('session.input'), id, data: z.string().max(50000), generation: z.number().int().positive(), plainMultiline: z.boolean().optional() }).strict(),
  z.object({ type: z.literal('session.resize'), id, cols: z.number().int().min(TERMINAL_MIN_DIMENSION).max(TERMINAL_MAX_DIMENSION), rows: z.number().int().min(TERMINAL_MIN_DIMENSION).max(TERMINAL_MAX_DIMENSION) }).strict(),
  z.object({ type: z.literal('settings.update'), settings: settingsPatch, expected: settingsPatch.optional() }).strict(),
]);
export interface Host { updates?: AppUpdatesPort; openLink?(url: string): Promise<void>; appVersion?: string; pickExecutable?(provider: Provider): Promise<string | null>; openFolder(path: string): Promise<void>; showItemInFolder?(path: string): void | Promise<void>; pickDirectory(): Promise<string | null>; setLaunchAtLogin(enabled: boolean): void; launchAtLoginStatus?(): string; copyText(text: string): Promise<void>; readText(): Promise<string>; launcherEntry?: string; deviceTestLoopback?: boolean; terminalAccessibilitySupported?: () => boolean }
export interface Host { firstLanguage?: Locale; codexHome?: string; pickUsageCsvPath?(): Promise<string | null>; saveUsageCsv?(text: string, verify: () => void): Promise<string | null>; quit?(): void; isDarkMode?: () => boolean; appearanceResolve?: typeof run }
type CliCheck = { setting: string; result: Promise<CliStatus> };
type CliReadback = { setting: string; status: CliStatus };
type PendingReadback = {
  account: Account;
  prepare: (access?: ProfileGuard) => Account | undefined;
  resolve: (accepted: boolean) => void;
  reject: (error: unknown) => void;
};

const signedOut = '로그인이 필요합니다.';
// One read is a short run of the official CLI that mostly waits for its service. A person waits for the round they asked for,
// so it runs twice as many. Rounds in the background leave this Mac alone.
const backgroundReads = { total: 3, provider: 2 }, requestedReads = { total: 6, provider: 3 };
function assertWorkAllowed(account: Account) {
  assertSubscription(account);
  const denied = codexAccessBlockReason(account);
  if (denied) throw new OperationError('invalid', denied);
}
// Only group diagnostics that preserve all prior identity, permission and retry evidence.
function transientReadFailure(account: Account, error: unknown) {
  return error instanceof ProviderReadUnavailableError && error.retryable && error.code === 'failed'
    && account.auth === 'connected' && !account.pendingRedemption;
}
function sameReadback(account: Account, candidate: Account) {
  return account.usage.updatedAt === candidate.usage.updatedAt && isDeepStrictEqual(account, candidate);
}

type Reconnect = { account: Account; root: DirectoryIdentity; revision: string; label: string; backup?: ProfileReconnect['backup']; binding?: ProfileRebind; verified?: ProviderAccountRead };
type ResetOutcome = Awaited<ReturnType<Providers['consume']>>['outcome'];

function resetStorageFailure(error: StatePublicationError, outcome?: ResetOutcome) {
  // StateFileWriter groups cleanup errors after the write failure and wraps directory fsync.
  const cause: unknown = error.cause instanceof AggregateError ? error.cause.errors[0] : error.cause;
  const failure = cause instanceof Error && cause.cause instanceof Error ? cause.cause : cause;
  if (!(failure instanceof Error) || !('code' in failure) || failure.code !== 'ENOSPC') return error;
  const message = outcome === 'reset' || outcome === 'alreadyRedeemed'
    ? '서비스가 리셋권 사용을 확인했습니다. 저장 공간이 부족해 앱 기록이 최신 상태가 아닐 수 있습니다. 공간을 확보하고 앱을 다시 시작하세요. 보류 중이라면 새 요청을 만들지 말고 같은 요청 번호로만 확인하세요.'
    : outcome === 'noCredit' ? '서비스가 사용 가능한 리셋권이 없다고 응답했습니다. 저장 공간이 부족해 앱 기록이 최신 상태가 아닐 수 있습니다. 공간을 확보하고 앱을 다시 시작하세요. 보류 중인 요청은 같은 요청 번호로만 확인하세요.'
    : outcome === 'nothingToReset' ? '서비스가 리셋할 한도가 없다고 응답했습니다. 저장 공간이 부족해 앱 기록이 최신 상태가 아닐 수 있습니다. 공간을 확보하고 앱을 다시 시작하세요. 보류 중인 요청은 같은 요청 번호로만 확인하세요.'
    : '저장 공간이 부족해 이번 리셋 요청을 보내지 않았습니다. 공간을 확보하고 앱을 다시 시작하세요. 보류 중인 요청은 같은 요청 번호로만 확인하세요.';
  return new OperationError('storage', message);
}

type SeparationStatus = CliSeparationView & ({ status: Exclude<CliSeparationView['status'], 'unavailable'> } | { status: 'unavailable'; error: string });
export class Controller {
  readonly analytics: AnalyticsService;
  private analyticsProfileErrors:string[]=[];
  readonly store: Store;
  readonly providers: Providers;
  readonly sessions: Sessions;
  readonly scheduler: Scheduler;
  readonly appearance: AppearanceStore;
  readonly terminalIntegration: TerminalIntegration;
  readonly profileRoots: ProfileRoots;
  readonly cliSettings: CliSettings;
  readonly workspace: SharedWorkspace;
  readonly sharedSkills: SharedSkills;
  readonly devices: DeviceService;
  readonly externalSessions: ExternalSessions;
  private readonly codexStorage: CodexStorage;
  cli: Snapshot['cli'] = { claude: { available: false, path: '' }, codex: { available: false, path: '' } };
  private cliChecks = new Map<Provider, CliCheck>();
  private cliReadbacks = new Map<Provider, CliReadback>();
  private capabilityChecks = new Map<string, CliCheck>();
  private capabilityReadbacks = new Map<string, CliReadback>();
  private locks = new Map<string, AccountLock>();
  // Every switch that has not ended, oldest first. They run one at a time for each provider.
  private switches: ActiveSwitch[] = [];
  private switchWaitLimit = 60_000;
  private preparing = new Map<string, Provider>();
  private refreshFlights = new Map<string, Promise<void>>();
  private startupReads?: WeakSet<Account> = new WeakSet();
  private refreshRound?: Promise<RefreshReport>;
  private refreshProgress?: Snapshot['refreshProgress'];
  private unsavedUsage?: { message: string; saved: Buffer | null };
  private readonly failing = new Map<string, string>();
  private queuedRefreshes = new Set<string>();
  private pendingReadbacks: PendingReadback[] = [];
  private readbackTimer?: NodeJS.Timeout;
  private readbackSave?: Promise<void>;
  private readbackDelay = 4;
  private refreshActive = { total: 0, claude: 0, codex: 0 };
  private refreshLimits = backgroundReads;
  private refreshQueue: Array<{ provider: Provider; bulk: boolean; resolve: () => void }> = [];
  private finishingLogins = new Set<string>();
  private closing = false;
  backgroundWork?: BackgroundWork;
  private installingUpdate = false;
  private drain?: Promise<void>;
  private pending = new Set<Promise<unknown>>();
  // SwapDesk was called RelayDesk. Its folder is only reported, never read or changed.
  private readonly earlierData?: string;
  private updateBlockingPending = new Set<Promise<unknown>>();
  private reportedUpdateOperation = false;
  private changeNotice?: NodeJS.Immediate;
  private publishMode: 'none' | 'analytics' | 'background' | 'state' = 'none';
  private lastReadback?: ReturnType<Controller['readback']>;
  private lastEmitted?: { readback: ReturnType<Controller['readback']>; snapshot: Snapshot };
  private readonly workPrepCache = new Map<string, { stamp: string; workDirectory: string; settingsRevision?: number }>();
  private launcherDaemon?: LauncherDaemon;
  private skillLinksCache?: { accounts: Account[]; snapshots: Account[]; links: SkillLink[]; expiresAt: number };
  private unsubscribeUpdates?: () => void;
  private settingsFlight?: Promise<void>;
  private cliSettingsFlight?: Promise<CliSettingsView>;
  private cliSettingsRead?: Promise<void>;
  private readonly cliSettingsAbort = new AbortController();
  private readonly records: StateRecords;
  private profileChanges = 0;
  private storageEpoch = 0;
  private storageChanges = 0;
  private separationApplying = false;
  private workspaceStartupBlocked?: string;
  private externalPoll?: Promise<void>;
  private externalNotice=0;
  readonly childScope = new ChildScope();
  private readonly pastConversations: ConversationList;
  constructor(readonly home: string, readonly dataDirectory: string, readonly host: Host, readonly emit: (event: AppEvent) => void, designResources = join(process.cwd(), 'resources/design'), conversationNative?: NativeRunner) {
    try { this.store = new Store(dataDirectory, {}, host.firstLanguage); }
    catch (storageFailure) {
      try { new TerminalRouting(dataDirectory, nativeCliExecutor(host.launcherEntry ?? join(process.cwd(), 'dist-electron/launcher.cjs'))).prepare(); }
      catch (routingFailure) { throw new AggregateError([storageFailure, routingFailure], safeError(storageFailure)); }
      throw storageFailure;
    }
    host.updates?.preferences(this.store.state.settings);
    this.unsubscribeUpdates = host.updates?.subscribe(() => this.changed('background'));
    this.externalSessions = new ExternalSessions(join(dataDirectory, 'external-sessions'), { scope: this.childScope });
    this.devices = new DeviceService(dataDirectory, (id, name) => { this.store.assertWritable(); return localDevicePayload(this.store.deviceState(), this.externalSessions.work, id, name, this.externalSessions.observation); }, () => { this.analytics?.refreshRemoteGrants(); this.changed('background'); }, host.deviceTestLoopback);
    this.terminalIntegration = new TerminalIntegration(home, dataDirectory, process.execPath, host.launcherEntry ?? join(process.cwd(), 'dist-electron/launcher.cjs'), { changed: () => this.changed('background') });
    this.records = new StateRecords(dataDirectory);
    this.profileRoots = new ProfileRoots(home, dataDirectory, this.terminalIntegration.entry);
    this.cliSettings = new CliSettings(dataDirectory, this.terminalIntegration.entry);
    const verifyProfile = (account: Account) => this.registered(account);
    this.workspace = new SharedWorkspace(home, dataDirectory, this.terminalIntegration.entry, verifyProfile, conversationNative, account => this.profileRoots.currentAccess(account, this.store.state.accounts), account => this.profileRoots.access(account, this.store.state.accounts), () => this.profileRoots.registeredAccessBatch(this.store.state.accounts));
    this.workspace.reportPlugins = (accountId, message, detail, failed) => { this.store.log(message, failed ? 'error' : 'info', accountId, detail); this.changed(); };
    this.sharedSkills = new SharedSkills(home, dataDirectory, verifyProfile, account => this.profileRoots.currentAccess(account, this.store.state.accounts),
      () => { this.invalidateSkillLinksCache(); this.changed('background'); }, accounts => this.profileRoots.currentAccessBatch(accounts), () => this.settingsAccess(),
      accounts => this.profileRoots.checkDisplay(accounts), (provider, path) => this.workspace.ownsRoot(provider, path));
    this.appearance = new AppearanceStore(join(dataDirectory, 'appearance'), designResources, host.appearanceResolve ? { resolve: host.appearanceResolve } : undefined);
    this.providers = new Providers(home, () => this.store.state.settings, verifyProfile, { scope: this.childScope, capabilityGuard: (account, capability) => this.ensureCli(account, capability), binaryResolver: (account, capability) => this.resolvedCli(account.provider, capability), binaryGuard: (account, binary, capability) => this.assertCliStatus(account, binary, capability), loginRejected: (account, error) => this.recordRejectedLogin(account, error) });
    this.sessions = new Sessions(this.store, this.providers, emit, () => this.changed(), session => { void this.finishLogin(session).catch(() => {}); }, this.terminalIntegration.entry, undefined, conversationNative, this.workspace, () => {
      const mode = this.appearance.value.mode;
      if (mode === 'light' || mode === 'dark') return mode;
      return host.isDarkMode ? (host.isDarkMode() ? 'dark' : 'light') : undefined;
    }, (account, sample) => this.sampleLimits(account, sample));
    const earlierData = join(home, '.relaydesk');
    if (lstatSync(earlierData, { throwIfNoEntry: false })?.isDirectory()) this.earlierData = earlierData;
    this.codexStorage = new CodexStorage({
      home, dataDirectory, environment: host.codexHome, scope: this.childScope,
      access: () => this.workspace.currentAccessBatch(this.profileRoots.currentAccessBatch(this.store.state.accounts)),
      retained: () => this.workspace.retainedCodexWorkspace(this.store.state.accounts,
        profiles => this.profileRoots.registeredAccessBatch(profiles)),
      context: () => ({
        state: this.store.state, epoch: this.storageEpoch,
        inactive: session => this.sessions.inactiveCodexWork(session),
        external: this.externalSessions,
      }),
      pendingLedger: () => this.analytics.pendingMigration,
      ready: async () => { this.assertConnected(); await this.observeExternal(); this.assertOpen(); },
      assertIdle: () => {
        this.assertOpen(); this.assertConnected(); this.store.assertWritable();
        if (this.storageChanges || [...this.preparing.values()].includes('codex') || this.switching('codex'))
          throw new OperationError('conflict', '계정이나 작업을 변경하고 있습니다. 완료 후 대화를 다시 확인하세요.', true);
      },
      forget: ids => this.sessions.forgetCodexWork(ids),
      deleted: (count, automatic, path) => {
        try {
          this.store.log(automatic ? `자동 삭제로 Codex 대화 ${count}개를 영구 삭제했습니다.` : `Codex 대화 ${count}개를 영구 삭제했습니다.`, 'info', undefined, path);
          this.changed('background');
        } catch { /* The result still reports the deletion. */ }
      },
      report: error => this.recordOutcome('storage', 'Codex 대화 정리 중 오류가 발생했습니다.', error),
    });
    this.scheduler = new Scheduler(this.store, { refresh: async account => { this.assertConnected(); await this.ensureCli(account); await this.refresh(account, true); }, prepare: async account => { this.assertConnected(); await this.providers.assertExecutionIdentity(account); this.assertConnected(); }, send: (account, beforeSend) => { this.assertConnected(); return this.providers.kickoff(account, beforeSend); } }, () => this.changed(), id => !this.isSeparated() && !this.installingUpdate && !this.loginPending(id) && !this.locks.has(id) && !this.refreshFlights.has(id) && !this.switching(this.account(id).provider));
    this.analytics = new AnalyticsService(dataDirectory, this.terminalIntegration.entry, () => {
      this.analyticsProfileErrors = [];
      const accounts = this.store.state.accounts;
      const access = this.workspace.currentAccessBatch(this.profileRoots.currentAccessBatch(accounts));
      return analyticsSources(home, accounts, account => directoryIdentity(access(account).directory), this.analyticsProfileErrors);
    }, () => this.store.activityCandidates(), () => this.changed('analytics'),()=>this.analyticsProfileErrors, cursor => this.store.historicalWork(cursor), () => cliHomes(home, this.store.state.accounts));
    this.pastConversations = new ConversationList(dataDirectory, home, () => {
      const { accounts } = this.store.state, access = this.workspace.currentAccessBatch(this.profileRoots.currentAccessBatch(accounts));
      let failed = 0;
      const folders = accounts.flatMap(account => {
        // The account itself says why its folder cannot be used.
        try { return [{ account, directory: access(account).directory }]; } catch { failed++; return []; }
      });
      return { folders, failed };
    }, error => this.recordOutcome('past-conversations', '이전 대화를 마지막으로 사용한 계정을 확인하지 못했습니다.', error));
    this.devices.setAnalyticsExporter((query,id,name)=>this.analytics.pageInWorker(query,id,name));
    this.analytics.attachDevices({targets:()=>this.devices.analyticsTargets(),fetch:(id,query,signal)=>this.devices.fetchAnalytics(id,query,[],signal)});
  }
  private invalidateSkillLinksCache() { this.skillLinksCache = undefined; }
  private displaySkillLinks(allowCache: boolean, separation: CliSeparationView['status']): SkillLink[] {
    const accounts = this.store.state.accounts;
    // Separation ends skill management, and startup no longer confirms profile folders for it.
    if (!accounts.length || separation === 'detaching' || separation === 'detached') {
      this.skillLinksCache = undefined;
      return this.sharedSkills.status([]);
    }
    const cached = allowCache ? this.skillLinksCache : undefined;
    if (cached && performance.now() < cached.expiresAt
        && cached.accounts === accounts
        && cached.snapshots.length === accounts.length
        && accounts.every((account, index) => cached.snapshots[index] === account)) {
      return cached.links.map(link => ({ ...link }));
    }
    const links = this.sharedSkills.status(accounts);
    if (allowCache && !links.some(link => link.checking || link.status === 'conflict')) {
      this.skillLinksCache = { accounts, snapshots: [...accounts], links: links.map(link => ({ ...link })), expiresAt: performance.now() + 1500 };
    } else if (!allowCache) {
      this.skillLinksCache = undefined;
    }
    return links.map(link => ({ ...link }));
  }
  private readback(allowSkillCache = false) {
    const rawIntegration = this.terminalIntegration.status();
    const terminalIntegration = {
      ...rawIntegration,
      shells: [...rawIntegration.shells],
      shellFiles: { zsh: this.terminalIntegration.targets('zsh'), bash: this.terminalIntegration.targets('bash'), fish: this.terminalIntegration.targets('fish') },
    };
    const updates = this.host.updates?.snapshot(this.updateBlockers(terminalIntegration)) ?? initialAppUpdate(this.host.appVersion ?? 'development');
    this.reportedUpdateOperation = updates.status === 'ready' && updates.blockers.includes('operations');
    const rawSeparation = this.separationStatus();
    const cliSeparation = {
      ...rawSeparation,
      portableRoots: rawSeparation.portableRoots.map(root => ({ ...root })),
      ...(rawSeparation.warnings ? { warnings: rawSeparation.warnings.map(warning => ({ ...warning })) } : {}),
    };
    const recordProblems = [...this.records.problems(), ...(this.analytics.ledgerDamaged ? [{ record: 'usage.sqlite', problem: 'damaged' } as const] : [])], blocks = this.records.blocks(this.store.state.accounts, recordProblems);
    const cli = (provider: Provider) => {
      const blocked = this.store.state.accounts.flatMap(account => account.provider === provider && blocks.has(account.id) ? [[account.id, blocks.get(account.id)!] as const] : []);
      return { ...this.cli[provider], ...(blocked.length ? { blocked: Object.fromEntries(blocked) } : {}) };
    };
    const externalWork = this.externalSessions.work, waitingSessions = this.sessions.waitingSessions(), emptySessions = this.sessions.emptySessions();
    return {
      updates, storageCapacity: this.store.capacity(), storageError: this.store.storageError ?? (this.unsavedUsage?.saved === this.store.saved ? this.unsavedUsage.message : undefined),
      refreshingAccountIds: [...this.refreshFlights.keys()], refreshProgress: this.refreshProgress && { ...this.refreshProgress },
      terminalGenerations: this.sessions.liveGenerations(), devices: this.devices.snapshot(),
      cli: { claude: cli('claude'), codex: cli('codex') }, ...(recordProblems.length ? { recordProblems } : {}),
      appearance: { ...this.appearance.value }, terminalIntegration, cliSeparation,
      skillLinks: this.displaySkillLinks(allowSkillCache, rawSeparation.status),
      terminalAccessibilitySupported: this.host.terminalAccessibilitySupported?.() ?? false,
      ...(this.analytics?.converting ? { convertingUsage: true as const } : {}),
      ...(this.switches.length ? { switches: this.switches.map(({ id, kind, targetId, sessionIds, stage }) => ({ id, kind, targetId, sessionIds: [...sessionIds], stage })) } : {}),
      ...(waitingSessions.length ? { waitingSessions } : {}),
      ...(emptySessions.length ? { emptySessions } : {}),
      ...(this.backgroundWork ? { backgroundWork: this.backgroundWork } : {}),
      ...(externalWork.length ? { externalWork: externalWork.map(item => ({ ...item })) } : {}),
    };
  }
  snapshot(reuse?: string, readback = this.readback(false)): Snapshot {
    if (reuse !== 'broadcast') this.lastEmitted = undefined;
    const state = this.store.snapshotState(reuse, this.sessions.switchingRows());
    return { ...state, ...readback,
      appVersion: this.host.appVersion ?? 'development', home: this.home, dataDirectory: this.dataDirectory, ...(this.earlierData && { earlierData: this.earlierData }) };
  }
  get separationState() { return this.separationStatus().status; }
  private separationStatus(): SeparationStatus {
    if (!this.workspaceStartupBlocked) {
      try {
        const workspace = this.workspace.status(), intent = this.store.state.cliDetachment;
        return { ...workspace, status: workspace.status === 'detached' ? 'detached' : intent?.status ?? workspace.status, ...(intent?.error ? { error: intent.error } : {}) };
      } catch (error) {
        // A read failure does not establish a separation intent. Only a known system error is named, because another one can quote the file.
        const reason = systemErrorMessage(error);
        return this.unreadableWorkspace(reason ? `${workspaceReadError} (${reason})` : workspaceReadError);
      }
    }
    return this.unreadableWorkspace(this.workspaceStartupBlocked);
  }
  private unreadableWorkspace(error: string): SeparationStatus {
    return { status: 'unavailable', portableRoots: [], linkedAccounts: 0, error };
  }
  private isSeparated() { return this.separationApplying || this.separationStatus().status !== 'connected'; }
  get managedWorkEnabled() { return !this.isSeparated(); }
  private assertConnected() {
    const status = this.separationStatus();
    if (status.status === 'unavailable') throw new OperationError('storage', status.error);
    if (this.separationApplying || status.status !== 'connected') throw new OperationError('conflict', 'CLI 연결 분리가 시작되었습니다. 독립 CLI 명령을 사용하거나 분리를 완료하세요.');
  }
  private assertRedemptionsSettled() {
    if (this.store.state.accounts.some(account => account.pendingRedemption))
      throw new OperationError('uncertain', '리셋권에서 이전 요청의 결과를 먼저 확인하세요. 완전히 분리하면 앱에서 확인할 수 없습니다.');
  }
  private detachedApplication() {
    const application = this.store.state.settingsApplication;
    if (!application) return;
    const pending = { ...application.pending };
    for (const key of Object.keys(pending) as (keyof Settings)[]) {
      if (!settingAvailable('detached', key) || pending[key] !== this.store.state.settings[key]) delete pending[key];
    }
    return Object.keys(pending).length ? { pending } : undefined;
  }
  private async prepareSeparation() {
    this.assertRedemptionsSettled();
    const accounts = this.store.state.accounts, portableSqlite = new Set<string>();
    const workspace = await this.workspace.inspectDetach(accounts, portableSqlite);
    this.assertRedemptionsSettled();
    const profiles = this.workspace.detachProfiles(), linked = new Set(profiles.map(profile => profile.id));
    const byDirectory = new Map(accounts.map(({ id, provider, directory }) => [directory, { id, provider, directory }]));
    // Removed native registrations can share the same path with their replacement.
    // Prefer the linked record so only one settings and skill plan owns that path.
    for (const profile of profiles) if (!linked.has(byDirectory.get(profile.directory)?.id ?? '') || portableSqlite.has(profile.id)) byDirectory.set(profile.directory, profile);
    const allProfiles = [...byDirectory.values()];
    const verify = (profile: Pick<Account, 'id' | 'provider' | 'directory'>) => {
      if (linked.has(profile.id)) return this.workspace.verifyDetachProfile(profile, this.store.state.accounts);
      const current = this.account(profile.id);
      if (current.provider !== profile.provider || current.directory !== profile.directory) throw new OperationError('conflict', '분리할 계정 폴더가 변경되었습니다. 분리 준비를 다시 확인하세요.', true);
      return this.profileRoots.access(current, this.store.state.accounts);
    };
    const portableRoots = Object.fromEntries(workspace.portableRoots.map(root => [root.provider, root.directory]));
    const managed = allProfiles.filter(profile => profile.provider === 'codex' && portableSqlite.has(profile.id));
    const local = allProfiles.filter(profile => !portableSqlite.has(profile.id));
    const settings = this.workspace.settings.prepareDetach(managed, portableRoots, verify);
    const unlinked = this.workspace.settings.prepareDetach(local, {}, verify);
    const skills = this.sharedSkills.prepareDetach(allProfiles, portableRoots, this.terminalIntegration.entry, verify, (provider, path) => this.workspace.verifyPortableRoot(provider, path));
    const root = directoryIdentity(this.dataDirectory), accountRoots = allProfiles.map(profile => [profile, verify(profile)]);
    const revision = createHash('sha256').update(JSON.stringify([workspace.revision, settings.revision, unlinked.revision, skills.revision, root, accountRoots, this.store.state.settings.launchAtLogin])).digest('hex');
    const inspection: CliSeparationInspection = { ...workspace, status: this.separationStatus().status, revision, warnings: [...settings.warnings, ...unlinked.warnings] };
    const verifyAll = () => { verifyDirectory(root); settings.verify(); unlinked.verify(); skills.verify(); };
    return { inspection, workspace, verify: verifyAll, apply: () => { settings.apply(); unlinked.verify(); skills.apply(); } };
  }
  private assertSeparationIdle() {
    this.assertRedemptionsSettled();
    if (this.sessions.terminals.size || this.store.state.sessions.some(isRunning) || this.locks.size || this.switches.length || this.preparing.size || this.finishingLogins.size || this.refreshFlights.size || this.settingsFlight || this.updateBlockingPending.size > 1 || this.store.state.accounts.some(account => this.scheduler.isRunning(account.id))) throw new OperationError('conflict', '진행 중인 작업을 종료한 뒤 CLI 연결 분리를 다시 확인하세요.', true);
    if (this.store.state.switchOperations?.some(operation => operation.status !== 'complete')) throw new OperationError('recovery', '계정 전환 복구를 완료한 뒤 CLI 연결을 분리하세요.');
  }
  private async assertNoExternalRuns() {
    const runs = await this.terminalIntegration.inspectRuns();
    this.assertOpen();
    const uncertain = runs.find(run => run.status === 'unknown');
    if (uncertain) {
      const path = join(this.dataDirectory, 'terminal-runs', uncertain.id ? uncertain.id + '.json' : '');
      const message = uncertain.pid
        ? `기존 기록 또는 조회 권한 때문에 PID ${uncertain.pid}의 시작 시각을 확인하지 못했습니다. ${path}에서 실행 기록을 확인한 뒤 다시 시도하세요.`
        : `외부 CLI 실행 기록을 읽을 수 없습니다. ${path}에서 기록과 접근 권한을 확인한 뒤 다시 시도하세요.`;
      throw new OperationError('conflict', message, true);
    }
    if (runs.length) throw new OperationError('conflict', '외부 터미널의 SwapDesk CLI 작업을 종료한 뒤 다시 시도하세요.', true);
    await this.observeExternal(); this.assertOpen();
    if (this.externalSessions.observation !== 'complete' || this.externalSessions.work.length)
      throw new OperationError('conflict', explained('외부 CLI 작업이 종료되었는지 확인할 수 없습니다. 터미널 작업을 확인한 뒤 다시 시도하세요.', this.externalSessions.problem).message, true);
  }
  private async applySeparation(revision: string) {
    if (this.separationApplying) throw new OperationError('conflict', 'CLI 연결 분리가 진행 중입니다.', true);
    const releaseLaunches = this.terminalIntegration.holdManagedLaunches();
    this.separationApplying = true;
    try {
      this.assertSeparationIdle();
      await this.assertNoExternalRuns();
      const prepared = await this.prepareSeparation(); this.assertOpen(); this.assertSeparationIdle();
      if (prepared.inspection.revision !== revision) throw new OperationError('conflict', '확인 이후 연결이나 설정이 변경되었습니다. 분리 준비를 다시 확인하세요.', true);
      if (prepared.inspection.warnings?.length) throw new OperationError('conflict', '앱에 의존하는 사용자 훅 또는 상태 명령이 있습니다. CLI 설정에서 해당 명령을 정리한 뒤 분리를 다시 확인하세요.');
      prepared.verify();
      this.store.commit({ cliDetachment: { status: 'detaching' } }); this.changed();
      await this.terminalIntegration.nativeRouting();
      this.devices.close();
      const daemon = this.launcherDaemon;
      this.launcherDaemon = undefined;
      await Promise.all([this.analytics.close(), this.devices.drain(), ...(daemon ? [daemon.close()] : [])]); this.assertOpen(); prepared.verify();
      await this.workspace.detach(this.store.state.accounts, prepared.workspace.revision, () => {
        prepared.apply(); this.host.setLaunchAtLogin(false);
        this.store.commit({ settings: { ...this.store.state.settings, launchAtLogin: false } });
      });
      this.assertOpen();
      this.store.commit({ cliDetachment: { status: 'detached' }, settingsApplication: this.detachedApplication() });
      this.workPrepCache.clear();
      this.changed();
      return this.snapshot();
    } catch (error) {
      if (this.store.state.cliDetachment && this.store.writable) {
        try {
          const status = this.workspace.status().status === 'detached' ? 'detached' : 'detaching';
          this.store.commit({ cliDetachment: { status, error: safeError(error) }, ...(status === 'detached' && { settingsApplication: this.detachedApplication() }) });
        }
        catch { /* The original detaching intent remains the recovery fence. */ }
      }
      this.changed(); throw error;
    } finally { this.separationApplying = false; releaseLaunches(); }
  }
  private async inspectReconnection(): Promise<CliReconnectInspection> {
    const view = await this.workspace.inspectReconnect(this.store.state.accounts);
    return { ...view, status: this.separationStatus().status };
  }
  // The app restarts after this command. Startup turns the shared services on again.
  private async applyReconnection(revision: string) {
    if (this.separationApplying) throw new OperationError('conflict', 'CLI 연결 분리가 진행 중입니다.', true);
    if (!this.isSeparated()) throw new OperationError('conflict', 'SwapDesk에 이미 연결되어 있습니다.');
    this.store.assertWritable();
    this.separationApplying = true;
    try {
      await this.workspace.reconnect(this.store.state.accounts, revision); this.assertOpen();
      this.store.commit({ cliDetachment: undefined });
      return null;
    } finally { this.separationApplying = false; this.changed(); }
  }
  private sameBroadcastSnapshot(previous: Snapshot, next: Snapshot) {
    const prevCache = previous.sessionCache, nextCache = next.sessionCache;
    if (prevCache || nextCache) {
      if (!prevCache || !nextCache || prevCache.id !== nextCache.id || prevCache.size !== nextCache.size || prevCache.change || nextCache.change) return false;
      if (prevCache.omitted && !nextCache.omitted) return false;
      if (prevCache.omitted && nextCache.omitted && !isDeepStrictEqual(previous.sessions, next.sessions)) return false;
      const { sessions: _ps, sessionCache: _pc, ...prevRest } = previous;
      const { sessions: _ns, sessionCache: _nc, ...nextRest } = next;
      return isDeepStrictEqual(prevRest, nextRest);
    }
    return isDeepStrictEqual(previous, next);
  }
  changed(source: 'state' | 'analytics' | 'background' = 'state') {
    if (this.closing) return;
    if (source === 'state' || (source === 'background' && this.publishMode !== 'state') || (source === 'analytics' && this.publishMode === 'none')) {
      this.publishMode = source;
    }
    if (this.changeNotice) return;
    this.changeNotice = setImmediate(() => {
      this.changeNotice = undefined;
      if (this.closing) return;
      const mode = this.publishMode;
      this.publishMode = 'none';
      try {
        this.analytics?.wake();
        // Reports have their own visible-page refresh. A collection still checks
        // live host status, but need not resend an unchanged local app snapshot.
        const readback = this.readback(true);
        if (mode === 'analytics' && this.lastReadback && isDeepStrictEqual(readback, this.lastReadback)) return;
        const snapshot = this.snapshot('broadcast', readback);
        if (mode !== 'state' && this.lastEmitted && this.sameBroadcastSnapshot(this.lastEmitted.snapshot, snapshot)) {
          this.lastReadback = readback.devices.enabled ? undefined : readback;
          return;
        }
        this.emit({ type: 'state', snapshot });
        this.lastEmitted = { readback, snapshot };
        this.lastReadback = readback.devices.enabled ? undefined : readback;
      } catch (error) {
        if (!this.closing) console.error('SwapDesk state broadcast failed:', safeError(error));
      }
    });
  }
  private assertOpen() { if (this.closing || this.installingUpdate) throw new Error('앱이 종료 중입니다. 새 작업을 시작할 수 없습니다.'); }
  // Keep the reason behind a failure without turning a failed record into another failure.
  recordFailure(title: string, error: unknown, accountId?: string, work?: string) {
    try {
      const detail = failureDetail(error);
      if (!this.store.log(title, 'error', accountId, work ? `${work}: ${detail}` : detail)) return false;
      this.changed(); return true;
      // False tells the caller that the activity could not be saved either.
    } catch { return false; }
  }
  /** Runs after startup, every hour and when quitting, so that no save pays for it. */
  keepStateCopy() {
    const task = 'state-copy', title = '저장 파일의 사본을 남기지 못했습니다.';
    try { this.store.keepCopy(); this.recordOutcome(task, title); }
    catch (error) {
      if (!this.closing) this.recordOutcome(task, title, error);
      else if (!this.failing.has(task)) this.recordFailure(title, error);
    }
  }
  // Repeated work records a lasting failure once. A success lets the next failure be recorded again.
  private async background(task: string, title: string, run: () => Promise<unknown>, expected?: (error: unknown) => boolean) {
    try { await run(); this.recordOutcome(task, title); }
    catch (error) { if (!expected?.(error)) this.recordOutcome(task, title, error); }
  }
  recordOutcome(task: string, title: string, error?: unknown, accountId?: string, work?: string) {
    if (error === undefined) { this.failing.delete(task); return; }
    if (this.closing || this.installingUpdate) return;
    const detail = failureDetail(error);
    if (this.failing.get(task) !== detail && this.recordFailure(title, error, accountId, work)) this.failing.set(task, detail);
  }
  // The screen shows a refusal once. Activity keeps it for later, except while another task is in progress.
  private async userWork<T>(task: string, title: string, accountId: string, run: () => Promise<T>, work?: string): Promise<T> {
    try { const result = await run(); this.recordOutcome(task, title); return result; }
    catch (error) {
      if (operationError(error).code !== 'conflict') this.recordOutcome(task, title, error, accountId, work);
      throw error;
    }
  }
  private startWork<T>(task: string, accountId: string, name: string, run: () => Promise<T>) {
    return this.userWork(`start:${task}`, '작업을 시작하지 못했습니다.', accountId, run, name);
  }
  private async switchWork(target: Account, request: SwitchRequest, run: (prepare: () => Promise<void>) => Promise<SwitchOperation | null>) {
    const failed = '계정 전환을 완료하지 못했습니다.';
    const operation = await this.userWork(`switch:${target.id}`, failed, target.id, () => this.withSwitch(target, request, run));
    if (!operation) return null;
    this.recordSwitch(operation.status === 'complete' ? '작업의 계정을 전환했습니다.' : failed, operation, target.id);
    // The work moved on the login alone, so its limits follow.
    if (target.provider === 'claude' && !this.closing && this.store.state.accounts.includes(target) && !limitsJustRead(target) && !this.refreshFlights.has(target.id))
      void this.background(`limits:${target.id}`, '전환한 계정의 사용량을 확인하지 못했습니다.', () => this.startRefresh(target, { read: () => this.refreshUsage(target) }));
    return operation;
  }
  private recordSwitch(title: string, { entries, status }: Pick<SwitchOperation, 'entries' | 'status'>, accountId: string) {
    try {
      const details = entries.filter(entry => status === 'complete' || entry.error).slice(0, 10).map(({ sessionId, error }) => {
        const session = this.sessions.get(sessionId); return `${publicWorkName(session)}: ${error ?? session.cwd}`;
      });
      this.store.log(title, status === 'complete' ? 'success' : 'error', accountId, details.join('\n')); this.changed();
    } catch { /* The switch result stays on screen when the activity cannot be saved. */ }
  }
  pollSessions() {
    return this.background('sessions', '실행 중인 작업의 대화와 상태를 확인하지 못했습니다.', () => this.sessions.poll('automatic'));
  }
  private async readBackgroundWork() {
    const accounts = this.store.state.accounts.filter(account => account.provider === 'claude');
    const results = await Promise.allSettled(accounts.map(account => backgroundClaudeJobs(account.directory)));
    return accounts.map((account, index) => ({ account, result: results[index] }));
  }
  async pollBackgroundWork() {
    const work: BackgroundWork = (await this.readBackgroundWork())
      .map(({ account, result }) => ({ accountId: account.id, ...(result.status === 'fulfilled' && { jobs: result.value }) }))
      .filter(({ jobs }) => jobs?.length !== 0);
    if (isDeepStrictEqual(work, this.backgroundWork)) return;
    this.backgroundWork = work; this.changed();
  }
  // Claude's background jobs outlive the terminals that this app closes. The app did not start them, so it only says how to stop them.
  private async recordBackgroundWork() {
    const context = { home: this.home, terminalIntegration: this.terminalIntegration.status() };
    for (const { account, result } of await this.readBackgroundWork()) {
      if (result.status === 'rejected') this.recordFailure('SwapDesk를 종료할 때 백그라운드에서 실행 중인 Claude 작업이 있는지 확인하지 못했습니다.', result.reason, account.id);
      else this.store.log('SwapDesk를 종료할 때 Claude 작업이 백그라운드에서 계속 실행 중이었습니다. 사용량을 쓸 수 있습니다. 멈추려면 터미널에서 아래 명령을 실행하세요.', 'info', account.id,
        result.value.map(job => stopBackgroundCommand(account, job.id, context)));
    }
  }
  scheduleTick() {
    return this.background('schedule', '자동 개시 확인 중 오류가 발생했습니다.', () => this.scheduler.tick());
  }
  private operation<T>(task: () => Promise<T>, blocksUpdate = true, trackPending = true): Promise<T> {
    try { this.assertOpen(); } catch (error) { return Promise.reject(error); }
    const pending = task();
    if (trackPending) this.pending.add(pending);
    if (blocksUpdate) this.updateBlockingPending.add(pending);
    const settled = () => {
      if (trackPending) this.pending.delete(pending);
      this.updateBlockingPending.delete(pending);
      // Clear an observed blocker once. Terminal input and resize often settle
      // before anyone observes an operation, so no state broadcast is needed.
      if (blocksUpdate && this.reportedUpdateOperation && !this.hasUpdateOperation()) this.changed();
    };
    void pending.then(settled, settled); return pending;
  }
  account(id: string) { const account = this.store.state.accounts.find(a => a.id === id); if (!account) throw new Error('계정을 찾을 수 없습니다.'); return account; }
  private applySchedule(account: Account, change: ScheduleChange) {
    const schedule = account.schedule;
    if (!scheduleMatches(schedule, change.expected)) throw new Error('자동 개시 상태가 변경됐습니다. 최신 상태를 확인하고 다시 설정하세요.');
    const enabled = change.enabled ?? schedule.enabled, model = change.model ?? schedule.model;
    if (enabled === schedule.enabled && model === schedule.model) return false;
    if (enabled) assertSubscription(account);
    const refused = enabled && !schedule.enabled && shortResetRefusal(account);
    if (refused) throw new Error(refused);
    if (schedule.state === 'uncertain' && enabled && !change.acknowledgeUncertain) throw new Error('이전 전송 결과를 먼저 확인한 뒤 자동 개시를 다시 켜세요.');
    const previous = { ...account, schedule: { ...schedule } };
    schedule.model = model; schedule.enabled = enabled;
    if (enabled && previous.schedule.enabled) {
      // A model edit can change which limits apply without starting a new reservation.
      this.scheduler.reconcileReadback(account, Date.now(), previous);
    } else if (enabled) {
      scheduleReadback(account);
    } else if (previous.schedule.enabled) {
      schedule.nextRunAt = null; schedule.state = 'off'; delete schedule.error;
    }
    return true;
  }
  private commitSchedule(account: Account, candidate: Account, paused?: true) {
    const { schedule: before } = account, { schedule: after } = candidate;
    const models = before.model === after.model ? after.model : `${before.model} → ${after.model}`;
    const change = before.enabled === after.enabled
      ? after.enabled ? `자동 개시 켜짐 · 모델 ${models}` : `자동 개시 꺼짐 · 모델 ${models}`
      : after.enabled ? `자동 개시 꺼짐 → 켜짐 · 모델 ${models}` : `자동 개시 켜짐 → 꺼짐 · 모델 ${models}`;
    this.store.commitAccount(account, candidate, this.store.activity('자동 개시 설정을 변경했습니다.', 'info', account.id, change),
      {
        ...(account.schedule.enabled || candidate.schedule.enabled ? { scheduleUsed: true } : {}),
        ...(paused && { pausedStarts: [...this.store.state.pausedStarts ?? [], account.id] }),
      });
  }
  init() { return this.operation(() => this.initialize()); }
  private async initialize() {
    this.assertOpen();
    // A failed startup skips overlay recovery and login resumption. Retry before taking that branch.
    let read = this.separationStatus();
    if (read.status === 'unavailable') read = this.separationStatus();
    const { status } = read;
    if (read.status === 'unavailable') {
      this.workspaceStartupBlocked = read.error;
      this.changed();
      return;
    }
    if (this.separationApplying || status !== 'connected') {
      const nativeWarning = await this.terminalIntegration.nativeRouting().catch(safeError);
      if (this.separationStatus().status === 'detached' && this.store.state.settingsApplication && this.store.writable) {
        const settingsApplication = this.detachedApplication();
        if (!isDeepStrictEqual(settingsApplication?.pending, this.store.state.settingsApplication.pending)) this.store.commit({ settingsApplication });
        if (settingsApplication?.pending.claudePath === undefined && settingsApplication?.pending.codexPath === undefined) await this.refreshCli();
        await this.applyPendingSettings();
      } else await this.refreshCli();
      if (nativeWarning && !this.terminalIntegration.status().error)
        this.store.log('터미널 연동을 확인해 주세요.', 'error', undefined, nativeWarning);
      return;
    }
    void this.pollDevices().catch(() => {});
    const overlays = new ClaudeSettingsOverlays(this.store.directory); overlays.recover();
    this.store.log('Claude 설정 보존 파일을 확인해 주세요.', 'info', undefined, overlays.warnings);
    const addon = volumeAddonFailure();
    if (addon) this.recordFailure('파일시스템 확인 모듈을 불러오지 못했습니다. 앱을 다시 설치하세요.', addon);
    this.startLauncherDaemon();
    void this.background('plugin-folders', pluginFolderKept, () => this.workspace.separatePlugins(() => this.store.state.accounts));
    this.sharedSkills.sync(this.store.state.accounts, this.store.state.settings.sharedSkills);
    await Promise.all([
      this.sharedSkills.refreshStatus(this.store.state.accounts),
      this.refreshCli(),
    ]);
    this.assertOpen();
    await this.applyPendingSettings();
    this.assertOpen();
    this.startLauncherDaemon();
    void this.launcherDaemon?.prewarmWork().catch(() => {});
    for (const session of this.store.activityCandidates()) if (pendingLogin(session)) void this.finishLogin(session).catch(() => {});
    void this.background('work-names', '이전 작업의 이름을 저장하지 못했습니다.', () => this.sessions.checkSavedWork());
  }
  private startLauncherDaemon() {
    if (this.closing || this.launcherDaemon || this.isSeparated() || !this.store.writable) return;
    const { runtime, entry, configFile } = this.terminalIntegration;
    if (!runtime || !entry || !existsSync(runtime) || !existsSync(entry)) return;
    try {
      const daemon = new LauncherDaemon({
        home: this.home,
        directory: this.dataDirectory,
        runtime,
        entry,
        configFile,
        getState: () => this.store.state,
        childScope: this.childScope,
        env: process.env,
        providers: this.providers,
        onLaunch: () => this.analytics?.terminalStarted(),
        onUnsavedStart: (account, error) => this.reportLauncher('작업의 실행 이력을 저장하지 못했습니다. 사용량 귀속이 불완전할 수 있습니다.', 'error', namedDamage(error), account.id),
      });
      daemon.start();
      this.launcherDaemon = daemon;
      void daemon.waitReady().then(ready => { if (!ready) this.reportSlowLaunch(daemon.failure); });
    } catch (error) {
      this.launcherDaemon = undefined;
      this.reportSlowLaunch(error);
    }
  }
  private reportSlowLaunch(error: unknown) {
    if (error !== undefined) this.reportLauncher('터미널 빠른 실행을 준비하지 못했습니다. 실행은 계속할 수 있습니다.', 'info', error);
  }
  private reportLauncher(title: string, kind: 'info' | 'error', error: unknown, accountId?: string) {
    if (this.closing) return;
    try { this.store.log(title, kind, accountId, failureDetail(error)); this.changed('background'); } catch { /* Launches continue without the activity entry. */ }
  }
  private async checkCli(force = false, providers: readonly Provider[] = ['claude', 'codex']) {
    await Promise.all(providers.map(async provider => {
      const check = this.beginCliCheck(provider, force), status = await check.result;
      this.assertOpen(); this.publishCli(provider, check, status);
    }));
    this.assertOpen();
  }
  // Users retry with a refresh after installing a CLI again. A working CLI needs no check here.
  private async recheckMissingCli(accounts: readonly Account[]) {
    const missing = (['claude', 'codex'] as const).filter(provider => !this.cli[provider].available && this.cli[provider].reason
      && accounts.some(account => account.provider === provider));
    if (!missing.length) return;
    await this.checkCli(false, missing);
    if (missing.some(provider => this.cli[provider].available)) await this.refreshCli();
  }
  private async selectTerminalAccount(account: Account) {
    assertSubscription(account);
    try {
      await this.terminalIntegration.select(account.provider, () => {
        this.assertOpen(); this.assertConnected(); this.registered(account); assertSubscription(account);
        this.saveTerminalAccount(account);
      }, async () => { await this.ensureCli(account); });
      this.noteTerminalAccounts();
    }
    finally { this.changed('background'); }
    void this.launcherDaemon?.prewarmWork([account.id]).catch(() => {});
  }
  // A terminal without the app must never take the original account for the selected one, so its note goes first.
  private saveTerminalAccount(account: Account) {
    if (account.owned) noteOriginalAccount(this.dataDirectory, account.provider, false);
    this.store.commit({ active: { ...this.store.state.active, [account.provider]: account.id } });
  }
  private noteTerminalAccounts() {
    const { accounts, active } = this.store.state;
    try { for (const provider of ['claude', 'codex'] as const) noteOriginalAccount(this.dataDirectory, provider, accounts.find(account => account.id === active[provider])?.owned === false); }
    catch (error) { this.store.log('터미널 연동을 확인해 주세요.', 'error', undefined, failureDetail(error)); }
  }
  // With other accounts left, the removal offered them, so the default CLI is the user's choice.
  private leaveDefault(provider: Provider) {
    return this.store.state.accounts.some(account => account.provider === provider) ? this.terminalIntegration.nativeRouting([provider]) : this.terminalIntegration.unassign(provider);
  }
  private async refreshCli(requireTerminalSync = false, force = false) {
    await this.checkCli(force);
    try {
      if (this.isSeparated()) { await this.terminalIntegration.refreshNative(this.cliPaths(), this.automaticCliProviders()); await this.terminalIntegration.nativeRouting(); }
      else {
        this.noteTerminalAccounts();
        await this.terminalIntegration.sync(this.cliPaths(), this.automaticCliProviders());
        // A route saved for an account that is no longer registered cannot run the terminal command.
        const { active } = this.store.state, stranded = (['claude', 'codex'] as const).filter(provider => !active[provider] && terminalRoutingSelection(this.dataDirectory, provider) === 'managed');
        for (const provider of stranded) await this.leaveDefault(provider);
      }
    } catch (error) {
      if (requireTerminalSync) throw error;
      if (!this.closing && !this.terminalIntegration.status().recoveryRequired) this.store.log('터미널 연동을 확인해 주세요.', 'error', undefined, failureDetail(error));
    }
    this.assertOpen();
    this.changed('background');
    if (!this.isSeparated()) {
      void this.launcherDaemon?.prewarmWork().catch(() => {});
      if (force) void this.operation(() => this.refreshFailedAccounts()).catch(() => { /* Each account keeps its own error. */ });
    }
  }
  /** Accounts that could not be read without their CLI would keep saying so until the next check of all accounts. */
  private async refreshFailedAccounts() {
    await this.refreshRound;
    const failed = this.store.state.accounts.filter(account => this.cli[account.provider].available && (account.authError || account.usage.error));
    if (failed.length) await this.refreshAccounts(undefined, failed);
  }
  private cliSetting(provider: Provider) { return this.store.state.settings[`${provider}Path`]; }
  private beginCliCheck(provider: Provider, force = false): CliCheck {
    const setting = this.cliSetting(provider), previous = this.cliReadbacks.get(provider);
    const preferredPath = !force && previous?.setting === setting && previous.status.available ? previous.status.path : undefined;
    const check = { setting, result: resolveCliCapabilities(provider, this.home, { ...this.store.state.settings }, this.childScope, { force, preferredPath, capability: this.isSeparated() ? 'native' : 'full', cacheDirectory: this.dataDirectory }) };
    this.cliChecks.set(provider, check); return check;
  }
  private publishCli(provider: Provider, check: CliCheck, status: CliStatus) {
    if (this.cliChecks.get(provider) !== check || this.cliSetting(provider) !== check.setting) return;
    this.cli[provider] = status; this.cliReadbacks.set(provider, { setting: check.setting, status });
  }
  private resolvedCli(provider: Provider, capability: CliCapability = 'full') {
    const readback = capability === 'full' ? this.cliReadbacks.get(provider) : this.capabilityReadbacks.get(`${provider}:${capability}`);
    return readback?.setting === this.cliSetting(provider) ? readback.status.path : '';
  }
  private assertCliStatus(account: Account, binary: string, capability: CliCapability = 'full') {
    this.assertConnected();
    const readback = capability === 'full' ? this.cliReadbacks.get(account.provider) : this.capabilityReadbacks.get(`${account.provider}:${capability}`);
    if (!readback || readback.setting !== this.cliSetting(account.provider) || readback.status.path !== binary) throw new OperationError('conflict', 'CLI 실행 경로의 확인 결과가 변경됐습니다. 최신 실행 파일을 다시 확인하세요.', true);
    if (!readback.status.available) throw new OperationError(readback.status.unsupported ? 'unsupported' : 'cli-unavailable', readback.status.reason ?? 'CLI 연결을 확인하세요.');
    if (!currentCliStatus(account.provider, readback.status)) throw new OperationError('conflict', '확인 중 CLI 실행 파일이 변경됐습니다. CLI를 다시 찾으세요.', true);
    const full = this.cliReadbacks.get(account.provider);
    if (capability !== 'full' && full?.setting === readback.setting && full.status.available && full.status.path !== binary) throw new OperationError('conflict', 'CLI 실행 경로의 확인 결과가 변경됐습니다. 최신 실행 파일을 다시 확인하세요.', true);
  }
  private async ensureCli(account: Account, capability: CliCapability = 'full') {
    this.assertOpen(); this.assertConnected();
    if (capability !== 'full') return this.ensureCapability(account, capability);
    let check = this.beginCliCheck(account.provider), status = await check.result;
    this.assertOpen(); this.publishCli(account.provider, check, status);
    while (status.available && this.cliChecks.get(account.provider) !== check) {
      check = this.cliChecks.get(account.provider)!;
      status = await check.result; this.assertOpen();
    }
    if (!status.available) { this.changed(); throw new OperationError(status.unsupported ? 'unsupported' : 'cli-unavailable', status.reason ?? 'CLI 연결을 확인하세요.'); }
    if (this.cliSetting(account.provider) !== check.setting) throw new OperationError('conflict', '확인 중 CLI 실행 경로가 변경됐습니다. 최신 실행 파일을 다시 확인하세요.', true);
    this.assertCliStatus(account, status.path); return status.path;
  }
  private async ensureCapability(account: Account, capability: CliCapability): Promise<string> {
    const key = `${account.provider}:${capability}`;
    for (;;) {
      const setting = this.cliSetting(account.provider);
      let full = this.cliChecks.get(account.provider), preferredPath: string | undefined;
      while (full?.setting === setting) {
        const status = await full.result; this.assertOpen();
        if (this.cliSetting(account.provider) !== setting) throw new OperationError('conflict', '확인 중 CLI 실행 경로가 변경됐습니다. 최신 실행 파일을 다시 확인하세요.', true);
        if (this.cliChecks.get(account.provider) !== full) { full = this.cliChecks.get(account.provider); continue; }
        if (status.available) preferredPath = status.path;
        break;
      }
      let check = { setting, result: resolveCliCapabilities(account.provider, this.home, { ...this.store.state.settings }, this.childScope, { capability, preferredPath, cacheDirectory: this.dataDirectory }) };
      this.capabilityChecks.set(key, check);
      let status = await check.result; this.assertOpen();
      while (status.available && this.capabilityChecks.get(key) !== check) { check = this.capabilityChecks.get(key)!; status = await check.result; this.assertOpen(); }
      // Reading an account can be the first sign that the CLI was removed.
      if (!status.available && !status.unsupported && this.cli[account.provider].available) await this.checkCli(false, [account.provider]);
      if (!status.available) { this.changed(); throw new OperationError(status.unsupported ? 'unsupported' : 'cli-unavailable', status.reason ?? 'CLI 연결을 확인하세요.'); }
      if (this.cliSetting(account.provider) !== check.setting) throw new OperationError('conflict', '확인 중 CLI 실행 경로가 변경됐습니다. 최신 실행 파일을 다시 확인하세요.', true);
      if (this.cliChecks.get(account.provider) !== full) continue;
      this.capabilityReadbacks.set(key, { setting: check.setting, status });
      this.assertCliStatus(account, status.path, capability); return status.path;
    }
  }
  pollDevices(requested = false) { return this.operation(() => this.pollDeviceState(requested)); }
  private async pollDeviceState(requested: boolean) {
    if (!this.separationApplying) {
      try { this.terminalIntegration.releaseManagedLaunches(); }
      catch { /* The disk is still full, as the separation reported. The next poll tries again. */ }
    }
    if (this.isSeparated()) return;
    if (!this.separationApplying) await this.terminalIntegration.pruneRuns();
    await this.observeExternal();
    this.assertOpen();
    if (!this.devices.enabled || this.isSeparated()) return;
    await (requested ? this.devices.refresh() : this.devices.poll());
  }
  private observeExternal() {
    if (this.externalPoll) return this.externalPoll;
    const { work, observation } = this.externalSessions;
    const flight = this.externalSessions.poll().then(() => {
      if (this.isSeparated()) return;
      const workChanged = !isDeepStrictEqual(work, this.externalSessions.work);
      if (!this.devices.enabled) {
        if (workChanged) this.changed();
        return;
      }
      // Keep a lone local device fresh even if no remote poll can emit a snapshot.
      const now = Date.now();
      if (now - this.externalNotice >= 20000 || now < this.externalNotice || observation !== this.externalSessions.observation || workChanged) {
        this.externalNotice = now;
        this.changed();
      }
    }); this.externalPoll = flight;
    const settled = () => { if (this.externalPoll === flight) this.externalPoll = undefined; };
    void flight.then(settled, settled); return flight;
  }
  private async refreshIdentity(account: Account, bulk = false, verified?: ProviderAccountRead) {
    this.startupReads?.add(account);
    try {
      this.registered(account);
      const provider = account.provider, directory = account.directory;
      const combined = provider === 'codex' ? verified ?? await this.providers.readAccount(account) : undefined;
      const needsProof = account.pendingRedemption && (account.pendingRedemption.verifyWorkspace || account.identity !== combined?.identity?.identity);
      if (combined?.usageError && (needsProof || combined.usageError instanceof OperationError && combined.usageError.code === 'auth')) {
        this.analytics.sample(account, 'failed');
        throw combined.usageError;
      }
      const identity = parseProviderIdentity(provider === 'codex' ? combined?.identity : await this.providers.identity(account));
      this.assertOpen();
      this.registered(account, provider, directory);
      if (identity.connected && identity.subscription && !identity.identity?.trim()) throw new OperationError('auth', '로그인 신원을 확인하지 못했습니다. 계정 정보를 다시 조회한 뒤 실행하세요.');
      if (identity.connected && identity.subscription && !identityCompatible(account, identity)) throw loginMismatch(account, identity);
      const reason = !identity.connected ? signedOut : !identity.subscription ? '구독 계정으로 로그인해야 구독 사용량과 자동 개시를 이용할 수 있습니다.' : undefined;
      const candidate: Account = { ...account, schedule: { ...account.schedule }, auth: !identity.connected ? 'signed-out' : identity.subscription ? 'connected' : 'error', subscription: identity.subscription,
        email: reason ? account.email : identity.email ?? account.email, plan: reason ? account.plan : identity.plan ?? account.plan, identity: reason ? account.identity : identity.identity, ...(!reason && identity.organization ? { organization: identity.organization } : {}) };
      if (reason) {
        candidate.authError = reason;
        candidate.usage = { ...account.usage, error: reason };
      } else delete candidate.authError;
      const left = !identity.connected && account.auth === 'connected' && !this.loginPending(account.id);
      if (!isDeepStrictEqual(account, candidate))
        this.store.commitAccount(account, candidate, left ? this.store.activity('로그인이 풀렸습니다.', 'error', account.id, signedOut) : undefined);
      if (reason) throw new Error(reason);
      return { identity, combined };
    } catch (error) {
      if (this.closing || error instanceof StatePublicationError || error instanceof StateValidationError) throw error;
      if (bulk && transientReadFailure(account, error)) {
        const prepare = () => this.identityFailure(account, error);
        // A repeated outage needs no slot in a write batch. Keep the cancellation
        // boundary and confirm the complete result against the live account first.
        if (this.queuedRefreshes.size > this.refreshActive.total && account.authError &&
            account.authError === account.usage.error && account.authError === safeError(error)) {
          await new Promise<void>(resolve => setImmediate(resolve));
          this.assertReadbackAccount(account);
          if (sameReadback(account, prepare())) throw error;
        }
        await this.queueReadback(account, prepare);
      } else this.recordIdentityFailure(account, error);
      throw error;
    }
  }
  private identityFailure(account: Account, error: unknown) {
    const unverified = error instanceof OperationError && error.code === 'auth' || error instanceof ClaudeIdentityUnavailableError && account.auth === 'signed-out';
    const left = error instanceof SignedOutError, message = left ? signedOut : safeError(error);
    const candidate: Account = { ...account, schedule: { ...account.schedule }, auth: left ? 'signed-out' : unverified ? 'error' : account.auth, ...(left ? { subscription: false } : {}), authError: message, usage: { ...account.usage, error: message } };
    if (account.pendingRedemption && error instanceof CodexUsageConflict)
      candidate.pendingRedemption = { ...account.pendingRedemption, verifyWorkspace: true };
    return candidate;
  }
  private recordIdentityFailure(account: Account, error: unknown) {
    const { auth, authError } = account;
    this.commitReadback(account, () => this.identityFailure(account, error));
    // A login attempt records its own result.
    if (account.authError === authError || this.loginPending(account.id)) return;
    if (error instanceof SignedOutError && auth === 'connected') this.recordFailure('로그인이 풀렸습니다.', error, account.id);
    else if (auth === 'connected' && account.auth === 'error' || systemErrorMessage(error)) this.recordFailure('로그인 연결을 확인하지 못했습니다.', error, account.id);
  }
  // The check before work can be the first to see a login that changed outside the app.
  private recordRejectedLogin(account: Account, error: unknown) {
    if (this.closing || !this.store.state.accounts.includes(account)) return;
    try { this.recordIdentityFailure(account, error); this.changed(); }
    catch { /* The refused work still reports why it did not start. */ }
  }
  finishLogin(session: ManagedSession) { return this.operation(() => this.completeLogin(session)); }
  private async completeLogin(session: ManagedSession) {
    const account = this.store.state.accounts.find(a => a.id === session.accountId);
    if (!account || this.finishingLogins.has(session.id)) return;
    // The app closed before this login's CLI exited. Only the account can tell whether it was saved.
    const interrupted = session.loginState === 'waiting' && session.state === 'stopped', previous = account.auth;
    if (!interrupted && session.loginState !== 'checking') return;
    this.finishingLogins.add(session.id);
    let reserved = false, locked = false, completed = false, first = false;
    try {
      await this.refreshFlights.get(account.id)?.catch(() => {});
      while (this.locks.has(account.id) || this.scheduler.isRunning(account.id) || this.switching(account.provider)) {
        this.assertOpen(); await new Promise<void>(resolve => setTimeout(resolve, 25));
      }
      this.assertOpen(); this.locks.set(account.id, 'account'); locked = true;
      await this.reserveRefresh(account.provider); reserved = true;
      let failure: string | undefined;
      try {
        const { identity, combined } = await this.refreshIdentity(account);
        this.assertOpen();
        // The login response can already contain a denial. Publish it before completing
        // the login, independently of saving a first default selection.
        if (combined) await this.refreshUsage(account, false, combined);
        await inheritClaudeOnboarding(this.home, account, async () => identity, candidate => { this.assertOpen(); return this.providers.verify(candidate); });
        this.assertOpen();
      } catch (error) {
        if (this.closing || error instanceof StatePublicationError || error instanceof StateValidationError) throw error;
        failure = safeError(error);
      }
      // An account that was already connected does not show that this attempt completed.
      const cancelled = interrupted && (failure === undefined ? previous === 'connected' : account.auth === 'signed-out');
      const candidate: ManagedSession = { ...session, loginState: cancelled ? 'cancelled' : failure === undefined ? 'complete' : 'error' };
      if (cancelled || failure === undefined) delete candidate.error;
      else candidate.error = failure;
      const activities = cancelled ? this.store.state.activities : failure === undefined
        ? this.store.activity('로그인을 완료했습니다.', 'success', account.id)
        : this.store.activity('로그인 연결을 확인하지 못했습니다.', 'error', account.id, failure);
      try { this.store.commitSession(session, candidate, activities); }
      catch (error) {
        // Only retry an unpublished local write. Never repeat the provider operation.
        if (!(error instanceof StatePublicationError) || !this.store.writable) throw error;
        if (error.publication === 'not-published') this.store.commitSession(session, candidate, activities);
        else if (error.publication === 'published-verified') this.store.log('로그인 결과를 저장했지만 후속 처리를 완료하지 못했습니다.', 'info', account.id, failureDetail(error));
        else throw error;
      }
      this.changed();
      if (failure === undefined) {
        if (!cancelled) first = this.initializeDefault(account);
        completed = true;
      }
    } catch (error) {
      if (pendingLogin(session) && (error instanceof StatePublicationError || error instanceof StateValidationError))
        session.error = this.store.storageError ?? '로그인 결과를 저장하지 못했습니다. 저장 공간과 폴더 권한을 확인하고 앱을 다시 시작하세요.';
      throw error;
    } finally {
      if (reserved) this.releaseRefresh(account.provider);
      if (locked) this.locks.delete(account.id);
      this.finishingLogins.delete(session.id);
      this.changed('background');
      if (!this.closing && this.store.writable) this.sessions.trimLogins();
    }
    // A refresh shows the account as busy, so work is not offered and then refused.
    const refreshing = completed && account.provider === 'claude' && this.startRefresh(account, { read: () => this.refreshUsage(account) });
    await Promise.all([refreshing, first && this.applyFirstDefault(account)]);
  }
  private initializeDefault(account: Account) {
    if (account.auth !== 'connected' || !account.subscription || this.store.state.active[account.provider]) return false;
    try { this.saveTerminalAccount(account); return true; }
    catch (error) {
      const message = `로그인은 완료됐지만 터미널 기본 계정을 저장하지 못했습니다. 터미널 연동에서 직접 선택하세요. ${safeError(error)}`;
      try { this.store.log('로그인은 완료됐지만 터미널 기본 계정을 선택하지 못했습니다.', 'error', account.id, message); } catch { /* Authentication remains confirmed if warning publication also fails. */ }
      throw new OperationError(operationError(error).code, message);
    }
  }
  // The account is ready without the terminal, which stays on the default CLI and shows how to turn it on.
  private async applyFirstDefault(account: Account) {
    try { await this.terminalIntegration.selectFirst(account.provider, () => { this.assertOpen(); this.assertConnected(); }, async () => { await this.ensureCli(account); }); this.noteTerminalAccounts(); }
    catch (error) { if (!this.closing) this.store.log('터미널 연동을 확인해 주세요.', 'error', account.id, failureDetail(error)); }
    this.changed('background');
  }
  private commitReadback(account: Account, prepare: PendingReadback['prepare']) {
    const candidate = prepare();
    if (!candidate) return false;
    if (!sameReadback(account, candidate)) this.store.commitAccount(account, candidate);
    return true;
  }
  // Keep each refresh permit and account lock until the shared publication completes.
  // Results that arrive while another publication waits for the disk share the next one.
  private queueReadback(account: Account, prepare: PendingReadback['prepare']) {
    if (this.closing) return Promise.reject(new Error('앱이 종료 중입니다. 새 작업을 시작할 수 없습니다.'));
    return new Promise<boolean>((resolve, reject) => {
      this.pendingReadbacks.push({ account, prepare, resolve, reject });
      if (this.pendingReadbacks.length === 1 && !this.readbackSave) setImmediate(() => {
        // Let nearby responses join one write only while the bulk queue is still busy.
        if (!this.closing && this.queuedRefreshes.size > this.refreshActive.total && this.pendingReadbacks.length < this.refreshActive.total)
          this.readbackTimer = setTimeout(() => this.publishReadbacks(), this.readbackDelay);
        else this.publishReadbacks();
      });
      else if (this.readbackTimer && this.pendingReadbacks.length === this.refreshActive.total) {
        clearTimeout(this.readbackTimer);
        this.readbackTimer = undefined;
        queueMicrotask(() => this.publishReadbacks());
      }
    });
  }
  private assertReadbackAccount(account: Account) {
    this.assertOpen();
    if (this.account(account.id) !== account) throw new Error('계정 등록 정보가 변경되었습니다. 다시 실행하세요.');
  }
  private publishReadbacks() {
    this.readbackTimer = undefined;
    const save = this.saveReadbacks(this.pendingReadbacks.splice(0)).finally(() => {
      this.readbackSave = undefined;
      if (this.pendingReadbacks.length) this.publishReadbacks();
    });
    this.readbackSave = save;
  }
  private async saveReadbacks(pending: PendingReadback[]) {
    // Recheck the profile and derive its patch from the current account, again after another save came first.
    const prepare = () => {
      const changes = new Map<Account, Account>();
      let guard: ProfileGuard | undefined;
      const access = pending.length > 1 ? (account: Account) => (guard ??= this.profileRoots.accessBatch(this.store.state.accounts))(account) : undefined;
      pending = pending.filter(item => {
        try {
          this.assertReadbackAccount(item.account);
          const candidate = item.prepare(access);
          if (candidate && !sameReadback(item.account, candidate)) { changes.set(item.account, candidate); return true; }
          item.resolve(!!candidate);
        } catch (error) { item.reject(error); }
        return false;
      });
      return changes;
    };
    try {
      const start = performance.now();
      await this.store.commitReadbacks(prepare);
      // Allow half the cost of a slow write for another result, up to 16 ms.
      // A new round starts with the short window again.
      if (pending.length) this.readbackDelay = Math.max(4, Math.min(16, Math.round((performance.now() - start) / 2)));
      for (const item of pending) item.resolve(true);
    } catch (error) {
      // Isolate a bad candidate only after validation failed before the write.
      // Never retry a storage failure on behalf of another account.
      if (error instanceof StateValidationError && pending.length > 1 && this.store.writable) {
        for (const item of pending) {
          try { item.resolve(this.commitReadback(item.account, item.prepare)); }
          catch (failure) { item.reject(failure); }
        }
      } else for (const item of pending) item.reject(error);
    }
  }
  private usageCandidate(account: Account, usage: Usage) {
    const candidate = { ...account, schedule: { ...account.schedule }, usage: mergeUsageReadback(account, usage) };
    if (usage.source === 'codex' && account.pendingRedemption?.verifyWorkspace) {
      candidate.pendingRedemption = { ...account.pendingRedemption };
      delete candidate.pendingRedemption.verifyWorkspace;
    }
    const previousDenial = codexAccessBlockReason(account), currentDenial = codexAccessBlockReason(candidate);
    if (!candidate.schedule.enabled && candidate.schedule.state === 'off' && previousDenial && candidate.schedule.error === previousDenial && currentDenial !== previousDenial) {
      if (currentDenial) candidate.schedule.error = currentDenial; else delete candidate.schedule.error;
    }
    this.scheduler.reconcileReadback(candidate, Date.now(), account);
    return candidate;
  }
  // Limits from the responses of running work, between two reads of the account. A busy account takes them on the next check.
  private sampleLimits(account: Account, sample: LimitSample) {
    if (this.closing || !this.store.writable || this.locks.has(account.id)) return false;
    const usage = account.auth === 'connected' ? sampledUsage(account, sample) : account.usage;
    if (usage !== account.usage && this.commitReadback(account, () => this.usageCandidate(account, usage))) this.changed();
    return true;
  }
  private async refreshUsage(account: Account, requireUsage = false, combined?: ProviderAccountRead, bulk = false) {
    try {
      const provider = account.provider, directory = account.directory;
      // A combined Codex result already passed the check before the provider call.
      if (!combined) this.registered(account);
      const usage = parseProviderUsage(combined ? this.readUsage(combined) : await this.providers.usage(account));
      const prepare = (access?: ProfileGuard) => {
        this.assertOpen();
        this.registered(account, provider, directory, access);
        return this.usageCandidate(account, usage);
      };
      if (bulk) {
        if (!await this.queueReadback(account, prepare)) return;
      } else if (!this.commitReadback(account, prepare)) return;
      this.analytics.sample(account,usage.updatedAt!==null&&usage.source!=='none'?'ready':'unknown');
    } catch (error) {
      if (this.closing || error instanceof StatePublicationError || error instanceof StateValidationError) throw error;
      const prepare = () => {
        // Limits from a response of running work stay in use while Claude gives no report.
        if (account.usage.source === 'claude-work' && usageStatus(account) === 'ready') return account;
        return { ...account, schedule: { ...account.schedule }, usage: { ...account.usage, error: safeError(error) } };
      };
      if (bulk && transientReadFailure(account, error)) {
        if (!await this.queueReadback(account, prepare)) return;
      } else if (!this.commitReadback(account, prepare)) return;
      this.analytics.sample(account,'failed');
      if (requireUsage) throw error;
    }
  }
  private reserveRefresh(provider: Provider, bulk = false) {
    return new Promise<void>(resolve => {
      this.refreshQueue.push({ provider, bulk, resolve });
      if (this.refreshActive[provider] < this.refreshLimits.provider) this.pumpRefresh();
    });
  }
  private releaseRefresh(provider: Provider) {
    this.refreshActive.total--; this.refreshActive[provider]--; this.pumpRefresh();
  }
  private pumpRefresh() {
    for (let index = 0; index < this.refreshQueue.length && this.refreshActive.total < this.refreshLimits.total;) {
      const item = this.refreshQueue[index];
      if (this.refreshActive[item.provider] >= this.refreshLimits.provider || (item.bulk && this.switching(item.provider))) { index++; continue; }
      this.refreshQueue.splice(index, 1); this.refreshActive.total++; this.refreshActive[item.provider]++; item.resolve();
    }
  }
  /** `progress` belongs to a round, which already reserved its slot. A read that a switch waits for takes a slot of its own at once. */
  private startRefresh(account: Account, { progress, ahead, read = () => this.refreshAccount(account, !!progress) }: { progress?: () => void; ahead?: boolean; read?: () => Promise<void> } = {}) {
    const notify = progress ?? (() => this.changed());
    const flight = (async () => {
      if (ahead) { this.refreshActive.total++; this.refreshActive[account.provider]++; }
      else if (!progress) await this.reserveRefresh(account.provider);
      try { this.assertOpen(); await read(); }
      finally { this.releaseRefresh(account.provider); }
    })();
    this.refreshFlights.set(account.id, flight); notify();
    const settled = () => { this.refreshFlights.delete(account.id); notify(); };
    void flight.then(settled, settled);
    return flight;
  }
  refresh(account: Account, requireUsage = false, ahead = false) {
    return this.operation(async () => {
      this.assertConnected();
      const flight = this.refreshFlights.get(account.id) ?? this.startRefresh(account, { ahead });
      try { await flight; } catch (error) { if (requireUsage || this.closing || error instanceof StatePublicationError || error instanceof StateValidationError) throw error; }
    });
  }
  private async refreshAccount(account: Account, bulk: boolean, verified?: ProviderAccountRead) {
    // Every check of all accounts would otherwise start Claude Code once more per account for an answer that cannot have changed.
    const known = bulk && account.auth === 'connected' && !account.authError && !account.usage.error && this.providers.loginConfirmed(account);
    const combined = known ? undefined : (await this.refreshIdentity(account, bulk, verified)).combined;
    await this.refreshUsage(account, true, combined, bulk);
  }
  private readUsage(result: ProviderAccountRead) {
    if (result.usageError) throw result.usageError;
    if (!result.usage) throw new Error('사용량 응답을 확인하지 못했습니다. 다시 조회하세요.');
    return result.usage;
  }
  refreshAll(trigger?: 'startup' | 'user', first?: readonly string[]) {
    // The renderer can finish a manual check while local CLI setup is still running.
    const checked = trigger === 'startup' ? this.startupReads : undefined;
    if (checked) this.startupReads = undefined;
    // A manual refresh can arrive during the startup or periodic round. Share
    // the report for that round instead of skipping every active account.
    return this.operation(() => {
      if (trigger === 'user') { this.refreshLimits = requestedReads; this.pumpRefresh(); }
      return this.refreshRound ??= this.refreshAccounts(checked, undefined, first).finally(() => {
        this.refreshRound = undefined; this.refreshLimits = backgroundReads;
      });
    });
  }
  private loginPending(id: string) {
    return this.store.activityCandidates().some(session => session.accountId === id && pendingLogin(session));
  }
  private async refreshAccounts(checked?: WeakSet<Account>, accounts: readonly Account[] = this.store.state.accounts, first: readonly string[] = []): Promise<RefreshReport> {
    if (!this.store.writable || this.isSeparated()) return { results: [] };
    if (!checked) await this.recheckMissingCli(accounts);
    this.readbackDelay = 4;
    const round = { processed: 0, total: accounts.length };
    let unsaved: StatePublicationError | undefined;
    const loggingIn = new Set(this.store.activityCandidates().filter(pendingLogin).map(session => session.accountId));
    let notice: NodeJS.Timeout | undefined, started = false;
    const progress = () => {
      if (!started) { started = true; this.refreshProgress = round; this.changed(); }
      else notice ??= setTimeout(() => {
        notice = undefined;
        // When all reads have completed, the next publication will retire this whole group.
        if (this.pendingReadbacks.length < this.refreshFlights.size) this.changed();
      }, 250);
    };
    const read = async (account: Account): Promise<RefreshReport['results'][number]> => {
      this.assertOpen();
      const accountId = account.id;
      const blocked = () => this.locks.has(account.id) || this.refreshFlights.has(account.id)
        || this.scheduler.isRunning(account.id) || this.switching(account.provider);
      if (loggingIn.has(accountId)) return { accountId, status: 'skipped', reason: 'login' };
      if (this.queuedRefreshes.has(accountId)) return { accountId, status: 'skipped', reason: 'busy' };
      if (account.owned && account.auth === 'unknown' && !account.authError && !this.store.loginAttempted(accountId)) return { accountId, status: 'skipped', reason: 'unchecked' };
      if (blocked()) return { accountId, status: 'skipped', reason: 'busy' };
      if (checked?.has(account)) return { accountId, status: 'skipped', reason: 'startup' };
      this.queuedRefreshes.add(account.id);
      await this.reserveRefresh(account.provider, true);
      this.queuedRefreshes.delete(account.id);
      const unavailable = this.closing || this.isSeparated() || !this.store.writable || !this.store.state.accounts.includes(account);
      const reason = unavailable ? 'unavailable' : this.loginPending(account.id) ? 'login' : blocked() ? 'busy' : undefined;
      if (reason) {
        this.releaseRefresh(account.provider); return { accountId, status: 'skipped', reason };
      }
      this.locks.set(account.id, 'read');
      try { await this.startRefresh(account, { progress }); return { accountId: account.id, status: 'success' as const }; }
      catch (error) {
        if (error instanceof StatePublicationError && error.publication === 'not-published') unsaved = error;
        return { accountId: account.id, status: 'error' as const, error: safeError(error) };
      }
      finally { this.locks.delete(account.id); }
    };
    try {
      // Accounts on screen come first, then those with the oldest values. The report keeps the order of the accounts.
      const place = (account: Account) => (first.indexOf(account.id) + 1) || first.length + 1;
      const reads = new Map([...accounts].sort((a, b) => place(a) - place(b) || (a.usage.updatedAt ?? 0) - (b.usage.updatedAt ?? 0)).map(account => [account, (async () => {
        try { return await read(account); }
        finally { round.processed++; }
      })()]));
      const results = await Promise.all(accounts.map(account => reads.get(account)!));
      if (unsaved) {
        this.unsavedUsage = { saved: this.store.saved, message: `새 사용량을 저장하지 못해 이전 사용량을 표시합니다. 저장 공간과 폴더 권한을 확인하세요. 기존 기록은 보존됩니다. (${safeError(unsaved)})` };
        this.changed();
      }
      return { results };
    } finally {
      clearTimeout(notice);
      if (this.refreshProgress === round) this.refreshProgress = undefined;
      if (started) this.changed();
    }
  }
  private get storageDue() { return this.codexStorage.due && !this.isSeparated(); }
  storageTick() {
    if (!this.storageDue) return Promise.resolve();
    return this.operation(() => this.codexStorage.tick());
  }
  cleanupTick() {
    // A tick between two passes proves nothing about the last failure.
    if (!this.storageDue) return Promise.resolve();
    // Another cleanup or account change only postpones this pass.
    return this.background('cleanup', '자동 대화 정리를 실행하지 못했습니다.', () => this.storageTick(),
      error => error instanceof OperationError && error.code === 'conflict');
  }
  invoke(raw: unknown, knownSessions?: unknown): Promise<unknown> {
    const type = raw && typeof raw === 'object' && 'type' in raw ? raw.type : undefined;
    const nativeDialog = type === 'directory.pick' || type === 'cli.choose'
      || (type === 'analytics.export' && !!this.host.pickUsageCsvPath);
    const pending = this.operation(
      () => this.executeCommand(raw, knownSessions),
      type !== 'snapshot' && !(typeof type === 'string' && type.startsWith('updates.')),
      !nativeDialog,
    );
    if (type === 'cliSettings.get') {
      // A reconciliation is finished only once the operation has left the
      // update/separation blockers. Later commands recheck their own inputs.
      const settled = () => { if (this.cliSettingsRead === read) this.cliSettingsRead = undefined; };
      // An invalid request can fail validation before waiting for a prior read.
      const read = Promise.allSettled([this.cliSettingsRead, pending]).then(settled);
      this.cliSettingsRead = read;
    }
    return pending;
  }
  private changesCodexStorage(command: Command) {
    const state = this.store.state;
    const profile = (id: string) => state.accounts.find(account => account.id === id)?.provider === 'codex';
    switch (command.type) {
      case 'account.add': case 'cliSettings.account': case 'cliSettings.update': case 'cliSettings.resolve': case 'cliSettings.follow': return command.provider === 'codex';
      case 'account.remove': case 'account.permissions.apply': case 'account.reconnect.apply':
      case 'account.workspace.resolve': case 'account.login': case 'session.start': return profile(command.id);
      case 'session.remove': case 'session.archive': case 'session.restore':
        return (this.store.privateSessionProvider(command.id) ?? state.sessions.find(row => row.id === command.id)?.provider) === 'codex';
      case 'session.restart':
        return state.sessions.find(item => item.id === command.id)?.provider === 'codex';
      case 'session.removeMany': case 'session.archiveMany': case 'session.restoreMany': {
        const ids = new Set(command.ids);
        return this.store.hasRegisteredSession(ids, 'codex');
      }
      case 'session.switch.preview': return profile(command.targetId);
      case 'session.switch.retry': case 'session.switch.recover':
        return state.switchOperations?.find(item => item.id === command.operationId)?.provider === 'codex';
      case 'settings.update': return command.settings.codexPath !== undefined;
      case 'session.switch.execute': case 'cli.refresh': case 'separation.apply': case 'separation.reconnect.apply': case 'record.rebuild': return true;
      default: return false;
    }
  }
  private async executeCommand(raw: unknown, knownSessions?: unknown): Promise<unknown> {
    const requested = sessionCacheId.safeParse(knownSessions);
    if (!requested.success) throw new OperationError('invalid', '작업 목록을 다시 확인하세요.');
    const reuse = requested.data;
    const result = commandSchema.safeParse(raw);
    if (!result.success) throw new OperationError('invalid', `요청 형식을 확인하세요 (${result.error.issues[0]?.path.join('.') || 'command'}).`);
    const command = result.data as Command;
    // Trailing spaces in typed text are usually accidental, but a folder name can end in one.
    if ('typedCwd' in command && command.typedCwd && !existsSync(command.cwd)) command.cwd = command.cwd.trimEnd();
    // A settings inspection or automatic cleanup can delay even the first account check.
    let queuedProject: ReturnType<typeof sessionProjectDirectory> | undefined;
    if (this.cliSettingsRead || this.cliSettingsFlight || this.codexStorage.deleting) {
      if (command.type === 'session.start') queuedProject = sessionProjectDirectory(command.cwd);
      if (command.type === 'session.restart') {
        const session = this.sessions.get(command.id);
        if (session.kind === 'work') queuedProject = this.sessions.projectFolder(session, command.cwd);
      }
    }
    // A work opened during a save starts once that save has ended. The save reports its own failure.
    while (this.cliSettingsFlight && (command.type === 'session.start' || command.type === 'session.restart')) {
      await Promise.allSettled([this.cliSettingsFlight]);
      this.assertOpen();
    }
    const save = savesCliSettings(command);
    const changesProfiles = profileCommands.has(command.type) || command.type === 'settings.update' &&
      (command.settings.claudePath !== undefined || command.settings.codexPath !== undefined);
    const cleanup = this.codexStorage.deleting && this.changesCodexStorage(command);
    const held = (command.type === 'session.switch.execute' || command.type === 'session.switch.retry') &&
      (cleanup || (this.cliSettingsRead && !this.cliSettingsFlight)) ? this.sessions.holdSwitchInput(command) : undefined;
    try {
      if (cleanup) {
        await this.codexStorage.yieldAutomatic();
        this.assertOpen();
      }
      // A settings read may start during cleanup. A pending save must still report its conflict.
      const waitForRead = changesProfiles || save ? !this.cliSettingsFlight : command.type === 'cliSettings.get' ||
        command.type === 'terminal.select' || command.type === 'session.switch.preview' || command.type === 'separation.inspect';
      if (waitForRead && this.cliSettingsRead) {
        await this.cliSettingsRead;
        this.assertOpen();
      }
      held?.check();
    } finally { held?.release(); }
    if (this.cliSettingsFlight && (changesProfiles || save))
      throw new OperationError('conflict', 'CLI 설정을 저장하고 있습니다. 적용이 끝난 뒤 다시 시도하세요.', true);
    if (save && this.profileChanges) throw new OperationError('conflict', 'CLI 실행 준비가 끝난 뒤 설정을 저장하세요.', true);
    const touchesStorage = this.changesCodexStorage(command);
    if (touchesStorage) {
      if (this.codexStorage.deleting) throw new OperationError('conflict', '대화 파일을 정리하고 있습니다. 완료 후 다시 시도하세요.', true);
      this.storageEpoch++;
      this.storageChanges++;
    }
    if (!changesProfiles && !touchesStorage) return this.dispatch(command, reuse);
    if (changesProfiles) this.profileChanges++;
    try { return await this.dispatch(command, reuse, queuedProject); }
    finally {
      if (changesProfiles) this.profileChanges--;
      if (touchesStorage) this.storageChanges--;
    }
  }
  private async dispatch(command: Command, reuse?: string, queuedProject?: ReturnType<typeof sessionProjectDirectory>): Promise<unknown> {
    if (command.type === 'snapshot') return this.snapshot();
    if (command.type === 'folder.resolve') return realFolder(command.cwd);
    if (command.type === 'session.prepare') { await this.checkAhead(this.account(command.id)); return null; }
    if (command.type === 'conversation.close') { await this.pastConversations.close(); return null; }
    if (skillLinksInvalidatingCommands.has(command.type)) this.invalidateSkillLinksCache();
    if (storageCommand(command)) return this.codexStorage.command(command);
    if (command.type === 'terminal.native' || command.type === 'terminal.nativeQuit') {
      await this.terminalIntegration.nativeRouting(command.type === 'terminal.native' && command.provider ? [command.provider] : undefined);
      this.changed();
      if (command.type === 'terminal.nativeQuit') this.host.quit?.();
      return command.type === 'terminal.native' ? this.snapshot(reuse) : null;
    }
    if ((command.type.startsWith('separation.') || command.type === 'cli.refresh' || command.type === 'cli.choose')) {
      const status = this.separationStatus();
      if (status.status === 'unavailable') throw new OperationError('storage', status.error);
    }
    if (command.type === 'separation.inspect') {
      if (this.store.state.sessions.some(isRunning)) throw new OperationError('conflict', '실행 중인 작업을 종료한 뒤 분리할 데이터를 다시 확인하세요.', true);
      await this.assertNoExternalRuns();
      return (await this.prepareSeparation()).inspection;
    }
    if (command.type === 'separation.apply') return this.applySeparation(command.revision);
    if (command.type === 'separation.reconnect.preview') return this.inspectReconnection();
    if (command.type === 'separation.reconnect.apply') return this.applyReconnection(command.revision);
    if (command.type === 'separation.copyCommand') {
      const account = this.account(command.id); this.profileRoots.access(account, this.store.state.accounts);
      const provider = account.provider, directory = account.directory, settings = { ...this.store.state.settings }, setting = settings[`${provider}Path`];
      const current = this.cliReadbacks.get(provider), candidates = [...cliCandidates(provider, this.home, settings)];
      const preferredPath = current?.setting === setting && current.status.available && candidates.includes(current.status.path) ? current.status.path : undefined;
      const status = preferredPath && current && currentCliStatus(provider, current.status, true) ? current.status
        : await resolveCliCapabilities(provider, this.home, settings, this.childScope, { capability: 'native', preferredPath, cacheDirectory: this.dataDirectory });
      this.assertOpen();
      if (this.account(command.id) !== account || account.provider !== provider || account.directory !== directory) throw new OperationError('conflict', '계정 등록 정보가 변경되었습니다. 다시 실행하세요.', true);
      this.profileRoots.access(account, this.store.state.accounts);
      if (setting !== this.cliSetting(provider)) throw new OperationError('conflict', '확인 중 CLI 실행 경로가 변경됐습니다. 최신 실행 파일을 다시 확인하세요.', true);
      if (!status.available || !currentCliStatus(provider, status)) throw new OperationError('cli-unavailable', '독립 CLI 실행 파일을 찾을 수 없습니다. 원본 실행 파일을 설치하거나 경로를 지정하세요.');
      const binary = status.path;
      const environment = account.provider === 'claude' && account.directory === join(this.home, '.claude') ? '-u CLAUDE_CONFIG_DIR' : `${account.provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'}=${shellQuote(account.directory)}`;
      const node = cliNodeDirectory(binary, this.home);
      const runtimePath = node ? `PATH=${shellQuote(node)}:"$PATH" ` : '';
      await this.host.copyText(`env ${environment} ${runtimePath}${shellQuote(binary)}`); return null;
    }
    const safePreferences = command.type === 'settings.update' && this.canUpdateSettings(command.settings);
    if (!safePreferences && !['storage.folder', 'app.restart', 'cli.refresh', 'cli.choose', 'account.folder', 'session.folder', 'session.stop', 'session.resize', 'session.buffer', 'directory.pick', 'clipboard.copy', 'clipboard.read', 'link.open', 'appearance.update', 'terminal.uninstall', 'terminal.recovery.inspect', 'terminal.recovery.resolve', 'notifications.read', 'notifications.dismiss'].includes(command.type) && !command.type.startsWith('updates.')) this.assertConnected();
    if (this.installingUpdate) throw new OperationError('conflict', '업데이트 설치를 준비 중입니다.');
    if (command.type.startsWith('updates.')) {
      const updates = this.host.updates;
      if (!updates) throw new OperationError('unsupported', '이 배포본에는 업데이트 서버가 연결되지 않았습니다. 다음 정식 배포본을 설치하세요.');
      const view = updates.snapshot([]);
      if (view.unavailableReason) throw new OperationError('unsupported', updateUnavailableMessages[view.unavailableReason]);
      if (command.type === 'updates.check') void updates.check().catch(() => {});
      if (command.type === 'updates.download') {
        if (!view.version) throw new OperationError('invalid', '먼저 새 업데이트를 확인하세요.');
        void updates.download().catch(() => {});
      }
      if (command.type === 'updates.cancel') await updates.cancel();
      if (command.type === 'updates.install') {
        this.store.assertWritable();
        const blockers = this.updateBlockers();
        this.store.save();
        if (!blockers.length) this.terminalIntegration.assertReadyForUpdate();
        updates.prepareInstall(blockers);
        this.installingUpdate = true;
      }
      this.changed(); return this.snapshot(reuse);
    }
    if(command.type.startsWith('analytics.')){
      const migration=this.analytics.prepareLedger('initialize');
      if(migration){await migration;this.assertOpen();this.assertConnected();}
    }
    if (command.type === 'analytics.forecast') return this.analytics.forecast(this.account(command.id).id);
    if (command.type === 'analytics.prices.get') return this.analytics.prices(command.beforeRevision);
    if(command.type==='analytics.prices.update'){this.store.assertWritable();return this.analytics.updatePrices(command.overrides,command.expected);}
    if (command.type === 'analytics.get' || command.type === 'analytics.collect') {
      const collect = command.type === 'analytics.collect';
      const query = markValidatedAnalyticsQuery(command.query);
      if (collect) this.store.assertWritable();
      else void this.analytics.collectRemote(query);
      const report = await this.analytics.reportInWorker(query, collect ? 'collect' : 'read');
      const error = this.sessions.workHistoryError;
      return error ? { ...report, error, partial: true } : report;
    }
    if (command.type === 'analytics.export') {
      if (!this.host.pickUsageCsvPath && !this.host.saveUsageCsv) throw new Error('CSV 저장 기능을 사용할 수 없습니다.');
      const query = markValidatedAnalyticsQuery(command.query);
      const authorized = this.analytics.csvAuthorization(query);
      const verify = () => { this.assertOpen(); authorized(); };
      // The page shows the current names too. The file tells repeated names apart without an email.
      const remote = query.allDevices ? this.devices.snapshot().devices.flatMap(device => device.local || !device.data ? [] : [device.data.accounts.map(account => ({ ...account, directory: '' }))]) : [];
      const names = new Map([this.store.state.accounts, ...remote].flatMap(accounts => accounts.map(account => [account.id, noticeAccountName(account, accounts)] as const)));
      const csv = await this.analytics.csvInWorker(query, names);
      verify();
      try {
        if (this.host.pickUsageCsvPath) {
          const filePath = await this.host.pickUsageCsvPath();
          if (!filePath) return null;
          verify();
          return await this.operation(() => saveUsageCsv(filePath, csv, verify), false, true);
        }
        return await this.host.saveUsageCsv!(csv, verify);
      }
      catch (error) {
        if (error instanceof Error && 'path' in error) {
          throw new Error('저장 폴더의 쓰기 권한과 남은 공간을 확인하거나 다른 위치를 선택하세요.');
        }
        throw error;
      }
    }
    if (command.type === 'conversation.list') return this.pastConversations.list(command.query);
    if (command.type === 'cliSettings.get') {
      while (this.cliSettingsFlight) {
        await this.cliSettingsFlight.catch(() => {});
        this.assertOpen(); this.assertConnected();
      }
      const view = await this.processCliSettings(command);
      this.cliSettings.remember(view);
      return view;
    }
    if (command.type === 'storage.folder') { await this.host.openFolder(this.dataDirectory); return this.snapshot(reuse); }
    if (command.type === 'record.rebuild') return this.rebuildRecord(command.record);
    if (command.type === 'app.restart') return null;
    if (command.type === 'cli.choose') return this.host.pickExecutable?.(command.provider) ?? null;
    if (command.type === 'cli.refresh') { await this.refreshCli(false, true); return this.snapshot(reuse); }
    if (command.type === 'accounts.refresh') return this.refreshAll('user', command.first);
    if (!['session.stop', 'session.resize', 'session.buffer', 'session.folder', 'directory.pick', 'clipboard.copy', 'clipboard.read', 'link.open', 'account.folder', 'terminal.recovery.inspect'].includes(command.type)) this.store.assertWritable();
    if (savesCliSettings(command)) {
      if (this.switching(command.provider) || [...this.preparing.values()].includes(command.provider)) throw new Error('CLI 실행 준비가 끝난 뒤 설정을 저장하세요.');
      this.workPrepCache.clear();
      this.cliSettingsFlight = this.processCliSettings(command);
      try { return await this.cliSettingsFlight; }
      catch (error) {
        // The window that would show this error is gone.
        if (this.closing) this.store.log('앱을 종료해 CLI 설정 저장이 중단됐습니다. 설정에서 값을 확인한 뒤 필요하면 다시 저장하세요.', 'error', undefined, command.provider === 'claude' ? 'Claude Code' : 'Codex');
        throw error;
      }
      finally { this.cliSettingsFlight = undefined; }
    }
    if (command.type === 'notifications.read' || command.type === 'notifications.dismiss') {
      const ids = new Set(command.ids);
      const notifications = (this.store.state.notifications ?? []).map(item => ids.has(item.id)
        ? { ...item, read: true, dismissed: item.dismissed || command.type === 'notifications.dismiss' } : item);
      try { this.store.commit({ notifications }); }
      finally { this.changed(); }
      return this.snapshot(reuse);
    }
    if (command.type === 'devices.configure') { await this.devices.configure(command); await this.pollDevices(); return this.snapshot(reuse); }
    if (command.type === 'devices.cancelPair') { this.devices.cancelPair(command.attempt); return this.snapshot(reuse); }
    if (command.type === 'devices.resumePair') { await this.devices.resumePair(); return this.snapshot(reuse); }
    if (command.type === 'devices.pairing') { this.devices.createPairing(); return this.snapshot(reuse); }
    if (command.type === 'devices.add') { await this.devices.add(command.address, command.port, command.code); return this.snapshot(reuse); }
    if (command.type === 'devices.remove') { this.devices.remove(command.id); return this.snapshot(reuse); }
    if (command.type === 'devices.revoke') { this.devices.revoke(command.id); return this.snapshot(reuse); }
    if (command.type === 'devices.refresh') { await this.pollDevices(true); return this.snapshot(reuse); }
    if (command.type === 'appearance.update') { await this.appearance.update(command.appearance, { deferRetention: true }); this.changed(); return this.snapshot(reuse); }
    if (command.type === 'directory.pick') return this.host.pickDirectory();
    if (command.type === 'clipboard.copy') { await this.host.copyText(command.text); return null; }
    if (command.type === 'link.open') {
      if (!this.host.openLink) throw new OperationError('unsupported', '브라우저를 열지 못했습니다.');
      await this.host.openLink(new URL(command.url).href); return null;
    }
    if (command.type === 'clipboard.read') return this.host.readText();
    if (command.type === 'terminal.install') {
      try {
        await this.terminalIntegration.install(command.shell, async () => {
          await this.checkCli();
          this.assertConnected();
          const enabled = (['claude', 'codex'] as const).filter(provider => {
            const active = this.store.state.accounts.find(account => account.id === this.store.state.active[provider]);
            return active?.provider === provider && active.auth === 'connected' && active.subscription && this.cli[provider].available;
          });
          return { providers: this.cliPaths(), automatic: this.automaticCliProviders(), enabled };
        });
        return this.snapshot(reuse);
      } finally { this.changed(); }
    }
    if (command.type === 'terminal.uninstall') { await this.terminalIntegration.uninstall(); this.changed(); return this.snapshot(reuse); }
    if (command.type === 'terminal.recovery.inspect') return this.terminalIntegration.recoveryInspect();
    if (command.type === 'terminal.recovery.resolve') { if (await this.terminalIntegration.recoveryResolve(command.id, command.revision, command.action)) await this.refreshCli(); this.changed(); return this.snapshot(reuse); }
    if (command.type === 'terminal.copyActivation') { await this.host.copyText(this.terminalIntegration.activation(command.shell)); return null; }
    if (command.type === 'terminal.copyCommand') {
      const account = this.account(command.id);
      await this.ensureCli(account);
      const source = command.sourceId ? this.account(command.sourceId) : undefined;
      if (source && source.provider !== account.provider) throw new OperationError('invalid', '같은 서비스의 원본 계정을 선택하세요.');
      const descriptor = source && command.nativeId ? { sourceId: source.id, nativeId: command.nativeId } : undefined;
      // The conversation continues in the folder that the command starts from.
      const folder = command.cwd === undefined ? '' : `cd ${shellQuote(sessionProjectDirectory(command.cwd, true).cwd)} && `;
      const text = await this.terminalIntegration.command(account, this.cliPaths(), command.resume, descriptor);
      this.assertOpen(); await this.host.copyText(folder + text); return null;
    }
    if (command.type === 'terminal.select') {
      await this.selectTerminalAccount(this.account(command.id));
      return this.snapshot(reuse);
    }
    if (command.type === 'schedule.adoptPaused') {
      this.store.commit({ pausedStarts: [...this.store.state.pausedStarts ?? [], ...command.ids] });
      this.changed(); return this.snapshot(reuse);
    }
    if (command.type === 'project.recent.remove') { this.store.commit({ recentProjects: (this.store.state.recentProjects ?? []).filter(project => project.cwd !== command.cwd) }); this.changed(); return this.snapshot(reuse); }
    if (command.type === 'folder.account.set' || command.type === 'folder.account.clear') {
      const cwd = command.type === 'folder.account.set' ? sessionProjectDirectory(command.cwd).cwd : command.cwd;
      const others = (this.store.state.folderAccounts ?? []).filter(item => item.cwd !== cwd);
      this.store.commit({ folderAccounts: command.type === 'folder.account.set' ? [...others, { cwd, accountId: this.account(command.id).id }] : others });
      this.changed(); return this.snapshot(reuse);
    }
    if (command.type === 'session.switch.preview') {
      const target = this.account(command.targetId), { sessionIds } = command;
      void this.checkAhead(target, () => this.confirmTarget(target, target.directory));
      return this.withSwitch(target, { kind: 'preview', sessionIds }, () => this.sessions.previewSwitch(target, sessionIds));
    }
    if (command.type === 'session.switch.execute') {
      const existing = (this.store.state.switchOperations ?? []).find(operation => operation.previewId === command.previewId);
      if (existing) return this.sessions.executeSwitch(command.previewId, command.revision);
      const { targetId, sessions } = this.sessions.confirmedPreview(command.previewId, command.revision);
      return this.switchWork(this.account(targetId), { kind: 'move', command, sessionIds: sessions.map(row => row.id) },
        prepare => this.sessions.executeSwitch(command.previewId, command.revision, prepare));
    }
    if (command.type === 'session.switch.retry') {
      const { targetId } = this.switchOperation(command.operationId), { sessionIds } = command;
      return this.switchWork(this.account(targetId), { kind: 'move', command, sessionIds },
        prepare => this.sessions.retrySwitch(command.operationId, sessionIds, command.revision, prepare));
    }
    if (command.type === 'session.switch.cancel') return this.cancelSwitch(command.id);
    if (command.type === 'session.switch.recover') {
      const { targetId, entries } = this.switchOperation(command.operationId), work = this.sessions.get(command.sessionId), restores = command.action === 'source';
      const source = entries.find(entry => entry.sessionId === work.id)?.source.accountId ?? work.accountId;
      const operation = await this.userWork(`recover:${work.id}`, '중단된 계정 전환을 복구하지 못했습니다.', targetId, () =>
        this.withSwitch(this.account(restores ? source : targetId), { kind: restores ? 'restore' : 'move', targetId, sessionIds: [work.id] }, prepare =>
          this.sessions.recoverSwitch(command.operationId, command.sessionId, command.action, command.revision, restores ? undefined : prepare)), publicWorkName(work));
      if (operation && operation.revision !== command.revision)
        this.recordSwitch('중단된 계정 전환을 복구했습니다.', { status: 'complete', entries: operation.entries.filter(entry => entry.sessionId === work.id) }, work.accountId);
      return operation;
    }
    if (command.type === 'settings.update') {
      while (this.settingsFlight) await this.settingsFlight;
      this.assertOpen();
      if (!this.canUpdateSettings(command.settings)) this.assertConnected();
      if (!command.settings) throw new Error('설정 값이 필요합니다.');
      if (command.expected && Object.entries(command.expected).some(([key, value]) => !isDeepStrictEqual(this.store.state.settings[key as keyof typeof command.expected], value))) throw new OperationError('conflict', '설정이 다른 창이나 작업에서 변경됐습니다. 최신 설정을 확인하고 다시 저장하세요.', true);
      const settings = { ...this.store.state.settings, ...command.settings };
      const pending = { ...this.store.state.settingsApplication?.pending, ...command.settings };
      for (const key of immediateSettings) if (Object.hasOwn(command.settings, key)) delete pending[key];
      const settingsApplication = Object.keys(pending).length ? { pending } : undefined;
      try { this.store.commit({ settings, settingsApplication }, () => { Object.assign(this.store.state.settings, command.settings); this.store.state.settingsApplication = settingsApplication; }); }
      finally { this.changed(); }
      await this.applyPendingSettings();
      return this.snapshot(reuse);
    }
    if (command.type === 'account.folders') return {
      ...(this.originalWasUsed(command.provider) && { original: true as const }),
      ...(command.name !== undefined && { create: this.newProfileFolder(command.provider, command.name).directory }),
      removed: this.profileRoots.removedProfiles(command.provider, this.store.state.accounts).map(({ id, directory }) => ({ id, directory })),
    };
    if (command.type === 'account.folders.inspect') {
      const { revision, identity } = await this.inspectRemoved(command.id);
      return { revision, connected: identity.connected, email: identity.email, ...(identity.organization && { organization: identity.organization }) };
    }
    if (command.type === 'account.add') {
      if (!command.name || !command.provider) throw new Error('계정 이름과 서비스를 선택하세요.');
      if (command.existing && command.settingsSource) throw new Error('기본 폴더 연결에는 설정 가져오기를 적용할 수 없습니다.');
      if (command.removed && (command.existing || command.settingsSource)) throw new Error('제거한 계정의 폴더를 다시 연결할 때는 다른 폴더나 설정 가져오기를 함께 고를 수 없습니다.');
      const removed = command.removed && await this.inspectRemoved(command.removed.id);
      if (removed && (removed.profile.provider !== command.provider || removed.revision !== command.removed!.revision || this.store.state.accounts.some(item => item.id === removed.profile.id)))
        throw new OperationError('conflict', '확인한 뒤 폴더나 로그인이 바뀌어 추가하지 않았습니다. 표시된 계정을 확인하고 다시 추가하세요.', true);
      let settings;
      if (command.settingsSource) {
        const source = command.settingsSource === 'default' ? null : this.account(command.settingsSource);
        if (source && source.provider !== command.provider) throw new Error('같은 서비스의 계정을 선택하세요.');
        if (source) this.registered(source);
        settings = initialProfileSettings(command.provider, source?.directory ?? join(this.home, `.${command.provider}`));
      }
      const imported = settings && this.cliSettings.initialValues(command.provider, settings.selected, this.cli[command.provider].version);
      const initial = !this.store.state.accounts.some(candidate => candidate.provider === command.provider);
      const { slug, directory } = removed ? removed.profile : command.existing ? { slug: 'default', directory: join(this.home, `.${command.provider}`) } : this.newProfileFolder(command.provider, command.name);
      if (command.existing) {
        const problem = this.originalFolderProblem(command.provider);
        if (problem) throw new Error(problem);
      } else if (!removed && command.directory && command.directory !== directory)
        throw new OperationError('conflict', '만들 폴더의 이름이 바뀌어 추가하지 않았습니다. 표시된 폴더를 확인하고 다시 추가하세요.', true);
      const account = newAccount(removed ? removed.profile : { id: randomUUID(), provider: command.provider, slug, directory, owned: !command.existing }, command.name);
      if (account.owned) this.profileRoots.validate(account);
      const created = account.owned && !removed ? (mkdirSync(directory, { mode: 0o700 }), lstatSync(directory)) : null;
      let registered = false;
      try {
        if (account.owned) {
          this.profileRoots.verify(account, this.store.state.accounts);
          registered = true;
          if (settings) {
            prepareFilePublication(directory, join(directory, settings.filename), Buffer.from(settings.contents), null, [settings.snapshot], this.terminalIntegration.entry, 'config').publish();
          }
        }
        if (removed || command.existing) { this.cliSettings.reclaim(account); this.workspace.settings.reclaim(account); }
        try { this.store.commit({ accounts: [...this.store.state.accounts, account], activities: this.store.activity(removed ? '제거한 계정의 폴더를 다시 연결했습니다.' : '계정을 추가했습니다.', 'success', account.id, directory) }); }
        finally { this.changed(); }
      } catch (error) {
        // Delete only our empty, unchanged, entirely unpublished directory.
        // An unreadable registry or ambiguous publication preserves the folder.
        try {
          if (created && !registered && !this.store.state.accounts.some(a => a.id === account.id) && !this.profileRoots.hasBinding(account)) {
            const current = lstatSync(directory);
            if (current.isDirectory() && !current.isSymbolicLink() && current.dev === created.dev && current.ino === created.ino) rmdirSync(directory);
          }
        } catch { /* Preserved for recovery, including nonempty or changed roots. */ }
        throw error;
      }
      const settingsReplaced: string[] = [];
      try {
        if (initial && imported) this.cliSettings.seedDefaults(account.provider, imported);
        this.workspace.reclaimStorage(account);
        // A reconnected folder keeps its own settings. The first work compares them with the shared ones.
        const root = (candidate: Account) => this.registered(candidate);
        if (!removed) this.cliSettings.apply(account, root);
        if (imported) {
          // Same as choosing the shared value for every difference in the settings.
          const { conflicts, failures } = this.workspace.settings.conflicts([account], root);
          if (failures.has(account.id)) throw failures.get(account.id);
          this.workspace.settings.settle([account], Object.fromEntries(conflicts.map(({ id }) => [id, 'shared'])), root);
          settingsReplaced.push(...this.cliSettings.replacedImports(account, imported), ...conflicts.flatMap(({ accounts: [own] }) => own.values.filter(({ value }) => value !== undefined).map(({ name }) => name)));
          if (settingsReplaced.length) this.store.log(`가져온 설정 중 공통 설정과 다른 항목은 공통값을 사용합니다: ${settingsReplaced.join(', ')}`, 'info', account.id);
        }
        this.sharedSkills.sync([account], this.store.state.settings.sharedSkills, this.store.state.accounts);
        if (command.existing) this.workspace.reclaimDefault(account);
        if (command.existing || removed?.identity.connected) { await this.refresh(account); if (this.initializeDefault(account)) await this.applyFirstDefault(account); }
      } catch (error) { throw new OperationError(operationError(error).code, `계정은 추가됐지만 후속 연결을 완료하지 못했습니다. ${safeError(error)}`, operationError(error).retryable); }
      return command.settingsSource && !settings ? { ...account, settingsMissing: true } : settingsReplaced.length ? { ...account, settingsReplaced } : account;
    }
    if (command.type === 'session.archiveMany' || command.type === 'session.restoreMany') {
      this.sessions.archiveMany(command.ids, command.type === 'session.archiveMany');
      return this.snapshot(reuse);
    }
    if (command.type === 'session.removeMany') {
      this.sessions.removeMany(command.ids, session => {
        if (this.locks.has(session.accountId) || this.preparing.has(session.accountId) || this.switching(session.provider)) throw new OperationError('conflict', '작업 준비 또는 계정 처리가 진행 중입니다. 잠시 기다려 주세요.', true);
      });
      return this.snapshot(reuse);
    }
    if (command.type === 'session.leaveClosed') {
      const { ids } = command;
      this.store.commit({ interruptedWork: (this.store.state.interruptedWork ?? []).filter(id => !ids.includes(id)) });
      this.changed(); return this.snapshot(reuse);
    }
    if (command.type === 'session.folder') {
      const session = this.sessions.get(command.sessionId);
      this.sessions.projectFolder(session);
      if (this.host.showItemInFolder) await this.host.showItemInFolder(session.cwd);
      else await this.host.openFolder(session.cwd);
      return null;
    }
    if (command.type.startsWith('session.')) {
      if (!('id' in command) || !command.id) throw new Error('작업 ID가 필요합니다.');
      if (command.type === 'session.start') {
        const dimensions = command.cols !== undefined && command.rows !== undefined ? { cols: command.cols, rows: command.rows } : undefined;
        const project = sessionProjectDirectory(command.cwd, false, queuedProject);
        return this.startWork(`${command.id}:${project.cwd}`, command.id, publicWorkName({ kind: 'work', name: command.name, cwd: project.cwd }), () => this.prepareSession(command.id, true, async (a, settingsRevision) =>
          this.sessions.start(a, project.cwd, command.name, 'work', project, dimensions, settingsRevision, command.nativeId === undefined ? undefined : await this.pastConversation(a, command.nativeId))));
      }
      if (command.type === 'session.archive') { this.sessions.archive(command.id); return this.snapshot(reuse); }
      if (command.type === 'session.restore') { this.sessions.restore(command.id); return this.snapshot(reuse); }
      if (command.type === 'session.rename') { this.sessions.rename(command.id, command.name); return this.snapshot(reuse); }
      if (command.type === 'session.relocate') { this.sessions.relocate(command.id, command.cwd); return this.snapshot(reuse); }
      if (command.type === 'session.remove') { this.sessions.remove(command.id); return this.snapshot(reuse); }
      if (command.type === 'session.input') {
        if (!await this.sessions.input(command.id, command.data, command.generation, command.plainMultiline)) throw new OperationError('conflict', '작업 상태가 변경되어 입력을 모두 전달하지 못했습니다. 터미널 기록을 확인하세요.');
        return null;
      }
      if (command.type === 'session.loginCode') { this.sessions.submitLoginCode(command.id, command.code, command.generation); return null; }
      if (command.type === 'session.resize') { this.sessions.resize(command.id, command.cols, command.rows); return null; }
      if (command.type === 'session.buffer') return this.sessions.replay(command.id);
      if (command.type === 'session.stop') { await this.sessions.stop(command.id); return this.snapshot(reuse); }
      if (command.type === 'session.restart') {
        const dimensions = command.cols !== undefined && command.rows !== undefined ? { cols: command.cols, rows: command.rows } : undefined;
        const session = this.sessions.assertRestartable(command.id);
        const work = session.kind === 'work';
        const project = this.sessions.projectFolder(session, command.cwd, queuedProject);
        const restart = () => this.prepareSession(session.accountId, work, (_account, settingsRevision) =>
          this.sessions.restart(command.id, work ? project : undefined, dimensions, work ? settingsRevision : undefined, command.cwd !== undefined));
        return work ? this.startWork(session.id, session.accountId, publicWorkName(session), restart) : restart();
      }
    }
    if (!('id' in command) || !command.id) throw new Error('계정 ID가 필요합니다.');
    const account = this.account(command.id);
    if (command.type === 'account.folder') {
      await this.host.openFolder(account.directory);
      return this.snapshot(reuse);
    }
    if (command.type === 'account.webProfile') {
      const profile = this.webProfile(account);
      return lstatSync(profile, { throwIfNoEntry: false }) ? profile : null;
    }
    if (this.locks.has(account.id) || this.refreshFlights.has(account.id) || this.scheduler.isRunning(account.id) || this.switching(account.provider)) throw new OperationError('conflict', '이 계정의 작업이 진행 중입니다. 잠시 기다려 주세요.', true);
    this.locks.set(account.id, command.type === 'account.refresh' ? 'read' : sharedAccountCommands.has(command.type) ? 'provider' : 'account');
    let resetOutcome: ResetOutcome | undefined;
    const earlier = this.store.state.activities[0]?.id;
    try {
      switch (command.type) {
        case 'account.workspace.inspect': return await this.workspace.inspect(account);
        case 'account.workspace.resolve': await this.workspace.resolve(account, command.revision, command.selections, path => this.sessions.workUsing(path)); this.changed(); return this.snapshot(reuse);
        case 'account.reconnect.preview': return (await this.inspectReconnect(account, false)).preview;
        case 'account.reconnect.apply': await this.reconnect(account, command.revision, !!command.acceptBackup); break;
        case 'account.permissions.preview':
        case 'account.permissions.apply': {
          if (!account.owned) throw new Error('연결한 기본 폴더의 권한은 CLI에서 직접 변경하세요.');
          const root = this.profileRoots.verify(account, this.store.state.accounts);
          const inherit = command.source === 'shared';
          const source = command.source === 'default' || inherit ? null : this.account(command.source);
          if (source && source.provider !== account.provider) throw new Error('같은 서비스의 계정을 선택하세요.');
          if (source) this.registered(source);
          const scope = this.workspace.settings.permissionScope(account, inherit);
          const change = profilePermissionChange(account.provider, inherit ? 'shared' : source?.directory ?? join(this.home, `.${account.provider}`), account.directory, root, this.terminalIntegration.entry, scope.common);
          if (command.type === 'account.permissions.preview') return change.preview;
          change.apply(command.revision, inherit ? undefined : scope.change);
          if (inherit) scope.change();
          this.store.log('실행 권한 설정을 가져왔습니다. CLI를 재시작하세요.', 'success', account.id);
          break;
        }
        case 'account.update': {
          const expected = command.expected;
          if (expected && (account.createdAt !== expected.createdAt ||
              command.name !== undefined && account.name !== expected.name && account.name !== command.name ||
              command.renewalAt !== undefined && account.renewalAt !== expected.renewalAt && account.renewalAt !== command.renewalAt))
            throw new OperationError('conflict', '편집 중에 계정 정보가 변경되어 저장하지 않았습니다. 계정 상세를 다시 열어 최신 값을 확인하세요.');
          const candidate = { ...account, schedule: { ...account.schedule } };
          const scheduleChanged = command.schedule ? this.applySchedule(candidate, command.schedule) : false;
          if (command.name !== undefined) candidate.name = command.name;
          if (command.renewalAt !== undefined) candidate.renewalAt = command.renewalAt;
          if (scheduleChanged) this.commitSchedule(account, candidate);
          else this.store.commitAccount(account, candidate);
          this.changed(); return this.snapshot(reuse);
        }
        case 'account.remove': {
          if (account.pendingRedemption) throw new OperationError('uncertain', '이전에 요청한 리셋권의 결과를 먼저 확인해야 합니다. 같은 리셋권으로 다시 시도하세요.');
          if (this.switching(account.provider)) throw new Error('계정 전환이 진행 중입니다. 잠시 기다려 주세요.');
          const { provider } = account, wasDefault = this.store.state.active[provider] === account.id;
          const assertCurrent = () => {
            this.sessions.assertRemovable(account.id);
            this.workspace.assertRemovable(account);
            if (this.store.referencesAccount(account.id)) throw new Error('완료되지 않은 계정 전환 기록을 먼저 복구하세요.');
            const state = wasDefault ? { ...this.store.state, active: { ...this.store.state.active, [provider]: account.id } } : this.store.state;
            const revision = createHash('sha256').update(accountRemovalScope(state, account.id)).digest('hex');
            if (command.revision !== revision) throw new OperationError('conflict', '계정이나 함께 지워질 기록이 바뀌어 제거하지 않았습니다. 계정 상세에서 다시 확인하세요.');
          };
          assertCurrent();
          if (command.nextDefault) {
            const next = this.account(command.nextDefault);
            if (!wasDefault || next === account || next.provider !== provider) throw new OperationError('invalid', '제거한 뒤 사용할 같은 서비스의 계정을 다시 선택하세요.');
            await this.selectTerminalAccount(next); this.assertOpen(); assertCurrent();
          }
          let root: DirectoryIdentity | undefined;
          try { root = this.profileRoots.access(account, this.store.state.accounts); } catch { /* Metadata removal is allowed for an unavailable profile. */ }
          const active = { ...this.store.state.active };
          if (active[account.provider] === account.id) delete active[account.provider];
          const records = accountRemovalRecords(this.store.state, account.id);
          const { sessions, removed, switchOperations, folderAccounts } = records;
          const activities = this.store.activity(accountRemoved, 'info', account.id, account.name)
            .map(event => event.accountId === account.id ? { ...event, provider: account.provider } : event);
          const patch = { switchOperations, accounts: this.store.state.accounts.filter(a => a.id !== account.id), sessions, active, activities, ...(folderAccounts && { folderAccounts }) };
          const cleanup: string[] = [];
          const report = (issue: keyof typeof removalIssues, error: unknown) => {
            const reason = error instanceof StatePublicationError && error.publication !== 'publication-unknown' && error.cause instanceof Error
              ? error.cause : error;
            const detail = reason instanceof StateFileBusyError ? '다른 프로세스가 상태를 저장하고 있습니다.' : safeError(reason).replace(/[\r\n]+/g, ' ');
            // Leave room for each independent issue in the bounded operation message.
            cleanup.push(removalIssues[issue], detail.length > 150 ? detail.slice(0, 150) + '…' : detail);
          };
          let warning: StatePublicationError | undefined;
          try {
            this.cliSettings.forget(account, () => {
              try { this.store.commit(patch, () => { Object.assign(this.store.state, patch); this.sessions.forget(removed); }); }
              catch (error) {
                if (!(error instanceof StatePublicationError) || error.publication !== 'published-verified') throw error;
                warning = error;
              }
            });
          } catch (error) {
            if (this.store.state.accounts !== patch.accounts) {
              if (error instanceof StateFileBusyError) throw new OperationError('conflict', error.message, true);
              throw error;
            }
            report(error instanceof StatePublicationError && error.publication === 'published-verified' ? 'confirmed' : 'cli', error);
          }
          this.workPrepCache.delete(account.id);
          this.changed();
          try { this.workspace.settings.forget(account); }
          catch (error) { report('workspace', error); }
          try { if (!root) throw new Error('등록한 폴더를 확인할 수 없어 스킬 연결을 보존했습니다.'); this.sharedSkills.disconnectRemoved(account, root); }
          catch (error) { report('skills', error); }
          if (wasDefault && !command.nextDefault) {
            try { await this.leaveDefault(provider); this.changed('background'); }
            catch (error) { report('terminal', error); }
          }
          if (cleanup.length) {
            if (warning) report('registry', warning);
            throw new OperationError('storage', [removalNotice, ...cleanup].join('\n'));
          }
          if (warning) throw warning;
          return this.snapshot(reuse);
        }
        case 'account.refresh': await this.recheckMissingCli([account]); await this.refresh(account); break;
        case 'account.login': {
          if (!account.owned) throw new OperationError('auth', '이 계정은 원래 CLI에서 로그인합니다. 터미널에서 로그인한 뒤 ‘계정 상태 다시 확인’을 누르세요.');
          this.registered(account);
          await this.ensureCli(account);
          return await this.sessions.start(account, account.directory, `${account.name} 로그인`, 'login');
        }
        case 'account.usagePage': {
          const url = account.provider === 'claude' ? 'https://claude.ai/settings/usage' : 'https://chatgpt.com/codex/settings/usage';
          const browser = findChromiumBrowser(this.home);
          if (!browser) throw new Error('계정별 웹 창을 열려면 Chrome·Brave·Arc·Edge 등 Chromium 기반 브라우저를 설치하세요.');
          const profile = this.webProfile(account); mkdirSync(profile, { recursive: true, mode: 0o700 });
          const child = spawn(browser.path, [`--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', url], { detached: true, stdio: 'ignore' });
          await new Promise<void>((resolve, reject) => {
            let timer: NodeJS.Timeout | undefined;
            let confirm: NodeJS.Immediate | undefined;
            const settle = (error?: Error) => {
              if (timer) { clearTimeout(timer); timer = undefined; }
              if (confirm) { clearImmediate(confirm); confirm = undefined; }
              child.off('spawn', spawned);
              child.off('error', settle);
              child.off('exit', exited);
              child.unref();
              if (error) reject(error); else resolve();
            };
            const exited = (code: number | null, signal: NodeJS.Signals | null) => {
              settle(code === 0 ? undefined : new Error(`${browser.name} 실행을 확인하지 못했습니다 (${signal ?? code}).`));
            };
            const spawned = () => {
              // A delayed timer can run before an already pending child exit.
              // Let the event loop poll for that exit before accepting a live browser.
              timer = setTimeout(() => { confirm = setImmediate(settle); }, 500);
            };
            child.once('spawn', spawned);
            child.once('error', settle);
            child.once('exit', exited);
          });
          break;
        }
        case 'schedule.update': {
          const candidate = { ...account, schedule: { ...account.schedule } };
          if (this.applySchedule(candidate, command)) this.commitSchedule(account, candidate, command.paused);
          this.changed(); return this.snapshot(reuse);
        }
        case 'schedule.run': {
          if (command.expected && !scheduleMatches(account.schedule, command.expected)) throw new OperationError('conflict', '자동 개시 상태가 변경됐습니다. 최신 상태를 확인하고 다시 설정하세요.');
          if (account.schedule.state === 'uncertain' && (!command.expected || !command.acknowledgeUncertain))
            throw new OperationError('uncertain', '이전 전송 결과를 먼저 확인한 뒤 수동 개시를 다시 시도하세요.');
          await this.scheduler.execute(account, true); break;
        }
        case 'reset.use': {
          if (account.provider !== 'codex') throw new Error('Claude 리셋권은 공식 Usage 화면에서 사용해 주세요.');
          const pending = account.pendingRedemption;
          if (pending && !command.expectedKey) throw new OperationError('uncertain', '이전에 요청한 리셋권의 결과를 먼저 확인해야 합니다. 같은 리셋권으로 다시 시도하세요.');
          if (pending?.idempotencyKey !== command.expectedKey || (pending && pending.creditId !== command.creditId))
            throw new OperationError('conflict', '이전 리셋 요청이 변경되었거나 이미 확인됐습니다. 최신 내역을 확인하세요.');
          if (!pending) {
            const target = command.expectedTarget ?? resetTarget(account);
            const checkTarget = () => {
              if (!resetTargetMatches(account, target))
                throw new OperationError('conflict', '로그인 계정이나 작업 공간이 변경되어 리셋 요청을 보내지 않았습니다. 계정을 새로고침하고 리셋권을 다시 확인하세요.', true);
            };
            checkTarget();
            assertSubscription(account);
            await this.refresh(account, true); this.assertOpen(); assertSubscription(account);
            checkTarget();
            assertNewCodexRedemption(account, command.creditId);
          }
          const request = pending ? { ...pending } : { idempotencyKey: randomUUID(), creditId: command.creditId };
          const { identity, email } = account, workspace = account.usage.codexAccess?.accountId;
          const { outcome } = await this.providers.consume(account, request.idempotencyKey, request.creditId, promotedId => {
            this.assertOpen(); this.registered(account);
            if (account.identity !== identity || account.email !== email || account.usage.codexAccess?.accountId !== workspace ||
                !isDeepStrictEqual(account.pendingRedemption, pending && request))
              throw new OperationError('conflict', '이전 리셋 요청이 변경되었거나 이미 확인됐습니다. 최신 내역을 확인하세요.');
            if (pending) {
              // A lost reply must not leave an email-only binding after a verified ID was used.
              if (promotedId) this.store.commitAccount(account, { ...account, identity: promotedId });
              return;
            }
            assertNewCodexRedemption(account, request.creditId);
            this.store.commitAccount(account, { ...account, pendingRedemption: request });
          }).catch(error => {
            if (!this.closing && pending && error instanceof OperationError && error.code === 'auth') this.recordIdentityFailure(account, error);
            throw error;
          });
          resetOutcome = outcome;
          this.assertOpen();
          const accepted = outcome === 'reset' || outcome === 'alreadyRedeemed';
          const invalidate = () => {
            // Retain the workspace binding and explicit access restrictions through the reread.
            const usage = accepted ? { ...blankUsage(), codexAccess: account.usage.codexAccess }
              : { ...account.usage, credits: [], resetCount: null };
            const candidate = { ...account, usage };
            delete candidate.pendingRedemption;
            this.store.commitAccount(account, candidate);
          };
          invalidate();
          try {
            await this.refresh(account, true);
          } catch (error) {
            if (accepted) {
              const warning = '리셋권 사용은 확인됐지만 남은 리셋권 수를 확인하지 못했습니다.';
              const activities = this.store.activity(warning, 'info', account.id, failureDetail(error));
              if (account.usage.updatedAt === null && !account.usage.error)
                this.store.commitAccount(account, { ...account, usage: { ...account.usage, error: warning } }, activities);
              else this.store.commit({ activities });
              break;
            }
          }
          if (outcome === 'noCredit' && account.usage.resetCount && (!request.creditId || account.usage.credits.some(c => c.id === request.creditId && c.status === 'available'))) invalidate();
          if (!accepted) throw new Error(outcome === 'noCredit' ? '사용 가능한 리셋권이 없습니다.' : '현재 리셋할 수 있는 한도가 없습니다.');
          this.store.log('Codex 리셋권을 사용했습니다.', 'success', account.id);
          break;
        }
        case 'reset.add':
          if (!command.title) throw new Error('리셋권 이름을 입력하세요.');
          this.store.commitAccount(account, { ...account, manualCredits: [...account.manualCredits, { id: randomUUID(), title: command.title, expiresAt: command.expiresAt, status: 'available', source: 'manual' }] });
          this.changed(); return this.snapshot(reuse);
        case 'reset.update': {
          if (!command.title) throw new Error('리셋권 이름을 입력하세요.');
          if (!account.manualCredits.some(c => c.id === command.creditId)) throw new Error('리셋권 메모를 찾을 수 없습니다.');
          this.store.commitAccount(account, {
            ...account,
            manualCredits: account.manualCredits.map(c => c.id === command.creditId ? { ...c, title: command.title, expiresAt: command.expiresAt } : c),
          });
          this.changed(); return this.snapshot(reuse);
        }
        case 'reset.remove': {
          if (!account.manualCredits.some(c => c.id === command.creditId)) throw new Error('리셋권 메모를 찾을 수 없습니다.');
          this.store.commitAccount(account, {
            ...account,
            manualCredits: account.manualCredits.filter(c => c.id !== command.creditId),
          });
          this.changed(); return this.snapshot(reuse);
        }
        case 'reset.mark': {
          if (!account.manualCredits.some(c => c.id === command.creditId)) throw new Error('리셋권 메모를 찾을 수 없습니다.');
          this.store.commitAccount(account, { ...account, manualCredits: account.manualCredits.map(c => c.id === command.creditId ? { ...c, status: command.undo ? 'available' : 'used' } : c) });
          this.changed(); return this.snapshot(reuse);
        }
        default: throw new Error('지원하지 않는 작업입니다.');
      }
      this.assertOpen(); this.changed(); return this.snapshot(reuse);
    } catch (error) {
      if (!this.closing && !(error instanceof StateValidationError) && !(error instanceof StatePublicationError)) {
        const removed = command.type === 'account.remove' && !this.store.state.accounts.includes(account);
        const unconfirmed = command.type === 'reset.use' && error instanceof OperationError && error.code === 'uncertain';
        const [latest] = this.store.state.activities;
        // The scheduler has recorded this start as one to check. A second entry would call it a failure.
        const recorded = command.type === 'schedule.run' && latest?.title === unconfirmedStart && latest.accountId === account.id && latest.id !== earlier;
        try { if (!recorded) this.store.log(removed ? '계정 제거 후 확인할 항목이 있습니다.' : unconfirmed ? unconfirmedReset : command.type === 'account.login' ? '로그인 연결을 확인하지 못했습니다.' : '작업을 완료하지 못했습니다.', 'error', account.id, failureDetail(error)); } catch { /* Preserve the operation error when logging also fails. */ }
      }
      this.changed('background');
      if (command.type === 'reset.use' && error instanceof StatePublicationError) throw resetStorageFailure(error, resetOutcome);
      throw error;
    }
    finally { this.locks.delete(account.id); }
  }
  private switchOperation(operationId: string) {
    const operation = this.store.state.switchOperations?.find(item => item.id === operationId);
    if (!operation) throw new OperationError('invalid', '계정 전환 기록을 찾을 수 없습니다.');
    return operation;
  }
  private switching(provider: Provider) { return this.switches.some(item => item.provider === provider); }
  // Reads never hold a switch up, and whatever else another account does changes only that account.
  // So a switch waits for work on its new account, and for changes to what all accounts of the provider share.
  private switchWait({ id, provider, kind, account }: ActiveSwitch): Omit<Extract<SwitchStage, { kind: 'waiting' }>, 'kind'> | undefined {
    if (this.store.state.sessions.some(session => session.kind === 'login' && session.accountId === account.id &&
      (this.sessions.terminals.has(session.id) || session.loginState === 'checking' || session.loginState === 'waiting')))
      throw new OperationError('conflict', '진행 중인 로그인을 먼저 완료하거나 종료해 주세요.', true);
    if (this.switches.find(item => item.provider === provider)!.id !== id) return { for: 'switch' };
    const changing = this.store.state.accounts.find(item => item.provider === provider && this.locks.get(item.id) === 'provider');
    if (changing) return { for: 'account', accountId: changing.id };
    const starting = [...this.preparing].find(([, value]) => value === provider);
    if (starting) return { for: 'work', accountId: starting[0] };
    if (kind === 'preview') return;
    if (this.scheduler.isRunning(account.id)) return { for: 'schedule', accountId: account.id };
    if (this.locks.get(account.id) === 'account') return { for: 'account', accountId: account.id };
  }
  /** Runs `task` when nothing it depends on is in progress. The result is null when the user cancelled it before any work closed. */
  private async withSwitch<T>(account: Account, request: SwitchRequest, task: (prepare: () => Promise<void>) => Promise<T>): Promise<T | null> {
    const { provider, directory } = account, { kind, sessionIds, targetId = account.id, command } = request;
    if (kind !== 'preview' && this.switches.some(item => item.kind !== 'preview' && item.sessionIds.some(id => sessionIds.includes(id))))
      throw new OperationError('conflict', '계정 전환 중입니다. 잠시 기다려 주세요.', true);
    const held = command && this.sessions.holdSwitchInput(command);
    const stop = new AbortController(), { signal } = stop;
    const current: ActiveSwitch = { id: randomUUID(), provider, kind, targetId, sessionIds, account, stop, stage: { kind: 'checking' } };
    const reach = (stage: SwitchStage) => {
      signal.throwIfAborted();
      if (isDeepStrictEqual(current.stage, stage)) return;
      current.stage = stage; this.changed();
    };
    this.switches.push(current);
    try {
      const deadline = performance.now() + this.switchWaitLimit;
      for (let wait = this.switchWait(current); wait; wait = this.switchWait(current)) {
        if (performance.now() >= deadline) throw new OperationError('conflict', '앞선 처리가 1분 안에 끝나지 않아 전환하지 않았습니다. 잠시 후 다시 시도하세요.', true);
        reach({ kind: 'waiting', ...wait });
        await delay(25);
        this.assertOpen(); this.assertConnected(); signal.throwIfAborted();
        if (!this.store.state.accounts.includes(account)) throw new OperationError('conflict', '계정 등록 정보가 변경되었습니다. 다시 실행하세요.', true);
      }
      held?.check();
      this.assertOpen(); reach({ kind: kind === 'restore' ? 'moving' : 'checking' });
      const running = task(async () => {
        await unlessAborted(signal, () => this.confirmTarget(account, directory));
        const preparedWork = await this.prepareWork(account);
        if (preparedWork?.recheckIdentity !== false) await unlessAborted(signal, () => this.providers.assertExecutionIdentity(account));
        this.assertOpen(); this.registered(account, provider, directory);
        reach({ kind: 'moving' });
      });
      held?.release();
      return await running;
    } catch (error) {
      if (signal.aborted && error === signal.reason) return null;
      throw error;
    } finally {
      held?.release();
      this.switches = this.switches.filter(item => item !== current); this.pumpRefresh(); this.changed('background');
    }
  }
  // Claude refuses nothing for its limits, so its login is enough here. A Codex read also tells whether
  // the account may be used at all. A refusal is asked again each time.
  private async confirmTarget(account: Account, directory: string) {
    await this.ensureCli(account);
    const known = account.auth === 'connected' && !account.authError && account.identity && (account.provider === 'claude' || limitsJustRead(account) && !codexAccessBlockReason(account));
    if (!known) await this.refresh(account, false, true);
    this.assertOpen(); this.registered(account, account.provider, directory); assertWorkAllowed(account);
    await this.providers.assertExecutionIdentity(account);
  }
  /** Asks the official CLI while the user still decides. The work then uses that answer like any recent check, or waits for the same one.
      Nothing stops the check when the window closes, because the CLI can be saving a renewed login. */
  private async checkAhead(account: Account, check: () => Promise<unknown> = () => this.providers.assertExecutionIdentity(account)) {
    if (!this.store.writable || this.locks.has(account.id) || this.loginPending(account.id) || this.scheduler.isRunning(account.id)) return;
    try {
      assertWorkAllowed(account);
      if (this.providers.canCheckAhead(account)) { await this.ensureCli(account); await check(); }
    } catch { /* A refused login already shows on the account. The work asks again and reports anything else. */ }
  }
  private cancelSwitch(id: string) {
    const current = this.switches.find(item => item.id === id);
    if (!current || current.kind === 'preview' || current.stage.kind === 'moving') return false;
    current.stop.abort(new OperationError('conflict', '전환을 취소했습니다.'));
    return true;
  }
  private cliPaths() { return Object.fromEntries((['claude', 'codex'] as const).map(provider => [provider, this.cliSetting(provider) || this.resolvedCli(provider)])); }
  private automaticCliProviders() { return (['claude', 'codex'] as const).filter(provider => !this.cliSetting(provider)); }
  private webProfile(account: Account) { return join(this.dataDirectory, 'browser-profiles', account.id); }
  // Reads a folder that the usual account checks do not accept yet.
  private isolatedProviders(guard: (account: Account) => DirectoryIdentity) {
    return new Providers(this.home, () => this.store.state.settings, guard, { scope: this.childScope, capabilityGuard: (candidate, capability) => this.ensureCli(candidate, capability), binaryResolver: (candidate, capability) => this.resolvedCli(candidate.provider, capability), binaryGuard: (candidate, binary, capability) => this.assertCliStatus(candidate, binary, capability) });
  }
  /** The original CLI left something in its folder. Only names are looked at, never what a file holds. Shared skills put their own folder there. */
  private originalWasUsed(provider: Provider) {
    if (this.originalFolderProblem(provider)) return false;
    try { return readdirSync(join(this.home, `.${provider}`)).some(name => !['skills', '.DS_Store'].includes(name)); }
    catch { return false; } // A folder that cannot be read is not worth offering, and new accounts do not need it.
  }
  /** Why the folder of the original CLI cannot be added. */
  private originalFolderProblem(provider: Provider) {
    const directory = join(this.home, `.${provider}`);
    if (!existsSync(directory)) return '원래 CLI 폴더가 없습니다. 새 계정을 추가해 주세요.';
    if (!lstatSync(directory).isDirectory()) return `원래 CLI 폴더(~/.${provider})가 링크이거나 일반 폴더가 아니어서 추가할 수 없습니다. 실제 폴더로 바꾼 뒤 다시 추가하거나, 새 계정을 추가해 로그인하세요.`;
    if (this.store.state.accounts.some(account => account.directory === directory)) return '이미 추가한 원래 CLI 계정입니다.';
  }
  private newProfileFolder(provider: Provider, name: string) {
    const base = slugify(name), at = (slug: string) => ({ slug, directory: join(this.home, `.${provider}-${slug}`) });
    let folder = at(base);
    for (let suffix = 2; lstatSync(folder.directory, { throwIfNoEntry: false }); suffix++) folder = at(`${base}-${suffix}`);
    return folder;
  }
  // The folder can hold someone else's login, so the user confirms what the official CLI reports for it.
  private async inspectRemoved(id: string) {
    const find = () => {
      this.assertOpen(); this.store.assertWritable();
      const { accounts } = this.store.state, profile = (['claude', 'codex'] as const).flatMap(provider => this.profileRoots.removedProfiles(provider, accounts)).find(item => item.id === id);
      if (!profile) throw new OperationError('conflict', '제거한 계정의 폴더가 바뀌었거나 이미 연결되어 있어 다시 연결할 수 없습니다. 사용할 폴더를 다시 선택하세요.');
      return profile;
    };
    const profile = find(), isolated = this.isolatedProviders(() => { verifyDirectory(profile.root); return profile.root; });
    const identity = parseProviderIdentity(await isolated.identity(newAccount(profile, profile.slug), { reportedOnly: true }));
    if (!isDeepStrictEqual(find(), profile)) throw new OperationError('conflict', '확인한 뒤 폴더나 로그인이 바뀌어 추가하지 않았습니다. 표시된 계정을 확인하고 다시 추가하세요.', true);
    return { profile, identity, revision: createHash('sha256').update(JSON.stringify([profile, identity])).digest('hex') };
  }
  // `damaged` is the content of a registration record that is started over. An account without a saved login can then only prove that its folder holds none.
  private async readReconnect(account: Account, workspace: RestoredWorkspace, applying: boolean, compare: boolean, damaged?: Buffer): Promise<Reconnect> {
    this.sessions.assertReconnectable(account.id);
    if (this.switching(account.provider)) throw new Error('계정 전환 중에는 폴더를 다시 연결할 수 없습니다.');
    if (!account.owned) {
      const root = this.profileRoots.access(account, this.store.state.accounts), { backup } = workspace.profile(account, root, compare);
      return { account, root, revision: JSON.stringify(root), label: account.email ?? account.identity ?? account.name, backup };
    }
    const unnamed = !!damaged && !account.identity && !account.email;
    const preview = this.profileRoots.inspectRebind(account, this.store.state.accounts, unnamed, damaged);
    const guard = (candidate: Account) => { this.assertOpen(); this.store.assertWritable(); if (candidate !== account || this.account(account.id) !== account) throw new Error('계정 등록 정보가 변경됐습니다.'); this.sessions.assertReconnectable(account.id); verifyDirectory(preview.root); return preview.root; };
    const isolated = this.isolatedProviders(guard);
    const { workspaceId, usage, ...read } = await isolated.readRebindIdentity(account, applying);
    const identity = { ...parseProviderIdentity(read), workspaceId }; guard(account);
    const inspect = () => workspace.profile(account, preview.root, compare);
    if (unnamed && identity.connected) throw new Error(unprovenReason(account));
    const signedOut = identity.connected ? undefined : inspect(), confirmedFolder = signedOut && (signedOut.linked || unnamed);
    const revision = rebindRevision(preview.revision, account, identity, confirmedFolder);
    return {
      account, root: preview.root, revision, label: identity.email ?? identity.identity ?? account.name, backup: (signedOut ?? inspect()).backup,
      binding: { account, revision, identity, confirmedFolder },
      // Keep the approved login and its matching quota together. A fresh read after
      // rebind could promote a different login with the same email and workspace.
      verified: applying && account.provider === 'codex' && account.pendingRedemption ? { identity: read, usage: parseProviderUsage(usage) } : undefined,
    };
  }
  // One restored backup replaces every saved folder. A single approval covers each other
  // profile that proves its owner and leaves the rest unchanged with the reason.
  private async inspectReconnect(account: Account, applying: boolean) {
    const accounts = this.store.state.accounts, failed: { name: string; error: string }[] = [];
    const workspace = this.workspace.inspectRestored(() => this.store.state.sessions.flatMap(({ provider, transcript }) => transcript ? [{ provider, path: transcript }] : []));
    const profiles: Reconnect[] = [await this.readReconnect(account, workspace, applying, true)];
    const affected = (other: Parameters<typeof workspace.pending>[0]) => this.profileRoots.moved(other) || workspace.pending(other);
    for (const other of accounts) {
      if (other === account || !affected(other)) continue;
      try { profiles.push(await this.readReconnect(other, workspace, applying, false)); }
      catch (error) { this.assertOpen(); failed.push({ name: other.name, error: safeError(error) }); }
    }
    // A removed account keeps its folder and links until separation. No saved login remains to compare.
    for (const removed of this.workspace.removedProfiles(accounts)) {
      if (!affected(removed)) continue;
      try {
        const identity = { connected: false, identity: null, email: null }, confirmedFolder = true;
        const { root, revision } = removed.owned ? this.profileRoots.inspectRebind(removed, accounts, confirmedFolder) : { root: this.profileRoots.access(removed, accounts), revision: '' };
        workspace.profile(removed, root);
        profiles.push({ account: removed, root, revision, label: basename(removed.directory), ...(removed.owned ? { binding: { account: removed, revision, identity, confirmedFolder } } : {}) });
      } catch (error) { failed.push({ name: basename(removed.directory), error: safeError(error) }); }
    }
    // Its own recovery screen keeps reporting terminal records that cannot be reconnected here.
    const terminal = await this.terminalIntegration.restoredRevision().catch(() => undefined);
    const [selected, ...others] = profiles, { shared } = workspace;
    const revision = createHash('sha256').update(JSON.stringify([profiles.map(item => [item.account.id, item.revision]), failed.map(item => item.name), workspace.revision(), terminal])).digest('hex');
    const names = [...others.map(item => ({ name: item.account.name ?? item.label })), ...failed];
    const preview: ProfileReconnect = { revision, directory: account.directory, identity: selected.label, ...(selected.backup ? { backup: selected.backup } : {}),
      ...(shared.length ? { shared } : {}), ...(names.length ? { accounts: names } : {}), ...(terminal ? { terminal: true } : {}) };
    return { preview, profiles, workspace, terminal };
  }
  private async reconnect(account: Account, revision: string, approved: boolean) {
    const { preview, profiles, workspace, terminal } = await this.inspectReconnect(account, true);
    if (preview.revision !== revision) throw new Error('폴더나 등록 정보가 변경됐습니다. 다시 확인하세요.');
    if ((preview.backup || preview.shared || preview.accounts) && !approved) throw new Error('복원한 작업 공간 보관본을 검토하고 다시 연결을 승인하세요.');
    // Every step can run again. The saved bindings change last, so an interrupted recovery is still offered.
    for (const root of [this.dataDirectory, ...profiles.map(item => item.root.path), ...workspace.shared.map(item => item.directory)]) {
      await rebindRestoredPublications(root, this.terminalIntegration.entry);
      rebindConversationRecords(root, this.terminalIntegration.entry);
    }
    this.assertOpen(); this.store.assertWritable();
    const bindings = profiles.flatMap(item => item.binding ?? []);
    if (bindings.length) this.profileRoots.rebind(bindings, this.store.state.accounts);
    workspace.apply(profiles.map(item => item.account.id));
    try {
      await Promise.all(profiles.map(({ account: item, verified }) => {
        if (!this.store.state.accounts.includes(item)) return;
        return verified ? this.refreshAccount(item, false, verified) : this.refresh(item);
      }));
    } finally {
      if (terminal) { await this.terminalIntegration.reconnectRestored(terminal); await this.refreshCli(); }
    }
  }
  private async rebuildRecord(record: StateRecord): Promise<RebuildReport> {
    this.store.assertWritable();
    if (record === 'usage.sqlite') return this.rebuildUsage();
    const file = lstatSync(join(this.dataDirectory, record), { throwIfNoEntry: false }), problem = this.records.problems().find(item => item.record === record)?.problem;
    // A repeated request finds the record in order.
    if (!problem) return { unconfirmed: [] };
    if (problem !== 'damaged') throw new OperationError('storage', '파일이 손상됐는지 확인하지 못해 다시 만들지 않았습니다. 파일은 그대로 있습니다.');
    if (record === 'codex-goals.sqlite') {
      const kept = keepDamagedLedger(this.dataDirectory, file!, 'codex-goals');
      this.store.log('손상된 Codex Goal 기록을 다시 만들었습니다.', 'success', undefined, `손상된 파일은 ${displayPath(kept, this.home)}에 남겼습니다.`);
      this.changed(); return { unconfirmed: [] };
    }
    const damaged = new StateFileWriter(join(this.dataDirectory, record)).read(Number.MAX_SAFE_INTEGER)!;
    try {
      if (record === 'profile-roots.json') return await this.rebuildProfileRoots(damaged);
      if (record === 'terminal.json') {
        const kept = await this.terminalIntegration.rebuild(damaged);
        this.store.log('손상된 터미널 연동 기록을 다시 만들었습니다.', 'success', undefined, `손상된 파일은 ${displayPath(kept, this.home)}에 남겼습니다.`);
        await this.refreshCli(true); return { unconfirmed: [] };
      }
      this.rebuildSettings(record, damaged);
      return { unconfirmed: [] };
    } finally { this.changed(); }
  }
  private async rebuildUsage(): Promise<RebuildReport> {
    try {
      const kept = await this.analytics.startOver();
      if (kept) {
        this.sessions.recordStartsAgain();
        void this.analytics.collect();
        this.store.log('손상된 사용량 기록을 다시 만들었습니다.', 'success', undefined, [`손상된 파일은 ${displayPath(kept.file, this.home)}에 남겼습니다.`,
          ...(kept.unread ? [explained('외부 터미널에서 실행 중인 CLI의 기록을 읽지 못했습니다. 그런 CLI가 있으면 다시 시작해야 사용량이 계정에 연결됩니다.', kept.unread).message] : [])].join('\n'));
      }
      return { unconfirmed: [] };
    } finally { this.changed(); }
  }
  private rebuildSettings(record: StateRecord, damaged: Buffer) {
    const { accounts } = this.store.state, verify = this.settingsAccess();
    // An account whose connection cannot be checked may have shared its settings.
    const joined = accounts.filter(account => { try { return this.workspace.available(account); } catch { return true; } });
    if (record === 'cli-settings.json') this.cliSettings.rebuild(damaged, accounts, joined, verify);
    else this.workspace.settings.rebuild(record, damaged, accounts, joined, verify);
    this.store.log('손상된 공통 설정 기록을 다시 만들었습니다.', 'success', undefined, `손상된 파일은 ${displayPath(damagedCopy(join(this.dataDirectory, record), damaged), this.home)}에 남겼습니다.`);
  }
  // Nothing on disk changes until every account was checked. A stop before that leaves the damaged record and its button.
  private async rebuildProfileRoots(damaged: Buffer): Promise<RebuildReport> {
    await Promise.allSettled(this.refreshFlights.values());
    this.assertOpen(); this.store.assertWritable();
    const accounts = this.store.state.accounts, owned = accounts.filter(account => account.owned);
    for (const { id, provider } of owned) {
      this.sessions.assertReconnectable(id);
      if (this.locks.has(id) || this.refreshFlights.has(id) || this.scheduler.isRunning(id) || this.switching(provider)) throw new OperationError('conflict', '작업 준비 또는 계정 처리가 진행 중입니다. 잠시 기다려 주세요.', true);
    }
    for (const { id } of owned) this.locks.set(id, 'provider');
    const profiles: Reconnect[] = [], unconfirmed: { profile: Account; error: unknown }[] = [], kept = damagedCopy(join(this.dataDirectory, 'profile-roots.json'), damaged);
    try {
      const workspace = this.workspace.inspectRestored(() => this.store.state.sessions.flatMap(({ provider, transcript }) => transcript ? [{ provider, path: transcript }] : []));
      for (const account of owned) {
        try {
          // Replaced shared folders need the review that reconnecting the account shows.
          if (workspace.pending(account)) throw new Error(unprovenReason(account));
          profiles.push(await this.readReconnect(account, workspace, true, false, damaged));
        } catch (error) { this.assertOpen(); unconfirmed.push({ profile: account, error }); }
      }
      // A removed account keeps its folder. Adding it again shows the login found there and asks first.
      const removed = this.workspace.removedProfiles(accounts).flatMap(profile => {
        if (!profile.owned) return [];
        try {
          const { root, revision } = this.profileRoots.inspectRebind(profile, accounts, true, damaged); workspace.profile(profile, root);
          return [{ account: profile, revision, identity: { connected: false, identity: null, email: null }, confirmedFolder: true }];
        } catch (error) { unconfirmed.push({ profile, error }); return []; }
      });
      this.assertOpen(); this.store.assertWritable();
      this.profileRoots.rebuild(damaged, [...profiles.flatMap(item => item.binding ?? []), ...removed], unconfirmed.map(item => item.profile), this.store.state.accounts);
    } finally { for (const { id } of owned) this.locks.delete(id); }
    const missed = unconfirmed.filter(({ profile }) => accounts.includes(profile));
    this.store.log('손상된 계정 폴더 등록 기록을 다시 만들었습니다.', missed.length ? 'error' : 'success', undefined,
      [`손상된 파일은 ${displayPath(kept, this.home)}에 남겼습니다.`, ...missed.map(({ profile, error }) => `${profile.name}: ${safeError(error)}`)].join('\n'));
    // The checked login and its limits belong together while a reset request waits for its answer.
    await Promise.allSettled(owned.map(account => {
      const verified = profiles.find(item => item.account === account)?.verified;
      return verified ? this.refreshAccount(account, false, verified) : this.refresh(account);
    }));
    return { unconfirmed: missed.map(({ profile }) => profile.name) };
  }
  private registered(account: Account, provider = account.provider, directory = account.directory, access?: ProfileGuard) {
    this.store.assertWritable();
    const current = this.account(account.id);
    if (current !== account || current.provider !== provider || current.directory !== directory) throw new Error('계정 등록 정보가 변경되었습니다. 다시 실행하세요.');
    return access ? access(current) : this.profileRoots.access(current, this.store.state.accounts);
  }
  private async pastConversation(account: Account, nativeId: string) {
    const found = await this.pastConversations.locate(account.provider, this.workspace.access(account).directory, nativeId.toLowerCase());
    if (!found) throw new OperationError('invalid', '이 대화의 원본 파일을 이 계정에서 찾지 못했습니다. 이전 대화 목록을 다시 열어 확인하세요.');
    this.assertOpen(); this.registered(account);
    return found;
  }
  private async prepareSession<T>(id: string, work: boolean, start: (account: Account, settingsRevision?: number) => T | Promise<T>) {
    const account = this.account(id);
    const { provider, directory } = account;
    // Claude work starts on its login alone, and a read of the limits follows each switch.
    const reading = this.refreshFlights.has(id) && !(work && provider === 'claude');
    if (this.locks.has(id) || reading || this.scheduler.isRunning(id) || this.switching(account.provider)) throw new OperationError('conflict', '작업 준비 또는 계정 처리가 진행 중입니다. 잠시 기다려 주세요.', true);
    if (work) assertWorkAllowed(account);
    else if (!account.owned) throw new OperationError('auth', '이 계정은 원래 CLI에서 로그인합니다. 터미널에서 로그인한 뒤 ‘계정 상태 다시 확인’을 누르세요.');
    this.locks.set(id, 'account'); this.preparing.set(id, account.provider);
    try {
      await this.ensureCli(account);
      let settingsRevision: number | undefined;
      if (work) {
        await this.providers.assertExecutionIdentity(account);
        const preparedWork = await this.prepareWork(account);
        settingsRevision = preparedWork?.settingsRevision;
        if (preparedWork?.recheckIdentity !== false) await this.providers.assertExecutionIdentity(account);
      }
      this.assertOpen();
      this.registered(account, provider, directory);
      if (work) assertWorkAllowed(account);
      return await start(account, settingsRevision);
    } finally { this.preparing.delete(id); this.locks.delete(id); }
  }
  private computeWorkStamp(account: Account, workDirectory: string): string {
    const settingsFileName = account.provider === 'claude' ? 'settings.json' : 'config.toml';
    const profileSettingsFile = join(account.directory, settingsFileName);
    const credStamp = this.providers.credentialStamp(account) ?? 'uncached';
    const parts = [
      account.id,
      account.provider,
      account.owned ? '1' : '0',
      account.directory,
      String(account.createdAt),
      workDirectory,
      this.cli[account.provider].version ?? '',
      credStamp,
      this.store.state.cliDetachment?.status ?? '',
      pathStamp(join(this.dataDirectory, 'profile-roots.json')),
      pathStamp(join(this.dataDirectory, 'cli-settings.json')),
      pathStamp(join(this.dataDirectory, 'shared-workspace.json')),
      pathStamp(join(this.dataDirectory, 'shared-profile-settings.json')),
      pathStamp(profileSettingsFile),
      pathStamp(account.directory),
      pathStamp(dirname(account.directory)),
    ];
    if (account.provider === 'claude') {
      parts.push(pathStamp(join(this.dataDirectory, 'shared-claude-preferences.json')), pathStamp(join(account.directory, '.claude.json')), pathStamp(join(this.home, '.claude.json')));
    }
    if (workDirectory !== account.directory) {
      parts.push(pathStamp(workDirectory), pathStamp(join(workDirectory, settingsFileName)));
    }
    for (const folder of workspaceFolders[account.provider]) {
      parts.push(pathStamp(join(account.directory, folder)));
      if (workDirectory !== account.directory) parts.push(pathStamp(join(workDirectory, folder)));
    }
    return parts.join('|');
  }
  private async prepareWork(account: Account): Promise<{ recheckIdentity: boolean; settingsRevision?: number }> {
    // A new ledger is ready at once. WorkHistory queues launches while an existing one
    // converts, and a failed conversion shows in the existing analytics warning.
    const migration = this.analytics.prepareLedger('initialize')?.catch(() => {});
    if (!this.analytics.converting) await migration;
    this.assertOpen(); this.assertConnected();
    const cached = this.workPrepCache.get(account.id);
    if (cached && cached.stamp === this.computeWorkStamp(account, cached.workDirectory)) {
      return { recheckIdentity: false, settingsRevision: cached.settingsRevision };
    }
    this.workPrepCache.delete(account.id);
    const { settings } = this.workspace, verifyProfile = (candidate: Account) => this.registered(candidate), preparing = () => { this.assertOpen(); this.assertConnected(); };
    const { validatedDigest, shared } = await settings.inTurn(() => {
      this.workspace.reclaimStorage(account);
      const validatedDigest = settings.validate(account, () => this.cliSettings.differing(account));
      return { validatedDigest, shared: this.cliSettings.prepareShared(this.store.state.accounts, account, verifyProfile, { version: this.cli[account.provider].version, selectedOnly: true, validatedDigest }) as { checked: unknown; firstSharing: boolean; revision?: number } };
    }, preparing);
    const { firstSharing } = shared;
    const work = await this.workspace.prepare(account, firstSharing, validatedDigest);
    if (work.directory !== account.directory) {
      const removed = await settings.inTurn(() => settings.sync([account], account, verifyProfile, directoryIdentity(work.directory)), preparing);
      if (removed.length) this.store.log(removedCopies, 'info', account.id, removed.join(', '));
    }
    let onboardingVerified = false;
    const inherited = await inheritClaudeOnboarding(this.home, account, () => { onboardingVerified = true; return this.providers.identity(account); }, candidate => { this.assertOpen(); return this.providers.verify(candidate); });
    if (work.directory !== account.directory) {
      if (this.workPrepCache.size >= 32) this.workPrepCache.clear();
      this.workPrepCache.set(account.id, {
        stamp: this.computeWorkStamp(account, work.directory),
        workDirectory: work.directory,
        settingsRevision: shared.revision,
      });
    }
    return { recheckIdentity: Boolean(onboardingVerified || inherited), settingsRevision: shared.revision };
  }
  private canUpdateSettings(settings: Partial<Settings>) {
    if (this.separationApplying) return false;
    const status = this.separationStatus().status;
    return (Object.keys(settings) as (keyof Settings)[]).every(key => settingAvailable(status, key));
  }
  private applyPendingSettings(): Promise<void> {
    if (this.settingsFlight) return this.settingsFlight;
    const flight = this.performSettingsApplication(); this.settingsFlight = flight;
    const settled = () => { if (this.settingsFlight === flight) this.settingsFlight = undefined; };
    void flight.then(settled, settled); return flight;
  }
  private async performSettingsApplication() {
    if (!this.store.state.settingsApplication) return;
    const failures: string[] = [];
    const apply = async <K extends keyof Settings>(keys: K[], effect: () => void | Promise<void>, confirmed?: (key: K) => boolean) => {
      const pending = this.store.state.settingsApplication?.pending;
      const selected = keys.filter(key => pending && Object.hasOwn(pending, key));
      if (!selected.length) return;
      this.assertOpen();
      try { await effect(); }
      catch (error) { if (this.closing || error instanceof StatePublicationError || error instanceof StateValidationError) throw error; failures.push(safeError(error)); return; }
      this.assertOpen();
      const applied = confirmed ? selected.filter(confirmed) : selected;
      if (!applied.length) return;
      const remaining = { ...this.store.state.settingsApplication?.pending };
      for (const key of applied) delete remaining[key];
      this.store.commit({ settingsApplication: Object.keys(remaining).length ? { pending: remaining } : undefined });
    };
    try {
      await apply(['automaticUpdateChecks', 'autoDownloadUpdates'], () => { this.host.updates?.preferences(this.store.state.settings); });
      await apply(['launchAtLogin'], () => {
        const enabled = this.store.state.settings.launchAtLogin;
        this.host.setLaunchAtLogin(enabled);
        const status = this.host.launchAtLoginStatus?.();
        if (status === undefined || enabled === (status === 'enabled')) return;
        throw new Error(status === 'requires-approval' ? 'macOS가 로그인 시 실행을 아직 허용하지 않았습니다. 시스템 설정 → 일반 → 로그인 항목에서 SwapDesk를 허용한 뒤 다시 적용하세요.'
          : 'Mac 로그인 시 실행 설정을 macOS에 반영하지 못했습니다. 시스템 설정 → 일반 → 로그인 항목을 확인한 뒤 다시 적용하세요.');
      });
      if (!this.isSeparated()) await apply(['sharedSkills'], async () => {
        this.sharedSkills.sync(this.store.state.accounts, this.store.state.settings.sharedSkills);
        const failed = (await this.sharedSkills.refreshStatus(this.store.state.accounts)).filter(link => link.status === 'conflict');
        const names = failed.map(link => this.store.state.accounts.find(account => account.id === link.accountId)?.name).join(' · ');
        if (failed.length) throw new Error(`스킬 공유 설정을 적용하지 못했습니다. ‘CLI 표시와 스킬’에서 이유를 확인하세요. 계정: ${names}`);
      });
      if (settingAvailable(this.separationStatus().status, 'claudePath') && !this.separationApplying) {
        // Both paths share one terminal sync. Only acknowledge paths that passed their own check.
        await apply(['claudePath', 'codexPath'], () => this.refreshCli(true, true), field => {
          const provider = field === 'claudePath' ? 'claude' : 'codex';
          const result = this.cli[provider];
          if (!this.cliSetting(provider) || result.available) return true;
          failures.push(safeError(result.reason ?? 'CLI 연결을 확인하세요.'));
          return false;
        });
      }
      // Older saves can still have pending entries for settings applied by the state publication itself.
      await apply(this.isSeparated() ? immediateSettings.filter(key => settingAvailable('detached', key)) : immediateSettings, () => {});
      if (failures.length && this.store.state.settingsApplication) this.store.commit({ settingsApplication: { pending: { ...this.store.state.settingsApplication.pending }, error: failures.join(' ') } });
    } finally { this.changed('background'); }
  }
  private settingsAccess() {
    const accounts = this.store.state.accounts, registered = new Set(accounts);
    const access = this.profileRoots.accessBatch(accounts);
    return (account: Account) => {
      this.store.assertWritable();
      if (this.store.state.accounts !== accounts || !registered.has(account)) throw new Error('계정 등록 정보가 변경되었습니다. 다시 실행하세요.');
      return access(account);
    };
  }
  private async processCliSettings(command: SettingsCommand) {
    const accounts = this.store.state.accounts;
    const reading = command.type === 'cliSettings.get';
    const cli = { claude: { version: this.cli.claude.version }, codex: { version: this.cli.codex.version } };
    const active = { ...this.store.state.active };
    const refresh = (reading || command.type === 'cliSettings.resolve') && this.store.writable && !this.switches.length && !this.preparing.size ? { active, cli } : undefined;
    if (reading && (!this.store.writable || this.profileChanges || !accounts.length)) {
      const verify = this.settingsAccess();
      return workspaceStatus(this.workspace, inspectCliSettings(this.cliSettings, accounts, verify, refresh), accounts, verify);
    }
    const profiles = accounts.map(account => {
      const { id, provider, owned, directory, name, slug } = account;
      return { id, provider, owned, directory, name, slug, confirmedBinding: this.profileRoots.confirmedBinding(account) };
    });
    const originals = new Map(accounts.map((account, index) => [account.id, { account, profile: profiles[index], index }]));
    const changed = () => new Error('계정 등록 정보가 변경되었습니다. 다시 실행하세요.');
    const original = (id: string) => {
      const row = originals.get(id);
      if (!row || accounts[row.index] !== row.account || row.account.id !== id || row.account.provider !== row.profile.provider ||
          row.account.directory !== row.profile.directory || row.account.slug !== row.profile.slug ||
          row.account.name !== row.profile.name || row.account.owned !== row.profile.owned) throw changed();
      return row;
    };
    const checkWorkspace = this.workspace.statusGuard();
    const verify = (id?: string, full = false, confirmed?: DirectoryIdentity) => {
      this.assertOpen();
      if (id === undefined) checkWorkspace();
      this.assertConnected(); this.store.assertWritable();
      if (accounts !== this.store.state.accounts || accounts.length !== profiles.length ||
          (reading ? cli.claude.version !== this.cli.claude.version || cli.codex.version !== this.cli.codex.version ||
            active.claude !== this.store.state.active.claude || active.codex !== this.store.state.active.codex
            : cli[command.provider].version !== this.cli[command.provider].version)) throw changed();
      if (id === undefined) {
        for (const profile of profiles) original(profile.id);
        return;
      }
      const row = original(id);
      if (full) return this.registered(row.account, row.profile.provider, row.profile.directory);
      if (confirmed) this.profileRoots.confirmWorkerRegistration(row.account, confirmed);
    };
    // For small inspections, starting a worker costs more than checking the
    // files. Defer to a fresh worker pass before any settings write or repair.
    if (reading && accounts.length <= 24) {
      let deferred = false;
      const defer = (): never => { deferred = true; throw new Error('설정 적용이 필요합니다.'); };
      const access = this.settingsAccess();
      const view = inspectCliSettings(this.cliSettings, accounts, account => deferred ? defer() : access(account), refresh, defer);
      if (!deferred) {
        if (accounts.length <= 6) return workspaceStatus(this.workspace, view, accounts, access);
        await delay(0);
        verify();
        return workspaceStatus(this.workspace, view, accounts, this.settingsAccess());
      }
    }
    const view = await runCliSettings({
      home: this.home, directory: this.cliSettings.updateDirectory(), entry: this.terminalIntegration.entry, profiles,
      command: 'expected' in command ? { ...command, observations: command.observations ?? this.cliSettings.observedAt(command.expected) } : command,
      version: reading ? undefined : cli[command.provider].version, refresh,
    }, verify, { signal: this.cliSettingsAbort.signal, timeoutMs: 60_000 });
    verify();
    return view;
  }
  private hasUpdateOperation() {
    return this.updateBlockingPending.size > 0 || this.locks.size > 0 || this.switches.length > 0 || this.preparing.size > 0 || this.finishingLogins.size > 0 || this.store.state.accounts.some(account => this.scheduler.isRunning(account.id));
  }
  updateBlockers(terminal = this.terminalIntegration.status()): UpdateBlocker[] {
    const blockers: UpdateBlocker[] = [];
    if (this.sessions.terminals.size || this.store.activityCandidates().some(session => session.loginState === 'checking' || ['starting', 'switching', 'busy'].includes(session.state))) blockers.push('sessions');
    if (this.hasUpdateOperation()) blockers.push('operations');
    if (this.store.state.switchOperations?.some(operation => operation.status !== 'complete') || terminal.recoveryRequired) blockers.push('recovery');
    else if (terminal.checking) blockers.push('recovery-checking');
    if (!this.store.writable) blockers.push('storage');
    return blockers;
  }
  shutdown(timeoutMs = 10_000): Promise<void> {
    if (this.drain) return this.drain;
    this.closing = true;
    this.unsubscribeUpdates?.();
    this.unsubscribeUpdates = undefined;
    this.invalidateSkillLinksCache();
    this.workPrepCache.clear();
    this.lastEmitted = undefined;
    const daemon = this.launcherDaemon;
    this.launcherDaemon = undefined;
    this.cliSettingsAbort.abort(new Error('앱이 종료 중입니다. 새 작업을 시작할 수 없습니다.'));
    this.codexStorage.close();
    if (this.changeNotice) { clearImmediate(this.changeNotice); this.changeNotice = undefined; }
    if (this.readbackTimer) { clearTimeout(this.readbackTimer); this.readbackTimer = undefined; }
    if (this.pendingReadbacks.length) {
      const closingError = new Error('앱이 종료 중입니다. 새 작업을 시작할 수 없습니다.');
      for (const item of this.pendingReadbacks.splice(0)) item.reject(closingError);
    }
    this.scheduler.beginClosing(); this.sessions.beginClosing(); this.devices.close(); this.childScope.beginClosing();
    const deadline = performance.now() + Math.max(1, timeoutMs);
    const closeAnalytics = async () => {
      try { await this.analytics.close(); }
      finally { if (this.analytics.unsavedSamples) this.recordFailure('종료할 때 한도 조회 이력을 저장하지 못했습니다.', this.analytics.unsavedSamples); }
    };
    const tasks = [...(daemon ? [daemon.close()] : []), this.appearance.flushRetention(), closeAnalytics(), this.pastConversations.close(true), this.devices.drain(), this.sessions.shutdown(deadline).finally(() => this.workspace.close()).finally(() => this.recordBackgroundWork()), this.childScope.shutdown(), this.terminalIntegration.shutdown(), this.sharedSkills.shutdown(), this.scheduler.shutdown(), ...[...this.pending].map(pending => pending.then(() => {}, () => {}))];
    const settled = Promise.allSettled(tasks);
    this.drain = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.sessions.forceClose(); this.terminalIntegration.terminateOwned();
        reject(new Error('앱 종료의 제한 시간이 초과되었습니다. 미완료 작업과 보존 기록을 확인하고 다시 시작하세요.'));
      }, Math.max(1, deadline - performance.now()));
      settled.then(results => {
        this.keepStateCopy();
        clearTimeout(timer);
        const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
        if (failures.length) { this.sessions.forceClose(); this.terminalIntegration.terminateOwned(); reject(new AggregateError(failures.map(result => result.reason), '일부 작업의 종료 결과를 확인하지 못했습니다. 미완료 기록을 보존했습니다.')); }
        else resolve();
      }, error => { clearTimeout(timer); reject(error); });
    });
    return this.drain;
  }
}
