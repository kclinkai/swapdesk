import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import type { TestContext } from 'node:test';
import { Controller } from '../electron/controller';
import { StateRecords } from '../electron/record-recovery';
import { damagedCopy } from '../electron/state-file';
import { UsageLedger } from '../electron/usage-ledger';
import type { AnalyticsReport } from '../shared/analytics';
import type { PriceView } from '../shared/pricing';
import { localizeMessage } from '../shared/localization';
import { workStartBlock } from '../shared/work-availability';
import type { Account, ManagedSession, Provider } from '../shared/types';
import { temporary } from './helpers';

const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {}, copyText: async () => {}, readText: async () => '' };
async function fixture(t: TestContext) {
  let c: Controller;
  const home: string = realpathSync(temporary(t, () => c.shutdown())), data = join(home, '.swapdesk'), roots = join(data, 'profile-roots.json');
  const open = async () => {
    c = new Controller(home, data, host, () => {});
    Object.assign(c.store.state.settings, { claudePath: resolve('tests/fixtures/fake-cli.mjs'), codexPath: resolve('tests/fixtures/fake-cli.mjs') });
    await c.invoke({ type: 'cli.refresh' });
    // It reads the accounts that failed again in the background, and a check of one of them has to wait for that.
    do await delay(25); while (c.snapshot().refreshingAccountIds.length);
    return c;
  };
  await open();
  const signIn = (item: Account) => writeFileSync(join(item.directory, '.fixture-auth.json'), '{}');
  return {
    home, data, roots, signIn, controller: () => c,
    restart: async () => { await c.shutdown(); return open(); },
    async add(provider: Provider, name?: string, signedIn = true) {
      if (!name) mkdirSync(join(home, `.${provider}`), { recursive: true });
      const item = await c.invoke({ type: 'account.add', provider, name: name ?? 'Default', ...(name ? {} : { existing: true }) }) as Account;
      if (signedIn) { signIn(item); await c.invoke({ type: 'account.refresh', id: item.id }); }
      return c.account(item.id);
    },
    async work(id: string) {
      const session = await c.invoke({ type: 'session.start', id, cwd: home, name: 'Work' }) as ManagedSession;
      for (const end = Date.now() + 15_000; !c.sessions.buffers.get(session.id)?.includes('TEST TERMINAL'); await delay(25)) assert.ok(Date.now() < end, 'work did not start');
      return () => c.invoke({ type: 'session.stop', id: session.id });
    },
    rebuild: () => c.invoke({ type: 'record.rebuild', record: 'profile-roots.json' }) as Promise<{ unconfirmed: string[] }>,
    blocks: () => { const { accounts, cli } = c.snapshot(); return Object.fromEntries(accounts.map(item => [item.name, workStartBlock(item, cli)?.kind])); },
  };
}
const otherLogin = (item: Account) => writeFileSync(join(item.directory, '.fixture-identity-response.json'), JSON.stringify({ code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'someone-else@example.test' }) }));

test('a damaged account folder record stops every separate account until it is started over from checked logins', async t => {
  const f = await fixture(t), a = await f.add('claude', 'A'), b = await f.add('codex', 'B'), native = await f.add('claude');
  assert.deepEqual(f.blocks(), { A: undefined, B: undefined, Default: undefined }); assert.equal(f.controller().snapshot().recordProblems, undefined);
  const damaged = readFileSync(f.roots, 'utf8').slice(0, -20); writeFileSync(f.roots, damaged);
  const c = await f.restart(), before = readdirSync(f.data);
  assert.deepEqual(c.snapshot().recordProblems, [{ record: 'profile-roots.json', problem: 'damaged' }]);
  assert.deepEqual(f.blocks(), { A: 'record', B: 'record', Default: undefined });
  await assert.rejects(f.work(a.id), /등록 기록이 손상/);
  assert.equal(readFileSync(f.roots, 'utf8'), damaged); assert.deepEqual(readdirSync(f.data).filter(name => !before.includes(name) && /damaged/.test(name)), []);
  // A try that stopped after keeping the original goes on from there.
  const kept = damagedCopy(f.roots, Buffer.from(damaged)); linkSync(f.roots, kept);
  assert.deepEqual(await f.rebuild(), { unconfirmed: [] });
  assert.equal(readFileSync(kept, 'utf8'), damaged); assert.deepEqual(readdirSync(f.data).filter(name => /damaged/.test(name)).length, 1);
  assert.deepEqual(f.blocks(), { A: undefined, B: undefined, Default: undefined }); assert.equal(c.snapshot().recordProblems, undefined);
  const saved = readFileSync(f.roots, 'utf8'); assert.deepEqual(Object.keys(JSON.parse(saved).roots).sort(), [a.id, b.id].sort());
  assert.deepEqual(await f.rebuild(), { unconfirmed: [] }); assert.equal(readFileSync(f.roots, 'utf8'), saved);
  for (const { id } of [a, b, native]) await (await f.work(id))();
});

