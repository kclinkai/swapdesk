import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Controller } from '../electron/controller';
import { assertConversationJobs, writeConversationRecord } from '../electron/conversation-job-records';
import { directoryIdentity, prepareFilePublication } from '../electron/file-publication';
import { leftMarketplaces, emptyPluginFolder, pluginFolderKept } from '../electron/plugin-folder';
import { SharedWorkspace } from '../electron/shared-workspace';
import type { Account } from '../shared/types';
import { account, profileGuard, temporary } from './helpers';

const entry = resolve('dist-electron/launcher.cjs');
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const save = (path: string, value: unknown) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value)); };
const files = (root: string) => readdirSync(root, { recursive: true, withFileTypes: true }).filter(item => item.isFile()).map(item => join(item.parentPath, item.name));
const secrets = (root: string) => [...new Set(files(root).flatMap(path => readFileSync(path, 'utf8').match(/synthetic-[a-z]+/g) ?? []))].sort();
const team = { source: 'url', url: 'https://plugins.invalid/team.json', headers: { 'X-Api-Key': 'synthetic-header' } };
const code = { source: 'git', url: 'https://user:synthetic-git@git.invalid/code.git' };
const lost = { source: 'url', url: 'https://plugins.invalid/lost.json?token=synthetic-lost' };
const open = { source: 'git', url: 'https://git.invalid/open.git' };

// The folder two Claude accounts used together: one public marketplace and three with a credential.
function fillPlugins(root: string, owner: string) {
  const at = (path: string) => join(owner, 'plugins', path);
  save(join(root, 'known_marketplaces.json'), {
    open: { source: open, installLocation: at('marketplaces/open') }, local: { source: { source: 'directory', path: '/work/plugins/marketplaces/local' }, installLocation: '/work/plugins/marketplaces/local' },
    team: { source: team, installLocation: at('marketplaces/team') }, code: { source: code, installLocation: at('marketplaces/code') }, lost: { source: lost, installLocation: at('marketplaces/lost') },
  });
  const plugin = (market: string) => [{ scope: 'user', installPath: at(`cache/${market}/tool/1.0.0`), version: '1.0.0' }];
  save(join(root, 'installed_plugins.json'), { version: 2, plugins: { 'tool@open': plugin('open'), 'tool@team': plugin('team') } });
  save(join(root, 'marketplaces/open/.git/config'), `url = ${open.url}`); save(join(root, 'marketplaces/code/.git/config'), `url = ${code.url}`);
  save(join(root, 'marketplaces/team'), '{"name":"team"}'); save(join(root, 'marketplaces/lost'), `{"url":"${lost.url}"}`);
  for (const market of ['open', 'team']) save(join(root, `cache/${market}/tool/1.0.0/plugin.json`), { market });
  save(join(root, 'data/tool-open/state.json'), { runs: 3 });
}
function setup(t: TestContext, count = 2) {
  const home = realpathSync(temporary(t)), directory = join(home, '.swapdesk'); mkdirSync(directory);
  const accounts = Array.from({ length: count }, () => account(home)), guard = profileGuard(home, directory, () => accounts);
  const reports: [string, string, string][] = [];
  const open = () => {
    const workspace = new SharedWorkspace(home, directory, entry, guard); t.after(() => workspace.close());
    workspace.reportPlugins = (id, message, detail) => { reports.push([id, message, detail]); }; return workspace;
  };
  return { reports, home, directory, accounts, open, workspace: open(), shared: join(directory, 'workspaces/claude/plugins'), journal: join(directory, 'shared-workspace.json') };
}
// Leaves the links and records of 0.3.31, which shared one plugins folder between Claude accounts.
async function sharedByEarlierVersion({ accounts, workspace, shared, journal }: Pick<ReturnType<typeof setup>, 'accounts' | 'workspace' | 'shared' | 'journal'>) {
  for (const item of accounts) await workspace.prepare(item);
  mkdirSync(shared, { recursive: true }); fillPlugins(shared, accounts[0].directory);
  const saved = json(journal), { volume } = saved.roots.claude;
  for (const item of accounts) {
    if (!existsSync(join(item.directory, 'plugins'))) symlinkSync(shared, join(item.directory, 'plugins'), 'dir');
    saved.accounts[item.id].links.plugins ??= { target: { requested: shared, path: shared, volume, ino: String(lstatSync(shared, { bigint: true }).ino) }, hadOriginal: false, phase: 'linked' };
  }
  writeFileSync(journal, JSON.stringify(saved) + '\n');
  save(join(accounts[0].directory, 'settings.json'), { extraKnownMarketplaces: { team: { source: team }, code: { source: code } } });
}
// Complete separation in 0.3.32 moved the shared folder and pointed every link, also the one to plugins, at its new place.
async function separatedByEarlierVersion(state: ReturnType<typeof setup>) {
  await sharedByEarlierVersion(state);
  const { home, accounts, open, journal, shared } = state, saved = json(journal), source = saved.roots.claude;
  const destination = open().status().portableRoots[0].directory, target = (path: string) => path.replace(source.path, destination);
  mkdirSync(join(home, '.claude'), { mode: 0o700 }); renameSync(dirname(shared), destination);
  for (const item of accounts) for (const [folder, link] of Object.entries<{ target: { requested: string; path: string } }>(saved.accounts[item.id].links)) {
    const path = join(item.directory, folder), to = target(readlinkSync(path));
    unlinkSync(path); symlinkSync(to, path);
    link.target.requested = link.target.path = target(link.target.path);
  }
  const { ino } = lstatSync(join(home, '.claude'), { bigint: true }), root = { ...source, requested: destination, path: destination };
  saved.roots.claude = root;
  saved.detach = { phase: 'complete', providers: { claude: { source, destination, root, parent: { requested: dirname(destination), path: dirname(destination), volume: source.volume, ino: String(ino) } } } };
  writeFileSync(journal, JSON.stringify(saved) + '\n');
  return destination;
}
async function reconnect({ accounts, open }: Pick<ReturnType<typeof setup>, 'accounts' | 'open'>) {
  const workspace = open(), view = await workspace.inspectReconnect(accounts);
  assert.deepEqual(view.altered, []);
  await workspace.reconnect(accounts, view.revision);
}
const deadPid = () => spawnSync('/usr/bin/true').pid;
const prepared = (item: Account) => readdirSync(item.directory).filter(name => name.startsWith('.swapdesk-plugins-'));
const own = (item: Account) => join(item.directory, 'plugins');

