import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { parse, stringify, type TomlTable } from 'smol-toml';
import { Controller } from '../electron/controller';
import { directoryIdentity } from '../electron/file-publication';
import { SharedProfileSettings } from '../electron/shared-profile-settings';
import type { CliSettingsView } from '../shared/cli-settings';
import { prepareAccountRemoval } from '../shared/account-removal';
import { localizeMessage } from '../shared/localization';
import type { Account, Command, CommandResult, ManagedSession, Provider } from '../shared/types';
import { account, temporary } from './helpers';

const entry = resolve('dist-electron/launcher.cjs');
type Config = Record<string, unknown>;
type Context = Parameters<typeof temporary>[0];
const hook = (command: string) => [{ hooks: [{ type: 'command', command }] }];
const github = (repo: string) => ({ source: { source: 'github', repo } });
const settingsFile = (provider: Provider) => provider === 'claude' ? 'settings.json' : 'config.toml';
const plain = (value: unknown) => JSON.parse(JSON.stringify(value ?? null)) as Config;

// A launch only synchronizes the account it starts.
function launches(t: Context, provider: Provider, count = 3) {
  const home = realpathSync(temporary(t)), directory = join(home, '.swapdesk'), shared = join(directory, 'shared');
  mkdirSync(shared, { recursive: true });
  const accounts = Array.from({ length: count }, () => account(home, { provider })), root = directoryIdentity(shared);
  const path = (item: Account, name = settingsFile(provider)) => join(item.directory, name);
  const settings = () => new SharedProfileSettings(directory, entry, undefined, home);
  const decode = (text: string) => plain(provider === 'claude' ? JSON.parse(text) : parse(text));
  return {
    home, accounts, path, settings, ledger: join(directory, 'shared-profile-settings.json'),
    write: (item: Account, value: Config) => writeFileSync(path(item), provider === 'claude' ? JSON.stringify(value) : stringify(value as TomlTable)),
    read: (item: Account) => existsSync(path(item)) ? decode(readFileSync(path(item), 'utf8')) : {},
    common: () => decode(readFileSync(join(shared, settingsFile(provider)), 'utf8')),
    launch: (item: Account) => settings().sync([item], item, x => directoryIdentity(x.directory), root),
  };
}
const existing = {
  claude: JSON.stringify({ permissions: { allow: ['Bash(ls)'], deny: ['Read(./secret)'], defaultMode: 'plan' }, hooks: { Stop: hook('say done') }, env: { FOO: '1' }, cleanupPeriodDays: 3650, statusLine: { type: 'command', command: '~/mine.sh' }, theme: 'light', enabledPlugins: {} }, null, 2),
  codex: '# Mine\napproval_policy = "untrusted"\nsandbox_mode = "read-only"\nnotify = ["say", "done"]\n\n[history]\npersistence = "none"\n\n[tui]\ntheme = "light"\n\n[features]\nnetwork_proxy = true\n',
};
for (const provider of ['claude', 'codex'] as const) test(`existing ${provider} settings survive when an account without settings worked first`, t => {
  const { accounts: [fresh, original], path, read, launch } = launches(t, provider);
  launch(fresh); launch(fresh);
  writeFileSync(path(original), existing[provider]);
  for (let run = 0; run < 2; run++) { launch(original); launch(fresh); }
  assert.equal(readFileSync(path(original), 'utf8'), existing[provider]);
  const { env, ...shared } = read(original);
  assert.deepEqual(read(fresh), shared);
});
test('existing Claude screen preferences survive when an account without them worked first', t => {
  const { accounts: [fresh, original], path, launch } = launches(t, 'claude');
  const text = JSON.stringify({ theme: 'light', editorMode: 'vim', oauthAccount: { emailAddress: 'a@example.test' } });
  writeFileSync(path(fresh, '.claude.json'), '{"projects":{}}'); launch(fresh);
  writeFileSync(path(original, '.claude.json'), text); launch(original); launch(fresh);
  assert.equal(readFileSync(path(original, '.claude.json'), 'utf8'), text);
  assert.deepEqual(JSON.parse(readFileSync(path(fresh, '.claude.json'), 'utf8')), { projects: {}, theme: 'light', editorMode: 'vim' });
});

