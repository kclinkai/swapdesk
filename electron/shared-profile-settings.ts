import { checkSettingsSize, commonValues, damagedSettingsRecord, differentSettings, editedApart, formerId, parseSettingsFile, permissionKeys, PROFILE_SETTINGS_BYTES, profileSettingsSnapshot, readProfileSettings } from './profile-settings';
import { basename, join, dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { stringify, type TomlTable } from 'smol-toml';
import { editCodex, matchesSharedSettings, portableCodex, settingsTable as object } from './codex-config';
import * as z from 'zod';
import type { Account, Provider } from '../shared/types';
import type { SettingsChoices, SettingsConflict } from '../shared/cli-settings';
import { replaceDamaged, StateFileWriter } from './state-file';
import { parseRecord } from './state-records';
import { beforeOwnPublications, readFileSnapshot, unchangedSnapshot, prepareFilePublication, verifyDirectory, directoryIdentity, type DirectoryIdentity, type FileSnapshot } from './file-publication';
import { usesDefaultClaudeProfile } from './runtime';

const keys: Record<Provider, string[]> = {
  claude: ['permissions', 'sandbox', 'statusLine', 'outputStyle', 'alwaysThinkingEnabled', 'spinnerTipsEnabled', 'respectGitignore', 'showTurnDuration', 'cleanupPeriodDays', 'theme', 'hooks', 'enabledPlugins', 'extraKnownMarketplaces', 'skipDangerousModePermissionPrompt', 'autoUpdatesChannel', 'spinnerVerbs', 'spinnerTipsOverride', 'showThinkingSummaries', 'prefersReducedMotion', 'voiceEnabled'],
  codex: ['approval_policy', 'approvals_reviewer', 'sandbox_mode', 'sandbox_workspace_write', 'default_permissions', 'permissions', 'personality', 'model_reasoning_summary', 'model_verbosity', 'tui', 'features', 'notify', 'history', 'instructions', 'developer_instructions', 'compact_prompt', 'tools', 'web_search', 'shell_tool', 'shell_snapshot', 'skills', 'agents'],
};
export type PortableProfile = Pick<Account, 'id' | 'provider' | 'directory'>;
type Profile = Pick<Account, 'id' | 'provider' | 'directory' | 'owned'>;
type Config = Record<string, unknown>;
const credentialFields = new Set(['env', 'environment', 'auth', 'credentials', 'api_key', 'bearer_token', 'access_token', 'refresh_token', 'password', 'secret', 'client_secret', 'authorization', 'message_board_remote']);
const namedCredential = (key: string) => credentialFields.has(key.toLowerCase());
// Header tables hold credentials under any header name. Codex keeps request matching and credential injection under mitm.
const privateField = (key: string) => namedCredential(key) || /^mitm$|headers$/i.test(key);
function sharedValue(value: unknown, isPrivate = privateField): unknown {
  if (Array.isArray(value)) return value.map(item => sharedValue(item, isPrivate));
  if (!object(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !isPrivate(key)).map(([key,value]) => [key,sharedValue(value, isPrivate)]));
}
// An address can carry a password, a token as its user name or a token in its query. SSH user names are public.
function credentialAddress(text: string) {
  if (!URL.canParse(text)) return false;
  const { protocol, host, username, password, search } = new URL(text);
  return !!host && (!!password || !!search || !!username && !protocol.endsWith('ssh:'));
}
export const holdsCredential = (value: unknown): boolean => typeof value === 'string' ? credentialAddress(value)
  : Array.isArray(value) ? value.some(item => holdsCredential(item))
  : object(value) && Object.entries(value).some(([key, item]) => privateField(key) || holdsCredential(item));
const marketplaces = 'extraKnownMarketplaces', itemTables = [marketplaces, 'permissions', 'features'];
const pick = (table: Config, names: Iterable<string>) => Object.fromEntries([...names].filter(name => Object.hasOwn(table, name)).map(name => [name, table[name]]));
// These tables hold items that only work whole. An item with a credential stays in its own account, as do the
// permission profiles that extend it and the setting that selects one. A feature still works without its private fields.
function ownItems(config: Config) {
  const own: Config = {};
  for (const key of itemTables) {
    const table = config[key];
    if (!object(table)) continue;
    const names = new Set(Object.keys(table).filter(name => holdsCredential(key === 'features' ? sharedValue(table[name]) : table[name])));
    for (let size = 0; size !== names.size;) {
      size = names.size;
      for (const [name, item] of Object.entries(table)) if (object(item) && names.has(item.extends as string)) names.add(name);
    }
    if (names.size) own[key] = pick(table, names);
  }
  if (object(own.permissions) && Object.keys(own.permissions).includes(config.default_permissions as string)) own.default_permissions = config.default_permissions;
  return own;
}
// Replaces own items with the ones of the same name in other settings, or leaves them out.
function replaceItems(config: Config, own: Config, others: Config = {}) {
  const result = { ...config };
  for (const [key, items] of Object.entries(own)) {
    const table = object(config[key]) ? config[key] : {}, other = others[key];
    const value = object(items) ? { ...pick(table, Object.keys(table).filter(name => !Object.hasOwn(items, name))), ...(object(other) ? pick(other, Object.keys(items)) : {}) } : other;
    if (value === undefined || object(value) && !Object.keys(value).length) delete result[key]; else result[key] = value;
  }
  return result;
}
function withItems(config: Config, own: Config) {
  return { ...config, ...Object.fromEntries(Object.entries(own).map(([key, items]) => [key, object(items) ? { ...(object(config[key]) ? config[key] : {}), ...items } : items])) };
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
function hookList(value: unknown) {
  return Object.entries(sharedHooks(value) ?? {}).flatMap(([event, groups]) => (groups as z.infer<typeof hookGroup>[])
    .flatMap(({ matcher, hooks }) => hooks.map(hook => JSON.stringify([event, matcher ?? null, hook]))));
}
// Hooks this app cannot read stay in their own account.
function unreadableHooks(value: unknown) {
  if (value === undefined) return 0;
  if (!object(value)) return 1;
  return Object.entries(value).reduce((total, [event, groups]) => total + (!hookEvents.has(event) || !Array.isArray(groups) ? 1
    : groups.reduce<number>((sum, group) => { const parsed = hookGroup.safeParse(group); return sum + (parsed.success ? parsed.data.hooks.filter(hook => !safeHook(hook)).length : 1); }, 0)), 0);
}
// Kept in the account baseline, where earlier versions accept only 64 hex digits.
const unreadableKey = 'hooks.unreadable', heldKey = 'hooks.held';
// Without this mark, an earlier version may have copied another account's credential here.
export const separatedKey = 'items.separated';
// The part of a shared table that an account with its own items last had. The plain key keeps the whole table.
const partOf = (key: string) => key + '.part', noPart = '0'.repeat(64);
// Marks a setting that the user keeps in one account only.
const exceptionOf = (key: string) => key + '.local';
const exceptions = (prior: Record<string, string> = {}) => Object.keys(prior).filter(key => key.endsWith(exceptionOf(''))).map(key => key.slice(0, -exceptionOf('').length));
const exceptionMarks = (keys: string[]) => Object.fromEntries(keys.map(key => [exceptionOf(key), hookMark(1)]));
const isMark = (key: string) => key === unreadableKey || key === heldKey || key === separatedKey || key.endsWith(partOf('')) || key.endsWith(exceptionOf(''));
const lastPart = (prior: Record<string, string>, key: string) => partOf(key) in prior ? prior[partOf(key)] === noPart ? undefined : prior[partOf(key)] : prior[key];
export const removedCopies = '다른 계정에서 복사된, 인증이 필요한 플러그인 마켓플레이스를 이 계정에서 지웠습니다. 계속 쓰려면 CLI에서 다시 추가하세요.';
const hookMark = (count: number) => count.toString(16).padStart(64, '0');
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
    if (privateField(key)) result[key] = structuredClone(value);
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
export const parseSharedSettings = (file: string, bytes: Uint8Array) => parseRecord(file, bytes, schema, damagedSettingsRecord(file));
const digestText = (text: string) => createHash('sha256').update(text).digest('hex');
const sortKeys = (_: string, value: unknown) => object(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1)) : value;
const fingerprint = (value: unknown) => digestText(JSON.stringify(value, sortKeys));
function* arrangements(placed: string[], extra: string[]): Generator<string[]> {
  if (!extra.length) yield placed;
  else for (let at = placed.length; at >= 0; at--) yield* arrangements([...placed.slice(0, at), extra[0], ...placed.slice(at)], extra.slice(1));
}
function* sequences(items: [prefix: string, value: unknown, like: unknown][]): Generator<string> {
  if (!items.length) { yield ''; return; }
  const [[prefix, value, like], ...rest] = items;
  for (const head of serializations(value, like)) for (const tail of sequences(rest)) yield prefix + head + (tail && ',') + tail;
}
// Every JSON text of a value that differs only in key order, starting from the order in `like`.
function* serializations(value: unknown, like: unknown): Generator<string> {
  if (Array.isArray(value) && value.some(item => typeof item === 'object')) {
    for (const text of sequences(value.map((item, i) => ['', item, Array.isArray(like) ? like[i] : undefined]))) yield `[${text}]`;
  } else if (object(value)) {
    const shape = object(like) ? like : {}, known = Object.keys(shape).filter(key => Object.hasOwn(value, key));
    for (const keys of arrangements(known, Object.keys(value).filter(key => !Object.hasOwn(shape, key))))
      for (const text of sequences(keys.map(key => [JSON.stringify(key) + ':', value[key], shape[key]]))) yield `{${text}}`;
  } else yield JSON.stringify(value);
}
// Earlier ledgers hashed tables in the key order of their source. The character
// budget keeps a real conflict in a large table from delaying the launch.
function matchesEarlierBaseline(digest: string, value: unknown, common: unknown) {
  for (const like of [common, undefined]) {
    let remaining = 4_000_000;
    for (const text of serializations(value, like)) {
      if (digestText(text) === digest) return true;
      if ((remaining -= text.length) <= 0) break;
    }
  }
  return false;
}
const matchesBaseline = (digest: string, value: unknown, common: unknown) => value !== undefined && (digest === fingerprint(value) || matchesEarlierBaseline(digest, value, common));
function rebase(prior: Record<string, string>, key: string, digest: string | undefined) {
  if (digest) prior[key] = digest; else delete prior[key];
}
// Items removed from the shared settings, kept like an account's baseline so that earlier versions can read the ledger.
const removedId = '00000000-0000-4000-8000-000000000001';
// Tables join by name. A single feature does too, because an import copies only a part of it.
const tableLevels = (key: string) => key === 'features' ? 2 : 1;
const itemOf = (table: unknown, name: string) => object(table) && Object.hasOwn(table, name) ? table[name] : undefined;
function recordRemoved(before: z.infer<typeof baselines>, provider: Provider, key: string, from: unknown, to: unknown) {
  const removed = { ...before[removedId] };
  const record = (id: string, from: unknown, to: unknown, levels: number) => {
    if (to === undefined) { if (from !== undefined) removed[id] = hookMark(1); return; }
    delete removed[id];
    if (!levels || !object(to)) return;
    for (const name of new Set([...Object.keys(object(from) ? from : {}), ...Object.keys(to)])) record(id + '.' + name, itemOf(from, name), itemOf(to, name), levels - 1);
  };
  record(provider + ':' + key, from, to, tableLevels(key));
  if (Object.keys(removed).length) before[removedId] = removed; else delete before[removedId];
}
// An account that joins adds what the shared settings lack. It stops where they have another value or removed the item,
// and where permissions of both would combine into ones that neither had. A separate account that returns to its folder also
// stops where it would add something, because it may have kept that for itself.
function joinSettings(account: Profile, common: Config, own: Config, before: z.infer<typeof baselines>, prefersOwn = (_key: string) => false) {
  const { provider } = account, removed = before[removedId] ?? {}, returns = account.owned && !!before[formerId(account)];
  const joined = { ...common }, added: { key: string; item: string }[] = [], differing: typeof added = [];
  for (const [key, value] of Object.entries(own)) {
    const join = (id: string, value: unknown, shared: unknown, levels: number): unknown => {
      if (isDeepStrictEqual(value, shared)) return shared;
      const table = levels > 0 && object(value) && (shared === undefined || object(shared));
      if (Object.hasOwn(removed, provider + ':' + id) || (shared !== undefined || returns) && !table) {
        if (id !== key || !object(value) || Object.keys(value).length) differing.push({ key, item: id });
        return prefersOwn(key) ? value : shared;
      }
      if (!table) { added.push({ key, item: id }); return value; }
      const result: Config = { ...shared };
      for (const [name, item] of Object.entries(value)) {
        const next = join(id + '.' + name, item, itemOf(result, name), levels - 1);
        if (next !== undefined) result[name] = next;
      }
      return result;
    };
    const next = join(key, value, common[key], tableLevels(key));
    if (next !== undefined) joined[key] = next;
  }
  const fields = permissionFields(provider), permissions = pick(joined, fields);
  if (!isDeepStrictEqual(permissions, pick(common, fields)) && !isDeepStrictEqual(permissions, pick(own, fields))) {
    differing.push(...added.filter(({ key }) => fields.includes(key)));
  }
  return { joined, differing };
}
// The settings an account brings when it joins. Values unchanged since the account last shared them follow the shared ones,
// and folders that only differ in how they are written are the same.
function ownChoices(account: Profile, home: string, common: Config, selected: Config, before: z.infer<typeof baselines>) {
  const own = { ...selected }, observed = baseline(selected), key = 'sandbox_workspace_write';
  const former = before[formerId(account)] ?? {};
  for (const name of Object.keys(own)) {
    if (observed[name] !== lastPart(former, name)) continue;
    if (Object.hasOwn(common, name)) own[name] = common[name]; else delete own[name];
  }
  const roots = itemOf(own[key], 'writable_roots'), shared = itemOf(common[key], 'writable_roots');
  const folders = (paths: unknown[]) => paths.map(path => typeof path === 'string' ? resolve(account.directory, path.startsWith('~/') ? join(home, path.slice(2)) : path) : path);
  if (Array.isArray(roots) && Array.isArray(shared) && isDeepStrictEqual(folders(roots), folders(shared))) own[key] = { ...own[key] as Config, writable_roots: shared };
  return own;
}
const different = (items: { item: string }[], path: string) => differentSettings(items.map(({ item }) => item), [path]);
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
function without<T>(source: Record<string, T>, names: string[]) {
  const copy = { ...source };
  for (const key of names) delete copy[key];
  return copy;
}
const withoutPermissions = <T>(provider: Provider, source: Record<string, T>) => without(source, permissionFields(provider));
function project(provider: Provider, value: Config, isPrivate = privateField) {
  const source = provider === 'claude' ? sanitizeHooks(value) : value;
  const result = sharedValue(pick(source, keys[provider]), isPrivate) as Config;
  if (provider === 'codex' && object(result.agents)) {
    for (const key of managedAgentKeys) delete result.agents[key];
    if (!Object.keys(result.agents).length) delete result.agents;
  }
  return provider === 'codex' ? portableCodex(result) : result;
}
// Versions up to 0.3.31 copied marketplaces with their credentials between accounts. One that had no credential
// when this account last wrote its own file came from another account.
function copiedMarketplaces(value: Config, path: string, snapshot: FileSnapshot | null, entry: string): Config {
  const own = ownItems(value)[marketplaces];
  if (!snapshot || !object(own)) return {};
  const written = ownItems(parseSettingsFile(path, beforeOwnPublications(snapshot, entry)?.bytes))[marketplaces];
  const names = Object.keys(own).filter(name => !object(written) || !Object.hasOwn(written, name));
  return names.length ? { [marketplaces]: pick(own, names) } : {};
}
// An empty table and no table are the same choice. An account with only its own items has either.
function dropEmptyTables(config: Config) {
  const empty = itemTables.filter(key => object(config[key]) && !Object.keys(config[key]).length);
  for (const key of empty) delete config[key];
  return empty.length > 0;
}
function load<A extends Profile>(account: A, entry: string, owner: StateFileWriter, verify?: (account: A) => DirectoryIdentity, separated = true) {
  const { path, snapshot } = readProfileSettings(account, entry, owner, verify);
  const original = parseSettingsFile(path, snapshot?.bytes);
  if (account.provider === 'codex' && original.sqlite_home !== undefined) throw new Error('공통 대화 저장소를 사용하려면 이 계정의 사용자 지정 sqlite_home 설정을 먼저 정리하세요. 기존 설정은 보존했습니다.');
  const copied = separated || account.provider !== 'claude' ? {} : copiedMarketplaces(original, path, snapshot, entry);
  const value = replaceItems(original, copied);
  return { path, snapshot, original, value, copied: Object.keys(copied[marketplaces] ?? {}), ...selectShared(account.provider, value) };
}
function selectShared(provider: Provider, value: Config) {
  const own = ownItems(value), shared = project(provider, replaceItems(value, own));
  dropEmptyTables(shared);
  return { own, selected: splitProxy(shared) };
}
const preferenceKeys = ['theme', 'editorMode', 'verbose', 'autoCompactEnabled', 'preferredNotifChannel'];
type Shared = { state: Ledger; before: z.infer<typeof baselines> };
const defaultTheme = 'dark';
function readPreferences(account: Profile, { state, before }: Shared) {
  const root = directoryIdentity(usesDefaultClaudeProfile(account) ? dirname(account.directory) : account.directory);
  const path = join(root.path, '.claude.json'), snapshot = readFileSnapshot(root.path, path, true, preferenceLimit);
  const value = parseSettingsFile(path, snapshot?.bytes);
  const selected: Config = pick(value, preferenceKeys), common = state.defaults.claude, prior = before[account.id];
  // Claude removes its default theme from this file when it starts. That is not an edit, and an account
  // that joins or had another theme may name the default when the shared settings have none.
  if (common?.theme !== undefined && selected.theme === undefined && prior?.theme === fingerprint(defaultTheme)) selected.theme = defaultTheme;
  else if (common && common.theme === undefined && selected.theme === defaultTheme && (!prior || prior.theme)) delete selected.theme;
  return { root, path, snapshot, value, selected };
}
type Observed = Pick<ReturnType<typeof load>, 'original' | 'value' | 'own' | 'selected'>;
// An account that returns still has the exceptions it left.
const exceptionsOf = ({ before }: Shared, account: Profile) => exceptions(before[account.id] ?? before[formerId(account)]);
// What an account shares. Its own permissions and exceptions are left out.
function scoped<T>(ledger: Shared, account: Profile, values: Record<string, T>) {
  const shared = ledger.state.localPermissions?.includes(account.id) ? withoutPermissions(account.provider, values) : values, own = exceptionsOf(ledger, account);
  return own.length ? without(shared, own) : shared;
}
// The hashes an account should have, given the settings it does not share.
const visible = (shared: Shared, account: Profile, common: Config, own: Config, all: Record<string, string>) =>
  scoped(shared, account, Object.keys(own).length ? baseline(splitProxy(replaceItems(joinProxy(common), own))) : all);
const separated = ({ before }: Shared, { id }: Profile) => !!before[id]?.[separatedKey];
// Compares an account with the shared settings. A change is `elsewhere` if the shared value also changed since the account last took it.
function observe(shared: Shared, account: Profile, current: Observed, common: Config, original: Record<string, string>, hooks: boolean, awaitingPermissions = false) {
  const { provider } = account, prior = shared.before[account.id], actual = scoped(shared, account, current.selected);
  const observed = !awaitingPermissions && isDeepStrictEqual(actual, common) ? original : baseline(actual);
  const marks: Record<string, string> = exceptionMarks(exceptionsOf(shared, account));
  let keepHooks = false;
  if (hooks) {
    const count = unreadableHooks(current.value.hooks), known = prior?.[unreadableKey];
    // A shared hook that vanished while an unreadable one appeared was rewritten, not deleted.
    const held = prior && (heldKey in prior || prior.hooks === original.hooks) && observed.hooks !== prior.hooks && count > (known ? parseInt(known, 16) : 0)
      && hookList(common.hooks).some(hook => !hookList(actual.hooks).includes(hook));
    // Hooks shared while this account kept its own are not its edits. It takes them once it has none left.
    keepHooks = held || (!!prior && heldKey in prior && prior.hooks !== original.hooks && observed.hooks === undefined);
    if (held) {
      marks[heldKey] = hookMark(count);
      if (known) marks[unreadableKey] = known;
      if (prior.hooks) marks.hooks = prior.hooks;
    } else marks[unreadableKey] = hookMark(count);
  }
  const changes: { key: string; value: unknown; elsewhere: boolean }[] = [];
  if (!prior) return { actual, observed, marks, changes };
  const defaults = scoped(shared, account, original), expected = visible(shared, account, common, current.own, original);
  for (const key of new Set([...Object.keys(prior), ...Object.keys(observed)])) {
    if (isMark(key) || (key === 'hooks' && keepHooks)) continue;
    if (lastPart(prior, key) === observed[key]) continue;
    if (prior[key] && prior[key] !== defaults[key]) {
      if (!separated(shared, account) && matchesBaseline(prior[key], splitProxy(project(provider, current.original, namedCredential))[key], common[key])) continue;
      if (observed[key] && matchesEarlierBaseline(prior[key], actual[key], common[key])) { prior[key] = observed[key]; continue; }
      if (defaults[key] && matchesEarlierBaseline(prior[key], common[key], common[key])) prior[key] = defaults[key];
    }
    changes.push({
      key, value: splitProxy(replaceItems(joinProxy(actual), current.own, joinProxy(common)))[key],
      elsewhere: prior[key] !== defaults[key] && lastPart(prior, key) !== expected[key] && expected[key] !== observed[key],
    });
  }
  return { actual, observed, marks, changes };
}
// The preferences file has none of the tables that need a separate comparison.
const preferencesOnly = { original: {}, value: {}, own: {} };
// One level of a table, so that a choice shows the entries that differ.
function entries(name: string, shared: unknown, own: unknown): Difference['items'] {
  if (isDeepStrictEqual(shared, own)) return [];
  const sides = [shared, own];
  if (!sides.some(object) || !sides.every(side => side === undefined || object(side))) return [{ name, shared, own }];
  return [...new Set(sides.flatMap(side => Object.keys(side ?? {})))].map(item => ({ name: `${name}.${item}`, shared: itemOf(shared, item), own: itemOf(own, item) }))
    .filter(item => !isDeepStrictEqual(item.shared, item.own));
}
// Commands, prompts and permission rules are free text that can hold a credential. Only their names are shown.
const freeText = /command|prompt|instructions|args|notify|^(allow|deny|ask)$/i;
function displayed(name: string, value: unknown) {
  if (value === undefined || typeof value === 'boolean' || typeof value === 'number') return value === undefined ? undefined : String(value);
  const hidden = (value: unknown): boolean => Array.isArray(value) ? value.some(hidden) : object(value) && Object.entries(value).some(([key, item]) => freeText.test(key) || hidden(item));
  if (name.split('.').some(part => freeText.test(part)) || holdsCredential(value) || hidden(value)) return null;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > 200 ? text.slice(0, 199) + '…' : text;
}
type Difference = { key: string; names: string[]; items: { name: string; shared: unknown; own: unknown }[] };
export class SharedProfileSettings {
  private readonly writer: StateFileWriter;
  private readonly preferences: StateFileWriter;
  constructor(directory: string, readonly entry: string, private readonly verify?: (account: Account) => DirectoryIdentity, private readonly home = homedir()) { this.writer = new StateFileWriter(join(directory, 'shared-profile-settings.json')); this.preferences = new StateFileWriter(join(directory, 'shared-claude-preferences.json')); }
  // Preparing work reads and writes the settings of several accounts, so commands and the app do it one at a time.
  inTurn<T>(run: () => T, current?: () => void) { return this.writer.inTurn(run, current); }
  // `starting` finds the other settings that stop the same launch, so that one message lists them all.
  validate(account: Account, starting?: () => string[]) {
    const current = load(account, this.entry, this.writer, this.verify);
    if (starting) {
      const found = this.differences(this.ledger(this.writer, true), account, current).flatMap(({ names }) => names), files = found.length ? [current.path] : [];
      const preferences = this.ledger(this.preferences, true);
      if (preferences.state.defaults[account.provider]) {
        const { path, selected } = readPreferences(account, preferences);
        const names = this.differences(preferences, account, { ...preferencesOnly, selected }).flatMap(item => item.names);
        if (names.length) { found.push(...names); files.push(path); }
      }
      if (found.length) throw differentSettings([...new Set([...starting(), ...found])], files);
    }
    return current.snapshot?.digest ?? null;
  }
  // Whether a start of this account would leave every display setting of Claude as it is.
  preferencesShared(account: Account) {
    if (account.provider !== 'claude') return true;
    const shared = this.ledger(this.preferences, true), common = shared.state.defaults.claude;
    if (!common || !shared.before[account.id]) return false;
    const own = exceptionsOf(shared, account);
    return isDeepStrictEqual(without(readPreferences(account, shared).selected, own), without(common, own));
  }
  // The settings that stop an account until the user chooses a value.
  private differences(shared: Shared, account: Profile, current: Observed): Difference[] {
    const { provider } = account, { state, before } = shared;
    if (!state.defaults[provider]) return [];
    const common = { ...splitProxy(state.defaults[provider]) }, fields = permissionFields(provider);
    if (state.permissionsPending?.includes(provider) && !state.localPermissions?.includes(account.id)) Object.assign(common, pick(current.selected, fields));
    const { actual, changes } = observe(shared, account, current, common, baseline(common), provider === 'claude' && current.value !== preferencesOnly.value);
    if (before[account.id]) return changes.filter(({ elsewhere }) => elsewhere).map(({ key, value }) => ({ key, names: [key], items: entries(key, common[key], value) }));
    const own = ownChoices(account, this.home, common, actual, before), groups = new Map<string, string[]>();
    // Permissions are chosen as a whole, because a mixture could be one that neither side had.
    for (const { key, item } of joinSettings(account, common, own, before).differing) {
      const group = fields.includes(key) ? 'permissions' : key;
      groups.set(group, [...groups.get(group) ?? [], item]);
    }
    return [...groups].map(([key, names]) => ({
      key, names, items: key === 'permissions' ? fields.flatMap(field => entries(field, common[field], own[field]))
        : entries(key, common[key], own[key]).filter(({ name }) => names.some(item => item === key || item === name || item.startsWith(name + '.'))),
    }));
  }
  private open<A extends Profile>(writer: StateFileWriter, shared: Shared, account: A, verify: (account: A) => DirectoryIdentity): Observed & { path: string } {
    verifyDirectory(verify(account));
    return writer === this.writer ? load(account, this.entry, writer, verify, separated(shared, account)) : { ...preferencesOnly, ...pick(readPreferences(account, shared), ['path', 'selected']) as { path: string; selected: Config } };
  }
  // Every value that a stopped account can be given. The stamp also covers values that are not returned.
  // An account that cannot be compared is reported in `failures` and does not hide the others.
  conflicts<A extends Profile>(accounts: A[], verify: (account: A) => DirectoryIdentity) {
    const conflicts = new Map<string, SettingsConflict>(), stamps: string[] = [], failures = new Map<string, unknown>();
    for (const writer of [this.writer, this.preferences]) {
      const shared = this.ledger(writer, true);
      for (const account of accounts) {
        if (!shared.state.defaults[account.provider]) continue;
        let found: Difference[], path: string;
        try { const current = this.open(writer, shared, account, verify); path = current.path; found = this.differences(shared, account, current); }
        catch (error) { failures.set(account.id, error); continue; }
        for (const { key, items } of found) {
          const id = this.conflictId(writer, account.provider, key);
          const conflict = conflicts.get(id) ?? { id, provider: account.provider, file: basename(path), separable: true, shared: [], accounts: [] };
          for (const { name, shared: value } of items) if (!conflict.shared.some(item => item.name === name)) conflict.shared.push({ name, value: displayed(name, value) });
          conflict.accounts.push({ id: account.id, values: items.map(({ name, own }) => ({ name, value: displayed(name, own) })) });
          conflicts.set(id, conflict); stamps.push(id, account.id, fingerprint(items));
        }
      }
    }
    return { conflicts: [...conflicts.values()], stamp: fingerprint(stamps), failures };
  }
  private conflictId(writer: StateFileWriter, provider: Provider, key: string) { return `${provider}:${writer === this.writer ? 'settings' : 'preferences'}:${key}`; }
  // Records the user's choices. Files take them at the next launch, which keeps a backup of the replaced file.
  settle<A extends Profile>(accounts: A[], choices: SettingsChoices, verify: (account: A) => DirectoryIdentity) {
    for (const writer of [this.writer, this.preferences]) {
      const shared = this.ledger(writer), { state, before, save } = shared;
      let settled = false;
      for (const account of accounts) {
        const { id, provider } = account;
        if (!state.defaults[provider]) continue;
        const current = this.open(writer, shared, account, verify), found = this.differences(shared, account, current);
        const chosen = (key: string) => choices[this.conflictId(writer, provider, key)];
        // An account joins with all of its settings, so it waits until each of them has a choice.
        if (!found.length || found.some(({ key }) => !chosen(key))) continue;
        settled = true;
        const common = { ...splitProxy(state.defaults[provider]) }, fields = permissionFields(provider);
        const { actual, observed, marks, changes } = observe(shared, account, current, common, baseline(common), provider === 'claude' && writer === this.writer);
        const share = (key: string, value: unknown) => {
          recordRemoved(before, provider, key, common[key], value);
          if (value === undefined) delete common[key]; else common[key] = value;
        };
        const kept = new Set(found.filter(({ key }) => chosen(key) === 'each').flatMap(({ key }) => key === 'permissions' || fields.includes(key) ? fields : [key]));
        if (before[id]) for (const { key, value, elsewhere } of changes) {
          if (!elsewhere) continue;
          if (chosen(key) === id) share(key, value);
          rebase(before[id], key, observed[key]); delete before[id][partOf(key)];
        } else {
          const own = without(ownChoices(account, this.home, common, actual, before), [...kept]);
          const { joined } = joinSettings(account, common, own, before, key => chosen(key) === id);
          const permissions = chosen('permissions') && pick(chosen('permissions') === id ? own : common, fields);
          const next = permissions ? { ...without(joined, fields), ...permissions } : joined;
          for (const key of new Set([...Object.keys(common), ...Object.keys(next)])) if (!isDeepStrictEqual(next[key], common[key])) share(key, next[key]);
          before[id] = { ...observed, ...marks }; delete before[formerId(account)];
        }
        for (const key of kept) {
          delete before[id][key]; delete before[id][partOf(key)];
          if (!fields.includes(key)) before[id][exceptionOf(key)] = hookMark(1);
        }
        if (fields.some(key => kept.has(key))) state.localPermissions = [...new Set([...state.localPermissions ?? [], id])];
        state.defaults[provider] = joinProxy(common);
      }
      if (settled) save();
    }
  }
  // Ends the exceptions of an account. Its files take the shared values at the next launch.
  follow<A extends Profile>(account: A, verify: (account: A) => DirectoryIdentity) {
    for (const writer of [this.writer, this.preferences]) {
      const shared = this.ledger(writer), prior = shared.before[account.id], own = exceptions(prior);
      if (!own.length) continue;
      const observed = baseline(this.open(writer, shared, account, verify).selected);
      for (const key of own) { delete prior[exceptionOf(key)]; rebase(prior, key, observed[key]); }
      shared.save();
    }
  }
  // The marketplaces this account keeps for itself, and the names that an earlier version copied here.
  ownMarketplaces(account: Account, verify = this.verify): { own: Config; copied: string[] } {
    const separated = !!this.read(this.writer).state.baselines?.[account.id]?.[separatedKey];
    const { own, copied } = load(account, this.entry, this.writer, verify, separated);
    return { own: own[marketplaces] as Config | undefined ?? {}, copied };
  }
  prepareDetach(accounts: PortableProfile[], portableRoots: Partial<Record<Provider, string>>, verify: (account: PortableProfile) => DirectoryIdentity) {
    const warnings: { accountId: string; field: string }[] = [];
    const changes = accounts.map(account => {
      const root = verify(account); verifyDirectory(root);
      const path = join(account.directory, account.provider === 'claude' ? 'settings.json' : 'config.toml');
      const snapshot = readFileSnapshot(account.directory, path, true, PROFILE_SETTINGS_BYTES);
      const value = parseSettingsFile(path, snapshot?.bytes);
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
  // Separation wrote this storage location. Any other value belongs to the user.
  private separatedStorage(account: Account, verify?: (account: Account) => DirectoryIdentity) {
    const file = readProfileSettings(account, this.entry, this.writer, verify);
    return { ...file, value: parseSettingsFile(file.path, file.snapshot?.bytes) };
  }
  hasOwnStorage(account: Account, separated: string, verify: (account: Account) => DirectoryIdentity) {
    const { value } = this.separatedStorage(account, verify);
    return value.sqlite_home !== undefined && value.sqlite_home !== separated;
  }
  releaseStorage(account: Account, separated: string, verify = this.verify) {
    const { path, snapshot, value } = this.separatedStorage(account, verify);
    if (!snapshot || value.sqlite_home !== separated) return;
    delete value.sqlite_home;
    prepareFilePublication(account.directory, path, Buffer.from(editCodex(snapshot.bytes, value)), snapshot, [], this.entry, 'config').publish();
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
  private read(writer: StateFileWriter): { bytes: Buffer | null; state: Ledger } {
    const bytes = writer.read(legacyLimit);
    return { bytes, state: bytes ? parseSharedSettings(writer.file, bytes) : { version: 1, defaults: {}, applied: {} } };
  }
  // Starts a damaged ledger over from the settings files, which are only read. `joined` accounts shared their settings. A setting
  // stays shared if all of them have it. Any other one is recorded as not shared, so its account is asked before it reaches the others.
  rebuild<A extends Profile>(name: string, damaged: Buffer, accounts: A[], joined: A[], verify: (account: A) => DirectoryIdentity) {
    const writer = [this.writer, this.preferences].find(({ file }) => basename(file) === name)!, before: z.infer<typeof baselines> = {};
    const state: Ledger = { version: 1, defaults: {}, applied: {}, baselines: before }, providers: Provider[] = writer === this.writer ? ['claude', 'codex'] : ['claude'];
    for (const provider of providers) {
      const values = joined.filter(account => account.provider === provider).map(account => {
        try {
          verifyDirectory(verify(account));
          if (writer === this.preferences) return readPreferences(account, { state, before }).selected;
          const file = profileSettingsSnapshot(account);
          return selectShared(provider, file ? parseSettingsFile(file.relative, file.bytes) : {}).selected;
        } catch { return; } // Its launch reports the reason. Without its settings, nothing counts as shared by all.
      });
      if (!values.length) continue;
      const names = writer === this.writer ? [...keys[provider], proxyKey] : preferenceKeys, common = commonValues(values, names, permissionFields(provider));
      state.defaults[provider] = joinProxy(common);
      for (const name of names) if (!Object.hasOwn(common, name) && values.some(item => !item || Object.hasOwn(item, name))) recordRemoved(before, provider, name, null, undefined);
    }
    for (const account of accounts) if (account.owned && providers.includes(account.provider)) before[formerId(account)] = {};
    replaceDamaged(writer.file, damaged, JSON.stringify(schema.parse(state)) + '\n');
  }
  // Removes the credentials that earlier versions shared. The accounts still have them.
  private separate(state: Ledger, before: z.infer<typeof baselines>) {
    let changed = false;
    for (const provider of ['claude', 'codex'] as const) {
      const common = state.defaults[provider], own = ownItems(common ?? {});
      if (!common || !Object.keys(own).length) continue;
      const clean = replaceItems(common, own), earlier = splitProxy(common), next = baseline(splitProxy(clean));
      for (const key of Object.keys(earlier)) {
        if (fingerprint(earlier[key]) === next[key]) continue;
        for (const prior of Object.values(before)) if (prior[key] && matchesBaseline(prior[key], earlier[key], earlier[key])) rebase(prior, key, next[key]);
      }
      state.defaults[provider] = clean; changed = true;
    }
    for (const [id, applied] of Object.entries(state.applied)) {
      const own = ownItems(applied);
      if (Object.keys(own).length) { state.applied[id] = replaceItems(applied, own); changed = true; }
    }
    return changed;
  }
  private ledger(writer: StateFileWriter, inspecting = false) {
    let { bytes, state } = this.read(writer), original = bytes;
    let dirty = false;
    const before = state.baselines ??= {};
    const separated = writer === this.writer && this.separate(state, before);
    if (separated) original = Buffer.from(JSON.stringify(state) + '\n');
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
    // Earlier versions recorded empty tables.
    let emptied = false;
    for (const common of Object.values(state.defaults)) emptied = dropEmptyTables(common) || emptied;
    for (const prior of Object.values(before)) for (const key of itemTables) if (prior[key] === fingerprint({})) { delete prior[key]; emptied = true; }
    const migrate = dirty || separated || emptied || Object.keys(state.applied).length > 0;
    if (dirty && original && !inspecting) this.retain('state', writer.file, original);
    state.applied = {};
    const save = () => {
      const next = checkSettingsSize(Buffer.from(JSON.stringify(schema.parse(state)) + '\n'), ledgerLimit);
      if (!bytes?.equals(next)) { writer.write(next, bytes); bytes = next; }
    };
    if (migrate && !inspecting) save();
    return { state, before, save };
  }
  forget(account: Pick<Account, 'id' | 'provider' | 'owned'>) {
    const { id, owned } = account, former = formerId(account);
    for (const writer of [this.writer, this.preferences]) {
      const { state, before, save } = this.ledger(writer), prior = before[id], local = state.localPermissions?.includes(id);
      if (!prior && !local && !state.sharedNative?.includes(id)) continue;
      // Its folder still has what it kept for itself.
      if (prior) before[former] = owned ? exceptionMarks(exceptions(prior)) : prior;
      delete before[id];
      state.localPermissions = [...state.localPermissions?.filter(candidate => candidate !== id && candidate !== former) ?? [], ...(local ? [former] : [])];
      state.sharedNative = state.sharedNative?.filter(candidate => candidate !== id);
      save();
    }
  }
  // Before an account returns to its folder. Versions through 0.3.32 left no record when they took an account off the list.
  reclaim(account: Pick<Account, 'id' | 'provider' | 'owned'>) {
    const former = formerId(account);
    for (const writer of account.provider === 'claude' ? [this.writer, this.preferences] : [this.writer]) {
      const { state, before, save } = this.ledger(writer);
      if (account.owned) before[former] ??= {};
      if (state.localPermissions?.includes(former)) state.localPermissions.push(account.id);
      if (before[former]) save();
    }
  }
  localAccounts() {
    const { state } = this.read(this.writer), settings = new Map<string, string[]>();
    for (const values of [state.baselines, this.read(this.preferences).state.baselines]) for (const [id, prior] of Object.entries(values ?? {})) {
      const own = exceptions(prior);
      if (own.length) settings.set(id, [...settings.get(id) ?? [], ...own]);
    }
    return {
      settings,
      permissions: new Set(state.localPermissions),
      hooks: new Set(Object.entries(state.baselines ?? {}).filter(([, values]) => heldKey in values).map(([id]) => id)),
    };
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
  // Returns the marketplaces it removed because an earlier version copied them here from another account.
  sync(accounts: Account[], account: Account, verify: (account: Account) => DirectoryIdentity, workspace: DirectoryIdentity) {
    verifyDirectory(verify(account)); verifyDirectory(workspace);
    const { state, before, save } = this.ledger(this.writer);
    const workspacePath = join(workspace.path, account.provider === 'claude' ? 'settings.json' : 'config.toml');
    let previous = readFileSnapshot(workspace.path, workspacePath, true, PROFILE_SETTINGS_BYTES);
    if (account.provider === 'claude' && previous) {
      const value = parseSettingsFile(workspacePath, previous.bytes);
      const safe = sanitizeHooks(value);
      if (!isDeepStrictEqual(value, safe)) {
        this.retain('workspace', workspacePath, previous.bytes); verifyDirectory(workspace);
        prepareFilePublication(workspace.path, workspacePath, checkSettingsSize(Buffer.from(JSON.stringify(safe, null, 2) + '\n')), previous, [], this.entry, 'config').publish();
        previous = readFileSnapshot(workspace.path, workspacePath, false, PROFILE_SETTINGS_BYTES);
      }
    }
    const { provider } = account;
    const local = new Set(state.localPermissions);
    const shared: Shared = { state, before };
    const seed = state.defaults[provider] ? undefined : load(account, this.entry, this.writer, verify, separated(shared, account));
    const common = { ...splitProxy(seed ? scoped(shared, account, seed.selected) : state.defaults[provider]!) };
    const wasPending = state.permissionsPending?.includes(provider) ?? false;
    let awaitingPermissions = seed ? local.has(account.id) : wasPending;
    let firstObservation = false;
    const participating = accounts.filter(a => a.provider === provider && (a.owned || a.id === account.id || state.sharedNative?.includes(a.id)));
    const edits = new Map<string, unknown>(), conflicting = new Set<string>(), original = baseline(common);
    const profiles: Array<{ account: Account; root: DirectoryIdentity; digest?: string; own: Config; copied: string[]; current: Record<string, string>; marks: Record<string, string> }> = [];
    for (const candidate of participating) {
      let current: ReturnType<typeof load>, root: DirectoryIdentity;
      try { root = verify(candidate); verifyDirectory(root); current = load(candidate, this.entry, this.writer, verify, separated(shared, candidate)); }
      catch (error) { if (candidate.id === account.id) throw error; continue; }
      if (seed && candidate.id === account.id && seed.snapshot?.digest !== current.snapshot?.digest)
        throw new Error('확인 이후 CLI 설정이 변경되었습니다. 기존 파일을 보존했습니다. 다시 시도하세요.');
      if (awaitingPermissions && !local.has(candidate.id)) {
        for (const [key, value] of Object.entries(pick(current.selected, permissionFields(provider)))) {
          common[key] = value;
          original[key] = fingerprint(value);
        }
        awaitingPermissions = false;
      }
      const { actual, observed, marks, changes } = observe(shared, candidate, current, common, original, provider === 'claude', awaitingPermissions);
      profiles.push({ account: candidate, root, digest: current.snapshot?.digest, own: current.own, copied: current.copied, current: observed, marks });
      // Save the observed values before any publication. Otherwise a retry after a
      // partial failure can mistake an intervening edit for a first-time import.
      if (!before[candidate.id]) {
        // The account of the first launch supplies the shared settings. Every later one joins them.
        if (!seed) {
          const latest = { ...common };
          for (const [key, value] of edits) if (value === undefined) delete latest[key]; else latest[key] = value;
          const { joined, differing } = joinSettings(candidate, latest, ownChoices(candidate, this.home, latest, actual, before), before);
          if (differing.length) throw different(differing, current.path);
          for (const [key, value] of Object.entries(joined)) if (!isDeepStrictEqual(value, latest[key])) edits.set(key, value);
        }
        before[candidate.id] = { ...observed, ...marks }; firstObservation = true; delete before[formerId(candidate)];
        continue;
      }
      for (const { key, value, elsewhere } of changes) {
        if (elsewhere || edits.has(key) && !isDeepStrictEqual(edits.get(key), value)) conflicting.add(key); else edits.set(key, value);
      }
    }
    if (conflicting.size) throw editedApart(conflicting);
    for (const [key, value] of edits) {
      recordRemoved(before, provider, key, common[key], value);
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
    const removed: string[] = [];
    try {
      for (const item of profiles) {
        const { id } = item.account, own = exceptions(before[id]), held = heldKey in item.marks;
        const desired = without(local.has(id) ? isolated : defaults, own);
        const target = { ...visible(shared, item.account, common, item.own, defaults) };
        // A shared profile that extends one of the account's own items becomes its own item once it is there.
        const kept = visible(shared, item.account, common, ownItems(withItems(joinProxy(common), item.own)), defaults);
        const parts = Object.keys(desired).filter(key => desired[key] !== kept[key]);
        const next = { ...desired, ...Object.fromEntries(parts.map(key => [partOf(key), kept[key] ?? noPart])), ...item.marks, [separatedKey]: hookMark(1) };
        if (held) { if (item.current.hooks === undefined) delete target.hooks; else target.hooks = item.current.hooks; }
        if (item.copied.length || !isDeepStrictEqual(item.current, target)) {
          verifyDirectory(verify(item.account)); verifyDirectory(item.root);
          const current = load(item.account, this.entry, this.writer, verify, separated(shared, item.account));
          if (current.snapshot?.digest !== item.digest) throw new Error('확인 이후 CLI 설정이 변경되었습니다. 기존 파일을 보존했습니다. 다시 시도하세요.');
          current.value = replaceItems(current.value, current.own);
          for (const key of keys[provider]) {
            if (local.has(id) && permissionKeys[provider].includes(key)) continue;
            if (held && key === 'hooks') continue;
            if (own.includes(key)) {
              // The proxy in this table is a permission, which the account can still share.
              if (key === 'features' && !local.has(id)) current.value = joinProxy({ ...without(splitProxy(current.value), [proxyKey]), ...pick(common, [proxyKey]) });
              continue;
            }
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
          current.value = withItems(current.value, current.own);
          const serialized = checkSettingsSize(Buffer.from(provider === 'claude' ? JSON.stringify(current.value, null, 2) + '\n' : editCodex(current.snapshot?.bytes, current.value)));
          prepareFilePublication(item.account.directory, current.path, serialized, current.snapshot, [], this.entry, 'config').publish();
          removed.push(...item.copied);
        }
        if (!isDeepStrictEqual(before[id], next)) { before[id] = next; pending = true; }
      }
    } finally { if (pending) save(); }
    if (!previous?.bytes.equals(contents)) prepareFilePublication(workspace.path, workspacePath, contents, previous, [], this.entry, 'config').publish();
    if (provider === 'claude') this.syncPreferences(participating, account, verify);
    verifyDirectory(verify(account)); verifyDirectory(workspace);
    return removed;
  }
  private syncPreferences(accounts: Account[], account: Account, verify: (account: Account) => DirectoryIdentity) {
    const { state, before, save } = this.ledger(this.preferences);
    const profiles = accounts.filter(a => a.provider === 'claude').flatMap(a => {
      try {
        verify(a);
        const { root, path, snapshot, selected } = readPreferences(a, { state, before });
        return [{ account: a, root, path, digest: snapshot?.digest, ...preferencesOnly, selected }];
      } catch(error) {if(a.id===account.id)throw error;return [];}
    });
    const common=structuredClone(state.defaults.claude??profiles.find(p=>p.account.id===account.id)!.selected), edits=new Map<string,unknown>();
    const initial = baseline(common);
    let firstObservation = false;
    const conflicting = new Set<string>();
    for (const item of profiles) {
      const { actual, observed, marks, changes } = observe({ state, before }, item.account, item, common, initial, false);
      if (!before[item.account.id]) {
        if (state.defaults.claude) {
          const latest = { ...common, ...Object.fromEntries(edits) };
          const { joined, differing } = joinSettings(item.account, latest, ownChoices(item.account, this.home, latest, actual, before), before);
          if (differing.length) throw different(differing, item.path);
          for (const [key, value] of Object.entries(joined)) if (value !== undefined && !isDeepStrictEqual(value, common[key])) edits.set(key, value);
        }
        before[item.account.id] = { ...observed, ...marks }; firstObservation = true; delete before[formerId(item.account)];
        continue;
      }
      for (const { key, value, elsewhere } of changes) {
        if (elsewhere || edits.has(key) && !isDeepStrictEqual(edits.get(key), value)) conflicting.add(key); else edits.set(key, value);
      }
    }
    if (conflicting.size) throw editedApart(conflicting);
    for (const [key, value] of edits) {
      recordRemoved(before, 'claude', key, common[key], value);
      if (value === undefined) delete common[key]; else common[key] = value;
    }
    if (!state.defaults.claude || edits.size || firstObservation) { state.defaults.claude = common; save(); }
    const desired = edits.size ? baseline(common) : initial;
    let pending = false;
    try {
      for (const item of profiles) {
        const own = exceptions(before[item.account.id]), shared = without(common, own);
        if (!isDeepStrictEqual(without(item.selected, own), shared)) {
          verifyDirectory(verify(item.account)); verifyDirectory(item.root);
          const { snapshot, value } = readPreferences(item.account, { state, before });
          if (snapshot?.digest !== item.digest) throw new Error('확인 이후 CLI 설정이 변경되었습니다. 기존 파일을 보존했습니다. 다시 시도하세요.');
          for (const key of preferenceKeys) if (!own.includes(key)) { if (Object.hasOwn(common,key)) value[key] = common[key]; else delete value[key]; }
          const bytes = checkSettingsSize(Buffer.from(JSON.stringify(value,null,2)+'\n'), preferenceLimit);
          prepareFilePublication(item.root.path,item.path,bytes,snapshot,[],this.entry,'config').publish();
        }
        const next = { ...without(desired, own), ...pick(before[item.account.id], own.map(exceptionOf)) as Record<string, string> };
        if (!isDeepStrictEqual(before[item.account.id], next)) { before[item.account.id] = next; pending = true; }
      }
    } finally { if (pending) save(); }
  }
}