test('accounts that shared one plugins folder keep the public plugins and only the credentials they registered themselves', async t => {
  const state = setup(t), { home, accounts: [a, b], workspace, shared } = state;
  await sharedByEarlierVersion(state);
  const before = join(home, 'before'); cpSync(shared, before, { recursive: true });
  await workspace.prepare(b);
  assert.deepEqual(secrets(own(b)), []);
  await workspace.prepare(a);
  assert.deepEqual(secrets(own(a)), ['synthetic-git', 'synthetic-header']);
  for (const item of [a, b]) {
    const known = json(join(own(item), 'known_marketplaces.json')), installed = json(join(own(item), 'installed_plugins.json'));
    assert.deepEqual(known.open, { source: open, installLocation: join(own(item), 'marketplaces/open') });
    assert.equal(known.local.installLocation, '/work/plugins/marketplaces/local');
    assert.equal(installed.plugins['tool@open'][0].installPath, join(own(item), 'cache/open/tool/1.0.0'));
    assert.deepEqual(json(join(installed.plugins['tool@open'][0].installPath, 'plugin.json')), { market: 'open' });
    assert.deepEqual(json(join(own(item), 'data/tool-open/state.json')), { runs: 3 });
  }
  assert.equal(existsSync(join(own(b), 'cache/team')), false);
  assert.deepEqual(state.reports, [[b.id, leftMarketplaces, 'team, code, lost'], [a.id, leftMarketplaces, 'lost']]);
  assert.ok(!readFileSync(state.journal, 'utf8').includes('synthetic-'));
  assert.ok([a, b].every(item => !workspace.sharesPlugins(item) && !prepared(item).length));
  assert.deepEqual(files(shared).map(path => [path.slice(shared.length), readFileSync(path, 'utf8')]).sort(), files(before).map(path => [path.slice(before.length), readFileSync(path, 'utf8')]).sort());
});
test('a marketplace credential registered in one new Claude account never reaches another', async t => {
  const { accounts: [a, b], workspace } = setup(t);
  fillPlugins(own(a), a.directory);
  await workspace.prepare(a); await workspace.prepare(b);
  assert.deepEqual(secrets(own(a)), ['synthetic-git', 'synthetic-header', 'synthetic-lost']);
  assert.equal(existsSync(own(b)), false);
  await workspace.prepare(b); fillPlugins(own(b), b.directory);
  await workspace.prepare(b); await workspace.prepare(a);
  assert.ok([a, b].every(item => lstatSync(own(item)).isDirectory()));
});
test('the only Claude account keeps every marketplace it used', async t => {
  const state = setup(t, 1), { accounts: [a], workspace, reports } = state;
  await sharedByEarlierVersion(state); rmSync(join(a.directory, 'settings.json'));
  await workspace.prepare(a);
  assert.deepEqual(secrets(own(a)), ['synthetic-git', 'synthetic-header', 'synthetic-lost']);
  assert.equal(json(join(own(a), 'known_marketplaces.json')).lost.installLocation, join(own(a), 'marketplaces/lost'));
  assert.deepEqual(reports, []);
});
test('the only Claude account keeps its link when the shared records cannot be read', async t => {
  const state = setup(t, 1), { accounts: [a], workspace, shared, reports } = state;
  await sharedByEarlierVersion(state); writeFileSync(join(shared, 'known_marketplaces.json'), '{');
  await workspace.prepare(a);
  assert.equal(readlinkSync(own(a)), shared); assert.deepEqual(reports.map(([, message]) => message), [pluginFolderKept]);
});
test('an account that stopped partway receives its own plugins folder at the next start', async t => {
  const state = setup(t, 3), { accounts: [a, b, c], open, shared } = state;
  await sharedByEarlierVersion(state);
  // Stopped while copying: the link still works and the copy has no owner left.
  const copy = `.swapdesk-plugins-${deadPid()}-${randomUUID()}`, active = `.swapdesk-plugins-${process.pid}-${randomUUID()}`;
  save(join(a.directory, copy, 'data/partial'), 'partial'); mkdirSync(join(a.directory, active));
  // Stopped after the folder replaced the link: the previous link is left beside it.
  const link = `.swapdesk-plugins-${deadPid()}-${randomUUID()}`;
  renameSync(own(b), join(b.directory, link)); save(join(own(b), 'data/new'), 'new');
  // Stopped by 0.3.31 before it created the link.
  unlinkSync(own(c));
  const workspace = open();
  for (const item of [a, b, c]) { await workspace.prepare(item); assert.ok(lstatSync(own(item)).isDirectory()); assert.equal(workspace.sharesPlugins(item), false); }
  assert.deepEqual(prepared(a), [active]); assert.deepEqual(prepared(b), []);
  assert.deepEqual(readdirSync(own(b)), ['data']); assert.ok(existsSync(join(own(c), 'cache/open/tool/1.0.0/plugin.json')));
  assert.ok(existsSync(join(shared, 'known_marketplaces.json')));
});
test('the app and a terminal launch can separate the same account at once', async t => {
  const state = setup(t), { accounts: [, b], open } = state;
  await sharedByEarlierVersion(state);
  await Promise.all([open().separatePlugins(() => state.accounts, b.id), open().separatePlugins(() => state.accounts, b.id)]);
  assert.ok(lstatSync(own(b)).isDirectory()); assert.deepEqual(secrets(own(b)), []); assert.deepEqual(prepared(b), []);
  const next = open(); await next.prepare(b);
  assert.equal(next.sharesPlugins(b), false); assert.ok(existsSync(join(own(b), 'cache/open/tool/1.0.0/plugin.json')));
});
test('a plugins folder or link of the user\'s own stays as it is', async t => {
  const state = setup(t), { home, accounts: [a, b], workspace, reports } = state;
  await sharedByEarlierVersion(state);
  unlinkSync(own(a)); save(join(own(a), 'mine'), 'mine');
  unlinkSync(own(b)); mkdirSync(join(home, 'elsewhere')); symlinkSync(join(home, 'elsewhere'), own(b));
  for (const item of [a, b]) { await workspace.prepare(item); assert.equal(workspace.sharesPlugins(item), false); }
  assert.deepEqual(readdirSync(own(a)), ['mine']); assert.equal(readlinkSync(own(b)), join(home, 'elsewhere')); assert.deepEqual(reports, []);
});
test('work starts when plugins cannot be copied, and never with another account\'s credential', async t => {
  const state = setup(t), { accounts: [a, b], workspace, shared, reports } = state;
  await sharedByEarlierVersion(state);
  const blocked = join(shared, 'data/tool-open/state.json'); chmodSync(blocked, 0);
  await workspace.prepare(b);
  assert.deepEqual(readdirSync(own(b)), []); assert.deepEqual(reports.splice(0).map(([id, message]) => [id, message]), [[b.id, emptyPluginFolder]]);
  // Nothing in the folder belongs to another account, so the link can stay until the copy succeeds.
  const known = json(join(shared, 'known_marketplaces.json')); save(join(shared, 'known_marketplaces.json'), { open: known.open });
  await workspace.prepare(a);
  assert.equal(readlinkSync(own(a)), shared); assert.deepEqual(prepared(a), []); assert.equal(workspace.sharesPlugins(a), true);
  assert.deepEqual(reports.splice(0).map(([id, message]) => [id, message]), [[a.id, pluginFolderKept]]);
  chmodSync(blocked, 0o600); await workspace.prepare(a);
  assert.deepEqual(json(join(own(a), 'data/tool-open/state.json')), { runs: 3 }); assert.deepEqual(reports, []);
});
test('an unreadable marketplace record is treated as another account\'s and a missing shared folder as empty', async t => {
  const state = setup(t), { accounts: [a, b], workspace, shared, reports } = state;
  await sharedByEarlierVersion(state);
  writeFileSync(join(shared, 'known_marketplaces.json'), '{"team": synthetic-header');
  await workspace.prepare(b);
  assert.deepEqual(readdirSync(own(b)), []); assert.equal(reports[0][1], emptyPluginFolder); assert.ok(!reports[0][2].includes('synthetic-'));
  rmSync(shared, { recursive: true }); await workspace.prepare(a);
  assert.deepEqual(readdirSync(own(a)), []); assert.equal(reports.length, 1);
});
test('separating every account covers one that was removed from the app', async t => {
  const state = setup(t, 3), { accounts, workspace } = state, [a, b, gone] = accounts;
  await sharedByEarlierVersion(state); accounts.pop(); rmSync(gone.directory, { recursive: true }); accounts.shift();
  await workspace.separatePlugins(() => accounts);
  for (const item of [a, b]) { assert.ok(lstatSync(own(item)).isDirectory()); assert.equal(workspace.sharesPlugins(item), false); }
  assert.deepEqual(secrets(own(b)), []); assert.deepEqual(state.reports.map(([id]) => id).sort(), [a.id, b.id].sort());
});
for (const moved of [false, true]) test(`complete separation gives each account its own plugins folder${moved ? ' after 0.3.31 stopped with the workspace already moved' : ''}`, async t => {
  const state = setup(t), { home, accounts, open, journal, shared } = state, [a, b] = accounts;
  await sharedByEarlierVersion(state);
  const before = open(), destination = before.status().portableRoots[0].directory;
  if (moved) {
    const saved = json(journal); mkdirSync(join(home, '.claude'), { mode: 0o700 });
    renameSync(dirname(shared), destination);
    saved.detach = { phase: 'preparing', providers: { claude: { source: saved.roots.claude, destination } } }; writeFileSync(journal, JSON.stringify(saved) + '\n');
  }
  const workspace = open(), { revision } = await workspace.inspectDetach(accounts);
  assert.equal((await workspace.detach(accounts, revision)).status, 'detached');
  for (const item of accounts) assert.ok(lstatSync(own(item)).isDirectory());
  assert.deepEqual(secrets(own(a)), ['synthetic-git', 'synthetic-header']); assert.deepEqual(secrets(own(b)), []);
  assert.equal(json(join(own(b), 'known_marketplaces.json')).open.installLocation, join(own(b), 'marketplaces/open'));
  assert.deepEqual(secrets(join(destination, 'plugins')), ['synthetic-git', 'synthetic-header', 'synthetic-lost']);
});
test('accounts that 0.3.32 separated completely receive their own plugins folder after they are connected again', async t => {
  const state = setup(t, 3), { accounts: [a, b, c], open, shared } = state, destination = await separatedByEarlierVersion(state);
  assert.equal(readlinkSync(own(a)), join(destination, 'plugins'));
  const mine = join(state.home, 'elsewhere'); save(join(mine, 'mine'), 'mine'); unlinkSync(own(c)); symlinkSync(mine, own(c));
  await reconnect(state);
  for (const item of [a, b]) assert.equal(realpathSync(own(item)), shared, 'the plugins work before the app starts again');
  await open().separatePlugins(() => state.accounts);
  for (const item of [a, b]) {
    assert.ok(lstatSync(own(item)).isDirectory());
    assert.deepEqual(json(join(own(item), 'data/tool-open/state.json')), { runs: 3 });
    assert.equal(json(join(own(item), 'known_marketplaces.json')).open.installLocation, join(own(item), 'marketplaces/open'));
  }
  assert.deepEqual(secrets(own(a)), ['synthetic-git', 'synthetic-header']); assert.deepEqual(secrets(own(b)), []);
  assert.equal(readlinkSync(own(c)), mine);
});
test('a shared plugins folder that was deleted while separated does not stop the accounts from being connected again', async t => {
  const state = setup(t), { accounts, open } = state, destination = await separatedByEarlierVersion(state);
  rmSync(join(destination, 'plugins'), { recursive: true });
  await reconnect(state); await open().separatePlugins(() => accounts);
  for (const item of accounts) assert.deepEqual(readdirSync(own(item)), []);
});
test('a plugins link that 0.3.33 left without a folder is replaced at the next start', async t => {
  const state = setup(t), { accounts, open, journal } = state, [a, b] = accounts, destination = await separatedByEarlierVersion(state);
  await reconnect(state);
  // That version left the links and then deleted the record of them.
  const saved = json(journal);
  for (const item of accounts) { rmSync(own(item)); symlinkSync(join(destination, 'plugins'), own(item)); delete saved.accounts[item.id].links.plugins; }
  writeFileSync(journal, JSON.stringify(saved) + '\n');
  assert.equal(existsSync(own(a)), false);
  await open().separatePlugins(() => accounts);
  for (const item of accounts) assert.deepEqual(json(join(own(item), 'data/tool-open/state.json')), { runs: 3 });
  assert.deepEqual(secrets(own(a)), ['synthetic-git', 'synthetic-header']); assert.deepEqual(secrets(own(b)), []);
});
test('a plugin file publication that 0.3.31 left unfinished does not block a new account', async t => {
  const state = setup(t, 1), { accounts, workspace, shared } = state, root = dirname(shared);
  await sharedByEarlierVersion(state); await workspace.prepare(accounts[0]);
  const id = randomUUID(), publication = prepareFilePublication(root, join(shared, 'notes.jsonl'), Buffer.from('{}\n'), null, [], entry), receipt = publication.publish()!;
  writeFileSync(receipt, readFileSync(receipt, 'utf8').replace('"verified"', '"prepared"'));
  writeConversationRecord({ version: 1, id, provider: 'claude', nativeId: null, root: directoryIdentity(root), phase: 'publishing', transactions: [publication.transaction] });
  const added = account(state.home); accounts.push(added); save(join(added.directory, 'agents/mine.md'), 'mine');
  await workspace.prepare(added);
  assertConversationJobs(root); assert.equal(json(receipt).phase, 'verified');
});
test('starting the app separates the plugins folders and records what has to be added again', async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-plugins-test-'))), directory = join(home, '.swapdesk'), accounts = [account(home), account(home)];
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const c = new Controller(home, directory, { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {}, copyText: async () => {}, readText: async () => '' }, () => {});
  const guard = profileGuard(home, directory, () => accounts), workspace = new SharedWorkspace(home, directory, entry, guard);
  await sharedByEarlierVersion({ accounts, workspace, shared: join(directory, 'workspaces/claude/plugins'), journal: join(directory, 'shared-workspace.json') });
  await workspace.close();
  try {
    c.store.state.accounts.push(...accounts); c.store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs'); c.store.save();
    await c.init();
    const deadline = Date.now() + 15000;
    while (accounts.some(item => c.workspace.sharesPlugins(item))) { assert.ok(Date.now() < deadline); await new Promise(done => setTimeout(done, 30)); }
    assert.deepEqual(c.store.state.activities.filter(item => item.title === leftMarketplaces).map(({ accountId, detail }) => [accountId, detail]).sort(), [[accounts[0].id, 'lost'], [accounts[1].id, 'team, code, lost']].sort());
    assert.deepEqual(secrets(own(accounts[1])), []); assert.ok(!readFileSync(join(directory, 'state.json'), 'utf8').includes('synthetic-'));
  } finally { await c.shutdown(); }
});
