import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, rmSync, unlinkSync, mkdirSync, writeFileSync, readFileSync, renameSync, symlinkSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { Controller, commandSchema } from '../electron/controller';
import { CliSettings, assertCliSettingsSupport } from '../electron/cli-settings';
import type { Account, ManagedSession } from '../shared/types';
import type { CliSettingsView } from '../shared/cli-settings';
import { cliValuesSchema } from '../shared/cli-values';
import { unwrapCommandResult } from '../shared/response-schema';
import { temporary, removeAccount, readStoredState } from './helpers';
import { prepareAccountRemoval, removalIssues, removalNotice } from '../shared/account-removal';
import { StateFileWriter, StatePublicationError } from '../electron/state-file';
import { directoryIdentity, prepareFilePublication } from '../electron/file-publication';
const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {}, copyText: async () => {}, readText: async () => '' };
const read = (a: Account) => a.provider === 'claude' ? JSON.parse(readFileSync(join(a.directory, 'settings.json'), 'utf8')) : parse(readFileSync(join(a.directory, 'config.toml'), 'utf8'));
function controller(t: Parameters<typeof temporary>[0]) { const home = temporary(t), c = new Controller(home, join(home, '.swapdesk'), host, () => {}); t.after(() => c.devices.close()); c.cli.claude = { available: true, path: '', version: '2.1.292 (Claude Code)' }; return { home, c }; }

for (const phase of ['initial', 'connected'] as const) {
  test(`a launch never shares an edit between workspace validation and Codex settings preparation (${phase})`, async t => {
    const home = temporary(t, () => c.shutdown());
    const c = new Controller(home, join(home, '.swapdesk'), host, () => {});
    const add = (name: string) => c.invoke({ type: 'account.add', provider: 'codex', name }) as Promise<Account>;
    const a = await add('Selected'), b = await add('Peer');
    const file = join(a.directory, 'config.toml'), peer = join(b.directory, 'config.toml');
    const ledger = join(c.store.directory, 'cli-settings.json');
    const bytes = (path: string) => existsSync(path) ? readFileSync(path) : null;
    if (phase === 'connected') {
      writeFileSync(file, 'model="before"\n');
      c.cliSettings.prepareShared([a, b], a, item => directoryIdentity(item.directory));
    }
    const prior = [bytes(ledger), bytes(peer)];
    Object.assign(c.store.state.accounts.find(item => item.id === a.id)!, { subscription: true, auth: 'connected', plan: 'max' });
    t.mock.method(c as unknown as { ensureCli(): Promise<void> }, 'ensureCli', async () => {});
    t.mock.method(c.providers, 'assertExecutionIdentity', async () => {});
    t.mock.method(c.analytics, 'prepareLedger', () => undefined);
    const changed = 'model="external"\nsqlite_home="custom"\n';
    const prepare = c.cliSettings.prepareShared.bind(c.cliSettings);
    t.mock.method(c.cliSettings, 'prepareShared', (...args: Parameters<typeof prepare>) => {
      writeFileSync(file, changed);
      return prepare(...args);
    });
    const launch = t.mock.method(c.sessions, 'start', () => assert.fail('launch after edit'));
    await assert.rejects(c.invoke({ type: 'session.start', id: a.id, cwd: home, name: 'Local' }), /확인 이후 CLI 설정이 변경/);
    assert.equal(readFileSync(file, 'utf8'), changed);
    assert.equal(launch.mock.callCount(), 0);
    assert.deepEqual([bytes(ledger), bytes(peer)], prior);
  });
}

test('a pending CLI save admits snapshots, holds fresh reads and refuses competing profile changes', async t => {
  const { c } = controller(t);
  const a = await c.invoke({ type: 'account.add', provider: 'claude', name: 'Pending' }) as Account;
  const command = { type: 'cliSettings.update', provider: 'claude', values: { model: 'common' }, expected: 0 };
  const ledger = join(c.store.directory, 'cli-settings.json');
  const pending = c.invoke(command) as Promise<CliSettingsView>;
  const waiting = c.invoke({ type: 'cliSettings.get' }) as Promise<CliSettingsView>;
  assert.ok(c.updateBlockers().includes('operations'));
  await c.invoke({ type: 'snapshot' });
  assert.equal(existsSync(ledger), false);
  for (const other of [
    command, { type: 'account.add', provider: 'codex', name: 'Other' }, { type: 'account.update', id: a.id, name: 'Other' },
    { type: 'settings.update', settings: { claudePath: '/changed' } },
  ]) await assert.rejects(c.invoke(other), { code: 'conflict', retryable: true });
  const [saved, current] = await Promise.all([pending, waiting]);
  assert.equal(saved.revision, 1); assert.equal(current.revision, 1);
  assert.equal(saved.accounts[0].applied, true);
  assert.equal(read(a).model, 'common');
  assert.equal(c.updateBlockers().includes('operations'), false);
  assert.equal(c.store.state.accounts.length, 1); assert.equal(a.name, 'Pending');
  await assert.rejects(c.invoke(command), /변경/);
  await c.invoke({ type: 'account.update', id: a.id, name: 'Ready' });
  assert.equal(a.name, 'Ready');
});

for (const outcome of ['saved', 'failed'] as const) test(`a work opened during a CLI save starts once the save has ${outcome}`, async t => {
  const { c } = controller(t);
  const a = await c.invoke({ type: 'account.add', provider: 'claude', name: 'Waiting' }) as Account;
  writeFileSync(join(a.directory, 'settings.json'), '{}');
  const cwd = join(c.home, 'project'); mkdirSync(cwd);
  const session = { id: 'work' } as ManagedSession, seen: unknown[] = [];
  t.mock.method(c as unknown as { prepareSession(id: string): Promise<ManagedSession> }, 'prepareSession', async (id: string) => { seen.push([id, read(a).model]); return session; });
  const save = c.invoke({ type: 'cliSettings.update', provider: 'claude', values: { model: 'common' }, expected: outcome === 'saved' ? 0 : 7 });
  const start = c.invoke({ type: 'session.start', id: a.id, cwd, name: 'Next' });
  await assert.rejects(c.invoke({ type: 'account.update', id: a.id, name: 'Other' }), { code: 'conflict', retryable: true });
  assert.deepEqual(seen, []);
  if (outcome === 'saved') await save; else await assert.rejects(save, /변경/);
  assert.equal(await start, session);
  assert.deepEqual(seen, [[a.id, outcome === 'saved' ? 'common' : undefined]]);
});

test('a work waiting for a CLI save keeps the chosen folder and ends with the app', async t => {
  for (const change of ['folder', 'quit'] as const) {
    const { c } = controller(t);
    const a = await c.invoke({ type: 'account.add', provider: 'claude', name: 'Waiting' }) as Account;
    const cwd = join(c.home, 'project'); mkdirSync(cwd);
    const prepare = t.mock.method(c as unknown as { prepareSession(): Promise<void> }, 'prepareSession', async () => {});
    const save = c.invoke({ type: 'cliSettings.update', provider: 'claude', values: { model: 'common' }, expected: 0 });
    const start = c.invoke({ type: 'session.start', id: a.id, cwd, name: 'Next' });
    if (change === 'folder') { renameSync(cwd, cwd + '-before'); mkdirSync(cwd); await Promise.all([save, assert.rejects(start, /폴더/)]); }
    else await Promise.all([assert.rejects(save, /종료/), assert.rejects(start, /종료/), c.shutdown()]);
    assert.equal(prepare.mock.callCount(), 0);
  }
});