for (const [name, provider, text] of [
  ['settings.json', 'claude', '{"model":"opus",}'], ['.claude.json', 'claude', '["theme"]'], ['config.toml', 'codex', 'experimental_bearer_token = "private-value\n'],
] as const) test(`a mistake in ${name} stops only that account and names the file without repeating a line of it`, t => {
  const { accounts: [first, broken], path, launch, settings } = launches(t, provider);
  launch(first); launch(broken);
  const file = path(broken, name), before = existsSync(file) ? readFileSync(file) : undefined;
  writeFileSync(file, text);
  const message = `${file} 파일의 형식이 잘못되어 사용할 수 없습니다. 파일을 고친 뒤 다시 시도하세요. 파일은 바꾸지 않았습니다.`;
  assert.throws(() => launch(broken), { message });
  assert.equal(settings().conflicts([first, broken], x => directoryIdentity(x.directory)).failures.get(broken.id) instanceof Error, true);
  assert.equal(readFileSync(file, 'utf8'), text);
  launch(first);
  for (const language of ['en', 'zh-CN'] as const) assert.match(localizeMessage(message, language), new RegExp(`^(?!.*[가-힣]).*${name.replace('.', '\\.')}`));
  writeFileSync(file, before ?? (provider === 'claude' ? '{}' : '')); launch(broken);
});

const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
for (const [provider, settings, expected] of [
  ['claude', [{ theme: 'dark', hooks: { Stop: hook('a') }, enabledPlugins: { one: true } }, { hooks: { PreToolUse: hook('b') }, enabledPlugins: { two: false }, extraKnownMarketplaces: { team: github('x/team') } }, { permissions: { deny: ['Read(./secret)'] }, theme: 'dark' }],
    { theme: 'dark', hooks: { Stop: hook('a'), PreToolUse: hook('b') }, enabledPlugins: { one: true, two: false }, extraKnownMarketplaces: { team: github('x/team') }, permissions: { deny: ['Read(./secret)'] } }],
  ['codex', [{ tui: { theme: 'dark' }, features: { shell_tool: true } }, { tui: { notifications: true }, features: { web: false }, notify: ['say'] }, { approval_policy: 'untrusted', tui: { theme: 'dark' } }],
    { approval_policy: 'untrusted', notify: ['say'], tui: { theme: 'dark', notifications: true }, features: { shell_tool: true, web: false } }],
] as [Provider, Config[], Config][]) test(`${provider} accounts end with the same settings in whatever order they join`, t => {
  const results = orders.map(order => {
    const { accounts, common, launch, read, write } = launches(t, provider);
    settings.forEach((value, index) => write(accounts[index], value));
    for (const index of [...order, ...order]) launch(accounts[index]);
    for (const item of accounts) assert.deepEqual(read(item), common());
    return common();
  });
  for (const result of results) assert.deepEqual(result, expected);
});

for (const [provider, common, mine, items] of [
  ['claude', { theme: 'dark', hooks: { Stop: hook('a') } }, { theme: 'light', hooks: { Stop: hook('b') }, cleanupPeriodDays: 9 }, ['theme', 'hooks.Stop']],
  ['codex', { notify: ['a'], tui: { theme: 'dark' } }, { notify: ['b'], tui: { theme: 'light', notifications: true } }, ['notify', 'tui.theme']],
] as [Provider, Config, Config, string[]][]) test(`different ${provider} settings stop the account that joins until one of them is chosen`, t => {
  for (const choice of ['shared', 'own'] as const) {
    const { accounts: [first, original], path, ledger, read, write, launch } = launches(t, provider);
    write(first, common); launch(first);
    write(original, mine);
    const files = [ledger, path(first), path(original)], before = files.map(file => readFileSync(file));
    for (let run = 0; run < 2; run++) assert.throws(() => launch(original), (error: Error) => {
      for (const item of items) assert.ok(error.message.includes(item), error.message);
      assert.ok(!error.message.includes('cleanupPeriodDays') && !error.message.includes('notifications'));
      assert.ok(error.message.includes(path(original)));
      for (const language of ['en', 'zh-CN'] as const) assert.doesNotMatch(localizeMessage(error.message, language), /[가-힣]/);
      return true;
    });
    files.forEach((file, index) => assert.deepEqual(readFileSync(file), before[index]));
    const [from, to] = choice === 'shared' ? [first, original] : [original, first];
    const value = read(to);
    for (const [key, name] of items.map(item => item.split('.'))) {
      if (!name) { if (choice === 'shared') delete value[key]; else value[key] = read(from)[key]; }
      else if (choice === 'shared') delete (value[key] as Config)[name]; else (value[key] as Config)[name] = (read(from)[key] as Config)[name];
    }
    write(to, value); launch(to); launch(original); launch(first);
    const chosen = choice === 'shared' ? common : mine;
    for (const item of [first, original]) for (const [key, name] of items.map(entry => entry.split('.'))) {
      assert.deepEqual(name ? (read(item)[key] as Config)[name] : read(item)[key], name ? (chosen[key] as Config)[name] : chosen[key]);
    }
  }
});
test('different Claude screen preferences stop the account that joins', t => {
  const { accounts: [first, original], path, launch } = launches(t, 'claude');
  writeFileSync(path(first, '.claude.json'), '{"theme":"dark"}'); launch(first);
  writeFileSync(path(original, '.claude.json'), '{"theme":"light","verbose":true}');
  for (let run = 0; run < 2; run++) assert.throws(() => launch(original), (error: Error) => /theme/.test(error.message) && !/verbose/.test(error.message) && error.message.includes(path(original, '.claude.json')));
  assert.equal(readFileSync(path(original, '.claude.json'), 'utf8'), '{"theme":"light","verbose":true}');
  writeFileSync(path(original, '.claude.json'), '{"verbose":true}'); launch(original); launch(first);
  for (const item of [first, original]) assert.deepEqual(JSON.parse(readFileSync(path(item, '.claude.json'), 'utf8')), { theme: 'dark', verbose: true });
});

