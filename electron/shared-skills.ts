import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, renameSync, symlinkSync, unlinkSync, type Stats, type BigIntStats } from 'node:fs';
import { basename, join, resolve, dirname, relative, isAbsolute } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import * as z from 'zod';
import type { Account, Provider, SkillLink } from '../shared/types';
import type { ProfileGuard, ProfileRoots } from './profile-roots';
import { directoryIdentity, isFinderMetadata, verifyDirectory, readFileReference, prepareFilePublication, retargetWorkspaceLink, type DirectoryIdentity, type FileReference } from './file-publication';
import { StateFileWriter, StatePublicationError } from './state-file';
import { ReadonlyStatus } from './readonly-status';
import type { PortableProfile } from './shared-profile-settings';
import { errorMessage } from './system-error';

const stat = (path: string) => { try { return lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; } };
const pointsTo = (path: string, target: string) => stat(path)?.isSymbolicLink() && resolve(dirname(path), readlinkSync(path)) === resolve(target);
const recordSchema = z.object({ version: z.literal(1), source: z.string(), destination: z.string(), backup: z.string(), hadOriginal: z.boolean() }).strict();
const supersededSchema = z.record(z.string(), z.string());
type Record = z.infer<typeof recordSchema>;
type Manifest = { record: Record; bytes: Buffer; identity: Stats };
const same = (a: Stats | null, b: Stats | null) => !!a && !!b && a.dev === b.dev && a.ino === b.ino;
const changed = () => new Error('스킬 연결 기록 또는 폴더가 변경되었습니다. 원본 폴더를 보존했습니다.');
const contains = (parent: string, child: string) => { const path = relative(parent, child); return !path || !isAbsolute(path) && path !== '..' && !path.startsWith('../'); };
type PortableSkillEntry = { path: string; directory: boolean; executable?: boolean; reference?: FileReference; link?: string; identity: string };
function portableSkillTree(source: string, movingRoot?: string) {
  const entries: PortableSkillEntry[] = [], ancestors = new Set<string>();
  // The CLIs pass over a link that leads nowhere or back into its own folder. It stays the same link in the copy.
  const keepLink = (path: string, name: string) => { const link = readlinkSync(path); entries.push({ path: name, directory: false, link, identity: `link:${link}` }); };
  const visit = (path: string, name: string) => {
    let canonical: string;
    try { canonical = realpathSync(path); }
    catch (error) {
      if (!name || !['ENOENT', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '') || !stat(path)?.isSymbolicLink()) throw error;
      return keepLink(path, name);
    }
    const current = lstatSync(canonical, { bigint: true });
    if (name && movingRoot && lstatSync(path).isSymbolicLink() && contains(movingRoot, canonical)) throw new Error('이동할 공통 작업 공간을 가리키는 내부 스킬 연결이 있습니다. 연결을 일반 파일로 정리한 뒤 다시 분리하세요.');
    const identity = current.isDirectory() ? `${current.dev}:${current.ino}` : `${current.dev}:${current.ino}:${current.size}:${current.mtimeNs}:${current.ctimeNs}`;
    if (current.isDirectory()) {
      if (ancestors.has(canonical)) return keepLink(path, name);
      entries.push({ path: name, directory: true, identity }); ancestors.add(canonical);
      for (const child of readdirSync(canonical, { withFileTypes: true }).filter(child => !isFinderMetadata(child.name, child)).map(child => child.name).sort()) visit(join(canonical, child), join(name, child));
      ancestors.delete(canonical);
      const after = lstatSync(canonical, { bigint: true });
      if (current.dev !== after.dev || current.ino !== after.ino || current.mtimeNs !== after.mtimeNs || current.ctimeNs !== after.ctimeNs) throw changed();
    } else if (current.isFile()) {
      const snapshot = readFileReference(dirname(canonical), canonical)!;
      if (snapshot.dev !== String(current.dev) || snapshot.ino !== String(current.ino)) throw changed();
      entries.push({ path: name, directory: false, executable: !!(current.mode & 0o100n), reference: snapshot, identity: `${identity}:${current.mode}:${snapshot.digest}` });
    } else throw new Error('일반 파일이 아닌 스킬 항목이 있어 연결을 유지했습니다.');
  };
  visit(source, '');
  const revision = createHash('sha256').update(JSON.stringify(entries.map(entry => [entry.path, entry.directory, entry.identity]))).digest('hex');
  return { entries, revision };
}