test('an edit after dispatch is compared against the last inspection when explicit observations are absent', async t => {
  const { c } = controller(t);
  const add = (name: string) => c.invoke({ type: 'account.add', provider: 'claude', name }) as Promise<Account>;
  const a = await add('A'), b = await add('B');
  const view = await c.invoke({ type: 'cliSettings.get' }) as CliSettingsView;
  const pending = c.invoke({ type: 'cliSettings.update', provider: 'claude', values: { model: 'common' }, expected: view.revision }) as Promise<CliSettingsView>;
  writeFileSync(join(a.directory, 'settings.json'), '{"model":"external"}');
  const result = await pending;
  assert.equal(result.accounts.find(r => r.id === a.id)?.applied, false);
  assert.match(result.accounts.find(r => r.id === a.id)!.error!, /직접 변경/);
  assert.equal(read(a).model, 'external');
  assert.equal(result.accounts.find(r => r.id === b.id)?.applied, true);
  assert.equal(read(b).model, 'common');
});

test('shutdown before the first worker check drains the CLI save without a publication', async t => {
  const { c } = controller(t);
  const pending = c.invoke({ type: 'cliSettings.update', provider: 'claude', values: { model: 'common' }, expected: 0 });
  await Promise.all([assert.rejects(pending, /종료/), c.shutdown()]);
  assert.equal(existsSync(join(c.store.directory, 'cli-settings.json')), false);
  assert.equal(c.updateBlockers().includes('operations'), false);
});

test('the CLI worker cannot adopt a new state directory at the same path', async t => {
  const { c } = controller(t);
  const directory = c.store.directory;
  await c.invoke({ type: 'cliSettings.get' });
  renameSync(directory, directory + '-old'); mkdirSync(directory);
  await assert.rejects(c.invoke({ type: 'cliSettings.update', provider: 'claude', values: {}, expected: 0 }), /변경/);
  assert.equal(existsSync(join(directory, 'cli-settings.json')), false);
  assert.equal(existsSync(join(directory + '-old', 'cli-settings.json')), false);
});

test('registered CLI saves use the worker index and reject a replacement before touching account overrides', async t => {
  const { c } = controller(t);
  const a = await c.invoke({ type: 'account.add', provider: 'claude', name: 'Protected' }) as Account;
  const checks = t.mock.method(c.profileRoots, 'access');
  const command = { type: 'cliSettings.account', id: a.id, provider: a.provider, values: { model: 'written' }, expected: 0 };
  const saved = await c.invoke(command) as CliSettingsView;
  assert.equal(saved.accounts[0].applied, true);
  assert.equal(checks.mock.callCount(), 0);
  const ledger = join(c.store.directory, 'cli-settings.json'), before = readFileSync(ledger);
  const next = c.invoke({ ...command, values: { model: 'changed' }, expected: saved.revision });
  renameSync(a.directory, a.directory + '-original'); mkdirSync(a.directory);
  await assert.rejects(next, /폴더|프로필/);
  assert.equal(existsSync(join(a.directory, 'settings.json')), false);
  assert.equal(read({ ...a, directory: a.directory + '-original' }).model, 'written');
  assert.deepEqual(readFileSync(ledger), before);
});

