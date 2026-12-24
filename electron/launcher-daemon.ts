import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { setMaxListeners } from 'node:events';
import { createServer, type Server, type Socket } from 'node:net';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { Account, AppState, Provider, Settings } from '../shared/types';
import { claudeSettingsArgument, parseClaudeArguments } from './claude-arguments';
import { readClaudeSettings } from './claude-settings';
import { resolveCliCapabilities } from './cli-capabilities';
import { changesLogin, commandKind, launchRecordNotice, presentation } from './cli-presentation';
import { CliSettings, assertCliSettingsSupport } from './cli-settings';
import { isCmuxClaudeLauncher, isCmuxCodexLauncher } from './cmux';
import { codexArguments, codexConfigOverrides } from './codex-arguments';
import { recordExternalLaunch } from './external-sessions';
import { assertTerminalRecoveryReady, terminalFilesBinary } from './integration-files';
import { ProfileRoots } from './profile-roots';
import { Providers } from './providers';
import {
  ChildScope,
  accountEnv,
  cliCandidates,
  cliSearchKey,
  findCli,
  isManagedLauncher,
  isNativeBinary,
  usesDefaultClaudeProfile,
} from './runtime';
import { separatedKey } from './shared-profile-settings';
import { sharedStagingLock } from './staging-files';
import { readStateJson } from './state-file';
import { TerminalRouting, terminalRoutingSelection } from './terminal-routing';
import { MigrationRequired, UsageLedger, ledgerBusy } from './usage-ledger';
import { workspaceFolders } from './workspace-folders';
import { WorkspaceLinks } from './workspace-links';

export interface LauncherDaemonOptions {
  providers?: Providers;
  childScope?: ChildScope;
  env?: NodeJS.ProcessEnv;
}

export interface LauncherDaemonConfig extends LauncherDaemonOptions {
  home: string;
  directory: string;
  runtime: string;
  entry: string;
  configFile: string;
  getState: () => AppState;
  onUnsavedStart?: (account: Account, error: unknown) => void;
  /** A terminal is starting a CLI that opens a conversation, here or in launcher.cjs. */
  onLaunch?: () => void;
}

type FastpathRequest = {
  v: 1;
  token: string;
  provider: Provider;
  cwd: string;
  argv: string[];
  sentAt: number;
  tty: boolean;
  stdinTty: boolean;
  stdoutTty: boolean;
  stderrTty: boolean;
  pid: number;
  env: Record<string, string>;
  envKeys: string[];
};

type FastpathReply =
  | { fallback: true }
  | {
      executable: string;
      args: string[];
      env: Record<string, string>;
      unsetEnv: string[];
      banner: string;
      notice: string;
    };

type CachedTerminalConfig = {
  stamp: string;
  providers: Partial<Record<Provider, string>>;
};

type CachedWorkPrep = {
  stamp: string;
  workDirectory: string;
  settingsRevision: number;
  codexSqliteHome?: string;
};

type CachedBinaryResolution = {
  binary: string;
  version?: string;
  binaryStamp: string;
  canonicalStamp: string;
  expiresAt: number;
};

type CachedEnvPath = {
  binaryStamp: string;
  managedBinStamp: string;
  path: string;
  expiresAt: number;
};

const FALLBACK: FastpathReply = { fallback: true };
const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_SERVER_CONNECTIONS = 32;
const MAX_IN_FLIGHT = 16;
const PREWARM_CONCURRENCY = 4;
const REQUEST_TIMEOUT_MS = 500;
const FASTPATH_BUDGET_MS = 1150;
const OWNER_CACHE_TTL_MS = 2_000;
const WARM_LEDGER_IDLE_MS = 30_000;
// macOS sockaddr_un.sun_path is 104 bytes including trailing NUL.
const MAX_UNIX_SOCKET_BYTES = 103;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const isValidEnvKey = (key: unknown): key is string =>
  typeof key === 'string' && key.length > 0 && !key.includes('\0') && !key.includes('=');

