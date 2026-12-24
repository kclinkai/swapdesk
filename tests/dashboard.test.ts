import type { ManagedSession } from '../shared/types';
import { accountSearch, latestWork, recentAccountWork, dashboardAvailability, nextAccountUpdate, scheduleNeedsReview, upcomingStarts } from '../src/dashboard-model';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CREDIT_REMINDER_WINDOW, resetCredits } from '../shared/reset-credits';
import { USAGE_MAX_AGE } from '../shared/usage-status';
import { claudeUnreadable, claudeUnreported, serverUnreachable } from '../shared/operation-error';
import { groupNotifications } from '../src/notification-groups';
import { RefreshBadge, refreshReview, settleReview } from '../src/RefreshResults';

test('the account clock stops without deadlines and wakes at expiry, stale and reminder boundaries', t => {
  const a = account(temporary(t), { provider: 'codex' }), now = Date.now();
  a.schedule.enabled = false;
  a.usage.updatedAt = null;
  assert.equal(nextAccountUpdate([a], now), Infinity);
  a.usage.updatedAt = now - USAGE_MAX_AGE + 1_000;
  a.usage.windows = [{ key: 'codex:primary:60', label: '1시간', usedPercent: 1, resetsAt: now + 300 }];
  a.manualCredits = [{ id: 'm', source: 'manual', status: 'available', title: '', expiresAt: now + CREDIT_REMINDER_WINDOW + 500 }];
  a.usage.credits = [{ id: 's', source: 'server', resetType: 'codexRateLimits', status: 'available', title: '', expiresAt: now + 900 }];
  a.schedule.enabled = true;
  a.schedule.nextRunAt = now + 1234;
  const boundaries = [0, 300, 500, 900, 1001, 1234];
  for (const [index, start] of boundaries.entries()) {
    const time = now + start;
    assert.equal(nextAccountUpdate([a], time), now + (boundaries[index + 1] ?? CREDIT_REMINDER_WINDOW + 500));
  }
  a.manualCredits[0].status = 'used';
  assert.equal(nextAccountUpdate([a], now + 1500), Infinity);
  a.schedule.nextRunAt = now + 1_000_000;
  assert.equal(nextAccountUpdate([a], now + 1500), now + 61_500);
});

function creditCounts(a: Parameters<typeof resetCredits>[0], now: number) {
  const { manualCount, serverCount } = resetCredits(a, now);
  return { manualCount, serverCount };
}

test('automation shortcuts use the dashboard schedule order and keep uncertain accounts in review', t => {
  const root = temporary(t);
  const [first, later, uncertain, retry, off] = Array.from({ length: 5 }, (_, i) => account(root, { provider: i ? 'codex' : 'claude' }));
  first.schedule.nextRunAt = 100;
  later.schedule.nextRunAt = 300;
  Object.assign(uncertain.schedule, { state: 'uncertain', enabled: false, nextRunAt: null });
  Object.assign(retry.schedule, { error: 'Retry after cooldown', nextRunAt: 200 });
  Object.assign(off.schedule, { state: 'off', enabled: false, nextRunAt: null });
  const all = [later, first, uncertain, retry, off];
  assert.deepEqual(upcomingStarts(all), [first, retry, later]);
  assert.deepEqual(all.filter(a => scheduleNeedsReview(a)), [uncertain, retry]);
  assert.deepEqual(all, [later, first, uncertain, retry, off]);
});

