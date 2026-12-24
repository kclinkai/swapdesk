import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { account, temporary } from './helpers';
import type { Account, UsageWindow } from '../shared/types';
import { accountEmail, accountFolderHint, accountLabel, accountLabels } from '../shared/account-label';
import { accountQuotas, pastUsage, Meter } from '../src/AccountUsage';
import { quotaReading } from '../shared/usage-windows';
import { accountPages } from '../src/AccountPages';
import { AccountCards } from '../src/AccountCards';
import { launchAlternatives, LaunchAccounts, LaunchQuota, rankLaunchAccounts } from '../src/LaunchAccounts';
import { LaunchSession } from '../src/LaunchSession';
import { DashboardAccounts, Quota } from '../src/DashboardAccounts';
import { dashboardGroups, defaultFilters } from '../src/dashboard-model';
import { distinctFrom } from '../src/DistinctText';
import { setLocale } from '../src/i18n';

test('duplicate names include the provider and stable folder even before sign-in', t => {
  const root = temporary(t);
  const a = account(root, { name: 'Team', slug: 'team' });
  const b = account(root, { name: ' ＴＥＡＭ ', slug: 'team-2' });
  const c = account(root, { name: 'Team', provider: 'codex', email: 'team@example.test' });
  const d = account(root, { name: 'Solo' });
  const accounts = [a, b, c, d], labels = accountLabels(accounts);
  assert.equal(new Set(labels.values()).size, accounts.length);
  for (const item of accounts) {
    const label = accountLabel(item, accounts);
    assert.equal(labels.get(item.id), label);
    assert.equal(label.includes(root), false);
  }
  assert.equal(labels.get(d.id), 'Solo');
  assert.match(labels.get(a.id)!, /Claude Code.*\.claude-team$/);
  assert.match(labels.get(b.id)!, /\.claude-team-2$/);
  assert.match(labels.get(c.id)!, /Codex.*team@example\.test/);
  assert.equal(accountLabels(accounts, 'provider').get(c.id), 'Team');
});

test('the narrow launch header shows differences inside long profile names without exposing a parent path', t => {
  const root = temporary(t);
  const profiles = [
    'team-press-eu-a-production-reader-only-dialog', 'team-press-eu-b-production-reader-only-dialog',
    '편집부-장편-시리즈-공동-집필', '편집부-장편-시리즈-공동-집필-2',
    'editing-long-shared-workspace', 'review-long-shared-workspace',
  ].map((slug, index) => account(root, { slug, name: index % 2 ? ' ＴＥＡＭ ' : 'Team' }));
  const hints = profiles.map(a => accountFolderHint(a, profiles));
  assert.equal(new Set(hints).size, profiles.length);
  assert.match(hints[0]!, /eu-a/);
  assert.match(hints[1]!, /eu-b/);
  assert.match(hints[3]!, /집필-2$/);
  assert.match(hints[4]!, /^editing/);
  assert.ok(hints.every(text => text && !text.includes('/')));
  const plain = account(root, { name: 'Team', slug: 'team' });
  assert.equal(accountFolderHint(plain, [...profiles, plain]), 'team');
  const codex = account(root, { name: 'Team', provider: 'codex', slug: 'team' });
  assert.equal(accountFolderHint(codex, [...profiles, codex]), undefined);
  const a = { ...profiles[0], name: 'Studio Series · Editing · 2026 / Drafts' };
  const b = { ...profiles[1], name: 'Studio Series · Review · 2026 / Drafts' };
  assert.equal(accountFolderHint(a, [a]), undefined);
  assert.notEqual(accountFolderHint(a, [a, b]), accountFolderHint(b, [a, b]));
});

