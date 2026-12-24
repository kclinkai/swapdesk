import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, realpathSync, readdirSync, copyFileSync, chmodSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { finished } from 'node:stream/promises';
import childProcess, { spawnSync, spawn } from 'node:child_process';
import { TerminalIntegration, shellQuote } from '../electron/terminal-integration';
import { TerminalRouting, terminalRoutingFile, terminalRoutingSelection, nativeCliExecutor, nativeLauncher, noteOriginalAccount } from '../electron/terminal-routing';
import { exclusiveStagingLock } from '../electron/staging-files';
import { temporary, account } from './helpers';
import { TerminalFileNative, terminalFilesBinary } from '../electron/integration-files';
import { buildSync } from 'esbuild';
import { Store } from '../electron/store';
import { StateFileWriter } from '../electron/state-file';
import { randomUUID } from 'node:crypto';
import { syncBuiltinESMExports, createRequire } from 'node:module';
import { createPackage } from '@electron/asar';
import * as pty from 'node-pty';

function fixture(home: string, provider = 'claude') {
  const bin = join(home, 'original CLI'); mkdirSync(bin, { recursive: true });
  const binary = join(bin, provider);
  writeFileSync(binary, `#!${process.execPath}\nconsole.log(JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),pid:process.pid,home:process.env.HOME,claude:process.env.CLAUDE_CONFIG_DIR,codex:process.env.CODEX_HOME,key:process.env.ANTHROPIC_API_KEY,custom:process.env.CUSTOM_NATIVE_VALUE}));process.exitCode=Number(process.env.NATIVE_EXIT||0);\n`, { mode: 0o700 });
  return binary;
}
const integrationFor = (home: string, runtime = process.execPath, entry = resolve('dist-electron/launcher.cjs')) => new TerminalIntegration(home, join(home, '.swapdesk'), runtime, entry, { native: new TerminalFileNative(terminalFilesBinary()) });

test('native escape survives missing app and broken main state with exact argv, environment, cwd, PID and exit', async t => {
  const home = join(temporary(t), "home with 'quotes"); mkdirSync(home);
  const integration = integrationFor(home), binary = fixture(home); t.after(() => integration.terminateOwned());
  integration.prepareNative({ claude: binary });
  writeFileSync(join(integration.directory, 'state.json'), '{broken'); writeFileSync(integration.configFile, '{broken');
  const args = ['--resume', 'native-session', 'spaces and \"quotes\"', '$(touch should-not-exist)', '', '--', '*', '--swapdesk-literal-data'];
  const env = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: '/user/custom/claude', CODEX_HOME: '/user/custom/codex', ANTHROPIC_API_KEY: 'owned-custom', CUSTOM_NATIVE_VALUE: 'preserved', NATIVE_EXIT: '17' };
  const result = spawnSync(join(integration.bin, 'swapdesk-native'), ['claude', ...args], { env, cwd: home, encoding: 'utf8' });
  assert.equal(result.status, 17, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { args, cwd: realpathSync(home), pid: result.pid, home, claude: env.CLAUDE_CONFIG_DIR, codex: env.CODEX_HOME, key: env.ANTHROPIC_API_KEY, custom: env.CUSTOM_NATIVE_VALUE });
  assert.equal(readFileSync(join(integration.directory, 'state.json'), 'utf8'), '{broken');
});

