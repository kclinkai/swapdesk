import { after, before, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs, { appendFileSync, existsSync, linkSync, lstatSync, copyFileSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { TerminalIntegration } from '../electron/terminal-integration';
import { TerminalFileNative, assertTerminalRecoveryReady, terminalFilesBinary } from '../electron/integration-files';
import { directoryIdentity } from '../electron/file-publication';
import { StateFileWriter, StateFileBusyError, StatePublicationError } from '../electron/state-file';
import { Store } from '../electron/store';
import { temporary } from './helpers';
import { simulateTerminalDeviceChange } from './fixtures/terminal-volume-fixture';

const compile = promisify(execFile), fixture = resolve('tests/fixtures/terminal-transaction-child.ts');
let toolsRoot: string, binary: string;
before(async () => { toolsRoot = fs.mkdtempSync(join(tmpdir(), 'swapdesk-terminal-native-')); binary = join(toolsRoot, 'terminal-files'); await compile('/usr/bin/xcrun', ['clang', '-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-Wno-deprecated-declarations', '-DSWAPDESK_TEST_FAULTS', resolve('native/terminal-files.c'), '-o', binary]); fs.copyFileSync(resolve('dist-electron/native/cli-exec'), join(toolsRoot, 'cli-exec')); });
after(() => fs.rmSync(toolsRoot, { recursive: true, force: true }));
function integration(home: string, checkpoint?: NonNullable<ConstructorParameters<typeof TerminalIntegration>[4]>['checkpoint']) { return new TerminalIntegration(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'), { native: new TerminalFileNative(binary), checkpoint }); }
function invoke(home: string, point: string, shell = 'zsh', env: NodeJS.ProcessEnv = {}, operation = 'install') {
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; responseMs: number }>((accept, reject) => {
    const started = performance.now();
    let responseMs = Infinity;
    const child = spawn(process.execPath, ['--import', 'tsx', fixture, home, binary, point, shell, operation], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] }); let stdout = '', stderr = '', timedOut = false;
    child.stdout.on('data', bytes => { stdout += bytes; responseMs = performance.now() - started; }); child.stderr.on('data', bytes => { stderr += bytes; }); child.on('error', reject);
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, 15_000);
    child.on('close', (code, signal) => { clearTimeout(timer); if (timedOut) reject(new Error('Owned terminal fixture deadline')); else accept({ code, signal, stdout, stderr, responseMs }); });
  });
}
const preserved = (home: string, inode: number) => readdirSync(home, { recursive: true }).map(path => join(home, String(path))).filter(path => lstatSync(path).isFile() && statSync(path).ino === inode);

test('unchanged terminal sync preserves files and recovery history across repeated restarts', async t => {
  const home = temporary(t), terminal = integration(home), providers = { codex: '/owned/fixture-provider' };
  writeFileSync(join(home, '.zshrc'), '# ORIGINAL\n'); await terminal.install('zsh', providers);
  const records = join(home, '.swapdesk/terminal-recovery/transactions'), names = readdirSync(records);
  const paths = [join(home, '.zshrc'), join(terminal.bin, 'claude'), join(terminal.bin, 'codex'), terminal.configFile];
  const before = paths.map(path => ({ bytes: readFileSync(path), inode: statSync(path).ino }));
  for (let index = 0; index < 8; index++) { const restarted = integration(home); await restarted.sync(providers); await restarted.shutdown(); }
  assert.deepEqual(readdirSync(records), names);
  for (let index = 0; index < paths.length; index++) { assert.deepEqual(readFileSync(paths[index]), before[index].bytes); assert.equal(statSync(paths[index]).ino, before[index].inode); }
  await terminal.sync({ claude: '/owned/changed-provider' });
  assert.equal(readdirSync(records).filter(name => name.endsWith('.intent.json')).length, 2);
  assert.deepEqual(JSON.parse(readFileSync(terminal.configFile, 'utf8')).providers, { claude: '/owned/changed-provider' });
  await terminal.shutdown();
});

test('a first installation stopped between its two recovery folders can be installed again', async t => {
  const home = temporary(t), rc = join(home, '.zshrc'), folder = join(home, '.swapdesk/terminal-recovery');
  writeFileSync(rc, '# ORIGINAL\n'); mkdirSync(join(home, '.swapdesk'), { mode: 0o700 }); mkdirSync(folder, { mode: 0o700 });
  const terminal = integration(home);
  const before = await terminal.refreshStatus();
  assert.ok(!before.recoveryRequired); assert.ok(!before.error);
  assert.deepEqual((await terminal.recoveryInspect()).transactions, []);
  await terminal.install('zsh', {});
  const installed = await terminal.refreshStatus();
  assert.equal(installed.installed, true); assert.ok(!installed.error);
  await terminal.uninstall(); assert.equal(readFileSync(rc, 'utf8'), '# ORIGINAL\n');
  await terminal.shutdown();
});

test('recovery records without their transaction folder still require a check', async t => {
  const home = temporary(t), folder = join(home, '.swapdesk/terminal-recovery');
  mkdirSync(join(home, '.swapdesk'), { mode: 0o700 }); mkdirSync(folder, { mode: 0o700 });
  writeFileSync(join(folder, `${randomUUID()}.volumes.json`), '{}', { mode: 0o600 });
  const terminal = integration(home);
  assert.equal((await terminal.refreshStatus()).recoveryRequired, true);
  await assert.rejects(terminal.install('zsh', {}), /터미널 연동 파일이 변경되었거나/);
  assert.equal(readdirSync(folder).length, 1);
  await terminal.shutdown();
});

test('startup sync reports checking while its own terminal journal is prepared', async t => {
  const home = temporary(t), installed = integration(home);
  await installed.install('zsh', {}); await installed.shutdown();
  const observations: ReturnType<TerminalIntegration['status']>[] = [];
  const restarted = integration(home, async point => {
    if (point !== 'prepared') return;
    observations.push(await restarted.refreshStatus(), restarted.status());
  });
  try { await restarted.sync({ codex: '/owned/changed-provider' }); }
  finally { await restarted.shutdown(); }
  assert.equal(observations.length, 2);
  for (const status of observations) {
    assert.equal(status.recoveryRequired, undefined);
    assert.equal(status.checking, true);
    assert.equal(status.installed, false);
  }
  assert.equal((await restarted.refreshStatus()).installed, true);
});

test('turning the integration on or off reports checking while its own journal is prepared', async t => {
  const home = temporary(t), observations: ReturnType<TerminalIntegration['status']>[] = [];
  const terminal = integration(home, async point => { if (point === 'prepared') observations.push(await terminal.refreshStatus(), terminal.status()); });
  try {
    await terminal.install('zsh', {}); assert.equal(terminal.status().installed, true);
    await terminal.uninstall(); assert.equal(terminal.status().installed, false);
  } finally { await terminal.shutdown(); }
  assert.equal(observations.length, 4);
  for (const status of observations) { assert.equal(status.recoveryRequired, undefined); assert.equal(status.checking, true); }
});

test('volume UUID keeps terminal generations and created profile ownership usable after device renumbering', async t => {
  const home = temporary(t), terminal = integration(home); await terminal.install('bash', {}); await terminal.sync({ codex: '/owned/fixture-provider' });
  // Device renumbering happens between sessions. A live watcher can deliver
  // fixture writes to the restarted instance while it is confirming status.
  await terminal.shutdown();
  simulateTerminalDeviceChange(join(home, '.swapdesk'), false);
  const restarted = integration(home);
  try {
    const { installed, registered, checking, recoveryRequired, error } = await restarted.refreshStatus();
    assert.deepEqual({ installed, registered, checking: !!checking, recoveryRequired: !!recoveryRequired, error: !!error },
      { installed: true, registered: true, checking: false, recoveryRequired: false, error: false });
    await restarted.sync({}); await restarted.uninstall();
    assert.equal(existsSync(join(home, '.bashrc')), false); assert.equal(existsSync(join(home, '.bash_profile')), false); assert.equal((await restarted.recoveryInspect()).transactions.length, 0);
  } finally { await restarted.shutdown(); }
});