test('fractional balances agree in the dashboard, card, details and low-usage filter', t => {
  const a = account(temporary(t)), now = Date.now();
  const context = { now };
  a.usage.updatedAt = now;
  for (const [used, expected] of [[100, '0%'], [99.7, '<1%'], [80, '20%'], [79.999, '>20%'], [79.7, '20.3%'], [0.01, '<100%'], [0, '100%']] as const) {
    const window = { key: 'five_hour', label: '5시간', usedPercent: used, resetsAt: now + 30000 };
    a.usage.windows = [window];
    assert.equal(quotaReading(used).percent, expected);
    assert.equal(dashboardGroups([a], { ...defaultFilters, usage: 'low' }, context).length, used >= 80 ? 1 : 0);
    const escaped = expected.replace('<', '&lt;').replace('>', '&gt;');
    const table = renderToStaticMarkup(createElement(Quota, { now, window }));
    const card = renderToStaticMarkup(createElement(Meter, { window, now, label: window.label }));
    // Color alone does not say that a limit is used up.
    assert.ok(table.includes('>' + escaped + '</strong>'));
    assert.deepEqual([table, card].map(html => /<strong[^>]*><svg/.test(html)), used >= 80 ? [true, true] : [false, false]);
    assert.ok(card.includes('>' + escaped + '</strong>'));
    assert.ok(card.includes(`aria-valuetext="${escaped}"`));
    assert.equal(Number(/--segments:([\d.e+-]+)/.exec(table)?.[1]), (100 - used) / 10);
  }
});

test('a dashboard row names every basic limit that is used up, and nothing for a limit that the account does not have', t => {
  const root = temporary(t), now = Date.now(), hour = 3600_000;
  setLocale('ko'); t.after(() => setLocale('en'));
  const five = (used: number) => ({ key: 'five_hour', label: '5시간', usedPercent: used, resetsAt: now + hour }), week = (used: number) => ({ key: 'seven_day', label: '주간', usedPercent: used, resetsAt: now + 72 * hour });
  const row = (windows: UsageWindow[], extraUsage?: true) => {
    const a = account(root, { identity: 'a' });
    a.usage = { ...a.usage, source: 'claude', updatedAt: now, windows, extraUsage };
    const html = renderToStaticMarkup(createElement(DashboardAccounts, { accounts: [a], active: {}, now, busy: false, sessions: [], select() {}, details() {}, toggle() {}, login() {}, launch() {}, resume() {} }));
    return [/<tr role="row" aria-label[^>]*?aria-description="([^"]*)"/.exec(html)?.[1], /<tr role="row"[^>]*class="[^"]*limit-exhausted/.test(html)];
  };
  assert.deepEqual(row([five(100), week(40)]), ['5시간 사용량 소진', true]);
  assert.deepEqual(row([five(100), week(100)]), ['5시간 사용량 소진 주간 사용량 소진', true]);
  assert.deepEqual(row([five(99.9), week(40)]), [undefined, false]);
  // Extra usage still answers after the limit, so the row does not stand out as one that cannot be used.
  assert.deepEqual(row([five(100), week(40)], true), ['5시간 사용량 소진', false]);
  assert.deepEqual(row([week(40)]), [undefined, false]);
});

test('a reset time in English reads as one sentence', t => {
  const now = Date.now(), minute = 60_000;
  setLocale('en'); t.after(() => setLocale('en'));
  for (const [minutes, expected] of [[20, 'Resets in 20 min'], [180, 'Resets in 3 hr'], [200, 'Resets in 3 hr 20 min'], [1440, 'Resets in 1 d'], [1560, 'Resets in 1 d 2 hr']] as const) {
    const window = { key: 'five_hour', label: '5시간', usedPercent: 10, resetsAt: now + minutes * minute };
    const time = renderToStaticMarkup(createElement(Meter, { window, now, label: window.label })).split('class="meter-time')[1];
    assert.equal(time.slice(time.indexOf('>') + 1).replace(/<[^>]*>/g, ''), expected);
  }
});

