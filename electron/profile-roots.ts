import { createHash } from 'node:crypto';
import { existsSync, realpathSync, lstatSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import * as z from 'zod';
import type { Account, Provider } from '../shared/types';
import { pendingResetFolderMismatch } from '../shared/reset-credits';
import { authenticateProfileRegistryPublicationHistory, directoryIdentity, prepareFilePublication, readFileSnapshot, rebindLegacyProfilePublications, rebindProfileRegistryPublicationHistory, unchangedSnapshot, verifyDirectory, type DirectoryIdentity, type FileSnapshot } from './file-publication';
import { inspectLegacyProfileVolumeRecovery, terminalFilesBinary } from './integration-files';
import { directoryVolumeIdentity, filesystemIdentityMatches, volumeIdentitySchema, type StableDirectoryIdentity } from './volume-identity';
import { identityCompatible, organizationChanged, sameResetEmail } from './domain';
import { claudeKeychainService } from './runtime';
import { errorMessage } from './system-error';
import { parseRecord } from './state-records';
import { replaceDamaged } from './state-file';

const bindingFields = { provider: z.enum(['claude', 'codex']), slug: z.string(), requested: z.string(), path: z.string(), ino: z.string().regex(/^\d+$/) };
const binding = z.union([
  z.object({ ...bindingFields, dev: z.string().regex(/^\d+$/) }).strict(),
  z.object({ ...bindingFields, volume: volumeIdentitySchema }).strict()
]);
const registry = z.object({ version: z.literal(1), roots: z.record(z.string().uuid(), binding) }).strict();
export const parseProfileRoots = (file: string, bytes: Uint8Array) => parseRecord(file, bytes, registry,
  `계정 폴더 등록 기록이 손상되었습니다. SwapDesk 창 위쪽 안내에서 원본을 보관하고 다시 만드세요: ${file}`);
const parseRegistry = (snapshot: FileSnapshot) => parseProfileRoots(join(snapshot.root.path, snapshot.relative), snapshot.bytes);
type ProfileLocation = Pick<Account, 'id' | 'provider' | 'slug' | 'directory' | 'owned'>;
// No folder has this identity. A record that was started over keeps it for each account that has not proved its folder yet.
const unproven = { dev: '0', ino: '0' };
export const unprovenProfile = (saved?: { ino: string }) => saved?.ino === unproven.ino;
export const unprovenReason = (account: Pick<Account, 'identity' | 'email'>) => account.identity?.trim() || account.email?.trim()
  ? '이 계정의 폴더인지 아직 확인하지 못했습니다. 계정 상세에서 ‘계정 폴더 다시 연결’을 열어 확인하세요.'
  : '저장된 로그인 정보가 없어 이 계정의 폴더인지 확인하지 못했습니다. 계정을 목록에서 제거한 뒤 다시 추가하세요. 폴더는 그대로 남습니다.';
function changedProfile(account: Account, saved: z.infer<typeof binding>, root: DirectoryIdentity) {
  if (unprovenProfile(saved)) return new Error(unprovenReason(account));
  if ((account.identity?.trim() || account.email?.trim()) &&
      saved.provider === account.provider && saved.slug === account.slug && saved.requested === root.requested)
    return new Error('등록한 계정 폴더가 변경되었습니다. 원본을 보존하세요. 직접 복원한 폴더라면 계정 상세에서 ‘계정 폴더 다시 연결’을 열어 확인하세요.');
  return new Error('등록한 계정 폴더가 변경되었습니다. 보존 원본을 확인하고 새 계정을 추가하세요.');
}
function profileDirectoryIdentity(account: ProfileLocation) {
  try { return directoryIdentity(account.directory); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      error.message = `계정 폴더를 찾을 수 없습니다. 원본 폴더를 다음 위치에 복원한 뒤 다시 시도하세요: ${account.directory}`;
    }
    throw error;
  }
}
export type ProfileGuard = (account: Account) => DirectoryIdentity;
export type ProfileRebind = { account: Account; revision: string; identity: RebindIdentity; confirmedFolder?: boolean };
type RebindIdentity = { connected: boolean; identity: string | null; email: string | null; organization?: Account['organization']; workspaceId?: string | null; subscription?: boolean };
function pendingDomainMatch(account: Account, current: RebindIdentity) {
  if (account.provider !== 'codex' || !account.pendingRedemption || !current.subscription || !current.identity?.trim()) return false;
  const workspace = account.usage.codexAccess?.accountId;
  if (workspace == null ? current.workspaceId !== null || current.identity !== current.email
    : !workspace.trim() || workspace !== current.workspaceId) return false;
  // An older email-only retry could save a changed domain spelling in identity alone.
  if (account.identity !== null && account.identity !== account.email &&
      (current.identity !== current.email || !sameResetEmail(account.identity, account.email))) return false;
  return sameResetEmail(account.email, current.email);
}
// A signed-out folder holds no other login. The caller may confirm it by the links and records kept for this account.
export function rebindRevision(revision: string, account: Account, current: RebindIdentity, confirmedFolder = false) {
  if (confirmedFolder && !current.connected && !account.pendingRedemption) return revision;
  const workspace = account.usage.codexAccess?.accountId;
  const exact = account.identity ? current.identity === account.identity : current.email === account.email;
  // A pending reset must not use the general login comparison to fold the email's local part.
  const promotion = account.provider === 'codex' && account.identity?.trim() && current.subscription && workspace?.trim() &&
    workspace === current.workspaceId && (!account.pendingRedemption || account.email === current.email) && identityCompatible(account, current);
  if (!current.connected || organizationChanged(account, current) || (!exact && !promotion && !pendingDomainMatch(account, current)))
    throw new Error(account.provider === 'codex' && account.pendingRedemption
      ? pendingResetFolderMismatch : '폴더의 로그인 계정이 원래 등록된 계정과 일치하지 않습니다. 기존 등록 기록을 보존했습니다.');
  // An email match alone does not pin the login ID reviewed for a pending reset.
  const pendingEmailMatch = account.provider === 'codex' && account.pendingRedemption && !account.identity;
  if (exact && !pendingEmailMatch) return revision;
  return createHash('sha256').update(JSON.stringify([revision, workspace, current.identity])).digest('hex');
}
type AccessIndex = { owners: Map<string, { id: string; directory: string } | null>; services: Map<string, Set<string>>; histories?: Set<string> };
function directoryKey(entry: { dev: string | bigint; ino: string | bigint }) {
  return `${entry.dev}:${entry.ino}`;
}

