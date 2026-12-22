import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parse } from 'smol-toml';
import { Controller } from '../electron/controller';
import type { CliSettingsView, SettingsChoices } from '../shared/cli-settings';
import { localizeMessage } from '../shared/localization';
import type { Account, ManagedSession, Provider } from '../shared/types';
import { temporary } from './helpers';

type Config = Record<string, unknown>;
const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {}, copyText: async () => {}, readText: async () => '' };
const settingsFile = (provider: Provider) => provider === 'claude' ? 'settings.json' : 'config.toml';
function controller(t: Parameters<typeof temporary>[0]) {
  const home: string = realpathSync(temporary(t, () => c.shutdown()));
  const c = new Controller(home, join(home, '.swapdesk'), host, () => {});
  Object.assign(c.store.state.settings, { claudePath: resolve('tests/fixtures/fake-cli.mjs'), codexPath: resolve('tests/fixtures/fake-cli.mjs') });
  const path = (item: Account, name = settingsFile(item.provider)) => join(item.directory, name);
  async function work(item: Account) {
    writeFileSync(join(item.directory, '.fixture-auth.json'), JSON.stringify({ email: `${item.id}@example.test` }));
    await c.invoke({ type: 'account.refresh', id: item.id });
    const session = await c.invoke({ type: 'session.start', id: item.id, cwd: home, name: 'Work' }) as ManagedSession;
    for (const end = Date.now() + 15_000; !c.sessions.buffers.get(session.id); await delay(25)) assert.ok(Date.now() < end, 'work did not start');
    await c.invoke({ type: 'session.stop', id: session.id });
  }
  const view = async () => await c.invoke({ type: 'cliSettings.get' }) as CliSettingsView;
  return {
    home, c, path, work, view,
    add: (provider: Provider, name?: string) => c.invoke({ type: 'account.add', provider, name: name ?? 'Default', ...(name ? {} : { existing: true }) }) as Promise<Account>,
    read: (item: Account, name?: string) => {
      const text = readFileSync(path(item, name), 'utf8');
      return JSON.parse(JSON.stringify(item.provider === 'claude' ? JSON.parse(text) : parse(text))) as Config;
    },
    edit: (item: Account, value: Config, name?: string) => writeFileSync(path(item, name), JSON.stringify({ ...(existsSync(path(item, name)) ? JSON.parse(readFileSync(path(item, name), 'utf8')) : {}), ...value })),
    // Every conflict of the provider gets this choice.
    choose: async (provider: Provider, choice: (id: string) => string) => {
      const { conflicts, conflictRevision } = await view();
      const choices = Object.fromEntries(conflicts!.filter(item => item.provider === provider).map(({ id }) => [id, choice(id)])) as SettingsChoices;
      return await c.invoke({ type: 'cliSettings.resolve', provider, revision: conflictRevision, choices }) as CliSettingsView;
    },
  };
}
const byId = (view: CliSettingsView) => JSON.parse(JSON.stringify(Object.fromEntries(view.conflicts!.map(({ id, shared, accounts }) => [id, [shared, ...accounts.map(({ values }) => values)]]))));

