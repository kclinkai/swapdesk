import { lstatSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { stringify, type TomlTable } from 'smol-toml';
import { StateFileWriter } from './state-file';
import { editCodex, parseCodex, portableCodex, settingsTable as object } from './codex-config';
import type { Account, Provider, PermissionPreview } from '../shared/types';
import { directoryIdentity, verifyDirectory, readFileSnapshot, readProfileConfiguration, unchangedSnapshot, prepareFilePublication, type DirectoryIdentity } from './file-publication';

const codexPermissionKeys = ['approval_policy', 'approvals_reviewer', 'sandbox_mode', 'sandbox_workspace_write', 'default_permissions', 'permissions'];
const codexKeys = ['model', 'model_reasoning_effort', 'model_reasoning_summary', 'model_verbosity', 'personality', ...codexPermissionKeys, 'tui'];
const codexAgentKeys = ['max_threads', 'max_concurrent_threads_per_session', 'max_depth', 'job_max_runtime_seconds', 'enabled', 'default_subagent_model', 'default_subagent_reasoning_effort', 'interrupt_message'];
const codexMultiAgentV2Keys = ['enabled', 'max_concurrent_threads_per_session'];
const claudeKeys = ['model', 'effortLevel', 'permissions', 'sandbox', 'statusLine', 'outputStyle', 'language', 'alwaysThinkingEnabled', 'spinnerTipsEnabled', 'respectGitignore', 'showTurnDuration', 'cleanupPeriodDays', 'theme', 'promptCacheTtl', 'subagentPromptCacheTtl'];
export const permissionKeys = { codex: codexPermissionKeys, claude: ['permissions', 'sandbox'] };
// Native settings, shared copies and detach readback must accept every published file.
export const PROFILE_SETTINGS_BYTES = 4 * 1024 * 1024;

export const CLI_SETTINGS_LEDGER = 'cli-settings.json';
// Where a ledger keeps what an account leaves when it is taken off the list. Its folder can be added again, the default one
// under a new id. Account ids are UUID version 4, so version 8 of the same id is free.
const defaultFormerId: Record<Provider, string> = { claude: '00000000-0000-4000-8000-000000000003', codex: '00000000-0000-4000-8000-000000000004' };
export const formerId = ({ id, provider, owned }: Pick<Account, 'id' | 'provider' | 'owned'>) => owned ? id.slice(0, 14) + '8' + id.slice(15) : defaultFormerId[provider];
export function readProfileSettings<A extends { directory: string; provider: Provider }>(
  account: A, entry: string | undefined, owner: StateFileWriter, verify?: (account: A) => DirectoryIdentity,
  claim?: () => void, beforeChange?: () => void,
) {
  const filename = account.provider === 'claude' ? 'settings.json' : 'config.toml';
  const directory = account.directory;
  const snapshot = readProfileConfiguration(directory, filename, entry, PROFILE_SETTINGS_BYTES, repair => {
    // A verified empty file is moved aside. Serialize that move with account
    // removal, including when the read came from workspace preparation.
    const guarded = (lock: () => void) => {
      lock();
      owner.assertRoot();
      if (verify) {
        const root = verify(account);
        if (root.requested !== resolve(directory)) throw new Error('계정 등록 정보가 변경되었습니다. 다시 실행하세요.');
        verifyDirectory(root);
      }
      lock(); repair(); lock();
    };
    if (claim) return guarded(claim);
    owner.assertRoot();
    const ledger = join(dirname(owner.file), CLI_SETTINGS_LEDGER);
    const writer = ledger === owner.file ? owner : new StateFileWriter(ledger);
    writer.withFileLockSync(lock => { beforeChange?.(); guarded(lock); });
  });
  return { path: join(directory, filename), snapshot };
}

export const differentSettings = (items: string[], files: string[]) =>
  new Error(`이 계정의 설정(${items.join(', ')})이 공통 설정과 다릅니다. 설정 → 공통 CLI 설정에서 사용할 값을 고르세요. 기존 설정은 ${files.join(', ')}에 그대로 있습니다.`);
export const editedApart = (items: Iterable<string>) => new Error(`여러 계정에서 같은 공통 설정(${[...items].join(', ')})을 다르게 편집했습니다. 설정 → 공통 CLI 설정에서 사용할 값을 고르세요. 기존 설정은 그대로입니다.`);
// The app never starts a record over by itself. The values that one account kept for itself would then reach the others.
export const damagedSettingsRecord = (file: string) => `공통 설정 기록이 손상되었습니다. SwapDesk 창 위쪽 안내에서 원본을 보관하고 다시 만드세요: ${file}`;
/** Reads a settings file without the repair that `readProfileSettings` can make. */
export const profileSettingsSnapshot = ({ provider, directory }: Pick<Account, 'provider' | 'directory'>) =>
  readFileSnapshot(directory, join(directory, provider === 'claude' ? 'settings.json' : 'config.toml'), true, PROFILE_SETTINGS_BYTES);
/** What every account has in common, or nothing if one of them could not be read. `whole` names are only common together. */
export function commonValues<T extends Record<string, unknown>>(accounts: (T | undefined)[], names: string[], whole: string[] = []): Record<string, unknown> {
  const [first] = accounts;
  const same = (name: string) => accounts.every(values => values && isDeepStrictEqual(values[name], first![name]));
  return Object.fromEntries(names.filter(name => first && Object.hasOwn(first, name) && (whole.includes(name) ? whole.every(same) : same(name))).map(name => [name, first![name]]));
}

export function checkSettingsSize<T extends Buffer | string>(contents: T, maximum = PROFILE_SETTINGS_BYTES): T {
  if (Buffer.byteLength(contents) > maximum) throw new Error('설정 파일이 너무 큽니다. 기존 파일을 보존했습니다. 설정을 줄인 뒤 다시 시도하세요.');
  return contents;
}
const selectedKeys = (config: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.filter(key => Object.hasOwn(config, key)).map(key => [key, config[key]]));

export function decodeProfileSettings(bytes: Uint8Array) {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new Error('설정 파일의 UTF-8 문자 형식이 올바르지 않습니다. 원본을 보존했습니다.'); }
}

