import packageInfo from '../package.json' with { type: 'json' };
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { Account, Settings, Usage } from '../shared/types';
import * as z from 'zod';
import { accountEnv, cliCandidates, findCli, isManagedLauncher, run, ChildScope, CliRunError, usesDefaultClaudeProfile } from './runtime';
import { keychainMetadataStamp } from './native-volume';
import { CodexRpc, CodexTransportError, CodexRequestError } from './rpc';
import { identityCompatible, normalizeClaudeUsage, normalizeCodexUsage, sameResetEmail } from './domain';
import { rateLimitedUsage, usageCooldown, type UsageRateLimitedError } from './usage-rate-limit';
import { initializeClaudeAuth, readClaudeCredential, ClaudeCredentialReadError } from './claude-auth';
import { missingResetOwner, pendingResetFolderMismatch, unconfirmedResetMessage } from '../shared/reset-credits';
import { OperationError } from '../shared/operation-error';
import type { ProfileGuard } from './profile-roots';
import type { CliCapability } from './cli-capabilities';

declare const __SWAPDESK_VERSION__: string | undefined;
const APP_VERSION = typeof __SWAPDESK_VERSION__ === 'string' ? __SWAPDESK_VERSION__ : packageInfo.version;
const CREDENTIAL_STAMP_MAX_BYTES = 256 * 1024;
const EXECUTION_IDENTITY_CACHE_TTL_MS = 30_000;
const EXECUTION_IDENTITY_CACHE_MAX_ENTRIES = 64;

export type ProviderCallOptions = {
  binary?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
};
export type ExecutionIdentityOptions = ProviderCallOptions & { bypassCache?: boolean };

type CachedExecutionIdentity = {
  accountId: string;
  provider: Account['provider'];
  directory: string;
  binaryStamp: string;
  stamp: string;
  verifiedAt: number;
  identity: ProviderIdentity;
  accountIdClaim?: string | null;
};

