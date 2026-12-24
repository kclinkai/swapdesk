import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { randomUUID } from 'node:crypto';
import { mountedSessionIds, reconcileSessionConfirmation, sessionSearchText, SessionWorkspace } from '../src/SessionWorkspace';
import { ActivityPanel } from '../src/ActivityPanel';
import { LoginSession } from '../src/LoginSession';
import { isWorkMarker, sessionDisplayName, sessionLabel, workIdMatcher, workMarkerIds, workMarkers } from '../src/session-label';
import { displayPath, projectChoices, setShownHome } from '../shared/display-path';
import { Onboarding } from '../src/Onboarding';
import { Button } from '../src/Button';
import { SwitchPanel } from '../src/SwitchPanel';
import { UnfinishedSwitches } from '../src/DashboardOverview';
import { RunningWork } from '../src/RunningWork';
import { displayMessage, formatLastUsed, setLocale } from '../src/i18n';
import { dashboardAvailability } from '../src/dashboard-model';
import { systemErrorMessage } from '../electron/system-error';
import { accountLabels, sameLogins } from '../shared/account-label';
import { stopBackgroundCommand } from '../shared/background-work';
import { setEmailsHidden } from '../shared/email-display';
import { projectUnavailable } from '../shared/operation-error';
import type { Account, ManagedSession, Snapshot, SwitchOperation, SwitchProgress, SwitchStage } from '../shared/types';
import { account, temporary } from './helpers';

test('the abbreviated home is a directory prefix and never part of another path', () => {
  const home = '/Users/example';
  assert.equal(displayPath(home, home), '~');
  assert.equal(displayPath(home + '/Work', home), '~/Work');
  for (const path of [home + '-two/Work', '/Volumes/Backup' + home, '/Users/Example/Work']) {
    assert.equal(displayPath(path, home), path);
  }
});

test('messages and activity shorten the home folder, and leave commands and other folders as they are', t => {
  const home = '/Users/example';
  t.after(() => { setShownHome(''); setLocale('ko'); });
  setShownHome(home);
  const denied = systemErrorMessage(Object.assign(new Error('denied'), { code: 'EACCES', path: `${home}/.claude-work` }))!;
  for (const locale of ['ko', 'en', 'zh-CN'] as const) {
    setLocale(locale);
    assert.match(displayMessage(denied), /[ ：]~\/\.claude-work$/);
    assert.match(displayMessage(`Work · Codex · ${home}/.codex-work 계정에서 리셋권 1개를 사용합니다.`), / ~\/\.codex-work/);
  }
  setLocale('ko');
  assert.equal(displayMessage(`shop: ${home}/dev/my shop\nhome: ${home}`), 'shop: ~/dev/my shop\nhome: ~');
  const command = stopBackgroundCommand({ directory: `${home}/.claude-work` }, 'job', { home, terminalIntegration: { installed: false, shells: [], defaultShell: 'zsh', bin: '' } } as unknown as Snapshot);
  assert.match(command, /CLAUDE_CONFIG_DIR='\/Users\/example\/\.claude-work'/);
  assert.equal(displayMessage(`EXDEV: cross-device link, rename '${home}/a b' -> '${home}/c'`), "EXDEV: cross-device link, rename '~/a b' -> '~/c'");
  for (const text of [command, `PATH=${home}/bin:${home}/go`, `위치: ${home}-two/Work`, `위치: /Volumes/Backup${home}/Work`]) {
    assert.equal(displayMessage(text), text);
  }
  const activities = [['작업의 계정을 전환했습니다.', 'success', `shop: ${home}/dev/shop`], ['계정을 추가했습니다.', 'success', `${home}/.claude-work`]]
    .map(([title, level, detail]) => ({ id: randomUUID(), at: 1, title, level, detail }) as Snapshot['activities'][number]);
  const shown = renderToStaticMarkup(createElement(ActivityPanel, { accounts: [], activities, visible: true, details: () => {} }));
  assert.match(shown, /shop: ~\/dev\/shop<\/p>/);
  assert.match(shown, /<code title="\/Users\/example\/\.claude-work">~\/\.claude-work<\/code><\/p>/);
});

test('recent project choices show only the parents needed to distinguish folders without changing targets', () => {
  const home = '/Users/example';
  const folders = [home + '/서쪽  팀/Apps/Project', '/Volumes/동쪽/Apps/Project', home + '/Project',
    '/Project', '/Apps/Project', '/', home, '/Volumes/example', '/Volumes/Other'];
  const choices = projectChoices(folders.map(cwd => ({ cwd })), home);
  assert.deepEqual(choices.map(choice => choice.cwd), folders);
  assert.deepEqual(choices.map(choice => [choice.name, choice.parent]), [
    ['Project', '서쪽  팀/Apps'], ['Project', '동쪽/Apps'], ['Project', '~'], ['Project', '/'],
    ['Project', '/Apps'], ['/', undefined], ['example', 'Users'], ['example', 'Volumes'], ['Other', undefined],
  ]);
});

test('long repeated project paths keep a distinct visible parent and their exact target', () => {
  const shared = '/Studio/장편 시리즈/작업용 공통 폴더/Cloud/Current';
  const folders = ['/north', '/south', ''].map(team => ({ cwd: team + shared + '/Atlas' }));
  const choices = projectChoices(folders, '/home');
  assert.deepEqual(choices.map(c => c.parent), ['north/…', 'south/…', '/…']);
  assert.deepEqual(choices.map(c => c.cwd), folders.map(c => c.cwd));
  const repeated = ['/one', '/two'].flatMap(prefix => ['/north', '/south'].map(team => ({
    cwd: team + prefix + shared + '/Atlas',
  })));
  const colliding = projectChoices(repeated, '/home');
  assert.deepEqual(colliding.map(c => c.parent), ['north/one/…', 'south/one/…', 'north/two/…', 'south/two/…']);
});

test('abbreviated folder labels distinguish long names, long parents and literal ellipses', () => {
  const family = '👩🏾‍💻', group = family.repeat(32);
  const names = ['east', 'west'].map(direction => group + direction + group);
  const literal = 'a'.repeat(12) + '…' + 'z'.repeat(12);
  const paths = [...names.map(name => '/work/' + name), ...names.map(name => '/work/' + name + '/Atlas'),
    '/' + literal, '/' + 'a'.repeat(12) + 'extra-project' + 'z'.repeat(12)];
  const choices = projectChoices(paths.map(cwd => ({ cwd })), '/home');
  assert.deepEqual(choices.map(c => c.cwd), paths);
  for (const [index, direction] of ['east', 'west'].entries()) {
    const label = choices[index].name;
    assert.ok(label.includes(direction));
    assert.equal(label, choices[index + 2].parent);
    assert.equal(label.replaceAll(family, '').replaceAll('…', ''), direction);
    assert.ok(label.length < names[index].length);
  }
  assert.equal(choices[4].name, literal);
  assert.notEqual(choices[5].name, literal);
});

