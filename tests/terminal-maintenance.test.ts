import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, constants, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Controller } from '../electron/controller';
import { assertTerminalRecoveryReady } from '../electron/integration-files';
import { TerminalIntegration, shellQuote } from '../electron/terminal-integration';
import { TerminalRouting, terminalRoutingFile, terminalRoutingSelection } from '../electron/terminal-routing';
import { exclusiveStagingLock } from '../electron/staging-files';
import { account, temporary } from './helpers';
import { identityCliFixture } from './fixtures/identity-cli';
import type { CliSeparationInspection, Snapshot } from '../shared/types';

const entry = resolve('dist-electron/launcher.cjs');
const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin() {}, readText: async () => '' };
function controllerFixture(t: TestContext) {
  t.after(() => controller.shutdown());
  const home = realpathSync(temporary(t)), directory = join(home, '.swapdesk');
  let copied = '';
  const controller = new Controller(home, directory, { ...host, copyText: async text => { copied = text; } }, () => {});
  controller.terminalIntegration.prepareNative();
  const codex = account(home, { provider: 'codex', identity: 'test-codex' });
  const claude = account(home, { provider: 'claude', identity: 'test-claude' });
  const binary = join(home, 'fixture-cli');
  writeFileSync(binary, identityCliFixture([codex, claude], 'console.log(process.env.CODEX_HOME || "default");'), { mode: 0o700 });
  controller.store.commit({ accounts: [codex, claude], active: { codex: codex.id, claude: claude.id },
    settings: { ...controller.store.state.settings, codexPath: binary, claudePath: binary } });
  return { controller, codex, directory, home, binary, copied: () => copied };
}

for (const origin of ['app', 'standalone'] as const) test(`first terminal install keeps a later native choice during the CLI probe from ${origin}`, async t => {
  const { controller, directory } = controllerFixture(t);
  let release!: () => void, entered!: () => void;
  const wait = new Promise<void>(ok => release = ok), start = new Promise<void>(ok => entered = ok);
  const checks = controller as unknown as { checkCli: () => Promise<void> };
  const check = checks.checkCli.bind(checks);
  t.mock.method(checks, 'checkCli', async () => { entered(); await wait; await check(); });
  const install = controller.invoke({ type: 'terminal.install', shell: 'zsh' });
  await start;
  try {
    if (origin === 'app') await controller.invoke({ type: 'terminal.native' });
    else {
      const disable = spawnSync(join(directory, 'bin/swapdesk-native'), ['--disable', 'codex'], { encoding: 'utf8' });
      assert.equal(disable.status, 0, disable.stderr);
    }
  } finally { release(); }
  if (origin === 'app') await assert.rejects(install, /터미널 실행 방식/);
  else { await install; assert.equal(terminalRoutingSelection(directory, 'claude'), 'managed'); }
  assert.equal(terminalRoutingSelection(directory, 'codex'), 'native');
});

test('standalone disable honors the publication lock and invalidates older requests even for identical bytes', t => {
  const directory = join(realpathSync(temporary(t)), '.swapdesk'), routing = new TerminalRouting(directory);
  routing.prepare({}, 'native');
  const before = { codex: routing.revision('codex') }, path = terminalRoutingFile(directory, 'codex');
  const disable = () => spawnSync(routing.command, ['--disable', 'codex'], { encoding: 'utf8' });
  const locked = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | exclusiveStagingLock);
  try {
    assert.notEqual(disable().status, 0);
    assert.equal(routing.revision('codex'), before.codex);
  } finally { closeSync(locked); }
  const previous = readFileSync(path), result = disable();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(path), previous);
  assert.notEqual(routing.revision('codex'), before.codex);
  assert.throws(() => routing.setMode('managed', ['codex'], before), /터미널 실행 방식/);
  assert.equal(terminalRoutingSelection(directory, 'codex'), 'native');
});

test('first selection captures its own path update while replacement is still locked', t => {
  const directory = join(realpathSync(temporary(t)), '.swapdesk'), routing = new TerminalRouting(directory);
  routing.prepare({}, 'native');
  const original = routing.revision.bind(routing), request = { codex: original('codex') }, initial = request.codex;
  const disable = () => spawnSync(routing.command, ['--disable', 'codex'], { encoding: 'utf8' });
  let locked = false;
  const observed = t.mock.method(routing, 'revision', (provider: 'codex' | 'claude') => {
    const next = original(provider);
    if (provider === 'codex' && initial !== next) {
      const probe = disable();
      assert.equal(probe.status, 1, probe.stderr);
      locked = true;
    }
    return next;
  });
  routing.prepare({ codex: join(directory, 'test-cli') }, undefined, undefined, ['codex'], request);
  observed.mock.restore();
  assert.ok(locked);
  assert.equal(request.codex, original('codex'));
  assert.equal(disable().status, 0);
  assert.throws(() => routing.setMode('managed', ['codex'], request));
  assert.equal(terminalRoutingSelection(directory, 'codex'), 'native');
});

