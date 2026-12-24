import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Controller } from '../electron/controller';
import { loginEmail } from '../shared/account-label';
import type { CliSettingsView } from '../shared/cli-settings';
import { unwrapCommandResult } from '../shared/response-schema';
import type { Account, ManagedSession, ProfileFolders, Provider, RemovedLogin } from '../shared/types';
import { removeAccount, temporary, writeFileWithMode } from './helpers';

const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {}, copyText: async () => {}, readText: async () => '' };
const fake = resolve('tests/fixtures/fake-cli.mjs');

function conversations({ provider, directory }: Account) {
  const folder = join(directory, provider === 'claude' ? 'projects' : 'sessions');
  return existsSync(folder) ? readdirSync(folder, { recursive: true }).map(String).filter(path => path.endsWith('.jsonl')).sort() : [];
}
function setup(t: TestContext) {
  let c!: Controller;
  const home = realpathSync(temporary(t, () => c.shutdown())), project = join(home, 'project'); mkdirSync(project);
  const open = async () => {
    c = new Controller(home, join(home, '.swapdesk'), host, () => {});
    Object.assign(c.store.state.settings, { claudePath: fake, codexPath: fake });
    await c.init(); return c;
  };
  const add = (provider: Provider, name: string, choice = {}) => c.invoke({ type: 'account.add', provider, name, ...choice }) as Promise<Account>;
  const folders = (provider: Provider, name?: string) => c.invoke({ type: 'account.folders', provider, name }) as Promise<ProfileFolders>;
  const login = (id: string) => c.invoke({ type: 'account.folders.inspect', id }) as Promise<RemovedLogin>;
  const signIn = (item: Pick<Account, 'directory'>, email = 'me@example.test') => writeFileSync(join(item.directory, '.fixture-auth.json'), JSON.stringify({ email }));
  const work = async (item: Account) => {
    await c.invoke({ type: 'account.refresh', id: item.id });
    const before = conversations(item).length;
    const session = await c.invoke({ type: 'session.start', id: item.id, cwd: project, name: 'work', cols: 80, rows: 24 }) as ManagedSession;
    for (const end = Date.now() + 15_000; conversations(item).length === before; await delay(20)) assert.ok(Date.now() < end && session.state !== 'error', session.error ?? 'work did not start');
    await c.invoke({ type: 'session.stop', id: session.id });
  };
  /** Adds an account, uses it and removes it, which leaves its folder. */
  const leave = async (provider: Provider, name: string) => {
    const item = await add(provider, name);
    signIn(item); await work(item); await removeAccount(c, item.id);
    return item;
  };
  const reconnect = async (item: Pick<Account, 'id' | 'provider'>, name: string) => add(item.provider, name, { removed: { id: item.id, revision: (await login(item.id)).revision } });
  return { home, open, controller: () => c, add, folders, login, signIn, work, leave, reconnect };
}
for (const provider of ['claude', 'codex'] as const) test(`a removed ${provider} account connects to its folder again with its login and conversations`, async t => {
  const { home, open, controller, folders, login, work, leave, reconnect } = setup(t);
  await open();
  const removed = await leave(provider, 'Personal'), directory = join(home, `.${provider}-personal`), earlier = conversations(removed);
  assert.equal(earlier.length, 1);
  assert.deepEqual(await folders(provider, 'Personal'), { create: `${directory}-2`, removed: [{ id: removed.id, directory }] });
  // Looking at the folder registers nothing.
  const { revision, ...reported } = await login(removed.id);
  assert.deepEqual([reported, controller().store.state.accounts], [{ connected: true, email: `.${provider}-personal@example.test` }, []]);

  const again = await reconnect(removed, 'Renamed');
  assert.deepEqual([again.directory, again.name, again.auth, again.email], [directory, 'Renamed', 'connected', reported.email]);
  assert.equal(existsSync(`${directory}-2`), false);
  assert.deepEqual(await folders(provider), { removed: [] });
  assert.deepEqual(conversations(again), earlier);
  await work(again);
  assert.equal(conversations(again).length, 2);

  await controller().shutdown(); await open();
  const saved = controller().store.state.accounts;
  assert.deepEqual(saved.map(item => [item.id, item.directory]), [[again.id, directory]]);
  await work(saved[0]);
});