for (const choice of ['shared', 'own', 'each'] as const) test(`a setting edited in two accounts is settled in the app by choosing ${choice}`, async t => {
  const { c, add, work, view, read, edit, path, choose } = controller(t), a = await add('claude', 'A'), b = await add('claude', 'B');
  writeFileSync(path(a, '.claude.json'), '{"verbose":false}'); await work(a); await work(b);
  edit(a, { cleanupPeriodDays: 10, model: 'opus' }); edit(a, { theme: 'dark' }, '.claude.json'); await work(a);
  edit(b, { cleanupPeriodDays: 20, model: 'sonnet' }); edit(b, { theme: 'light' }, '.claude.json');
  const files = [path(b), path(b, '.claude.json'), ...['shared-profile-settings.json', 'shared-claude-preferences.json', 'cli-settings.json'].map(name => join(c.store.directory, name))], before = files.map(file => readFileSync(file));
  for (let run = 0; run < 2; run++) await assert.rejects(work(b), (error: Error) => {
    for (const text of ['model', 'cleanupPeriodDays', 'theme', '설정 → 공통 CLI 설정에서 사용할 값을 고르세요']) assert.ok(error.message.includes(text), error.message);
    for (const language of ['en', 'zh-CN'] as const) assert.doesNotMatch(localizeMessage(error.message, language), /[가-힣]/);
    return true;
  });
  await work(a);
  files.forEach((file, index) => assert.deepEqual(readFileSync(file), before[index], file));
  const current = await view();
  assert.deepEqual(byId(current), {
    'claude:cli:model': [[{ name: 'model', value: 'opus' }], [{ name: 'model', value: 'sonnet' }]],
    'claude:settings:cleanupPeriodDays': [[{ name: 'cleanupPeriodDays', value: '10' }], [{ name: 'cleanupPeriodDays', value: '20' }]],
    'claude:preferences:theme': [[{ name: 'theme', value: 'dark' }], [{ name: 'theme', value: 'light' }]],
  });
  assert.ok(current.conflicts!.every(({ accounts }) => accounts.length === 1 && accounts[0].id === b.id));
  const settled = await choose('claude', () => choice === 'own' ? b.id : choice);
  assert.deepEqual(settled.conflicts, []);
  await work(b); await work(a); await work(b);
  const values = (item: Account) => [read(item).model, read(item).cleanupPeriodDays, read(item, '.claude.json').theme];
  const mine = ['sonnet', 20, 'light'], common = ['opus', 10, 'dark'];
  assert.deepEqual(values(a), choice === 'own' ? mine : common);
  assert.deepEqual(values(b), choice === 'shared' ? common : mine);
  // The value that was not chosen stays next to the file that lost it.
  const [loser, value] = choice === 'own' ? [a, 10] : [b, 20], backups = readdirSync(loser.directory).filter(name => name.startsWith('settings.json.swapdesk-backup-'));
  if (choice !== 'each') assert.ok(backups.some(name => (JSON.parse(readFileSync(join(loser.directory, name), 'utf8')) as Config).cleanupPeriodDays === value));
});

test('an exception for one setting leaves the others shared until it ends', async t => {
  const { add, c, work, view, read, edit, path, choose } = controller(t), a = await add('claude', 'A'), b = await add('claude', 'B');
  writeFileSync(path(a, '.claude.json'), '{"theme":"dark"}'); await work(a); await work(b);
  edit(a, { cleanupPeriodDays: 10 }); edit(a, { theme: 'light' }, '.claude.json'); await work(a);
  edit(b, { cleanupPeriodDays: 20 }); edit(b, { theme: 'system' }, '.claude.json');
  await choose('claude', () => 'each');
  assert.deepEqual((await view()).accounts.find(item => item.id === b.id)!.settingsLocal, ['cleanupPeriodDays', 'theme']);
  edit(a, { cleanupPeriodDays: 11, outputStyle: 'Explanatory' }); edit(a, { theme: 'dark', editorMode: 'vim' }, '.claude.json'); await work(a);
  edit(b, { cleanupPeriodDays: 21, showTurnDuration: false }); await work(b); await work(a);
  const shared = { outputStyle: 'Explanatory', showTurnDuration: false };
  assert.deepEqual([read(a), read(b)], [{ ...shared, cleanupPeriodDays: 11 }, { ...shared, cleanupPeriodDays: 21 }]);
  assert.deepEqual([a, b].map(item => { const { theme, editorMode } = read(item, '.claude.json'); return [theme, editorMode]; }), [['dark', 'vim'], ['system', 'vim']]);
  const ended = await c.invoke({ type: 'cliSettings.follow', provider: 'claude', id: b.id }) as CliSettingsView;
  assert.equal(ended.accounts.find(item => item.id === b.id)!.settingsLocal, undefined); assert.deepEqual(ended.conflicts, []);
  await work(b);
  assert.deepEqual([read(b).cleanupPeriodDays, read(b, '.claude.json').theme], [11, 'dark']);
});

test('a kept Codex feature table still shares the network proxy', async t => {
  const { home, add, work, read, path, choose } = controller(t), a = await add('codex', 'A'), b = await add('codex', 'B');
  assert.ok(home); await work(a); await work(b);
  writeFileSync(path(a), '[features]\nweb = true\n'); await work(a);
  writeFileSync(path(b), '[features]\nweb = false\n');
  await choose('codex', () => 'each');
  await work(b); assert.deepEqual(read(b).features, { web: false });
  writeFileSync(path(a), '[features]\nweb = true\nnetwork_proxy = true\n'); await work(a); await work(b);
  assert.deepEqual([read(a).features, read(b).features], [{ web: true, network_proxy: true }, { web: false, network_proxy: true }]);
});

