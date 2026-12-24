import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { storageExternal } from '../electron/codex-storage-external';
import { processBirth } from '../electron/external-sessions';
import { DatabaseSync } from 'node:sqlite';
import { localizeMessage } from '../shared/localization';
import { validateSnapshot } from '../shared/response-schema';
import { Controller } from '../electron/controller';
import { TerminalRouting, terminalRoutingSelection } from '../electron/terminal-routing';
import { publicationBinary } from '../electron/file-publication';
import { StateFileWriter } from '../electron/state-file';
import type { Account, ManagedSession, CliReconnectInspection, CliSeparationInspection, Snapshot } from '../shared/types';
import { account, readStoredState, temporary, removeAccount } from './helpers';

let bundle: string, entry: string;
before(() => {
  bundle = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-separation-controller-'))); entry = join(bundle, 'launcher.cjs');
  mkdirSync(join(bundle, 'native'));
  const built = spawnSync('/usr/bin/xcrun', ['clang', '-target', 'arm64-apple-macos13.0', '-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-Wno-deprecated-declarations', resolve('native/file-publication.c'), '-o', publicationBinary(entry)], { encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
  copyFileSync(resolve('dist-electron/native/terminal-files'), join(bundle, 'native/terminal-files'));
  copyFileSync(resolve('dist-electron/native/cli-exec'), join(bundle, 'native/cli-exec'));
  copyFileSync(resolve('dist-electron/conversation-worker.cjs'), join(bundle, 'conversation-worker.cjs'));
});
after(() => rmSync(bundle, { recursive: true, force: true }));
const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {}, copyText: async (_text: string) => {}, readText: async () => '' };
function setup(t: Parameters<typeof temporary>[0]) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-separation-home-'))), directory = join(home, '.swapdesk'); let copied = '', quits = 0;
  const loginChanges: boolean[] = [];
  const c = new Controller(home, directory, { ...host, launcherEntry: entry, setLaunchAtLogin: enabled => { loginChanges.push(enabled); }, copyText: async text => { copied = text; }, quit: () => { quits++; } }, () => {});
  t.after(async () => { await c.shutdown(); rmSync(home, { recursive: true, force: true }); });
  return { c, home, directory, loginChanges, copied: () => copied, quits: () => quits };
}
async function shared(t: Parameters<typeof temporary>[0]) {
  const state = setup(t), a = account(state.home, { provider: 'codex' }), b = account(state.home, { provider: 'codex' }), unlinked = account(state.home, { provider: 'codex' });
  const binary = join(state.home, 'native-codex');
  writeFileSync(binary, '#!/bin/sh\nprintf "%s\\n" "$CODEX_HOME"\n', { mode: 0o700 });
  state.c.store.commit({ accounts: [a, b, unlinked], settings: { ...state.c.store.state.settings, codexPath: binary, launchAtLogin: true } });
  for (const profile of [a, b, unlinked]) writeFileSync(join(profile.directory, 'config.toml'), 'theme = "preserve"\n');
  const work = await state.c.workspace.prepare(a); await state.c.workspace.prepare(b);
  mkdirSync(join(state.home, '.codex', 'skills', 'example'), { recursive: true });
  writeFileSync(join(state.home, '.codex', 'skills', 'example', 'SKILL.md'), 'portable skill');
  state.c.sharedSkills.sync([a, b, unlinked], true);
  return { ...state, a, b, unlinked, binary, work };
}