test('a removed folder shows the Claude organization it is signed in to before it is connected', async t => {
  const { open, controller, login, leave, reconnect } = setup(t);
  await open();
  const removed = await leave('claude', 'Personal');
  // The same email can belong to a personal and a company organization.
  writeFileSync(join(removed.directory, '.fixture-identity-response.json'), JSON.stringify({ code: 0,
    stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'same@example.test', orgId: 'org-company', orgName: 'Company', subscriptionType: 'max' }) }));
  const shown = await login(removed.id), organization = { id: 'org-company', name: 'Company' };
  assert.deepEqual([shown.email, shown.organization], ['same@example.test', organization]);
  assert.deepEqual(unwrapCommandResult({ type: 'account.folders.inspect', id: removed.id }, { ok: true, value: shown }), shown);
  assert.equal(loginEmail(shown), 'Company · same@example.test');
  const again = await reconnect(removed, 'Personal');
  assert.deepEqual(controller().account(again.id).organization, organization);
});

test('a new account gets exactly the folder that was shown for it', async t => {
  const { home, open, add, folders, leave } = setup(t);
  await open(); await leave('claude', 'Personal');
  const { create } = await folders('claude', 'Personal');
  const fresh = await add('claude', 'Personal', { directory: create });
  assert.deepEqual([fresh.directory, fresh.auth], [join(home, '.claude-personal-2'), 'unknown']);
  // The shown name was taken meanwhile, so nothing is created under another one.
  await assert.rejects(add('claude', 'Personal', { directory: create }), { code: 'conflict' });
  assert.equal(existsSync(join(home, '.claude-personal-3')), false);
  symlinkSync(join(home, 'missing'), join(home, '.claude-dangling'));
  assert.equal((await folders('claude', 'Dangling')).create, join(home, '.claude-dangling-2'));
});

test('only the unchanged folder of a removed account can be connected again', async t => {
  const { home, open, controller, add, folders, login, leave } = setup(t);
  await open();
  const removed = await leave('claude', 'Personal'), { directory } = removed, moved = join(home, 'moved');
  const listed = async () => (await folders('claude')).removed.map(item => item.id);
  const refused = async (when: string) => {
    assert.deepEqual(await listed(), [], when);
    await assert.rejects(login(removed.id), { code: 'conflict' }, when);
    assert.deepEqual(controller().store.state.accounts.filter(item => item.id === removed.id), [], when);
  };
  assert.deepEqual((await folders('codex')).removed, [], 'the other service');
  const { revision } = await login(removed.id);
  await assert.rejects(add('codex', 'Personal', { removed: { id: removed.id, revision } }), { code: 'conflict' });
  assert.deepEqual(controller().store.state.accounts, []);

  renameSync(directory, moved); await refused('missing');
  symlinkSync(moved, directory); await refused('replaced with a link'); unlinkSync(directory);
  mkdirSync(directory); await refused('another folder at the same path'); rmSync(directory, { recursive: true });
  mkdirSync(join(home, '.claude'), { recursive: true });
  symlinkSync(join(home, '.claude'), directory); await refused('a link to the default folder'); unlinkSync(directory);
  renameSync(moved, directory);
  assert.deepEqual(await listed(), [removed.id]);

  await add('claude', 'Personal', { removed: { id: removed.id, revision: (await login(removed.id)).revision } });
  assert.deepEqual(await listed(), [], 'already registered');
  await assert.rejects(login(removed.id), { code: 'conflict' });
});

test('a login that changed after it was shown is not connected', async t => {
  const { open, controller, add, login, leave } = setup(t);
  await open();
  const removed = await leave('claude', 'Personal'), { revision } = await login(removed.id);
  writeFileSync(join(removed.directory, '.fixture-identity-response.json'), JSON.stringify({ code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'someone@example.test' }) }));
  await assert.rejects(add('claude', 'Personal', { removed: { id: removed.id, revision } }), { code: 'conflict' });
  assert.deepEqual(controller().store.state.accounts, []);
  assert.equal((await login(removed.id)).email, 'someone@example.test');
});

test('a signed-out folder is reported by the official CLI without opening the saved login', async t => {
  const { open, login, leave, reconnect } = setup(t);
  await open();
  const removed = await leave('claude', 'Personal'), credentials = join(removed.directory, '.credentials.json');
  rmSync(join(removed.directory, '.fixture-auth.json')); writeFileWithMode(credentials, 'not readable', 0o000);
  const { revision: _revision, ...reported } = await login(removed.id);
  assert.deepEqual(reported, { connected: false, email: null });
  const again = await reconnect(removed, 'Personal');
  assert.deepEqual([again.directory, again.auth], [removed.directory, 'unknown']);
});

