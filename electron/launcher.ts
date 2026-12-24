import type { Locale } from '../shared/locale-info';
const isLocale = (value: unknown): value is Locale => value === 'en' || value === 'zh-CN' || value === 'ko';
let language: Locale = isLocale(process.env.SWAPDESK_LANGUAGE) ? process.env.SWAPDESK_LANGUAGE : 'en';
let languageFromState = false;
const launcherText = (ko: string, en: string, zh: string) => language === 'ko' ? ko : language === 'zh-CN' ? zh : en;
import { existsSync, lstatSync, writeSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { AppState, Provider } from '../shared/types';
import { accountEnv, findCli, execCli, ChildScope, isManagedLauncher } from './runtime';
import { shellQuote } from '../shared/shell-quote';
import type { GoalResolution } from './codex-goals';
import type { HistoryResolutions } from './codex-history';
import { claudeChangesLogin, parseClaudeArguments } from './claude-arguments';
import { isCmuxClaudeLauncher, isCmuxCodexLauncher } from './cmux';
import { readStateJson } from './state-file';
import type { DirectoryIdentity, FileReference } from './file-publication';

type LauncherConfig = {
  version: 1;
  home: string;
  stateFile: string;
  entry: string;
  providers: Partial<Record<Provider, string>>;
  transactionId?: string;
  launcherIdentities?: Partial<Record<Provider, { dev: string; ino: string; volume?: string }>>;
};

const INVALID_LAUNCHER_CONFIG = '터미널 런처 설정 파일이 올바르지 않습니다. 터미널 연동을 다시 적용하세요.';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGITS_RE = /^\d+$/;
const DEFAULT_LAUNCHER_SETTINGS: AppState['settings'] = {
  automaticUpdateChecks: true,
  autoDownloadUpdates: true,
  language: 'en',
  unifiedStatusline: true,
  accountBanner: true,
  sharedSkills: true,
  claudePath: '',
  codexPath: '',
  launchAtLogin: false,
  closeToTray: true,
  quotaAlerts: true,
  trayQuota: false,
  workAlerts: true,
  hideEmails: false,
  terminalScreenReaderMode: 'auto',
};
const STATE_KEYS = new Set(['version', 'accounts', 'sessions', 'active', 'activities', 'settings', 'settingsApplication', 'cliDetachment', 'notifications', 'switchOperations', 'recentProjects', 'folderAccounts', 'scheduleUsed', 'pausedStarts', 'interruptedWork']);
const SETTINGS_KEYS = new Set(['automaticUpdateChecks', 'autoDownloadUpdates', 'language', 'unifiedStatusline', 'accountBanner', 'sharedSkills', 'claudePath', 'codexPath', 'launchAtLogin', 'closeToTray', 'quotaAlerts', 'trayQuota', 'workAlerts', 'hideEmails', 'terminalScreenReaderMode']);
const AUTH_STATES = new Set(['unknown', 'connected', 'signed-out', 'error']);
const isPlainObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isValidTime = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 8_640_000_000_000_000;
const isNullableString = (value: unknown) => value === null || typeof value === 'string';

function peekStateLanguage(configFile?: string) {
  if (languageFromState || isLocale(process.env.SWAPDESK_LANGUAGE) || !configFile) return;
  try {
    const dir = dirname(configFile);
    const dirStat = lstatSync(dir, { throwIfNoEntry: false });
    if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) return;
    if (process.getuid && dirStat.uid !== process.getuid()) return;
    const raw = readStateJson(join(dir, 'state.json'), Number.MAX_SAFE_INTEGER);
    if (!isPlainObject(raw) || !isPlainObject(raw.settings)) return;
    if (isLocale(raw.settings.language)) {
      language = raw.settings.language;
      languageFromState = true;
    } else if (raw.settings.language === undefined) {
      language = 'ko';
      languageFromState = true;
    }
  } catch { /* Preserve fallback language when state is missing or unreadable. */ }
}

