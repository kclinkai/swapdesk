// CLI regression fixtures explicitly use the existing Korean locale.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, realpathSync, symlinkSync, linkSync, lstatSync, unlinkSync, renameSync, rmSync, statSync, readdirSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, resolve, dirname } from 'node:path';
import childProcess, { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import * as pty from 'node-pty';
import { TerminalIntegration, shellQuote } from '../electron/terminal-integration';
import { Controller } from '../electron/controller';

test('modified managed blocks retain registered status so users can restore and uninstall', async t => {
  const home = temporary(t), directory = join(home, '.swapdesk'), rc = join(home, '.zshrc'); mkdirSync(directory); writeFileSync(rc, '# owned user setting\n');
  const integration = terminal(home, directory, process.execPath, resolve('dist-electron/launcher.cjs')); await integration.install('zsh', {});
  const good = readFileSync(rc); writeFileSync(rc, good.toString().replace(/# >>> SwapDesk[^\n]*/, '$&\n# owned block edit'));
  const failed = (await integration.refreshStatus()); assert.equal(failed.installed, false); assert.equal(failed.registered, true); assert.ok(failed.error);
  await assert.rejects(() => integration.uninstall()); writeFileSync(rc, Buffer.concat([good, Buffer.from('# later user setting\n')]));
  await integration.uninstall(); assert.equal((await integration.refreshStatus()).registered, false); assert.equal(readFileSync(rc, 'utf8'), '# owned user setting\n# later user setting\n');
});
import { Store } from '../electron/store';
import { findCli } from '../electron/runtime';
import { account, readStoredState, removeAccount, temporary, writeFileWithMode } from './helpers';
import { prepareAccountRemoval } from '../shared/account-removal';
import { identityCliFixture } from './fixtures/identity-cli';
import { editIntegrationFiles, TerminalFileNative } from '../electron/integration-files';
import { exclusiveStagingLock } from '../electron/staging-files';
import { TerminalRouting, terminalRoutingSelection } from '../electron/terminal-routing';
import type { StateFileOperations } from '../electron/state-file';
import type { Account, ManagedSession, Provider, Snapshot } from '../shared/types';
import { localizeMessage } from '../shared/localization';
import { projectUnavailable } from '../shared/operation-error';

function terminal(...args: ConstructorParameters<typeof TerminalIntegration>) {
  const binary = process.env.SWAPDESK_TERMINAL_NATIVE_TEST;
  return new TerminalIntegration(args[0], args[1], args[2], args[3], { ...(binary ? { native: new TerminalFileNative(binary) } : {}), ...args[4] });
}

function changeActivation(t: Parameters<typeof temporary>[0], integration: TerminalIntegration) {
  const activation = integration.activation.bind(integration);
  return t.mock.method(integration, 'activation', (shell: Parameters<TerminalIntegration['activation']>[0]) => `${activation(shell)}\n# updated owned activation`);
}

const selectionHost = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {}, copyText: async (_text: string) => {}, readText: async () => '' };
async function selectionFixture(t: Parameters<typeof temporary>[0], install = true) {
  let controller!: Controller;
  t.after(() => controller.shutdown());
  const home = temporary(t), directory = join(home, '.swapdesk'), fixture = resolve('tests/fixtures/fake-cli.mjs');
  controller = new Controller(home, directory, selectionHost, () => {});
  const first = account(home, { provider: 'codex', name: 'First' }), next = account(home, { provider: 'codex', name: 'Next' });
  controller.store.commit({ accounts: [first, next], active: { codex: first.id }, settings: { ...controller.store.state.settings, claudePath: fixture, codexPath: fixture } });
  if (install) { await controller.invoke({ type: 'terminal.install', shell: 'zsh' }); await controller.invoke({ type: 'terminal.native' }); }
  return { controller, home, directory, first, next };
}

async function firstAccountFixture(t: Parameters<typeof temporary>[0]) {
  let controller!: Controller;
  t.after(() => controller.shutdown());
  const home = temporary(t), directory = join(home, '.swapdesk'), fixture = resolve('tests/fixtures/fake-cli.mjs');
  const open = () => controller = new Controller(home, directory, selectionHost, () => {});
  open().store.commit({ settings: { ...controller.store.state.settings, claudePath: fixture, codexPath: fixture } });
  await controller.invoke({ type: 'terminal.install', shell: 'zsh' });
  const signIn = async (provider: Provider, name: string) => {
    const added = await controller.invoke({ type: 'account.add', provider, name }) as Account;
    const login = await controller.invoke({ type: 'account.login', id: added.id }) as ManagedSession, deadline = Date.now() + 10_000;
    while (login.loginState !== 'complete' || controller['pending'].size) { assert.ok(Date.now() < deadline, login.error); await delay(5); }
    return added;
  };
  const run = (provider: Provider, ...args: string[]) => spawnSync(join(directory, 'bin', provider), args, { cwd: home, env: { ...process.env, HOME: home }, encoding: 'utf8', timeout: 15000 });
  return { home, directory, signIn, run, route: (provider: Provider) => terminalRoutingSelection(directory, provider), current: () => controller,
    restart: async () => { await controller.shutdown(); await open().init(); } };
}

for (const provider of ['claude', 'codex'] as const) test(`the first ${provider} account uses the terminal integration that was turned on before it`, async t => {
  const { signIn, run, route, current, restart } = await firstAccountFixture(t), other = provider === 'codex' ? 'claude' : 'codex';
  assert.equal(route(provider), 'native');
  // Without an account, the terminal command stays the original CLI and can continue its own conversations.
  const waiting = run(provider, ...(provider === 'codex' ? ['resume', '--version'] : ['--resume', '--version']));
  assert.equal(waiting.status, 0, waiting.stderr); assert.equal(waiting.stderr, '');
  await restart();
  const first = await signIn(provider, 'First');
  assert.equal(route(provider), 'managed'); assert.equal(route(other), 'native');
  assert.equal(current().snapshot().terminalIntegration.routingByProvider?.[provider], 'managed');
  // The default CLI that follows the removal of the last account is not a choice either.
  await removeAccount(current(), first.id);
  assert.equal(route(provider), 'native');
  const second = await signIn(provider, 'Second');
  assert.equal(route(provider), 'managed');
  await current().invoke({ type: 'terminal.native', provider });
  await removeAccount(current(), second.id);
  const third = await signIn(provider, 'Third');
  assert.equal(current().store.state.active[provider], third.id); assert.equal(route(provider), 'native');
});

for (const [choice, choose] of [
  ['in the app', async ({ current }) => { await current().invoke({ type: 'terminal.native', provider: 'codex' }); }],
  ['in a terminal', async ({ directory }) => { const result = spawnSync(join(directory, 'bin/swapdesk-native'), ['--disable', 'codex'], { encoding: 'utf8' }); assert.equal(result.status, 0, result.stderr); }],
  ['when the default account was removed and another was not chosen', async ({ signIn, current }) => {
    const removed = await signIn('codex', 'Removed'); await current().invoke({ type: 'account.add', provider: 'codex', name: 'Other' });
    await removeAccount(current(), removed.id);
  }],
  // An earlier version recorded a chosen default CLI and a service without an account alike.
  ['by an earlier version', async ({ directory }) => { writeFileSync(join(directory, 'terminal-routing-codex'), `native\n${resolve('tests/fixtures/fake-cli.mjs')}\n`); }],
] as [string, (fixture: Awaited<ReturnType<typeof firstAccountFixture>>) => Promise<void>][]) test(`the first account keeps the default CLI recorded ${choice}`, async t => {
  const fixture = await firstAccountFixture(t), { signIn, route, current, restart } = fixture;
  await choose(fixture); await restart();
  const first = await signIn('codex', 'First');
  assert.equal(current().store.state.active.codex, first.id); assert.equal(route('codex'), 'native');
  await current().invoke({ type: 'terminal.select', id: first.id });
  assert.equal(route('codex'), 'managed');
});

test('a login completes when its terminal command cannot be turned on', async t => {
  const { directory, signIn, route, current } = await firstAccountFixture(t);
  appendFileSync(join(directory, 'bin/codex'), '# user edit\n');
  const first = await signIn('codex', 'First');
  assert.equal(first.auth, 'connected'); assert.equal(route('codex'), 'native');
  const [reported] = current().store.state.activities.filter(({ level }) => level === 'error');
  assert.equal(reported.title, '터미널 연동을 확인해 주세요.'); assert.equal(reported.accountId, first.id); assert.ok(reported.detail);
});

test('a copied Codex command cannot start while cleanup awaits a deletion reply', async t => {
  const { controller, directory, first, home } = await selectionFixture(t);
  const cli = join(home, 'work.cjs');
  first.identity = 'owned-work';
  writeFileSync(cli, identityCliFixture([first], "console.log('Owned Codex started');"), { mode: 0o700 });
  controller.store.commit({ settings: { ...controller.store.state.settings, language: 'ko', codexPath: cli } });
  const run = () => spawnSync(process.execPath, [
    resolve('dist-electron/launcher.cjs'), join(directory, 'terminal.json'), 'codex',
    '--swapdesk-once', '--swapdesk-account', first.id, '--relay-fixture-profile',
  ], { cwd: home, env: { PATH: dirname(process.execPath) + ':/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: process.env.TMPDIR, SWAPDESK_LANGUAGE: 'ko' }, encoding: 'utf8', timeout: 15000 });
  const fd = fs.openSync(join(directory, 'codex-cleanup.lock'), fs.constants.O_RDONLY | fs.constants.O_CREAT |
    exclusiveStagingLock | fs.constants.O_NONBLOCK, 0o600);
  try {
    const blocked = run();
    assert.equal(blocked.status, 1, blocked.stderr);
    assert.match(blocked.stderr, /대화 파일을 정리/);
    assert.equal(blocked.stdout, '');
    assert.deepEqual(readdirSync(join(directory, 'terminal-runs')), []);
  } finally { fs.closeSync(fd); }
  const ready = run();
  assert.equal(ready.status, 0, ready.stderr);
  assert.match(ready.stdout, /Owned Codex started/);
});

test('CLI path application keeps failed terminal sync pending across restart and retries the saved path', async t => {
  let restarted: Controller | undefined; t.after(() => restarted?.shutdown());
  const { controller, home, directory } = await selectionFixture(t);
  const binary = join(home, '.nvm/versions/node/v24.22.1/bin/codex');
  mkdirSync(dirname(binary), { recursive: true }); symlinkSync(resolve('tests/fixtures/fake-cli.mjs'), binary);
  const launcher = join(directory, 'bin/codex'), original = readFileSync(launcher), config = readFileSync(join(directory, 'terminal.json'));
  const changed = Buffer.concat([original, Buffer.from('# user edit\n')]); writeFileSync(launcher, changed);
  const failed = await controller.invoke({ type: 'settings.update', settings: { codexPath: binary }, expected: { codexPath: controller.store.state.settings.codexPath } }) as Snapshot;
  assert.equal(failed.settings.codexPath, binary);
  assert.deepEqual(failed.settingsApplication?.pending, { codexPath: binary });
  assert.ok(failed.settingsApplication?.error);
  assert.deepEqual(readStoredState(directory).settingsApplication, failed.settingsApplication);
  assert.deepEqual(readFileSync(join(directory, 'terminal.json')), config);
  assert.deepEqual(readFileSync(launcher), changed);
  await controller.shutdown();
  restarted = new Controller(home, directory, selectionHost, () => {});
  await restarted.init();
  assert.deepEqual(restarted.snapshot().settingsApplication?.pending, { codexPath: binary });
  writeFileSync(launcher, original);
  const retried = await restarted.invoke({ type: 'settings.update', settings: {} }) as Snapshot;
  assert.equal(retried.settingsApplication, undefined);
  assert.equal(readStoredState(directory).settingsApplication, undefined);
  assert.equal(JSON.parse(readFileSync(join(directory, 'terminal.json'), 'utf8')).providers.codex, binary);
  assert.equal(readFileSync(join(directory, 'terminal-routing-codex'), 'utf8'), `native\n${binary}\n`);
  const installed = await restarted.invoke({ type: 'terminal.install', shell: 'zsh' }) as Snapshot;
  assert.equal(installed.terminalIntegration.routing, 'native');
  assert.equal(readFileSync(join(directory, 'terminal-routing-codex'), 'utf8'), `native\n${binary}\n`);
  const result = spawnSync(join(directory, 'bin/codex'), ['--version'], { env: { ...process.env, HOME: home }, encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /SwapDesk test CLI/);
});

test('a copied conversation command starts in its project folder and is refused when that folder is gone', async t => {
  t.after(() => controller.shutdown());
  const home = temporary(t), directory = join(home, '.swapdesk'), nativeId = randomUUID(), a = account(home, { provider: 'codex', identity: 'owned', name: 'Owned' });
  const binary = join(home, 'owned-cli.cjs');
  writeFileSync(binary, identityCliFixture([a], 'console.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }));'), { mode: 0o700 });
  let copied = '';
  const controller = new Controller(home, directory, { ...selectionHost, copyText: async text => { copied = text; } }, () => {});
  controller.store.commit({ accounts: [a], settings: { ...controller.store.state.settings, codexPath: binary, claudePath: binary } });
  const copy = (cwd: string) => controller.invoke({ type: 'terminal.copyCommand', id: a.id, resume: true, sourceId: a.id, nativeId, cwd });
  for (const name of ['two words', `it's "$HOME" \`id\` & ; #1`, '-프로젝트 é', 'line\nbreak']) {
    const folder = join(realpathSync(home), name); mkdirSync(folder);
    await copy(folder);
    // Only the folder change is checked here, so the CLI itself is left out.
    const [change, rest] = copied.split(/ && (?=[^&]*--swapdesk-once)/);
    assert.match(rest, new RegExp(`--swapdesk-source-account '${a.id}' resume '${nativeId}'$`));
    const shown = spawnSync('/bin/sh', ['-c', `${change} && pwd`], { cwd: home, encoding: 'utf8' });
    assert.equal(shown.stdout, folder + '\n', shown.stderr);
  }
  const gone = join(realpathSync(home), 'two words'); rmSync(gone, { recursive: true }); copied = '';
  await assert.rejects(copy(gone), (error: Error) => error.message === projectUnavailable);
  symlinkSync(home, gone); await assert.rejects(copy(gone), (error: Error) => error.message === projectUnavailable);
  assert.equal(copied, '');
  await assert.rejects(controller.invoke({ type: 'terminal.copyCommand', id: a.id, cwd: home }));
});

for (const provider of ['claude', 'codex'] as const) test(`public ${provider} account selection survives ordinary restart for bare and copied commands`, async t => {
  const home = temporary(t), directory = join(home, '.swapdesk'), rc = join(home, '.zshrc'), nativeDefault = join(home, 'native-default');
  mkdirSync(nativeDefault); writeFileWithMode(rc, '# owned shell settings\n', 0o640);
  const otherProvider = provider === 'codex' ? 'claude' : 'codex';
  const first = account(home, { provider, identity: 'owned-first', name: 'First' }), next = account(home, { provider, identity: 'owned-next', name: 'Next' }), other = account(home, { provider: otherProvider, identity: 'owned-other', name: 'Other provider' });
  const binary = join(home, 'owned-cli.cjs');
  writeFileSync(binary, identityCliFixture([first, next, other], 'console.log(JSON.stringify({ profile: process.env.CODEX_HOME || process.env.CLAUDE_CONFIG_DIR }));'), { mode: 0o700 });
  let copied = '', controller = new Controller(home, directory, { ...selectionHost, copyText: async text => { copied = text; } }, () => {});
  t.after(() => controller.shutdown());
  controller.store.commit({ accounts: [first, next, other], active: { [provider]: first.id }, settings: { ...controller.store.state.settings, claudePath: binary, codexPath: binary, accountBanner: false, unifiedStatusline: false } });
  await controller.invoke({ type: 'terminal.install', shell: 'zsh' }); const installedRc = readFileSync(rc);
  await controller.shutdown();
  controller = new Controller(home, directory, { ...selectionHost, copyText: async text => { copied = text; } }, () => {});
  await controller.init();
  assert.equal(terminalRoutingSelection(directory, provider), 'managed');
  const env = { ...process.env, HOME: home, CODEX_HOME: nativeDefault, CLAUDE_CONFIG_DIR: nativeDefault };
  const restored = spawnSync(join(directory, 'bin', provider), ['--relay-fixture-profile'], { cwd: home, env, encoding: 'utf8', timeout: 15000 });
  assert.equal(restored.status, 0, restored.stderr); assert.equal(JSON.parse(restored.stdout).profile, first.directory);
  const otherRoute = readFileSync(join(directory, `terminal-routing-${otherProvider}`));
  await controller.invoke({ type: 'terminal.copyCommand', id: next.id });
  assert.equal(terminalRoutingSelection(directory, provider), 'managed');
  await controller.invoke({ type: 'terminal.select', id: next.id });
  assert.equal(terminalRoutingSelection(directory, provider), 'managed');
  assert.deepEqual(readFileSync(join(directory, `terminal-routing-${otherProvider}`)), otherRoute);
  assert.equal(readStoredState(directory).active[provider], next.id);
  assert.deepEqual(readFileSync(rc), installedRc); assert.equal(statSync(rc).mode & 0o777, 0o640);
  const bare = spawnSync(join(directory, 'bin', provider), ['--relay-fixture-profile'], { cwd: home, env, encoding: 'utf8', timeout: 15000 });
  assert.equal(bare.status, 0, bare.stderr); assert.equal(JSON.parse(bare.stdout).profile, next.directory);
  await controller.invoke({ type: 'terminal.copyCommand', id: next.id });
  const explicit = spawnSync('/bin/sh', ['-c', `${copied} --relay-fixture-profile`], { cwd: home, env, encoding: 'utf8', timeout: 15000 });
  assert.equal(explicit.status, 0, explicit.stderr); assert.equal(JSON.parse(explicit.stdout).profile, next.directory);
  const refused = spawnSync(join(directory, 'bin/swapdesk-native'), [provider, '--swapdesk-account', next.id], { cwd: home, env, encoding: 'utf8', timeout: 5000 });
  assert.equal(refused.status, 2); assert.match(refused.stderr, /account-specific options cannot use native routing/);
  await controller.invoke({ type: 'terminal.select', id: other.id });
  await controller.terminalIntegration.nativeRouting([provider]);
  const otherManagedRoute = readFileSync(join(directory, `terminal-routing-${otherProvider}`));
  await controller.invoke({ type: 'terminal.select', id: next.id });
  assert.equal(terminalRoutingSelection(directory, provider), 'managed'); assert.equal(terminalRoutingSelection(directory, otherProvider), 'managed');
  assert.deepEqual(readFileSync(join(directory, `terminal-routing-${otherProvider}`)), otherManagedRoute);
  await controller.shutdown();
  assert.equal(terminalRoutingSelection(directory, provider), 'native');
  const native = spawnSync(join(directory, 'bin', provider), ['--relay-fixture-profile'], { cwd: home, env, encoding: 'utf8', timeout: 5000 });
  assert.equal(native.status, 0, native.stderr); assert.equal(JSON.parse(native.stdout).profile, nativeDefault);
  assert.deepEqual(readFileSync(rc), installedRc);
});

for (const provider of ['claude', 'codex'] as const) test(`removing the default ${provider} account never leaves its terminal command without an account`, async t => {
  let controller: Controller;
  const home = temporary(t, () => controller.shutdown()), directory = join(home, '.swapdesk'), nativeDefault = join(home, 'native-default'); mkdirSync(nativeDefault); writeFileSync(join(home, '.zshrc'), '');
  const otherProvider = provider === 'codex' ? 'claude' : 'codex';
  const [first, next, last] = ['first', 'next', 'last'].map(name => account(home, { provider, identity: `owned-${name}`, name })), other = account(home, { provider: otherProvider, identity: 'owned-other', name: 'Other provider' });
  const binary = join(home, 'owned-cli.cjs');
  writeFileSync(binary, identityCliFixture([first, next, last, other], 'console.log(JSON.stringify({ profile: process.env.CODEX_HOME || process.env.CLAUDE_CONFIG_DIR }));'), { mode: 0o700 });
  controller = new Controller(home, directory, selectionHost, () => {});
  controller.store.commit({ accounts: [first, next, last, other], active: { [provider]: first.id, [otherProvider]: other.id }, settings: { ...controller.store.state.settings, claudePath: binary, codexPath: binary, accountBanner: false, unifiedStatusline: false } });
  await controller.invoke({ type: 'terminal.install', shell: 'zsh' });
  // A failed route must not fall back to a CLI that this Mac has installed.
  const tools = join(home, 'tools'); mkdirSync(tools); symlinkSync(process.execPath, join(tools, 'node'));
  const profile = (name = provider as string) => {
    const result = spawnSync(join(directory, 'bin', name), ['--relay-fixture-profile'], { cwd: home, env: { ...process.env, PATH: `${tools}:/usr/bin:/bin`, HOME: home, CODEX_HOME: nativeDefault, CLAUDE_CONFIG_DIR: nativeDefault }, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout).profile;
  };
  const remove = async (id: string, nextDefault?: string) => controller.invoke({ ...(await prepareAccountRemoval(controller.store.state, id)).command, ...(nextDefault && { nextDefault }) });
  assert.equal(profile(), first.directory);

  await assert.rejects(remove(first.id, other.id), /같은 서비스/); await assert.rejects(remove(first.id, first.id), /같은 서비스/);
  controller.store.commitAccount(next, { ...next, auth: 'signed-out' });
  await assert.rejects(remove(first.id, next.id)); assert.ok(controller.store.state.accounts.some(item => item.id === first.id)); assert.equal(profile(), first.directory);
  controller.store.commitAccount(controller.store.state.accounts[1], { ...next, auth: 'connected' });
  await remove(first.id, next.id); assert.equal(controller.store.state.active[provider], next.id); assert.equal(profile(), next.directory);

  // Without a choice, no other account takes over. Only this service returns to its original CLI.
  await remove(next.id); assert.equal(controller.store.state.active[provider], undefined); assert.equal(profile(), nativeDefault);
  assert.equal(profile(otherProvider), other.directory); assert.equal(terminalRoutingSelection(directory, otherProvider), 'managed');
  await controller.invoke({ type: 'terminal.select', id: last.id }); await remove(last.id); assert.equal(profile(), nativeDefault);

  // An earlier version kept the route of a removed default account.
  new TerminalRouting(directory).setMode('managed', [provider]); assert.equal(terminalRoutingSelection(directory, provider), 'managed');
  await controller.shutdown();
  controller = new Controller(home, directory, selectionHost, () => {}); await controller.init();
  assert.equal(profile(), nativeDefault); assert.equal(profile(otherProvider), other.directory);
});

test('public account selection without terminal installation only persists the selected account', async t => {
  const { controller, directory, next } = await selectionFixture(t, false);
  await controller.init();
  const before = readFileSync(join(directory, 'terminal-routing-codex'));
  await controller.invoke({ type: 'terminal.select', id: next.id });
  assert.equal(readStoredState(directory).active.codex, next.id);
  assert.deepEqual(readFileSync(join(directory, 'terminal-routing-codex')), before);
  assert.equal(existsSync(join(directory, 'terminal.json')), false);
});

for (const damaged of ['launcher', 'helper', 'shell', 'recovery'] as const) test(`public account selection refuses ${damaged} damage and preserves native routing`, async t => {
  const { controller, home, directory, first, next } = await selectionFixture(t);
  const damagedPath = damaged === 'launcher' ? join(directory, 'bin/codex') : damaged === 'helper' ? join(directory, 'bin/swapdesk-native') : damaged === 'shell' ? join(home, '.zshrc') : join(directory, 'terminal-recovery/transactions', `${randomUUID()}.intent.json`);
  writeFileSync(damagedPath, 'OWNED_DAMAGED_INPUT\n', { mode: 0o600 }); const bytes = readFileSync(damagedPath);
  await assert.rejects(controller.invoke({ type: 'terminal.select', id: next.id }));
  assert.equal(controller.snapshot().active.codex, first.id); assert.equal(readStoredState(directory).active.codex, first.id);
  assert.equal(terminalRoutingSelection(directory, 'codex'), 'native'); assert.equal(terminalRoutingSelection(directory, 'claude'), 'native');
  assert.deepEqual(readFileSync(damagedPath), bytes);
});

test('public account selection cannot expose managed routing before its durable selection succeeds', async t => {
  const { controller, directory, first, next } = await selectionFixture(t);
  const io = (controller.store as unknown as { writer: { io: StateFileOperations } }).writer.io, fsync = io.fsyncSync;
  let attempted = false;
  io.fsyncSync = () => { attempted = true; assert.equal(terminalRoutingSelection(directory, 'codex'), 'native'); throw new Error('controlled selection fsync failure'); };
  try { await assert.rejects(controller.invoke({ type: 'terminal.select', id: next.id })); }
  finally { io.fsyncSync = fsync; }
  assert.equal(attempted, true); assert.equal(controller.snapshot().active.codex, first.id); assert.equal(readStoredState(directory).active.codex, first.id);
  assert.equal(terminalRoutingSelection(directory, 'codex'), 'native');
});

test('account selection rechecks the shell file and the launcher after the CLI probe', async t => {
  const { controller, home, directory, first, next } = await selectionFixture(t);
  const shell = join(home, '.zshrc'), launcher = join(directory, 'bin/codex');
  const validator = controller as unknown as { ensureCli: (account: typeof next) => Promise<string> };
  const probe = validator.ensureCli.bind(controller);
  for (const path of [shell, launcher]) {
    const original = readFileSync(path);
    const edited = path === shell ? Buffer.from(original.toString().replace('hash -r', 'rehash')) : Buffer.concat([original, Buffer.from('# custom launcher\n')]);
    const check = t.mock.method(validator, 'ensureCli', async (account: typeof next) => {
      const binary = await probe(account);
      writeFileSync(path, edited);
      return binary;
    });
    try { await assert.rejects(controller.invoke({ type: 'terminal.select', id: next.id })); }
    finally { check.mock.restore(); }
    assert.deepEqual(readFileSync(path), edited);
    assert.equal(readStoredState(directory).active.codex, first.id);
    assert.equal(terminalRoutingSelection(directory, 'codex'), 'native');
    writeFileSync(path, original);
  }
  await controller.invoke({ type: 'terminal.select', id: next.id });
  assert.equal(readStoredState(directory).active.codex, next.id);
  assert.equal(terminalRoutingSelection(directory, 'codex'), 'managed');
});

for (const interruption of ['native', 'shutdown'] as const) test(`public account selection interrupted by ${interruption} refuses success and retains native routing`, async t => {
  const { controller, directory, next } = await selectionFixture(t);
  const refresh = controller.terminalIntegration.refreshStatus.bind(controller.terminalIntegration);
  let entered!: () => void, release!: () => void;
  const blocked = new Promise<void>(resolve => { entered = resolve; }), released = new Promise<void>(resolve => { release = resolve; });
  const mock = t.mock.method(controller.terminalIntegration, 'refreshStatus', async () => { entered(); await released; return refresh(); });
  const selection = assert.rejects(controller.invoke({ type: 'terminal.select', id: next.id }), /종료|실행 방식/);
  await blocked;
  let closing: Promise<void> | undefined;
  if (interruption === 'native') await controller.invoke({ type: 'terminal.native' }); else closing = controller.shutdown();
  assert.equal(terminalRoutingSelection(directory, 'codex'), 'native');
  release(); await selection; await closing; mock.mock.restore();
  assert.equal(terminalRoutingSelection(directory, 'codex'), 'native');
});

for (const login of ['.bash_profile', '.bash_login', '.profile'] as const) test(`Bash keeps existing ${login} startup precedence across install and uninstall`, async t => {
  const home = temporary(t), directory = join(home, '.swapdesk'), path = join(home, login), original = Buffer.from('export SWAPDESK_OWNED_LOGIN=preserved\n');
  writeFileWithMode(path, original, 0o640);
  const integration = terminal(home, directory, process.execPath, resolve('dist-electron/launcher.cjs'));
  const loginReadback = () => spawnSync('/bin/bash', ['--login', '-c', 'printf "%s" "$SWAPDESK_OWNED_LOGIN"'], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
  assert.equal(loginReadback().stdout, 'preserved'); await integration.install('bash', {});
  assert.equal(loginReadback().stdout, 'preserved');
  if (login !== '.bash_profile') assert.equal(existsSync(join(home, '.bash_profile')), false);
  assert.equal((await terminal(home, directory, process.execPath, resolve('dist-electron/launcher.cjs')).refreshStatus()).installed, true);
  await integration.uninstall(); assert.equal(loginReadback().stdout, 'preserved'); assert.deepEqual(readFileSync(path), original); assert.equal(statSync(path).mode & 0o777, 0o640);
  assert.equal(existsSync(join(home, '.bashrc')), false); assert.equal((await integration.refreshStatus()).registered, false);
});

test('native non-login Bash keeps the owned rc sentinel and reads activation only while installed', async t => {
  const home = temporary(t), directory = join(home, '.swapdesk'), rc = join(home, '.bashrc'), original = Buffer.from('export SWAPDESK_OWNED_NONLOGIN=preserved\n');
  writeFileWithMode(rc, original, 0o640);
  const readback = () => {
    const result = spawnSync('/bin/bash', ['--noprofile', '--rcfile', rc, '-ic', 'printf "%s|%s" "$SWAPDESK_OWNED_NONLOGIN" "${PATH%%:*}"'], { env: { HOME: home, PATH: '/usr/bin:/bin', TERM: 'dumb' }, encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 0, result.stderr); return result.stdout;
  };
  assert.equal(readback(), 'preserved|/usr/bin');
  const integration = terminal(home, directory, process.execPath, resolve('dist-electron/launcher.cjs')); await integration.install('bash', {});
  assert.equal(readback(), `preserved|${integration.bin}`);
  const restarted = terminal(home, directory, process.execPath, resolve('dist-electron/launcher.cjs')); assert.equal((await restarted.refreshStatus()).installed, true); await restarted.uninstall();
  assert.equal(readback(), 'preserved|/usr/bin'); assert.deepEqual(readFileSync(rc), original); assert.equal(statSync(rc).mode & 0o777, 0o640);
  assert.equal(existsSync(join(home, '.bash_profile')), false);
});

for (const alias of ['symlink', 'hardlink'] as const) test(`Bash ${alias} aliases share each published inode and preserve original bytes`, async t => {
  const home = temporary(t), directory = join(home, '.swapdesk'), rc = join(home, '.bashrc'), login = join(home, '.bash_profile'), original = Buffer.from('export SWAPDESK_OWNED_RC=preserved\n');
  writeFileWithMode(rc, original, 0o640); alias === 'symlink' ? symlinkSync(rc, login) : linkSync(rc, login);
  const inode = statSync(rc).ino, integration = terminal(home, directory, process.execPath, resolve('dist-electron/launcher.cjs'));
  await integration.install('bash', {}); assert.notEqual(statSync(rc).ino, inode); assert.equal(statSync(login).ino, statSync(rc).ino);
  assert.equal(readFileSync(rc, 'utf8').split('# >>> SwapDesk terminal integration >>>').length - 1, 1);
  assert.equal((await integration.refreshStatus()).installed, true); await integration.uninstall();
  assert.deepEqual(readFileSync(rc), original); assert.deepEqual(readFileSync(login), original); assert.equal(statSync(login).ino, statSync(rc).ino); assert.equal(statSync(rc).mode & 0o777, 0o640);
  assert.equal(lstatSync(login).isSymbolicLink(), alias === 'symlink');
});

test('reverse Bash rc-to-login symlink keeps one block and published aliases across restart', async t => {
  const home = temporary(t), directory = join(home, '.swapdesk'), login = join(home, '.bash_profile'), rc = join(home, '.bashrc'), original = Buffer.from('export SWAPDESK_OWNED_REVERSE=preserved\n');
  writeFileWithMode(login, original, 0o640); symlinkSync(login, rc); const inode = statSync(login).ino;
  const integration = terminal(home, directory, process.execPath, resolve('dist-electron/launcher.cjs')); await integration.install('bash', {});
  assert.equal(readFileSync(login, 'utf8').split('# >>> SwapDesk terminal integration >>>').length - 1, 1); assert.notEqual(statSync(login).ino, inode); assert.ok(lstatSync(rc).isSymbolicLink());
  const restarted = terminal(home, directory, process.execPath, resolve('dist-electron/launcher.cjs')); assert.equal((await restarted.refreshStatus()).installed, true); await restarted.sync({}); await restarted.uninstall();
  assert.deepEqual(readFileSync(login), original); assert.deepEqual(readFileSync(rc), original); assert.equal(statSync(rc).ino, statSync(login).ino); assert.equal(statSync(login).mode & 0o777, 0o640); assert.ok(lstatSync(rc).isSymbolicLink());
});

test('incompatible inode edits fail before changing any file', async t => {
  const home = temporary(t), one = join(home, 'one'), two = join(home, 'two'), before = Buffer.from('ORIGINAL_BYTES'); writeFileSync(one, before); linkSync(one, two);
  const inode = statSync(one).ino, write = fs.writeSync; let commits = 0, writes = 0;
  const mock = t.mock.method(fs, 'writeSync', (fd: number, ...args: any[]) => { if (fs.fstatSync(fd).ino === inode) writes++; return (write as any)(fd, ...args); }); syncBuiltinESMExports();
  try { await assert.rejects(() => editIntegrationFiles([{ path: one, content: 'one' }, { path: two, content: 'two' }], () => {}, () => { commits++; })); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(readFileSync(one), before); assert.deepEqual(readFileSync(two), before); assert.equal(commits, 0); assert.equal(writes, 0);
});

for (const conflict of ['mode', 'managed ownership'] as const) test(`incompatible inode ${conflict} refuses matching bytes before any write or commit`, async t => {
  const home = temporary(t), one = join(home, 'one'), two = join(home, 'two'), before = Buffer.from('ORIGINAL_BYTES'); writeFileWithMode(one, before, 0o640); linkSync(one, two);
  const inode = statSync(one).ino, write = fs.writeSync; let writes = 0, commits = 0;
  const mock = t.mock.method(fs, 'writeSync', (fd: number, ...args: any[]) => { if (fs.fstatSync(fd).ino === inode) writes++; return (write as any)(fd, ...args); }); syncBuiltinESMExports();
  try {
    await assert.rejects(() => editIntegrationFiles([
      { path: one, content: 'MATCHING_NEW_BYTES', mode: 0o600, ...(conflict === 'managed ownership' ? { managed: true, expected: before.toString('utf8') } : {}) },
      { path: two, content: 'MATCHING_NEW_BYTES', mode: conflict === 'mode' ? 0o700 : 0o600 },
    ], () => {}, () => { commits++; }));
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(writes, 0); assert.equal(commits, 0); assert.deepEqual(readFileSync(one), before); assert.deepEqual(readFileSync(two), before); assert.equal(statSync(one).ino, inode); assert.equal(statSync(one).mode & 0o777, 0o640);
});

const shellByteCases = [
  ['latin1', Buffer.from('2320636166e90a', 'hex')], ['invalid', Buffer.from([0xff, 0xfe, 0x0a, 0x23, 0x80])],
  ['utf8', Buffer.from('# 한글 원문\n')], ['crlf', Buffer.from('# original\r\nexport OWNED=1\r\n')],
  ['bom-crlf', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# original\r\n')])],
  ['no-final-newline', Buffer.from('# original')], ['empty', Buffer.alloc(0)], ['bom-only', Buffer.from([0xef, 0xbb, 0xbf])],
] as const;
for (const [kind, original] of shellByteCases) test(`${kind} rc bytes and mode roundtrip through restart, sync and uninstall`, async t => {
  const home = temporary(t), directory = join(home, '.swapdesk'), path = join(home, '.zshrc'); writeFileWithMode(path, original, 0o640);
  let integration = terminal(home, directory, process.execPath, resolve('dist-electron/launcher.cjs')); await integration.install('zsh', {});
  assert.equal((await integration.refreshStatus()).installed, true);
  integration = terminal(home, directory, process.execPath, resolve('dist-electron/launcher.cjs')); assert.equal((await integration.refreshStatus()).installed, true);
  await integration.sync({}); await integration.install('zsh', {}); await integration.uninstall();
  assert.deepEqual(readFileSync(path), original); assert.equal(statSync(path).mode & 0o777, 0o640); assert.equal((await integration.refreshStatus()).registered, false);
});

for (const [kind, original] of [
  ['non-UTF8', Buffer.from('2320636166e90a', 'hex')],
  ['BOM-CRLF-invalid-EOF', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('2320636166e90d0a232080', 'hex')])],
] as const) test(`public select preserves ${kind} rc bytes through durable selection, restart and uninstall`, async t => {
  const home = temporary(t), directory = join(home, '.swapdesk'), rc = join(home, '.zshrc'); writeFileWithMode(rc, original, 0o640);
  const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {}, copyText: async () => {}, readText: async () => '' };
  const controller = new Controller(home, directory, host, () => {}); t.after(() => controller.devices.close());
  const first = account(home), next = account(home, { name: 'Next selected' }), fixture = resolve('tests/fixtures/fake-cli.mjs');
  controller.store.state.accounts.push(first, next); controller.store.state.active.claude = first.id;
  controller.store.state.settings.claudePath = fixture; controller.store.state.settings.codexPath = fixture; controller.store.save();
  await controller.invoke({ type: 'terminal.install', shell: 'zsh' }); const installed = readFileSync(rc);
  await controller.invoke({ type: 'terminal.select', id: next.id });
  assert.equal(controller.snapshot().active.claude, next.id); assert.equal(readStoredState(directory).active.claude, next.id); assert.deepEqual(readFileSync(rc), installed);
  controller.devices.close();
  const restarted = new Controller(home, directory, host, () => {}); t.after(() => restarted.devices.close());
  await restarted.terminalIntegration.refreshStatus();
  assert.equal(restarted.snapshot().active.claude, next.id); assert.equal(restarted.snapshot().terminalIntegration.installed, true); assert.deepEqual(readFileSync(rc), installed);
  await restarted.invoke({ type: 'terminal.uninstall' });
  assert.deepEqual(readFileSync(rc), original); assert.equal(statSync(rc).mode & 0o777, 0o640); assert.equal(restarted.snapshot().terminalIntegration.registered, false); assert.equal(readStoredState(directory).active.claude, next.id);
});

test('new Bash files retain inode ownership through restart and stop shadowing a later profile after uninstall', async t => {
  const home = temporary(t), directory = join(home, '.swapdesk');
  let integration = terminal(home, directory, process.execPath, resolve('dist-electron/launcher.cjs')); await integration.install('bash', {});
  const stored = JSON.parse(readFileSync(integration.configFile, 'utf8'));
  for (const profile of stored.profiles) { assert.equal(profile.createdIdentity.dev, String(statSync(profile.path).dev)); assert.equal(profile.createdIdentity.ino, String(statSync(profile.path).ino)); assert.match(profile.createdIdentity.volume, /^[a-f0-9-]{36}$/); }
  writeFileSync(join(home, '.profile'), 'export SWAPDESK_OWNED_LATE=restored\n');
  integration = terminal(home, directory, process.execPath, resolve('dist-electron/launcher.cjs')); await integration.uninstall();
  assert.equal(existsSync(join(home, '.bash_profile')), false); assert.equal(existsSync(join(home, '.bashrc')), false);
  const result = spawnSync('/bin/bash', ['--login', '-c', 'printf "%s" "$SWAPDESK_OWNED_LATE"'], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
  assert.equal(result.status, 0); assert.equal(result.stdout, 'restored');
});

test('coexisting Bash login files preserve priority and lower files byte-for-byte', async t => {
  const home = temporary(t), originals = new Map(['.bash_profile', '.bash_login', '.profile'].map((name, index) => [name, Buffer.from(`export SWAPDESK_OWNED_PRIORITY=${index}\n`)]));
  for (const [name, bytes] of originals) writeFileSync(join(home, name), bytes);
  const integration = terminal(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs')); await integration.install('bash', {});
  for (const name of ['.bash_login', '.profile']) assert.deepEqual(readFileSync(join(home, name)), originals.get(name));
  const result = spawnSync('/bin/bash', ['--login', '-c', 'printf "%s" "$SWAPDESK_OWNED_PRIORITY"'], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
  assert.equal(result.status, 0); assert.equal(result.stdout, '0'); await integration.uninstall();
  for (const [name, bytes] of originals) assert.deepEqual(readFileSync(join(home, name)), bytes);
});

test('broken higher-priority Bash login link is refused with its path and without creating launchers', async t => {
  const home = temporary(t), path = join(home, '.bash_profile'), missing = join(home, 'missing'); symlinkSync(missing, path); writeFileSync(join(home, '.profile'), 'KEEP_PROFILE\n');
  const integration = terminal(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'));
  await assert.rejects(() => integration.install('bash', {}), { message: `링크가 가리키는 파일이 없습니다: ${path}. 원본을 되돌리거나 링크를 지운 뒤 다시 시도하세요.` }); assert.ok(lstatSync(path).isSymbolicLink());
  assert.equal(readFileSync(join(home, '.profile'), 'utf8'), 'KEEP_PROFILE\n'); assert.ok(!existsSync(join(home, '.bashrc'))); assert.ok(!existsSync(join(integration.bin, 'claude')));
});

test('legacy ownership is preserved conservatively and reports the remaining Bash startup files', async t => {
  const home = temporary(t), directory = join(home, '.swapdesk');
  let integration = terminal(home, directory, process.execPath, resolve('dist-electron/launcher.cjs')); await integration.install('bash', {});
  const config = JSON.parse(readFileSync(integration.configFile, 'utf8'));
  config.profiles = config.profiles.map(({ shell, path, block }: { shell: string; path: string; block: string }) => ({ shell, path, block })); writeFileSync(integration.configFile, JSON.stringify(config));
  integration = terminal(home, directory, process.execPath, resolve('dist-electron/launcher.cjs')); assert.equal((await integration.refreshStatus()).installed, true); await integration.uninstall();
  assert.equal(existsSync(join(home, '.bash_profile')), true); assert.equal(existsSync(join(home, '.bashrc')), true);
  assert.equal((await integration.refreshStatus()).registered, false); assert.match((await integration.refreshStatus()).error!, /이전.*보존/);
});

test('hardlink publication never opens the original inode for writing', async t => {
  const home = temporary(t), rc = join(home, '.bashrc'), login = join(home, '.bash_profile'); writeFileSync(rc, 'KEEP_ORIGINAL\n'); linkSync(rc, login);
  const inode = statSync(rc).ino, open = fs.openSync; let writes = 0;
  const mock = t.mock.method(fs, 'openSync', (path: fs.PathLike, flags: number | string, ...rest: any[]) => {
    const fd = open(path, flags as any, ...rest);
    if (typeof flags === 'number' && flags & fs.constants.O_RDWR && fs.fstatSync(fd).ino === inode) writes++;
    return fd;
  }); syncBuiltinESMExports();
  const integration = terminal(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'));
  try { await integration.install('bash', {}); assert.equal(writes, 0); await integration.uninstall(); assert.equal(writes, 0); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(readFileSync(rc, 'utf8'), 'KEEP_ORIGINAL\n'); assert.equal(statSync(login).ino, statSync(rc).ino); assert.notEqual(statSync(rc).ino, inode);
});

test('a replaced secondary hardlink alias is refused before writing the retained inode', async t => {
  const home = temporary(t), rc = join(home, '.bashrc'), login = join(home, '.bash_profile'); writeFileSync(rc, 'KEEP_ORIGINAL\n'); linkSync(rc, login);
  const integration = terminal(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'));
  const native = (integration as any).native as TerminalFileNative, run = native.run.bind(native); let changed = false;
  const mock = t.mock.method(native, 'run', async (args: string[], input?: Buffer) => {
    if (args[0] === 'stage' && args[4] === '.bashrc' && !changed) { changed = true; unlinkSync(login); writeFileSync(login, 'KEEP_REPLACEMENT\n'); }
    return run(args, input);
  });
  try { await assert.rejects(() => integration.install('bash', {})); }
  finally { mock.mock.restore(); }
  assert.equal(changed, true); assert.equal(readFileSync(rc, 'utf8'), 'KEEP_ORIGINAL\n'); assert.equal(readFileSync(login, 'utf8'), 'KEEP_REPLACEMENT\n'); assert.ok(!existsSync(integration.configFile));
});

test('shell mode changed after the snapshot is preserved instead of reset by installation', async t => {
  const home = temporary(t), path = join(home, '.zshrc'); writeFileSync(path, 'KEEP_ORIGINAL\n', { mode: 0o600 });
  const integration = terminal(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'));
  const native = (integration as any).native as TerminalFileNative, run = native.run.bind(native); let changed = false;
  const mock = t.mock.method(native, 'run', async (args: string[], input?: Buffer) => { if (args[0] === 'stage' && args[4] === '.zshrc' && !changed) { changed = true; fs.chmodSync(path, 0o640); } return run(args, input); });
  try { await assert.rejects(() => integration.install('zsh', {})); }
  finally { mock.mock.restore(); }
  assert.equal(readFileSync(path, 'utf8'), 'KEEP_ORIGINAL\n'); assert.equal(statSync(path).mode & 0o777, 0o640); assert.ok(!existsSync(integration.configFile));
});

test('appended user suffix keeps a separator and its invalid bytes after removing the owned block', async t => {
  const home = temporary(t), path = join(home, '.zshrc'), original = Buffer.from('# original'), suffix = Buffer.from([0x23, 0x20, 0xff, 0x0a]); writeFileSync(path, original);
  const integration = terminal(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs')); await integration.install('zsh', {});
  appendFileSync(path, suffix); await integration.uninstall(); assert.deepEqual(readFileSync(path), Buffer.concat([original, Buffer.from('\n'), suffix]));
});

test('replacing an app-created rc inode preserves the replacement path and its mode', async t => {
  const home = temporary(t), path = join(home, '.zshrc'), directory = join(home, '.swapdesk');
  const integration = terminal(home, directory, process.execPath, resolve('dist-electron/launcher.cjs')); await integration.install('zsh', {});
  const bytes = readFileSync(path); renameSync(path, `${path}-retained`); writeFileWithMode(path, bytes, 0o640); await integration.uninstall();
  assert.equal(existsSync(path), true); assert.equal(readFileSync(path).length, 0); assert.equal(statSync(path).mode & 0o777, 0o640); assert.deepEqual(readFileSync(`${path}-retained`), bytes);
});

test('inline marker text is ordinary user content and stays byte-identical', async t => {
  const home = temporary(t), path = join(home, '.zshrc'), bytes = Buffer.from('# user mentions # >>> SwapDesk terminal integration >>> in a sentence\n'); writeFileSync(path, bytes);
  const integration = terminal(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs')); await integration.install('zsh', {}); await integration.uninstall(); assert.deepEqual(readFileSync(path), bytes);
});

test('executables that the app wrote are taken over without a record, and any other file stays and is named', async t => {
  const home = temporary(t), directory = join(home, '.swapdesk'), rc = join(home, '.zshrc'), entry = resolve('dist-electron/launcher.cjs'); writeFileSync(rc, '# mine\n');
  const integration = terminal(home, directory, process.execPath, entry), files = ['claude', 'codex'].map(name => join(integration.bin, name));
  await integration.install('zsh', {}); const written = files.map(file => readFileSync(file, 'utf8'));
  // An app in another place wrote the same lines with its own paths.
  for (const contents of [written, written.map(text => text.replace(shellQuote(entry), shellQuote("/Applications/It's Old.app/launcher.cjs")))]) {
    unlinkSync(integration.configFile); files.forEach((file, index) => writeFileSync(file, contents[index]));
    await integration.install('zsh', {}); assert.equal((await integration.refreshStatus()).installed, true); assert.deepEqual(files.map(file => readFileSync(file, 'utf8')), written);
  }
  for (const recorded of [true, false]) {
    if (!recorded) unlinkSync(integration.configFile);
    const edited = written[1].replace('exit 126', 'exit 1'), before = readFileSync(rc); writeFileSync(files[1], edited);
    await assert.rejects(integration.install('zsh', {}), (error: Error) => {
      for (const language of ['ko', 'en', 'zh-CN'] as const) assert.ok(localizeMessage(error.message, language).includes(files[1]));
      assert.doesNotMatch(localizeMessage(error.message, 'en'), /[가-힣]/); return true;
    });
    assert.equal(readFileSync(files[1], 'utf8'), edited); assert.deepEqual(readFileSync(rc), before);
    renameSync(files[1], join(home, 'moved')); await integration.install('zsh', {}); assert.equal((await integration.refreshStatus()).installed, true);
  }
  await integration.uninstall(); assert.equal(readFileSync(rc, 'utf8'), '# mine\n');
  symlinkSync(join(home, 'moved'), files[0]); await assert.rejects(integration.install('zsh', {}), new RegExp(`${files[0]} 파일이 SwapDesk가 만든 실행 파일과 달라`)); assert.ok(lstatSync(files[0]).isSymbolicLink());
});

for (const malformed of ['duplicate', 'incomplete', 'edited'] as const) test(`${malformed} managed block is preserved and refused before other writes`, async t => {
  const home = temporary(t), path = join(home, '.zshrc'), integration = terminal(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs')); await integration.install('zsh', {});
  const before = readFileSync(path), saved = readFileSync(integration.configFile), launcher = readFileSync(join(integration.bin, 'claude'));
  const bad = malformed === 'duplicate' ? Buffer.concat([before, before]) : Buffer.from(before.toString('utf8').replace(malformed === 'incomplete' ? '# <<< SwapDesk terminal integration <<<' : 'hash -r', malformed === 'incomplete' ? '# USER_CHANGED_END' : '# USER_CHANGED_COMMAND'));
  writeFileSync(path, bad); await assert.rejects(() => integration.install('zsh', {}), /앱이 만든 내용과 달라/); await assert.rejects(() => integration.uninstall(), /앱이 만든 내용과 달라/);
  assert.deepEqual(readFileSync(path), bad); assert.deepEqual(readFileSync(integration.configFile), saved); assert.deepEqual(readFileSync(join(integration.bin, 'claude')), launcher);
});

// The lines that earlier versions wrote, for the home /Users/other.
const other = '/Users/other/.swapdesk/bin', earlierLines = {
  zsh: [
    `export PATH='${other}':"$PATH"\nhash -r`,
    `if '${other}/swapdesk-native' --path-needed 2>/dev/null; then\n  export PATH='${other}':"$PATH"\nelif [ -x '${other}/swapdesk-native' ] && _swapdesk_clean="$('${other}/swapdesk-native' --clean-path '${other}')"; then\n  export PATH="$_swapdesk_clean"\n  unset _swapdesk_clean\nfi\nhash -r`,
    `if [ -x '${other}/swapdesk-native' ] && _swapdesk_path="$('${other}/swapdesk-native' --activation-path '${other}')"; then\n  export PATH="$_swapdesk_path"\n  unset _swapdesk_path\nfi\nhash -r`,
  ],
  fish: [
    `fish_add_path --path --prepend --move '${other}'`,
    `if '${other}/swapdesk-native' --path-needed 2>/dev/null\n  fish_add_path --path --prepend --move '${other}'\nelse if test -x '${other}/swapdesk-native'\n  set -l _swapdesk_clean ('${other}/swapdesk-native' --clean-path '${other}'); and set -gx PATH (string split -- : "$_swapdesk_clean")\nend`,
    `if test -x '${other}/swapdesk-native'\n  set -l _swapdesk_path ('${other}/swapdesk-native' --activation-path '${other}'); and set -gx PATH (string split -- : "$_swapdesk_path")\nend`,
  ],
};
const shellBlock = (lines: string) => `# >>> SwapDesk terminal integration >>>\n${lines}\n# <<< SwapDesk terminal integration <<<\n`;

for (const shell of ['zsh', 'bash', 'fish'] as const) test(`${shell} lines that any version wrote for any home are taken over without a record`, async t => {
  const home = temporary(t), directory = join(home, '.swapdesk'), open = () => terminal(home, directory, process.execPath, resolve('dist-electron/launcher.cjs'));
  const first = open(), [path] = first.targets(shell); mkdirSync(dirname(path), { recursive: true });
  const earlier = earlierLines[shell === 'fish' ? 'fish' : 'zsh'], own = first.activation(shell), moved = own.replaceAll(join(directory, 'bin'), other);
  assert.notEqual(own, moved);
  for (const [lines, eol] of [[own, '\n'], [own, '\r\n'], [moved, '\n'], ...earlier.flatMap(text => [[text, '\n'], [text.replaceAll(other, join(directory, 'bin')), '\r\n']])]) {
    const integration = open(), before = `# before${eol}`, after = `# after${eol}`;
    writeFileSync(path, before + shellBlock(lines).replaceAll('\n', eol) + after);
    await integration.install(shell, {});
    assert.deepEqual((await integration.refreshStatus()).shells, [shell]);
    assert.equal(readFileSync(path, 'utf8'), before + shellBlock(own).trimEnd() + eol + after);
    await integration.uninstall(); assert.equal(readFileSync(path, 'utf8'), before + after);
    await integration.shutdown(); rmSync(directory, { recursive: true });
  }
});

test('lines without a record that differ in one character stay, and the message names the file, the line and what to delete', async t => {
  const home = temporary(t), path = join(home, '.zshrc'), integration = terminal(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'));
  const block = shellBlock(earlierLines.zsh[2]);
  for (const text of [block.replace('  export', '\texport'), block.replace('hash -r', 'hash -r '), block.replace('# <<<', '#  <<<'), block + block, shellBlock(earlierLines.zsh[2].replaceAll(other, '/opt/tools/bin'))]) {
    writeFileSync(path, `# one\n# two\n${text}`);
    await assert.rejects(() => integration.install('zsh', {}), (error: Error) => {
      for (const language of ['ko', 'en', 'zh-CN'] as const) {
        const message = localizeMessage(error.message, language);
        assert.ok(message.includes(path)); assert.match(message.replaceAll(path, ''), /3/);
        assert.ok(message.includes('# >>> SwapDesk terminal integration >>>') && message.includes('# <<< SwapDesk terminal integration <<<'));
        if (language !== 'ko') assert.doesNotMatch(message, /[가-힣]/);
      }
      return true;
    });
    assert.equal(readFileSync(path, 'utf8'), `# one\n# two\n${text}`); assert.equal(existsSync(join(integration.bin, 'claude')), false);
  }
  writeFileSync(path, '# one\n# two\n'); await integration.install('zsh', {}); assert.equal((await integration.refreshStatus()).installed, true);
});

test('a shell file shared between Macs follows the version of this Mac, and lines for another home wait until the integration is applied again', async t => {
  const home = temporary(t), path = join(home, '.zshrc'), integration = terminal(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'));
  await integration.install('zsh', {}); const current = readFileSync(path, 'utf8');
  for (const lines of earlierLines.zsh) {
    writeFileSync(path, shellBlock(lines.replaceAll(other, integration.bin))); await integration.sync({});
    assert.equal(readFileSync(path, 'utf8'), current); assert.equal((await integration.refreshStatus()).installed, true);
  }
  const shared = shellBlock(earlierLines.zsh[2]); writeFileSync(path, shared); await integration.sync({});
  assert.equal(readFileSync(path, 'utf8'), shared);
  const status = await integration.refreshStatus(); assert.equal(status.installed, false); assert.match(status.error!, /다시 적용/);
  await integration.install('zsh', {}); assert.equal(readFileSync(path, 'utf8'), current); assert.equal((await integration.refreshStatus()).installed, true);
  writeFileSync(path, shared); await integration.uninstall(); assert.equal(existsSync(path), false);
});

for (const moved of [false, true]) test(`a locked shell file keeps its earlier lines while the next start turns the integration on${moved ? ' for an app in another place' : ''}`, async t => {
  const home = temporary(t), directory = join(home, '.swapdesk'), path = join(home, '.zshrc'), entry = resolve('dist-electron/launcher.cjs');
  const integration = terminal(home, directory, process.execPath, entry); await integration.install('zsh', {}); await integration.install('bash', {}); await integration.shutdown();
  const saved = JSON.parse(readFileSync(integration.configFile, 'utf8')), text = shellBlock(earlierLines.zsh[2].replaceAll(other, integration.bin));
  for (const profile of saved.profiles) { writeFileSync(profile.path, text); profile.block = text.trimEnd(); }
  writeFileSync(integration.configFile, JSON.stringify(saved));
  const runtime = moved ? join(home, 'node') : process.execPath; if (moved) symlinkSync(process.execPath, runtime);
  const flag = (value: string) => assert.equal(spawnSync('/usr/bin/chflags', [value, path]).status, 0);
  flag('uchg');
  try { for (let start = 0; start < 2; start++) {
    const restarted = terminal(home, directory, runtime, entry);
    await assert.rejects(() => restarted.sync({}), (error: Error) => { assert.ok(error.message.includes(path), error.message); return true; });
    assert.equal(readFileSync(path, 'utf8'), text);
    assert.deepEqual((await restarted.refreshStatus()).shells, ['zsh', 'bash']); assert.equal(restarted.status().routing, 'managed');
    assert.ok(readFileSync(join(restarted.bin, 'claude'), 'utf8').includes(runtime));
    await restarted.shutdown();
  } } finally { flag('nouchg'); }
  const unlocked = terminal(home, directory, runtime, entry); await unlocked.sync({});
  assert.ok(readFileSync(path, 'utf8').includes(unlocked.activation('zsh'))); assert.equal(unlocked.status().routing, 'managed');
});

test('failed uninstall restores arbitrary rc bytes without encoding them', async t => {
  const home = temporary(t), path = join(home, '.zshrc'), original = Buffer.from([0x23, 0x20, 0xe9, 0xff, 0x0a]); writeFileWithMode(path, original, 0o640);
  const integration = terminal(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs')); await integration.install('zsh', {});
  const installed = readFileSync(path), saved = readFileSync(integration.configFile);
  const mock = t.mock.method(integration as any, 'save', () => { throw new Error('controlled config failure'); });
  await assert.rejects(() => integration.uninstall(), /controlled config failure/); mock.mock.restore();
  assert.deepEqual(readFileSync(path), installed); assert.deepEqual(readFileSync(integration.configFile), saved); assert.equal(statSync(path).mode & 0o777, 0o640);
  await integration.uninstall(); assert.deepEqual(readFileSync(path), original);
});

test('forged creation identity cannot delete an empty path outside supported shell targets', async t => {
  const home = temporary(t), path = join(home, 'foreign-empty'), directory = join(home, '.swapdesk'); writeFileSync(path, '');
  const integration = terminal(home, directory, process.execPath, resolve('dist-electron/launcher.cjs')); await integration.install('zsh', {});
  const config = JSON.parse(readFileSync(integration.configFile, 'utf8')); config.profiles.push({ ...config.profiles[0], path, createdIdentity: { dev: String(statSync(path).dev), ino: String(statSync(path).ino) } });
  writeFileSync(integration.configFile, JSON.stringify(config)); await integration.uninstall(); assert.equal(existsSync(path), true); assert.equal(readFileSync(path).length, 0);
});

for (const shell of ['zsh', 'bash', 'fish'] as const) for (const operation of ['install', 'uninstall'] as const) {
  test(`${operation} preserves same-inode shell edits made during failed commit for ${shell}`, async t => {
    const home = temporary(t), integration = terminal(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'));
    await integration.install(shell, {});
    if (operation === 'install') changeActivation(t, integration);
    const path = shell === 'zsh' ? join(home, '.zshrc') : shell === 'bash' ? join(home, '.bashrc') : join(home, '.config/fish/conf.d/swapdesk.fish');
    let expected: Buffer;
    t.mock.method(integration as any, 'save', () => {
      appendFileSync(path, '# USER_EDIT_DURING_COMMIT\n'); expected = readFileSync(path);
      throw new Error('controlled commit failure');
    });
    await assert.rejects(() => operation === 'install' ? integration.install(shell, {}) : integration.uninstall());
    assert.deepEqual(readFileSync(path), expected!);
  });
}

test('failed first installation preserves a concurrently edited new shell file', async t => {
  const home = temporary(t), integration = terminal(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'));
  const path = join(home, '.zshrc'); let expected: Buffer;
  t.mock.method(integration as any, 'save', () => {
    appendFileSync(path, '# USER_EDIT_NEW_FILE\n'); expected = readFileSync(path);
    throw new Error('controlled commit failure');
  });
  await assert.rejects(() => integration.install('zsh', {}));
  assert.equal(existsSync(path), true); assert.deepEqual(readFileSync(path), expected!);
});

for (const edit of ['same-length', 'mode'] as const) test(`rollback preserves concurrent shell ${edit} changes`, async t => {
  const home = temporary(t), integration = terminal(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'));
  const path = join(home, '.zshrc'); writeFileSync(path, '# owned setting\n'); await integration.install('zsh', {});
  const original = readFileSync(path), previous = statSync(path), config = readFileSync(integration.configFile), failure = new Error('controlled commit failure'); let expected: Buffer;
  const updatedActivation = changeActivation(t, integration);
  const mock = t.mock.method(integration as any, 'save', () => {
    assert.notEqual(statSync(path).ino, previous.ino);
    assert.ok(readFileSync(path, 'utf8').includes('# updated owned activation'));
    if (edit === 'same-length') writeFileSync(path, readFileSync(path, 'utf8').replace('owned setting', 'other setting'));
    else fs.chmodSync(path, 0o640);
    expected = readFileSync(path); throw failure;
  });
  try { await assert.rejects(() => integration.install('zsh', {}), error => error === failure); } finally { mock.mock.restore(); updatedActivation.mock.restore(); }
  assert.deepEqual(readFileSync(path), expected!); assert.deepEqual(readFileSync(integration.configFile), config);
  if (edit === 'mode') assert.equal(statSync(path).mode & 0o777, 0o640);
  const inspected = await integration.recoveryInspect(); assert.equal(inspected.transactions.length, 1);
  const transaction = inspected.transactions[0], rc = transaction.files.find(file => file.path === realpathSync(path))!;
  assert.equal(transaction.phase, 'conflict'); assert.equal(transaction.recoverable, true); assert.ok(transaction.choices.includes('keep-current'));
  assert.equal(rc.retainedState?.dev, String(previous.dev)); assert.equal(rc.retainedState?.ino, String(previous.ino)); assert.deepEqual(readFileSync(rc.retained!), original); assert.equal(statSync(rc.retained!).mode & 0o777, previous.mode & 0o777);
  await integration.recoveryResolve(transaction.id, inspected.revision, 'keep-current'); assert.deepEqual(readFileSync(path), expected!); assert.equal((await integration.refreshStatus()).installed, true); assert.equal((await integration.recoveryInspect()).transactions.length, 0); assert.deepEqual(readFileSync(rc.retained!), original);
  if (edit === 'mode') assert.equal(statSync(path).mode & 0o777, 0o640);
});

test('a shell edit after writing is refused before config commit and preserved', async t => {
  const home = temporary(t), integration = terminal(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'));
  await integration.install('zsh', {}); const path = join(home, '.zshrc'), before = readFileSync(integration.configFile);
  changeActivation(t, integration);
  let expected: Buffer, changed = false, commits = 0;
  t.mock.method(integration as any, 'save', () => { commits++; });
  const options = (integration as any).operations;
  options.checkpoint = (point: string, detail: { path?: string }) => {
    if (point === 'after-file-publication' && detail.path === realpathSync(path) && !changed) {
      changed = true; appendFileSync(path, '# USER_EDIT_AFTER_WRITE\n'); expected = readFileSync(path);
    }
  };
  await assert.rejects(() => integration.install('zsh', {}));
  assert.equal(changed, true); assert.equal(commits, 0); assert.deepEqual(readFileSync(path), expected!);
  assert.deepEqual(readFileSync(integration.configFile), before);
});

for (const concurrent of [false, true]) test(`staging failure ${concurrent ? 'preserves concurrent edits and a private original' : 'leaves the untouched original'}`, async t => {
  const home = temporary(t), integration = terminal(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'));
  const path = join(home, '.zshrc'); writeFileSync(path, '# original setting\n'); await integration.install('zsh', {});
  changeActivation(t, integration);
  const original = readFileSync(path), inode = statSync(path).ino; let failed = false, expected = original;
  (integration as any).operations.checkpoint = (point: string, detail: { path?: string }) => { if (point === 'file-staged' && detail.path === realpathSync(path)) { failed = true; if (concurrent) { appendFileSync(path, '# concurrent setting\n'); expected = readFileSync(path); } throw new Error('controlled staging failure'); } };
  await assert.rejects(() => integration.install('zsh', {}), /staging failure/);
  assert.equal(failed, true); assert.deepEqual(readFileSync(path), expected); assert.equal(statSync(path).ino, inode);
  const snapshots = readdirSync(realpathSync(home), { recursive: true }).filter(name => String(name).endsWith('/snapshot')).map(name => join(home, String(name)));
  assert.ok(snapshots.some(file => readFileSync(file).equals(original))); for (const file of snapshots) assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('failed delete restores the actual original inode including late FD writes', async t => {
  const home = temporary(t), integration = terminal(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'));
  await integration.install('zsh', {}); const path = join(integration.bin, 'codex'), before = readFileSync(path), fd = fs.openSync(path, 'r+');
  const addition = Buffer.from('# USER_OLD_FD_EDIT\n');
  t.mock.method(integration as any, 'save', () => {
    fs.writeSync(fd, addition, 0, addition.length, fs.fstatSync(fd).size); throw new Error('controlled commit failure');
  });
  const inode = fs.fstatSync(fd).ino;
  try { await assert.rejects(() => integration.uninstall(), /controlled commit failure/); } finally { fs.closeSync(fd); }
  assert.equal(statSync(path).ino, inode); assert.deepEqual(readFileSync(path), Buffer.concat([before, addition]));
});

test('a linked recovery directory is refused without writing into its target', async t => {
  const home = temporary(t), integration = terminal(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'));
  await integration.install('zsh', {}); const foreign = join(home, 'foreign'); mkdirSync(foreign);
  renameSync(join(home, '.swapdesk/terminal-recovery'), join(home, '.swapdesk/retained-recovery')); symlinkSync(foreign, join(home, '.swapdesk/terminal-recovery'));
  const path = join(home, '.zshrc'), expected = readFileSync(path);
  await assert.rejects(() => integration.install('zsh', {}));
  assert.deepEqual(readFileSync(path), expected!); assert.deepEqual(readdirSync(foreign), []);
});

for (const failure of ['directory-sync', 'after-rename', 'target-replaced'] as const) test(`published config ${failure} never rolls shell files back`, async t => {
  const home = temporary(t), integration = terminal(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'));
  await integration.install('zsh', {});
  const io = (integration as any).writer.io, sync = io.fsync, rename = io.renameSync;
  const sentinel = join(home, 'sentinel'); writeFileSync(sentinel, 'foreign sentinel');
  if (failure === 'directory-sync') t.mock.method(io, 'fsync', async (fd: number) => { if (fs.fstatSync(fd).isDirectory()) throw new Error('controlled directory sync'); await sync(fd); });
  else t.mock.method(io, 'renameSync', (source: string, destination: string) => {
    rename(source, destination);
    if (failure === 'target-replaced') { unlinkSync(destination); symlinkSync(sentinel, destination); }
    throw new Error('controlled post-rename failure');
  });
  await assert.rejects(() => integration.install('bash', {}), /저장/);
  for (const path of ['.bashrc', '.bash_profile']) assert.ok(readFileSync(join(home, path), 'utf8').includes('# >>> SwapDesk'));
  assert.equal(readFileSync(sentinel, 'utf8'), 'foreign sentinel');
  if (failure === 'target-replaced') { assert.ok(lstatSync(integration.configFile).isSymbolicLink()); assert.equal((await integration.refreshStatus()).recoveryRequired, true); }
  else assert.deepEqual((await integration.refreshStatus()).shells, ['zsh', 'bash']);
});

for (const shell of ['zsh', 'bash', 'fish'] as const) for (const operation of ['install', 'uninstall'] as const) {
  test(`${operation} preserves shell edits made before the transaction reads its source for ${shell}`, async t => {
    const home = temporary(t), integration = terminal(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'));
    const paths = shell === 'zsh' ? [join(home, '.zshrc')] : shell === 'bash' ? [join(home, '.bashrc'), join(home, '.bash_profile')] : [join(home, '.config/fish/conf.d/swapdesk.fish')];
    for (const path of paths) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, '# KEEP_ORIGINAL\n'); }
    if (operation === 'uninstall') await integration.install(shell, {});
    const edit = (integration as any).editFiles.bind(integration);
    const mock = t.mock.method(integration as any, 'editFiles', (edits: unknown, commit: unknown) => {
      for (const path of paths) appendFileSync(path, '# KEEP_CONCURRENT\n');
      return edit(edits, commit);
    });
    try { operation === 'install' ? await integration.install(shell, {}) : await integration.uninstall(); }
    finally { mock.mock.restore(); }
    for (const path of paths) {
      const content = readFileSync(path, 'utf8');
      assert.ok(content.includes('# KEEP_ORIGINAL\n')); assert.ok(content.includes('# KEEP_CONCURRENT\n'));
    }
    assert.equal((await integration.refreshStatus()).installed, operation === 'install');
  });
}

test('a shell edit after the transaction snapshot is refused without removing the edit', async t => {
  const home = temporary(t), integration = terminal(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'));
  await integration.install('zsh', {});
  const path = join(home, '.zshrc'), before = readFileSync(path), config = readFileSync(integration.configFile);
  const native = (integration as any).native as TerminalFileNative, run = native.run.bind(native); let changed = false;
  const mock = t.mock.method(native, 'run', async (args: string[], input?: Buffer) => { if (['swap', 'retain'].includes(args[0]) && args[4] === '.zshrc' && !changed) { changed = true; appendFileSync(path, '# KEEP_LATE\n'); } return run(args, input); });
  try { await assert.rejects(() => integration.uninstall(), /변경/); }
  finally { mock.mock.restore(); }
  assert.deepEqual(readFileSync(path), Buffer.concat([before, Buffer.from('# KEEP_LATE\n')]));
  assert.deepEqual(readFileSync(integration.configFile), config); assert.equal((await integration.refreshStatus()).installed, true);
});

test('a shell symlink retargeted after its snapshot is refused and both targets are preserved', async t => {
  const home = temporary(t), integration = terminal(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'));
  const path = join(home, '.zshrc'), owned = join(home, 'owned-rc'), foreign = join(home, 'foreign-rc');
  writeFileSync(owned, '# KEEP_OWNED\n'); writeFileSync(foreign, '# KEEP_FOREIGN\n'); symlinkSync(owned, path);
  await integration.install('zsh', {});
  const before = readFileSync(owned), config = readFileSync(integration.configFile); let changed = false;
  (integration as any).operations.checkpoint = (point: string) => { if (point === 'prepared' && !changed) { changed = true; unlinkSync(path); symlinkSync(foreign, path); } };
  try { await assert.rejects(() => integration.uninstall(), /변경/); }
  finally { (integration as any).operations.checkpoint = undefined; }
  assert.equal(changed, true);
  assert.deepEqual(readFileSync(owned), before); assert.equal(readFileSync(foreign, 'utf8'), '# KEEP_FOREIGN\n');
  assert.equal(realpathSync(path), realpathSync(foreign)); assert.deepEqual(readFileSync(integration.configFile), config);
});

for (const provider of ['claude', 'codex'] as const) for (const dangling of [false, true]) for (const operation of ['install', 'sync', 'uninstall'] as const) {
  test(`${operation} rejects ${dangling ? 'dangling' : 'normal'} ${provider} launcher links without partial edits`, async t => {
    const home = temporary(t), directory = join(home, '.swapdesk');
    const integration = terminal(home, directory, process.execPath, resolve('dist-electron/launcher.cjs'));
    await integration.install('zsh', {});
    const path = join(integration.bin, provider), foreign = join(home, 'foreign-script');
    const foreignBytes = readFileSync(path);
    if (!dangling) writeFileSync(foreign, foreignBytes);
    unlinkSync(path); symlinkSync(foreign, path);
    const other = join(integration.bin, provider === 'claude' ? 'codex' : 'claude');
    const before = [other, join(home, '.zshrc'), integration.configFile].map(p => readFileSync(p));
    assert.equal((await integration.refreshStatus()).installed, false);
    await assert.rejects(() => operation === 'install' ? integration.install('zsh', {}) : operation === 'sync' ? integration.sync({}) : integration.uninstall());
    assert.ok(lstatSync(path).isSymbolicLink());
    assert.equal(existsSync(foreign), !dangling);
    if (!dangling) assert.deepEqual(readFileSync(foreign), foreignBytes);
    [other, join(home, '.zshrc'), integration.configFile].forEach((p, i) => assert.deepEqual(readFileSync(p), before[i]));
  });
}
test('first installation rejects a dangling launcher without creating its foreign target', async t => {
  const home = temporary(t), directory = join(home, '.swapdesk');
  const integration = terminal(home, directory, process.execPath, resolve('dist-electron/launcher.cjs'));
  mkdirSync(integration.bin, { recursive: true });
  const foreign = join(home, 'foreign-script'); symlinkSync(foreign, join(integration.bin, 'claude'));
  await assert.rejects(() => integration.install('zsh', {}));
  assert.ok(!existsSync(foreign)); assert.ok(!existsSync(join(home, '.zshrc'))); assert.ok(!existsSync(integration.configFile));
});
for (const operation of ['install', 'sync', 'uninstall'] as const) {
  test(`${operation} refuses a replaced bin directory without touching external files`, async t => {
    const home = temporary(t), integration = terminal(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'));
    await integration.install('zsh', {});
    const saved = readFileSync(integration.configFile), shell = readFileSync(join(home, '.zshrc'));
    const outside = join(home, 'foreign-bin'); renameSync(integration.bin, outside); symlinkSync(outside, integration.bin);
    const bytes = readFileSync(join(outside, 'codex'));
    assert.equal((await integration.refreshStatus()).installed, false);
    await assert.rejects(() => operation === 'install' ? integration.install('zsh', {}) : operation === 'sync' ? integration.sync({}) : integration.uninstall());
    assert.deepEqual(readFileSync(join(outside, 'codex')), bytes); assert.deepEqual(readFileSync(integration.configFile), saved); assert.deepEqual(readFileSync(join(home, '.zshrc')), shell);
  });
}
test('a directory launcher and a late symlink replacement are refused before writing through them', async t => {
  const home = temporary(t), integration = terminal(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'));
  await integration.install('zsh', {});
  const codex = join(integration.bin, 'codex'), claude = readFileSync(join(integration.bin, 'claude'));
  const retained = `${codex}-original`; renameSync(codex, retained); mkdirSync(codex); await assert.rejects(() => integration.install('bash', {})); fs.rmdirSync(codex); renameSync(retained, codex);
  const foreign = join(home, 'foreign'); writeFileSync(foreign, 'untouched');
  fs.chmodSync(codex, 0o600); // Force a launcher repair, otherwise the existing file stays in place.
  const native = (integration as any).native as TerminalFileNative, run = native.run.bind(native);
  const mock = t.mock.method(native, 'run', async (args: string[], input?: Buffer) => { if (args[0] === 'stage' && args[4] === 'codex') { unlinkSync(codex); symlinkSync(foreign, codex); } return run(args, input); });
  try { await assert.rejects(() => integration.install('bash', {})); }
  finally { mock.mock.restore(); }
  assert.equal(readFileSync(foreign, 'utf8'), 'untouched'); assert.ok(lstatSync(codex).isSymbolicLink());
  assert.deepEqual(readFileSync(join(integration.bin, 'claude')), claude); assert.ok(!existsSync(join(home, '.bashrc')));
});
for (const operation of ['install', 'sync', 'uninstall'] as const) {
  test(`${operation} rolls back owned files on config failure and preserves shell symlinks`, async t => {
    const home = temporary(t), integration = terminal(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'));
    const shellTarget = join(home, 'user-zshrc'); writeFileWithMode(shellTarget, 'export KEEP=1\n', 0o640); symlinkSync(shellTarget, join(home, '.zshrc'));
    await integration.install('zsh', {});
    const paths = [shellTarget, join(integration.bin, 'claude'), join(integration.bin, 'codex'), integration.configFile], before = paths.map(p => readFileSync(p));
    const mock = t.mock.method(integration as any, 'save', () => { throw new Error('controlled config failure'); });
    try { await assert.rejects(() => operation === 'install' ? integration.install('bash', {}) : operation === 'sync' ? integration.sync({ claude: '/owned/changed-provider' }) : integration.uninstall(), /controlled config failure/); }
    finally { mock.mock.restore(); }
    paths.forEach((p, i) => assert.deepEqual(readFileSync(p), before[i])); assert.equal(statSync(shellTarget).mode & 0o777, 0o640);
    assert.ok(lstatSync(join(home, '.zshrc')).isSymbolicLink()); assert.ok(!existsSync(join(home, '.bashrc')));
    await integration.uninstall(); assert.equal(readFileSync(shellTarget, 'utf8'), 'export KEEP=1\n');
  });
}
test('rollback keeps a replacement symlink and never restores bytes through it', async t => {
  const home = temporary(t), integration = terminal(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'));
  await integration.install('zsh', {}); const codex = join(integration.bin, 'codex'), foreign = join(home, 'foreign'); writeFileSync(foreign, 'keep');
  const before = readFileSync(join(integration.bin, 'claude')), config = readFileSync(integration.configFile);
  t.mock.method(integration as any, 'save', () => { unlinkSync(codex); symlinkSync(foreign, codex); throw new Error('controlled replacement'); });
  await assert.rejects(() => integration.sync({ claude: '/owned/changed-provider' }), /controlled replacement/);
  assert.equal(readFileSync(foreign, 'utf8'), 'keep'); assert.ok(lstatSync(codex).isSymbolicLink());
  assert.deepEqual(readFileSync(join(integration.bin, 'claude')), before); assert.deepEqual(readFileSync(integration.configFile), config);
});

test('shell installation preserves user config, is idempotent, supports several shells and can be removed', async t => {
  const home = temporary(t), directory = join(home, '.swapdesk');
  const integration = terminal(home, directory, process.execPath, resolve('dist-electron/launcher.cjs'));
  const original = 'export USER_OWN_SETTING="keep me"\n'; writeFileSync(join(home, '.zshrc'), original);
  await integration.install('zsh', {}); await integration.install('zsh', {}); await integration.install('bash', {}); await integration.install('fish', {});
  assert.deepEqual((await integration.refreshStatus()).shells, ['zsh', 'bash', 'fish']);
  assert.equal(readFileSync(join(home, '.zshrc'), 'utf8').split('# >>>').length, 2);
  writeFileSync(join(home, '.zshrc'), `${readFileSync(join(home, '.zshrc'), 'utf8')}# later user edit\n`);
  await integration.uninstall();
  assert.equal(readFileSync(join(home, '.zshrc'), 'utf8'), `${original}# later user edit\n`);
  assert.equal((await integration.refreshStatus()).installed, false); assert.ok(!existsSync(join(directory, 'bin/claude')));
});

test('foreign launchers and edited integration blocks are rejected before overwriting files', async t => {
  const home = temporary(t), directory = join(home, '.swapdesk'), binary = join(directory, 'bin/claude');
  const integration = terminal(home, directory, process.execPath, resolve('dist-electron/launcher.cjs'));
  mkdirSync(join(directory, 'bin'), { recursive: true }); writeFileSync(binary, 'user script');
  await assert.rejects(() => integration.install('zsh', {}), /실행 파일과 달라 그대로 두었습니다/); assert.equal(readFileSync(binary, 'utf8'), 'user script');
  assert.ok(!existsSync(join(home, '.zshrc')));
  const another = temporary(t), managed = terminal(another, join(another, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'));
  await managed.install('zsh', {});
  const changed = readFileSync(join(another, '.zshrc'), 'utf8').replace('hash -r', 'hash -r # user customization'); writeFileSync(join(another, '.zshrc'), changed);
  await assert.rejects(() => managed.uninstall(), /앱이 만든 내용과 달라/); assert.equal(readFileSync(join(another, '.zshrc'), 'utf8'), changed);
  const before = readFileSync(join(another, '.swapdesk/bin/claude'), 'utf8');
  writeFileSync(join(another, '.swapdesk/bin/codex'), 'custom edit');
  const moved = terminal(another, join(another, '.swapdesk'), process.execPath, resolve('dist-electron/main.cjs'));
  await assert.rejects(() => moved.sync({}), /실행 파일과 달라 그대로 두었습니다/); assert.equal(readFileSync(join(another, '.swapdesk/bin/claude'), 'utf8'), before);
});

test('external commands follow saved selection, preserve arguments/cwd and can pin an account without changing the default', async t => {
  const root = temporary(t), home = join(root, "home with 'quote"), directory = join(home, '.swapdesk'); mkdirSync(home);
  const store = new Store(directory), a = account(home, { identity: 'fixture-claude-a' }), b = account(home, { provider: 'codex', name: 'B', identity: 'fixture-codex-b' }), c = account(home, { name: 'C', identity: 'fixture-claude-c' }); store.state.settings.language = 'ko';
  store.state.accounts.push(a, b, c); store.state.active = { claude: a.id, codex: b.id }; store.save();
  const binary = join(home, 'fixture-cli');
  writeFileSync(binary, identityCliFixture([a, b, c], `console.log(JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),claude:process.env.CLAUDE_CONFIG_DIR,codex:process.env.CODEX_HOME,hasKey:!!process.env.ANTHROPIC_API_KEY}));\nprocess.exitCode=Number(process.env.RELAY_FIXTURE_EXIT || 0);\n`), { mode: 0o700 });
  const integration = terminal(home, directory, process.execPath, resolve('dist-electron/launcher.cjs'));
  store.state.settings.claudePath = binary; store.state.settings.codexPath = binary; store.save();
  await integration.install('zsh', { claude: binary, codex: binary });
  const env = { ...process.env, ANTHROPIC_API_KEY: 'fixture-only-key', CLAUDE_CONFIG_DIR: '/ignored', CODEX_HOME: '/ignored' };
  const run = (provider: string, args: string[] = []) => spawnSync(join(directory, 'bin', provider), args, { cwd: home, env, encoding: 'utf8' });
  const first = run('claude', ['--resume', 'id with spaces', '--model', 'haiku']); assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(JSON.parse(first.stdout), { args: ['--resume', 'id with spaces', '--model', 'haiku'], cwd: realpathSync(home), claude: a.directory, hasKey: false });
  store.state.active.claude = c.id; store.save(); assert.equal(JSON.parse(run('claude').stdout).claude, c.directory);
  assert.equal(JSON.parse(run('codex').stdout).codex, b.directory);
  const copied = spawnSync('/bin/sh', ['-c', await integration.command(a, { claude: binary, codex: binary })], { cwd: home, env, encoding: 'utf8' });
  assert.equal(copied.status, 0, copied.stderr); assert.equal(JSON.parse(copied.stdout).claude, a.directory);
  assert.equal(JSON.parse(run('claude').stdout).claude, c.directory);
  const resumed = spawnSync('/bin/sh', ['-c', await integration.command(a, { claude: binary, codex: binary }, true)], { cwd: home, env, encoding: 'utf8' });
  assert.equal(resumed.status, 0, resumed.stderr); assert.deepEqual(JSON.parse(resumed.stdout).args, ['--resume']);
  await integration.nativeRouting(['claude']);
  const nativeRoute = readFileSync(join(directory, 'terminal-routing-claude'));
  const once = spawnSync('/bin/sh', ['-c', await integration.command(a, { claude: binary, codex: binary }, true)], { cwd: home, env, encoding: 'utf8' });
  assert.equal(once.status, 0, once.stderr);
  assert.equal(JSON.parse(once.stdout).claude, a.directory); assert.deepEqual(JSON.parse(once.stdout).args, ['--resume']);
  assert.deepEqual(readFileSync(join(directory, 'terminal-routing-claude')), nativeRoute);
  await integration.select('claude', () => {});
  const loginShell = spawnSync('/bin/zsh', ['-fc', `source ${shellQuote(join(home, '.zshrc'))}; claude --relay-fixture-probe`], { cwd: home, env, encoding: 'utf8' });
  assert.equal(loginShell.status, 0, loginShell.stderr); assert.equal(JSON.parse(loginShell.stdout).claude, c.directory);
  assert.equal(spawnSync(join(directory, 'bin/claude'), [], { env: { ...env, RELAY_FIXTURE_EXIT: '17' } }).status, 17);
  delete store.state.active.claude; store.save(); const missing = run('claude'); assert.equal(missing.status, 1); assert.match(missing.stderr, /계정을 선택/);
  assert.equal(findCli('claude', home, { ...store.state.settings, claudePath: join(directory, 'bin/claude') }), '');
  symlinkSync(join(directory, 'bin/claude'), join(home, 'alias-cli'));
  assert.equal(findCli('claude', home, { ...store.state.settings, claudePath: join(home, 'alias-cli') }), '');
});

test('external launch rediscovers the current CLI after an update instead of pinning the saved old install', async t => {
  const home = temporary(t), store = new Store(join(home, '.swapdesk')), a = account(home, { provider: 'codex' }); store.state.settings.language = 'ko';
  store.state.accounts = [a]; store.state.active.codex = a.id; store.save();
  const oldBin = join(home, 'old/bin'), currentBin = join(home, 'current/bin'); mkdirSync(oldBin, { recursive: true }); mkdirSync(currentBin, { recursive: true });
  const old = join(oldBin, 'codex'), current = join(currentBin, 'codex');
  const executable = (path: string, version: string) => writeFileSync(path, `#!${process.execPath}\nconsole.log(${JSON.stringify(version)});\n`, { mode: 0o700 });
  executable(old, 'codex-cli 0.145.0'); executable(current, 'codex-cli 0.145.0');
  const integration = terminal(home, store.directory, process.execPath, resolve('dist-electron/launcher.cjs'));
  await integration.install('zsh', { codex: old });
  const env = { ...process.env, PATH: `${integration.bin}:${currentBin}:/usr/bin:/bin` };
  const invoke = () => spawnSync(join(integration.bin, 'codex'), ['--version'], { env, encoding: 'utf8' });
  assert.match(invoke().stdout, /0\.145\.0/);
  executable(current, 'codex-cli 0.157.1');
  assert.match(invoke().stdout, /0\.157\.1/);
  store.state.settings.codexPath = old; store.save(); assert.match(invoke().stdout, /0\.145\.0/);
});

test('external work skips unsupported CLIs, follows current compatible candidates and refuses an explicit old CLI', async t => {
  const home = temporary(t), store = new Store(join(home, '.swapdesk'));
  const selected = account(home, { provider: 'codex', identity: 'owned-codex-discovery' });
  store.state.settings.language = 'ko'; store.state.accounts = [selected]; store.state.active.codex = selected.id; store.save();
  const oldBin = join(home, 'old/bin'), compatibleBin = join(home, 'compatible/bin'), trace = join(home, 'cli-requests.jsonl');
  mkdirSync(oldBin, { recursive: true }); mkdirSync(compatibleBin, { recursive: true });
  const old = join(oldBin, 'codex'), compatible = join(compatibleBin, 'codex');
  const makeCli = (path: string, supported: boolean) => {
    const body = `console.log(JSON.stringify({binary:${JSON.stringify(path)},args:process.argv.slice(2),profile:process.env.CODEX_HOME,cwd:process.cwd()}));`;
    const source = identityCliFixture([selected], body).replace('const fixtureArgs = process.argv.slice(2);', `const fixtureArgs = process.argv.slice(2);
require('node:fs').appendFileSync(${JSON.stringify(trace)},JSON.stringify({binary:${JSON.stringify(path)},args:fixtureArgs,profile:process.env.CODEX_HOME,home:process.env.HOME,cwd:process.cwd()})+'\\n');
if(fixtureArgs.includes('--version')){console.log(${JSON.stringify(supported ? 'codex-cli 0.163.0' : 'codex-cli 0.145.0')});process.exit(0);}
${supported ? '' : `if(fixtureArgs.includes('--no-daemon')){console.error('unexpected argument --no-daemon');process.exit(2);}if(fixtureArgs.includes('--help')){console.log('app-server resume login --no-alt-screen');process.exit(0);}`}`);
    writeFileSync(path, source, { mode: 0o700 });
  };
  makeCli(old, false); makeCli(compatible, true);
  const credential = join(selected.directory, 'auth.json'); writeFileSync(credential, 'owned selected credential');
  const integration = terminal(home, store.directory, process.execPath, resolve('dist-electron/launcher.cjs'));
  await integration.install('zsh', { codex: old });
  const env = { ...process.env, PATH: `${integration.bin}:${oldBin}:${compatibleBin}:/usr/bin:/bin` };
  const invoke = (args: string[] = []) => spawnSync(join(integration.bin, 'codex'), args, { env, cwd: home, encoding: 'utf8', timeout: 15000 });
  const requests = () => readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line)) as Array<{binary: string; args: string[]; profile: string; home: string; cwd: string}>;
  let result = invoke(); assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { binary: compatible, args: [], profile: selected.directory, cwd: realpathSync(home) });
  let recorded = requests();
  const oldRequests = recorded.filter(value => value.binary === old);
  assert.ok(oldRequests.length > 0); assert.ok(oldRequests.every(value => value.args.includes('--help') || value.args.includes('--version')));
  assert.ok(recorded.every(value => value.home === process.env.HOME));
  assert.ok(recorded.filter(value => value.args.includes('--help')).every(value => value.profile !== selected.directory && value.cwd === join(realpathSync(dirname(value.profile)), value.profile.split('/').at(-1)!) && !existsSync(value.profile)));
  assert.ok(recorded.some(value => value.binary === compatible && value.args[0] === 'app-server' && value.profile === selected.directory));
  makeCli(old, true); await integration.sync({ codex: compatible }); writeFileSync(trace, '');
  result = invoke(); assert.equal(result.status, 0, result.stderr); assert.equal(JSON.parse(result.stdout).binary, old);
  assert.ok(requests().every(value => value.binary === old), 'The current first compatible PATH entry precedes an older app selection.');
  makeCli(old, false);
  store.state.settings.codexPath = old; store.save(); writeFileSync(trace, '');
  result = invoke(); assert.equal(result.status, 1); assert.match(result.stderr, /--no-daemon/); assert.match(result.stderr, /0\.145\.0/); assert.ok(result.stderr.includes(old));
  recorded = requests(); assert.ok(recorded.length > 0); assert.ok(recorded.every(value => value.binary === old && (value.args.includes('--help') || value.args.includes('--version'))));
  for (const args of [['--version'], ['--help'], ['login', 'status']]) {
    result = invoke(args); assert.equal(result.status, 0, result.stderr);
    if (args[0] === '--version') assert.match(result.stdout, /0\.145\.0/);
    if (args[0] === 'login') assert.deepEqual(JSON.parse(result.stdout), { binary: old, args, profile: selected.directory, cwd: realpathSync(home) });
  }
  assert.equal(readFileSync(credential, 'utf8'), 'owned selected credential');
});

test('cx resume skips a copied SwapDesk launcher and stops an indirect recursive wrapper before a second banner', async t => {
  const home = temporary(t), store = new Store(join(home, '.swapdesk')), a = account(home, { provider: 'codex', identity: 'owned-codex' }); store.state.settings.language = 'ko';
  store.state.accounts = [a]; store.state.active.codex = a.id; store.save();
  const shadowBin = join(home, 'shadow/bin'), nativeBin = join(home, 'native/bin');
  for (const dir of [shadowBin, nativeBin]) mkdirSync(dir, { recursive: true });
  const native = join(nativeBin, 'codex'), shadow = join(shadowBin, 'codex');
  writeFileSync(native, identityCliFixture([a], `console.log('NATIVE:'+JSON.stringify({args:process.argv.slice(2),profile:process.env.CODEX_HOME}));\n`), { mode: 0o700 });
  const integration = terminal(home, store.directory, process.execPath, resolve('dist-electron/launcher.cjs'));
  await integration.install('zsh', { codex: native });
  writeFileSync(shadow, readFileSync(join(integration.bin, 'codex')), { mode: 0o700 });
  const id = randomUUID(), original = join(home, '.codex/sessions/2026/09/27'); mkdirSync(original, { recursive: true });
  writeFileSync(join(original, `rollout-${id}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n');
  const env = { ...process.env, SWAPDESK_LAUNCH_PID: String(process.pid), PATH: `${integration.bin}:${shadowBin}:${nativeBin}:/usr/bin:/bin` } as Record<string, string>;
  const invoke = () => new Promise<{ output: string; code: number }>((done, reject) => {
    const terminal = pty.spawn('/bin/zsh', ['-fc', `cx() { codex "$@"; }; cx resume ${id}`], { cwd: home, env, cols: 220, rows: 30 });
    let output = '';
    const timer = setTimeout(() => { terminal.kill(); reject(new Error('Recursive launcher did not exit')); }, 8000);
    terminal.onData(data => { output += data; if ((output.match(/SwapDesk · Codex ·/g) ?? []).length >= 4) terminal.kill(); });
    terminal.onExit(e => { clearTimeout(timer); done({ output, code: e.exitCode }); });
  });
  const copied = await invoke();
  assert.equal(copied.code, 0, copied.output);
  assert.equal((copied.output.match(/SwapDesk · Codex ·/g) ?? []).length, 1, copied.output);
  assert.equal((copied.output.match(/같은 세션 ID/g) ?? []).length, 1, copied.output);
  const reached = JSON.parse(copied.output.split('NATIVE:')[1].trim());
  assert.deepEqual(reached.args.slice(0, 2), ['resume', id]); assert.equal(reached.profile, a.directory);
  assert.equal(findCli('codex', home, { ...store.state.settings, codexPath: shadow }), '');
  writeFileSync(shadow, `#!/bin/sh\nexec ${shellQuote(join(integration.bin, 'codex'))} "$@"\n`, { mode: 0o700 });
  store.state.settings.codexPath = shadow; store.save();
  const recursive = await invoke();
  assert.equal(recursive.code, 1, recursive.output);
  assert.equal((recursive.output.match(/SwapDesk · Codex ·/g) ?? []).length, 0, recursive.output);
  assert.match(recursive.output, /CLI 버전|반복 호출/); assert.ok(!recursive.output.includes('NATIVE:'));
  store.state.settings.codexPath = native; store.save();
  const recovered = await invoke(); assert.equal(recovered.code, 0, recovered.output); assert.ok(recovered.output.includes('NATIVE:'));
});

const cmuxLaunchDeadline = 30_000;

test('cmux resolves the native CLI after SwapDesk without calling SwapDesk again or losing its hooks', async t => {
  const home = temporary(t), store = new Store(join(home, '.swapdesk')); store.state.settings.language = 'ko';
  const shimBin = join(home, 'cmux-cli-shims/surface'), nativeBin = join(home, '.nvm/versions/node/v24.15.0/bin');
  for (const dir of [shimBin, nativeBin]) mkdirSync(dir, { recursive: true });
  const integration = terminal(home, store.directory, process.execPath, resolve('dist-electron/launcher.cjs'));
  await integration.install('zsh', {});
  const aliasBin = join(home, 'swapdesk-alias'); symlinkSync(integration.bin, aliasBin);
  for (const provider of ['claude', 'codex'] as const) {
    const a = account(home, { provider, identity: `owned-${provider}` }); store.state.accounts.push(a); store.state.active[provider] = a.id; store.save();
    const native = join(nativeBin, provider), shim = join(shimBin, provider);
    writeFileSync(native, identityCliFixture([a], `console.log(JSON.stringify({pid:process.pid,args:process.argv.slice(2),hook:process.env.CMUX_FIXTURE_HOOK,profile:process.env.${provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'}}));\n`), { mode: 0o700 });
    writeFileSync(shim, `#!/bin/bash\nexport CMUX_FIXTURE_HOOK=present\nIFS=: read -ra dirs <<< "$PATH"\nfor dir in "\${dirs[@]}"; do\n  case "$dir" in */cmux-cli-shims/*) continue ;; esac\n  if [[ -x "$dir/${provider}" ]]; then exec "$dir/${provider}" "$@"; fi\ndone\nexit 127\n`, { mode: 0o700 });
    const args = [provider === 'codex' ? 'resume' : '--resume', 'thread-id'];
    const result = spawnSync(join(integration.bin, provider), args, { cwd: home, env: { ...process.env, PATH: `${integration.bin}:${aliasBin}:${shimBin}:${nativeBin}:/usr/bin:/bin` }, timeout: cmuxLaunchDeadline, encoding: 'utf8' });
    assert.equal(result.status, 0, JSON.stringify({ error: result.error?.message, stderr: result.stderr, signal: result.signal }));
    assert.deepEqual(JSON.parse(result.stdout), { pid: result.pid, args, hook: 'present', profile: a.directory });
  }
});

test('cmux-first resume reaches Codex with one hook injection and preserves the selected account', async t => {
  const home = temporary(t), store = new Store(join(home, '.swapdesk')), a = account(home, { provider: 'codex', identity: 'owned-codex' }); store.state.settings.language = 'ko';
  store.state.accounts = [a]; store.state.active.codex = a.id; store.save();
  const shimBin = join(home, 'cmux-cli-shims/surface'), nativeBin = join(home, 'native/bin');
  for (const dir of [shimBin, nativeBin]) mkdirSync(dir, { recursive: true });
  const native = join(nativeBin, 'codex'), shim = join(shimBin, 'codex');
  writeFileSync(native, identityCliFixture([a], `const args=process.argv.slice(2); if(args.filter(x=>x==='--dangerously-bypass-hook-trust').length>1) { console.error("error: the argument '--dangerously-bypass-hook-trust' cannot be used multiple times"); process.exit(2); } console.log(JSON.stringify({pid:process.pid,args,profile:process.env.CODEX_HOME,hook:process.env.CMUX_FIXTURE_HOOK}));\n`), { mode: 0o700 });
  writeFileSync(shim, `#!/bin/bash\nexport CMUX_CODEX_PID=$$ CMUX_FIXTURE_HOOK=present\nIFS=: read -ra dirs <<< "$PATH"\nfor dir in "\${dirs[@]}"; do\n  case "$dir" in */cmux-cli-shims/*) continue ;; esac\n  if [[ -x "$dir/codex" ]]; then exec "$dir/codex" --dangerously-bypass-hook-trust --enable hooks -c 'hooks.fixture=true' "$@"; fi\ndone\nexit 127\n`, { mode: 0o700 });
  const integration = terminal(home, store.directory, process.execPath, resolve('dist-electron/launcher.cjs'));
  await integration.install('zsh', { codex: shim });
  const env = { ...process.env, CMUX_SURFACE_ID: 'fixture', PATH: `${shimBin}:${integration.bin}:${nativeBin}:/usr/bin:/bin` };
  const result = spawnSync(shim, ['resume', 'thread-id'], { env, cwd: home, timeout: cmuxLaunchDeadline, encoding: 'utf8' });
  assert.equal(result.status, 0, JSON.stringify({ stderr: result.stderr, signal: result.signal, error: result.error?.message }));
  const expected = { args: ['--dangerously-bypass-hook-trust', '--enable', 'hooks', '-c', 'hooks.fixture=true', 'resume', 'thread-id'], profile: a.directory, hook: 'present' };
  assert.deepEqual(JSON.parse(result.stdout), { ...expected, pid:result.pid });
  for (const override of [shim, native]) {
    store.state.settings.codexPath = override; store.save();
    const explicit = spawnSync(shim, ['resume', 'thread-id'], { env, cwd: home, timeout: cmuxLaunchDeadline, encoding: 'utf8' });
    assert.equal(explicit.status, 0, JSON.stringify({ stderr: explicit.stderr, signal: explicit.signal, error: explicit.error?.message })); assert.deepEqual(JSON.parse(explicit.stdout), { ...expected, pid:explicit.pid });
  }
  store.state.settings.codexPath = ''; store.save();
  const child = spawnSync(join(integration.bin, 'codex'), ['resume', 'thread-id'], { env: { ...env, CMUX_CODEX_PID: String(process.pid) }, cwd: home, timeout: cmuxLaunchDeadline, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr); assert.deepEqual(JSON.parse(child.stdout), { ...expected, pid:child.pid });
});

test('cmux-first Claude in an existing terminal keeps one settings document with hooks and the selected account statusline', async t => {
  const home = realpathSync(temporary(t)), store = new Store(join(home, '.swapdesk')), a = account(home, { identity: 'owned-claude' });
  store.state.accounts = [a]; store.state.active.claude = a.id; store.state.settings.language = 'ko'; store.save();
  const shimBin = join(home, 'cmux.app/Contents/Resources/bin'), nativeBin = join(home, 'native/bin'), output = join(home, 'native-invocation.json');
  for (const dir of [shimBin, nativeBin]) mkdirSync(dir, { recursive: true });
  const native = join(nativeBin, 'claude'), shim = join(shimBin, 'claude');
  const hooks = { preferredNotifChannel: 'notifications_disabled', hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'owned cmux hook' }] }] } };
  writeFileSync(native, identityCliFixture([a], `require('fs').writeFileSync(${JSON.stringify(output)}, JSON.stringify({run:process.env.CMUX_FIXTURE_RUN,args:process.argv.slice(2),profile:process.env.CLAUDE_CONFIG_DIR})); console.log('CMUX_READY:'+process.env.CMUX_FIXTURE_RUN);\n`), { mode: 0o700 });
  writeFileSync(shim, `#!/bin/bash\n# cmux claude wrapper - owned fixture\nexport CMUX_CLAUDE_PID=$$\nIFS=: read -ra dirs <<< "$PATH"\nfor dir in "\${dirs[@]}"; do\n  [[ "$dir" == ${shellQuote(shimBin)} ]] && continue\n  if [[ -x "$dir/claude" ]]; then exec "$dir/claude" --settings ${shellQuote(JSON.stringify(hooks))} "$@"; fi\ndone\nexit 127\n`, { mode: 0o700 });
  const entry = process.env.SWAPDESK_CMUX_TEST_ENTRY ?? resolve('dist-electron/launcher.cjs');
  const integration = terminal(home, store.directory, process.execPath, entry);
  await integration.install('zsh', { claude: shim });
  const env = { ...process.env, PATH: `${shimBin}:${integration.bin}:${nativeBin}:/usr/bin:/bin` } as Record<string, string>;
  const invoke = (run: string) => new Promise<{ output: string; code: number }>((done, reject) => {
    const terminal = pty.spawn('/bin/zsh', ['-fc', 'claude() { command claude "$@"; }; claude --resume'], { cwd: home, env: { ...env, CMUX_FIXTURE_RUN: run }, cols: 220, rows: 30 });
    let text = '';
    const timer = setTimeout(() => { terminal.kill(); reject(new Error(`Owned cmux Claude did not exit: ${text.slice(-2000)}`)); }, cmuxLaunchDeadline);
    terminal.onData(data => { text += data; }); terminal.onExit(e => { clearTimeout(timer); done({ output: text, code: e.exitCode }); });
  });
  for (const override of ['', shim, native]) {
    store.state.settings.claudePath = override; store.save();
    const run = randomUUID(), result = await invoke(run);
    assert.equal(result.code, 0, result.output); assert.ok(result.output.includes('CMUX_READY:'+run), result.output);
    const launched = JSON.parse(readFileSync(output, 'utf8'));
    assert.equal(launched.run, run); assert.equal(launched.profile, a.directory);
    assert.equal(launched.args.filter((arg: string) => arg === '--settings').length, 1);
    const settings = JSON.parse(launched.args[launched.args.indexOf('--settings') + 1]), { statusLine, ...retained } = settings;
    assert.deepEqual(retained, hooks); assert.equal(statusLine.type, 'command');
    assert.ok(launched.args.includes('--resume'));
    const rendered = spawnSync('/bin/sh', ['-c', statusLine.command], { input: '{}', encoding: 'utf8', timeout: 5000 });
    assert.equal(rendered.status, 0, rendered.stderr); assert.match(rendered.stdout, new RegExp(a.name));
  }
});

test('account switching never injects default permissions into existing profiles', async t => {
  const home = temporary(t), store = new Store(join(home, '.swapdesk')), a = account(home, { provider: 'codex', identity: 'owned-codex' }), b = account(home, { provider: 'codex', identity: 'owned-codex' }); store.state.settings.language = 'ko';
  mkdirSync(join(home, '.codex')); const config = join(home, '.codex/config.toml');
  const defaults = 'approval_policy = "never"\nsandbox_mode = "danger-full-access"\nmodel = "not-inherited"\n'; writeFileSync(config, defaults);
  writeFileSync(join(a.directory, 'config.toml'), '[tui]\nstatus_line = []\n');
  writeFileSync(join(a.directory, 'auth.json'), 'account-a'); writeFileSync(join(b.directory, 'auth.json'), 'account-b');
  const binary = join(home, 'fixture'); writeFileSync(binary, identityCliFixture([a, b], `console.log(JSON.stringify({args:process.argv.slice(2),profile:process.env.CODEX_HOME}));\n`), { mode: 0o700 });
  store.state.accounts = [a, b]; store.state.settings.codexPath = binary;
  const integration = terminal(home, store.directory, process.execPath, resolve('dist-electron/launcher.cjs')); await integration.install('zsh', { codex: binary });
  for (const selected of [a, b]) {
    store.state.active.codex = selected.id; store.save();
    const result = spawnSync(join(integration.bin, 'codex'), ['resume', 'thread-id'], { cwd: home, env: process.env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { args: ['resume', 'thread-id'], profile: selected.directory });
  }
  assert.equal(readFileSync(config, 'utf8'), defaults);
  assert.equal(readFileSync(join(a.directory, 'config.toml'), 'utf8'), '[tui]\nstatus_line = []\n');
  assert.match(readFileSync(join(b.directory, 'config.toml'), 'utf8'), /status_line\s*=\s*\[\]/);
  assert.doesNotMatch(readFileSync(join(b.directory, 'config.toml'), 'utf8'), /approval_policy|sandbox_mode|not-inherited/);
  assert.equal(readFileSync(join(a.directory, 'auth.json'), 'utf8'), 'account-a'); assert.equal(readFileSync(join(b.directory, 'auth.json'), 'utf8'), 'account-b');
});

test('a retain that succeeds then reports failure restores only the original owned launcher', async t => {
  const home = temporary(t), integration = terminal(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'));
  await integration.install('zsh', {}); const path = join(integration.bin, 'codex'), before = readFileSync(path); let removed = false;
  const native = (integration as any).native as TerminalFileNative, run = native.run.bind(native);
  const mock = t.mock.method(native, 'run', async (args: string[], input?: Buffer) => { const result = await run(args, input); if (args[0] === 'retain' && args[4] === 'codex' && !removed) { removed = true; throw new Error('owned retain-then-error'); } return result; });
  try { await assert.rejects(() => integration.uninstall(), /retain-then-error/); } finally { mock.mock.restore(); }
  assert.equal(removed, true); assert.deepEqual(readFileSync(path), before); assert.equal((await integration.refreshStatus()).installed, true);
});


test('warm terminal status performs no recovery byte reads or native helper calls', async t => {
  let integration: TerminalIntegration | undefined;
  t.after(() => integration?.shutdown());
  const home = temporary(t);
  integration = terminal(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'));
  await integration.install('zsh', {});
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal((await integration.refreshStatus()).installed, true);
  let reads = 0, native = 0;
  const read = fs.readSync, spawn = childProcess.spawnSync;
  const readMock = t.mock.method(fs, 'readSync', (...args: Parameters<typeof fs.readSync>) => { reads++; return (read as (...args: any[]) => number)(...args); });
  const nativeMock = t.mock.method(childProcess, 'spawnSync', (...args: Parameters<typeof childProcess.spawnSync>) => { native++; return (spawn as (...args: any[]) => any)(...args); });
  syncBuiltinESMExports();
  try { for (let index = 0; index < 20; index++) assert.equal(integration.status().installed, true); }
  finally { readMock.mock.restore(); nativeMock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(reads, 0); assert.equal(native, 0);
});

test('standalone disable during CLI validation preserves its native selection and the prior registered account', { timeout:15_000 }, async t => {
  const { controller, directory, first, next } = await selectionFixture(t);
  await controller.invoke({ type:'terminal.select', id:first.id });
  let finish!: () => void, entered!: () => void;
  const waiting = new Promise<void>(ok => entered = ok), proceed = new Promise<void>(ok => finish = ok);
  const validator = controller as unknown as { ensureCli: () => Promise<void> };
  t.mock.method(validator, 'ensureCli', async () => { entered(); await proceed; });
  const refused = assert.rejects(controller.invoke({ type:'terminal.select', id:next.id }), /터미널 실행 방식/);
  try {
    await waiting;
    assert.equal(terminalRoutingSelection(directory, 'codex'), 'managed');
    assert.equal(readStoredState(directory).active.codex, first.id);
    const disable = spawnSync(join(directory, 'bin/swapdesk-native'), ['--disable','codex'], { encoding:'utf8' });
    assert.equal(disable.status,0,disable.stderr);
  } finally { finish(); }
  await refused;
  assert.equal(terminalRoutingSelection(directory,'codex'),'native');
  assert.equal(readStoredState(directory).active.codex, first.id);
});

test('copyCommand skips redundant terminal.json saves when configuration is unchanged', async t => {
  const home = temporary(t), directory = join(home, '.swapdesk'), a = account(home);
  const integration = terminal(home, directory, process.execPath, resolve('dist-electron/launcher.cjs'));
  t.after(() => integration.terminateOwned());
  const first = await integration.command(a, { claude: '/usr/local/bin/claude' });
  assert.ok(first.includes('--swapdesk-once'));
  const inode = statSync(integration.configFile).ino;
  const saveSpy = t.mock.method(integration as unknown as { save: (...args: unknown[]) => Promise<void> }, 'save');
  try {
    const second = await integration.command(a, { claude: '/usr/local/bin/claude' });
    assert.equal(second, first);
    assert.equal(saveSpy.mock.callCount(), 0);
    assert.equal(statSync(integration.configFile).ino, inode);
    await integration.command(a, { claude: '/opt/homebrew/bin/claude' });
    assert.equal(saveSpy.mock.callCount(), 1);
    assert.equal(JSON.parse(readFileSync(integration.configFile, 'utf8')).providers.claude, '/opt/homebrew/bin/claude');
  } finally { saveSpy.mock.restore(); }
});

test('generated shell shims invoke runtime directly without /usr/bin/env and missing account errors use provider display names', async t => {
  const home = temporary(t), directory = join(home, '.swapdesk'), store = new Store(directory);
  store.state.settings.language = 'en'; store.save();
  const integration = terminal(home, directory, process.execPath, resolve('dist-electron/launcher.cjs'));
  t.after(() => integration.terminateOwned());
  await integration.install('zsh', {});
  for (const provider of ['claude', 'codex'] as const) {
    const shim = readFileSync(join(integration.bin, provider), 'utf8');
    assert.ok(shim.includes(`' --dispatch ${provider} '`), shim);
    assert.ok(!shim.includes('_swapdesk_mode='), shim);
    assert.ok(!shim.includes('exec env ELECTRON_RUN_AS_NODE=1'), shim);
    const missing = spawnSync(join(integration.bin, provider), [], { cwd: home, encoding: 'utf8', env: { ...process.env, SWAPDESK_LANGUAGE: 'en' } });
    assert.equal(missing.status, 1);
    assert.ok(missing.stderr.includes(provider === 'claude' ? 'Claude Code' : 'Codex'), missing.stderr);
    assert.match(missing.stderr, /Run the original CLI directly:/);
    assert.doesNotMatch(missing.stderr, /Native CLI escape/);
  }
  // Corrupt terminal.json still honors saved state.json language before full config parsing.
  writeFileSync(integration.configFile, '{corrupt', { mode: 0o600 });
  const envWithoutLang = { ...process.env };
  delete envWithoutLang.SWAPDESK_LANGUAGE;
  const corrupt = spawnSync(process.execPath, [resolve('dist-electron/launcher.cjs'), integration.configFile, 'claude'], { cwd: home, encoding: 'utf8', env: envWithoutLang });
  assert.equal(corrupt.status, 1);
  assert.match(corrupt.stderr, /Run the original CLI directly:/);
  assert.doesNotMatch(corrupt.stderr, /Invalid terminal launcher configuration/);
});

test('copyCommand prefers verified swapdesk-native --dispatch and falls back cleanly when helper is absent or modified', async t => {
  const home = temporary(t), directory = join(home, '.swapdesk'), a = account(home);
  const integration = terminal(home, directory, process.execPath, resolve('dist-electron/launcher.cjs'));
  t.after(() => integration.terminateOwned());

  // Before native helper is prepared, command falls back to ELECTRON_RUN_AS_NODE=1.
  const unready = await integration.command(a, { claude: '/usr/local/bin/claude' });
  assert.match(unready, /^ELECTRON_RUN_AS_NODE=1 /);
  assert.ok(unready.includes(`--swapdesk-once --swapdesk-account ${shellQuote(a.id)}`));

  // Once native helper is prepared and verified, command uses swapdesk-native --dispatch.
  integration.prepareNative({ claude: '/usr/local/bin/claude' });
  const dispatched = await integration.command(a, { claude: '/usr/local/bin/claude' });
  assert.ok(dispatched.startsWith(`${shellQuote(join(integration.bin, 'swapdesk-native'))} --dispatch claude `), dispatched);
  assert.ok(dispatched.includes(`--swapdesk-once --swapdesk-account ${shellQuote(a.id)}`));

  // If the helper on disk is modified, helperStamp mismatches and command falls back cleanly.
  appendFileSync(join(integration.bin, 'swapdesk-native'), '\n');
  const fallback = await integration.command(a, { claude: '/usr/local/bin/claude' });
  assert.match(fallback, /^ELECTRON_RUN_AS_NODE=1 /);
});
