import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parse } from 'smol-toml';
import { Controller } from '../electron/controller';
import type { CliSettingsView, SettingsChoices } from '../shared/cli-settings';
import { localizeMessage } from '../shared/localization';
import { workStartBlock } from '../shared/work-availability';
import { damagedCopy } from '../electron/state-file';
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

for (const provider of ['claude', 'codex'] as const) for (const keep of [true, false]) test(`a ${provider} model edited in one account's file ${keep ? 'can be kept for that account alone after opening the settings' : 'reaches the others once that account works'}`, async t => {
  const { c, add, work, view, read, path } = controller(t), a = await add(provider, 'A'), b = await add(provider, 'B');
  const set = (item: Account, model: string) => writeFileSync(path(item), provider === 'claude' ? JSON.stringify({ model }) : `model = "${model}"\n`);
  set(a, 'first'); await work(a); await work(b);
  set(a, 'mine');
  const opened = await view(), row = (item: Account) => opened.accounts.find(({ id }) => id === item.id)!;
  assert.deepEqual([read(a).model, read(b).model, opened.defaults[provider].model], ['mine', 'first', 'first']);
  assert.deepEqual([row(a).applied, row(b).applied, opened.conflicts], [false, true, []]);
  for (const text of ['model', '작업을 시작하면 공통값', '이 계정의 현재값을 예외로 유지']) assert.ok(row(a).error?.includes(text), row(a).error);
  for (const language of ['en', 'zh-CN'] as const) assert.doesNotMatch(localizeMessage(row(a).error!, language), /[가-힣]/);
  if (keep) {
    const saved = await c.invoke({ type: 'cliSettings.account', provider, id: a.id, values: {}, expected: opened.revision, observations: opened.observations, adoptCurrent: true }) as CliSettingsView;
    assert.ok(saved.accounts.every(({ applied }) => applied));
  }
  await work(a); await work(b); await view();
  assert.deepEqual([read(a).model, read(b).model], keep ? ['mine', 'first'] : ['mine', 'mine']);
});

for (const provider of ['claude', 'codex'] as const) test(`two ${provider} accounts with different edits: the settings name only the accounts that a start really stops`, async t => {
  const { add, work, view, read, path, choose } = controller(t), a = await add(provider, 'A'), b = await add(provider, 'B');
  const set = (item: Account, model: string) => writeFileSync(path(item), provider === 'claude' ? JSON.stringify({ model }) : `model = "${model}"\n`);
  set(a, 'first'); await work(a); await work(b);
  set(a, 'from-a'); set(b, 'from-b');
  const stopped = (from: CliSettingsView) => from.conflicts!.flatMap(({ accounts }) => accounts.map(({ id }) => id)), row = (from: CliSettingsView, item: Account) => from.accounts.find(({ id }) => id === item.id)!;
  const opened = await view();
  assert.deepEqual(stopped(opened), []);
  for (const item of [a, b]) assert.ok(row(opened, item).error?.includes('작업을 시작하면 공통값'), row(opened, item).error);
  await work(a);
  assert.deepEqual(stopped(await view()), [b.id]);
  set(a, 'again-a');
  assert.deepEqual(stopped(await view()), [b.id]);
  await assert.rejects(work(b), /사용할 값을 고르세요/); await work(a);
  assert.deepEqual([read(a).model, read(b).model], ['again-a', 'from-b']);
  await choose(provider, () => b.id); await work(b); await work(a);
  assert.deepEqual([read(a).model, read(b).model], ['from-b', 'from-b']);
});

for (const provider of ['claude', 'codex'] as const) for (const screenFirst of [true, false]) test(`a ${provider} exception edited in the CLI stays an exception ${screenFirst ? 'when the settings open' : 'when work starts'} and can be replaced there`, async t => {
  const { c, add, work, view, read, path } = controller(t), a = await add(provider, 'A'), b = await add(provider, 'B');
  const set = (item: Account, model: string) => writeFileSync(path(item), provider === 'claude' ? JSON.stringify({ model }) : `model = "${model}"\n`);
  set(a, 'first'); await work(a); await work(b);
  const save = async (model: string) => { const { revision, observations } = await view(); return await c.invoke({ type: 'cliSettings.account', provider, id: a.id, values: { model }, expected: revision, observations }) as CliSettingsView; };
  await save('mine'); set(a, 'edited');
  if (screenFirst) assert.deepEqual((await view()).accounts.filter(({ applied }) => applied).map(({ id, overrides }) => [id, overrides]), [[a.id, { model: 'edited' }], [b.id, {}]]);
  else { await work(a); await work(b); }
  assert.deepEqual([read(a).model, read(b).model], ['edited', 'first']);
  const saved = await save('next');
  assert.ok(saved.accounts.every(({ applied }) => applied));
  assert.deepEqual([read(a).model, read(b).model], ['next', 'first']);
});