test('starting the folder record over never accepts a folder with another login', async t => {
  const f = await fixture(t), a = await f.add('claude', 'A'), b = await f.add('claude', 'B'), gone = await f.add('claude', 'Gone');
  // Someone else's folder took the place of B while the record could not tell.
  renameSync(b.directory, b.directory + '-original'); mkdirSync(b.directory); otherLogin(b);
  renameSync(gone.directory, gone.directory + '-moved');
  writeFileSync(f.roots, '{ broken');
  let c = await f.restart();
  assert.deepEqual((await f.rebuild()).unconfirmed.sort(), ['B', 'Gone']);
  const expected = { A: undefined, B: 'folder', Gone: 'folder' };
  assert.deepEqual(f.blocks(), expected);
  const [entry] = c.store.state.activities.filter(item => /등록 기록을 다시 만들었습니다/.test(item.title)); assert.match(entry.detail!, /B: .*일치하지 않습니다/);
  // Neither a check nor a restart registers what is there now.
  c = await f.restart();
  for (const { id } of [b, gone]) { await c.invoke({ type: 'account.refresh', id }); await assert.rejects(f.work(id), /확인하지 못했습니다|찾을 수 없습니다/); }
  assert.deepEqual(f.blocks(), expected);
  await assert.rejects(c.invoke({ type: 'account.reconnect.preview', id: b.id }), /일치하지 않습니다/);
  rmSync(b.directory, { recursive: true }); renameSync(b.directory + '-original', b.directory); renameSync(gone.directory + '-moved', gone.directory);
  const { revision } = await c.invoke({ type: 'account.reconnect.preview', id: b.id }) as { revision: string };
  await c.invoke({ type: 'account.reconnect.apply', id: b.id, revision, acceptBackup: true });
  assert.deepEqual(f.blocks(), { A: undefined, B: undefined, Gone: undefined });
  for (const { id } of [a, b, gone]) await (await f.work(id))();
});

test('an account without a saved login is only connected while its folder holds none', async t => {
  const f = await fixture(t); await f.add('claude', 'Empty', false); const used = await f.add('claude', 'Used', false);
  f.signIn(used); writeFileSync(f.roots, '');
  await f.restart();
  assert.deepEqual(await f.rebuild(), { unconfirmed: ['Used'] });
  assert.deepEqual(f.blocks(), { Empty: 'login', Used: 'folder' });
});

test('running work keeps the damaged folder record until the work ends', async t => {
  const f = await fixture(t), a = await f.add('claude', 'A'), stop = await f.work(a.id);
  writeFileSync(f.roots, '{ broken');
  await assert.rejects(f.rebuild(), /진행 중입니다. 끝난 뒤/);
  assert.equal(readFileSync(f.roots, 'utf8'), '{ broken'); assert.equal(readdirSync(f.data).some(name => /damaged/.test(name)), false);
  await stop(); assert.deepEqual(await f.rebuild(), { unconfirmed: [] });
});

