import { mkdirSync, lstatSync, readdirSync, readlinkSync, realpathSync, symlinkSync } from 'node:fs';
import { join, dirname, basename, resolve, relative } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { Account, Provider, WorkspaceInspection } from '../shared/types';
import { directoryIdentity, verifyDirectory, moveWorkspaceEntry, readFileReference, retargetWorkspaceLink, type DirectoryIdentity } from './file-publication';
import { filesystemIdentityMatches, type StableDirectoryIdentity } from './volume-identity';
import { assertSharedGoalReviewsComplete, hasPendingGoalReview } from './codex-goals';
import { ConversationJobs, type NativeRunner } from './conversation-jobs';
import { workspaceFiles, type WorkspaceChoice, type WorkspaceConflict, type WorkspaceCheck } from './shared-workspace-files';
import { conversationFolders, workspaceFolders } from './workspace-folders';
import { WorkspaceLinks, workspaceChanged as changed, workspaceMissing, workspaceEntry as entryAt, type WorkspaceState, type WorkspacePin, type WorkspaceRelocation, type WorkspaceDetachStatus } from './workspace-links';
import { ProfileRoots } from './profile-roots';
import { ChildScope, run, safeError } from './runtime';
import { copySharedPlugins, emptyPluginFolder, leftMarketplaces, pluginFolderKept, removeAbandonedCopies } from './plugin-folder';
import { failureDetail } from './operation-error';

export type { WorkspaceDetachStatus } from './workspace-links';
export type WorkspaceDetachInspection = WorkspaceDetachStatus & { revision: string };
// These folders changed after separation. They keep their files and settings, and stay unconnected.
type AlteredFolder = { directory: string; reason: string };
export type WorkspaceReconnect = WorkspaceDetachStatus & { altered: AlteredFolder[]; revision: string };
export type RetainedCodexWorkspace = { root: StableDirectoryIdentity; profiles: Map<string, string>; unverifiedProfiles?: string[] };
type ProfileLocation = Pick<Account, 'id' | 'provider' | 'directory' | 'owned' | 'slug'>;
const originalsFolder = '.swapdesk-workspace-originals-';
const unreadVolume = /^lsof: WARNING: can't stat\(\) .+ file system .+\n +Output information may be incomplete\.\n +assuming "dev=([0-9a-f]+)" from mount table$/gm;
/** lsof warns about every mounted volume that it cannot read. Another device holds none of these folders. */
export const writerCheckProblem = (stderr: string, roots: Pick<DirectoryIdentity, 'dev'>[]) =>
  stderr.replace(unreadVolume, (warning, dev: string) => roots.some(root => root.dev === String(BigInt(`0x${dev}`))) ? warning : '').trim();
const separatelyLinked = (folder: string) => new Error(`별도로 연결한 ${folder} 폴더를 보존했습니다. 공통 작업 공간에 연결할 수 없습니다. 계정 폴더에서 링크를 지우고 원본을 그 자리로 옮긴 뒤 다시 시도하세요.`);
const pin = ({ requested, path, volume, ino }: StableDirectoryIdentity): WorkspacePin => ({ requested, path, volume, ino });
export type RestoredWorkspace = ReturnType<SharedWorkspace['inspectRestored']>;