test('activation removes only managed PATH duplicates and preserves legacy commands', t => {
  const directory = join(realpathSync(temporary(t)), '.swapdesk'), routing = new TerminalRouting(directory), bin = join(directory, 'bin');
  routing.prepare({}, 'managed');
  const query = (...args: string[]) => spawnSync(routing.command, args, { encoding: 'utf8', env: { PATH: ':' + bin + ':/bin::' + bin + ':/bin:' } });
  assert.equal(query('--path-needed').status, 0);
  assert.equal(query('--clean-path', bin).stdout, ':/bin::/bin:');
  assert.equal(query('--activation-path', bin).stdout, bin + '::/bin::/bin:');
  routing.setMode('native');
  assert.equal(query('--path-needed').status, 1);
  assert.equal(query('--activation-path', bin).stdout, ':/bin::/bin:');
});

test('public reinstall restores missing launchers without replacing other shells or edited files', async t => {
  const { controller, home, directory } = controllerFixture(t);
  const install = (shell: 'zsh' | 'bash') => controller.invoke({ type: 'terminal.install', shell }) as Promise<Snapshot>;
  await install('zsh'); await install('bash');
  const codex = join(directory, 'bin/codex'), claude = join(directory, 'bin/claude');
  const unchanged = [claude, join(home, '.zshrc'), join(home, '.bashrc'), join(home, '.bash_profile')];
  const inodes = unchanged.map(path => statSync(path).ino);
  const original = readFileSync(codex);
  unlinkSync(codex);
  await assert.rejects(controller.terminalIntegration.sync({}), /터미널 실행 파일/);
  assert.deepEqual((await install('zsh')).terminalIntegration.shells, ['zsh', 'bash']);
  assert.deepEqual(readFileSync(codex), original); assert.deepEqual(unchanged.map(path => statSync(path).ino), inodes);
  writeFileSync(codex, '# custom executable\n');
  await assert.rejects(install('zsh')); assert.equal(readFileSync(codex, 'utf8'), '# custom executable\n');
});