test('independent native escape rejects damaged executable text and preserves valid scripts after the app is deleted', t => {
  const home = temporary(t), app = join(home, 'owned-app'); mkdirSync(app);
  const source = join(app, 'cli-exec'); copyFileSync(nativeCliExecutor(), source);
  const routing = new TerminalRouting(join(home, '.swapdesk'), source), binary = fixture(home), marker = join(home, 'must-not-run');
  writeFileSync(binary, `printf WRONG > '${marker}'\n`, { mode: 0o700 }); routing.prepare({ claude: binary }, 'native');
  rmSync(app, { recursive: true });
  let result = spawnSync(routing.command, ['claude'], { encoding: 'utf8' });
  assert.equal(result.status, 126, result.stderr); assert.match(result.stderr, /Invalid executable format/); assert.equal(fs.existsSync(marker), false);
  writeFileSync(binary, `#!${process.execPath}\nconsole.log(JSON.stringify({args:process.argv.slice(2),pid:process.pid,custom:process.env.OWNED_NATIVE_ENV}));\n`, { mode: 0o700 });
  const args = ['spaces and quotes\"\' ', '$(must-stay-literal)', '', '--', '*'];
  result = spawnSync(routing.command, ['claude', ...args], { env: { ...process.env, OWNED_NATIVE_ENV: 'preserved' }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr); assert.deepEqual(JSON.parse(result.stdout), { args, pid: result.pid, custom: 'preserved' });
});

test('standalone native execution survives a missing or edited obsolete executor copy', t => {
  const home = temporary(t), routing = new TerminalRouting(join(home, '.swapdesk')), binary = fixture(home), executor = join(home, '.swapdesk/bin/swapdesk-exec');
  routing.prepare({ claude: binary }, 'native');
  const invoke = () => spawnSync(routing.command, ['claude', '--version'], { encoding: 'utf8' });
  assert.equal(fs.existsSync(executor), false); assert.equal(invoke().status, 0);
  const external = join(home, 'user-owned-file'); writeFileSync(external, 'preserved external'); symlinkSync(external, executor);
  assert.equal(invoke().status, 0); routing.prepare(); assert.equal(readFileSync(external, 'utf8'), 'preserved external');
});

test('native escape upgrades the exact legacy helper while preserving independently edited launchers', t => {
  const home = temporary(t), directory = join(home, '.swapdesk'), routing = new TerminalRouting(directory), binary = fixture(home), marker = join(home, 'must-not-run');
  mkdirSync(join(directory, 'bin'), { recursive: true }); writeFileSync(routing.command, nativeLauncher(directory), { mode: 0o700 });
  writeFileSync(binary, `printf WRONG > '${marker}'\n`, { mode: 0o700 });
  routing.prepare({ claude: binary }, 'native');
  const result = spawnSync(routing.command, ['claude'], { encoding: 'utf8' }); assert.equal(result.status, 126); assert.equal(fs.existsSync(marker), false);
  const edited = readFileSync(routing.command, 'utf8') + '# user addition\n'; writeFileSync(routing.command, edited);
  assert.throws(() => routing.prepare(), /실행 파일이 변경/); assert.equal(readFileSync(routing.command, 'utf8'), edited);
});

test('a new version of the native helper can run from the moment it takes its name', async t => {
  // The writer looks at the file right after it moves it into place.
  const seen = new Set<number>(), writer = StateFileWriter.prototype as unknown as { entry(path: string): fs.Stats | undefined }, entry = writer.entry;
  t.mock.method(writer, 'entry', function(this: StateFileWriter, path: string) {
    const current = entry.call(this as never, path);
    if (current && path.endsWith('/bin/swapdesk-native')) seen.add(current.mode & 0o7777);
    return current;
  });
  const helper = (previous: boolean) => {
    const directory = temporary(t), routing = new TerminalRouting(directory); mkdirSync(join(directory, 'bin'));
    if (previous) writeFileSync(routing.command, nativeLauncher(directory), { mode: 0o700 });
    return routing;
  };
  for (const [previous, prepare] of [
    [true, (routing: TerminalRouting) => routing.prepare()],
    [true, (routing: TerminalRouting) => routing.prepareAsync()],
    [false, (routing: TerminalRouting) => routing.prepareFirstHelper(() => {}, new AbortController().signal)],
  ] as const) {
    const routing = helper(previous); seen.clear();
    await prepare(routing);
    assert.deepEqual([...seen], [0o700]);
    assert.deepEqual(readFileSync(routing.command), readFileSync(nativeCliExecutor()));
    chmodSync(routing.command, 0o600); routing.prepare();
    assert.equal(statSync(routing.command).mode & 0o7777, 0o700);
  }
});

test('managed wrappers choose native before damaged state and preserve explicit native resume after app removal', async t => {
  const home = temporary(t), app = join(home, 'app-entry.cjs'); writeFileSync(app, 'throw new Error("managed app must not load")');
  const integration = integrationFor(home, process.execPath, app), binary = fixture(home, 'codex'); t.after(() => integration.terminateOwned());
  await integration.install('zsh', { codex: binary });
  rmSync(app); writeFileSync(join(integration.directory, 'state.json'), '{broken');
  const run = (args: string[]) => spawnSync(join(integration.bin, 'codex'), args, { cwd: home, env: { ...process.env, PATH: integration.bin }, encoding: 'utf8' });
  const fallback = run(['--version']); assert.equal(fallback.status, 0); assert.match(fallback.stderr, /launcher is unavailable.*default codex CLI account/);
  // Without the note of the app, the selected account can be another one.
  assert.equal(run(['resume', 'selected-account-session']).status, 2);
  noteOriginalAccount(integration.directory, 'codex', true); assert.equal(run(['resume', 'own-session']).status, 0);
  assert.equal(run(['--swapdesk-account', 'private-id']).status, 2);
  await integration.nativeRouting();
  const native = run(['resume', 'native-session']); assert.equal(native.status, 0, native.stderr); assert.equal(native.stderr, ''); assert.deepEqual(JSON.parse(native.stdout).args, ['resume', 'native-session']);
  writeFileSync(integration.configFile, '{broken');
  assert.equal(run(['--help']).status, 0);
});

test('direct launcher honors native routing before parsing corrupt terminal or application state', async t => {
  const home = temporary(t), integration = integrationFor(home), binary = fixture(home); t.after(() => integration.terminateOwned());
  integration.prepareNative({ claude: binary }); await integration.nativeRouting();
  writeFileSync(integration.configFile, '{broken'); writeFileSync(join(integration.directory, 'state.json'), '{broken');
  const launcher = join(home, 'launcher.cjs');
  buildSync({ entryPoints: [resolve('electron/launcher.ts')], outfile: launcher, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
  const result = spawnSync(process.execPath, [launcher, integration.configFile, 'claude', '--resume', 'native-session'], { cwd: home, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr); assert.deepEqual(JSON.parse(result.stdout).args, ['--resume', 'native-session']);
  const pinned = spawnSync(process.execPath, [launcher, integration.configFile, 'claude', '--swapdesk-account', 'pinned-id'], { cwd: home, encoding: 'utf8' });
  assert.equal(pinned.status, 2, pinned.stderr); assert.match(pinned.stderr, /account-specific options/);
});

test('uninstall disables routing before refusing modified shell configuration and keeps the independent escape', async t => {
  const home = temporary(t), integration = integrationFor(home), binary = fixture(home); t.after(() => integration.terminateOwned());
  await integration.install('zsh', { claude: binary });
  const rc = join(home, '.zshrc'), changed = readFileSync(rc, 'utf8').replace('# >>> SwapDesk terminal integration >>>', '# >>> SwapDesk terminal integration >>>\n# user edit'); writeFileSync(rc, changed);
  await assert.rejects(integration.uninstall());
  assert.equal(terminalRoutingSelection(integration.directory, 'claude'), 'native'); assert.equal(readFileSync(rc, 'utf8'), changed);
  const result = spawnSync('/bin/sh', ['-c', `${integration.nativeCommand('claude')} --resume owned-native-session`], { cwd: home, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

function firstHelperReady(t: Parameters<typeof temporary>[0], integration: TerminalIntegration) {
  const routing = integration['routing'], prepare = routing.prepareFirstHelper.bind(routing);
  return new Promise<void>((resolve, reject) => {
    t.mock.method(routing, 'prepareFirstHelper', (...args: Parameters<typeof prepare>) => {
      const task = prepare(...args);
      task.then(() => resolve(), reject);
      return task;
    });
  });
}

function holdInitialSync(t: Parameters<typeof temporary>[0], path: string) {
  let resume!: () => void, enter!: () => void;
  const waiting = new Promise<void>(done => { enter = done; }), held = new Promise<void>(done => { resume = done; });
  t.after(() => resume());
  const write = StateFileWriter.prototype.writeAfterFileSync;
  t.mock.method(StateFileWriter.prototype, 'writeAfterFileSync', function(this: StateFileWriter, ...args: Parameters<typeof write>) {
    if (this.file === path) {
      const io = this['io'], sync = io.fsync;
      t.mock.method(io, 'fsync', async (fd: number) => { enter(); await held; await sync(fd); });
    }
    return write.apply(this, args);
  });
  return { resume, waiting };
}

for (const action of ['shutdown', 'receipt replacement', 'new command']) test(`first terminal sync handles ${action} while the command is private`, async t => {
  const home = temporary(t), integration = integrationFor(home), binary = fixture(home, 'codex');
  t.after(() => integration.terminateOwned());
  const receipt = join(integration.directory, 'terminal-executor.json'), helper = join(integration.bin, 'swapdesk-native');
  const { resume, waiting } = holdInitialSync(t, helper), pending = integration.sync({ codex: binary });
  await Promise.race([waiting, pending]);
  const previous = readFileSync(receipt), identity = statSync(receipt);
  const temporaryHelpers = () => readdirSync(integration.bin).filter(name => /^swapdesk-native\..+\.tmp$/.test(name));
  assert.equal(temporaryHelpers().length, 1);
  assert.equal(fs.existsSync(helper), false);
  if (action === 'shutdown') {
    const closing = integration.shutdown();
    assert.deepEqual(temporaryHelpers(), []);
    resume(); await Promise.all([assert.rejects(pending, /종료/), closing]);
    assert.equal(fs.existsSync(helper), false);
    const retry = integrationFor(home); t.after(() => retry.terminateOwned());
    await retry.sync({ codex: binary });
    assert.equal(statSync(receipt).ino, identity.ino);
    assert.equal(retry.status().nativeCommands?.codex, retry.nativeCommand('codex'));
  } else {
    if (action === 'receipt replacement') {
      writeFileSync(receipt + '.next', previous, { mode: 0o600 }); fs.renameSync(receipt + '.next', receipt);
    } else writeFileSync(helper, 'preserved');
    const retained = statSync(receipt).ino;
    resume(); await assert.rejects(pending, /변경|changed/);
    assert.equal(statSync(receipt).ino, retained);
    if (action === 'new command') assert.equal(readFileSync(helper, 'utf8'), 'preserved');
    else assert.equal(fs.existsSync(helper), false);
    assert.equal(fs.existsSync(terminalRoutingFile(integration.directory, 'codex')), false);
  }
  assert.deepEqual(readFileSync(receipt), previous);
  assert.deepEqual(temporaryHelpers(), []);
});

for (const action of ['queued refresh', 'shutdown', 'native choice', 'new receipt', 'new helper', 'bin replacement']) test(`first terminal sync handles ${action} while the receipt is private`, async t => {
  const home = temporary(t), integration = integrationFor(home), binary = fixture(home, 'codex');
  t.after(() => integration.terminateOwned());
  const receipt = join(integration.directory, 'terminal-executor.json'), helper = join(integration.bin, 'swapdesk-native');
  const route = terminalRoutingFile(integration.directory, 'codex'), { resume, waiting } = holdInitialSync(t, receipt);
  const pending = integration.sync({ codex: binary });
  await Promise.race([waiting, pending]);
  const temporaryReceipts = () => readdirSync(integration.directory).filter(name => /^terminal-executor\.json\..+\.tmp$/.test(name));
  assert.equal(temporaryReceipts().length, 1);
  assert.equal(fs.existsSync(receipt) || fs.existsSync(helper), false);
  if (action === 'queued refresh') {
    const next = fixture(home, 'next'), store = new Store(integration.directory);
    store.state.settings.codexPath = next; store.save();
    const newer = integration.sync({ codex: next }); resume();
    await Promise.all([pending, newer]);
    assert.equal(new Store(integration.directory).state.settings.codexPath, next);
    assert.equal(readFileSync(route, 'utf8'), `automatic\n${next}\n`);
    assert.equal(statSync(helper).mode & 0o7777, 0o700);
  } else if (action === 'shutdown') {
    const closing = integration.shutdown();
    assert.deepEqual(temporaryReceipts(), []);
    resume(); await Promise.all([assert.rejects(pending, /종료/), closing]);
    assert.equal(fs.existsSync(receipt) || fs.existsSync(helper) || fs.existsSync(route), false);
  } else if (action === 'native choice') {
    await integration.nativeRouting(['codex']);
    const chosen = readFileSync(route);
    resume(); await assert.rejects(pending, /변경/);
    assert.deepEqual(readFileSync(route), chosen);
    assert.equal(integration.status().nativeCommands?.codex, integration.nativeCommand('codex'));
    await integration.sync({ codex: binary });
    assert.equal(readFileSync(route, 'utf8').split('\n')[0], 'native');
    assert.equal(integration.status().nativeCommands?.codex, integration.nativeCommand('codex'));
  } else {
    if (action === 'bin replacement') { fs.renameSync(integration.bin, integration.bin + '.old'); mkdirSync(integration.bin); }
    else writeFileSync(action === 'new receipt' ? receipt : helper, 'preserved');
    resume(); await assert.rejects(pending, /변경|changed/);
    for (const [target, file] of [['new receipt', receipt], ['new helper', helper]]) {
      if (action === target) assert.equal(readFileSync(file, 'utf8'), 'preserved');
      else assert.equal(fs.existsSync(file), false);
    }
    assert.equal(fs.existsSync(route), false);
  }
  assert.deepEqual(temporaryReceipts(), []);
});

for (const interruption of ['shutdown', 'native choice', 'new configuration', 'helper replacement']) test(`first terminal sync respects ${interruption} after provisioning the helper`, async t => {
  const home = temporary(t), integration = integrationFor(home), binary = fixture(home, 'codex');
  t.after(() => integration.terminateOwned());
  const helper = join(integration.bin, 'swapdesk-native'), route = terminalRoutingFile(integration.directory, 'codex');
  const ready = firstHelperReady(t, integration), pending = integration.sync({ codex: binary });
  await Promise.race([ready, pending]);
  assert.ok(statSync(helper).isFile());
  assert.equal(fs.existsSync(route), false);
  if (interruption === 'shutdown') {
    const watch = t.mock.method(fs, 'watch');
    syncBuiltinESMExports();
    try { await Promise.all([assert.rejects(pending, /종료/), integration.shutdown()]); }
    finally { watch.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(watch.mock.callCount(), 0);
    assert.equal((await integration.refreshStatus()).checking, undefined);
    assert.equal(fs.existsSync(route), false);
  } else if (interruption === 'native choice') {
    await integration.nativeRouting(['codex']);
    const chosen = readFileSync(route);
    await assert.rejects(pending, /변경/);
    assert.deepEqual(readFileSync(route), chosen);
  } else if (interruption === 'new configuration') {
    writeFileSync(integration.configFile, 'changed');
    await assert.rejects(pending, /변경/);
    assert.equal(readFileSync(integration.configFile, 'utf8'), 'changed');
    assert.equal(fs.existsSync(route), false);
  } else {
    writeFileSync(helper + '.new', 'replacement'); fs.renameSync(helper + '.new', helper);
    await assert.rejects(pending, /실행 파일/);
    assert.equal(readFileSync(helper, 'utf8'), 'replacement');
    assert.equal(fs.existsSync(route), false);
  }
});

for (const interruption of ['shutdown', 'native choice', 'changed first route', 'helper replacement']) test(`first terminal sync checks ${interruption} between provider routes`, async t => {
  const home = temporary(t), integration = integrationFor(home), binary = fixture(home, 'codex');
  t.after(() => integration.terminateOwned());
  const first = terminalRoutingFile(integration.directory, 'claude'), second = terminalRoutingFile(integration.directory, 'codex');
  const ready = firstHelperReady(t, integration), pending = integration.sync({ codex: binary });
  await Promise.race([ready, pending]);
  for (let turn = 0; turn < 5 && !fs.existsSync(first); turn++) await new Promise<void>(done => setImmediate(done));
  assert.ok(fs.existsSync(first));
  assert.equal(fs.existsSync(second), false);
  if (interruption === 'shutdown') {
    await Promise.all([assert.rejects(pending, /종료/), integration.shutdown()]);
  } else if (interruption === 'native choice') {
    await integration.nativeRouting(['codex']);
    const chosen = readFileSync(second);
    await assert.rejects(pending, /변경/);
    assert.deepEqual(readFileSync(second), chosen);
    return;
  } else {
    const file = interruption === 'changed first route' ? first : join(integration.bin, 'swapdesk-native');
    writeFileSync(file + '.new', 'replacement'); fs.renameSync(file + '.new', file);
    await assert.rejects(pending, /변경|실행 파일/);
    assert.equal(readFileSync(file, 'utf8'), 'replacement');
  }
  assert.equal(fs.existsSync(second), false);
});

test('first terminal sync attempts both routes after a provider failure and accepts a later refresh', async t => {
  const home = temporary(t), integration = integrationFor(home), binary = fixture(home, 'codex');
  t.after(() => integration.terminateOwned());
  await assert.rejects(integration.sync({ claude: 'invalid', codex: binary }), /claude:/);
  const second = terminalRoutingFile(integration.directory, 'codex');
  assert.equal(readFileSync(second, 'utf8'), `automatic\n${binary}\n`);
  const inode = statSync(second).ino;
  await integration.sync({ claude: fixture(home), codex: binary });
  assert.equal(statSync(second).ino, inode);
});

test('ordinary shutdown restores managed routing on restart while explicit native selections persist', async t => {
  const home = temporary(t), integration = integrationFor(home), binary = fixture(home);
  await integration.install('zsh', { claude: binary }); assert.equal(integration.status().routing, 'managed');
  await integration.shutdown(); assert.equal(terminalRoutingSelection(integration.directory, 'claude'), 'native');
  const restarted = integrationFor(home); t.after(() => restarted.terminateOwned());
  await restarted.sync({ claude: binary }); assert.equal(restarted.status().routing, 'managed');
  await restarted.nativeRouting(); await restarted.sync({ claude: binary }); assert.equal(restarted.status().routing, 'native');
  await restarted.shutdown();
  const disabled = integrationFor(home); t.after(() => disabled.terminateOwned());
  await disabled.sync({ claude: binary }); assert.equal(disabled.status().routing, 'native');
});

for (const [setup, services] of [['the first setup', ['claude', 'codex']], ['a setup after removing it', ['claude', 'codex']], ['a setup with one account', ['claude']]] as const)
  test(`quitting after ${setup} wrote the shell lines finishes the routing on restart`, async t => {
    const home = temporary(t), binary = fixture(home);
    if (setup.includes('removing')) { const earlier = integrationFor(home); await earlier.install('zsh', { claude: binary }); await earlier.uninstall(); await earlier.shutdown(); }
    let written!: () => void; const reached = new Promise<void>(resolve => written = resolve);
    const integration = new TerminalIntegration(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'),
      { native: new TerminalFileNative(terminalFilesBinary()), checkpoint: async point => { if (point === 'committed') { written(); await new Promise(resolve => setImmediate(resolve)); } } });
    const interrupted = assert.rejects(integration.install('zsh', { claude: binary }, undefined, services), /종료/);
    await reached; await Promise.all([interrupted, integration.shutdown()]);
    assert.match(readFileSync(join(home, '.zshrc'), 'utf8'), /SwapDesk/);
    assert.equal(terminalRoutingSelection(integration.directory, 'claude'), 'native');
    const restarted = integrationFor(home); t.after(() => restarted.terminateOwned());
    await restarted.sync({ claude: binary });
    assert.deepEqual(restarted.status().routingByProvider, { claude: 'managed', codex: services.length === 2 ? 'managed' : 'native' });
    assert.equal(new TerminalRouting(integration.directory).unassigned('codex'), services.length === 1);
  });

test('standalone disable during shutdown preserves native intent for only that provider after restart', async t => {
  const home = temporary(t), integration = integrationFor(home), binary = fixture(home);
  await integration.install('zsh', { claude: binary }, ['claude']);
  await integration.shutdown();
  const disabled = spawnSync(join(integration.bin, 'swapdesk-native'), ['--disable', 'claude'], { encoding: 'utf8' });
  assert.equal(disabled.status, 0, disabled.stderr);
  const restarted = integrationFor(home); t.after(() => restarted.terminateOwned());
  await restarted.sync({ claude: binary }, ['claude']);
  assert.equal(terminalRoutingSelection(integration.directory, 'claude'), 'native');
  assert.equal(terminalRoutingSelection(integration.directory, 'codex'), 'managed');
  const native = spawnSync(join(integration.bin, 'claude'), ['--version'], { env: { ...process.env, PATH: '/unavailable' }, encoding: 'utf8' });
  assert.equal(native.status, 0, native.stderr); assert.deepEqual(JSON.parse(native.stdout).args, ['--version']);
});

test('suspending a single managed service leaves an unconfigured service untouched', async t => {
  const directory = temporary(t), routing = new TerminalRouting(directory);
  routing.suspend();
  assert.deepEqual(readdirSync(directory), []);
  routing.setMode('managed', ['codex']);
  routing.suspend();
  assert.deepEqual(routing.suspendedProviders(), ['codex']);
  await routing.restore(['codex', 'claude']);
  assert.equal(terminalRoutingSelection(directory, 'codex'), 'managed');
  assert.equal(fs.existsSync(terminalRoutingFile(directory, 'claude')), false);
});

test('restart keeps suspended routing native until damaged launchers have been repaired', async t => {
  const home = temporary(t), integration = integrationFor(home), binary = fixture(home);
  await integration.install('zsh', { claude: binary });
  const launcher = join(integration.bin, 'claude'), original = readFileSync(launcher);
  await integration.shutdown(); writeFileSync(launcher, Buffer.concat([original, Buffer.from('# user edit\n')]));
  const restarted = integrationFor(home); t.after(() => restarted.terminateOwned());
  await assert.rejects(restarted.sync({ claude: binary }));
  assert.equal(restarted.status().routing, 'native');
  writeFileSync(launcher, original); await restarted.sync({ claude: binary });
  assert.equal(restarted.status().routing, 'managed');
});

test('explicit native choice during startup sync wins over suspended managed restoration', async t => {
  const home = temporary(t), integration = integrationFor(home), binary = fixture(home);
  await integration.install('zsh', { claude: binary }); await integration.shutdown();
  let entered!: () => void, release!: () => void;
  const blocked = new Promise<void>(resolve => entered = resolve), released = new Promise<void>(resolve => release = resolve);
  const restarted = new TerminalIntegration(home, integration.directory, process.execPath, integration.entry, { checkpoint: async () => { entered(); await released; } });
  t.after(() => restarted.terminateOwned());
  const changed = fixture(home, 'updated-claude'), sync = restarted.sync({ claude: changed });
  await blocked; await restarted.nativeRouting(); release(); await sync;
  assert.equal(restarted.status().routing, 'native');
  const again = integrationFor(home); t.after(() => again.terminateOwned());
  await again.sync({ claude: changed }); assert.equal(again.status().routing, 'native');
});

for (const provider of ['claude', 'codex'] as const) test(`native automatic ${provider} follows the terminal PATH and retains an offline fallback while explicit paths stay pinned`, async t => {
  const home = temporary(t), integration = integrationFor(home), old = fixture(home, provider);
  t.after(() => integration.terminateOwned());
  const currentBin = join(home, '.nvm/versions/node/v24.22.1/bin'), current = join(currentBin, provider);
  mkdirSync(currentBin, { recursive: true });
  writeFileSync(current, `#!${process.execPath}\nconsole.log('updated CLI');\n`, { mode: 0o700 });
  integration.prepareNative({ [provider]: old }, [provider]); await integration.nativeRouting();
  const run = (path: string) => spawnSync(join(integration.bin, 'swapdesk-native'), [provider, '--version'], { cwd: home, env: { ...process.env, PATH: path }, encoding: 'utf8' });
  const receipt = JSON.parse(readFileSync(join(integration.directory, 'terminal-executor.json'), 'utf8'));
  const legacyExecutor = join(integration.bin, 'swapdesk-exec'); copyFileSync(nativeCliExecutor(), legacyExecutor); chmodSync(legacyExecutor, 0o700);
  writeFileSync(join(integration.bin, 'swapdesk-native'), nativeLauncher(integration.directory, receipt.digest, 1));
  assert.equal(JSON.parse(run(`${currentBin}:/usr/bin:/bin`).stdout).args[0], '--version');
  integration.prepareNative({ [provider]: old }, [provider]);
  let result = run(`${integration.bin}:${currentBin}:/usr/bin:/bin`);
  assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout.trim(), 'updated CLI');
  const disabled = spawnSync(join(integration.bin, 'swapdesk-native'), ['--disable', provider], { env: { PATH: '/unavailable' }, encoding: 'utf8' });
  assert.equal(disabled.status, 0, disabled.stderr);
  assert.equal(readFileSync(terminalRoutingFile(integration.directory, provider), 'utf8'), `native\n${old}\nautomatic\n`);
  assert.equal(run(`${currentBin}:/usr/bin:/bin`).stdout.trim(), 'updated CLI');
  result = run('/unavailable'); assert.equal(result.status, 0, result.stderr); assert.equal(JSON.parse(result.stdout).args[0], '--version');
  integration.prepareNative({ [provider]: old }, []);
  result = run(`${currentBin}:/usr/bin:/bin`); assert.equal(result.status, 0, result.stderr); assert.equal(JSON.parse(result.stdout).args[0], '--version');
});

test('standalone per-provider changes immediately read back mixed routing while the app remains open', async t => {
  const home = temporary(t), integration = integrationFor(home); t.after(() => integration.terminateOwned());
  await integration.install('zsh', {}); assert.equal(integration.status().routing, 'managed');
  assert.equal(spawnSync(join(integration.bin, 'swapdesk-native'), ['--disable', 'claude']).status, 0);
  assert.equal(integration.status().routing, 'mixed'); assert.equal(integration.status().routing, 'mixed');
  assert.deepEqual(integration.status().routingByProvider, { claude: 'native', codex: 'managed' });
  assert.equal(terminalRoutingSelection(integration.directory, 'claude'), 'native'); assert.equal(terminalRoutingSelection(integration.directory, 'codex'), 'managed');
  assert.equal(spawnSync(join(integration.bin, 'swapdesk-native'), ['--disable', 'codex']).status, 0);
  assert.equal(integration.status().routing, 'native');
});

test('one hundred warm routing status reads use metadata without byte reads or helper execution', async t => {
  const home = temporary(t), integration = integrationFor(home); t.after(() => integration.terminateOwned());
  await integration.install('zsh', {}); await integration.refreshStatus();
  let reads = 0, children = 0;
  const read = fs.readSync, spawn = childProcess.spawnSync;
  const readMock = t.mock.method(fs, 'readSync', (...args: Parameters<typeof fs.readSync>) => { reads++; return (read as (...values: any[]) => number)(...args); });
  const spawnMock = t.mock.method(childProcess, 'spawnSync', (...args: Parameters<typeof childProcess.spawnSync>) => { children++; return (spawn as (...values: any[]) => any)(...args); });
  syncBuiltinESMExports();
  try { for (let index = 0; index < 100; index++) assert.equal(integration.status().routing, 'managed'); }
  finally { readMock.mock.restore(); spawnMock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(reads, 0); assert.equal(children, 0);
});

test('packaged wrapper checks its exact outer app.asar while preserving the virtual launcher argv', async t => {
  const home = temporary(t), resources = join(home, 'SwapDesk.app/Contents/Resources'); mkdirSync(resources, { recursive: true });
  const archive = join(resources, 'app.asar'), virtual = join(archive, 'dist-electron/launcher.cjs'), runtime = join(home, 'owned-electron'); writeFileSync(archive, 'owned archive sentinel');
  writeFileSync(runtime, `#!${process.execPath}\nconsole.log(JSON.stringify(process.argv.slice(-4)));\n`, { mode: 0o700 });
  const integration = integrationFor(home, runtime, virtual); t.after(() => integration.terminateOwned());
  integration.prepareNative(); assert.equal(integration.status().routing, 'native');
  await integration.install('zsh', {});
  const result = spawnSync(join(integration.bin, 'claude'), ['--version'], { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr); assert.deepEqual(JSON.parse(result.stdout), [virtual, integration.configFile, 'claude', '--version']);
  rmSync(archive); assert.equal(integration.status().routing, 'native');
  const unavailable = spawnSync(join(integration.bin, 'claude'), ['--swapdesk-account', 'must-stay-private'], { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
  assert.equal(unavailable.status, 2); assert.match(unavailable.stderr, /account-specific options/);
});

test('actual Electron ASAR view preserves physical regular-file availability and terminal installation', async t => {
  const root = temporary(t), source = join(root, 'archive-source'), archive = join(root, 'app.asar'), home = join(root, 'home');
  mkdirSync(join(source, 'dist-electron'), { recursive: true }); mkdirSync(home);
  writeFileSync(join(source, 'dist-electron/launcher.cjs'), 'console.log(JSON.stringify(process.argv.slice(1)));\n');
  await finished(await createPackage(source, archive));
  const bundle = join(root, 'terminal-owner.cjs');
  buildSync({ stdin: { contents: "export { TerminalIntegration } from './electron/terminal-integration'; export { TerminalFileNative } from './electron/integration-files';", resolveDir: process.cwd() }, outfile: bundle, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
  const probe = join(root, 'probe.cjs');
  writeFileSync(probe, `const fs=require('node:fs');const original=process.getBuiltinModule('original-fs');const {TerminalIntegration,TerminalFileNative}=require(${JSON.stringify(bundle)});\nconst archive=${JSON.stringify(archive)},home=${JSON.stringify(home)};const integration=new TerminalIntegration(home,require('node:path').join(home,'.swapdesk'),process.execPath,archive+'/dist-electron/launcher.cjs',{native:new TerminalFileNative(${JSON.stringify(terminalFilesBinary())})});\n(async()=>{try{integration.prepareNative();const before=integration.status().routing;await integration.install('zsh',{});const status=await integration.refreshStatus();console.log(JSON.stringify({patchedDirectory:fs.statSync(archive).isDirectory(),physicalFile:original.statSync(archive).isFile(),before,routing:integration.status().routing,installed:status.installed}));}finally{await integration.shutdown();}})().catch(error=>{console.error(error.stack);process.exitCode=1;});\n`);
  const binary = createRequire(import.meta.url)('electron') as string;
  const result = spawnSync(binary, [probe], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', SWAPDESK_TEST_ROOT: home }, encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, JSON.stringify({ error: result.error?.message, signal: result.signal, stderr: result.stderr }));
  assert.deepEqual(JSON.parse(result.stdout), { patchedDirectory: true, physicalFile: true, before: 'native', routing: 'managed', installed: true });
  const args = [join(archive, 'dist-electron/launcher.cjs'), 'config', 'claude', '--version', ''];
  const started = spawnSync(nativeCliExecutor(), ['--swapdesk-node', binary, ...args], { env: { NODE_OPTIONS: '--openssl-legacy-provider' }, encoding: 'utf8', timeout: 15000 });
  assert.equal(started.status, 0, started.stderr); assert.deepEqual(JSON.parse(started.stdout), args);
});

test('standalone disable persists native routing without Electron, state, recovery or PATH tools', t => {
  const home = temporary(t), directory = join(home, '.swapdesk'); mkdirSync(directory);
  const routing = new TerminalRouting(directory), claude = fixture(home), codex = fixture(home, 'codex');
  routing.prepare({ claude, codex }, 'managed'); writeFileSync(join(directory, 'terminal.json'), '{broken');
  writeFileSync(join(directory, 'state.json'), '{broken'); mkdirSync(join(directory, 'terminal-recovery')); writeFileSync(join(directory, 'terminal-recovery/broken'), 'unreadable recovery');
  const disable = (...args: string[]) => spawnSync(routing.command, ['--disable', ...args], { env: { PATH: '/unavailable' }, encoding: 'utf8' });
  assert.equal(disable('claude').status, 0); assert.equal(terminalRoutingSelection(directory, 'claude'), 'native'); assert.equal(terminalRoutingSelection(directory, 'codex'), 'managed');
  assert.equal(disable().status, 0); assert.equal(terminalRoutingSelection(directory, 'codex'), 'native');
  const result = spawnSync(routing.command, ['codex', 'resume', 'native-session'], { env: { PATH: '/unavailable' }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr); assert.deepEqual(JSON.parse(result.stdout).args, ['resume', 'native-session']);
  assert.equal(readFileSync(join(directory, 'terminal.json'), 'utf8'), '{broken');
});

test('standalone disable names the step that failed and leaves the record unchanged', t => {
  const directory = join(temporary(t), '.swapdesk'), routing = new TerminalRouting(directory), route = terminalRoutingFile(directory, 'codex');
  routing.prepare({}, 'managed');
  const disable = () => spawnSync(routing.command, ['--disable', 'codex'], { encoding: 'utf8' });
  const refused = (reason: RegExp) => {
    const before = statSync(route), result = disable();
    assert.equal(result.status, 1); assert.match(result.stderr, reason); assert.equal(result.stdout, ''); assert.equal(statSync(route).ino, before.ino);
  };
  chmodSync(directory, 0o500);
  try { refused(/codex: could not create a new routing record: Permission denied/); } finally { chmodSync(directory, 0o700); }
  chmodSync(route, 0); refused(/codex: could not read the routing record: Permission denied/); chmodSync(route, 0o600);
  const locked = fs.openSync(route, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | exclusiveStagingLock);
  try { refused(/codex: could not lock the routing record: Resource temporarily unavailable/); } finally { fs.closeSync(locked); }
  fs.linkSync(route, `${route}.link`); refused(/codex: the routing record belongs to another user or has another link\. Preserve/); fs.unlinkSync(`${route}.link`);
  writeFileSync(route, 'damaged'); refused(/codex: could not read the routing record\. Preserve/);
  assert.equal(readFileSync(route, 'utf8'), 'damaged');
});

test('standalone provisioning preserves a replaced launcher directory and its external target', t => {
  const home = temporary(t), directory = join(home, '.swapdesk'), external = join(home, 'user-files'); mkdirSync(directory); mkdirSync(external);
  symlinkSync(external, join(directory, 'bin'));
  assert.throws(() => new TerminalRouting(directory).prepare(), /폴더가 변경/);
  assert.deepEqual(readdirSync(external), []); assert.equal(realpathSync(join(directory, 'bin')), realpathSync(external));
});

test('native mode persistence survives an independently modified helper and replaced bin directory', async t => {
  const home = temporary(t), integration = integrationFor(home); t.after(() => integration.terminateOwned());
  integration.prepareNative(); writeFileSync(join(integration.bin, 'swapdesk-native'), '# user-owned changed helper\n');
  await integration.nativeRouting(); assert.equal(integration.status().routing, 'native'); assert.equal(readFileSync(join(integration.bin, 'swapdesk-native'), 'utf8'), '# user-owned changed helper\n');
  rmSync(integration.bin, { recursive: true }); const external = join(home, 'external'); mkdirSync(external); symlinkSync(external, integration.bin);
  await integration.nativeRouting(); assert.deepEqual(readdirSync(external), []);
});

test('managed CLI lease observes a held non-TTY native process with device tracking disabled and prunes after exit', async t => {
  const home = temporary(t), directory = join(home, '.swapdesk'), store = new Store(directory), selected = account(home);
  store.state.accounts = [selected]; store.state.active.claude = selected.id; store.save(); writeFileSync(join(directory, 'devices.json'), JSON.stringify({ enabled: false }));
  const binary = fixture(home); writeFileSync(binary, `#!${process.execPath}\nconsole.log('LEASE_READY:'+process.pid);process.stdin.resume();process.stdin.on('end',()=>process.exit(0));\n`, { mode: 0o700 });
  store.state.settings.claudePath = binary; store.save();
  const integration = integrationFor(home); t.after(() => integration.terminateOwned()); await integration.install('zsh', { claude: binary });
  const child = spawn(join(integration.bin, 'claude'), ['--help'], { cwd: home, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let stderr = ''; child.stderr.on('data', chunk => stderr += chunk);
  await new Promise<void>((resolve, reject) => { const timer = setTimeout(() => reject(new Error(`Managed CLI did not reach fixture: ${stderr}`)), 8000); child.stdout.on('data', chunk => { if (String(chunk).includes('LEASE_READY:')) { clearTimeout(timer); resolve(); } }); child.once('error', reject); child.once('exit', code => { clearTimeout(timer); reject(new Error(`Managed CLI exited ${code}: ${stderr}`)); }); });
  assert.deepEqual(integration.activeRuns().map(run => ({ pid: run.pid, provider: run.provider, status: run.status })), [{ pid: child.pid, provider: 'claude', status: 'active' }]);
  await integration.nativeRouting(); assert.equal(integration.activeRuns().length, 1);
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve())); child.stdin.end(); await exited;
  assert.deepEqual(integration.activeRuns(), []); assert.deepEqual(readdirSync(join(directory, 'terminal-runs')), []);
});

test('lease admission rereads native intent and releases refused or pre-state failed launches', async t => {
  const home = temporary(t), directory = join(home, '.swapdesk'), routing = new TerminalRouting(directory); routing.prepare({}, 'managed');
  const lease = routing.admit('claude'); assert.equal(routing.activeRuns()[0].pid, process.pid); lease.release();
  routing.setMode('native'); assert.throws(() => routing.admit('claude'), /원래 CLI 실행 모드/); assert.deepEqual(routing.activeRuns(), []);
  routing.setMode('managed'); routing.claimOwner();
  const launcher = join(home, 'launcher.cjs'); buildSync({ entryPoints: [resolve('electron/launcher.ts')], outfile: launcher, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
  writeFileSync(join(directory, 'terminal.json'), '{broken');
  const failed = spawnSync(process.execPath, [launcher, join(directory, 'terminal.json'), 'claude'], { encoding: 'utf8' });
  assert.equal(failed.status, 1); assert.deepEqual(routing.activeRuns(), []); assert.deepEqual(readdirSync(join(directory, 'terminal-runs')), []);
});

test('unknown, linked and replaced lease records remain blocking and are never silently removed', t => {
  const home = temporary(t), directory = join(home, '.swapdesk'), routing = new TerminalRouting(directory); routing.prepare({}, 'managed');
  const lease = routing.admit('claude'), runs = join(directory, 'terminal-runs'), file = join(runs, readdirSync(runs)[0]);
  writeFileSync(file, '{broken'); assert.throws(() => lease.release(), /기록이 변경/); assert.equal(routing.activeRuns()[0].status, 'unknown'); assert.equal(readFileSync(file, 'utf8'), '{broken');
  rmSync(file); const external = join(home, 'external.json'); writeFileSync(external, 'owned external'); symlinkSync(external, join(runs, `${randomUUID()}.json`));
  assert.equal(routing.activeRuns()[0].status, 'unknown'); assert.equal(readFileSync(external, 'utf8'), 'owned external');
  rmSync(runs, { recursive: true }); mkdirSync(runs); assert.equal(routing.activeRuns()[0].status, 'unknown');
});

test('explicit lease inspection drains historical launches across bounded turns instead of imposing a lifetime limit', async t => {
  const home = temporary(t), directory = join(home, '.swapdesk'), routing = new TerminalRouting(directory); routing.prepare({}, 'managed');
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']); assert.equal(dead.status, 0);
  const runs = join(directory, 'terminal-runs'), record = JSON.stringify({ version: 1, pid: dead.pid, provider: 'claude', startedAt: Date.now() });
  for (let index = 0; index < 2005; index++) writeFileSync(join(runs, `${randomUUID()}.json`), record, { mode: 0o600 });
  assert.deepEqual(routing.activeRuns(), [{ status: 'unknown' }]); assert.equal(readdirSync(runs).length, 1005);
  let yielded = false; setImmediate(() => yielded = true);
  assert.deepEqual(await routing.inspectRuns(), []); assert.equal(yielded, true); assert.deepEqual(readdirSync(runs), []);
  const alive = routing.admit('claude');
  assert.equal((await routing.inspectRuns())[0].status, 'active'); alive.release();
  const malformed = join(runs, `${randomUUID()}.json`); writeFileSync(malformed, '{broken');
  assert.equal((await routing.inspectRuns())[0].status, 'unknown'); assert.equal(readFileSync(malformed, 'utf8'), '{broken');
});

test('lease drain stops conservatively if its owner is replaced between batches', async t => {
  const home = temporary(t), directory = join(home, '.swapdesk'), routing = new TerminalRouting(directory); routing.prepare({}, 'managed');
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']); assert.equal(dead.status, 0);
  const runs = join(directory, 'terminal-runs'), record = JSON.stringify({ version: 1, pid: dead.pid, provider: 'codex', startedAt: Date.now() });
  for (let index = 0; index < 1001; index++) writeFileSync(join(runs, `${randomUUID()}.json`), record, { mode: 0o600 });
  setImmediate(() => { rmSync(runs, { recursive: true }); mkdirSync(runs); writeFileSync(join(runs, 'preserve-user-file'), 'owned replacement'); });
  assert.deepEqual(await routing.inspectRuns(), [{ status: 'unknown' }]);
  assert.equal(readFileSync(join(runs, 'preserve-user-file'), 'utf8'), 'owned replacement');
});

test('native request wins over an install already waiting to publish and refuses installation success', async t => {
  const home = temporary(t); let release!: () => void, reached!: () => void;
  const blocked = new Promise<void>(resolve => release = resolve), checkpoint = new Promise<void>(resolve => reached = resolve);
  let held = false;
  const integration = new TerminalIntegration(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'), { checkpoint: async () => { if (!held) { held = true; reached(); await blocked; } } });
  t.after(() => integration.terminateOwned());
  const install = integration.install('zsh', {}), rejected = assert.rejects(install, /터미널 실행 방식/);
  await checkpoint; await integration.nativeRouting(); release(); await rejected;
  assert.equal(integration.status().routing, 'native');
});

test('sync provisions the native escape before unreadable legacy terminal configuration is rejected', async t => {
  const home = temporary(t), integration = integrationFor(home), binary = fixture(home); t.after(() => integration.terminateOwned());
  writeFileSync(integration.configFile, '{broken legacy state');
  await assert.rejects(integration.sync({ claude: binary }));
  const result = spawnSync(join(integration.bin, 'swapdesk-native'), ['claude', '--help'], { cwd: home, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr); assert.equal(readFileSync(integration.configFile, 'utf8'), '{broken legacy state');
});

test('successful guarded sync upgrades a legacy wrapper and keeps persisted native mode', async t => {
  const home = temporary(t), integration = integrationFor(home), binary = fixture(home); t.after(() => integration.terminateOwned());
  await integration.install('zsh', { claude: binary });
  const config = JSON.parse(readFileSync(integration.configFile, 'utf8'));
  for (const provider of ['claude', 'codex']) {
    const old = `#!/bin/sh\n# SwapDesk managed CLI launcher\nexec env ELECTRON_RUN_AS_NODE=1 ${shellQuote(process.execPath)} ${shellQuote(integration.entry)} ${shellQuote(integration.configFile)} ${provider} "$@"\n`;
    writeFileSync(join(integration.bin, provider), old); config.launchers[provider] = old;
  }
  writeFileSync(integration.configFile, JSON.stringify(config)); await integration.nativeRouting();
  await integration.sync({ claude: binary });
  const result = spawnSync(join(integration.bin, 'claude'), ['--help'], { cwd: home, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr); assert.equal(integration.status().routing, 'native');
  await integration.uninstall(); assert.deepEqual(readFileSync(join(integration.bin, 'swapdesk-native')), readFileSync(nativeCliExecutor()));
});

test('independent helper skips managed copies and cmux shims, refuses indirect recursive wrappers and missing CLI', t => {
  const home = temporary(t), directory = join(home, '.swapdesk'); mkdirSync(directory);
  const routing = new TerminalRouting(directory); routing.prepare();
  const shims = join(home, 'cmux-cli-shims/surface'); mkdirSync(shims, { recursive: true });
  writeFileSync(join(shims, 'claude'), '#!/bin/sh\necho wrong shim\n', { mode: 0o700 });
  const managed = join(home, 'managed-copy'); writeFileSync(managed, readFileSync(routing.command), { mode: 0o700 });
  const binary = fixture(home); routing.prepare({ claude: managed }, undefined, ['claude']);
  let result = spawnSync(routing.command, ['claude', '--help'], { cwd: home, env: { PATH: `${shims}:${join(home, 'original CLI')}` }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr); assert.deepEqual(JSON.parse(result.stdout).args, ['--help']);
  const alias = join(home, 'linked-managed'); symlinkSync(routing.command, alias); routing.prepare({ claude: alias });
  result = spawnSync(routing.command, ['claude'], { env: { PATH: '/unavailable' }, encoding: 'utf8' }); assert.equal(result.status, 127); assert.match(result.stderr, /original claude CLI/);
  const recursive = join(home, 'indirect'); writeFileSync(recursive, `#!/bin/sh\nexec ${shellQuote(routing.command)} claude "$@"\n`, { mode: 0o700 }); routing.prepare({ claude: recursive });
  result = spawnSync(routing.command, ['claude'], { env: { PATH: '/unavailable' }, encoding: 'utf8', timeout: 2000 }); assert.equal(result.status, 126); assert.match(result.stderr, /recursive CLI shim/);
  routing.prepare({ claude: binary }); writeFileSync(terminalRoutingFile(directory, 'claude'), 'native\n/no/such/cli\n');
  result = spawnSync(routing.command, ['claude'], { env: { PATH: '/unavailable' }, encoding: 'utf8' }); assert.equal(result.status, 127);
});

test('managed admission and separation check the same PID-bound fence without changing routing', t => {
  const directory = join(temporary(t), '.swapdesk'), gui = new TerminalRouting(directory), launcher = new TerminalRouting(directory);
  gui.prepare({}, 'managed');
  const inFlight = launcher.admit('codex'), release = gui.holdManagedLaunches();
  assert.equal(gui.activeRuns().length, 1);
  assert.throws(() => launcher.admit('claude'), /분리/);
  assert.throws(() => launcher.admit('claude', true), /분리/);
  inFlight.release(); release(); assert.equal(terminalRoutingSelection(directory, 'codex'), 'managed');
  launcher.admit('codex').release();
  const stale = { pid: process.pid, birth: 'old process with reused PID', id: randomUUID() };
  writeFileSync(join(directory, 'terminal-separation'), JSON.stringify(stale));
  launcher.admit('codex').release();
});

test('idle terminal cleanup stays on its minute cadence across wall clock changes', async t => {
  const directory = join(temporary(t), '.swapdesk'), routing = new TerminalRouting(directory);
  routing.prepare({}, 'managed');
  const runs = join(directory, 'terminal-runs'), exited = join(runs, randomUUID() + '.json');
  const active = join(runs, randomUUID() + '.json');
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  assert.equal(child.status, 0);
  let now = Date.now(), elapsed = 3;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(performance, 'now', () => elapsed);
  const record = (pid: number) => JSON.stringify({ version: 1, pid, provider: 'codex', startedAt: now });
  writeFileSync(active, record(process.pid));
  writeFileSync(exited, record(child.pid));
  await routing.pruneRuns();
  assert.equal(fs.existsSync(exited), false);
  writeFileSync(exited, record(child.pid));
  now -= 3_600_000; elapsed += 59_999;
  await routing.pruneRuns();
  assert.equal(fs.existsSync(exited), true);
  elapsed++;
  await routing.pruneRuns();
  assert.equal(fs.existsSync(exited), false);
  assert.equal(fs.existsSync(active), true);
});

test('PID reuse prunes only a verified lease while legacy living records remain uncertain', t => {
  const directory = join(temporary(t), '.swapdesk'), routing = new TerminalRouting(directory);
  routing.prepare({}, 'managed');
  const runs = join(directory, 'terminal-runs');
  for (const birth of ['previous process start', undefined]) writeFileSync(join(runs, randomUUID() + '.json'), JSON.stringify({ version: 1, pid: process.pid, provider: 'claude', startedAt: Date.now(), birth }));
  const reusedCodex = join(runs, randomUUID() + '.json');
  writeFileSync(reusedCodex, JSON.stringify({ version: 1, pid: process.pid, provider: 'codex', startedAt: Date.now(), birth: 'previous process start' }));
  const beforeThisProcess = join(runs, randomUUID() + '.json');
  writeFileSync(beforeThisProcess, JSON.stringify({ version: 1, pid: process.pid, provider: 'claude', startedAt: 0 }));
  assert.deepEqual(routing.activeRuns().map(run => run.status), ['unknown']);
  assert.equal(fs.existsSync(beforeThisProcess), false);
  assert.equal(fs.existsSync(reusedCodex), false);
  assert.equal(readdirSync(runs).length, 1);
});

test('turning off a provider never depends on the other routing record', t => {
  const directory = join(temporary(t), '.swapdesk'), routing = new TerminalRouting(directory);
  routing.prepare({}, 'managed');
  const broken = terminalRoutingFile(directory, 'claude'), sentinel = 'x'.repeat(17000); writeFileSync(broken, sentinel);
  routing.setMode('native', ['codex']); assert.equal(terminalRoutingSelection(directory, 'codex'), 'native');
  routing.setMode('managed', ['codex']); assert.throws(() => routing.suspend(), /claude/);
  assert.equal(terminalRoutingSelection(directory, 'codex'), 'native'); assert.equal(readFileSync(broken, 'utf8'), sentinel);
});

test('a conversation started while the app is closed says that it uses the original CLI account', async t => {
  const home = temporary(t), directory = join(home, '.swapdesk'), routing = new TerminalRouting(directory), binary = join(home, 'fixture');
  writeFileSync(binary, '#!/bin/sh\nprintf "ran:%s;" "$@"\nexit 7\n', { mode: 0o700 });
  const helper = routing.prepare({ claude: binary, codex: binary }, 'managed');
  assert.ok(helper);
  const env = { PATH: '/usr/bin:/bin' }, native = join(directory, 'bin/swapdesk-native');
  const terminal = (args: string[], redirect = '') => new Promise<string>((done, reject) => {
    const child = pty.spawn('/bin/sh', ['-c', `"$0" --swapdesk-automatic "$@" ${redirect}`, native, ...args], { cwd: home, cols: 220, rows: 30, env });
    let output = ''; const timer = setTimeout(() => { child.kill(); reject(new Error('PTY timeout')); }, 10_000);
    child.onData(data => { output += data; });
    child.onExit(({ exitCode }) => { clearTimeout(timer); assert.equal(exitCode, 7, output); done(output); });
  });
  const says = async (args: string[], expected: boolean, redirect?: string) => {
    const output = await terminal(args, redirect), notice = `SwapDesk: the app is closed, so ${args[0]} is using the original CLI account, not the one selected in SwapDesk.\r\n`;
    assert.equal(output, (expected ? notice : '') + (args.slice(1).map(arg => `ran:${arg};`).join('') || 'ran:;'), args.join(' '));
  };
  for (const provider of ['claude', 'codex'] as const) noteOriginalAccount(directory, provider, false);
  // Quitting suspends the route. A killed app leaves it managed without a running owner.
  for (const closed of [() => routing.suspend(), () => routing.setMode('managed')]) {
    closed();
    for (const args of [['claude'], ['claude', 'Fix the bug'], ['claude', '-nhelp'], ['codex', '-p', 'work', 'Fix the bug'], ['codex', '-mhigh', 'Fix the bug']]) await says(args, true);
    for (const args of [['claude', '-p', 'Fix the bug'], ['claude', '--print', 'Fix the bug'], ['claude', 'mcp', 'list'], ['claude', '--version'],
      ['codex', 'exec', 'Fix the bug'], ['codex', '-m', 'model', 'exec', 'Fix the bug'], ['codex', '--help']]) await says(args, false);
    await says(['claude'], false, '</dev/null'); await says(['claude'], false, '2>/dev/null');
    const piped = spawnSync(native, ['--swapdesk-automatic', 'claude', 'Fix the bug'], { encoding: 'utf8', env });
    assert.deepEqual([piped.status, piped.stdout, piped.stderr], [7, 'ran:Fix the bug;', '']);
  }
  noteOriginalAccount(directory, 'claude', true); await says(['claude'], false); await says(['codex'], true);
  routing.setMode('native', ['codex']); await says(['codex'], false);
});

test('a closed app resumes conversations of the original CLI account and refuses those of another selected account', t => {
  const home = temporary(t), directory = join(home, '.swapdesk'), routing = new TerminalRouting(directory), binary = join(home, 'fixture');
  writeFileSync(binary, '#!/bin/sh\nprintf "ran:%s;" "$@"\n', { mode: 0o700 }); routing.prepare({ claude: binary, codex: binary }, 'managed');
  const run = (args: string[]) => spawnSync(join(directory, 'bin/swapdesk-native'), ['--swapdesk-automatic', ...args], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
  const resumes = [['claude', '-c'], ['claude', '--resume', 'id'], ['claude', '--resume=id'], ['claude', '-r'], ['claude', '--session-id', 'id'], ['claude', '--fork-session'],
    // The official CLI reads letters behind one dash as separate options.
    ['claude', '-cp', 'q'], ['claude', '-pc', 'q'], ['claude', '-pr', 'id', 'q'], ['claude', '-rid'],
    ['codex', 'resume', '--last'], ['codex', 'fork', 'id'], ['codex', 'exec', 'resume', 'id']];
  for (const closed of [() => routing.suspend(), () => routing.setMode('managed')]) for (const other of [false, true]) {
    closed(); for (const provider of ['claude', 'codex'] as const) noteOriginalAccount(directory, provider, !other);
    for (const args of resumes) {
      const { status, stdout, stderr } = run(args);
      if (!other) assert.deepEqual([status, stdout, stderr], [0, args.slice(1).map(arg => `ran:${arg};`).join(''), ''], args.join(' '));
      else assert.deepEqual([status, stdout, stderr], [2, '', `SwapDesk: nothing was resumed, because the original CLI account is not the one selected in SwapDesk. Open SwapDesk to use the selected account, or run "swapdesk-native ${args[0]}" with the same arguments to use the original CLI account.\n`], args.join(' '));
    }
    // The letters behind an option that takes a value are that value.
    for (const args of [['claude', '-dc', '-p', 'q'], ['claude', '-nrace', '-p', 'q']]) assert.equal(run(args).stdout, args.slice(1).map(arg => `ran:${arg};`).join(''), args.join(' '));
  }
});

test('stale GUI identity and damaged managed state route ordinary arguments offline and preserve resume intent', async t => {
  const home = temporary(t), integration = integrationFor(home), binary = fixture(home, 'codex');
  t.after(() => integration.terminateOwned());
  await integration.install('zsh', { codex: binary }, [], ['codex']);
  const wrapper = join(integration.bin, 'codex'), escape = join(integration.bin, 'swapdesk-native');
  const invoke = (...args: string[]) => spawnSync(wrapper, args, { encoding: 'utf8', env: { PATH: '/bin:/usr/bin' } });
  writeFileSync(join(integration.directory, 'state.json'), '{broken');
  writeFileSync(join(integration.directory, 'terminal-owner'), `${process.pid}\nprevious owner with reused PID\n`);
  assert.equal(spawnSync(escape, ['--routing-mode', 'codex'], { encoding: 'utf8' }).stdout.trim(), 'automatic');
  for (const args of [['-C', 'resume', '--version'], ['-m', 'fork', '--version'], ['--', 'resume']]) {
    const result = invoke(...args); assert.equal(result.status, 0, result.stderr); assert.deepEqual(JSON.parse(result.stdout).args, args);
  }
  noteOriginalAccount(integration.directory, 'codex', false);
  assert.equal(invoke('-C', 'project', 'resume', 'id').status, 2); assert.equal(invoke('fork').status, 2);
  assert.equal(invoke('exec', '-C', 'folder', 'resume', '--last').status, 2);
  assert.equal(invoke('exec', '--output-schema', 'schema.json', 'resume', '--last').status, 2);
  assert.equal(invoke('e', '--color', 'always', '-o', 'out.txt', 'resume', 'id').status, 2);
  const output = ['exec', '-o', 'resume', 'prompt'];
  const forwarded = invoke(...output); assert.equal(forwarded.status, 0, forwarded.stderr);
  assert.deepEqual(JSON.parse(forwarded.stdout).args, output);
  assert.equal(invoke('--swapdesk-account', 'someone').status, 2);
  assert.equal(integration.status().routing, 'native');
  const route = terminalRoutingFile(integration.directory, 'codex');
  for (const invalid of ['managed\nrelative\n', 'managed\n\nnot-a-flag\n']) {
    writeFileSync(route, invalid);
    assert.equal(spawnSync(escape, ['--routing-mode', 'codex'], { encoding: 'utf8' }).stdout.trim(), 'automatic');
  }
});

test('pinned CLI failure cannot substitute a second CLI while offline npm fallback can use its sibling Node', t => {
  const home = temporary(t), routing = new TerminalRouting(join(home, '.swapdesk')), PATH = join(home, 'original CLI');
  fixture(home,'codex');
  const pinned = join(home, 'missing explicit codex');
  routing.prepare({ codex: pinned }, 'native');
  const invoke = (path: string) => spawnSync(routing.command, ['codex', '--version'], { encoding: 'utf8', env: { PATH: path } });
  const missing = invoke(PATH); assert.equal(missing.status, 127); assert.ok(missing.stderr.includes(pinned)); assert.equal(missing.stdout, '');
  const bin = join(home, '.nvm/versions/node/v24/bin'); mkdirSync(bin, { recursive: true });
  symlinkSync(process.execPath, join(bin, 'node'));
  const npmCli = join(bin, 'codex'); writeFileSync(npmCli, '#!/usr/bin/env node\nconsole.log(process.argv[2]);\n', { mode: 0o700 });
  routing.prepare({ codex: npmCli }, 'native', ['codex']);
  const fallback = invoke('/usr/bin:/bin'); assert.equal(fallback.status, 0, fallback.stderr); assert.equal(fallback.stdout.trim(), '--version');
  assert.ok(JSON.parse(invoke(PATH).stdout).args.includes('--version'));
});

for (const choice of ['native', 'managed'] as const) test(`a ${choice} choice made while the first account is applied decides without an error`, async t => {
  const home = temporary(t), integration = integrationFor(home), paths = { claude: fixture(home), codex: fixture(home,'codex') };
  t.after(() => integration.terminateOwned());
  await integration.install('zsh', paths, [], []);
  const record = () => readFileSync(terminalRoutingFile(join(home,'.swapdesk'),'codex'),'utf8');
  assert.equal(record(), `native\n${paths.codex}\nmanaged-on-first-account\n`);
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(done => { enter = done; }), checked = new Promise<void>(done => { release = done; });
  const applying = integration.selectFirst('codex', () => assert.fail('The earlier account must not be applied.'), async () => { enter(); await checked; });
  await entered;
  const chosen = choice === 'native' ? integration.nativeRouting(['codex']) : integration.select('codex', () => {});
  release(); await Promise.all([applying, chosen]);
  assert.equal(record(), `${choice}\n${paths.codex}\n`);
});

test('single-provider installation, adding a shell, and reapplying preserve independent choices', async t => {
  const home = temporary(t), integration = integrationFor(home), paths = { claude: fixture(home), codex: fixture(home,'codex') };
  t.after(() => integration.terminateOwned());
  await integration.install('zsh', paths, [], ['claude']);
  assert.deepEqual(integration.status().routingByProvider, { claude:'managed', codex:'native' });
  await integration.install('bash', paths, [], ['claude','codex']);
  assert.deepEqual(integration.status().routingByProvider, { claude:'managed', codex:'native' });
  await integration.select('claude', () => assert.equal(spawnSync(join(integration.bin,'swapdesk-native'), ['--routing-mode','claude'], { encoding:'utf8' }).stdout.trim(),'managed'));
  await integration.nativeRouting(['claude']);
  await integration.install('zsh', paths, [], ['claude','codex']);
  const pathsOnly = join(home,'original CLI') + ':/bin:/usr/bin';
  const bash = spawnSync('/bin/bash', ['--noprofile','--norc','-c','source "$1"; command -v codex','test',join(home,'.bashrc')], { env:{ HOME:home, PATH:integration.bin + ':' + pathsOnly }, encoding:'utf8' });
  assert.equal(bash.status,0,bash.stderr); assert.equal(bash.stdout.trim(),paths.codex);
});

test('Bash priority changes withdraw installation status and reapply prunes deleted obsolete records', async t => {
  const home = temporary(t), integration = integrationFor(home), profile = join(home,'.profile'), newer = join(home,'.bash_profile');
  t.after(() => integration.terminateOwned());
  writeFileSync(profile,'export PRESERVE=old\n'); await integration.install('bash',{});
  writeFileSync(newer,'export PRESERVE=new\n'); assert.equal((await integration.refreshStatus()).installed,false);
  rmSync(profile); await integration.install('bash',{});
  const config = JSON.parse(readFileSync(integration.configFile,'utf8'));
  assert.equal(config.profiles.some((item: { path: string }) => item.path===profile),false);
  await integration.select('codex',()=>{}); assert.equal((await integration.refreshStatus()).installed,true);
  await integration.uninstall(); assert.equal(readFileSync(newer,'utf8'),'export PRESERVE=new\n');
});

test('standalone disable independently reports changed peers and preserves the damaged receipt', t => {
  const directory=join(temporary(t),'.swapdesk'), routing=new TerminalRouting(directory); routing.prepare({},'managed');
  const broken=terminalRoutingFile(directory,'claude'); writeFileSync(broken,'bad route');
  const result=spawnSync(routing.command,['--disable'],{encoding:'utf8'});
  assert.equal(result.status,1); assert.match(result.stderr,/claude/); assert.match(result.stdout,/codex/);
  assert.equal(readFileSync(broken,'utf8'),'bad route'); assert.equal(terminalRoutingSelection(directory,'codex'),'native');
});

test('an owned GUI process killed without shutdown releases ordinary calls and keeps resume guarded', async t => {
  const home = temporary(t), integration = integrationFor(home), binary = fixture(home, 'codex');
  t.after(() => integration.terminateOwned());
  await integration.install('zsh', { codex: binary });
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
    "import { TerminalRouting } from './electron/terminal-routing.ts'; new TerminalRouting(process.argv[1]).claimOwner(); console.log('ready'); setInterval(()=>{},60000)", integration.directory],
    { cwd: resolve('.'), stdio:['ignore','pipe','pipe'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  await new Promise<void>((ok, fail) => { child.stdout.once('data', () => ok()); child.once('error',fail); child.once('exit', code => fail(new Error('GUI fixture exited ' + code))); });
  const mode = () => spawnSync(join(integration.bin,'swapdesk-native'), ['--routing-mode','codex'], { encoding:'utf8' }).stdout.trim();
  assert.equal(mode(),'managed');
  const stopped = new Promise<void>(ok=>child.once('exit',()=>ok())); child.kill('SIGKILL'); await stopped;
  assert.equal(mode(),'automatic');
  writeFileSync(join(integration.directory,'state.json'),'{broken');
  const run = (args: string[]) => spawnSync(join(integration.bin,'codex'),args,{ encoding:'utf8' });
  const escaped=run(['--version']); assert.equal(escaped.status,0,escaped.stderr); assert.deepEqual(JSON.parse(escaped.stdout).args,['--version']);
  assert.equal(run(['resume','owned-session']).status,2);
  noteOriginalAccount(integration.directory,'codex',true); assert.equal(run(['resume','original-session']).status,0);
});

test('wrong synthetic caller UID cannot create or replace any standalone recovery files', t => {
  const root = temporary(t), dir = join(root,'test-data'), bin = join(dir,'bin');
  mkdirSync(bin,{recursive:true});
  const generated = Object.keys(JSON.parse(readFileSync(resolve('electron/cli-option-values.json'), 'utf8')))
    .map(name => `static const char *const ${name}Options[]={NULL};`);
  writeFileSync(join(root,'cli-option-values.h'),generated.join('\n'));
  writeFileSync(join(root,'mismatch.c'),`#include <unistd.h>
static uid_t fixture_uid(void) { return geteuid()+1; }
#define geteuid fixture_uid
#define getuid fixture_uid
#include ${JSON.stringify(resolve('native/cli-exec.c'))}
`);
  const command=join(bin,'swapdesk-native'), compilation=spawnSync('/usr/bin/xcrun',['clang','-I',root,join(root,'mismatch.c'),'-o',command],{encoding:'utf8'});
  assert.equal(compilation.status,0,compilation.stderr);
  const route=terminalRoutingFile(dir,'claude');writeFileSync(route,'managed\n\n',{mode:0o600});
  const before=statSync(route), result=spawnSync(command,['--disable'],{encoding:'utf8'});
  assert.equal(result.status,1);assert.match(result.stderr,/owner/);
  assert.deepEqual(readdirSync(dir).sort(),['bin','terminal-routing-claude']);
  assert.equal(statSync(route).ino,before.ino);assert.equal(readFileSync(route,'utf8'),'managed\n\n');
});

for (const version of ['export', 'two-step', 'one-step']) test(`startup upgrades only the exact previous ${version} PATH activation, retaining the original shell bytes`, async t => {
  const home=temporary(t), integration=integrationFor(home), path=join(home,'.zshrc'), binary=fixture(home,'codex');
  t.after(()=>integration.terminateOwned());writeFileSync(path,Buffer.from([35,255,10]));
  const helper = shellQuote(join(integration.bin, 'swapdesk-native')), bin = shellQuote(integration.bin);
  const prior = version === 'export' ? `export PATH=${bin}:"$PATH"\nhash -r`
    : version === 'one-step' ? `if [ -x ${helper} ] && _swapdesk_path="$(${helper} --activation-path ${bin})"; then\n  export PATH="$_swapdesk_path"\n  unset _swapdesk_path\nfi\nhash -r`
    : `if ${helper} --path-needed 2>/dev/null; then\n  export PATH=${bin}:"$PATH"\nelif [ -x ${helper} ] && _swapdesk_clean="$(${helper} --clean-path ${bin})"; then\n  export PATH="$_swapdesk_clean"\n  unset _swapdesk_clean\nfi\nhash -r`;
  const mock = t.mock.method(integration, 'activation', () => prior);
  await integration.install('zsh',{codex:binary});mock.mock.restore();
  if (version === 'two-step') {
    // That version followed the line endings of the shell file.
    const written=readFileSync(path,'latin1'), config=JSON.parse(readFileSync(integration.configFile,'utf8')), [profile]=config.profiles, crlf=(text:string)=>text.replaceAll('\n','\r\n');
    writeFileSync(path,written.slice(0,3)+crlf(written.slice(3)),'latin1');profile.block=crlf(profile.block);profile.eol='\r\n';writeFileSync(integration.configFile,JSON.stringify(config));
  }
  const original=readFileSync(path);assert.equal(original.toString().replaceAll('\r\n','\n').includes(prior),true);
  await integration.sync({codex:binary});const updated=readFileSync(path);
  assert.equal(updated.toString().replaceAll('\r\n','\n').includes(prior),false);assert.equal(updated.includes(integration.activation('zsh')),true);assert.deepEqual(updated.subarray(0,3),original.subarray(0,3));
  await integration.uninstall();assert.deepEqual(readFileSync(path),Buffer.from([35,255,10]));
});

test('native and managed routing readers agree on Unicode path validity and preserve ordinary scripts mentioning a shim', t => {
  const home = temporary(t), directory = join(home,'.swapdesk'), routing = new TerminalRouting(directory);
  const original = join(home,'cmux-codex-wrapper-notes','한글 경로');
  mkdirSync(original,{recursive:true});
  const cli = join(original,'codex'); writeFileSync(cli,"#!/bin/sh\nprintf '%s\\n' '# SwapDesk managed CLI launcher'\n",{mode:0o700});
  routing.prepare({codex:cli},'managed'); routing.claimOwner();
  const mode = () => spawnSync(routing.command,['--routing-mode','codex'],{encoding:'utf8'}).stdout.trim();
  assert.equal(mode(),'managed'); assert.equal(routing.invocationMode('codex'),'managed');
  const output = spawnSync(routing.command,['codex','--version'],{encoding:'utf8',env:{PATH:'/usr/bin:/bin'}});
  assert.equal(output.status,0, output.stderr); assert.equal(output.stdout.trim(),'# SwapDesk managed CLI launcher');
  const file = terminalRoutingFile(directory,'codex');
  for (const reason of ['managed-on-restart','managed-on-first-account']) for (const discover of ['','automatic\n']) {
    writeFileSync(file,`native\n${cli}\n${discover}${reason}\n`); assert.equal(routing.invocationMode('codex'),reason === 'managed-on-restart' ? 'automatic' : 'native'); assert.equal(mode(),routing.invocationMode('codex'));
    assert.equal(spawnSync(routing.command,['--disable','codex']).status,0); assert.equal(readFileSync(file,'utf8'),`native\n${cli}\n${discover}`);
  }
  for (const malformed of [Buffer.concat([Buffer.from('managed\n/'), Buffer.from([255]), Buffer.from('\n')]), Buffer.from('managed\n/'+ 'x'.repeat(1024) +'\n'),
    Buffer.from('managed\n\nmanaged-on-first-account\n'), Buffer.from('native\n\nmanaged-on-restart\nmanaged-on-first-account\n'), Buffer.from('native\n\nmanaged-on-first-account\nmanaged-on-first-account\n')]) {
    writeFileSync(file,malformed); assert.equal(mode(),'automatic'); assert.equal(routing.invocationMode('codex'),'automatic'); assert.deepEqual(readFileSync(file),malformed);
  }
});

test('a launch that cannot confirm the selected account says so on both launch paths and stays quiet when the default was intended', async t => {
  const home = temporary(t), integration = integrationFor(home), binary = fixture(home), { directory } = integration;
  t.after(() => integration.terminateOwned());
  await integration.install('zsh', { claude: binary });
  const launcher = join(home, 'launcher.cjs'), route = terminalRoutingFile(directory, 'claude'), owner = join(directory, 'terminal-owner');
  buildSync({ entryPoints: [resolve('electron/launcher.ts')], outfile: launcher, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
  const env = { HOME: home, PATH: `${join(home, 'original CLI')}:/usr/bin:/bin` }, managed = readFileSync(route), alive = readFileSync(owner);
  const hidden = ['/usr/bin/sandbox-exec', '-p', '(version 1)(allow default)(deny process-info*)(allow process-info* (target self))'];
  const paths: [string, string[]][] = [['native dispatch', [join(integration.bin, 'claude')]], ['Node launcher', [process.execPath, launcher, integration.configFile, 'claude']]];
  const launch = (label: string, command: string[], prefix: string[] = []) => {
    const [file, ...args] = [...prefix, ...command, '--version'], result = spawnSync(file, args, { cwd: home, env, encoding: 'utf8' });
    assert.equal(result.status, 0, `${label}: ${result.stderr}`);
    const ran = JSON.parse(result.stdout); assert.deepEqual([ran.args, ran.claude], [['--version'], undefined], label);
    return result.stderr;
  };
  const cases: [string, () => void, RegExp | null, string[]?][] = [
    ['damaged route', () => writeFileSync(route, 'managed\nrelative\n'), /routing record/],
    ['unreadable route', () => chmodSync(route, 0), /routing record/],
    ['damaged owner', () => writeFileSync(owner, 'not a process\n'), /SwapDesk app/],
    ['refused owner lookup', () => {}, /SwapDesk app/, hidden],
    ['no route', () => rmSync(route), null],
    ['native selected', () => writeFileSync(route, managed.toString().replace('managed', 'native')), null],
    ['app closed normally', () => writeFileSync(route, managed.toString().replace('managed', 'native') + 'managed-on-restart\n'), null],
    ['app stopped', () => writeFileSync(owner, `${process.pid}\nMon Jan  1 00:00:00 2024\n`), null],
    ['PID reused by another user', () => writeFileSync(owner, '1\nMon Jan  1 00:00:00 2024\n'), null],
    ['no owner', () => rmSync(owner), null],
  ];
  for (const [label, arrange, reason, prefix] of cases) {
    rmSync(route, { force: true }); writeFileSync(route, managed, { mode: 0o600 }); writeFileSync(owner, alive, { mode: 0o600 }); arrange();
    for (const [path, command] of paths) {
      const stderr = launch(`${label} through ${path}`, command, prefix);
      if (!reason) assert.equal(stderr, '', `${label} through ${path}`);
      else { assert.match(stderr, reason, `${label} through ${path}`); assert.match(stderr, /^SwapDesk: [^\n]*default claude CLI account[^\n]*\n$/, `${label} through ${path}`); }
    }
  }
});

test('app files damaged while SwapDesk runs leave ordinary commands to the original CLI and never replace an explicit account', async t => {
  const home = temporary(t), binary = join(home, 'claude'), runtime = join(home, 'runtime'), entry = join(home, 'dist-electron/launcher.cjs');
  writeFileSync(binary, '#!/bin/sh\nprintf "%s|" "$@" "$CLAUDE_CONFIG_DIR" "$NODE_OPTIONS" "$SWAPDESK_NODE_OPTIONS" "$ELECTRON_RUN_AS_NODE"\n', { mode: 0o700 });
  mkdirSync(join(home, 'dist-electron')); writeFileSync(entry, ''); symlinkSync(process.execPath, runtime);
  const integration = integrationFor(home, runtime, entry); t.after(() => integration.terminateOwned());
  await integration.install('zsh', { claude: binary }, [], ['claude']);
  const options = '--no-warnings', launch = (...args: string[]) => spawnSync(join(integration.bin, 'claude'), args, { cwd: home, encoding: 'utf8', env: { HOME: home, PATH: '/usr/bin:/bin', NODE_OPTIONS: options } });
  const damage: [string, () => void, RegExp][] = [
    ['truncated launcher', () => writeFileSync(entry, 'broken('), /launcher: missing \) after argument list|launcher: Unexpected end of input/],
    ['launcher without its parts', () => writeFileSync(entry, "require('./launcher-core.cjs');"), /launcher: Cannot find module '\.\/launcher-core\.cjs'/],
    ['damaged app executable', () => { rmSync(runtime); writeFileSync(runtime, 'not a program', { mode: 0o700 }); }, /launcher: Exec format error/],
  ];
  for (const [label, arrange, cause] of damage) {
    arrange();
    const result = launch('spaced value', '', '--version');
    assert.equal(result.status, 0, `${label}: ${result.stderr}`); assert.equal(result.stdout, `spaced value||--version||${options}|||`, label);
    assert.match(result.stderr, cause, label); assert.match(result.stderr, /default claude CLI account/, label); assert.equal(result.stderr.trim().split('\n').length, 2, result.stderr);
    for (const args of [['--swapdesk-once', '--swapdesk-account', randomUUID(), 'hello'], ['--resume', randomUUID()]]) {
      const refused = launch(...args); assert.equal(refused.status, 2, `${label}: ${refused.stderr}`); assert.equal(refused.stdout, '', label);
    }
  }
});

test('an unreadable routing record is shown as needing recovery and its file, not as a native choice, until it is moved away', async t => {
  const home = temporary(t), integration = integrationFor(home), binary = fixture(home, 'codex'), route = terminalRoutingFile(integration.directory, 'codex');
  t.after(() => integration.terminateOwned());
  await integration.install('zsh', { codex: binary });
  const view = async () => { const { installed, recoveryRequired, error, routingByProvider } = await integration.refreshStatus(); return { installed, recoveryRequired: !!recoveryRequired, names: !!error?.includes(route), codex: routingByProvider?.codex ?? integration.status().routingByProvider?.codex }; };
  const healthy = { installed: true, recoveryRequired: false, names: false, codex: 'managed' };
  assert.deepEqual(await view(), healthy);
  for (const damage of [() => writeFileSync(route, 'managed\nrelative\n'), () => chmodSync(route, 0)]) {
    damage();
    assert.deepEqual(await view(), { installed: false, recoveryRequired: true, names: true, codex: 'native' });
    assert.throws(() => new TerminalRouting(integration.directory).assertAdmission('codex'), error => !/원래 CLI 실행 모드/.test((error as Error).message));
    fs.renameSync(route, `${route}.moved`);
    assert.deepEqual(await view(), { ...healthy, codex: 'native' });
    await integration.select('codex', () => {});
    assert.deepEqual(await view(), healthy);
  }
  await integration.nativeRouting(['codex']);
  assert.deepEqual(await view(), { ...healthy, codex: 'native' });
  assert.throws(() => new TerminalRouting(integration.directory).assertAdmission('codex'), /원래 CLI 실행 모드/);
});
