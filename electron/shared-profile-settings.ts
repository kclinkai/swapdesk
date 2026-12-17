import { checkSettingsSize, decodeProfileSettings, permissionKeys, PROFILE_SETTINGS_BYTES, readProfileSettings } from './profile-settings';
import { join, dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { stringify, type TomlTable } from 'smol-toml';
import { editCodex, matchesSharedSettings, parseCodex, portableCodex, settingsTable as object } from './codex-config';
import * as z from 'zod';
import type { Account, Provider } from '../shared/types';
import { StateFileWriter } from './state-file';
import { readFileSnapshot, unchangedSnapshot, prepareFilePublication, verifyDirectory, directoryIdentity, type DirectoryIdentity } from './file-publication';
import { usesDefaultClaudeProfile } from './runtime';

const keys: Record<Provider, string[]> = {
  claude: ['permissions', 'sandbox', 'statusLine', 'outputStyle', 'alwaysThinkingEnabled', 'spinnerTipsEnabled', 'respectGitignore', 'showTurnDuration', 'cleanupPeriodDays', 'theme', 'hooks', 'enabledPlugins', 'extraKnownMarketplaces', 'skipDangerousModePermissionPrompt', 'autoUpdatesChannel', 'spinnerVerbs', 'spinnerTipsOverride', 'showThinkingSummaries', 'prefersReducedMotion', 'voiceEnabled'],
  codex: ['approval_policy', 'approvals_reviewer', 'sandbox_mode', 'sandbox_workspace_write', 'default_permissions', 'permissions', 'personality', 'model_reasoning_summary', 'model_verbosity', 'tui', 'features', 'notify', 'history', 'instructions', 'developer_instructions', 'compact_prompt', 'tools', 'web_search', 'shell_tool', 'shell_snapshot', 'skills', 'agents'],
};
export type PortableProfile = Pick<Account, 'id' | 'provider' | 'directory'>;
const privateFields = new Set(['env', 'environment', 'auth', 'credentials', 'api_key', 'bearer_token', 'access_token', 'refresh_token', 'password', 'secret', 'client_secret', 'authorization', 'message_board_remote']);
function sharedValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sharedValue);
  if (!object(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !privateFields.has(key.toLowerCase())).map(([key,value]) => [key,sharedValue(value)]));
}
const hookFields = { if: z.string().optional(), timeout: z.number().optional(), statusMessage: z.string().optional(), once: z.boolean().optional() };
const shareableHook = z.discriminatedUnion('type', [
  z.object({ ...hookFields, type: z.literal('command'), command: z.string(), args: z.array(z.string()).optional(), async: z.boolean().optional(), asyncRewake: z.boolean().optional(), shell: z.enum(['bash','powershell']).optional(), onFailure: z.enum(['continue','block']).optional() }).strict(),
  z.object({ ...hookFields, type: z.literal('prompt'), prompt: z.string(), model: z.string().optional() }).strict(),
  z.object({ ...hookFields, type: z.literal('agent'), prompt: z.string(), model: z.string().optional() }).strict(),
]);
const hookGroup = z.object({ matcher: z.string().optional(), hooks: z.array(z.unknown()) }).strict();
const hookEvents = new Set(['SessionStart','Setup','SessionEnd','InstructionsLoaded','UserPromptSubmit','UserPromptExpansion','PreToolUse','PermissionRequest','PostToolUse','PostToolUseFailure','PostToolBatch','PermissionDenied','Notification','SubagentStart','SubagentStop','TaskCreated','TaskCompleted','Stop','StopFailure','TeammateIdle','PreCompact','PostCompact','PreModelSwitch','PostModelSwitch','ConfigChange','CwdChanged','DirectoryAdded','FileChanged','WorktreeCreate','WorktreeRemove','Elicitation','ElicitationResult','MessageDisplay']);
const safeHook = (value: unknown) => shareableHook.safeParse(value).success;
function sharedHooks(value: unknown): Record<string, unknown> | undefined {
  if (!object(value)) return;
  const result: Record<string, unknown> = {};
  for (const [event, groups] of Object.entries(value)) {
    if (!hookEvents.has(event) || !Array.isArray(groups)) continue;
    const selected = groups.flatMap(group => {
      const parsed = hookGroup.safeParse(group); if (!parsed.success) return [];
      const hooks = parsed.data.hooks.filter(safeHook);
      return hooks.length ? [{ ...structuredClone(parsed.data), hooks: structuredClone(hooks) }] : [];
    });
    if (selected.length) result[event] = selected;
  }
  if (Object.keys(result).length) return result;
}
function combineHooks(current: unknown, incoming: unknown): unknown {
  if (isDeepStrictEqual(sharedHooks(current), incoming)) return current;
  if (!object(current)) {
    if (current !== undefined && incoming !== undefined) throw new Error('공통 훅의 형식이 계정 전용 훅과 다릅니다. 기존 훅을 보존했습니다.');
    return structuredClone(current === undefined ? incoming : current);
  }
  const result: Record<string, unknown> = {};
  for (const event of new Set([...Object.keys(current), ...Object.keys(object(incoming) ? incoming : {})])) {
    if (!hookEvents.has(event)) { if (Object.hasOwn(current,event)) Object.defineProperty(result,event,{value:structuredClone(current[event]),enumerable:true,writable:true,configurable:true}); continue; }
    const local = current[event], common = object(incoming) ? incoming[event] : undefined;
    if (local !== undefined && !Array.isArray(local)) {
      if (common !== undefined) throw new Error('공통 훅의 형식이 계정 전용 훅과 다릅니다. 기존 훅을 보존했습니다.');
      result[event] = structuredClone(local); continue;
    }
    const remaining = Array.isArray(common) ? common : [], groups: unknown[] = [];
    let index = 0;
    const currentGroups = Array.isArray(local) ? local : [];
    const sharedMatchers = new Set(currentGroups.flatMap(group => {
      const parsed = hookGroup.safeParse(group);
      return parsed.success && parsed.data.hooks.some(safeHook) ? [parsed.data.matcher] : [];
    }));
    for (const group of currentGroups) {
      const parsed = hookGroup.safeParse(group);
      if (!parsed.success) { groups.push(structuredClone(group)); continue; }
      const next = remaining[index], hooks = parsed.data.hooks;
      if (!hooks.some(safeHook) && (!next || next.matcher !== parsed.data.matcher || sharedMatchers.has(next.matcher))) { groups.push(structuredClone(group)); continue; }
      if (next && next.matcher === parsed.data.matcher) {
        const shared = [...next.hooks];
        const merged = hooks.flatMap(hook => safeHook(hook) ? shared.length ? [shared.shift()] : [] : [structuredClone(hook)]);
        groups.push({ ...structuredClone(next), hooks: [...merged, ...shared] }); index++;
      } else {
        const retained = hooks.filter(hook => !safeHook(hook));
        if (retained.length) groups.push({ ...parsed.data, hooks: retained });
        if (next) groups.push(structuredClone(remaining[index++]));
      }
    }
    for (; index < remaining.length; index++) groups.push(structuredClone(remaining[index]));
    if (groups.length) result[event] = groups;
  }
  if (Object.keys(result).length) return result;
}
function sanitizeHooks(value: Record<string, unknown>) {
  if (!Object.hasOwn(value, 'hooks')) return value;
  const result = { ...value }, hooks = sharedHooks(value.hooks);
  if (hooks === undefined) delete result.hooks; else result.hooks = hooks;
  return result;
}
function combine(current: unknown, incoming: unknown): unknown {
  if (Array.isArray(current)) {
    const common = sharedValue(current);
    // TOML tables use null prototypes. Compare the retained fields themselves.
    if (!isDeepStrictEqual(current, common, { skipPrototype: true })) {
      if (incoming !== undefined && !matchesSharedSettings(common, incoming)) throw new Error('인증 정보를 포함한 목록 설정은 계정에서 직접 관리하세요. 기존 설정을 보존했습니다.');
      return structuredClone(current);
    }
  }
  if (!object(current)) return structuredClone(incoming);
  const result: Record<string, unknown> = {};
  for (const [key,value] of Object.entries(current)) {
    if (privateFields.has(key.toLowerCase())) result[key] = structuredClone(value);
    else if (object(value) || Array.isArray(value)) { const retained=combine(value,undefined); if (retained && typeof retained === 'object' && Object.keys(retained).length) result[key]=retained; }
  }
  if (object(incoming)) {
    for (const [key,value] of Object.entries(incoming)) result[key]=combine(current[key],value);
    return result;
  }
  if (Object.keys(result).length) {
    if (incoming !== undefined) throw new Error('공통 설정의 형식이 계정 전용 연결 설정과 다릅니다. 기존 연결과 설정을 보존했습니다.');
    return result;
  }
  return structuredClone(incoming);
}
const config = z.record(z.string(), z.unknown());
const managedAgentKeys = ['max_threads', 'max_concurrent_threads_per_session', 'max_depth', 'default_subagent_model', 'default_subagent_reasoning_effort'];
const profileId = z.string().uuid();
const baselines = z.record(profileId, z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/)));
const schema = z.object({
  version: z.literal(1), defaults: z.partialRecord(z.enum(['claude', 'codex']), config),
  applied: z.record(profileId, config), baselines: baselines.optional(),
  sharedNative: z.array(profileId).optional(), localPermissions: z.array(profileId).optional(),
  permissionsPending: z.array(z.enum(['claude', 'codex'])).optional(),
}).strict();
const ledgerLimit = 32 * 1024 * 1024;
const legacyLimit = 2 * ledgerLimit;
const preferenceLimit = 32 * 1024 * 1024;
type Ledger = z.infer<typeof schema>;
const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function baseline(values: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, fingerprint(value)]));
}
// The proxy is a permission. Other feature flags still belong to the shared settings.
const proxyKey = 'features.network_proxy';
function splitProxy(source: Record<string, unknown>) {
  if (!object(source.features) || !Object.hasOwn(source.features, 'network_proxy')) return source;
  const { network_proxy, ...features } = source.features;
  const copy: Record<string, unknown> = { ...source, [proxyKey]: network_proxy };
  if (Object.keys(features).length) copy.features = features; else delete copy.features;
  return copy;
}
function joinProxy(source: Record<string, unknown>) {
  if (!Object.hasOwn(source, proxyKey)) return source;
  const { [proxyKey]: network_proxy, ...copy } = source;
  if (copy.features !== undefined && !object(copy.features)) throw new Error('현재 Codex의 features 설정 형식이 올바르지 않습니다. 기존 파일을 확인하세요.');
  copy.features = { ...copy.features, network_proxy };
  return copy;
}
function permissionFields(provider: Provider) {
  return provider === 'codex' ? [...permissionKeys.codex, proxyKey] : permissionKeys.claude;
}
function withoutPermissions<T>(provider: Provider, source: Record<string, T>) {
  const copy = { ...source };
  for (const key of permissionFields(provider)) delete copy[key];
  return copy;
}
function selected(provider: Provider, value: Record<string, unknown>) {
  const source = provider === 'claude' ? sanitizeHooks(value) : value;
  const result = sharedValue(Object.fromEntries(keys[provider].filter(key => Object.hasOwn(source, key)).map(key => [key, source[key]]))) as Record<string, unknown>;
  if (provider === 'codex' && object(result.agents)) {
    for (const key of managedAgentKeys) delete result.agents[key];
    if (!Object.keys(result.agents).length) delete result.agents;
  }
  return provider === 'codex' ? splitProxy(portableCodex(result)) : result;
}
function load(account: Account, entry: string, owner: StateFileWriter, verify?: (account: Account) => DirectoryIdentity) {
  const { path, snapshot } = readProfileSettings(account, entry, owner, verify);
  let value: unknown;
  try { value = snapshot ? account.provider === 'claude' ? JSON.parse(decodeProfileSettings(snapshot.bytes)) : parseCodex(decodeProfileSettings(snapshot.bytes)) : {}; }
  catch { throw new Error('공유할 CLI 설정을 읽을 수 없습니다. 원본을 보존했습니다.'); }
  if (!object(value)) throw new Error('공유할 CLI 설정을 읽을 수 없습니다. 원본을 보존했습니다.');
  if (account.provider === 'codex' && value.sqlite_home !== undefined) throw new Error('공통 대화 저장소를 사용하려면 이 계정의 사용자 지정 sqlite_home 설정을 먼저 정리하세요. 기존 설정은 보존했습니다.');
  return { path, snapshot, value, selected: selected(account.provider, value) };
}
export class SharedProfileSettings {
  private readonly writer: StateFileWriter;
  private readonly preferences: StateFileWriter;
  constructor(directory: string, readonly entry: string, private readonly verify?: (account: Account) => DirectoryIdentity) { this.writer = new StateFileWriter(join(directory, 'shared-profile-settings.json')); this.preferences = new StateFileWriter(join(directory, 'shared-claude-preferences.json')); }
  validate(account: Account) { return load(account, this.entry, this.writer, this.verify).snapshot?.digest ?? null; }
  prepareDetach(accounts: PortableProfile[], portableRoots: Partial<Record<Provider, string>>, verify: (account: PortableProfile) => DirectoryIdentity) {
    const warnings: { accountId: string; field: string }[] = [];
    const changes = accounts.map(account => {
      const root = verify(account); verifyDirectory(root);
      const path = join(account.directory, account.provider === 'claude' ? 'settings.json' : 'config.toml');
      const snapshot = readFileSnapshot(account.directory, path, true, PROFILE_SETTINGS_BYTES);
      let value: unknown;
      try { value = snapshot ? account.provider === 'claude' ? JSON.parse(decodeProfileSettings(snapshot.bytes)) : parseCodex(decodeProfileSettings(snapshot.bytes)) : {}; }
      catch { throw new Error('CLI 설정을 읽을 수 없어 연결을 해제하지 않았습니다. 현재 파일을 확인하세요.'); }
      if (!object(value)) throw new Error('CLI 설정 형식이 올바르지 않습니다. 현재 파일을 보존했습니다.');
      const dependsOnApp = (command: unknown) => typeof command === 'string' && [dirname(this.writer.file), dirname(this.entry)].some(path => command.includes(path));
      if (object(value.statusLine) && dependsOnApp(value.statusLine.command)) warnings.push({ accountId: account.id, field: 'statusLine' });
      const inspectHooks = (value: unknown): boolean => Array.isArray(value) ? value.some(inspectHooks) : object(value) && (value.type === 'command' && dependsOnApp(value.command) || Object.values(value).some(inspectHooks));
      if (inspectHooks(value.hooks)) warnings.push({ accountId: account.id, field: 'hooks' });
      const target = portableRoots[account.provider];
      if (account.provider === 'codex' && target) {
        if (value.sqlite_home !== undefined && value.sqlite_home !== target) throw new Error('사용자 지정 sqlite_home이 공통 대화 저장소와 다릅니다. 현재 설정을 보존했습니다.');
        value.sqlite_home = target;
      }
      const contents = account.provider === 'claude' ? snapshot?.bytes ?? Buffer.from('{}\n') : Buffer.from(editCodex(snapshot?.bytes, value));
      if (target) checkSettingsSize(contents);
      return { account, root, path, snapshot, contents, target };
    });
    const revision = createHash('sha256').update(JSON.stringify(changes.map(item => [item.account.id, item.root, item.snapshot?.digest, item.target, createHash('sha256').update(item.contents).digest('hex')]))).digest('hex');
    const check = (acceptApplied: boolean) => {
      for (const item of changes) {
        verifyDirectory(item.root); verifyDirectory(verify(item.account));
        const current = readFileSnapshot(item.account.directory, item.path, true, PROFILE_SETTINGS_BYTES);
        if (acceptApplied && current?.bytes.equals(item.contents)) continue;
        if (item.snapshot ? !unchangedSnapshot(item.snapshot) : current !== null) throw new Error('연결 해제 확인 이후 CLI 설정이 변경되었습니다. 현재 파일을 보존했습니다.');
      }
    };
    return { revision, warnings, verify: () => check(false), apply: () => {
      check(true);
      for (const item of changes) {
        if (item.account.provider !== 'codex' || !item.target) continue;
        const parent = directoryIdentity(dirname(item.target)), target = directoryIdentity(item.target);
        if (resolve(item.target) !== target.path || dirname(target.path) !== parent.path) throw new Error('독립 CLI 저장소의 상위 폴더를 확인할 수 없습니다.');
        for (const path of [parent.path, target.path]) { const stat = lstatSync(path); if (stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0) throw new Error('독립 CLI 저장소 폴더의 소유자와 권한을 확인하세요.'); }
        verifyDirectory(parent); verifyDirectory(target);
        const current = readFileSnapshot(item.account.directory, item.path, true, PROFILE_SETTINGS_BYTES);
        if (!current?.bytes.equals(item.contents)) {
          if (item.snapshot ? !unchangedSnapshot(item.snapshot) : current !== null) throw new Error('연결 해제 중 CLI 설정이 변경되었습니다. 현재 파일을 보존했습니다.');
          prepareFilePublication(item.account.directory, item.path, item.contents, item.snapshot, [], this.entry, 'config').publish();
        }
        verifyDirectory(parent); verifyDirectory(target);
        const saved = readFileSnapshot(item.account.directory, item.path)!;
        if (!saved.bytes.equals(item.contents)) throw new Error('독립 CLI 설정의 저장 결과를 확인할 수 없습니다.');
      }
    } };
  }
  private retain(source: 'state' | 'workspace', file: string, bytes: Buffer) {
    const digest = createHash('sha256').update(file).update('\0').update(bytes).digest('hex');
    const path = join(dirname(this.writer.file), `.swapdesk-shared-settings-retained-${source}-${digest}.json`);
    const writer = new StateFileWriter(path), contents = Buffer.from(JSON.stringify({ version: 1, source, file, contents: bytes.toString('base64') }) + '\n');
    const previous = writer.read(96 * 1024 * 1024);
    if (previous) {
      const entry = lstatSync(path);
      if (!previous.equals(contents) || !entry.isFile() || entry.nlink !== 1 || (entry.mode & 0o777) !== 0o600 || entry.uid !== process.getuid?.()) throw new Error('보존된 공통 설정 원본이 변경되었습니다. 기존 설정을 보존했습니다.');
      writer.assertRoot();
    }
    if (!previous) writer.write(contents, null);
  }
  private ledger(writer: StateFileWriter) {
    let bytes = writer.read(legacyLimit);
    const state: Ledger = bytes ? schema.parse(JSON.parse(decodeProfileSettings(bytes))) : { version: 1, defaults: {}, applied: {} };
    let dirty = false;
    const before = state.baselines ??= {};
    if (writer === this.writer) {
      const claude = state.defaults.claude;
      if (claude?.hooks !== undefined) {
        const clean = sanitizeHooks(claude);
        if (!isDeepStrictEqual(claude, clean)) { dirty = true; state.defaults.claude = clean; }
      }
    }
    for (const [id, legacy] of Object.entries(state.applied)) {
      const clean = writer === this.writer ? sanitizeHooks(legacy) : legacy;
      if (!isDeepStrictEqual(clean, legacy)) dirty = true;
      before[id] = baseline(splitProxy(clean));
    }
    const migrate = dirty || Object.keys(state.applied).length > 0;
    if (dirty && bytes) this.retain('state', writer.file, bytes);
    state.applied = {};
    const save = () => {
      const next = checkSettingsSize(Buffer.from(JSON.stringify(schema.parse(state)) + '\n'), ledgerLimit);
      if (!bytes?.equals(next)) { writer.write(next, bytes); bytes = next; }
    };
    if (migrate) save();
    return { state, before, save };
  }
  forget(id: string) {
    for (const writer of [this.writer, this.preferences]) {
      const { state, before, save } = this.ledger(writer);
      if (!before[id] && !state.localPermissions?.includes(id) && !state.sharedNative?.includes(id)) continue;
      delete before[id];
      state.localPermissions = state.localPermissions?.filter(candidate => candidate !== id);
      state.sharedNative = state.sharedNative?.filter(candidate => candidate !== id);
      save();
    }
  }
  localPermissions() {
    const bytes = this.writer.read(legacyLimit);
    return new Set(bytes ? schema.parse(JSON.parse(decodeProfileSettings(bytes))).localPermissions : []);
  }
  permissionScope(account: Account, inherit: boolean) {
    const { state, before, save } = this.ledger(this.writer);
    const local = new Set(state.localPermissions), common = state.defaults[account.provider];
    if (inherit && !common) throw new Error('이 계정으로 작업을 시작해 공통 작업 공간을 먼저 연결하세요.');
    return { common: inherit ? common : undefined, change: () => {
      if (local.has(account.id) === !inherit) return;
      if (inherit) local.delete(account.id); else local.add(account.id);
      state.localPermissions = [...local];
      // A scope change starts a new baseline for permissions only.
      if (before[account.id]) {
        const scoped = inherit ? splitProxy(common!) : {};
        for (const key of permissionFields(account.provider)) {
          if (key in scoped) before[account.id][key] = fingerprint(scoped[key]);
          else delete before[account.id][key];
        }
      }
      save();
    } };
  }
  sync(accounts: Account[], account: Account, verify: (account: Account) => DirectoryIdentity, workspace: DirectoryIdentity) {
    verifyDirectory(verify(account)); verifyDirectory(workspace);
    const { state, before, save } = this.ledger(this.writer);
    const workspacePath = join(workspace.path, account.provider === 'claude' ? 'settings.json' : 'config.toml');
    let previous = readFileSnapshot(workspace.path, workspacePath, true, PROFILE_SETTINGS_BYTES);
    if (account.provider === 'claude' && previous) {
      let value: unknown;
      try { value = JSON.parse(decodeProfileSettings(previous.bytes)); }
      catch { throw new Error('공통 CLI 설정을 읽을 수 없습니다. 원본을 보존했습니다.'); }
      if (!object(value)) throw new Error('공통 CLI 설정을 읽을 수 없습니다. 원본을 보존했습니다.');
      const safe = sanitizeHooks(value);
      if (!isDeepStrictEqual(value, safe)) {
        this.retain('workspace', workspacePath, previous.bytes); verifyDirectory(workspace);
        prepareFilePublication(workspace.path, workspacePath, checkSettingsSize(Buffer.from(JSON.stringify(safe, null, 2) + '\n')), previous, [], this.entry, 'config').publish();
        previous = readFileSnapshot(workspace.path, workspacePath, false, PROFILE_SETTINGS_BYTES);
      }
    }
    const { provider } = account;
    const local = new Set(state.localPermissions);
    const scope = (a: Account, value: Record<string, unknown>) => local.has(a.id) ? withoutPermissions(provider, value) : value;
    const seed = state.defaults[provider] ? undefined : load(account, this.entry, this.writer, verify);
    const common = { ...splitProxy(seed ? scope(account, seed.selected) : state.defaults[provider]!) };
    const wasPending = state.permissionsPending?.includes(provider) ?? false;
    let awaitingPermissions = seed ? local.has(account.id) : wasPending;
    let firstObservation = false;
    const participating = accounts.filter(a => a.provider === provider && (a.owned || a.id === account.id || state.sharedNative?.includes(a.id)));
    const edits = new Map<string, unknown>(), original = baseline(common);
    const profiles: Array<{ account: Account; root: DirectoryIdentity; digest?: string; current: Record<string, string> }> = [];
    for (const candidate of participating) {
      let current: ReturnType<typeof load>, root: DirectoryIdentity;
      try { root = verify(candidate); verifyDirectory(root); current = load(candidate, this.entry, this.writer, verify); }
      catch (error) { if (candidate.id === account.id) throw error; continue; }
      if (seed && candidate.id === account.id && seed.snapshot?.digest !== current.snapshot?.digest)
        throw new Error('확인 이후 CLI 설정이 변경되었습니다. 기존 파일을 보존했습니다. 다시 시도하세요.');
      const actual = scope(candidate, current.selected), prior = before[candidate.id];
      if (awaitingPermissions && !local.has(candidate.id)) {
        for (const key of permissionFields(provider)) {
          if (!Object.hasOwn(actual, key)) continue;
          common[key] = actual[key];
          original[key] = fingerprint(actual[key]);
        }
        awaitingPermissions = false;
      }
      const observed = !awaitingPermissions && isDeepStrictEqual(actual, common) ? original : baseline(actual);
      profiles.push({ account: candidate, root, digest: current.snapshot?.digest, current: observed });
      // Save the observed values before any publication. Otherwise a retry after a
      // partial failure can mistake an intervening edit for a first-time import.
      if (!prior) { before[candidate.id] = observed; firstObservation = true; continue; }
      const defaults = local.has(candidate.id) ? withoutPermissions(provider, original) : original;
      for (const key of new Set([...Object.keys(prior), ...Object.keys(observed)])) {
        if (prior[key] === observed[key]) continue;
        const value = actual[key];
        if ((defaults[key] !== prior[key] && defaults[key] !== observed[key]) || (edits.has(key) && !isDeepStrictEqual(edits.get(key), value))) throw new Error('여러 계정에서 같은 공통 설정을 다르게 편집했습니다. 기존 설정을 보존했습니다.');
        edits.set(key, value);
      }
    }
    for (const [key, value] of edits) {
      if (value === undefined) delete common[key]; else common[key] = value;
    }
    const materialized = joinProxy(common);
    const contents = checkSettingsSize(Buffer.from(provider === 'claude' ? JSON.stringify(materialized, null, 2) + '\n' : stringify(materialized as TomlTable)));
    const defaults = edits.size ? baseline(common) : original;
    const isolated = local.size ? withoutPermissions(provider, defaults) : defaults;
    const joinNative = !account.owned && !state.sharedNative?.includes(account.id);
    if (joinNative) (state.sharedNative ??= []).push(account.id);
    if (awaitingPermissions !== wasPending) {
      state.permissionsPending = awaitingPermissions ? [...state.permissionsPending ?? [], provider] : state.permissionsPending?.filter(p => p !== provider);
    }
    if (seed || edits.size || joinNative || awaitingPermissions !== wasPending || firstObservation) {
      state.defaults[provider] = materialized;
      save();
    }
    let pending = false;
    try {
      for (const item of profiles) {
        const { id } = item.account, desired = local.has(id) ? isolated : defaults;
        if (!isDeepStrictEqual(item.current, desired)) {
          verifyDirectory(verify(item.account)); verifyDirectory(item.root);
          const current = load(item.account, this.entry, this.writer, verify);
          if (current.snapshot?.digest !== item.digest) throw new Error('확인 이후 CLI 설정이 변경되었습니다. 기존 파일을 보존했습니다. 다시 시도하세요.');
          for (const key of keys[provider]) {
            if (local.has(id) && permissionKeys[provider].includes(key)) continue;
            if (key === 'agents' && object(current.value.agents)) {
              const previous = current.value.agents, agents = (combine(previous, common.agents) ?? {}) as Record<string,unknown>;
              for (const name of managedAgentKeys) if (Object.hasOwn(previous,name)) agents[name]=previous[name];
              if (!Object.keys(agents).length) delete current.value.agents; else current.value.agents=agents;
            } else {
              let incoming = provider === 'claude' && key === 'hooks' ? combineHooks(current.value[key], materialized[key]) : combine(current.value[key], materialized[key]);
              if (local.has(id) && key === 'features') {
                if (object(incoming)) delete incoming.network_proxy;
                if (object(current.value.features) && Object.hasOwn(current.value.features, 'network_proxy')) incoming = { ...(object(incoming) ? incoming : {}), network_proxy: current.value.features.network_proxy };
                if (object(incoming) && !Object.keys(incoming).length) incoming = undefined;
              }
              if (incoming === undefined) delete current.value[key]; else current.value[key] = incoming;
            }
          }
          const serialized = checkSettingsSize(Buffer.from(provider === 'claude' ? JSON.stringify(current.value, null, 2) + '\n' : editCodex(current.snapshot?.bytes, current.value)));
          prepareFilePublication(item.account.directory, current.path, serialized, current.snapshot, [], this.entry, 'config').publish();
        }
        if (!isDeepStrictEqual(before[id], desired)) { before[id] = desired; pending = true; }
      }
    } finally { if (pending) save(); }
    if (!previous?.bytes.equals(contents)) prepareFilePublication(workspace.path, workspacePath, contents, previous, [], this.entry, 'config').publish();
    if (provider === 'claude') this.syncPreferences(participating, account, verify);
    verifyDirectory(verify(account)); verifyDirectory(workspace);
  }
  private syncPreferences(accounts: Account[], account: Account, verify: (account: Account) => DirectoryIdentity) {
    const allowed = ['theme', 'editorMode', 'verbose', 'autoCompactEnabled', 'preferredNotifChannel'];
    const select = (value: Record<string, unknown>) => Object.fromEntries(allowed.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
    const { state, before, save } = this.ledger(this.preferences);
    const read = (root: DirectoryIdentity, path: string) => {
      const snapshot = readFileSnapshot(root.path, path, true, preferenceLimit);
      let value: unknown;
      try { value = snapshot ? JSON.parse(decodeProfileSettings(snapshot.bytes)) : {}; }
      catch { throw new Error('Claude 화면 설정을 읽을 수 없습니다. 원본을 보존했습니다.'); }
      if (!object(value)) throw new Error('Claude 화면 설정을 읽을 수 없습니다. 원본을 보존했습니다.');
      return { snapshot, value };
    };
    const profiles = accounts.filter(a => a.provider === 'claude').flatMap(a => {
      try {
        verify(a);
        const root = directoryIdentity(usesDefaultClaudeProfile(a) ? dirname(a.directory) : a.directory);
        const path = join(root.path, '.claude.json');
        const { snapshot, value } = read(root, path);
        return [{ account: a, root, path, digest: snapshot?.digest, selected: select(value) }];
      } catch(error) {if(a.id===account.id)throw error;return [];}
    });
    const common=structuredClone(state.defaults.claude??profiles.find(p=>p.account.id===account.id)!.selected), edits=new Map<string,unknown>();
    const initial = baseline(common);
    let firstObservation = false;
    for (const item of profiles) {
      const prior = before[item.account.id], observed = baseline(item.selected);
      if (!prior) { before[item.account.id] = observed; firstObservation = true; continue; }
      for(const key of new Set([...Object.keys(prior),...Object.keys(item.selected)])) {
        const value=item.selected[key];if(prior[key] === observed[key])continue;
        if ((initial[key] !== prior[key] && initial[key] !== observed[key]) || (edits.has(key) && !isDeepStrictEqual(edits.get(key), value))) throw new Error('여러 계정에서 같은 공통 화면 설정을 다르게 편집했습니다. 기존 설정을 보존했습니다.');
        edits.set(key,value);
      }
    }
    for(const [key,value] of edits) {if(value===undefined)delete common[key];else common[key]=value;}
    if (!state.defaults.claude || edits.size || firstObservation) { state.defaults.claude = common; save(); }
    const desired = edits.size ? baseline(common) : initial;
    let pending = false;
    try {
      for (const item of profiles) {
        if (!isDeepStrictEqual(item.selected, common)) {
          verifyDirectory(verify(item.account)); verifyDirectory(item.root);
          const { snapshot, value } = read(item.root, item.path);
          if (snapshot?.digest !== item.digest) throw new Error('확인 이후 CLI 설정이 변경되었습니다. 기존 파일을 보존했습니다. 다시 시도하세요.');
          for (const key of allowed) { if (Object.hasOwn(common,key)) value[key] = common[key]; else delete value[key]; }
          const bytes = checkSettingsSize(Buffer.from(JSON.stringify(value,null,2)+'\n'), preferenceLimit);
          prepareFilePublication(item.root.path,item.path,bytes,snapshot,[],this.entry,'config').publish();
        }
        if (!isDeepStrictEqual(before[item.account.id], desired)) { before[item.account.id] = desired; pending = true; }
      }
    } finally { if (pending) save(); }
  }
}