function setup(t: Parameters<typeof temporary>[0]) {
  setLocale('ko');
  t.after(() => setLocale('en'));
  const root = temporary(t);
  const source = account(root, { provider: 'codex', name: 'Source' });
  const target = account(root, { provider: 'codex', name: 'Target' });
  const session: ManagedSession = { id: randomUUID(), accountId: source.id, provider: 'codex', kind: 'work', name: 'Current work', cwd: root, startedAt: 0, state: 'idle', nativeId: null, transcript: null };
  const state = {
    home: root, active: {}, accounts: [source, target], sessions: [session], terminalGenerations: { [session.id]: 1 },
    appearance: { digest: 'owned' }, cliSeparation: { status: 'connected' }, terminalIntegration: { installed: false }, cli: { codex: { available: true } },
  } as Snapshot;
  const panel = () => renderToStaticMarkup(createElement(SwitchPanel, { state, target, busy: false, act: async () => {}, close() {} }));
  const workspace = () => renderToStaticMarkup(createElement(SessionWorkspace, {
    state, busy: false, selectedSession: session.id, act: async () => {}, screenReaderMode: false,
    startReason: displayMessage(dashboardAvailability(state.accounts, state.cli, state.active).startReason),
    select() {}, launch() {}, openPast() {}, addAccount() {}, openAccounts() {}, openCliSettings() {}, details() {}, switchWork() {},
  }));
  return { source, target, session, state, panel, workspace };
}

