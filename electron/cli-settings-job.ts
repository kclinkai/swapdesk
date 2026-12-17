import { dirname, join } from 'node:path';
import { MessageChannel, Worker, type MessagePort } from 'node:worker_threads';
import { cliSettingsViewSchema, type CliSettingsView } from '../shared/cli-settings';
import type { Account, Command, OperationErrorData, Provider } from '../shared/types';
import { OperationError, operationError } from './operation-error';
import type { CliSettings, SettingsProfile } from './cli-settings';
import type { WorkspaceLinks } from './workspace-links';
import { safeError } from './runtime';
import type { DirectoryIdentity } from './file-publication';
import { nativeDirectory } from './native-volume';

type Refresh = { active: Partial<Record<Provider, string>>; cli: Record<Provider, { version?: string }> };
export type SettingsCommand = Extract<Command, { type: 'cliSettings.get' | 'cliSettings.update' | 'cliSettings.account' }>;
type Job = {
  home: string;
  directory: DirectoryIdentity;
  entry: string;
  profiles: (SettingsProfile & Pick<Account, 'slug'> & { confirmedBinding?: string })[];
  version?: string;
  command: SettingsCommand;
  refresh?: Refresh;
};
export type SettingsWork = Job & { reply: MessagePort; ready: Int32Array };
export type SettingsPermission = { error: OperationErrorData } | { root?: DirectoryIdentity };
type Result = { kind: 'result'; view: CliSettingsView } | { kind: 'failed'; error: OperationErrorData };
type Request = Result | { kind: 'verify'; id?: string; full?: boolean; confirmed?: DirectoryIdentity };

export function unconfirmedSettings(command: SettingsCommand) {
  return command.type === 'cliSettings.get' ? '설정을 불러오지 못했습니다. 최신 적용 상태를 확인하세요.'
    : '설정 저장 결과를 확인하지 못했습니다. 최신 적용 상태를 확인하세요.';
}

export function inspectCliSettings<A extends SettingsProfile>(settings: CliSettings, profiles: A[], verify: (profile: A) => DirectoryIdentity, refresh?: Refresh, beforeChange?: () => void) {
  const status = refresh && settings.refreshShared(profiles, refresh.active, verify, refresh.cli, beforeChange);
  const view = settings.inspect(profiles, verify, false, status?.checked, beforeChange);
  for (const account of view.accounts) if (account.shared && status?.failures.has(account.provider)) {
    account.applied = false; account.error = safeError(status.failures.get(account.provider));
  }
  return view;
}

export function workspaceStatus<A extends SettingsProfile>(workspace: WorkspaceLinks, view: CliSettingsView, profiles: A[], verify: (profile: A) => DirectoryIdentity) {
  const accounts = new Map(profiles.map(a => [a.id, a])), access = workspace.currentAccessBatch(verify);
  let local: Set<string> | undefined;
  try { local = workspace.settings.localPermissions(); }
  catch { for (const item of view.accounts) item.workspaceError ??= '공통 설정 기록을 읽을 수 없습니다. 파일을 보존한 뒤 상태 폴더에서 확인하세요.'; }
  for (const item of view.accounts) {
    if (local?.has(item.id)) item.permissionsLocal = true;
    try { const account = accounts.get(item.id)!; item.workspaceShared = access(account).directory !== account.directory; }
    catch (error) { item.workspaceShared = false; item.workspaceError = safeError(error); }
  }
  return view;
}

export function runCliSettings(
  job: Job,
  verify: (id?: string, full?: boolean, confirmed?: DirectoryIdentity) => DirectoryIdentity | undefined,
  options: { signal?: AbortSignal; timeoutMs?: number; graceMs?: number } = {},
) {
  const { signal, timeoutMs, graceMs = 1500 } = options;
  if (signal?.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new OperationError('storage', unconfirmedSettings(job.command)));
  }
  const ready = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const { port1, port2 } = new MessageChannel();
  const workerData: SettingsWork = { ...job, reply: port2, ready };
  const worker = new Worker(join(dirname(nativeDirectory), 'cli-settings-worker.cjs'), { workerData, transferList: [port2], execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 128 } });
  return new Promise<CliSettingsView>((resolve, reject) => {
    let result: Result | undefined, failed = false, cancelError: Error | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined, forceTimer: NodeJS.Timeout | undefined;
    const cancel = (error: Error) => {
      if (cancelError) return;
      cancelError = error;
      failed = true;
      try {
        port1.postMessage({ error: operationError(error) } satisfies SettingsPermission);
        Atomics.store(ready, 0, 1);
        Atomics.notify(ready, 0);
      } catch { /* Port may already be closed. */ }
      forceTimer = setTimeout(() => { forceTimer = undefined; void worker.terminate().catch(() => {}); }, graceMs);
      forceTimer.unref();
    };
    const onAbort = () => cancel(signal!.reason instanceof Error ? signal!.reason : new OperationError('storage', unconfirmedSettings(job.command)));
    signal?.addEventListener('abort', onAbort, { once: true });
    if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timeoutTimer = setTimeout(() => cancel(new OperationError('storage', unconfirmedSettings(job.command))), timeoutMs);
      timeoutTimer.unref();
    }
    worker.on('message', (request: Request) => {
      if (request.kind !== 'verify') {
        if (result) failed = true;
        result = request;
        return;
      }
      let permission: SettingsPermission;
      if (cancelError) permission = { error: operationError(cancelError) };
      else {
        try { permission = { root: verify(request.id, request.full, request.confirmed) }; }
        catch (error) { permission = { error: operationError(error) }; }
      }
      // Only the worker waits. The controller checks the live registration on
      // each request and never keeps a filesystem index across event loop turns.
      try {
        port1.postMessage(permission);
        Atomics.store(ready, 0, 1);
        Atomics.notify(ready, 0);
      } catch { /* Worker or port already closed. */ }
    });
    worker.on('error', () => { failed = true; });
    worker.on('messageerror', () => { failed = true; });
    worker.once('exit', code => {
      signal?.removeEventListener('abort', onAbort);
      if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = undefined; }
      if (forceTimer) { clearTimeout(forceTimer); forceTimer = undefined; }
      port1.close();
      if (cancelError) return reject(cancelError);
      if (!failed && code === 0 && result?.kind === 'result') {
        const parsed = cliSettingsViewSchema.safeParse(result.view);
        if (parsed.success) return resolve(parsed.data);
      }
      if (!failed && code === 0 && result?.kind === 'failed') {
        const { code, message, retryable } = result.error;
        return reject(new OperationError(code, message, retryable));
      }
      reject(new OperationError('storage', unconfirmedSettings(job.command)));
    });
  });
}