test('native escape is provisioned before corrupt state is parsed and survives without application files', t => {
  const home = realpathSync(temporary(t)), directory = join(home, '.swapdesk'); mkdirSync(directory);
  const original = '{invalid saved state'; writeFileSync(join(directory, 'state.json'), original);
  assert.throws(() => new Controller(home, directory, host, () => {}), /데이터/);
  const routing = new TerminalRouting(directory);
  assert.equal(existsSync(routing.command), true);
  const result = spawnSync(routing.command, ['--disable'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(terminalRoutingSelection(directory, 'codex'), 'native');
  assert.equal(readFileSync(join(directory, 'state.json'), 'utf8'), original);
});

test('unreadable workspace state blocks changes without starting separation or disclosing file contents', async t => {
  const { c, home, directory } = setup(t), file = join(directory, 'shared-workspace.json');
  const original = readFileSync(c.store.file), invalid = '{invalid workspace';
  writeFileSync(file, invalid);
  await c.init();
  const snapshot = c.snapshot();
  validateSnapshot(snapshot);
  assert.equal(snapshot.cliSeparation.status, 'unavailable');
  assert.doesNotMatch(snapshot.cliSeparation.error!, /invalid workspace|분리/);
  assert.equal(c.managedWorkEnabled, false);
  for (const command of [
    { type: 'settings.update', settings: { codexPath: join(home, 'cli') } },
    { type: 'separation.inspect' }, { type: 'separation.apply', revision: '0'.repeat(64) },
    { type: 'cli.refresh' }, { type: 'accounts.refresh' },
  ]) await assert.rejects(c.invoke(command), { code: 'storage', message: snapshot.cliSeparation.error });
  assert.equal((await c.invoke({ type: 'terminal.native' }) as Snapshot).terminalIntegration.routing, 'native');
  assert.deepEqual(readFileSync(c.store.file), original);
  assert.equal(readFileSync(file, 'utf8'), invalid);
  writeFileSync(file, JSON.stringify({ version: 1, roots: {}, accounts: {} }));
  assert.equal(c.managedWorkEnabled, false, 'startup recovery was skipped');
  await c.shutdown();
  const reopened = new Controller(home, directory, { ...host, launcherEntry: entry }, () => {});
  try { assert.equal(reopened.snapshot().cliSeparation.status, 'connected'); }
  finally { await reopened.shutdown(); }
});

test('a transient first read does not skip managed startup or require a restart', async t => {
  const { c } = setup(t), fixture = resolve('tests/fixtures/fake-cli.mjs');
  c.store.commit({ settings: { ...c.store.state.settings, claudePath: fixture, codexPath: fixture } });
  t.mock.method(c.workspace, 'status', () => { throw new Error('transient read'); }, { times: 1 });
  const sync = t.mock.method(c.sharedSkills, 'sync');
  await c.init();
  assert.equal(sync.mock.callCount(), 1);
  assert.equal(c.snapshot().cliSeparation.status, 'connected');
  assert.equal(c.managedWorkEnabled, true);
});

test('workspace state that cannot be opened says why, in the app and in a refused command', async t => {
  if (process.getuid?.() === 0) return t.skip('root can read every file');
  const { c, directory } = setup(t), file = join(directory, 'shared-workspace.json');
  writeFileSync(file, JSON.stringify({ version: 1, roots: {}, accounts: {} })); chmodSync(file, 0);
  await c.init();
  const { status, error } = c.snapshot().cliSeparation; assert.equal(status, 'unavailable'); assert.ok(error!.includes('권한이 없습니다') && error!.includes(file), error);
  await assert.rejects(c.invoke({ type: 'accounts.refresh' }), { code: 'storage', message: error });
  for (const language of ['en', 'zh-CN'] as const) assert.doesNotMatch(localizeMessage(error!, language), /[가-힣]/);
});

test('a replaced state folder blocks managed actions and recovers on the next read of the original before startup', async t => {
  const { c, home, directory } = setup(t), moved = join(home, 'original');
  const original = readFileSync(c.store.file);
  renameSync(directory, moved); mkdirSync(directory);
  assert.equal(c.snapshot().cliSeparation.status, 'unavailable');
  await assert.rejects(c.invoke({ type: 'settings.update', settings: { sharedSkills: true } }), { code: 'storage' });
  assert.equal(existsSync(c.store.file), false);
  rmSync(directory, { recursive: true }); renameSync(moved, directory);
  assert.equal(c.snapshot().cliSeparation.status, 'connected');
  assert.deepEqual(readFileSync(c.store.file), original);
});

test('emergency native routing and quit bypass storage and terminal recovery failures', async t => {
  const { c, directory, quits } = setup(t), original = readFileSync(c.store.file);
  writeFileSync(c.terminalIntegration.configFile, '{broken integration'); c.store.storageError = 'read only after uncertain publication';
  const value = await c.invoke({ type: 'terminal.native' }) as Snapshot;
  assert.equal(value.terminalIntegration.routing, 'native');
  assert.equal(terminalRoutingSelection(directory, 'claude'), 'native');
  assert.equal(await c.invoke({ type: 'terminal.nativeQuit' }), null); assert.equal(quits(), 1);
  assert.deepEqual(readFileSync(c.store.file), original);
});

test('full separation keeps current shared data and portable settings, including removed metadata profiles', async t => {
  const { c, home, directory, a, b, unlinked, copied, work, loginChanges } = await shared(t);
  writeFileSync(join(a.directory, 'auth.json'), 'provider credentials'); const credential = lstatSync(join(a.directory, 'auth.json'));
  writeFileSync(join(work.directory, 'agents', 'current.md'), 'new shared record');
  const goal = new DatabaseSync(join(work.directory, 'goals_1.sqlite')); goal.exec("CREATE TABLE goals (objective TEXT); INSERT INTO goals VALUES ('latest goal')"); goal.close();
  const originalUnlinked = readFileSync(join(unlinked.directory, 'config.toml'));
  c.store.commit({ accounts: [a, unlinked] });
  const preview = await c.invoke({ type: 'separation.inspect' }) as CliSeparationInspection;
  assert.equal(preview.linkedAccounts, 2);
  const detached = await c.invoke({ type: 'separation.apply', revision: preview.revision }) as Snapshot;
  const portable = detached.cliSeparation.portableRoots[0].directory;
  assert.equal(detached.cliSeparation.status, 'detached'); assert.equal(readStoredState(directory).cliDetachment?.status, 'detached');
  assert.deepEqual(loginChanges, [false]); assert.equal(readStoredState(directory).settings.launchAtLogin, false);
  assert.equal(existsSync(work.directory), false);
  for (const profile of [a, b]) {
    assert.equal(readlinkSync(join(profile.directory, 'agents')), join(portable, 'agents'));
    assert.match(readFileSync(join(profile.directory, 'config.toml'), 'utf8'), /sqlite_home = /);
    assert.equal(readlinkSync(join(profile.directory, 'skills')), join(portable, 'skills'));
  }
  assert.deepEqual(readFileSync(join(unlinked.directory, 'config.toml')), originalUnlinked);
  assert.equal(lstatSync(join(a.directory, 'auth.json')).ino, credential.ino);
  assert.equal(readFileSync(join(a.directory, 'auth.json'), 'utf8'), 'provider credentials');
  await assert.rejects(c.invoke({ type: 'terminal.install', shell: 'zsh' }), /분리/);
  await assert.rejects(c.invoke({ type: 'session.start', id: a.id, cwd: home, name: 'refused' }), /분리/);
  await c.invoke({ type: 'settings.update', settings: { closeToTray: false, language: 'ko' } });
  assert.equal(readStoredState(directory).settings.closeToTray, false);
  await c.invoke({ type: 'separation.copyCommand', id: a.id });
  assert.equal(copied().includes(directory), false);
  await c.shutdown(); rmSync(directory, { recursive: true });
  const direct = spawnSync('/bin/sh', ['-c', copied()], { encoding: 'utf8' });
  assert.equal(direct.status, 0, direct.stderr); assert.equal(direct.stdout.trim(), a.directory);
  assert.equal(readFileSync(join(b.directory, 'agents', 'current.md'), 'utf8'), 'new shared record');
  assert.equal(readFileSync(join(a.directory, 'skills', 'example', 'SKILL.md'), 'utf8'), 'portable skill');
  const savedGoal = new DatabaseSync(join(portable, 'goals_1.sqlite'), { readOnly: true });
  try { assert.equal(savedGoal.prepare('SELECT objective FROM goals').get()?.objective, 'latest goal'); } finally { savedGoal.close(); }
});

test('an unresolved reset prevents both preview and stale confirmation, but not the native escape', async t => {
  const { c, home, directory } = setup(t);
  const a = account(home, { provider: 'claude' });
  c.store.commit({ accounts: [a] });
  const { revision } = await c.invoke({ type: 'separation.inspect' }) as CliSeparationInspection;
  c.store.commitAccount(a, { ...a, pendingRedemption: { idempotencyKey: 'test-pending' } });
  await assert.rejects(c.invoke({ type: 'separation.inspect' }), /리셋권/);
  await assert.rejects(c.invoke({ type: 'separation.apply', revision }), /리셋권/);
  assert.equal(readStoredState(directory).cliDetachment, undefined);
  assert.equal(c.managedWorkEnabled, true);
  await c.invoke({ type: 'terminal.native' });
  assert.equal(terminalRoutingSelection(directory, 'claude'), 'native');
  assert.equal(readStoredState(directory).accounts[0].pendingRedemption?.idempotencyKey, 'test-pending');
});

test('detached commands can be repaired without resuming managed work or replaying obsolete preferences', async t => {
  const { c, home, directory, copied } = setup(t);
  const a = account(home, { provider: 'codex' }), fixture = resolve('tests/fixtures/fake-cli.mjs');
  const settings = { ...c.store.state.settings, claudePath: fixture, codexPath: join(home, 'moved'), sharedSkills: true, launchAtLogin: true };
  c.store.commit({ accounts: [a], settings, settingsApplication: { pending: { codexPath: settings.codexPath, sharedSkills: true, launchAtLogin: true }, error: 'pending' } });
  const { revision } = await c.invoke({ type: 'separation.inspect' }) as CliSeparationInspection;
  await c.invoke({ type: 'separation.apply', revision });
  assert.deepEqual(readStoredState(directory).settingsApplication?.pending, { codexPath: settings.codexPath });
  await assert.rejects(c.invoke({ type: 'separation.copyCommand', id: a.id }), /실행 파일/);
  assert.equal(copied(), '');
  await assert.rejects(c.invoke({ type: 'settings.update', settings: { sharedSkills: true, codexPath: fixture } }), /분리/);
  const result = await c.invoke({ type: 'settings.update', settings: { codexPath: fixture }, expected: { codexPath: settings.codexPath } }) as Snapshot;
  assert.equal(result.settingsApplication, undefined);
  assert.equal(result.cli.codex.available, true);
  await c.invoke({ type: 'separation.copyCommand', id: a.id });
  assert.ok(copied().includes(fixture));
  assert.equal(terminalRoutingSelection(directory, 'codex'), 'native');
  await assert.rejects(c.invoke({ type: 'account.refresh', id: a.id }), /분리/);
  // Upgrading a fully detached installation must retire stale effects from the managed workspace.
  c.store.commit({ settingsApplication: { pending: { accountBanner: true, sharedSkills: true, codexPath: fixture }, error: 'old' } });
  await c.shutdown();
  const reopened = new Controller(home, directory, { ...host, launcherEntry: entry }, () => {});
  try {
    await reopened.init();
    assert.equal(reopened.managedWorkEnabled, false);
    assert.equal(readStoredState(directory).settingsApplication, undefined);
    assert.equal(readStoredState(directory).settings.codexPath, fixture);
  } finally { await reopened.shutdown(); }
});

test('a separated app reopens without reporting its working accounts as skill connection errors', async t => {
  const { c, home, directory, a, b, unlinked } = await shared(t);
  await c.sharedSkills.refreshStatus(c.store.state.accounts);
  assert.deepEqual(c.snapshot().skillLinks, [a, b, unlinked].map(profile => ({ accountId: profile.id, status: 'shared' })));
  const { revision } = await c.invoke({ type: 'separation.inspect' }) as CliSeparationInspection;
  const detached = await c.invoke({ type: 'separation.apply', revision }) as Snapshot;
  assert.deepEqual(detached.skillLinks, []);
  await c.shutdown();
  const reopened = new Controller(home, directory, { ...host, launcherEntry: entry }, () => {});
  try {
    await reopened.init();
    const state = reopened.snapshot();
    assert.equal(state.cliSeparation.status, 'detached'); assert.deepEqual(state.skillLinks, []);
  } finally { await reopened.shutdown(); }
});

test('combined separation revision rejects changed settings without persisting mutation intent', async t => {
  const { c, a, work } = await shared(t), preview = await c.invoke({ type: 'separation.inspect' }) as CliSeparationInspection;
  writeFileSync(join(a.directory, 'config.toml'), 'theme = "changed after preview"\n');
  await assert.rejects(c.invoke({ type: 'separation.apply', revision: preview.revision }), /변경/);
  assert.equal(c.store.state.cliDetachment, undefined); assert.equal(existsSync(work.directory), true);
});

for (const point of ['before the separation starts', 'while new launches are being held']) test(`a disk that was full ${point} blocks neither launches nor another separation once it has room`, async t => {
  const { c, directory } = await shared(t), write = StateFileWriter.prototype.write; let full = false;
  c.terminalIntegration.prepareNative({}, ['claude', 'codex']);
  t.mock.method(StateFileWriter.prototype, 'write', function (this: StateFileWriter, ...args: Parameters<typeof write>) {
    const holds = this.file.endsWith('terminal-separation') && args[0].length > 0;
    if (!full || holds) write.apply(this, args);
    if (full && (!holds || point.startsWith('while'))) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  });
  const separate = async () => { const { revision } = await c.invoke({ type: 'separation.inspect' }) as CliSeparationInspection; await c.invoke({ type: 'separation.apply', revision }); };
  const launch = () => new TerminalRouting(directory).admit('codex', true).release();
  const refused = async () => { full = true; await assert.rejects(separate(), /디스크에 남은 공간이 없습니다|ENOSPC/); assert.throws(launch, /분리가 진행 중/); };
  await refused(); await c.pollDevices(); assert.throws(launch, /분리가 진행 중/);
  full = false; await c.pollDevices(); launch();
  await refused(); full = false; await separate();
  assert.equal(c.store.state.cliDetachment?.status, 'detached');
});

test('failed finalization keeps durable intent, startup skips resync, and a fresh preview can finish', async t => {
  const { c, home, directory, a } = await shared(t), preview = await c.invoke({ type: 'separation.inspect' }) as CliSeparationInspection;
  t.mock.method(c.host, 'setLaunchAtLogin', () => { throw new Error('owned finalization interrupted'); });
  await assert.rejects(c.invoke({ type: 'separation.apply', revision: preview.revision }), /finalization interrupted/);
  assert.equal(readStoredState(directory).cliDetachment?.status, 'detaching'); assert.equal(c.workspace.status().status, 'detaching');
  await c.shutdown();
  const fresh = new Controller(home, directory, { ...host, launcherEntry: entry }, () => {}); t.after(() => fresh.shutdown());
  const original = readFileSync(join(a.directory, 'config.toml')); let syncs = 0;
  t.mock.method(fresh.sharedSkills, 'sync', () => { syncs++; throw new Error('must not resync'); });
  t.mock.method(fresh.terminalIntegration, 'sync', async () => { syncs++; throw new Error('must not resync'); });
  t.mock.method(fresh as any, 'refreshCli', async () => {});
  await fresh.init(); assert.equal(syncs, 0); assert.deepEqual(readFileSync(join(a.directory, 'config.toml')), original);
  const retry = await fresh.invoke({ type: 'separation.inspect' }) as CliSeparationInspection;
  const finished = await fresh.invoke({ type: 'separation.apply', revision: retry.revision }) as Snapshot;
  assert.equal(finished.cliSeparation.status, 'detached');
  await fresh.shutdown();
});

test('app-dependent user hooks require review and remain unchanged', async t => {
  const { c, home, directory } = setup(t), a = account(home);
  c.store.commit({ accounts: [a] });
  const contents = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: `${directory}/custom-user-hook` }] }] } });
  writeFileSync(join(a.directory, 'settings.json'), contents);
  const preview = await c.invoke({ type: 'separation.inspect' }) as CliSeparationInspection;
  assert.deepEqual(preview.warnings, [{ accountId: a.id, field: 'hooks' }]);
  await assert.rejects(c.invoke({ type: 'separation.apply', revision: preview.revision }), /사용자 훅/);
  assert.equal(readFileSync(join(a.directory, 'settings.json'), 'utf8'), contents); assert.equal(c.store.state.cliDetachment, undefined);
});