test('a reconnected folder keeps its own settings until the user settles a difference', async t => {
  const { open, controller, add, signIn, work, leave, reconnect } = setup(t);
  await open();
  const removed = await leave('claude', 'Personal'), other = await add('claude', 'Other'), file = (item: Account) => join(item.directory, 'settings.json');
  signIn(other); await work(other);
  writeFileSync(file(removed), '{"model":"opus"}'); writeFileSync(file(other), '{"model":"haiku"}'); await work(other);
  const again = await reconnect(removed, 'Personal');
  assert.equal(readFileSync(file(again), 'utf8'), '{"model":"opus"}');
  await assert.rejects(work(again), /\(model\)/);
  assert.equal(readFileSync(file(again), 'utf8'), '{"model":"opus"}');
  assert.equal(controller().store.state.accounts.length, 2);
});

test('the folder of the original CLI is offered only while it can be added, and offering it changes nothing', async t => {
  const { home, open, controller, add, folders } = setup(t), directory = join(home, '.claude');
  await open();
  const offered = async () => (await folders('claude')).original;
  assert.equal(await offered(), undefined);
  symlinkSync(join(home, 'project'), directory);
  assert.equal(await offered(), undefined, 'a link cannot be added');
  rmSync(directory);
  await add('claude', 'Separate');
  assert.deepEqual([existsSync(directory), await offered()], [true, undefined], 'shared skills made the folder');
  writeFileSync(join(directory, '.credentials.json'), 'secret');
  const before = readdirSync(directory), accounts = controller().store.state.accounts.length;
  assert.equal(await offered(), true);
  assert.deepEqual([readdirSync(directory), readFileSync(join(directory, '.credentials.json'), 'utf8'), controller().store.state.accounts.length], [before, 'secret', accounts]);
  await add('claude', 'Original', { existing: true });
  assert.equal(await offered(), undefined, 'it is an account now');
});

for (const provider of ['claude', 'codex'] as const) for (const native of [false, true]) for (const kept of ['a choice for each account', 'permissions and model'] as const) test(`${kept} of a ${native ? 'default' : 'separate'} ${provider} account stay there after it is removed and connected again`, async t => {
  const { home, open, controller, add, signIn, work, reconnect } = setup(t), claude = provider === 'claude';
  const c = await open(), file = ({ directory }: Pick<Account, 'directory'>) => join(directory, claude ? 'settings.json' : 'config.toml');
  const read = (item: Account) => existsSync(file(item)) ? readFileSync(file(item), 'utf8') : '';
  const view = () => c.invoke({ type: 'cliSettings.get' }) as Promise<CliSettingsView>;
  const defaults = { directory: join(home, `.${provider}`) }; mkdirSync(defaults.directory); signIn(defaults);
  const connect = () => add(provider, 'Mine', native ? { existing: true } : {});
  const other = await add(provider, 'Other'); signIn(other); await work(other);
  const mine = await connect(); signIn(mine); await work(mine);
  let values = {}, settingsLocal: string[] | undefined;
  if (kept === 'a choice for each account') {
    writeFileSync(file(other), claude ? '{"cleanupPeriodDays":10,"permissions":{"defaultMode":"plan"}}' : 'model_verbosity = "low"\napproval_policy = "on-request"\n'); await work(other);
    writeFileSync(file(mine), claude ? '{"cleanupPeriodDays":20,"permissions":{"defaultMode":"bypassPermissions"}}' : 'model_verbosity = "high"\napproval_policy = "never"\n');
    const { conflicts, conflictRevision } = await view();
    await c.invoke({ type: 'cliSettings.resolve', provider, revision: conflictRevision!, choices: Object.fromEntries(conflicts!.map(({ id }) => [id, 'each' as const])) });
    settingsLocal = [claude ? 'cleanupPeriodDays' : 'model_verbosity'];
  } else {
    if (!native) {
      writeFileSync(file(defaults), claude ? '{"permissions":{"defaultMode":"bypassPermissions"}}' : 'approval_policy = "never"\nsandbox_mode = "danger-full-access"\n');
      const { revision } = await c.invoke({ type: 'account.permissions.preview', id: mine.id, source: 'default' }) as { revision: string };
      await c.invoke({ type: 'account.permissions.apply', id: mine.id, source: 'default', revision });
    }
    values = claude ? { model: 'opus' } : { model: 'gpt-6-luna', effort: 'high' };
    await c.invoke({ type: 'cliSettings.account', provider, id: mine.id, values, expected: (await view()).revision });
  }
  await work(mine); await work(other);
  const before = [read(mine), read(other)];
  assert.notEqual(before[0], before[1]);
  await removeAccount(c, mine.id); await work(other);
  // Another login in the same folder still has the settings of that folder.
  signIn(mine, 'someone@example.test');
  const again = native ? await connect() : await reconnect(mine, 'Mine');
  await work(other); await work(controller().store.state.accounts.find(item => item.id === again.id)!); await work(other);
  assert.deepEqual([read(again), read(other)], before);
  const row = (await view()).accounts.find(item => item.id === again.id)!;
  assert.deepEqual([row.overrides, row.settingsLocal, !!row.permissionsLocal], [values, settingsLocal, !native || kept === 'a choice for each account']);
});