test('a missing value says whether it was never read, is old, passed its reset or is not offered', t => {
  const a = account(temporary(t)), now = Date.now(), hour = 3600_000;
  setLocale('ko'); t.after(() => setLocale('en'));
  const labels = (time = now) => { const { short, weekly, fable, absent } = accountQuotas(a, time); return [short ? '' : absent.short, weekly ? '' : absent.weekly, fable ? '' : absent.fable]; };
  assert.deepEqual(labels(), ['조회 필요', '조회 필요', '조회 필요']);
  assert.equal(pastUsage(a, now), undefined);
  const five = { key: 'five_hour', label: '5시간', usedPercent: 12, resetsAt: now + 60_000 }, week = { key: 'seven_day', label: '주간', usedPercent: 34, resetsAt: now + 72 * hour };
  a.usage = { ...a.usage, source: 'claude', updatedAt: now, windows: [five, week] };
  assert.deepEqual(labels(), ['', '', '미제공']);
  assert.equal(pastUsage(a, now), undefined);
  assert.deepEqual(labels(now + 60_001), ['리셋 시각 지남', '', '미제공']);
  assert.match(pastUsage(a, now + 60_001)!, /에 확인한 값: 5시간 88% 남음 \(리셋 시각 지남\)$/);
  assert.deepEqual(labels(now + 7 * 60_000), ['갱신 필요', '갱신 필요', '갱신 필요']);
  assert.match(pastUsage(a, now + 7 * 60_000)!, /에 확인한 값: 5시간 88% 남음 \(리셋 시각 지남\) · 주간 66% 남음$/);
  // The table keeps the last reading with its time until the limit resets, and never as the balance.
  const later = accountQuotas(a, now + 7 * 60_000);
  assert.equal(later.past.short, undefined); assert.match(later.past.weekly!, /^\S.*에 66% 남음$/); assert.equal(later.weekly, undefined);
  assert.equal(accountQuotas(a, now).past.weekly, undefined);
  assert.equal(accountQuotas({ ...a, auth: 'signed-out' }, now).past.weekly, undefined);
  assert.match(accountQuotas({ ...a, usage: { ...a.usage, error: 'HTTP 429' } }, now).past.short!, /에 88% 남음$/);
  // A response of running work says nothing about Fable.
  a.usage.source = 'claude-work';
  assert.deepEqual(labels(), ['', '', '조회 필요']);
  a.usage.error = 'offline';
  assert.deepEqual(labels(), ['조회 실패', '조회 실패', '조회 실패']);
  assert.match(renderToStaticMarkup(createElement(Quota, { now, absent: accountQuotas(a, now).absent.short })), /조회 실패/);
  a.provider = 'codex';
  assert.equal(accountQuotas(a, now).absent.fable, '해당 없음');
});

test('large account lists are bounded in the DOM without dropping search matches or separating small peer groups', t => {
  const first = account(temporary(t)), now = Date.now();
  const accounts = Array.from({ length: 500 }, (_, i) => ({ ...first, id: String(i), name: 'Team' + i }));
  const grouped = [{ key: 'A', accounts: accounts.slice(0, 23) }, { key: 'B', accounts: accounts.slice(23, 25) }, { key: 'C', accounts: accounts.slice(25) }];
  const pages = accountPages(grouped);
  assert.equal(pages[0].end, 23);
  assert.equal(pages[1].groups[0].accounts.length, 2);
  assert.ok(pages.every(page => page.end - page.start <= 24));
  assert.deepEqual(pages.flatMap(page => page.groups.flatMap(group => group.accounts.map(a => a.id))), accounts.map(a => a.id));
  const results = dashboardGroups(accounts, { ...defaultFilters, query: 'Team499' }, { now });
  assert.equal(accountPages(results)[0].groups[0].accounts[0].id, '499');
  const dashboard = renderToStaticMarkup(createElement(DashboardAccounts, {
    accounts, active: {}, now, busy: false, sessions: [],
    select() {}, details() {}, toggle() {}, login() {}, launch() {}, resume() {},
  }));
  assert.equal((dashboard.match(/<tr role="row"/g) ?? []).length, 24);
  assert.match(dashboard, /481–500 \/ 500/);
});

test('the Claude-only Fable column uses the whole result, including accounts on later pages', t => {
  const home = temporary(t);
  const codex = account(home, { provider: 'codex' });
  const accounts = Array.from({ length: 24 }, (_, i) => ({ ...codex, id: String(i), name: 'A' + i }));
  const table = () => renderToStaticMarkup(createElement(DashboardAccounts, {
    accounts, active: {}, now: Date.now(), busy: false, sessions: [],
    select() {}, details() {}, toggle() {}, login() {}, launch() {}, resume() {},
  }));
  const onlyCodex = table();
  assert.doesNotMatch(onlyCodex, /table-fable|>Fable</);
  assert.equal((onlyCodex.match(/<col class=/g) ?? []).length, 7);
  accounts.push(account(home, { name: 'Z', provider: 'claude', slug: 'z' }));
  const mixed = table();
  assert.match(mixed, />Fable</);
  assert.equal((mixed.match(/table-fable/g) ?? []).length, 24);
  assert.equal((mixed.match(/<col class=/g) ?? []).length, 8);
});

