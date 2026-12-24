import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Controller } from '../electron/controller';
import { stateRecovery, unopenedStateAdvice, type RecoveryContext } from '../electron/state-recovery';
import { stateCopyNames } from '../electron/state-file';
import { StateReadError } from '../electron/state-schema';
import { Store } from '../electron/store';
import { localizeMessage } from '../shared/localization';
import { canStartCodexRedemption } from '../shared/reset-credits';
import type { Account, AppState, ManagedSession, ProfileFolders, Provider, RemovedLogin, Usage } from '../shared/types';
import { account, readStoredState, temporary } from './helpers';

const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {}, copyText: async () => {}, readText: async () => '' };
const [copy, earlier] = stateCopyNames;
const work = (a: Account, name: string, changes: Partial<ManagedSession> = {}): ManagedSession => ({ id: randomUUID(), kind: 'work', accountId: a.id, provider: a.provider, name, cwd: '/project', nativeId: null, transcript: null, state: 'stopped', startedAt: 1, ...changes });
const reported = (resetCount: number): Usage => ({ windows: [{ key: 'primary', label: '', usedPercent: 20, resetsAt: Date.now() + 3_600_000 }], updatedAt: Date.now(), source: 'codex', resetCount, credits: [], resetCreditDetailsProvided: false, codexAccess: { accountId: 'workspace', ordinaryUsageAllowed: true, spendControlReached: false, rateLimitReachedType: null } });

function unreadable(directory: string) {
  try { new Store(directory); } catch (error) { assert.ok(error instanceof StateReadError, String(error)); return error; }
  return assert.fail('the state was opened');
}
function recovery(home: string, directory: string, changes: Partial<RecoveryContext> = {}) {
  return stateRecovery(unreadable(directory), { home, directory, language: 'ko', folders: () => [], ...changes });
}
const files = (directory: string) => Object.fromEntries(readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isFile()).map(({ name }) => [name, readFileSync(join(directory, name), 'utf8')]));
/** A folder with saved accounts and a copy of that state. */
function saved(t: TestContext, change: (state: AppState, home: string) => Partial<AppState>) {
  const open: Controller[] = [];
  const home = realpathSync(temporary(t, async () => { for (const c of open) await c.shutdown(); })), directory = join(home, '.swapdesk'), store = new Store(directory, {}, 'ko');
  store.commit(change(store.state, home)); store.keepCopy();
  return { home, directory, store, file: store.file, start: () => { const c = new Controller(home, directory, host, () => {}); open.push(c); return c; } };
}

test('a state that cannot be read tells damage from a newer format and from a file that did not open', t => {
  const { directory, file } = saved(t, (_state, home) => ({ accounts: [account(home)] })), healthy = readFileSync(file, 'utf8');
  for (const [contents, kind, message] of [
    [healthy.slice(0, healthy.length / 2), 'damaged', /형식이 깨졌/], ['', 'damaged', /비어 있/], ['\0'.repeat(200), 'damaged', /형식이 깨졌/],
    [healthy.replace('"owned":true', '"owned":"yes"'), 'damaged', /accounts\.0\.owned/],
    [healthy.replace('"version":2', '"version":3'), 'newer', /version/], [healthy.replace('"owned":true', '"owned":true,"added":1'), 'newer', /accounts\.0\.added/],
    // A missing known field together with an unknown one is a broken name, not a field that a newer version added.
    [healthy.replace('"owned":', '"owneb":'), 'damaged', /accounts\.0/],
  ] as const) {
    writeFileSync(file, contents, { mode: 0o600 });
    const before = files(directory), error = unreadable(directory);
    assert.equal(error.kind, kind, message.source); assert.match(error.message, message);
    assert.deepEqual(files(directory), before);
  }
  writeFileSync(file, healthy);
  chmodSync(file, 0); assert.equal(unreadable(directory).kind, 'unavailable'); assert.match(unreadable(directory).message, /권한/); chmodSync(file, 0o600);
  renameSync(file, `${file}.moved`); symlinkSync(`${file}.moved`, file); assert.equal(unreadable(directory).kind, 'unavailable');
  rmSync(file); execFileSync('/usr/bin/mkfifo', [file]); assert.equal(unreadable(directory).kind, 'unavailable');
  rmSync(file); assert.equal(unreadable(directory).kind, 'missing');
});