export class SharedWorkspace extends WorkspaceLinks {
  readonly jobs: ConversationJobs;
  private pending = new Map<string, Promise<unknown>>();
  private closed = false;
  private detaching = false;
  private readonly inspections = new ChildScope();
  // Tells the user which marketplaces an account has to add again, or why its plugins folder was not copied.
  reportPlugins: (accountId: string, message: string, detail: string, failed: boolean) => void | Promise<void> = () => {};
  constructor(home: string, directory: string, entry: string, verify: (account: Account) => DirectoryIdentity, nativeRunner?: NativeRunner, readonlyVerify = verify, private readonly detachVerify = verify, private readonly resumeSourceGuard?: () => (account: Account) => DirectoryIdentity) {
    super(home, directory, entry, verify, readonlyVerify);
    this.jobs = new ConversationJobs(entry, nativeRunner);
  }
  // A new installation continues with the folder that separation kept. The links left in an account
  // folder name it. Without them it has to be the only one.
  private keptRoot({ provider, directory }: Account) {
    const native = join(this.home, `.${provider}`), folder = workspaceFolders[provider][0];
    for (const path of [join(directory, folder), join(native, folder)]) {
      const kept = entryAt(path)?.isSymbolicLink() && this.separatedRoot(provider, dirname(resolve(dirname(path), readlinkSync(path))));
      if (kept) return kept;
    }
    if (!entryAt(native)?.isDirectory()) return;
    const kept = readdirSync(native).flatMap(name => this.separatedRoot(provider, join(native, name)) ?? []);
    return kept.length === 1 ? kept[0] : undefined;
  }
  ownsRoot(provider: Provider, path: string) {
    return this.readSnapshot().state.roots[provider]?.path === path || !!this.separatedRoot(provider, path);
  }
  // Separation also pointed Codex at the storage in that folder. Take that setting back before connecting again.
  reclaimStorage(account: Account, verify = this.verify) {
    if (account.provider !== 'codex') return;
    const root = this.readSnapshot().state.roots.codex ?? this.keptRoot(account);
    if (!root || !this.isSeparated('codex', root)) return;
    // An interrupted reconnection has already moved the folder away from the path that these links name.
    const names = (path: string, target: string) => entryAt(path)?.isSymbolicLink() && resolve(dirname(path), readlinkSync(path)) === target;
    if (conversationFolders.codex.every(folder => names(join(account.directory, folder), join(root.path, folder))))
      this.settings.releaseStorage(account, root.path, verify);
  }
  private createRoot(account: Account) {
    const { provider } = account, kept = this.keptRoot(account);
    if (kept) { this.owner(kept.path); return kept; }
    const parent = join(this.directory, 'workspaces');
    if (!entryAt(parent)) mkdirSync(parent, { mode: 0o700 });
    if (directoryIdentity(parent).path !== join(realpathSync(this.directory), 'workspaces')) throw changed();
    const path = join(parent, provider);
    if (!entryAt(path)) mkdirSync(path, { mode: 0o700 });
    const current = this.identity(path);
    if (current.path !== join(realpathSync(parent), provider)) throw changed();
    return { requested: current.requested, path: current.path, volume: current.volume, ino: current.ino };
  }
  private target(root: DirectoryIdentity, folder: string) {
    const path = join(root.path, folder);
    if (!entryAt(path)) mkdirSync(path, { mode: 0o700 });
    const target = this.identity(path);
    if (target.path !== path) throw changed();
    return { requested: target.requested, path, volume: target.volume, ino: target.ino };
  }
  resumeSourceBatch() { return this.currentAccessBatch(this.resumeSourceGuard?.(), true); }
  // A profile that failed its checks can be left out of a resume only when the
  // common workspace already has its conversations or it never had any.
  private mayHoldConversations(account: ProfileLocation) {
    const { state } = this.readSnapshot(), root = state.roots[account.provider], links = state.accounts[account.id]?.links;
    // Only the folder that was registered shows that the account never had conversations. A missing or replaced one does not.
    const lost = !entryAt(account.directory) || new ProfileRoots(this.home, this.directory, this.entry).moved(account);
    return conversationFolders[account.provider].some(folder => {
      const path = join(account.directory, folder);
      if (entryAt(path)) return !(root && this.points(path, join(root.path, folder)));
      return lost && links?.[folder]?.phase !== 'linked';
    });
  }
  assertNoConversations(account: ProfileLocation & Pick<Account, 'name'>, cause: unknown) {
    if (!this.mayHoldConversations(account)) return;
    throw new Error(`${account.name} 계정의 대화 폴더를 확인할 수 없어 이 대화의 최신 기록인지 비교하지 못했습니다. 계정 폴더를 복원하거나 계정을 새로고침한 뒤 다시 시도하세요. (${safeError(cause)})`, { cause });
  }
  sharesDefaultWorkspace(provider: Provider, directory: string) {
    const path = join(realpathSync(this.home), `.${provider}`);
    if (!entryAt(path)) return false;
    const { state } = this.readSnapshot();
    const linked = Object.values(state.accounts).find(item => item.directory === path && item.provider === provider);
    if (!linked) return false;
    this.assertConnected(state);
    const root = state.roots[provider];
    if (!root || this.check(root).path !== realpathSync(directory) || directoryIdentity(path).path !== path) return false;
    if (dirname(this.check(linked.backup).path) !== path) throw changed();
    return workspaceFolders[provider].every(folder => {
      const saved = linked.links[folder], target = join(root.path, folder);
      return saved?.phase === 'linked' && this.check(saved.target).path === target && this.points(join(path, folder), target);
    });
  }
  available(account: Account) { return this.access(account).directory !== account.directory; }
  assertRemovable(account: Account) {
    if (account.provider !== 'codex') return;
    const { state } = this.readSnapshot(), record = state.accounts[account.id];
    const path = record?.directory ?? join(realpathSync(this.home), basename(account.directory));
    if (hasPendingGoalReview(this.home, path, 'participant')) {
      throw new Error('이 계정의 Goal 선택이 끝나지 않았습니다. 원래 계정 폴더를 유지하고 계정 상세의 공통 파일 충돌 확인에서 선택하거나 기존 대화를 이어가 선택을 완료한 뒤 제거하세요.');
    }
    if (!record?.links.sessions || record.links.archived_sessions?.phase === 'linked') return;
    // A prepared folder can still be local, or its link can already be in place.
    const shared = state.roots.codex;
    if (!shared) throw changed();
    const root = this.check(shared), profile = this.owner(path);
    this.check(record.backup);
    const linked = (folder: string) => this.detachFolder(profile, record, folder, root, root.path).action !== 'local';
    if (linked('sessions') !== linked('archived_sessions')) {
      throw new Error('Codex 대화 폴더 연결이 끝나지 않았습니다. 계정 상세에서 공통 파일 충돌 확인을 열고 작업 폴더 연결을 완료한 뒤 제거하세요.');
    }
  }
  reclaimDefault(account: Account) {
    if (account.owned) return;
    const { state, bytes } = this.read();
    this.assertConnected(state);
    if (state.accounts[account.id]) return;
    const prior = Object.entries(state.accounts).find(([, value]) => value.provider === account.provider && value.directory === account.directory);
    if (!prior) return;
    const [id, record] = prior;
    this.detachAccount(id, record, [account]);
    this.verify(account);
    delete state.accounts[id];
    state.accounts[account.id] = record;
    this.save(state, bytes);
  }
  private ownedFolder(path: string) {
    if (!entryAt(path)) throw workspaceMissing(path);
    this.owner(path);
    return this.identity(path);
  }
  // Restored folders keep their paths and contents but get new identities. This only
  // reads them. apply() records the shared folders and the profiles approved by the caller.
  inspectRestored(transcripts: () => { provider: Provider; path: string }[]) {
    const { state, bytes } = this.read(), next = structuredClone(state);
    this.assertConnected(state);
    const shared: { directory: string; conversations: number; missing: number }[] = [], failures = new Map<Provider, unknown>();
    const observed = createHash('sha256').update(bytes ?? '');
    for (const [provider, saved] of Object.entries(state.roots) as [Provider, WorkspacePin][]) {
      try {
        const root = this.sharedPath(provider, saved);
        const links = Object.values(next.accounts).filter(record => record.provider === provider).flatMap(record => Object.entries(record.links));
        if (saved.path !== root || links.some(([folder, link]) => link.target.path !== join(root, folder))) throw changed();
        const current = this.ownedFolder(root), targets = new Map([...new Set(links.map(([folder]) => folder))].map(folder => [folder, this.ownedFolder(join(root, folder))]));
        if (filesystemIdentityMatches(current, saved) && links.every(([folder, link]) => filesystemIdentityMatches(targets.get(folder)!, link.target))) continue;
        const known = transcripts().filter(item => item.provider === provider && item.path.startsWith(root + '/'));
        const missing = known.filter(item => !entryAt(item.path)?.isFile()).length;
        if (known.length && missing === known.length) throw new Error(`이 폴더에는 SwapDesk에 기록된 대화가 하나도 없어 원래 공통 작업 공간인지 확인할 수 없습니다. 현재 폴더를 보존하고 백업에서 원본을 복원하세요. 이미 삭제한 대화라면 작업 목록에서 해당 기록을 정리한 뒤 다시 검사하세요: ${root}`);
        next.roots[provider] = pin(current);
        for (const [folder, link] of links) link.target = pin(targets.get(folder)!);
        shared.push({ directory: root, conversations: known.length, missing });
        observed.update(JSON.stringify([current, ...targets.values(), known.length, missing]));
      } catch (error) { failures.set(provider, error); }
    }
    const backups = new Map<string, WorkspacePin>();
    return {
      shared,
      pending: (account: ProfileLocation) => {
        const backup = state.accounts[account.id]?.backup;
        return !!backup && (failures.has(account.provider) || !!entryAt(backup.path)?.isDirectory() && !filesystemIdentityMatches(this.identity(backup.path), backup));
      },
      // The saved links and the originals folder named after this account prove the folder's owner.
      profile: (account: ProfileLocation, accountRoot: DirectoryIdentity, compare = false) => {
        const failure = failures.get(account.provider), record = next.accounts[account.id];
        if (!record) return { linked: false };
        if (failure) throw failure;
        const path = record.backup.path, root = next.roots[account.provider];
        // A default folder keeps the originals name of its earlier registration.
        const named = basename(path) === originalsFolder + account.id || !account.owned && basename(path).startsWith(originalsFolder);
        if (!root || record.provider !== account.provider || accountRoot.path !== record.directory || dirname(path) !== accountRoot.path || !named) throw changed();
        verifyDirectory(accountRoot);
        const backup = this.ownedFolder(path), sharedRoot = directoryIdentity(root.path), folders = workspaceFolders[account.provider];
        for (const folder of folders) {
          const link = join(accountRoot.path, folder);
          if (record.links[folder]?.phase === 'linked' && !this.points(link, join(root.path, folder)))
            throw new Error(`계정 폴더가 공통 작업 공간에 연결되어 있지 않습니다. 현재 파일을 보존하고 백업에서 다음 위치의 연결을 복원한 뒤 다시 검사하세요: ${link}`);
          this.detachFolder(accountRoot, record, folder, sharedRoot, root.path);
        }
        const moved = !filesystemIdentityMatches(backup, record.backup);
        let files = 0, differences = 0;
        // Consent covers the retained files, including the absence of a shared version.
        if (moved) for (const folder of folders) for (const relative of workspaceFiles(path, folder).sort()) {
          files++;
          if (!compare) { const { dev, ino, size, mtimeNs, ctimeNs } = lstatSync(join(path, relative), { bigint: true }); observed.update([relative, dev, ino, size, mtimeNs, ctimeNs].join(':')); continue; }
          const original = readFileReference(path, join(path, relative))!, current = readFileReference(root.path, join(root.path, relative), true);
          observed.update(JSON.stringify([original, current]));
          if (current?.digest !== original.digest) differences++;
        }
        verifyDirectory(sharedRoot); verifyDirectory(accountRoot);
        if (moved) { backups.set(account.id, pin(backup)); observed.update(JSON.stringify(backup)); }
        return { linked: true, ...(moved ? { backup: { directory: path, files, differences } } : {}) };
      },
      revision: () => shared.length || backups.size ? observed.copy().digest('hex') : undefined,
      apply: (approved: string[]) => {
        const accounts = approved.filter(id => backups.has(id));
        if (!shared.length && !accounts.length) return;
        for (const id of accounts) { next.accounts[id].backup = backups.get(id)!; delete next.accounts[id].reviewed; }
        this.save(next, bytes);
      },
    };
  }
  private assertConnectable(account: Account, accountRoot: DirectoryIdentity, shared?: string) {
    for (const folder of workspaceFolders[account.provider]) {
      const path = join(accountRoot.path, folder), entry = entryAt(path);
      if (entry && !entry.isDirectory() && !(shared && this.points(path, join(shared, folder)))) throw separatelyLinked(folder);
    }
  }
  private async inspectFiles(account: Account) {
    if (this.closed) throw changed();
    const accountRoot = this.verify(account), { state } = this.read(), saved = state.roots[account.provider], record = state.accounts[account.id];
    this.assertConnected(state);
    if (!saved) {
      if (record) throw changed();
      this.assertConnectable(account, accountRoot, this.keptRoot(account)?.path);
      return { conflicts: [] as WorkspaceConflict[], revision: createHash('sha256').update(JSON.stringify([account.id, accountRoot])).digest('hex') };
    }
    const root = this.check(saved);
    if (record && (record.provider !== account.provider || record.directory !== accountRoot.path)) throw changed();
    if (!record) this.assertConnectable(account, accountRoot, root.path);
    const conflicts: WorkspaceConflict[] = [];
    for (const folder of workspaceFolders[account.provider]) {
      const retained = record?.links[folder]?.phase === 'linked';
      if (retained && !this.points(join(accountRoot.path, folder), join(root.path, folder))) throw changed();
      const source = !retained && entryAt(join(accountRoot.path, folder))?.isDirectory() ? accountRoot : record ? this.check(record.backup) : accountRoot;
      if (!entryAt(join(source.path, folder)) && !(retained && account.provider === 'codex' && folder === 'sessions')) continue;
      const guard = () => { if (this.closed) throw changed(); this.verify(account); verifyDirectory(root); verifyDirectory(source); };
      const result = await this.jobs.run({ action: 'workspace', home: this.home, storageDirectory: this.directory, entry: this.entry,
        account: { id: account.id, provider: account.provider, directory: source.path, root: source },
        target: { id: account.id, provider: account.provider, directory: root.path, root }, profiles: [{ id: account.id, provider: account.provider, directory: accountRoot.path, root: accountRoot }], roots: [source, root, accountRoot],
        session: { id: randomUUID(), accountId: account.id, provider: account.provider, kind: 'work', cwd: this.home, nativeId: null, transcript: null }, dryRun: true, folder, workspaceRetained: retained }, guard);
      if (!result.workspaceConflicts) throw changed();
      for (const conflict of result.workspaceConflicts) {
        const reviewed = retained && record?.reviewed?.[conflict.path];
        if (reviewed && [conflict.revision, conflict.settled].includes(reviewed)) continue;
        const prior = conflicts.find(item => item.path === conflict.path);
        if (!prior) conflicts.push(conflict);
        else if (prior.revision !== conflict.revision) throw changed();
      }
    }
    conflicts.sort((a, b) => a.path.localeCompare(b.path));
    return { conflicts, incomplete: this.incomplete(account, record), originals: record?.backup.path ?? join(accountRoot.path, originalsFolder + account.id),
      revision: createHash('sha256').update(JSON.stringify({ account: account.id, accountRoot, root, record, conflicts: conflicts.map(({ copies: _copies, ...conflict }) => conflict) })).digest('hex') };
  }
  async inspect(account: Account): Promise<WorkspaceInspection> {
    const { conflicts, revision, incomplete, originals } = await this.inspectFiles(account);
    return { revision, ...(incomplete ? { incomplete } : {}), ...(conflicts.length ? { originals } : {}), conflicts: conflicts.map(({ path, original, shared, kind, goal, missingShared, copies }) => ({ path, original, shared, ...(kind && kind !== 'file' ? { kind } : {}), ...(goal ? { goal } : {}), ...(missingShared ? { missingShared } : {}), ...(copies ? { copies } : {}) })) };
  }
  // `workUsing` names the running work that has a shared conversation open. Its CLI would keep writing to the replaced file.
  async resolve(account: Account, revision: string, selections?: { path: string; use: 'original' | 'shared' }[], workUsing: (path: string) => string | undefined = () => undefined) {
    if (this.pending.has(account.provider)) throw new Error('공통 작업 공간을 준비 중입니다. 완료한 뒤 다시 확인하세요.');
    const operation = (async () => {
      const inspected = await this.inspectFiles(account);
      if (inspected.revision !== revision) throw new Error('확인하는 동안 공통 작업 파일이 변경되었습니다. 충돌을 다시 확인하세요.');
      const selected = new Map(selections?.map(choice => [choice.path, choice.use]));
      if (selections && (selected.size !== selections.length || inspected.conflicts.length !== selected.size || inspected.conflicts.some(item => !selected.has(item.path)))) throw changed();
      const work = inspected.conflicts.filter(item => item.kind === 'transcript' && selected.get(item.path) === 'original').map(item => workUsing(item.shared)).find(Boolean);
      if (work) throw new Error(`실행 중인 작업이 바꾸려는 공통본을 쓰고 있습니다: ${work}. 작업을 종료한 뒤 다시 선택하세요.`);
      if (!selections && inspected.conflicts.some(item => item.kind === 'goal' || item.kind === 'transcript')) throw new Error('이어갈 대화와 Goal을 명시적으로 선택하세요.');
      if (!selections && inspected.conflicts.some(item => item.missingShared)) throw new Error('공통본이 없습니다. 계정 원본 복원 여부를 선택하세요.');
      const choices = inspected.conflicts.map(item => ({ path: item.path, revision: item.revision, settled: item.settled, use: selected.get(item.path) ?? 'shared' as const }));
      return this.connect(account, choices);
    })().finally(() => this.pending.delete(account.provider));
    this.pending.set(account.provider, operation); return operation;
  }
  async prepare(account: Account, afterFirstSharing = false, validatedDigest?: string | null): Promise<Account> {
    this.assertConnected();
    if (this.closed) throw new Error('앱 종료 중에는 공통 작업 공간을 변경할 수 없습니다.');
    const key = account.provider, existing = this.pending.get(key);
    // The account that started it reports its failure.
    if (existing) { await existing.catch(() => {}); return this.prepare(account); }
    const operation = (async () => {
      if (afterFirstSharing) {
        // Reserve this provider before letting timers run between the CLI
        // publications and the first workspace plan.
        const { id, directory } = account, root = this.verify(account);
        await nextTurn(); await nextTurn();
        if (this.closed || account.id !== id || account.provider !== key || account.directory !== directory) throw changed();
        this.verify(account); verifyDirectory(root);
      }
      return this.connect(account, [], afterFirstSharing ? undefined : validatedDigest);
    })().finally(() => this.pending.delete(key));
    this.pending.set(key, operation); return operation;
  }
  private incomplete(account: Account, record?: WorkspaceState['accounts'][string]) {
    return !!record && workspaceFolders[account.provider].some(folder => record.links[folder]?.phase !== 'linked');
  }
  // An interruption leaves an account partly linked. A check may finish that, but never links a new account.
  async finishConnecting(account: Account) {
    if (this.incomplete(account, this.readSnapshot().state.accounts[account.id])) await this.prepare(account);
  }
  // Gives every linked Claude account its own plugins folder, including accounts removed from the app.
  async separatePlugins(accounts: () => Account[], only?: string) {
    const { state } = this.readSnapshot();
    for (const [id, record] of Object.entries(state.accounts)) {
      if (only && id !== only || !entryAt(record.directory) || !record.links.plugins && !this.lostPlugins(state, record)) continue;
      // The account that started it reports its failure.
      while (this.pending.has('claude')) await this.pending.get('claude')!.catch(() => {});
      if (this.closed || this.detaching) return;
      const operation = this.separateOrKeepPlugins(id, () => this.inTurn(() => this.separatePluginFolder(id, accounts()))).finally(() => this.pending.delete('claude'));
      this.pending.set('claude', operation);
      await operation;
    }
  }
  private pluginsTarget(directory: string) {
    const path = join(directory, 'plugins');
    return entryAt(path)?.isSymbolicLink() ? resolve(directory, readlinkSync(path)) : undefined;
  }
  // 0.3.33 connected separated accounts again without this link and deleted its record. Only SwapDesk gives a folder that name.
  private lostPlugins({ roots: { claude } }: WorkspaceState, record: WorkspaceState['accounts'][string]) {
    const target = claude && record.provider === 'claude' && this.pluginsTarget(record.directory);
    return !!target && target === join(this.portableDestination('claude', claude), 'plugins') && !entryAt(target);
  }
  // Work can start with the shared folder. The next start tries again.
  private async separateOrKeepPlugins(id: string, separate: () => Promise<void>) {
    try { await separate(); }
    catch (error) { if (!this.closed) await this.reportPlugins(id, pluginFolderKept, failureDetail(error), true); }
  }
  private async separatePluginFolder(id: string, accounts: Account[]) {
    const { state } = this.readSnapshot(), record = state.accounts[id];
    if (!record || !record.links.plugins && !this.lostPlugins(state, record)) return;
    const account = accounts.find(item => item.id === id) ?? this.workspaceProfile(id, record) as Account, accountRoot = this.detachVerify(account);
    if (account.provider !== 'claude' || record.provider !== 'claude' || record.directory !== accountRoot.path || !state.roots.claude) throw changed();
    const root = this.check(state.roots.claude), shared = join(root.path, 'plugins'), target = this.pluginsTarget(accountRoot.path);
    const places = [root.path, state.detach?.providers.claude?.source.path, this.portableDestination('claude', state.roots.claude)];
    // A folder of its own or a link the user made stays.
    if (!entryAt(join(accountRoot.path, 'plugins')) || target && places.some(place => place && target === join(place, 'plugins'))) {
      const { own, copied } = this.settings.ownMarketplaces(account, this.detachVerify);
      const alone = Object.values(state.accounts).filter(item => item.provider === 'claude').length === 1;
      const { left, failure } = await copySharedPlugins(accountRoot, entryAt(shared) ? directoryIdentity(shared) : null, alone ? undefined : own, this.entry, this.inspections);
      // Claude adds a marketplace again when the account's settings still declare it.
      const names = left.filter(name => !Object.hasOwn(own, name) && !copied.includes(name));
      if (failure) await this.reportPlugins(id, emptyPluginFolder, failureDetail(failure), true);
      else if (names.length) await this.reportPlugins(id, leftMarketplaces, names.join(', '), false);
    }
    await removeAbandonedCopies(accountRoot);
    const current = this.read();
    delete current.state.accounts[id]?.links.plugins;
    this.save(current.state, current.bytes);
  }
  private assertPreparing() { if (this.closed) throw new Error('공통 작업 공간 준비를 취소했습니다. 원본을 보존했습니다.'); }
  // Every account shares one record of the connections. Commands and the app change it one at a time.
  private inTurn<T>(run: () => Promise<T>) { return this.writer.inTurn(run, () => this.assertPreparing()); }
  private connected(account: Account) {
    const { state } = this.readSnapshot(), record = state.accounts[account.id];
    this.assertConnected(state);
    if (!record || record.links.plugins || !workspaceFolders[account.provider].every(folder => record.links[folder]?.phase === 'linked')) return;
    verifyDirectory(this.verify(account));
    return this.linkedAccount(account, state);
  }
  private async connect(account: Account, choices: WorkspaceChoice[] = [], validatedDigest?: string | null) {
    this.assertConnected();
    if (validatedDigest === undefined) await this.settings.inTurn(() => { this.reclaimStorage(account); this.settings.validate(account); }, () => this.assertPreparing());
    return !choices.length && this.connected(account) || this.inTurn(() => this.connectFolders(account, choices));
  }
  private async connectFolders(account: Account, choices: WorkspaceChoice[]) {
    this.reclaimDefault(account);
    const accountRoot = this.verify(account);
    if (this.sharesPlugins(account)) await this.separateOrKeepPlugins(account.id, () => this.separatePluginFolder(account.id, [account]));
    // Another command can have connected the account before this turn.
    const connected = !choices.length && this.connected(account);
    if (connected) return connected;
    const folders = workspaceFolders[account.provider];
    let { state, bytes } = this.read();
    this.assertConnected(state);
    let record = state.accounts[account.id];
    if (record && !state.roots[account.provider]) throw changed();
    // The new root, backup and initial plan are one verified publication. No
    // originals are moved or linked before the prepared record reaches disk.
    const root = this.check(state.roots[account.provider] ??= this.createRoot(account));
    const { id, provider, directory } = account;
    const guard = () => {
      this.assertPreparing();
      if (account.id !== id || account.provider !== provider || account.directory !== directory) throw changed();
      this.writer.assertRoot(); this.verify(account); verifyDirectory(accountRoot); verifyDirectory(root);
    };
    guard();
    if (!record) {
      const path = join(accountRoot.path, originalsFolder + account.id);
      if (!entryAt(path)) mkdirSync(path, { mode: 0o700 });
      const backup = this.identity(path);
      record = { provider: account.provider, directory: accountRoot.path, backup: { requested: backup.requested, path: backup.path, volume: backup.volume, ino: backup.ino }, links: {} };
      state.accounts[account.id] = record;
    }
    if (record.provider !== account.provider || record.directory !== accountRoot.path) throw changed();
    const backupRoot = this.check(record.backup);
    const reload = () => {
      const current = this.read();
      this.assertConnected(current.state);
      if (!isDeepStrictEqual(current.state.roots[account.provider], state.roots[account.provider]) ||
          !isDeepStrictEqual(current.state.accounts[account.id], state.accounts[account.id])) throw changed();
      ({ state, bytes } = current);
      record = state.accounts[account.id];
    };
    const checkLinked = (count: number) => {
      for (const folder of folders.slice(0, count)) {
        const saved = record.links[folder], target = join(root.path, folder);
        if (saved?.phase !== 'linked' || this.check(saved.target).path !== target || !this.points(join(accountRoot.path, folder), target)) throw changed();
      }
    };
    if (account.provider === 'codex') {
      // Both histories share one Goal database. Reject independent links before
      // moving either history, even when archived_sessions is checked second.
      for (const folder of ['sessions', 'archived_sessions']) {
        const path = join(accountRoot.path, folder), stat = entryAt(path);
        if (stat && !stat.isDirectory() && !this.points(path, join(root.path, folder))) {
          throw separatelyLinked(folder);
        }
      }
    }
    for (let index = 0; index < folders.length; index++) {
      const folder = folders[index];
      guard(); verifyDirectory(backupRoot);
      const from = join(accountRoot.path, folder), target = join(root.path, folder), original = join(backupRoot.path, folder);
      const saved = record.links[folder];
      if (saved?.phase === 'linked') {
        if (this.check(saved.target).path !== target || !this.points(from, target)) throw changed();
        if (choices.some(choice => choice.path.startsWith(folder + '/') || account.provider === 'codex' && (folder === 'sessions' || folder === 'archived_sessions') && choice.path.startsWith('Goal/'))) {
          await this.jobs.run({ action: 'workspace', home: this.home, storageDirectory: this.directory, entry: this.entry,
            account: { id: account.id, provider: account.provider, directory: backupRoot.path, root: backupRoot },
            target: { id: account.id, provider: account.provider, directory: root.path, root },
            profiles: [{ id: account.id, provider: account.provider, directory: accountRoot.path, root: accountRoot }], roots: [backupRoot, accountRoot, root],
            session: { id: randomUUID(), accountId: account.id, provider: account.provider, kind: 'work', cwd: this.home, nativeId: null, transcript: null },
            dryRun: false, workspaceRetained: true, folder, workspaceChoices: choices }, guard);
          reload();
        }
        continue;
      }
      // A failed batch completion can leave every remaining link installed.
      // Only finish its journal when no original or pending choice needs work.
      if (index && saved && !choices.length && index + 1 < folders.length) {
        const remaining = folders.slice(index);
        if (remaining.every(name => {
          const link = record.links[name], destination = join(root.path, name);
          return link?.phase === 'prepared' && !link.hadOriginal && link.target.requested === destination &&
            !entryAt(join(backupRoot.path, name)) && entryAt(destination)?.isDirectory() &&
            this.points(join(accountRoot.path, name), destination);
        })) {
          await nextTurn(); await nextTurn();
          guard(); verifyDirectory(backupRoot); reload();
          for (const name of remaining) {
            const link = record.links[name];
            if (entryAt(join(backupRoot.path, name)) || !entryAt(join(root.path, name)) ||
                !isDeepStrictEqual(this.target(root, name), link.target)) throw changed();
            link.phase = 'linked';
          }
          guard(); verifyDirectory(backupRoot); checkLinked(folders.length);
          this.save(state, bytes);
          await nextTurn(); await nextTurn();
          guard(); verifyDirectory(backupRoot); reload();
          checkLinked(folders.length);
          break;
        }
      }
      const targetPin = this.target(root, folder);
      if (saved && this.check(saved.target).path !== target) throw changed();
      const current = entryAt(from), retained = entryAt(original);
      if (current && !current.isDirectory() && !this.points(from, target)) throw separatelyLinked(folder);
      if (current?.isDirectory() && retained) throw changed();
      const planned: typeof record.links = {
        [folder]: { target: targetPin, hadOriginal: !!saved?.hadOriginal || !!current?.isDirectory() || !!retained?.isDirectory(), phase: 'prepared' }
      };
      // Keep the first interruption point. Subsequent absent folders have no
      // originals to transfer, so they can share a prepare and a completion.
      if (index && !saved && !current && !retained) {
        while (index + 1 < folders.length) {
          const next = folders[index + 1];
          if (record.links[next] || entryAt(join(accountRoot.path, next)) || entryAt(join(backupRoot.path, next))) break;
          planned[next] = { target: this.target(root, next), hadOriginal: false, phase: 'prepared' };
          index++;
        }
      }
      const batch = Object.keys(planned);
      const checkAbsent = () => {
        checkLinked(index + 1 - batch.length);
        for (const name of batch) {
          if (entryAt(join(accountRoot.path, name)) || entryAt(join(backupRoot.path, name)) ||
              this.check(planned[name].target).path !== join(root.path, name)) throw changed();
        }
      };
      // Only empty batches can yield between target creation, publication and
      // linking. Keep the plan separate until the journal has been reloaded.
      if (batch.length > 1) { await nextTurn(); await nextTurn(); }
      guard(); verifyDirectory(backupRoot);
      if (batch.length > 1) { reload(); checkAbsent(); }
      Object.assign(record.links, planned);
      if (bytes) this.save(state, bytes);
      // A new file locks the state folder while it is created, and preparing settings can create one there too.
      else await this.settings.inTurn(() => { guard(); this.save(state, null); }, guard);
      if (batch.length > 1) { await nextTurn(); await nextTurn(); }
      guard();
      let checks: WorkspaceCheck[] | undefined;
      if (current?.isDirectory()) {
        checks = await this.merge(account, accountRoot, accountRoot, root, folder, guard, choices);
        // Files left behind already exist in the shared folder; keep them as this account's originals.
        const before = lstatSync(from, { bigint: true });
        moveWorkspaceEntry(accountRoot, backupRoot, folder, before, this.entry);
      } else if (retained?.isDirectory()) checks = await this.merge(account, backupRoot, accountRoot, root, folder, guard, choices);
      if (checks && (checks.length || workspaceFiles(backupRoot.path, folder).length)) {
        await this.jobs.run({ action: 'workspace', home: this.home, storageDirectory: this.directory, entry: this.entry,
          account: { id: account.id, provider: account.provider, directory: backupRoot.path, root: backupRoot },
          target: { id: account.id, provider: account.provider, directory: root.path, root }, profiles: [], roots: [backupRoot, root],
          session: { id: randomUUID(), accountId: account.id, provider: account.provider, kind: 'work', cwd: this.home, nativeId: null, transcript: null },
          dryRun: true, folder, workspaceChecks: checks }, guard);
      }
      guard(); verifyDirectory(backupRoot); reload();
      if (batch.length > 1) checkAbsent();
      for (const name of batch) {
        const path = join(accountRoot.path, name), destination = join(root.path, name);
        if (this.check(record.links[name].target).path !== destination) throw changed();
        if (batch.length > 1 && entryAt(join(backupRoot.path, name))) throw changed();
        if (!entryAt(path)) symlinkSync(destination, path, 'dir');
        if (!this.points(path, destination)) throw changed();
        record.links[name].phase = 'linked';
      }
      this.save(state, bytes);
      // The caller can immediately publish profile settings. Give a newly
      // linked batch its own turn, without pausing a pending review decision.
      if (index + 1 < folders.length || (batch.length > 1 && !choices.length)) {
        // A single immediate from a worker callback can run before timers and
        // other ready I/O from the same turn have been serviced.
        await nextTurn(); await nextTurn();
        guard(); verifyDirectory(backupRoot); reload();
        checkLinked(index + 1);
      }
    }
    if (choices.length) {
      guard(); reload();
      const reviewed = state.accounts[account.id].reviewed ??= {};
      for (const choice of choices) if (choice.settled || choice.use === 'shared') reviewed[choice.path] = choice.settled ?? choice.revision;
      this.save(state, bytes);
    }
    guard(); return this.access(account);
  }
  private async merge(account: Account, source: DirectoryIdentity, accountRoot: DirectoryIdentity, root: DirectoryIdentity, folder: string, guard: () => void, choices: WorkspaceChoice[]) {
    // A CLI still writing to the account folder can add files after a pass; repeat until only intentional leftovers remain.
    for (let pass = 0; ; pass++) {
      const result = await this.jobs.run({ action: 'workspace', home: this.home, storageDirectory: this.directory, entry: this.entry,
        account: { id: account.id, name: account.name, provider: account.provider, directory: source.path, root: source },
        target: { id: account.id, provider: account.provider, directory: root.path, root }, profiles: [{ id: account.id, provider: account.provider, directory: accountRoot.path, root: accountRoot }], roots: [source, root, accountRoot],
        session: { id: randomUUID(), accountId: account.id, provider: account.provider, kind: 'work', cwd: this.home, nativeId: null, transcript: null }, dryRun: false, folder, workspaceChoices: choices }, guard);
      if (!result.workspaceLeftovers || !result.workspaceChecks) throw changed();
      const leftovers = new Set(result.workspaceLeftovers);
      guard(); if (workspaceFiles(source.path, folder).every(path => leftovers.has(path))) return result.workspaceChecks;
      if (pass >= 2) throw new Error('공유할 원본에 다른 실행이 계속 파일을 추가하고 있습니다. 기존 CLI를 종료한 뒤 다시 시도하세요. 기존 폴더를 보존했습니다.');
    }
  }
  transcript(account: Account, path: string | null, verifiedDirectory?: string) {
    if (!path) return null;
    const directory = verifiedDirectory ?? this.access(account).directory;
    if (directory === account.directory) return path;
    const rel = relative(realpathSync(account.directory), resolve(path));
    if (rel && !rel.startsWith('../') && !rel.startsWith('/') && workspaceFolders[account.provider].includes(rel.split('/')[0])) return join(directory, rel);
    return path;
  }
  transcriptOriginalRoot(account: Account, original: string, mapped: string) {
    if (account.provider !== 'codex' || original === mapped || entryAt(mapped)) return;
    const { state } = this.readSnapshot(), record = state.accounts[account.id];
    if (!record || record.directory !== realpathSync(account.directory)) throw changed();
    const rel = relative(record.directory, resolve(original));
    if (!rel.startsWith('sessions/') || mapped !== join(this.linkedAccount(account, state).directory, rel)) throw changed();
    return this.check(record.backup);
  }
  environment(account: Account, env: NodeJS.ProcessEnv) {
    const work = this.access(account);
    if (account.provider === 'codex' && work.directory !== account.directory) env.CODEX_SQLITE_HOME = work.directory;
    return env;
  }
  detachProfiles(): Pick<Account, 'id' | 'provider' | 'directory'>[] {
    return Object.entries(this.readSnapshot().state.accounts).map(([id, { provider, directory }]) => ({ id, provider, directory }));
  }
  removedProfiles(accounts: Account[]) {
    return Object.entries(this.readSnapshot().state.accounts).filter(([id]) => !accounts.some(account => account.id === id)).map(([id, record]) => this.workspaceProfile(id, record) as Account);
  }
  // Removing an account leaves its CLI and its links intact. These profiles
  // may still own automations or recovery records for the shared conversations.
  retainedCodexWorkspace(accounts: Account[],
    batch: (profiles: ProfileLocation[]) => (profile: ProfileLocation) => DirectoryIdentity): RetainedCodexWorkspace | undefined {
    const { state } = this.read(), saved = state.roots.codex;
    if (!saved) return;
    const current = new Set(accounts.map(account => account.id));
    const retained = Object.entries(state.accounts)
      .filter(([id, record]) => record.provider === 'codex' && !current.has(id))
      .map(([id, record]) => this.workspaceProfile(id, record));
    if (!retained.length) return;
    this.assertConnected(state);
    if (saved.path !== this.sharedPath('codex', saved)) throw changed();
    const root = this.check(saved);
    this.owner(root.path);
    const result: RetainedCodexWorkspace = { root: { ...root, volume: saved.volume }, profiles: new Map() };
    const verify = batch([...accounts, ...retained]);
    for (const profile of retained) {
      try {
        const directory = verify(profile);
        this.owner(directory.path);
        const record = state.accounts[profile.id];
        if (directory.path !== record.directory || dirname(record.backup.path) !== directory.path ||
            this.linkedAccount(profile, state).directory !== saved.path) throw changed();
        result.profiles.set(profile.id, directory.path);
      } catch { (result.unverifiedProfiles ??= []).push(profile.directory); }
    }
    return result;
  }
  verifyDetachProfile(profile: Pick<Account, 'id' | 'provider' | 'directory'>, accounts: Account[]) {
    const record = this.read().state.accounts[profile.id];
    if (!record || record.provider !== profile.provider || record.directory !== profile.directory) throw changed();
    return this.detachAccount(profile.id, record, accounts);
  }
  verifyPortableRoot(provider: Provider, path: string): DirectoryIdentity {
    const saved = this.read().state.detach?.providers[provider];
    if (!saved || saved.destination !== path || path !== this.portableDestination(provider, saved.source) || !saved.parent) throw changed();
    this.check(saved.parent);
    return this.relocated(saved);
  }
  private owner(path: string) {
    const stat = entryAt(path);
    if (!stat) throw workspaceMissing(path);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0 || realpathSync(path) !== path) throw changed();
    return directoryIdentity(path);
  }
  private workspaceProfile(id: string, record: WorkspaceState['accounts'][string]): ProfileLocation {
    const native = join(this.home, `.${record.provider}`), prefix = `.${record.provider}-`;
    if (record.directory !== native && (!basename(record.directory).startsWith(prefix) || dirname(record.directory) !== realpathSync(this.home))) throw changed();
    return { id, provider: record.provider, directory: record.directory, slug: record.directory === native ? 'default' : basename(record.directory).slice(prefix.length), owned: record.directory !== native };
  }
  private detachAccount(id: string, record: WorkspaceState['accounts'][string], accounts: Account[]) {
    const known = accounts.find(account => account.id === id);
    if (known && (known.provider !== record.provider || known.directory !== record.directory)) throw changed();
    const account = known ?? this.workspaceProfile(id, record) as Account;
    const root = this.detachVerify(account);
    this.owner(root.path); this.check(record.backup);
    if (root.path !== record.directory || dirname(record.backup.path) !== root.path) throw changed();
    return root;
  }
  private relocated(value: WorkspaceRelocation) {
    const current = this.identity(value.destination);
    if (current.path !== value.destination || !filesystemIdentityMatches(current, value.source)) throw changed();
    this.owner(current.path);
    return current;
  }
  private detachFolder(account: DirectoryIdentity, record: WorkspaceState['accounts'][string], folder: string, sharedRoot: DirectoryIdentity,
    source: string, destination?: string) {
    const path = join(account.path, folder), backup = join(record.backup.path, folder), original = join(source, folder);
    const portable = destination && join(destination, folder), saved = record.links[folder];
    const stat = entryAt(path), previous = stat?.isSymbolicLink() ? readlinkSync(path) : undefined;
    const resolved = previous === undefined ? undefined : resolve(account.path, previous);
    const pointsToWorkspace = resolved !== undefined && (resolved === original || resolved === portable);
    const observed = [path, stat ? [String(stat.dev), String(stat.ino), previous] : null] as unknown[];
    if (!saved) {
      if (pointsToWorkspace) throw changed();
      return { action: 'local' as const, observed };
    }
    const current = this.identity(join(sharedRoot.path, folder));
    if (current.path !== join(sharedRoot.path, folder) || !filesystemIdentityMatches(current, saved.target)) throw changed();
    observed.push(current);
    if (pointsToWorkspace) return { action: 'linked' as const, observed };
    if (saved.phase === 'linked') throw changed();
    const retained = entryAt(backup);
    observed.push(retained ? [String(retained.dev), String(retained.ino)] : null);
    if ((!retained || retained.isDirectory()) && !previous) {
      if (!retained && (stat?.isDirectory() || !stat && !saved.hadOriginal)) return { action: 'local' as const, observed };
      if (!stat && retained?.isDirectory() && saved.hadOriginal) return { action: 'install' as const, observed };
    }
    throw new Error(`부분 연결된 폴더 상태를 확인할 수 없습니다. 계정 폴더 ${path}, 보존본 ${backup}, 공유본 ${current.path}을 확인하고 계정 폴더를 복구한 뒤 다시 분리하세요.`);
  }
  private async assertNoExternalWorkspaceWriter(roots: DirectoryIdentity[]) {
    for (const root of roots) verifyDirectory(root);
    const paths = roots.map(root => root.path);
    const unavailable = (cause?: unknown) => new Error(`macOS에서 이동할 공통 폴더의 열린 파일을 확인하지 못했습니다. 해당 폴더의 접근 권한과 열린 CLI·편집기를 확인한 뒤 다시 시도하세요: ${paths.join(', ')}`, { cause });
    const uid = process.getuid?.();
    if (uid === undefined) throw unavailable();
    let result;
    try {
      result = await run('/usr/sbin/lsof', ['-nP', '-a', '-u', String(uid), ...paths.flatMap(path => ['+D', path]), '-F0pfa'], { LC_ALL: 'C' },
        { scope: this.inspections, timeout: 15000, completeStdoutBytes: 512 * 1024 });
    } catch (error) { throw unavailable(error); }
    let pid = 0, numericFd = false, unknownMode = 0;
    for (const field of result.stdout.split('\0')) {
      const value = field.replace(/^\n/, '');
      if (value.startsWith('p')) { pid = Number(value.slice(1)); numericFd = false; }
      else if (value.startsWith('f')) numericFd = /^f\d+$/.test(value);
      else if (numericFd && pid > 0 && pid !== process.pid && value.startsWith('a') && value !== 'ar') {
        if (value !== 'aw' && value !== 'au') { unknownMode = pid; continue; }
        throw new Error(`다른 프로세스(PID ${pid})가 공통 폴더의 파일을 쓰기용으로 열었습니다. 해당 CLI 또는 편집기를 닫은 뒤 다시 시도하세요: ${paths.join(', ')}`);
      }
    }
    const problem = writerCheckProblem(result.stderr, roots);
    // lsof also exits 1 when its selection contains no open files.
    if ((result.code !== 0 && result.code !== 1) || problem || unknownMode)
      throw unavailable(new Error(`lsof exit ${result.code}${unknownMode ? `, unknown access mode (PID ${unknownMode})` : ''}: ${problem}`));
    for (const root of roots) verifyDirectory(root);
  }
  async inspectDetach(accounts: Account[], portableSqliteAccountIds?: Set<string>): Promise<WorkspaceDetachInspection> {
    if (this.closed || this.pending.size || this.detaching) throw new Error('공통 작업 공간 작업이 진행 중입니다. 완료 후 다시 시도하세요.');
    this.writer.assertRoot();
    const { state, bytes } = this.read(), status = this.status(), observed: unknown[] = [];
    if (status.status !== 'detached') {
      const roots = (Object.entries(state.roots) as [Provider, WorkspacePin][]).map(([provider, saved]) => {
        const relocation = state.detach?.providers[provider];
        if (relocation && relocation.destination !== this.portableDestination(provider, relocation.source)) throw changed();
        return relocation && entryAt(relocation.destination) ? this.relocated(relocation) : this.check(saved);
      });
      if (roots.length) await this.assertNoExternalWorkspaceWriter(roots);
      if (this.closed || this.pending.size || this.detaching || Buffer.compare(bytes ?? Buffer.alloc(0), this.read().bytes ?? Buffer.alloc(0))) throw changed();
    }
    for (const [provider, saved] of Object.entries(state.roots) as [Provider, WorkspacePin][]) {
      const relocation = state.detach?.providers[provider], destination = relocation?.destination ?? this.portableDestination(provider, saved);
      if (destination !== this.portableDestination(provider, relocation?.source ?? saved)) throw changed();
      const native = dirname(destination), parent = entryAt(native);
      if (parent) {
        const root = this.owner(native);
        if (relocation?.parent) this.check(relocation.parent);
        observed.push(root);
      } else {
        if (relocation?.parent) throw changed();
        observed.push(this.owner(realpathSync(this.home)));
      }
      if (relocation && entryAt(destination)) observed.push(this.relocated(relocation));
      else {
        if (destination !== saved.path && entryAt(destination)) throw new Error('분리할 작업 공간의 저장 위치가 이미 사용 중입니다. 기존 폴더를 보존했습니다.');
        observed.push(this.check(saved));
      }
      if (relocation && entryAt(relocation.source.path) && relocation.source.path !== destination) {
        const source = this.check(relocation.source);
        if (entryAt(destination)) throw changed();
        observed.push(source);
      }
    }
    if (!state.detach && state.roots.codex) assertSharedGoalReviewsComplete(this.home, state.roots.codex.path);
    const portableSqlite = new Set<string>();
    for (const [id, record] of Object.entries(state.accounts)) {
      const root = this.detachAccount(id, record, accounts), relocation = state.detach?.providers[record.provider];
      if (!state.roots[record.provider]) throw changed();
      observed.push(root);
      const providerRoot = state.roots[record.provider]!;
      const actualRoot = relocation && entryAt(relocation.destination) ? this.relocated(relocation) : this.check(providerRoot);
      const sharedHistory: string[] = [];
      for (const folder of workspaceFolders[record.provider]) {
        const { action, observed: folderState } = this.detachFolder(root, record, folder, actualRoot, relocation?.source.path ?? providerRoot.path, relocation?.destination);
        observed.push(folderState);
        if ((folder === 'sessions' || folder === 'archived_sessions') && action !== 'local') sharedHistory.push(folder);
      }
      if (record.provider === 'codex' && sharedHistory.length === 1) {
        if (!accounts.some(account => account.id === id)) {
          if (root.path === join(realpathSync(this.home), '.codex')) throw new Error('원래 Codex CLI 계정의 대화 폴더가 일부만 연결되어 있습니다. ‘계정 추가’에서 ‘원래 CLI 계정 추가’를 선택하고 계정 상세에서 공통 파일 충돌을 확인한 뒤 연결을 완료하세요.');
          throw new Error(`제거한 Codex 계정의 대화 폴더가 일부만 연결되어 있습니다. 계정 추가의 ‘계정 폴더’에서 이 폴더를 다시 연결하고 계정 상세에서 공통 파일 충돌을 확인한 뒤 연결을 완료하세요. 계정 폴더 ${root.path}`);
        }
        throw new Error(`Codex 대화 폴더가 일부만 연결되어 있습니다. 계정 상세에서 공통 파일 충돌을 확인하고 연결을 완료한 뒤 다시 분리하세요. 계정 폴더 ${root.path}, 연결된 폴더 ${sharedHistory[0]}, 계정 Goal ${join(root.path, 'goals_1.sqlite')}, 공통 Goal ${join(actualRoot.path, 'goals_1.sqlite')}`);
      }
      if (record.provider === 'codex' && sharedHistory.length === 2) portableSqlite.add(id);
    }
    if (portableSqliteAccountIds) {
      portableSqliteAccountIds.clear();
      for (const id of portableSqlite) portableSqliteAccountIds.add(id);
    }
    this.writer.assertRoot();
    return { ...status, revision: createHash('sha256').update(bytes ?? Buffer.alloc(0)).update(JSON.stringify(observed)).digest('hex') };
  }
  async detach(accounts: Account[], revision: string, finalize?: () => void | Promise<void>): Promise<WorkspaceDetachStatus> {
    const inspected = await this.inspectDetach(accounts);
    if (inspected.revision !== revision) throw new Error('확인 이후 연결이나 폴더가 변경되었습니다. 분리 준비를 다시 확인하세요.');
    if (inspected.status === 'detached') return this.status();
    this.detaching = true;
    const guard = () => { if (this.closed) throw new Error('연결 분리를 중단했습니다. 보존한 작업 공간에서 다시 계속할 수 있습니다.'); this.writer.assertRoot(); };
    try {
      guard();
      let { state, bytes } = this.read();
      if (!state.detach) {
        state.detach = { phase: 'preparing', providers: {} };
        for (const [provider, source] of Object.entries(state.roots) as [Provider, WorkspacePin][]) state.detach.providers[provider] = { source, destination: this.portableDestination(provider, source) };
        this.save(state, bytes);
      }
      for (const provider of Object.keys(state.detach.providers) as Provider[]) {
        guard(); ({ state, bytes } = this.read());
        const saved = state.detach!.providers[provider]!, parentPath = dirname(saved.destination);
        if (saved.destination !== this.portableDestination(provider, saved.source)) throw changed();
        if (!entryAt(parentPath)) { const home = this.owner(realpathSync(this.home)); guard(); mkdirSync(parentPath, { mode: 0o700 }); verifyDirectory(home); }
        const parent = this.owner(parentPath);
        if (saved.parent) this.check(saved.parent);
        else {
          const identity = this.identity(parent.path);
          saved.parent = { requested: identity.requested, path: identity.path, volume: identity.volume, ino: identity.ino };
          this.save(state, bytes);
        }
        guard();
        if (!entryAt(saved.destination)) {
          const source = this.check(saved.source), from = directoryIdentity(dirname(source.path));
          if (source.path !== join(from.path, basename(source.path)) || source.path !== this.sharedPath(provider, saved.source) || from.dev !== parent.dev) throw changed();
          guard();
          moveWorkspaceEntry(from, parent, basename(source.path), lstatSync(source.path, { bigint: true }), this.entry, false, basename(saved.destination));
        }
        const root = this.relocated(saved);
        if (saved.source.path !== root.path && entryAt(saved.source.path)) throw changed();
        guard(); ({ state, bytes } = this.read());
        const portable = { requested: root.requested, path: root.path, volume: root.volume, ino: root.ino };
        state.detach!.providers[provider]!.root = portable; state.roots[provider] = portable; this.save(state, bytes);
        for (const [id, record] of Object.entries(state.accounts).filter(([, record]) => record.provider === provider)) {
          const account = this.detachAccount(id, record, accounts);
          await this.separatePluginFolder(id, accounts);
          for (const folder of workspaceFolders[provider]) {
            guard(); verifyDirectory(account); verifyDirectory(root);
            const { action } = this.detachFolder(account, record, folder, root, saved.source.path, root.path);
            if (action === 'local') continue;
            const path = join(account.path, folder), target = join(root.path, folder);
            if (action === 'install') retargetWorkspaceLink(account, folder, null, root, null, this.entry);
            else {
              const stat = lstatSync(path, { bigint: true }), previous = readlinkSync(path), resolved = resolve(account.path, previous);
              if (resolved !== target) {
                if (resolved !== join(saved.source.path, folder)) throw changed();
                retargetWorkspaceLink(account, folder, previous, root, stat, this.entry);
              }
            }
            if (!this.points(path, target)) throw changed();
            const identity = this.identity(target), linked = record.links[folder];
            if (!filesystemIdentityMatches(identity, linked.target)) throw changed();
            guard(); ({ state, bytes } = this.read());
            state.accounts[id].links[folder] = { ...linked, phase: 'linked', target: { requested: identity.requested, path: identity.path, volume: identity.volume, ino: identity.ino } };
            this.save(state, bytes);
          }
        }
      }
      guard(); await finalize?.(); guard();
      ({ state, bytes } = this.read()); state.detach!.phase = 'complete'; this.save(state, bytes);
      return this.status();
    } finally { this.detaching = false; }
  }
  // Separation in reverse. The folder returns to its earlier path, so saved conversation paths and usage
  // sources stay valid. The journal says "separated" until the last step, and every step can run again.
  async inspectReconnect(accounts: Account[]): Promise<WorkspaceReconnect> {
    if (this.closed || this.pending.size || this.detaching) throw new Error('공통 작업 공간 작업이 진행 중입니다. 완료 후 다시 시도하세요.');
    this.writer.assertRoot();
    const { state, bytes } = this.read(), altered: AlteredFolder[] = [], observed: unknown[] = [];
    const relocations = Object.entries(state.detach?.providers ?? {}) as [Provider, WorkspaceRelocation][];
    for (const [provider, saved] of relocations) {
      const { path } = saved.source, kept = entryAt(saved.destination);
      if (!kept && !entryAt(path)) throw workspaceMissing(saved.destination);
      if (kept && path !== saved.destination && entryAt(path)) throw new Error(`공통 작업 공간을 되돌릴 위치가 이미 사용 중입니다. 두 폴더를 보존했습니다: ${path}`);
      if (kept && !filesystemIdentityMatches(this.identity(saved.destination), saved.source))
        throw new Error(`분리할 때 보존한 폴더가 아니어서 다시 연결할 수 없습니다. 복사하거나 백업에서 복원한 폴더는 원래 폴더인지 확인할 수 없습니다: ${saved.destination}`);
      const root = kept ? this.relocated(saved) : this.check(saved.source);
      observed.push(provider, root);
      if (kept && path !== saved.destination) await this.assertNoExternalWorkspaceWriter([root]);
    }
    for (const [id, record] of Object.entries(state.accounts)) {
      const saved = state.detach?.providers[record.provider];
      if (!saved || !entryAt(record.directory)) continue;
      const { directory } = record;
      try {
        observed.push(this.detachAccount(id, record, accounts));
        if (record.provider === 'codex' && this.settings.hasOwnStorage(this.workspaceProfile(id, record) as Account, saved.destination, account => this.detachAccount(account.id, record, accounts)))
          altered.push({ directory: join(directory, 'config.toml'), reason: '공통 대화 저장소를 사용하려면 이 계정의 사용자 지정 sqlite_home 설정을 먼저 정리하세요. 기존 설정은 보존했습니다.' });
      } catch (error) { altered.push({ directory, reason: (error as Error).message }); continue; }
      for (const folder of workspaceFolders[record.provider]) {
        const path = join(record.directory, folder), stat = entryAt(path);
        observed.push([path, stat && [String(stat.dev), String(stat.ino)]]);
        if (record.links[folder]?.phase === 'linked' && !this.linksInto(path, saved))
          altered.push({ directory: path, reason: '분리한 뒤 이 폴더의 연결이 바뀌었습니다. 현재 파일을 보존하며 공통 작업 공간에 연결하지 않습니다.' });
      }
    }
    for (const account of accounts) if (state.detach?.providers[account.provider] && !state.accounts[account.id] && entryAt(account.directory)) {
      try { observed.push(this.detachVerify(account)); }
      catch (error) { altered.push({ directory: account.directory, reason: (error as Error).message }); }
    }
    if (this.closed || this.pending.size || this.detaching || Buffer.compare(bytes ?? Buffer.alloc(0), this.read().bytes ?? Buffer.alloc(0))) throw changed();
    return { ...this.status(), altered, revision: createHash('sha256').update(bytes ?? Buffer.alloc(0)).update(JSON.stringify([observed, altered])).digest('hex') };
  }
  private linksInto(path: string, saved: WorkspaceRelocation) {
    if (!entryAt(path)?.isSymbolicLink()) return false;
    const target = resolve(dirname(path), readlinkSync(path));
    return [saved.source.path, saved.destination].some(root => target === join(root, basename(path)));
  }
  async reconnect(accounts: Account[], revision: string): Promise<void> {
    const inspected = await this.inspectReconnect(accounts);
    if (inspected.revision !== revision) throw new Error('확인 이후 연결이나 폴더가 변경되었습니다. 다시 연결할 데이터를 다시 확인하세요.');
    this.detaching = true;
    const guard = () => { if (this.closed) throw new Error('다시 연결을 중단했습니다. 앱을 다시 열어 이어서 진행하세요.'); this.writer.assertRoot(); };
    try {
      let { state, bytes } = this.read();
      for (const provider of Object.keys(state.detach?.providers ?? {}) as Provider[]) {
        const saved = state.detach!.providers[provider]!, { path } = saved.source;
        const records = Object.entries(state.accounts).filter(([, record]) => record.provider === provider && entryAt(record.directory) && !inspected.altered.some(item => item.directory === record.directory));
        const verify = (account: Account) => this.detachAccount(account.id, state.accounts[account.id], accounts);
        for (const [id, record] of records) { guard(); this.reclaimStorage(this.workspaceProfile(id, record) as Account, verify); }
        if (path !== saved.destination && entryAt(saved.destination)) {
          const kept = this.relocated(saved), from = this.owner(dirname(kept.path)), parent = join(realpathSync(this.directory), 'workspaces');
          if (path !== join(parent, provider)) throw changed();
          if (!entryAt(parent)) mkdirSync(parent, { mode: 0o700 });
          const to = this.owner(parent);
          if (from.dev !== to.dev) throw changed();
          guard();
          moveWorkspaceEntry(from, to, basename(kept.path), lstatSync(kept.path, { bigint: true }), this.entry, false, provider);
        }
        const root = this.check(saved.source);
        const relink = (owner: DirectoryIdentity, folder: string) => {
          const link = join(owner.path, folder);
          if (!this.linksInto(link, saved) || this.points(link, join(root.path, folder))) return;
          guard(); retargetWorkspaceLink(owner, folder, readlinkSync(link), root, lstatSync(link, { bigint: true }), this.entry);
          if (!this.points(link, join(root.path, folder))) throw changed();
        };
        // Plugins of an account separated by 0.3.32 or earlier are still shared. The next start gives it a folder of its own.
        const folders = [...workspaceFolders[provider], 'skills', ...(entryAt(join(root.path, 'plugins')) ? ['plugins'] : [])];
        for (const [id] of records) for (const folder of folders) relink(verify(this.workspaceProfile(id, state.accounts[id]) as Account), folder);
        // An account that never shared conversations can still use the skills kept in this folder.
        for (const account of accounts)
          if (account.provider === provider && !state.accounts[account.id] && entryAt(account.directory) && !inspected.altered.some(item => item.directory === account.directory)) relink(this.detachVerify(account), 'skills');
        relink(this.owner(dirname(saved.destination)), 'skills');
        guard(); ({ state, bytes } = this.read());
        state.roots[provider] = saved.source;
        for (const record of Object.values(state.accounts)) if (record.provider === provider) for (const [folder, link] of Object.entries(record.links)) {
          const path = join(root.path, folder);
          link.target = { ...link.target, requested: path, path };
        }
        this.save(state, bytes); ({ state, bytes } = this.read());
      }
      guard();
      if (state.detach) { delete state.detach; this.save(state, bytes); }
    } finally { this.detaching = false; }
  }
  async close() { this.closed = true; this.jobs.cancelAll(); await Promise.all([this.jobs.close(), this.inspections.shutdown()]); }
}