test('session comparison ranks the tighter current limit and preserves the order of ineligible or incomplete readings', t => {
  const home = temporary(t), now = Date.now();
  const profile = (name: string, short: number, weekly: number, provider: 'claude' | 'codex' = 'codex') => {
    const item = account(home, { provider, name, identity: name });
    item.usage.updatedAt = now;
    item.usage.windows = [
      { key: provider === 'codex' ? 'codex:primary:60' : 'five_hour', label: 'short', usedPercent: short, resetsAt: now + 500 },
      { key: provider === 'codex' ? 'codex:secondary:1440' : 'seven_day', label: 'long', usedPercent: weekly, resetsAt: null },
    ];
    return item;
  };
  const stale = profile('stale', 0, 0); stale.usage.updatedAt = now - 3600_000;
  const partial = profile('partial', 2, 0); partial.usage.windows.pop();
  const blocked = profile('blocked', 1, 2); blocked.usage.codexAccess = { accountId: null, ordinaryUsageAllowed: false, rateLimitReachedType: null, spendControlReached: false };
  const limited = profile('limited', 0, 0); limited.usage.error = 'HTTP 429';
  const first = profile('first', 40, 30, 'claude');
  first.usage.windows.push({ key: 'seven_day_fable', label: 'Fable', usedPercent: 100, resetsAt: null });
  const tie = profile('tie', 37, 40);
  const list = [stale, profile('low', 5, 90), partial, blocked, first, limited, tie, profile('lower', 92.2, 8)];
  const order = list.map(a => a.id);
  const result = rankLaunchAccounts(list, now);
  assert.equal(result.count, 4);
  assert.deepEqual(result.accounts.map(a => a.name), ['first', 'tie', 'low', 'lower', 'stale', 'partial', 'blocked', 'limited']);
  assert.deepEqual(list.map(a => a.id), order);
  const expired = rankLaunchAccounts(list, now + 500);
  assert.equal(expired.count, 0);
  assert.deepEqual(expired.accounts, list);
});