test('only a damaged or missing state offers the kept copy', t => {
  const { home, directory, file } = saved(t, (_state, root) => ({ accounts: [account(root)] })), healthy = readFileSync(file, 'utf8');
  writeFileSync(file, healthy.replace('"version":2', '"version":3')); assert.equal(recovery(home, directory), undefined);
  writeFileSync(file, healthy); chmodSync(file, 0); assert.equal(recovery(home, directory), undefined); chmodSync(file, 0o600);
  for (const kind of ['newer', 'unavailable'] as const) for (const language of ['ko', 'en', 'zh-CN'] as const)
    assert.equal(/[가-힣]/.test(unopenedStateAdvice(kind, language)), language === 'ko');
  writeFileSync(file, ''); assert.ok(recovery(home, directory));
  rmSync(file); assert.ok(recovery(home, directory));
});

test('nothing changes before the choice, and the choice keeps the damaged file under another name', t => {
  const { home, directory, store, file } = saved(t, (_state, root) => { const a = account(root); return { accounts: [a], sessions: [work(a, 'kept')] }; });
  store.commit({ sessions: [...store.state.sessions, work(store.state.accounts[0], 'later')] });
  const damaged = readFileSync(file, 'utf8').slice(0, -30); writeFileSync(file, damaged);
  // The damaged state had the original account selected. The kept one can have another.
  const note = 'terminal-original-account-claude'; writeFileSync(join(directory, note), '');
  const before = files(directory), found = recovery(home, directory)!;
  assert.deepEqual(files(directory), before);
  assert.match(found.detail, /계정 1개, 작업 1개/); assert.doesNotMatch(found.detail, new RegExp(home));
  found.apply();
  assert.equal(existsSync(join(directory, note)), false);
  const after = files(directory), [name, ...rest] = Object.keys(after).filter(name => name.startsWith('state-damaged-'));
  assert.deepEqual([after[name], rest], [damaged, []]); assert.deepEqual([after[copy], after[earlier]], [before[copy], before[earlier]]);
  const opened = new Store(directory).state;
  assert.deepEqual(opened.sessions.map(row => row.name), ['kept']);
  assert.equal(opened.activities[0].title, '저장 파일을 읽지 못해 보관한 상태로 열었습니다.'); assert.ok(opened.activities[0].detail!.includes(`~/.swapdesk/${name}`)); assert.match(opened.activities[0].detail!, /‘이전 대화 열기’에서 찾아/); assert.doesNotMatch(opened.activities[0].detail!, /\/resume/);
});

test('a stop between keeping the damaged file and writing the state leads to the same result', t => {
  const { home, directory, file } = saved(t, () => ({})); writeFileSync(file, '{');
  const probe = recovery(home, directory)!; probe.apply();
  const name = readdirSync(directory).find(entry => entry.startsWith('state-damaged-'))!;
  // The damaged file is back in place and already has its other name.
  rmSync(file); linkSync(join(directory, name), file);
  recovery(home, directory)!.apply();
  assert.deepEqual(readdirSync(directory).filter(entry => entry.startsWith('state-damaged-')), [name]);
  assert.equal(readFileSync(join(directory, name), 'utf8'), '{'); assert.ok(new Store(directory));
});

test('a file that changes while the choice is open is not replaced', t => {
  const { home, directory, file } = saved(t, () => ({})), healthy = readFileSync(file, 'utf8'); writeFileSync(file, '{');
  const found = recovery(home, directory)!; writeFileSync(file, healthy, { mode: 0o600 });
  assert.throws(() => found.apply(), /바뀌었습니다/);
  assert.equal(readFileSync(file, 'utf8'), healthy); assert.equal(readdirSync(directory).some(name => name.startsWith('state-damaged-')), false);
});

test('a damaged newest copy leaves the one before it to open', t => {
  const { home, directory, store, file } = saved(t, (_state, root) => ({ accounts: [account(root, { name: 'First' })] }));
  store.commit({ accounts: [] }); store.keepCopy(); writeFileSync(join(directory, copy), 'broken'); rmSync(file);
  const found = recovery(home, directory)!;
  assert.match(found.detail, /더 최근에 보관한 상태는 읽지 못했습니다/); found.apply();
  assert.deepEqual(readStoredState(directory).accounts.map(row => row.name), ['First']); assert.equal(readFileSync(join(directory, copy), 'utf8'), 'broken');
});