for (const end of ['stopped by the user', 'left with exit code 0'] as const)
  test(`work ${end} while the folder record is damaged counts as ended and says what was not checked`, async t => {
    const f = await fixture(t), a = await f.add('claude', 'A'), stop = await f.work(a.id), c = f.controller(), { id } = c.snapshot().sessions[0];
    writeFileSync(f.roots, '{ broken');
    if (end === 'stopped by the user') await stop();
    else {
      c.sessions.input(id, '\x03', c.snapshot().terminalGenerations![id]);
      for (const limit = Date.now() + 15_000; !c.snapshot().sessions[0].error; await delay(25)) assert.ok(Date.now() < limit, 'work did not end');
    }
    const { state, error } = c.snapshot().sessions[0];
    assert.equal(state, 'stopped');
    assert.match(error!, /^작업은 종료됐지만 마지막 대화를 확인하지 못했습니다\. .*등록 기록이 손상/);
    for (const language of ['en', 'zh-CN'] as const) assert.doesNotMatch(localizeMessage(error, language).replace(f.roots, ''), /[가-힣]/);
  });

test('a newer or unreadable folder record is not called damaged and cannot be started over', async t => {
  const f = await fixture(t), a = await f.add('claude', 'A'), healthy = readFileSync(f.roots, 'utf8'), value = JSON.parse(healthy);
  const changes: [string, 'newer' | 'unreadable', () => void][] = [
    ['version', 'newer', () => writeFileSync(f.roots, JSON.stringify({ ...value, version: 2 }))],
    ['field', 'newer', () => writeFileSync(f.roots, JSON.stringify({ ...value, roots: { [a.id]: { ...value.roots[a.id], added: true } } }))],
    ['permission', 'unreadable', () => { writeFileSync(f.roots, healthy); chmodSync(f.roots, 0); }],
  ];
  for (const [name, problem, change] of changes) {
    change();
    assert.deepEqual(f.controller().snapshot().recordProblems, [{ record: 'profile-roots.json', problem }], name); assert.deepEqual(f.blocks(), { A: 'record' }, name);
    await assert.rejects(f.rebuild(), /다시 만들지 않았습니다/, name);
    assert.equal(readdirSync(f.data).some(entry => /damaged/.test(entry)), false, name);
  }
  chmodSync(f.roots, 0o600); assert.equal(f.controller().snapshot().recordProblems, undefined); assert.equal(readFileSync(f.roots, 'utf8'), healthy);
});

test('only contents that no version could have written count as damage', t => {
  const directory = temporary(t), records = new StateRecords(directory), id = randomUUID();
  const ledger = { version: 1, defaults: {}, applied: {} };
  const healthy = {
    'profile-roots.json': { version: 1, roots: {} },
    'cli-settings.json': { version: 1, revision: 0, defaults: { claude: { language: 'Korean' }, codex: {} }, overrides: {}, applied: {} },
    'shared-profile-settings.json': ledger, 'shared-claude-preferences.json': ledger,
    'terminal.json': { version: 1, home: '/Users/a', stateFile: join(directory, 'state.json'), runtime: '/r', entry: '/e', providers: {}, profiles: [], launchers: {} },
  };
  for (const [name, value] of Object.entries(healthy)) {
    const file = join(directory, name), problem = (contents: string | Buffer) => { writeFileSync(file, contents, { mode: 0o600 }); return records.problems(); };
    const found = (kind: string) => [{ record: name, problem: kind }], text = JSON.stringify(value);
    assert.deepEqual(problem(text), [], name);
    for (const contents of ['', text.slice(0, -1), '[]', JSON.stringify({ ...value, version: 'x' }), Buffer.from([0xff, 0xfe, 0x7b])]) assert.deepEqual(problem(contents), found('damaged'), `${name} ${contents}`);
    for (const next of [{ ...value, version: 2 }, { ...value, added: true }]) assert.deepEqual(problem(JSON.stringify(next)), found('newer'), name);
    problem(text); chmodSync(file, 0); assert.deepEqual(records.problems(), found('unreadable'), name); chmodSync(file, 0o600);
    assert.deepEqual(records.problems(), []);
    renameSync(file, file + '-target'); symlinkSync(file + '-target', file); assert.deepEqual(records.problems(), found('unreadable'), name);
    // Without the file, the next use writes a new one.
    rmSync(file); assert.deepEqual(records.problems(), [], name);
  }
  // A newer version can support a setting for the other service too.
  writeFileSync(join(directory, 'cli-settings.json'), JSON.stringify({ ...healthy['cli-settings.json'], defaults: { claude: {}, codex: { language: 'Korean' } } }), { mode: 0o600 });
  assert.deepEqual(records.problems(), [{ record: 'cli-settings.json', problem: 'newer' }]);
  const account = { id, owned: true, identity: 'a', email: null } as Account;
  assert.equal(records.blocks([account]).get(id)?.kind, 'record');
});

