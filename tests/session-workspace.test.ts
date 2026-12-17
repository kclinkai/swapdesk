import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { randomUUID } from 'node:crypto';
import { mountedSessionIds, reconcileSessionConfirmation, SessionWorkspace } from '../src/SessionWorkspace';
import { isWorkMarker, sessionDisplayName, workIdMatcher, workMarkerIds, workMarkers } from '../src/session-label';
import { displayPath, projectChoices } from '../src/display-path';
import { SwitchPanel } from '../src/SwitchPanel';
import { displayMessage, setLocale } from '../src/i18n';
import { dashboardAvailability } from '../src/dashboard-model';
import type { ManagedSession, Snapshot, SwitchOperation } from '../shared/types';
import { account, temporary } from './helpers';

test('the abbreviated home is a directory prefix and never part of another path', () => {
  const home = '/Users/example';
  assert.equal(displayPath(home, home), '~');
  assert.equal(displayPath(home + '/Work', home), '~/Work');
  for (const path of [home + '-two/Work', '/Volumes/Backup' + home, '/Users/Example/Work']) {
    assert.equal(displayPath(path, home), path);
  }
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
    select() {}, launch() {}, openAccounts() {}, details() {},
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
  assert.ok(html.includes(`<strong>${session.name} <code class="work-id">#${session.id.slice(-8)}</code></strong>`));
  other.id = other.id.slice(0, -8) + session.id.slice(-8);
  for (const task of [session, other]) assert.ok(workspace().includes(`<code class="work-id">#${task.id}</code>`));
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
  const dashboard = workMarkers(rows, 'en');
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
  assert.match(options, /저장된 선택.+미적용/);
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
    assert.ok(history.includes(`aria-label="이 작업 다시 전환 · Current work · ${path} · Target"`));
    assert.ok(history.includes(`aria-label="기존 계정으로 복구 · Current work · ${path} · Source"`));
  }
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
  assert.match(workspace(), /보관된 작업을 복원한 뒤 다시 접속하세요/);
  state.sessions = []; state.accounts = [];
  assert.match(workspace(), /계정을 먼저 추가하세요/); assert.match(workspace(), /계정으로 이동/);
});

test('a session warning offers replacement only after the terminal ends and switch recovery is resolved', t => {
  const { session, state, workspace, source, target } = setup(t);
  session.error = 'Storage warning';
  assert.match(workspace(), /계정 상세 열기/);
  assert.doesNotMatch(workspace(), /새 세션 시작/);
  session.state = 'error';
  assert.doesNotMatch(workspace(), /새 세션 시작/);
  state.terminalGenerations = {};
  state.switchOperations = [{
    id: randomUUID(), targetId: target.id, previewId: randomUUID(), revision: 1, createdAt: 1, updatedAt: 1,
    provider: 'codex', status: 'recovery-required', entries: [{
      sessionId: session.id, name: session.name, source: { accountId: source.id, nativeId: null, transcript: null },
      phase: 'recovery-required',
    }],
  }];
  assert.doesNotMatch(workspace(), /새 세션 시작/);
  state.switchOperations = [];
  assert.match(workspace(), /새 세션 시작/);
});

test('switch panel uses Modal, supports target switcher and initialSessionId pre-selection, and hides removed-account UUIDs', t => {
  const { source, target, session, state } = setup(t);
  const peer = account(temporary(t), { provider: 'codex', name: 'Peer' });
  state.accounts.push(peer);
  const preselected = renderToStaticMarkup(createElement(SwitchPanel, {
    state, target, initialSessionId: session.id, busy: false, act: async () => {}, close() {},
  }));
  assert.match(preselected, /<dialog aria-label="Target 계정 사용"[^>]*class="wide"/);
  assert.match(preselected, /aria-label="전환할 계정"/);
  assert.match(preselected, /type="checkbox"[^>]*checked=""/);

  const removedId = randomUUID();
  state.switchOperations = [{
    id: randomUUID(), targetId: target.id, previewId: randomUUID(), revision: 1, createdAt: 1, updatedAt: 1,
    provider: 'codex', status: 'recovery-required',
    entries: [{ sessionId: session.id, name: session.name, source: { accountId: removedId, nativeId: null, transcript: null }, phase: 'recovery-required' }],
  }];
  state.terminalGenerations = {};
  session.state = 'stopped';
  target.subscription = false;
  const removedHtml = renderToStaticMarkup(createElement(SwitchPanel, {
    state, target, busy: false, act: async () => {}, close() {},
  }));
  assert.ok(!removedHtml.includes(removedId), 'removed account UUID must not be exposed');
  assert.match(removedHtml, /기존 계정이 목록에서 제거되어 복구할 수 없습니다\./);
  assert.match(removedHtml, /구독 확인이 필요합니다\./);
});

test('session workspace shows bulk archive action when multiple ended work sessions exist and uses search input type', t => {
  const { session, state, workspace } = setup(t);
  session.state = 'stopped';
  assert.doesNotMatch(workspace(), /종료된 세션 모두 보관/);
  state.sessions.push({ ...session, id: randomUUID(), name: 'Second ended' });
  const html = workspace();
  assert.match(html, /종료된 세션 모두 보관/);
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
    select() {}, launch() {}, openAccounts() {}, details() {},
  }));
  assert.match(unselectedHtml, /<button[^>]*class="button"[^>]*><span>최근 활성 세션 열기<\/span><\/button>/);
  target.usage.codexAccess = { accountId: null, ordinaryUsageAllowed: false, spendControlReached: false, rateLimitReachedType: 'rate_limit_reached' };
  const blockedSwitchHtml = panel();
  assert.match(blockedSwitchHtml, /Codex가 일반 사용을 허용하지 않았습니다\./);
});