test('active managed work or an independent launcher lease refuses detach without terminating it', async t => {
  const { c, directory } = setup(t), preview = await c.invoke({ type: 'separation.inspect' }) as CliSeparationInspection;
  const routing = new TerminalRouting(directory); routing.prepare({}, 'managed'); const lease = routing.admit('codex');
  for (const command of [{ type: 'separation.inspect' }, { type: 'separation.apply', revision: preview.revision }]) await assert.rejects(c.invoke(command), /외부 터미널/);
  assert.equal(routing.activeRuns().length, 1); assert.equal(c.store.state.cliDetachment, undefined);
  lease.release(); assert.equal(routing.activeRuns().length, 0);
  c.sessions.terminals.set('owned-live', {} as any);
  try { await assert.rejects(c.invoke({ type: 'separation.apply', revision: preview.revision }), /진행 중인 작업/); }
  finally { c.sessions.terminals.delete('owned-live'); }
});

test('running app work is refused when the data is reviewed, before anything can be confirmed', async t => {
  const { c, home } = setup(t), a = account(home);
  const row = { id: randomUUID(), accountId: a.id, provider: a.provider, name: 'Running', cwd: home, state: 'idle', kind: 'work', startedAt: Date.now(), nativeId: null, transcript: null } as ManagedSession;
  c.store.commit({ accounts: [a], sessions: [row] });
  await assert.rejects(c.invoke({ type: 'separation.inspect' }), /실행 중인 작업을 종료/);
  c.store.commit({ sessions: [{ ...row, state: 'stopped' }] });
  assert.equal((await c.invoke({ type: 'separation.inspect' }) as CliSeparationInspection).status, 'connected');
});