test('a scheduled start that needs a sign-in says so instead of promising its time', t => {
  setLocale('ko'); t.after(() => setLocale('en'));
  const root = temporary(t), at = Date.now() + 4 * 86_400_000;
  const [ready, left, unsubscribed] = ['Ready', 'Left', 'Unsubscribed'].map(name => { const a = account(root, { provider: 'codex', name }); a.schedule.nextRunAt = at; return a; });
  left.auth = 'signed-out'; unsubscribed.subscription = false;
  const all = [ready, left, unsubscribed];
  assert.deepEqual(upcomingStarts(all), [ready]);
  assert.deepEqual(all.filter(a => scheduleNeedsReview(a)), [left, unsubscribed]);
  const label = (a: typeof ready) => startSummary(a, Date.now())!;
  assert.equal(label(ready).label, '4일 후'); assert.equal(label(ready).tone, undefined);
  assert.equal(label(left).label, '로그인 필요'); assert.equal(label(left).tone, 'warning');
  assert.match(label(left).hint!, /전에 로그인하면 예약대로 실행합니다\. 로그인하지 않으면 자동 개시가 꺼집니다\.$/);
  assert.equal(label(unsubscribed).label, '구독 확인');
  const state = { ...new Store(root).state, accounts: all, cliSeparation: { status: 'connected' } } as unknown as Snapshot;
  const rows = renderToStaticMarkup(createElement(DashboardUpdates, { state, now: Date.now(), automation() {}, activity() {} })).split('class="list-row"').slice(1);
  assert.deepEqual(rows.map(row => /right-label"[^>]*>([^<]*)/.exec(row)![1]), ['4일 후', '로그인 필요', '구독 확인']);
  left.schedule.enabled = false;
  assert.equal(startSummary(left, Date.now()), undefined);
});

test('a scheduled start whose CLI is missing says so instead of promising its time', t => {
  setLocale('ko'); t.after(() => setLocale('en'));
  const root = temporary(t), now = Date.now(), at = now + 4 * 86_400_000;
  const [codex, claude] = (['codex', 'claude'] as const).map(provider => { const a = account(root, { provider, name: provider }); a.schedule.nextRunAt = at; return a; });
  const all = [codex, claude], found = { available: true, path: 'fixture' };
  const cli = (status: Snapshot['cli']['codex']): Snapshot['cli'] => ({ claude: found, codex: status });
  const views = (status: Snapshot['cli']['codex']) => {
    const state = { ...new Store(root).state, accounts: all, cliSeparation: { status: 'connected' }, cli: cli(status) } as unknown as Snapshot;
    const none = () => {};
    return {
      dashboard: renderToStaticMarkup(createElement(DashboardUpdates, { state, now, automation: none, activity: none })),
      table: renderToStaticMarkup(createElement(DashboardAccounts, { accounts: all, active: {}, now, busy: false, sessions: [], cli: state.cli, select: none, details: none, toggle: none, login: none, launch: none, resume: none })),
      automation: renderToStaticMarkup(createElement(AutomationAccounts, { accounts: all, cli: state.cli, busyAccount: () => false, details: none, toggle: none })),
    };
  };
  const missing = { available: false, path: '', reason: 'CLI를 찾지 못했습니다. 설치한 뒤 다시 찾거나 실행 파일을 선택하세요.' };
  for (const view of Object.values(views(missing))) {
    assert.match(view, /CLI 연결 확인/);
    assert.match(view, /전에 설정에서 사용할 수 있는 CLI를 연결하면 예약대로 실행합니다\. 연결하지 않으면 자동 개시가 꺼집니다\./);
  }
  assert.deepEqual(upcomingStarts(all, cli(missing)), [claude]);
  assert.deepEqual(all.filter(a => scheduleNeedsReview(a, cli(missing))), [codex]);
  // Before the first check ends, the CLI is not known to be missing.
  for (const status of [found, { available: false, path: '' }]) {
    for (const view of Object.values(views(status))) assert.doesNotMatch(view, /사용할 수 있는 CLI를 연결/);
    assert.deepEqual(upcomingStarts(all, cli(status)).length, 2);
  }
  // An account without a 5-hour limit needs no starts, so a missing CLI changes nothing for it.
  claude.usage = { ...claude.usage, source: 'claude', error: undefined, updatedAt: now, windows: [{ key: 'weekly_all', label: '주간', usedPercent: 10, resetsAt: at }] };
  claude.schedule.nextRunAt = null;
  const both = { claude: missing, codex: found };
  assert.deepEqual(startSummary(claude, now, both), { label: '필요 없음', hint: '이 계정에는 5시간 한도가 없어 자동 개시가 필요 없습니다.' });
  assert.equal(scheduleNeedsReview(claude, both), false);
});

test('local reset summaries exclude stale, failed and invalid server counts while retaining manual credits', t => {
  const a = account(temporary(t), { provider: 'codex' }), now = Date.now();
  a.usage.resetCount = 3; a.usage.updatedAt = now - 7 * 60_000;
  a.manualCredits = [{ id: 'manual', source: 'manual', title: 'manual', status: 'available', expiresAt: null }];
  assert.deepEqual(creditCounts(a, now), { manualCount: 1, serverCount: null });
  a.usage.updatedAt = now; a.usage.error = 'failed';
  assert.deepEqual(creditCounts(a, now), { manualCount: 1, serverCount: null });
  delete a.usage.error;
  for (const value of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) { a.usage.resetCount = value; assert.equal(creditCounts(a, now).serverCount, null); }
  a.usage.resetCount = null; a.usage.credits = [{ id: 'detail', source: 'server', title: '', status: 'available', expiresAt: null }];
  assert.deepEqual(creditCounts(a, now), { manualCount: 1, serverCount: null });
});
import { account, localDeviceData, temporary } from './helpers';
test('work overview preserves the pending profile and separates sign-in, CLI and provider restrictions', t => {
  const root = temporary(t);
  const cli = { claude: { available: true, path: 'claude' }, codex: { available: true, path: 'codex' } };
  const first = account(root, { provider: 'claude', identity: 'first' });
  const preferred = account(root, { provider: 'codex', identity: 'preferred' });
  const unavailable = account(root, { provider: 'codex', identity: 'blocked', pendingRedemption: { idempotencyKey: 'original' } });
  unavailable.usage.codexAccess = { accountId: null, ordinaryUsageAllowed: false, rateLimitReachedType: null, spendControlReached: false };
  const data = () => dashboardAvailability([first, unavailable, preferred], cli, { codex: preferred.id });
  assert.equal(data().ready, 2);
  assert.equal(data().first?.id, preferred.id);
  assert.equal(data().firstPending?.id, unavailable.id);
  assert.equal(data().pending, 1);
  assert.equal(data().blocked?.kind, 'access');
  unavailable.identity = null;
  assert.equal(data().blocked?.kind, 'identity');
  unavailable.subscription = false;
  assert.equal(data().blocked?.kind, 'subscription');
  unavailable.auth = 'signed-out';
  assert.equal(data().blocked?.kind, 'login');
  cli.codex.available = false;
  assert.equal(data().blocked?.kind, 'cli');
  assert.equal(data().ready, 1);
  assert.equal(data().first, first);
  assert.equal(data().blocked?.same, 2);
  cli.codex.available = true; first.auth = 'signed-out';
  assert.deepEqual([data().blocked?.account.id, data().blocked?.kind, data().blocked?.same], [first.id, 'login', 2]);
});
import { dashboardGroups, defaultFilters, terminalAccountSelection } from '../src/dashboard-model';
import type { Snapshot, TerminalIntegrationStatus } from '../shared/types';
import { visibleUsageWindows, usageStatus } from '../shared/usage-status';
import { deviceUsageStatus, groupDeviceAccounts } from '../shared/device-usage';
import type { DeviceView } from '../shared/devices';
import { Store } from '../electron/store';
import { randomUUID } from 'node:crypto';
import { deviceCreditSummary, deviceDashboardGroups, deviceProfileGroups, localDeviceAccount } from '../src/device-dashboard-model';
import { normalizeCodexUsage, nextSchedule } from '../electron/domain';
import { quotaWindow, quotaWindows } from '../shared/usage-windows';
import { accountQuotas, Meter, quotaLevel, resumeBlock, startSummary, usageTone } from '../src/AccountUsage';
import { DashboardAccounts, Quota, sortGroupsByShort } from '../src/DashboardAccounts';
import { DashboardUpdates, FirstConnection, WorkOverview } from '../src/DashboardOverview';
import { CliState } from '../src/CliState';
import { GeneralSettings } from '../src/GeneralSettings';
import { AccountCards } from '../src/AccountCards';
import { ResetCredits } from '../src/ResetCredits';
import { Icon } from '../src/icons';
import { AutomationAccounts } from '../src/AutomationAccounts';
import { cachedCollator, cachedDateFormat, setLocale, t } from '../src/i18n';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { codexAccessBlockReason } from '../shared/codex-access';
const context = (now: number) => ({ now });

test('saved terminal account choices are applied only for their managed provider', () => {
  const claude = { id: 'claude-account', provider: 'claude' as const }, codex = { id: 'codex-account', provider: 'codex' as const };
  const active = { claude: claude.id, codex: codex.id };
  const integration: TerminalIntegrationStatus = { installed: true, shells: ['zsh'], defaultShell: 'zsh', bin: '/owned/bin', routing: 'mixed', routingByProvider: { claude: 'native', codex: 'managed' } };
  assert.equal(terminalAccountSelection(claude, active, integration), 'inactive');
  assert.equal(terminalAccountSelection(codex, active, integration), 'selected');
  assert.equal(terminalAccountSelection({ ...codex, id: 'another-account' }, active, integration), 'unselected');
  assert.equal(terminalAccountSelection(codex, active, { ...integration, installed: false }), 'inactive');
  assert.equal(terminalAccountSelection(codex, active, { ...integration, installed: false, checking: true }), 'saved');
  assert.equal(terminalAccountSelection(codex, active, { ...integration, recoveryRequired: true }), 'inactive');
});

test('legacy terminal status does not infer a provider selection from mixed or unknown routing', () => {
  const account = { id: 'account', provider: 'claude' as const }, active = { claude: account.id };
  const integration: TerminalIntegrationStatus = { installed: true, shells: ['zsh'], defaultShell: 'zsh', bin: '/owned/bin' };
  assert.equal(terminalAccountSelection(account, active), 'saved');
  assert.equal(terminalAccountSelection(account, active, integration), 'saved');
  assert.equal(terminalAccountSelection(account, active, { ...integration, routing: 'mixed' }), 'saved');
  assert.equal(terminalAccountSelection(account, active, { ...integration, routing: 'native' }), 'inactive');
  assert.equal(terminalAccountSelection(account, active, { ...integration, routing: 'managed' }), 'selected');
});

test('Codex quota readback and backend usage permission remain separate in local and remote presentation', t => {
  const root = temporary(t), now = Date.now(), a = account(root, { provider: 'codex' }), store = new Store(root);
  a.usage = normalizeCodexUsage({ rateLimits: { primary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: Math.floor(now / 1000) + 3600 } }, ordinaryUsageAllowed: false });
  assert.equal(usageStatus(a, now), 'ready'); assert.match(codexAccessBlockReason(a)!, /일반 사용/);
  store.state.accounts.push(a); const wire = localDeviceData(store.state, [], randomUUID(), 'Owned');
  assert.equal(wire.accounts[0].usageStatus, 'ready'); assert.equal(Object.hasOwn(wire.accounts[0], 'codexAccess'), false);
  assert.equal(a.usage.windows[0].usedPercent, 0); assert.equal(codexAccessBlockReason({ ...a, provider: 'claude' }), undefined);
  a.usage = normalizeCodexUsage({ rateLimits: { spendControlReached: false, rateLimitReachedType: 'workspace_member_usage_limit_reached' }, ordinaryUsageAllowed: true });
  assert.equal(codexAccessBlockReason(a), undefined);
  a.usage = normalizeCodexUsage({ rateLimits: { spendControlReached: true }, ordinaryUsageAllowed: true });
  assert.match(codexAccessBlockReason(a)!, /지출 한도/);
});

test('disabled Claude readback agrees with quota filters and ordering without erasing its cache', t => {
  const root = temporary(t), now = Date.now(), a = account(root, { provider: 'claude', name: 'A' }), b = account(root, { provider: 'codex', name: 'B' });
  a.usage.updatedAt = now; a.usage.windows = [
    { key: 'five_hour', label: '5시간', usedPercent: 90, resetsAt: now + 1000 },
    { key: 'seven_day', label: '주간', usedPercent: 90, resetsAt: now + 1000 },
    { key: 'seven_day_fable', label: 'Fable', usedPercent: 90, resetsAt: now + 1000 },
  ];
  b.usage.updatedAt = now; b.usage.windows = [{ key: 'codex:secondary:10080', label: '주간', usedPercent: 50, resetsAt: now + 5000 }];
  const on = { now }, before = JSON.stringify([a, b]);
  assert.equal(dashboardGroups([a], { ...defaultFilters, usage: 'low' }, on).length, 1);
  assert.equal(accountQuotas(a, now).weekly?.usedPercent, 90);
  assert.equal(accountQuotas(a, now + 1001).weekly, undefined);
  a.usage.error = 'HTTP 429'; assert.equal(accountQuotas(a, now).weekly, undefined); delete a.usage.error;
  assert.equal(JSON.stringify([a, b]), before);
  a.usage.windows = [];
  b.name = 'a'; b.usage.windows[0].usedPercent = 90;
  assert.deepEqual(dashboardGroups([a, b], { ...defaultFilters, usage: 'low' }, on)[0].accounts.map(a => a.id), [b.id]);
  assert.deepEqual(dashboardGroups([a, b], { ...defaultFilters, usage: 'unknown' }, on)[0].accounts.map(a => a.id), [a.id]);
});

test('mixed bucket readback keeps the same basic quotas locally and over device transport', t => {
  const root = temporary(t), store = new Store(root), a = account(root, { provider: 'codex' }), now = Date.now();
  const rate = (usedPercent: number, windowDurationMins: number) => ({ usedPercent, windowDurationMins, resetsAt: Math.floor(now / 1000) + 3600 });
  for (const order of [true, false]) {
    const review = { primary: rate(99, 300), secondary: rate(98, 10080) }, codex = { primary: rate(12, 300), secondary: rate(34, 10080) };
    a.usage = normalizeCodexUsage({ rateLimits: codex, rateLimitsByLimitId: order ? { review, codex } : { codex, review } }); store.state.accounts = [a];
    assert.equal(accountQuotas(a, now).short?.usedPercent, 12); assert.equal(accountQuotas(a, now).weekly?.usedPercent, 34);
    const data = localDeviceData(store.state, [], randomUUID(), 'Owned');
    const device = { id: data.id, name: data.name, online: true, local: true, fetchedAt: now, data };
    const group = groupDeviceAccounts([device], now)[0];
    assert.equal(quotaWindow(group.account.provider, group.windows, 'short')?.usedPercent, 12);
    assert.equal(quotaWindow(group.account.provider, group.windows, 'weekly')?.usedPercent, 34);
    assert.equal(dashboardGroups([a], { ...defaultFilters, usage: 'low' }, context(now)).length, 0);
  }
  a.usage.windows = a.usage.windows.filter(w => !w.key.startsWith('codex:'));
  assert.equal(accountQuotas(a, now).short, undefined); assert.equal(accountQuotas(a, now).weekly, undefined);
  assert.equal(quotaWindow('codex', [{ key: 'seven_day_fable', label: '', usedPercent: 100, resetsAt: null }], 'fable'), undefined);
});

test('Codex provider-defined periods remain visible locally and over devices without changing weekly automation', t => {
  const root = temporary(t), store = new Store(root), a = account(root, { provider: 'codex' });
  const resetsAt = Math.floor(Date.now() / 1000) + 3600;
  a.usage = normalizeCodexUsage({ rateLimits: {
    primary: { usedPercent: 42, windowDurationMins: 60, resetsAt },
    secondary: { usedPercent: 85, windowDurationMins: 1440, resetsAt },
  } });
  const now = Date.now(); store.state.accounts = [a];
  assert.equal(usageStatus(a, now), 'ready');
  assert.deepEqual((['short', 'weekly'] as const).map(kind => accountQuotas(a, now)[kind]?.label), ['1시간', '24시간']);
  assert.equal(dashboardGroups([a], { ...defaultFilters, usage: 'unknown' }, context(now)).length, 0);
  assert.equal(dashboardGroups([a], { ...defaultFilters, usage: 'low' }, context(now)).length, 1);
  const data = localDeviceData(store.state, [], randomUUID(), 'Owned');
  const remote = groupDeviceAccounts([{ id: data.id, name: data.name, local: false, online: true, fetchedAt: now, data }], now)[0];
  assert.deepEqual(quotaWindows('codex', remote.windows), a.usage.windows);
  assert.equal(nextSchedule(a, now), null);
  a.usage.windows[1] = { ...a.usage.windows[1], key: 'codex:secondary:10080', label: '주간' };
  assert.equal(nextSchedule(a, now), resetsAt * 1000 + 3000);
});

test('Codex quota slots preserve known periods, missing durations and unrelated model isolation', () => {
  const rate = (usedPercent: number, windowDurationMins: number | null) => ({ usedPercent, windowDurationMins, resetsAt: null });
  for (const [primary, secondary, short, weekly] of [
    [rate(10, 10080), null, undefined, 10],
    [null, rate(20, 300), 20, undefined],
    [rate(30, null), rate(40, 10080), 30, 40],
    [rate(50, 60), rate(60, null), 50, 60],
    [rate(10, 10080), rate(20, 60), 20, 10],
    [rate(30, 1440), rate(40, 300), 40, 30],
    [rate(50, 10080), rate(60, null), 60, 50],
    [null, rate(70, 60), undefined, 70],
  ] as const) {
    const usage = normalizeCodexUsage({ rateLimits: { primary, secondary } });
    assert.equal(quotaWindow('codex', usage.windows, 'short')?.usedPercent, short);
    assert.equal(quotaWindow('codex', usage.windows, 'weekly')?.usedPercent, weekly);
    assert.equal(new Set(quotaWindows('codex', usage.windows).map(w => w.key)).size, quotaWindows('codex', usage.windows).length);
  }
  for (const id of ['codex_other', 'codex:primary', 'codex:secondary']) {
    const other = normalizeCodexUsage({ rateLimits: {}, rateLimitsByLimitId: { [id]: { primary: rate(99, 60), secondary: rate(98, 1440) } } });
    assert.deepEqual(quotaWindows('codex', other.windows), []);
  }
});

test('duration-only device readings fill missing meters without authorizing a scheduled send', t => {
  const a = account(temporary(t), { provider: 'codex' });
  const now = Date.now(), resetsAt = now + 60_000;
  const short = { key: 'codex:300', label: '5h', usedPercent: 11, resetsAt };
  const week = { key: 'codex:10080', label: '7d', usedPercent: 23, resetsAt };
  const main = { ...week, key: 'codex:primary:10080', usedPercent: 97 };
  const feature = { ...week, key: 'codex:review:secondary:10080' };
  a.usage.windows = [feature, week, short];
  assert.deepEqual(quotaWindows('codex', a.usage.windows), [short, week]);
  assert.equal(nextSchedule(a, now), null);
  for (const windows of [[week, main], [main, week]]) {
    assert.equal(quotaWindow('codex', windows, 'weekly'), main);
  }
  assert.deepEqual(quotaWindows('codex', [feature]), []);
});

test('reset sorting uses the displayed Codex bucket rather than an unrelated feature reset', t => {
  const root = temporary(t), now = Date.now(), a = account(root, { provider: 'codex', name: 'A' }), b = account(root, { provider: 'codex', name: 'B' });
  for (const item of [a, b]) item.usage.updatedAt = now;
  a.usage.windows = [{ key: 'review:primary:300', label: '', usedPercent: 99, resetsAt: now + 1000 }, { key: 'codex:secondary:10080', label: '', usedPercent: 10, resetsAt: now + 10000 }];
  b.usage.windows = [{ key: 'codex:secondary:10080', label: '', usedPercent: 20, resetsAt: now + 5000 }];
  assert.deepEqual(dashboardGroups([a, b], { ...defaultFilters, sort: 'reset' }, context(now)).map(g => g.key), ['b', 'a']);
});

test('weekly reset order uses quota that resets soonest first, per account and ignoring the 5-hour reset', t => {
  const root = temporary(t), now = Date.now();
  const profile = (name: string, provider: 'claude' | 'codex', weekly?: { used: number; resetIn: number }) => {
    const a = account(root, { name, identity: `${name}-${provider}`, provider });
    a.usage.updatedAt = now;
    const [short, week] = provider === 'claude' ? ['five_hour', 'seven_day'] : ['codex:primary:300', 'codex:secondary:10080'];
    a.usage.windows = [{ key: short, label: '5시간', usedPercent: 10, resetsAt: now + 60_000 },
      ...weekly ? [{ key: week, label: '주간', usedPercent: weekly.used, resetsAt: now + weekly.resetIn }] : []];
    return a;
  };
  const later = profile('Later', 'codex', { used: 10, resetIn: 3 * 86_400_000 });
  const soon = profile('Soon', 'claude', { used: 60, resetIn: 86_400_000 });
  const spent = profile('Spent', 'codex', { used: 100, resetIn: 3_600_000 });
  const unread = profile('Unread', 'codex');
  const peerLater = profile('Pair', 'codex', { used: 10, resetIn: 5 * 86_400_000 });
  const peerSoon = profile('Pair', 'claude', { used: 10, resetIn: 2 * 86_400_000 });
  const groups = dashboardGroups([unread, peerLater, spent, later, peerSoon, soon], { ...defaultFilters, sort: 'reset' }, context(now));
  assert.deepEqual(groups.map(g => g.accounts.map(a => a.name)), [['Soon'], ['Pair', 'Pair'], ['Later'], ['Spent'], ['Unread']]);
  assert.deepEqual(groups[1].accounts.map(a => a.id), [peerSoon.id, peerLater.id]);
});

test('ready filter matches the work overview, independent of quota, and both weekly sorts leave missing readings last', t => {
  const root = temporary(t), now = Date.now();
  const cli = { claude: { available: true, path: 'claude' }, codex: { available: true, path: 'codex' } };
  const profile = (name: string, used: number) => {
    const a = account(root, { name, identity: name, provider: 'codex' });
    a.usage.updatedAt = now;
    a.usage.windows = [{ key: 'codex:secondary:10080', label: '주간', usedPercent: used, resetsAt: now + 60_000 }];
    return a;
  };
  const unknown = profile('A', 0), failed = profile('B', 0), expired = profile('C', 0);
  unknown.usage.updatedAt = null; failed.usage.error = 'offline'; expired.usage.windows[0].resetsAt = now;
  const low = profile('D', 100), high = profile('E', 0), peer = profile('E', 50);
  const blocked = profile('F', 0); blocked.subscription = false;
  const profiles = [peer, low, blocked, high, failed, expired, unknown];
  const results = (sort: string) => dashboardGroups(profiles, { ...defaultFilters, auth: 'ready', sort },
    { ...context(now), cli }).flatMap(group => group.accounts.map(a => a.id));
  assert.equal(results('name').length, dashboardAvailability(profiles, cli, {}).ready);
  assert.deepEqual(results('weekly-most'), [high, peer, low, unknown, failed, expired].map(a => a.id));
  assert.deepEqual(results('weekly'), [low, peer, high, unknown, failed, expired].map(a => a.id));
  cli.codex.available = false;
  assert.deepEqual(results('name'), []);
  assert.equal(dashboardAvailability(profiles, cli, {}).ready, 0);
});

test('dashboard filters compose, preserve account identity and keep matching names adjacent', t => {
  const root = temporary(t);
  const a = account(root, { name: 'Personal', provider: 'claude' });
  const b = account(root, { name: 'personal', provider: 'codex' });
  const c = account(root, { name: 'Studio', provider: 'codex' });
  c.schedule.enabled = false;
  const now = Date.now(); b.usage.updatedAt = now; c.usage.updatedAt = now;
  b.usage.windows = [{ key: 'codex:secondary:10080', label: '주간', usedPercent: 30, resetsAt: now + 2000 }];
  c.usage.windows = [{ key: 'codex:secondary:10080', label: '주간', usedPercent: 90, resetsAt: now + 1000 }];
  const accounts = [c, b, a];
  assert.deepEqual(dashboardGroups(accounts, defaultFilters, context(now)).map(g => g.accounts.map(a => a.id)), [[a.id, b.id], [c.id]]);
  assert.deepEqual(dashboardGroups(accounts, { ...defaultFilters, sort: 'reset' }, context(now)).map(g => g.accounts.map(a => a.id)), [[c.id], [b.id, a.id]]);
  assert.deepEqual(dashboardGroups(accounts, { ...defaultFilters, provider: 'codex', automation: 'off', usage: 'low' }, context(now)).flatMap(g => g.accounts.map(a => a.id)), [c.id]);
  assert.deepEqual(dashboardGroups(accounts, { ...defaultFilters, usage: 'unknown' }, context(now)).flatMap(g => g.accounts.map(a => a.id)), [a.id]);
  assert.equal(dashboardGroups(accounts, { ...defaultFilters, query: 'nothing matches' }, context(now)).length, 0);
});

test('device view preserves per-device profiles, puts Codex first and keeps a running former selection above unused profiles', t => {
  const root = temporary(t), store = new Store(root), now = Date.now();
  const claude = account(root, { name: 'A Claude', provider: 'claude' }), codex = account(root, { name: 'Z Codex', provider: 'codex' });
  const working = account(root, { name: 'Earlier Codex', provider: 'codex' }), spare = account(root, { name: 'Spare', provider: 'codex' });
  for (const a of [claude, codex, working, spare]) { a.usage.updatedAt = now; a.usage.windows = [{ key: 'codex:10080', label: '주간', usedPercent: 20, resetsAt: now + 86400000 }]; }
  store.state.accounts.push(claude, codex, working, spare); store.state.active = { codex: codex.id, claude: claude.id };
  const work = [{ id: 'cli', accountId: working.id, provider: working.provider, email: working.email, identity: working.identity, name: working.name, project: 'project', startedAt: now, state: 'running' as const }];
  const wire = localDeviceData(store.state, work, randomUUID(), 'Mac');
  const first: DeviceView = { id: wire.id, name: 'Mac', local: true, online: true, fetchedAt: now, data: wire };
  const second: DeviceView = { ...first, id: randomUUID(), name: 'Other', local: false, data: { ...wire, id: randomUUID(), accounts: [{ ...wire.accounts.find(a => a.id === codex.id)!, id: 'remote-profile', selected: false }], work: [] } };
  const empty: DeviceView = { id: randomUUID(), name: 'Empty', local: false, online: false, fetchedAt: null };
  const devices = [first, second, empty], groups = groupDeviceAccounts(devices, now), before = JSON.stringify({ devices, groups });
  const profiles = deviceProfileGroups(devices, groups, now);
  assert.deepEqual(profiles[0].active.map(r => r.member.account.id), [codex.id, working.id, claude.id]);
  assert.deepEqual(profiles[0].unselected.map(r => r.member.account.id), [spare.id]);
  assert.deepEqual(profiles[1].active, []); assert.equal(profiles[1].unselected[0].member.account.id, 'remote-profile');
  assert.deepEqual(profiles[2].active, []); assert.deepEqual(profiles[2].unselected, []);
  assert.equal(JSON.stringify({ devices, groups }), before, 'view grouping does not alter selections or shared data');
  const offline = deviceProfileGroups([{ ...first, online: false }], groupDeviceAccounts([{ ...first, online: false }], now), now)[0];
  assert.deepEqual(offline.active.map(r => r.member.account.id), [codex.id, claude.id]);
  assert.deepEqual(offline.unselected.map(r => r.member.account.id), [working.id, spare.id]);
});

test('device selection resolves only the exact current local profile and rejects detached or reauthenticated records', t => {
  const root = temporary(t), store = new Store(root), now = Date.now();
  const a = account(root, { provider: 'codex', name: 'Shared', email: 'shared@example.test', identity: 'provider-account' });
  store.state.accounts.push(a);
  const wire = localDeviceData(store.state, [], randomUUID(), 'Local');
  const device: DeviceView = { id: wire.id, name: wire.name, local: true, online: true, fetchedAt: now, data: wire };
  const member = groupDeviceAccounts([device], now)[0].members[0];
  assert.equal(localDeviceAccount(member, store.state.accounts), a);
  a.name = 'Renamed';
  assert.equal(localDeviceAccount(member, store.state.accounts), a, 'display names do not establish profile identity');
  for (const invalid of [
    { ...member, device: { ...device, local: false } },
    { ...member, account: { ...member.account, id: 'another-profile' } },
    { ...member, account: { ...member.account, provider: 'claude' as const } },
    { ...member, account: { ...member.account, identity: 'earlier-provider-account' } },
    { ...member, account: { ...member.account, email: 'earlier@example.test' } },
    { ...member, account: { ...member.account, id: `launch:${a.id}` } },
  ]) assert.equal(localDeviceAccount(invalid, store.state.accounts), undefined);
  const detached = { ...member, account: { ...member.account, id: `launch:${a.id}` } };
  assert.equal(localDeviceAccount(detached, [{ ...a, id: detached.account.id }]), undefined);
  assert.equal(localDeviceAccount(member, []), undefined);
  a.identity = 'reauthenticated-provider-account';
  const stale = deviceDashboardGroups([device], now, store.state.accounts, { codex: a.id })[0];
  assert.equal(stale.localRegistered, false);
  assert.equal(stale.members[0].account.selected, false);
});

test('local device filters and active profile placement use saved selection while remote selection remains readback', t => {
  const root = temporary(t), store = new Store(root), now = Date.now();
  const before = account(root, { provider: 'codex', name: 'Before' }), after = account(root, { provider: 'codex', name: 'After' });
  const claude = account(root, { provider: 'claude', name: 'Claude' });
  store.state.accounts.push(before, after, claude); store.state.active = { codex: before.id, claude: claude.id };
  const wire = localDeviceData(store.state, [], randomUUID(), 'Local');
  const local: DeviceView = { id: wire.id, name: wire.name, local: true, online: true, fetchedAt: now, data: wire };
  const remote: DeviceView = { ...local, local: false, id: randomUUID(), name: 'Remote' };
  store.state.active = { codex: after.id };
  const unchanged = JSON.stringify([local, remote]);
  const groups = deviceDashboardGroups([local, remote], now, store.state.accounts, store.state.active);
  assert.deepEqual(groups.flatMap(group => group.members.filter(member => member.device.local && member.account.selected).map(member => member.account.id)), [after.id]);
  assert.deepEqual(new Set(groups.flatMap(group => group.members.filter(member => !member.device.local && member.account.selected).map(member => member.account.id))), new Set([before.id, claude.id]));
  const profiles = deviceProfileGroups([local, remote], groups, now);
  assert.deepEqual(profiles[0].active.map(row => row.member.account.id), [after.id]);
  assert.deepEqual(new Set(profiles[0].unselected.map(row => row.member.account.id)), new Set([before.id, claude.id]));
  assert.equal(JSON.stringify([local, remote]), unchanged, 'local presentation leaves the exported snapshots intact');
});

test('device coupons retain unknown counts, local manual counts and stale/offline readback without summing duplicate logins', () => {
  const now = Date.now(), id = randomUUID();
  const device: DeviceView = { id, name: 'Mac', local: true, online: true, fetchedAt: now, data: { version: 1, id, name: 'Mac', at: now, accounts: [], work: [] } };
  const member = { device, work: [], account: { id: 'profile', provider: 'codex' as 'codex' | 'claude', name: 'profile', email: null, identity: null, auth: 'connected' as const, selected: true, usageAt: now, usageStatus: 'ready' as 'ready' | 'rate-limited', windows: [], resetCredits: { serverCount: 3 as number | null, manualCount: 2 } } };
  assert.deepEqual(deviceCreditSummary(member, now), { serverCount: 3, manualCount: 2 });
  member.account.resetCredits.serverCount = null;
  assert.deepEqual(deviceCreditSummary(member, now), { serverCount: null, manualCount: 2 });
  member.account.resetCredits.serverCount = 3; member.account.usageStatus = 'rate-limited';
  assert.deepEqual(deviceCreditSummary(member, now), { serverCount: null, manualCount: 2 });
  member.account.usageStatus = 'ready'; member.account.usageAt = now - 7 * 60_000;
  assert.deepEqual(deviceCreditSummary(member, now), { serverCount: null, manualCount: 2 });
  member.device.online = false; assert.equal(deviceCreditSummary(member, now), null);
  member.device.online = true; assert.equal(deviceCreditSummary(member, now + 30_001), null);
  member.account.provider = 'claude';
  assert.deepEqual(deviceCreditSummary(member, now), { serverCount: 0, manualCount: 2 });
  assert.equal(deviceCreditSummary({ ...member, account: { ...member.account, resetCredits: undefined } }, now), null);
});

test('usage read failures and stale/reset-past snapshots are unknown to the dashboard and recover on success', t => {
  const a = account(temporary(t), { provider: 'codex' }), now = Date.now();
  a.usage.updatedAt = now; a.usage.windows = [{ key: 'codex:10080', label: '주간', usedPercent: 100, resetsAt: now + 86400000 }];
  assert.equal(visibleUsageWindows(a, now).length, 1);
  a.usage.error = 'HTTP 429 Too many requests'; assert.equal(usageStatus(a, now), 'rate-limited');
  assert.equal(visibleUsageWindows(a, now).length, 0);
  assert.equal(dashboardGroups([a], { ...defaultFilters, usage: 'low' }, context(now)).length, 0);
  assert.equal(dashboardGroups([a], { ...defaultFilters, usage: 'unknown' }, context(now)).length, 1);
  a.usage.error = 'network error'; assert.equal(usageStatus(a, now), 'failed');
  delete a.usage.error; assert.equal(visibleUsageWindows(a, now).length, 1);
  assert.equal(visibleUsageWindows(a, now + 7 * 60_000).length, 0);
  a.usage.windows[0].resetsAt = now; assert.equal(visibleUsageWindows(a, now).length, 0);
});
test('recent activity says why an operation failed', context => {
  const root = temporary(context), store = new Store(root), a = account(root);
  store.commit({ accounts: [a] });
  store.log('설정을 저장했습니다.', 'success', a.id, 'saved detail');
  store.log('작업을 완료하지 못했습니다.', 'error', a.id, 'CLI 실행 파일을 찾지 못했습니다.');
  const state = { ...store.state, cliSeparation: { status: 'connected' } } as Snapshot;
  const html = renderToStaticMarkup(createElement(DashboardUpdates, { state, now: Date.now(), automation() {}, activity() {} }));
  assert.match(html, /Could not complete the operation\.<\/strong><p>CLI executable not found\.<\/p>/);
  assert.doesNotMatch(html, /saved detail/);
});
test('an account without a login asks for one instead of reporting a failed read', context => {
  const now = Date.now(), a = account(temporary(context), { provider: 'codex' });
  a.usage.updatedAt = now; a.usage.windows = [{ key: 'codex:10080', label: '주간', usedPercent: 10, resetsAt: now + 86400000 }];
  const quotas = () => accountQuotas(a, now);
  Object.assign(a, { auth: 'signed-out', authError: '로그인이 필요합니다.' }); a.usage.error = '로그인이 필요합니다.';
  assert.equal(usageStatus(a, now), 'signed-out');
  assert.deepEqual([quotas().absent.weekly, quotas().status, quotas().weekly], [t('로그인 필요'), 'signed-out', undefined]);
  delete a.usage.error; delete a.authError; a.auth = 'unknown';
  assert.equal(usageStatus(a, now), 'signed-out');
  a.authError = 'Codex를 시작하지 못했습니다.'; assert.equal(usageStatus(a, now), 'failed');
  a.auth = 'error'; assert.equal(usageStatus(a, now), 'failed');
});
test('dashboard separates manual credits from server counts and hides unconfirmed balances', t => {
  const a = account(temporary(t)), now = 1000;
  a.manualCredits = [
    { id: 'future', title: '', status: 'available', expiresAt: now + 1, source: 'manual' },
    { id: 'no-expiry', title: '', status: 'available', expiresAt: null, source: 'manual' },
    { id: 'used', title: '', status: 'used', expiresAt: null, source: 'manual' },
    { id: 'expired', title: '', status: 'expired', expiresAt: now + 1, source: 'manual' },
    { id: 'boundary', title: '', status: 'available', expiresAt: now, source: 'manual' },
    { id: 'past', title: '', status: 'available', expiresAt: 0, source: 'manual' },
  ];
  assert.deepEqual(creditCounts(a, now), { manualCount: 2, serverCount: 0 });
  a.provider = 'codex';
  assert.deepEqual(creditCounts(a, now), { manualCount: 2, serverCount: null });
  a.usage.resetCount = 3;
  a.usage.updatedAt = now;
  a.usage.credits = [{ id: 'server-detail', title: '', status: 'available', expiresAt: null, source: 'server' }];
  assert.deepEqual(creditCounts(a, now), { manualCount: 2, serverCount: 3 });
  a.pendingRedemption = { idempotencyKey: 'pending-credit' };
  assert.deepEqual(creditCounts(a, now), { manualCount: 2, serverCount: null });
  delete a.pendingRedemption;
  a.usage.resetCount = 0;
  assert.deepEqual(creditCounts(a, now), { manualCount: 2, serverCount: 0 });
  a.manualCredits = []; a.usage.resetCount = null;
  assert.deepEqual(creditCounts(a, now), { manualCount: 0, serverCount: null });
});

test('dashboard and account search normalize pasted names and email addresses alike', t => {
  const a = account(temporary(t), { name: 'Alpha', email: 'Study@example.invalid' });
  for (const query of [' Alpha ', 'Ａｌｐｈａ', ' ＳＴＵＤＹ@', '  ', 'other']) {
    const expected = query !== 'other';
    assert.equal(accountSearch(query)(a), expected);
    assert.equal(dashboardGroups([a], { ...defaultFilters, query }, context(Date.now())).length, Number(expected));
  }
});

test('resume follows latest start per account across restarts, ignores archived and login sessions', () => {
  const first: ManagedSession = { id: 'one', kind: 'work', name: 'One', accountId: 'a', provider: 'claude', state: 'idle', startedAt: 3, cwd: '/workspace', nativeId: null, transcript: null };
  const second = { ...first, id: 'two', state: 'stopped' as const, startedAt: 2 };
  const other = { ...second, id: 'other', accountId: 'b' };
  const work = recentAccountWork([first, second, other, { ...first, id: 'archived', archivedAt: 5, startedAt: 4 }, { ...first, id: 'login', kind: 'login', startedAt: 6 }]);
  assert.deepEqual([...work.values()], [first, other]);
  assert.equal(recentAccountWork([first, { ...second, startedAt: first.startedAt }]).get('a')?.id, 'two');
});

test('work that waits for an answer comes before newer work on the card and in its row', t => {
  setLocale('ko'); t.after(() => setLocale('en'));
  const root = temporary(t), a = account(root, { provider: 'claude', auth: 'connected', identity: 'me@example.test' });
  const asks: ManagedSession = { id: randomUUID(), kind: 'work', name: '승인 대기', accountId: a.id, provider: 'claude', state: 'busy', startedAt: 1, cwd: root, nativeId: null, transcript: null };
  const newer = { ...asks, id: randomUUID(), name: '나중에 시작', state: 'idle' as const, startedAt: 2 }, sessions = [asks, newer], waiting = [asks.id];
  assert.equal(latestWork(sessions)?.id, newer.id);
  assert.equal(latestWork(sessions, [], waiting)?.id, asks.id); assert.equal(recentAccountWork(sessions, [], waiting).get(a.id)?.id, asks.id);
  assert.equal(latestWork([{ ...asks, state: 'stopped' }, newer], [], waiting)?.id, newer.id, 'ended work waits for nothing');
  const state = { home: root, active: {}, accounts: [a], sessions, waitingSessions: waiting, cli: { claude: { available: true } }, cliSeparation: { status: 'connected' } } as unknown as Snapshot;
  const card = (waitingSessions: string[] | undefined, selected: string | null) => /<strong>([^<]*)<\/strong>/.exec(renderToStaticMarkup(createElement(WorkOverview, { state: { ...state, waitingSessions }, active: sessions, selected, readyOnly: false,
    toggleReady() {}, resume() {}, launch() {}, login() {}, details() {}, resets() {}, usage() {}, cliSettings() {} })))?.[1];
  assert.equal(card(undefined, newer.id), newer.name);
  assert.equal(card(waiting, newer.id), asks.name, 'even while other work is selected');
  assert.equal(card([asks.id, newer.id], asks.id), asks.name);
  const row = (waitingSessions?: string[]) => renderToStaticMarkup(createElement(DashboardAccounts, { accounts: [a], active: {}, now: Date.now(), busy: false, sessions, waitingSessions,
    select() {}, details() {}, toggle() {}, login() {}, launch() {}, resume() {} }));
  assert.match(row(waiting), new RegExp(`class="table-waiting"[^]*응답 필요`)); assert.doesNotMatch(row(), /table-waiting/);
});

test('ended work does not reconnect in an account that could not answer', t => {
  setLocale('ko'); t.after(() => setLocale('en'));
  const root = temporary(t), now = Date.now(), a = account(root, { provider: 'codex', auth: 'connected', identity: 'me@example.test' });
  const work: ManagedSession = { id: randomUUID(), kind: 'work', name: '결제 화면', accountId: a.id, provider: 'codex', state: 'stopped', startedAt: 1, cwd: root, nativeId: null, transcript: null };
  const reason = (change: Partial<typeof a> = {}, switchOperations?: Snapshot['switchOperations']) => resumeBlock(work, { accounts: [{ ...a, ...change }], switchOperations }, now);
  const usage = (usedPercent: number, updatedAt = now) => ({ usage: { ...a.usage, source: 'codex' as const, updatedAt, windows: [{ key: 'codex:secondary:10080', label: '주간', usedPercent, resetsAt: now + 60_000 }] } });
  assert.equal(reason(), undefined, 'an unread limit is no reason to hold work'); assert.equal(reason(usage(99)), undefined);
  assert.equal(reason(usage(100)), '주간 0% 남음'); assert.equal(reason(usage(100, now - 2 * USAGE_MAX_AGE)), undefined, 'an old reading may have reset');
  assert.equal(reason({ usage: { ...usage(100).usage, extraUsage: true } }), undefined, 'extra usage goes on after the limit');
  assert.equal(reason({ auth: 'signed-out' }), '로그인 연결이 필요합니다.');
  assert.equal(resumeBlock(work, { accounts: [], switchOperations: undefined }, now), '계정을 먼저 추가하세요.');
  const operation = { status: 'recovery-required', entries: [{ sessionId: work.id, phase: 'recovery-required' }] } as unknown as NonNullable<Snapshot['switchOperations']>[number];
  assert.match(reason({}, [operation])!, /계정 전환이 끝나지 않았습니다/);
});

test('an open setup guide hides only the cards that repeat its own step', t => {
  setLocale('ko'); t.after(() => setLocale('en'));
  const root = temporary(t), own = account(root, { provider: 'codex', auth: 'signed-out' });
  const other = account(root, { provider: 'codex', auth: 'connected', identity: 'other', pendingRedemption: { idempotencyKey: 'sent' } });
  const state = { home: root, active: {}, sessions: [], cli: { codex: { available: true } }, cliSeparation: { status: 'connected' } } as unknown as Snapshot;
  const cards = (accounts: Snapshot['accounts'], guide?: string) => renderToStaticMarkup(createElement(WorkOverview, { guide, state: { ...state, accounts }, active: [], selected: null, readyOnly: false,
    toggleReady() {}, resume() {}, launch() {}, login() {}, details() {}, resets() {}, usage() {}, cliSettings() {} }));
  assert.match(cards([own]), /work-launch/);
  assert.doesNotMatch(cards([own], own.id), /work-launch|class="attention"/); assert.match(cards([own], own.id), /CLI 시작 가능/);
  assert.match(cards([own, other], own.id), /class="attention"[^]*리셋 결과 1건 확인/, 'a sent redemption without a result stays in view');
});

test('resume skips work that is known to have no conversation', t => {
  setLocale('ko'); t.after(() => setLocale('en'));
  const root = temporary(t), a = account(root, { provider: 'claude', auth: 'connected', identity: 'me@example.test' });
  const used: ManagedSession = { id: randomUUID(), kind: 'work', name: '결제 화면', accountId: a.id, provider: 'claude', state: 'stopped', startedAt: 2, cwd: root, nativeId: null, transcript: null };
  const unused = { ...used, id: randomUUID(), name: '빈 작업', startedAt: 3 };
  const state = { home: root, active: {}, accounts: [a], sessions: [used, unused], cli: { claude: { available: true } }, cliSeparation: { status: 'connected' } } as unknown as Snapshot;
  const card = (emptySessions?: string[]) => renderToStaticMarkup(createElement(WorkOverview, { state: { ...state, emptySessions }, active: [], selected: null, readyOnly: false,
    toggleReady() {}, resume() {}, launch() {}, login() {}, details() {}, resets() {}, usage() {}, cliSettings() {} }));
  assert.match(card(), /<strong>빈 작업<\/strong>/, 'work that was not checked is not taken for empty');
  assert.match(card([unused.id]), /<strong>결제 화면<\/strong>/); assert.equal(recentAccountWork(state.sessions, [unused.id]).get(a.id)?.id, used.id);
  assert.doesNotMatch(card([used.id, unused.id]), /이어가기|결제 화면|빈 작업/); assert.equal(recentAccountWork(state.sessions, [used.id, unused.id]).size, 0);
  used.name = '새 작업';
  assert.ok(card([unused.id]).includes(`<strong>${root.split('/').at(-1)}</strong>`), 'unnamed work is told apart from the action that starts new work');
});

test('the cards name the limit that stops the last work and keep the number of accounts beside a long name', t => {
  setLocale('ko'); t.after(() => setLocale('en'));
  const root = temporary(t), now = Date.now(), a = account(root, { provider: 'codex', auth: 'connected', identity: 'me@example.test' });
  const work: ManagedSession = { id: randomUUID(), kind: 'work', name: '결제 화면', accountId: a.id, provider: 'codex', state: 'idle', startedAt: 1, cwd: root, nativeId: null, transcript: null };
  const state = { home: root, active: {}, accounts: [a], sessions: [work], refreshingAccountIds: [], cli: { codex: { available: true } }, cliSeparation: { status: 'connected' } } as unknown as Snapshot;
  const cards = (accounts: Snapshot['accounts'], sessions = [work]) => renderToStaticMarkup(createElement(WorkOverview, { state: { ...state, accounts, sessions }, now, active: sessions, selected: null, readyOnly: false,
    toggleReady() {}, resume() {}, launch() {}, login() {}, details() {}, resets() {}, usage() {}, cliSettings() {} }));
  const reading = (usedPercent: number) => ({ ...a, usage: { ...a.usage, source: 'codex' as const, updatedAt: now, windows: [{ key: 'codex:secondary:10080', label: '주간', usedPercent, resetsAt: now + 60_000 }] } });
  assert.match(cards([reading(100)]), /<small>입력 대기 · <span class="work-spent">주간 0% 남음<\/span> · /);
  assert.doesNotMatch(cards([reading(99)]), /work-spent/);
  const signedOut = ['회사 백엔드 플랫폼 팀 공용 계정', 'Second', 'Third'].map(name => account(root, { name, provider: 'codex', auth: 'signed-out' }));
  assert.match(cards([a, ...signedOut], []), /<span class="attention-name">회사 백엔드 플랫폼 팀 공용 계정<\/span>외 2개/);
  assert.match(cards([a, signedOut[0]], []), /<\/b>회사 백엔드 플랫폼 팀 공용 계정<\/span>/, 'one account keeps the room for its whole name');
});

test('5-hour sorting orders remaining short quota while leaving missing readings last', t => {
  const root = temporary(t), now = Date.now();
  const make = (name: string, used: number | null, provider: 'claude' | 'codex' = 'codex') => {
    const a = account(root, { name, identity: name, provider });
    if (used !== null) {
      a.usage.updatedAt = now;
      a.usage.windows = [{
        key: provider === 'claude' ? 'five_hour' : 'codex:primary:300',
        label: '5시간',
        usedPercent: used,
        resetsAt: now + 60_000,
      }];
    }
    return a;
  };
  const missing = make('A', null), low = make('B', 90), mid = make('C', 50), high = make('D', 10), claude = make('E', 5, 'claude');
  const base = dashboardGroups([missing, low, mid, high, claude], defaultFilters, { now });
  assert.deepEqual(
    sortGroupsByShort(base, 'short-most', now).flatMap(g => g.accounts.map(a => a.id)),
    [claude, high, mid, low, missing].map(a => a.id),
  );
  assert.deepEqual(
    sortGroupsByShort(base, 'short', now).flatMap(g => g.accounts.map(a => a.id)),
    [low, mid, high, claude, missing].map(a => a.id),
  );
});

test('dashboard quota cells surface failure reasons and reset urgency icons while Meter matches the quota levels', t => {
  const root = temporary(t), now = Date.now();
  setLocale('ko');
  t.after(() => setLocale('en'));
  const failed = account(root, { name: 'Failed', provider: 'codex' });
  failed.usage.error = 'HTTP 429 Too Many Requests';
  const soon = account(root, { name: 'Soon', provider: 'codex' });
  soon.usage.updatedAt = now;
  soon.usage.windows = [{ key: 'codex:primary:300', label: '5시간', usedPercent: 30, resetsAt: now + 20 * 60_000 }];
  const table = renderToStaticMarkup(createElement(DashboardAccounts, {
    accounts: [failed, soon], active: {}, now, busy: false, sessions: [],
    select() {}, details() {}, toggle() {}, login() {}, launch() {}, resume() {},
  }));
  assert.match(table, /5시간 열 정렬/);
  assert.match(table, /title="HTTP 429 Too Many Requests"/);
  assert.match(table, /class="reset-near"[^>]*><svg/);
  // A limit that resets soon is good news on the table and on the card, so nothing there may look like a warning.
  for (const minutes of [5, 40]) {
    const window = { key: 'five_hour', label: '5시간', usedPercent: 5, resetsAt: now + minutes * 60_000 };
    for (const html of [renderToStaticMarkup(createElement(Quota, { window, now })), renderToStaticMarkup(createElement(Meter, { window, label: '5시간', now }))]) {
      assert.match(html, /reset-near"/); assert.doesNotMatch(html, /danger|warning/);
      assert.equal(html.includes(renderToStaticMarkup(createElement(Icon, { name: 'alert' })).match(/<path[^>]*>/)![0]), false);
    }
  }
  for (const [used, level] of [[95, 'empty'], [70, 'low'], [50, 'good'], [30, 'good'], [5, 'full']] as const) {
    assert.equal(quotaLevel(100 - used), level);
    const html = renderToStaticMarkup(createElement(Meter, {
      window: { key: 'five_hour', label: '5시간', usedPercent: used, resetsAt: now + 3600_000 },
      label: '5시간', now,
    }));
    assert.ok(html.includes(`class="quota-${level}"`), `expected quota-${level} in ${html}`);
  }
});

test('a CLI that cannot be used is a warning in the first setup and the settings, and an unfinished check is not', t => {
  setLocale('ko');
  t.after(() => setLocale('en'));
  const notice = (reason?: string) => renderToStaticMarkup(createElement(CliState, { cli: { available: false, path: '', reason } }));
  const missing = 'CLI를 찾지 못했습니다. 설치한 뒤 다시 찾거나 실행 파일을 선택하세요.', plus = renderToStaticMarkup(createElement(Icon, { name: 'plus' }));
  const setup = (reason?: string) => renderToStaticMarkup(createElement(FirstConnection, { add() {}, act: async () => {}, settings: { claudePath: '', codexPath: '' },
    cli: { claude: { available: false, path: '', reason }, codex: { available: true, path: '/codex', version: '1.0' } } })).split('provider-setup').slice(1);
  assert.match(notice(missing), new RegExp(`class="inline-warning"><svg.*${missing}`));
  const [claude, codex] = setup(missing);
  assert.ok(claude.includes(notice(missing))); assert.equal(claude.includes(plus), false);
  assert.ok(codex.includes(plus)); assert.doesNotMatch(codex, /inline-warning/);
  const ways = (html: string) => (html.match(/aria-label="Claude Code · /g) ?? []).length;
  assert.equal(ways(claude), 2); assert.equal(ways(setup()[0]), 0);
  // The first check has no result yet, so nothing is wrong.
  assert.doesNotMatch(notice(), /inline-warning/); assert.ok(setup()[0].includes(plus));
  assert.ok(renderToStaticMarkup(createElement(GeneralSettings, { busy: false, act: async () => {}, state: {
    settings: {}, cli: { claude: { available: false, path: '', reason: missing }, codex: { available: true, path: '/codex', version: '1.0' } },
    accounts: [], skillLinks: [], cliSeparation: { status: 'connected' }, terminalIntegration: {}, home: '/home', dataDirectory: '/home/data'
  } } as never)).includes(notice(missing)));
});

test('a usage state has one color on the dashboard, the account cards and the reset credits', t => {
  const root = temporary(t), now = Date.now(), base = account(root, { provider: 'codex', auth: 'connected', identity: 'me@example.test' });
  const noop = () => {}, state = { home: root, appearance: { density: 'comfortable' }, active: {}, accounts: [], sessions: [], cli: { codex: { available: true } }, cliSeparation: { status: 'connected' } } as unknown as Snapshot;
  const tones = (html: string) => [...new Set([...html.matchAll(/class="[^"]*\b(warning|danger|inline-error|inline-warning)\b/g)].map(match => match[1].replace('inline-error', 'danger').replace('inline-warning', 'warning')))];
  for (const [change, tone] of [
    [{ usage: { ...base.usage, error: 'HTTP 429 Too Many Requests' } }, 'warning'], [{ auth: 'signed-out', authError: 'expired' }, 'warning'], [{ usage: { ...base.usage, error: 'offline' } }, 'danger'],
  ] as const) {
    const a = { ...base, ...change } as typeof base, accounts = [a];
    for (const [name, html] of Object.entries({
      dashboard: renderToStaticMarkup(createElement(DashboardAccounts, { accounts, active: {}, now, busy: false, sessions: [], select: noop, details: noop, toggle: noop, login: noop, launch: noop, resume: noop })),
      cards: renderToStaticMarkup(createElement(AccountCards, { accounts, state: { ...state, accounts }, now, filters: '', onboardingId: null, busyAccount: () => false, rememberSettings: noop, details: noop, launch: noop, switchTo: noop, fire: noop, refresh: async () => undefined })),
      credits: renderToStaticMarkup(createElement(ResetCredits, { accounts, now, busy: false, busyAccount: () => false, fire: noop, act: async () => undefined, confirm: noop, register: noop, details: noop } as never)),
    })) assert.deepEqual(tones(html), [tone], `${name}: ${JSON.stringify(change).slice(0, 80)}`);
  }
});

test('cachedDateFormat and cachedCollator cache instances by locale and options', () => {
  try {
    setLocale('en');
    const a = cachedDateFormat({ month: 'short', day: 'numeric' });
    const b = cachedDateFormat({ month: 'short', day: 'numeric' });
    const c = cachedDateFormat({ hour: '2-digit', minute: '2-digit' });
    assert.equal(a, b);
    assert.notEqual(a, c);
    const colA = cachedCollator({ numeric: true });
    const colB = cachedCollator({ numeric: true });
    assert.equal(colA, colB);
    setLocale('ko');
    const d = cachedDateFormat({ month: 'short', day: 'numeric' });
    assert.notEqual(a, d);
    const colC = cachedCollator({ numeric: true });
    assert.notEqual(colA, colC);
  } finally {
    setLocale('en');
  }
});

test('dashboard puts timezone outside summary, explains Fable, uses urgency icon class, and keeps the order of the work actions', t => {
  const root = temporary(t), now = Date.now();
  setLocale('ko');
  t.after(() => setLocale('en'));
  const runningAccount = account(root, { name: 'Alpha', provider: 'claude' });
  runningAccount.usage.updatedAt = now;
  runningAccount.usage.windows = [{ key: 'five_hour', label: '5시간', usedPercent: 30, resetsAt: now + 5 * 60_000 }];
  const stoppedAccount = account(root, { name: 'Beta', provider: 'codex' });
  const runningSession: ManagedSession = { id: 'run-1', kind: 'work', name: 'Live', accountId: runningAccount.id, provider: 'claude', state: 'idle', startedAt: now, cwd: root, nativeId: null, transcript: null };
  const stoppedSession: ManagedSession = { id: 'stop-1', kind: 'work', name: 'Old', accountId: stoppedAccount.id, provider: 'codex', state: 'stopped', startedAt: now, cwd: root, nativeId: null, transcript: null };
  const html = renderToStaticMarkup(createElement(DashboardAccounts, {
    accounts: [runningAccount, stoppedAccount], active: {}, now, busy: false,
    sessions: [runningSession, stoppedSession],
    select() {}, details() {}, toggle() {}, login() {}, launch() {}, resume() {},
  }));
  assert.ok(!/<summary[^>]*>[^]*?quota-timezone[^]*?<\/summary>/.test(html), 'timezone should be outside <summary>');
  assert.match(html, /class="quota-timezone"/);
  assert.match(html, /<th scope="col" title="[^"]*추가 한도[^"]*">[^]*?Fable[^]*?<\/th>/);
  assert.match(html, /class="icon quota-urgency-icon"/);
  const rows = html.split('<tr role="row"').slice(1);
  assert.equal(rows.length, 2);
  for (const row of rows) assert.ok(row.indexOf('이어가기') < row.indexOf('새 작업'));
  assert.deepEqual(rows.map(row => row.includes('card-primary-action')), [true, false], 'only running work is emphasized');
});

test('one lost connection or missing CLI is one alert, and each login keeps its own', t => {
  const root = temporary(t);
  const accounts = [account(root, { provider: 'claude' }), account(root, { provider: 'claude' }), account(root, { provider: 'codex' }), account(root, { provider: 'codex' })];
  const missing = 'CLI를 찾지 못했습니다. 설치한 뒤 다시 찾거나 실행 파일을 선택하세요.', signedOut = '로그인이 필요합니다.';
  const alerts = (messages: string[]) => accounts.map((a, i) => ({ id: `alert-${i}`, accountId: a.id, kind: 'usage' as const, message: messages[i], at: 1000 - i, read: false, dismissed: false }));
  const found = { available: true, path: '/cli' }, cli = { claude: found, codex: found };
  const summary = (messages: string[], status: Parameters<typeof groupNotifications>[1]['cli'] = cli) =>
    groupNotifications(alerts(messages), { accounts, cli: status }).map(group => [group.cause, group.items.map(item => item.id)]);
  assert.deepEqual(summary(accounts.map(() => serverUnreachable)), [['connection', ['alert-0', 'alert-1', 'alert-2', 'alert-3']]]);
  assert.deepEqual(summary([signedOut, signedOut, serverUnreachable, serverUnreachable]), [[undefined, ['alert-0']], [undefined, ['alert-1']], ['connection', ['alert-2', 'alert-3']]]);
  const lost = { available: false, path: '', reason: missing };
  assert.deepEqual(summary([missing, missing, missing, signedOut], { claude: lost, codex: lost }), [['cli', ['alert-0', 'alert-1']], ['cli', ['alert-2']], [undefined, ['alert-3']]]);
  // Claude Code gives no reason, so its failed checks join in one alert that does not claim a lost connection.
  assert.deepEqual(summary([claudeUnreported, claudeUnreadable, signedOut, signedOut]), [['usage', ['alert-0', 'alert-1']], [undefined, ['alert-2']], [undefined, ['alert-3']]]);
  assert.deepEqual(summary([claudeUnreported, claudeUnreadable, serverUnreachable, serverUnreachable]), [['usage', ['alert-0', 'alert-1', 'alert-2', 'alert-3']]]);
  assert.deepEqual(summary([claudeUnreported, signedOut, signedOut, signedOut])[0], [undefined, ['alert-0']]);
});

test('a state that the user can fix has one tone in the table, another device and the refresh result', t => {
  const root = temporary(t), now = Date.now(), device = { id: 'mac', name: 'Mac', local: true, online: true, fetchedAt: now } as DeviceView;
  const fresh = account(root, { auth: 'unknown' }), limited = account(root), broken = account(root);
  limited.usage = { ...limited.usage, updatedAt: now, error: 'HTTP 429 Too many requests' }; broken.usage = { ...broken.usage, updatedAt: now, error: serverUnreachable };
  const wire = localDeviceData({ ...new Store(root).state, accounts: [fresh, limited, broken] }, [], randomUUID(), 'Mac').accounts;
  const onDevice = wire.map(item => deviceUsageStatus({ ...device, data: { at: now } } as DeviceView, item, now));
  assert.deepEqual(onDevice, [fresh, limited, broken].map(a => usageStatus(a, now)));
  assert.deepEqual(onDevice.map(status => usageTone[status]), ['warning', 'warning', 'danger']);
  // A CLI that runs with a removed account did not lose a login that this app knows.
  assert.equal(deviceUsageStatus(device, { ...wire[0], id: 'launch:1' }, now), 'unknown');
  const badge = (...failed: (typeof fresh)[]) => /data-severity="(\w+)"/.exec(renderToStaticMarkup(createElement(RefreshBadge, { open() {}, accounts: failed,
    review: refreshReview({ results: failed.map(a => ({ accountId: a.id, status: 'error' as const, error: a.usage.error })) }, failed)! })))?.[1];
  assert.equal(badge(limited), 'warning'); assert.equal(badge(limited, broken), 'error');
  const start = account(root, { provider: 'codex' }); start.schedule.state = 'error';
  assert.equal(startSummary(start, now)?.tone, 'danger'); start.schedule.state = 'uncertain'; assert.equal(startSummary(start, now)?.tone, 'warning');
});

test('the refresh result drops a failure when a later check clears it', t => {
  const root = temporary(t), accounts = Array.from({ length: 4 }, () => account(root, { provider: 'codex' })), [first, second, unsaved, skipped] = accounts;
  const show = (review: ReturnType<typeof refreshReview>) => review && [review.failed, review.updated, review.rows.map(row => row.id)];
  let review = refreshReview({ results: [first, second, unsaved].map(a => ({ accountId: a.id, status: 'error' as const, error: serverUnreachable })).concat({ accountId: skipped.id, status: 'skipped', reason: 'busy' } as never) }, accounts);
  // The reply can arrive before the accounts show the failure.
  assert.equal(settleReview(review!, accounts), review);
  first.usage.error = second.usage.error = serverUnreachable;
  review = settleReview(review!, accounts); assert.deepEqual(show(review), [3, 0, accounts.map(a => a.id)]);
  delete first.usage.error; second.authError = '로그인이 필요합니다.';
  review = settleReview(review!, accounts); assert.deepEqual(show(review), [2, 1, [second.id, unsaved.id, skipped.id]]);
  assert.equal(settleReview(review!, accounts), review);
  const only = settleReview(refreshReview({ results: [{ accountId: second.id, status: 'error', error: serverUnreachable }] }, accounts)!, accounts)!;
  delete second.usage.error; delete second.authError;
  assert.equal(settleReview(only, accounts), undefined);
});