test('public common settings apply across existing and new profiles, retain private keys and survive restart', async t => {
  const { home, c } = controller(t);
  const a = await c.invoke({ type: 'account.add', provider: 'claude', name: 'A' }) as Account;
  const b = await c.invoke({ type: 'account.add', provider: 'claude', name: 'B' }) as Account;
  writeFileSync(join(a.directory, 'settings.json'), JSON.stringify({ model: 'sonnet', hooks: { Stop: [] }, env: { PRIVATE: 'kept-locally' } }));
  const v = await c.invoke({ type: 'cliSettings.update', provider: 'claude', values: { model: 'opus', subagentPromptCacheTtl: '1h' }, expected: 0 }) as CliSettingsView;
  assert.equal(v.accounts.find(x => x.id === a.id)!.overrides.model, undefined); assert.equal(read(a).model, 'opus'); assert.equal(read(b).model, 'opus');
  assert.equal(read(a).env.PRIVATE, 'kept-locally'); assert.deepEqual(read(a).hooks, { Stop: [] });
  const d = await c.invoke({ type: 'account.add', provider: 'claude', name: 'New' }) as Account; assert.equal(read(d).subagentPromptCacheTtl, '1h'); assert.equal(read(d).model, 'opus');
  const fresh = new CliSettings(join(home, '.swapdesk')); assert.equal(fresh.inspect([a,b,d]).revision, 1); assert.equal(fresh.effective(a).values.model, 'opus');
  assert.equal(statSync(join(home, '.swapdesk/cli-settings.json')).mode & 0o777, 0o600);
  assert.equal(JSON.stringify(v).includes('kept-locally'), false);
  unwrapCommandResult({ type: 'cliSettings.get' }, { ok: true, value: v });
});
test('profile import inherits common cache settings and keeps explicit exceptions on their original account', async t => {
  const { home, c } = controller(t);
  const source = await c.invoke({ type: 'account.add', provider: 'claude', name: 'Source' }) as Account;
  await c.invoke({ type: 'cliSettings.update', provider: 'claude', values: { model: 'sonnet', promptCacheTtl: '5m', subagentPromptCacheTtl: '5m' }, expected: 0 });
  await c.invoke({ type: 'cliSettings.account', provider: 'claude', id: source.id, values: { model: 'opus', promptCacheTtl: '1h', subagentPromptCacheTtl: '1h' }, expected: 1 });
  const original = readFileSync(join(source.directory, 'settings.json'));
  const copied = await c.invoke({ type: 'account.add', provider: 'claude', name: 'Copied', settingsSource: source.id }) as Account;
  assert.equal(read(copied).model, 'sonnet');
  assert.equal(read(copied).promptCacheTtl, '5m');
  assert.equal(read(copied).subagentPromptCacheTtl, '5m');
  assert.deepEqual(readFileSync(join(source.directory, 'settings.json')), original);
  const fresh = new CliSettings(join(home, '.swapdesk'));
  assert.deepEqual(fresh.effective(copied).values, { model: 'sonnet', promptCacheTtl: '5m', subagentPromptCacheTtl: '5m' });
  assert.deepEqual(fresh.effective(source).values, { model: 'opus', promptCacheTtl: '1h', subagentPromptCacheTtl: '1h' });
  fresh.apply(copied, account => c.profileRoots.access(account, c.store.state.accounts));
  assert.equal(read(copied).promptCacheTtl, '5m');
});
test('apply-all clears only selected exceptions and returns native settings readback', async t => {
  const { c } = controller(t), a = await c.invoke({ type: 'account.add', provider: 'codex', name: 'Agents' }) as Account;
  writeFileSync(join(a.directory, 'config.toml'), 'model="local"\n[agents]\nmax_threads=3\n[features]\nmulti_agent=true\n');
  let v = await c.invoke({ type: 'cliSettings.update', provider: 'codex', values: { model: 'common', maxThreads: 12 }, expected: 0 }) as CliSettingsView;
  v = await c.invoke({ type: 'cliSettings.update', provider: 'codex', values: { model: 'next', maxThreads: 12 }, expected: v.revision, applyAll: true }) as CliSettingsView;
  assert.deepEqual(v.accounts[0].overrides, {}); assert.equal(read(a).model, 'next'); assert.equal(read(a).agents.max_concurrent_threads_per_session, 12); assert.equal(read(a).features.multi_agent, true);
  v = await c.invoke({ type: 'cliSettings.account', provider: 'codex', id: a.id, values: { model: 'exception' }, expected: v.revision }) as CliSettingsView;
  assert.equal(read(a).model, 'exception'); assert.equal(read(a).agents.max_concurrent_threads_per_session, 12);
  v = await c.invoke({ type: 'cliSettings.account', provider: 'codex', id: a.id, values: {}, expected: v.revision }) as CliSettingsView;
  assert.equal(read(a).model, 'next'); assert.equal(v.accounts[0].applied, true);
});
test('an unreadable portable settings ledger never masks a successful CLI settings publication', async t => {
  const { c, home } = controller(t);
  const a = await c.invoke({ type: 'account.add', provider: 'claude', name: 'Isolated' }) as Account;
  const ledger = join(home, '.swapdesk', 'shared-profile-settings.json');
  writeFileSync(ledger, 'incomplete');
  const current = await c.invoke({ type: 'cliSettings.get' }) as CliSettingsView;
  const updated = await c.invoke({ type: 'cliSettings.update', provider: 'claude', values: { model: 'saved' }, expected: current.revision }) as CliSettingsView;
  assert.equal(updated.accounts[0].applied, true); assert.equal(read(a).model, 'saved');
  assert.match(updated.accounts[0].workspaceError!, /공통 설정 기록/);
  assert.equal(readFileSync(ledger, 'utf8'), 'incomplete');
});
test('external edit is preserved until explicitly adopted and stale save cannot replace defaults', async t => {
  const { c } = controller(t), a = await c.invoke({ type: 'account.add', provider: 'claude', name: 'External' }) as Account;
  let v = await c.invoke({ type: 'cliSettings.update', provider: 'claude', values: { model: 'opus' }, expected: 0 }) as CliSettingsView;
  writeFileSync(join(a.directory, 'settings.json'), '{"model":"sonnet"}');
  v = await c.invoke({ type: 'cliSettings.update', provider: 'claude', values: { model: 'haiku' }, expected: 1 }) as CliSettingsView;
  assert.equal(v.accounts[0].applied, false); assert.match(v.accounts[0].error!, /직접 변경/); assert.equal(read(a).model, 'sonnet');
  await assert.rejects(c.invoke({ type: 'cliSettings.update', provider: 'claude', values: { model: 'stale' }, expected: 1 }), /변경/);
  v = await c.invoke({ type: 'cliSettings.account', provider: 'claude', id: a.id, values: {}, expected: 2, adoptCurrent: true }) as CliSettingsView;
  assert.equal(v.accounts[0].effective.model, 'sonnet'); assert.equal(v.accounts[0].applied, true);
});
test('redirected owned root and connected default folder never receive common setting writes', async t => {
  const { home, c } = controller(t); mkdirSync(join(home,'.claude')); const path = join(home,'.claude/settings.json'); writeFileSync(path, '{"model":"default"}');
  const a = await c.invoke({ type: 'account.add', provider: 'claude', name: 'Redirected' }) as Account;
  renameSync(a.directory, a.directory+'-saved'); symlinkSync(join(home,'.claude'), a.directory);
  const v = await c.invoke({ type: 'cliSettings.update', provider: 'claude', values: { model: 'opus' }, expected: 0, applyAll: true }) as CliSettingsView;
  assert.equal(v.accounts[0].applied, false); assert.equal(readFileSync(path,'utf8'), '{"model":"default"}');
});
test('clearing managed defaults restores prior selected fields and keeps unrelated settings', async t => {
  const { c } = controller(t), a = await c.invoke({ type: 'account.add', provider: 'codex', name: 'Restore' }) as Account;
  writeFileSync(join(a.directory,'config.toml'),'model="original"\nsandbox_mode="read-only"\n');
  await c.invoke({ type: 'cliSettings.update', provider:'codex',values:{model:'common',maxThreads:5},expected:0,applyAll:true });
  await c.invoke({ type: 'cliSettings.update', provider:'codex',values:{},expected:1 });
  assert.equal(read(a).model,'original'); assert.equal(read(a).sandbox_mode,'read-only'); assert.equal(read(a).agents.max_concurrent_threads_per_session,undefined);
});
test('CLI form, default and account saves, and readback agree on nested value limits', () => {
  const id = crypto.randomUUID();
  for (const [values, valid] of [
    [{ model: 'm'.repeat(200), maxThreads: 256, maxDepth: 16 }, true],
    [{ model: 'm'.repeat(201) }, false],
    [{ maxThreads: 257 }, false],
    [{ maxDepth: 1.5 }, false],
    [{ defaultSubagentEffort: 'two words' }, false],
    [{ extra: true }, false],
  ] as const) {
    assert.equal(cliValuesSchema.safeParse(values).success, valid);
    const command = { provider: 'codex', expected: 0, values };
    assert.equal(commandSchema.safeParse({ type: 'cliSettings.update', ...command }).success, valid);
    assert.equal(commandSchema.safeParse({ type: 'cliSettings.account', id, ...command }).success, valid);
    const value = { revision: 0, defaults: { claude: {}, codex: values }, accounts: [] };
    const read = () => unwrapCommandResult({ type: 'cliSettings.get' }, { ok: true, value });
    if (valid) assert.doesNotThrow(read);
    else assert.throws(read);
  }
});
test('provider settings reject unsupported keys, older TTL support and malformed IPC responses', () => {
  assert.throws(() => assertCliSettingsSupport('claude',{subagentPromptCacheTtl:'1h'},'2.1.241'),/2.1.242/);
  assert.doesNotThrow(() => assertCliSettingsSupport('claude',{subagentPromptCacheTtl:'1h'},'2.1.292'));
  assert.throws(() => assertCliSettingsSupport('codex',{subagentPromptCacheTtl:'1h'}));
  assert.equal(commandSchema.safeParse({type:'cliSettings.update',provider:'claude',values:{env:{SECRET:'refuse'}},expected:0}).success,false);
  assert.throws(() => unwrapCommandResult({type:'cliSettings.get'},{ok:true,value:{revision:0}}));
  assert.doesNotThrow(() => assertCliSettingsSupport('codex',{effort:'max',defaultSubagentEffort:'max'}));
});
test('adoption refuses a partial profile without clearing the existing exception or advancing the ledger', async t => {
  const { c } = controller(t);
  const a = await c.invoke({ type: 'account.add', provider: 'claude', name: 'Profile' }) as Account;
  const file = join(a.directory, 'settings.json'), ledger = join(c.store.directory, 'cli-settings.json');
  const command = { type: 'cliSettings.account', provider: a.provider, id: a.id };
  await c.invoke({ ...command, expected: 0, values: { model: 'kept' } });
  const prior = readFileSync(ledger), external = '{"model":{"custom":true},"effortLevel":"high"}';
  writeFileSync(file, external);
  const view = await c.invoke({ type: 'cliSettings.get' }) as CliSettingsView;
  await assert.rejects(c.invoke({ ...command, expected: view.revision, observations: view.observations, values: {}, adoptCurrent: true }), /표현할 수 없는/);
  assert.deepEqual(readFileSync(ledger), prior);
  assert.equal(readFileSync(file, 'utf8'), external);
  const current = await c.invoke({ type: 'cliSettings.get' }) as CliSettingsView;
  assert.equal(current.accounts[0].applied, false);
  assert.deepEqual(current.accounts[0].overrides, { model: 'kept' });
  assert.match(current.accounts[0].error!, /표현할 수 없는/);
  writeFileSync(file, '{"model":"supported","effortLevel":"high"}');
  const fresh = await c.invoke({ type: 'cliSettings.get' }) as CliSettingsView;
  const saved = await c.invoke({ ...command, expected: fresh.revision, observations: fresh.observations, values: {}, adoptCurrent: true }) as CliSettingsView;
  assert.equal(saved.accounts[0].applied, true);
  assert.deepEqual(saved.accounts[0].overrides, { model: 'supported', effort: 'high' });
});

