import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { Socket } from 'node:net';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Controller } from '../electron/controller';
import { blankUsage, sampledUsage } from '../electron/domain';
import { scheduleEnableReason, scheduleExpectation } from '../shared/schedule-change';
import type { Account } from '../shared/types';
import { usageStatus } from '../shared/usage-status';
import { accountQuotas, pastUsage, startSummary } from '../src/AccountUsage';
import { AutomationAccounts } from '../src/AutomationAccounts';
import { reservedStarts, scheduleNeedsReview } from '../src/dashboard-model';
import { groupNotifications } from '../src/notification-groups';
import { account, claudeLimit, readStoredState, temporary } from './helpers';

const fixture = resolve('tests/fixtures/fake-cli.mjs');
const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {}, copyText: async () => {}, readText: async () => '' };
const HOUR = 3600_000;

/** Records what the app itself does. Commands that read a Keychain and connections to other machines never run. */
function watchApp(t: TestContext) {
  const secrets: string[] = [], connections: string[] = [], opened: string[] = [];
  const command = (value: unknown, args: unknown) => {
    if (!String(value).endsWith('/security')) return;
    secrets.push(`${value} ${Array.isArray(args) ? args.join(' ') : ''}`); throw new Error('Keychain commands are not available to the test.');
  };
  for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync'] as const) {
    const original = childProcess[name] as (...args: unknown[]) => unknown;
    t.mock.method(childProcess, name, ((...args: unknown[]) => { command(args[0], args[1]); return original(...args); }) as never);
  }
  for (const name of ['openSync', 'readFileSync'] as const) {
    const original = fs[name] as (...args: unknown[]) => unknown;
    t.mock.method(fs, name, ((...args: unknown[]) => { if (String(args[0]).endsWith('.credentials.json')) opened.push(String(args[0])); return original(...args); }) as never);
  }
  const connect = Socket.prototype.connect as (...args: unknown[]) => Socket;
  t.mock.method(Socket.prototype, 'connect', function (this: Socket, ...args: unknown[]) {
    const [options] = (Array.isArray(args[0]) ? args[0] : args) as [{ host?: string; path?: string }];
    if (options?.path || ['localhost', '127.0.0.1', '::1'].includes(options?.host ?? 'localhost')) return connect.apply(this, args);
    connections.push(String(options.host)); process.nextTick(() => this.destroy(new Error('The network is not available to the test.')));
    return this;
  } as never);
  syncBuiltinESMExports(); t.after(() => syncBuiltinESMExports());
  return { secrets, connections, opened };
}
function signIn(current: Account) {
  writeFileSync(join(current.directory, '.fixture-auth.json'), '{}');
  writeFileSync(join(current.directory, '.fixture-identity-response.json'), JSON.stringify({ code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: current.email, accountUuid: current.identity, subscriptionType: 'max' }) }));
  writeFileSync(join(current.directory, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-secret-access', refreshToken: 'fixture-secret-refresh', expiresAt: Date.now() + HOUR } }), { mode: 0o600 });
}
/** The data that 0.3.31 leaves for an account whose limits it read with the stored login. */
function savedBy0331(root: string, enabled: boolean, changes: (saved: Account) => object = () => ({})) {
  const directory = join(root, '.swapdesk'), a = account(root, { email: 'a@example.test', identity: 'login-a' }), read = Date.now() - 60_000; signIn(a);
  const saved = { ...a, usage: { windows: [{ key: 'five_hour', label: '5시간', usedPercent: 40, resetsAt: Date.now() + HOUR }], updatedAt: read, source: 'claude-oauth', resetCount: null, credits: [] },
    schedule: { ...a.schedule, nextRunAt: Date.now() + HOUR } };
  mkdirSync(directory, { mode: 0o700 });
  writeFileSync(join(directory, 'state.json'), JSON.stringify({ version: 2, accounts: [{ ...saved, ...changes(saved as unknown as Account) }], sessions: [], active: { claude: a.id }, activities: [],
    settings: { language: 'ko', claudePath: fixture, codexPath: fixture, sharedSkills: false, unifiedStatusline: false, accountBanner: false, claudeUsageEnabled: enabled } }), { mode: 0o600 });
  return { directory, a };
}
const lines = (current: Account, name: string) => existsSync(join(current.directory, name)) ? readFileSync(join(current.directory, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
const report = (current: Account, name: string, rows: object[] | null) => writeFileSync(join(current.directory, name), JSON.stringify(rows && { limits: rows, extra_usage: null }));
/** An app with one signed-in Claude account whose limits come from the test CLI. */
function signedIn(t: TestContext, overrides: Partial<Account> = {}, claudePath = fixture) {
  let c!: Controller;
  const root = temporary(t, () => c.shutdown()), a = account(root, { email: 'a@example.test', identity: 'login-a', ...overrides }); signIn(a);
  c = new Controller(root, join(root, '.swapdesk'), host, () => {});
  c.store.commit({ accounts: [a], settings: { ...c.store.state.settings, language: 'ko', claudePath } });
  return { root, c, a };
}

test('a check that Claude Code cannot finish in time points to a waiting macOS permission', async t => {
  const { c, a } = signedIn(t);
  // Opening this file waits, as every open of an external disk does until the macOS question is answered.
  assert.equal(childProcess.spawnSync('/usr/bin/mkfifo', [join(a.directory, '.fixture-usage.json')]).status, 0);
  const wait = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', ((run: () => void, ms?: number, ...rest: []) => wait(run, ms === 30_000 ? 2000 : ms, ...rest)) as typeof setTimeout);
  await c.invoke({ type: 'account.refresh', id: a.id }).catch(() => {});
  assert.match(a.usage.error!, /접근 권한을 묻는 macOS 창이 떠 있으면 허용하고/);
});

test('a check and an automatic start finish while an external disk with old conversations does not answer', async t => {
  const { c, a } = signedIn(t), disk = temporary(t), session = join(a.directory, 'projects/example/11111111-1111-4111-8111-111111111111'), reset = Math.floor(Date.now() / 1000) * 1000 + 5 * HOUR;
  // Another tool moved part of a conversation and left a link. Opening a file there waits until the macOS question is answered.
  mkdirSync(session, { recursive: true }); symlinkSync(disk, join(session, 'subagents'));
  assert.equal(childProcess.spawnSync('/usr/bin/mkfifo', [join(disk, 'agent-1.jsonl')]).status, 0);
  report(a, '.fixture-usage.json', [claudeLimit('session', 0)]); report(a, '.fixture-started-usage.json', [claudeLimit('session', 1, reset)]);
  await c.invoke({ type: 'account.refresh', id: a.id });
  assert.equal(a.usage.error, undefined); assert.equal(a.usage.windows[0].usedPercent, 0);
  await c.scheduler.tick();
  assert.equal(lines(a, '.fixture-kickoff-starts.jsonl').length, 1);
  assert.equal(a.schedule.state, 'scheduled'); assert.equal(a.schedule.nextRunAt, reset + 3000);
});

test('screens and periodic work never read a stored Claude login or contact Anthropic', async t => {
  let c!: Controller;
  const root = temporary(t, () => c?.shutdown()), { directory, a } = savedBy0331(root, true), watched = watchApp(t);
  c = new Controller(root, directory, host, () => {});
  const current = c.store.state.accounts[0];
  const use = [
    () => c.invoke({ type: 'snapshot' }), () => c.invoke({ type: 'cli.refresh' }), () => c.refreshAll('startup'), () => c.refreshAll(),
    () => c.invoke({ type: 'account.refresh', id: a.id }),
    () => c.invoke({ type: 'settings.update', settings: { quotaAlerts: false }, expected: { quotaAlerts: true } }),
    () => c.invoke({ type: 'schedule.run', id: a.id, expected: scheduleExpectation(current.schedule) }),
    () => c.scheduler.tick(Date.now() + 6 * HOUR),
    // Claude gives the same answer after a sign-out and when it could not read its login.
    async () => writeFileSync(join(current.directory, '.fixture-identity-response.json'), JSON.stringify({ code: 1, stdout: '{"loggedIn":false,"authMethod":"none"}' })),
    () => c.refreshAll(), () => c.invoke({ type: 'account.refresh', id: a.id }),
  ];
  // A refused action still counts: only what the app reads and contacts matters here.
  for (const action of use) await action().catch(() => {});
  assert.deepEqual(watched, { secrets: [], connections: [], opened: [] });
});

for (const enabled of [true, false]) test(`data of 0.3.31 with the usage check ${enabled ? 'on' : 'off'} opens without its setting and old values`, async t => {
  let c!: Controller;
  const root = temporary(t, () => c?.shutdown()), { directory, a } = savedBy0331(root, enabled), file = join(directory, 'state.json');
  const stored = JSON.parse(readFileSync(file, 'utf8')); stored.settingsApplication = { pending: { claudeUsageEnabled: enabled, launchAtLogin: false } }; writeFileSync(file, JSON.stringify(stored));
  c = new Controller(root, directory, host, () => {});
  const opened = c.snapshot().accounts[0];
  assert.equal(usageStatus(opened), 'unknown'); assert.equal(accountQuotas(opened, Date.now()).short, undefined); assert.equal(pastUsage(opened, Date.now()), undefined);
  assert.equal(opened.id, a.id); assert.equal(opened.auth, 'connected'); assert.equal(c.snapshot().settings.language, 'ko');
  assert.ok(!('claudeUsageEnabled' in c.snapshot().settings));
  if (enabled) assert.deepEqual(opened.schedule, stored.accounts[0].schedule);
  else {
    // The start was paused. It must not send again before the user decides.
    assert.equal(opened.schedule.enabled, false); assert.equal(opened.schedule.nextRunAt, null); assert.match(opened.schedule.error!, /다시 켜세요/); assert.equal(scheduleNeedsReview(opened), true);
    await c.scheduler.tick(Date.now() + 2 * HOUR); assert.deepEqual(lines(a, '.fixture-kickoff-starts.jsonl'), []);
  }
  await c.invoke({ type: 'settings.update', settings: { quotaAlerts: false }, expected: { quotaAlerts: true } });
  assert.doesNotMatch(readFileSync(file, 'utf8'), /claudeUsageEnabled|claude-oauth/);
  assert.equal(readStoredState(directory).accounts[0].usage.source, 'none');
});

// 0.3.32 saves no setting and no Claude limits. It pauses every Claude start without changing its reservation.
for (const [name, session, sends] of [['a window is still open', () => claudeLimit('session', 40, Date.now() + HOUR), 0], ['the window ended', () => claudeLimit('session', 0), 1]] as const)
  test(`a start kept by 0.3.32 continues from the limits that Claude Code reports: ${name}`, async t => {
    let c!: Controller;
    const root = temporary(t, () => c?.shutdown()), { directory, a } = savedBy0331(root, true), file = join(directory, 'state.json');
    const stored = JSON.parse(readFileSync(file, 'utf8')), [current] = stored.accounts; delete stored.settings.claudeUsageEnabled;
    current.usage = blankUsage(); current.schedule.nextRunAt = Date.now() - 1000; writeFileSync(file, JSON.stringify(stored));
    report(a, '.fixture-usage.json', [session()]); report(a, '.fixture-started-usage.json', [claudeLimit('session', 1, Date.now() + 5 * HOUR)]);
    c = new Controller(root, directory, host, () => {});
    const opened = c.account(a.id); assert.deepEqual(opened.schedule, current.schedule); assert.equal(usageStatus(opened), 'unknown');
    await c.scheduler.tick();
    assert.equal(lines(a, '.fixture-kickoff-starts.jsonl').length, sends);
    assert.equal(opened.schedule.enabled, true); assert.equal(opened.schedule.state, 'scheduled'); assert.ok(opened.schedule.nextRunAt! > Date.now());
  });

test('limits come from the usage report of Claude Code, without a message to the model', async t => {
  const { c, a } = signedIn(t);
  await c.invoke({ type: 'account.refresh', id: a.id });
  assert.deepEqual(a.usage.windows.map(window => [window.key, window.usedPercent]), [['five_hour', 12], ['seven_day', 34]]);
  assert.equal(a.usage.source, 'claude'); assert.equal(accountQuotas(a, Date.now()).absent.fable, 'Not provided');
  const [{ args, cwd, request }] = lines(a, '.fixture-usage-reads.jsonl');
  assert.deepEqual(request, { subtype: 'get_usage', skip_behaviors: true });
  for (const flag of ['--safe-mode', '--no-session-persistence', '--strict-mcp-config']) assert.ok(args.includes(flag), flag);
  assert.equal(args[args.indexOf('--setting-sources') + 1], ''); assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.notEqual(cwd, a.directory); assert.equal(existsSync(cwd), false);
  assert.deepEqual(lines(a, '.fixture-kickoff-starts.jsonl'), []);
});

test('a check without a report keeps the last value as an old one and never invents a number', async t => {
  const { c, a } = signedIn(t); await c.invoke({ type: 'account.refresh', id: a.id });
  const before = structuredClone(a.usage);
  // The last one is an older copy, as Claude Code gives it when the server does not answer.
  for (const missing of ['null', '{"limits":null,"extra_usage":null}', '{"five_hour":{"utilization":42,"resets_at":null},"seven_day":{"utilization":34,"resets_at":null}}']) {
    writeFileSync(join(a.directory, '.fixture-usage.json'), missing); await c.invoke({ type: 'account.refresh', id: a.id });
    assert.match(a.usage.error!, /사용 한도를 알려 주지 않았습니다/); assert.deepEqual(a.usage.windows, before.windows); assert.equal(a.usage.updatedAt, before.updatedAt);
    assert.equal(accountQuotas(a, Date.now()).short, undefined); assert.match(pastUsage(a, Date.now())!, /88%/);
    delete a.usage.error;
  }
  // A plan without meters is an answer, not a failure.
  report(a, '.fixture-usage.json', []); await c.invoke({ type: 'account.refresh', id: a.id });
  assert.equal(a.usage.error, undefined); assert.deepEqual(a.usage.windows, []); assert.deepEqual(Object.values(accountQuotas(a, Date.now()).absent), ['Not provided', 'Not provided', 'Not provided']);
});

test('extra usage counts only while it is turned on and has some left, and stays known between checks', async t => {
  const { c, a } = signedIn(t);
  for (const [extra_usage, expected] of [
    [{ is_enabled: true, monthly_limit: 50000, used_credits: 27140, utilization: 54, currency: 'USD' }, true], [{ is_enabled: true, monthly_limit: null, used_credits: 10, utilization: null }, true],
    [{ is_enabled: true, monthly_limit: 50000, used_credits: 50000, utilization: 100 }, undefined], [{ is_enabled: false, monthly_limit: null, used_credits: null, utilization: null }, undefined], [null, undefined],
  ] as const) {
    writeFileSync(join(a.directory, '.fixture-usage.json'), JSON.stringify({ limits: [claudeLimit('session', 100)], extra_usage }));
    await c.invoke({ type: 'account.refresh', id: a.id });
    assert.equal(a.usage.windows[0].usedPercent, 100); assert.equal(a.usage.extraUsage, expected, JSON.stringify(extra_usage));
  }
  const limits = { five_hour: { used: 100, resetsAt: Date.now() + HOUR } };
  for (const updatedAt of [Date.now(), 0]) assert.equal(sampledUsage({ ...a, usage: { ...a.usage, extraUsage: true, updatedAt } }, { at: Date.now() + 1000, limits }).extraUsage, true);
});

test('a report that does not mention extra usage still gives the limits', async t => {
  const { c, a } = signedIn(t); writeFileSync(join(a.directory, '.fixture-usage.json'), JSON.stringify({ limits: [claudeLimit('session', 41)] }));
  await c.invoke({ type: 'account.refresh', id: a.id });
  assert.equal(a.usage.error, undefined); assert.equal(a.usage.windows[0]?.usedPercent, 41); assert.equal(a.usage.extraUsage, undefined);
});

test('limits from running work stay in use while Claude Code gives no report', async t => {
  const { c, a } = signedIn(t); writeFileSync(join(a.directory, '.fixture-usage.json'), 'null');
  a.usage = sampledUsage(a, { at: Date.now(), limits: { five_hour: { used: 41, resetsAt: Date.now() + HOUR } } }); c.store.save();
  const before = structuredClone(a.usage); assert.equal(before.source, 'claude-work');
  await c.invoke({ type: 'account.refresh', id: a.id });
  assert.deepEqual(a.usage, before); assert.equal(accountQuotas(a, Date.now()).short?.usedPercent, 41);
  assert.equal(accountQuotas(a, Date.now()).absent.fable, 'Check needed');
});

test('a Claude Code without the usage report is asked for an update and never receives the prompt', async t => {
  const root = temporary(t), old = join(root, 'old-claude'), log = join(root, 'prompts');
  writeFileSync(old, `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('2.1.272 (Claude Code)'); process.exit(0); }
if (args.includes('-p')) require('node:fs').appendFileSync(${JSON.stringify(log)}, args.join(' ') + '\\n');
import(${JSON.stringify(pathToFileURL(fixture).href)});
`, { mode: 0o700 });
  const { c, a } = signedIn(t, {}, old);
  await c.invoke({ type: 'account.refresh', id: a.id });
  assert.equal(a.auth, 'connected'); assert.match(a.usage.error!, /Claude Code 2\.1\.273 이상이 필요합니다/);
  await assert.rejects(c.invoke({ type: 'schedule.run', id: a.id, expected: scheduleExpectation(a.schedule) }), /2\.1\.273/);
  assert.equal(existsSync(log), false);
});

test('an automatic start sends one message and plans the next one from the limits of the same process', async t => {
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  const { c, a } = signedIn(t), reset = Math.floor(now / 1000) * 1000 + 5 * HOUR;
  report(a, '.fixture-usage.json', [claudeLimit('session', 0), claudeLimit('weekly_all', 20, now + 48 * HOUR)]);
  report(a, '.fixture-started-usage.json', [claudeLimit('session', 1, reset), claudeLimit('weekly_all', 20, now + 48 * HOUR)]);
  await c.scheduler.tick(now);
  const [start, ...others] = lines(a, '.fixture-kickoff-starts.jsonl');
  assert.deepEqual(others, []); assert.equal(start.prompt, 'Reply with exactly OK.'); assert.ok(start.args.includes('--safe-mode'));
  assert.equal(a.schedule.state, 'scheduled'); assert.equal(a.schedule.nextRunAt, reset + 3000); assert.equal(a.schedule.error, undefined);
  // For a minute, a new process could still answer with the limits from before the start.
  const reads = () => lines(a, '.fixture-usage-reads.jsonl').length, before = reads();
  now += 30_000; await c.invoke({ type: 'account.refresh', id: a.id });
  assert.equal(reads(), before); assert.equal(a.schedule.nextRunAt, reset + 3000); assert.equal(accountQuotas(a, now).short?.usedPercent, 1);
  now += 31_000; await c.invoke({ type: 'account.refresh', id: a.id });
  assert.equal(reads(), before + 1);
});

test('a start whose CLI is gone at its time sends nothing and turns itself off', async t => {
  const cli = join(temporary(t), 'claude'); writeFileSync(cli, `#!${process.execPath}\nimport(${JSON.stringify(pathToFileURL(fixture).href)});\n`, { mode: 0o700 });
  const { c, a } = signedIn(t, {}, cli); report(a, '.fixture-usage.json', [claudeLimit('session', 0)]);
  await c.invoke({ type: 'cli.refresh' }); assert.equal(c.snapshot().cli.claude.available, true); assert.equal(a.schedule.enabled, true);
  unlinkSync(cli);
  await c.scheduler.tick();
  assert.deepEqual(lines(a, '.fixture-kickoff-starts.jsonl'), []);
  assert.equal(a.schedule.enabled, false); assert.equal(a.schedule.state, 'error'); assert.equal(a.schedule.nextRunAt, null);
});

test('a start whose next reset cannot be confirmed stops instead of sending again', async t => {
  const { c, a } = signedIn(t); report(a, '.fixture-usage.json', [claudeLimit('session', 0)]); writeFileSync(join(a.directory, '.fixture-started-usage.json'), 'null');
  await c.scheduler.tick();
  assert.equal(lines(a, '.fixture-kickoff-starts.jsonl').length, 1);
  assert.equal(a.schedule.state, 'uncertain'); assert.equal(a.schedule.enabled, false); assert.equal(a.schedule.nextRunAt, null);
  await c.scheduler.tick(Date.now() + 6 * HOUR); await c.refreshAll();
  assert.equal(lines(a, '.fixture-kickoff-starts.jsonl').length, 1); assert.equal(a.schedule.state, 'uncertain');
});

/** The report of an account whose 5-hour limit Claude Code leaves out. */
const weeklyOnly = () => [claudeLimit('weekly_all', 56, Date.now() + 48 * HOUR), claudeLimit({ model: 'Fable' }, 0, Date.now() + 48 * HOUR)];
const off = { enabled: false, model: 'haiku', nextRunAt: null, lastRunAt: null, lastWindow: null, state: 'off' as const };
const starts = (current: Account) => lines(current, '.fixture-kickoff-starts.jsonl').length;
/** Like `signedIn`, with a new app process on request. */
function restartable(t: TestContext, schedule: Account['schedule']) {
  let c!: Controller;
  const root = temporary(t, () => c.shutdown()), a = account(root, { email: 'a@example.test', identity: 'login-a', schedule }); signIn(a);
  const open = () => { c = new Controller(root, join(root, '.swapdesk'), host, () => {}); };
  open(); c.store.commit({ accounts: [a], settings: { ...c.store.state.settings, language: 'ko', claudePath: fixture } });
  const change = () => ({ id: a.id, expected: scheduleExpectation(c.account(a.id).schedule), ...(c.account(a.id).schedule.state === 'uncertain' ? { acknowledgeUncertain: true as const } : {}) });
  return {
    app: () => c, current: () => c.account(a.id), restart: async () => { await c.shutdown(); open(); },
    refresh: () => c.invoke({ type: 'account.refresh', id: a.id }),
    turnOn: () => c.invoke({ type: 'schedule.update', enabled: true, ...change() }), turnOff: () => c.invoke({ type: 'schedule.update', enabled: false, ...change() }),
    useModel: (model: string) => c.invoke({ type: 'schedule.update', model, ...change() }), runOnce: () => c.invoke({ type: 'schedule.run', ...change() }),
    /** The status line of running work gives the limits of a response. */
    work: (used: number, resetsAt: number) => { const saved = c.account(a.id); saved.usage = sampledUsage(saved, { at: Date.now(), limits: { five_hour: { used, resetsAt } } }); c.scheduler.reconcileReadback(saved); c.store.save(); },
  };
}

test('an account without a reported 5-hour limit is refused with the reason before a message is sent', async t => {
  const app = restartable(t, { ...off }), refusal = /5시간 한도가 없어 자동 개시가 필요 없습니다/;
  report(app.current(), '.fixture-usage.json', weeklyOnly());
  // Nothing is known before the first read, so the start itself has to find out.
  await assert.rejects(app.runOnce(), refusal); assert.equal(starts(app.current()), 0);
  for (const again of ['now', 'after a restart']) {
    if (again !== 'now') await app.restart();
    assert.match(scheduleEnableReason(app.current()), refusal, again);
    await assert.rejects(app.turnOn(), refusal, again); await assert.rejects(app.runOnce(), refusal, again);
    assert.equal(app.current().schedule.enabled, false); assert.equal(starts(app.current()), 0, again);
  }
  // A window that nobody has used yet is reported without a time. That limit exists, so a first start can open it.
  report(app.current(), '.fixture-usage.json', [claudeLimit('session', 0), ...weeklyOnly()]); await app.refresh();
  assert.equal(scheduleEnableReason(app.current()), ''); await app.turnOn();
  const reset = Math.floor(Date.now() / 1000) * 1000 + 5 * HOUR; report(app.current(), '.fixture-started-usage.json', [claudeLimit('session', 1, reset), ...weeklyOnly()]);
  await app.runOnce(); assert.equal(starts(app.current()), 1); assert.equal(app.current().schedule.nextRunAt, reset + 3000);
});

test('a start that is already on waits without an error while the 5-hour limit is not reported', async t => {
  const app = restartable(t, { ...off, enabled: true, state: 'scheduled', nextRunAt: Date.now() - 1000 });
  report(app.current(), '.fixture-usage.json', weeklyOnly());
  await app.app().scheduler.tick(); await app.app().scheduler.tick(Date.now() + 6 * HOUR);
  assert.equal(starts(app.current()), 0); assert.equal(app.current().schedule.enabled, true); assert.equal(app.current().schedule.state, 'waiting'); assert.equal(app.current().schedule.error, undefined);
  const reset = Math.floor(Date.now() / 1000) * 1000 + HOUR; report(app.current(), '.fixture-usage.json', [claudeLimit('session', 3, reset), ...weeklyOnly()]); await app.refresh();
  assert.equal(app.current().schedule.state, 'scheduled'); assert.equal(app.current().schedule.nextRunAt, reset + 3000);
});

test('a report without a 5-hour limit only hides a failed start and an unknown result', async t => {
  for (const left of [{ state: 'uncertain', error: '메시지는 전송됐지만 다음 리셋 시각을 확인하지 못했습니다. 사용량을 확인하고 다시 켜세요.' }, { state: 'error', error: '아직 소진된 한도가 남아 있습니다. 다음 리셋 이후 다시 시도하세요.', nextRunAt: Date.now() - HOUR }] as const) await t.test(left.state, async t => {
    const app = restartable(t, { ...off, ...left, lastRunAt: 1000 }), notices = () => app.app().store.state.notifications!.filter(item => item.kind === 'schedule');
    const saved = () => { const { enabled, state, error, nextRunAt, lastRunAt } = app.current().schedule; return [enabled, state, error, nextRunAt, lastRunAt]; };
    const row = () => renderToStaticMarkup(createElement(AutomationAccounts, { accounts: [app.current()], busyAccount: () => false, details() {}, toggle() {} }));
    const warned = (expected: boolean) => {
      assert.equal(notices().length, Number(expected)); assert.equal(scheduleNeedsReview(app.current()), expected); assert.equal(!!startSummary(app.current(), Date.now())?.tone, expected);
      // A start that may have been sent is something to check, not a failure.
      assert.equal(/inline-(?:error|warning)/.exec(row())?.[0], expected ? left.state === 'uncertain' ? 'inline-warning' : 'inline-error' : undefined);
    };
    // While the limit exists, the result still has to be checked.
    const known = () => report(app.current(), '.fixture-usage.json', [claudeLimit('session', 3, Date.now() + HOUR), ...weeklyOnly()]);
    known(); await app.refresh(); const kept = saved(); assert.deepEqual(kept.slice(0, 3), [false, left.state, left.error]); warned(true);
    report(app.current(), '.fixture-usage.json', weeklyOnly()); await app.refresh(); await app.restart();
    assert.deepEqual(saved(), kept);
    warned(false); assert.equal(startSummary({ ...app.current(), auth: 'signed-out' }, Date.now()), undefined);
    assert.doesNotMatch(renderToStaticMarkup(createElement(AutomationAccounts, { accounts: [{ ...app.current(), auth: 'signed-out' }], busyAccount: () => false, details() {}, toggle() {} })), /결과 확인 필요/);
    await assert.rejects(app.turnOn(), /5시간 한도가 없어/);
    // One report can leave the limit out. The start still waits for the user, who alone can turn it on again.
    known(); await app.refresh(); await app.app().scheduler.tick(Date.now() + 6 * HOUR); warned(true); assert.equal(starts(app.current()), 0);
    if (left.state === 'uncertain') await assert.rejects(app.app().invoke({ type: 'schedule.update', id: app.current().id, expected: scheduleExpectation(app.current().schedule), enabled: true }), /이전 전송 결과를 먼저 확인/);
    await app.turnOn(); assert.equal(app.current().schedule.state, 'scheduled'); warned(false); assert.equal(starts(app.current()), 0);
  });
});

test('a reset that only running work gave starts nothing once the report leaves the 5-hour limit out', async t => {
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  const app = restartable(t, { ...off }), reset = Math.floor(now / 1000) * 1000 + HOUR;
  report(app.current(), '.fixture-usage.json', weeklyOnly()); await app.refresh();
  now += 1000; app.work(4, reset); await app.turnOn(); assert.equal(app.current().schedule.nextRunAt, reset + 3000);
  now = reset + 3000; await app.app().scheduler.tick(now); await app.app().scheduler.tick(now + 6 * HOUR);
  assert.equal(starts(app.current()), 0); assert.equal(app.current().schedule.state, 'waiting'); assert.equal(app.current().schedule.error, undefined);
});

/** Claude names no reset until a message opens the next 5-hour window. */
const unopened = (weekly = 56, weekEnd = Date.now() + 48 * HOUR) => [claudeLimit('session', 0), claudeLimit('weekly_all', weekly, weekEnd)];

test('a reserved start opens the next window once when Claude reports it unused and without a reset', async t => {
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  const app = restartable(t, { ...off }), first = Math.floor(now / 1000) * 1000 + HOUR, second = first + 5 * HOUR;
  const planned = (reset: number, sent: number) => { const { schedule } = app.current(); assert.deepEqual([schedule.enabled, schedule.state, schedule.nextRunAt, schedule.error, starts(app.current())], [true, 'scheduled', reset + 3000, undefined, sent]); };
  report(app.current(), '.fixture-usage.json', [claudeLimit('session', 30, first), claudeLimit('weekly_all', 56, now + 48 * HOUR)]); await app.refresh(); await app.turnOn(); planned(first, 0);
  // The window can end between a refresh and the reserved time, or while the app is closed.
  report(app.current(), '.fixture-usage.json', unopened()); now = first + 1000; await app.refresh(); planned(first, 0);
  await app.restart(); await app.app().refreshAll('startup'); await app.app().scheduler.tick(now); planned(first, 0);
  now = first + 3000; report(app.current(), '.fixture-started-usage.json', [claudeLimit('session', 1, second), claudeLimit('weekly_all', 56, now + 48 * HOUR)]);
  await Promise.all([app.app().scheduler.tick(now), app.app().scheduler.tick(now)]); planned(second, 1);
  // A report that loses the new reset again must not bring the next start forward.
  report(app.current(), '.fixture-started-usage.json', unopened());
  for (const at of [first + 2 * 60_000, first + 2 * HOUR, second]) { now = at; await app.refresh(); await app.app().scheduler.tick(now); planned(second, 1); }
  // Without a new reset after the message, starts stop instead of sending again.
  now = second + 3000; await app.app().scheduler.tick(now); await app.app().scheduler.tick(now + 6 * HOUR);
  assert.equal(starts(app.current()), 2); assert.equal(app.current().schedule.enabled, false); assert.equal(app.current().schedule.state, 'uncertain');
});

test('a start that waits for an exhausted weekly limit keeps its time while the 5-hour window is unused', async t => {
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  const app = restartable(t, { ...off }), first = Math.floor(now / 1000) * 1000 + HOUR, week = first + 20 * HOUR;
  report(app.current(), '.fixture-usage.json', [claudeLimit('session', 30, first), claudeLimit('weekly_all', 100, week)]); await app.refresh(); await app.turnOn();
  assert.equal(app.current().schedule.nextRunAt, week + 3000);
  for (const [at, weekEnd] of [[first + HOUR, week], [first + 2 * HOUR, week + HOUR]] as const) {
    now = at; report(app.current(), '.fixture-usage.json', unopened(100, weekEnd)); await app.refresh(); await app.app().scheduler.tick(now);
    assert.equal(app.current().schedule.state, 'scheduled'); assert.equal(app.current().schedule.nextRunAt, weekEnd + 3000); assert.equal(starts(app.current()), 0);
  }
  now = week + HOUR + 3000; report(app.current(), '.fixture-usage.json', unopened(0, week + 168 * HOUR));
  report(app.current(), '.fixture-started-usage.json', [claudeLimit('session', 1, now + 5 * HOUR), claudeLimit('weekly_all', 1, week + 168 * HOUR)]);
  await app.app().scheduler.tick(now); await app.app().scheduler.tick(now);
  assert.equal(starts(app.current()), 1); assert.equal(app.current().schedule.nextRunAt, now + 5 * HOUR + 3000);
});

test('an unused 5-hour window alone never starts an account that has no reservation', async t => {
  const app = restartable(t, { ...off }); report(app.current(), '.fixture-usage.json', unopened()); await app.refresh(); await app.turnOn();
  for (const hours of [0, 6, 12]) { await app.refresh(); await app.app().scheduler.tick(Date.now() + hours * HOUR); }
  assert.equal(starts(app.current()), 0); assert.equal(app.current().schedule.state, 'waiting'); assert.equal(app.current().schedule.nextRunAt, null);
});

/** A reserved start whose first 5-hour window ends in an hour. */
async function reserved(t: TestContext, options: { model?: string; limits?: object[]; used?: number } = {}) {
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  const app = restartable(t, { ...off, model: options.model ?? 'haiku' }), base = Math.floor(now / 1000) * 1000, first = base + HOUR, week = claudeLimit('weekly_all', 56, base + 48 * HOUR);
  const limits = (...rows: object[]) => report(app.current(), '.fixture-usage.json', rows), opened = (reset: number) => report(app.current(), '.fixture-started-usage.json', [claudeLimit('session', 1, reset), week]);
  limits(claudeLimit('session', options.used ?? 30, first), ...(options.limits ?? [week])); await app.refresh(); await app.turnOn();
  const plan = () => { const { enabled, state, nextRunAt, error } = app.current().schedule; return { enabled, state, nextRunAt, error, sent: starts(app.current()) }; };
  return { ...app, base, first, week, limits, opened, plan, at: (time: number) => { now = time; }, tick: () => app.app().scheduler.tick(now),
    scheduled: (nextRunAt: number, sent = 0) => assert.deepEqual(plan(), { enabled: true, state: 'scheduled', nextRunAt, error: undefined, sent }) };
}
/** An account without a 5-hour limit is normal: nothing is planned, warned about or read again for a start. */
async function unneeded(app: Awaited<ReturnType<typeof reserved>>, sent = 0) {
  const current = app.current(), reads = lines(current, '.fixture-usage-reads.jsonl').length, { enabled, state, error, sent: messages } = app.plan();
  assert.deepEqual([enabled, state, error, messages], [true, 'waiting', undefined, sent]);
  assert.match(scheduleEnableReason(current), /5시간 한도가 없어/); assert.equal(startSummary(current, Date.now())!.tone, undefined); assert.ok(startSummary(current, Date.now())!.hint);
  assert.equal(scheduleNeedsReview(current), false); assert.deepEqual(reservedStarts([current]), []); assert.deepEqual(app.app().store.state.notifications!.filter(item => item.kind === 'schedule'), []);
  await app.tick(); assert.equal(lines(current, '.fixture-usage-reads.jsonl').length, reads); assert.equal(starts(current), sent);
}

test('a reserved start continues when a 5-hour limit that one report left out is back', async t => {
  for (const missed of ['a refresh before its time', 'the check at its time'] as const) await t.test(missed, async t => {
    const app = await reserved(t), { first, week } = app, second = first + 6 * HOUR; app.scheduled(first + 3000);
    app.limits(week); app.at(missed === 'the check at its time' ? first + 60_000 : app.base + 300_000);
    if (missed === 'the check at its time') await app.tick(); else await app.refresh();
    await unneeded(app);
    // The app can close or the Mac can sleep past the time of the start.
    await app.restart(); app.at(first + 10 * 60_000); await app.app().refreshAll('startup'); await unneeded(app);
    app.limits(claudeLimit('session', 0), week); app.opened(second);
    await app.refresh(); app.scheduled(first + 3000);
    await Promise.all([app.tick(), app.tick()]); app.scheduled(second + 3000, 1);
    app.at(second); await app.refresh(); await app.tick(); app.scheduled(second + 3000, 1);
  });
});

test('a limit that is back before the reserved time or already in use does not start early', async t => {
  const app = await reserved(t), { first, week } = app;
  app.limits(week); app.at(app.base + 300_000); await app.refresh(); await unneeded(app);
  app.limits(claudeLimit('session', 0), week); app.at(app.base + 600_000); await app.refresh(); await app.tick(); app.scheduled(first + 3000);
  app.limits(week); app.at(first + 60_000); await app.refresh(); await unneeded(app);
  app.limits(claudeLimit('session', 4, first + 4 * HOUR), week); await app.refresh(); await app.tick(); app.scheduled(first + 4 * HOUR + 3000);
});

test('an account whose 5-hour limit stays away never starts, and turning starts off drops the reservation', async t => {
  const app = await reserved(t), { first, week } = app; app.limits(week);
  for (const hours of [0, 1, 6, 30, 47]) { app.at(app.base + hours * HOUR + 60_000); await app.refresh(); await unneeded(app); await app.useModel(hours % 2 ? 'haiku' : 'sonnet'); await unneeded(app); }
  await app.turnOff(); assert.deepEqual(app.plan(), { enabled: false, state: 'off', nextRunAt: null, error: undefined, sent: 0 });
  await assert.rejects(app.turnOn(), /5시간 한도가 없어/);
  app.limits(claudeLimit('session', 0), week); await app.refresh(); await app.turnOn(); await app.tick();
  assert.equal(app.plan().state, 'waiting'); assert.equal(app.plan().nextRunAt, null); assert.equal(app.plan().sent, 0);
  app.limits(claudeLimit('session', 2, first + 60 * HOUR), week); await app.refresh(); app.scheduled(first + 60 * HOUR + 3000);
});

test('a signed-out account without a 5-hour limit is not told that a start is planned', async t => {
  const app = await reserved(t); app.limits(app.week); app.at(app.base + 300_000); await app.refresh();
  const shown = (nextRunAt: number | null) => startSummary({ ...app.current(), auth: 'signed-out', schedule: { ...app.current().schedule, nextRunAt } }, Date.now());
  assert.deepEqual(shown(app.first + 3000), shown(null));
});

test('an exhausted 5-hour limit that a report leaves out keeps its reset for the start', async t => {
  const app = await reserved(t, { used: 100 }), { first, week } = app; app.scheduled(first + 3000);
  app.limits(week); app.at(app.base + 300_000); await app.refresh(); app.scheduled(first + 3000);
  assert.equal(app.current().usage.unreportedExhausted![0].key, 'five_hour'); assert.equal(scheduleEnableReason(app.current()), '');
  await assert.rejects(app.runOnce(), /소진된 한도의 리셋까지/); assert.equal(app.plan().nextRunAt, first + 3000);
  await app.turnOff(); await app.turnOn(); app.scheduled(first + 3000);
  await app.restart(); await app.refresh(); await app.tick(); app.scheduled(first + 3000);
  // Its reset has passed, so only the account without a limit is left.
  app.at(first + 3000); await app.tick(); await unneeded(app);
  app.limits(claudeLimit('session', 0), week); app.opened(first + 5 * HOUR); app.at(first + 300_000); await app.refresh(); await app.tick(); app.scheduled(first + 5 * HOUR + 3000, 1);
});

const fable = (percent: number, reset: number) => claudeLimit({ model: 'Fable' }, percent, reset);
test('a start that waits only for an exhausted model limit follows a change of the model', async t => {
  const release = Date.now() + 72 * HOUR, limits = [claudeLimit('weekly_all', 56, release), fable(100, Math.floor(release / 1000) * 1000)], wait = Math.floor(release / 1000) * 1000 + 3000;
  const app = await reserved(t, { model: 'fable', limits }), { first } = app; app.scheduled(wait);
  // The model can change before the 5-hour reset too.
  await app.useModel('haiku'); app.scheduled(first + 3000); await app.useModel('fable'); app.scheduled(wait);
  app.limits(claudeLimit('session', 0), ...limits); app.at(first + HOUR); await app.refresh(); await app.tick();
  assert.equal(app.plan().nextRunAt, wait); await app.restart(); await app.refresh(); await app.tick(); assert.equal(app.plan().nextRunAt, wait); assert.equal(app.plan().sent, 0);
  // A refused start by hand leaves the reservation.
  await assert.rejects(app.runOnce(), /소진된 한도의 리셋까지/); assert.equal(app.plan().nextRunAt, wait); assert.equal(app.plan().state, 'scheduled');
  await app.useModel('haiku'); app.scheduled(Date.now()); await app.useModel('fable'); assert.equal(app.plan().nextRunAt, Date.now());
  await app.tick(); assert.equal(app.plan().nextRunAt, wait); assert.equal(app.plan().sent, 0);
  await app.useModel('haiku'); app.opened(first + 6 * HOUR); await Promise.all([app.tick(), app.tick()]); app.scheduled(first + 6 * HOUR + 3000, 1);
});

test('an unused window seen just before the start is due does not tie the start to an exhausted model limit', async t => {
  // The clock of this Mac can be a little behind, and a start waits three seconds after the reset.
  for (const [seen, restart] of [[-1000, false], [0, false], [2000, false], [2000, true]] as const) await t.test(`${seen} ms after the reset${restart ? ' and a restart' : ''}`, async t => {
    const release = Math.floor(Date.now() / 1000) * 1000 + 72 * HOUR, exhausted = [claudeLimit('weekly_all', 56, release), fable(100, release)];
    const app = await reserved(t, { model: 'fable', limits: exhausted }), { first } = app; app.scheduled(release + 3000);
    app.limits(claudeLimit('session', 0), ...exhausted); app.at(first + seen); await app.refresh(); await app.tick(); assert.equal(app.plan().sent, 0);
    if (restart) await app.restart();
    // Another model does not start before its time either.
    await app.useModel('haiku'); await app.tick(); app.scheduled(first + 3000); await app.useModel('fable');
    app.at(first + 3000); await app.tick(); await app.refresh(); await app.tick();
    assert.equal(app.plan().nextRunAt, release + 3000); assert.match(app.plan().error!, /소진된 한도의 리셋까지/); assert.equal(app.plan().sent, 0);
    app.at(first + HOUR); await app.refresh(); await app.useModel('haiku'); app.opened(first + 6 * HOUR);
    await Promise.all([app.tick(), app.tick()]); app.scheduled(first + 6 * HOUR + 3000, 1);
  });
});

test('a start that waits for an exhausted weekly limit runs when that limit is back early', async t => {
  for (const seen of ['together with the unused window', 'after a restart in between', 'after a report without the 5-hour limit', 'after a report without its reset'] as const) await t.test(seen, async t => {
    const app = await reserved(t, { limits: [claudeLimit('weekly_all', 100, Math.floor(Date.now() / 1000) * 1000 + 72 * HOUR)] }), { base, first } = app, unused = claudeLimit('session', 0), week = claudeLimit('weekly_all', 0, base + 200 * HOUR);
    app.scheduled(base + 72 * HOUR + 3000);
    if (seen === 'after a report without the 5-hour limit') { app.limits(claudeLimit('weekly_all', 100, base + 72 * HOUR)); app.at(base + 300_000); await app.refresh(); await unneeded(app); }
    if (seen !== 'together with the unused window') {
      app.limits(unused, claudeLimit('weekly_all', 100, seen === 'after a report without its reset' ? null : base + 72 * HOUR));
      app.at(first + 300_000); await app.refresh(); await app.tick(); await app.restart(); await app.refresh(); await app.tick(); assert.equal(app.plan().sent, 0);
    }
    app.limits(unused, week); app.opened(first + 7 * HOUR); app.at(first + HOUR); await app.refresh(); await app.tick(); await app.tick();
    app.scheduled(first + 7 * HOUR + 3000, 1);
  });
});

test('a window that work opened a moment ago gets no message although it is still reported at 0%', async t => {
  const app = await reserved(t), { first, week } = app, second = first + 5 * HOUR;
  app.limits(claudeLimit('session', 0, second), week); app.opened(second); app.at(first + 60_000);
  await app.tick(); app.scheduled(second + 3000); await app.refresh(); await app.tick(); app.scheduled(second + 3000);
  // The next window still gets its message.
  app.limits(claudeLimit('session', 0), week); app.opened(second + 6 * HOUR); app.at(second + 3000);
  await app.tick(); await app.refresh(); await app.tick(); app.scheduled(second + 6 * HOUR + 3000, 1);
});

test('a report that loses the reset of an open window never brings its next start forward', async t => {
  const release = Math.floor(Date.now() / 1000) * 1000 + 72 * HOUR, exhausted = [claudeLimit('weekly_all', 56, release), fable(100, release)];
  const app = await reserved(t, { model: 'fable', limits: exhausted }), { first } = app;
  app.limits(claudeLimit('session', 0), ...exhausted); app.at(app.base + 300_000); await app.refresh(); await app.useModel('haiku'); await app.tick();
  assert.equal(app.plan().sent, 0); assert.ok(app.plan().nextRunAt! >= first + 3000);
  app.limits(claudeLimit('session', 0), claudeLimit('weekly_all', 0, release)); await app.refresh(); await app.tick(); assert.equal(app.plan().sent, 0); assert.ok(app.plan().nextRunAt! >= first + 3000);
  app.limits(claudeLimit('session', 31, first), claudeLimit('weekly_all', 0, release)); await app.refresh(); app.scheduled(first + 3000);
});

test('one failed round of checks is one alert, each account keeps its reason, and nothing stays after recovery', async t => {
  let c!: Controller;
  const root = temporary(t, () => c.shutdown());
  // Two accounts start automatically, and a start keeps its own copy of the failure until it retries.
  const accounts = Array.from({ length: 5 }, (_, i) => account(root, { email: `${i}@example.test`, identity: `login-${i}`,
    schedule: { ...off, ...(i < 2 && { enabled: true, state: 'scheduled' as const, nextRunAt: Date.now() + HOUR }) } }));
  accounts.forEach(signIn);
  c = new Controller(root, join(root, '.swapdesk'), host, () => {});
  c.store.commit({ accounts, settings: { ...c.store.state.settings, language: 'ko', claudePath: fixture } });
  const alerts = () => groupNotifications(c.store.state.notifications!.filter(item => !item.dismissed), c.snapshot()).map(group => [group.cause, group.items.length]);
  const fail = (failing: Account[]) => { for (const a of accounts) report(a, '.fixture-usage.json', failing.includes(a) ? null : [claudeLimit('session', 12, Date.now() + HOUR)]); };
  fail([]); await c.refreshAll(); assert.deepEqual(alerts(), []);
  fail(accounts.slice(4)); await c.refreshAll(); assert.deepEqual(alerts(), [[undefined, 1]]);
  fail(accounts);
  for (let round = 0; round < 2; round++) { await c.refreshAll(); assert.deepEqual(alerts(), [['usage', 5]]); }
  await c.scheduler.tick(Date.now() + 2 * HOUR);
  assert.deepEqual(accounts.map(a => a.schedule.error), [accounts[0].usage.error, accounts[1].usage.error, undefined, undefined, undefined]);
  assert.deepEqual(alerts(), [['usage', 5]]);
  for (const a of accounts) { assert.equal(usageStatus(a), 'failed'); assert.match(a.usage.error!, /사용 한도를 알려 주지 않았습니다/); }
  fail([]); await c.refreshAll();
  assert.ok(accounts.every(a => usageStatus(a) === 'ready')); assert.deepEqual(alerts(), []);
  assert.deepEqual(readStoredState(c.dataDirectory).notifications, []);
});

test('a failed check before an automatic start still alerts while limits from running work stay in use', async t => {
  const app = restartable(t, { ...off, enabled: true, state: 'scheduled', nextRunAt: Date.now() + HOUR });
  report(app.current(), '.fixture-usage.json', null); app.work(41, Date.now() + HOUR);
  app.current().schedule.nextRunAt = Date.now() - 1000; await app.app().scheduler.tick();
  assert.equal(app.current().usage.error, undefined);
  assert.deepEqual(app.app().store.state.notifications!.map(item => [item.kind, item.message]), [['schedule', app.current().schedule.error]]);
});