// Claude 2.1.353 to 2.1.356 remove "theme":"dark" from .claude.json when they start.
test('an account that names the default Claude theme works when the shared settings have no theme', t => {
  const { accounts: [first, second, late], path, settings, launch } = launches(t, 'claude'), file = (item: Account) => path(item, '.claude.json');
  const write = (item: Account, value: Config) => writeFileSync(file(item), JSON.stringify(value));
  const differing = (item: Account) => settings().conflicts([item], x => directoryIdentity(x.directory)).conflicts.map(({ id }) => id);
  write(first, { theme: 'light' }); launch(first); write(second, {}); launch(second);
  // The CLI leaves no value when the user returns to the default.
  write(first, {}); launch(first);
  write(second, { theme: 'dark' }); assert.deepEqual(differing(second), []); launch(second);
  write(late, { theme: 'dark', verbose: true }); assert.deepEqual(differing(late), []); launch(late);
  assert.equal(JSON.parse(readFileSync(file(late), 'utf8')).verbose, true);
  write(second, { theme: 'light' }); launch(second); launch(first);
  assert.equal(JSON.parse(readFileSync(file(first), 'utf8')).theme, 'light');
});
test('the default theme that Claude removes from an account is not an edit', t => {
  const { accounts: [first, second], path, launch } = launches(t, 'claude'), file = (item: Account) => path(item, '.claude.json');
  writeFileSync(file(first), '{"theme":"dark"}'); launch(first); launch(second);
  writeFileSync(file(first), '{}'); launch(first);
  assert.equal(readFileSync(file(first), 'utf8'), '{}');
  writeFileSync(file(second), '{"theme":"light"}'); launch(second); launch(first);
  assert.equal(JSON.parse(readFileSync(file(first), 'utf8')).theme, 'light');
});

const deny = ['Read(./secret)'];
for (const [name, provider, common, mine, result] of [
  ['rules the shared settings lack', 'claude', {}, { permissions: { deny } }, { permissions: { deny } }],
  ['more rules than the shared settings', 'claude', { permissions: { defaultMode: 'plan' } }, { permissions: { defaultMode: 'plan', deny } }, { permissions: { defaultMode: 'plan', deny } }],
  ['fewer rules than the shared settings', 'claude', { permissions: { allow: ['Bash(ls)'], deny } }, { permissions: { deny } }, { permissions: { allow: ['Bash(ls)'], deny } }],
  ['other deny rules', 'claude', { permissions: { deny: ['Read(./other)'] } }, { permissions: { deny } }, null],
  ['deny rules next to shared allow rules', 'claude', { permissions: { allow: ['Bash'] } }, { permissions: { deny } }, null],
  ['a sandbox next to a shared permission mode', 'claude', { permissions: { defaultMode: 'acceptEdits' } }, { sandbox: { enabled: true } }, null],
  ['full access next to a shared approval policy', 'codex', { approval_policy: 'never' }, { sandbox_mode: 'danger-full-access' }, null],
  ['a proxy next to a shared sandbox', 'codex', { sandbox_mode: 'read-only' }, { features: { network_proxy: true } }, null],
] as [string, Provider, Config, Config, Config | null][]) test(`an account that joins with ${name} never ends with permissions that no account had`, t => {
  const { accounts: [first, original], path, read, write, launch } = launches(t, provider);
  write(first, common); launch(first);
  write(original, mine);
  const before = [first, original].map(item => readFileSync(path(item)));
  if (result) {
    for (const item of [original, first, original]) launch(item);
    for (const item of [first, original]) assert.deepEqual(read(item), result);
  } else {
    for (let run = 0; run < 2; run++) assert.throws(() => launch(original), /공통 설정과/);
    [first, original].forEach((item, index) => assert.deepEqual(readFileSync(path(item)), before[index]));
  }
});