function stampCredentialFile(
  filePath: string,
  options: { maxBytes?: number; allowStatOnlyOverLimit?: boolean; rejectCodexKeyring?: boolean } = {},
): { present: boolean; stamp: string } | null {
  const maxBytes = options.maxBytes ?? CREDENTIAL_STAMP_MAX_BYTES;
  const before = lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
  if (!before) return { present: false, stamp: 'missing' };
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n) return null;
  if (before.size > BigInt(maxBytes)) {
    if (!options.allowStatOnlyOverLimit || options.rejectCodexKeyring) return null;
    return {
      present: true,
      stamp: `stat:${before.dev}:${before.ino}:${before.size}:${before.mtimeNs}:${before.ctimeNs}`,
    };
  }
  let fd: number | undefined;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd, { bigint: true });
    if (
      !opened.isFile() ||
      opened.nlink !== 1n ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      opened.size !== before.size ||
      opened.mtimeNs !== before.mtimeNs ||
      opened.size > BigInt(maxBytes)
    ) {
      return null;
    }
    const size = Number(opened.size);
    const bytes = Buffer.allocUnsafe(size);
    for (let offset = 0; offset < size; ) {
      const read = readSync(fd, bytes, offset, size - offset, offset);
      if (read <= 0) return null;
      offset += read;
    }
    const after = fstatSync(fd, { bigint: true });
    if (
      after.dev !== opened.dev ||
      after.ino !== opened.ino ||
      after.size !== opened.size ||
      after.mtimeNs !== opened.mtimeNs
    ) {
      return null;
    }
    if (
      options.rejectCodexKeyring &&
      /^\s*cli_auth_credentials_store\s*=\s*['"]keyring['"]/m.test(bytes.toString('utf8'))
    ) {
      return null;
    }
    const digest = createHash('sha256').update(bytes).digest('hex');
    return {
      present: true,
      stamp: `${opened.dev}:${opened.ino}:${opened.size}:${opened.mtimeNs}:${opened.ctimeNs}:${digest}`,
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

export function claudeKeychainService(account: Pick<Account, 'provider' | 'directory'>): string {
  const suffix = usesDefaultClaudeProfile(account)
    ? ''
    : `-${createHash('sha256').update(resolve(account.directory).normalize('NFC')).digest('hex').slice(0, 8)}`;
  return `Claude Code-credentials${suffix}`;
}

export function accountCredentialStamp(
  account: Pick<Account, 'provider' | 'directory'>,
  readKeychain: (service: string) => string | null = keychainMetadataStamp,
): string | null {
  const dirStat = lstatSync(account.directory, { bigint: true, throwIfNoEntry: false });
  if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) return null;
  const fixtureResponseFile = account.provider === 'claude' ? '.fixture-identity-response.json' : '.fixture-account-response.json';
  for (const controlFile of ['.fixture-identity-sequence.json', '.fixture-identity-wait', fixtureResponseFile]) {
    if (lstatSync(join(account.directory, controlFile), { throwIfNoEntry: false })) return null;
  }
  const fixtureAuth = stampCredentialFile(join(account.directory, '.fixture-auth.json'));
  if (!fixtureAuth) return null;
  if (account.provider === 'claude') {
    const creds = stampCredentialFile(join(account.directory, '.credentials.json'));
    const configDir = usesDefaultClaudeProfile(account) ? dirname(resolve(account.directory)) : account.directory;
    const config = stampCredentialFile(join(configDir, '.claude.json'), { allowStatOnlyOverLimit: true });
    if (!creds || !config) return null;
    const keychain = process.platform === 'darwin' ? readKeychain(claudeKeychainService(account)) : 'missing';
    if (keychain === null) return null;
    const keychainPresent = keychain !== 'missing';
    if (!creds.present && !fixtureAuth.present && !keychainPresent) return null;
    return `claude|${dirStat.dev}:${dirStat.ino}|${creds.stamp}|${keychain}|${config.stamp}|${fixtureAuth.stamp}`;
  }
  const auth = stampCredentialFile(join(account.directory, 'auth.json'));
  const configToml = stampCredentialFile(join(account.directory, 'config.toml'), {
    allowStatOnlyOverLimit: true,
    rejectCodexKeyring: true,
  });
  if (!auth || !configToml) return null;
  if (!auth.present && !fixtureAuth.present) return null;
  return `codex|${dirStat.dev}:${dirStat.ino}|${auth.stamp}|${configToml.stamp}|${fixtureAuth.stamp}`;
}

const identityText = z.string().nullable().optional();
const CLAUDE_USAGE_BYTES = 2 * 1024 * 1024;
const claudeIdentity = z.object({ loggedIn: z.boolean(), authMethod: identityText, email: identityText, accountUuid: identityText, subscriptionType: identityText, configDirectory: identityText }).passthrough();
const codexIdentity = z.object({
  account: z.object({ type: z.string(), email: identityText, accountId: identityText, chatgptAccountId: identityText, planType: identityText }).passthrough().nullable().optional(),
  requiresOpenaiAuth: z.boolean().optional(), workspaceRouting: z.object({ chatgptAccountId: z.string() }).passthrough().nullable().optional(),
}).passthrough().refine(value => Object.hasOwn(value, 'account'));
function readCodexIdentity(raw: unknown) {
  const parsed = codexIdentity.safeParse(raw);
  if (!parsed.success) throw new Error('Codex 로그인 응답 형식을 확인하지 못했습니다. 기존 계정 정보를 보존했습니다. 다시 조회하세요.');
  const account = parsed.data.account;
  if (!account) return { identity: { connected: false, subscription: false, email: null, identity: null, plan: null }, accountId: null };
  const subscription = ['chatgpt', 'chatgptAuthTokens'].includes(account.type);
  const identity = account.accountId ?? account.chatgptAccountId ?? account.email ?? null;
  const accountId = parsed.data.workspaceRouting?.chatgptAccountId ?? account.accountId ?? account.chatgptAccountId ?? null;
  if (subscription && (!identity?.trim() || accountId != null && !accountId.trim()))
    throw new OperationError('auth', '로그인 신원을 확인하지 못했습니다. 계정 정보를 다시 조회한 뒤 실행하세요.');
  return { identity: { connected: true, subscription, email: account.email ?? null, identity, plan: account.planType ?? account.type }, accountId };
}
export type ProviderIdentity = { connected: boolean; subscription: boolean; email: string | null; identity: string | null; plan: string | null };
export type ProviderAccountRead = { identity: ProviderIdentity; usage?: Usage; usageError?: unknown };

export function loginMismatch(account: Account, current?: ProviderIdentity) {
  const missing = missingResetOwner(account);
  if (missing) return new OperationError('auth', missing);
  if (account.pendingRedemption && current?.email && current.identity === current.email &&
      account.email?.trim().toLowerCase() === current.email.trim().toLowerCase() && !identityCompatible(account, current))
    return new OperationError('auth', '로그인 응답에 기존 계정 ID가 없습니다. 이메일만으로는 확인할 수 없습니다. 기존 ID를 제공하는 CLI에서 원래 계정과 작업 공간으로 로그인한 뒤 ‘계정만 조회’를 누르세요.');
  return new OperationError('auth', account.pendingRedemption
    ? '로그인 계정이나 작업 공간이 이전 리셋 요청과 일치하지 않아 기존 연결을 유지했습니다. 원래 계정과 작업 공간으로 다시 로그인한 뒤 같은 요청 번호로 확인하세요.'
    : '등록한 계정과 현재 로그인 계정이 다릅니다. 원래 계정으로 다시 로그인하거나 새 계정으로 등록하세요.');
}
export class CodexUsageConflict extends OperationError {}
function assertResetBinding(account: Account, current: ProviderIdentity, workspace: string | null, reconnect = false) {
  if ((!account.identity?.trim() || (account.pendingRedemption && account.identity !== current.identity)) &&
      !sameResetEmail(account.email, current.email))
    throw reconnect ? new OperationError('auth', pendingResetFolderMismatch) : loginMismatch(account);
  if (account.usage.codexAccess?.accountId != null || workspace === null) return;
  // A legacy stable ID can itself be the workspace. Email alone cannot prove a newly supplied ID.
  if (workspace === account.identity && workspace.toLowerCase() !== account.email?.trim().toLowerCase()) return;
  if (!account.pendingRedemption) throw loginMismatch(account);
  throw new OperationError('auth', '이전 요청에 작업 공간 ID가 없어 새 ID와 대조할 수 없습니다. 요청 당시의 로그인 폴더와 CLI 설정을 확인한 뒤 ‘계정만 조회’를 누르세요.');
}
function assertExpectedIdentity(account: Account, current: ProviderIdentity, accountId?: string | null) {
  const missing = missingResetOwner(account);
  if (missing) throw new OperationError('auth', missing);
  if (!current.connected) throw new OperationError('auth', '로그인이 필요합니다. 계정에서 다시 로그인한 뒤 실행하세요.');
  if (!account.identity?.trim() || !current.identity?.trim()) throw new OperationError('auth', '로그인 신원을 확인하지 못했습니다. 계정 정보를 다시 조회한 뒤 실행하세요.');
  if (!current.subscription) throw new OperationError('auth', '구독 계정으로 로그인해야 작업을 실행할 수 있습니다.');
  if (account.pendingRedemption && accountId !== undefined) assertResetBinding(account, current, accountId);
  const expectedAccountId = account.provider === 'codex' ? account.usage.codexAccess?.accountId : null;
  if (!identityCompatible(account, current) || (expectedAccountId != null && accountId !== undefined && expectedAccountId !== accountId)) throw loginMismatch(account, current);
}
function expectedAccount(account: Account): Account {
  return { ...account, usage: { ...account.usage, ...(account.usage.codexAccess ? { codexAccess: { ...account.usage.codexAccess } } : {}) } };
}

export type ClaudeUsageFetch = (url: string, options: { headers: Record<string, string>; signal: AbortSignal; redirect: 'error' }) => Promise<{ status: number; ok: boolean; headers: Pick<Headers, 'get'>; body: { cancel(): Promise<unknown>; getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<unknown>; releaseLock(): void } } | null }>;
let defaultUsageFetch: ClaudeUsageFetch | undefined;
const lazyUsageFetch: ClaudeUsageFetch = async (url, options) => {
  defaultUsageFetch ??= (await import('undici')).fetch;
  return defaultUsageFetch(url, options);
};
export type ProviderOptions = { scope?: ChildScope; claudeAuthRenewal?: 'enabled' | 'disabled'; claudeCredentialReader?: typeof readClaudeCredential; usageFetch?: ClaudeUsageFetch; capabilityGuard?: (account: Account, capability?: CliCapability) => Promise<string | void>; binaryResolver?: (account: Account, capability: CliCapability) => string; binaryGuard?: (account: Account, binary: string, capability?: CliCapability) => void; keychainStamp?: (service: string) => string | null };
export class ProviderReadUnavailableError extends OperationError {
  constructor(message: string, retryable = false, cause?: unknown, code: OperationError['code'] = 'failed') { super(code, message, retryable); this.cause = cause; }
}
export class ClaudeIdentityUnavailableError extends ProviderReadUnavailableError {}
export class ProviderSendNotStartedError extends ProviderReadUnavailableError {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : '자동 개시 전송 준비를 완료하지 못했습니다.', cause instanceof ProviderReadUnavailableError && cause.retryable, cause, cause instanceof OperationError ? cause.code : 'failed');
  }
}
export const CLAUDE_USAGE_DISABLED = '설정에서 Claude 사용량 연결을 켜거나 공식 Usage 화면에서 확인하세요.';
export class ClaudeUsageCredentialError extends Error {
  constructor(message: string, cause?: unknown) { super(message, { cause }); }
}
function providerReadError(error: unknown, context?: 'pending-reconnect') {
  if (error instanceof CodexRequestError && error.code === 429) return new ProviderReadUnavailableError(context === 'pending-reconnect'
    ? 'Codex 조회 제한(429)으로 폴더 연결을 보류했습니다. 리셋 요청 번호는 유지됩니다. 잠시 후 ‘연결 폴더 검사’를 다시 누르세요.'
    : 'Codex 조회 제한(429)에 도달했습니다. 잠시 후 다시 조회하세요.', true, error);
  if (error instanceof CodexTransportError || (error instanceof CodexRequestError && error.code >= 500 && error.code < 600))
    return new ProviderReadUnavailableError(context === 'pending-reconnect'
      ? 'Codex 로그인이나 사용량을 확인하지 못해 폴더 연결을 보류했습니다. 리셋 요청 번호는 유지됩니다. 잠시 후 ‘연결 폴더 검사’를 다시 누르세요.'
      : '제공자 로그인 상태나 사용량 조회를 완료하지 못했습니다. 잠시 후 다시 조회하세요.', true, error);
  return error;
}