test('every automatic start stops and needs a check of the last send before it is on again', async t => {
  const { home, directory, store, file, start } = saved(t, (_state, root) => {
    const on = account(root, { name: 'On' }), due = account(root, { name: 'Due' }), off = account(root, { name: 'Off' }), sent = account(root, { name: 'Sent' });
    due.schedule = { ...due.schedule, state: 'scheduled', nextRunAt: 1 };
    for (const row of [off, sent]) row.schedule = { ...row.schedule, enabled: false, state: 'off', nextRunAt: null };
    return { accounts: [on, due, off, sent] };
  });
  // A single start was on its way when the file was damaged. The copy does not know about it.
  const sent = store.state.accounts[3]; store.commitAccount(sent, { ...sent, schedule: { ...sent.schedule, state: 'running' } });
  writeFileSync(file, readFileSync(file, 'utf8').slice(0, -40));
  const found = recovery(home, directory)!; assert.match(found.detail, /자동 개시: Sent/); found.apply();
  const c = start(); let sends = 0; c.providers.kickoff = async () => { sends++; };
  await c.scheduler.tick(); assert.equal(sends, 0);
  assert.deepEqual(c.store.state.accounts.map(({ name, schedule }) => [name, schedule.enabled, schedule.state, schedule.nextRunAt]),
    [['On', false, 'uncertain', null], ['Due', false, 'uncertain', null], ['Off', false, 'off', null], ['Sent', false, 'uncertain', null]]);
  const [on] = c.store.state.accounts, { enabled, model, state, nextRunAt, lastRunAt, lastWindow } = on.schedule;
  await assert.rejects(c.invoke({ type: 'schedule.update', id: on.id, enabled: true, expected: { enabled, model, state, nextRunAt, lastRunAt, lastWindow } }), /이전 전송 결과/);
  await assert.rejects(c.invoke({ type: 'schedule.run', id: on.id }), /이전 전송 결과/); assert.equal(sends, 0);
  assert.ok(c.store.state.notifications!.some(item => item.accountId === on.id && item.kind === 'schedule'));
});

/** One Codex account that could use one of two credits when the copy was made. */
function redeemable(t: TestContext) {
  const base = saved(t, (_state, root) => ({ accounts: [account(root, { provider: 'codex', name: 'Work', identity: 'login', email: 'me@example.test', usage: reported(2) })] }));
  const keys: string[] = []; let remaining = 2;
  const open = () => {
    const c = base.start();
    Object.assign(c, { ensureCli: async () => 'codex' });
    c.providers.readAccount = async () => ({ identity: { connected: true, subscription: true, email: 'me@example.test', identity: 'login', plan: 'pro' }, usage: reported(remaining) }) as never;
    // The server uses one credit for each new key.
    c.providers.consume = async (_account, key, _credit, beforeSend) => {
      beforeSend!(); const known = keys.includes(key); keys.push(key); if (!known) remaining--;
      if (keys.length === 1) throw new Error('lost reply');
      return { outcome: known ? 'alreadyRedeemed' : 'reset' };
    };
    return c;
  };
  // The copy stays the one from before the request.
  const quit = async (c: Controller) => { const older = readFileSync(join(base.directory, copy)); await c.shutdown(); writeFileSync(join(base.directory, copy), older); };
  return { ...base, open, quit, keys, remaining: () => remaining };
}

test('a reset request found in a damaged file goes on with its own key', async t => {
  const { home, directory, file, open, quit, keys, remaining } = redeemable(t);
  let c = open(); const id = c.store.state.accounts[0].id;
  await assert.rejects(c.invoke({ type: 'reset.use', id }), /lost reply/);
  await quit(c); assert.equal(readStoredState(directory).accounts[0].pendingRedemption!.idempotencyKey, keys[0]);
  // The file ends right after the accounts, so it is not JSON any more.
  const bytes = readFileSync(file, 'utf8'); writeFileSync(file, bytes.slice(0, bytes.indexOf('"active"')));
  const found = recovery(home, directory)!; assert.match(found.detail, /리셋권 사용: Work/); assert.doesNotMatch(found.detail, /읽지 못한 리셋권/); found.apply();
  assert.equal(readStoredState(directory).accounts[0].pendingRedemption!.idempotencyKey, keys[0]);
  c = open();
  await assert.rejects(c.invoke({ type: 'reset.use', id }), /이전에 요청/);
  await c.invoke({ type: 'account.refresh', id });
  await c.invoke({ type: 'reset.use', id, expectedKey: keys[0] });
  assert.deepEqual([new Set(keys).size, remaining()], [1, 1]);
  assert.equal(c.store.state.accounts[0].pendingRedemption, undefined);
});