for (const shell of ['zsh', 'bash'] as const) test(`${shell} activation uses LF, fixes PATH precedence on reapply and preserves unrelated PATH entries`, async t => {
  t.after(() => terminal.shutdown());
  const home = realpathSync(temporary(t)), directory = join(home, '.swapdesk'), profile = join(home, '.' + shell + 'rc');
  const terminal = new TerminalIntegration(home, directory, process.execPath, entry);
  const foreign = join(home, 'later bin'), initial = '# first comment\r\n', suffix = `export PATH=${shellQuote(foreign)}:"$PATH"\n`;
  mkdirSync(foreign); writeFileSync(join(foreign, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  writeFileSync(profile, initial);
  const inspect = (source = 'source "$1"') => {
    const flags = shell === 'zsh' ? ['-f'] : ['--noprofile', '--norc'];
    const result = spawnSync('/bin/' + shell, [...flags, '-c', source + '; command -v codex; printf "%s" "$PATH"', 'test', profile],
      { env: { PATH: '/bin:/usr/bin:/bin', ZDOTDIR: home }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr); assert.equal(result.stderr, '');
    return result.stdout.split('\n');
  };
  await terminal.install(shell, {});
  const managed = join(terminal.bin, 'codex');
  assert.deepEqual(inspect('source "$1"; source "$1"; source "$1"'), [managed, terminal.bin + ':/bin:/usr/bin:/bin']);
  const other = '# export PATH=/tmp\n: "the PATH=example"\nexport PATH="$PATH:/opt/fixture/extra"\n';
  appendFileSync(profile, other);
  assert.equal((await terminal.refreshStatus()).installed, true);
  appendFileSync(profile, suffix);
  assert.equal(inspect()[0], join(foreign, 'codex'));
  const overridden = await terminal.refreshStatus();
  assert.equal(overridden.installed, false); assert.deepEqual(overridden.pathConflicts, [shell]);
  await terminal.install(shell, {});
  assert.deepEqual(inspect(), [managed, terminal.bin + ':' + foreign + ':/bin:/usr/bin:/bin:/opt/fixture/extra']);
  const transactions = join(directory, 'terminal-recovery/transactions');
  const before = readdirSync(transactions), inode = statSync(profile).ino;
  for (let i = 0; i < 3; i++) await terminal.install(shell, {});
  assert.deepEqual(readdirSync(transactions), before);
  assert.equal(statSync(profile).ino, inode);
  await terminal.sync({ codex: join(home, 'different') });
  const current = JSON.parse(readFileSync(terminal.configFile, 'utf8'));
  const latest = JSON.parse(readFileSync(join(transactions, current.transactionId + '.intent.json'), 'utf8'));
  assert.equal(latest.files.length, 0);
  assert.equal(statSync(profile).ino, inode);
  await terminal.uninstall();
  assert.equal(readFileSync(profile, 'utf8'), initial + other + suffix);
});

for (const action of ['keep-current', 'restore-original'] as const) test(`${action} on an older install preserves later shell ownership and tolerates edits after restart`, async t => {
  let restart: TerminalIntegration | undefined;
  t.after(() => restart?.shutdown() ?? terminal.shutdown());
  const home = realpathSync(temporary(t)), directory = join(home, '.swapdesk');
  const zsh = join(home, '.zshrc'), bash = join(home, '.bashrc');
  writeFileSync(zsh, '# zsh\n'); writeFileSync(bash, '# bash\n');
  const old = openSync(zsh, 'a'); t.after(() => closeSync(old));
  const terminal = new TerminalIntegration(home, directory, process.execPath, entry);
  await terminal.install('zsh', {}); await terminal.install('bash', { codex: '/fixture/later' });
  writeSync(old, '# late\n'); fsyncSync(old);
  const now = Date.now() + 2_000;
  t.mock.method(Date, 'now', () => now);
  terminal.status();
  for (let i = 0; i < 200 && !terminal.status().recoveryRequired; i++) await delay(10);
  assert.equal(terminal.status().recoveryRequired, true);
  const review = await terminal.recoveryInspect();
  assert.equal(review.transactions.length, 1);
  await terminal.recoveryResolve(review.transactions[0].id, review.revision, action);
  const status = await terminal.refreshStatus();
  assert.deepEqual(status.shells, action === 'keep-current' ? ['zsh', 'bash'] : []);
  assert.equal(readFileSync(bash, 'utf8').includes('SwapDesk'), action === 'keep-current');
  assert.equal(JSON.parse(readFileSync(terminal.configFile, 'utf8')).providers.codex, '/fixture/later');
  await terminal.shutdown(); appendFileSync(zsh, '# user edit\n');
  restart = new TerminalIntegration(home, directory, process.execPath, entry);
  await restart.sync({ codex: '/fixture/later' });
  assert.equal((await restart.recoveryInspect()).transactions.length, 0);
  await restart.uninstall();
  assert.equal(readFileSync(bash, 'utf8'), '# bash\n');
  assert.equal(existsSync(join(home, '.bash_profile')), false);
  assert.equal(readFileSync(zsh, 'utf8'), '# zsh\n' + (action === 'restore-original' ? '# late\n' : '') + '# user edit\n');
});

test('two late writes require separate choices and the first applied choice returns a fresh snapshot', async t => {
  const { controller, home } = controllerFixture(t);
  const old = ['.zshrc', '.bashrc'].map(name => {
    const path = join(home, name); writeFileSync(path, '# before\n'); return openSync(path, 'a');
  });
  t.after(() => old.forEach(closeSync));
  for (const shell of ['zsh', 'bash']) await controller.invoke({ type: 'terminal.install', shell });
  for (const fd of old) { writeSync(fd, '# late\n'); fsyncSync(fd); }
  const first = await controller.terminalIntegration.recoveryInspect();
  assert.equal(first.transactions.length, 2);
  const target = first.transactions.find(record => record.files.some(file => file.path.endsWith('.bashrc')))!;
  const next = await controller.invoke({ type: 'terminal.recovery.resolve', id: target.id, revision: first.revision, action: 'restore-original' }) as Snapshot;
  assert.equal(next.terminalIntegration.recoveryRequired, true);
  const remaining = await controller.terminalIntegration.recoveryInspect();
  assert.equal(remaining.transactions.length, 1);
  assert.notEqual(remaining.transactions[0].id, target.id);
  await controller.terminalIntegration.recoveryResolve(remaining.transactions[0].id, remaining.revision, 'keep-current');
  assert.equal((await controller.terminalIntegration.recoveryInspect()).transactions.length, 0);
});

test('Finder files do not block separation or recovery and unfinished launch records keep their writer lock', async t => {
  t.after(() => terminal.shutdown());
  const home = realpathSync(temporary(t)), directory = join(home, '.swapdesk');
  const terminal = new TerminalIntegration(home, directory, process.execPath, entry);
  await terminal.install('zsh', {});
  const routing = new TerminalRouting(directory), runs = join(directory, 'terminal-runs');
  const transactions = join(directory, 'terminal-recovery/transactions');
  const extra = [join(runs, '.DS_Store'), join(transactions, '.DS_Store')];
  for (const file of extra) writeFileSync(file, 'finder');
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  const temporaryRun = join(runs, randomUUID() + '.json.' + randomUUID() + '.tmp');
  const writer = openSync(temporaryRun, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | exclusiveStagingLock, 0o600);
  const record = JSON.stringify({ version: 1, pid: dead.pid, startedAt: Date.now(), birth: 'fixture', provider: 'codex' });
  try {
    writeSync(writer, record);
    assert.equal((await terminal.inspectRuns())[0].status, 'unknown');
    assert.equal(existsSync(temporaryRun), true);
  } finally { closeSync(writer); }
  assert.deepEqual(await terminal.inspectRuns(), []);
  assert.equal(existsSync(temporaryRun), false);
  const active = routing.admit('codex');
  const exited = join(runs, randomUUID() + '.json'); writeFileSync(exited, record, { mode: 0o600 });
  await terminal.sync({});
  assert.equal(existsSync(exited), false);
  assert.equal((await terminal.inspectRuns())[0].status, 'active'); active.release();
  assertTerminalRecoveryReady(directory);
  assert.equal((await terminal.recoveryInspect()).transactions.length, 0);
  for (const file of extra) {
    assert.equal(readFileSync(file, 'utf8'), 'finder');
    unlinkSync(file); symlinkSync(entry, file);
  }
  assert.equal((await terminal.inspectRuns())[0].status, 'unknown');
  assert.throws(() => assertTerminalRecoveryReady(directory)); await assert.rejects(terminal.recoveryInspect());
});

test('copied standalone account command uses the Node installation that passed the CLI check', async t => {
  const { controller, codex, home, copied } = controllerFixture(t);
  const bin = join(home, "fixture's npm bin"), binary = join(bin, 'codex');
  mkdirSync(bin); symlinkSync(process.execPath, join(bin, 'node'));
  writeFileSync(binary, identityCliFixture([codex], 'console.log(process.env.CODEX_HOME);').replace('#!' + process.execPath, '#!/usr/bin/env node'), { mode: 0o700 });
  controller.store.commit({ settings: { ...controller.store.state.settings, codexPath: binary } });
  await controller.invoke({ type: 'cli.refresh' });
  const preview = await controller.invoke({ type: 'separation.inspect' }) as CliSeparationInspection;
  const detached = await controller.invoke({ type: 'separation.apply', revision: preview.revision }) as Snapshot;
  assert.equal(detached.cliSeparation.status, 'detached');
  await controller.invoke({ type: 'separation.copyCommand', id: codex.id });
  const result = spawnSync('/bin/bash', ['--noprofile', '--norc', '-c', copied()], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
  assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout.trim(), codex.directory);
});

test('selecting an account rechecks a stable CLI whose delegated target stopped working', async t => {
  const { controller, home, binary, codex, directory } = controllerFixture(t);
  const wrapper = join(home, 'wrapper');
  writeFileSync(wrapper, '#!/bin/sh\nexec ' + shellQuote(binary) + ' "$@"\n', { mode: 0o700 });
  controller.store.commit({ settings: { ...controller.store.state.settings, codexPath: wrapper } });
  await controller.invoke({ type: 'terminal.install', shell: 'zsh' });
  await controller.invoke({ type: 'terminal.native' });
  writeFileSync(binary, '#!/bin/sh\nexit 1\n');
  const later = Date.now() + 10_001; t.mock.method(Date, 'now', () => later);
  await assert.rejects(controller.invoke({ type: 'terminal.select', id: codex.id }));
  assert.equal(terminalRoutingSelection(directory, 'codex'), 'native');
});

for (const shell of ['bash', 'zsh'] as const) test(`copied activation switches an already-open native ${shell} to the managed path`, { timeout: 30_000 }, async t => {
  const { controller, home, codex, copied, binary, directory } = controllerFixture(t);
  const codexPath = join(home, 'codex'), claudePath = join(home, 'claude');
  for (const path of [codexPath, claudePath]) writeFileSync(path, readFileSync(binary), { mode: 0o700 });
  controller.store.commit({ settings: { ...controller.store.state.settings, codexPath, claudePath } });
  await controller.invoke({ type: 'terminal.install', shell });
  await controller.invoke({ type: 'terminal.native' });
  const child = spawn('/bin/' + shell, shell === 'bash' ? ['--noprofile', '--norc'] : ['-f'], {
    cwd: home, env: { PATH: home + ':/usr/bin:/bin', ZDOTDIR: home }, stdio: 'pipe',
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  child.stdin.write('source .' + shell + 'rc\ncommand -v codex\n');
  assert.equal((await lines.next()).value, codexPath);
  const selection = await controller.invoke({ type: 'terminal.select', id: codex.id }) as Snapshot;
  assert.equal(selection.terminalIntegration.routingByProvider?.codex, 'managed');
  await controller.invoke({ type: 'terminal.copyActivation', shell });
  const done = once(child, 'close');
  child.stdin.end(copied() + '\ncommand -v codex\n');
  assert.equal((await lines.next()).value, join(directory, 'bin/codex'));
  assert.equal((await done)[0], 0);
});