export class Providers {
  private unverifiedLimits = new WeakMap<Account, UsageRateLimitedError>();
  private usageRequests = new Map<string, Promise<Usage>>();
  private executionIdentityCache = new Map<string, CachedExecutionIdentity>();
  readonly scope: ChildScope;
  readonly usageFetch: ClaudeUsageFetch;
  private readonly authRenewal: boolean;
  private readonly claudeCredentialReader: typeof readClaudeCredential;
  private readonly capabilityGuard?: ProviderOptions['capabilityGuard'];
  private readonly binaryResolver?: ProviderOptions['binaryResolver'];
  private readonly binaryGuard?: ProviderOptions['binaryGuard'];
  private readonly keychainStamp: (service: string) => string | null;
  constructor(readonly home: string, readonly settings: () => Settings, readonly verify: ProfileGuard, options: ProviderOptions = {}) { this.scope = options.scope ?? new ChildScope(); this.usageFetch = options.usageFetch ?? lazyUsageFetch; this.authRenewal = options.claudeAuthRenewal !== 'disabled'; this.claudeCredentialReader = options.claudeCredentialReader ?? readClaudeCredential; this.capabilityGuard = options.capabilityGuard; this.binaryResolver = options.binaryResolver; this.binaryGuard = options.binaryGuard; this.keychainStamp = options.keychainStamp ?? keychainMetadataStamp; }
  private resolveRequestBinary(account: Account, options?: ProviderCallOptions): string | undefined {
    if (!options?.binary) return undefined;
    this.scope.assertOpen(); this.verify(account);
    const candidate = options.binary;
    const settings = { ...this.settings(), [`${account.provider}Path`]: candidate };
    const binary = isAbsolute(candidate) && !isManagedLauncher(candidate, this.home)
      ? cliCandidates(account.provider, this.home, settings, undefined, { includeCmux: true, env: options.env }).next().value
      : undefined;
    if (!binary) throw new OperationError('cli-unavailable', `정상 동작하는 ${account.provider === 'claude' ? 'Claude Code' : 'Codex'} CLI를 찾지 못했습니다. 설정에서 터미널에서 사용하는 원본 실행 경로를 지정하세요.`);
    return binary;
  }
  binary(account: Account, capability: CliCapability = 'full', checkedBinary?: string) {
    this.scope.assertOpen(); this.verify(account);
    const selected = checkedBinary ?? this.binaryResolver?.(account, capability);
    const settings = selected === undefined ? this.settings() : { ...this.settings(), [`${account.provider}Path`]: selected };
    const binary = selected === undefined ? findCli(account.provider, this.home, settings)
      : selected && cliCandidates(account.provider, this.home, settings).next().value;
    if (!binary) throw new OperationError('cli-unavailable', `정상 동작하는 ${account.provider === 'claude' ? 'Claude Code' : 'Codex'} CLI를 찾지 못했습니다. 설정에서 터미널에서 사용하는 원본 실행 경로를 지정하세요.`);
    this.binaryGuard?.(account, binary, capability); return binary;
  }
  async codex<T>(account: Account, task: (rpc: CodexRpc) => Promise<T>, options?: ProviderCallOptions & { onBinary?: (binary: string) => void }): Promise<T> {
    options?.signal?.throwIfAborted();
    let binary = this.resolveRequestBinary(account, options);
    if (!binary) {
      const checked = await this.capabilityGuard?.(account, 'codex-rpc');
      options?.signal?.throwIfAborted();
      binary = this.binary(account, 'codex-rpc', checked || undefined);
    }
    options?.onBinary?.(binary);
    const rpc = new CodexRpc(binary, accountEnv(account, binary, this.home, options?.env), account.directory, this.scope);
    const onAbort = () => { void rpc.close(); };
    options?.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      if (options?.signal?.aborted) { await rpc.close(); options.signal.throwIfAborted(); }
      this.verify(account); await rpc.initialize(); this.scope.assertOpen(); options?.signal?.throwIfAborted(); this.verify(account);
      const result = await task(rpc);
      this.scope.assertOpen(); options?.signal?.throwIfAborted(); this.verify(account);
      return result;
    } finally {
      options?.signal?.removeEventListener('abort', onAbort);
      await rpc.close();
    }
  }
  async identity(account: Account, options?: ProviderCallOptions & { onBinary?: (binary: string) => void }): Promise<ProviderIdentity> {
    const preStamp = account.pendingRedemption ? null : this.credentialStamp(account);
    if (account.provider === 'codex') {
      let resolvedBinary: string | undefined;
      const callOptions = options
        ? { ...options, onBinary: (bin: string) => { resolvedBinary = bin; options.onBinary?.(bin); } }
        : { onBinary: (bin: string) => { resolvedBinary = bin; } };
      try {
        const current = await this.codex(account, async rpc => {
          return readCodexIdentity(await rpc.call('account/read', { refreshToken: false }));
        }, callOptions);
        if (resolvedBinary) {
          this.recordExecutionIdentity(account, preStamp, this.binaryPathStamp(resolvedBinary), current.identity, current.accountId);
        }
        return current.identity;
      } catch (error) {
        this.executionIdentityCache.delete(account.id);
        throw providerReadError(error);
      }
    }
    options?.signal?.throwIfAborted();
    let binary = this.resolveRequestBinary(account, options);
    if (!binary) {
      const checked = await this.capabilityGuard?.(account, 'claude-identity');
      options?.signal?.throwIfAborted();
      binary = this.binary(account, 'claude-identity', checked || undefined);
    }
    options?.onBinary?.(binary);
    const env = accountEnv(account, binary, this.home, options?.env);
    const read = async () => {
      this.scope.assertOpen(); options?.signal?.throwIfAborted(); this.verify(account);
      const result = await run(binary, ['auth', 'status', '--json'], env, { cwd: account.directory, scope: this.scope, completeStdoutBytes: 2 * 1024 * 1024, signal: options?.signal }).catch(async error => {
        if (error instanceof CliRunError) await error.cleanup;
        this.scope.assertOpen(); this.verify(account);
        options?.signal?.throwIfAborted();
        throw new ClaudeIdentityUnavailableError('Claude 로그인 상태 조회를 완료하지 못했습니다. 기존 연결을 보존했습니다. 다시 조회하세요.', true, error);
      });
      this.scope.assertOpen(); options?.signal?.throwIfAborted(); this.verify(account);
      let raw: unknown; try { raw = JSON.parse(result.stdout); } catch { throw new ClaudeIdentityUnavailableError('Claude 로그인 상태를 읽지 못했습니다. 기존 연결을 보존했습니다. 다시 조회하세요.'); }
      const parsed = claudeIdentity.safeParse(raw);
      if (!parsed.success) throw new ClaudeIdentityUnavailableError('Claude 로그인 응답 형식을 확인하지 못했습니다. 기존 계정 정보를 보존했습니다. 다시 조회하세요.');
      const identity = parsed.data;
      if (identity.configDirectory != null && (!isAbsolute(identity.configDirectory) || resolve(identity.configDirectory).normalize('NFC') !== resolve(account.directory).normalize('NFC'))) throw new ClaudeIdentityUnavailableError('Claude 로그인 응답의 계정 폴더가 일치하지 않습니다. 기존 연결을 보존했습니다.');
      const methods = ['claude.ai', 'oauth_token', 'api_key'];
      if ((identity.loggedIn && (result.code !== 0 || !identity.authMethod || !methods.includes(identity.authMethod))) || (!identity.loggedIn && ((result.code !== 0 && result.code !== 1) || (identity.authMethod != null && identity.authMethod !== 'none')))) throw new ClaudeIdentityUnavailableError('Claude 로그인 응답과 종료 상태가 일치하지 않습니다. 기존 계정 정보를 보존했습니다. 다시 조회하세요.');
      return { connected: identity.loggedIn, subscription: identity.loggedIn && ['claude.ai', 'oauth_token'].includes(identity.authMethod ?? ''), email: identity.email ?? null, identity: identity.accountUuid ?? identity.email ?? null, plan: identity.subscriptionType ?? identity.authMethod ?? null };
    };
    try {
      let identity = await read();
      if (identity.connected) {
        this.recordExecutionIdentity(account, preStamp, this.binaryPathStamp(binary), identity);
        return identity;
      }
      identity = await read();
      if (identity.connected) {
        this.recordExecutionIdentity(account, preStamp, this.binaryPathStamp(binary), identity);
        return identity;
      }
      // Claude also reports loggedIn:false when its Keychain read fails.
      // Confirm absence separately before persisting a signed-out account.
      try { await this.claudeToken(account); }
      catch (error) {
        this.scope.assertOpen(); this.verify(account);
        if (error instanceof ClaudeCredentialReadError && error.kind === 'absent') {
          this.executionIdentityCache.delete(account.id);
          return identity;
        }
        throw new ClaudeIdentityUnavailableError('Claude 인증 저장소를 확인하지 못했습니다. 기존 연결을 보존했습니다. 키체인 접근 상태를 확인한 뒤 다시 조회하세요.', true);
      }
      throw new ClaudeIdentityUnavailableError('Claude 로그인 조회와 저장된 인증 정보가 일치하지 않습니다. 기존 연결을 보존했습니다. 잠시 후 다시 조회하세요.', true);
    } catch (error) {
      this.executionIdentityCache.delete(account.id);
      throw error;
    }
  }
  async readRebindIdentity(account: Account, applying = false): Promise<ProviderIdentity & { workspaceId?: string | null; usage?: Usage }> {
    if (account.provider === 'claude') return this.identity(account);
    const expectedId = account.usage.codexAccess?.accountId;
    return this.codex(account, async rpc => {
      const current = readCodexIdentity(await rpc.call('account/read', { refreshToken: false }));
      if (account.pendingRedemption) {
        if (!current.identity.connected) throw new OperationError('auth', '이 폴더는 로그아웃 상태입니다. 원본 폴더와 요청 번호를 보존하고 리셋 요청 당시의 계정과 작업 공간에 로그인된 폴더인지 확인하세요.');
        if (!current.identity.subscription) throw new OperationError('auth', '이 폴더에서 구독 로그인을 확인하지 못했습니다. 원본 폴더와 요청 번호를 보존하고 리셋 요청 당시의 구독 계정으로 연결된 폴더인지 확인하세요.');
        assertResetBinding(account, current.identity, current.accountId, true);
      }
      if (expectedId != null && current.accountId !== expectedId)
        throw account.pendingRedemption ? new OperationError('auth', pendingResetFolderMismatch) : loginMismatch(account);
      if (applying && account.pendingRedemption) {
        const verified = await this.codexUsage(account, rpc, current);
        if (verified.identity.identity !== current.identity.identity) throw new OperationError('auth', pendingResetFolderMismatch);
        return { ...verified.identity, workspaceId: current.accountId, usage: verified.usage };
      }
      return { ...current.identity, workspaceId: current.accountId };
    }).catch(error => { throw providerReadError(error, account.pendingRedemption ? 'pending-reconnect' : undefined); });
  }
  credentialStamp(account: Pick<Account, 'provider' | 'directory'>): string | null {
    return accountCredentialStamp(account, this.keychainStamp);
  }
  private binaryPathStamp(path: string | undefined): string {
    try {
      if (!path || !isAbsolute(path)) return '';
      const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      return st ? `${path}:${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}` : `missing:${path}`;
    } catch {
      return '';
    }
  }
  private executionBinaryStamp(account: Account, explicitBinary?: string): string {
    try {
      const capability: CliCapability = account.provider === 'codex' ? 'codex-rpc' : 'claude-identity';
      const selected = explicitBinary ?? this.binaryResolver?.(account, capability);
      const path = selected || this.settings()[`${account.provider}Path`];
      return this.binaryPathStamp(path);
    } catch {
      return '';
    }
  }
  private recordExecutionIdentity(
    account: Account,
    preStamp: string | null,
    binaryStamp: string,
    identity: ProviderIdentity,
    accountIdClaim?: string | null,
  ) {
    if (
      preStamp === null ||
      account.pendingRedemption ||
      !identity.connected ||
      !identity.subscription ||
      !identity.identity?.trim()
    ) {
      this.executionIdentityCache.delete(account.id);
      return;
    }
    const postStamp = this.credentialStamp(account);
    if (postStamp !== null && postStamp === preStamp) {
      if (this.executionIdentityCache.size >= EXECUTION_IDENTITY_CACHE_MAX_ENTRIES) {
        this.executionIdentityCache.clear();
      }
      this.executionIdentityCache.set(account.id, {
        accountId: account.id,
        provider: account.provider,
        directory: account.directory,
        binaryStamp,
        stamp: postStamp,
        verifiedAt: Date.now(),
        identity: { ...identity },
        accountIdClaim,
      });
    } else {
      this.executionIdentityCache.delete(account.id);
    }
  }
  async assertExecutionIdentity(
    account: Account,
    expectedOrOptions: Account | ExecutionIdentityOptions = account,
    rpc?: CodexRpc,
    options?: ExecutionIdentityOptions,
  ): Promise<ProviderIdentity> {
    const isOptions = (value: unknown): value is ExecutionIdentityOptions =>
      !!value && typeof value === 'object' && !('id' in value) && !('provider' in value);
    const expectedLogin = isOptions(expectedOrOptions) ? account : expectedOrOptions;
    const opts = isOptions(expectedOrOptions) ? expectedOrOptions : options;
    opts?.signal?.throwIfAborted();
    const expected = expectedAccount(expectedLogin);
    const canCache = !rpc && !expected.pendingRedemption;
    const liveStamp = canCache ? this.credentialStamp(account) : null;
    const binaryStamp = canCache ? this.executionBinaryStamp(account, opts?.binary) : '';

    if (canCache && !opts?.bypassCache && liveStamp !== null) {
      this.scope.assertOpen();
      this.verify(account);
      const cached = this.executionIdentityCache.get(account.id);
      const now = Date.now();
      if (
        cached &&
        cached.provider === account.provider &&
        cached.directory === account.directory &&
        cached.stamp === liveStamp &&
        cached.binaryStamp === binaryStamp &&
        now >= cached.verifiedAt &&
        now - cached.verifiedAt <= EXECUTION_IDENTITY_CACHE_TTL_MS
      ) {
        if (opts?.binary) {
          if (!isAbsolute(opts.binary) || isManagedLauncher(opts.binary, this.home)) {
            throw new OperationError('cli-unavailable', `정상 동작하는 ${account.provider === 'claude' ? 'Claude Code' : 'Codex'} CLI를 찾지 못했습니다. 설정에서 터미널에서 사용하는 원본 실행 경로를 지정하세요.`);
          }
        } else if (this.binaryGuard) {
          const capability: CliCapability = account.provider === 'codex' ? 'codex-rpc' : 'claude-identity';
          const selected = this.binaryResolver?.(account, capability);
          if (selected) this.binaryGuard(account, selected, capability);
        }
        assertExpectedIdentity(expected, cached.identity, cached.accountIdClaim);
        return { ...cached.identity };
      }
    }

    let verifiedIdentity: ProviderIdentity;
    let verifiedAccountId: string | null | undefined;
    let resolvedBinary: string | undefined;
    const hasCallOverrides = !!(opts?.binary || opts?.env || opts?.signal);
    const callOptions: ProviderCallOptions & { onBinary: (bin: string) => void } = {
      ...(opts?.binary ? { binary: opts.binary } : {}),
      ...(opts?.env ? { env: opts.env } : {}),
      ...(opts?.signal ? { signal: opts.signal } : {}),
      onBinary: bin => { resolvedBinary = bin; },
    };
    try {
      if (account.provider === 'codex') {
        const check = async (session: CodexRpc) => {
          const current = readCodexIdentity(await session.call('account/read', { refreshToken: false }));
          assertExpectedIdentity(expected, current.identity, current.accountId);
          return current;
        };
        const current = await (rpc ? check(rpc) : this.codex(account, check, callOptions)).catch(error => {
          throw providerReadError(error);
        });
        verifiedIdentity = current.identity;
        verifiedAccountId = current.accountId;
      } else {
        const current = hasCallOverrides ? await this.identity(account, callOptions) : await this.identity(account);
        assertExpectedIdentity(expected, current);
        verifiedIdentity = current;
      }
    } catch (error) {
      this.executionIdentityCache.delete(account.id);
      throw error;
    }

    if (canCache && liveStamp !== null) {
      const finalBinaryStamp = resolvedBinary ? this.binaryPathStamp(resolvedBinary) : binaryStamp;
      this.recordExecutionIdentity(account, liveStamp, finalBinaryStamp, verifiedIdentity, verifiedAccountId);
    } else {
      this.executionIdentityCache.delete(account.id);
    }
    return verifiedIdentity;
  }
  async readAccount(account: Account): Promise<ProviderAccountRead> {
    if (account.provider !== 'codex') throw new Error('통합 계정 조회는 Codex에서만 지원합니다.');
    const expected = expectedAccount(account);
    const preStamp = expected.pendingRedemption ? null : this.credentialStamp(account);
    let resolvedBinary: string | undefined;
    let verified: { identity: ProviderIdentity; accountId: string | null } | undefined;
    try {
      const result = await this.codex(account, async rpc => {
        const current = readCodexIdentity(await rpc.call('account/read', { refreshToken: false }));
        verified = current;
        if (!current.identity.connected || !current.identity.subscription || !identityCompatible(expected, current.identity)) return { identity: current.identity };
        try {
          const usageResult = await this.codexUsage(expected, rpc, current);
          verified = { identity: usageResult.identity, accountId: usageResult.accountId };
          return { identity: usageResult.identity, usage: usageResult.usage };
        } catch (usageError) {
          verified = undefined;
          return { identity: current.identity, usageError: providerReadError(usageError) };
        }
      }, { onBinary: bin => { resolvedBinary = bin; } });
      if (verified && resolvedBinary) {
        this.recordExecutionIdentity(account, preStamp, this.binaryPathStamp(resolvedBinary), verified.identity, verified.accountId);
      } else {
        this.executionIdentityCache.delete(account.id);
      }
      return result;
    } catch (error) {
      this.executionIdentityCache.delete(account.id);
      throw providerReadError(error);
    }
  }
  private async codexUsage(account: Account, rpc: CodexRpc, initial?: ReturnType<typeof readCodexIdentity>) {
    initial ??= readCodexIdentity(await rpc.call('account/read', { refreshToken: false }));
    const previousId = account.usage.codexAccess?.accountId;
    const mismatch = () => account.pendingRedemption ? loginMismatch(account) : new OperationError('auth', '사용량 응답이 기존 Codex 계정과 일치하지 않습니다. 기존 사용량을 보존했습니다. 다시 로그인 상태를 확인하세요.');
    if (!initial.identity.connected || !initial.identity.subscription || !identityCompatible(account, initial.identity)
      || (previousId != null && initial.accountId !== previousId)) throw mismatch();
    if (account.pendingRedemption) assertResetBinding(account, initial.identity, initial.accountId);
    const raw = await rpc.call('account/rateLimits/read');
    if (account.pendingRedemption && raw && typeof raw === 'object' && 'accountId' in raw && typeof raw.accountId === 'string' && raw.accountId !== initial.accountId)
      throw new CodexUsageConflict('auth', loginMismatch(account).message);
    const usage = normalizeCodexUsage(raw);
    const current = readCodexIdentity(await rpc.call('account/read', { refreshToken: false }));
    if (!current.identity.connected || !current.identity.subscription || !current.identity.identity?.trim()) throw new OperationError('auth', 'Codex 사용량을 읽는 동안 구독 로그인 상태를 확인하지 못했습니다. 다시 로그인 상태를 확인하세요.');
    const usageId = usage.codexAccess?.accountId;
    if (account.pendingRedemption) assertResetBinding(account, current.identity, current.accountId);
    if (usageId != null && current.accountId == null && !account.pendingRedemption)
      throw new OperationError('auth', 'Codex 로그인에서 사용량의 작업 공간을 확인할 수 없습니다. 원래 작업 공간에 로그인한 뒤 다시 조회하세요.');
    if (!identityCompatible(account, current.identity) || !identityCompatible(initial.identity, current.identity)
      || initial.accountId !== current.accountId || (usageId != null && usageId !== current.accountId)) throw mismatch();
    if (usage.codexAccess && usageId == null) usage.codexAccess.accountId = current.accountId;
    return { identity: current.identity, accountId: current.accountId, usage };
  }
  async usage(account: Account): Promise<Usage> {
    const expected = expectedAccount(account);
    if (account.provider === 'codex') return this.codex(account, async rpc => (await this.codexUsage(expected, rpc)).usage).catch(error => { throw providerReadError(error); });
    await this.capabilityGuard?.(account, 'claude-identity');
    this.scope.assertOpen(); this.verify(account);
    const pending = this.usageRequests.get(account.id); if (pending) return pending;
    const request = this.claudeUsage(account, expected);
    this.usageRequests.set(account.id, request);
    try { return await request; } finally { this.usageRequests.delete(account.id); }
  }
  private assertClaudeUsageEnabled() {
    if (!this.settings().claudeUsageEnabled) throw new Error(CLAUDE_USAGE_DISABLED);
  }
  private async claudeUsage(account: Account, expected: Account): Promise<Usage> {
    this.assertClaudeUsageEnabled();
    const previousUsage = structuredClone(expected.usage);
    const readCredential = () => this.claudeToken(account).catch(error => {
      if (error instanceof ClaudeCredentialReadError && error.kind === 'unavailable')
        throw new ProviderReadUnavailableError('Claude 인증 저장소를 확인하지 못했습니다. 기존 연결을 보존했습니다. 키체인 접근 상태를 확인한 뒤 다시 조회하세요.', true);
      throw error;
    });
    let credential = await readCredential();
    this.scope.assertOpen(); this.assertClaudeUsageEnabled();
    const expired = credential.expiresAt !== null && credential.expiresAt <= Date.now(), limitedExpiry = previousUsage.rateLimitTokenExpiresAt;
    const held = this.unverifiedLimits.get(account);
    if (held) {
      if (!expired && held.retryAt > Date.now() && held.tokenExpiresAt === (credential.expiresAt ?? undefined)) throw held;
      this.unverifiedLimits.delete(account);
    }
    if (this.authRenewal && (expired || (typeof limitedExpiry === 'number' && limitedExpiry <= Date.now() && credential.expiresAt !== null && credential.expiresAt > limitedExpiry))) {
      delete previousUsage.retryAt; delete previousUsage.rateLimitCount; delete previousUsage.rateLimitTokenExpiresAt;
    }
    if (expired) {
      if (!this.authRenewal) throw new Error('Claude 인증이 만료되었습니다. 읽기 전용 검사에서는 인증을 갱신하지 않습니다.');
      if (!account.owned || usesDefaultClaudeProfile(account)) throw new ClaudeUsageCredentialError('기본 Claude 인증이 만료되었습니다. 원래 Claude Code에서 로그인을 갱신한 뒤 다시 확인하세요.');
      if (!credential.refreshable) throw new ClaudeUsageCredentialError('Claude 인증이 만료되었고 자동 갱신 정보가 없습니다. 다시 로그인하세요.');
      try {
        await this.renewClaudeToken(account, expected);
        credential = await readCredential();
      } catch (error) { if (error instanceof ProviderReadUnavailableError) throw error; throw new ClaudeUsageCredentialError(error instanceof Error ? error.message : 'Claude 인증을 자동 갱신하지 못했습니다. 다시 로그인하세요.', error); }
      if (credential.expiresAt === null || credential.expiresAt <= Date.now()) throw new ClaudeUsageCredentialError('Claude 인증을 자동 갱신하지 못했습니다. 네트워크 상태를 확인하고 다시 시도하세요. 계속 실패하면 다시 로그인하세요.');
    }
    const cooldown = usageCooldown(previousUsage); if (cooldown) throw cooldown;
    this.scope.assertOpen(); this.verify(account);
    const requestUsage = () => {
      this.assertClaudeUsageEnabled();
      return this.usageFetch('https://api.anthropic.com/api/oauth/usage', { headers: { Authorization: `Bearer ${credential.accessToken}`, 'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': `SwapDesk/${APP_VERSION}` }, signal: AbortSignal.any([AbortSignal.timeout(15000), this.scope.signal]), redirect: 'error' }).catch(error => {
        this.scope.assertOpen();
        throw new ProviderReadUnavailableError('Claude 사용량 조회를 완료하지 못했습니다. 잠시 후 다시 조회하세요.', true, error);
      });
    };
    let response = await requestUsage();
    // A revoked token may still have a future expiresAt. Let the provider CLI
    // renew its own credentials once; never send a model prompt to refresh auth.
    if (response.status === 401 && this.authRenewal && credential.refreshable && account.owned && !usesDefaultClaudeProfile(account)) {
      await response.body?.cancel();
      const previousToken = credential.accessToken;
      try {
        await this.renewClaudeToken(account, expected);
        credential = await readCredential();
      } catch (error) { if (error instanceof ProviderReadUnavailableError) throw error; throw new ClaudeUsageCredentialError('Claude 인증을 자동 갱신하지 못했습니다. 네트워크와 로그인 상태를 확인하세요.', error); }
      if (credential.accessToken === previousToken || (credential.expiresAt !== null && credential.expiresAt <= Date.now())) throw new ClaudeUsageCredentialError('Claude 로그인이 만료되었고 인증 갱신을 확인하지 못했습니다. 다시 로그인하세요.');
      this.scope.assertOpen(); this.verify(account);
      response = await requestUsage();
    }
    this.scope.assertOpen();
    const verifyBinding = async () => {
      this.assertClaudeUsageEnabled();
      const [identityResult, credentialResult] = await Promise.allSettled([this.identity(account), readCredential()]);
      if (identityResult.status === 'rejected') throw identityResult.reason;
      assertExpectedIdentity(expected, identityResult.value);
      this.assertClaudeUsageEnabled();
      if (credentialResult.status === 'rejected') throw credentialResult.reason;
      if (credentialResult.value.accessToken !== credential.accessToken)
        throw new ProviderReadUnavailableError('Claude 사용량을 읽는 동안 인증 정보가 변경되었습니다. 기존 사용량을 보존했습니다. 다시 조회하세요.', true);
      this.scope.assertOpen(); this.verify(account);
    };
    if (response.status === 429) {
      const limit = rateLimitedUsage(previousUsage, response.headers);
      limit.tokenExpiresAt = credential.expiresAt ?? undefined;
      // Respect Retry-After in memory even if the response cannot be attributed to this login.
      limit.verified = false;
      this.unverifiedLimits.set(account, limit);
      await response.body?.cancel();
      await verifyBinding();
      this.unverifiedLimits.delete(account);
      limit.verified = true;
      throw limit;
    }
    if (!response.ok) { await response.body?.cancel(); if (response.status === 401) throw new ClaudeUsageCredentialError('Claude 로그인이 만료되었습니다. 다시 로그인하세요.'); if (response.status >= 500) throw new ProviderReadUnavailableError(`Claude 사용량 조회가 거절되었습니다 (${response.status}). 공식 Usage 화면에서 확인할 수 있습니다.`, true); throw new Error(`Claude 사용량 조회가 거절되었습니다 (${response.status}). 공식 Usage 화면에서 확인할 수 있습니다.`); }
    let raw: unknown;
    let reader: ReturnType<NonNullable<Awaited<ReturnType<ClaudeUsageFetch>>['body']>['getReader']> | undefined;
    try {
      if (!response.body) throw new Error('Empty usage body');
      reader = response.body.getReader();
      const chunks: Uint8Array[] = []; let size = 0;
      for (;;) {
        this.scope.assertOpen();
        const chunk = await reader.read().catch(() => {
          throw new ProviderReadUnavailableError('Claude 사용량 조회를 완료하지 못했습니다. 잠시 후 다시 조회하세요.', true);
        });
        if (chunk.done) break;
        if (!chunk.value) throw new Error('Invalid usage body');
        size += chunk.value.byteLength;
        if (size > CLAUDE_USAGE_BYTES) throw new Error('Oversized usage body');
        chunks.push(chunk.value);
      }
      raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
    }
    catch (error) {
      await reader?.cancel().catch(() => {});
      this.scope.assertOpen(); this.verify(account);
      if (error instanceof ProviderReadUnavailableError) throw error;
      throw new ProviderReadUnavailableError('Claude 사용량 응답을 읽지 못했습니다. 공식 Usage 화면을 확인하거나 다시 조회하세요.');
    } finally { reader?.releaseLock(); }
    const usage = normalizeClaudeUsage(raw);
    await verifyBinding();
    return usage;
  }
  private async renewClaudeToken(account: Account, expected: Account) {
    this.assertClaudeUsageEnabled();
    const checked = await this.capabilityGuard?.(account, 'claude-renewal');
    await this.assertExecutionIdentity(account, expected, undefined, { bypassCache: true });
    this.assertClaudeUsageEnabled();
    this.executionIdentityCache.delete(account.id);
    await initializeClaudeAuth(account, this.binary(account, 'claude-renewal', checked || undefined), this.home, this.verify, this.scope);
    this.executionIdentityCache.delete(account.id);
  }
  private async claudeToken(account: Account) {
    return this.claudeCredentialReader(account, this.verify, this.scope);
  }
  async consume(account: Account, idempotencyKey: string, creditId?: string, beforeSend?: (promotedId?: string) => void) {
    const expected = expectedAccount(account);
    return this.codex(account, async rpc => {
      const current = readCodexIdentity(await rpc.call('account/read', { refreshToken: false }));
      assertExpectedIdentity(expected, current.identity, current.accountId);
      // A verified, unchanged login can replay its key without depending on a fresh balance.
      let promotedId: string | undefined;
      if (!expected.pendingRedemption) {
        assertResetBinding(expected, current.identity, current.accountId);
        if (expected.identity !== current.identity.identity)
          throw new OperationError('auth', '로그인 ID가 새로 확인되어 리셋 요청을 보내지 않았습니다. 계정을 다시 조회하고 리셋권을 확인하세요.');
      } else if (expected.pendingRedemption.verifyWorkspace || expected.auth === 'error' || expected.identity !== current.identity.identity) {
        const { identity } = await this.codexUsage(expected, rpc, current);
        if (identity.identity !== expected.identity) {
          if (!beforeSend || !identity.identity) throw loginMismatch(expected);
          // An email-only readback can change the spelling of the domain without supplying a login ID.
          const sameEmail = identity.identity === identity.email && sameResetEmail(expected.identity, identity.email)
            && sameResetEmail(expected.email, identity.email);
          if (!sameEmail) promotedId = identity.identity;
        }
      }
      this.scope.assertOpen(); this.verify(account);
      beforeSend?.(promotedId);
      const unconfirmed = () => new OperationError('uncertain', unconfirmedResetMessage);
      let raw: unknown;
      try { raw = await rpc.call('account/rateLimitResetCredit/consume', { idempotencyKey, ...(creditId ? { creditId } : {}) }); }
      catch (error) {
        if (!(error instanceof CodexTransportError)) throw error;
        const failure = unconfirmed();
        failure.cause = error;
        throw failure;
      }
      const parsed = z.object({ outcome: z.enum(['reset', 'alreadyRedeemed', 'noCredit', 'nothingToReset']) }).passthrough().safeParse(raw);
      if (!parsed.success) throw unconfirmed();
      return parsed.data;
    });
  }
  private async codexHasModel(rpc: CodexRpc, model: string): Promise<boolean> {
    const entry = z.object({ id: z.string().optional(), model: z.string().optional() }).refine(value => !!(value.id || value.model));
    const page = z.object({ data: z.array(entry), nextCursor: z.string().nullish() });
    const visited = new Set<string>();
    let cursor: string | null | undefined;
    do {
      const result = page.safeParse(await rpc.call('model/list', { limit: 100, ...(cursor != null ? { cursor } : {}) }));
      if (!result.success) throw new Error('Codex 모델 목록 응답 형식을 확인하지 못했습니다. 다시 조회하세요.');
      if (result.data.data.some(entry => entry.id === model || entry.model === model)) return true;
      cursor = result.data.nextCursor;
      if (cursor != null) {
        if (visited.has(cursor)) throw new Error('Codex 모델 목록에 같은 페이지가 반복되었습니다. 다시 조회하세요.');
        visited.add(cursor);
      }
    } while (cursor != null);
    return false;
  }
  async hasCodexModel(account: Account, model: string): Promise<boolean> {
    return this.codex(account, rpc => this.codexHasModel(rpc, model));
  }
  async kickoff(account: Account, beforeSend?: () => void) {
    const expected = expectedAccount(account), model = account.schedule.model;
    let binary: string, env: NodeJS.ProcessEnv;
    const cwd = join(this.home, '.swapdesk', 'kickoff', account.id);
    try {
      const checked = await this.capabilityGuard?.(account);
      binary = this.binary(account, 'full', checked || undefined); env = accountEnv(account, binary, this.home);
      mkdirSync(cwd, { recursive: true, mode: 0o700 });
      if (account.provider === 'codex') {
        if (this.hasCodexModel === Providers.prototype.hasCodexModel) {
          await this.codex(account, async rpc => {
            if (!await this.codexHasModel(rpc, model))
              throw new Error('선택한 자동 개시 모델을 이 계정에서 사용할 수 없습니다. 모델을 변경해 주세요.');
            this.scope.assertOpen(); this.verify(account);
            await this.assertExecutionIdentity(account, expected, rpc);
          });
        } else {
          if (!await this.hasCodexModel(account, model))
            throw new Error('선택한 자동 개시 모델을 이 계정에서 사용할 수 없습니다. 모델을 변경해 주세요.');
          await this.assertExecutionIdentity(account, expected);
        }
      } else {
        await this.assertExecutionIdentity(account, expected);
      }
      this.verify(account);
      if (account.provider === 'claude') this.assertClaudeUsageEnabled();
      beforeSend?.();
    } catch (error) { throw new ProviderSendNotStartedError(providerReadError(error)); }
    if (account.provider === 'codex') {
      const disabled = ['shell_tool', 'unified_exec', 'apps', 'browser_use', 'browser_use_external', 'computer_use', 'in_app_browser', 'image_generation', 'plugins', 'hooks', 'multi_agent', 'skill_search', 'sleep_tool', 'view_image', 'code_mode_host'];
      const result = await run(binary, ['exec', '--ephemeral', '--json', '--skip-git-repo-check', '--ignore-user-config', ...disabled.flatMap(flag => ['--disable', flag]), '--model', model, '--sandbox', 'read-only', '-c', 'model_reasoning_effort="low"', '-c', 'web_search="disabled"', 'Do not use any tools. Reply with exactly OK.'], env, { cwd, timeout: 90000, scope: this.scope });
      if (result.code !== 0 || !result.stdout.split('\n').some(line => { try { return JSON.parse(line).type === 'turn.completed'; } catch { return false; } })) throw new Error('자동 개시 응답을 확인하지 못했습니다. 사용량을 확인한 뒤 다시 시도하세요.');
    } else {
      const result = await run(binary, ['-p', '--model', model, '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--no-session-persistence', '--output-format', 'json', '--settings', '{"disableAllHooks":true}', 'Reply with exactly OK.'], env, { cwd, timeout: 90000, scope: this.scope });
      let output: any; try { output = JSON.parse(result.stdout); } catch { throw new Error('Claude 자동 개시 결과를 확인하지 못했습니다.'); }
      if (result.code !== 0 || output.is_error || output.subtype !== 'success') throw new Error('Claude 자동 개시가 완료되지 않았습니다. 로그인과 사용량을 확인하세요.');
    }
  }
}