test('without a readable request a reset waits for the balance on the server', async t => {
  const { home, directory, file, open, quit } = redeemable(t);
  let c = open(); const id = c.store.state.accounts[0].id;
  assert.equal(canStartCodexRedemption(c.store.state.accounts[0]), true);
  await assert.rejects(c.invoke({ type: 'reset.use', id }), /lost reply/);
  await quit(c); writeFileSync(file, ''); recovery(home, directory)!.apply(); c = open();
  const [row] = c.store.state.accounts;
  // The copy still said two. One of them may be gone.
  assert.deepEqual([canStartCodexRedemption(row), row.usage.resetCount], [false, null]); assert.match(row.usage.error!, /남은 수량/);
  await c.invoke({ type: 'account.refresh', id });
  assert.deepEqual([canStartCodexRedemption(row), row.usage.resetCount, row.usage.error], [true, 1, undefined]);
});

test('requests for an account outside the copy and unfinished switches are reported', t => {
  const { home, directory, store, file } = saved(t, (_state, root) => { const a = account(root); return { accounts: [a, account(root)], sessions: [work(a, 'moving')] }; });
  const [a, b] = store.state.accounts, later = account(home, { provider: 'codex', pendingRedemption: { idempotencyKey: 'later-key' } });
  const now = Date.now(), source = { accountId: a.id, nativeId: null, transcript: null };
  store.commit({ accounts: [...store.state.accounts, later], switchOperations: [{ id: randomUUID(), previewId: randomUUID(), targetId: b.id, provider: 'claude', revision: 1, createdAt: now, updatedAt: now, status: 'running', entries: [{ sessionId: store.state.sessions[0].id, name: 'moving', source, phase: 'prepared' }] }] });
  writeFileSync(file, readFileSync(file, 'utf8').replace('"owned":true', '"owned":1'));
  const found = recovery(home, directory)!;
  assert.match(found.detail, /보관한 상태에 없는 계정의 리셋권 사용 요청이 1건/); assert.match(found.detail, /작업 전환 1건/);
  found.apply(); assert.match(new Store(directory).state.activities[0].detail!, /작업 전환 1건/);
});

test('a request without a whole account record is reported and given to no account', t => {
  const { home, directory, store, file } = saved(t, (_state, root) => ({ accounts: [account(root, { provider: 'codex', name: 'First' }), account(root, { provider: 'codex', name: 'Second' })] }));
  const second = store.state.accounts[1]; store.commitAccount(second, { ...second, pendingRedemption: { idempotencyKey: 'second-key' } });
  const bytes = readFileSync(file, 'utf8');
  // Cut inside the key, or with the start of the second account overwritten.
  for (const damaged of [bytes.slice(0, bytes.indexOf('second-key') + 4), bytes.replace(`{"id":"${second.id}"`, '\0'.repeat(20))]) {
    writeFileSync(file, damaged, { mode: 0o600 });
    const found = recovery(home, directory)!; assert.match(found.detail, /어느 계정의 것인지 읽지 못한 리셋권 사용 요청이 1건/); found.apply();
    assert.deepEqual(readStoredState(directory).accounts.map(row => row.pendingRedemption), [undefined, undefined]);
  }
});

test('text that a user wrote is not taken for a request', t => {
  const { home, directory, store, file } = saved(t, (_state, root) => { const a = account(root, { provider: 'codex' }); return { accounts: [a], sessions: [] }; });
  store.commit({ sessions: [work(store.state.accounts[0], '"pendingRedemption":{"idempotencyKey":"typed"},"state":"running","status":"running"')] });
  writeFileSync(file, readFileSync(file, 'utf8').slice(0, -20));
  recovery(home, directory)!.apply();
  const [row] = readStoredState(directory).accounts; assert.equal(row.pendingRedemption, undefined);
  assert.doesNotMatch(readStoredState(directory).activities[0].detail!, /리셋권 사용|전환 \d건/);
});

test('work that ran when the copy was made is not reported as cut off', t => {
  const { home, directory, file } = saved(t, (_state, root) => { const a = account(root); return { accounts: [a], sessions: [work(a, 'open', { state: 'idle' })] }; });
  writeFileSync(file, ''); recovery(home, directory)!.apply();
  assert.deepEqual(new Store(directory).state.activities.map(event => event.title), ['저장 파일을 읽지 못해 보관한 상태로 열었습니다.']);
});