export class ProfileRoots {
  private readonly registryRoot: DirectoryIdentity;
  private readonly namespaces = new WeakMap<ProfileLocation, { path: string; service: string }>();
  private readonly confirmedRoots = new Map<string, DirectoryIdentity>();
  private readonly confirmedBindings = new Map<string, string>();
  private currentRegistry?: { stamp: string; value: z.infer<typeof registry> };
  private readCurrentRegistry() {
    this.assertRegistry();
    const path = join(this.directory, 'profile-roots.json'), identity = lstatSync(path, { bigint: true });
    const stamp = `${identity.dev}:${identity.ino}:${identity.size}:${identity.mtimeNs}:${identity.ctimeNs}:${identity.mode}`;
    if (this.currentRegistry?.stamp !== stamp) {
      const snapshot = readFileSnapshot(this.directory, path)!;
      const value = parseRegistry(snapshot);
      const after = lstatSync(path, { bigint: true });
      if (stamp !== `${after.dev}:${after.ino}:${after.size}:${after.mtimeNs}:${after.ctimeNs}:${after.mode}`) throw new Error('계정 폴더 등록 기록이 변경되었습니다. 계정을 새로고침하세요.');
      this.currentRegistry = { stamp, value };
    }
    this.assertRegistry();
    return this.currentRegistry.value;
  }
  // This only routes a new or changed binding back to the controller.
  // Every access still checks the live directory and registration.
  confirmedBinding(account: Account) {
    return this.confirmedBindings.get(account.id);
  }
  private remember(account: Account, root: DirectoryIdentity) {
    this.confirmedRoots.set(account.id, root);
    this.confirmedBindings.set(account.id, JSON.stringify(this.readCurrentRegistry().roots[account.id]));
  }
  constructor(readonly home: string, readonly directory: string, readonly entry: string, private readonly volumeBinary = terminalFilesBinary(entry)) { this.registryRoot = directoryIdentity(directory); }
  private assertRegistry() {
    const current = directoryIdentity(this.directory);
    if (current.path !== this.registryRoot.path || current.dev !== this.registryRoot.dev || current.ino !== this.registryRoot.ino) throw new Error('계정 폴더 등록 기록이 있는 폴더가 변경되었습니다. 원본을 보존하고 앱을 다시 시작하세요.');
  }
  access(account: Account, accounts: Account[]): DirectoryIdentity {
    return this.accessProfile(account, accounts);
  }
  private accessProfile(account: Account, accounts: Account[], index?: AccessIndex): DirectoryIdentity {
    if (account.owned) return this.verifyProfile(account, accounts, index);
    this.assertCredentialNamespace(account, accounts, index?.services);
    if (account.slug !== 'default' || resolve(account.directory) !== resolve(join(this.home, `.${account.provider}`))) throw new Error('추가한 원래 CLI 폴더를 확인할 수 없습니다. 계정 설정을 확인하세요.');
    return profileDirectoryIdentity(account);
  }
  verify(account: Account, accounts: Account[]): DirectoryIdentity {
    return this.verifyProfile(account, accounts);
  }
  private verifyProfile(account: Account, accounts: Account[], index?: AccessIndex): DirectoryIdentity {
    this.validate(account);
    this.assertCredentialNamespace(account, accounts, index?.services);
    const root = profileDirectoryIdentity(account);
    const registered = this.register(account, accounts, root, index);
    this.remember(account, registered);
    return registered;
  }
  private indexAccounts(accounts: ProfileLocation[]): AccessIndex {
    const owners: AccessIndex['owners'] = new Map(), services = new Map<string, Set<string>>();
    for (const account of accounts) {
      if (account.provider === 'claude') {
        const { path, service } = this.claudeNamespace(account), paths = services.get(service) ?? new Set();
        paths.add(path); services.set(service, paths);
      }
      // As for single-profile access, follow links and compare against the live directory.
      // Keep canonical paths for ambiguous entries that failed the identity lookup.
      try {
        const key = directoryKey(statSync(account.directory, { bigint: true }));
        owners.set(key, owners.has(key) ? null : { id: account.id, directory: account.directory });
      } catch {
        try { owners.set(realpathSync(account.directory), null); }
        catch { /* A missing profile cannot own a resolved directory. */ }
      }
    }
    return { owners, services };
  }
  // Build a fresh index for each synchronous pass. Never hold this guard across an await.
  accessBatch(accounts: Account[]): ProfileGuard {
    const index = this.indexAccounts(accounts);
    index.histories = new Set();
    return account => this.accessProfile(account, accounts, index);
  }
  private readIndex(accounts: ProfileLocation[]) {
    const { owners, services } = this.indexAccounts(accounts);
    let bindings: z.infer<typeof registry> | undefined;
    return { owners, services, readRegistry: () => bindings ??= this.readCurrentRegistry() };
  }
  currentAccessBatch(accounts: Account[]): ProfileGuard {
    const index = this.readIndex(accounts);
    return account => this.readCurrentAccess(account, accounts, index);
  }
  // Only a complete synchronous display pass can share the registry checks.
  // A change or an uncertain row requires the usual per-account diagnostics.
  checkDisplay(accounts: Account[]): 'confirmed' | 'changed' | { account: Account; error: string } {
    try {
      const members = accounts.map(account => ({ account, id: account.id, provider: account.provider, slug: account.slug, owned: account.owned, directory: account.directory }));
      const index = this.readIndex(accounts), bindings = index.readRegistry();
      const roots: DirectoryIdentity[] = [];
      for (const { account } of members) {
        try { roots.push(this.readCurrentAccess(account, accounts, index, bindings)); }
        catch (error) { return { account, error: errorMessage(error) }; }
      }
      if (accounts.length !== members.length) return 'changed';
      for (const [i, member] of members.entries()) {
        const account = accounts[i], root = roots[i];
        if (account !== member.account || account.id !== member.id || account.provider !== member.provider ||
            account.slug !== member.slug || account.owned !== member.owned || account.directory !== member.directory) return 'changed';
        const current = lstatSync(account.directory, { bigint: true });
        if (!current.isDirectory() || directoryKey(current) !== directoryKey(root)) return 'changed';
      }
      return this.readCurrentRegistry() === bindings ? 'confirmed' : 'changed';
    } catch { return 'changed'; }
  }
  // A resume source may have a valid binding before its first refresh. Never
  // enroll a new root or upgrade a legacy binding from this read-only path.
  registeredAccessBatch(accounts: ProfileLocation[], checked?: Map<string, string>): (account: ProfileLocation) => DirectoryIdentity {
    const index = this.readIndex(accounts), registered = new Map(accounts.map(account => [account.id, account]));
    return account => {
      const owner = registered.get(account.id);
      if (!owner || owner.provider !== account.provider || owner.slug !== account.slug || owner.owned !== account.owned || owner.directory !== account.directory)
        throw new Error('등록한 계정 폴더를 확인할 수 없습니다.');
      if (!account.owned || this.confirmedRoots.has(account.id)) return this.readCurrentAccess(account, accounts, index);
      this.validate(account);
      this.assertCredentialNamespace(account, accounts, index.services);
      const root = profileDirectoryIdentity(account);
      this.assertOwnership(account, accounts, root, index.owners);
      const binding = this.verifyBinding(account, root, index.readRegistry().roots[account.id]);
      checked?.set(account.id, binding);
      return root;
    };
  }
  // Removing an account keeps its folder and this registration. Only that same, unchanged folder can be connected again.
  removedProfiles(provider: Provider, accounts: ProfileLocation[]): (ProfileLocation & { root: DirectoryIdentity })[] {
    if (!existsSync(join(this.directory, 'profile-roots.json'))) return [];
    return Object.entries(this.readCurrentRegistry().roots).flatMap(([id, saved]) => {
      if (saved.provider !== provider || accounts.some(account => account.id === id)) return [];
      const profile = { id, provider, slug: saved.slug, directory: saved.requested, owned: true };
      try { return [{ ...profile, root: this.registeredAccessBatch([...accounts, profile])(profile) }]; }
      catch { return []; } // A folder that is gone, replaced, linked or unreadable is not offered. The window then shows the numbered name of the new one.
    });
  }
  private verifyBinding(account: ProfileLocation, root: DirectoryIdentity, saved?: z.infer<typeof binding>) {
    if (!saved || saved.provider !== account.provider || saved.slug !== account.slug || saved.requested !== root.requested || saved.path !== root.path || saved.ino !== root.ino)
      throw new Error('등록한 계정 폴더가 변경되었습니다. 보존 원본을 확인하고 계정을 새로고침하세요.');
    const current = 'volume' in saved ? { ...root, volume: directoryVolumeIdentity(root, this.volumeBinary) } : root;
    const binding = JSON.stringify(saved);
    if (!filesystemIdentityMatches(current, saved) || JSON.stringify(this.readCurrentRegistry().roots[account.id]) !== binding)
      throw new Error('계정 폴더 등록 기록이 변경되었습니다. 계정을 새로고침하세요.');
    verifyDirectory(root);
    return binding;
  }
  // The worker already checked ownership and namespaces in its live batch.
  // Only retain a binding that still matches the controller's own registry.
  confirmWorkerRegistration(account: Account, root: DirectoryIdentity) {
    this.validate(account);
    if (root.requested !== resolve(account.directory)) throw new Error('계정 등록 정보가 변경되었습니다. 다시 실행하세요.');
    this.verifyBinding(account, root, this.readCurrentRegistry().roots[account.id]);
    this.remember(account, root);
  }
  currentAccess(account: Account, accounts: Account[]): DirectoryIdentity {
    return this.readCurrentAccess(account, accounts);
  }
  private readCurrentAccess(account: ProfileLocation, accounts: ProfileLocation[], index?: AccessIndex & { readRegistry: () => z.infer<typeof registry> }, displayRegistry?: z.infer<typeof registry>): DirectoryIdentity {
    this.assertCredentialNamespace(account, accounts, index?.services);
    if (!account.owned) {
      if (account.slug !== 'default' || resolve(account.directory) !== resolve(join(this.home, `.${account.provider}`))) throw new Error('추가한 원래 CLI 폴더를 확인할 수 없습니다. 계정 설정을 확인하세요.');
      return profileDirectoryIdentity(account);
    }
    this.validate(account);
    if (!displayRegistry) this.assertRegistry();
    const root = profileDirectoryIdentity(account), confirmed = this.confirmedRoots.get(account.id);
    this.assertOwnership(account, accounts, root, index?.owners);
    if (!confirmed || root.requested !== confirmed.requested || root.path !== confirmed.path || root.dev !== confirmed.dev || root.ino !== confirmed.ino) throw new Error('등록한 계정 폴더를 다시 확인해야 합니다. 원본을 보존하고 계정을 새로고침하세요.');
    const saved = (displayRegistry ?? index?.readRegistry() ?? this.readCurrentRegistry()).roots[account.id];
    if (JSON.stringify(saved) !== this.confirmedBindings.get(account.id)) throw new Error('계정 폴더 등록 기록이 변경되었습니다. 계정을 새로고침하세요.');
    if (!saved || saved.provider !== account.provider || saved.slug !== account.slug || saved.requested !== root.requested || saved.path !== root.path || saved.ino !== root.ino || ('dev' in saved && saved.dev !== root.dev)) throw new Error('계정 폴더 등록 기록이 변경되었습니다. 계정을 새로고침하세요.');
    if (!displayRegistry) this.assertRegistry();
    verifyDirectory(root);
    return root;
  }
  validate(account: ProfileLocation): void {
    if (!account.owned || !/^[\p{L}\p{N}_-]+$/u.test(account.slug) || resolve(account.directory) !== resolve(join(this.home, `.${account.provider}-${account.slug}`))) throw new Error('등록한 계정 폴더를 확인할 수 없습니다. 새 계정을 추가하세요.');
  }
  hasBinding(account: Account): boolean {
    this.assertRegistry();
    const snapshot = readFileSnapshot(this.directory, join(this.directory, 'profile-roots.json'), true);
    this.assertRegistry();
    return !!(snapshot && parseRegistry(snapshot).roots[account.id]);
  }
  // True only for a folder at its registered path whose recorded identity no longer matches.
  moved(account: ProfileLocation) {
    if (!account.owned || !lstatSync(account.directory, { throwIfNoEntry: false })?.isDirectory() || !existsSync(join(this.directory, 'profile-roots.json'))) return false;
    const root = directoryIdentity(account.directory), saved = this.readCurrentRegistry().roots[account.id];
    return !!saved && saved.requested === root.requested &&
      !filesystemIdentityMatches('volume' in saved ? { ...root, volume: directoryVolumeIdentity(root, this.volumeBinary) } : root, saved);
  }
  // `damaged` holds the bytes of a record that can no longer say which folder was registered.
  inspectRebind(account: Account, accounts: Account[], confirmedFolder = false, damaged?: Buffer): { revision: string; root: StableDirectoryIdentity } {
    this.validate(account);
    this.assertCredentialNamespace(account, accounts);
    const found = profileDirectoryIdentity(account), root = { ...found, volume: directoryVolumeIdentity(found, this.volumeBinary) };
    this.assertOwnership(account, accounts, root);
    this.assertRegistry();
    const snapshot = damaged ? undefined : readFileSnapshot(this.directory, join(this.directory, 'profile-roots.json'), true);
    const bytes = damaged ?? snapshot?.bytes, saved = snapshot && parseRegistry(snapshot).roots[account.id];
    if (!bytes || !damaged && !saved) throw new Error('이 계정의 폴더는 등록 기록에 없습니다. 계정을 새로고침하면 지금 폴더를 등록합니다.');
    if (saved && (saved.provider !== account.provider || saved.slug !== account.slug || saved.requested !== root.requested)) throw new Error('원래 등록된 계정 폴더를 확인할 수 없습니다. 기록을 보존하세요.');
    if (!confirmedFolder && !account.identity && !account.email) throw new Error('저장된 로그인 식별자가 없어 같은 계정인지 확인할 수 없습니다. 원본 폴더를 복원하세요.');
    verifyDirectory(root); this.assertRegistry();
    const revision = createHash('sha256').update(bytes).update(JSON.stringify({ root, accountId: account.id, identity: account.identity, email: account.email })).digest('hex');
    return { revision, root };
  }
  private bind(profiles: ProfileRebind[], accounts: Account[], roots: z.infer<typeof registry>['roots'], damaged?: Buffer) {
    return profiles.map(({ account, revision, identity, confirmedFolder }) => {
      const preview = this.inspectRebind(account, accounts, confirmedFolder, damaged);
      if (rebindRevision(preview.revision, account, identity, confirmedFolder) !== revision) throw new Error('계정 폴더 연결을 확인한 뒤 폴더나 등록 정보가 변경됐습니다. 다시 확인하세요.');
      roots[account.id] = this.stableBinding(account, preview.root);
      return { account, root: preview.root };
    });
  }
  // One publication binds every approved profile, so an interruption leaves all or none of them connected.
  rebind(profiles: ProfileRebind[], accounts: Account[]) {
    const path = join(this.directory, 'profile-roots.json'), snapshot = readFileSnapshot(this.directory, path)!;
    const value = parseRegistry(snapshot), bound = this.bind(profiles, accounts, value.roots);
    const guard = () => { for (const { root } of bound) verifyDirectory(root); this.assertRegistry(); };
    if (!unchangedSnapshot(snapshot)) throw new Error('계정 폴더 등록 정보가 변경됐습니다. 다시 확인하세요.');
    guard();
    rebindProfileRegistryPublicationHistory(snapshot, this.entry);
    guard();
    const publication = prepareFilePublication(this.directory, path, Buffer.from(JSON.stringify(value) + '\n'), snapshot, [], this.entry, 'config');
    guard(); publication.publish(); guard();
    for (const { account, root } of bound) this.remember(account, root);
  }
  // Starts a damaged record over. Profiles without proof stay in it without a folder, because a missing entry would
  // register whatever is there now.
  rebuild(damaged: Buffer, profiles: ProfileRebind[], unprovenProfiles: ProfileLocation[], accounts: Account[]) {
    const roots: z.infer<typeof registry>['roots'] = Object.fromEntries(unprovenProfiles.map(({ id, provider, slug, directory }) => [id, { provider, slug, requested: resolve(directory), path: resolve(directory), ...unproven }]));
    const bound = this.bind(profiles, accounts, roots, damaged);
    const guard = () => { for (const { root } of bound) verifyDirectory(root); this.assertRegistry(); };
    guard();
    replaceDamaged(join(this.directory, 'profile-roots.json'), damaged, JSON.stringify({ version: 1, roots }) + '\n', { beforeReplace: guard });
    guard();
    for (const { account, root } of bound) this.remember(account, root);
  }
  private stableBinding(account: Account, root: StableDirectoryIdentity) {
    return { provider: account.provider, slug: account.slug, requested: root.requested, path: root.path, volume: root.volume, ino: root.ino };
  }
  private claudeNamespace(account: ProfileLocation) {
    // Only the deterministic service name for an absolute, non-default path is reusable.
    const previous = this.namespaces.get(account);
    if (previous?.path === account.directory) return previous;
    const namespace = { path: resolve(account.directory), service: claudeKeychainService(account) };
    if (namespace.path === account.directory && basename(namespace.path) !== '.claude') this.namespaces.set(account, namespace);
    return namespace;
  }
  private assertCredentialNamespace(account: ProfileLocation, accounts: ProfileLocation[], services?: Map<string, Set<string>>) {
    if (account.provider !== 'claude') return;
    const { service, path } = this.claudeNamespace(account);
    const shared = services ? (services.get(service)?.size ?? 0) > 1 : accounts.some(other => {
      if (other.provider !== 'claude' || other.id === account.id) return false;
      const current = this.claudeNamespace(other);
      return current.path !== path && current.service === service;
    });
    if (shared) throw new Error('다른 Claude 계정과 키체인 저장소가 겹칩니다. 기존 로그인 정보와 폴더를 보존했습니다. 다른 이름으로 새 계정을 추가하세요.');
  }
  private assertOwnership(account: ProfileLocation, accounts: ProfileLocation[], root: DirectoryIdentity, owners?: AccessIndex['owners']) {
    const defaults = join(this.home, `.${account.provider}`);
    if (existsSync(defaults) && realpathSync(defaults) === root.path) throw new Error('원래 CLI 폴더의 권한은 직접 변경하세요.');
    if (owners) {
      const owner = owners.get(directoryKey(root));
      if (owner?.id !== account.id || owner.directory !== account.directory || owners.has(root.path)) throw new Error('다른 계정과 같은 계정 폴더이거나 현재 폴더가 변경되었습니다. 폴더가 다른 계정을 선택하세요.');
      return;
    }
    const dev = BigInt(root.dev), ino = BigInt(root.ino);
    for (const other of accounts) {
      if (other.id === account.id) continue;
      // stat follows links. Resolve the full path for possible aliases and unreadable entries.
      try {
        const entry = statSync(other.directory, { bigint: true });
        if (entry.dev !== dev || entry.ino !== ino) continue;
      } catch { /* Fall through to the canonical path check. */ }
      let path: string;
      try { path = realpathSync(other.directory); } catch { continue; }
      if (path === root.path) throw new Error('다른 계정과 같은 계정 폴더입니다. 폴더가 다른 계정을 선택하세요.');
    }
  }
  private recoverLegacyBinding(account: Account, root: DirectoryIdentity, snapshot: FileSnapshot, value: z.infer<typeof registry>, sourceDev: string) {
    const proof = inspectLegacyProfileVolumeRecovery(this.home, this.directory, sourceDev, this.volumeBinary);
    if (!proof || directoryVolumeIdentity(root, this.volumeBinary) !== proof.volume) throw changedProfile(account, value.roots[account.id], root);
    const guard = () => {
      verifyDirectory(root); this.assertRegistry();
      const current = inspectLegacyProfileVolumeRecovery(this.home, this.directory, sourceDev, this.volumeBinary);
      if (!current || current.revision !== proof.revision || directoryVolumeIdentity(root, this.volumeBinary) !== proof.volume || !unchangedSnapshot(snapshot)) throw new Error('계정 폴더 복구 근거가 변경되었습니다. 등록 기록과 보존 원본을 확인하세요.');
    };
    const history = authenticateProfileRegistryPublicationHistory(snapshot, proof, this.entry);
    guard();
    if (authenticateProfileRegistryPublicationHistory(snapshot, proof, this.entry).revision !== history.revision) throw new Error('계정 폴더 보존 기록이 변경되었습니다. 원본을 확인하세요.');
    rebindProfileRegistryPublicationHistory(snapshot, this.entry, undefined, guard);
    guard();
    const adopted = authenticateProfileRegistryPublicationHistory(snapshot, proof, this.entry);
    value.roots[account.id] = this.stableBinding(account, { ...root, volume: proof.volume });
    const publication = prepareFilePublication(this.directory, join(this.directory, 'profile-roots.json'), Buffer.from(JSON.stringify(value) + '\n'), snapshot, adopted.guards, this.entry, 'config');
    guard();
    if (authenticateProfileRegistryPublicationHistory(snapshot, proof, this.entry).revision !== adopted.revision) throw new Error('계정 폴더 보존 기록이 변경되었습니다. 원본을 확인하세요.');
    guard();
    publication.publish();
  }
  private register(account: Account, accounts: Account[], root: DirectoryIdentity, index?: AccessIndex): DirectoryIdentity {
    this.assertRegistry();
    this.assertOwnership(account, accounts, root, index?.owners);
    const path = join(this.directory, 'profile-roots.json');
    const cached = lstatSync(path, { throwIfNoEntry: false }) ? this.readCurrentRegistry().roots[account.id] : undefined;
    const registered = cached && ('volume' in cached || cached.dev === root.dev) ? cached : undefined;
    const snapshot = registered ? null : readFileSnapshot(this.directory, path, true);
    this.assertRegistry();
    let value = snapshot ? parseRegistry(snapshot) : undefined;
    const saved = registered ?? value?.roots[account.id];
    if (saved) {
      const current = 'volume' in saved ? { ...root, volume: directoryVolumeIdentity(root, this.volumeBinary) } : root;
      if (saved.provider !== account.provider || saved.slug !== account.slug || saved.requested !== root.requested || saved.path !== root.path || saved.ino !== root.ino) throw changedProfile(account, saved, root);
      if (!filesystemIdentityMatches(current, saved)) {
        if ('volume' in saved) throw changedProfile(account, saved, root);
        if (index) this.assertOwnership(account, accounts, root);
        this.recoverLegacyBinding(account, root, snapshot!, value!, saved.dev);
      }
      if (registered && JSON.stringify(this.readCurrentRegistry().roots[account.id]) !== JSON.stringify(saved)) throw new Error('계정 폴더 등록 기록이 변경되었습니다. 계정을 새로고침하세요.');
    } else {
      if (index) this.assertOwnership(account, accounts, root);
      value ??= { version: 1, roots: {} };
      value.roots[account.id] = this.stableBinding(account, { ...root, volume: directoryVolumeIdentity(root, this.volumeBinary) });
      const publication = prepareFilePublication(this.directory, path, Buffer.from(JSON.stringify(value) + '\n'), snapshot, [], this.entry, 'config');
      verifyDirectory(root); this.assertRegistry(); publication.publish();
    }
    verifyDirectory(root); this.assertRegistry();
    rebindLegacyProfilePublications(root.requested, sourceDev => {
      if (index) this.assertOwnership(account, accounts, root);
      const proof = inspectLegacyProfileVolumeRecovery(this.home, this.directory, sourceDev, this.volumeBinary);
      if (!proof || directoryVolumeIdentity(root, this.volumeBinary) !== proof.volume) return null;
      return { volume: proof.volume, verify: () => {
        verifyDirectory(root); this.assertRegistry();
        const current = inspectLegacyProfileVolumeRecovery(this.home, this.directory, sourceDev, this.volumeBinary);
        if (!current || current.revision !== proof.revision || directoryVolumeIdentity(root, this.volumeBinary) !== proof.volume) throw new Error('계정 폴더 복구 근거가 변경되었습니다. 등록 기록과 보존 원본을 확인하세요.');
      } };
    }, this.entry, undefined, index?.histories);
    return root;
  }
}