test('a damaged usage ledger is kept, and a new one counts the conversations that remain and the work that is running', async t => {
  const f = await fixture(t), a = await f.add('claude', 'A'), c = f.controller(), file = join(f.data, 'usage.sqlite');
  const stop = await f.work(a.id), folder = join(a.directory, 'projects', 'p'), at = Date.now() - 60_000; mkdirSync(folder, { recursive: true });
  const conversation = (name: string) => {
    const id = randomUUID(), path = join(folder, `${id}.jsonl`);
    writeFileSync(path, JSON.stringify({ type: 'assistant', sessionId: id, timestamp: new Date(at).toISOString(), cwd: '/project', message: { model: 'claude-haiku-5-5', id: name, usage: { input_tokens: 10, output_tokens: 1 } } }) + '\n');
    return path;
  };
  const deleted = conversation('deleted'); conversation('kept');
  const report = (type: 'analytics.get' | 'analytics.collect' = 'analytics.collect') => c.invoke({ type, query: { from: at - 1000, to: Date.now() + 60_000 } }) as Promise<AnalyticsReport>;
  const prices = () => c.invoke({ type: 'analytics.prices.get' }) as Promise<PriceView>;
  await c.invoke({ type: 'analytics.prices.update', overrides: [{ provider: 'claude', model: 'claude-haiku-5-5', input: 1, output: 1, cacheRead: 1, cacheWrite5m: 1, cacheWrite1h: 1 }], expected: (await prices()).revision });
  await c.invoke({ type: 'account.refresh', id: a.id });
  assert.equal((await report()).total.events, 2);
  rmSync(deleted); assert.equal((await report()).total.events, 2);
  const runs = () => { const ledger = new UsageLedger(f.data); try { return ledger.db.prepare('SELECT data FROM executions').all().map(row => JSON.parse(String(row.data))); } finally { ledger.close(); } };
  const [run] = runs(); assert.equal(run.accountId, a.id);

  // An open connection can go on with the pages it has read, and a log that is not merged yet replaces the damaged ones.
  (c.sessions as unknown as { workHistory: { close: () => void } }).workHistory.close();
  const merging = new UsageLedger(f.data); merging.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); merging.close();
  const damaged = 'not a database '.repeat(400), { ino } = lstatSync(file); writeFileSync(file, damaged);
  await assert.rejects(report(), /사용량 기록 파일이 손상되었습니다/);
  assert.deepEqual(c.snapshot().recordProblems, [{ record: 'usage.sqlite', problem: 'damaged' }]);
  // Usage never keeps work from starting.
  assert.deepEqual(f.blocks(), { A: undefined }); await (await f.work(a.id))(); assert.equal(readFileSync(file, 'utf8'), damaged);
  assert.match(c.store.state.activities.find(item => /실행 이력을 저장하지 못했습니다/.test(item.title))!.detail!, /사용량 기록 파일이 손상되었습니다/);
  const kept = () => readdirSync(f.data).filter(name => /^usage-damaged/.test(name) && !/-(wal|shm)$/.test(name)); assert.deepEqual(kept(), []);
  const rebuild = () => c.invoke({ type: 'record.rebuild', record: 'usage.sqlite' });
  assert.deepEqual(await rebuild(), { unconfirmed: [] });
  assert.deepEqual(kept(), [`usage-damaged-${ino}.sqlite`]); assert.equal(readFileSync(join(f.data, kept()[0]), 'utf8'), damaged);
  assert.equal(c.snapshot().recordProblems, undefined);
  // This file no longer names the CLIs in external terminals, so the user has to restart them.
  const { detail } = c.store.state.activities.find(item => /사용량 기록을 다시 만들었습니다/.test(item.title))!; assert.match(detail!, /외부 터미널에서 .* 다시 시작해야 .*\(.*not a database\)$/);
  for (const language of ['en', 'zh-CN'] as const) assert.doesNotMatch(localizeMessage(detail!, language), /[가-힣]/);

  // What the notice names as lost is gone, and the rest is back.
  const next = await report(); assert.equal(next.total.events, 1); assert.equal(next.error, undefined);
  assert.deepEqual((await prices()).overrides, []);
  const again = runs(); assert.equal(again.length, 1);
  assert.deepEqual([again[0].accountId, again[0].startedAt, again[0].endedAt], [a.id, run.startedAt, null]);
  await stop(); assert.equal(runs()[0].state, 'stopped');
  const current = lstatSync(file).ino; assert.deepEqual(await rebuild(), { unconfirmed: [] });
  assert.equal(lstatSync(file).ino, current); assert.equal(kept().length, 1);
});