for (const provider of ['claude', 'codex'] as const) test(`a ${provider} folder left by a version that kept no record adds nothing to the other accounts before the user decides`, async t => {
  const { home, open, add, signIn, work, reconnect } = setup(t), c = await open(), claude = provider === 'claude';
  const file = (item: Account) => join(item.directory, claude ? 'settings.json' : 'config.toml'), text = claude
    ? '{"model":"opus","cleanupPeriodDays":20,"permissions":{"defaultMode":"bypassPermissions"}}' : 'model = "gpt-6-luna"\nmodel_verbosity = "high"\napproval_policy = "never"\n';
  const other = await add(provider, 'Other'); signIn(other); await work(other);
  const ledgers = ['cli-settings.json', 'shared-profile-settings.json'].map(name => join(home, '.swapdesk', name)), before = ledgers.map(ledger => readFileSync(ledger));
  const mine = await add(provider, 'Mine'); signIn(mine); writeFileSync(file(mine), text);
  await removeAccount(c, mine.id); ledgers.forEach((ledger, index) => writeFileSync(ledger, before[index]));
  const again = await reconnect(mine, 'Mine');
  await assert.rejects(work(again), /공통 CLI 설정에서 사용할 값을 고르세요/); await work(other);
  assert.deepEqual([readFileSync(file(again), 'utf8'), existsSync(file(other))], [text, false]);
  const { conflicts, conflictRevision } = await c.invoke({ type: 'cliSettings.get' }) as CliSettingsView;
  await c.invoke({ type: 'cliSettings.resolve', provider, revision: conflictRevision!, choices: Object.fromEntries(conflicts!.map(({ id }) => [id, 'each' as const])) });
  await work(again); await work(other); await work(again);
  assert.deepEqual([readFileSync(file(again), 'utf8'), existsSync(file(other))], [text, false]);
});

test('a value of its own that changed while the account was removed is settled by the user', async t => {
  const { open, add, signIn, work, reconnect } = setup(t), c = await open(), file = (item: Account) => join(item.directory, 'settings.json');
  const view = () => c.invoke({ type: 'cliSettings.get' }) as Promise<CliSettingsView>;
  const other = await add('claude', 'Other'), mine = await add('claude', 'Mine');
  for (const item of [other, mine]) { signIn(item); await work(item); }
  await c.invoke({ type: 'cliSettings.account', provider: 'claude', id: mine.id, values: { model: 'opus', language: 'French' }, expected: (await view()).revision });
  await removeAccount(c, mine.id); writeFileSync(file(mine), '{"model":"haiku","language":"French"}');
  const again = await reconnect(mine, 'Mine');
  await assert.rejects(work(again)); await work(other);
  const { conflicts, conflictRevision } = await view();
  assert.deepEqual(conflicts!.map(({ id, accounts }) => [id, accounts.map(item => item.id)]), [['claude:cli:model', [mine.id]]]);
  await c.invoke({ type: 'cliSettings.resolve', provider: 'claude', revision: conflictRevision!, choices: { 'claude:cli:model': 'shared' } });
  await work(again); await work(other);
  assert.deepEqual([JSON.parse(readFileSync(file(mine), 'utf8')), existsSync(file(other))], [{ language: 'French' }, false]);
});