test('an unsupported profile does not block saving a different setting or report full application', async t => {
  const { c } = controller(t);
  const a = await c.invoke({ type: 'account.add', provider: 'codex', name: 'Partial' }) as Account;
  const file = join(a.directory, 'config.toml');
  writeFileSync(file, '[agents]\nmax_concurrent_threads_per_session = 3.0\n');
  const view = await c.invoke({ type: 'cliSettings.get' }) as CliSettingsView;
  assert.equal(view.accounts[0].applied, false);
  assert.ok(view.observations?.[a.id]);
  const saved = await c.invoke({ type: 'cliSettings.update', provider: a.provider, expected: view.revision,
    observations: view.observations, values: { model: 'supported' } }) as CliSettingsView;
  assert.equal(read(a).model, 'supported');
  assert.match(readFileSync(file, 'utf8'), /max_concurrent_threads_per_session = 3\.0/);
  assert.equal(saved.accounts[0].applied, false);
  assert.match(saved.accounts[0].error!, /표현할 수 없는/);
});

test('unsupported native managed values are preserved and failed restoration stays unapplied after readback', async t => {
  const { c } = controller(t), a = await c.invoke({type:'account.add',provider:'claude',name:'Preserve'}) as Account;
  writeFileSync(join(a.directory,'settings.json'),'{"model":{"custom":true},"env":{"PRIVATE":"kept"}}');
  let view=await c.invoke({type:'cliSettings.update',provider:'claude',values:{model:'opus'},expected:0}) as CliSettingsView;
  assert.equal(view.accounts[0].applied,false);assert.deepEqual(read(a).model,{custom:true});
  writeFileSync(join(a.directory,'settings.json'),'{"model":"original"}');
  view=await c.invoke({type:'cliSettings.update',provider:'claude',values:{model:'opus'},expected:1,applyAll:true}) as CliSettingsView;
  assert.equal(view.accounts[0].applied,true);writeFileSync(join(a.directory,'settings.json'),'{"model":"external"}');
  view=await c.invoke({type:'cliSettings.update',provider:'claude',values:{},expected:2}) as CliSettingsView;
  assert.equal(view.accounts[0].applied,false);view=await c.invoke({type:'cliSettings.get'}) as CliSettingsView;
  assert.equal(view.accounts[0].applied,false);assert.equal(read(a).model,'external');
});
test('current Codex concurrency key is read and conflicting aliases refuse publication', async t => {
  const {c}=controller(t),a=await c.invoke({type:'account.add',provider:'codex',name:'Current'}) as Account;
  writeFileSync(join(a.directory,'config.toml'),'[agents]\nmax_concurrent_threads_per_session=3\n');
  let view=await c.invoke({type:'cliSettings.update',provider:'codex',values:{maxThreads:12},expected:0}) as CliSettingsView;
  assert.equal(view.accounts[0].overrides.maxThreads,undefined); assert.equal(read(a).agents.max_concurrent_threads_per_session,12);
  view=await c.invoke({type:'cliSettings.update',provider:'codex',values:{maxThreads:12},expected:1,applyAll:true}) as CliSettingsView;
  assert.equal(read(a).agents.max_concurrent_threads_per_session,12);
  const conflicting='[agents]\nmax_threads=3\nmax_concurrent_threads_per_session=12\n';writeFileSync(join(a.directory,'config.toml'),conflicting);
  view=await c.invoke({type:'cliSettings.update',provider:'codex',values:{maxThreads:8},expected:2}) as CliSettingsView;
  assert.equal(view.accounts[0].applied,false);assert.equal(readFileSync(join(a.directory,'config.toml'),'utf8'),conflicting);
});
test('profiles keep CLI-defined model aliases and effort levels the app does not catalogue', async t => {
  const { c } = controller(t);
  const a = await c.invoke({ type: 'account.add', provider: 'claude', name: 'Current CLI' }) as Account;
  writeFileSync(join(a.directory, 'settings.json'), JSON.stringify({ model: 'opus[1m]', effortLevel: 'future-level' }));
  const v = await c.invoke({ type: 'cliSettings.update', provider: 'claude', values: { promptCacheTtl: '1h', effort: 'xhigh' }, expected: 0 }) as CliSettingsView;
  assert.equal(v.accounts.find(x => x.id === a.id)!.error, undefined);
  assert.equal(read(a).model, 'opus[1m]'); assert.equal(read(a).effortLevel, 'xhigh'); assert.equal(read(a).promptCacheTtl, '1h');
  await c.invoke({ type: 'cliSettings.update', provider: 'claude', values: { model: 'next-model[2m]', effort: 'future-level' }, expected: 1 });
  assert.equal(read(a).model, 'next-model[2m]'); assert.equal(read(a).effortLevel, 'future-level');
});

test('shared settings keep an absent Claude file absent and notice the first external edit', async t => {
  const { c } = controller(t);
  const add = async (name: string) => await c.invoke({ type: 'account.add', provider: 'claude', name }) as Account;
  const a = await add('A'), b = await add('B'), accounts = [a, b];
  const root = (item: Account) => c.profileRoots.access(item, accounts);
  const file = join(a.directory, 'settings.json');
  c.cliSettings.prepareShared(accounts, a, root);
  assert.equal(existsSync(file), false);
  writeFileSync(file, '{"model":"opus"}');
  c.cliSettings.prepareShared(accounts, a, root);
  assert.equal(read(b).model, 'opus');
  const revision = c.cliSettings.effective(a).revision;
  c.cliSettings.update(accounts, 'claude', {}, revision, root);
  unlinkSync(file);
  const view = await c.invoke({ type: 'cliSettings.get' }) as CliSettingsView;
  assert.equal(existsSync(file), false);
  assert.equal(view.accounts.find(item => item.id === a.id)?.applied, true);
});

