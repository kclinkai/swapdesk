import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Controller } from '../electron/controller';
import type { Account, ManagedSession, ProfileReconnect, Provider, Snapshot } from '../shared/types';
import { removeAccount, temporary } from './helpers';

const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {}, copyText: async () => {}, readText: async () => '' };
const fake = resolve('tests/fixtures/fake-cli.mjs');
const reconnectHint = /로그인 폴더 다시 연결/;

async function until(ready: () => boolean, what: string) {
  const end = Date.now() + 15_000;
  while (!ready()) { assert.ok(Date.now() < end, `Timed out waiting for ${what}`); await delay(20); }
}
function setup(t: TestContext) {
  const controllers: Controller[] = [];
  const root = temporary(t, async () => { for (const controller of controllers) await controller.shutdown().catch(() => {}); });
  const home = join(root, 'home'), data = join(home, '.swapdesk'), project = join(home, 'project');
  mkdirSync(project, { recursive: true }); writeFileSync(join(home, '.zshrc'), '# my settings\n');
  const open = async () => {
    const controller = new Controller(home, data, host, () => {});
    Object.assign(controller.store.state.settings, { claudePath: fake, codexPath: fake, language: 'ko' });
    controllers.push(controller); await controller.init(); await controller.terminalIntegration.refreshStatus();
    return controller;
  };
  const work = async (controller: Controller, account: Account) => {
    const session = await controller.invoke({ type: 'session.start', id: account.id, cwd: project, name: 'work', cols: 80, rows: 24 }) as ManagedSession;
    await until(() => !!controller.sessions.buffers.get(session.id) || session.state === 'error', 'the work screen');
    assert.equal(session.error, undefined);
    await controller.invoke({ type: 'session.stop', id: session.id });
  };
  const add = async (controller: Controller, provider: Provider, name: string) => {
    const account = await controller.invoke({ type: 'account.add', provider, name }) as Account;
    const session = await controller.invoke({ type: 'account.login', id: account.id }) as ManagedSession;
    await until(() => (session.loginState === 'complete' || session.loginState === 'error') && !controller.snapshot().refreshingAccountIds.length, 'the login result');
    assert.equal(session.loginState, 'complete', session.error);
    await work(controller, account);
    return account;
  };
  // Like a backup tool, this puts the same files back at the same path.
  const restore = (path: string) => {
    const saved = join(root, `backup-${readdirSync(root).length}`);
    renameSync(path, saved); execFileSync('/usr/bin/ditto', [saved, path]);
    return saved;
  };
  return { root, home, data, project, open, work, add, restore };
}
const preview = (controller: Controller, account: Account) => controller.invoke({ type: 'account.reconnect.preview', id: account.id }) as Promise<ProfileReconnect>;
async function reconnect(controller: Controller, account: Account) {
  const { revision } = await preview(controller, account);
  await controller.invoke({ type: 'account.reconnect.apply', id: account.id, revision, acceptBackup: true });
}
const saved = (data: string) => ['profile-roots.json', 'shared-workspace.json', 'terminal.json'].map(name => existsSync(join(data, name)) && readFileSync(join(data, name), 'utf8'));
const byName = (controller: Controller, name: string) => controller.store.state.accounts.find(account => account.name === name)!;

