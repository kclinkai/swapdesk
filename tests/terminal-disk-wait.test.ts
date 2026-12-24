import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs, { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { join, resolve } from 'node:path';
import { temporary } from './helpers';

// Count every disk wait that stops the app, including the ones the modules keep a reference to.
let stopped = 0;
const syncNow = fs.fsyncSync;
fs.fsyncSync = fd => { stopped++; syncNow(fd); };
syncBuiltinESMExports();
const { TerminalIntegration } = await import('../electron/terminal-integration');
const { TerminalRouting, nativeCliExecutor, nativeLauncher, terminalRoutingFile } = await import('../electron/terminal-routing');
const { StateFileWriter } = await import('../electron/state-file');
const { terminalFilesBinary } = await import('../electron/integration-files');

const entry = resolve('dist-electron/launcher.cjs');
const holds: (() => void)[] = [];
function fixture(t: TestContext) {
  const running: InstanceType<typeof TerminalIntegration>[] = [], home = temporary(t, async () => { for (const release of holds.splice(0)) release(); for (const each of running) await each.shutdown(); });
  return { home, owned: () => { running.push(new TerminalIntegration(home, join(home, '.swapdesk'), process.execPath, entry)); return running.at(-1)!; } };
}
const mode = (home: string, provider: 'claude' | 'codex') => readFileSync(terminalRoutingFile(join(home, '.swapdesk'), provider), 'utf8').split('\n').filter(line => line && !line.startsWith('/')).join(' ');
function interrupt(home: string, operation: 'install' | 'uninstall', point: string) {
  const child = spawnSync(process.execPath, ['--import', 'tsx', resolve('tests/fixtures/terminal-transaction-child.ts'), home, terminalFilesBinary(), point, 'zsh', operation], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
}
// Holds the first matching save, before its file or (directory) its new name is confirmed.
function hold(t: TestContext, file: string, contents: string, directory: boolean) {
  let release!: () => void, enter!: () => void, held = false;
  const waiting = new Promise<void>(done => { enter = done; }), gate = new Promise<void>(done => { release = done; });
  holds.push(release);
  const write = StateFileWriter.prototype.writeAsync;
  t.mock.method(StateFileWriter.prototype, 'writeAsync', function(this: InstanceType<typeof StateFileWriter>, ...args: Parameters<typeof write>) {
    if (!held && this.file === file && String(args[0]).includes(contents)) {
      held = true;
      const io = this['io'], sync = io.fsync;
      io.fsync = async fd => { if (fs.fstatSync(fd).isDirectory() === directory) { enter(); await gate; } await sync(fd); };
    }
    return write.apply(this, args);
  });
  return { release, reached: (running: Promise<unknown>) => Promise.race([waiting, running.then(() => assert.fail('The save was not reached.'))]) };
}

test('turning terminal integration on, refreshing, turning off and recovering never stop the app for the disk', async t => {
  const { home, owned } = fixture(t), rc = join(home, '.zshrc'), terminal = owned();
  writeFileSync(rc, '# original\n');
  const free = async (label: string, run: () => Promise<unknown>) => { stopped = 0; await run(); assert.equal(stopped, 0, label); };
  await free('install', () => terminal.install('zsh', {}));
  await free('another shell', () => terminal.install('bash', {}));
  await free('refresh', () => terminal.sync({ codex: '/owned/changed' }));
  await free('uninstall', () => terminal.uninstall());
  await terminal.install('zsh', {}); await terminal.shutdown();
  interrupt(home, 'uninstall', 'files-ready');
  const restarted = owned();
  await free('automatic recovery', () => restarted.sync({}));
  assert.equal((await restarted.refreshStatus()).installed, true); await restarted.shutdown();
  interrupt(home, 'uninstall', 'files-ready'); appendFileSync(rc, '# edited\n');
  const conflicted = owned();
  await free('refused recovery', () => assert.rejects(conflicted.sync({})));
  const { revision, transactions: [transaction] } = await conflicted.recoveryInspect();
  await free('chosen recovery', () => conflicted.recoveryResolve(transaction.id, revision, 'restore-original'));
  assert.equal(readFileSync(rc, 'utf8'), '# original\n');
  assert.equal((await conflicted.refreshStatus()).recoveryRequired, undefined);
});

for (const directory of [false, true]) {
  const phase = directory ? 'after its rename' : 'before its rename';
  test(`choosing the default CLI while installation saves a route wins ${phase}`, async t => {
    const { home, owned } = fixture(t), terminal = owned();
    const { release, reached } = hold(t, terminalRoutingFile(terminal.directory, 'claude'), 'managed\n', directory);
    const installing = terminal.install('zsh', {}), refused = assert.rejects(installing, /연동을 켜지 못했습니다/);
    await reached(installing);
    const chosen = terminal.nativeRouting(); release();
    await Promise.all([chosen, refused]);
    assert.deepEqual([mode(home, 'claude'), mode(home, 'codex')], ['native', 'native']);
    assert.equal(terminal.status().routing, 'native');
  });

  test(`choosing the default CLI for one service leaves the other managed ${phase}`, async t => {
    const { owned } = fixture(t), terminal = owned();
    const { release, reached } = hold(t, terminalRoutingFile(terminal.directory, 'claude'), 'managed\n', directory);
    const installing = terminal.install('zsh', {}); await reached(installing);
    const chosen = terminal.nativeRouting(['claude']); release();
    await Promise.all([chosen, installing]);
    assert.deepEqual(terminal.status().routingByProvider, { claude: 'native', codex: 'managed' });
  });

  test(`quitting while installation saves a route leaves no managed route behind ${phase}`, async t => {
    const { home, owned } = fixture(t), terminal = owned();
    const { release, reached } = hold(t, terminalRoutingFile(terminal.directory, 'claude'), 'managed\n', directory);
    const installing = terminal.install('zsh', {}), refused = assert.rejects(installing, /종료/);
    await reached(installing);
    // The app withdraws the routes through its own object before it closes the integration.
    const quitting = (async () => { const app = new TerminalRouting(terminal.directory); await app.settled(); app.suspend(); })();
    const closing = terminal.shutdown(); release();
    await Promise.all([quitting, closing, refused]);
    for (const provider of ['claude', 'codex'] as const) assert.equal(mode(home, provider), 'native managed-on-restart');
    const restarted = owned();
    await restarted.sync({});
    assert.equal((await restarted.refreshStatus()).installed, true); assert.equal(restarted.status().routing, 'managed');
  });

  test(`quitting before installation writes the shell lines writes none ${phase}`, async t => {
    const { home, owned } = fixture(t), terminal = owned();
    const { release, reached } = hold(t, terminalRoutingFile(terminal.directory, 'claude'), 'managed-on-restart', directory);
    const installing = terminal.install('zsh', {}), refused = assert.rejects(installing, /종료/);
    await reached(installing);
    const closing = terminal.shutdown(); release();
    await Promise.all([closing, refused]);
    assert.equal(existsSync(join(home, '.zshrc')), false);
    const restarted = owned();
    await restarted.sync({});
    assert.equal((await restarted.refreshStatus()).installed, false); assert.equal(restarted.status().routing, 'native');
    await restarted.install('zsh', {}); assert.equal(restarted.status().routing, 'managed');
  });

  test(`an unexpected exit while installation saves a route leaves no managed route behind ${phase}`, async t => {
    const { home, owned } = fixture(t), terminal = owned();
    const { release, reached } = hold(t, terminalRoutingFile(terminal.directory, 'claude'), 'managed\n', directory);
    const installing = terminal.install('zsh', {}), refused = assert.rejects(installing, /종료/);
    await reached(installing);
    // This exit cannot wait. The saved route refuses it, or is not visible yet. Closing the integration withdraws it.
    const app = new TerminalRouting(terminal.directory);
    if (directory) assert.throws(() => app.suspend()); else app.suspend();
    const closing = terminal.shutdown(); release();
    await Promise.all([closing, refused]);
    for (const provider of ['claude', 'codex'] as const) assert.equal(mode(home, provider), 'native managed-on-restart');
  });

  test(`quitting while a restart restores routes keeps them for the next start ${phase}`, async t => {
    const { home, owned } = fixture(t), installed = owned();
    await installed.install('zsh', {}); await installed.shutdown();
    const restarted = owned(), { release, reached } = hold(t, terminalRoutingFile(restarted.directory, 'claude'), 'managed\n', directory);
    const starting = restarted.sync({}); await reached(starting);
    const closing = restarted.shutdown(); release();
    await Promise.all([starting.catch(() => {}), closing]);
    for (const provider of ['claude', 'codex'] as const) assert.equal(mode(home, provider), 'native managed-on-restart');
    const again = owned();
    await again.sync({}); assert.equal(again.status().routing, 'managed');
  });

  test(`quitting while the app records its terminal ownership does not restore routes ${phase}`, async t => {
    const { home, owned } = fixture(t), installed = owned(), owner = join(installed.directory, 'terminal-owner');
    await installed.install('zsh', {}); await installed.shutdown(); writeFileSync(owner, '1\nprevious app\n');
    const restarted = owned(), { release, reached } = hold(t, owner, String(process.pid), directory);
    const starting = restarted.sync({}), refused = assert.rejects(starting, /종료/); await reached(starting);
    const closing = restarted.shutdown(); release();
    await Promise.all([refused, closing]);
    for (const provider of ['claude', 'codex'] as const) assert.equal(mode(home, provider), 'native managed-on-restart');
  });

  test(`installing again while uninstall saves its routes still turns the services on ${phase}`, async t => {
    const { owned } = fixture(t), terminal = owned();
    await terminal.install('zsh', {});
    const { release, reached } = hold(t, terminalRoutingFile(terminal.directory, 'claude'), 'native', directory);
    const removing = terminal.uninstall(); await reached(removing);
    const installing = terminal.install('zsh', {}); release();
    await Promise.all([removing, installing]);
    assert.equal((await terminal.refreshStatus()).installed, true); assert.equal(terminal.status().routing, 'managed');
  });

  test(`selecting an account while a restart restores its route is not refused ${phase}`, async t => {
    const { owned } = fixture(t), installed = owned();
    await installed.install('zsh', {}); await installed.shutdown();
    const terminal = owned();
    const { release, reached } = hold(t, terminalRoutingFile(terminal.directory, 'claude'), 'managed\n', directory);
    const starting = terminal.sync({}); await reached(starting);
    let selected = false;
    const selecting = terminal.select('claude', () => { selected = true; }); release();
    await Promise.all([starting, selecting]);
    assert.equal(selected, true); assert.equal(terminal.status().routing, 'managed');
  });

  test(`separation holds new launches and withdraws a route that is being saved ${phase}`, async t => {
    const { home, owned } = fixture(t), terminal = owned();
    const { release, reached } = hold(t, terminalRoutingFile(terminal.directory, 'claude'), 'managed\n', directory);
    const installing = terminal.install('zsh', {}), refused = assert.rejects(installing, /연동을 켜지 못했습니다/);
    await reached(installing);
    const resume = terminal.holdManagedLaunches(), native = terminal.nativeRouting();
    assert.throws(() => new TerminalRouting(terminal.directory).admit('claude'), /분리가 진행 중/);
    const detached = terminal.refreshNative({}, []); release();
    await Promise.all([native, refused, detached]); resume();
    assert.deepEqual([mode(home, 'claude'), mode(home, 'codex')], ['native', 'native']);
  });
}

test('a standalone disable during a route save keeps the default CLI and refuses the installation', async t => {
  const { home, owned } = fixture(t), terminal = owned();
  const { release, reached } = hold(t, terminalRoutingFile(terminal.directory, 'claude'), 'managed', false);
  const installing = terminal.install('zsh', {}), refused = assert.rejects(installing, /claude:/);
  await reached(installing);
  const disabled = spawnSync(join(terminal.bin, 'swapdesk-native'), ['--disable', 'claude'], { encoding: 'utf8' });
  assert.equal(disabled.status, 0, disabled.stderr);
  release(); await refused;
  assert.equal(mode(home, 'claude'), 'native');
});

test('status keeps checking while an older native command is being replaced', async t => {
  const { owned } = fixture(t), installed = owned();
  await installed.install('zsh', {}); await installed.shutdown();
  const terminal = owned();
  await terminal.sync({}); assert.ok(terminal.status().nativeCommands);
  const helper = join(terminal.bin, 'swapdesk-native'), older = nativeLauncher(terminal.directory);
  writeFileSync(helper, older);
  const write = StateFileWriter.prototype.writeAsync, seen: ReturnType<typeof terminal.status>[] = [];
  t.mock.method(StateFileWriter.prototype, 'writeAsync', async function(this: InstanceType<typeof StateFileWriter>, ...args: Parameters<typeof write>) {
    await write.apply(this, args);
    if (this.file === helper) seen.push(terminal.status());
  });
  await terminal.sync({});
  assert.equal(seen.length, 1); assert.equal(seen[0].checking, true); assert.equal(seen[0].error, undefined);
  assert.deepEqual(readFileSync(helper), readFileSync(nativeCliExecutor())); assert.equal(statSync(helper).mode & 0o777, 0o700);
  assert.ok(terminal.status().nativeCommands); assert.equal((await terminal.refreshStatus()).installed, true);
});

for (const directory of [false, true]) test(`quitting waits for a recovery record that is being saved at directory=${directory}`, async t => {
  const { home, owned } = fixture(t), rc = join(home, '.zshrc'); writeFileSync(rc, '# original\n'); mkdirSync(join(home, '.swapdesk'), { mode: 0o700 });
  interrupt(home, 'install', 'files-ready');
  assert.match(readFileSync(rc, 'utf8'), /SwapDesk/);
  const write = StateFileWriter.prototype.writeAsync;
  let enter!: () => void, release!: () => void, done = false;
  const waiting = new Promise<void>(accept => { enter = accept; }), gate = new Promise<void>(accept => { release = accept; });
  t.mock.method(StateFileWriter.prototype, 'writeAsync', function(this: InstanceType<typeof StateFileWriter>, ...args: Parameters<typeof write>) {
    if (this.file.endsWith('/journal.json') && String(args[0]).includes('"rolling-back"')) {
      const io = this['io'], sync = io.fsync;
      io.fsync = async fd => { if (fs.fstatSync(fd).isDirectory() === directory) { enter(); await gate; } await sync(fd); };
    }
    return write.apply(this, args);
  });
  const terminal = owned(), recovering = terminal.sync({});
  await Promise.race([waiting, recovering.then(() => assert.fail('The recovery record was not saved.'))]);
  const closing = terminal.shutdown().then(() => { done = true; });
  await new Promise(accept => setTimeout(accept, 20)); assert.equal(done, false);
  assert.match(readFileSync(rc, 'utf8'), /SwapDesk/);
  release(); await Promise.all([recovering.catch(() => {}), closing]);
  assert.equal(readFileSync(rc, 'utf8'), '# original\n'); assert.equal(existsSync(terminal.configFile), false);
  assert.equal((await terminal.refreshStatus()).recoveryRequired, undefined);
});
