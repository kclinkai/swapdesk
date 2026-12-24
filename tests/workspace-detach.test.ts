import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, closeSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { SharedWorkspace, writerCheckProblem } from '../electron/shared-workspace';
import { publicationBinary, setPublicationTransport } from '../electron/file-publication';
import { workspaceFolders } from '../electron/shared-workspace-files';
import { StateFileWriter } from '../electron/state-file';
import { account, profileGuard, temporary } from './helpers';

let bundle: string, entry: string;
before(() => {
  bundle = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-detach-native-'))); entry = join(bundle, 'launcher.cjs');
  mkdirSync(join(bundle, 'native'));
  const result = spawnSync('/usr/bin/xcrun', ['clang', '-target', 'arm64-apple-macos13.0', '-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-Wno-deprecated-declarations', resolve('native/file-publication.c'), '-o', publicationBinary(entry)], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const harness = spawnSync('/usr/bin/xcrun', ['clang', '-target', 'arm64-apple-macos13.0', '-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-Wno-deprecated-declarations', resolve('tests/fixtures/publication-harness.c'), '-o', join(bundle, 'native/publication-harness')], { encoding: 'utf8' });
  assert.equal(harness.status, 0, harness.stderr);
  copyFileSync(resolve('dist-electron/native/terminal-files'), join(bundle, 'native/terminal-files'));
  copyFileSync(resolve('dist-electron/conversation-worker.cjs'), join(bundle, 'conversation-worker.cjs'));
});
after(() => rmSync(bundle, { recursive: true, force: true }));

function setup(t: Parameters<typeof temporary>[0], provider: 'claude' | 'codex' = 'claude') {
  const home = realpathSync(temporary(t)), directory = join(home, '.swapdesk'); mkdirSync(directory);
  const a = account(home, { provider }), b = account(home, { provider }), accounts = [a, b];
  const guard = profileGuard(home, directory, () => accounts), strict = (profile: typeof a) => { if (!accounts.includes(profile)) throw new Error('The profile is not the registered account object.'); return guard(profile); };
  const workspace = new SharedWorkspace(home, directory, entry, strict, undefined, undefined, guard);
  t.after(() => workspace.close());
  return { home, directory, a, b, accounts, guard, workspace };
}
function transcript(root: string, provider: 'claude' | 'codex', id: string, home: string) {
  const path = join(root, provider === 'claude' ? 'projects/example' : 'sessions/2026/10/23', `${id}.jsonl`);
  mkdirSync(join(path, '..'), { recursive: true });
  const row = provider === 'claude' ? { type: 'user', sessionId: id, uuid: randomUUID(), message: { role: 'user', content: 'before sharing' } }
    : { type: 'session_meta', payload: { id, cwd: home, source: 'cli', originator: 'fixture' } };
  writeFileSync(path, JSON.stringify(row) + '\n'); return path;
}
function invoke(entry: string, argv: string[]) {
  const result = spawnSync(publicationBinary(entry), argv, { encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test('warm separation status uses cached display data while explicit inspections still read the journal', async t => {
  const { workspace } = setup(t); let reads = 0;
  const original = StateFileWriter.prototype.read;
  t.mock.method(StateFileWriter.prototype, 'read', function(this: StateFileWriter, ...args: Parameters<typeof original>) { reads++; return original.apply(this, args); });
  assert.equal(workspace.status().status, 'connected'); const warm = reads;
  for (let index = 0; index < 100; index++) assert.equal(workspace.status().status, 'connected');
  assert.equal(reads, warm);
  const preview = await workspace.inspectDetach([]); assert.ok(reads > warm);
  await workspace.detach([], preview.revision); const saved = reads;
  for (let index = 0; index < 100; index++) assert.equal(workspace.status().status, 'detached');
  assert.equal(reads, saved);
});

for (const provider of ['claude', 'codex'] as const) test(`${provider} separation moves current data once and preserves provider credentials, originals and native default data`, async t => {
  const { home, directory, a, b, accounts, guard, workspace } = setup(t, provider), id = randomUUID();
  const original = transcript(a.directory, provider, id, home), rel = original.slice(a.directory.length + 1);
  for (const profile of accounts) {
    writeFileSync(join(profile.directory, provider === 'codex' ? 'auth.json' : '.credentials.json'), profile.id);
    writeFileSync(join(profile.directory, provider === 'codex' ? 'config.toml' : 'settings.json'), provider === 'codex' ? 'theme = "user-choice"\n' : '{"theme":"user-choice"}\n');
    mkdirSync(join(profile.directory, 'agents')); writeFileSync(join(profile.directory, 'agents', `${profile.id}.md`), profile.id);
  }
  const credential = join(a.directory, provider === 'codex' ? 'auth.json' : '.credentials.json'), beforeCredential = lstatSync(credential);
  const work = await workspace.prepare(a); await workspace.prepare(b);
  const sharedPath = join(work.directory, rel), before = lstatSync(sharedPath), sharedRoot = lstatSync(work.directory);
  appendFileSync(sharedPath, 'latest shared continuation\n');
  writeFileSync(join(work.directory, 'agents/new-shared-record.md'), 'new since original backup');
  const native = join(home, `.${provider}`); mkdirSync(native, { mode: 0o700 });
  const nativeHistory = transcript(native, provider, randomUUID(), home); writeFileSync(join(native, 'native-private-config'), 'native account unchanged');
  let goal: DatabaseSync | undefined;
  if (provider === 'codex') {
    goal = new DatabaseSync(join(work.directory, 'goals_1.sqlite')); goal.exec('PRAGMA journal_mode=WAL; CREATE TABLE thread_goals (thread_id TEXT PRIMARY KEY, objective TEXT, tokens_used INTEGER)');
    goal.prepare('INSERT INTO thread_goals VALUES (?,?,?)').run(id, 'Current shared Goal', 42);
  }
  const writer = openSync(sharedPath, 'a');
  try {
    const inspected = await workspace.inspectDetach(accounts), result = await workspace.detach(accounts, inspected.revision);
    const destination = result.portableRoots[0].directory;
    assert.equal(result.status, 'detached'); assert.equal(result.linkedAccounts, 2);
    assert.equal(lstatSync(destination).ino, sharedRoot.ino); assert.equal(existsSync(work.directory), false);
    for (const profile of accounts) for (const folder of workspaceFolders[provider]) assert.equal(readlinkSync(join(profile.directory, folder)), join(destination, folder));
    writeSync(writer, 'writer with an existing descriptor continued\n');
    assert.equal(lstatSync(join(destination, rel)).ino, before.ino);
    assert.match(readFileSync(join(b.directory, rel), 'utf8'), /latest shared continuation\nwriter with an existing descriptor continued/);
    assert.equal(readFileSync(join(a.directory, 'agents/new-shared-record.md'), 'utf8'), 'new since original backup');
    assert.equal(readFileSync(credential, 'utf8'), a.id); assert.equal(lstatSync(credential).ino, beforeCredential.ino);
    assert.equal(readFileSync(join(native, 'native-private-config'), 'utf8'), 'native account unchanged'); assert.ok(existsSync(nativeHistory));
    assert.ok(existsSync(join(b.directory, `.swapdesk-workspace-originals-${b.id}`)));
    if (goal) { goal.prepare('UPDATE thread_goals SET tokens_used=43 WHERE thread_id=?').run(id); const check = new DatabaseSync(join(destination, 'goals_1.sqlite'), { readOnly: true }); try { assert.equal(check.prepare('SELECT tokens_used FROM thread_goals').get()?.tokens_used, 43); } finally { check.close(); } }
    assert.throws(() => workspace.access(a), /분리/); await assert.rejects(workspace.prepare(b), /분리/);
    const fresh = new SharedWorkspace(home, directory, entry, guard); t.after(() => fresh.close());
    assert.equal(fresh.status().status, 'detached'); await assert.rejects(fresh.prepare(a), /분리/);
    await workspace.close(); await fresh.close(); rmSync(directory, { recursive: true });
    assert.match(readFileSync(join(a.directory, rel), 'utf8'), /latest shared continuation/);
    assert.equal(readFileSync(join(b.directory, 'agents/new-shared-record.md'), 'utf8'), 'new since original backup');
  } finally { closeSync(writer); goal?.close(); }
});

for (const interruption of ['root', 'link'] as const) test(`separation resumes after the ${interruption} mutation succeeds but its response is lost`, async t => {
  const { home, directory, a, b, accounts, guard, workspace } = setup(t, 'codex');
  const path = transcript(a.directory, 'codex', randomUUID(), home), rel = path.slice(a.directory.length + 1);
  await workspace.prepare(a); await workspace.prepare(b);
  const inspected = await workspace.inspectDetach(accounts); let interrupted = false;
  setPublicationTransport(argv => {
    const result = invoke(entry, argv);
    if (!interrupted && argv[0] === (interruption === 'root' ? 'workspace-move' : 'workspace-relink')) { interrupted = true; return { ...result, status: 99 }; }
    return result;
  });
  try { await assert.rejects(workspace.detach(accounts, inspected.revision), /도구가 비정상 종료했습니다.*\(99\)/); } finally { setPublicationTransport(); }
  assert.equal(interrupted, true); assert.equal(workspace.status().status, 'detaching');
  assert.throws(() => workspace.access(a), /중단/);
  const fresh = new SharedWorkspace(home, directory, entry, guard); t.after(() => fresh.close());
  const next = await fresh.inspectDetach(accounts), result = await fresh.detach(accounts, next.revision);
  assert.equal(result.status, 'detached'); assert.ok(existsSync(join(a.directory, rel)));
  assert.equal(realpathSync(join(a.directory, 'sessions')), realpathSync(join(b.directory, 'sessions')));
});

test('a failed finalization remains resumable and keeps current account settings and newest shared records', async t => {
  const { home, directory, a, accounts, guard, workspace } = setup(t);
  const work = await workspace.prepare(a); const config = join(a.directory, 'settings.json'); writeFileSync(config, '{"theme":"user edited"}');
  const preview = await workspace.inspectDetach(accounts);
  await assert.rejects(workspace.detach(accounts, preview.revision, () => { throw new Error('settings finalization interrupted'); }), /finalization interrupted/);
  const durable = workspace.status().portableRoots[0].directory; writeFileSync(join(durable, 'agents/new-after-interruption.md'), 'keep latest');
  assert.equal(existsSync(work.directory), false); assert.equal(readFileSync(config, 'utf8'), '{"theme":"user edited"}');
  const fresh = new SharedWorkspace(home, directory, entry, guard); t.after(() => fresh.close());
  let finalized = 0; const next = await fresh.inspectDetach(accounts); await fresh.detach(accounts, next.revision, () => { finalized++; assert.equal(readFileSync(config, 'utf8'), '{"theme":"user edited"}'); });
  assert.equal(finalized, 1); assert.equal(fresh.status().status, 'detached'); assert.equal(readFileSync(join(a.directory, 'agents/new-after-interruption.md'), 'utf8'), 'keep latest');
});

test('separation covers recorded profiles after their metadata is removed', async t => {
  const { a, b, accounts, workspace } = setup(t); await workspace.prepare(a); await workspace.prepare(b);
  const preview = await workspace.inspectDetach([]); assert.equal(workspace.detachProfiles().length, 2);
  assert.equal(workspace.verifyDetachProfile(workspace.detachProfiles()[1], []).path, b.directory);
  await workspace.detach([], preview.revision); assert.equal(workspace.status().status, 'detached');
  assert.equal(realpathSync(join(a.directory, 'projects')), realpathSync(join(b.directory, 'projects'))); assert.equal(accounts.length, 2);
});

test('separation preserves independent folders on a partially linked profile removed from the accounts list', async t => {
  const { a, b, accounts, workspace } = setup(t);
  for (const account of accounts) {
    mkdirSync(join(account.directory, 'agents'));
    writeFileSync(join(account.directory, 'agents', 'review.md'), account.id);
  }
  const work = await workspace.prepare(a);
  await assert.rejects(workspace.prepare(b), /공통 작업 파일/);
  assert.ok(lstatSync(join(b.directory, 'projects')).isSymbolicLink());
  const local = join(b.directory, 'agents', 'review.md'), inode = lstatSync(local).ino;
  accounts.splice(accounts.indexOf(b), 1);
  const inspected = await workspace.inspectDetach(accounts);
  const result = await workspace.detach(accounts, inspected.revision);
  assert.equal(result.status, 'detached');
  const portable = result.portableRoots[0].directory;
  assert.equal(existsSync(work.directory), false);
  assert.equal(realpathSync(join(b.directory, 'projects')), join(portable, 'projects'));
  assert.equal(readFileSync(join(portable, 'agents', 'review.md'), 'utf8'), a.id);
  assert.equal(readFileSync(local, 'utf8'), b.id); assert.equal(lstatSync(local).ino, inode);
  assert.equal(existsSync(join(b.directory, 'commands')), false);
});

test('separation can finish a prepared folder after the backup rename succeeded and its acknowledgement was lost', async t => {
  const { home, a, accounts, workspace, guard } = setup(t), id = randomUUID();
  guard(a);
  const file = transcript(a.directory, 'claude', id, home), before = lstatSync(file), rel = file.slice(a.directory.length + 1);
  const backup = join(a.directory, `.swapdesk-workspace-originals-${a.id}`);
  let interrupted = false;
  setPublicationTransport(argv => {
    const result = invoke(entry, argv);
    if (!interrupted && argv[0] === 'workspace-move' && argv[9] === backup) {
      interrupted = true; return { ...result, status: 99 };
    }
    return result;
  });
  try { await assert.rejects(workspace.prepare(a), /도구가 비정상 종료했습니다.*\(99\)/); } finally { setPublicationTransport(); }
  assert.ok(interrupted); assert.ok(existsSync(join(backup, 'projects')));
  assert.equal(existsSync(join(a.directory, 'projects')), false);

  let linked = false;
  const inspected = await workspace.inspectDetach(accounts);
  setPublicationTransport(argv => {
    const result = invoke(entry, argv);
    if (!linked && argv[0] === 'workspace-relink') { linked = true; return { ...result, status: 99 }; }
    return result;
  });
  try { await assert.rejects(workspace.detach(accounts, inspected.revision), /도구가 비정상 종료했습니다.*\(99\)/); } finally { setPublicationTransport(); }
  assert.ok(linked);
  const resumed = await workspace.inspectDetach(accounts);
  const result = await workspace.detach(accounts, resumed.revision);
  assert.equal(result.status, 'detached');
  assert.equal(lstatSync(join(a.directory, rel)).ino, before.ino);
  assert.equal(realpathSync(join(a.directory, 'projects')), join(result.portableRoots[0].directory, 'projects'));
  assert.ok(existsSync(join(backup, 'projects'))); assert.equal(existsSync(join(a.directory, 'agents')), false);
});

test('an unconnected Codex history keeps its independent sqlite home during separation', async t => {
  const { home, a, b, accounts, workspace } = setup(t, 'codex');
  await workspace.prepare(a);
  const independent = join(home, 'user-sessions'); mkdirSync(independent);
  symlinkSync(independent, join(b.directory, 'sessions'), 'dir');
  await assert.rejects(workspace.prepare(b), /별도로 연결/);
  const usePortable = new Set<string>(), inspected = await workspace.inspectDetach(accounts, usePortable);
  assert.deepEqual([...usePortable], [a.id]);
  await workspace.detach(accounts, inspected.revision);
  assert.equal(realpathSync(join(b.directory, 'sessions')), independent);
});

test('a separate editor holding a shared file for writing blocks separation and stays alive', async t => {
  const { a, accounts, workspace } = setup(t), work = await workspace.prepare(a);
  const file = join(work.directory, 'agents', 'open.md');
  writeFileSync(file, 'owned fixture');
  const preview = await workspace.inspectDetach(accounts);
  const child = spawn(process.execPath, ['-e',
    "const fs=require('node:fs');const fd=fs.openSync(process.argv[1],'a');process.stdout.write('opened');process.stdin.resume();process.stdin.on('end',()=>{fs.writeSync(fd,' still open');fs.closeSync(fd)})",
    file], { stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(child, 'close');
  try {
    await once(child.stdout, 'data');
    for (const inspect of [() => workspace.inspectDetach(accounts), () => workspace.detach(accounts, preview.revision)]) {
      await assert.rejects(inspect(), new RegExp(`PID ${child.pid}.*쓰기용`));
    }
    assert.equal(child.exitCode, null); assert.equal(workspace.status().status, 'connected');
    assert.equal(readFileSync(file, 'utf8'), 'owned fixture');
  } finally { child.stdin.end(); await exited; }
  const fresh = await workspace.inspectDetach(accounts);
  await workspace.detach(accounts, fresh.revision);
  assert.equal(readFileSync(join(a.directory, 'agents', 'open.md'), 'utf8'), 'owned fixture still open');
});

test('an open file whose access is unknown stops separation and names its process in the cause', async t => {
  const { a, accounts, workspace } = setup(t), work = await workspace.prepare(a);
  // O_SEARCH opens a folder for neither reading nor writing.
  const child = spawn(process.execPath, ['-e', "require('node:fs').openSync(process.argv[1],0x40100000);process.stdout.write('opened');process.stdin.resume()",
    join(work.directory, 'agents')], { stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = once(child, 'close');
  try {
    await once(child.stdout, 'data');
    await assert.rejects(workspace.inspectDetach(accounts), (error: Error) => {
      assert.match(error.message, /열린 파일을 확인하지 못했습니다/);
      assert.match(String((error.cause as Error).message), new RegExp(`unknown access mode \\(PID ${child.pid}\\)`));
      return true;
    });
    assert.equal(workspace.status().status, 'connected');
  } finally { child.stdin.end(); await exited; }
  await workspace.inspectDetach(accounts);
});

test('an unreadable subtree reports an unavailable writer inspection without moving the workspace', { skip: process.getuid?.() === 0 }, async t => {
  const { a, accounts, workspace } = setup(t), work = await workspace.prepare(a);
  const inaccessible = join(work.directory, 'agents', 'restricted'); mkdirSync(inaccessible, { mode: 0o700 });
  writeFileSync(join(inaccessible, 'review.md'), 'preserve');
  chmodSync(inaccessible, 0);
  try {
    await assert.rejects(workspace.inspectDetach(accounts), (error: Error) => {
      assert.match(error.message, /macOS에서.*열린 파일을 확인하지 못했습니다/);
      assert.match(String((error.cause as Error).message), /^lsof exit 1: .*restricted/s);
      return true;
    });
    assert.equal(workspace.status().status, 'connected'); assert.ok(existsSync(work.directory));
  } finally { chmodSync(inaccessible, 0o700); }
  assert.equal(readFileSync(join(inaccessible, 'review.md'), 'utf8'), 'preserve');
});

test('a volume that macOS cannot read blocks separation only when it holds the shared folder', async t => {
  const { home, directory, a, accounts, workspace } = setup(t); await workspace.prepare(a);
  const lsof = (inspect: string) => {
    const result = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)(deny file-read* (literal "/System/Volumes/VM"))',
      process.execPath, '--import', 'tsx', '--input-type=module', '-e', `
        import { spawnSync } from 'node:child_process';
        import { SharedWorkspace } from './electron/shared-workspace.ts';
        import { directoryIdentity } from './electron/file-publication.ts';
        import { profileGuard } from './tests/helpers.ts';
        const [home, directory, entry, saved] = process.argv.slice(1), accounts = JSON.parse(saved);
        ${inspect}`, home, directory, entry, JSON.stringify(accounts)], { encoding: 'utf8', timeout: 20000 });
    assert.equal(result.status, 0, result.stderr); return result.stdout;
  };
  const warning = lsof("process.stdout.write(spawnSync('/usr/sbin/lsof', ['-nP', '+D', directory], { encoding: 'utf8', env: { LC_ALL: 'C' } }).stderr);");
  assert.match(warning, /can't stat\(\) .* \/System\/Volumes\/VM\n/);
  assert.equal(lsof(`const workspace = new SharedWorkspace(home, directory, entry, account => directoryIdentity(account.directory), undefined, undefined, profileGuard(home, directory, () => accounts));
    await workspace.inspectDetach(accounts); await workspace.close(); console.log('inspected');`), 'inspected\n');
  const dev = (path: string) => ({ dev: String(lstatSync(path).dev) }), other = 'lsof: WARNING: another problem';
  assert.equal(writerCheckProblem(warning, [dev(home)]), '');
  assert.equal(writerCheckProblem(warning, [dev(home), dev('/System/Volumes/VM')]), warning.trim());
  assert.equal(writerCheckProblem(`${warning}${other}\n`, [dev(home)]), other);
});

test('a replaced profile link invalidates the preview without moving any data', async t => {
  const { a, accounts, workspace } = setup(t), work = await workspace.prepare(a), preview = await workspace.inspectDetach(accounts);
  const path = join(a.directory, 'projects'), previous = readlinkSync(path); unlinkSync(path); symlinkSync(previous, path);
  await assert.rejects(workspace.detach(accounts, preview.revision), /변경/);
  assert.ok(existsSync(work.directory)); assert.equal(workspace.status().status, 'connected');
});

test('broken or divergent links preserve both histories and refuse separation', async t => {
  const { home, a, accounts, workspace } = setup(t), work = await workspace.prepare(a), external = join(home, 'external-history'); mkdirSync(external);
  writeFileSync(join(external, 'only-copy.jsonl'), 'external divergent history');
  const path = join(a.directory, 'projects'); unlinkSync(path); symlinkSync(external, path);
  await assert.rejects(workspace.inspectDetach(accounts), /변경/);
  assert.equal(readFileSync(join(external, 'only-copy.jsonl'), 'utf8'), 'external divergent history'); assert.ok(existsSync(work.directory));
  unlinkSync(path); symlinkSync(join(home, 'missing'), path);
  await assert.rejects(workspace.inspectDetach(accounts), /변경/); assert.ok(existsSync(work.directory));
});

test('a native parent symlink or occupied destination is never overwritten', async t => {
  const { home, a, accounts, workspace } = setup(t), work = await workspace.prepare(a), external = join(home, 'elsewhere'); mkdirSync(external);
  symlinkSync(external, join(home, '.claude'));
  await assert.rejects(workspace.inspectDetach(accounts), /변경/); assert.ok(existsSync(work.directory));
  unlinkSync(join(home, '.claude')); mkdirSync(join(home, '.claude'), { mode: 0o700 });
  const target = workspace.status().portableRoots[0].directory; mkdirSync(target); writeFileSync(join(target, 'only-copy'), 'occupied');
  await assert.rejects(workspace.inspectDetach(accounts), /이미 사용/);
  assert.equal(readFileSync(join(target, 'only-copy'), 'utf8'), 'occupied'); assert.ok(existsSync(work.directory));
});

test('a link changed just before native retargeting is preserved and leaves separation pending', async t => {
  const { home, a, accounts, workspace } = setup(t), work = await workspace.prepare(a), preview = await workspace.inspectDetach(accounts);
  const external = join(home, 'external'); mkdirSync(external); writeFileSync(join(external, 'only-copy'), 'external'); let replaced = false;
  setPublicationTransport(argv => {
    if (argv[0] === 'workspace-relink' && !replaced) { replaced = true; const path = join(argv[1], argv[4]); unlinkSync(path); symlinkSync(external, path); }
    return invoke(entry, argv);
  });
  try { await assert.rejects(workspace.detach(accounts, preview.revision), /변경/); } finally { setPublicationTransport(); }
  assert.equal(replaced, true); assert.equal(workspace.status().status, 'detaching');
  assert.equal(readFileSync(join(external, 'only-copy'), 'utf8'), 'external'); assert.equal(existsSync(work.directory), false);
  const changed = workspaceFolders.claude.find(folder => readlinkSync(join(a.directory, folder)) === external); assert.ok(changed);
  await assert.rejects(workspace.inspectDetach(accounts), /변경/);
});

test('native link swap preserves a concurrent replacement captured after validation', t => {
  const home = realpathSync(temporary(t)), profile = join(home, 'profile'), source = join(home, 'source'), target = join(home, 'target');
  for (const path of [profile, join(source, 'projects'), join(target, 'projects')]) mkdirSync(path, { recursive: true });
  const link = join(profile, 'projects'); symlinkSync(join(source, 'projects'), link);
  const accountRoot = lstatSync(profile, { bigint: true }), destination = lstatSync(target, { bigint: true }), before = lstatSync(link, { bigint: true });
  const result = spawnSync(join(bundle, 'native/publication-harness'), ['workspace-relink', profile, String(accountRoot.dev), String(accountRoot.ino), 'projects', String(before.dev), String(before.ino), join(source, 'projects'), join(target, 'projects'), target, String(destination.dev), String(destination.ino), randomUUID()], { encoding: 'utf8', env: { ...process.env, RELAY_PUBLICATION_TEST_ACTION: 'replace-before' } });
  assert.notEqual(result.status, 0);
  const retained = readdirSync(profile).filter(name => name.startsWith('.swapdesk-workspace-link-'));
  assert.equal(retained.length, 1); assert.equal(readFileSync(join(profile, retained[0]), 'utf8'), 'replacement\n');
  assert.equal(readlinkSync(join(profile, 'external-original')), join(source, 'projects'));
  assert.equal(readlinkSync(link), join(target, 'projects'));
});

test('an independent archive is detected before migrating active Codex sessions', async t => {
  const { home, a, b, accounts, workspace } = setup(t, 'codex');
  await workspace.prepare(a);
  const source = transcript(b.directory, 'codex', randomUUID(), home), before = lstatSync(source);
  const independent = join(home, 'archives'); mkdirSync(independent);
  symlinkSync(independent, join(b.directory, 'archived_sessions'));
  await assert.rejects(workspace.prepare(b), /별도로 연결/);
  assert.ok(!lstatSync(join(b.directory, 'sessions')).isSymbolicLink());
  assert.equal(lstatSync(source).ino, before.ino);
  const portable = new Set<string>();
  await workspace.inspectDetach(accounts, portable); assert.deepEqual([...portable], [a.id]);
});

test('an interrupted Codex history link requires completing both Goal-bearing folders before detach', async t => {
  const { a, accounts, workspace, home, directory, guard } = setup(t, 'codex');
  const interrupted = setImmediate(() => { void workspace.close(); });
  try { await assert.rejects(workspace.prepare(a), /취소/); }
  finally { clearImmediate(interrupted); }
  const fresh = new SharedWorkspace(home, directory, entry, guard);
  t.after(() => fresh.close());
  await assert.rejects(fresh.inspectDetach(accounts), /Goal/); assert.equal(fresh.status().status, 'connected');
  assert.throws(() => fresh.assertRemovable(a), /대화 폴더 연결/);
  const recovery = await fresh.inspect(a);
  assert.equal(recovery.incomplete, true);
  await fresh.resolve(a, recovery.revision);
  fresh.assertRemovable(a);
  const portable = new Set<string>();
  await fresh.inspectDetach(accounts, portable); assert.deepEqual([...portable], [a.id]);
});

for (const provider of ['claude', 'codex'] as const) test(`a new installation continues with the ${provider} conversations that separation kept`, async t => {
  const { home, directory, accounts, guard } = setup(t, provider), id = randomUUID();
  const native = account(home, { provider, directory: join(home, `.${provider}`), slug: 'default', owned: false }), other = accounts[0];
  accounts.push(native);
  const old = new SharedWorkspace(home, directory, entry, guard); t.after(() => old.close());
  const rel = transcript(native.directory, provider, id, home).slice(native.directory.length + 1);
  await old.prepare(native); await old.prepare(other);
  const kept = (await old.detach(accounts, (await old.inspectDetach(accounts)).revision)).portableRoots[0].directory;
  if (provider === 'codex') writeFileSync(join(native.directory, 'config.toml'), `model = "mine"\nsqlite_home = "${kept}"\n`);
  await old.close(); rmSync(directory, { recursive: true });

  const { id: newId } = account(home, { provider, directory: native.directory }), again = { ...native, id: newId }, added = account(home, { provider });
  const listed = [added, again], nextGuard = profileGuard(home, directory, () => listed);
  const fresh = new SharedWorkspace(home, directory, entry, nextGuard); t.after(() => fresh.close());
  // The first account to start work does not have to be the one that still has the links.
  const work = await fresh.prepare(added);
  fresh.reclaimStorage(again);
  assert.equal((await fresh.prepare(again)).directory, work.directory);
  assert.equal(realpathSync(join(added.directory, rel)), realpathSync(join(native.directory, rel)));
  assert.match(readFileSync(join(added.directory, rel), 'utf8'), new RegExp(id));
  assert.equal(realpathSync(join(other.directory, rel)), join(kept, rel), 'an account that is not listed keeps its working links');
  if (provider === 'codex') assert.equal(readFileSync(join(native.directory, 'config.toml'), 'utf8'), 'model = "mine"\n');

  const again2 = await fresh.detach(listed, (await fresh.inspectDetach(listed)).revision);
  assert.equal(again2.status, 'detached'); assert.equal(again2.portableRoots[0].directory, kept);
  assert.equal(realpathSync(join(other.directory, rel)), join(kept, rel));
});

test('links and Codex storage that the user made are refused and preserved by a new installation', async t => {
  const { home, a, accounts, workspace } = setup(t, 'codex'), native = join(home, '.codex');
  // It looks like a folder that separation kept, but separation did not make it.
  const copied = join(native, `swapdesk-workspace-${randomUUID()}`);
  for (const folder of workspaceFolders.codex) { mkdirSync(join(copied, folder), { recursive: true }); symlinkSync(join(copied, folder), join(a.directory, folder)); }
  const config = `sqlite_home = "${copied}"\n`; writeFileSync(join(a.directory, 'config.toml'), config);
  workspace.reclaimStorage(a);
  await assert.rejects(workspace.prepare(a), /sqlite_home/);
  assert.equal(readFileSync(join(a.directory, 'config.toml'), 'utf8'), config);
  writeFileSync(join(a.directory, 'config.toml'), '');
  await assert.rejects(workspace.prepare(a), /별도로 연결/);
  await assert.rejects(workspace.inspect(a), /별도로 연결/, 'the conflict check does not report that nothing is wrong');
  assert.equal(readlinkSync(join(a.directory, 'sessions')), join(copied, 'sessions')); assert.equal(accounts.length, 2);
});

for (const provider of ['claude', 'codex'] as const) test(`reconnecting returns the ${provider} folder with everything added while separated`, async t => {
  const { home, a, b, accounts, workspace } = setup(t, provider), id = randomUUID(), later = randomUUID();
  const rel = transcript(a.directory, provider, id, home).slice(a.directory.length + 1);
  if (provider === 'codex') writeFileSync(join(a.directory, 'config.toml'), 'model = "mine"\n');
  const work = await workspace.prepare(a); await workspace.prepare(b);
  const before = lstatSync(join(work.directory, rel)), kept = (await workspace.detach(accounts, (await workspace.inspectDetach(accounts)).revision)).portableRoots[0].directory;
  if (provider === 'codex') writeFileSync(join(a.directory, 'config.toml'), `model = "mine"\nsqlite_home = "${kept}"\n`);
  const added = transcript(b.directory, provider, later, home).slice(b.directory.length + 1);

  const view = await workspace.inspectReconnect(accounts);
  assert.deepEqual(view.altered, []); assert.equal(view.portableRoots[0].directory, kept);
  await workspace.reconnect(accounts, view.revision);
  assert.equal(workspace.status().status, 'connected'); assert.equal(existsSync(kept), false);
  assert.equal(lstatSync(join(work.directory, rel)).ino, before.ino);
  for (const profile of accounts) {
    assert.equal((await workspace.prepare(profile)).directory, work.directory);
    for (const path of [rel, added]) assert.equal(realpathSync(join(profile.directory, path)), join(work.directory, path));
  }
  if (provider === 'codex') assert.equal(readFileSync(join(a.directory, 'config.toml'), 'utf8'), 'model = "mine"\n');
  const again = await workspace.detach(accounts, (await workspace.inspectDetach(accounts)).revision);
  assert.equal(again.portableRoots[0].directory, kept); assert.equal(readFileSync(join(a.directory, added), 'utf8').includes(later), true);
});

for (const provider of ['claude', 'codex'] as const) test(`an interrupted ${provider} reconnection stays separated and finishes on the next attempt`, async t => {
  for (const at of ['workspace-move', 'workspace-relink'] as const) for (const applied of [false, true]) {
    const { home, a, b, accounts, workspace } = setup(t, provider), id = randomUUID(), rel = transcript(a.directory, provider, id, home).slice(a.directory.length + 1);
    const work = await workspace.prepare(a); await workspace.prepare(b);
    const kept = (await workspace.detach(accounts, (await workspace.inspectDetach(accounts)).revision)).portableRoots[0].directory;
    if (provider === 'codex') for (const { directory } of accounts) writeFileSync(join(directory, 'config.toml'), `sqlite_home = "${kept}"\n`);
    // The first attempt leaves this account out, and the next one finds it as separation left it.
    const link = join(b.directory, workspaceFolders[provider][0]), target = readlinkSync(link);
    rmSync(link); mkdirSync(link);
    let armed = true;
    setPublicationTransport(argv => {
      if (argv[0] !== at || !armed) return invoke(entry, argv);
      armed = false; if (applied) invoke(entry, argv);
      return { status: 1, stdout: '', stderr: '' };
    });
    try { await assert.rejects(workspace.reconnect(accounts, (await workspace.inspectReconnect(accounts)).revision)); }
    finally { setPublicationTransport(); }
    assert.equal(armed, false); assert.equal(workspace.status().status, 'detached', `${at} ${applied}`);
    rmSync(link, { recursive: true }); symlinkSync(target, link);
    await workspace.reconnect(accounts, (await workspace.inspectReconnect(accounts)).revision);
    assert.equal(workspace.status().status, 'connected');
    for (const profile of accounts) {
      assert.equal(realpathSync(join(profile.directory, rel)), join(work.directory, rel));
      if (provider === 'codex') assert.equal(readFileSync(join(profile.directory, 'config.toml'), 'utf8').trim(), '');
    }
  }
});

test('reconnecting never overwrites links, settings or folders that changed after separation', async t => {
  const { home, a, b, accounts, workspace } = setup(t, 'codex'), id = randomUUID(), rel = transcript(a.directory, 'codex', id, home).slice(a.directory.length + 1);
  const work = await workspace.prepare(a); await workspace.prepare(b);
  const kept = (await workspace.detach(accounts, (await workspace.inspectDetach(accounts)).revision)).portableRoots[0].directory;
  const own = join(home, 'my-sessions'); mkdirSync(own); unlinkSync(join(b.directory, 'sessions')); symlinkSync(own, join(b.directory, 'sessions'));
  const config = `sqlite_home = "${own}"\n`; writeFileSync(join(b.directory, 'config.toml'), config);

  mkdirSync(work.directory, { recursive: true });
  await assert.rejects(workspace.inspectReconnect(accounts), /이미 사용 중/); assert.equal(existsSync(join(kept, rel)), true);
  rmSync(work.directory, { recursive: true });

  const view = await workspace.inspectReconnect(accounts); assert.deepEqual(view.altered.map(item => item.directory), [join(b.directory, 'config.toml'), join(b.directory, 'sessions')]);
  await workspace.reconnect(accounts, view.revision);
  assert.equal(readlinkSync(join(b.directory, 'sessions')), own); assert.equal(readFileSync(join(b.directory, 'config.toml'), 'utf8'), config);
  assert.equal(realpathSync(join(a.directory, rel)), join(work.directory, rel));
});

test('a kept folder that is missing or was replaced by a copy is reported without changes', async t => {
  const { home, a, accounts, workspace } = setup(t); transcript(a.directory, 'claude', randomUUID(), home); await workspace.prepare(a);
  const kept = (await workspace.detach(accounts, (await workspace.inspectDetach(accounts)).revision)).portableRoots[0].directory, moved = `${kept}-moved`;
  renameSync(kept, moved);
  await assert.rejects(workspace.inspectReconnect(accounts), error => (error as Error).message.includes(kept));
  cpSync(moved, kept, { recursive: true });
  await assert.rejects(workspace.inspectReconnect(accounts), /분리할 때 보존한 폴더가 아니어서/);
  assert.equal(workspace.status().status, 'detached');
  rmSync(kept, { recursive: true }); renameSync(moved, kept);
  await workspace.reconnect(accounts, (await workspace.inspectReconnect(accounts)).revision); assert.equal(workspace.status().status, 'connected');
});