for (const provider of ['claude', 'codex'] as const) test(`a ${provider} settings file that is a link is named with a way out and holds back only its own account`, async t => {
  const { c, home, add, work, view, read, path } = controller(t), a = await add(provider, 'A'), b = await add(provider, 'B');
  const text = (model: string) => provider === 'claude' ? JSON.stringify({ model }) : `model = "${model}"\n`;
  writeFileSync(path(a), text('first')); await work(a); await work(b);
  const original = join(home, 'dotfiles'); renameSync(path(a), original); symlinkSync(original, path(a));
  const named = (message?: string) => {
    for (const part of [path(a), '링크를 지우고 원본 파일을']) assert.ok(message?.includes(part), message);
    for (const language of ['en', 'zh-CN'] as const) assert.doesNotMatch(localizeMessage(message!, language), /[가-힣]/);
    return true;
  };
  const row = (from: CliSettingsView, item: Account) => from.accounts.find(({ id }) => id === item.id)!;
  await assert.rejects(work(a), (error: Error) => named(error.message));
  const opened = await view();
  named(row(opened, a).error); assert.deepEqual([row(opened, b).applied, row(opened, b).error], [true, undefined]);
  const save = { provider, values: { model: 'next' }, expected: opened.revision, observations: opened.observations };
  const saved = await c.invoke({ type: 'cliSettings.update', ...save }) as CliSettingsView;
  named(row(saved, a).error); assert.deepEqual([row(saved, a).applied, row(saved, b).applied, read(b).model], [false, true, 'next']);
  await assert.rejects(c.invoke({ type: 'cliSettings.account', ...save, id: a.id, expected: saved.revision, observations: saved.observations }), (error: Error) => named(error.message));
  assert.ok(lstatSync(path(a)).isSymbolicLink()); assert.equal(readFileSync(original, 'utf8'), text('first'));
  unlinkSync(path(a)); copyFileSync(original, path(a)); await work(a);
  assert.equal(read(a).model, 'next'); assert.equal(readFileSync(original, 'utf8'), text('first'));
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
  assert.match(reason(screen)!, /\.claude\.json 파일의 형식이 잘못되어/);
  // The same mistake stops the values of this screen as well, so it is named once.
  const mistaken = (await view()).accounts.find(({ id }) => id === settings.id)!;
  assert.match(mistaken.error!, /settings\.json 파일의 형식이 잘못되어/); assert.equal(mistaken.workspaceError, undefined);
  assert.match(reason(folder)!, /계정 폴더를 찾을 수 없습니다/); assert.equal(reason(a), undefined);
  assert.deepEqual(Object.keys(byId(await view())).sort(), ['claude:cli:model', 'claude:settings:cleanupPeriodDays']);
  assert.deepEqual((await choose('claude', () => b.id)).conflicts, []);
  await work(b); await work(a);
  assert.deepEqual([read(a), read(b)].map(({ cleanupPeriodDays, model }) => [cleanupPeriodDays, model]), [[20, 'sonnet'], [20, 'sonnet']]);

  renameSync(moved, folder.directory); writeFileSync(path(screen, '.claude.json'), '{"theme":"dark"}');
  reason = await reasons(); assert.deepEqual([screen, folder].map(reason), [undefined, undefined]);
  for (const name of ['shared-claude-preferences.json', 'shared-profile-settings.json']) {
    const ledger = join(c.store.directory, name), saved = readFileSync(ledger);
    writeFileSync(ledger, '{ broken'); reason = await reasons();
    for (const item of [a, b, screen]) assert.match(reason(item)!, /공통 설정 기록이 손상되었습니다/, name);
    writeFileSync(ledger, saved);
  }
});

for (const name of ['profile-roots.json', 'cli-settings.json', 'shared-claude-preferences.json', 'shared-profile-settings.json'] as const) test(`damaged ${name} is named, and starting it over lets every account work with its own values`, async t => {
  const { c, add, work, view, read, edit, path, choose } = controller(t), a = await add('claude', 'A'), b = await add('claude', 'B');
  const each = () => choose('claude', id => /:(enabledPlugins|permissions)$/.test(id) ? 'each' : 'shared');
  await work(a); await work(b);
  edit(a, { model: 'opus', enabledPlugins: { one: true }, permissions: { allow: ['Read'] } }); await work(a);
  edit(b, { model: 'sonnet', enabledPlugins: { one: false }, permissions: { deny: ['Write'] } }); await each(); await work(b);
  const values = () => [a, b].map(item => { const { model, enabledPlugins, permissions } = read(item); return { model, enabledPlugins, permissions }; }), before = values();
  assert.deepEqual(before, [{ model: 'opus', enabledPlugins: { one: true }, permissions: { allow: ['Read'] } }, { model: 'opus', enabledPlugins: { one: false }, permissions: { deny: ['Write'] } }]);
  const record = join(c.store.directory, name); writeFileSync(record, '{ broken');
  await assert.rejects(work(a), (error: Error) => {
    for (const language of ['ko', 'en', 'zh-CN'] as const) { const shown = localizeMessage(error.message, language); assert.ok(shown.includes(record), shown); assert.equal(/[가-힣]/.test(shown), language === 'ko', shown); }
    return true;
  });
  assert.equal(readFileSync(record, 'utf8'), '{ broken');
  // The damage stops every separate account and the screen counts none of them as ready.
  const ready = () => { const { accounts, cli } = c.snapshot(); return accounts.filter(item => !workStartBlock(item, cli)).length; };
  await c.invoke({ type: 'cli.refresh' });
  assert.deepEqual([c.snapshot().recordProblems, ready()], [[{ record: name, problem: 'damaged' }], 0]);
  const files = [a, b].flatMap(item => [path(item), path(item, '.claude.json')]).filter(file => existsSync(file)), contents = files.map(file => readFileSync(file));
  for (let run = 0; run < 2; run++) assert.deepEqual(await c.invoke({ type: 'record.rebuild', record: name }), { unconfirmed: [] });
  files.forEach((file, index) => assert.deepEqual(readFileSync(file), contents[index], file));
  assert.equal(readFileSync(damagedCopy(record, Buffer.from('{ broken')), 'utf8'), '{ broken');
  assert.deepEqual([c.snapshot().recordProblems, ready()], [undefined, 2]);
  await add('claude', 'New');
  // Without the choices of each account, its different values are asked for again and never replaced.
  const asked = new Set((await view()).conflicts!.flatMap(({ accounts }) => accounts.map(({ id }) => id)));
  for (const item of [a, b]) if (asked.has(item.id)) await assert.rejects(work(item), /사용할 값을 고르세요/);
  assert.deepEqual(values(), before); if (asked.size) await each();
  await work(a); await work(b); assert.deepEqual(values(), before);
  assert.deepEqual((await view()).accounts.map(item => item.error ?? item.workspaceError), [undefined, undefined, undefined]);
});