test('separation identifies an uncertain legacy PID and its retained record without asking to terminate it', async t => {
  const { c, directory } = setup(t), preview = await c.invoke({ type: 'separation.inspect' }) as CliSeparationInspection;
  const routing = new TerminalRouting(directory); routing.prepare({}, 'managed');
  const file = join(directory,'terminal-runs','9b2a5033-2249-47af-88a3-cd0db79ea60c.json');
  const bytes = JSON.stringify({ version:1, provider:'codex', pid:process.pid, startedAt:Date.now() });
  writeFileSync(file, bytes);
  await assert.rejects(c.invoke({ type:'separation.apply', revision:preview.revision }), (error: Error) => {
    assert.ok(error.message.includes('PID '+process.pid)); assert.ok(error.message.includes(file));
    assert.doesNotMatch(error.message,/작업을 종료/); return true;
  });
  assert.equal(readFileSync(file,'utf8'),bytes);
  assert.equal(c.store.state.cliDetachment, undefined);
});

test('separation retains an ambiguous legacy Codex admission through a clock rollback until its PID exits', async t => {
  const { c, directory } = setup(t);
  const routing = new TerminalRouting(directory);
  routing.prepare({}, 'managed');
  const preview = await c.invoke({ type: 'separation.inspect' }) as CliSeparationInspection;
  const child = c.childScope.spawn(process.execPath, ['-e', 'process.stdin.resume()'], { cwd: directory, env: {} });
  await once(child, 'spawn');
  const exited = once(child, 'exit');
  const startedAt = Date.parse(processBirth(child.pid!) + ' GMT') - 3_600_000;
  assert(Number.isFinite(startedAt));
  const file = join(directory, 'terminal-runs', '9b2a5033-2249-47af-88a3-cd0db79ea60c.json');
  const bytes = JSON.stringify({ version: 1, provider: 'codex', pid: child.pid, startedAt });
  writeFileSync(file, bytes, { mode: 0o600 });
  const guard = await storageExternal(directory, c.childScope, new Set());
  try {
    assert(!guard.current());
    await assert.rejects(c.invoke({ type: 'separation.inspect' }), /시작 시각/);
    await assert.rejects(c.invoke({ type: 'separation.apply', revision: preview.revision }), /시작 시각/);
    assert.equal(readFileSync(file, 'utf8'), bytes);
    assert.equal(c.store.state.cliDetachment, undefined);
    await guard.refresh();
    assert(!guard.current());
  } finally {
    guard.close();
    child.stdin!.end();
    await exited;
  }
  const refreshed = await storageExternal(directory, c.childScope, new Set());
  try { assert(refreshed.current()); } finally { refreshed.close(); }
  const retry = await c.invoke({ type: 'separation.inspect' }) as CliSeparationInspection;
  const result = await c.invoke({ type: 'separation.apply', revision: retry.revision }) as Snapshot;
  assert.equal(result.cliSeparation.status, 'detached');
  assert(!existsSync(file));
});

