import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { join, basename, dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import * as z from 'zod';
import type { Account, Provider } from '../shared/types';
import { StateFileWriter } from './state-file';
import { directoryIdentity, verifyDirectory, type DirectoryIdentity } from './file-publication';
import { stableDirectoryIdentity, filesystemIdentityMatches } from './volume-identity';
import { terminalFilesBinary } from './integration-files';
import { SharedProfileSettings } from './shared-profile-settings';
import { checkSettingsSize } from './profile-settings';
import { conversationFolders, workspaceFolders } from './workspace-folders';

const pin = z.object({ requested: z.string(), path: z.string(), volume: z.string().uuid(), ino: z.string() }).strict();
const link = z.object({ target: pin, hadOriginal: z.boolean(), phase: z.enum(['prepared', 'linked']) }).strict();
const relocation = z.object({ source: pin, destination: z.string(), parent: pin.optional(), root: pin.optional() }).strict();
const schema = z.object({ version: z.literal(1), roots: z.partialRecord(z.enum(['claude', 'codex']), pin), accounts: z.record(z.string().uuid(), z.object({ provider: z.enum(['claude', 'codex']), directory: z.string(), backup: pin, reviewed: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/)).optional(), links: z.record(z.string(), link) }).strict()), detach: z.object({ phase: z.enum(['preparing', 'complete']), providers: z.partialRecord(z.enum(['claude', 'codex']), relocation) }).strict().optional() }).strict();
export type WorkspaceState = z.infer<typeof schema>;
export type WorkspacePin = z.infer<typeof pin>;
export type WorkspaceRelocation = z.infer<typeof relocation>;
const separatedPrefix = 'swapdesk-workspace-';
type WorkspaceProfile = Pick<Account, 'id' | 'provider' | 'directory'>;
export type WorkspaceDetachStatus = { status: 'connected' | 'detaching' | 'detached'; portableRoots: { provider: Provider; directory: string }[]; linkedAccounts: number };
export const workspaceEntry = (path: string) => { try { return lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; } };
export const workspaceChanged = () => new Error('공통 작업 공간의 연결이 변경되었습니다. 기존 폴더를 보존했습니다.');
const workspaceMoved = () => new Error('공통 작업 공간의 연결이 변경되었습니다. 기존 폴더를 보존했습니다. 직접 복원한 폴더라면 계정 상세에서 ‘계정 폴더 다시 연결’을 열어 확인하세요.');
export const workspaceMissing = (path: string) => new Error(`공통 작업 공간의 폴더를 찾을 수 없습니다. 백업에서 다음 위치에 복원한 뒤 다시 시도하세요: ${path}`);