for (const [name, own, shared] of [
  ['cli-settings.json', { model: 'opus' }, { language: 'Korean' }],
  ['shared-profile-settings.json', { permissions: { allow: ['Bash(rm:*)'] } }, { cleanupPeriodDays: 20 }],
  ['shared-claude-preferences.json', { editorMode: 'vim' }, { theme: 'light' }],
] as const) for (const kind of ['separate', 'default']) test(`starting ${name} over keeps what only the ${kind} account had out of the others`, async t => {
  const { c, home, add, work, view, choose } = controller(t); mkdirSync(join(home, '.claude'));
  const native = await add('claude'), a = await add('claude', 'A'), b = await add('claude', 'B'), owner = kind === 'default' ? native : a, others = [native, a, b].filter(item => item !== owner);
  const file = (item: Account) => name !== 'shared-claude-preferences.json' ? join(item.directory, 'settings.json') : join(item.directory, '.claude.json');
  const values = (item: Account) => { const all = existsSync(file(item)) ? JSON.parse(readFileSync(file(item), 'utf8')) as Config : {}; return Object.fromEntries(Object.keys({ ...own, ...shared }).filter(key => key in all).map(key => [key, all[key]])); };
  const write = (value: Config) => writeFileSync(file(owner), JSON.stringify({ ...(existsSync(file(owner)) ? JSON.parse(readFileSync(file(owner), 'utf8')) as Config : {}), ...value }));
  write(shared); await work(owner);
  for (const item of others) { await work(item); assert.deepEqual(values(item), shared, item.name); }
  write(own); writeFileSync(join(c.store.directory, name), '');
  await c.invoke({ type: 'record.rebuild', record: name });
  for (const item of others) { await work(item); assert.deepEqual(values(item), shared, item.name); }
  await assert.rejects(work(owner), /사용할 값을 고르세요/); assert.deepEqual(values(owner), { ...own, ...shared });
  assert.deepEqual((await view()).conflicts!.map(({ accounts }) => accounts.map(({ id }) => id)), [[owner.id]]);
  await choose('claude', () => 'each'); await work(owner);
  for (const item of others) { await work(item); assert.deepEqual(values(item), shared, item.name); }
  assert.deepEqual(values(owner), { ...own, ...shared });
});

test('an account takes a display setting that another account shared after its last start', async t => {
  const { c, home, add, read, edit } = controller(t), a = await add('claude', 'A'), b = await add('claude', 'B');
  for (const item of [a, b]) {
    edit(item, { theme: 'dark' }, '.claude.json'); writeFileSync(join(item.directory, '.fixture-auth.json'), JSON.stringify({ email: `${item.id}@example.test` }));
    await c.invoke({ type: 'account.refresh', id: item.id });
  }
  const start = async (item: Account) => {
    const session = await c.invoke({ type: 'session.start', id: item.id, cwd: home, name: 'Work' }) as ManagedSession;
    for (const end = Date.now() + 15_000; !c.sessions.buffers.get(session.id)?.includes('TEST TERMINAL'); await delay(25)) assert.ok(Date.now() < end, 'work did not start');
    await c.invoke({ type: 'session.stop', id: session.id });
  };
  // After the first starts the CLI leaves the folder of B as it is, so the app reuses what it prepared there.
  for (const item of [a, b, b, b]) await start(item);
  edit(a, { theme: 'light' }, '.claude.json'); await start(a); await start(b);
  assert.equal(read(b, '.claude.json').theme, 'light');
});