test('a damaged Codex Goal record stops only earlier Codex work, and is kept while a new one starts', async t => {
  const f = await fixture(t), codex = await f.add('codex', 'A'), claude = await f.add('claude', 'B'), file = join(f.data, 'codex-goals.sqlite');
  const start = async (id: string) => {
    const session = await f.controller().invoke({ type: 'session.start', id, cwd: f.home, name: 'Work' }) as ManagedSession;
    for (const end = Date.now() + 15_000; !f.controller().sessions.buffers.get(session.id)?.includes('TEST TERMINAL'); await delay(25)) assert.ok(Date.now() < end, 'work did not start');
    return session.id;
  };
  const stop = (id: string) => f.controller().invoke({ type: 'session.stop', id }), again = (id: string) => f.controller().invoke({ type: 'session.restart', id });
  const id = await start(codex.id);
  await f.controller().invoke({ type: 'session.input', id, generation: f.controller().snapshot().terminalGenerations![id], data: 'first turn\r' });
  for (const end = Date.now() + 15_000; !f.controller().snapshot().sessions.find(item => item.id === id)?.nativeId; await delay(25)) { assert.ok(Date.now() < end, 'no conversation'); await f.controller().sessions.poll(); }
  await stop(id);
  // Damage inside the file leaves a valid header.
  const db = new DatabaseSync(file); db.exec('CREATE TABLE goals (thread_id TEXT PRIMARY KEY, state TEXT NOT NULL)');
  const insert = db.prepare('INSERT INTO goals VALUES (?,?)'); for (let i = 0; i < 400; i++) insert.run(randomUUID(), 'x'.repeat(200)); db.close();
  assert.equal(f.controller().snapshot().recordProblems, undefined);
  const intact = readFileSync(file), broken = Buffer.from(intact); broken.fill(0xff, 4096, broken.length - 4096);
  for (const damaged of [broken, Buffer.from('not a database '.repeat(400))]) {
    writeFileSync(file, damaged); const { ino } = lstatSync(file);
    await assert.rejects(again(id), /^Error: Codex Goal 기록 파일이 손상되었습니다\. SwapDesk 창 위쪽 안내에서 원본을 보관하고 다시 만드세요\.$/);
    const c = f.controller(); assert.deepEqual(c.snapshot().recordProblems, [{ record: 'codex-goals.sqlite', problem: 'damaged' }]);
    assert.deepEqual(f.blocks(), { A: undefined, B: undefined }); for (const account of [codex, claude]) await stop(await start(account.id));
    assert.deepEqual(readFileSync(file), damaged);
    // SQLite would replay a leftover journal into the next record.
    writeFileSync(`${file}-journal`, 'left over');
    const rebuild = () => c.invoke({ type: 'record.rebuild', record: 'codex-goals.sqlite' }), kept = join(f.data, `codex-goals-damaged-${ino}.sqlite`);
    assert.deepEqual(await rebuild(), { unconfirmed: [] });
    assert.deepEqual(readFileSync(kept), damaged); assert.equal(readFileSync(`${kept}-journal`, 'utf8'), 'left over');
    assert.equal(c.snapshot().recordProblems, undefined);
    assert.ok(c.store.state.activities.some(item => /Goal 기록을 다시 만들었습니다/.test(item.title) && item.detail!.includes(`codex-goals-damaged-${ino}.sqlite`)));
    await again(id); await stop(id); assert.deepEqual(await rebuild(), { unconfirmed: [] });
  }
});