test('a re-registered default Codex directory gets one detach plan before starting another task', async t => {
  const { c, home } = setup(t);
  mkdirSync(join(home, '.codex'), { mode:0o700 });
  t.mock.method(c, 'refresh', async () => {});
  const add = () => c.invoke({ type: 'account.add', existing: true, provider:'codex', name:'Default' }) as Promise<import('../shared/types').Account>;
  const original = await add();
  const work = await c.workspace.prepare(original);
  writeFileSync(join(work.directory, 'agents/example.md'), 'current');
  await removeAccount(c, original.id);
  const restored = await add(); assert.notEqual(restored.id, original.id);
  const preview = await c.invoke({ type:'separation.inspect' }) as CliSeparationInspection;
  assert.equal(preview.linkedAccounts, 1);
  const result = await c.invoke({ type:'separation.apply', revision:preview.revision }) as Snapshot;
  assert.equal(result.cliSeparation.status, 'detached');
  assert.equal(readFileSync(join(restored.directory, 'agents/example.md'), 'utf8'), 'current');
  assert.ok(readFileSync(join(restored.directory, 'config.toml'), 'utf8').includes(preview.portableRoots[0].directory));
});

test('a separated installation can be connected again from the app and separated once more', async t => {
  const { c, home, directory, a, b, unlinked, work } = await shared(t);
  writeFileSync(join(work.directory, 'agents', 'current.md'), 'shared record');
  c.store.commit({ active: { codex: a.id } });
  await assert.rejects(c.invoke({ type: 'separation.reconnect.apply', revision: '0'.repeat(64) }), /이미 연결/);
  const { revision } = await c.invoke({ type: 'separation.inspect' }) as CliSeparationInspection;
  const kept = (await c.invoke({ type: 'separation.apply', revision }) as Snapshot).cliSeparation.portableRoots[0].directory;
  writeFileSync(join(a.directory, 'agents', 'later.md'), 'written while separated');
  mkdirSync(join(b.directory, 'skills', 'later')); writeFileSync(join(b.directory, 'skills', 'later', 'SKILL.md'), 'added while separated');
  await c.shutdown();

  const separated = new Controller(home, directory, { ...host, launcherEntry: entry }, () => {});
  t.mock.method(separated as any, 'refreshCli', async () => {});
  await separated.init();
  const preview = await separated.invoke({ type: 'separation.reconnect.preview' }) as CliReconnectInspection;
  assert.deepEqual(preview.altered, []); assert.deepEqual(preview.portableRoots, [{ provider: 'codex', directory: kept }]); assert.equal(preview.linkedAccounts, 2);
  assert.equal(await separated.invoke({ type: 'separation.reconnect.apply', revision: preview.revision }), null);
  assert.equal(readStoredState(directory).cliDetachment, undefined); await separated.shutdown();

  const again = new Controller(home, directory, { ...host, launcherEntry: entry }, () => {});
  t.mock.method(again as any, 'refreshCli', async () => {});
  await again.init(); assert.equal(again.managedWorkEnabled, true);
  // The user turned the terminal over to the original CLI by separating. It stays that way until an account is chosen.
  assert.equal(terminalRoutingSelection(directory, 'codex'), 'native'); assert.equal(readStoredState(directory).settings.launchAtLogin, false);
  for (const saved of again.store.state.accounts) {
    await (again as any).prepareWork(saved);
    assert.equal(realpathSync(join(saved.directory, 'agents')), join(work.directory, 'agents'));
    assert.doesNotMatch(readFileSync(join(saved.directory, 'config.toml'), 'utf8'), /sqlite_home/);
    assert.equal(realpathSync(join(saved.directory, 'skills')), join(home, '.codex', 'skills'));
  }
  assert.equal(again.store.state.accounts.length, 3); assert.equal(unlinked.id, again.store.state.accounts[2].id);
  assert.equal(readFileSync(join(work.directory, 'agents', 'later.md'), 'utf8'), 'written while separated');
  assert.equal(readFileSync(join(home, '.codex', 'skills', 'later', 'SKILL.md'), 'utf8'), 'added while separated');
  writeFileSync(join(home, '.codex', 'skills', 'example', 'SKILL.md'), 'edited after reconnecting');
  const next = await again.invoke({ type: 'separation.inspect' }) as CliSeparationInspection;
  const result = await again.invoke({ type: 'separation.apply', revision: next.revision }) as Snapshot;
  assert.equal(result.cliSeparation.status, 'detached'); assert.equal(result.cliSeparation.portableRoots[0].directory, kept);
  assert.equal(readFileSync(join(a.directory, 'skills', 'example', 'SKILL.md'), 'utf8'), 'edited after reconnecting');
  await again.shutdown();
});