test('blocked terminal launch uses the saved language for recovery guidance', async t => {
  const home = temporary(t), terminal = integration(home), store = new Store(join(home, '.swapdesk'));
  store.state.settings.language = 'ko'; store.save(); await terminal.install('zsh', {});
  simulateTerminalDeviceChange(join(home, '.swapdesk'));
  const result = await compile(process.execPath, [resolve('dist-electron/launcher.cjs'), terminal.configFile, 'claude']).catch(error => error);
  assert.equal(result.code, 1); assert.match(result.stderr, /[가-힣]/);
  await terminal.shutdown();
});

test('terminal volume UUID rejects a different volume despite unchanged directory and file inodes', async t => {
  const home = temporary(t), rc = join(home, '.zshrc'); writeFileSync(rc, '# DIFFERENT_VOLUME_GUARD\n'); const terminal = integration(home); await terminal.install('zsh', {});
  const rcInode = statSync(rc).ino, launcherInode = statSync(join(terminal.bin, 'claude')).ino;
  simulateTerminalDeviceChange(join(home, '.swapdesk'), false, 100, false, randomUUID()); const config = readFileSync(terminal.configFile), content = readFileSync(rc);
  assert.equal((await terminal.refreshStatus()).installed, false); assert.equal((await terminal.refreshStatus()).recoveryRequired, true); await assert.rejects(() => terminal.sync({})); await assert.rejects(() => terminal.recoveryInspect());
  assert.equal(statSync(rc).ino, rcInode); assert.equal(statSync(join(terminal.bin, 'claude')).ino, launcherInode); assert.deepEqual(readFileSync(rc), content); assert.deepEqual(readFileSync(terminal.configFile), config);
});

test('explicit keep-current binds a legacy committed-conflict chain without rewinding settings or rewriting immutable records', async t => {
  const home = temporary(t), rc = join(home, '.zshrc'), original = '# LEGACY_ORIGINAL\n'; writeFileSync(rc, original, { mode: 0o640 }); const originalInode = statSync(rc).ino;
  await integration(home).install('zsh', { claude: '/owned/first-provider' });
  const currentEntry = join(home, 'owned-current-launcher.cjs'); fs.copyFileSync(resolve('dist-electron/launcher.cjs'), currentEntry);
  const terminal = new TerminalIntegration(home, join(home, '.swapdesk'), process.execPath, currentEntry, { native: new TerminalFileNative(binary) });
  await terminal.sync({ claude: '/owned/second-provider' }); await terminal.sync({ codex: '/owned/latest-provider' });
  const directory = join(home, '.swapdesk'), transactions = join(directory, 'terminal-recovery/transactions'); simulateTerminalDeviceChange(directory, true, 100, true);
  const immutable = new Map(readdirSync(transactions).filter(name => name.endsWith('.intent.json')).flatMap(name => { const id = name.slice(0, -'.intent.json'.length); return [join(transactions, name), join(transactions, id, 'prepared.json')].map(path => [path, readFileSync(path)] as const); }));
  const before = readFileSync(rc); assert.equal((await terminal.refreshStatus()).recoveryRequired, true); await assert.rejects(() => terminal.sync({}));
  const inspected = await terminal.recoveryInspect(); assert.equal(inspected.transactions.length, 3); assert.ok(inspected.transactions.every(value => value.recoverable && value.choices.includes('keep-current')));
  const first = inspected.transactions.find(value => JSON.parse(readFileSync(join(transactions, value.id, 'prepared.json'), 'utf8')).candidateConfig && JSON.parse(Buffer.from(JSON.parse(readFileSync(join(transactions, value.id, 'prepared.json'), 'utf8')).candidateConfig.bytes, 'base64').toString()).entry !== currentEntry)!;
  await terminal.recoveryResolve(first.id, inspected.revision, 'keep-current');
  const config = JSON.parse(readFileSync(terminal.configFile, 'utf8')); assert.equal(config.entry, currentEntry); assert.deepEqual(config.providers, { codex: '/owned/latest-provider' }); assert.ok(config.launcherIdentities.claude.volume);
  assert.equal((await terminal.refreshStatus()).installed, true); assert.deepEqual(readFileSync(rc), before); assert.equal((await terminal.recoveryInspect()).transactions.length, 0);
  for (const [path, bytes] of immutable) assert.deepEqual(readFileSync(path), bytes);
  assert.ok(preserved(home, originalInode).some(path => readFileSync(path, 'utf8') === original));
  await terminal.shutdown(); const restarted = integration(home); await restarted.sync({ codex: '/owned/latest-provider' }); assert.equal((await restarted.refreshStatus()).installed, true);
});

test('legacy volume binding refuses changed retained metadata and a replaced stage directory before writing a receipt', async t => {
  for (const change of ['metadata', 'directory'] as const) {
    const home = temporary(t), rc = join(home, '.zshrc'); writeFileSync(rc, '# GUARDED_ORIGINAL\n'); const terminal = integration(home); await terminal.install('zsh', {});
    const directory = join(home, '.swapdesk'); simulateTerminalDeviceChange(directory);
    const transactionRoot = join(directory, 'terminal-recovery/transactions'), id = readdirSync(transactionRoot).find(name => name.endsWith('.intent.json'))!.slice(0, -'.intent.json'.length);
    const prepared = JSON.parse(readFileSync(join(transactionRoot, id, 'prepared.json'), 'utf8')), originalFile = prepared.files.find((file: any) => file.previous);
    const before = readFileSync(rc), config = readFileSync(terminal.configFile);
    if (change === 'metadata') await compile('/usr/bin/xattr', ['-w', 'com.swapdesk.owned-migration-test', 'changed', join(originalFile.stage, originalFile.stageName)]);
    else { fs.renameSync(originalFile.stage, `${originalFile.stage}-preserved`); mkdirSync(originalFile.stage, { mode: 0o700 }); }
    let inspection; try { inspection = await terminal.recoveryInspect(); } catch {}
    if (inspection?.transactions[0]?.recoverable) await assert.rejects(() => terminal.recoveryResolve(id, inspection!.revision, 'keep-current'));
    else assert.ok(!inspection || !inspection.transactions[0].recoverable);
    assert.deepEqual(readFileSync(rc), before); assert.deepEqual(readFileSync(terminal.configFile), config); assert.equal(existsSync(join(directory, 'terminal-recovery', `${id}.volumes.json`)), false);
  }
});

test('legacy volume binding refuses an unproven config-only generation before publishing any receipt', async t => {
  const home = temporary(t), rc = join(home, '.zshrc'); writeFileSync(rc, '# UNPROVEN_CONFIG_ORIGINAL\n'); const terminal = integration(home); await terminal.install('zsh', {}); await terminal.sync({});
  const directory = join(home, '.swapdesk'); simulateTerminalDeviceChange(directory, true, 100, true);
  const config = JSON.parse(readFileSync(terminal.configFile, 'utf8')); config.providers = { codex: '/owned/unproven-config-update' }; writeFileSync(terminal.configFile, JSON.stringify(config));
  const before = readFileSync(rc), configBytes = readFileSync(terminal.configFile), inspected = await terminal.recoveryInspect(); await assert.rejects(() => terminal.recoveryResolve(inspected.transactions[0].id, inspected.revision, 'keep-current'));
  assert.deepEqual(readFileSync(rc), before); assert.deepEqual(readFileSync(terminal.configFile), configBytes); assert.equal(readdirSync(join(directory, 'terminal-recovery')).filter(name => name.endsWith('.volumes.json')).length, 0);
});