/** A mistake in the file stops its account until the user corrects it, so the error names the file. A TOML error quotes the line, which can be a credential, so its text is left out. */
export function parseSettingsFile(path: string, bytes: Uint8Array | undefined): Record<string, unknown> {
  if (!bytes) return {};
  let value: unknown;
  try { value = path.endsWith('.toml') ? parseCodex(decodeProfileSettings(bytes)) : JSON.parse(decodeProfileSettings(bytes)); }
  catch { throw unreadable(path); }
  if (!object(value)) throw unreadable(path);
  return value;
}
const unreadable = (path: string) => new Error(`${path} 파일의 형식이 잘못되어 사용할 수 없습니다. 파일을 고친 뒤 다시 시도하세요. 파일은 바꾸지 않았습니다.`);

/** Null means the source folder has no settings to copy. */
export function initialProfileSettings(provider: Provider, source: string, permissionsOnly = false) {
  const filename = provider === 'codex' ? 'config.toml' : 'settings.json';
  const path = join(source, filename);
  let snapshot: ReturnType<typeof readFileSnapshot>;
  try {
    if (!lstatSync(source, { throwIfNoEntry: false })) return null;
    const canonicalSource = realpathSync(source);
    snapshot = readFileSnapshot(canonicalSource, join(canonicalSource, filename), true);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'EACCES') throw cause;
    throw new Error(`설정 파일을 읽을 권한이 없습니다. ${path} 파일과 폴더의 권한을 확인한 뒤 다시 시도하세요.`, { cause });
  }
  if (!snapshot) return null;
  let config: Record<string, unknown>;
  try {
    const text = decodeProfileSettings(snapshot.bytes);
    config = provider === 'codex' ? parseCodex(text) : JSON.parse(text);
    if (!object(config)) throw new Error();
  } catch {
    throw new Error(`설정을 가져올 수 없습니다. ${path} 파일을 확인하거나 새 설정으로 시작하세요.`);
  }
  if (provider === 'codex' && Object.hasOwn(config, 'profile')) {
    throw new Error('원본의 profile 선택자는 현재 Codex에서 지원하지 않습니다. 별도 *.config.toml과 --profile 방식으로 정리한 뒤 다시 가져오세요.');
  }
  if (!permissionsOnly && provider === 'codex' && config.model_provider && config.model_provider !== 'openai') {
    throw new Error('사용자 지정 모델 제공자 설정은 가져올 수 없습니다. 새 설정으로 시작한 후 직접 설정하세요.');
  }
  const keys = permissionsOnly ? permissionKeys[provider] : provider === 'codex' ? codexKeys : claudeKeys;
  const selected = selectedKeys(config, keys);
  if (!permissionsOnly && provider === 'codex' && object(config.agents)) {
    const agents = selectedKeys(config.agents, codexAgentKeys);
    if (agents.max_threads !== undefined && agents.max_concurrent_threads_per_session !== undefined) throw new Error('Codex 동시 에이전트 수의 이전 키와 현재 키가 함께 있습니다. CLI 설정에서 하나로 정리하세요.');
    if (Object.keys(agents).length) selected.agents = agents;
  }
  if (provider === 'codex' && object(config.features)) {
    const features = selectedKeys(config.features, permissionsOnly ? ['network_proxy'] : ['network_proxy', 'multi_agent']);
    if (!permissionsOnly && Object.hasOwn(config.features, 'multi_agent_v2')) {
      const value = config.features.multi_agent_v2;
      features.multi_agent_v2 = object(value) ? selectedKeys(value, codexMultiAgentV2Keys) : value;
    }
    if (Object.keys(features).length) selected.features = features;
  }
  if (!Object.keys(selected).length) return null;
  const workspace = selected.sandbox_workspace_write;
  if (object(workspace) && Array.isArray(workspace.writable_roots)) {
    // Only a path relative to the source folder means another place in the copy.
    workspace.writable_roots = workspace.writable_roots.map(path => typeof path !== 'string' || isAbsolute(path) || path === '~' || path.startsWith('~/') ? path : resolve(source, path));
  }
  const portable = provider === 'codex' ? portableCodex(selected) : selected;
  return { filename, contents: checkSettingsSize(provider === 'codex' ? stringify(portable as TomlTable) : JSON.stringify(portable, null, 2) + '\n'), selected: portable, snapshot };
}
export function profilePermissionChange(provider: Provider, source: string, destination: string, root: DirectoryIdentity = directoryIdentity(destination), entry?: string, common?: Record<string, unknown>) {
  if (resolve(source) === resolve(destination)) throw new Error('다른 계정을 선택하세요.');
  verifyDirectory(root);
  const shared = common && selectedKeys(common, permissionKeys[provider]);
  if (shared && provider === 'codex' && object(common?.features) && Object.hasOwn(common.features, 'network_proxy')) shared.features = { network_proxy: common.features.network_proxy };
  const imported = shared ? {
    filename: provider === 'codex' ? 'config.toml' : 'settings.json', contents: JSON.stringify(shared), selected: shared, snapshot: null,
  } : initialProfileSettings(provider, source, true);
  if (!imported) throw new Error('이 계정에는 가져올 실행 권한 설정이 없습니다.');
  const path = join(destination, imported.filename);
  const previous = readFileSnapshot(destination, path, true);
  if (imported.snapshot?.root.path === root.path) throw new Error('다른 계정을 선택하세요.');
  const config = parseSettingsFile(path, previous?.bytes);
  if (provider === 'codex' && Object.hasOwn(config, 'profile')) throw new Error('현재 설정의 profile 선택자는 현재 Codex에서 지원하지 않습니다. 별도 *.config.toml과 --profile 방식으로 정리한 뒤 다시 가져오세요.');
  for (const key of permissionKeys[provider]) delete config[key];
  if (provider === 'codex') {
    const { features, ...permissions } = imported.selected;
    Object.assign(config, permissions);
    if (object(config.features)) {
      delete config.features.network_proxy;
      if (!Object.keys(config.features).length) delete config.features;
    }
    if (object(features)) {
      if (config.features !== undefined && !object(config.features)) throw new Error('현재 Codex의 features 설정 형식이 올바르지 않습니다. 기존 파일을 확인하세요.');
      config.features = { ...(object(config.features) ? config.features : {}), ...features };
    }
  } else Object.assign(config, imported.selected);
  const contents = checkSettingsSize(provider === 'codex' ? editCodex(previous?.bytes, config) : JSON.stringify(config, null, 2) + '\n');
  const stamp = (file: typeof previous) => file ? [file.root.path, file.root.dev, file.root.ino, file.dev, file.ino, file.digest] : null;
  const revision = createHash('sha256').update(JSON.stringify([provider, source, path, root, stamp(previous), stamp(imported.snapshot), imported.contents])).digest('hex');
  const values = imported.selected;
  const label = (value: unknown) => typeof value === 'string' ? value.slice(0, 80) : object(value) ? '세부 규칙 사용' : 'CLI 기본값';
  const summary = provider === 'codex'
    ? [
      `명령 승인: ${label(values.approval_policy)}`,
      ...(values.sandbox_mode !== undefined || values.default_permissions === undefined ? [`샌드박스: ${label(values.sandbox_mode)}`] : []),
      ...(values.default_permissions !== undefined ? [`권한 프로필: ${label(values.default_permissions)}`] : []),
      ...(object(values.features) ? [`네트워크 프록시: ${values.features.network_proxy === true ? '사용' : '사용 안 함'}`] : []),
    ]
    : [`권한 모드: ${label(object(values.permissions) ? values.permissions.defaultMode : undefined)}`, `샌드박스: ${object(values.sandbox) ? values.sandbox.enabled === true ? '사용' : values.sandbox.enabled === false ? '사용 안 함' : '세부 설정 사용' : 'CLI 기본값'}`];
  const preview: PermissionPreview = { revision, summary };
  return { preview, apply(expected: string, beforePublish?: () => void) {
    if (expected !== revision) throw new Error('설정이 변경되었습니다. 권한 미리보기를 다시 확인하세요.');
    verifyDirectory(root);
    if (imported.snapshot && !unchangedSnapshot(imported.snapshot)) throw new Error('설정이 변경되었습니다. 권한 미리보기를 다시 확인하세요.');
    if (previous && contents === decodeProfileSettings(previous.bytes)) {
      if (!unchangedSnapshot(previous)) throw new Error('설정이 변경되었습니다. 권한 미리보기를 다시 확인하세요.');
      beforePublish?.();
      verifyDirectory(root);
      if (!unchangedSnapshot(previous) || imported.snapshot && !unchangedSnapshot(imported.snapshot)) throw new Error('설정이 변경되었습니다. 권한 미리보기를 다시 확인하세요.');
      return;
    }
    const publication = prepareFilePublication(destination, path, Buffer.from(contents), previous, imported.snapshot ? [imported.snapshot] : [], entry, 'config');
    beforePublish?.();
    publication.publish();
  } };
}