test('settings removed from the shared ones do not return with an account that joins later', t => {
  const shared = { theme: 'dark', statusLine: { type: 'command', command: '~/mine.sh' }, enabledPlugins: { kept: true, removed: true }, hooks: { Stop: hook('a') } };
  const remaining = { theme: 'dark', enabledPlugins: { kept: true } };
  for (const choice of ['remove', 'add again'] as const) {
    const { accounts: [a, b, late], common, read, write, launch } = launches(t, 'claude');
    write(a, shared); launch(a); launch(b);
    write(b, remaining); launch(b); launch(a);
    write(late, shared);
    for (let run = 0; run < 2; run++) assert.throws(() => launch(late), (error: Error) => ['statusLine', 'enabledPlugins.removed', 'hooks'].every(item => error.message.includes(item)));
    assert.deepEqual(read(late), shared); assert.deepEqual(common(), remaining); assert.deepEqual(read(a), remaining);
    const [target, value] = choice === 'remove' ? [late, remaining] as const : [a, shared] as const;
    write(target, value); launch(target);
    for (const item of [late, a, b]) { launch(item); assert.deepEqual(read(item), value); }
  }
});
test('an account that joins keeps its own marketplace and shares the rest', t => {
  const { accounts: [first, original], ledger, read, write, launch } = launches(t, 'claude');
  const own = { source: { source: 'url', url: 'https://plugins.invalid/m.json', headers: { 'X-Api-Key': 'synthetic-key' } } };
  write(first, { extraKnownMarketplaces: { team: github('x/team') } }); launch(first);
  const mine = { extraKnownMarketplaces: { team: own, extra: github('x/extra') }, hooks: { Stop: hook('a') } };
  write(original, mine);
  for (const item of [original, first, original]) launch(item);
  assert.deepEqual(read(original), mine);
  assert.deepEqual(read(first), { extraKnownMarketplaces: { team: github('x/team'), extra: github('x/extra') }, hooks: { Stop: hook('a') } });
  assert.ok(!readFileSync(ledger, 'utf8').includes('synthetic-'));
});
test('an empty table recorded by an earlier version does not stop the account that adds the first item', t => {
  for (const order of ['changed account first', 'other account first'] as const) {
    const { accounts: [a, b], ledger, read, write, launch } = launches(t, 'claude');
    const empty = { theme: 'dark', extraKnownMarketplaces: {} }, added = { theme: 'dark', extraKnownMarketplaces: { extra: github('x/extra') } };
    for (const item of [a, b]) write(item, empty);
    launch(a); launch(b);
    const recorded = JSON.parse(readFileSync(ledger, 'utf8')), digest = createHash('sha256').update('{}').digest('hex');
    recorded.defaults.claude.extraKnownMarketplaces = {};
    for (const item of [a, b]) recorded.baselines[item.id].extraKnownMarketplaces = digest;
    writeFileSync(ledger, JSON.stringify(recorded) + '\n');
    write(a, added);
    for (const item of order === 'other account first' ? [b, a, b] : [a, b]) launch(item);
    assert.deepEqual(read(a), added, order); assert.deepEqual(read(b), added, order);
  }
});
test('folders written in another way are the same, and other folders stop the account that joins', t => {
  for (const [common, mine, same] of [
    [['~/x', '/tmp/y'], ['HOME/x', '/tmp/a/../y/'], true], [['HOME/x'], ['~/x/'], true], [['../x'], ['HOME/x'], true], [['HOME/x'], ['../x'], true],
    [['~/x'], ['~/y'], false], [['~/x'], ['~/x/y'], false], [['~/x'], ['x'], false], [['~/x'], ['~/x', '~/y'], false], [['~/x', '~/y'], ['HOME/x'], false],
  ] as [string[], string[], boolean][]) {
    const { home, accounts: [first, original], path, read, write, launch } = launches(t, 'codex', 2);
    const settings = (paths: string[]) => ({ sandbox_mode: 'workspace-write', sandbox_workspace_write: { writable_roots: paths.map(item => item.replace('HOME', home)) } });
    write(first, settings(common)); launch(first);
    write(original, settings(mine));
    const before = readFileSync(path(original));
    if (same) for (const item of [original, first, original]) { launch(item); assert.deepEqual(read(item), settings(common)); }
    else {
      for (let run = 0; run < 2; run++) assert.throws(() => launch(original), /\(sandbox_workspace_write\.writable_roots\)/);
      assert.deepEqual(readFileSync(path(original)), before); assert.deepEqual(read(first), settings(common));
    }
  }
});
test('an account that joins with a part of one Codex feature neither loses nor removes the rest', t => {
  const whole = { features: { multi_agent_v2: { enabled: true, usage_hint_enabled: false } } }, part = { features: { multi_agent_v2: { enabled: true } } };
  for (const values of [[whole, part], [part, whole]]) {
    const { accounts, read, write, launch } = launches(t, 'codex', 2);
    accounts.forEach((item, index) => write(item, values[index]));
    for (const item of [...accounts, ...accounts]) launch(item);
    for (const item of accounts) assert.deepEqual(read(item), whole);
  }
  const { accounts: [first, late], read, write, launch } = launches(t, 'codex', 2);
  write(first, whole); launch(first); write(first, part); launch(first);
  write(late, whole);
  assert.throws(() => launch(late), /\(features\.multi_agent_v2\.usage_hint_enabled\)/);
  write(late, { features: { multi_agent_v2: { enabled: false } } });
  assert.throws(() => launch(late), /\(features\.multi_agent_v2\.enabled\)/);
  assert.deepEqual(read(first), part);
});
for (const edited of [false, true]) test(`a default account added again ${edited ? 'stops only at what was edited meanwhile' : 'follows the shared settings it had'}`, t => {
  const { accounts: [first, original], path, settings, common, read, write, launch } = launches(t, 'claude', 2);
  original.owned = false;
  const earlier = { theme: 'dark', statusLine: { type: 'command', command: '~/mine.sh' }, permissions: { deny: ['Read(./a)'] }, enabledPlugins: { one: true, two: true } };
  const latest = { theme: 'light', permissions: { deny: ['Read(./a)', 'Read(./b)'] }, enabledPlugins: { one: true } };
  const preferences = (item: Account) => path(item, '.claude.json');
  write(original, earlier); writeFileSync(preferences(original), '{"theme":"dark","verbose":true}');
  launch(original); launch(first);
  write(first, latest); writeFileSync(preferences(first), '{"theme":"light"}'); launch(first);
  settings().forget(original);
  const again = { ...original, id: randomUUID() };
  if (edited) {
    write(again, { ...earlier, permissions: { deny: ['Read(./c)'] } });
    for (let run = 0; run < 2; run++) assert.throws(() => launch(again), /\(permissions\.deny\)/);
    assert.deepEqual(read(again), { ...earlier, permissions: { deny: ['Read(./c)'] } });
    write(again, earlier); writeFileSync(preferences(again), '{"theme":"blue","verbose":true}');
    assert.throws(() => launch(again), /\(theme\)/);
    assert.equal(readFileSync(preferences(again), 'utf8'), '{"theme":"blue","verbose":true}');
    writeFileSync(preferences(again), '{"theme":"dark","verbose":true}');
  }
  for (const item of [again, first, again]) {
    launch(item);
    assert.deepEqual(read(item), latest); assert.deepEqual(JSON.parse(readFileSync(preferences(item), 'utf8')), { theme: 'light' });
  }
  assert.deepEqual(common(), latest);
});