test('values that can hold a credential never reach the settings screen', async t => {
  const { add, work, view, edit, choose } = controller(t), a = await add('claude', 'A'), b = await add('claude', 'B');
  await work(a); await work(b);
  const secret = (owner: string) => ({
    hooks: { Stop: [{ hooks: [{ type: 'command', command: `notify --token secret-${owner}` }] }] }, statusLine: { type: 'command', command: `secret-${owner}`, padding: owner === 'a' ? 1 : 2 },
    permissions: { allow: [`Bash(curl -H secret-${owner})`], defaultMode: owner === 'a' ? 'plan' : 'acceptEdits' },
    extraKnownMarketplaces: { team: { source: { source: 'git', url: `https://user:secret-${owner}@example.test/x.git` } }, open: { source: { source: 'github', repo: `${owner}/open` } } },
  });
  edit(a, secret('a')); await work(a); edit(b, secret('b'));
  let message = '';
  await assert.rejects(work(b), (error: Error) => { message = error.message; return true; });
  const current = await view();
  assert.doesNotMatch(JSON.stringify(current) + message, /secret-/);
  const values = Object.fromEntries(current.conflicts!.flatMap(({ accounts }) => accounts[0].values).map(({ name, value }) => [name, value]));
  assert.deepEqual(values, { 'permissions.allow': null, 'permissions.defaultMode': 'acceptEdits', 'statusLine.command': null, 'statusLine.padding': '2', 'hooks.Stop': null, 'extraKnownMarketplaces.open': '{"source":{"source":"github","repo":"b/open"}}' });
  await choose('claude', () => b.id); await work(b);
});

test('a choice made on an older screen changes nothing', async t => {
  const { c, add, work, view, edit } = controller(t), a = await add('claude', 'A'), b = await add('claude', 'B');
  await work(a); await work(b);
  edit(a, { cleanupPeriodDays: 10 }); await work(a); edit(b, { cleanupPeriodDays: 20 });
  const { conflicts, conflictRevision: revision } = await view(), id = conflicts![0].id, ledger = join(c.store.directory, 'shared-profile-settings.json'), before = readFileSync(ledger);
  const resolveWith = (choices: Config) => c.invoke({ type: 'cliSettings.resolve', provider: 'claude', revision, choices });
  await assert.rejects(resolveWith({}), /선택하세요/); await assert.rejects(resolveWith({ [id]: a.id }), /선택하세요/);
  edit(b, { cleanupPeriodDays: 30 });
  await assert.rejects(resolveWith({ [id]: b.id }), /최신 값/);
  assert.deepEqual(readFileSync(ledger), before);
});