test('account cards sorted by remaining usage follow the basic limit that runs out first', t => {
  const root = temporary(t), now = Date.now();
  const profile = (name: string, short: number | null, weekly: number | null) => {
    const item = account(root, { provider: 'codex', name, identity: name });
    item.usage.source = 'codex'; item.usage.updatedAt = now;
    item.usage.windows = [
      ...short === null ? [] : [{ key: 'codex:primary:300', label: '5시간', usedPercent: short, resetsAt: now + 3600_000 }],
      ...weekly === null ? [] : [{ key: 'codex:secondary:10080', label: '주간', usedPercent: weekly, resetsAt: now + 7200_000 }],
    ];
    return item;
  };
  const accounts = [profile('unread', null, null), profile('spent', 100, 5), profile('weekly only', null, 50), profile('even', 30, 40), profile('week low', 10, 90)];
  const cli = { codex: { available: true, path: 'fixture' }, claude: { available: true, path: 'fixture' } };
  const state = { accounts, active: {}, appearance: { density: 'comfortable' }, cli, home: root, refreshingAccountIds: [], sessions: [], terminalIntegration: { status: 'disconnected' } } as any;
  const markup = renderToStaticMarkup(createElement(AccountCards, { accounts, state, now, sort: 'quota', filters: '', onboardingId: null, busyAccount: () => false,
    rememberSettings() {}, details() {}, launch() {}, switchTo() {}, fire() {}, refresh: async () => undefined }));
  const shown = [...markup.matchAll(/<article aria-label="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(shown, ['even', 'weekly only', 'week low', 'spent', 'unread']);
  const ranked = rankLaunchAccounts(accounts, now, cli);
  assert.deepEqual(ranked.accounts.slice(0, ranked.count).map(a => a.name), shown.filter(name => name !== 'unread'));
});

test('an account card counts down to the renewal date that was entered in another time zone', t => {
  setLocale('ko'); t.after(() => setLocale('en'));
  const root = temporary(t), cli = { codex: { available: true, path: 'fixture' }, claude: { available: true, path: 'fixture' } };
  const badge = (zone: string, now: Date) => {
    const accounts = [account(root, { renewalAt: Date.parse(`2027-01-31T23:59:00${zone}`) })];
    const state = { accounts, active: {}, appearance: { density: 'comfortable' }, cli, home: root, refreshingAccountIds: [], sessions: [], terminalIntegration: { status: 'disconnected' } } as any;
    return renderToStaticMarkup(createElement(AccountCards, { accounts, state, now: now.getTime(), filters: '', onboardingId: null, busyAccount: () => false,
      rememberSettings() {}, details() {}, launch() {}, switchTo() {}, fire() {}, refresh: async () => undefined }));
  };
  for (const zone of ['+09:00', '+08:00', '+00:00', '-08:00']) {
    assert.match(badge(zone, new Date(2027, 0, 29, 0, 1)), /title="구독 갱신일 · 수동 기록 · 2027\. 1\. 31\.">.*>D-2</, zone);
    assert.match(badge(zone, new Date(2027, 0, 31, 23, 58)), />오늘 갱신</, zone);
    assert.match(badge(zone, new Date(2027, 1, 1, 0, 1)), />갱신일 지남</, zone);
  }
});

test('accounts without a 5-hour limit are compared by the limits their provider gives, and unconfirmed ones stay behind', t => {
  const root = temporary(t), now = Date.now(), hour = 3600_000;
  const cli = { codex: { available: true, path: 'fixture' }, claude: { available: true, path: 'fixture' } };
  const five = (used: number, resetsAt = now + hour) => ({ key: 'five_hour', label: '5시간', usedPercent: used, resetsAt });
  const week = (used: number) => ({ key: 'seven_day', label: '주간', usedPercent: used, resetsAt: now + 72 * hour });
  const profile = (name: string, windows: UsageWindow[], usage: Partial<Account['usage']> = {}) =>
    account(root, { name, identity: name, usage: { ...account(root).usage, source: 'claude', updatedAt: now, windows, ...usage } });
  const spent = profile('week 0%', [week(100)]), good = profile('week 90%', [week(10)]), both = profile('both 1%', [five(10), week(99)]);
  const unconfirmed = [
    profile('a failed check', [week(0)], { error: 'offline' }),
    profile('an old check', [week(0)], { updatedAt: now - hour }),
    profile('a passed reset', [five(50, now), week(0)]),
    profile('a response of running work', [five(0)], { source: 'claude-work' }),
    // A used-up limit that a report leaves out is not known to be available again.
    profile('a used-up limit that disappeared', [week(0)], { unreportedExhausted: [five(100)] }),
  ];
  const accounts = [...unconfirmed, spent, both, good], names = (list: Account[]) => list.map(item => item.name);
  const ranked = rankLaunchAccounts(accounts, now, cli);
  assert.equal(ranked.count, 3);
  assert.deepEqual(names(ranked.accounts), ['week 90%', 'both 1%', 'week 0%', ...names(unconfirmed)]);
  const alternatives = (selected: Account, list = accounts) => launchAlternatives(selected, list, now, cli, () => false);
  for (const selected of [spent, both, profile('five 0%', [five(100), week(5)])]) assert.deepEqual(names(alternatives(selected)!.peers), ['week 90%']);
  assert.equal(accountQuotas(spent, now).absent.short, 'No 5-hour limit');
  assert.equal(accountQuotas(unconfirmed[4], now).absent.short, 'Check needed');
  // Codex can also give one limit. Its plans differ in the length of their limits, so an alternative needs the same ones.
  const codex = (name: string, windows: UsageWindow[]) => account(root, { provider: 'codex', name, identity: name, usage: { ...account(root).usage, source: 'codex', updatedAt: now, windows } });
  const main = (role: string, minutes: number, used: number) => ({ key: `codex:${role}:${minutes}`, label: String(minutes), usedPercent: used, resetsAt: now + hour });
  const low = codex('low', [main('primary', 10080, 100)]), high = codex('high', [main('primary', 10080, 10)]), two = codex('two', [main('primary', 300, 0), main('secondary', 10080, 0)]);
  assert.deepEqual(names(rankLaunchAccounts([low, high, two], now, cli).accounts), ['two', 'high', 'low']);
  assert.deepEqual(names(alternatives(low, [low, two, high])!.peers), ['high']);
});

test('an account card leaves out schedules and reset notes that have no value', t => {
  const root = temporary(t), now = Date.now(); setLocale('ko'); t.after(() => setLocale('en'));
  const a = account(root, { identity: 'a', auth: 'connected', subscription: true, usage: { ...account(root).usage, source: 'claude', updatedAt: now, windows: [{ key: 'five_hour', label: '5시간', usedPercent: 40, resetsAt: now + 3600_000 }] } });
  const card = () => renderToStaticMarkup(createElement(AccountCards, { accounts: [a], now, filters: '', onboardingId: null, busyAccount: () => false,
    state: { home: root, active: {}, accounts: [a], appearance: { density: 'comfortable' }, cli: { claude: { available: true }, codex: { available: true } } } as never,
    rememberSettings() {}, details() {}, launch() {}, switchTo() {}, fire() {}, refresh: async () => undefined }));
  Object.assign(a.schedule, { enabled: false, state: 'off', nextRunAt: null });
  assert.doesNotMatch(card(), /card-meta/);
  a.manualCredits = [{ id: 'note', title: '', status: 'available', expiresAt: null, source: 'manual' }];
  assert.match(card(), /card-meta.*리셋권 메모 1개/); assert.doesNotMatch(card(), /자동 개시/);
  a.manualCredits = []; Object.assign(a.schedule, { enabled: true, state: 'scheduled', nextRunAt: now + 3600_000 });
  assert.match(card(), /card-meta.*자동 개시 /); assert.doesNotMatch(card(), /리셋권 메모/);
});

test('an account without a 5-hour limit says so in plain words, never as a problem, and only when the report left it out', t => {
  const root = temporary(t), now = Date.now(); setLocale('ko'); t.after(() => setLocale('en'));
  const cli = { codex: { available: true, path: 'fixture' }, claude: { available: true, path: 'fixture' } };
  const a = account(root, { identity: 'a', usage: { ...account(root).usage, source: 'claude', updatedAt: now, windows: [{ key: 'seven_day', label: '주간', usedPercent: 40, resetsAt: now + 72 * 3600_000 }] } });
  const other = account(root, { name: 'Other', identity: 'b', usage: a.usage });
  const idle = { select() {}, details() {}, toggle() {}, login() {}, launch() {}, resume() {} };
  const views = () => [
    renderToStaticMarkup(createElement(LaunchQuota, { account: a, now })),
    renderToStaticMarkup(createElement(DashboardAccounts, { accounts: [a, other], active: {}, now, busy: false, sessions: [], ...idle })),
    renderToStaticMarkup(createElement(LaunchAccounts, { accounts: [a, other], labels: new Map(), cli, now, current: a.id, home: root, cancel() {}, choose() {} } as never)),
  ];
  const [selected, table, list] = views();
  assert.match(selected, /<button type="button" class="limit-hint-btn" aria-label="5시간 · 안내"[^>]*>.*role="tooltip"[^>]*>이 계정에는 5시간 한도가 없습니다\./);
  assert.match(table, /aria-label="5시간 · 안내".*role="tooltip"[^>]*>5시간 한도가 없는 계정은 있는 한도만 표시하고 비교합니다\./);
  // The list moves between its choices with the arrow keys, so it has no other buttons.
  assert.doesNotMatch(list, /limit-hint-btn/);
  for (const view of [selected, list]) assert.match(view, /<em>5시간 한도 없음<\/em>/);
  assert.match(table, /<span class="table-unknown">5시간 한도 없음<\/span>/);
  for (const view of [selected, table, list]) assert.doesNotMatch(view, /danger|warning|inline-error|quota-urgency-icon/);
  for (const usage of [{ ...a.usage, error: 'offline' }, { ...a.usage, windows: [{ key: 'five_hour', label: '5시간', usedPercent: 1, resetsAt: now + 1000 }, ...a.usage.windows] }]) {
    a.usage = other.usage = usage;
    for (const view of views()) assert.doesNotMatch(view, /5시간 · 안내|5시간 한도 없음/);
  }
});

test('the filter for unread weekly limits leaves out accounts whose provider gives none', t => {
  const root = temporary(t), now = Date.now(), read = { ...account(root).usage, source: 'codex' as const, updatedAt: now };
  const monthly = account(root, { provider: 'codex', name: 'Monthly', usage: { ...read, windows: [{ key: 'codex:primary:43200', label: '720시간', usedPercent: 5, resetsAt: now + 1000 }] } });
  const failed = account(root, { provider: 'codex', name: 'Failed', usage: { ...read, error: 'offline' } });
  assert.deepEqual(dashboardGroups([monthly, failed], { ...defaultFilters, usage: 'unknown' }, { now }).map(group => group.key), ['failed']);
});

test('low balance in a new session offers other eligible logins for the same provider and periods only', t => {
  const root = temporary(t), now = Date.now();
  const cli = { codex: { available: true, path: 'fixture' }, claude: { available: true, path: 'fixture' } };
  const profile = (identity: string, used: number) => {
    const item = account(root, { provider: 'codex', identity, name: 'Team' });
    item.usage = { ...item.usage, source: 'codex', updatedAt: now, windows: [
      { key: 'codex:primary:60', label: '1시간', usedPercent: used, resetsAt: now + 1000 },
      { key: 'codex:secondary:1440', label: '24시간', usedPercent: 10, resetsAt: now + 2000 },
    ] };
    return item;
  };
  const selected = profile('current', 80), first = profile('first', 22), next = profile('next', 12);
  const list = [selected, first, next, profile('current', 1), profile('also low', 80)];
  const compare = () => launchAlternatives(selected, list, now, cli, id => id === first.id);
  const before = structuredClone(list);
  assert.deepEqual(compare()?.peers, [next]);
  assert.equal(compare()?.best.short, next.usage.windows[0]);
  assert.deepEqual(list, before);
  for (const change of [
    (p: typeof next) => { p.usage.updatedAt = null; },
    (p: typeof next) => { p.usage.updatedAt = now - 3600_000; },
    (p: typeof next) => { p.usage.windows[1].resetsAt = now; },
    (p: typeof next) => { p.usage.windows[0].resetsAt = null; },
    (p: typeof next) => { p.usage.windows.pop(); },
    (p: typeof next) => { p.usage.windows[1].key = 'codex:secondary:10080'; },
    (p: typeof next) => { p.usage.error = 'offline'; },
    (p: typeof next) => { p.usage.windows[0].usedPercent = -1; },
    (p: typeof next) => { p.pendingRedemption = { idempotencyKey: 'pending' }; },
    (p: typeof next) => { p.usage.source = 'manual'; },
    (p: typeof next) => { p.subscription = false; },
    (p: typeof next) => { p.provider = 'claude'; },
  ]) {
    list[2] = structuredClone(next);
    change(list[2]);
    assert.equal(compare(), undefined);
  }
  list[2] = next;
  selected.usage.windows[0].usedPercent = 79.99;
  assert.equal(compare(), undefined);
  selected.usage.windows[0].usedPercent = 100;
  assert.equal(compare()?.current.used, 100);
  selected.usage.windows[0].resetsAt = now;
  assert.equal(compare(), undefined);
});

test('the link to other accounts names the first one with its remaining limits', t => {
  const root = temporary(t), now = Date.now(); setLocale('ko'); t.after(() => setLocale('en'));
  const profile = (name: string, used: number) => account(root, { name, identity: name, usage: { ...account(root).usage, source: 'claude', updatedAt: now, windows: [{ key: 'seven_day', label: '주간', usedPercent: used, resetsAt: now + 1000 }] } });
  const accounts = [profile('회사', 100), profile('예비', 60), profile('개인', 12)], cli = { codex: { available: true, path: 'fixture' }, claude: { available: true, path: 'fixture' } };
  const markup = renderToStaticMarkup(createElement(LaunchSession, { accounts, initial: accounts[0].id, home: root, close() {}, busyAccount: () => false, act: async () => {},
    recentProjects: [], folderAccounts: [], cli, now, settings: {}, terminalIntegration: undefined } as never));
  assert.match(markup, /다른 Claude Code 계정 비교<\/strong><span>첫 후보 · 개인 · 주간 88% 남음</);
});

test('Claude comparisons use only the two main limits', t => {
  const root = temporary(t), now = Date.now();
  const selected = account(root, { identity: 'selected' }), other = account(root, { identity: 'other' });
  for (const row of [selected, other]) row.usage = { ...row.usage, source: 'claude', updatedAt: now, windows: [
    { key: 'five_hour', label: '5시간', usedPercent: 25, resetsAt: now + 1000 },
    { key: 'seven_day', label: '주간', usedPercent: 30, resetsAt: now + 1000 },
    { key: 'seven_day_fable', label: 'Fable', usedPercent: 100, resetsAt: now + 1000 },
  ] };
  const cli = { codex: { available: true, path: 'fixture' }, claude: { available: true, path: 'fixture' } };
  const compare = () => launchAlternatives(selected, [selected, other], now, cli, () => false);
  assert.equal(compare(), undefined);
  selected.usage.windows[1].usedPercent = 96;
  assert.equal(compare()?.best.used, 30);
});

test('an organization name appears only where it tells accounts with the same email apart', t => {
  const root = temporary(t), email = 'same@example.test';
  const profile = (id: string, name: string | null, overrides = {}) => account(root, { email, identity: email, organization: { id, name }, ...overrides });
  const company = profile('company', 'Company Team'), personal = profile('personal', 'Personal', { email: 'Same@example.test' });
  const shown = (...accounts: Parameters<typeof accountEmail>[0][]) => accounts.map(item => accountEmail(item, accounts));
  assert.deepEqual(shown(company, personal), ['Company Team · same@example.test', 'Personal · Same@example.test']);
  assert.deepEqual(shown(company, account(root, { email })), ['Company Team · same@example.test', email]);
  assert.deepEqual(shown(company, profile('unnamed', null)), ['Company Team · same@example.test', email]);
  assert.deepEqual(shown(company, profile('company', 'Company Team')), [email, email]);
  assert.deepEqual(shown(company, account(root, { provider: 'codex', email })), [email, email]);
  assert.deepEqual(shown(company, account(root, { email: 'other@example.test' }), account(root)), [email, 'other@example.test', null]);
});

test('labels of accounts with one name and email include the organization', t => {
  const root = temporary(t), email = 'same@example.test';
  const profile = (slug: string, organization: string) => account(root, { name: 'work', slug, email, organization: { id: slug, name: organization } });
  const korea = profile('work', 'Company Korea'), japan = profile('work-2', 'Company Japan');
  const expected = ['work · Claude Code · Company Korea · same@example.test · .claude-work', 'work · Claude Code · Company Japan · same@example.test · .claude-work-2'];
  assert.deepEqual([...accountLabels([korea, japan]).values()], expected);
  assert.deepEqual([korea, japan].map(item => accountLabel(item, [korea, japan])), expected);
});

test('a name is cut before the word that tells it from similar names', () => {
  const shown = (...names: string[]) => names.map(name => { const from = distinctFrom(name, names); return from === undefined ? null : name.slice(from); });
  assert.deepEqual(shown('Engineering Platform Account Alpha', 'Engineering Platform Account Beta', 'Personal'), ['Alpha', 'Beta', null]);
  assert.deepEqual(shown('회사 공용 계정 (2026년 3분기까지)', '회사 공용 계정 (2026년 4분기까지)', '회사 공용 계정 (2026년 4분기까지)'), ['3분기까지)', '4분기까지)', '4분기까지)']);
  assert.deepEqual(shown('Shared account', 'Shared account 2'), ['account', 'account 2']);
  // Short or whole matches have nothing to protect.
  assert.deepEqual(shown('work', 'work 2', 'Same long account', 'Same long account'), [null, null, null, null]);
  // A long word is divided at the difference, never inside one visible character.
  assert.deepEqual(shown('billingserviceaccountnorth', 'billingserviceaccountsouth'), ['north', 'south']);
  assert.deepEqual(shown('billingserviceaccount👩‍💻', 'billingserviceaccount👩‍🔬'), ['👩‍💻', '👩‍🔬']);
});

test('another organization with the same email is offered when the selected one runs low', t => {
  const root = temporary(t), now = Date.now(), email = 'same@example.test';
  const profile = (used: number, organization?: string) => {
    const item = account(root, { email, identity: email, ...(organization ? { organization: { id: organization, name: null } } : {}) });
    item.usage = { ...item.usage, source: 'claude', updatedAt: now, windows: [
      { key: 'five_hour', label: '5시간', usedPercent: used, resetsAt: now + 1000 }, { key: 'seven_day', label: '주간', usedPercent: used, resetsAt: now + 1000 },
    ] };
    return item;
  };
  const cli = { codex: { available: true, path: 'fixture' }, claude: { available: true, path: 'fixture' } };
  const selected = profile(90, 'company'), personal = profile(10, 'personal');
  const list = [selected, personal, profile(5, 'company'), profile(5)];
  assert.deepEqual(launchAlternatives(selected, list, now, cli, () => false)?.peers, [personal]);
});