function pathStamp(path: string): string {
  const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return st ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.mode}` : 'missing';
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function readJsonObjectOrMissing(path: string): Record<string, unknown> | null | 'error' {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) return 'error';
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return isPlainObject(parsed) ? parsed : 'error';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : 'error';
  }
}

function needsClaudeOnboarding(home: string, account: Account): boolean {
  if (account.provider !== 'claude' || usesDefaultClaudeProfile(account)) return false;
  if (canonicalPath(account.directory) === canonicalPath(join(home, '.claude'))) return false;
  const initial = readJsonObjectOrMissing(join(account.directory, '.claude.json'));
  if (initial === 'error') return true;
  if (!initial || initial.hasCompletedOnboarding === true || !isPlainObject(initial.oauthAccount)) return false;
  const source = readJsonObjectOrMissing(join(home, '.claude.json'));
  if (source === 'error') return true;
  return source?.hasCompletedOnboarding === true;
}

function codexCleanupActive(directory: string): boolean {
  const lockPath = join(directory, 'codex-cleanup.lock');
  const prior = lstatSync(lockPath, { bigint: true, throwIfNoEntry: false });
  if (!prior) return false;
  if (!prior.isFile() || prior.isSymbolicLink()) return true;
  let fd: number | undefined;
  try {
    fd = openSync(lockPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | sharedStagingLock);
    const held = fstatSync(fd, { bigint: true });
    const uid = process.getuid?.();
    if (
      !held.isFile() ||
      held.nlink !== 1n ||
      (uid !== undefined && held.uid !== BigInt(uid)) ||
      held.dev !== prior.dev ||
      held.ino !== prior.ino
    ) {
      return true;
    }
    return false;
  } catch {
    return true;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function parseRequest(raw: unknown): FastpathRequest | null {
  if (!isPlainObject(raw)) return null;
  if (raw.v !== 1) return null;
  if (typeof raw.token !== 'string' || Buffer.byteLength(raw.token, 'utf8') !== 64) return null;
  if (raw.provider !== 'claude' && raw.provider !== 'codex') return null;
  if (typeof raw.cwd !== 'string' || !isAbsolute(raw.cwd) || raw.cwd.includes('\0')) return null;
  if (!Array.isArray(raw.argv) || !raw.argv.every((item): item is string => typeof item === 'string' && !item.includes('\0'))) {
    return null;
  }
  if (typeof raw.sentAt !== 'number' || !Number.isSafeInteger(raw.sentAt)) return null;
  if (
    typeof raw.tty !== 'boolean' ||
    typeof raw.stdinTty !== 'boolean' ||
    typeof raw.stdoutTty !== 'boolean' ||
    typeof raw.stderrTty !== 'boolean'
  ) {
    return null;
  }
  if (typeof raw.pid !== 'number' || !Number.isSafeInteger(raw.pid) || raw.pid <= 0 || raw.pid > 0x7fffffff) {
    return null;
  }
  if (!isPlainObject(raw.env)) return null;
  const env: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(raw.env)) {
    if (!isValidEnvKey(key) || typeof value !== 'string' || value.includes('\0')) return null;
    env[key] = value;
  }
  if (!Array.isArray(raw.envKeys) || !raw.envKeys.every(isValidEnvKey)) return null;
  return {
    v: 1,
    token: raw.token,
    provider: raw.provider,
    cwd: raw.cwd,
    argv: raw.argv,
    sentAt: raw.sentAt,
    tty: raw.tty,
    stdinTty: raw.stdinTty,
    stdoutTty: raw.stdoutTty,
    stderrTty: raw.stderrTty,
    pid: raw.pid,
    env,
    envKeys: raw.envKeys,
  };
}

export class LauncherDaemon {
  readonly socketPath: string;
  readonly tokenPath: string;
  private server?: Server;
  private readonly sockets = new Set<Socket>();
  private readonly inFlight = new Set<Promise<void>>();
  private queuedStarts: Promise<void> = Promise.resolve();
  private readonly scope: ChildScope;
  private readonly ownsScope: boolean;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly routes: TerminalRouting;
  private readonly roots: ProfileRoots;
  private readonly workspaceLinks: WorkspaceLinks;
  private readonly providers: Providers;
  private readonly closeAbort = new AbortController();
  private tokenBuffer?: Buffer;
  private started = false;
  private closed = false;
  private closePromise?: Promise<void>;
  private readyResolve?: (ok: boolean) => void;
  private readonly readyPromise: Promise<boolean>;
  /** Why start() could not open the fast path. */
  failure?: unknown;
  private cachedConfig?: CachedTerminalConfig;
  private recoveryCache?: { stamp: string; observed: string[] };
  private ownerCache?: { stamp: string; alive: boolean; selfOwned: boolean; checkedAt: number };
  private readonly routingCache = new Map<Provider, { stamp: string; mode: ReturnType<typeof terminalRoutingSelection> }>();
  private devicesEnabledCache?: { stamp: string; enabled: boolean };
  private sharedProfileSettingsCache?: { stamp: string; data: Record<string, unknown> };
  private warmLedger?: { ledger: UsageLedger; dev: bigint; ino: bigint };
  private warmLedgerTimer?: NodeJS.Timeout;
  private readonly workCache = new Map<string, CachedWorkPrep>();
  private readonly binaryCache = new Map<string, CachedBinaryResolution>();
  private readonly envPathCache = new Map<string, CachedEnvPath>();
  private readonly verifiedAccounts = new Map<string, { stamp: string; root: ReturnType<ProfileRoots['access']> }>();

  constructor(private readonly config: LauncherDaemonConfig, options: LauncherDaemonOptions = {}) {
    setMaxListeners(0, this.closeAbort.signal);
    this.socketPath = join(config.directory, 'launcher.sock');
    this.tokenPath = join(config.directory, 'launcher.token');
    const suppliedScope = options.childScope ?? config.childScope;
    this.ownsScope = !suppliedScope;
    this.scope = suppliedScope ?? new ChildScope();
    this.env = options.env ?? config.env;
    this.routes = new TerminalRouting(config.directory);
    this.roots = new ProfileRoots(config.home, config.directory, config.entry);
    this.workspaceLinks = new WorkspaceLinks(config.home, config.directory, config.entry, candidate =>
      this.verifyAccount(candidate, this.config.getState().accounts),
    );
    this.providers =
      options.providers ??
      config.providers ??
      new Providers(
        config.home,
        () => this.config.getState().settings,
        candidate => this.verifyAccount(candidate, this.config.getState().accounts),
        {
          scope: this.scope,
        },
      );
    this.readyPromise = new Promise<boolean>(resolveReady => {
      this.readyResolve = resolveReady;
    });
  }

  private settleReady(ok: boolean) {
    if (!this.readyResolve) return;
    const finish = this.readyResolve;
    this.readyResolve = undefined;
    finish(ok);
  }

  waitReady(): Promise<boolean> {
    return this.readyPromise;
  }

  start(): void {
    if (this.started || this.closed) return;
    this.started = true;
    try {
      mkdirSync(this.config.directory, { recursive: true, mode: 0o700 });
      const dirStat = lstatSync(this.config.directory, { bigint: true });
      const uid = process.getuid?.();
      if (
        !dirStat.isDirectory() ||
        dirStat.isSymbolicLink() ||
        (uid !== undefined && dirStat.uid !== BigInt(uid)) ||
        (Number(dirStat.mode) & 0o022) !== 0
      ) {
        this.failure = new Error('SwapDesk 데이터 폴더의 소유자와 쓰기 권한을 확인하세요.');
        this.settleReady(false);
        return;
      }
      if (Buffer.byteLength(this.socketPath, 'utf8') > MAX_UNIX_SOCKET_BYTES) {
        this.failure = new Error('SwapDesk 데이터 폴더의 경로가 너무 깁니다.');
        this.settleReady(false);
        return;
      }
      this.unlinkTokenIfOwned();
      this.unlinkSocketIfOwned();
      const tokenHex = randomBytes(32).toString('hex');
      this.tokenBuffer = Buffer.from(tokenHex, 'utf8');
      const server = createServer(socket => this.onConnection(socket));
      server.maxConnections = MAX_SERVER_CONNECTIONS;
      this.server = server;
      server.on('error', error => {
        this.failure = error;
        if (this.server === server) this.server = undefined;
        try {
          server.close();
        } catch {}
        this.cleanupFiles();
        this.settleReady(false);
      });
      server.listen(this.socketPath, () => {
        if (this.closed || this.server !== server) {
          try {
            server.close();
          } catch {}
          this.cleanupFiles();
          this.settleReady(false);
          return;
        }
        try {
          chmodSync(this.socketPath, 0o600);
          this.writeTokenAtomic(tokenHex, dirStat);
          server.unref();
          this.settleReady(true);
        } catch (error) {
          this.failure = error;
          if (this.server === server) this.server = undefined;
          try {
            server.close();
          } catch {}
          this.cleanupFiles();
          this.settleReady(false);
        }
      });
    } catch (error) {
      this.failure = error;
      this.cleanupFiles();
      this.settleReady(false);
    }
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closeAbort.abort(new Error('LauncherDaemon closing'));
    this.settleReady(false);
    for (const socket of this.sockets) {
      try {
        socket.destroy();
      } catch {}
    }
    this.sockets.clear();
    const server = this.server;
    this.server = undefined;
    this.closePromise = (async () => {
      if (server) {
        await new Promise<void>(resolveClose => {
          try {
            server.close(() => resolveClose());
          } catch {
            resolveClose();
          }
        });
      }
      this.cleanupFiles();
      await Promise.allSettled([...this.inFlight]);
      this.closeWarmLedger();
      this.tokenBuffer = undefined;
      if (this.ownsScope) {
        try {
          await this.scope.shutdown();
        } catch {}
      }
    })();
    return this.closePromise;
  }

  async prewarmWork(accountIds?: string[]): Promise<void> {
    if (this.closed) return;
    const task = this.runPrewarm(accountIds).catch(() => {});
    this.inFlight.add(task);
    try {
      await task;
    } finally {
      this.inFlight.delete(task);
    }
  }

  private async runPrewarm(accountIds?: string[]): Promise<void> {
    if (this.closed) return;
    const state = this.config.getState();
    if (!state || state.cliDetachment) return;
    const terminalConfig = this.readTerminalConfig();
    if (!terminalConfig) return;
    try {
      this.assertRecoveryReady();
    } catch {
      return;
    }
    const targetIds = accountIds
      ? new Set(accountIds)
      : new Set([state.active.claude, state.active.codex].filter((id): id is string => typeof id === 'string'));
    const targets = state.accounts.filter(
      account =>
        targetIds.has(account.id) &&
        account.auth === 'connected' &&
        account.subscription &&
        !!account.identity?.trim() &&
        !account.pendingRedemption,
    );
    const baseEnv = this.env ?? process.env;
    let cursor = 0;
    const worker = async () => {
      while (cursor < targets.length) {
        if (this.closed || this.closeAbort.signal.aborted) return;
        const account = targets[cursor++];
        await this.prewarmAccount(account, state, terminalConfig, baseEnv);
      }
    };
    const concurrency = Math.min(PREWARM_CONCURRENCY, targets.length);
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  }

  private async prewarmAccount(
    account: Account,
    state: AppState,
    terminalConfig: CachedTerminalConfig,
    baseEnv: NodeJS.ProcessEnv,
  ): Promise<void> {
    if (this.closed || this.closeAbort.signal.aborted) return;
    try {
      const { binary, version } = await this.resolveProviderBinary(
        account.provider,
        state.settings,
        terminalConfig,
        () => false,
        true,
        false,
        baseEnv,
      );
      if (this.closed || this.closeAbort.signal.aborted) return;
      if (!binary || !existsSync(binary) || isManagedLauncher(binary, this.config.home)) return;
      if (this.providers.credentialStamp(account) !== null) {
        await this.providers.assertExecutionIdentity(account, {
          binary,
          env: baseEnv,
          signal: this.closeAbort.signal,
        });
      }
      if (this.closed || this.closeAbort.signal.aborted) return;
      const cachedWork = this.workCache.get(account.id);
      if (cachedWork && this.computeWorkStamp(account, version, cachedWork.workDirectory) === cachedWork.stamp) {
        return;
      }
      this.inspectAndCacheWork(account, state.accounts, version);
    } catch {
      // Prewarming is strictly best-effort and never mutates workspace or settings.
    }
  }

  private verifyAccount(candidate: Account, accounts: Account[]) {
    const profileRootsFile = join(this.config.directory, 'profile-roots.json');
    const stamp = `${pathStamp(profileRootsFile)}|${pathStamp(candidate.directory)}|${pathStamp(dirname(candidate.directory))}`;
    const cached = this.verifiedAccounts.get(candidate.id);
    if (cached?.stamp === stamp) return cached.root;
    const root = this.roots.access(candidate, accounts);
    if (this.verifiedAccounts.size >= 64) this.verifiedAccounts.clear();
    this.verifiedAccounts.set(candidate.id, { stamp, root });
    return root;
  }

  private ownerAliveCached(): boolean {
    const ownerPath = join(this.config.directory, 'terminal-owner');
    const stamp = pathStamp(ownerPath);
    if (stamp === 'missing') {
      this.ownerCache = undefined;
      return false;
    }
    const now = Date.now();
    if (
      this.ownerCache &&
      this.ownerCache.alive &&
      this.ownerCache.selfOwned &&
      this.ownerCache.stamp === stamp &&
      now >= this.ownerCache.checkedAt &&
      now - this.ownerCache.checkedAt < OWNER_CACHE_TTL_MS
    ) {
      return true;
    }
    const alive = this.routes.ownerStatus() === 'active';
    let selfOwned = false;
    if (alive) {
      try {
        const content = readFileSync(ownerPath, 'utf8');
        const nl = content.indexOf('\n');
        selfOwned = nl > 0 && Number(content.slice(0, nl)) === process.pid;
      } catch {}
    }
    this.ownerCache = { stamp, alive, selfOwned, checkedAt: now };
    return alive;
  }

  private routingSelectionCached(provider: Provider): ReturnType<typeof terminalRoutingSelection> {
    const stamp = pathStamp(join(this.config.directory, `terminal-routing-${provider}`));
    const cached = this.routingCache.get(provider);
    if (cached && cached.stamp === stamp) return cached.mode;
    const mode = terminalRoutingSelection(this.config.directory, provider);
    this.routingCache.set(provider, { stamp, mode });
    return mode;
  }

  private devicesEnabledCached(): boolean {
    const devicesPath = join(this.config.directory, 'devices.json');
    const stamp = pathStamp(devicesPath);
    if (stamp === 'missing') {
      this.devicesEnabledCache = { stamp, enabled: false };
      return false;
    }
    if (this.devicesEnabledCache?.stamp === stamp) return this.devicesEnabledCache.enabled;
    let enabled = false;
    try {
      const raw = readJsonObjectOrMissing(devicesPath);
      if (raw && raw !== 'error' && raw.enabled === true) enabled = true;
    } catch {
      enabled = false;
    }
    this.devicesEnabledCache = { stamp, enabled };
    return enabled;
  }

  private closeWarmLedger() {
    if (this.warmLedgerTimer) {
      clearTimeout(this.warmLedgerTimer);
      this.warmLedgerTimer = undefined;
    }
    const current = this.warmLedger;
    this.warmLedger = undefined;
    if (current) {
      try {
        current.ledger.close();
      } catch {}
    }
  }

  private scheduleWarmLedgerClose() {
    if (this.warmLedgerTimer) clearTimeout(this.warmLedgerTimer);
    this.warmLedgerTimer = setTimeout(() => this.closeWarmLedger(), WARM_LEDGER_IDLE_MS);
    this.warmLedgerTimer.unref();
  }

  private recordTerminalStart(
    account: Account,
    nativeId: string | null,
    cwd: string,
    settingsRevision: number,
    owner: { pid: number; birth: string },
  ): (() => Promise<void>) | undefined {
    const dbPath = join(this.config.directory, 'usage.sqlite');
    try {
      const before = lstatSync(dbPath, { bigint: true, throwIfNoEntry: false });
      if (
        this.warmLedger &&
        (!before || !before.isFile() || before.nlink !== 1n || before.dev !== this.warmLedger.dev || before.ino !== this.warmLedger.ino)
      ) {
        this.closeWarmLedger();
      }
      if (!this.warmLedger) {
        const ledger = new UsageLedger(this.config.directory, 0, {
          deferMigration: !!before?.size,
          synchronous: 'NORMAL',
        });
        const opened = lstatSync(dbPath, { bigint: true });
        this.warmLedger = { ledger, dev: opened.dev, ino: opened.ino };
      }
      const workId = nativeId ? this.warmLedger.ledger.workFor(account.provider, nativeId)?.id : undefined;
      this.warmLedger.ledger.start(
        { id: workId || randomUUID(), provider: account.provider, nativeId, cwd },
        account,
        settingsRevision,
        true,
        owner,
      );
      this.scheduleWarmLedgerClose();
    } catch (error) {
      this.closeWarmLedger();
      if (!ledgerBusy(error) && !(error instanceof MigrationRequired)) throw error;
      return () => UsageLedger.queueTerminal(this.config.directory, account, nativeId, cwd, settingsRevision, owner);
    }
  }

  // The terminal starts its CLI once answered. It must not wait for this save.
  // Saves take turns because each one replaces the whole queue file.
  private queueStart(account: Account, answered: Promise<void>, queue: () => Promise<void>) {
    const task = Promise.all([answered, this.queuedStarts]).then(queue)
      .catch(error => this.config.onUnsavedStart?.(account, error))
      .finally(() => { this.inFlight.delete(task); });
    this.queuedStarts = task;
    this.inFlight.add(task);
  }

  private writeTokenAtomic(tokenHex: string, expectedDir: { dev: bigint; ino: bigint }) {
    const temp = join(this.config.directory, `.launcher.token.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    const payload = Buffer.from(tokenHex, 'utf8');
    let fd: number | undefined;
    let renamed = false;
    try {
      fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      for (let offset = 0; offset < payload.length; ) {
        const written = writeSync(fd, payload, offset, payload.length - offset, offset);
        if (!written) throw new Error('Token write failed');
        offset += written;
      }
      fchmodSync(fd, 0o600);
      closeSync(fd);
      fd = undefined;
      const currentDir = lstatSync(this.config.directory, { bigint: true });
      if (!currentDir.isDirectory() || currentDir.dev !== expectedDir.dev || currentDir.ino !== expectedDir.ino) {
        throw new Error('Data directory changed');
      }
      renameSync(temp, this.tokenPath);
      renamed = true;
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {}
      }
      if (!renamed) {
        try {
          unlinkSync(temp);
        } catch {}
      }
    }
  }

  private unlinkTokenIfOwned() {
    try {
      const st = lstatSync(this.tokenPath, { bigint: true, throwIfNoEntry: false });
      const uid = process.getuid?.();
      if (st && st.isFile() && !st.isSymbolicLink() && (uid === undefined || st.uid === BigInt(uid))) {
        unlinkSync(this.tokenPath);
      }
    } catch {}
  }

  private unlinkSocketIfOwned() {
    try {
      const st = lstatSync(this.socketPath, { bigint: true, throwIfNoEntry: false });
      const uid = process.getuid?.();
      if (st && st.isSocket() && !st.isSymbolicLink() && (uid === undefined || st.uid === BigInt(uid))) {
        unlinkSync(this.socketPath);
      }
    } catch {}
  }

  private cleanupFiles() {
    this.unlinkTokenIfOwned();
    this.unlinkSocketIfOwned();
  }

  private onConnection(socket: Socket) {
    if (this.closed || !this.tokenBuffer) {
      socket.destroy();
      return;
    }
    this.sockets.add(socket);
    socket.unref();
    socket.setTimeout(REQUEST_TIMEOUT_MS);

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let handled = false;

    const finish = (reply?: FastpathReply) => {
      if (handled) return;
      handled = true;
      if (socket.destroyed) return;
      if (!reply) {
        socket.destroy();
        return;
      }
      try {
        socket.end(JSON.stringify(reply) + '\n');
      } catch {
        socket.destroy();
      }
    };

    const dispatch = (line: Buffer) => {
      if (handled) return;
      handled = true;
      socket.setTimeout(0);
      let raw: unknown;
      try {
        raw = JSON.parse(line.toString('utf8'));
      } catch {
        socket.destroy();
        return;
      }
      const req = parseRequest(raw);
      if (!req || !this.tokenBuffer) {
        socket.destroy();
        return;
      }
      const supplied = Buffer.from(req.token, 'utf8');
      if (supplied.length !== this.tokenBuffer.length || !timingSafeEqual(supplied, this.tokenBuffer)) {
        socket.destroy();
        return;
      }
      if (this.inFlight.size >= MAX_IN_FLIGHT) {
        try {
          socket.end(JSON.stringify(FALLBACK) + '\n');
        } catch {
          socket.destroy();
        }
        return;
      }
      const isAborted = () => this.closed || this.closeAbort.signal.aborted || socket.destroyed || !socket.writable;
      const answered = new Promise<void>(resolveAnswered => { socket.once('close', () => resolveAnswered()); });
      const task = this.handleRequest(req, isAborted, answered)
        .catch(() => FALLBACK)
        .then(reply => {
          if (socket.destroyed || !socket.writable) return;
          try {
            socket.end(JSON.stringify(reply) + '\n');
          } catch {
            socket.destroy();
          }
        })
        .finally(() => {
          this.inFlight.delete(task);
        });
      this.inFlight.add(task);
    };

    socket.on('timeout', () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      this.sockets.delete(socket);
    });
    socket.on('data', (chunk: Buffer) => {
      if (handled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_REQUEST_BYTES) {
        finish();
        return;
      }
      const nl = chunk.indexOf(0x0a);
      if (nl >= 0) {
        chunks.push(chunk.subarray(0, nl));
        dispatch(Buffer.concat(chunks));
      } else {
        chunks.push(chunk);
      }
    });
    socket.on('end', () => {
      if (!handled && totalBytes > 0) {
        dispatch(Buffer.concat(chunks));
      }
    });
  }

  private readTerminalConfig(): CachedTerminalConfig | null {
    const stamp = pathStamp(this.config.configFile);
    if (stamp === 'missing') return null;
    if (this.cachedConfig?.stamp === stamp) return this.cachedConfig;
    try {
      const raw = readStateJson(this.config.configFile);
      if (!isPlainObject(raw)) return null;
      if (
        raw.version !== 1 ||
        raw.home !== this.config.home ||
        raw.stateFile !== join(this.config.directory, 'state.json') ||
        typeof raw.entry !== 'string' ||
        !isAbsolute(raw.entry) ||
        !isPlainObject(raw.providers)
      ) {
        return null;
      }
      const providers: Partial<Record<Provider, string>> = {};
      for (const [key, value] of Object.entries(raw.providers)) {
        if ((key !== 'claude' && key !== 'codex') || typeof value !== 'string') return null;
        providers[key] = value;
      }
      this.cachedConfig = { stamp, providers };
      return this.cachedConfig;
    } catch {
      return null;
    }
  }

  private computeRecoveryStamp(observed: readonly string[]): string {
    const recoveryDir = join(this.config.directory, 'terminal-recovery');
    const txDir = join(recoveryDir, 'transactions');
    const parts = [pathStamp(this.config.configFile), pathStamp(recoveryDir), pathStamp(txDir)];
    try {
      const names = readdirSync(txDir).sort();
      for (const name of names) parts.push(`${name}=${pathStamp(join(txDir, name))}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') parts.push('tx-err');
    }
    for (const observedPath of observed) parts.push(`${observedPath}=${pathStamp(observedPath)}`);
    return parts.join('|');
  }

  private assertRecoveryReady() {
    if (this.recoveryCache && this.computeRecoveryStamp(this.recoveryCache.observed) === this.recoveryCache.stamp) {
      return;
    }
    let observed: string[] = [];
    assertTerminalRecoveryReady(this.config.directory, terminalFilesBinary(this.config.entry), paths => {
      observed = paths;
    });
    this.recoveryCache = { stamp: this.computeRecoveryStamp(observed), observed };
  }

  private computeWorkStamp(account: Account, version: string | undefined, workDirectory: string): string {
    const settingsFileName = account.provider === 'claude' ? 'settings.json' : 'config.toml';
    const profileSettingsFile = join(account.directory, settingsFileName);
    const credStamp = this.providers.credentialStamp(account) ?? 'uncached';
    const parts = [
      account.id,
      account.provider,
      account.owned ? '1' : '0',
      account.directory,
      workDirectory,
      version ?? '',
      credStamp,
      pathStamp(join(this.config.directory, 'state.json')),
      pathStamp(join(this.config.directory, 'profile-roots.json')),
      pathStamp(join(this.config.directory, 'cli-settings.json')),
      pathStamp(join(this.config.directory, 'shared-workspace.json')),
      pathStamp(join(this.config.directory, 'shared-profile-settings.json')),
      pathStamp(profileSettingsFile),
      pathStamp(account.directory),
      pathStamp(dirname(account.directory)),
    ];
    if (account.provider === 'claude') {
      parts.push(pathStamp(join(this.config.directory, 'shared-claude-preferences.json')), pathStamp(join(account.directory, '.claude.json')), pathStamp(join(this.config.home, '.claude.json')));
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

  private sharedProfileSettingsReady(account: Account): boolean {
    const ledgerPath = join(this.config.directory, 'shared-profile-settings.json');
    const ledgerStat = lstatSync(ledgerPath, { bigint: true, throwIfNoEntry: false });
    if (!ledgerStat || !ledgerStat.isFile() || ledgerStat.isSymbolicLink()) {
      this.sharedProfileSettingsCache = undefined;
      return false;
    }
    const stamp = `${ledgerStat.dev}:${ledgerStat.ino}:${ledgerStat.size}:${ledgerStat.mtimeNs}:${ledgerStat.ctimeNs}:${ledgerStat.mode}`;
    let raw: Record<string, unknown> | null | 'error';
    if (this.sharedProfileSettingsCache?.stamp === stamp) {
      raw = this.sharedProfileSettingsCache.data;
    } else {
      raw = readJsonObjectOrMissing(ledgerPath);
      this.sharedProfileSettingsCache = raw && raw !== 'error' ? { stamp, data: raw } : undefined;
    }
    if (!raw || raw === 'error' || raw.version !== 1) return false;
    if (!isPlainObject(raw.defaults) || !isPlainObject(raw.defaults[account.provider])) return false;
    const known = isPlainObject(raw.baselines) ? raw.baselines[account.id] : undefined;
    if (!isPlainObject(known) || !Object.hasOwn(known, separatedKey)) return false;
    if (Array.isArray(raw.permissionsPending) && raw.permissionsPending.includes(account.provider)) return false;
    const profileSettingsPath = join(account.directory, account.provider === 'claude' ? 'settings.json' : 'config.toml');
    const profileStat = lstatSync(profileSettingsPath, { bigint: true, throwIfNoEntry: false });
    if (profileStat && profileStat.mtimeNs > ledgerStat.mtimeNs) return false;
    return true;
  }

  private inspectAndCacheWork(
    account: Account,
    accounts: Account[],
    version: string | undefined,
  ): { workDirectory: string; settingsRevision: number; codexSqliteHome?: string } | null {
    const verify = (candidate: Account) => this.verifyAccount(candidate, accounts);
    verify(account);
    const workDirectory = this.workspaceLinks.access(account).directory;
    // Never run multi-fsync first-time workspace linking or CLI settings
    // mutations inside the 1500ms UDS fastpath; delegate cleanly to launcher.cjs.
    if (workDirectory === account.directory) return null;
    if (!existsSync(join(this.config.directory, 'cli-settings.json'))) return null;
    if (!this.sharedProfileSettingsReady(account)) return null;
    this.workspaceLinks.settings.validate(account);
    if (!this.workspaceLinks.settings.preferencesShared(account)) return null;
    const commonSettings = new CliSettings(this.config.directory, this.config.entry);
    const view = commonSettings.inspect([account], verify, false);
    const row = view.accounts[0];
    if (!row || !row.shared || !row.applied || row.error || row.workspaceError) return null;
    if (
      account.provider === 'claude' &&
      (row.effective.promptCacheTtl || row.effective.subagentPromptCacheTtl)
    ) {
      assertCliSettingsSupport(account.provider, row.effective, version);
    }
    const settingsRevision = view.revision;
    const codexSqliteHome = account.provider === 'codex' && workDirectory !== account.directory ? workDirectory : undefined;
    if (this.workCache.size >= 32) this.workCache.clear();
    this.workCache.set(account.id, {
      stamp: this.computeWorkStamp(account, version, workDirectory),
      workDirectory,
      settingsRevision,
      codexSqliteHome,
    });
    return { workDirectory, settingsRevision, codexSqliteHome };
  }

  private async resolveProviderBinary(
    provider: Provider,
    selectionSettings: Settings,
    terminalConfig: CachedTerminalConfig,
    skip: (path: string) => boolean,
    working: boolean,
    ordinary: boolean,
    effectiveEnv: NodeJS.ProcessEnv,
    skipTag = 'none',
  ): Promise<{ binary: string; version?: string }> {
    const preferredPath = terminalConfig.providers[provider];
    const validPreferred =
      !selectionSettings[`${provider}Path`] && preferredPath && !skip(preferredPath) ? preferredPath : undefined;
    const capability = working ? (ordinary ? 'interactive' : 'full') : 'admin';
    const settingsRevisionStamp = pathStamp(join(this.config.directory, 'cli-settings.json'));
    const cacheKey = JSON.stringify([
      provider,
      capability,
      selectionSettings[`${provider}Path`],
      validPreferred ?? '',
      skipTag,
      cliSearchKey(effectiveEnv),
      settingsRevisionStamp,
    ]);
    const now = Date.now();
    const cached = this.binaryCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      const currentStamp = pathStamp(cached.binary);
      const currentCanonicalStamp = pathStamp(canonicalPath(cached.binary));
      if (currentStamp === cached.binaryStamp && currentCanonicalStamp === cached.canonicalStamp) {
        return { binary: cached.binary, version: cached.version };
      }
      this.binaryCache.delete(cacheKey);
    }

    let binary = '';
    let version: string | undefined;
    if (working) {
      const cap = ordinary ? 'interactive' : 'full';
      const candidates = [
        ...cliCandidates(provider, this.config.home, selectionSettings, skip, {
          includeCmux: true,
          env: effectiveEnv,
        }),
      ];
      if (validPreferred && !candidates.includes(validPreferred)) {
        candidates.push(
          ...cliCandidates(
            provider,
            this.config.home,
            { ...selectionSettings, [`${provider}Path`]: validPreferred },
            skip,
            { includeCmux: true, env: effectiveEnv },
          ),
        );
      }
      for (const candidate of candidates) {
        if (this.closed || this.closeAbort.signal.aborted) return { binary: '' };
        const status = await resolveCliCapabilities(
          provider,
          this.config.home,
          { ...selectionSettings, [`${provider}Path`]: candidate },
          this.scope,
          { skip, includeCmux: true, capability: cap, cacheDirectory: this.config.directory, signal: this.closeAbort.signal },
        );
        if (status.available) {
          binary = status.path;
          version = status.version;
          break;
        }
      }
    } else {
      binary =
        findCli(provider, this.config.home, selectionSettings, skip, { includeCmux: true, env: effectiveEnv }) ||
        (validPreferred
          ? findCli(
              provider,
              this.config.home,
              { ...selectionSettings, [`${provider}Path`]: validPreferred },
              skip,
              { includeCmux: true, env: effectiveEnv },
            )
          : '');
    }
    if (binary && existsSync(binary) && !isManagedLauncher(binary, this.config.home)) {
      const canonical = canonicalPath(binary);
      const ttl = isNativeBinary(canonical) ? 30_000 : 5_000;
      if (this.binaryCache.size >= 32) this.binaryCache.clear();
      this.binaryCache.set(cacheKey, {
        binary,
        version,
        binaryStamp: pathStamp(binary),
        canonicalStamp: pathStamp(canonical),
        expiresAt: Date.now() + ttl,
      });
    }
    return { binary, version };
  }

  private computeReplyPath(account: Account, binary: string, effectiveEnv: NodeJS.ProcessEnv): string | undefined {
    const binaryStamp = `${pathStamp(binary)}|${pathStamp(canonicalPath(binary))}`;
    const managedBinStamp = pathStamp(join(this.config.home, '.swapdesk', 'bin'));
    const cacheKey = `${binary}|${cliSearchKey(effectiveEnv)}`;
    const now = Date.now();
    const cached = this.envPathCache.get(cacheKey);
    if (
      cached &&
      cached.expiresAt > now &&
      cached.binaryStamp === binaryStamp &&
      cached.managedBinStamp === managedBinStamp
    ) {
      return cached.path;
    }
    const computed = accountEnv(account, binary, this.config.home, effectiveEnv);
    if (typeof computed.PATH === 'string') {
      if (this.envPathCache.size >= 32) this.envPathCache.clear();
      this.envPathCache.set(cacheKey, {
        binaryStamp,
        managedBinStamp,
        path: computed.PATH,
        expiresAt: now + 10_000,
      });
      return computed.PATH;
    }
    return undefined;
  }

  private async verifyLiveIdentityBounded(
    account: Account,
    remainingMs: number,
    binary: string,
    env: NodeJS.ProcessEnv,
  ): Promise<boolean> {
    if (remainingMs <= 20 || this.closed || this.closeAbort.signal.aborted) return false;
    const timeoutAbort = new AbortController();
    const signal = AbortSignal.any([this.closeAbort.signal, timeoutAbort.signal]);
    let timer: NodeJS.Timeout | undefined;
    try {
      const timedOut = Symbol('timeout');
      const check = this.providers.assertExecutionIdentity(account, { binary, env, signal }).then(
        () => true as const,
        () => false as const,
      );
      const result = await Promise.race([
        check,
        new Promise<typeof timedOut>(resolveTimeout => {
          timer = setTimeout(() => {
            timeoutAbort.abort(new Error('Fastpath identity verification timed out'));
            resolveTimeout(timedOut);
          }, Math.max(20, Math.floor(remainingMs)));
          timer.unref();
        }),
      ]);
      return result === true;
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async handleRequest(req: FastpathRequest, isAborted: () => boolean, answered: Promise<void>): Promise<FastpathReply> {
    // The terminal waits from the moment it sent the request, not from when this process got to it.
    // A clock set back since then leaves no way to tell, so it counts as too late.
    const remainingMs = () => {
      const elapsed = Date.now() - req.sentAt;
      return elapsed < 0 ? 0 : FASTPATH_BUDGET_MS - elapsed;
    };
    const overBudget = () => remainingMs() <= 0;
    if (isAborted() || overBudget()) return FALLBACK;
    if (req.env.SWAPDESK_LAUNCH_PID === String(req.pid) || req.env.SWAPDESK_NATIVE_PID === String(req.pid)) {
      return FALLBACK;
    }

    const once = req.argv[0] === '--swapdesk-once';
    const afterOnce = once ? req.argv.slice(1) : req.argv;
    if (afterOnce.includes('--swapdesk-once')) return FALLBACK;
    if (once && (afterOnce[0] !== '--swapdesk-account' || !UUID_RE.test(afterOnce[1] ?? ''))) {
      return FALLBACK;
    }

    const explicit = afterOnce[0] === '--swapdesk-account';
    const explicitId = explicit ? afterOnce[1] : undefined;
    if (explicit && (!explicitId || !UUID_RE.test(explicitId))) return FALLBACK;
    const args = explicit ? afterOnce.slice(2) : afterOnce;
    if (args[0] === '--swapdesk-source-account') return FALLBACK;
    if (changesLogin(req.provider, args)) return FALLBACK;
    const classification = commandKind(req.provider, args);
    if (classification !== 'administrative') void answered.then(() => this.config.onLaunch?.());

    const claude = req.provider === 'claude' ? parseClaudeArguments(args) : undefined;
    if (claude?.resume) return FALLBACK;
    if (req.provider === 'codex') {
      if (args.some(arg => arg === 'resume' || arg === 'fork')) return FALLBACK;
      if (codexConfigOverrides(args).some(override => override.key[0] === 'sqlite_home')) return FALLBACK;
    }

    const state = this.config.getState();
    if (!state || state.cliDetachment) return FALLBACK;

    const stateFileStat = lstatSync(join(this.config.directory, 'state.json'), { bigint: true, throwIfNoEntry: false });
    const uid = process.getuid?.();
    if (
      !stateFileStat ||
      !stateFileStat.isFile() ||
      stateFileStat.isSymbolicLink() ||
      (uid !== undefined && stateFileStat.uid !== BigInt(uid))
    ) {
      return FALLBACK;
    }

    const terminalConfig = this.readTerminalConfig();
    if (!terminalConfig) return FALLBACK;

    try {
      this.assertRecoveryReady();
    } catch {
      return FALLBACK;
    }

    if (once) {
      try {
        this.routes.assertAdmission(req.provider, true);
      } catch {
        return FALLBACK;
      }
    } else if (this.routingSelectionCached(req.provider) !== 'managed' || !this.ownerAliveCached()) {
      return FALLBACK;
    }

    const id = explicit ? explicitId : state.active[req.provider];
    const account = state.accounts.find(candidate => candidate.id === id && candidate.provider === req.provider);
    if (!account) return FALLBACK;
    if (
      account.auth !== 'connected' ||
      !account.subscription ||
      !account.identity?.trim() ||
      account.pendingRedemption
    ) {
      return FALLBACK;
    }

    const ordinary = classification === 'interactive-work';
    const working = classification !== 'administrative';
    const interactive = ordinary && req.stdinTty && req.stdoutTty;

    // Support inline --settings (e.g. cmux hooks) and non-overlay --settings in UDS fastpath;
    // delegate file-path --settings requiring a same-pid overlay file to launcher.cjs.
    if (req.provider === 'claude' && interactive && state.settings.unifiedStatusline !== false) {
      const settingsArg = claudeSettingsArgument(args);
      if (settingsArg) {
        const rawValue = settingsArg.inline ? args[settingsArg.index].slice('--settings='.length) : (args[settingsArg.index] ?? '');
        if (!rawValue.trim().startsWith('{')) {
          if (!isAbsolute(rawValue)) return FALLBACK;
          const supplied = readClaudeSettings(rawValue);
          if (supplied && !Object.hasOwn(supplied.value, 'statusLine')) return FALLBACK;
        }
      }
    }

    if (ordinary && req.provider === 'claude' && needsClaudeOnboarding(this.config.home, account)) {
      return FALLBACK;
    }

    if (req.provider === 'codex' && working && codexCleanupActive(this.config.directory)) {
      return FALLBACK;
    }

    // Copying the plugins folder can take longer than this path allows.
    try { if (this.workspaceLinks.sharesPlugins(account)) return FALLBACK; } catch { return FALLBACK; }
    const verify = (candidate: Account) => this.verifyAccount(candidate, state.accounts);
    let precheckedWorkDirectory: string | undefined;
    let launchCwd = req.cwd;
    if (account.provider === 'codex') {
      for (const token of codexArguments(args)) {
        if (token.kind === 'option' && ['-C', '--cd'].includes(token.name) && token.value) {
          launchCwd = resolve(launchCwd, token.value);
        }
      }
    }
    if (working) {
      if (!existsSync(join(this.config.directory, 'cli-settings.json'))) return FALLBACK;
      if (!this.sharedProfileSettingsReady(account)) return FALLBACK;
      try {
        verify(account);
        precheckedWorkDirectory = this.workspaceLinks.access(account).directory;
      } catch {
        return FALLBACK;
      }
      if (precheckedWorkDirectory === account.directory) return FALLBACK;
      if (account.provider === 'codex') {
        try {
          if (realpathSync.native(launchCwd) !== launchCwd) return FALLBACK;
        } catch {}
      }
    }

    const effectiveEnv: NodeJS.ProcessEnv = this.env ? { ...this.env, ...req.env } : req.env;

    const isCmuxCodex = req.provider === 'codex' && req.env.CMUX_CODEX_PID === String(req.pid);
    const isCmuxClaude = req.provider === 'claude' && req.env.CMUX_CLAUDE_PID === String(req.pid);
    const skip = isCmuxCodex ? isCmuxCodexLauncher : isCmuxClaude ? isCmuxClaudeLauncher : () => false;
    const skipTag = isCmuxCodex ? 'cmux-codex' : isCmuxClaude ? 'cmux-claude' : 'none';
    const override = state.settings[`${req.provider}Path`];
    const selectionSettings =
      override && skip(override) ? { ...state.settings, [`${req.provider}Path`]: '' } : state.settings;

    const { binary, version } = await this.resolveProviderBinary(
      req.provider,
      selectionSettings,
      terminalConfig,
      skip,
      working,
      ordinary,
      effectiveEnv,
      skipTag,
    );
    if (!binary || !existsSync(binary) || isManagedLauncher(binary, this.config.home)) return FALLBACK;
    if (isAborted() || overBudget()) return FALLBACK;

    // Fail closed: ALWAYS verify live execution identity (or credential-file-stamp verified cache)
    // before preparing work, admitting leases, or returning EXEC.
    if (working) {
      const identityOk = await this.verifyLiveIdentityBounded(
        account,
        remainingMs(),
        binary,
        effectiveEnv,
      );
      if (!identityOk || isAborted() || overBudget()) return FALLBACK;
    }

    const cachedWork = this.workCache.get(account.id);
    const warmWorkHit =
      working &&
      cachedWork !== undefined &&
      cachedWork.workDirectory === precheckedWorkDirectory &&
      this.computeWorkStamp(account, version, cachedWork.workDirectory) === cachedWork.stamp;

    let settingsRevision: number | undefined;
    let codexSqliteHome: string | undefined;
    if (warmWorkHit) {
      settingsRevision = cachedWork.settingsRevision;
      codexSqliteHome = cachedWork.codexSqliteHome;
    } else if (working) {
      const prepared = this.inspectAndCacheWork(account, state.accounts, version);
      if (!prepared) return FALLBACK;
      settingsRevision = prepared.settingsRevision;
      codexSqliteHome = prepared.codexSqliteHome;
    } else {
      verify(account);
      const work = this.workspaceLinks.access(account);
      if (account.provider === 'codex' && work.directory !== account.directory) {
        codexSqliteHome = work.directory;
      }
    }

    const replyPath = this.computeReplyPath(account, binary, effectiveEnv);
    const language = state.settings.language;
    const replyEnv: Record<string, string> = {};
    if (replyPath !== undefined) replyEnv.PATH = replyPath;
    replyEnv.TERM = 'xterm-256color';
    if (!usesDefaultClaudeProfile(account)) {
      replyEnv[account.provider === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME'] = account.directory;
    }
    if (codexSqliteHome !== undefined) replyEnv.CODEX_SQLITE_HOME = codexSqliteHome;
    if (req.provider === 'claude' && req.env.CLAUDE_CODE_PROCESS_WRAPPER) {
      replyEnv.CLAUDE_CODE_PROCESS_WRAPPER = req.env.CLAUDE_CODE_PROCESS_WRAPPER;
    }
    replyEnv.SWAPDESK_LAUNCH_PID = String(req.pid);
    replyEnv.SWAPDESK_LANGUAGE = language;

    const unsetSet = new Set<string>(req.envKeys);
    if (usesDefaultClaudeProfile(account)) unsetSet.add('CLAUDE_CONFIG_DIR');
    for (const key of Object.keys(replyEnv)) unsetSet.delete(key);
    const unsetEnv = [...unsetSet];

    const display = presentation(
      account,
      state.accounts,
      state.settings,
      args,
      interactive,
      this.config.runtime,
      dirname(this.config.entry),
    );

    const stateCurrent = () => {
      const latest = this.config.getState();
      const current = latest.accounts.find(candidate => candidate.id === account.id);
      return !(
        !latest ||
        latest.cliDetachment ||
        !current ||
        current.provider !== account.provider ||
        current.owned !== account.owned ||
        current.directory !== account.directory ||
        current.createdAt !== account.createdAt ||
        current.auth !== 'connected' ||
        !current.subscription ||
        current.identity !== account.identity ||
        current.pendingRedemption
      );
    };

    // Pre-commit gate: verify abort, budget, owner, work stamp, cleanup lock, and state
    // BEFORE mutating leases, UsageLedger, or external-sessions.
    if (isAborted() || overBudget() || !stateCurrent()) return FALLBACK;
    if (!once && !this.ownerAliveCached()) return FALLBACK;
    if (req.provider === 'codex' && working && codexCleanupActive(this.config.directory)) {
      return FALLBACK;
    }
    if (!warmWorkHit) verify(account);

    const lease = this.routes.admitProcess(req.provider, req.pid, once);
    let handedOff = false, notice = '', queue: (() => Promise<void>) | undefined;
    try {
      // Final TOCTOU gate. Once a start is recorded the reply must hand off, or launcher.cjs records it again.
      if (
        isAborted() ||
        overBudget() ||
        (!once && !this.ownerAliveCached()) ||
        (req.provider === 'codex' && working && codexCleanupActive(this.config.directory)) ||
        !stateCurrent()
      ) {
        return FALLBACK;
      }

      if (settingsRevision !== undefined) {
        try {
          const destination = claude?.forkSession ? null : (claude?.newSessionId ?? null);
          queue = this.recordTerminalStart(account, destination, launchCwd, settingsRevision, lease.owner);
        } catch (error) {
          notice += launchRecordNotice('history', error, language);
        }
      }

      if (interactive && this.devicesEnabledCached()) {
        try {
          recordExternalLaunch(this.config.directory, account, args, req.cwd, req.pid);
        } catch (error) {
          notice += launchRecordNotice('work', error, language);
        }
      }

      handedOff = true;
      if (queue) this.queueStart(account, answered, queue);
      return {
        executable: binary,
        args: display.args,
        env: replyEnv,
        unsetEnv,
        banner: display.banner,
        notice,
      };
    } finally {
      if (!handedOff) {
        try {
          lease.release();
        } catch {}
      }
    }
  }
}