test('a damaged terminal integration record is kept, and a new one takes over what the app wrote', async t => {
  const f = await fixture(t), rc = join(f.home, '.zshrc'), file = join(f.data, 'terminal.json'), launcher = join(f.data, 'bin/claude'), original = '# mine\n';
  const account = await f.add('claude', 'A'); writeFileSync(rc, original);
  await f.controller().invoke({ type: 'terminal.select', id: account.id }); await f.controller().invoke({ type: 'terminal.install', shell: 'zsh' });
  const block = readFileSync(rc, 'utf8'), executable = readFileSync(launcher, 'utf8'), healthy = readFileSync(file, 'utf8');
  const route = () => f.controller().snapshot().terminalIntegration.routingByProvider!.claude, status = () => f.controller().terminalIntegration.refreshStatus();
  const rebuild = () => f.controller().invoke({ type: 'record.rebuild', record: 'terminal.json' });
  assert.equal(route(), 'managed');
  // A record from another folder names files that are not in this one.
  for (const damaged of ['damaged '.repeat(400), healthy.replace(join(f.data, 'state.json'), '/Users/other/.swapdesk/state.json')]) {
    writeFileSync(file, damaged); const c = await f.restart(), kept = damagedCopy(file, Buffer.from(damaged));
    assert.deepEqual(c.snapshot().recordProblems, [{ record: 'terminal.json', problem: 'damaged' }]); assert.deepEqual(f.blocks(), { A: undefined });
    assert.equal(route(), 'native'); assert.ok((await status()).error!.includes(file));
    for (const command of [{ type: 'terminal.install', shell: 'zsh' }, { type: 'terminal.recovery.inspect' }] as const) await assert.rejects(c.invoke(command), /터미널 연동 기록이 손상되었습니다/);
    // The user's own edit stays, and the message says where it is. Nothing else changes until it is gone.
    writeFileSync(rc, block.replace('hash -r', 'hash -r # mine')); await assert.rejects(rebuild(), new RegExp(`${rc} 2번째 줄`)); writeFileSync(rc, block);
    writeFileSync(launcher, executable + '# mine\n'); await assert.rejects(rebuild(), new RegExp(`${launcher} 파일이 SwapDesk가 만든 실행 파일과 달라`)); writeFileSync(launcher, executable);
    assert.equal(readFileSync(file, 'utf8'), damaged); assert.equal(readdirSync(f.data).includes(kept.split('/').at(-1)!), false);
    assert.deepEqual(await rebuild(), { unconfirmed: [] });
    assert.equal(readFileSync(kept, 'utf8'), damaged); assert.equal(c.snapshot().recordProblems, undefined);
    assert.ok(c.store.state.activities.some(item => /터미널 연동 기록을 다시 만들었습니다/.test(item.title) && item.detail!.includes(kept.split('/').at(-1)!)));
    assert.equal((await status()).installed, true); assert.equal(route(), 'managed');
    assert.equal(readFileSync(rc, 'utf8'), block); assert.equal(readFileSync(launcher, 'utf8'), executable); assert.deepEqual(await rebuild(), { unconfirmed: [] });
  }
  await f.controller().invoke({ type: 'terminal.uninstall' }); assert.equal(readFileSync(rc, 'utf8'), original); assert.throws(() => lstatSync(launcher));
});

test('a rebuilt terminal integration record keeps the choice of the original CLI', async t => {
  const f = await fixture(t), account = await f.add('claude', 'A');
  await f.controller().invoke({ type: 'terminal.select', id: account.id }); await f.controller().invoke({ type: 'terminal.install', shell: 'zsh' }); await f.controller().invoke({ type: 'terminal.native' });
  writeFileSync(join(f.data, 'terminal.json'), ''); const c = await f.restart(); await c.invoke({ type: 'record.rebuild', record: 'terminal.json' });
  assert.equal((await c.terminalIntegration.refreshStatus()).installed, true); assert.equal(c.snapshot().terminalIntegration.routingByProvider!.claude, 'native');
});
