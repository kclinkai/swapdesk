import { createHash } from 'node:crypto';
import { checkSettingsSize, CLI_SETTINGS_LEDGER, decodeProfileSettings, differentSettings, editedApart, formerId, readProfileSettings } from './profile-settings';
import { join, dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { editCodex, parseCodex, settingsTable as object } from './codex-config';
import type { Account, Provider } from '../shared/types';
import type { CliValues } from '../shared/cli-values';
import { cliSettingsSchema, providerCliValuesSchema, type CliSettingsState, type CliSettingsView, type SettingsChoices, type SettingsConflict } from '../shared/cli-settings';
import { StateFileWriter } from './state-file';
import { directoryIdentity, prepareFilePublication, verifiedConfigPublication, verifyDirectory, type DirectoryIdentity } from './file-publication';
import { errorMessage } from './system-error';

const mappings: Record<Provider, Partial<Record<keyof CliValues, string[]>>> = {
  claude: { model: ['model'], effort: ['effortLevel'], language: ['language'], promptCacheTtl: ['promptCacheTtl'], subagentPromptCacheTtl: ['subagentPromptCacheTtl'] },
  codex: { model: ['model'], effort: ['model_reasoning_effort'], maxThreads: ['agents', 'max_concurrent_threads_per_session'], maxDepth: ['agents', 'max_depth'], defaultSubagentModel: ['agents', 'default_subagent_model'], defaultSubagentEffort: ['agents', 'default_subagent_reasoning_effort'] },
};
function extract(provider: Provider, config: Record<string, unknown>, typedToml = false) {
  const values: CliValues = {}, unsupported = new Set<string>();
  for (const [key, path] of Object.entries(mappings[provider])) {
    let value: unknown = config;
    for (const part of path) value = object(value) ? value[part] : undefined;
    if (provider === 'codex' && key === 'maxThreads' && value === undefined && object(config.agents)) value = config.agents.max_threads;
    if (value !== undefined) {
      if (typedToml && typeof value === 'number') { unsupported.add(key); continue; }
      if (typeof value === 'bigint') value = Number(value);
      if (providerCliValuesSchema.safeParse({ provider, values: { [key]: value } }).success) Object.assign(values, { [key]: value });
      else unsupported.add(key);
    }
  }
  return { values, unsupported };
}
function put(config: Record<string, unknown>, path: string[], value: unknown) {
  let cursor = config;
  for (const part of path.slice(0, -1)) {
    if (cursor[part] !== undefined && !object(cursor[part])) throw new Error('프로필의 설정 형식이 올바르지 않습니다. 기존 파일을 확인하세요.');
    cursor[part] ??= {}; cursor = cursor[part] as Record<string, unknown>;
  }
  if (value === undefined) delete cursor[path.at(-1)!]; else cursor[path.at(-1)!] = value;
}
export type SettingsProfile = Pick<Account, 'id' | 'provider' | 'owned' | 'directory' | 'name'>;
function profile(account: SettingsProfile, { path, snapshot }: ReturnType<typeof readProfileSettings>) {
  let config: unknown;
  try { config = snapshot ? account.provider === 'claude' ? JSON.parse(decodeProfileSettings(snapshot.bytes)) : parseCodex(decodeProfileSettings(snapshot.bytes)) : {}; }
  catch { throw new Error('프로필 설정을 읽을 수 없습니다. 기존 설정 파일을 확인하세요.'); }
  if (!object(config)) throw new Error('프로필 설정은 객체여야 합니다.');
  if (account.provider === 'codex' && config.profile !== undefined) throw new Error('이 프로필의 Codex profile 선택자를 CLI에서 정리한 뒤 다시 적용하세요.');
  if (account.provider === 'codex' && object(config.agents) && config.agents.max_threads !== undefined && config.agents.max_concurrent_threads_per_session !== undefined) throw new Error('Codex 동시 에이전트 수의 이전 키와 현재 키가 함께 있습니다. CLI 설정에서 하나로 정리하세요.');
  return { path, snapshot, config, ...extract(account.provider, config, account.provider === 'codex') };
}
export function assertCliSettingsSupport(provider: Provider, values: CliValues, version?: string) {
  providerCliValuesSchema.parse({ provider, values });
  if (provider !== 'claude' || values.promptCacheTtl === undefined && values.subagentPromptCacheTtl === undefined) return;
  const match = version?.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match || Number(match[1]) < 2 || Number(match[1]) === 2 && (Number(match[2]) < 1 || Number(match[2]) === 1 && Number(match[3]) < 242)) throw new Error('캐시 기간 설정에는 Claude Code 2.1.242 이상이 필요합니다. CLI를 업데이트하고 다시 찾으세요.');
}
const ledgerBytes = 32 * 1024 * 1024;
const eligible = (state: CliSettingsState, account: SettingsProfile) => account.owned || !!state.sharedNative?.includes(account.id);
const unsupportedSettings = '이 앱에서 표현할 수 없는 기존 설정 값이 있습니다. 원본을 보존했으니 CLI 설정에서 확인하세요.';
const edited = () => new Error('프로필 설정이 직접 변경되었습니다. 공통 설정에서 현재 값을 계정 예외로 유지하거나 원래 값으로 정리하세요.');
// Values removed from the common ones, kept like an account so that earlier versions can read the ledger.
const removedId: Record<Provider, string> = { claude: '00000000-0000-4000-8000-000000000001', codex: '00000000-0000-4000-8000-000000000002' };
function recordRemoved(state: CliSettingsState, provider: Provider, before: CliValues, after: CliValues) {
  const id = removedId[provider];
  const removed = Object.fromEntries(Object.entries({ ...state.applied[id]?.values, ...before }).filter(([key]) => !Object.hasOwn(after, key)));
  if (Object.keys(removed).length) state.applied[id] = { provider, values: removed, originals: {} }; else delete state.applied[id];
}
function copyOverrides(state: CliSettingsState, from: string, to: string) {
  if (state.overrides[from]) state.overrides[to] = state.overrides[from]; else delete state.overrides[to];
  state.explicitOverrides = [...state.explicitOverrides?.filter(id => id !== to) ?? [], ...(state.explicitOverrides?.includes(from) ? [to] : [])];
}
// A separate account that returns to its folder has a record without values until it joins again.
const returns = (state: CliSettingsState, account: SettingsProfile) => account.owned && !!state.applied[formerId(account)];
// Values unchanged since the default account last shared them follow the common ones when it joins again.
function followed(state: CliSettingsState, account: SettingsProfile, values: CliValues) {
  const former = state.applied[formerId(account)]?.values ?? {};
  return (Object.keys(former) as Array<keyof CliValues>).filter(key => isDeepStrictEqual(values[key], former[key]));
}
// What an account that has not joined yet would lose. A value the common ones never had is added to them instead, unless the
// account returns to its folder, because it may have kept that value for itself.
function differences(state: CliSettingsState, account: SettingsProfile, values: CliValues) {
  const { id, provider } = account;
  if (!state.sharedProviders?.includes(provider) || state.applied[id]) return [];
  const former = followed(state, account, values);
  const effective: CliValues = { ...state.defaults[provider], ...state.overrides[id] }, removed = state.applied[removedId[provider]]?.values ?? {};
  return (Object.keys(values) as Array<keyof CliValues>).filter(key => !former.includes(key) && (returns(state, account) || Object.hasOwn(effective, key) || Object.hasOwn(removed, key)) && !isDeepStrictEqual(values[key], effective[key]));
}
const different = (provider: Provider, keys: Array<keyof CliValues>, path: string) => differentSettings(keys.map(key => mappings[provider][key]!.join('.')), [path]);
type Unsettled = { account: SettingsProfile; key: keyof CliValues; value: CliValues[keyof CliValues] };
const conflictId = (provider: Provider, key: keyof CliValues) => `${provider}:cli:${key}`;
// Values that stop an account until the user chooses one.
function unsettled(state: CliSettingsState, accounts: SettingsProfile[], observed: ReadonlyMap<string, Pick<ObservedProfile, 'values' | 'unsupported'>>) {
  const found: Unsettled[] = [], edits = new Map<string, (Unsettled & { elsewhere: boolean })[]>();
  for (const account of accounts) {
    const current = observed.get(account.id), prior = state.applied[account.id];
    if (!current || state.pending?.[account.id] || !state.sharedProviders?.includes(account.provider)) continue;
    if (!prior) { found.push(...differences(state, account, current.values).map(key => ({ account, key, value: current.values[key] }))); continue; }
    for (const key of new Set([...Object.keys(prior.values), ...Object.keys(current.values)]) as Set<keyof CliValues>) {
      const value = current.values[key], common = state.defaults[account.provider][key];
      if (Object.hasOwn(state.overrides[account.id] ?? {}, key) || current.unsupported.has(key) || isDeepStrictEqual(value, prior.values[key]) || isDeepStrictEqual(value, common)) continue;
      const id = conflictId(account.provider, key);
      edits.set(id, [...edits.get(id) ?? [], { account, key, value, elsewhere: !isDeepStrictEqual(common, prior.values[key]) }]);
    }
  }
  for (const rows of edits.values()) if (rows.some(row => row.elsewhere || !isDeepStrictEqual(row.value, rows[0].value))) found.push(...rows);
  return found;
}
function conflicts(state: CliSettingsState, found: Unsettled[]) {
  const result = new Map<string, SettingsConflict>();
  for (const { account: { id, provider }, key, value } of found) {
    const name = mappings[provider][key]!.join('.'), common = state.defaults[provider][key];
    const text = (item: typeof value) => [{ name, value: item === undefined ? undefined : String(item) }];
    const conflict = result.get(conflictId(provider, key)) ?? { id: conflictId(provider, key), provider, file: provider === 'claude' ? 'settings.json' : 'config.toml', separable: true, shared: text(common), accounts: [] };
    conflict.accounts.push({ id, values: text(value) });
    // An exception holds a value. It cannot say that the setting is missing.
    if (value === undefined) conflict.separable = false;
    result.set(conflict.id, conflict);
  }
  return [...result.values()];
}
function checkExplicitOverrides(state: CliSettingsState, id: string, current: CliValues) {
  const overrides = state.overrides[id];
  if (!overrides || !state.explicitOverrides?.includes(id)) return;
  for (const key of Object.keys(overrides) as Array<keyof CliValues>) {
    if (current[key] !== overrides[key]) throw edited();
  }
}
type CheckedLedger = { state: CliSettingsState; bytes: Buffer };
type Ledger = { state: CliSettingsState; bytes: Buffer | null };
type FirstApplication = { identity: DirectoryIdentity; current: ReturnType<typeof profile>; ledger: Ledger };
type ObservedProfile = { values: CliValues; unsupported: Set<string>; customSqlite: boolean };
// Work preparation validates the entire profile, including settings outside
// the shared model fields. A missing file is also a specific observation.
function verifyValidated(file: ReturnType<typeof readProfileSettings>, digest?: string | null) {
  if (digest !== undefined && (file.snapshot?.digest ?? null) !== digest) throw new Error('확인 이후 CLI 설정이 변경되었습니다. 기존 파일을 보존했습니다. 다시 시도하세요.');
}
const observation = (current: Pick<ObservedProfile, 'values' | 'unsupported'>) => createHash('sha256').update(JSON.stringify([current.values, [...current.unsupported]])).digest('hex');
export class CliSettings {
  private readonly writer: StateFileWriter;
  private lastInspection?: Pick<CliSettingsView, 'revision' | 'observations'>;
  constructor(directory: string, readonly entry?: string) { this.writer = new StateFileWriter(join(directory, CLI_SETTINGS_LEDGER)); }
  private readProfile<A extends SettingsProfile>(account: A, root: (account: A) => DirectoryIdentity, claim: () => void, validatedDigest?: string | null) {
    const file = readProfileSettings(account, this.entry, this.writer, root, claim);
    verifyValidated(file, validatedDigest);
    return profile(account, file);
  }
  private observeProfiles<A extends SettingsProfile>(root?: (account: A) => DirectoryIdentity, claim?: () => void, beforeChange?: () => void) {
    // Read and verify every file. Keep only the last observed values per CLI
    // for this pass. Publication always needs its own snapshot and parsed config.
    const prior: Partial<Record<Provider, { digest: string; observed: ObservedProfile }>> = {};
    return (account: A, validatedDigest?: string | null) => {
      const file = readProfileSettings(account, this.entry, this.writer, root, claim, beforeChange);
      verifyValidated(file, validatedDigest);
      const digest = file.snapshot?.digest, last = prior[account.provider];
      if (digest && last?.digest === digest) {
        const { values, unsupported, customSqlite } = last.observed;
        return { values: { ...values }, unsupported: new Set(unsupported), customSqlite };
      }
      const { values, unsupported, config } = profile(account, file);
      const observed = { values, unsupported, customSqlite: config.sqlite_home !== undefined };
      if (digest) prior[account.provider] = { digest, observed };
      return observed;
    };
  }
  private read(checked?: CheckedLedger) {
    const bytes = this.writer.read(ledgerBytes);
    if (bytes && checked?.bytes.equals(bytes)) return { state: checked.state, bytes };
    let state: CliSettingsState;
    try { state = bytes ? cliSettingsSchema.parse(JSON.parse(decodeProfileSettings(bytes))) : { version: 1, revision: 0, defaults: { claude: {}, codex: {} }, overrides: {}, applied: {} }; }
    catch { throw new Error('공통 설정 기록을 읽을 수 없습니다. 파일을 보존한 뒤 상태 폴더에서 확인하세요.'); }
    for (const provider of ['claude', 'codex'] as const) providerCliValuesSchema.parse({ provider, values: state.defaults[provider] });
    return { state, bytes };
  }
  private save(state: CliSettingsState, bytes: Buffer | null, claim: () => void) {
    const next = checkSettingsSize(Buffer.from(JSON.stringify(cliSettingsSchema.parse(state)) + '\n'), ledgerBytes);
    claim();
    this.writer.write(next, bytes, { beforeReplace: claim, verified: claim });
    return next;
  }
  forget(account: Pick<Account, 'id' | 'provider' | 'owned'>, unregister?: () => void) {
    const { id, provider, owned } = account, former = formerId(account);
    return this.writer.withFileLockSync(claim => {
      // Do not let a concurrent launcher publish settings for an account
      // between removal from the registry and removal from this ledger.
      if (unregister) { claim(); unregister(); }
      const { state, bytes } = this.read();
      if (!state.applied[id] && !state.pending?.[id] && !state.overrides[id] && !state.explicitOverrides?.includes(id) && !state.sharedNative?.includes(id)) return;
      // An exception was the user's choice for this account. It is not a common value to follow later.
      const values = Object.fromEntries(Object.entries(state.applied[id]?.values ?? {}).filter(([key]) => !Object.hasOwn(state.overrides[id] ?? {}, key)));
      if (!owned && state.applied[id] && state.sharedProviders?.includes(provider)) state.applied[former] = { provider, values, originals: {} };
      copyOverrides(state, id, former);
      delete state.applied[id]; delete state.pending?.[id]; delete state.overrides[id];
      state.explicitOverrides = state.explicitOverrides?.filter(candidate => candidate !== id);
      state.sharedNative = state.sharedNative?.filter(candidate => candidate !== id);
      state.revision++; this.save(state, bytes, claim);
    });
  }
  // Before an account returns to its folder. Versions through 0.3.32 left no record when they took an account off the list.
  reclaim(account: Pick<Account, 'id' | 'provider' | 'owned'>) {
    return this.writer.withFileLockSync(claim => {
      const { state, bytes } = this.read(), former = formerId(account);
      if (!account.owned && !state.overrides[former]) return;
      copyOverrides(state, former, account.id);
      if (account.owned) state.applied[former] = { provider: account.provider, values: {}, originals: {} };
      state.revision++; this.save(state, bytes, claim);
    });
  }
  initialValues(provider: Provider, config: Record<string, unknown>, version?: string) {
    const { values, unsupported } = extract(provider, config), { state } = this.read();
    if (unsupported.size) throw new Error(unsupportedSettings);
    assertCliSettingsSupport(provider, { ...values, ...state.defaults[provider] }, version);
    return values;
  }
  seedDefaults(provider: Provider, values: CliValues) {
    return this.writer.withFileLockSync(claim => {
      const { state, bytes } = this.read();
      if (state.sharedProviders?.includes(provider) || !Object.keys(values).length || Object.keys(state.defaults[provider]).length) return;
      state.defaults[provider] = values;
      state.revision++; this.save(state, bytes, claim);
    });
  }
  prepareShared<A extends SettingsProfile>(accounts: A[], account: A, root: (account: A) => DirectoryIdentity, cli?: { version?: string; selectedOnly?: boolean; validatedDigest?: string | null; wait?: boolean }, beforeChange?: () => void) {
    return this.writer.withFileLockSync(lock => {
      // The permission is checked once, before the first mutation, outside
      // any pending-to-applied publication that must finish as a unit.
      const authorize = () => { beforeChange?.(); beforeChange = undefined; };
      const claim = () => { authorize(); lock(); };
      let { state, bytes } = this.read();
      verifyDirectory(root(account));
      const peers = accounts.filter(candidate => candidate.provider === account.provider);
      const candidates = cli?.selectedOnly ? [account] : peers.filter(candidate => candidate.id === account.id || eligible(state, candidate));
      const expected = (candidate: A) => candidate.id === account.id ? cli?.validatedDigest : undefined;
      // A crash may have occurred between the native publication and its final ledger update.
      for (const candidate of candidates) if (state.pending?.[candidate.id]) {
        verifyDirectory(root(candidate));
        bytes = this.recover(candidate, this.readProfile(candidate, root, claim, expected(candidate)), state, bytes, claim);
      }
      let changed = false;
      if (!account.owned && !eligible(state, account)) {
        (state.sharedNative ??= []).push(account.id);
        changed = true;
      }
      const firstSharing = !state.sharedProviders?.includes(account.provider);
      const checked = new Map<string, ObservedProfile>();
      const changedProfiles = new Map<string, string>();
      let selected: string | null | undefined;
      if (firstSharing) {
        const current = this.readProfile(account, root, claim, cli?.validatedDigest);
        if (current.unsupported.size) throw new Error(unsupportedSettings);
        checkExplicitOverrides(state, account.id, current.values);
        selected = current.snapshot?.digest ?? null;
        const defaults = state.defaults[account.provider], before = { ...defaults };
        for (const key of Object.keys(mappings[account.provider]) as Array<keyof CliValues>) {
          if (state.explicitOverrides?.includes(account.id) && Object.hasOwn(state.overrides[account.id] ?? {}, key)) continue;
          if (Object.hasOwn(current.values, key)) Object.assign(defaults, { [key]: current.values[key] });
          else if (Object.hasOwn(state.applied[account.id]?.values ?? {}, key)) delete defaults[key];
        }
        recordRemoved(state, account.provider, before, defaults);
        state.sharedProviders = [...state.sharedProviders ?? [], account.provider];
        for (const candidate of peers) {
          const prior = state.applied[candidate.id], excepted = !!state.overrides[candidate.id];
          if (!state.explicitOverrides?.includes(candidate.id)) delete state.overrides[candidate.id];
          delete state.applied[candidate.id];
          // The app wrote these common values here. They are not the account's own when it joins later.
          if (prior && !excepted && !candidates.includes(candidate)) state.applied[candidate.id] = { ...prior, originals: {} };
        }
      } else {
        const edits = new Map<keyof CliValues, unknown>(), conflicting = new Set<string>(), observe = this.observeProfiles(root, claim);
        for (const candidate of candidates) {
          const prior = state.applied[candidate.id];
          if (!prior && candidate.id !== account.id) continue;
          let current: ObservedProfile;
          try { verifyDirectory(root(candidate)); current = observe(candidate, expected(candidate)); }
          catch (error) { if (candidate.id === account.id) throw error; continue; }
          if (!prior) {
            if (returns(state, candidate)) continue;
            const known = { ...state.applied[removedId[account.provider]]?.values, ...state.defaults[account.provider], ...state.overrides[candidate.id] };
            for (const key of Object.keys(current.values) as Array<keyof CliValues>) if (!Object.hasOwn(known, key) && !edits.has(key)) edits.set(key, current.values[key]);
            continue;
          }
          for (const key of current.unsupported) {
            if (Object.hasOwn(prior.values, key) && !Object.hasOwn(state.overrides[candidate.id] ?? {}, key)) {
              throw new Error(`${candidate.name}: 기존 공통 설정(${key}) 값을 해석할 수 없습니다. 원본을 보존했습니다.`);
            }
          }
          if (!current.unsupported.size && isDeepStrictEqual(prior.values, current.values)) {
            checked.set(candidate.id, current);
            continue;
          }
          changedProfiles.set(candidate.id, observation(current));
          for (const key of new Set([...Object.keys(prior.values), ...Object.keys(current.values)]) as Set<keyof CliValues>) {
            if (Object.hasOwn(state.overrides[candidate.id] ?? {}, key) || isDeepStrictEqual(current.values[key], prior.values[key])) continue;
            const common = state.defaults[account.provider][key];
            if ((!isDeepStrictEqual(common, prior.values[key]) && !isDeepStrictEqual(common, current.values[key])) ||
              (edits.has(key) && !isDeepStrictEqual(edits.get(key), current.values[key]))) { conflicting.add(mappings[account.provider][key]!.join('.')); continue; }
            // Persist only the accepted keys as the comparison point for a retry.
            // Dropping the baseline would make a later edit look like a new profile.
            const value = current.values[key];
            edits.set(key, value);
            if (value === undefined) delete prior.values[key]; else Object.assign(prior.values, { [key]: value });
          }
        }
        if (conflicting.size) throw editedApart(conflicting);
        if (edits.size) {
          const defaults = Object.fromEntries(Object.entries({ ...state.defaults[account.provider], ...Object.fromEntries(edits) }).filter(([, value]) => value !== undefined));
          recordRemoved(state, account.provider, state.defaults[account.provider], defaults);
          state.defaults[account.provider] = defaults;
          changed = true;
        }
      }
      if (cli) {
        for (const candidate of candidates) {
          const effective = { ...state.defaults[account.provider], ...state.overrides[candidate.id] };
          assertCliSettingsSupport(account.provider, effective, cli.version);
        }
      }
      if (firstSharing && bytes) {
        const backup = new StateFileWriter(join(dirname(this.writer.file), 'cli-settings-before-sharing.json'));
        if (!backup.read(ledgerBytes)) {
          claim();
          backup.write(bytes, null, { beforeReplace: claim, verified: claim });
        }
      }
      if (selected !== undefined) {
        state.revision++;
        this.applyFirstShare(candidates, account, selected, root, claim, state, bytes);
        return { checked, firstSharing, revision: state.revision };
      }
      if (changed) { state.revision++; this.save(state, bytes, claim); }
      for (const candidate of candidates) {
        const effective = { ...state.defaults[account.provider], ...state.overrides[candidate.id] };
        const current = checked.get(candidate.id);
        if (isDeepStrictEqual(current?.values, effective)) continue;
        checked.delete(candidate.id);
        try {
          // The native publication probe also belongs on the writing pass.
          authorize();
          const observed = current ? observation(current) : changedProfiles.get(candidate.id);
          this.applyProfile(candidate, root, claim, { observed, validatedDigest: expected(candidate) });
        } catch (error) { if (candidate.id === account.id) throw error; }
      }
      return { checked, firstSharing, revision: state.revision };
    }, cli?.wait);
  }
  private applyFirstShare<A extends SettingsProfile>(candidates: A[], account: A, selected: string | null,
    root: (account: A) => DirectoryIdentity, claim: () => void, state: CliSettingsState, bytes: Buffer | null) {
    // Commit matching profiles together. Finish each native publication before
    // inspecting the next profile so later edits cannot be overwritten on retry.
    claim();
    let batch: Ledger | undefined = { state, bytes };
    const flush = () => {
      if (!batch) return;
      this.save(batch.state, batch.bytes, claim);
      batch = undefined;
    };
    const provider = account.provider;
    const intended = (candidate: A, source = state) => providerCliValuesSchema.parse({
      provider, values: { ...source.defaults[provider], ...source.overrides[candidate.id] },
    }).values;
    // The selected profile supplied the defaults. Record its baseline before
    // consulting peers and check it again before the caller starts work.
    for (const candidate of [account, ...candidates.filter(peer => peer.id !== account.id)]) {
      let identity: DirectoryIdentity, current: ReturnType<typeof profile>, values: CliValues;
      try {
        identity = root(candidate);
        verifyDirectory(identity);
        current = this.readProfile(candidate, root, claim);
        if (candidate === account && (current.snapshot?.digest ?? null) !== selected) throw edited();
        values = intended(candidate);
      } catch (error) { if (candidate === account) throw error; continue; }
      const matches = !current.unsupported.size && isDeepStrictEqual(current.values, values);
      if (!matches) flush();
      const ledger: Ledger = batch ?? this.read();
      const live = ledger.state;
      if (live.revision !== state.revision || !live.sharedProviders?.includes(provider) || !eligible(live, candidate) ||
          live.pending?.[candidate.id] || live.applied[candidate.id] ||
          (live !== state && !isDeepStrictEqual(values, intended(candidate, live)))) throw edited();
      if (matches) {
        batch = ledger;
        live.applied[candidate.id] = { provider, values, originals: {} };
        continue;
      }
      try { this.applyProfile(candidate, root, claim, { first: { identity, current, ledger } }); }
      catch (error) { if (candidate === account) throw error; }
    }
    flush();
    verifyDirectory(root(account));
    const confirmed = this.readProfile(account, root, claim);
    if (confirmed.unsupported.size || !isDeepStrictEqual(confirmed.values, intended(account))) throw edited();
  }
  effective(account: Account) {
    const { state } = this.read();
    return { revision: state.revision, values: eligible(state, account) ? { ...state.defaults[account.provider], ...state.overrides[account.id] } : {} };
  }
  refreshShared<A extends SettingsProfile>(accounts: A[], active: Partial<Record<Provider,string>>, root: (account: A) => DirectoryIdentity, cli?: Record<Provider, { version?: string }>, beforeChange?: () => void) {
    const { state } = this.read(), failures = new Map<Provider, unknown>(), checked = new Map<string, ObservedProfile>();
    for (const provider of new Set(state.sharedProviders ?? [])) {
      const peers = accounts.filter(a => a.provider === provider && eligible(state, a));
      const joined = peers.filter(a => state.applied[a.id]), candidates = joined.length ? joined : peers;
      const selected = candidates.find(a => a.id === active[provider]) ?? candidates[0];
      if (!selected) continue;
      try { for (const [id, profile] of this.prepareShared(accounts, selected, root, cli?.[provider], beforeChange).checked) checked.set(id, profile); }
      catch (error) { failures.set(provider, error); }
    }
    return { failures, checked };
  }
  inspect<A extends SettingsProfile>(accounts: A[], root?: (account: A) => DirectoryIdentity, remember = true, checked?: ReadonlyMap<string, ObservedProfile>, beforeChange?: () => void): CliSettingsView {
    return this.inspectProfiles(accounts, root, remember, checked, undefined, beforeChange);
  }
  private inspectProfiles<A extends SettingsProfile>(accounts: A[], root?: (account: A) => DirectoryIdentity, remember = true, checked?: ReadonlyMap<string, ObservedProfile>, claim?: () => void, beforeChange?: () => void): CliSettingsView {
    const { state } = this.read(), observations: Record<string,string> = {}, seen = new Map<string, ObservedProfile>();
    const observe = this.observeProfiles(root, claim, beforeChange);
    const rows = accounts.map(account => {
      const shared = eligible(state, account) && !!state.sharedProviders?.includes(account.provider);
      const effective = { ...state.defaults[account.provider], ...state.overrides[account.id] };
      let applied = false, error: string | undefined, workspaceError: string | undefined;
      if (!eligible(state, account)) {
        error = '이 계정으로 작업을 시작하면 로그인은 유지하고 공통 설정과 대화 저장소를 연결합니다.';
        if (state.sharedProviders?.includes(account.provider)) try { seen.set(account.id, observe(account)); } catch { /* The first launch reports it. */ }
      } else try {
        let current = checked?.get(account.id);
        if (!current) {
          if (root) verifyDirectory(root(account));
          current = observe(account);
        }
        observations[account.id] = observation(current);
        seen.set(account.id, current);
        if (shared && account.provider === 'codex' && current.customSqlite) workspaceError = '공통 대화 저장소를 사용하려면 이 계정의 사용자 지정 sqlite_home 설정을 먼저 정리하세요. 기존 설정은 보존했습니다.';
        applied = !current.unsupported.size && !state.pending?.[account.id] && (!state.applied[account.id] || isDeepStrictEqual(state.applied[account.id].values, effective))
          && Object.entries(effective).every(([key, value]) => isDeepStrictEqual(current.values[key as keyof CliValues], value));
        const differing = differences(state, account, current.values);
        if (differing.length) applied = false;
        if (current.unsupported.size) error = unsupportedSettings;
        else if (differing.length) error = different(account.provider, differing, join(account.directory, account.provider === 'claude' ? 'settings.json' : 'config.toml')).message;
        else if (!applied) error = '프로필에 적용되지 않은 값이 있습니다. 다시 적용하거나 계정별 예외를 확인하세요.';
      } catch (failure) { error = errorMessage(failure); }
      return { id: account.id, provider: account.provider, name: account.name, owned: account.owned, shared, overrides: state.overrides[account.id] ?? {}, effective, current: seen.get(account.id)?.values, applied, ...(error ? { error } : {}), ...(workspaceError ? { workspaceError } : {}) };
    });
    const view = { revision: state.revision, defaults: state.defaults, accounts: rows, observations, conflicts: conflicts(state, unsettled(state, accounts, seen)) };
    if (remember) this.remember(view);
    return view;
  }
  remember(view: CliSettingsView) {
    this.lastInspection = { revision: view.revision, observations: { ...view.observations } };
  }
  observedAt(revision: number) {
    if (this.lastInspection?.revision === revision) return { ...this.lastInspection.observations };
  }
  updateDirectory() {
    const directory = directoryIdentity(dirname(this.writer.file));
    this.writer.assertRoot();
    return directory;
  }
  // The names of the settings that will stop this account's launch.
  differing(account: SettingsProfile) {
    const { state } = this.read();
    return unsettled(state, [account], new Map([[account.id, this.observeProfiles()(account)]])).map(({ key }) => mappings[account.provider][key]!.join('.'));
  }
  // Records the user's choices. The next launch or inspection writes them to the files.
  settle<A extends SettingsProfile>(accounts: A[], choices: SettingsChoices, root: (account: A) => DirectoryIdentity) {
    return this.writer.withFileLockSync(claim => {
      const { state, bytes } = this.read(), observed = new Map<string, Pick<ObservedProfile, 'values' | 'unsupported'>>();
      for (const account of accounts) try { verifyDirectory(root(account)); observed.set(account.id, this.readProfile(account, root, claim)); } catch { /* Its own status reports it. */ }
      const before = structuredClone(state.defaults), found = unsettled(state, accounts, observed);
      const chosen = ({ account, key }: Unsettled) => choices[conflictId(account.provider, key)];
      for (const account of accounts) {
        const { id, provider } = account, rows = found.filter(row => row.account.id === id), current = observed.get(id)?.values;
        if (!current || !rows.length || rows.some(row => !chosen(row))) continue;
        const defaults = state.defaults[provider], prior = state.applied[id];
        const put = (values: CliValues, key: keyof CliValues, value: unknown) => { if (value === undefined) delete values[key]; else Object.assign(values, { [key]: value }); };
        // An account that joins adds the values that the common ones never had.
        if (!prior && !returns(state, account)) for (const key of Object.keys(current) as Array<keyof CliValues>)
          if (!Object.hasOwn({ ...state.applied[removedId[provider]]?.values, ...defaults, ...state.overrides[id] }, key)) put(defaults, key, current[key]);
        for (const { key, value } of rows) {
          const choice = chosen({ account, key, value });
          if (choice === id) put(defaults, key, value);
          if (choice === 'each') {
            put(state.overrides[id] ??= {}, key, value);
            state.explicitOverrides = [...new Set([...state.explicitOverrides ?? [], id])];
          } else delete state.overrides[id]?.[key];
          if (prior) put(prior.values, key, value);
        }
        if (!prior) state.applied[id] = { provider, values: { ...current }, originals: {} };
      }
      for (const provider of ['claude', 'codex'] as const) if (!isDeepStrictEqual(before[provider], state.defaults[provider])) recordRemoved(state, provider, before[provider], state.defaults[provider]);
      state.revision++; this.save(state, bytes, claim);
    });
  }
  update<A extends SettingsProfile>(accounts: A[], provider: Provider, values: CliValues, expected: number, root: (account: A) => DirectoryIdentity, version?: string, applyAll = false, accountId?: string, adoptCurrent = false, observations?: Record<string, string>, check?: () => void) {
    return this.writer.withFileLockSync(claim => {
      if (!adoptCurrent || !accountId) assertCliSettingsSupport(provider, values, version);
      const { state, bytes } = this.read();
      if (state.revision !== expected) throw new Error('공통 설정이 변경되었습니다. 최신 값을 불러온 뒤 다시 저장하세요.');
      let seen = observations ?? this.observedAt(expected);
      const observed = (account: A) => {
        if (seen && !Object.hasOwn(seen, account.id)) throw new Error('처음 설정을 불러올 때 확인하지 못한 계정입니다. 최신 값을 불러온 뒤 다시 저장하세요.');
        return seen?.[account.id];
      };
      const checkedProfile = (account: A) => {
        const digest = observed(account);
        verifyDirectory(root(account));
        const current = this.readProfile(account, root, claim);
        if (digest && digest !== observation(current)) throw edited();
        return current;
      };
      const targets = accounts.filter(a => a.provider === provider && eligible(state, a) && (!accountId || a.id === accountId));
      const failures = new Map<string, string>();
      if (accountId) {
        const account = targets[0];
        if (!account) throw new Error('이 계정으로 작업을 시작해 공통 작업 공간을 먼저 연결하세요.');
        const current = checkedProfile(account);
        if (adoptCurrent && current.unsupported.size) throw new Error(unsupportedSettings);
        if (adoptCurrent && state.pending?.[accountId]) {
          if (!observed(account)) throw edited();
          this.reconcilePending(account, current, state, claim, true);
        }
        seen ??= { [accountId]: observation(current) };
        // An account that has not joined yet shares every value that already matches the common one.
        const joining = state.sharedProviders?.includes(provider) && !state.applied[accountId];
        const kept = Object.entries(current.values).filter(([key, value]) => !joining || !isDeepStrictEqual(value, state.defaults[provider][key as keyof CliValues]));
        state.overrides[accountId] = adoptCurrent ? Object.fromEntries(kept) : values;
        assertCliSettingsSupport(provider, { ...state.defaults[provider], ...state.overrides[accountId] }, version);
        state.explicitOverrides = [...new Set([...state.explicitOverrides ?? [], accountId])];
        if (adoptCurrent) {
          // Record exactly what the user accepted, even if a later edit stops application.
          // An unshared profile restores these values when the override is cleared.
          const originals = state.sharedProviders?.includes(provider) ? {} : current.values;
          state.applied[accountId] = { provider, values: current.values, originals };
        }
      } else {
        if (applyAll) {
          const keys = Object.keys(values) as Array<keyof CliValues>;
          for (const account of targets) {
            const overrides = state.overrides[account.id];
            if (!overrides || !keys.some(key => Object.hasOwn(overrides, key))) continue;
            try {
              checkedProfile(account);
              for (const key of keys) delete overrides[key];
            } catch (failure) { failures.set(account.id, errorMessage(failure)); }
          }
        }
        if (state.sharedProviders?.includes(provider)) recordRemoved(state, provider, state.defaults[provider], values);
        state.defaults[provider] = values;
      }
      check?.();
      state.revision++; this.save(state, bytes, claim);
      // Consume the previous result before each attempt. A failed publication can
      // mutate the parsed state while leaving the bytes on disk unchanged.
      let checked: CheckedLedger | undefined;
      for (const account of targets) {
        const prior = checked;
        checked = undefined;
        if (failures.has(account.id)) continue;
        try {
          checked = this.applyProfile(account, root, claim, {
            observed: observed(account), checked: prior, editingOverride: accountId === account.id,
            replace: accountId === account.id ? Object.keys(mappings[provider]) : applyAll ? Object.keys(values) : undefined,
          }).unchanged;
        }
        catch (failure) { failures.set(account.id, errorMessage(failure)); }
      }
      const view = this.inspectProfiles(accounts, root, false, undefined, claim);
      for (const account of view.accounts) if (failures.has(account.id)) { account.applied = false; account.error = failures.get(account.id); }
      return view;
    });
  }
  private recover(account: SettingsProfile, current: ReturnType<typeof profile>, state: CliSettingsState, bytes: Buffer | null, claim: () => void) {
    if (!this.reconcilePending(account, current, state, claim)) return bytes;
    return this.save(state, bytes, claim);
  }
  private reconcilePending(account: SettingsProfile, current: ReturnType<typeof profile>, state: CliSettingsState, claim: () => void, adopting = false) {
    const intent = state.pending?.[account.id];
    if (!intent) return false;
    claim();
    if (intent.provider !== account.provider) throw edited();
    if (current.snapshot?.digest === intent.after) {
      const publication = verifiedConfigPublication(current.snapshot, this.entry);
      if (!publication || (publication.previous?.digest ?? null) !== intent.before) throw edited();
      state.applied[account.id] = { provider: account.provider, values: intent.values, originals: intent.originals };
    } else if ((current.snapshot?.digest ?? null) !== intent.before) {
      // Only explicit adoption of freshly observed settings can supersede a
      // conflicting intent. The caller commits both changes in one ledger write.
      if (!adopting || !current.snapshot || !Object.keys(current.values).length) throw edited();
    }
    delete state.pending![account.id];
    return true;
  }
  // A new account's imported settings are a copy. The common ones replace them.
  apply(account: Account, root: (account: Account) => DirectoryIdentity, observed?: string) {
    return this.writer.withFileLockSync(claim => this.applyProfile(account, root, claim, { observed, replace: Object.keys(mappings[account.provider]) }).revision);
  }
  private applyProfile<A extends SettingsProfile>(account: A, root: (account: A) => DirectoryIdentity, claim: () => void,
    { observed, checked, first, validatedDigest, editingOverride, replace }: {
      observed?: string; checked?: CheckedLedger; first?: FirstApplication; validatedDigest?: string | null; editingOverride?: boolean; replace?: string[];
    } = {}): { revision: number; unchanged?: CheckedLedger } {
    let { state, bytes } = first?.ledger ?? this.read(checked);
    const unchanged = bytes && !state.pending?.[account.id] ? { state, bytes } : undefined;
    const effective = { ...state.defaults[account.provider], ...state.overrides[account.id] };
    const shared = state.sharedProviders?.includes(account.provider) ?? false;
    if (!eligible(state, account) || !shared && !Object.keys(effective).length && !state.applied[account.id] && !state.pending?.[account.id]) {
      return { revision: state.revision, unchanged };
    }
    providerCliValuesSchema.parse({ provider: account.provider, values: effective });
    const identity = first?.identity ?? root(account); verifyDirectory(identity);
    // A first-share comparison already holds the exact native snapshot. Its
    // digest and file identity must guard publication even across a ledger flush.
    const current = first?.current ?? this.readProfile(account, root, claim, validatedDigest);
    if (observed && observation(current) !== observed) throw edited();
    bytes = this.recover(account, current, state, bytes, claim);
    const previous = state.applied[account.id];
    // First sharing clears old application records, including those of deferred
    // peers. An exception alone is not consent to overwrite a newer local edit.
    if (shared && !previous && !editingOverride) checkExplicitOverrides(state, account.id, current.values);
    if (!first) {
      const differing = differences(state, account, current.values).filter(key => !replace?.includes(key));
      if (differing.length) throw different(account.provider, differing, current.path);
    }
    const originals = shared ? {} as CliValues : { ...previous?.originals };
    let changed = false, originalValues = current.values;
    const priorKeys = Object.keys(previous?.values ?? {}) as Array<keyof CliValues>;
    // Legacy publications may predate the explicit intent record.
    if (previous && priorKeys.some(key => !isDeepStrictEqual(current.values[key], previous.values[key]))) {
      const keys = [...new Set([...priorKeys, ...Object.keys(effective) as Array<keyof CliValues>])];
      if (!current.snapshot || keys.some(key => current.unsupported.has(key) || !isDeepStrictEqual(current.values[key], effective[key] ?? originals[key]))) throw edited();
      const publication = verifiedConfigPublication(current.snapshot, this.entry);
      if (!publication) throw edited();
      const old = publication.previous ? decodeProfileSettings(publication.previous.bytes) : undefined;
      const oldConfig = old === undefined ? {} : account.provider === 'claude' ? JSON.parse(old) : parseCodex(old);
      if (!object(oldConfig)) throw edited();
      originalValues = extract(account.provider, oldConfig, account.provider === 'codex').values;
      if (priorKeys.some(key => !isDeepStrictEqual(originalValues[key], previous.values[key]))) throw edited();
    }
    const former = previous ? [] : followed(state, account, current.values);
    const managed = shared && !previous ? Object.keys(current.values).filter(key => first || replace?.includes(key) || former.includes(key as keyof CliValues)) : priorKeys;
    for (const key of new Set([...managed, ...Object.keys(effective)]) as Set<keyof CliValues>) {
      if (current.unsupported.has(key)) throw new Error(unsupportedSettings);
      if (!shared && !Object.hasOwn(previous?.values ?? {}, key)) {
        delete originals[key];
        if (originalValues[key] !== undefined) Object.assign(originals, { [key]: originalValues[key] });
      }
      const value = Object.hasOwn(effective, key) ? effective[key] : originals[key];
      if (isDeepStrictEqual(current.values[key], value)) continue;
      if (account.provider === 'codex' && key === 'maxThreads' && object(current.config.agents)) delete current.config.agents.max_threads;
      put(current.config, mappings[account.provider][key]!, value);
      changed = true;
    }
    for (const key of Object.keys(originals) as Array<keyof CliValues>) if (!Object.hasOwn(effective, key)) delete originals[key];
    const applied = { provider: account.provider, values: effective, originals };
    if (changed) {
      const contents = checkSettingsSize(Buffer.from(account.provider === 'claude' ? JSON.stringify(current.config, null, 2) + '\n' : editCodex(current.snapshot?.bytes, current.config)));
      const publication = prepareFilePublication(account.directory, current.path, contents, current.snapshot, [], this.entry, 'config');
      (state.pending ??= {})[account.id] = { ...applied, before: current.snapshot?.digest ?? null, after: createHash('sha256').update(contents).digest('hex') };
      bytes = this.save(state, bytes, claim);
      claim();
      verifyDirectory(identity);
      publication.publish();
      claim();
      delete state.pending[account.id];
    } else if (isDeepStrictEqual(previous, applied)) return { revision: state.revision, unchanged };
    state.applied[account.id] = applied;
    delete state.applied[formerId(account)];
    this.save(state, bytes, claim); return { revision: state.revision };
  }
}
