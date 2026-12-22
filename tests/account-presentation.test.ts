import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { account, temporary } from './helpers';
import { accountEmail, accountFolderHint, accountLabel, accountLabels } from '../shared/account-label';
import { accountQuotas, pastUsage, Meter, quotaReading } from '../src/AccountUsage';
import { accountPages } from '../src/AccountPages';
import { AccountCards } from '../src/AccountCards';
import { launchAlternatives, rankLaunchAccounts } from '../src/LaunchAccounts';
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
    assert.ok(table.includes('>' + escaped + '</strong>'));
    assert.ok(card.includes('>' + escaped + '</strong>'));
    assert.ok(card.includes(`aria-valuetext="${escaped}"`));
    assert.equal(Number(/--segments:([\d.e+-]+)/.exec(table)?.[1]), (100 - used) / 10);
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
    item.usage.updatedAt = now;
    item.usage.windows = [
      ...short === null ? [] : [{ key: 'codex:primary:300', label: '5시간', usedPercent: short, resetsAt: now + 3600_000 }],
      ...weekly === null ? [] : [{ key: 'codex:secondary:10080', label: '주간', usedPercent: weekly, resetsAt: now + 7200_000 }],
    ];
    return item;
  };
  const accounts = [profile('unread', null, null), profile('spent', 100, 5), profile('weekly only', null, 50), profile('even', 30, 40), profile('week low', 10, 90)];
  const cli = { codex: { available: true, path: 'fixture' }, claude: { available: true, path: 'fixture' } };
  const state = { accounts, active: {}, cli, home: root, refreshingAccountIds: [], sessions: [], terminalIntegration: { status: 'disconnected' } } as any;
  const markup = renderToStaticMarkup(createElement(AccountCards, { accounts, state, now, sort: 'quota', filters: '', onboardingId: null, busyAccount: () => false,
    rememberSettings() {}, details() {}, launch() {}, switchTo() {}, fire() {}, refresh: async () => undefined }));
  const shown = [...markup.matchAll(/<article aria-label="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(shown, ['even', 'weekly only', 'week low', 'spent', 'unread']);
  const ranked = rankLaunchAccounts(accounts, now, cli);
  assert.deepEqual(ranked.accounts.slice(0, ranked.count).map(a => a.name), shown.filter(name => ['even', 'week low', 'spent'].includes(name)));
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