const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {}, copyText: async () => {}, readText: async () => '' };
function controller(t: Context) {
  const home: string = realpathSync(temporary(t, () => c.shutdown()));
  const c = new Controller(home, join(home, '.swapdesk'), host, () => {});
  Object.assign(c.store.state.settings, { claudePath: resolve('tests/fixtures/fake-cli.mjs'), codexPath: resolve('tests/fixtures/fake-cli.mjs') });
  const add = (provider: Provider, name?: string) => c.invoke({ type: 'account.add', provider, name: name ?? 'Default', ...(name ? {} : { existing: true }) }) as Promise<Account>;
  async function work(item: Account) {
    writeFileSync(join(item.directory, '.fixture-auth.json'), JSON.stringify({ email: `${item.id}@example.test` }));
    await c.invoke({ type: 'account.refresh', id: item.id });
    const session = await c.invoke({ type: 'session.start', id: item.id, cwd: home, name: 'Work' }) as ManagedSession;
    for (const end = Date.now() + 15_000; !c.sessions.buffers.get(session.id); await delay(25)) assert.ok(Date.now() < end, 'work did not start');
    await c.invoke({ type: 'session.stop', id: session.id });
  }
  const copy = (provider: Provider, settingsSource = 'default') => c.invoke({ type: 'account.add', provider, name: 'Copy', settingsSource }) as Promise<CommandResult<{ type: 'account.add' } & Command>>;
  const remove = async (item: Account) => c.invoke((await prepareAccountRemoval(c.store.state, item.id)).command);
  const view = async () => await c.invoke({ type: 'cliSettings.get' }) as CliSettingsView;
  return { home, c, add, copy, remove, work, view };
}
for (const provider of ['claude', 'codex'] as const) test(`the default ${provider} folder keeps its settings when a new account works first`, async t => {
  const { home, add, work } = controller(t), folder = join(home, `.${provider}`), file = join(folder, settingsFile(provider));
  const text = provider === 'claude' ? JSON.stringify({ ...JSON.parse(existing.claude), model: 'opus', includeCoAuthoredBy: false }, null, 2) : 'model = "gpt-6"\n' + existing.codex;
  mkdirSync(folder); writeFileSync(file, text);
  const original = await add(provider), fresh = await add(provider, 'New');
  await work(fresh); await work(original); await work(fresh);
  assert.equal(readFileSync(file, 'utf8'), text);
  assert.ok(readFileSync(join(fresh.directory, settingsFile(provider)), 'utf8').includes(provider === 'claude' ? '"opus"' : '"gpt-6"'));
});
for (const [name, setting] of [['settings', 'settings.json'], ['screen preferences', '.claude.json']]) test(`a default account stopped by different ${name} is left out of every shared record`, async t => {
  const { home, c, add, work } = controller(t), folder = join(home, '.claude'), file = join(folder, setting);
  mkdirSync(join(folder, 'projects/example'), { recursive: true }); writeFileSync(join(folder, 'projects/example/note.txt'), 'mine');
  writeFileSync(join(folder, 'settings.json'), '{"model":"opus"}');
  writeFileSync(file, JSON.stringify({ ...(setting === 'settings.json' ? { model: 'opus' } : {}), theme: 'light' }));
  const original = await add('claude'), fresh = await add('claude', 'New');
  writeFileSync(join(fresh.directory, setting), '{"theme":"dark"}'); await work(fresh);
  const files = ['shared-profile-settings.json', 'shared-claude-preferences.json', 'cli-settings.json', 'shared-workspace.json'].map(name => join(c.store.directory, name)), before = files.map(path => readFileSync(path));
  await assert.rejects(work(original), (error: Error) => /\(theme\)/.test(error.message) && error.message.includes(file));
  files.forEach((path, index) => assert.deepEqual(readFileSync(path), before[index], path));
  assert.ok(lstatSync(join(folder, 'projects')).isDirectory());
  writeFileSync(file, readFileSync(file, 'utf8').replace('light', 'dark'));
  await work(original);
  assert.equal(readFileSync(join(folder, 'projects/example/note.txt'), 'utf8'), 'mine');
});
const imports = {
  claude: {
    shared: { model: 'opus', outputStyle: 'Explanatory', permissions: { defaultMode: 'plan', deny: ['Read(./secret)'] } },
    copied: { model: 'sonnet', effortLevel: 'high', outputStyle: 'Learning', spinnerTipsEnabled: false, permissions: { defaultMode: 'acceptEdits', allow: ['Bash(ls)'] } },
    replaced: ['model', 'effortLevel', 'permissions.defaultMode', 'permissions.allow', 'outputStyle'], added: { spinnerTipsEnabled: false },
  },
  codex: {
    shared: { model: 'gpt-6', personality: 'friendly', approval_policy: 'untrusted', sandbox_mode: 'read-only', tui: { theme: 'dark' } },
    copied: { model: 'gpt-5', personality: 'pragmatic', model_verbosity: 'low', approval_policy: 'never', sandbox_mode: 'workspace-write', tui: { theme: 'light', animations: false } },
    replaced: ['model', 'approval_policy', 'sandbox_mode', 'personality', 'tui.theme'], added: { model_verbosity: 'low', tui: { theme: 'dark', animations: false } },
  },
};
for (const provider of ['claude', 'codex'] as const) test(`settings imported into a new ${provider} account give way to the shared ones, which are named`, async t => {
  const { home, add, copy, work, view } = controller(t), { shared, copied, replaced, added } = imports[provider], folder = join(home, `.${provider}`);
  const write = (directory: string, value: Config) => writeFileSync(join(directory, settingsFile(provider)), provider === 'claude' ? JSON.stringify(value) : stringify(value as TomlTable));
  const read = (directory: string) => { const text = readFileSync(join(directory, settingsFile(provider)), 'utf8'); return plain(provider === 'claude' ? JSON.parse(text) : parse(text)); };
  const existing = await add(provider, 'Existing');
  write(existing.directory, shared); await work(existing);
  write(folder, copied);
  const imported = await copy(provider);
  assert.deepEqual(imported.settingsReplaced, replaced);
  assert.deepEqual((await view()).conflicts, []);
  assert.deepEqual(read(existing.directory), shared);
  await work(imported); await work(existing);
  for (const item of [imported, existing]) assert.deepEqual(read(item.directory), { ...shared, ...added });
  assert.deepEqual(read(folder), copied);
});
for (const choice of ['own', 'shared'] as const) test(`a different model stops the default account until ${choice} is chosen in the settings`, async t => {
  const { home, c, add, work, view } = controller(t), folder = join(home, '.claude'), file = join(folder, 'settings.json');
  const read = (item: Account) => JSON.parse(readFileSync(join(item.directory, 'settings.json'), 'utf8'));
  mkdirSync(folder); writeFileSync(file, '{"model":"opus","language":"French"}');
  const original = await add('claude'), fresh = await add('claude', 'New');
  writeFileSync(join(fresh.directory, 'settings.json'), '{"model":"sonnet"}');
  await work(fresh);
  for (let run = 0; run < 2; run++) await assert.rejects(work(original), (error: Error) => /\(model\)/.test(error.message) && !/[가-힣]/.test(localizeMessage(error.message, 'en')));
  let current = await view();
  assert.deepEqual(current.accounts.map(({ id, shared, applied }) => [id, shared, applied]), [[original.id, true, false], [fresh.id, true, true]]);
  current = await c.invoke({ type: 'cliSettings.update', provider: 'claude', values: { ...current.defaults.claude, effort: 'high' }, expected: current.revision }) as CliSettingsView;
  assert.match(current.accounts.find(item => item.id === original.id)!.error!, /\(model\)/);
  assert.equal(readFileSync(file, 'utf8'), '{"model":"opus","language":"French"}');
  await c.invoke({ type: 'cliSettings.account', provider: 'claude', id: original.id, values: {}, expected: current.revision, adoptCurrent: choice === 'own' });
  await work(original); await work(fresh);
  assert.deepEqual([read(original).model, read(original).language], [choice === 'own' ? 'opus' : 'sonnet', 'French']);
  assert.deepEqual([read(fresh).model, read(fresh).language], ['sonnet', 'French']);
});
test('a common value cleared in the settings does not return with the default account', async t => {
  const { home, c, add, work, view } = controller(t), folder = join(home, '.claude'), file = join(folder, 'settings.json');
  mkdirSync(folder); writeFileSync(file, '{"model":"opus"}');
  const original = await add('claude'), fresh = await add('claude', 'New');
  writeFileSync(join(fresh.directory, 'settings.json'), '{"model":"sonnet"}'); await work(fresh);
  let current = await view();
  await c.invoke({ type: 'cliSettings.update', provider: 'claude', values: {}, expected: current.revision });
  await assert.rejects(work(original), /\(model\)/);
  current = await view();
  assert.deepEqual(current.defaults.claude, {}); assert.equal(readFileSync(file, 'utf8'), '{"model":"opus"}');
  await c.invoke({ type: 'cliSettings.update', provider: 'claude', values: { model: 'opus' }, expected: current.revision });
  await work(original);
  assert.equal(JSON.parse(readFileSync(join(fresh.directory, 'settings.json'), 'utf8')).model, 'opus');
});
test('a common model the app wrote before the first work is not mistaken for the account\'s own', async t => {
  const { c, add, work, view } = controller(t), a = await add('claude', 'A'), b = await add('claude', 'B');
  const read = (item: Account) => JSON.parse(readFileSync(join(item.directory, 'settings.json'), 'utf8'));
  await c.invoke({ type: 'cliSettings.update', provider: 'claude', values: { model: 'opus' }, expected: (await view()).revision });
  await work(a);
  writeFileSync(join(a.directory, 'settings.json'), '{"model":"haiku"}'); await work(a);
  await work(b);
  assert.equal(read(b).model, 'haiku');
});
for (const [provider, text] of [
  ['claude', JSON.stringify({ model: 'opus', permissions: { allow: ['Read', 'Edit'], deny: ['Read(~/s)'], additionalDirectories: ['~/x', '../y', '/tmp/z/'] }, sandbox: { enabled: true }, statusLine: { type: 'command', command: '~/s.sh', padding: 0 }, hooks: { Stop: hook('a') } })],
  ['codex', 'model = "gpt-6"\nsandbox_mode = "workspace-write"\n[sandbox_workspace_write]\nwritable_roots = ["~/x", "~", "/tmp/a/../y/", "../shared"]\n[agents]\nmax_threads = 3\n[agents.reviewer]\ndescription = "Reviews"\n[features.multi_agent_v2]\nenabled = true\nusage_hint_enabled = false\n'],
] as [Provider, string][]) for (const first of ['default', 'copy']) test(`an imported copy and the default ${provider} account both start when the ${first} works first`, async t => {
  const { home, add, copy, work } = controller(t), folder = join(home, `.${provider}`), name = settingsFile(provider);
  const read = (item: Account) => {
    const value = plain(provider === 'claude' ? JSON.parse(readFileSync(join(item.directory, name), 'utf8')) : parse(readFileSync(join(item.directory, name), 'utf8')));
    const table = value.sandbox_workspace_write as { writable_roots: string[] } | undefined;
    if (table) table.writable_roots = table.writable_roots.map(path => path.replace(/^\.\.\//, home + '/'));
    return value;
  };
  mkdirSync(folder); writeFileSync(join(folder, name), text);
  const original = await add(provider), copied = await copy(provider), before = read(original);
  if (provider === 'codex') assert.deepEqual((read(copied).sandbox_workspace_write as Config).writable_roots, ['~/x', '~', '/tmp/a/../y/', join(home, 'shared')]);
  for (const item of first === 'copy' ? [copied, original, copied] : [original, copied, original]) await work(item);
  assert.deepEqual(read(original), before); assert.deepEqual(read(copied), before);
});
for (const [provider, earlier, latest] of [
  ['claude', '{"model":"opus","language":"French"}', '{"model":"haiku"}'], ['codex', 'model = "gpt-6"\nmodel_reasoning_effort = "high"\n', 'model = "gpt-5"\n'],
] as [Provider, string, string][]) test(`the default ${provider} account added again follows the common model and keeps its own exception`, async t => {
  const { home, c, add, remove, work, view } = controller(t), folder = join(home, `.${provider}`), file = (item: Account) => join(item.directory, settingsFile(provider));
  const read = (item: Account) => plain(provider === 'claude' ? JSON.parse(readFileSync(file(item), 'utf8')) : parse(readFileSync(file(item), 'utf8')));
  mkdirSync(folder); writeFileSync(join(folder, settingsFile(provider)), earlier);
  let original = await add(provider); const other = await add(provider, 'New');
  await work(original); await work(other);
  await remove(original); original = await add(provider); await work(original);
  assert.equal(readFileSync(file(original), 'utf8'), earlier);
  writeFileSync(file(other), latest); await work(other);
  await remove(original); original = await add(provider);
  for (const item of [original, other, original]) { await work(item); assert.deepEqual(read(item), read(other)); assert.deepEqual(Object.keys(read(item)), ['model']); }
  await c.invoke({ type: 'cliSettings.account', provider, id: original.id, values: { model: 'mine' }, expected: (await view()).revision });
  await work(original); await remove(original); original = await add(provider);
  const shared = read(other);
  await work(original); await work(other);
  assert.deepEqual([read(original).model, read(other)], ['mine', shared]);
});
for (const choice of ['own', 'shared'] as const) test(`choosing the ${choice} model after a stop ends like an account that never stopped`, async t => {
  const results = [];
  for (const path of choice === 'own' ? ['no stop', 'settings screen'] : ['no stop', 'settings screen', 'settings file']) {
    const { home, c, add, work, view } = controller(t), folder = join(home, '.claude'), file = (item: Account) => join(item.directory, 'settings.json');
    const read = (item: Account) => JSON.parse(readFileSync(file(item), 'utf8')), mine = { language: 'French', theme: 'light', permissions: { deny } };
    mkdirSync(folder); writeFileSync(join(folder, 'settings.json'), JSON.stringify(path === 'no stop' ? mine : { model: 'opus', ...mine }));
    const original = await add('claude'), fresh = await add('claude', 'New');
    writeFileSync(file(fresh), '{"model":"sonnet","effortLevel":"high"}'); await work(fresh);
    const choose = async (values: Config, adoptCurrent = false) => c.invoke({ type: 'cliSettings.account', provider: 'claude', id: original.id, values, expected: (await view()).revision, adoptCurrent });
    if (path === 'no stop') { await work(original); if (choice === 'own') await choose({ model: 'opus' }); }
    else await assert.rejects(work(original), /\(model\)/);
    if (path === 'settings screen') await choose({}, choice === 'own');
    if (path === 'settings file') writeFileSync(file(original), JSON.stringify(mine));
    const states = [];
    for (const [item, change] of [[original, {}], [fresh, {}], [original, { language: 'German' }], [fresh, { model: 'haiku', effortLevel: 'low' }], [original, {}]] as [Account, Config][]) {
      writeFileSync(file(item), JSON.stringify({ ...read(item), ...change })); await work(item);
      const { defaults, accounts } = await view();
      states.push([read(original), read(fresh), defaults, accounts.map(({ shared, applied, overrides, effective, error }) => ({ shared, applied, overrides, effective, error }))]);
    }
    const latest = { ...mine, language: 'German', model: 'haiku', effortLevel: 'low' };
    assert.deepEqual(read(fresh), latest); assert.deepEqual(read(original), choice === 'own' ? { ...latest, model: 'opus' } : latest);
    results.push(states);
  }
  for (const result of results) assert.deepEqual(result, results[0]);
});