test('the choice is explained in the language of the copy without Korean left in translations', t => {
  const { home, directory, store, file } = saved(t, (state, root) => ({ settings: { ...state.settings, language: 'en' }, accounts: [account(root, { provider: 'codex', name: 'Work' })] }));
  const [a] = store.state.accounts; store.commitAccount(a, { ...a, pendingRedemption: { idempotencyKey: 'key' } });
  writeFileSync(file, readFileSync(file, 'utf8').slice(0, -20));
  const text = (found: ReturnType<typeof stateRecovery>) => [found!.message, found!.detail, ...found!.buttons].join('\n');
  const found = recovery(home, directory, { language: 'zh-CN' })!; assert.equal(found.buttons.length, 3);
  assert.doesNotMatch(text(found), /[가-힣]/); assert.match(text(found), /Work/); assert.match(text(found), /[a-z]{4}/);
  found.apply();
  const { activities, accounts } = new Store(directory).state;
  for (const language of ['en', 'zh-CN'] as const) for (const value of [activities[0].title, activities[0].detail, accounts[0].usage.error])
    assert.doesNotMatch(localizeMessage(value, language), /[가-힣]/);
  for (const name of [copy, earlier]) rmSync(join(directory, name), { force: true });
  writeFileSync(file, '');
  for (const language of ['en', 'zh-CN'] as const) assert.doesNotMatch(text(recovery(home, directory, { language, folders: () => [join(home, '.codex-work')] })), /[가-힣]/);
});

test('a folder that only has copies is not taken for a new installation', t => {
  const { home, directory, file } = saved(t, (_state, root) => ({ accounts: [account(root)] })); rmSync(file);
  assert.equal(recovery(home, directory)!.buttons[0], '보관한 상태로 열기');
});

for (const provider of ['claude', 'codex'] as const) test(`without a copy, ${provider} account folders connect again to an empty list`, async t => {
  let c!: Controller;
  const home = realpathSync(temporary(t, () => c.shutdown())), directory = join(home, '.swapdesk'), project = join(home, 'project'); mkdirSync(project);
  const fake = resolve('tests/fixtures/fake-cli.mjs');
  const open = async () => { c = new Controller(home, directory, host, () => {}); Object.assign(c.store.state.settings, { claudePath: fake, codexPath: fake }); await c.init(); };
  const conversations = (row: Account) => { const folder = join(row.directory, provider === 'claude' ? 'projects' : 'sessions'); return existsSync(folder) ? readdirSync(folder, { recursive: true }).map(String).filter(path => path.endsWith('.jsonl')) : []; };
  const run = async (row: Account) => {
    await c.invoke({ type: 'account.refresh', id: row.id }); const before = conversations(row).length;
    const session = await c.invoke({ type: 'session.start', id: row.id, cwd: project, name: 'work', cols: 80, rows: 24 }) as ManagedSession;
    for (const end = Date.now() + 15_000; conversations(row).length === before; await delay(20)) assert.ok(Date.now() < end && session.state !== 'error', session.error ?? 'work did not start');
    await c.invoke({ type: 'session.stop', id: session.id });
  };
  await open();
  const added = await c.invoke({ type: 'account.add', provider: provider as Provider, name: 'Personal' }) as Account;
  writeFileSync(join(added.directory, '.fixture-auth.json'), JSON.stringify({ email: 'me@example.test' })); await run(added); await c.shutdown();
  for (const name of [copy, earlier]) rmSync(join(directory, name), { force: true });
  writeFileSync(c.store.file, '');
  const found = recovery(home, directory, { folders: () => [added.directory] })!;
  assert.equal(found.buttons[0], '빈 목록으로 시작'); assert.match(found.detail, new RegExp(`~/\\.${provider}-personal`)); found.apply();
  await open(); assert.deepEqual(c.store.state.accounts, []);
  const { removed } = await c.invoke({ type: 'account.folders', provider }) as ProfileFolders; assert.deepEqual(removed, [{ id: added.id, directory: added.directory }]);
  const { revision } = await c.invoke({ type: 'account.folders.inspect', id: added.id }) as RemovedLogin;
  const again = await c.invoke({ type: 'account.add', provider, name: 'Personal', removed: { id: added.id, revision } }) as Account;
  assert.deepEqual([again.id, again.directory, again.auth], [added.id, added.directory, 'connected']);
  await run(again); assert.equal(conversations(again).length, 2);
});