test('first sharing uses the selected profile and preserves all peers on unsupported edits', async t => {
  const { c } = controller(t);
  const add = async (name: string) => await c.invoke({ type: 'account.add', provider: 'claude', name }) as Account;
  const a = await add('A'), b = await add('B'), accounts = [a, b];
  const root = (item: Account) => c.profileRoots.access(item, accounts);
  const af = join(a.directory, 'settings.json'), bf = join(b.directory, 'settings.json');
  writeFileSync(af, '{"promptCacheTtl":"1h"}');
  writeFileSync(bf, '{"effortLevel":"max","other":true}');
  assert.throws(() => c.cliSettings.prepareShared(accounts, a, root, { version: '2.1.241' }), /2.1.242/);
  assert.deepEqual(read(b), { effortLevel: 'max', other: true });
  assert.equal(c.cliSettings.inspect(accounts, root).revision, 0);
  c.cliSettings.prepareShared(accounts, a, root, { version: '2.1.292' });
  assert.deepEqual(read(b), { promptCacheTtl: '1h', other: true });
  writeFileSync(af, '{"promptCacheTtl":"new-value"}');
  const before = readFileSync(bf);
  const v = await c.invoke({ type: 'cliSettings.get' }) as CliSettingsView;
  assert.equal(v.defaults.claude.promptCacheTtl, '1h');
  assert.equal(v.accounts.find(item => item.id === a.id)?.applied, false);
  assert.deepEqual(readFileSync(bf), before);
});

test('profile publication preserves malformed input and skips Finder metadata alongside verified receipts', async t => {
  const { c } = controller(t);
  const a = await c.invoke({ type: 'account.add', provider: 'claude', name: 'A' }) as Account;
  const f = join(a.directory, 'settings.json'), invalid = Buffer.concat([Buffer.from('{"private":"'), Buffer.from([255]), Buffer.from('"}')]);
  writeFileSync(f, invalid);
  const update = (expected: number, model: string) => c.invoke({ type: 'cliSettings.update', provider: 'claude', values: { model }, expected }) as Promise<CliSettingsView>;
  assert.equal((await update(0, 'first')).accounts[0].applied, false);
  assert.deepEqual(readFileSync(f), invalid);
  writeFileSync(f, '{}');
  assert.equal((await update(1, 'first')).accounts[0].applied, true);
  const receipts = join(a.directory, '.swapdesk-publications');
  writeFileSync(join(receipts, '.DS_Store'), 'Finder metadata');
  assert.equal((await update(2, 'second')).accounts[0].applied, true);
  writeFileSync(join(receipts, 'unknown.json'), '{}');
  const [blocked] = (await update(3, 'third')).accounts;
  assert.equal(blocked.applied, false); assert.ok(blocked.error?.includes(join(receipts, 'unknown.json')), blocked.error);
  assert.equal(read(a).model, 'second');
});

test('only an empty Claude file published by the app from an absent path is recovered', async t => {
  const { c } = controller(t);
  const account = await c.invoke({ type: 'account.add', provider: 'claude', name: 'Empty' }) as Account;
  const driver = c.cliSettings, f = join(account.directory, 'settings.json');
  const root = (a: Account) => c.profileRoots.access(a, [account]);
  writeFileSync(f, '');
  assert.throws(() => c.workspace.settings.validate(account), /settings\.json 파일의 형식이 잘못되어/);
  assert.equal(existsSync(f), true);
  unlinkSync(f);
  prepareFilePublication(account.directory, f, Buffer.alloc(0), null, [], driver.entry, 'config').publish();
  c.workspace.settings.validate(account);
  assert.equal(existsSync(f), false);
  driver.prepareShared([account], account, root);
  assert.equal(existsSync(f), false);
});

test('direct retry completes bookkeeping after the native settings were published', async t => {
  const { c } = controller(t);
  const a = await c.invoke({ type: 'account.add', provider: 'claude', name: 'Retry' }) as Account;
  const file = join(a.directory, 'settings.json'), accounts = [a];
  const root = (item: Account) => c.profileRoots.access(item, accounts);
  writeFileSync(file, '{"model":"original","effortLevel":"low"}');
  const update = (model: string, revision: number) => c.cliSettings.update(accounts, 'claude', { model }, revision, root);
  update('old', 0);
  const write = StateFileWriter.prototype.write;
  const patch = t.mock.method(StateFileWriter.prototype, 'write', function(this: StateFileWriter, ...args: Parameters<typeof write>) {
    if (this.file.endsWith('/cli-settings.json') && read(a).model === 'next') throw new Error('interrupted ledger update');
    return write.apply(this, args);
  });
  const view = c.cliSettings.update(accounts, 'claude', { model: 'next', effort: 'high' }, 1, root);
  assert.equal(view.accounts[0].applied, false);
  assert.equal(read(a).model, 'next');
  patch.mock.restore();
  const fresh = new CliSettings(c.store.directory, c.cliSettings.entry);
  fresh.apply(a, root);
  assert.equal(fresh.inspect(accounts, root).accounts[0].applied, true);
  fresh.update(accounts, 'claude', {}, view.revision, root);
  assert.deepEqual(read(a), { model: 'original', effortLevel: 'low' });
});

test('terminal sharing reads the chosen profile and reconciles a deferred peer edit against its baseline', async t => {
  const { c } = controller(t);
  const add = async (name: string) => c.invoke({ type: 'account.add', provider: 'claude', name }) as Promise<Account>;
  const a = await add('A'), b = await add('B'), accounts = [a, b], options = { selectedOnly: true, version: '2.1.292' };
  const af = join(a.directory, 'settings.json'), bf = join(b.directory, 'settings.json');
  const only = (selected: Account) => (item: Account) => {
    assert.equal(item.id, selected.id);
    return c.profileRoots.access(item, accounts);
  };
  writeFileSync(af, '{"model":"first"}');
  c.cliSettings.prepareShared(accounts, a, only(a), options);
  assert.equal(existsSync(bf), false);
  c.cliSettings.prepareShared(accounts, b, only(b), options);
  assert.equal(read(b).model, 'first');
  writeFileSync(af, '{"model":"changed-a"}');
  writeFileSync(bf, '{"model":"changed-b"}');
  c.cliSettings.prepareShared(accounts, a, only(a), options);
  assert.equal(read(b).model, 'changed-b');
  assert.throws(() => c.cliSettings.prepareShared(accounts, b, only(b), options), /다르게 편집/);
  assert.equal(read(a).model, 'changed-a');
  assert.equal(read(b).model, 'changed-b');
});

test('a new native key after inspection is preserved for common and per-account saves', async t => {
  const { c } = controller(t);
  const a = await c.invoke({ type: 'account.add', provider: 'claude', name: 'Observed' }) as Account;
  const b = await c.invoke({ type: 'account.add', provider: 'claude', name: 'Peer' }) as Account;
  const view = await c.invoke({ type: 'cliSettings.get' }) as CliSettingsView;
  writeFileSync(join(a.directory, 'settings.json'), '{"language":"French"}');
  const result = await c.invoke({ type: 'cliSettings.update', provider: 'claude', values: { language: 'Korean' }, expected: view.revision, observations: view.observations }) as CliSettingsView;
  assert.equal(result.accounts.find(item => item.id === a.id)?.applied, false);
  assert.equal(read(a).language, 'French'); assert.equal(read(b).language, 'Korean');
  writeFileSync(join(b.directory, 'settings.json'), '{"language":"Korean","model":"cli-added"}');
  await assert.rejects(c.invoke({ type: 'cliSettings.account', id: b.id, provider: 'claude', values: { model: 'new' }, expected: result.revision, observations: result.observations }), /직접 변경/);
  assert.equal(read(b).model, 'cli-added');
});