for (const point of ['before-volume-binding', 'volume-binding-published']) test(`legacy volume migration resumes safely after an owned crash at ${point}`, async t => {
  const home = temporary(t), rc = join(home, '.zshrc'); writeFileSync(rc, '# MIGRATION_CRASH_ORIGINAL\n'); const terminal = integration(home); await terminal.install('zsh', {}); await terminal.sync({});
  const directory = join(home, '.swapdesk'); simulateTerminalDeviceChange(directory, true, 100, true); const before = readFileSync(rc), config = readFileSync(terminal.configFile);
  const result = await invoke(home, point, 'zsh', {}, 'resolve'); assert.equal(result.signal, 'SIGKILL', JSON.stringify(result)); assert.deepEqual(readFileSync(rc), before); assert.deepEqual(readFileSync(terminal.configFile), config);
  const restarted = integration(home), inspection = await restarted.recoveryInspect(); await restarted.recoveryResolve(inspection.transactions[0].id, inspection.revision, 'keep-current'); assert.equal((await restarted.refreshStatus()).installed, true); assert.equal((await restarted.recoveryInspect()).transactions.length, 0);
});

for (const point of ['before-journal', 'journal-created', 'file-staged', 'prepared', 'after-file-publication', 'files-ready', 'before-config-publication', 'after-config-publication', 'committed']) test(`owned process crash at ${point} recovers an entire config/file generation`, async t => {
  const home = temporary(t), rc = join(home, '.zshrc'), original = Buffer.from([0x23, 0xe9, 0xff, 0x0d, 0x0a]); writeFileSync(rc, original, { mode: 0o640 }); const inode = statSync(rc).ino;
  const result = await invoke(home, point); assert.equal(result.signal, 'SIGKILL', JSON.stringify(result));
  const restarted = integration(home); await restarted.sync({}); const committed = ['after-config-publication', 'committed'].includes(point);
  assert.equal((await restarted.refreshStatus()).installed, committed); assertTerminalRecoveryReady(join(home, '.swapdesk'));
  if (!committed) { assert.deepEqual(readFileSync(rc), original); assert.equal(statSync(rc).ino, inode); }
  assert.ok(preserved(home, inode).some(file => readFileSync(file).equals(original)));
});

for (const point of ['stage-written', 'stage-fsynced', 'before-swap', 'after-swap', 'swap-fsynced']) test(`native termination at ${point} never truncates the actual rc inode`, async t => {
  const home = temporary(t), rc = join(home, '.zshrc'), original = Buffer.from('# OWNED_NATIVE_ORIGINAL\n'); writeFileSync(rc, original, { mode: 0o640 }); const inode = statSync(rc).ino;
  const result = await invoke(home, 'native-fault', 'zsh', { SWAPDESK_TERMINAL_TEST_FAULT: point, SWAPDESK_TERMINAL_TEST_NAME: '.zshrc' }); assert.equal(result.signal, 'SIGKILL', JSON.stringify(result));
  await integration(home).sync({}); assert.deepEqual(readFileSync(rc), original); assert.equal(statSync(rc).ino, inode); assert.ok(preserved(home, inode).length);
});

for (const point of ['phase-before-write', 'phase-after-write', 'phase-before-rename', 'phase-after-rename', 'phase-directory-fsynced']) test(`journal crash at ${point} reads immutable prepared data and recovers`, async t => {
  const home = temporary(t), rc = join(home, '.zshrc'), original = Buffer.from('# OWNED_JOURNAL_ORIGINAL\n'); writeFileSync(rc, original); const inode = statSync(rc).ino;
  const result = await invoke(home, point); assert.equal(result.signal, 'SIGKILL', JSON.stringify(result)); await integration(home).sync({}); assert.deepEqual(readFileSync(rc), original); assert.equal(statSync(rc).ino, inode);
});

test('append between the native final guard and swap rejects success and restores the actual appended inode', async t => {
  const home = temporary(t), rc = join(home, '.zshrc'), original = '# ORIGINAL\n'; writeFileSync(rc, original); const inode = statSync(rc).ino;
  const result = await invoke(home, 'native-append', 'zsh', { SWAPDESK_TERMINAL_TEST_FAULT: 'append-before-swap', SWAPDESK_TERMINAL_TEST_NAME: '.zshrc', SWAPDESK_TERMINAL_TEST_ONCE: join(home, 'owned-once') });
  assert.equal(result.code, 72, JSON.stringify(result)); assert.equal(existsSync(join(home, '.swapdesk/terminal.json')), false); assert.equal(statSync(rc).ino, inode); assert.equal(readFileSync(rc, 'utf8'), original + '# EXTERNAL_LATE_APPEND\n'); await integration(home).sync({});
});

test('partial hardlink publication recovers aliases to the same original inode', async t => {
  const home = temporary(t), rc = join(home, '.bashrc'), login = join(home, '.bash_profile'), original = '# ORIGINAL_ALIAS\n'; writeFileSync(rc, original); linkSync(rc, login); const inode = statSync(rc).ino;
  const result = await invoke(home, 'native-fault', 'bash', { SWAPDESK_TERMINAL_TEST_FAULT: 'after-swap', SWAPDESK_TERMINAL_TEST_NAME: '.bashrc' }); assert.equal(result.signal, 'SIGKILL', JSON.stringify(result));
  await integration(home).sync({}); assert.equal(statSync(rc).ino, inode); assert.equal(statSync(login).ino, inode); assert.equal(readFileSync(login, 'utf8'), original);
});

test('unregistered hardlink is refused before launcher or rc publication', async t => {
  const home = temporary(t), rc = join(home, '.zshrc'); writeFileSync(rc, '# KEEP\n'); linkSync(rc, join(home, 'unknown-alias')); const inode = statSync(rc).ino;
  await assert.rejects(() => integration(home).install('zsh', {}), /hardlink/); assert.equal(statSync(rc).ino, inode); assert.equal(readFileSync(rc, 'utf8'), '# KEEP\n'); assert.equal(existsSync(join(home, '.swapdesk/bin/claude')), false);
});

test('a hardlink added after staging is refused before the first file publication', async t => {
  const home = temporary(t), rc = join(home, '.zshrc'); writeFileSync(rc, '# KEEP_LATE_ALIAS\n'); const inode = statSync(rc).ino;
  const terminal = integration(home, point => { if (point === 'prepared') linkSync(rc, join(home, 'late-alias')); });
  await assert.rejects(() => terminal.install('zsh', {})); assert.equal(statSync(rc).ino, inode); assert.equal(readFileSync(rc, 'utf8'), '# KEEP_LATE_ALIAS\n'); assert.equal(statSync(join(home, 'late-alias')).ino, inode); assert.equal(existsSync(join(home, '.swapdesk/bin/claude')), false);
});

test('rc owner/group ACL xattrs and benign flags survive publication and uninstall', async t => {
  const home = temporary(t), rc = join(home, '.zshrc'); writeFileSync(rc, '# METADATA\n', { mode: 0o640 });
  await compile('/bin/chmod', ['+a', `${userInfo().username} allow read,write,append`, rc]); await compile('/usr/bin/xattr', ['-w', 'com.swapdesk.owned-test', 'preserved', rc]); await compile('/usr/bin/chflags', ['hidden', rc]);
  const native = new TerminalFileNative(binary), parent = directoryIdentity(realpathSync(home)), before = (await native.inspect(parent, rc))!;
  const terminal = integration(home); await terminal.install('zsh', {}); const installed = (await native.inspect(parent, rc))!; assert.equal(installed.metadata, before.metadata); assert.equal(installed.mode, before.mode);
  await terminal.uninstall(); const after = (await native.inspect(parent, rc))!; assert.equal(after.metadata, before.metadata); assert.equal(after.mode, before.mode); assert.equal(readFileSync(rc, 'utf8'), '# METADATA\n');
});