test('an unfinished separation can be undone by connecting again', async t => {
  const { c, directory, a, work } = await shared(t), preview = await c.invoke({ type: 'separation.inspect' }) as CliSeparationInspection;
  t.mock.method(c.host, 'setLaunchAtLogin', () => { throw new Error('owned finalization interrupted'); });
  await assert.rejects(c.invoke({ type: 'separation.apply', revision: preview.revision }), /finalization interrupted/);
  const back = await c.invoke({ type: 'separation.reconnect.preview' }) as CliReconnectInspection; assert.equal(back.status, 'detaching');
  await c.invoke({ type: 'separation.reconnect.apply', revision: back.revision });
  assert.equal(c.workspace.status().status, 'connected'); assert.equal(readStoredState(directory).cliDetachment, undefined);
  assert.equal(realpathSync(join(a.directory, 'agents')), join(work.directory, 'agents'));
  assert.doesNotMatch(readFileSync(join(a.directory, 'config.toml'), 'utf8'), /sqlite_home/);
});

test('a new installation reads the default accounts that separation left behind', async t => {
  const { c, home, directory } = setup(t); t.mock.method(c, 'refresh', async () => {});
  const add = (target: Controller, provider: 'claude' | 'codex') => target.invoke({ type: 'account.add', existing: true, provider, name: 'Default' }) as Promise<Account>;
  for (const provider of ['claude', 'codex'] as const) {
    mkdirSync(join(home, `.${provider}`), { mode: 0o700 });
    const item = await add(c, provider), work = await c.workspace.prepare(item); writeFileSync(join(work.directory, 'agents', 'kept.md'), provider);
  }
  const { revision } = await c.invoke({ type: 'separation.inspect' }) as CliSeparationInspection;
  const roots = (await c.invoke({ type: 'separation.apply', revision }) as Snapshot).cliSeparation.portableRoots;
  await c.shutdown(); rmSync(directory, { recursive: true });

  const fresh = new Controller(home, directory, { ...host, launcherEntry: entry }, () => {});
  try {
    t.mock.method(fresh, 'refresh', async () => {});
    for (const { provider, directory: kept } of roots) {
      const item = await add(fresh, provider);
      if (provider === 'codex') assert.doesNotMatch(readFileSync(join(item.directory, 'config.toml'), 'utf8'), /sqlite_home/);
      await (fresh as any).prepareWork(item);
      assert.equal(fresh.workspace.access(item).directory, kept); assert.equal(readFileSync(join(item.directory, 'agents', 'kept.md'), 'utf8'), provider);
    }
  } finally { await fresh.shutdown(); }
});