for (const scope of ['home', 'app data'] as const) test(`one reconnection makes every account and the terminal usable after the ${scope} is restored`, async t => {
  const { home, data, open, work, add, restore } = setup(t);
  // The user's own CLI must keep running from their terminal while the app is blocked.
  const version = execFileSync(process.execPath, [fake, '--version'], { encoding: 'utf8' }).trim();
  const native = () => spawnSync('/bin/zsh', ['-ic', 'claude --version'], { env: { HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, TERM: 'dumb' }, encoding: 'utf8', timeout: 20_000 });
  let controller = await open();
  const first = await add(controller, 'claude', 'one');
  for (const [provider, name] of [['claude', 'two'], ['codex', 'three']] as const) await add(controller, provider, name);
  await controller.invoke({ type: 'terminal.install', shell: 'zsh' });
  await controller.invoke({ type: 'terminal.select', id: first.id });
  await controller.shutdown();
  restore(scope === 'home' ? home : data);

  controller = await open();
  assert.equal(controller.terminalIntegration.status().recoveryRequired, true);
  // The account details offer the reconnection only while the app itself is connected.
  assert.equal((controller.snapshot() as Snapshot).cliSeparation.status, 'connected');
  const direct = native(); assert.deepEqual([direct.status, direct.stdout.trim()], [0, version], direct.stderr);
  for (const name of ['one', 'two', 'three']) await assert.rejects(work(controller, byName(controller, name)), reconnectHint);
  await assert.rejects(controller.invoke({ type: 'account.workspace.inspect', id: byName(controller, 'one').id }), reconnectHint);

  const before = saved(data), account = byName(controller, 'one'), found = await preview(controller, account);
  assert.deepEqual(found.shared?.map(item => item.directory).sort(), ['claude', 'codex'].map(provider => join(data, 'workspaces', provider)));
  assert.deepEqual(found.accounts, scope === 'home' ? [{ name: 'two' }, { name: 'three' }] : undefined);
  assert.equal(found.terminal, true);
  // Nothing is adopted by looking at it or without the user's approval.
  await assert.rejects(controller.invoke({ type: 'account.reconnect.apply', id: account.id, revision: found.revision }), /승인/);
  assert.deepEqual(saved(data), before);

  await controller.invoke({ type: 'account.reconnect.apply', id: account.id, revision: found.revision, acceptBackup: true });
  const usable = async () => {
    for (const { name } of controller.store.state.accounts) {
      await work(controller, byName(controller, name));
      await controller.invoke({ type: 'account.workspace.inspect', id: byName(controller, name).id });
      assert.equal(byName(controller, name).authError, undefined);
    }
    const terminal = await controller.terminalIntegration.refreshStatus();
    assert.deepEqual([terminal.installed, terminal.recoveryRequired, terminal.error], [true, undefined, undefined]);
  };
  await usable();
  await controller.shutdown(); controller = await open();
  await usable();
  await add(controller, 'claude', 'four');
  await controller.invoke({ type: 'terminal.uninstall' });
  assert.equal(readFileSync(join(home, '.zshrc'), 'utf8'), '# my settings\n');
  await controller.invoke({ type: 'terminal.install', shell: 'zsh' });
  const { revision } = await controller.invoke({ type: 'separation.inspect' }) as { revision: string };
  await controller.invoke({ type: 'separation.apply', revision });
  assert.equal(controller.store.state.cliDetachment?.status, 'detached');
});

test('a recovery stopped between any two saved records can be run again', async t => {
  const { home, data, open, work, add, restore } = setup(t);
  let controller = await open();
  await add(controller, 'claude', 'one'); await add(controller, 'claude', 'two');
  await controller.invoke({ type: 'terminal.install', shell: 'zsh' });
  await controller.shutdown();
  const stopped = new Error('stopped');
  const steps: Record<string, (controller: Controller) => void> = {
    'before the account registration': target => { target.profileRoots.rebind = () => { throw stopped; }; },
    'before the shared workspace record': target => {
      const inspect = target.workspace.inspectRestored.bind(target.workspace);
      target.workspace.inspectRestored = transcripts => ({ ...inspect(transcripts), apply: () => { throw stopped; } });
    },
    'before the terminal record': target => { target.terminalIntegration.reconnectRestored = async () => { throw stopped; }; },
  };
  for (const [step, stop] of Object.entries(steps)) {
    restore(home);
    controller = await open(); stop(controller);
    await assert.rejects(reconnect(controller, byName(controller, 'one')), { message: stopped.message }, step);
    await controller.shutdown();
    controller = await open();
    await reconnect(controller, byName(controller, 'one'));
    for (const name of ['one', 'two']) await work(controller, byName(controller, name));
    const terminal = await controller.terminalIntegration.refreshStatus();
    assert.equal(terminal.installed, true, `${step}: ${terminal.error}`);
    // A new installation gives the next restore its own terminal history.
    await controller.invoke({ type: 'terminal.uninstall' }); await controller.invoke({ type: 'terminal.install', shell: 'zsh' });
    await controller.shutdown();
  }
  const retired = readdirSync(data).filter(name => name.startsWith('terminal-recovery-restored-'));
  assert.equal(retired.length, Object.keys(steps).length);
});

test('an incomplete restore names the missing folder and changes nothing', async t => {
  const { data, home, open, work, add, restore } = setup(t);
  let controller = await open();
  const { directory, id } = await add(controller, 'claude', 'one'); await add(controller, 'codex', 'three');
  await controller.shutdown();
  restore(home);
  for (const missing of [join(data, 'workspaces/claude/projects'), join(directory, `.swapdesk-workspace-originals-${id}`)]) {
    const kept = join(home, 'kept'); renameSync(missing, kept);
    controller = await open();
    const before = saved(data);
    await assert.rejects(preview(controller, byName(controller, 'one')), error => {
      assert.match((error as Error).message, /백업에서 다음 위치에 복원/); assert.ok((error as Error).message.includes(missing)); return true;
    });
    assert.deepEqual(saved(data), before);
    await controller.shutdown();
    assert.equal(existsSync(missing), false);
    renameSync(kept, missing);
  }
  controller = await open();
  await reconnect(controller, byName(controller, 'one'));
  for (const name of ['one', 'three']) await work(controller, byName(controller, name));
});