// Codex installs its own system skills in each folder. They are never merged.
const skillNames = (provider: Provider, directory: string) => readdirSync(directory).filter(name => !(provider === 'codex' && name === '.system'));
function contentDigest(root: string, name: string): string {
  const path = join(root, name), entry = lstatSync(path);
  const content = entry.isSymbolicLink() ? ['link', readlinkSync(path)]
    : entry.isDirectory() ? ['directory', ...readdirSync(path, { withFileTypes: true }).filter(child => !isFinderMetadata(child.name, child)).map(child => child.name).sort().map(child => [child, contentDigest(root, join(name, child))])]
    : ['file', readFileReference(root, path)!.digest];
  return createHash('sha256').update(JSON.stringify(content)).digest('hex');
}
/** Account skills that were merged into the shared folder and then changed or deleted there. */
function superseded(origin: string, shared: string, name: string): [string, string][] {
  const from = lstatSync(join(origin, name)), to = stat(join(shared, name));
  if (isFinderMetadata(basename(name), from)) return [];
  if (to && from.isDirectory() && to.isDirectory()) return readdirSync(join(origin, name)).flatMap(child => superseded(origin, shared, join(name, child)));
  const digest = contentDigest(origin, name);
  return to && contentDigest(shared, name) === digest ? [] : [[name, digest]];
}

type SkillCopy = { from: string; to: string; identity: Stats; link?: string };
function additions(origin: string, shared: string, name: string, old: Map<string, string>): SkillCopy[] {
  const source = join(origin, name), destination = join(shared, name);
  const from = stat(source), to = stat(destination);
  if (!from) throw changed();
  if (isFinderMetadata(basename(name), from)) return [];
  if (old.has(name) && old.get(name) === contentDigest(origin, name)) return [];
  const copy = { from: source, to: destination, identity: from };
  if (from.isDirectory() && (!to || to.isDirectory())) {
    const nested = readdirSync(source).flatMap(child => additions(origin, shared, join(name, child), old));
    return to ? nested : [copy, ...nested];
  }
  if (from.isSymbolicLink()) {
    const original = readlinkSync(source), target = resolve(dirname(source), original);
    // Keep references within the copied tree relative to that tree. External
    // relative links still refer to their original, user-selected location.
    const link = contains(origin, target) ? isAbsolute(original) ? join(shared, relative(origin, target)) : original : target;
    if (!to) return [{ ...copy, link }];
    if (to.isSymbolicLink() && (readlinkSync(destination) === link || realpathSync(source) === realpathSync(destination))) return [];
  }
  if (from.isFile()) {
    if (!to) return [copy];
    if (to.isFile() && from.size === to.size && readFileReference(origin, source)!.digest === readFileReference(shared, destination)!.digest) return [];
  }
  throw new Error(`공통 폴더와 내용이 다릅니다: ${name}. 두 파일을 확인한 뒤 다시 저장하세요.`);
}
const missingSource = () => new Error('공유 스킬 폴더를 찾을 수 없습니다. 기본 폴더를 원래 위치에 복원한 뒤 다시 적용하세요.');

function pendingLink(accountId: string, error?: string): SkillLink {
  return error ? { accountId, status: 'conflict', error }
    : { accountId, status: 'conflict', checking: true, error: '스킬 연결 상태를 확인하고 있습니다.' };
}

