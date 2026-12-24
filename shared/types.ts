import type { AppUpdateView } from './app-updates-copy';
import type { StorageCommand, StorageResult } from './codex-storage';
import type { DevicesSnapshot } from './devices';
import type { ScheduleChange, ScheduleExpectation } from './schedule-change';
import type { CliValues } from './cli-values';
import type { CliSettingsView, SettingsChoices } from './cli-settings';
import type { WorkspaceCopy } from './workspace-copy';
import type { WorkspaceGoalView } from './workspace-goal';
export type { WorkspaceGoalView } from './workspace-goal';
import type { Locale } from './locale';
import type { RebuildReport, RecordProblem, StateRecord } from './state-records';
import type { AnalyticsQuery } from './analytics-query';
import type { AnalyticsReport } from './analytics';
import type { QuotaForecast } from './quota-forecast';
import type { PastConversationQuery, PastConversations } from './past-conversations';
import type { PriceOverride, PriceView } from './pricing';
export type Provider = 'claude' | 'codex';
export type PermissionPreview = { revision: string; summary: string[] };
export type WorkspaceInspection = { revision: string; incomplete?: boolean; originals?: string; conflicts: Array<{ path: string; original: string; shared: string; missingShared?: boolean; kind?: 'file' | 'transcript' | 'goal'; goal?: { original: WorkspaceGoalView; shared: WorkspaceGoalView }; copies?: { original: WorkspaceCopy; shared?: WorkspaceCopy } }> };
// One approval also reconnects the shared folders, other accounts and terminal records replaced by the same restore.
export type ProfileReconnect = { revision: string; directory: string; identity: string; backup?: { directory: string; files: number; differences: number }; shared?: { directory: string; conversations: number; missing: number }[]; accounts?: { name: string; error?: string }[]; terminal?: true };
export type TerminalShell = 'zsh' | 'bash' | 'fish';
export type TerminalIntegrationStatus = { installed: boolean; registered?: boolean; shells: TerminalShell[]; defaultShell: TerminalShell; bin: string; error?: string; recoveryRequired?: boolean; checking?: boolean; routing?: 'managed' | 'native' | 'mixed'; routingByProvider?: Record<Provider, 'managed' | 'native'>; nativeCommands?: Partial<Record<Provider, string>>; nativeDisableCommand?: string; shellFiles?: Record<TerminalShell, string[]> };
export type CliSeparationView = { status: 'connected' | 'detaching' | 'detached' | 'unavailable'; portableRoots: Array<{ provider: Provider; directory: string }>; linkedAccounts: number; error?: string; warnings?: Array<{ accountId: string; field: string }> };
export type CliSeparationInspection = CliSeparationView & { revision: string };
export type CliReconnectInspection = CliSeparationInspection & { altered: Array<{ directory: string; reason: string }> };
export type TerminalFileStamp = { dev: string; ino: string; volume?: string; digest: string; metadata: string; mode: number; uid: number; gid: number; flags: number; nlink: number; size: number; ctimeNs: string };
export type TerminalRecoveryInspection = { revision: string; transactions: Array<{ id: string; phase: 'preparing' | 'prepared' | 'applying' | 'files-ready' | 'config-attempted' | 'committed' | 'rolling-back' | 'rolled-back' | 'conflict' | 'resolved'; error?: string; recoverable: boolean; choices: Array<'restore-original' | 'keep-current'>; files: Array<{ path: string; retained: string | null; snapshot: string | null; current: TerminalFileStamp | null; original: TerminalFileStamp | null; retainedState: TerminalFileStamp | null }> }> };
export type UsageWindow = { key: string; label: string; usedPercent: number; resetsAt: number | null };
export type ResetCredit = { id: string; title: string; expiresAt: number | null; status: string; resetType?: 'codexRateLimits' | 'unknown'; source: 'server' | 'manual' };
export type ResetTarget = { identity: string | null; workspaceId: string | null };
type CodexAccess = { accountId: string | null; ordinaryUsageAllowed: boolean | null; spendControlReached: boolean | null; rateLimitReachedType: 'rate_limit_reached' | 'workspace_owner_credits_depleted' | 'workspace_member_credits_depleted' | 'workspace_owner_usage_limit_reached' | 'workspace_member_usage_limit_reached' | null };
export type Usage = { windows: UsageWindow[]; unreportedExhausted?: UsageWindow[]; /** Paid usage or credits go on after the limits. */ extraUsage?: true; updatedAt: number | null; error?: string; source: 'codex' | 'claude' | 'claude-work' | 'manual' | 'none'; resetCount: number | null; credits: ResetCredit[]; resetCreditDetailsProvided?: boolean; codexAccess?: CodexAccess };
export type Schedule = { enabled: boolean; model: string; nextRunAt: number | null; lastRunAt: number | null; lastWindow: string | null; state: 'off' | 'scheduled' | 'running' | 'waiting' | 'error' | 'uncertain'; error?: string };
export type Organization = { id: string; name: string | null };
export type Account = { id: string; provider: Provider; name: string; slug: string; directory: string; owned: boolean; email: string | null; identity: string | null; organization?: Organization; plan: string | null; auth: 'unknown' | 'connected' | 'signed-out' | 'error'; authError?: string; subscription: boolean; createdAt: number; renewalAt: number | null; usage: Usage; schedule: Schedule; browserProfile?: string; manualCredits: ResetCredit[]; pendingRedemption?: { idempotencyKey: string; creditId?: string; verifyWorkspace?: true } };
export type CodexBinding = { version: 1; executionId: string; originator: string; status: 'pending' | 'verified' | 'blocked'; invalid?: true; error?: string };
export type ManagedSession = { id: string; kind: 'work' | 'login'; accountId: string; provider: Provider; name: string; cwd: string; nativeId: string | null; transcript: string | null; state: 'starting' | 'idle' | 'busy' | 'stopped' | 'error' | 'switching'; startedAt: number; hasInput?: boolean; codexBinding?: CodexBinding; error?: string; archivedAt?: number; switched?: true; usedAt?: number; autoName?: boolean; loginState?: 'waiting' | 'checking' | 'complete' | 'cancelled' | 'error' };
export type SessionResumeDescriptor = Pick<ManagedSession, 'accountId' | 'nativeId' | 'transcript' | 'codexBinding'>;
export type SwitchPhase = 'planned' | 'source-stopped' | 'prepared' | 'target-starting' | 'completed' | 'failed' | 'not-attempted' | 'recovery-required' | 'source-restored';
export type SwitchEntry = { sessionId: string; name: string; source: SessionResumeDescriptor; target?: SessionResumeDescriptor; phase: SwitchPhase; error?: string };
export type SwitchOperation = { id: string; previewId: string; targetId: string; provider: Provider; revision: number; createdAt: number; updatedAt: number; status: 'running' | 'complete' | 'partial' | 'recovery-required'; entries: SwitchEntry[] };
export type SwitchPreview = { id: string; revision: string; targetId: string; expiresAt: number; sessions: Array<{ id: string; name: string; cwd: string; accountId: string; state: ManagedSession['state']; eligible: boolean; reason?: string }> };
/** How far a switch came. Its work keeps running on the original account until `moving`. */
export type SwitchStage = { kind: 'waiting'; for: 'switch' | 'schedule' | 'account' | 'work'; accountId?: string } | { kind: 'checking' | 'moving' };
export type SwitchProgress = { id: string; kind: 'preview' | 'move' | 'restore'; targetId: string; sessionIds: string[]; stage: SwitchStage };
type RecentProject = { cwd: string; lastUsedAt: number };
export type FolderAccount = { cwd: string; accountId: string };
export type RefreshSkipReason = 'login' | 'unchecked' | 'busy' | 'unavailable' | 'startup';
export type RefreshReport = { results: Array<{ accountId: string; error?: string } & (
  { status: 'success' | 'error'; reason?: never } | { status: 'skipped'; reason?: RefreshSkipReason }
)> };
export type StorageCapacity = { bytes: number; maxBytes: number | null; reservedBytes: number; availableBytes: number | null };
export type Activity = { id: string; at: number; accountId?: string; provider?: Provider; level: 'info' | 'success' | 'error'; title: string; detail?: string };
export type AccountNotification = { id: string; accountId: string; kind: 'access' | 'auth' | 'usage' | 'schedule'; message: string; at: number; read: boolean; dismissed: boolean };
export type SkillLink = { accountId: string; checking?: true; status: 'shared' | 'local' | 'conflict'; error?: string; backup?: string };
export type Settings = { automaticUpdateChecks: boolean; autoDownloadUpdates: boolean; language: Locale; unifiedStatusline: boolean; accountBanner: boolean; sharedSkills: boolean; claudePath: string; codexPath: string; launchAtLogin: boolean; closeToTray: boolean; quotaAlerts: boolean; trayQuota: boolean; workAlerts: boolean; hideEmails: boolean; terminalScreenReaderMode: 'auto' | 'on' | 'off' };
export type AppState = { version: 1 | 2; accounts: Account[]; sessions: ManagedSession[]; active: Partial<Record<Provider, string>>; activities: Activity[]; settings: Settings; settingsApplication?: { pending: Partial<Settings>; error?: string }; cliDetachment?: { status: 'detaching' | 'detached'; error?: string }; notifications?: AccountNotification[]; switchOperations?: SwitchOperation[]; recentProjects?: RecentProject[]; folderAccounts?: FolderAccount[]; scheduleUsed?: true; pausedStarts?: string[]; interruptedWork?: string[] };
export type AppearanceOptions = { mode: 'dark' | 'light' | 'system'; density: 'compact' | 'comfortable' | 'spacious'; reduceMotion: boolean };
export type Appearance = AppearanceOptions & { css: string; digest: string; error?: string; recovery?: 'save' | 'restart'; savedWithWarning?: boolean };
export type SessionCache = { id: string; size: number; omitted: boolean; change?: { baseId: string; id: string; index: number } };
/** Claude conversations that keep running without a terminal, by account. An account without jobs could not be checked. */
export type BackgroundWork = { accountId: string; jobs?: { id: string; nativeIds: string[] }[] }[];
export type Snapshot = AppState & { sessionCache?: SessionCache; switches?: SwitchProgress[]; waitingSessions?: string[]; emptySessions?: string[]; backgroundWork?: BackgroundWork; convertingUsage?: true; updates: AppUpdateView; appVersion: string; storageCapacity: StorageCapacity; storageError?: string; devices: DevicesSnapshot; recordProblems?: RecordProblem[]; cli: Record<Provider, { available: boolean; path: string; version?: string; reason?: string; unsupported?: boolean; /** What stops one account although its CLI works: a record of the app, or a folder that still has to be checked. */ blocked?: Record<string, { kind: 'record' | 'folder'; reason: string }> }>; home: string; dataDirectory: string; earlierData?: string; appearance: Appearance; terminalIntegration: TerminalIntegrationStatus; cliSeparation: CliSeparationView; skillLinks: SkillLink[]; terminalAccessibilitySupported: boolean; terminalGenerations?: Record<string, number>; refreshingAccountIds: string[]; refreshProgress?: { processed: number; total: number } };
export type Command =
 | StorageCommand
 | { type: 'analytics.forecast'; id: string }
 | { type: 'analytics.prices.get'; beforeRevision?: number }
 | { type: 'analytics.prices.update'; overrides: PriceOverride[]; expected: number }
 | { type: 'analytics.get'; query: AnalyticsQuery }
 | { type: 'analytics.collect'; query: AnalyticsQuery }
 | { type: 'analytics.export'; query: AnalyticsQuery }
 | { type: 'cliSettings.get' }
 | { type: 'cliSettings.update'; provider: Provider; values: CliValues; expected: number; observations?: Record<string, string>; applyAll?: boolean }
 | { type: 'cliSettings.account'; provider: Provider; id: string; values: CliValues; expected: number; observations?: Record<string, string>; adoptCurrent?: boolean }
 | { type: 'cliSettings.resolve'; provider: Provider; revision: string; choices: SettingsChoices }
 | { type: 'cliSettings.follow'; provider: Provider; id: string }
 | { type: 'snapshot' }
 | { type: 'storage.folder' }
 | { type: 'record.rebuild'; record: StateRecord }
 | { type: 'app.restart' }
 | { type: 'updates.check' | 'updates.download' | 'updates.cancel' | 'updates.install' }
 | { type: 'notifications.read'; ids: string[] }
 | { type: 'notifications.dismiss'; ids: string[] }
 | { type: 'devices.configure'; enabled: boolean; name: string; address: string; port: number }
 | { type: 'devices.pairing' }
 | { type: 'devices.resumePair' }
 | { type: 'devices.cancelPair'; attempt: string }
 | { type: 'devices.refresh' }
 | { type: 'devices.add'; address: string; port: number; code: string }
 | { type: 'devices.remove'; id: string }
 | { type: 'devices.revoke'; id: string }
 | { type: 'account.folders'; provider: Provider; name?: string }
 | { type: 'account.folders.inspect'; id: string }
 | { type: 'account.add'; provider: Provider; name: string; existing?: boolean; settingsSource?: string; directory?: string; removed?: { id: string; revision: string } }
 | { type: 'account.permissions.preview'; id: string; source: string }
 | { type: 'account.permissions.apply'; id: string; source: string; revision: string }
 | { type: 'account.workspace.inspect'; id: string }
 | { type: 'account.workspace.resolve'; id: string; revision: string; selections?: Array<{ path: string; use: 'original' | 'shared' }> }
 | { type: 'account.update'; id: string; expected?: Pick<Account, 'createdAt' | 'name' | 'renewalAt'>; name?: string; renewalAt?: number | null; schedule?: ScheduleChange }
 | { type: 'account.remove'; id: string; revision: string; nextDefault?: string }
 | { type: 'account.refresh'; id: string }
 | { type: 'accounts.refresh'; first?: string[] }
 | { type: 'cli.refresh' }
 | { type: 'cli.choose'; provider: Provider }
 | { type: 'account.reconnect.preview'; id: string }
 | { type: 'account.reconnect.apply'; id: string; revision: string; acceptBackup?: boolean }
 | { type: 'account.login'; id: string }
 | { type: 'account.folder'; id: string }
 | { type: 'account.webProfile'; id: string }
 | { type: 'account.usagePage'; id: string }
 | ({ type: 'schedule.update'; id: string; paused?: true } & ScheduleChange)
 | { type: 'schedule.adoptPaused'; ids: string[] }
 | { type: 'schedule.run'; id: string; expected?: ScheduleExpectation; acknowledgeUncertain?: true }
 | { type: 'reset.use'; id: string; creditId?: string; expectedKey?: string; expectedTarget?: ResetTarget }
 | { type: 'reset.add'; id: string; title: string; expiresAt: number | null }
 | { type: 'reset.update'; id: string; creditId: string; title: string; expiresAt: number | null }
 | { type: 'reset.remove'; id: string; creditId: string }
 | { type: 'reset.mark'; id: string; creditId: string; undo?: true }
 | { type: 'session.start'; id: string; cwd: string; typedCwd?: true; name: string; nativeId?: string; cols?: number; rows?: number }
 | { type: 'session.prepare'; id: string }
 | { type: 'conversation.list'; query: PastConversationQuery }
 | { type: 'conversation.close' }
 | { type: 'session.stop'; id: string }
 | { type: 'session.restart'; id: string; cwd?: string; cols?: number; rows?: number }
 | { type: 'session.leaveClosed'; ids: string[] }
 | { type: 'session.input'; id: string; data: string; generation: number; plainMultiline?: boolean }
 | { type: 'session.resize'; id: string; cols: number; rows: number }
 | { type: 'session.buffer'; id: string }
 | { type: 'session.archive'; id: string }
 | { type: 'session.archiveMany'; ids: string[] }
 | { type: 'session.restoreMany'; ids: string[] }
 | { type: 'session.restore'; id: string }
 | { type: 'session.rename'; id: string; name: string }
 | { type: 'session.relocate'; id: string; cwd: string }
 | { type: 'session.remove'; id: string }
 | { type: 'session.removeMany'; ids: string[] }
 | { type: 'session.folder'; sessionId: string }
 | { type: 'project.recent.remove'; cwd: string }
 | { type: 'folder.resolve'; cwd: string; typedCwd?: true }
 | { type: 'folder.account.set'; id: string; cwd: string; typedCwd?: true }
 | { type: 'folder.account.clear'; cwd: string }
 | { type: 'session.switch.preview'; targetId: string; sessionIds: string[] }
 | { type: 'session.switch.execute'; previewId: string; revision: string }
 | { type: 'session.switch.retry'; operationId: string; sessionIds: string[]; revision: number }
 | { type: 'session.switch.cancel'; id: string }
 | { type: 'session.switch.recover'; operationId: string; sessionId: string; action: 'source' | 'target'; revision: number }
 | { type: 'directory.pick' }
 | { type: 'clipboard.copy'; text: string }
 | { type: 'link.open'; url: string }
 | { type: 'clipboard.read' }
 | { type: 'terminal.install'; shell: TerminalShell }
 | { type: 'terminal.uninstall' }
 | { type: 'terminal.native'; provider?: Provider }
 | { type: 'terminal.nativeQuit' }
 | { type: 'separation.inspect' }
 | { type: 'separation.apply'; revision: string }
 | { type: 'separation.reconnect.preview' }
 | { type: 'separation.reconnect.apply'; revision: string }
 | { type: 'separation.copyCommand'; id: string }
 | { type: 'terminal.recovery.inspect' }
 | { type: 'terminal.recovery.resolve'; id: string; revision: string; action: 'restore-original' | 'keep-current' }
 | { type: 'terminal.copyActivation'; shell: TerminalShell }
 | { type: 'terminal.select'; id: string }
 | { type: 'terminal.copyCommand'; id: string; resume?: boolean; sourceId?: string; nativeId?: string; cwd?: string }
 | { type: 'session.loginCode'; id: string; code: string; generation: number }
 | { type: 'appearance.update'; appearance: Partial<AppearanceOptions> }
 | { type: 'settings.update'; settings: Partial<Settings>; expected?: Partial<Settings> };