test('terminal files reach the native tool as a private file without a name, never as a socket', async t => {
  const home = temporary(t), log = join(temporary(t), 'stdin.log'), helper = join(toolsRoot, 'terminal-stdin');
  writeFileSync(join(home, '.zshrc'), '# ORIGINAL\n');
  writeFileSync(helper, `#!/bin/sh\nprintf '%s ' "$1" >> '${log}'\n/usr/bin/stat -f '%HT %Lp %l' >> '${log}'\nexec '${binary}' "$@"\n`, { mode: 0o700 });
  const terminal = new TerminalIntegration(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'), { native: new TerminalFileNative(helper) });
  await terminal.install('zsh', {}); await terminal.shutdown();
  const lines = readFileSync(log, 'utf8').trim().split('\n'), staged = lines.filter(line => line.startsWith('stage '));
  assert.ok(staged.length); assert.deepEqual(new Set(staged), new Set(['stage Regular File 600 0']));
  assert.deepEqual(lines.filter(line => line.includes('Socket')), []);
  assert.deepEqual(readdirSync(home, { recursive: true }).filter(path => String(path).includes('.swapdesk-input-')), []);
});

function copiedTools(t: TestContext) { const root = temporary(t); copyFileSync(terminalFilesBinary(), join(root, 'terminal-files')); return root; }
test('the app reads a terminal file without starting a process and agrees with the standalone helper', async t => {
  const home = realpathSync(temporary(t)), rc = join(home, '.zshrc'); writeFileSync(rc, '# SAME STATE\n', { mode: 0o640 });
  await compile('/bin/chmod', ['+a', `${userInfo().username} allow read,write,append`, rc]); await compile('/usr/bin/xattr', ['-w', 'com.swapdesk.owned-test', 'value', rc]);
  let started = 0; const app = new TerminalFileNative(undefined, () => { started++; }), helper = new TerminalFileNative(join(copiedTools(t), 'terminal-files')), parent = directoryIdentity(home);
  assert.deepEqual(await app.inspect(parent, rc), await helper.inspect(parent, rc)); assert.equal(await app.inspect(parent, join(home, 'absent')), null);
  symlinkSync(rc, join(home, 'link')); mkdirSync(join(home, 'folder'));
  for (const refused of ['link', 'folder']) for (const native of [app, helper]) await assert.rejects(native.inspect(parent, join(home, refused)), /터미널 연동 파일이 변경되었거나/);
  assert.equal(started, 0); await app.close(); await assert.rejects(app.inspect(parent, rc), /앱 종료 중/);
});

for (const assigned of ['provenance', 'user-metadata'] as const) test(`native staging distinguishes OS-assigned ${assigned} from copied file metadata`, async t => {
  const home = temporary(t), helper = join(toolsRoot, 'terminal-provenance');
  if (!existsSync(helper)) await compile('/usr/bin/xcrun', ['clang', '-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-Wno-deprecated-declarations', resolve('tests/fixtures/terminal-provenance.c'), '-o', helper]);
  const native = new TerminalFileNative(helper), terminal = new TerminalIntegration(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'), { native });
  await terminal.install('zsh', {});
  const launcher = join(terminal.bin, 'codex'), before = readFileSync(launcher), config = readFileSync(terminal.configFile);
  fs.chmodSync(launcher, 0o600); // Exercise a real staged repair as well as the path update.
  const previous = process.env.SWAPDESK_TEST_COPY_XATTR; process.env.SWAPDESK_TEST_COPY_XATTR = assigned;
  try {
    if (assigned === 'provenance') {
      await terminal.sync({ codex: '/owned/new-codex' });
      assert.equal(JSON.parse(readFileSync(terminal.configFile, 'utf8')).providers.codex, '/owned/new-codex');
      assert.equal(statSync(launcher).mode & 0o777, 0o700);
      const parent = directoryIdentity(realpathSync(terminal.bin)), metadata = (await native.inspect(parent, launcher))!.metadata;
      await compile('/usr/bin/xattr', ['-w', 'com.local.provenance', 'changed', launcher]);
      assert.notEqual((await native.inspect(parent, launcher))!.metadata, metadata);
    } else {
      await assert.rejects(() => terminal.sync({ codex: '/owned/new-codex' }), /ACL|flags/);
      assert.deepEqual(readFileSync(terminal.configFile), config);
      assert.deepEqual(readFileSync(launcher), before);
      assert.equal(statSync(launcher).mode & 0o777, 0o600);
    }
  } finally { if (previous === undefined) delete process.env.SWAPDESK_TEST_COPY_XATTR; else process.env.SWAPDESK_TEST_COPY_XATTR = previous; await terminal.shutdown(); }
});


test('immutable metadata is refused without publishing another transaction file', async t => {
  const home = temporary(t), rc = join(home, '.zshrc'); writeFileSync(rc, '# FLAGS\n'); await compile('/usr/bin/chflags', ['uchg', rc]); const inode = statSync(rc).ino;
  try { await assert.rejects(() => integration(home).install('zsh', {}), /ACL|flags/); assert.equal(statSync(rc).ino, inode); assert.equal(readFileSync(rc, 'utf8'), '# FLAGS\n'); assert.equal(existsSync(join(home, '.swapdesk/bin/claude')), false); }
  finally { await compile('/usr/bin/chflags', ['nouchg', rc]); }
});

test('own non-executable launcher is repaired transactionally and a replacement is preserved', async t => {
  const home = temporary(t), terminal = integration(home); await terminal.install('zsh', {}); const path = join(terminal.bin, 'claude'), original = readFileSync(path), inode = statSync(path).ino;
  fs.chmodSync(path, 0o600); assert.equal((await terminal.refreshStatus()).installed, false); await terminal.install('zsh', {}); assert.equal((await terminal.refreshStatus()).installed, true); assert.equal(statSync(path).mode & 0o777, 0o700); assert.ok(preserved(home, inode).length);
  fs.renameSync(path, `${path}-retained`); writeFileSync(path, original, { mode: 0o600 }); const replacement = statSync(path).ino;
  await assert.rejects(() => terminal.install('zsh', {}), /교체/); assert.equal(statSync(path).ino, replacement); assert.equal(statSync(path).mode & 0o777, 0o600);
});

test('late writes through a retained old FD withdraw status and survive explicit recovery', async t => {
  const home = temporary(t), rc = join(home, '.zshrc'), original = '# ORIGINAL\n'; writeFileSync(rc, original); const fd = fs.openSync(rc, 'r+'); t.after(() => fs.closeSync(fd));
  const terminal = integration(home); await terminal.install('zsh', {}); fs.writeSync(fd, Buffer.from('# LATE_OLD_FD\n'), 0, 14, fs.fstatSync(fd).size); fs.fsyncSync(fd);
  assert.equal((await terminal.refreshStatus()).installed, false); assert.throws(() => assertTerminalRecoveryReady(join(home, '.swapdesk')));
  const inspected = await terminal.recoveryInspect(); assert.equal(inspected.transactions.length, 1); const selected = inspected.transactions[0];
  appendFileSync(rc, '# CURRENT_EDIT\n'); await assert.rejects(() => terminal.recoveryResolve(selected.id, inspected.revision, 'restore-original'), /다시 검사/);
  const next = await terminal.recoveryInspect(); await terminal.recoveryResolve(selected.id, next.revision, 'restore-original'); assert.equal((await terminal.refreshStatus()).registered, false); assert.equal(readFileSync(rc, 'utf8'), original + '# LATE_OLD_FD\n');
  fs.writeSync(fd, Buffer.from('# STILL_OWNED\n'), 0, 14, fs.fstatSync(fd).size); fs.fsyncSync(fd); assert.equal((await terminal.refreshStatus()).installed, false); assert.throws(() => assertTerminalRecoveryReady(join(home, '.swapdesk')));
});

test('keep-current recovery survives crash after its config publication with resolution provenance', async t => {
  const home = temporary(t), rc = join(home, '.zshrc'); writeFileSync(rc, '# ORIGINAL\n'); const fd = fs.openSync(rc, 'r+'); t.after(() => fs.closeSync(fd));
  await integration(home).install('zsh', {}); fs.writeSync(fd, Buffer.from('# OLD_FD_EDIT\n'), 0, 14, fs.fstatSync(fd).size); fs.fsyncSync(fd); appendFileSync(rc, '# KEEP_CURRENT\n'); const kept = readFileSync(rc);
  const result = await invoke(home, 'after-config-publication', 'zsh', {}, 'resolve'); assert.equal(result.signal, 'SIGKILL', JSON.stringify(result));
  const restarted = integration(home); await restarted.sync({}); assert.equal((await restarted.refreshStatus()).installed, true); assert.deepEqual(readFileSync(rc), kept); assert.equal((await restarted.recoveryInspect()).transactions.length, 0);
});

test('source and packaged native binary paths select the unpacked executable', () => { assert.equal(terminalFilesBinary('/owned/SwapDesk.app/Contents/Resources/app.asar/dist-electron/launcher.cjs'), '/owned/SwapDesk.app/Contents/Resources/app.asar.unpacked/dist-electron/native/terminal-files'); assert.equal(terminalFilesBinary('/owned/checkout/dist-electron/launcher.cjs'), '/owned/checkout/dist-electron/native/terminal-files'); });

test('terminal shutdown drains an active transaction and cancels queued changes before their first helper', async t => {
  const home = temporary(t); let prepared!: () => void, release!: () => void, finished = false;
  const reached = new Promise<void>(accept => { prepared = accept; }), gate = new Promise<void>(accept => { release = accept; });
  const terminal = integration(home, async point => { if (point === 'prepared') { prepared(); await gate; } });
  const active = terminal.install('zsh', {}); await Promise.race([reached, active.then(() => assert.fail('Terminal installation finished before its checkpoint'))]); const activeRejection = assert.rejects(active, /앱 종료/), queued = terminal.install('bash', {}), queuedRejection = assert.rejects(queued, /앱 종료/), closing = terminal.shutdown().then(() => { finished = true; });
  await new Promise(accept => setTimeout(accept, 10)); assert.equal(finished, false); release(); await activeRejection; await queuedRejection; await closing;
  assert.equal((await terminal.refreshStatus()).installed, true); assert.equal(existsSync(join(home, '.bashrc')), false); await assert.rejects(() => terminal.install('fish', {}), /앱 종료/);
});

test('effective ACL denial is detected before mode repair publishes any file', async t => {
  const home = temporary(t), terminal = integration(home); await terminal.install('zsh', {}); const launcher = join(terminal.bin, 'claude'), rc = join(home, '.zshrc'), inode = statSync(rc).ino, launcherInode = statSync(launcher).ino;
  await compile('/bin/chmod', ['+a', `${userInfo().username} deny execute`, launcher]); assert.equal((await terminal.refreshStatus()).installed, false);
  await assert.rejects(() => terminal.install('zsh', {}), /ACL|flags/); assert.equal(statSync(rc).ino, inode); assert.equal(statSync(launcher).ino, launcherInode);
});

test('config edits made during file preparation are preserved and prevent publication', async t => {
  const home = temporary(t), terminal = integration(home), rc = join(home, '.zshrc'); writeFileSync(rc, '# KEEP_ORIGINAL\n'); await terminal.install('zsh', {});
  const before = readFileSync(rc), inode = statSync(rc).ino; let external: string | undefined;
  (terminal as any).operations.checkpoint = (point: string) => { if (point === 'files-ready') { const config = JSON.parse(readFileSync(terminal.configFile, 'utf8')); config.warning = 'owned external config change'; external = JSON.stringify(config); writeFileSync(terminal.configFile, external); } };
  await assert.rejects(() => terminal.install('bash', {})); assert.equal(readFileSync(terminal.configFile, 'utf8'), external); assert.deepEqual(readFileSync(rc), before); assert.ok(preserved(home, inode).length); assert.equal((await terminal.refreshStatus()).recoveryRequired, true); assert.equal((await terminal.recoveryInspect()).transactions.length, 1);
});

test('restore-original recovery preserves the selected original metadata', async t => {
  const home = temporary(t), rc = join(home, '.zshrc'); writeFileSync(rc, '# ORIGINAL_METADATA\n', { mode: 0o640 }); await compile('/usr/bin/xattr', ['-w', 'com.swapdesk.owned-test', 'original', rc]);
  const native = new TerminalFileNative(binary), parent = directoryIdentity(realpathSync(home)), original = (await native.inspect(parent, rc))!, fd = fs.openSync(rc, 'r+'); t.after(() => fs.closeSync(fd));
  const terminal = integration(home); await terminal.install('zsh', {}); fs.chmodSync(rc, 0o600); await compile('/usr/bin/xattr', ['-w', 'com.swapdesk.owned-test', 'current', rc]); fs.writeSync(fd, Buffer.from('# OLD_APPEND\n'), 0, 13, fs.fstatSync(fd).size); fs.fsyncSync(fd);
  const inspected = await terminal.recoveryInspect(); await terminal.recoveryResolve(inspected.transactions[0].id, inspected.revision, 'restore-original'); const restored = (await native.inspect(parent, rc))!;
  assert.equal(restored.mode, original.mode); assert.equal(restored.metadata, original.metadata); assert.equal(readFileSync(rc, 'utf8'), '# ORIGINAL_METADATA\n# OLD_APPEND\n');
});

test('retained timestamp-only changes have the same recovery decision in status, inspect and sync', async t => {
  const home = temporary(t), rc = join(home, '.zshrc'); writeFileSync(rc, '# ORIGINAL\n'); const inode = statSync(rc).ino, terminal = integration(home); await terminal.install('zsh', {});
  const retained = preserved(home, inode)[0]; fs.utimesSync(retained, new Date(), new Date()); assert.equal((await terminal.refreshStatus()).installed, false);
  const inspected = await terminal.recoveryInspect(); assert.equal(inspected.transactions.length, 1); assert.equal(inspected.transactions[0].recoverable, true);
  await assert.rejects(() => terminal.sync({})); const conflict = await terminal.recoveryInspect(); assert.equal(conflict.transactions[0].phase, 'conflict'); await terminal.recoveryResolve(conflict.transactions[0].id, conflict.revision, 'keep-current'); assert.equal((await terminal.refreshStatus()).installed, true);
});

for (const point of ['immutable-intent-before-write', 'immutable-intent-after-write', 'immutable-prepared-before-write', 'immutable-prepared-after-write']) test(`immutable preparation crash at ${point} keeps a readable previous generation`, async t => {
  const home = temporary(t), rc = join(home, '.zshrc'); writeFileSync(rc, '# IMMUTABLE_ORIGINAL\n'); const inode = statSync(rc).ino;
  const result = await invoke(home, point); assert.equal(result.signal, 'SIGKILL', JSON.stringify(result)); await integration(home).sync({}); assert.equal(readFileSync(rc, 'utf8'), '# IMMUTABLE_ORIGINAL\n'); assert.equal(statSync(rc).ino, inode);
});

for (const point of ['intent-published', 'prepared-published']) test(`immutable native publication crash at ${point} preserves original bytes`, async t => {
  const home = temporary(t), rc = join(home, '.zshrc'); writeFileSync(rc, '# IMMUTABLE_NATIVE\n'); const inode = statSync(rc).ino;
  const result = await invoke(home, 'native-immutable', 'zsh', { SWAPDESK_TERMINAL_TEST_FAULT: point }); assert.equal(result.signal, 'SIGKILL', JSON.stringify(result)); await integration(home).sync({}); assert.equal(readFileSync(rc, 'utf8'), '# IMMUTABLE_NATIVE\n'); assert.equal(statSync(rc).ino, inode);
});

test('prepared first-install conflict resolves while staged incoming files have no original', async t => {
  const home = temporary(t); const result = await invoke(home, 'prepared'); assert.equal(result.signal, 'SIGKILL', JSON.stringify(result));
  const terminal = integration(home), records = join(home, '.swapdesk/terminal-recovery/transactions'), id = readdirSync(records).find(name => name.endsWith('.intent.json'))!.slice(0, 36), prepared = JSON.parse(readFileSync(join(records, id, 'prepared.json'), 'utf8'));
  const external = JSON.parse(Buffer.from(prepared.candidateConfig.bytes, 'base64').toString('utf8')); external.warning = 'owned external config'; writeFileSync(terminal.configFile, JSON.stringify(external)); await assert.rejects(() => terminal.sync({}));
  const inspected = await terminal.recoveryInspect(); assert.ok(inspected.transactions[0].files.some(file => file.original === null && file.retainedState !== null)); await terminal.recoveryResolve(id, inspected.revision, 'restore-original'); assert.equal((await terminal.refreshStatus()).registered, false); assert.equal(existsSync(join(home, '.zshrc')), false);
});

test('keep-current refuses a current append after inspection instead of applying stale selected bytes', async t => {
  const home = temporary(t), rc = join(home, '.zshrc'); writeFileSync(rc, '# ORIGINAL\n'); const fd = fs.openSync(rc, 'r+'); t.after(() => fs.closeSync(fd)); const terminal = integration(home); await terminal.install('zsh', {}); fs.writeSync(fd, Buffer.from('# OLD_EDIT\n'), 0, 11, fs.fstatSync(fd).size); fs.fsyncSync(fd);
  const inspection = await terminal.recoveryInspect(); let edited = false;
  (terminal as any).operations.checkpoint = (point: string) => { if (point === 'before-recovery-transaction') { edited = true; appendFileSync(rc, '# AFTER_SELECTION\n'); } };
  await assert.rejects(() => terminal.recoveryResolve(inspection.transactions[0].id, inspection.revision, 'keep-current'), /다시 검사/);
  assert.equal(edited, true); assert.ok(readFileSync(rc, 'utf8').endsWith('# AFTER_SELECTION\n'));
});

test('keep-current refuses a config change after selection instead of promoting it to the baseline', async t => {
  const home = temporary(t), rc = join(home, '.zshrc'); writeFileSync(rc, '# ORIGINAL\n'); const inode = statSync(rc).ino, terminal = integration(home); await terminal.install('zsh', {}); appendFileSync(preserved(home, inode)[0], '# OLD_EDIT\n');
  const inspection = await terminal.recoveryInspect(), before = readFileSync(rc); let changed: string | undefined;
  (terminal as any).operations.checkpoint = (point: string) => { if (point === 'before-recovery-transaction') { const config = JSON.parse(readFileSync(terminal.configFile, 'utf8')); config.warning = 'owned selection-time config change'; changed = JSON.stringify(config); writeFileSync(terminal.configFile, changed); } };
  await assert.rejects(() => terminal.recoveryResolve(inspection.transactions[0].id, inspection.revision, 'keep-current'), /다시 검사/); assert.equal(readFileSync(terminal.configFile, 'utf8'), changed); assert.deepEqual(readFileSync(rc), before);
});

test('recovery refuses a selected symlink parent moved and retargeted to the same current inode', async t => {
  const home = temporary(t), parent = join(home, 'original-parent'), moved = join(home, 'moved-parent'), alias = join(home, '.zshrc'); mkdirSync(parent); const rc = join(parent, 'owned-rc'); writeFileSync(rc, '# ORIGINAL\n'); fs.symlinkSync(rc, alias); const inode = statSync(rc).ino, terminal = integration(home); await terminal.install('zsh', {}); appendFileSync(preserved(home, inode)[0], '# OLD_EDIT\n');
  const inspection = await terminal.recoveryInspect(), before = readFileSync(alias), config = readFileSync(terminal.configFile);
  (terminal as any).operations.checkpoint = (point: string) => { if (point === 'before-recovery-transaction') { fs.renameSync(parent, moved); fs.unlinkSync(alias); fs.symlinkSync(join(moved, 'owned-rc'), alias); } };
  await assert.rejects(() => terminal.recoveryResolve(inspection.transactions[0].id, inspection.revision, 'keep-current')); assert.deepEqual(readFileSync(alias), before); assert.deepEqual(readFileSync(terminal.configFile), config); assert.equal(readdirSync(join(home, '.swapdesk/terminal-recovery/transactions')).filter(name => name.endsWith('.intent.json')).length, 1);
});

test('status refuses a registered FIFO and oversized rc without blocking the caller', async t => {
  const home = temporary(t), rc = join(home, '.zshrc'), terminal = integration(home); await terminal.install('zsh', {}); fs.renameSync(rc, `${rc}-saved`); await compile('/usr/bin/mkfifo', [rc]);
  // Measure the complete reply, including startup. A recursive watcher may take
  // longer to close after the result is available. invoke still requires exit.
  for (const kind of ['FIFO', 'oversized']) {
    if (kind === 'oversized') { fs.unlinkSync(rc); writeFileSync(rc, Buffer.alloc(2 * 1024 * 1024 + 1)); }
    const result = await invoke(home, 'status-only', 'zsh', {}, 'status');
    assert.equal(result.code, 0, JSON.stringify(result));
    const status = JSON.parse(result.stdout).status;
    assert.equal(status.installed, false);
    assert.ok(status.error);
    assert.ok(result.responseMs < 5000, `${kind} status response took ${result.responseMs}ms`);
  }
});

test('config changes after the last transaction check are refused by the publication owner', async t => {
  const home = temporary(t), terminal = integration(home); await terminal.install('zsh', {}); let changed: string | undefined;
  (terminal as any).operations.checkpoint = (point: string) => { if (point === 'before-config-publication') { const config = JSON.parse(readFileSync(terminal.configFile, 'utf8')); config.warning = 'owned last-moment external edit'; changed = JSON.stringify(config); writeFileSync(terminal.configFile, changed); } };
  await assert.rejects(() => terminal.install('bash', {})); assert.equal(readFileSync(terminal.configFile, 'utf8'), changed); assert.equal((await terminal.refreshStatus()).recoveryRequired, true); const inspected = await terminal.recoveryInspect(); assert.equal(inspected.transactions.length, 1); assert.ok(inspected.transactions[0].files.some(file => file.original === null && file.current !== null));
});

test('an error after verified config publication keeps the published generation recoverable', async t => {
  const home = temporary(t), terminal = integration(home), rc = join(home, '.zshrc'); writeFileSync(rc, '# ORIGINAL\n'); const inode = statSync(rc).ino;
  (terminal as any).operations.checkpoint = (point: string) => { if (point === 'after-config-publication') throw new Error('owned post-publication failure'); };
  await assert.rejects(() => terminal.install('zsh', {}), /post-publication/); assert.equal((await terminal.refreshStatus()).installed, true); assert.equal((await terminal.recoveryInspect()).transactions.length, 0); assert.ok(preserved(home, inode).length); await integration(home).sync({}); assert.equal((await integration(home).refreshStatus()).installed, true);
});

test('native response overflow waits for the owned process close before rejecting', async t => {
  const home = temporary(t), childFile = join(home, 'owned-native.mjs'); writeFileSync(childFile, "process.stdout.write(Buffer.alloc(150000, 120)); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);\n");
  let closed = false, owned: ReturnType<typeof spawn> | undefined;
  const native = new TerminalFileNative(process.execPath, child => { owned = child; child.once('close', () => { closed = true; }); });
  await assert.rejects(() => native.run([childFile]), /응답/); assert.equal(closed, true); assert.ok(owned?.signalCode); await native.close();
});

for (const previous of ['absent', 'installed']) test(`restart reverses a published config with failed directory durability when readback is ${previous}`, async t => {
  const home = temporary(t), rc = join(home, '.zshrc'); writeFileSync(rc, '# DURABLE_ORIGINAL\n'); const inode = statSync(rc).ino, terminal = integration(home); if (previous === 'installed') await terminal.install('zsh', {});
  const old = existsSync(terminal.configFile) ? readFileSync(terminal.configFile) : null;
  (terminal as any).writer = new StateFileWriter(terminal.configFile, { async fsync(fd) { if (fs.fstatSync(fd).isDirectory()) throw new Error('owned config directory fsync failure'); await promisify(fs.fsync)(fd); } });
  await assert.rejects(() => terminal.install(previous === 'installed' ? 'bash' : 'zsh', {}), /디렉터리/); assert.equal((await terminal.refreshStatus()).installed, true);
  if (old) writeFileSync(terminal.configFile, old); else fs.unlinkSync(terminal.configFile);
  assert.equal((await terminal.refreshStatus()).recoveryRequired, true); assert.equal((await terminal.recoveryInspect()).transactions.length, 1); const restarted = integration(home); await restarted.sync({}); assert.equal((await restarted.refreshStatus()).installed, previous === 'installed'); assert.equal(existsSync(join(home, '.bashrc')), false); assert.ok(preserved(home, inode).length); if (previous === 'absent') { assert.equal(statSync(rc).ino, inode); assert.equal(readFileSync(rc, 'utf8'), '# DURABLE_ORIGINAL\n'); }
});

test('a later committed transaction supersedes historical config publication warnings', async t => {
  const home = temporary(t), terminal = integration(home); (terminal as any).operations.checkpoint = (point: string) => { if (point === 'after-config-publication') throw new Error('owned post-publication failure'); }; await assert.rejects(() => terminal.install('zsh', {})); (terminal as any).operations.checkpoint = undefined; await terminal.install('bash', {}); const config = JSON.parse(readFileSync(terminal.configFile, 'utf8')); config.warning = 'owned later config update'; writeFileSync(terminal.configFile, JSON.stringify(config)); await integration(home).sync({}); assert.equal((await terminal.refreshStatus()).installed, true); assert.equal((await terminal.recoveryInspect()).transactions.length, 0);
});

function interceptJournalSync(t: TestContext, phase: string, directory: boolean, onSync: (path: string) => Promise<void>) {
  const write = StateFileWriter.prototype.writeAsync;
  let intercepted = false;
  t.mock.method(StateFileWriter.prototype, 'writeAsync', async function(this: StateFileWriter, ...args: Parameters<typeof write>) {
    if (intercepted || !this.file.endsWith('/journal.json') || JSON.parse(String(args[0])).phase !== phase) return write.apply(this, args);
    const io = this['io'], sync = io.fsync;
    io.fsync = async fd => {
      if (!intercepted && fs.fstatSync(fd).isDirectory() === directory) {
        intercepted = true;
        await onSync(this.file);
      }
      await sync(fd);
    };
    try { await write.apply(this, args); } finally { io.fsync = sync; }
  });
  return () => assert.equal(intercepted, true);
}

for (const directory of [false, true]) test(`journal wait preserves an external edit through rollback at directory=${directory}`, async t => {
  const home = temporary(t), terminal = integration(home);
  let journal = '';
  const checked = interceptJournalSync(t, 'applying', directory, async path => {
    journal = path;
    writeFileSync(path, 'external');
  });
  await assert.rejects(terminal.install('zsh', {}));
  checked();
  assert.equal(readFileSync(journal, 'utf8'), 'external');
  assert.equal(existsSync(terminal.configFile), false);
  await terminal.shutdown();
});

for (const phase of ['applying', 'committed']) test(`journal wait failure at ${phase} retains a consistent generation on restart`, async t => {
  const home = temporary(t), rc = join(home, '.zshrc'), terminal = integration(home);
  writeFileSync(rc, '# original\n');
  const checked = interceptJournalSync(t, phase, true, async () => { throw Object.assign(new Error('owned sync failure'), { code: 'ENOSPC' }); });
  await assert.rejects(terminal.install('zsh', {}));
  checked();
  await terminal.shutdown();
  const restart = integration(home);
  await restart.sync({});
  const installed = phase === 'committed';
  assert.equal(existsSync(restart.configFile), installed);
  assert.equal(readFileSync(rc, 'utf8').includes('# >>> SwapDesk'), installed);
  if (!installed) assert.equal(readFileSync(rc, 'utf8'), '# original\n');
  await restart.install('zsh', {});
  assert.equal(readFileSync(rc, 'utf8').split('# >>> SwapDesk').length, 2);
  await restart.shutdown();
});

test('journal wait holds the replacement through directory sync and drains only the active edit at shutdown', async t => {
  const home = temporary(t), terminal = integration(home);
  let release!: () => void, enter!: (path: string) => void;
  const entered = new Promise<string>(resolve => { enter = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  interceptJournalSync(t, 'config-attempted', true, async path => { enter(path); await gate; });
  const active = terminal.install('zsh', {});
  const path = await Promise.race([entered, active.then(() => assert.fail('expected journal wait'))]);
  const queued = assert.rejects(terminal.install('bash', {}), /앱 종료/);
  const drain = assert.rejects(active, /앱 종료/);
  let done = false;
  const closing = terminal.shutdown().then(() => { done = true; });
  try {
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(done, false);
    assert.equal(existsSync(terminal.configFile), false);
    const bytes = readFileSync(path);
    assert.throws(() => new StateFileWriter(path).write(bytes, bytes), error =>
      error instanceof StatePublicationError && error.publication === 'not-published' && error.cause instanceof StateFileBusyError);
    assert.deepEqual(readFileSync(path), bytes);
  } finally { release(); }
  await Promise.all([drain, queued, closing]);
  assert.equal(existsSync(join(home, '.bashrc')), false);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).phase, 'committed');
  assert.equal((await terminal.refreshStatus()).installed, true);
});

test('journal wait rechecks a changed shell file before publishing settings', async t => {
  const home = temporary(t), terminal = integration(home), rc = join(home, '.zshrc');
  writeFileSync(rc, '# original\n');
  const checked = interceptJournalSync(t, 'config-attempted', true, async () => {
    appendFileSync(rc, '# external while syncing\n');
  });
  await assert.rejects(terminal.install('zsh', {}));
  checked();
  assert.equal(existsSync(terminal.configFile), false);
  assert.match(readFileSync(rc, 'utf8'), /# external while syncing/);
  await terminal.shutdown();
});

function interceptConfigSync(t: TestContext, terminal: TerminalIntegration, directory: boolean, pause: () => Promise<void>) {
  const io = terminal['writer']['io'], sync = io.fsync;
  let hit = false;
  t.mock.method(io, 'fsync', async (fd: number) => {
    if (!hit && fs.fstatSync(fd).isDirectory() === directory) {
      hit = true;
      await pause();
    }
    await sync(fd);
  });
  return () => assert.equal(hit, true);
}

for (const uninstall of [false, true]) {
  const action = uninstall ? 'uninstall' : 'install';
  for (const target of ['profile', 'settings', 'published settings', 'disk full']) test(`config wait during ${action} preserves ${target}`, async t => {
    const home = temporary(t), terminal = integration(home), rc = join(home, '.zshrc'), file = terminal.configFile;
    writeFileSync(rc, '# original\n');
    if (uninstall) await terminal.install('zsh', {});
    const previous = existsSync(file) ? readFileSync(file) : null;
    const before = readFileSync(rc);
    const checked = interceptConfigSync(t, terminal, target === 'published settings', async () => {
      if (target === 'disk full') throw Object.assign(new Error('owned sync failure'), { code: 'ENOSPC' });
      if (target === 'profile') appendFileSync(rc, '# external\n');
      else writeFileSync(file, 'external');
    });
    await assert.rejects(uninstall ? terminal.uninstall() : terminal.install('zsh', {}));
    checked();
    if (target.endsWith('settings')) assert.equal(readFileSync(file, 'utf8'), 'external');
    else assert.deepEqual(existsSync(file) ? readFileSync(file) : null, previous);
    if (target === 'profile') assert.match(readFileSync(rc, 'utf8'), /# external/);
    if (target === 'disk full') {
      assert.deepEqual(readFileSync(rc), before);
      await terminal.shutdown();
      const restart = integration(home);
      await restart.sync({});
      assert.equal((await restart.refreshStatus()).installed, uninstall);
      await restart.shutdown();
    } else await terminal.shutdown();
  });

  test(`config wait during ${action} holds the lock and drains before shutdown`, async t => {
    const home = temporary(t), terminal = integration(home);
    if (uninstall) await terminal.install('zsh', {});
    let enter!: () => void, release!: () => void;
    const waiting = new Promise<void>(resolve => { enter = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
    interceptConfigSync(t, terminal, true, async () => { enter(); await gate; });
    const active = uninstall ? terminal.uninstall() : terminal.install('zsh', {});
    await Promise.race([waiting, active.then(() => assert.fail('expected config sync'))]);
    const queued = assert.rejects(terminal.install('bash', {}), /앱 종료/);
    const drain = uninstall ? active : assert.rejects(active, /앱 종료/);
    let done = false;
    const closing = terminal.shutdown().then(() => { done = true; });
    try {
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(done, false);
      const bytes = readFileSync(terminal.configFile);
      assert.throws(() => new StateFileWriter(terminal.configFile).write(bytes, bytes), error =>
        error instanceof StatePublicationError && error.publication === 'not-published' && error.cause instanceof StateFileBusyError);
    } finally { release(); }
    await Promise.all([queued, drain, closing]);
    assert.equal(existsSync(join(home, '.bashrc')), false);
    const restart = integration(home);
    await restart.sync({});
    assert.equal((await restart.refreshStatus()).installed, !uninstall);
    await restart.shutdown();
  });
}

test('config wait rechecks an unchanged launcher after directory sync', async t => {
  const home = temporary(t), terminal = integration(home);
  await terminal.install('zsh', {});
  const launcher = join(terminal.bin, 'claude');
  const checked = interceptConfigSync(t, terminal, true, async () => { appendFileSync(launcher, '# external\n'); });
  await assert.rejects(terminal.install('bash', {}));
  checked();
  assert.match(readFileSync(launcher, 'utf8'), /# external/);
  await terminal.shutdown();
});

for (const [operation, directory, replacement] of [
  ['install', false, 'external settings'],
  ['uninstall', true, '{}'],
] as const) test(`unreadable external config during ${operation} disables recovery across restart and retries`, async t => {
  const home = temporary(t), terminal = integration(home), rc = join(home, '.zshrc');
  writeFileSync(rc, '# original\n');
  if (operation === 'uninstall') await terminal.install('zsh', {});
  const checked = interceptConfigSync(t, terminal, directory, async () => { writeFileSync(terminal.configFile, replacement); });
  const invoke = (owner: TerminalIntegration) => operation === 'install' ? owner.install('zsh', {}) : owner.uninstall();
  await assert.rejects(invoke(terminal));
  checked();
  const current = readFileSync(rc);
  await terminal.shutdown();
  const restarted = integration(home);
  const pending = [restarted.sync({}), invoke(restarted), invoke(restarted)];
  assert.deepEqual((await Promise.allSettled(pending)).map(result => result.status), ['rejected', 'rejected', 'rejected']);
  assert.equal((await restarted.refreshStatus()).recoveryRequired, true);
  const inspection = await restarted.recoveryInspect();
  assert.equal(inspection.transactions.length, 1);
  const [transaction] = inspection.transactions;
  assert.equal(transaction.recoverable, false);
  assert.deepEqual(transaction.choices, []);
  assert.match(transaction.error ?? '', /설정을 읽을 수 없습니다/);
  for (const choice of ['keep-current', 'restore-original'] as const) {
    await assert.rejects(restarted.recoveryResolve(transaction.id, inspection.revision, choice), /다시 검사/);
  }
  assert.equal(readFileSync(terminal.configFile, 'utf8'), replacement);
  assert.deepEqual(readFileSync(rc), current);
  await restarted.shutdown();
});

test('external config repair needs a fresh inspection and only one queued recovery can publish', async t => {
  const home = temporary(t), terminal = integration(home), rc = join(home, '.zshrc');
  writeFileSync(rc, '# original\n');
  let saved!: Buffer;
  const checked = interceptConfigSync(t, terminal, true, async () => {
    saved = readFileSync(terminal.configFile);
    writeFileSync(terminal.configFile, 'external settings');
  });
  await assert.rejects(terminal.install('zsh', {}));
  checked();
  const before = await terminal.recoveryInspect(), [{ id }] = before.transactions;
  assert.deepEqual(before.transactions[0].choices, []);
  const config = JSON.parse(saved.toString('utf8'));
  writeFileSync(terminal.configFile, JSON.stringify({ ...config, warning: 'external edit' }));
  await assert.rejects(terminal.recoveryResolve(id, before.revision, 'keep-current'), /다시 검사/);
  const after = await terminal.recoveryInspect();
  assert.ok(after.transactions[0].choices.includes('keep-current'));
  const resolve = () => terminal.recoveryResolve(id, after.revision, 'keep-current');
  const results = await Promise.allSettled([resolve(), resolve()]);
  assert.deepEqual(results.map(result => result.status), ['fulfilled', 'rejected']);
  assert.equal(JSON.parse(readFileSync(terminal.configFile, 'utf8')).warning, 'external edit');
  assert.equal((await terminal.recoveryInspect()).transactions.length, 0);
  await terminal.shutdown();
  const restart = integration(home);
  await restart.sync({});
  assert.equal((await restart.refreshStatus()).installed, true);
  assert.equal(readFileSync(rc, 'utf8').split('# >>> SwapDesk').length, 2);
  await restart.shutdown();
});

test('interrupted uninstall offers only the applicable choice and preserves the edited profile', async t => {
  const home = temporary(t), terminal = integration(home), rc = join(home, '.zshrc');
  writeFileSync(rc, '# original\n');
  await terminal.install('zsh', {});
  const checked = interceptConfigSync(t, terminal, false, async () => { appendFileSync(rc, '# external\n'); });
  await assert.rejects(terminal.uninstall());
  checked();
  const edited = readFileSync(rc), inode = statSync(rc).ino;
  await terminal.shutdown();
  const restart = integration(home);
  await assert.rejects(restart.sync({}));
  const inspection = await restart.recoveryInspect(), [txn] = inspection.transactions;
  assert.deepEqual(txn.choices, ['restore-original']);
  await assert.rejects(restart.recoveryResolve(txn.id, inspection.revision, 'keep-current'));
  assert.deepEqual(readFileSync(rc), edited);
  await restart.recoveryResolve(txn.id, inspection.revision, 'restore-original');
  assert.ok(preserved(home, inode).some(path => readFileSync(path).equals(edited)));
  assert.equal((await restart.recoveryInspect()).transactions.length, 0);
  await restart.shutdown();
});

test('damaged UTF-8 inside valid config JSON cannot be rewritten by recovery', async t => {
  const home = temporary(t), terminal = integration(home);
  await terminal.install('zsh', {});
  const bytes = Buffer.from(JSON.stringify({ ...JSON.parse(readFileSync(terminal.configFile, 'utf8')), warning: 'BROKEN' }));
  bytes[bytes.indexOf('BROKEN')] = 0xff;
  const checked = interceptConfigSync(t, terminal, false, async () => { writeFileSync(terminal.configFile, bytes); });
  await assert.rejects(terminal.install('bash', {}));
  checked();
  await terminal.shutdown();
  const restart = integration(home);
  await assert.rejects(restart.sync({}));
  const inspection = await restart.recoveryInspect(), [txn] = inspection.transactions;
  assert.deepEqual(txn.choices, []);
  await assert.rejects(restart.recoveryResolve(txn.id, inspection.revision, 'keep-current'));
  assert.deepEqual(readFileSync(terminal.configFile), bytes);
  await restart.shutdown();
});