export class SharedSkills {
  private errors = new Map<string, string>();
  private blocked = new Map<string, string>();
  private readonly root: StateFileWriter;
  private rootError?: string;
  private manifestRoot?: DirectoryIdentity;
  private writers = new Map<string, StateFileWriter>();
  private readonly statusCache: ReadonlyStatus<SkillLink[]>;
  private statusAccounts: Account[] = [];
  constructor(readonly home: string, readonly directory: string, private readonly verify: ProfileGuard, private readonly currentAccess: ProfileGuard = verify, changed: () => void = () => {},
    private readonly batchAccess: (accounts: Account[]) => ProfileGuard = () => currentAccess, private readonly syncAccess?: () => ProfileGuard,
    private readonly checkDisplay?: ProfileRoots['checkDisplay'], private readonly ownsWorkspace?: (provider: Provider, path: string) => boolean) {
    mkdirSync(directory, { recursive: true, mode: 0o700 }); this.root = new StateFileWriter(join(directory, 'state.json'));
    try { this.guard(); } catch (error) { this.rootError = errorMessage(error); }
    this.statusCache = new ReadonlyStatus(this.directory,
      () => [join(this.directory, 'profile-roots.json'), ...this.statusAccounts.flatMap(account => { const paths = this.paths(account); return [account.directory, paths.source, paths.destination, paths.backup]; })],
      [join(this.directory, 'skill-links')], () => this.inspectStatus(this.statusAccounts),
      failure => this.statusAccounts.map(account => pendingLink(account.id, this.errors.get(account.id) ?? (failure === undefined ? undefined : `스킬 폴더를 확인하지 못했습니다. (${failure})`))), changed, undefined, 'adaptive');
  }
  private guard(create = false) {
    if (this.rootError) throw new Error(this.rootError);
    this.root.assertRoot();
    const path = join(this.directory, 'skill-links'), current = stat(path);
    if (this.manifestRoot) { verifyDirectory(this.manifestRoot); return true; }
    if (!current && !create) return false;
    if (!current) mkdirSync(path, { mode: 0o700 });
    this.root.assertRoot();
    const root = directoryIdentity(path);
    if (root.path !== join(realpathSync(this.directory), 'skill-links')) throw changed();
    this.manifestRoot = root;
    return true;
  }
  private writer(account: PortableProfile, create = false) {
    if (this.blocked.has(account.id)) throw new Error(this.blocked.get(account.id));
    if (!this.guard(create)) return;
    let writer = this.writers.get(account.id);
    if (!writer) { writer = new StateFileWriter(this.paths(account).file); this.writers.set(account.id, writer); }
    writer.assertRoot(); return writer;
  }
  private paths(account: PortableProfile) {
    return { source: join(this.home, `.${account.provider}`, 'skills'), destination: join(account.directory, 'skills'), backup: join(account.directory, `skills.swapdesk-backup-${account.id}`), file: join(this.directory, 'skill-links', `${account.id}.json`) };
  }
  private read(account: PortableProfile): Manifest | null {
    const paths = this.paths(account);
    const writer = this.writer(account);
    if (!writer) return null;
    const initial = stat(paths.file), bytes = writer.read(), current = stat(paths.file);
    this.guard();
    if (!bytes && !initial && !current) return null;
    if (!bytes || !initial?.isFile() || !same(initial, current) || initial.size !== current!.size || initial.mtimeMs !== current!.mtimeMs || initial.ctimeMs !== current!.ctimeMs) throw changed();
    const record = recordSchema.parse(JSON.parse(bytes.toString('utf8')));
    if (record.version !== 1 || record.source !== paths.source || record.destination !== paths.destination || record.backup !== paths.backup || typeof record.hadOriginal !== 'boolean') throw new Error('스킬 연결 기록이 변경되었습니다. 원본 폴더를 보존했습니다.');
    return { record, bytes, identity: current! };
  }
  private removeManifest(account: Account, manifest: Manifest) {
    const writer = this.writer(account)!, file = this.paths(account).file, before = stat(file), bytes = writer.read(), after = stat(file);
    this.guard();
    if (!same(manifest.identity, before) || !same(before, after) || !bytes?.equals(manifest.bytes)) throw changed();
    unlinkSync(file); this.guard();
  }
  private supersededWriter(account: Account) {
    const key = `${account.id}.superseded`;
    let writer = this.writers.get(key);
    if (!writer) { writer = new StateFileWriter(join(this.directory, 'skill-links', `${key}.json`)); this.writers.set(key, writer); }
    writer.assertRoot(); return writer;
  }
  private superseded(account: Account) {
    if (!this.guard()) return new Map<string, string>();
    const bytes = this.supersededWriter(account).read();
    return new Map(bytes ? Object.entries(supersededSchema.parse(JSON.parse(bytes.toString('utf8')))) : []);
  }
  // Restoring the originals also restores the old copies of skills the user edited or
  // deleted while they were shared. Remember those, so the next connection keeps the shared state.
  private rememberSuperseded(account: Account) {
    const paths = this.paths(account), writer = this.supersededWriter(account);
    const old = existsSync(paths.source) && stat(paths.backup)
      ? skillNames(account.provider, paths.backup).flatMap(name => superseded(paths.backup, realpathSync(paths.source), name)) : [];
    if (old.length || writer.read()) writer.write(JSON.stringify(Object.fromEntries(old)));
  }
  private safeSource(account: Account) {
    const paths = this.paths(account), source = realpathSync(paths.source), destination = join(realpathSync(account.directory), 'skills');
    if (contains(source, destination) || contains(destination, source)) throw new Error('기본 폴더와 이 계정의 스킬 경로가 겹쳐 순환 연결을 만들 수 없습니다.');
    return directoryIdentity(source);
  }
  sync(accounts: Account[], enabled: boolean, registered = accounts) {
    this.selectAccounts(registered); this.statusCache.invalidate(true);
    const missing = new Set<Provider>();
    // Share the ownership scan only for this initial, synchronous check. Every
    // link, backup or manifest change still uses a fresh profile guard.
    const initial = accounts.length > 1 ? this.syncAccess?.() : undefined;
    for (const account of accounts) {
      try {
        if (enabled) this.connect(account, missing, initial);
        else this.disconnectAt(account, () => this.verify(account), initial);
        this.errors.delete(account.id);
      }
      catch (error) { this.errors.set(account.id, errorMessage(error)); }
    }
  }
  status(accounts: Account[]): SkillLink[] {
    const ready = (links: SkillLink[]) => links.length === accounts.length &&
      links.every((link, i) => link.status !== 'conflict' && link.accountId === accounts[i].id);
    const checked = accounts.length > 1 && this.checkDisplay && this.statusCache.hasCandidate(ready)
      ? this.checkDisplay(accounts) : undefined;
    this.selectAccounts(accounts);
    if (!accounts.length) return [];
    const status = this.statusCache.get();
    if (checked === 'confirmed' && ready(status)) return status.slice();
    const links = new Map(status.map(link => [link.accountId, link]));
    const verify = this.batchAccess(accounts);
    return accounts.map(account => {
      try {
        verify(account);
        if (typeof checked === 'object' && checked.account === account) return { accountId: account.id, status: 'conflict', error: checked.error };
        return links.get(account.id) ?? pendingLink(account.id);
      }
      catch (error) { return { accountId: account.id, status: 'conflict', error: errorMessage(error) }; }
    });
  }
  refreshStatus(accounts: Account[]): Promise<SkillLink[]> {
    this.selectAccounts(accounts);
    return accounts.length ? this.statusCache.refresh(true) : Promise.resolve([]);
  }
  private selectAccounts(accounts: Account[]) {
    if (accounts.length !== this.statusAccounts.length || accounts.some((account, index) => account !== this.statusAccounts[index])) this.statusCache.invalidate(true);
    this.statusAccounts = [...accounts];
  }
  async shutdown() { await this.statusCache.close(); }
  private inspectStatus(accounts: Account[]): SkillLink[] {
    const verify = this.batchAccess(accounts);
    return accounts.map(account => {
      try {
        this.guard();
        if (this.blocked.has(account.id)) throw new Error(this.blocked.get(account.id));
        verify(account);
        const paths = this.paths(account), error = this.errors.get(account.id);
        const manifest = this.read(account), native = resolve(paths.source) === resolve(paths.destination);
        const connected = pointsTo(paths.destination, paths.source);
        if ((connected || manifest || stat(paths.source)?.isSymbolicLink()) && !existsSync(paths.source)) throw missingSource();
        if (!native && stat(paths.source)) this.safeSource(account);
        if (connected && realpathSync(paths.destination) !== realpathSync(paths.source)) throw changed();
        const shared = native ? !!stat(paths.source) && !!directoryIdentity(realpathSync(paths.source)) : connected;
        return { accountId: account.id, status: error ? 'conflict' : shared ? 'shared' : 'local', ...(error ? { error } : {}), ...(existsSync(paths.backup) ? { backup: paths.backup } : {}) };
      } catch (error) { return { accountId: account.id, status: 'conflict', error: errorMessage(error) }; }
    });
  }
  // Separation points account links at a copy of the skills beside the shared conversations.
  private separatedSkills(account: Account) {
    const { destination } = this.paths(account);
    if (!stat(destination)?.isSymbolicLink()) return;
    const target = resolve(dirname(destination), readlinkSync(destination));
    if (basename(target) === 'skills' && stat(target)?.isDirectory() && this.ownsWorkspace?.(account.provider, dirname(target))) return target;
  }
  // The next separation copies the current skills to the same place, so the last link sets the old copy aside.
  private retireSeparatedSkills(account: Account, copy: string) {
    const names = readdirSync(this.home).filter(name => name === `.${account.provider}` || name.startsWith(`.${account.provider}-`));
    if (names.some(name => { const path = join(this.home, name, 'skills'); return existsSync(path) && realpathSync(path) === copy; })) return;
    renameSync(copy, `${copy}.swapdesk-backup-${randomUUID()}`);
  }
  private connect(account: Account, missing: Set<Provider>, initial?: ProfileGuard) {
    this.guard();
    if (this.blocked.has(account.id)) throw new Error(this.blocked.get(account.id));
    const root = (initial ?? this.verify)(account);
    const paths = this.paths(account);
    if (resolve(paths.source) === resolve(paths.destination)) return;
    if (!existsSync(account.directory)) throw new Error('계정 폴더를 찾을 수 없습니다.');
    const record = this.read(account)?.record;
    // Registration can request just the new account while older links are broken.
    if (!existsSync(paths.source)) {
      if (missing.has(account.provider) || record || pointsTo(paths.destination, paths.source)
          || this.statusAccounts.some(peer => peer.provider === account.provider && stat(this.paths(peer).file))) {
        missing.add(account.provider);
        throw missingSource();
      }
      if (initial) { this.verify(account); verifyDirectory(root); }
      mkdirSync(paths.source, { recursive: true, mode: 0o700 });
    }
    if (!stat(paths.source)?.isDirectory() && !stat(paths.source)?.isSymbolicLink()) throw new Error('기본 스킬 경로가 폴더가 아닙니다.');
    const source = this.safeSource(account), sourceEntry = stat(paths.source);
    const verify = () => { this.guard(); this.verify(account); verifyDirectory(root); verifyDirectory(source); if (!same(sourceEntry, stat(paths.source)) || realpathSync(paths.source) !== source.path) throw changed(); };
    if (pointsTo(paths.destination, paths.source)) return;
    if (initial) verify();
    const separated = this.separatedSkills(account), origin = separated ?? paths.destination;
    if (!separated && stat(paths.destination)?.isSymbolicLink()) throw new Error('별도로 연결한 스킬 폴더가 있습니다. 기존 연결을 보존했습니다.');
    if (!separated && record && existsSync(paths.backup)) {
      if (!record.hadOriginal || !stat(paths.backup)?.isDirectory()) throw changed();
      if (stat(paths.destination)) throw new Error('백업 이후 스킬 폴더가 변경되었습니다. 두 폴더를 보존했습니다.');
      verify(); symlinkSync(paths.source, paths.destination, 'dir'); return;
    }
    const existing = stat(origin);
    if (existing && !existing.isDirectory()) throw new Error('계정 스킬 경로가 폴더가 아닙니다.');
    const old = existing ? this.superseded(account) : new Map<string, string>();
    const copies = existing && origin !== source.path ? skillNames(account.provider, origin).flatMap(name => additions(origin, source.path, name, old)) : [];
    if (!record && stat(paths.backup)) throw new Error('같은 이름의 스킬 백업이 이미 있습니다. 기존 폴더를 보존했습니다.');
    for (const copy of copies) {
      verify();
      if (!same(stat(copy.from), copy.identity) || realpathSync(dirname(copy.to)) !== dirname(copy.to)) throw changed();
      if (copy.link !== undefined) symlinkSync(copy.link, copy.to);
      else if (copy.identity.isDirectory()) mkdirSync(copy.to, { mode: 0o700 });
      else cpSync(copy.from, copy.to, { errorOnExist: true, force: false });
      if (!same(stat(copy.from), copy.identity) || copy.link !== undefined && readlinkSync(copy.to) !== copy.link) throw changed();
      if (copy.identity.isFile() && readFileReference(origin, copy.from)!.digest !== readFileReference(source.path, copy.to)!.digest) throw changed();
      verify();
    }
    const relink = () => { unlinkSync(paths.destination); symlinkSync(paths.source, paths.destination, 'dir'); this.retireSeparatedSkills(account, separated!); };
    if (separated && record) { verify(); relink(); return; }
    const next: Record = { version: 1, source: paths.source, destination: paths.destination, backup: paths.backup, hadOriginal: !separated && !!existing };
    const writer = this.writer(account, true)!;
    try { writer.write(JSON.stringify(next)); }
    catch (error) {
      if (error instanceof StatePublicationError && error.publication === 'publication-unknown') this.blocked.set(account.id, error.message);
      if (error instanceof StatePublicationError && error.publication === 'published-verified') {
        try { if (!this.read(account)?.bytes.equals(Buffer.from(JSON.stringify(next)))) throw changed(); }
        catch { this.blocked.set(account.id, '스킬 연결 기록의 저장 결과를 확인할 수 없습니다. 원본을 보존하고 앱을 다시 시작하세요.'); }
      }
      throw error;
    }
    verify();
    if (separated) { relink(); return; }
    if (existing) renameSync(paths.destination, paths.backup);
    verify();
    symlinkSync(paths.source, paths.destination, 'dir');
  }
  disconnect(account: Account) {
    this.statusCache.invalidate(true);
    this.disconnectAt(account, () => this.verify(account));
  }
  prepareDetach(accounts: PortableProfile[], portableRoots: { [provider in Provider]?: string }, entry?: string, verifyProfile: (account: PortableProfile) => DirectoryIdentity = account => this.currentAccess(account as Account), verifyPortableRoot?: (provider: Provider, path: string) => DirectoryIdentity) {
    this.guard();
    const sources = new Map<Provider, { source: string; target: string; tree: ReturnType<typeof portableSkillTree>; alias?: { target: string; identity: BigIntStats; parent: DirectoryIdentity }; portable?: DirectoryIdentity; retargetAlias: boolean; appliedAlias?: BigIntStats }>();
    const links = accounts.flatMap(account => {
      const root = verifyProfile(account); verifyDirectory(root);
      const paths = this.paths(account), manifest = this.read(account), targetRoot = portableRoots[account.provider];
      const destination = stat(paths.destination);
      const nativeAlias = paths.destination === paths.source && destination?.isSymbolicLink() &&
        contains(realpathSync(this.directory), resolve(dirname(paths.source), readlinkSync(paths.source)));
      if (!manifest && !nativeAlias || !targetRoot) {
        if (nativeAlias) throw new Error('원래 CLI 스킬 연결을 보존하려면 독립 저장소의 이동 기록을 먼저 확인하세요.');
        if (destination?.isSymbolicLink() && pointsTo(paths.destination, paths.source)) {
          const canonical = realpathSync(paths.destination);
          if (contains(realpathSync(this.directory), canonical)) throw new Error('스킬 연결의 소유 기록이 없어 앱 폴더의 연결을 해제할 수 없습니다.');
        }
        return [];
      }
      const target = join(targetRoot, 'skills');
      if (!nativeAlias && !pointsTo(paths.destination, paths.source) && !pointsTo(paths.destination, target)) throw changed();
      if (!sources.has(account.provider)) {
        const previous = join(realpathSync(this.directory), 'workspaces', account.provider), aliasEntry = stat(paths.source);
        const alias = aliasEntry?.isSymbolicLink() ? { target: readlinkSync(paths.source), identity: lstatSync(paths.source, { bigint: true }), parent: directoryIdentity(dirname(paths.source)) } : undefined;
        let source: string, portable: DirectoryIdentity | undefined;
        try { source = realpathSync(paths.source); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          if (pointsTo(paths.destination, target)) source = realpathSync(target);
          else {
            const original = alias && resolve(dirname(paths.source), alias.target);
            if (!original || original === previous || !contains(previous, original) || !verifyPortableRoot || stat(previous)) throw changed();
            portable = verifyPortableRoot(account.provider, targetRoot); verifyDirectory(portable);
            if (portable.path !== resolve(targetRoot)) throw changed();
            source = join(portable.path, relative(previous, original));
            if (directoryIdentity(source).path !== source) throw changed();
          }
        }
        if (source === join(realpathSync(this.directory), 'workspaces', account.provider)) throw new Error('전체 공통 작업 공간을 가리키는 스킬 연결은 먼저 별도 스킬 폴더로 정리하세요. 현재 연결을 보존했습니다.');
        if (contains(source, target) && source !== target || contains(target, source) && source !== target) throw changed();
        const retargetAlias = !!alias && (contains(realpathSync(this.directory), source) || !!portable);
        if (retargetAlias && !verifyPortableRoot) throw new Error('원래 CLI 스킬 연결을 보존하려면 독립 저장소의 이동 기록을 먼저 확인하세요.');
        if (alias) { const parent = lstatSync(alias.parent.path); if (alias.parent.path !== resolve(dirname(paths.source)) || parent.uid !== process.getuid?.() || (parent.mode & 0o022) !== 0) throw changed(); }
        sources.set(account.provider, { source, target, tree: portableSkillTree(source, previous), alias, portable, retargetAlias });
      }
      return manifest ? [{ account, root, paths, manifest, targetRoot, identity: lstatSync(paths.destination, { bigint: true }) }] : [];
    });
    const sourceAt = (provider: Provider, source: string) => {
      if (stat(source)) return source;
      const previous = join(realpathSync(this.directory), 'workspaces', provider), target = portableRoots[provider]!;
      if (!contains(previous, source)) throw changed();
      return join(target, relative(previous, source));
    };
    const checkTargets = () => {
      for (const source of sources.values()) for (const file of source.tree.entries) {
        const destination = join(source.target, file.path), existing = stat(destination);
        if (!existing) continue;
        if (file.directory) {
          if (directoryIdentity(destination).path !== resolve(destination)) throw changed();
        } else if (file.link !== undefined) {
          if (!existing.isSymbolicLink() || readlinkSync(destination) !== file.link) throw new Error('독립 스킬 폴더의 내용이 다릅니다. 두 원본을 보존했습니다.');
        } else {
          const parent = directoryIdentity(dirname(destination));
          const current = readFileReference(parent.path, destination)!;
          if (parent.path !== resolve(dirname(destination)) || current.digest !== file.reference!.digest || current.size !== file.reference!.size || !!(existing.mode & 0o100) !== file.executable) throw new Error('독립 스킬 폴더의 내용이 다릅니다. 두 원본을 보존했습니다.');
        }
      }
    };
    checkTargets();
    const check = () => {
      this.guard();
      for (const [provider, source] of sources) {
        if (source.portable) { verifyDirectory(source.portable); const verified = verifyPortableRoot!(provider, portableRoots[provider]!); if (verified.path !== source.portable.path || verified.dev !== source.portable.dev || verified.ino !== source.portable.ino) throw changed(); }
        if (source.alias) {
          verifyDirectory(source.alias.parent);
          const path = join(this.home, `.${provider}`, 'skills'), current = lstatSync(path, { bigint: true }), expected = source.appliedAlias ?? source.alias.identity;
          if (!current.isSymbolicLink() || current.dev !== expected.dev || current.ino !== expected.ino || readlinkSync(path) !== (source.appliedAlias ? source.target : source.alias.target)) throw changed();
        }
        const current = sourceAt(provider, source.source);
        let visible: string | undefined;
        try { visible = realpathSync(join(this.home, `.${provider}`, 'skills')); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        if (visible && visible !== (source.appliedAlias ? source.target : current) || portableSkillTree(current, join(realpathSync(this.directory), 'workspaces', provider)).revision !== source.tree.revision) throw changed();
      }
      for (const item of links) {
        verifyDirectory(item.root); verifyProfile(item.account);
        if (!this.read(item.account)?.bytes.equals(item.manifest.bytes)) throw changed();
        if (!pointsTo(item.paths.destination, item.paths.source) && !pointsTo(item.paths.destination, join(item.targetRoot, 'skills'))) throw changed();
      }
    };
    const revision = createHash('sha256').update(JSON.stringify([...sources].map(([provider, source]) => [provider, source.source, source.target, source.tree.revision, source.alias && [source.alias.parent, String(source.alias.identity.dev), String(source.alias.identity.ino), source.alias.target]]))).update(JSON.stringify(links.map(item => [item.account.id, item.root, item.manifest.bytes.toString('base64'), String(item.identity.ino)]))).digest('hex');
    return { revision, verify: () => { check(); checkTargets(); }, apply: () => {
      check(); checkTargets();
      for (const [provider, source] of sources) {
        const rootPath = portableRoots[provider]!, parent = directoryIdentity(dirname(rootPath)), root = directoryIdentity(rootPath);
        if (root.path !== resolve(rootPath) || dirname(root.path) !== parent.path) throw changed();
        for (const path of [parent.path, root.path]) { const current = lstatSync(path); if (current.uid !== process.getuid?.() || (current.mode & 0o022) !== 0) throw changed(); }
        const currentTree = portableSkillTree(sourceAt(provider, source.source), join(realpathSync(this.directory), 'workspaces', provider));
        if (currentTree.revision !== source.tree.revision) throw changed();
        for (const file of currentTree.entries) {
          verifyDirectory(root); verifyDirectory(parent);
          const destination = join(source.target, file.path), existing = stat(destination);
          if (file.directory) {
            if (directoryIdentity(dirname(destination)).path !== resolve(dirname(destination))) throw changed();
            if (!existing) mkdirSync(destination, { mode: 0o700 });
            if (directoryIdentity(destination).path !== resolve(destination)) throw changed();
          } else if (file.link !== undefined) {
            if (directoryIdentity(dirname(destination)).path !== resolve(dirname(destination))) throw changed();
            if (!existing) symlinkSync(file.link, destination);
            if (!lstatSync(destination).isSymbolicLink() || readlinkSync(destination) !== file.link) throw changed();
          } else {
            const current = readFileReference(root.path, destination, true), input = file.reference!;
            if (current && (current.digest !== input.digest || current.size !== input.size)) throw new Error('독립 스킬 폴더의 내용이 다릅니다. 두 원본을 보존했습니다.');
            if (!current) prepareFilePublication(root.path, destination, input, null, [], entry, file.executable ? 'skill-executable' : 'config').publish();
            const saved = readFileReference(root.path, destination)!;
            if (saved.digest !== input.digest || saved.size !== input.size || !!(lstatSync(destination).mode & 0o100) !== file.executable) throw changed();
          }
        }
      }
      check();
      for (const [provider, source] of sources) {
        if (!source.retargetAlias || source.appliedAlias) continue;
        const alias = source.alias!, root = verifyPortableRoot!(provider, portableRoots[provider]!);
        if (root.path !== resolve(portableRoots[provider]!)) throw changed();
        verifyDirectory(alias.parent); verifyDirectory(root);
        retargetWorkspaceLink(alias.parent, 'skills', alias.target, root, alias.identity, entry);
        const path = join(alias.parent.path, 'skills');
        if (!pointsTo(path, source.target)) throw changed();
        source.appliedAlias = lstatSync(path, { bigint: true });
      }
      for (const item of links) {
        if (pointsTo(item.paths.destination, join(item.targetRoot, 'skills'))) continue;
        const current = lstatSync(item.paths.destination, { bigint: true });
        if (item.identity.dev !== current.dev || item.identity.ino !== current.ino) throw changed();
        retargetWorkspaceLink(item.root, 'skills', readlinkSync(item.paths.destination), directoryIdentity(item.targetRoot), item.identity, entry);
        if (!pointsTo(item.paths.destination, join(item.targetRoot, 'skills'))) throw changed();
      }
      this.statusCache.invalidate(true);
    } };
  }
  disconnectRemoved(account: Account, root: DirectoryIdentity) {
    this.statusCache.invalidate(true);
    if (root.path !== realpathSync(account.directory)) throw new Error('등록한 폴더를 확인할 수 없습니다.');
    this.disconnectAt(account, () => verifyDirectory(root)); this.errors.delete(account.id);
    if (this.guard() && this.supersededWriter(account).read()) unlinkSync(this.supersededWriter(account).file);
  }
  private disconnectAt(account: Account, verify: () => unknown, initial?: ProfileGuard) {
    if (initial) initial(account); else verify();
    this.guard();
    const paths = this.paths(account), manifest = this.read(account), record = manifest?.record;
    if (!record || !manifest) return;
    if (initial) verify();
    if (stat(paths.destination) && !pointsTo(paths.destination, paths.source)) {
      if (existsSync(paths.backup)) throw new Error('연결 이후 스킬 폴더가 변경되어 자동 복원하지 않았습니다. 백업을 확인하세요.');
      this.removeManifest(account, manifest); return;
    }
    if (record.hadOriginal && !stat(paths.backup)?.isDirectory()) throw new Error('원본 스킬 백업이 없어 연결을 유지합니다.');
    this.rememberSuperseded(account);
    this.guard(); verify();
    if (pointsTo(paths.destination, paths.source)) unlinkSync(paths.destination);
    if (record.hadOriginal) { this.guard(); verify(); renameSync(paths.backup, paths.destination); }
    this.removeManifest(account, manifest);
  }
}