function parseLauncherConfig(raw: unknown): LauncherConfig {
  if (!isPlainObject(raw) || raw.version !== 1) throw new Error(INVALID_LAUNCHER_CONFIG);
  if (typeof raw.home !== 'string' || !isAbsolute(raw.home)) throw new Error(INVALID_LAUNCHER_CONFIG);
  if (typeof raw.stateFile !== 'string' || !isAbsolute(raw.stateFile)) throw new Error(INVALID_LAUNCHER_CONFIG);
  if (typeof raw.entry !== 'string' || !isAbsolute(raw.entry)) throw new Error(INVALID_LAUNCHER_CONFIG);
  if (!isPlainObject(raw.providers)) throw new Error(INVALID_LAUNCHER_CONFIG);
  const providers: Partial<Record<Provider, string>> = {};
  for (const [key, value] of Object.entries(raw.providers)) {
    if ((key !== 'claude' && key !== 'codex') || (value !== undefined && typeof value !== 'string')) {
      throw new Error(INVALID_LAUNCHER_CONFIG);
    }
    if (value !== undefined) providers[key] = value;
  }
  if (raw.transactionId !== undefined && (typeof raw.transactionId !== 'string' || !UUID_RE.test(raw.transactionId))) {
    throw new Error(INVALID_LAUNCHER_CONFIG);
  }
  let launcherIdentities: LauncherConfig['launcherIdentities'];
  if (raw.launcherIdentities !== undefined) {
    if (!isPlainObject(raw.launcherIdentities)) throw new Error(INVALID_LAUNCHER_CONFIG);
    launcherIdentities = {};
    for (const [key, value] of Object.entries(raw.launcherIdentities)) {
      if (key !== 'claude' && key !== 'codex') throw new Error(INVALID_LAUNCHER_CONFIG);
      if (value === undefined) continue;
      if (!isPlainObject(value)) throw new Error(INVALID_LAUNCHER_CONFIG);
      for (const field of Object.keys(value)) {
        if (field !== 'dev' && field !== 'ino' && field !== 'volume') throw new Error(INVALID_LAUNCHER_CONFIG);
      }
      if (typeof value.dev !== 'string' || !DIGITS_RE.test(value.dev) || typeof value.ino !== 'string' || !DIGITS_RE.test(value.ino)) {
        throw new Error(INVALID_LAUNCHER_CONFIG);
      }
      if (value.volume !== undefined && (typeof value.volume !== 'string' || !UUID_RE.test(value.volume))) {
        throw new Error(INVALID_LAUNCHER_CONFIG);
      }
      launcherIdentities[key] = { dev: value.dev, ino: value.ino, ...(value.volume !== undefined ? { volume: value.volume } : {}) };
    }
  }
  return {
    version: 1,
    home: raw.home,
    stateFile: raw.stateFile,
    entry: raw.entry,
    providers,
    ...(raw.transactionId !== undefined ? { transactionId: raw.transactionId } : {}),
    ...(launcherIdentities !== undefined ? { launcherIdentities } : {}),
  };
}
function pathStamp(path: string): string {
  const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return st ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.mode}` : 'missing';
}
function tryParseLightweightState(raw: unknown): AppState | undefined {
  if (!isPlainObject(raw)) return undefined;
  const version = raw.version;
  if (version !== 1 && version !== 2) return undefined;
  for (const key of Object.keys(raw)) if (!STATE_KEYS.has(key)) return undefined;
  if (!Array.isArray(raw.accounts) || !Array.isArray(raw.sessions) || !Array.isArray(raw.activities)) return undefined;
  if (raw.notifications !== undefined && !Array.isArray(raw.notifications)) return undefined;
  if (raw.switchOperations !== undefined && (version === 1 || !Array.isArray(raw.switchOperations))) return undefined;
  if (raw.recentProjects !== undefined && (version === 1 || !Array.isArray(raw.recentProjects))) return undefined;
  if (raw.folderAccounts !== undefined && (version === 1 || !Array.isArray(raw.folderAccounts))) return undefined;
  if (raw.scheduleUsed !== undefined && (version === 1 || raw.scheduleUsed !== true)) return undefined;
  if (raw.pausedStarts !== undefined && (version === 1 || !Array.isArray(raw.pausedStarts))) return undefined;
  if (raw.interruptedWork !== undefined && (version === 1 || !Array.isArray(raw.interruptedWork))) return undefined;
  if (raw.cliDetachment !== undefined) {
    if (!isPlainObject(raw.cliDetachment)) return undefined;
    for (const key of Object.keys(raw.cliDetachment)) if (key !== 'status' && key !== 'error') return undefined;
    if (raw.cliDetachment.status !== 'detaching' && raw.cliDetachment.status !== 'detached') return undefined;
    if (raw.cliDetachment.error !== undefined && typeof raw.cliDetachment.error !== 'string') return undefined;
  }
  if (!isPlainObject(raw.settings)) return undefined;
  for (const [key, value] of Object.entries(raw.settings)) {
    if (!SETTINGS_KEYS.has(key)) return undefined;
    if (key === 'language') { if (!isLocale(value)) return undefined; }
    else if (key === 'claudePath' || key === 'codexPath') { if (typeof value !== 'string') return undefined; }
    else if (key === 'terminalScreenReaderMode') { if (value !== 'auto' && value !== 'on' && value !== 'off') return undefined; }
    else if (typeof value !== 'boolean') return undefined;
  }
  if (!isPlainObject(raw.active)) return undefined;
  for (const [key, value] of Object.entries(raw.active)) {
    if (key !== 'claude' && key !== 'codex') return undefined;
    if (value !== undefined && (typeof value !== 'string' || !UUID_RE.test(value))) return undefined;
  }
  const seenAccounts = new Map<string, Provider>();
  for (const item of raw.accounts) {
    if (!isPlainObject(item)) return undefined;
    if (typeof item.id !== 'string' || !UUID_RE.test(item.id) || seenAccounts.has(item.id)) return undefined;
    if (item.provider !== 'claude' && item.provider !== 'codex') return undefined;
    if (typeof item.name !== 'string' || typeof item.slug !== 'string' || typeof item.directory !== 'string' || typeof item.owned !== 'boolean') return undefined;
    if (!isNullableString(item.email) || !isNullableString(item.identity) || !isNullableString(item.plan)) return undefined;
    if (item.organization !== undefined && !(isPlainObject(item.organization) && typeof item.organization.id === 'string' && isNullableString(item.organization.name))) return undefined;
    if (typeof item.auth !== 'string' || !AUTH_STATES.has(item.auth) || typeof item.subscription !== 'boolean') return undefined;
    if (!isValidTime(item.createdAt) || (item.renewalAt !== null && !isValidTime(item.renewalAt))) return undefined;
    if (!isPlainObject(item.usage) || !isPlainObject(item.schedule) || !Array.isArray(item.manualCredits)) return undefined;
    seenAccounts.set(item.id, item.provider);
  }
  for (const p of ['claude', 'codex'] as const) {
    const activeId = raw.active[p];
    if (typeof activeId === 'string' && seenAccounts.get(activeId) !== p) return undefined;
  }
  const settings = raw.settings as Partial<AppState['settings']>;
  return { ...raw, settings: { ...DEFAULT_LAUNCHER_SETTINGS, ...settings, language: settings.language ?? 'ko' } } as AppState;
}
let cachedParseStoredState: ((raw: unknown) => AppState) | undefined;
async function parseLauncherState(raw: unknown, full = false): Promise<AppState> {
  if (!full) {
    const fast = tryParseLightweightState(raw);
    if (fast) return fast;
  }
  if (!cachedParseStoredState) {
    ({ parseStoredState: cachedParseStoredState } = await import('./state-schema'));
  }
  return cachedParseStoredState(raw);
}

async function launch() {
  const [configFile, provider, ...arguments_] = process.argv.slice(2);
  const once = arguments_[0] === '--swapdesk-once';
  const argv = once ? arguments_.slice(1) : arguments_;
  if (once && (argv[0] !== '--swapdesk-account' || !UUID_RE.test(argv[1] ?? ''))) {
    peekStateLanguage(configFile);
    throw new Error(launcherText('일회성 명령에는 유효한 SwapDesk 계정이 필요합니다. 명령을 다시 복사하세요.', 'A one-time command needs a valid SwapDesk account. Copy the command again.', '一次性命令需要有效的 SwapDesk 账号，请重新复制命令。'));
  }
  if (!configFile || !['claude', 'codex'].includes(provider)) throw new Error('SwapDesk에서 실행 명령을 다시 복사해 주세요.');
  // Running as root or another user would leave files the owner cannot read in SwapDesk and profile folders.
  if (lstatSync(dirname(configFile)).uid !== process.getuid?.()) throw new Error('SwapDesk 터미널 연동은 SwapDesk를 설치한 사용자로만 실행합니다. sudo나 다른 사용자로 실행하지 않았고 파일도 변경하지 않았습니다.');
  if (process.env.SWAPDESK_LAUNCH_PID === String(process.pid)) throw new Error('CLI 실행기의 반복 호출을 중단했습니다. SwapDesk 설정에서 원본 CLI 실행 파일을 지정하세요.');
  const { TerminalRouting } = await import('./terminal-routing');
  const routes = new TerminalRouting(dirname(configFile)), routing = routes.invocationMode(provider as Provider);
  if (!once && routing !== 'managed') {
    const binary = join(dirname(configFile), 'bin/swapdesk-native');
    if (!process.execve) {
      peekStateLanguage(configFile);
      throw new Error(launcherText('원래 CLI 실행에는 독립 swapdesk-native 명령이 필요합니다.', 'Running the original CLI requires the independent swapdesk-native command.', '运行原始 CLI 需要独立的 swapdesk-native 命令。'));
    }
    process.execve(binary, [binary, ...(routing === 'native' ? [] : ['--swapdesk-automatic']), provider, ...argv], Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)));
    peekStateLanguage(configFile);
    throw new Error(launcherText('원래 CLI 실행기가 런처를 대체하지 못했습니다.', 'The original CLI runner could not replace the launcher.', '原始 CLI 启动器未能替换当前启动器。'));
  }
  const lease = routes.admit(provider as Provider, once);
  try {
  const assertManagedRouting = () => {
    routes.assertAdmission(provider as Provider, once);
    const owner = once ? 'active' : routes.ownerStatus();
    if (owner === 'gone') throw new Error(launcherText('실행 중 SwapDesk가 종료되었습니다. 명령을 다시 실행하거나 계정을 직접 선택하세요.', 'SwapDesk stopped during launch. Retry the command or explicitly select its account.', '启动期间 SwapDesk 已停止，请重试命令或显式选择账号。'));
    if (owner === 'unknown') throw new Error(launcherText('SwapDesk 실행 상태를 확인하지 못해 시작하지 않았습니다. 명령을 다시 실행하거나 계정을 직접 선택하세요.', 'Could not confirm that SwapDesk is running, so nothing was started. Retry the command or explicitly select its account.', '无法确认 SwapDesk 是否正在运行，因此未启动。请重试命令或显式选择账号。'));
  };
  const config = parseLauncherConfig(readStateJson(configFile));
  const dataDirectory = dirname(config.stateFile);
  const revision = () => {
    const file = lstatSync(config.stateFile, { bigint: true });
    return `${file.dev}:${file.ino}:${file.ctimeNs}:${file.size}`;
  };
  const recoveryStamp = () => [join(dataDirectory, 'terminal-recovery'), join(dataDirectory, 'terminal-recovery/transactions')]
    .map(path => {
      const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      return st ? `${st.dev}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}:${st.size}` : 'missing';
    }).join('|');
  let confirmed = revision();
  const rawState = readStateJson(config.stateFile, Number.MAX_SAFE_INTEGER);
  let state: AppState = await parseLauncherState(rawState, false);
  language = state.settings.language;
  languageFromState = true;
  if (state.cliDetachment) throw new Error(launcherText('SwapDesk CLI 연동이 분리되었거나 분리 중입니다. 실행하기 전에 계정을 다시 연결하세요.', 'SwapDesk CLI integration is detached or detaching. Reconnect the account before launching.', 'SwapDesk CLI 集成已分离或正在分离，请在启动前重新连接账号。'));
  const { assertTerminalRecoveryReady, terminalFilesBinary } = await import('./integration-files');
  assertTerminalRecoveryReady(dataDirectory, terminalFilesBinary(config.entry));
  const initialRecoveryStamp = recoveryStamp();
  const { ProfileRoots } = await import('./profile-roots');
  const roots = new ProfileRoots(config.home, dataDirectory, config.entry);
  const selectedProvider = provider as Provider;
  // cmux's exec keeps its PID and already supplied this invocation's hook options.
  const skip = selectedProvider === 'codex' && process.env.CMUX_CODEX_PID === String(process.pid) ? isCmuxCodexLauncher
    : selectedProvider === 'claude' && process.env.CMUX_CLAUDE_PID === String(process.pid) ? isCmuxClaudeLauncher : () => false;
  const explicit = argv[0] === '--swapdesk-account';
  const id = explicit ? argv[1] : state.active[selectedProvider];
  let account = state.accounts.find(a => a.id === id && a.provider === selectedProvider);
  if (!account) throw new Error(`SwapDesk의 터미널 연동에서 ${selectedProvider === 'claude' ? 'Claude Code' : 'Codex'} 계정을 선택해 주세요.`);
  let accounts = state.accounts.filter(candidate => candidate.provider === selectedProvider);
  let args = explicit ? argv.slice(2) : argv;
  const sourceId = args[0] === '--swapdesk-source-account' ? args[1] : undefined;
  if (args[0] === '--swapdesk-source-account') {
    if (!sourceId || !UUID_RE.test(sourceId)) throw new Error('원본 계정 식별자가 올바르지 않습니다. SwapDesk에서 명령을 다시 복사하세요.');
    args = args.slice(2);
  }
  const codexArgsModule = selectedProvider === 'codex' ? await import('./codex-arguments') : undefined;
  const loginChanged = selectedProvider === 'claude' ? claudeChangesLogin(args) : codexArgsModule!.codexChangesLogin(args);
  if (loginChanged) throw new Error('터미널 로그인·로그아웃은 SwapDesk에 추가한 계정 폴더의 로그인 정보를 바꾸므로 실행하지 않았습니다. SwapDesk 앱에서 해당 계정을 다시 로그인하세요.');
  const maybeCodexResume = selectedProvider === 'codex' && args.some(arg => arg === 'resume' || arg === 'fork');
  const codexResumeModule = maybeCodexResume ? await import('./codex-resume') : undefined;
  const history = codexResumeModule?.codexHistoryRequest(args);
  const claude = selectedProvider === 'claude' ? parseClaudeArguments(args) : undefined;
  const lookup = history?.resumeId ?? claude?.resume;
  if (lookup) {
    state = await parseLauncherState(rawState, true);
    account = state.accounts.find(a => a.id === id && a.provider === selectedProvider)!;
    accounts = state.accounts.filter(candidate => candidate.provider === selectedProvider);
  }
  const source = sourceId ? accounts.find(candidate => candidate.id === sourceId) : undefined;
  if (sourceId && (!source || !lookup)) throw new Error('같은 서비스의 등록된 원본 계정과 명시적인 대화 ID가 필요합니다.');
  let requiredAccounts = source ? [account, ...(source.id === account.id ? [] : [source])] : lookup ? accounts : [account];
  const profileRootsFile = join(dataDirectory, 'profile-roots.json');
  const verifiedAccounts = new Map<string, { stamp: string; root: DirectoryIdentity }>();
  let verifiedRequiredStamp: string | undefined;
  // A removed profile deliberately keeps its directory. Recheck registration
  // inside settings preparation and after waits, without reparsing stable state.
  const assertRegistered = () => {
    const current = revision();
    if (current === confirmed) return;
    const latestRaw = readStateJson(config.stateFile, Number.MAX_SAFE_INTEGER);
    const latest = tryParseLightweightState(latestRaw) ?? (cachedParseStoredState ? cachedParseStoredState(latestRaw) : undefined);
    if (!latest) throw new Error('계정 등록 정보가 변경되었습니다. 다시 실행하세요.');
    const registered = new Map(latest.accounts.map(row => [row.id, row]));
    if (latest.cliDetachment || requiredAccounts.some(previous => {
      const row = registered.get(previous.id);
      return !row || row.provider !== previous.provider || row.owned !== previous.owned ||
        row.directory !== previous.directory || row.createdAt !== previous.createdAt;
    })) throw new Error('계정 등록 정보가 변경되었습니다. 다시 실행하세요.');
    confirmed = current;
    verifiedAccounts.clear();
    verifiedRequiredStamp = undefined;
  };
  const verify = (candidate: AppState['accounts'][number]) => {
    assertRegistered();
    const stamp = `${confirmed}|${pathStamp(profileRootsFile)}|${pathStamp(candidate.directory)}|${pathStamp(dirname(candidate.directory))}`;
    const cached = verifiedAccounts.get(candidate.id);
    if (cached?.stamp === stamp) return cached.root;
    const root = roots.access(candidate, state.accounts);
    verifiedAccounts.set(candidate.id, { stamp, root });
    return root;
  };
  const verifyRequired = () => {
    if (requiredAccounts.length === 1) { verify(account); return; }
    assertRegistered();
    const stamp = `${confirmed}|${pathStamp(profileRootsFile)}|${requiredAccounts.map(candidate => `${pathStamp(candidate.directory)}:${pathStamp(dirname(candidate.directory))}`).join('|')}`;
    if (verifiedRequiredStamp === stamp) return;
    const check = roots.accessBatch(state.accounts);
    for (const candidate of requiredAccounts) check(candidate);
    verifiedRequiredStamp = stamp;
  };
  let lookupScope: 'owned' | 'global' = source ? 'owned' : 'global';
  const resumeId = typeof lookup === 'string' ? lookup : lookup?.id;
  const storedPaths = new Map<string, Set<string>>();
  const codexRolloutModule = (typeof lookup === 'string' || (source?.provider === 'codex' && !!resumeId))
    ? await import('./codex-rollout') : undefined;
  if (typeof lookup === 'string') {
    const { validBinding } = await import('./codex-binding');
    for (const session of state.sessions) {
      if (session.provider !== 'codex' || session.kind !== 'work' || session.nativeId?.toLowerCase() !== lookup
        || !session.transcript || codexRolloutModule!.physicalRolloutId(session.transcript) === lookup
        || !validBinding(session.codexBinding) || session.codexBinding.status === 'pending') continue;
      if (!storedPaths.has(session.accountId)) storedPaths.set(session.accountId, new Set());
      storedPaths.get(session.accountId)!.add(session.transcript);
    }
  }
  const storedRollouts = (candidate: AppState['accounts'][number]) => {
    const paths = storedPaths.get(candidate.id);
    if (!paths) return [];
    const profile = workspace.resumeSourceBatch()(candidate).directory;
    return [...paths].flatMap(stored => {
      const path = workspace.transcript(candidate, stored, profile);
      return path && lstatSync(path, { throwIfNoEntry: false }) ? [{ profile, path }] : [];
    });
  };
  const claudeResumeModule = selectedProvider === 'claude' && (claude?.resume || source?.provider === 'claude')
    ? await import('./claude-resume') : undefined;
  const assertSource = () => {
    if (!source || !resumeId) return;
    const work = workspace.access(source);
    const paths = source.provider === 'codex' ? codexRolloutModule!.codexRollouts(work.directory, resumeId) : claudeResumeModule!.claudeSessionFiles(work.directory, resumeId);
    if (!paths.length && !storedRollouts(source).length) throw new Error('선택한 원본 계정에서 대화 기록을 찾지 못했습니다. 원본 계정을 확인하세요.');
  };
  verify(account);
  const classification = selectedProvider === 'claude' ? claude!.kind : codexArgsModule!.codexCommandKind(args);
  const ordinary = classification === 'interactive-work', working = classification !== 'administrative';
  const { SharedWorkspace } = await import('./shared-workspace');
  const workspace = new SharedWorkspace(config.home, dataDirectory, config.entry, verify);
  const notice = async (message: string, detail: string) => {
    const { localizeMessage } = await import('../shared/localization');
    writeSync(2, `SwapDesk: ${localizeMessage(message, language)} (${localizeMessage(detail, language)})\n`);
  };
  workspace.reportPlugins = (_account, message, detail) => notice(message, detail);
  if (lookup && !source) {
    const access = workspace.currentAccessBatch(roots.accessBatch(state.accounts), true);
    requiredAccounts = accounts.filter(candidate => {
      if (candidate.id === account.id) return true;
      try { access(candidate); return true; }
      catch (error) { workspace.assertNoConversations(candidate, error); return false; }
    });
  }
  verifyRequired();
  if (account.provider === 'codex' && (working || lookup)) {
    const { waitForCodexRemoval } = await import('./codex-storage-lock');
    await waitForCodexRemoval(dirname(configFile));
  }
  const preferredPath = config.providers[selectedProvider];
  const override = state.settings[`${selectedProvider}Path`];
  const selectionSettings = override && skip(override) ? { ...state.settings, [`${selectedProvider}Path`]: '' } : state.settings;
  const failures: string[] = [];
  let binary: string, version: string | undefined;
  if (working) {
    const { resolveCliCapabilities } = await import('./cli-capabilities');
    const scope = new ChildScope();
    const capability = ordinary ? 'interactive' : 'full';
    const validPreferred = !selectionSettings[`${selectedProvider}Path`] && preferredPath && !skip(preferredPath) ? preferredPath : undefined;
    try {
      const status = await resolveCliCapabilities(selectedProvider, config.home, selectionSettings, scope, { skip, includeCmux: true, capability, fallbackPath: validPreferred, cacheDirectory: dataDirectory });
      if (!status.available) throw new Error(status.reason ?? 'SwapDesk 설정에서 원본 CLI 실행 파일을 확인하세요.');
      binary = status.path; version = status.version;
    } finally { await scope.shutdown(); }
  } else {
    binary = findCli(selectedProvider, config.home, selectionSettings, skip, { includeCmux: true, failures })
      || (!selectionSettings[`${selectedProvider}Path`] && preferredPath && !skip(preferredPath)
        ? findCli(selectedProvider, config.home, { ...selectionSettings, [`${selectedProvider}Path`]: preferredPath }, skip, { includeCmux: true, failures }) : '');
  }
  if (!binary || !existsSync(binary) || isManagedLauncher(binary, config.home)) throw new Error(failures[0] ?? 'SwapDesk 설정에서 원본 CLI 실행 파일을 확인하세요.');
  const providersModule = working ? await import('./providers') : undefined;
  const providers = providersModule ? new providersModule.Providers(config.home, () => ({ ...state.settings, [`${account.provider}Path`]: binary }), verify, { binaryResolver: () => binary }) : undefined;
  const cliSettingsModule = working ? await import('./cli-settings') : undefined;
  const commonSettings = cliSettingsModule ? new cliSettingsModule.CliSettings(dataDirectory, config.entry) : undefined;
  const cliSettingsFile = join(dataDirectory, 'cli-settings.json');
  const profileSettingsFile = join(account.directory, selectedProvider === 'claude' ? 'settings.json' : 'config.toml');
  let stateRevisionAtIdentity = confirmed;
  let credentialStampAtIdentity: string | null = null;
  let firstSharing = false;
  let beforeDirectory = account.directory;
  let afterDirectory = account.directory;
  let ledgerStampBeforeWork = '';
  let profileStampBeforeWork = '';
  let ledgerStampAfterPrepare = '';
  let profileStampAfterPrepare = '';
  let preparedSettingsRevision: number | undefined;
  let conflictResolved = false;
  const prepareWorkspace = async (target: AppState['accounts'][number], validatedDigest?: string | null) => {
    try {
      await (validatedDigest !== undefined ? workspace.prepare(target, false, validatedDigest) : workspace.prepare(target));
    }
    catch (error) {
      if (target.provider === 'codex' && process.stdin.isTTY && process.stderr.isTTY) {
        const { CodexGoalConflict } = await import('./codex-goals');
        if (error instanceof CodexGoalConflict) {
          conflictResolved = true;
          const { prepareLauncherWorkspace } = await import('./workspace-goal-choice');
          await prepareLauncherWorkspace(workspace, target, language);
          return;
        }
      }
      throw error;
    }
  };
  if (working) {
    credentialStampAtIdentity = providers!.credentialStamp(account);
    await providers!.assertExecutionIdentity(account);
    stateRevisionAtIdentity = confirmed;
    try { beforeDirectory = workspace.access(account).directory; }
    catch { beforeDirectory = ''; }
    ledgerStampBeforeWork = pathStamp(cliSettingsFile);
    profileStampBeforeWork = pathStamp(profileSettingsFile);
    const { validatedDigest, shared, ledgerStampAfterShared } = await workspace.settings.inTurn(() => {
      workspace.reclaimStorage(account);
      const validatedDigest = workspace.settings.validate(account, () => commonSettings!.differing(account));
      if (account.provider === 'codex' && codexArgsModule!.codexConfigOverrides(args).some(override => override.key[0] === 'sqlite_home')) throw new Error('사용자 지정 sqlite_home에서는 Goal 자동 이전을 지원하지 않습니다. 원래 계정에서 이어가세요.');
      const shared = commonSettings!.prepareShared(state.accounts, account, verify, { version, selectedOnly: true, validatedDigest, wait: true });
      return { validatedDigest, shared, ledgerStampAfterShared: pathStamp(cliSettingsFile) };
    });
    firstSharing = shared.firstSharing;
    assertSource();
    const reuseValidatedDigest = !firstSharing && pathStamp(profileSettingsFile) === profileStampBeforeWork;
    await prepareWorkspace(account, reuseValidatedDigest ? validatedDigest : undefined);
    if (source && source.id !== account.id) await prepareWorkspace(source);
    if (lookup && requiredAccounts.length > 1) {
      const access = workspace.currentAccessBatch(roots.accessBatch(state.accounts), true);
      for (const candidate of requiredAccounts) if (candidate.id !== account.id) access(candidate);
    }
    const work = workspace.access(account);
    afterDirectory = work.directory;
    if (work.directory !== account.directory) {
      const { directoryIdentity } = await import('./file-publication');
      const removed = await workspace.settings.inTurn(() => workspace.settings.sync([account], account, verify, directoryIdentity(work.directory)));
      if (removed.length) {
        const { removedCopies } = await import('./shared-profile-settings');
        await notice(removedCopies, removed.join(', '));
      }
    }
    ledgerStampAfterPrepare = pathStamp(cliSettingsFile);
    profileStampAfterPrepare = pathStamp(profileSettingsFile);
    preparedSettingsRevision = ledgerStampAfterPrepare === ledgerStampAfterShared
      ? shared.revision
      : commonSettings!.effective(account).revision;
  } else await workspace.separatePlugins(() => [account], account.id);
  const workAccount = workspace.access(account);
  const workAccounts = requiredAccounts.length > 1
    ? requiredAccounts.map(workspace.currentAccessBatch(roots.accessBatch(state.accounts), true))
    : [workAccount];
  const jobRecordsModule = resumeId ? await import('./conversation-job-records') : undefined;
  if (resumeId) for (const directory of new Set(workAccounts.map(candidate => candidate.directory))) jobRecordsModule!.reconcileConversationRecords(directory, resumeId, config.entry, { home: config.home, directory: dataDirectory });
  if (workAccounts.some(candidate => !candidate.owned && candidate.directory !== accounts.find(a => a.id === candidate.id)?.directory)
    || lookupScope === 'global' && lookup && workspace.sharesDefaultWorkspace(selectedProvider, workAccount.directory)) lookupScope = 'owned';
  let onboardingVerified = false;
  const onboardingInherited = ordinary && selectedProvider === 'claude'
    ? await (await import('./claude-onboarding')).inheritClaudeOnboarding(config.home, account, () => { onboardingVerified = true; return providers!.identity(account); }, verify)
    : false;
  verifyRequired();
  assertSource();
  const resumeFiles: FileReference[] = [];
  const claudeResume = claudeResumeModule ? claudeResumeModule.prepareClaudeResume(config.home, workAccount, workAccounts, args, lookupScope, resumeFiles) : null;
  // A fork still needs the verified source path, but Claude starts a new conversation.
  let resumed: { id: string } | null = claude?.forkSession ? null : claudeResume;
  if (!claudeResume && codexResumeModule && typeof lookup === 'string') {
    let goal: GoalResolution | undefined;
    const histories: HistoryResolutions = {};
    const recover = jobRecordsModule!.ancestorRecovery(workAccount.directory, config.entry, { home: config.home, directory: dataDirectory });
    while (true) {
      try {
        verifyRequired();
        assertSource();
        resumed = codexResumeModule.prepareCodexResume(config.home, workAccount, workAccounts, args, false, goal, histories, config.entry, lookupScope, { files: resumeFiles, recover, aliases: requiredAccounts.flatMap(storedRollouts) });
        if (!resumed && resumeFiles.length) resumed = { id: lookup };
        break;
      }
      catch (error) {
        const [{ CodexHistoryConflict }, { CodexGoalConflict }] = await Promise.all([
          import('./codex-history'),
          import('./codex-goals'),
        ]);
        if (error instanceof CodexHistoryConflict) {
          conflictResolved = true;
          const { chooseCodexHistory } = await import('./codex-history-choice');
          histories[error.rolloutId] = await chooseCodexHistory(error, config.home, account, workAccounts, language);
        } else if (error instanceof CodexGoalConflict) {
          conflictResolved = true;
          const { chooseCodexGoal } = await import('./codex-goal-choice');
          goal = await chooseCodexGoal(error, config.home, account, workAccounts, language);
        } else throw error;
      }
    }
  }
  const launchArgs = claudeResume?.args ?? args;
  let settingsRevision: number | undefined;
  let settingsReapplied = false;
  if (working) {
    const settingsUnchanged = !conflictResolved
      && preparedSettingsRevision !== undefined
      && pathStamp(cliSettingsFile) === ledgerStampAfterPrepare
      && pathStamp(profileSettingsFile) === profileStampAfterPrepare;
    if (settingsUnchanged) {
      settingsRevision = preparedSettingsRevision;
    } else {
      const values = commonSettings!.effective(account).values;
      if (account.provider === 'claude' && (values.promptCacheTtl || values.subagentPromptCacheTtl)) {
        cliSettingsModule!.assertCliSettingsSupport(account.provider, values, version);
      }
      settingsRevision = await workspace.settings.inTurn(() => commonSettings!.apply(account, verify));
      settingsReapplied = true;
    }
  }
  const env = Object.fromEntries(Object.entries(accountEnv(account, binary, config.home)).filter((entry): entry is [string, string] => entry[1] !== undefined));
  workspace.environment(account, env);
  if (account.provider === 'claude' && process.env.CLAUDE_CODE_PROCESS_WRAPPER) env.CLAUDE_CODE_PROCESS_WRAPPER = process.env.CLAUDE_CODE_PROCESS_WRAPPER;
  // Only a command copied from the app names its source account. A typed resume keeps Claude's account dialog.
  if (source && claudeResume) env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG = '1';
  // execve keeps the PID; a separately started CLI must remain allowed.
  env.SWAPDESK_LAUNCH_PID = String(process.pid);
  env.SWAPDESK_LANGUAGE = language;
  const interactive = ordinary && !!process.stdin.isTTY && !!process.stdout.isTTY;
  const overlays = account.provider === 'claude' && ordinary
    ? new (await import('./claude-settings')).ClaudeSettingsOverlays(dataDirectory) : undefined;
  try {
    overlays?.recover();
    const display = interactive
      ? (await import('./cli-presentation')).presentation(account, state.accounts, state.settings, launchArgs, true, process.execPath, dirname(config.entry), overlays)
      : { args: [...launchArgs], banner: '' };
    if (claudeResume && ordinary) {
      const { claudeRelaunchArgs } = await import('./claude-relaunch');
      display.args = claudeRelaunchArgs(display.args, claudeResume, account.directory, env, process.execPath, dirname(config.entry), verify(account), overlays, binary);
    }
    if (overlays?.warnings.length) {
      const { localizeMessage } = await import('../shared/localization');
      for (const warning of overlays.warnings) writeSync(2, `SwapDesk: ${localizeMessage(warning, language)}\n`);
    }
    if (display.banner) writeSync(1, display.banner);
    if (resumed && process.stderr.isTTY) writeSync(2, launcherText(
      `SwapDesk · 기존 대화를 같은 세션 ID로 이어갑니다: ${resumed.id}\r\n`,
      `SwapDesk · Continuing the existing conversation with the same session ID: ${resumed.id}\r\n`,
      `SwapDesk · 使用相同会话 ID 继续现有对话：${resumed.id}\r\n`,
    ));
    if (!process.execve) throw new Error('이 앱의 실행 환경에서 터미널 연동을 지원하지 않습니다.');
    if (settingsRevision !== undefined) {
      const recheckIdentity = firstSharing
        || afterDirectory !== beforeDirectory
        || onboardingVerified
        || onboardingInherited
        || conflictResolved
        || settingsReapplied
        || pathStamp(cliSettingsFile) !== ledgerStampBeforeWork
        || pathStamp(profileSettingsFile) !== profileStampBeforeWork
        || credentialStampAtIdentity === null
        || providers!.credentialStamp(account) !== credentialStampAtIdentity
        || revision() !== stateRevisionAtIdentity;
      if (recheckIdentity) await providers!.assertExecutionIdentity(account, { bypassCache: true });
      assertRegistered();
      try {
        let cwd=process.cwd();
        if(account.provider==='codex')for(const token of codexArgsModule!.codexArguments(args))if(token.kind==='option'&&['-C','--cd'].includes(token.name)&&token.value)cwd=resolve(cwd,token.value);
        // execve retains the PID and birth time verified at admission.
        const destination = claude?.forkSession && !claudeResume ? null : claude?.newSessionId;
        const { UsageLedger } = await import('./usage-ledger');
        UsageLedger.startTerminal(dataDirectory,account,resumed?.id??destination??null,cwd,
          settingsRevision,lease.owner,resumed ? undefined : history?.protect);
      } catch (error) {
        const { launchRecordNotice } = await import('./cli-presentation');
        writeSync(2, launchRecordNotice('history', error, language));
      }
    }
    if (interactive) {
      assertManagedRouting();
      // Observability must never prevent a user's CLI from starting.
      try {
        const { recordExternalLaunch } = await import('./external-sessions');
        recordExternalLaunch(dataDirectory, account, args);
      } catch (error) {
        const { launchRecordNotice } = await import('./cli-presentation');
        writeSync(2, launchRecordNotice('work', error, language));
      }
    }
    verifyRequired();
    overlays?.assertReady();
    if (conflictResolved || recoveryStamp() !== initialRecoveryStamp) {
      assertTerminalRecoveryReady(dataDirectory, terminalFilesBinary(config.entry));
    }
    await workspace.close();
    assertManagedRouting();
    assertRegistered();
    if (resumeFiles.length) {
      const { assertResumeFiles } = await import('./file-publication');
      assertResumeFiles(resumeFiles);
    }
    execCli(binary, display.args, env, config.entry);
  } catch (error) {
    overlays?.abort(); throw error;
  }
  } finally { lease.release(); }
}
void launch().catch(async error => {
  const [configFile, provider] = process.argv.slice(2);
  peekStateLanguage(configFile);
  let localized = (error as Error).message;
  try {
    const [{ errorMessage }, { localizeMessage }] = await Promise.all([import('./system-error'), import('../shared/localization')]);
    localized = localizeMessage(errorMessage(error), language);
  } catch {}
  process.stderr.write(`SwapDesk: ${localized}\n`);
  if (configFile && ['claude', 'codex'].includes(provider)) process.stderr.write(`SwapDesk: ${launcherText('원래 CLI 직접 실행', 'Run the original CLI directly', '直接运行原始 CLI')}: ${shellQuote(join(dirname(configFile), 'bin/swapdesk-native'))} ${provider}\n`);
  process.exitCode = 1;
});