// Settings inspections use the same registry and live link checks as a launch.
// Conversation workers and detach operations belong to SharedWorkspace.
export class WorkspaceLinks {
  readonly settings: SharedProfileSettings;
  protected readonly writer: StateFileWriter;
  private pins = new Map<string, { saved: string; root: DirectoryIdentity }>();
  private detachDisplay?: WorkspaceDetachStatus;
  private cachedRead?: { stamp: string; bytes: Buffer | null; state: WorkspaceState };
  constructor(readonly home: string, readonly directory: string, readonly entry: string, readonly verify: (account: Account) => DirectoryIdentity, private readonly readonlyVerify = verify) {
    this.writer = new StateFileWriter(join(directory, 'shared-workspace.json'));
    this.settings = new SharedProfileSettings(directory, entry, verify, home);
  }
  protected readSnapshot(bypassCache = false): { bytes: Buffer | null; state: WorkspaceState } {
    this.writer.assertRoot();
    const stat = lstatSync(this.writer.file, { bigint: true, throwIfNoEntry: false });
    const cacheable = !bypassCache && (!stat || (stat.isFile() && stat.nlink === 1n));
    const stamp = stat ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.mode}` : 'absent';
    if (cacheable && this.cachedRead?.stamp === stamp) return { bytes: this.cachedRead.bytes, state: this.cachedRead.state };
    const bytes = this.writer.read(32 * 1024 * 1024), state = bytes ? schema.parse(JSON.parse(bytes.toString('utf8'))) : { version: 1, roots: {}, accounts: {} } as WorkspaceState;
    this.detachDisplay = undefined;
    const after = lstatSync(this.writer.file, { bigint: true, throwIfNoEntry: false });
    const afterStamp = after ? `${after.dev}:${after.ino}:${after.size}:${after.mtimeNs}:${after.ctimeNs}:${after.mode}` : 'absent';
    if ((!after || (after.isFile() && after.nlink === 1n)) && afterStamp === stamp) {
      this.cachedRead = { stamp, bytes, state };
    } else this.cachedRead = undefined;
    return { bytes, state };
  }
  protected read() {
    const { bytes, state } = this.readSnapshot(true);
    return { bytes, state: structuredClone(state) };
  }
  protected save(state: WorkspaceState, bytes: Buffer | null) {
    this.detachDisplay = undefined;
    this.cachedRead = undefined;
    this.writer.write(checkSettingsSize(JSON.stringify(schema.parse(state)) + '\n', 32 * 1024 * 1024), bytes);
  }
  protected identity(path: string) { return stableDirectoryIdentity(path, terminalFilesBinary(this.entry)); }
  protected check(saved: WorkspacePin) {
    if (!workspaceEntry(saved.requested)) throw workspaceMissing(saved.requested);
    const key = JSON.stringify(saved), cached = this.pins.get(saved.path);
    if (cached?.saved === key) { verifyDirectory(cached.root); return cached.root; }
    const current = this.identity(saved.requested);
    if (current.path !== saved.path) throw workspaceChanged();
    if (!filesystemIdentityMatches(current, saved)) throw workspaceMoved();
    const root = directoryIdentity(saved.path); this.pins.set(saved.path, { saved: key, root }); return root;
  }
  protected points(path: string, target: string) { return workspaceEntry(path)?.isSymbolicLink() && resolve(dirname(path), readlinkSync(path)) === target && realpathSync(path) === target; }
  protected assertConnected(state = this.readSnapshot().state) {
    const phase = state.detach?.phase;
    if (phase) throw new Error(phase === 'complete' ? 'SwapDesk 연결을 완전히 분리했습니다. 보존한 계정 폴더에서 원래 CLI를 실행하세요.' : 'SwapDesk 연결 분리가 중단되었습니다. 설정에서 분리를 계속 완료하세요.');
  }
  access(account: Account): Account { return this.readAccount(account, this.verify); }
  // Versions up to 0.3.31 linked every Claude account to one plugins folder.
  sharesPlugins(account: WorkspaceProfile) { return !!this.readSnapshot().state.accounts[account.id]?.links.plugins; }
  currentAccess(account: Account): Account { return this.readAccount(account, this.readonlyVerify); }
  private readAccount<A extends WorkspaceProfile>(account: A, verify: (account: A) => DirectoryIdentity, state = this.readSnapshot().state, resumeSource = false): A {
    this.assertConnected(state);
    verify(account);
    return this.linkedAccount(account, state, resumeSource);
  }
  currentAccessBatch<A extends WorkspaceProfile>(verify: (account: A) => DirectoryIdentity): (account: A) => A;
  currentAccessBatch(verify?: (account: Account) => DirectoryIdentity, resumeSource?: boolean): (account: Account) => Account;
  currentAccessBatch(verify: (account: Account) => DirectoryIdentity = this.readonlyVerify, resumeSource = false): (account: Account) => Account {
    let snapshot: ReturnType<WorkspaceLinks['readSnapshot']> | undefined;
    return account => {
      snapshot ??= this.readSnapshot();
      return this.readAccount(account, verify, snapshot.state, resumeSource);
    };
  }
  protected linkedAccount<A extends WorkspaceProfile>(account: A, state: WorkspaceState, resumeSource = false): A {
    const record = state.accounts[account.id];
    if (!record) return account;
    if (record.provider !== account.provider || record.directory !== realpathSync(account.directory)) throw workspaceChanged();
    const savedRoot = state.roots[account.provider]; if (!savedRoot) throw workspaceChanged();
    const root = this.check(savedRoot); this.check(record.backup);
    // Another account reads only conversations here, so the remaining folders do not matter to it.
    for (const folder of (resumeSource ? conversationFolders : workspaceFolders)[account.provider]) {
      const saved = record.links[folder];
      if (!saved || saved.phase !== 'linked') {
        // An interruption can leave the link in place without its record. A conflict leaves the conversations in this account's own folder.
        if (resumeSource) { if (this.points(join(account.directory, folder), join(root.path, folder))) continue; return account; }
        throw new Error('공통 작업 공간 연결을 완료하지 못했습니다. 계정 상세에서 공통 파일 충돌을 확인하세요.');
      }
      const target = join(root.path, folder);
      if (this.check(saved.target).path !== target || !this.points(join(account.directory, folder), target)) throw workspaceChanged();
    }
    return { ...account, directory: root.path };
  }
  protected portableDestination(provider: Provider, source: WorkspacePin) {
    const hash = createHash('sha256').update(JSON.stringify([realpathSync(this.directory), provider, source.volume, source.ino])).digest('hex');
    const id = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
    return join(this.home, `.${provider}`, separatedPrefix + id);
  }
  // The name of a folder that separation kept holds a hash of that folder's own volume and inode,
  // so a folder that the user made or copied never matches it.
  protected separatedRoot(provider: Provider, path: string): WorkspacePin | undefined {
    if (!workspaceEntry(path)?.isDirectory() || !basename(path).startsWith(separatedPrefix)) return;
    const { requested, path: actual, volume, ino } = this.identity(path), current = { requested, path: actual, volume, ino };
    if (actual === path && this.portableDestination(provider, current) === path) return current;
  }
  protected isSeparated(provider: Provider, saved: WorkspacePin) {
    return dirname(saved.path) === join(this.home, `.${provider}`) && basename(saved.path).startsWith(separatedPrefix);
  }
  // A restored folder keeps its path and gets a new identity, so its name alone is compared here.
  protected sharedPath(provider: Provider, saved: WorkspacePin) {
    return this.isSeparated(provider, saved) ? saved.path : join(realpathSync(this.directory), 'workspaces', provider);
  }
  private displayStatus(state: WorkspaceState): WorkspaceDetachStatus {
    return { status: state.detach ? state.detach.phase === 'complete' ? 'detached' : 'detaching' : 'connected',
      portableRoots: (Object.entries(state.detach?.providers ?? state.roots) as [Provider, WorkspaceRelocation | WorkspacePin][]).map(([provider, value]) => ({ provider, directory: 'destination' in value ? value.destination : this.portableDestination(provider, value) })),
      linkedAccounts: new Set(Object.values(state.accounts).map(record => record.directory)).size };
  }
  // A settings worker has its own display cache. Re-read ours at the first
  // boundary and whenever the backing workspace changes during that command.
  statusGuard() {
    let previous: string | undefined;
    return () => {
      let current: string | undefined;
      try {
        this.writer.assertRoot();
        const file = lstatSync(this.writer.file, { bigint: true, throwIfNoEntry: false });
        current = file ? [file.dev, file.ino, file.mode, file.size, file.mtimeNs, file.ctimeNs].join(':') : 'absent';
      } catch { /* A normal status read must handle any unavailable storage. */ }
      if (!current || current !== previous) { this.detachDisplay = undefined; this.cachedRead = undefined; }
      previous = current;
    };
  }
  status(): WorkspaceDetachStatus {
    if (!this.detachDisplay) this.detachDisplay = this.displayStatus(this.readSnapshot().state);
    return structuredClone(this.detachDisplay);
  }
}