test('one account that cannot be confirmed keeps its records while the others are reconnected', async t => {
  const { data, home, open, work, add, restore } = setup(t);
  let controller = await open();
  await add(controller, 'claude', 'one');
  const other = await add(controller, 'claude', 'two');
  await controller.shutdown();
  restore(home);
  controller = await open();
  // The restored folder now holds another person's login.
  Object.assign(byName(controller, 'two'), { identity: 'someone-else', email: 'someone-else@example.test' });
  const registry = () => JSON.parse(readFileSync(join(data, 'profile-roots.json'), 'utf8')).roots[other.id];
  const before = registry(), found = await preview(controller, byName(controller, 'one'));
  assert.equal(found.accounts?.length, 1); assert.equal(found.accounts[0].name, 'two'); assert.match(found.accounts[0].error!, /일치하지 않습니다/);
  await assert.rejects(preview(controller, byName(controller, 'two')), /일치하지 않습니다/);
  await reconnect(controller, byName(controller, 'one'));
  await work(controller, byName(controller, 'one'));
  await assert.rejects(work(controller, byName(controller, 'two')));
  assert.deepEqual(registry(), before);
});

for (const provider of ['claude', 'codex'] as const) test(`shared ${provider} settings still reach an account whose login folder was restored`, async t => {
  const { open, work, add, restore } = setup(t), claude = provider === 'claude';
  const settings = (controller: Controller, name: string) => join(byName(controller, name).directory, claude ? 'settings.json' : 'config.toml');
  const share = async (controller: Controller, days: number) => {
    const path = settings(controller, 'one'), old = existsSync(path) ? readFileSync(path, 'utf8') : '';
    writeFileSync(path, claude ? JSON.stringify({ ...JSON.parse(old || '{}'), cleanupPeriodDays: days }) : old.replace(/\n?\[tui\][^[]*/, '') + `\n[tui]\nnotifications = ["${days}"]\n`);
    for (const name of ['one', 'two']) await work(controller, byName(controller, name));
    assert.match(readFileSync(settings(controller, 'two'), 'utf8'), new RegExp(claude ? `"cleanupPeriodDays": ${days}` : `"${days}"`));
  };
  let controller = await open();
  for (const name of ['one', 'two']) await add(controller, provider, name);
  for (const days of [20, 21]) await share(controller, days);
  await controller.shutdown(); restore(byName(controller, 'two').directory);

  controller = await open(); await reconnect(controller, byName(controller, 'two'));
  for (const days of [22, 23]) await share(controller, days);
});

test('a different shared folder is refused even though its structure matches', async t => {
  const { data, open, work, add, project } = setup(t);
  let controller = await open();
  const account = await add(controller, 'claude', 'one');
  const root = join(data, 'workspaces/claude'), transcript = join(root, 'projects', 'project', 'recorded.jsonl');
  mkdirSync(join(root, 'projects', 'project'), { recursive: true }); writeFileSync(transcript, '{}\n');
  controller.store.state.sessions.find(session => session.accountId === account.id && session.cwd === project)!.transcript = transcript;
  controller.store.save();
  await controller.shutdown();
  const original = join(data, 'original'); renameSync(root, original); mkdirSync(root, { mode: 0o700 });
  for (const entry of readdirSync(original, { withFileTypes: true })) if (entry.isDirectory()) mkdirSync(join(root, entry.name));
  controller = await open();
  const before = saved(data);
  await assert.rejects(preview(controller, byName(controller, 'one')), /기록된 대화가 하나도 없어/);
  await assert.rejects(work(controller, byName(controller, 'one')), reconnectHint);
  assert.deepEqual(saved(data), before);
  await controller.shutdown();
  // The same folder is accepted once the recorded conversation is back.
  mkdirSync(join(root, 'projects', 'project')); copyFileSync(join(original, 'projects/project/recorded.jsonl'), transcript);
  controller = await open();
  assert.deepEqual((await preview(controller, byName(controller, 'one'))).shared, [{ directory: root, conversations: 1, missing: 0 }]);
  await reconnect(controller, byName(controller, 'one'));
  await work(controller, byName(controller, 'one'));
});

test('restored terminal files that no longer match their records are preserved', async t => {
  const { data, home, open, work, add, restore } = setup(t);
  let controller = await open();
  await add(controller, 'claude', 'one');
  await controller.invoke({ type: 'terminal.install', shell: 'zsh' });
  await controller.shutdown();
  restore(home);
  const launcher = join(data, 'bin/claude'), original = readFileSync(launcher, 'utf8');
  writeFileSync(launcher, original + '# edited\n');
  controller = await open();
  await reconnect(controller, byName(controller, 'one'));
  await work(controller, byName(controller, 'one'));
  assert.equal(readFileSync(launcher, 'utf8'), original + '# edited\n');
  assert.ok(lstatSync(join(data, 'terminal-recovery')).isDirectory());
  assert.equal((await controller.terminalIntegration.refreshStatus()).recoveryRequired, true);
  writeFileSync(launcher, original);
  // The terminal's own recovery screen finishes the rest once the file is back.
  const { revision, transactions } = await controller.invoke({ type: 'terminal.recovery.inspect' }) as { revision: string; transactions: { id: string; choices: string[] }[] };
  assert.deepEqual(transactions.map(item => item.choices), [['keep-current']]);
  await controller.invoke({ type: 'terminal.recovery.resolve', id: transactions[0].id, revision, action: 'keep-current' });
  assert.equal((await controller.terminalIntegration.refreshStatus()).installed, true);
});

test('terminal integration can be turned on again when it was off in the backup', async t => {
  const { home, data, open, add, restore } = setup(t);
  let controller = await open();
  await add(controller, 'claude', 'one');
  await controller.invoke({ type: 'terminal.install', shell: 'zsh' }); await controller.invoke({ type: 'terminal.uninstall' });
  await controller.shutdown();
  restore(home);
  controller = await open();
  await reconnect(controller, byName(controller, 'one'));
  const status = await controller.terminalIntegration.refreshStatus();
  assert.deepEqual([status.recoveryRequired, status.error], [undefined, undefined]);
  await controller.invoke({ type: 'terminal.install', shell: 'zsh' });
  assert.equal((await controller.terminalIntegration.refreshStatus()).installed, true);
  assert.ok(existsSync(join(data, 'bin/claude')));
});

test('a signed-out account reconnects by its own workspace links but not without them', async t => {
  const { data, home, open, add, restore } = setup(t);
  let controller = await open();
  const { directory } = await add(controller, 'codex', 'one');
  await controller.shutdown();
  restore(home);
  rmSync(join(directory, 'auth.json'), { force: true });
  controller = await open();
  const links = join(directory, 'sessions'), kept = join(home, 'kept-link');
  renameSync(links, kept);
  const before = saved(data);
  await assert.rejects(preview(controller, byName(controller, 'one')), /연결되어 있지 않습니다/);
  assert.deepEqual(saved(data), before);
  renameSync(kept, links);
  await reconnect(controller, byName(controller, 'one'));
  const session = await controller.invoke({ type: 'account.login', id: byName(controller, 'one').id }) as ManagedSession;
  await until(() => session.loginState === 'complete' || session.loginState === 'error', 'the login result');
  assert.equal(session.loginState, 'complete', session.error);
});

test('a default CLI account reconnects its shared folder and the other accounts', async t => {
  const { home, open, work, add, restore } = setup(t);
  mkdirSync(join(home, '.claude')); writeFileSync(join(home, '.claude/.fixture-auth.json'), '{}');
  let controller = await open();
  const base = await controller.invoke({ type: 'account.add', provider: 'claude', name: 'base', existing: true }) as Account;
  assert.equal(base.owned, false);
  await work(controller, base); await add(controller, 'claude', 'one');
  await controller.shutdown();
  restore(home);
  controller = await open();
  await assert.rejects(work(controller, byName(controller, 'base')), reconnectHint);
  assert.deepEqual((await preview(controller, byName(controller, 'base'))).accounts, [{ name: 'one' }]);
  await reconnect(controller, byName(controller, 'base'));
  for (const name of ['base', 'one']) await work(controller, byName(controller, name));
});

test('a removed account does not keep a restored app from being separated', async t => {
  const { home, open, add, restore } = setup(t);
  let controller = await open();
  await add(controller, 'claude', 'one');
  const removed = await add(controller, 'claude', 'two');
  await removeAccount(controller, removed.id);
  await controller.shutdown();
  restore(home);
  controller = await open();
  await reconnect(controller, byName(controller, 'one'));
  const { revision } = await controller.invoke({ type: 'separation.inspect' }) as { revision: string };
  await controller.invoke({ type: 'separation.apply', revision });
  assert.ok(realpathSync(join(removed.directory, 'projects')).startsWith(join(home, '.claude') + '/'));
});