for (const provider of ['claude', 'codex'] as const) test(`${provider} drafts protect newly added and repaired profiles until fresh inspection`, async t => {
  const { c } = controller(t);
  const add = (name: string) => c.invoke({ type: 'account.add', provider, name }) as Promise<Account>;
  const get = () => c.invoke({ type: 'cliSettings.get' }) as Promise<CliSettingsView>;
  const file = (a: Account) => join(a.directory, provider === 'claude' ? 'settings.json' : 'config.toml');
  const normal = await add('Seen'), repaired = await add('Repaired');
  writeFileSync(file(repaired), '{bad');
  const first = await get();
  const added = await add('New');
  const other = await c.invoke({ type: 'account.add', provider: provider === 'codex' ? 'claude' : 'codex', name: 'Other' }) as Account;
  for (const a of [repaired, added]) {
    writeFileSync(file(a), provider === 'claude' ? '{"model":"local"}' : 'model="local"\n');
    assert.equal(first.observations?.[a.id], undefined);
    await assert.rejects(c.invoke({ type: 'cliSettings.account', id: a.id, provider, values: { model: 'override' }, expected: first.revision, observations: first.observations }), /최신 값/);
  }
  const second = await get();
  assert.equal(second.revision, first.revision);
  const save = (view: CliSettingsView) => c.invoke({ type: 'cliSettings.update', provider, values: { model: 'common' }, expected: view.revision, observations: view.observations }) as Promise<CliSettingsView>;
  const result = await save(first);
  assert.equal(read(normal).model, 'common');
  assert.equal(result.accounts.find(item => item.id === other.id)?.applied, true);
  for (const a of [repaired, added]) {
    assert.equal(read(a).model, 'local');
    const row = result.accounts.find(item => item.id === a.id)!;
    assert.equal(row.applied, false); assert.match(row.error!, /최신 값/);
  }
  const retried = await save(await get());
  assert.ok(retried.accounts.every(item => item.applied));
  for (const a of [normal, repaired, added]) assert.equal(read(a).model, 'common');
});

test('apply-all preserves a stale target’s explicit exception until the profile is inspected again', async t => {
  const { c } = controller(t);
  const a = await c.invoke({ type: 'account.add', provider: 'claude', name: 'Explicit' }) as Account;
  const before = await c.invoke({ type: 'cliSettings.account', id: a.id, provider: 'claude', expected: 0, values: { model: 'exception' } }) as CliSettingsView;
  writeFileSync(join(a.directory, 'settings.json'), '{"model":"exception","language":"French"}');
  const apply = (v: CliSettingsView) => c.invoke({ type: 'cliSettings.update', provider: 'claude', values: { model: 'common', language: 'Korean' }, applyAll: true, expected: v.revision, observations: v.observations }) as Promise<CliSettingsView>;
  const blocked = await apply(before);
  assert.equal(blocked.accounts[0].applied, false);
  assert.equal(blocked.accounts[0].overrides.model, 'exception');
  assert.deepEqual(read(a), { model: 'exception', language: 'French' });
  const after = await apply(await c.invoke({ type: 'cliSettings.get' }) as CliSettingsView);
  assert.equal(after.accounts[0].applied, true); assert.deepEqual(after.accounts[0].overrides, {});
  assert.deepEqual(read(a), { model: 'common', language: 'Korean' });
});

test('first native publication recovers its original after an interrupted ledger write and starts each management cycle afresh', async t => {
  const { c } = controller(t);
  const a = await c.invoke({ type: 'account.add', provider: 'claude', name: 'First' }) as Account;
  const file = join(a.directory, 'settings.json');
  writeFileSync(file, '{"model":"initial","language":"French"}');
  const write = StateFileWriter.prototype.write;
  const fault = t.mock.method(StateFileWriter.prototype, 'write', function(this: StateFileWriter, ...args: Parameters<typeof write>) {
    if (this.file.endsWith('/cli-settings.json') && read(a).model === 'edited') throw new Error('interrupted after publication');
    return write.apply(this, args);
  });
  const root = (item: Account) => c.profileRoots.access(item, [a]);
  const failed = c.cliSettings.update([a], 'claude', { model: 'edited', language: 'English', effort: 'high' }, 0, root);
  assert.equal(failed.accounts[0].applied, false);
  assert.equal(read(a).model, 'edited'); fault.mock.restore();
  const fresh = new CliSettings(c.store.directory, c.cliSettings.entry);
  fresh.apply(a, root);
  fresh.update([a], 'claude', {}, failed.revision, root);
  assert.deepEqual(read(a), { model: 'initial', language: 'French' });
  let revision = failed.revision + 1;
  for (const id of [undefined, a.id]) {
    const local = 'changed-' + revision;
    writeFileSync(file, JSON.stringify({ model: local }));
    fresh.update([a], 'claude', { model: 'managed' }, revision++, root, undefined, false, id);
    assert.equal(read(a).model, 'managed');
    fresh.update([a], 'claude', {}, revision++, root, undefined, false, id);
    assert.deepEqual(read(a), { model: local });
  }
});

test('a save stopped after its file changed is recognized on the next start, even without the preserved original', async t => {
  for (const deleted of [false, true]) {
    const { c } = controller(t);
    const a = await c.invoke({ type: 'account.add', provider: 'claude', name: 'Stopped' }) as Account;
    writeFileSync(join(a.directory, 'settings.json'), '{"model":"initial"}');
    const root = (item: Account) => c.profileRoots.access(item, [a]), write = StateFileWriter.prototype.write;
    const fault = t.mock.method(StateFileWriter.prototype, 'write', function(this: StateFileWriter, ...args: Parameters<typeof write>) {
      if (this.file.endsWith('/cli-settings.json') && read(a).model === 'edited') throw new Error('stopped after the swap');
      return write.apply(this, args);
    });
    c.cliSettings.update([a], 'claude', { model: 'edited' }, 0, root); fault.mock.restore();
    const records = join(a.directory, '.swapdesk-publications'), [record] = readdirSync(records).map(name => join(records, name));
    const saved = JSON.parse(readFileSync(record, 'utf8')); writeFileSync(record, JSON.stringify({ ...saved, phase: 'swapped' }));
    if (deleted) rmSync(join(a.directory, saved.retained));
    const fresh = new CliSettings(c.store.directory, c.cliSettings.entry); fresh.apply(a, root);
    const view = fresh.inspect([a], root); assert.equal(view.accounts[0].error, undefined);
    fresh.update([a], 'claude', { model: 'next' }, view.revision, root);
    assert.equal(read(a).model, 'next');
  }
});