export type AppEvent =
 | { type: 'state'; snapshot: Snapshot }
 | { type: 'terminal'; id: string; data: string; sequence: number; generation?: number }
 | { type: 'visibility'; visible: boolean }
 | { type: 'show-expiring-credits' }
 | { type: 'show-accounts' }
 | { type: 'open-settings' }
 | { type: 'open-quick-jump' }
 | { type: 'new-session' }
 | { type: 'open-help' }
 | { type: 'refresh-all' }
 | { type: 'open-session'; id: string }
 | { type: 'open-account'; id: string }
 | { type: 'open-terminal-integration' };
/** The folder a new account would get, and the folders that removed accounts left. */
export type ProfileFolders = { /** The original CLI was used on this Mac and its folder is not an account yet. */ original?: true; create?: string; removed: { id: string; directory: string }[] };
export type RemovedLogin = { revision: string; connected: boolean; email: string | null; organization?: Organization };
export type CommandResult<C extends Command> = C extends { type: 'account.add' } ? Account & { settingsMissing?: true; settingsReplaced?: string[] }
 : C extends { type: 'record.rebuild' } ? RebuildReport
 : C extends { type: 'account.folders' } ? ProfileFolders
 : C extends { type: 'account.folders.inspect' } ? RemovedLogin
 : C extends StorageCommand ? StorageResult<C>
 : C extends { type: 'analytics.forecast' } ? QuotaForecast[]
 : C extends { type: 'analytics.prices.get' | 'analytics.prices.update' } ? PriceView
 : C extends { type: 'analytics.get' | 'analytics.collect' } ? AnalyticsReport
 : C extends { type: 'analytics.export' } ? string | null
 : C extends { type: `cliSettings.${string}` } ? CliSettingsView
 : C extends { type: 'account.login' | 'session.start' | 'session.restart' } ? ManagedSession
 : C extends { type: 'conversation.list' } ? PastConversations
 : C extends { type: 'session.switch.preview' } ? SwitchPreview
 : C extends { type: 'session.switch.execute' | 'session.switch.retry' | 'session.switch.recover' } ? SwitchOperation | null
 : C extends { type: 'session.switch.cancel' } ? boolean
 : C extends { type: 'accounts.refresh' } ? RefreshReport
 : C extends { type: 'account.permissions.preview' } ? PermissionPreview
 : C extends { type: 'account.workspace.inspect' } ? WorkspaceInspection
 : C extends { type: 'account.reconnect.preview' } ? ProfileReconnect
 : C extends { type: 'directory.pick' | 'folder.resolve' | 'cli.choose' | 'account.webProfile' } ? string | null
 : C extends { type: 'clipboard.read' } ? string
 : C extends { type: 'session.buffer' } ? { data: string; sequence: number; generation?: number; modes?: string; replyRanges?: [number, number][] }
 : C extends { type: 'terminal.recovery.inspect' } ? TerminalRecoveryInspection
 : C extends { type: 'separation.inspect' } ? CliSeparationInspection
 : C extends { type: 'separation.reconnect.preview' } ? CliReconnectInspection
 : C extends { type: 'app.restart' | 'conversation.close' | 'link.open' | 'clipboard.copy' | 'terminal.nativeQuit' | 'terminal.copyActivation' | 'terminal.copyCommand' | 'separation.copyCommand' | 'separation.reconnect.apply' | 'session.input' | 'session.resize' | 'session.loginCode' | 'session.folder' | 'session.prepare' } ? null
 : Snapshot;
export type OperationErrorCode = 'auth' | 'cli-unavailable' | 'unsupported' | 'conflict' | 'capacity' | 'uncertain' | 'storage' | 'recovery' | 'invalid' | 'failed';
export type OperationErrorData = { code: OperationErrorCode; message: string; retryable: boolean };
export type TerminalStream = string | { id: string; background: true };
export type EventSelection = { type: 'application' } | { type: 'terminal'; id: string; background?: boolean };
export interface Bridge { invoke<C extends Command>(command: C, knownSessions?: string): Promise<CommandResult<C>>; subscribe(callback: (event: AppEvent) => void, selection?: EventSelection): () => void }
declare global { interface Window { relay: Bridge } }