for (const choice of ['shared', 'own', 'each'] as const) test(`an account that joins sees every differing setting at once and starts after choosing ${choice}`, async t => {
  const { home, c, add, work, view, read, edit, path, choose } = controller(t), folder = join(home, '.claude');
  mkdirSync(folder); const original = await add('claude'), fresh = await add('claude', 'New');
  edit(fresh, { model: 'opus', effortLevel: 'high', cleanupPeriodDays: 10, enabledPlugins: { one: true, two: true }, permissions: { allow: ['Read'] } }); edit(fresh, { theme: 'dark' }, '.claude.json');
  await work(fresh);
  const mine = { model: 'sonnet', language: 'French', cleanupPeriodDays: 20, outputStyle: 'Learning', enabledPlugins: { one: false, three: true }, permissions: { deny: ['Read(./secret)'] } };
  edit(original, mine); edit(original, { theme: 'light', verbose: true }, '.claude.json');
  const files = [path(original), path(original, '.claude.json')], before = files.map(file => readFileSync(file));
  const ledgers = ['shared-profile-settings.json', 'shared-claude-preferences.json', 'cli-settings.json', 'shared-workspace.json'].map(name => join(c.store.directory, name)), saved = ledgers.map(file => readFileSync(file));
  await assert.rejects(work(original), (error: Error) => {
    for (const text of ['model', 'cleanupPeriodDays', 'enabledPlugins.one', 'permissions.deny', 'theme', ...files]) assert.ok(error.message.includes(text), error.message);
    assert.doesNotMatch(error.message, /language|outputStyle|verbose|three/);
    return true;
  });
  ledgers.forEach((file, index) => assert.deepEqual(readFileSync(file), saved[index], file));
  const current = await view();
  assert.deepEqual(byId(current), {
    'claude:cli:model': [[{ name: 'model', value: 'opus' }], [{ name: 'model', value: 'sonnet' }]],
    'claude:settings:permissions': [[{ name: 'permissions.allow', value: null }, { name: 'permissions.deny' }], [{ name: 'permissions.allow' }, { name: 'permissions.deny', value: null }]],
    'claude:settings:cleanupPeriodDays': [[{ name: 'cleanupPeriodDays', value: '10' }], [{ name: 'cleanupPeriodDays', value: '20' }]],
    'claude:settings:enabledPlugins': [[{ name: 'enabledPlugins.one', value: 'true' }], [{ name: 'enabledPlugins.one', value: 'false' }]],
    'claude:preferences:theme': [[{ name: 'theme', value: 'dark' }], [{ name: 'theme', value: 'light' }]],
  });
  assert.deepEqual(current.accounts.find(item => item.id === original.id)!.current, { model: 'sonnet', language: 'French' });
  assert.deepEqual((await choose('claude', () => choice === 'own' ? original.id : choice)).conflicts, []);
  // The default account joins when it starts. A choice alone does not change its files.
  files.forEach((file, index) => assert.deepEqual(readFileSync(file), before[index]));
  await work(original); await work(fresh); await work(original);
  const added = { effortLevel: 'high', language: 'French', outputStyle: 'Learning' }, common = { ...added, model: 'opus', cleanupPeriodDays: 10, enabledPlugins: { one: true, two: true, three: true }, permissions: { allow: ['Read'] } };
  const chosen = { ...added, ...mine, enabledPlugins: { one: false, two: true, three: true } };
  assert.deepEqual(read(fresh), choice === 'own' ? chosen : { ...common, ...(choice === 'each' ? { enabledPlugins: { one: true, two: true } } : {}) });
  assert.deepEqual(read(original), choice === 'shared' ? common : { ...chosen, ...(choice === 'each' ? { enabledPlugins: mine.enabledPlugins } : {}) });
  const screen = (item: Account) => { const { theme, verbose } = read(item, '.claude.json'); return [theme, verbose]; };
  assert.deepEqual([screen(fresh), screen(original)], [[choice === 'own' ? 'light' : 'dark', true], [choice === 'shared' ? 'dark' : 'light', true]]);
});

test('an account that cannot be compared shows why and does not hide or stop the choices of the others', async t => {
  const { c, add, work, view, read, edit, path, choose } = controller(t);
  const [a, b, settings, screen, folder] = [await add('claude', 'A'), await add('claude', 'B'), await add('claude', 'Settings'), await add('claude', 'Screen'), await add('claude', 'Folder')];
  edit(a, { theme: 'dark' }, '.claude.json');
  for (const item of [a, b, settings, screen, folder]) await work(item);
  edit(a, { cleanupPeriodDays: 10, model: 'opus' }); await work(a); edit(b, { cleanupPeriodDays: 20, model: 'sonnet' });
  writeFileSync(path(settings), '{ broken'); writeFileSync(path(screen, '.claude.json'), '{ broken');
  const moved = folder.directory + '-moved'; renameSync(folder.directory, moved);

  const reasons = async () => { const { accounts } = await view(); return (item: Account) => { const row = accounts.find(({ id }) => id === item.id)!; return row.workspaceError; }; };
  let reason = await reasons();
  assert.match(reason(screen)!, /화면 설정을 읽을 수 없습니다/);
  assert.match(reason(settings)!, /CLI 설정을 읽을 수 없습니다/); assert.match(reason(folder)!, /계정 폴더를 찾을 수 없습니다/); assert.equal(reason(a), undefined);
  assert.deepEqual(Object.keys(byId(await view())).sort(), ['claude:cli:model', 'claude:settings:cleanupPeriodDays']);
  assert.deepEqual((await choose('claude', () => b.id)).conflicts, []);
  await work(b); await work(a);
  assert.deepEqual([read(a), read(b)].map(({ cleanupPeriodDays, model }) => [cleanupPeriodDays, model]), [[20, 'sonnet'], [20, 'sonnet']]);

  renameSync(moved, folder.directory); writeFileSync(path(screen, '.claude.json'), '{"theme":"dark"}');
  reason = await reasons(); assert.deepEqual([screen, folder].map(reason), [undefined, undefined]);
  for (const name of ['shared-claude-preferences.json', 'shared-profile-settings.json']) {
    const ledger = join(c.store.directory, name), saved = readFileSync(ledger);
    writeFileSync(ledger, '{ broken'); reason = await reasons();
    for (const item of [a, b, screen]) assert.match(reason(item)!, /공통 설정 기록을 읽을 수 없습니다/, name);
    writeFileSync(ledger, saved);
  }
});