test('an unsupported first value stops sharing and a deleted managed field stays deleted', async t => {
  const { c } = controller(t);
  const add = (name: string) => c.invoke({ type: 'account.add', provider: 'claude', name }) as Promise<Account>;
  const a = await add('A'), b = await add('B'), accounts = [a, b];
  const root = c.profileRoots.accessBatch(accounts);
  writeFileSync(join(a.directory,'settings.json'), '{"promptCacheTtl":"future"}');
  writeFileSync(join(b.directory,'settings.json'), '{"promptCacheTtl":"1h"}');
  assert.throws(() => c.cliSettings.prepareShared(accounts, a, root), /표현/);
  assert.equal(c.cliSettings.effective(a).revision, 0); assert.equal(read(b).promptCacheTtl, '1h');
  writeFileSync(join(a.directory,'settings.json'), '{}');
  c.cliSettings.update(accounts, 'claude', { language: 'French' }, 0, root);
  writeFileSync(join(a.directory,'settings.json'), '{}');
  c.cliSettings.prepareShared(accounts, a, root);
  assert.equal(read(a).language, undefined); assert.equal(read(b).language, undefined);
});

test('an unstarted native profile waits for its own first work even when another account is shared first', async t => {
  const { home, c } = controller(t);
  const a = await c.invoke({ type: 'account.add', provider: 'claude', name: 'Managed' }) as Account;
  const native = { ...a, directory: join(home, '.claude'), id: crypto.randomUUID(), owned: false, slug: 'default' };
  mkdirSync(native.directory, { recursive: true });
  c.store.commit({ accounts: [a, native], active: { claude: native.id } });
  const original = '{"model":"native","theme":"native","language":"French"}';
  writeFileSync(join(native.directory, 'settings.json'), original);
  writeFileSync(join(a.directory, 'settings.json'), '{"model":"managed","theme":"shared"}');
  const accounts = c.store.state.accounts, root = c.profileRoots.accessBatch(accounts);
  c.cliSettings.prepareShared(accounts, a, root);
  const workspace = await c.workspace.prepare(a);
  c.workspace.settings.sync(accounts, a, root, directoryIdentity(workspace.directory));
  c.cliSettings.apply(native, root);
  const view = await c.invoke({ type: 'cliSettings.get' }) as CliSettingsView;
  assert.equal(view.accounts.find(item => item.id === native.id)?.shared, false);
  assert.equal(readFileSync(join(native.directory, 'settings.json'), 'utf8'), original);
  assert.throws(() => c.cliSettings.prepareShared(accounts, native, root), /\(model\)/);
  assert.throws(() => c.workspace.settings.sync(accounts, native, root, directoryIdentity(workspace.directory)), /\(theme\)/);
  assert.equal(readFileSync(join(native.directory, 'settings.json'), 'utf8'), original);
  writeFileSync(join(native.directory, 'settings.json'), '{"language":"French"}');
  c.cliSettings.prepareShared(accounts, native, root);
  c.workspace.settings.sync(accounts, native, root, directoryIdentity(workspace.directory));
  assert.deepEqual(read(native), { language: 'French', model: 'managed', theme: 'shared' });
});

test('initial import rejects conflicts before registration and leaves existing service defaults untouched', async t => {
  const { home, c } = controller(t);
  mkdirSync(join(home, '.codex'));
  writeFileSync(join(home,'.codex/config.toml'), '[agents]\nmax_threads=1\nmax_concurrent_threads_per_session=2\n');
  for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(c.invoke({ type: 'account.add', provider: 'codex', name: 'Remote', settingsSource: 'default' }), /이전 키/);
  assert.equal(c.store.state.accounts.length, 0); assert.equal(existsSync(join(home, '.codex-remote')), false);
  const a = await c.invoke({ type: 'account.add', provider: 'claude', name: 'Existing' }) as Account;
  writeFileSync(join(home,'.claude/settings.json'), '{"language":"French","promptCacheTtl":"1h"}');
  c.cli.claude.version = '2.1.241';
  const add = () => c.invoke({ type: 'account.add', provider: 'claude', name: 'Imported', settingsSource: 'default' }) as Promise<Account>;
  await assert.rejects(add(), /2.1.242/); assert.equal(c.store.state.accounts.length, 1);
  c.cli.claude.version = '2.1.242';
  const b = await add();
  assert.equal(read(b).promptCacheTtl, '1h'); assert.equal(read(b).language, 'French');
  assert.deepEqual(c.cliSettings.effective(a).values, {}); assert.equal(existsSync(join(a.directory,'settings.json')), false);
});

test('Claude write conflicts leave a concurrent Codex refresh and its status independent', async t => {
  const { c } = controller(t);
  const add = (provider: 'claude' | 'codex', name: string) => c.invoke({ type: 'account.add', provider, name }) as Promise<Account>;
  const a = await add('claude', 'A'), b = await add('claude', 'B'), x = await add('codex', 'X'), y = await add('codex', 'Y');
  const accounts = c.store.state.accounts, root = c.profileRoots.accessBatch(accounts);
  c.cliSettings.prepareShared(accounts, a, root); c.cliSettings.prepareShared(accounts, x, root);
  writeFileSync(join(a.directory, 'settings.json'), '{"model":"one"}');
  writeFileSync(join(b.directory, 'settings.json'), '{"model":"two"}');
  writeFileSync(join(x.directory, 'config.toml'), 'model="codex-edited"\n');
  c.cliSettings.prepareShared(accounts, a, root, { selectedOnly: true });
  assert.throws(() => c.cliSettings.prepareShared(accounts, b, root, { selectedOnly: true }), /다르게 편집/);
  c.cliSettings.prepareShared(accounts, x, root, { selectedOnly: true });
  const view = await c.invoke({ type: 'cliSettings.get' }) as CliSettingsView;
  assert.deepEqual(view.accounts.filter(row => row.provider === 'claude').map(row => [row.id, row.applied, !!row.error?.includes('사용할 값을 고르세요')]), [[a.id, true, false], [b.id, false, true]]);
  assert.ok(view.accounts.filter(row => row.provider === 'codex').every(row => row.applied && !row.error));
  assert.equal(read(y).model, 'codex-edited');
});

test('settings published near the former 2 MiB boundary remain readable by work and detach', async t => {
  const { c } = controller(t);
  const a = await c.invoke({ type: 'account.add', provider: 'claude', name: 'Large' }) as Account;
  const file = join(a.directory, 'settings.json');
  writeFileSync(file, JSON.stringify({ local: 'x'.repeat(2 * 1024 * 1024 - 25) }));
  const result = await c.invoke({ type: 'cliSettings.update', provider: 'claude', values: { model: 'accepted-model' }, expected: 0 }) as CliSettingsView;
  assert.equal(result.accounts[0].applied, true); assert.ok(statSync(file).size > 2 * 1024 * 1024);
  c.workspace.settings.validate(a); c.workspace.settings.prepareDetach([a], {}, item => directoryIdentity(item.directory)).verify();
  writeFileSync(file, JSON.stringify({ model: 'accepted-model', local: 'x'.repeat(4 * 1024 * 1024 - 41) }));
  const before = readFileSync(file);
  assert.ok(before.length <= 4 * 1024 * 1024);
  const blocked = await c.invoke({ type: 'cliSettings.update', provider: 'claude', values: { model: 'large-model-that-would-push-this-file-over-the-readback-limit' }, expected: 1 }) as CliSettingsView;
  assert.equal(blocked.accounts[0].applied, false); assert.deepEqual(readFileSync(file), before);
  c.workspace.settings.validate(a);
});

