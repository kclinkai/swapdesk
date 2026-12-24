import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { ConversationIndex } from '../electron/conversation-index';
import { commandSchema } from '../electron/controller';
import { ConversationList } from '../electron/conversation-list';
import { volumeAddon } from '../electron/native-volume';
import { Providers } from '../electron/providers';
import { Sessions } from '../electron/sessions';
import { Store } from '../electron/store';
import { unwrapCommandResult } from '../shared/response-schema';
import type { Provider } from '../shared/types';
import { account as fixtureAccount, profileGuard, temporary } from './helpers';

const home = '/work';

const row = (value: object) => JSON.stringify(value) + '\n';
const human = { rowSource: 'human', turnOrigin: { kind: 'human' } };
/** `at` counts days, so a larger one is newer. */
function save(path: string, text: string, at: number) {
  mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); utimesSync(path, at * 86400, at * 86400);
  return path;
}
function claude(directory: string, cwd: string, request: string | null, at = 1, id: string = randomUUID()) {
  const path = join(directory, 'projects', cwd.replace(/[^a-zA-Z0-9-]/g, '-'), `${id}.jsonl`), base = { sessionId: id, cwd };
  save(path, row({ type: 'mode', sessionId: id }) + (request === null ? '' : row({ ...base, type: 'user', isMeta: true, message: { content: 'user caveat' } }) + row({ ...base, ...human, type: 'user', message: { content: request } })
    + row({ ...base, type: 'assistant', message: { content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' } })), at);
  return { id, path };
}
function codex(directory: string, cwd: string, request: string, at = 1, meta: object = {}, id: string = randomUUID(), file = id) {
  const path = join(directory, 'sessions/2026/12/20', `rollout-2026-12-20T00-00-00-${file}.jsonl`);
  save(path, row({ timestamp: '2026-12-20T00:00:00.000Z', type: 'session_meta', payload: { id, cwd, source: 'cli', originator: 'codex_cli_rs', ...meta } })
    + row({ timestamp: '2026-12-20T00:00:01.000Z', type: 'event_msg', payload: { type: 'user_message', message: request } }), at);
  return { id, path };
}
const mark = () => `Codex SwapDesk ${randomUUID()}`;
async function all(index: ConversationIndex, query: Parameters<ConversationIndex['find']>[0], limit = 50) {
  let page = await index.find(query, limit);
  while (page.searching) page = await index.find(query, limit);
  return page;
}

test('a past conversation is found past a row that its CLI left unfinished', async t => {
  const root = realpathSync(temporary(t)), a = join(root, 'claude'), b = join(root, 'codex');
  const one = claude(a, '/work/shop', 'after the cut'), text = readFileSync(one.path, 'utf8');
  save(one.path, `{"type":"user","cwd":"/work/shop","message":{"content":"cut o\n${text}`, 2);
  const two = codex(b, '/work/shop', 'after the cut'), [header, request] = readFileSync(two.path, 'utf8').split('\n');
  save(two.path, `${header}\n{"type":"event_msg","payload":{"type":"user_message","mess\n${request}\n`, 1);
  const index = new ConversationIndex([{ provider: 'claude', directory: a }, { provider: 'codex', directory: b }], home), { rows } = await all(index, { text: '' });
  assert.deepEqual(rows.map(item => [item.title, item.cwd]), [['after the cut', '/work/shop'], ['after the cut', '/work/shop']]); assert.equal(index.unreadable, 0);
});

test('past conversations are found by request, folder, service and date, newest first', async t => {
  const root = realpathSync(temporary(t)), a = join(root, 'claude'), b = join(root, 'codex');
  const shop = claude(a, '/work/shop', '결제 오류를 고쳐 줘', 3); claude(a, '/work/blog', 'Fix the\n\n  payment page', 5);
  codex(b, '/work/shop', '결제 로그 정리', 4, { originator: mark() });
  const index = new ConversationIndex([{ provider: 'claude', directory: a }, { provider: 'codex', directory: b }], home);
  const titles = async (query: Partial<Parameters<ConversationIndex['find']>[0]>) => (await all(index, { text: '', ...query })).rows.map(item => item.title);
  assert.deepEqual(await titles({}), ['Fix the payment page', '결제 로그 정리', '결제 오류를 고쳐 줘']);
  assert.deepEqual(await titles({ text: '결제' }), ['결제 로그 정리', '결제 오류를 고쳐 줘']);
  assert.deepEqual(await titles({ text: '결제 shop 오류' }), ['결제 오류를 고쳐 줘']);
  // Typed Hangul can arrive decomposed.
  assert.deepEqual(await titles({ text: 'PAYMENT' }), ['Fix the payment page']);
  assert.deepEqual(await titles({ text: '결제 오류'.normalize('NFD') }), ['결제 오류를 고쳐 줘']);
  assert.deepEqual(await titles({ text: shop.id.slice(0, 8) }), ['결제 오류를 고쳐 줘']); assert.deepEqual(await titles({ text: shop.id.slice(0, 2) + ' ' + shop.id.slice(-4) }), []);
  // The list shows a folder below the home folder in its short form.
  assert.deepEqual(await titles({ text: '~/shop' }), ['결제 로그 정리', '결제 오류를 고쳐 줘']); assert.equal((await titles({ text: '/work/shop' })).length, 2);
  assert.deepEqual(await titles({ provider: 'codex' }), ['결제 로그 정리']);
  assert.deepEqual(await titles({ since: 4 * 86400_000, until: 5 * 86400_000 }), ['결제 로그 정리']);
});

test('only conversations that a terminal can open are listed', async t => {
  const root = realpathSync(temporary(t)), a = join(root, 'claude'), b = join(root, 'codex'), started = mark();
  const own = claude(a, '/work/shop', 'kept', 9);
  claude(a, '/work/shop', null, 8);
  save(join(a, 'projects/-work-shop', own.id, 'subagents', `${randomUUID()}.jsonl`), row({ type: 'user', ...human, message: { content: 'agent' } }), 7);
  symlinkSync(dirname(own.path), join(a, 'projects/linked'));
  const outside = codex(b, '/work/shop', 'outside', 6), work = codex(b, '/work/shop', 'first try', 4, { originator: started });
  // After going back to an earlier request the same conversation continues in another file.
  codex(b, '/work/shop', 'second try', 5, { originator: started }, work.id, `${work.id}_${randomUUID()}`);
  codex(b, '/work/shop', 'exec', 3, { source: 'exec' }); codex(b, '/work/shop', 'agent', 3, { source: { subagent: 'review' } });
  const { rows } = await all(new ConversationIndex([{ provider: 'claude', directory: a }, { provider: 'codex', directory: b }], home), { text: '' });
  assert.deepEqual(rows.map(({ nativeId, title, originator }) => [nativeId, title, originator]), [[own.id, 'kept', undefined], [outside.id, 'outside', undefined], [work.id, 'second try', started]]);
});

test('a page reads only the files it needs and a search continues where it stopped', async t => {
  const directory = realpathSync(temporary(t));
  for (let i = 0; i < 40; i++) claude(directory, '/work/shop', `request ${i}`, 100 - i);
  save(join(directory, 'projects/-work-shop', `${randomUUID()}.jsonl`), '{"type":"user", damaged}\n', 1);
  const index = new ConversationIndex([{ provider: 'claude', directory }], home);
  const first = await index.find({ text: '' }, 10, Infinity);
  assert.equal(first.rows.length, 10); assert.equal(first.more, true); assert.equal(first.searching, false);
  assert.equal(first.checked, 16); assert.equal(index.unreadable, 0);
  // No time left means that nothing more is read in this turn.
  assert.deepEqual(await index.find({ text: 'request 39' }, 10, 0), { rows: [], more: false, searching: true, checked: 0 });
  const last = await index.find({ text: 'request 39' }, 10, Infinity);
  assert.deepEqual([last.rows.map(item => item.title), last.checked, index.unreadable], [['request 39'], 41, 1]);
});

// `claude --session-id` takes any ID of this shape.
const oddId = 'abcdef01-1111-1111-1111-111111111111';

test('an unusual ID, folder or date of one conversation does not take the list away', async t => {
  const root = realpathSync(temporary(t)), account = { id: randomUUID(), provider: 'claude' as const, directory: join(root, 'claude') };
  claude(account.directory, '/work/shop', 'usual', 3); claude(account.directory, '/work/shop', 'odd ID', 2, oddId);
  // Node takes a negative number for the current time.
  const old = new Date(-86400_000); utimesSync(claude(account.directory, '/work/shop', 'before 1970').path, old, old);
  // No folder has a path this long, so the user chooses one, as for any conversation without a known folder.
  const long = claude(account.directory, '/work/shop', 'long folder', 1); save(long.path, readFileSync(long.path, 'utf8').replaceAll('/work/shop', '/' + 'a'.repeat(5000)), 1);
  save(join(account.directory, 'projects/-work-shop', `${randomUUID()}.jsonl`), '{"type":"user", damaged}\n', 1);
  const list = new ConversationList(root, home, () => ({ folders: [{ account, directory: account.directory }], failed: 0 }), () => {});
  t.after(() => list.close(true));
  const command = { type: 'conversation.list', query: { text: '', limit: 50 } } as const;
  const page = unwrapCommandResult(command, { ok: true, value: await list.list(command.query) });
  assert.deepEqual(page.rows.map(row => [row.title, row.cwd]), [['usual', '/work/shop'], ['odd ID', '/work/shop'], ['long folder', ''], ['before 1970', '/work/shop']]);
  assert.equal(page.unreadable, 1);
  // The date fields hold a year such as 26 while it is typed.
  const century = new Date(0); century.setFullYear(26);
  for (const [query, titles] of [[{ since: century.getTime() }, 4], [{ until: century.getTime() }, 0], [{ until: 0 }, 1]] as const) {
    const parsed = commandSchema.parse({ ...command, query: { ...command.query, ...query } });
    assert.ok(parsed.type === 'conversation.list'); assert.equal((await list.list(parsed.query)).rows.length, titles);
  }
});

function setup(t: Parameters<typeof temporary>[0], provider: Provider) {
  let sessions: Sessions | undefined;
  // The CLI has to end before its folder is removed.
  t.after(() => sessions?.shutdown());
  const root = realpathSync(temporary(t)), store = new Store(join(root, 'app')), project = join(root, 'project'); mkdirSync(project);
  const account = fixtureAccount(root, { provider }); account.identity ??= `${basename(account.directory)}@example.test`;
  writeFileSync(join(account.directory, '.fixture-auth.json'), '{}');
  store.state.accounts.push(account);
  store.state.settings.codexPath = store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  sessions = new Sessions(store, new Providers(root, () => store.state.settings, profileGuard(root, store.directory, () => store.state.accounts)), () => {}, () => {}, () => {});
  const owner = sessions, index = () => new ConversationIndex([{ provider, directory: account.directory }], home);
  const open = async (nativeId: string, cwd = project) => {
    const found = await index().locate(0, nativeId); assert.ok(found);
    return owner.start(account, cwd, '새 작업', 'work', undefined, undefined, undefined, found);
  };
  const starts = () => readFileSync(join(account.directory, '.fixture-session-starts.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const started = async (count = 1) => { for (let i = 0; i < 400; i++) { try { if (starts().length >= count) return starts().at(-1); } catch { /* The CLI is still starting. */ } await delay(25); } throw new Error('The CLI did not start'); };
  return { root, store, account, sessions: owner, project, open, started };
}

test('a past Claude conversation opens as work that resumes the original file', async t => {
  const { store, account, project, open, started, sessions } = setup(t, 'claude');
  const past = claude(account.directory, project, 'Sort the invoices by date and keep the private note out of the list');
  const session = await open(past.id);
  assert.deepEqual([session.nativeId, session.transcript, session.cwd, session.switched], [past.id, past.path, project, undefined]);
  const start = await started();
  assert.deepEqual(start.args.slice(0, 2), ['--resume', past.path]); assert.equal(start.cwd, project);
  // The name is all that the app keeps of the request.
  assert.equal(session.name, 'Sort the invoices by date and keep the p…'); assert.equal(session.autoName, true);
  assert.doesNotMatch(readFileSync(store.file, 'utf8'), /private note/);
  await assert.rejects(open(past.id), /이미 앱의 작업에 연결된 대화/);
  await sessions.stop(session.id); sessions.remove(session.id);
  assert.equal((await open(past.id)).transcript, past.path);
});

test('a past Claude conversation follows its project folder', async t => {
  const { root, account, project, open } = setup(t, 'claude');
  const later = join(root, 'later'), chosen = join(root, 'chosen'); mkdirSync(later); mkdirSync(chosen);
  const relocated = claude(account.directory, project, 'moved with /cd');
  appendFileSync(relocated.path, row({ type: 'relocated', sessionId: relocated.id, relocatedCwd: later }));
  // The CLI stopped while it saved this row and continued below it later.
  appendFileSync(relocated.path, '{"type":"relocated","relocatedCwd":"/wo\n' + row({ type: 'system', sessionId: relocated.id }));
  assert.equal((await open(relocated.id)).cwd, later);
  // The folder of this one was renamed in Finder, so the user points to it.
  const renamed = claude(account.directory, join(root, 'gone'), 'renamed');
  await assert.rejects(open(renamed.id, join(root, 'gone')), /폴더/);
  assert.equal((await open(renamed.id, chosen)).cwd, chosen);
});

for (const id of [randomUUID(), oddId]) test(`a past conversation that another terminal has open is not opened twice: ${id === oddId ? 'unusual' : 'usual'} ID`, async t => {
  const { store, account, project, open } = setup(t, 'claude');
  const past = claude(account.directory, project, 'in use', 1, id);
  const record = join(account.directory, 'sessions', `${process.pid}.json`); mkdirSync(dirname(record));
  const open_ = (sessionId: string) => writeFileSync(record, JSON.stringify({ pid: process.pid, sessionId, cwd: project, startedAt: Date.now(), kind: 'interactive' }));
  // Claude keeps the letters of a typed ID.
  open_(id === oddId ? id.toUpperCase() : id);
  await assert.rejects(open(past.id), /다른 터미널에서 열려 있는 대화/);
  // The running CLI is replacing its record at this moment.
  writeFileSync(record, readFileSync(record, 'utf8').slice(0, 20)); await assert.rejects(open(past.id), /확인하지 못해 열지 않았습니다/);
  assert.equal(store.state.sessions.length, 0);
  open_(randomUUID());
  assert.equal((await open(past.id)).nativeId, past.id);
});

test('a past Codex conversation opens only when nothing else is known to use its file', async t => {
  const { store, account, project, open } = setup(t, 'codex'), past = codex(account.directory, project, 'in use', 1, { originator: mark() });
  const path = join(account.directory, 'sessions', `rollout-${past.id}.jsonl`); renameSync(past.path, path);
  const held = openSync(path, 'r'); await assert.rejects(open(past.id), /다른 터미널에서 열려 있는 대화/); closeSync(held);
  // A file that changes during the check, or a check that is missing, says nothing about other programs.
  const addon = volumeAddon()!, check = addon.rolloutUse; t.after(() => { addon.rolloutUse = check; });
  for (const unknown of [async () => null, undefined]) { addon.rolloutUse = unknown; await assert.rejects(open(past.id), /확인하지 못해 열지 않았습니다/); }
  assert.equal(store.state.sessions.length, 0);
  addon.rolloutUse = check; assert.equal((await open(past.id)).nativeId, past.id);
});

test('a past Codex conversation of removed work is connected again by its mark', async t => {
  const { account, project, open, started, sessions } = setup(t, 'codex'), originator = mark();
  const past = codex(account.directory, project, 'Tidy the build', 1, { originator });
  // The test CLI looks for its file in the top folder.
  const path = join(account.directory, 'sessions', `rollout-${past.id}.jsonl`); renameSync(past.path, path);
  const session = await open(past.id);
  assert.deepEqual([session.nativeId, session.transcript, session.name], [past.id, path, 'Tidy the build']);
  assert.deepEqual([session.codexBinding?.status, session.codexBinding?.originator], ['verified', originator]);
  const start = await started();
  assert.deepEqual([start.args.slice(0, 2), start.originator], [['resume', past.id], originator]);
  await sessions.stop(session.id); await sessions.restart(session.id);
  assert.deepEqual((await started(2)).args.slice(0, 2), ['resume', past.id]);
});

test('a Codex conversation from outside the app is not connected to work', async t => {
  const { store, account, project, open } = setup(t, 'codex');
  await assert.rejects(open(codex(account.directory, project, 'outside').id), /앱 밖에서 시작한 Codex 대화/);
  assert.equal(store.state.sessions.length, 0);
});

test('the list names the accounts that can open a conversation and stops its worker when closed', async t => {
  const root = realpathSync(temporary(t)), data = join(root, 'data'), shared = join(root, 'shared'); mkdirSync(data);
  const [first, second, separate] = ['first', 'second', 'separate'].map(name => ({ id: randomUUID(), provider: 'claude' as const, directory: join(root, name) }));
  const folders = [{ account: first, directory: shared }, { account: second, directory: second.directory }, { account: separate, directory: separate.directory }];
  const common = claude(shared, '/work/shop', 'common', 2), own = claude(second.directory, '/work/shop', 'own', 1);
  const db = new DatabaseSync(join(data, 'usage.sqlite'));
  db.exec('CREATE TABLE executions(id TEXT, work TEXT, native TEXT, account TEXT, started INTEGER, ended INTEGER, data TEXT)');
  for (const [account, started] of [[first.id, 1], [separate.id, 2]] as const) db.prepare('INSERT INTO executions VALUES (?,?,?,?,?,NULL,?)').run(randomUUID(), 'work', common.id, account, started, '{}');
  db.close();
  const errors: string[] = [], list = new ConversationList(data, home, () => ({ folders, failed: 0 }), error => errors.push(error));
  t.after(() => list.close(true));
  const page = await list.list({ text: '', limit: 50, fresh: true });
  assert.deepEqual(page.rows.map(({ nativeId, accountIds, lastAccountId }) => [nativeId, accountIds, lastAccountId]),
    [[common.id, [first.id, second.id, separate.id], separate.id], [own.id, [second.id], undefined]]);
  assert.deepEqual(errors, []);
  // Preparing the account moves its conversations to the shared folder while the list is open.
  const moved = join(shared, 'projects/-work-shop', `${own.id}.jsonl`); renameSync(own.path, moved); folders[1].directory = shared;
  assert.equal((await list.locate('claude', shared, own.id))?.path, moved);
  const pending = assert.rejects(list.list({ text: 'other', limit: 50 }), /닫았습니다/); await list.close(); await pending;
  assert.equal((await list.list({ text: 'own', limit: 50 })).rows[0].nativeId, own.id);
});

test('an answer keeps the accounts it was asked with when the accounts change in the meantime', async t => {
  const root = realpathSync(temporary(t)), data = join(root, 'data'); mkdirSync(data);
  const [first, second] = ['first', 'second'].map(name => ({ id: randomUUID(), provider: 'claude' as const, directory: join(root, name) }));
  const folder = (account: typeof first) => ({ account, directory: account.directory });
  const own = claude(first.directory, '/work/shop', 'own', 1); claude(second.directory, '/work/shop', 'other', 2);
  let folders = [folder(first), folder(second)];
  const list = new ConversationList(data, home, () => ({ folders, failed: 0 }), () => {}); t.after(() => list.close(true));
  const asked = list.list({ text: 'own', limit: 50, fresh: true });
  folders = [folder(second), folder(first)];
  const later = list.list({ text: 'own', limit: 50, fresh: true });
  folders = [folder(second)];
  const last = list.list({ text: 'other', limit: 50, fresh: true });
  assert.deepEqual((await asked).rows.map(row => [row.nativeId, row.accountIds]), [[own.id, [first.id]]]);
  assert.deepEqual((await later).rows.map(row => [row.nativeId, row.accountIds]), [[own.id, [first.id]]]);
  assert.deepEqual((await last).rows.map(row => row.accountIds), [[second.id]]);
});