test('ended sessions with the same account and project keep distinct task markers in the list and target', t => {
  const { session, state, workspace } = setup(t);
  session.state = 'stopped';
  session.id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const other: ManagedSession = { ...session, id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' };
  state.sessions.push(other);
  const html = workspace();
  for (const task of [session, other]) assert.ok(html.includes(`<code class="work-id">#${task.id.slice(-8)}</code>`));
  assert.ok(html.includes(`<span>${session.name}</span> <code class="work-id">#${session.id.slice(-8)}</code></strong>`));
  other.id = other.id.slice(0, -8) + session.id.slice(-8);
  for (const task of [session, other]) assert.ok(workspace().includes(`<code class="work-id">#${task.id}</code>`));
});

test('ended work without a conversation offers new work instead of a reconnect that cannot succeed', t => {
  const { source, session, state, workspace } = setup(t), reconnect = () => workspace().match(/<button[^>]*><span>이어가기<\/span>/)![0];
  source.identity = 'me@example.test'; Object.assign(session, { state: 'stopped', nativeId: randomUUID() });
  assert.doesNotMatch(reconnect(), /disabled/); assert.match(workspace(), /원본 대화 이어가기 명령 복사/); assert.doesNotMatch(workspace(), /이어갈 대화가 없습니다/);
  state.emptySessions = [session.id];
  assert.match(reconnect(), /disabled/); assert.doesNotMatch(workspace(), /원본 대화 이어가기 명령 복사/);
  assert.match(workspace(), /<p class="form-help">이어갈 대화가 없습니다\. 새 작업을 시작하세요\.<\/p>/);
});

test('every phrase shown on a work row finds that work', t => {
  const { source, target, session, state, workspace } = setup(t), now = Date.now(), day = 86_400_000;
  target.name = source.name;
  const claude = account(state.home, { provider: 'claude', name: 'Writer', email: 'writer@example.test' });
  state.accounts.push(claude);
  state.cli.claude = { available: true, path: 'fixture' };
  const work = (patch: Partial<ManagedSession>): ManagedSession => ({ ...session, id: randomUUID(), state: 'stopped', cwd: state.home + '/dev/shop', ...patch });
  state.sessions = [session, work({ startedAt: now }), work({ startedAt: now - 40 * day, accountId: claude.id, provider: 'claude' }),
    work({ startedAt: now - 500 * day, cwd: '/outside/shop' }), work({ state: 'error', cwd: state.home }), work({ accountId: randomUUID() })];
  const text = sessionSearchText(new Map(state.accounts.map(a => [a.id, a])), accountLabels(state.accounts), state.home, now);
  const html = workspace();
  for (const row of state.sessions) {
    const button = html.split(`data-session-id="${row.id}"`)[1].split('</button>')[0];
    const shown = [...button.matchAll(/<(strong|small)[^>]*>(.*?)<\/\1>/g)].flatMap(match => match[2].replace(/<[^>]+>/g, '').split(' · '));
    assert.ok(shown.length >= 4, shown.join('|'));
    // An abbreviated folder is found by the characters it still shows.
    for (const phrase of shown) assert.ok(text(row).includes(phrase.replaceAll('…', '').toLocaleLowerCase()), `${phrase} is missing from ${text(row)}`);
  }
  assert.ok(text(state.sessions[1]).includes(state.home.toLocaleLowerCase() + '/dev/shop'));
});

test('a login interrupted by closing the app is shown as being checked, not as waiting or failed', t => {
  const { session } = setup(t), a = account(temporary(t), { auth: 'unknown' });
  const login: ManagedSession = { ...session, accountId: a.id, kind: 'login', provider: 'claude', loginState: 'waiting', state: 'stopped' };
  const view = () => renderToStaticMarkup(createElement(LoginSession, { session: login, account: a, accounts: [a], themeKey: 'light', screenReaderMode: false, busy: false, restart() {}, cancel() {}, openAccounts() {}, launch() {} }));
  assert.equal(sessionLabel(login), '로그인 확인 중');
  assert.match(view(), /로그인 상태를 확인하고 있습니다\./); assert.doesNotMatch(view(), /브라우저 인증이 끝났습니다|로그인 취소|확인하지 못했습니다/);
  login.loginState = 'checking';
  assert.match(view(), /브라우저 인증이 끝났습니다/);
  login.loginState = 'waiting'; login.state = 'idle';
  assert.equal(sessionLabel(login), '브라우저 로그인 중'); assert.match(view(), /브라우저에서 로그인을 완료해 주세요\./);
});

test('a finished login names the accounts that already use the same one', t => {
  const { session } = setup(t), home = temporary(t), organization = { id: '11111111-1111-4111-8111-111111111111', name: 'Company' };
  const make = (name: string, values: Partial<Account> = {}) => account(home, { provider: 'claude', name, auth: 'connected', email: 'owner@example.test', identity: 'owner-id', organization, ...values });
  const added = make('Added'), first = make('First');
  const view = (accounts: Account[]) => renderToStaticMarkup(createElement(LoginSession, { session: { ...session, accountId: added.id, kind: 'login', provider: 'claude', loginState: 'complete', state: 'stopped' },
    account: added, accounts, themeKey: 'light', screenReaderMode: false, busy: false, restart() {}, cancel() {}, openAccounts() {}, launch() {} }));
  assert.match(view([added, first]), /같은 로그인을 쓰는 계정이 있습니다: First\. 한도를 함께 쓰므로/);
  for (const other of [make('Other login', { identity: 'other-id' }), make('Other organization', { organization: { id: '22222222-2222-4222-8222-222222222222', name: 'Personal' } }),
    make('Unknown organization', { organization: undefined }), make('Codex', { provider: 'codex' })])
    assert.doesNotMatch(view([added, other]), /같은 로그인/, other.name);

  const codex = (name: string, accountId: string) => { const item = make(name, { provider: 'codex', organization: undefined }); item.usage.codexAccess = { accountId, ordinaryUsageAllowed: true, rateLimitReachedType: null, spendControlReached: false }; return item; };
  const team = codex('Team', 'workspace-1'), again = codex('Team again', 'workspace-1'), personal = codex('Personal', 'workspace-2');
  assert.deepEqual(sameLogins(team, [team, again, personal]).map(item => item.name), ['Team again']);
});

test('the four terminal panels favor a waiting sign-in while preserving selection and recency', t => {
  const { session } = setup(t);
  const login: ManagedSession = { ...session, kind: 'login', provider: 'claude', loginState: 'waiting' };
  const rows = ['a', 'b', 'c', 'd'].map(id => ({ ...session, id }));
  const sessions = new Map([...rows, login].map(row => [row.id, row]));
  const generations = { [login.id]: 1 };
  const visited = ['b', 'c', 'd', login.id];
  assert.deepEqual(mountedSessionIds('a', visited, sessions, generations), ['a', 'b', 'c', login.id]);
  assert.deepEqual(mountedSessionIds(login.id, visited, sessions, generations), [login.id, 'b', 'c', 'd']);
  assert.deepEqual(mountedSessionIds('a', visited, sessions, {}), ['a', 'b', 'c', 'd']);
  login.loginState = 'complete';
  assert.deepEqual(mountedSessionIds('a', visited, sessions, generations), ['a', 'b', 'c', 'd']);
  for (const row of sessions.values()) {
    Object.assign(row, { provider: 'claude', kind: 'login', loginState: 'waiting' });
    generations[row.id] = 1;
  }
  assert.deepEqual(mountedSessionIds('a', visited, sessions, generations), ['a', 'b', 'c', 'd']);
});

test('workspace and dashboard markers agree across normalized names, accounts and late suffix collisions', t => {
  const { session, target } = setup(t);
  const rows = ['one', 'two', 'different', 'three', 'other'].map((name, i) => ({
    ...session, name: i === 1 ? '  Ｔask   NAME' : i === 2 ? 'Task' : 'task name',
    accountId: i === 4 ? target.id : session.accountId, id: name + '-' + (i === 3 ? '00000001' : String(i).padStart(8, '0')),
  }));
  const short = workMarkerIds(rows.slice(0, 3));
  assert.equal(short(rows[0]), '#00000000');
  assert.equal(short(rows[1]), '#00000001');
  assert.equal(short(rows[2]), undefined);
  const lookup = workMarkerIds(rows);
  const dashboard = workMarkers(rows, String);
  for (const [i, row] of rows.entries()) {
    const expected = i === 2 || i === 4 ? undefined : '#' + row.id;
    assert.equal(lookup(row), expected);
    assert.equal(dashboard.get(row.id)?.id, expected);
  }
});

test('complete work markers retain every matching prefix and suffix, including a different project', t => {
  const { session } = setup(t);
  const first = { ...session, id: '01010101-0000-4000-8000-00001234abcd' };
  const second = { ...session, cwd: session.cwd + '/other', id: '1234abcd-0000-4000-8000-000000000002' };
  const third = { ...session, id: '03030303-0000-4000-8000-00001234abcd' };
  const short = workMarkerIds([first, second])(first)!;
  const rows = [first, second, third];
  const full = workMarkerIds(rows)(first)!;
  const matches = (value: string) => {
    const match = workIdMatcher(value)!;
    return rows.filter(row => match(row.id));
  };
  for (const token of [short, short.toUpperCase()]) {
    assert.ok(isWorkMarker(token));
    assert.deepEqual(matches(token), rows);
  }
  assert.ok(isWorkMarker(full));
  assert.deepEqual(matches(full), [first]);
  assert.deepEqual(matches('#1234'), rows);
  for (const token of ['#', '#1234', '#1234abcd-notes', 'bug#1234abcd', '1234abcd', '#abcdefgh']) {
    assert.equal(isWorkMarker(token), false);
  }
});

test('removal retries follow readback without adding newly archived sessions', t => {
  const { session } = setup(t);
  const saved = { ...session, state: 'stopped' as const, archivedAt: 1 };
  const pending = { ...saved, id: randomUUID() }, later = { ...saved, id: randomUUID() };
  const rows = new Map([saved, pending, later].map(row => [row.id, row]));
  const bulk = { title: '', message: '', command: null, ids: [saved.id, pending.id] };
  const single = { title: '', message: '', command: { type: 'session.remove' as const, id: saved.id } };
  assert.equal(reconcileSessionConfirmation(bulk, rows), bulk);
  assert.equal(reconcileSessionConfirmation(single, rows), single);
  rows.delete(saved.id);
  const retry = reconcileSessionConfirmation(bulk, rows)!;
  assert.deepEqual(retry.ids, [pending.id]);
  assert.equal(reconcileSessionConfirmation(single, rows), null);
  rows.delete(pending.id);
  assert.equal(reconcileSessionConfirmation(retry, rows), null);
});

test('switch choices require a live PTY, hide pending work and surface recovery before older results', t => {
  const { source, target, session, state, panel } = setup(t);
  state.sessions.push(...Array.from({ length: 5000 }, () => ({ ...session, id: randomUUID(), state: 'stopped' as const })));
  state.active.codex = target.id;
  const options = panel();
  assert.equal(options.match(/type="checkbox"/g)?.length, 1);
  assert.match(options, /이 계정을 선택했지만 터미널에 아직 적용되지 않았습니다\./);
  const operation: SwitchOperation = {
    id: randomUUID(), targetId: target.id, previewId: randomUUID(), revision: 1, createdAt: 1, updatedAt: 1, provider: 'codex', status: 'partial',
    entries: [{ sessionId: session.id, name: 'unfinished', source: { accountId: source.id, nativeId: null, transcript: null }, phase: 'failed' }],
  };
  state.switchOperations = [{ ...operation, id: randomUUID(), status: 'complete', updatedAt: 10,
    entries: [{ ...operation.entries[0], phase: 'source-restored', name: 'finished' }] }, operation];
  const history = panel();
  assert.ok(!history.includes('type="checkbox"'));
  assert.ok(history.indexOf('unfinished') < history.indexOf('<strong>finished'));
  assert.match(history, /기존 계정에서 계속/);
  state.terminalGenerations = {}; session.state = 'stopped';
  assert.match(panel(), /기존 계정으로 복구/);
});

test('a reopened switch window shows the step in progress and what it waits for, and offers to cancel until work moves', t => {
  const { source, target, session, state, workspace } = setup(t);
  const dialog = () => renderToStaticMarkup(createElement(SwitchPanel, { state, sessionId: session.id, busy: false, act: async () => {}, close() {} }));
  const at = (stage: SwitchStage, kind: SwitchProgress['kind'] = 'move') => {
    state.switches = [{ id: randomUUID(), kind, targetId: target.id, sessionIds: [session.id], stage }];
    return dialog();
  };
  const step = (html: string) => html.match(/aria-current="step"[^>]*>.*?<\/strong>([^<]+)/)?.[1];
  const cancel = '<span>전환 취소</span>';
  for (const [stage, waits] of [
    [{ kind: 'waiting', for: 'switch' }, '앞선 계정 전환이 끝나면'],
    [{ kind: 'waiting', for: 'schedule', accountId: target.id }, 'Target 계정의 자동 개시가 끝나면'],
    [{ kind: 'waiting', for: 'account', accountId: source.id }, 'Source 계정의 처리가 끝나면'],
    [{ kind: 'waiting', for: 'work', accountId: source.id }, 'Source 계정의 새 작업 준비가 끝나면'],
    [{ kind: 'checking' }, undefined],
  ] as const) {
    const html = at(stage);
    assert.equal(step(html), '계정 확인');
    assert.ok(html.includes('<strong>전환할 계정</strong> · Target'));
    assert.ok(waits ? html.includes(waits) : !html.includes('자동으로 이어갑니다'));
    assert.ok(html.includes(cancel));
    assert.ok(html.includes('창만 닫기') && html.includes('창을 닫아도 전환은 계속됩니다.'));
    assert.doesNotMatch(html, /<select|전환 내용 보기/);
    // The same work opens this window again instead of asking for a second switch.
    assert.match(workspace(), /<button(?![^>]*disabled)[^>]*><svg[^>]*>.*?<\/svg><span>전환 상태 보기<\/span>/);
  }
  const operation: SwitchOperation = {
    id: randomUUID(), targetId: target.id, previewId: randomUUID(), revision: 1, createdAt: 1, updatedAt: 1, provider: 'codex', status: 'running',
    entries: [{ sessionId: session.id, name: session.name, source: { accountId: source.id, nativeId: null, transcript: null }, phase: 'planned' }],
  };
  state.switchOperations = [operation]; session.state = 'switching';
  for (const [phase, title] of [['planned', '대화 연결'], ['source-stopped', '대화 연결'], ['prepared', '대화 연결'], ['target-starting', '터미널 시작']] as const) {
    operation.entries[0].phase = phase;
    const html = at({ kind: 'moving' });
    assert.equal(step(html), title);
    assert.ok(!html.includes(cancel));
    assert.match(workspace(), /<button(?![^>]*disabled)[^>]*><svg[^>]*>.*?<\/svg><span>전환 상태 보기<\/span>/);
  }
  state.switchOperations = []; session.state = 'idle';
  // A check changes nothing, so it leaves the choices in place.
  assert.match(at({ kind: 'checking' }, 'preview'), /<select/);
  state.switches = undefined;
  assert.match(dialog(), /<select/);
  assert.match(workspace(), /다른 계정으로 전환/);
});

test('switch history separates the requested account from restored, switched and mixed results', t => {
  const { source, target, session, state, panel } = setup(t);
  const other = { ...session, id: randomUUID(), accountId: target.id };
  state.sessions.push(other);
  const entry: SwitchOperation['entries'][number] = {
    sessionId: session.id, name: session.name, phase: 'target-starting',
    source: { accountId: source.id, nativeId: null, transcript: null },
    target: { accountId: target.id, nativeId: null, transcript: null },
  };
  for (const [language, requested, starting, restored, switched, mixed, complete] of [
    ['ko', '최초 전환 대상: Target · 진행 중', '작업 시작 중', '기존 계정 복구 완료', '전환 완료', '전환 1개 · 기존 계정 복구 1개', '전환 완료 · Target'],
    ['en', 'Original destination: Target · In progress', 'Starting work', 'Source account restored', 'Switch complete', 'Switched: 1 · Restored to source: 1', 'Switched · Target'],
    ['zh-CN', '原切换目标：Target · 进行中', '正在启动工作', '已恢复原账号', '切换完成', '已切换 1 项 · 已恢复至原账号 1 项', '已切换 · Target'],
  ] as const) {
    setLocale(language);
    const operation: SwitchOperation = {
      id: randomUUID(), targetId: target.id, previewId: randomUUID(), revision: 1, createdAt: 1, updatedAt: 1,
      provider: 'codex', status: 'running', entries: [entry],
    };
    state.switchOperations = [operation];
    session.accountId = source.id;
    const running = panel();
    assert.ok(running.includes(`<h4>${requested}</h4>`));
    assert.ok(running.includes(`<span>${starting}</span>`));
    operation.status = 'complete';
    operation.entries = [{ ...entry, phase: 'source-restored' }];
    session.accountId = target.id; // A later switch must not rewrite the saved result.
    const history = panel();
    assert.ok(history.includes(`<h4>${restored}</h4>`));
    assert.ok(history.includes(`<span>${restored} · Source</span>`));
    operation.entries.push({ ...entry, sessionId: other.id, phase: 'completed' });
    const batch = panel();
    assert.ok(batch.includes(`<h4>${mixed}</h4>`));
    assert.ok(batch.includes(`<span>${switched} · Target</span>`));
    operation.entries.shift();
    assert.ok(panel().includes(`<h4>${complete}</h4>`));
  }
});

test('switch choices and recovery controls distinguish repeated names, paths and ID suffixes', t => {
  const { source, target, session, state, panel } = setup(t);
  const same = { ...session, id: randomUUID().slice(0, -8) + session.id.slice(-8) };
  const other = { ...session, id: randomUUID(), cwd: session.cwd + '/other' };
  state.sessions = [session, same, other];
  state.terminalGenerations = Object.fromEntries(state.sessions.map(row => [row.id, 1]));
  const choices = panel();
  for (const id of [session.id, same.id]) assert.ok(choices.includes('~ · #' + id));
  assert.ok(choices.includes('~/other'));
  state.terminalGenerations = {};
  state.switchOperations = [{
    id: randomUUID(), targetId: target.id, previewId: randomUUID(), revision: 1, createdAt: 1, updatedAt: 1,
    provider: 'codex', status: 'partial', entries: state.sessions.map(row => ({
      sessionId: row.id, name: row.name, source: { accountId: source.id, nativeId: null, transcript: null }, phase: 'not-attempted',
    })),
  }];
  const history = panel();
  for (const path of ['~ · #' + session.id, '~ · #' + same.id, '~/other']) {
    assert.ok(history.includes(`aria-label="이 작업 다시 전환 · Target · Current work · ${path}"`));
    assert.ok(history.includes(`aria-label="기존 계정으로 복구 · Source · Current work · ${path}"`));
  }
});

test('an unfinished switch names each account to continue with, on the dashboard too, without showing hidden emails', t => {
  const { source, target, session, state, panel } = setup(t);
  t.after(() => setEmailsHidden(false));
  source.name = target.name = 'Work'; source.email = 'first@example.test'; target.email = 'second@example.test';
  for (const each of [source, target]) { each.auth = 'connected'; each.subscription = true; }
  const names = () => { const labels = accountLabels(state.accounts); return [labels.get(source.id)!, labels.get(target.id)!]; };
  const dashboard = () => renderToStaticMarkup(createElement(UnfinishedSwitches, { state, open() {} }));
  assert.equal(dashboard(), '');
  state.terminalGenerations = {}; session.state = 'stopped';
  const record = { accountId: source.id, nativeId: null, transcript: null };
  const entry = { sessionId: session.id, name: session.name, source: record, phase: 'recovery-required' as const };
  const operation: SwitchOperation = { id: randomUUID(), targetId: target.id, previewId: randomUUID(), revision: 1, createdAt: 1, updatedAt: 1,
    provider: 'codex', status: 'recovery-required', entries: [entry] };
  state.switchOperations = [operation];
  for (const hidden of [false, true]) {
    setEmailsHidden(hidden);
    const [from, to] = names(), card = panel(), notice = dashboard();
    assert.notEqual(from, to);
    for (const [action, account] of [['기존 계정으로 복구', from], ['새 계정으로 전환 재시도', to]]) {
      assert.ok(card.includes(`<span>${action} · ${account}</span>`));
      assert.ok(card.includes(`${account}에서 CLI를 다시 열어 이 대화를 이어갑니다.`));
    }
    assert.ok(notice.includes(`${from} 또는 ${to} 중에서 이어갈 계정을 고르세요.`));
    assert.equal(/first@|second@/.test(card + notice), !hidden);
  }
  operation.entries.push({ ...entry, sessionId: randomUUID() });
  assert.match(dashboard(), /끝나지 않은 작업이 2개 있습니다/);
  operation.status = 'running';
  assert.equal(dashboard(), '', 'a switch that is still running needs no choice');
  operation.status = 'complete'; operation.entries = [{ ...entry, phase: 'completed' }];
  assert.equal(dashboard(), '');
});

test('work without a name of its own is shown by its project folder, not by the name of the start action', t => {
  const { session, state, target, panel, workspace } = setup(t), folder = session.cwd.split('/').at(-1)!;
  session.name = '새 작업';
  assert.equal(sessionDisplayName(session), folder);
  assert.equal(sessionDisplayName({ ...session, autoName: false }), '새 작업', 'the user typed it');
  assert.doesNotMatch(workspace(), />새 작업</); assert.match(workspace(), new RegExp(`<strong>${folder}</strong>`));
  assert.match(panel(), new RegExp(`/><span>${folder}<small>`));
  assert.match(renderToStaticMarkup(createElement(RunningWork, { sessions: [session], message: '', open() {} })), new RegExp(`<p>${folder}</p>`));
  state.switchOperations = [{
    id: randomUUID(), targetId: target.id, previewId: randomUUID(), revision: 1, createdAt: 1, updatedAt: 1, provider: 'codex', status: 'recovery-required',
    entries: [{ sessionId: session.id, name: session.name, source: { accountId: session.accountId, nativeId: null, transcript: null }, phase: 'recovery-required' }],
  }];
  const unfinished = renderToStaticMarkup(createElement(UnfinishedSwitches, { state, open() {} }));
  assert.ok(unfinished.includes(`‘${folder}’ 작업의 계정 전환이`)); assert.match(panel(), new RegExp(`<strong>${folder}</strong>`));
  // Work named after the same folder still has to be told apart.
  const named = { ...session, id: randomUUID(), name: folder };
  assert.ok(workMarkerIds([session, named])(session));
  assert.equal(workMarkerIds([session, { ...session, id: randomUUID(), cwd: '/other' }])(session), undefined);
});

test('only the generated sign-in suffix is localized, with the original saved names left intact', t => {
  const { session, workspace } = setup(t);
  session.name = 'Study 로그인 로그인';
  const login = { ...session, kind: 'login' as const };
  for (const [locale, expected] of [['en', 'Study 로그인 sign-in'], ['zh-CN', 'Study 로그인 登录'], ['ko', login.name]] as const) {
    setLocale(locale);
    assert.equal(sessionDisplayName(login), expected);
    assert.equal(sessionDisplayName({ ...login, name: 'Custom login' }), 'Custom login');
    assert.equal(sessionDisplayName(session), session.name);
    assert.equal(login.name, 'Study 로그인 로그인');
  }
  setLocale('en');
  session.kind = 'login';
  const markup = workspace();
  assert.match(markup, /title="Study 로그인 sign-in · /);
  assert.match(markup, /<strong>Study 로그인 sign-in<\/strong>/);
});

test('login history provides an actionable reason for blocked work, archived retry and empty accounts', t => {
  const { source, session, state, workspace } = setup(t);
  session.kind = 'login'; session.loginState = 'complete'; session.state = 'stopped'; state.terminalGenerations = {};
  source.usage.codexAccess = { accountId: null, ordinaryUsageAllowed: false, spendControlReached: false, rateLimitReachedType: 'rate_limit_reached' };
  assert.match(workspace(), /로그인 신원을 확인하지 못했습니다/);
  source.identity = 'Source@fixture.invalid';
  const blocked = workspace();
  assert.match(blocked, /Codex가 일반 사용/); assert.doesNotMatch(blocked, /바로 작업을 시작/);
  assert.match(blocked, /<button[^>]*disabled[^>]*>[^]*?새 작업 시작/);
  session.archivedAt = 1; session.loginState = 'cancelled';
  assert.match(workspace(), /보관함에 있어 시작할 수 없습니다. 먼저 ‘보관 해제’를 누르세요/);
  state.sessions = []; state.accounts = [];
  const empty = workspace();
  assert.match(empty, /계정을 먼저 추가하세요/);
  // Without accounts the page offers the same step, name and icon as the other pages, and does not point to an empty list.
  assert.ok(empty.includes(renderToStaticMarkup(createElement(Button, { primary: true, icon: 'plus', children: '계정 추가' }))));
  assert.doesNotMatch(empty, /계정으로 이동|목록에서 작업을 선택해 주세요/);
});

test('a session warning offers replacement only after the terminal ends and switch recovery is resolved', t => {
  const { session, state, workspace, source, target } = setup(t);
  session.error = 'Storage warning';
  assert.match(workspace(), /계정 상세 열기/);
  assert.doesNotMatch(workspace(), /새 작업 시작/);
  session.state = 'error';
  assert.doesNotMatch(workspace(), /새 작업 시작/);
  state.terminalGenerations = {};
  state.switchOperations = [{
    id: randomUUID(), targetId: target.id, previewId: randomUUID(), revision: 1, createdAt: 1, updatedAt: 1,
    provider: 'codex', status: 'recovery-required', entries: [{
      sessionId: session.id, name: session.name, source: { accountId: source.id, nativeId: null, transcript: null },
      phase: 'recovery-required',
    }],
  }];
  assert.doesNotMatch(workspace(), /새 작업 시작/);
  state.switchOperations = [];
  assert.match(workspace(), /새 작업 시작/);
});

test('work whose folder is missing offers its new location instead of a new conversation', t => {
  const { source, target, session, state, workspace } = setup(t);
  session.error = projectUnavailable;
  assert.match(workspace(), /기존 프로젝트 폴더가 원래 위치에 없습니다/);
  assert.doesNotMatch(workspace(), /새 위치 고르기<\/span><\/button>/, 'running work is not moved');
  session.state = 'stopped'; state.terminalGenerations = {};
  assert.match(workspace(), /새 위치 고르기<\/span><\/button>/);
  assert.doesNotMatch(workspace(), /새 작업 시작|계정 상세 열기/);
  const enabled = /<button(?![^>]*disabled)[^>]*>(?:(?!<\/button>).)*새 위치 고르기<\/span><\/button>/;
  state.switchOperations = [{
    id: randomUUID(), targetId: target.id, previewId: randomUUID(), revision: 1, createdAt: 1, updatedAt: 1, provider: 'codex', status: 'recovery-required',
    entries: [{ sessionId: session.id, name: session.name, source: { accountId: source.id, nativeId: null, transcript: null }, phase: 'recovery-required' }],
  }];
  assert.match(workspace(), enabled, 'an interrupted switch continues in the new location');
  state.switchOperations = [];
  source.auth = 'signed-out';
  assert.match(workspace(), enabled, 'another account can continue it in the new location');
});

test('a switch opened from work shows only that work and prefers an account with usage left', t => {
  const { source, target, session, state, workspace } = setup(t), root = temporary(t), now = Date.now();
  const usage = (used: number, error?: string) => ({ ...target.usage, source: 'codex' as const, updatedAt: now, error, windows: [
    { key: 'codex:primary:300', label: '5시간', usedPercent: used, resetsAt: now + 3_600_000 },
    { key: 'codex:secondary:10080', label: '주간', usedPercent: 30, resetsAt: now + 86_400_000 },
  ] });
  const add = (name: string, used: number) => {
    const peer = { ...account(root, { provider: 'codex', name, identity: name }), usage: usage(used) };
    state.accounts.push(peer); return peer;
  };
  Object.assign(target, { identity: 'target', usage: usage(100) });
  const low = add('Low', 80), high = add('High', 20), unread = add('Unread', 0);
  unread.usage = { ...usage(0, '조회 실패'), windows: [] };
  const other: ManagedSession = { ...session, id: randomUUID(), name: 'Other work' };
  state.sessions.push(other); state.terminalGenerations![other.id] = 1;
  const dialog = () => renderToStaticMarkup(createElement(SwitchPanel, { state, sessionId: session.id, busy: false, act: async () => {}, close() {} }));

  for (const running of [true, false]) {
    if (!running) { session.state = 'stopped'; delete state.terminalGenerations![session.id]; }
    const html = dialog();
    assert.match(html, /<dialog aria-label="다른 계정으로 전환"[^>]*class="wide"/);
    assert.match(html, /Current work · Source · /);
    assert.doesNotMatch(html, /<h3>터미널 기본 계정|type="checkbox"|Other work/);
    assert.deepEqual([...html.matchAll(/<option value="([^"]+)"( selected="")?>/g)].map(match => [match[1], !!match[2]]),
      [[high.id, true], [low.id, false], [unread.id, false], [target.id, false]]);
    assert.match(html, /High · 5시간 80% 남음 · 주간 70% 남음/); assert.match(html, /Unread · 조회 실패/);
    assert.doesNotMatch(html, /<button[^>]*disabled=""[^>]*>[^<]*<span>전환 내용 보기/);
    assert.match(workspace(), /다른 계정으로 전환/);
  }

  // Without a usable account the action stays and says what each one needs.
  for (const peer of [target, low, high]) peer.auth = 'signed-out';
  unread.subscription = false;
  const none = dialog();
  assert.match(none, /지금 전환할 수 있는 다른 Codex 계정이 없습니다/); assert.doesNotMatch(none, /전환 내용 보기/);
  for (const name of ['Target', 'Low', 'High']) assert.match(none, new RegExp(`<strong>${name}</strong> · 로그인 연결이 필요합니다\\.`));
  assert.match(none, /<strong>Unread<\/strong> · 지원하는 구독 계정인지/); assert.equal(none.match(/계정 상세 열기<\/span>|>계정 상세 열기</g)?.length, 4);
  assert.match(workspace(), /다른 계정으로 전환/);
  // A missing CLI stops every account, so no account is offered but the search and the paths.
  Object.assign(state.cli.codex, { available: false, reason: 'CLI를 찾지 못했습니다. 설치한 뒤 다시 찾거나 실행 파일을 선택하세요.' });
  const missing = dialog();
  assert.equal(missing.match(/CLI를 찾지 못했습니다\./g)?.length, 1); assert.doesNotMatch(missing, /계정 상세 열기|아래 계정을 확인/);
  assert.match(missing, /CLI 다시 찾기/); assert.match(missing, /설정 열기/);
  Object.assign(state.cli.codex, { available: true });
  // The only account of a service has no switch action, so nothing may point to one.
  assert.match(workspace(), /작업을 고르고 ‘다른 계정으로 전환’을 누르면/);
  Object.assign(state.cli, { claude: { available: true } });
  state.accounts = [source, account(root, { name: 'Claude one' }), account(root, { name: 'Claude two' })];
  assert.doesNotMatch(workspace(), /다른 계정으로 전환/);
  assert.match(workspace(), /이어가려면 같은 서비스의 계정을 하나 더 추가하세요\./);
});

test('a switch puts an account with only a weekly limit in order by that limit', t => {
  const { target, session, state } = setup(t), root = temporary(t), now = Date.now();
  for (const item of state.accounts) Object.assign(item, { provider: 'claude' }); session.provider = 'claude'; state.cli.claude = state.cli.codex;
  const usage = (weekly: number, short?: number) => ({ ...target.usage, source: 'claude' as const, updatedAt: now, error: undefined, windows: [
    ...short === undefined ? [] : [{ key: 'five_hour', label: '5시간', usedPercent: short, resetsAt: now + 3_600_000 }],
    { key: 'seven_day', label: '주간', usedPercent: weekly, resetsAt: now + 86_400_000 },
  ] });
  Object.assign(target, { identity: 'target', usage: usage(99, 10) });
  for (const [name, weekly] of [['Spent', 100], ['Weekly', 4]] as const) state.accounts.push({ ...account(root, { name, identity: name }), usage: usage(weekly) });
  const html = renderToStaticMarkup(createElement(SwitchPanel, { state, sessionId: session.id, busy: false, act: async () => {}, close() {} }));
  assert.deepEqual([...html.matchAll(/<option value="[^"]+"[^>]*>([^<]*)/g)].map(match => match[1]),
    ['Weekly · 주간 96% 남음', 'Target · 5시간 90% 남음 · 주간 1% 남음', 'Spent · 주간 0% 남음']);
});

test('ended work names a used-up limit before it reconnects, and only from a current reading', t => {
  const { source, session, state, workspace } = setup(t), now = Date.now();
  const read = (short: number, weekly: number, patch: Partial<Account['usage']> = {}) => {
    source.usage = { ...source.usage, source: 'codex', updatedAt: now, error: undefined, windows: [
      { key: 'codex:primary:300', label: '5시간', usedPercent: short, resetsAt: now + 3_600_000 },
      { key: 'codex:secondary:10080', label: '주간', usedPercent: weekly, resetsAt: now + 86_400_000 },
    ], ...patch };
  };
  const notice = () => workspace().match(/<div class="terminal-error terminal-limit">.*?<p id="([^"]+)">([^<]*이어가도 리셋 전에는.*?)<\/p>/);
  Object.assign(session, { state: 'stopped' }); Object.assign(source, { identity: 'source' }); state.terminalGenerations = {};
  read(100, 100);
  const both = notice();
  assert.ok(both);
  assert.match(both[2], /^5시간 · 주간 한도가 소진된 계정입니다\. .* 5시간 리셋: .+ · 주간 리셋: /);
  const buttons = [...workspace().matchAll(/<button([^>]*)>(?:(?!<\/button>).)*이어가기<\/span><\/button>/g)].map(match => match[1]);
  assert.ok(buttons.length > 0);
  for (const attributes of buttons) { assert.ok(attributes.includes(`aria-describedby="${both[1]}"`)); assert.doesNotMatch(attributes, /disabled/); }
  read(40, 100);
  assert.match(notice()![2], /^주간 한도가 소진된 계정입니다\./);
  // Nothing is claimed below the limit, from an old or failed reading, or where reconnecting is not possible.
  read(99, 99); assert.equal(notice(), null);
  read(100, 100, { updatedAt: now - 7 * 86_400_000 }); assert.equal(notice(), null);
  read(100, 100, { error: 'HTTP 500' }); assert.equal(notice(), null);
  read(100, 100, { windows: [] }); assert.equal(notice(), null);
  read(100, 100); session.archivedAt = now; assert.equal(notice(), null);
  delete session.archivedAt; session.state = 'idle'; assert.equal(notice(), null);
});

test('ended work stresses reconnecting, or switching while the limit of its account is used up, and never its removal', t => {
  const { source, session, state, workspace } = setup(t), now = Date.now();
  const read = (usedPercent: number) => { source.usage = { ...source.usage, source: 'codex', updatedAt: now, error: undefined, windows: [
    { key: 'codex:primary:300', label: '5시간', usedPercent, resetsAt: now + 3_600_000 }] }; };
  const actions = () => [...workspace().split('<div class="terminal-actions">')[1].split('</div></div>')[0].matchAll(/<button[^>]*class="([^"]+)"[^>]*>(.*?)<\/button>/g)]
    .map(match => [match[2].replace(/<[^>]+>/g, ''), match[1].split(' ').filter(name => ['primary', 'danger'].includes(name)).join()]);
  Object.assign(session, { state: 'stopped' }); Object.assign(source, { identity: 'source' }); state.terminalGenerations = {};
  read(40); assert.deepEqual(actions(), [['다른 계정으로 전환', ''], ['이어가기', 'primary'], ['보관', ''], ['목록에서 제거', ''], ['크게 보기', '']]);
  read(100); assert.deepEqual(actions(), [['다른 계정으로 전환', 'primary'], ['이어가기', ''], ['보관', ''], ['목록에서 제거', ''], ['크게 보기', '']]);
  // Without another account there is nothing to switch to.
  state.accounts = [source]; assert.deepEqual(actions(), [['이어가기', 'primary'], ['보관', ''], ['목록에서 제거', ''], ['크게 보기', '']]);
});

test('running work warns about a used-up limit of its account and stresses switching, unless usage goes on after the limit', t => {
  const { source, session, workspace } = setup(t), now = Date.now();
  const short = { key: 'codex:primary:300', label: '5시간', usedPercent: 100, resetsAt: now + 3_600_000 }, weekly = { key: 'codex:secondary:10080', label: '주간', usedPercent: 40, resetsAt: now + 86_400_000 };
  const read = (patch: Partial<Account['usage']>) => { source.usage = { ...source.usage, source: 'codex', updatedAt: now, error: undefined, windows: [short, weekly], codexAccess: undefined, extraUsage: undefined, ...patch }; };
  const shown = () => {
    const html = workspace();
    return { warning: html.match(/<span[^>]*class="usage-state warning"[^>]*>(?:<svg.*?<\/svg>)?([^<]*)<\/span>/)?.[1], stressed: /class="[^"]*primary[^"]*"[^>]*>(?:(?!<\/button>).)*다른 계정으로 전환/.test(html) };
  };
  Object.assign(session, { state: 'busy' }); Object.assign(source, { identity: 'source' });
  const access = { accountId: null, ordinaryUsageAllowed: null, spendControlReached: null, rateLimitReachedType: null };
  for (const patch of [{}, { codexAccess: { ...access, ordinaryUsageAllowed: false }, extraUsage: true as const }, { codexAccess: { ...access, rateLimitReachedType: 'rate_limit_reached' as const } }]) {
    read(patch);
    assert.match(shown().warning ?? '', /^5시간 0% 남음 · 리셋 .+ · 주간 60% 남음$/); assert.equal(shown().stressed, true);
  }
  // An unknown limit, an account without a 5-hour limit, and usage that goes on after the limit are not used up.
  for (const patch of [{ windows: [] }, { error: 'HTTP 500' }, { updatedAt: now - 7 * 86_400_000 }, { windows: [weekly] }, { windows: [{ ...short, usedPercent: 99 }, weekly] },
    { extraUsage: true as const }, { codexAccess: { ...access, ordinaryUsageAllowed: true } }]) {
    read(patch); assert.deepEqual(shown(), { warning: undefined, stressed: false }, JSON.stringify(patch));
  }
});

test('an account that is ready for its first work and an empty work list both open an earlier conversation', t => {
  const { source, state, workspace } = setup(t), guide = () => renderToStaticMarkup(createElement(Onboarding, {
    state, accountId: source.id, busy: false, inFlight: [], act: async () => {}, launch() {}, openPast() {}, close() {}, openSession() {},
  }));
  Object.assign(state, { refreshingAccountIds: [] });
  assert.doesNotMatch(guide(), /이전 대화 열기/);
  Object.assign(source, { auth: 'connected', subscription: true, identity: 'source' });
  assert.match(guide(), /프로젝트 선택하고 작업 시작/);
  assert.match(guide(), /<button[^>]*aria-haspopup="dialog"[^>]*>.*?이전 대화 열기<\/button>/);
  state.sessions = [];
  assert.match(workspace(), /<button[^>]*aria-haspopup="dialog"[^>]*>.*?이전 대화 열기<\/button>/);
});

test('the setup guide of another account is one line with its next step, and keeps the reason that blocks it', t => {
  const { source, state } = setup(t), codex = state.cli.codex;
  Object.assign(state, { refreshingAccountIds: [] });
  const guide = (brief: boolean) => renderToStaticMarkup(createElement(Onboarding, {
    state, accountId: source.id, busy: false, inFlight: [], act: async () => {}, launch() {}, openPast() {}, close() {}, openSession() {}, brief, toggle() {},
  }));
  const actions = (html: string) => [...html.matchAll(/<button[^>]*class="button[^>]*>.*?<\/button>/g)].map(([button]) => button.replace(/<[^>]+>/g, ''));
  Object.assign(source, { auth: 'signed-out', authError: '로그인이 필요합니다.' });
  assert.deepEqual(actions(guide(true)), ['로그인 연결']);
  assert.match(guide(true), /aria-expanded="false"[^>]*>안내 펼치기</);
  assert.match(guide(false), /aria-expanded="true"[^>]*>안내 접기</);
  assert.doesNotMatch(guide(true), /inline-error|전용 폴더/);
  assert.match(guide(false), /전용 폴더/);
  Object.assign(source, { auth: 'error', authError: '추가한 계정과 다른 로그인입니다.' });
  assert.match(guide(true), /role="status">추가한 계정과 다른 로그인입니다\.</);
  Object.assign(source, { auth: 'connected', authError: undefined, subscription: true, identity: 'source' });
  assert.deepEqual(actions(guide(true)), ['프로젝트 선택하고 작업 시작']);
  state.cli.codex = { available: false, path: '', reason: 'Codex CLI를 찾을 수 없습니다.' } as typeof codex;
  assert.deepEqual(actions(guide(true)), ['CLI 다시 찾기']);
  assert.match(guide(true), /inline-warning/);
});

test('bringing work to an account tells work already there from work it can take, and hides removed-account UUIDs', t => {
  const { target, session, state, panel } = setup(t);
  assert.match(panel(), /<dialog aria-label="Target 계정으로 작업 가져오기"[^>]*class="wide"/);
  assert.match(panel(), /type="checkbox"[^>]*\/><span>Current work/); assert.doesNotMatch(panel(), /이미 이 계정에서/);
  session.accountId = target.id;
  assert.match(panel(), /다른 Codex 계정에서 실행 중인 작업이 없습니다/); assert.match(panel(), /이미 이 계정에서 실행 중인 작업 1개/);
  const { accounts } = state;
  state.accounts = [target];
  assert.doesNotMatch(panel(), /다른 계정으로 전환/); assert.match(panel(), /이어가려면 같은 서비스의 계정을 하나 더 추가하세요\./);
  state.accounts = accounts;

  const removedId = randomUUID();
  state.switchOperations = [{
    id: randomUUID(), targetId: target.id, previewId: randomUUID(), revision: 1, createdAt: 1, updatedAt: 1,
    provider: 'codex', status: 'recovery-required',
    entries: [{ sessionId: session.id, name: session.name, source: { accountId: removedId, nativeId: null, transcript: null }, phase: 'recovery-required' }],
  }];
  state.terminalGenerations = {};
  session.state = 'stopped';
  target.subscription = false;
  assert.ok(!panel().includes(removedId), 'removed account UUID must not be exposed');
  assert.match(panel(), /기존 계정이 목록에서 제거되어 복구할 수 없습니다\./);
  assert.match(panel(), /지원하는 구독 계정인지 확인하지 못했습니다/);
});

test('the switch history leaves the work page once nothing in it needs attention', t => {
  const { source, target, session, state } = setup(t);
  const history = () => renderToStaticMarkup(createElement(SwitchPanel, { state, busy: false, act: async () => {}, close() {} }));
  const operation = {
    id: randomUUID(), targetId: target.id, previewId: randomUUID(), revision: 1, createdAt: 1, updatedAt: 1, provider: 'codex' as const, status: 'partial' as const,
    entries: [{ sessionId: session.id, name: session.name, source: { accountId: source.id, nativeId: null, transcript: null }, phase: 'failed' as const }],
  };
  state.switchOperations = [operation];
  assert.match(history(), /작업 전환 기록/);
  // It would take height from the terminal whose CLI is starting.
  state.switchOperations = [{ ...operation, status: 'running', entries: [{ ...operation.entries[0], phase: 'target-starting' }] }];
  assert.equal(history(), '');
  state.switchOperations = [{ ...operation, status: 'complete', entries: [{ ...operation.entries[0], phase: 'completed' }] }];
  assert.equal(history(), '');
});

test('session workspace shows bulk archive action when multiple ended work sessions exist and uses search input type', t => {
  const { session, state, workspace } = setup(t);
  session.state = 'stopped';
  assert.doesNotMatch(workspace(), /종료된 작업 모두 보관/);
  state.sessions.push({ ...session, id: randomUUID(), name: 'Second ended' });
  const html = workspace();
  assert.match(html, /종료된 작업 모두 보관/);
  assert.match(html, /type="search"/);
});

test('session workspace exposes Finder action, uses non-primary empty open button, and switch panel blocks codex access restrictions', t => {
  const { target, state, workspace, panel } = setup(t);
  const selectedHtml = workspace();
  assert.match(selectedHtml, /aria-label="Finder에서 열기"/);
  assert.match(selectedHtml, /class="session-dot idle" aria-hidden="true"/);
  const unselectedHtml = renderToStaticMarkup(createElement(SessionWorkspace, {
    state, busy: false, selectedSession: null, act: async () => {}, screenReaderMode: false,
    startReason: displayMessage(dashboardAvailability(state.accounts, state.cli, state.active).startReason),
    select() {}, launch() {}, openPast() {}, addAccount() {}, openAccounts() {}, openCliSettings() {}, details() {},
  }));
  assert.match(unselectedHtml, /<button[^>]*class="button"[^>]*><span>최근 활성 작업 열기<\/span><\/button>/);
  target.usage.codexAccess = { accountId: null, ordinaryUsageAllowed: false, spendControlReached: false, rateLimitReachedType: 'rate_limit_reached' };
  const blockedSwitchHtml = panel();
  assert.match(blockedSwitchHtml, /Codex가 일반 사용을 허용하지 않았습니다\./);
});

test('the work list and its archive start with the work used last and show when that was', t => {
  const { session, state, workspace } = setup(t);
  const now = Date.now(), day = 86_400_000;
  const row = (name: string, startedAt: number, usedAt?: number) => ({ ...session, id: randomUUID(), name, state: 'stopped' as const, startedAt, usedAt });
  Object.assign(session, { name: 'Oldest start, used today', state: 'stopped', startedAt: now - 9 * day, usedAt: now });
  state.sessions.push(row('Two days ago', now - 2 * day), row('Three days ago', now - 5 * day, now - 3 * day));
  const html = workspace(), names = [...html.matchAll(/data-session-id[^>]*title="([^·]*) · /g)].map(match => match[1]);
  assert.deepEqual(names, ['Oldest start, used today', 'Two days ago', 'Three days ago']);
  for (const at of [now, now - 2 * day, now - 3 * day]) assert.ok(html.includes(`<span> · 종료됨</span></span><span> · ${formatLastUsed(at, now)}</span></small>`));
  session.state = 'idle';
  assert.match(workspace(), /<\/span><span> · 입력 대기<\/span><\/span><\/small>/, 'running work keeps its state');
  assert.notEqual(formatLastUsed(now - 2 * day, now), formatLastUsed(now - 3 * day, now));
  assert.match(formatLastUsed(now - 400 * day, now), /\d{2}\. \d+\. \d+\./, 'an earlier year is named');
});