test('account removal refuses an active CLI writer before changing the list and can be retried', async t => {
  const { c } = controller(t);
  const a = await c.invoke({ type: 'account.add', provider: 'claude', name: 'Busy' }) as Account;
  c.cliSettings.update([a], 'claude', { model: 'exception' }, 0, c.profileRoots.accessBatch([a]), undefined, false, a.id);
  const ledger = join(c.store.directory, 'cli-settings.json');
  const files = [ledger, join(a.directory, 'settings.json')];
  const snapshot = () => files.map(file => readFileSync(file));
  const before = snapshot();
  const { command } = await prepareAccountRemoval(c.store.state, a.id);
  const attempt = new StateFileWriter(ledger).withFileLockSync(claim => {
    claim();
    return { pending: c.invoke(command) };
  });
  await assert.rejects(attempt.pending, { message: /다른 프로세스/, code: 'conflict', retryable: true });
  assert.equal(c.store.state.accounts[0]?.id, a.id);
  assert.equal(readStoredState(c.store.directory).accounts[0]?.id, a.id);
  assert.deepEqual(snapshot(), before);
  await c.invoke(command);
  assert.equal(c.store.state.accounts.length, 0);
  assert.ok(!readFileSync(ledger, 'utf8').includes(a.id));
  assert.equal(read(a).model, 'exception');
});

for (const publication of ['not-published', 'publication-unknown', 'published-verified'] as const) test(`account removal coordinates CLI cleanup with the proven registration result: ${publication}`, async t => {
  const { c } = controller(t);
  const a = await c.invoke({ type: 'account.add', provider: 'codex', name: 'Registration' }) as Account;
  c.cliSettings.update([a], 'codex', { model: 'exception' }, 0, c.profileRoots.accessBatch([a]), undefined, false, a.id);
  const ledger = join(c.store.directory, 'cli-settings.json');
  const commit = c.store.commit.bind(c.store);
  const removed = publication === 'published-verified';
  t.mock.method(c.store, 'commit', (patch: Parameters<typeof commit>[0], apply?: Parameters<typeof commit>[1]) => {
    if (patch.accounts?.length !== 0) return commit(patch, apply);
    if (removed) commit(patch, apply);
    throw new StatePublicationError(publication, new Error('fixture registration write'));
  });
  await assert.rejects(removeAccount(c, a.id), StatePublicationError);
  assert.equal(c.store.state.accounts.length, removed ? 0 : 1);
  assert.equal(readFileSync(ledger, 'utf8').includes(a.id), !removed);
  assert.equal(read(a).model, 'exception');
});

for (const published of [false, true]) test(`account removal reports the proven CLI cleanup and any independent failures (published=${published})`, async t => {
  const { c } = controller(t);
  const a = await c.invoke({ type: 'account.add', provider: 'claude', name: 'Retained' }) as Account;
  c.cliSettings.update([a], 'claude', { model: 'local' }, 0, c.profileRoots.accessBatch([a]), undefined, false, a.id);
  const ledger = join(c.store.directory, 'cli-settings.json'), write = StateFileWriter.prototype.write;
  t.mock.method(StateFileWriter.prototype, 'write', function(this: StateFileWriter, ...args: Parameters<typeof write>) {
    if (this.file !== ledger) return write.apply(this, args);
    if (published) write.apply(this, args);
    throw new StatePublicationError(published ? 'published-verified' : 'not-published', new Error('fixture ledger'));
  });
  if (!published) {
    t.mock.method(c.workspace.settings, 'forget', () => { throw new Error('fixture shared'); });
    t.mock.method(c.sharedSkills, 'disconnectRemoved', () => { throw new Error('fixture skill'); });
  }
  const expected = [removalNotice, published ? removalIssues.confirmed : removalIssues.cli, 'fixture ledger'];
  if (!published) expected.push(removalIssues.workspace, 'fixture shared', removalIssues.skills, 'fixture skill');
  await assert.rejects(removeAccount(c, a.id), { code: 'storage', retryable: false, message: expected.join('\n') });
  const saved = readStoredState(c.store.directory);
  assert.equal(saved.accounts.length, 0);
  assert.equal(saved.activities[0].detail, expected.join('\n'));
  assert.equal(readFileSync(ledger, 'utf8').includes(a.id), !published);
  assert.equal(read(a).model, 'local');
});

test('metadata removal drops CLI and shared-settings records but leaves workspace detach history intact', async t => {
  const { c } = controller(t);
  const a = await c.invoke({ type: 'account.add', provider: 'claude', name: 'Removed' }) as Account;
  const root = c.profileRoots.accessBatch([a]);
  c.cliSettings.update([a], 'claude', { model:'exception' }, 0, root, undefined, false, a.id);
  const work = await c.workspace.prepare(a);
  c.workspace.settings.sync([a], a, root, directoryIdentity(work.directory));
  const ledgers = ['cli-settings.json','shared-profile-settings.json','shared-claude-preferences.json'].map(name => join(c.store.directory,name));
  for (const file of ledgers) assert.ok(readFileSync(file,'utf8').includes(a.id));
  await removeAccount(c, a.id);
  for (const file of ledgers) assert.ok(!readFileSync(file,'utf8').includes(a.id));
  assert.equal(read(a).model, 'exception');
  assert.equal(c.workspace.detachProfiles().find(item => item.id === a.id)?.directory, directoryIdentity(a.directory).path);
});

test('prepareShared returns current revision and adoptCurrent skips unused form value validation', async t => {
  const { c } = controller(t);
  const a = await c.invoke({ type: 'account.add', provider: 'claude', name: 'Adopt' }) as Account;
  const root = (item: Account) => c.profileRoots.access(item, [a]);
  writeFileSync(join(a.directory, 'settings.json'), JSON.stringify({ model: 'sonnet' }));

  const first = c.cliSettings.prepareShared([a], a, root, { version: '2.1.292', selectedOnly: true });
  assert.equal(first.firstSharing, true);
  assert.equal(first.revision, 1);
  assert.equal(first.revision, c.cliSettings.effective(a).revision);

  const steady = c.cliSettings.prepareShared([a], a, root, { version: '2.1.292', selectedOnly: true });
  assert.equal(steady.firstSharing, false);
  assert.equal(steady.revision, 1);

  // External edit to a valid native value while draft form holds a TTL unsupported by older CLI version.
  writeFileSync(join(a.directory, 'settings.json'), JSON.stringify({ model: 'opus' }));
  const view = c.cliSettings.inspect([a], root);
  const adopted = c.cliSettings.update(
    [a],
    'claude',
    { promptCacheTtl: '1h' },
    view.revision,
    root,
    '2.1.241',
    false,
    a.id,
    true,
    view.observations,
  );
  assert.equal(adopted.accounts[0].applied, true);
  assert.deepEqual(adopted.accounts[0].overrides, { model: 'opus' });
  assert.equal(adopted.accounts[0].effective.promptCacheTtl, undefined);
});
