import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { AnalyticsService } from '../electron/analytics-service';
import { processBirth } from '../electron/external-sessions';
import { directoryIdentity } from '../electron/file-publication';
import { ChildScope } from '../electron/runtime';
import { UsageLedger } from '../electron/usage-ledger';
import type { Account, Provider } from '../shared/types';
import { account, temporary } from './helpers';

/** A process that keeps files open like Codex does: a lock for each conversation, and the conversation from its first request on. */
const holder = `const fs = require('node:fs'), held = new Map();
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { lock, file, text } = JSON.parse(line);
  if (!held.has(lock)) { fs.rmSync(lock, { force: true }); held.set(lock, { lock: fs.openSync(lock, 'wx+') }); }
  const item = held.get(lock);
  if (text || fs.existsSync(file)) item.file ??= (fd => { fs.readFileSync(fd); return fd; })(fs.openSync(file, 'a+'));
  if (text) fs.writeSync(item.file, text);
  if (!file) { fs.closeSync(item.lock); fs.closeSync(item.file); fs.rmSync(lock); held.delete(lock); }
  console.log('done');
});`;
/** Terminals that ran a CLI without a conversation ID, and the collection that finds out what they opened. */
function world(t: TestContext, provider: Provider = 'claude', history = true) {
  const scope = new ChildScope(), began = Date.now();
  let service: AnalyticsService | undefined;
  const root = temporary(t, async () => { await service?.close(); await scope.shutdown(); });
  const a = account(root, { name: 'A', provider }), b = account(root, { name: 'B', provider }), homes = [a, b];
  // Every account shares the saved conversations and keeps the records of its own processes.
  const folder = provider === 'claude' ? join(a.directory, 'projects', 'p') : join(a.directory, 'sessions'); mkdirSync(folder, { recursive: true });
  for (const { directory } of [a, b]) mkdirSync(join(directory, provider === 'claude' ? 'sessions' : 'thread-writer-locks'));
  service = new AnalyticsService(root, join(process.cwd(), 'dist-electron/launcher.cjs'),
    () => [{ id: a.id, name: a.name, provider, root: directoryIdentity(a.directory) }], () => [], () => {}, undefined, undefined, () => homes);
  /** The CLIs keep the prompts of an account in its profile. Codex saves whole seconds. */
  const prompt = (owner: Account, id: string, at = Date.now()) => history && appendFileSync(join(owner.directory, 'history.jsonl'),
    JSON.stringify(provider === 'claude' ? { display: 'q', pastedContents: {}, timestamp: at, project: '/project', sessionId: id } : { session_id: id, ts: Math.floor(at / 1000), text: 'q' }) + '\n');
  // Both accounts were used before, longer ago than one read of the file goes back.
  for (const owner of [a, b]) for (let i = 0; i < 1000; i++) prompt(owner, randomUUID(), began - 86_400_000 + i * 1000);
  const spawn = async () => {
    const child = scope.spawn(process.execPath, ['-e', holder], { cwd: root, env: {} }); await once(child, 'spawn');
    const replies = createInterface({ input: child.stdout! });
    const send = async (command: object) => { child.stdin!.write(JSON.stringify(command) + '\n'); await once(replies, 'line'); };
    return { pid: child.pid!, birth: processBirth(child.pid!), send, stop: async () => { child.kill('SIGKILL'); await once(child, 'exit'); } };
  };
  const totals = new Map<string, number>();
  /** What a Codex process does with the conversations in the profile of an account. */
  const codex = (owner: Account, child: Awaited<ReturnType<typeof spawn>>) => {
    const command = (id: string, text?: string) => child.send({ lock: join(owner.directory, 'thread-writer-locks', `${id}.lock`), file: join(folder, `rollout-2026-12-23T10-00-00-${id}.jsonl`), text });
    return { ...child, open: (id: string) => command(id), close: (id: string) => child.send({ lock: join(owner.directory, 'thread-writer-locks', `${id}.lock`) }),
      ask: async (id: string, parent?: string) => {
        // Codex takes the lock before it sends the request.
        await command(id); prompt(owner, id); await delay(5);
        const total = (totals.get(id) ?? 0) + 10, usage = (count: number) => ({ input_tokens: count, cached_input_tokens: 0, output_tokens: count }), timestamp = new Date().toISOString();
        await command(id, [...totals.has(id) ? [] : [{ type: 'session_meta', timestamp, payload: { id, cwd: '/project', parent_thread_id: parent } }, { type: 'turn_context', timestamp, payload: { model: 'gpt-6-luna' } }],
          { type: 'event_msg', timestamp, payload: { type: 'token_count', info: { total_token_usage: usage(total), last_token_usage: usage(10) } } }].map(row => JSON.stringify(row) + '\n').join(''));
        totals.set(id, total); await delay(5);
      } };
  };
  /** The background server that the terminals of an account share. */
  const server = async (owner: Account) => {
    const child = codex(owner, await spawn()); mkdirSync(join(owner.directory, 'app-server-daemon'), { recursive: true });
    writeFileSync(join(owner.directory, 'app-server-daemon', 'daemon.pid'), JSON.stringify({ pid: child.pid })); return child;
  };
  const cli = async (owner: Account, nativeId: string | null = null) => {
    const child = codex(owner, await spawn()), { pid, birth } = child, startedAt = Date.now(), file = join(owner.directory, 'sessions', `${pid}.json`);
    UsageLedger.startTerminal(root, owner, nativeId, '/project', 1, { pid, birth });
    return { ...child, file, startedAt,
      record: (value: object) => writeFileSync(file, JSON.stringify({ pid, cwd: '/project', startedAt, kind: 'interactive', ...value })),
      exit: async () => { await child.stop(); rmSync(file, { force: true }); } };
  };
  const answer = async (sessionId: string) => {
    appendFileSync(join(folder, `${sessionId}.jsonl`), JSON.stringify({ type: 'assistant', sessionId, timestamp: new Date().toISOString(), cwd: '/project',
      message: { model: 'claude-haiku-5-5', id: randomUUID(), usage: { input_tokens: 10, output_tokens: 1 } } }) + '\n');
    await delay(5);
  };
  const ask = async (owner: Account, id: string) => { prompt(owner, id); await answer(id); };
  /** How many requests each account has after another collection. */
  const collect = async () => {
    await service.collect(); await delay(5);
    const report = await service.reportInWorker({ from: began - 60_000, to: Date.now() + 60_000 });
    return Object.fromEntries([...report.accounts.filter(row => row.label !== '계정 미확인').map(row => [row.label, row.events]),
      ...report.unknownAttributionEvents ? [['unknown', report.unknownAttributionEvents]] : []]);
  };
  const runs = () => { const ledger = new UsageLedger(root); try { return ledger.executions(); } finally { ledger.close(); } };
  const work = (owner: Account, nativeId: string) => {
    const ledger = new UsageLedger(root);
    try { return ledger.start({ id: randomUUID(), provider, nativeId, cwd: '/project' }, owner, 1).id; } finally { ledger.close(); }
  };
  const end = (id: string) => { const ledger = new UsageLedger(root); try { ledger.end(id); } finally { ledger.close(); } };
  return { root, a, b, homes, service, spawn, codex, server, cli, answer, prompt, ask, collect, runs, work, end };
}

test('a conversation that claude started by itself in a terminal belongs to the account of that terminal, also after /clear', async t => {
  const w = world(t), first = randomUUID(), second = randomUUID(), cli = await w.cli(w.a);
  await w.answer(first);
  assert.deepEqual(await w.collect(), { unknown: 1 }, 'nothing names the conversation yet');
  cli.record({ sessionId: first });
  assert.deepEqual(await w.collect(), { A: 1 });
  cli.record({ sessionId: second, sessionSince: Date.now() }); await w.answer(second);
  assert.deepEqual(await w.collect(), { A: 2 });
  cli.record({ sessionId: first, sessionSince: Date.now() }); await w.answer(first);
  assert.deepEqual(await w.collect(), { A: 3 }, 'back in the first conversation with /resume');
  await w.answer(first); await cli.exit();
  assert.deepEqual(await w.collect(), { A: 3, unknown: 1 }, 'nothing shows which process wrote after the last check');
});

test('a conversation resumed by its ID in a terminal stops counting for it once the terminal opened another one', async t => {
  const w = world(t), first = randomUUID(), second = randomUUID(), cli = await w.cli(w.a, first);
  cli.record({ sessionId: first }); await w.answer(first);
  assert.deepEqual(await w.collect(), { A: 1 });
  cli.record({ sessionId: second, sessionSince: Date.now() }); await w.answer(second); await w.collect();
  for (const _ of [1, 2]) await w.answer(first);
  assert.deepEqual(await w.collect(), { A: 2, unknown: 2 });
});

test('two accounts that continue one conversation after another each keep their own requests', async t => {
  const w = world(t), id = randomUUID(), one = await w.cli(w.a); one.record({ sessionId: id });
  await w.answer(id); await w.collect(); await one.exit();
  const two = await w.cli(w.b); two.record({ sessionId: id, sessionSince: Date.now() });
  await w.answer(id); await w.collect(); await w.answer(id);
  assert.deepEqual(await w.collect(), { A: 1, B: 1, unknown: 1 }, 'the first terminal was only seen to be gone after the second had answered');
});

test('a conversation that a work and a terminal of another account have open at once stays without an account', async t => {
  const w = world(t), id = randomUUID(), cli = await w.cli(w.a), ledger = new UsageLedger(w.root);
  try { ledger.start({ id: randomUUID(), provider: 'claude', nativeId: id, cwd: '/project' }, w.b, 1); } finally { ledger.close(); }
  await w.answer(id); assert.deepEqual(await w.collect(), { B: 1 });
  cli.record({ sessionId: id }); await w.answer(id);
  assert.deepEqual(await w.collect(), { unknown: 2 });
});

test('the record of another process with the same PID gives a terminal no conversation', async t => {
  const w = world(t), id = randomUUID(), cli = await w.cli(w.a);
  cli.record({ sessionId: id, startedAt: Date.parse(`${cli.birth} UTC`) - 1000 }); await w.answer(id);
  assert.deepEqual(await w.collect(), { unknown: 1 }, 'the record is left from a process that crashed earlier');
  // The PID now belongs to a claude of the same account that SwapDesk knows nothing about.
  const next = await w.spawn(), birth = new Date(Date.now() - 86_400_000).toUTCString();
  UsageLedger.startTerminal(w.root, w.a, null, '/project', 1, { pid: next.pid, birth });
  writeFileSync(join(w.a.directory, 'sessions', `${next.pid}.json`), JSON.stringify({ pid: next.pid, sessionId: id, startedAt: Date.now() - 5000 }));
  assert.deepEqual(await w.collect(), { unknown: 1 });
});

test('a conversation that a terminal moved to the background keeps the account after the terminal closed', async t => {
  const w = world(t), first = randomUUID(), copy = randomUUID(), cli = await w.cli(w.a), job = await w.spawn();
  cli.record({ sessionId: first }); await w.answer(first); await w.collect();
  writeFileSync(join(w.a.directory, 'sessions', `${job.pid}.json`), JSON.stringify({ pid: job.pid, cwd: '/project', sessionId: copy, startedAt: Date.now(), kind: 'bg', jobId: 'job' }));
  cli.record({ sessionId: first, parkedJobId: 'job' }); await w.answer(copy);
  assert.deepEqual(await w.collect(), { A: 2 });
  await cli.exit(); await w.answer(copy);
  assert.deepEqual(await w.collect(), { A: 3 });
  await job.stop(); await w.answer(copy);
  assert.deepEqual(await w.collect(), { A: 3, unknown: 1 });
});

test('a record that cannot be read is named, and its conversation is counted once it can be', { skip: process.getuid?.() === 0 }, async t => {
  const w = world(t), id = randomUUID(), cli = await w.cli(w.a);
  cli.record({ sessionId: id }); chmodSync(cli.file, 0); await w.answer(id);
  assert.deepEqual(await w.collect(), { unknown: 1 });
  assert.match(w.service.error!, /^외부 터미널에서 연 대화를 확인하지 못했습니다\. \(파일이나 폴더를 열 권한이 없습니다\..*\/sessions\/\d+\.json\)$/);
  chmodSync(cli.file, 0o600);
  assert.deepEqual(await w.collect(), { A: 1 }); assert.equal(w.service.error, undefined);
});

test('a conversation that a collection could not save because of another writer is counted by the next one', async t => {
  const w = world(t), id = randomUUID(), cli = await w.cli(w.a); cli.record({ sessionId: id }); await w.answer(id); await w.collect();
  const next = randomUUID(); cli.record({ sessionId: next, sessionSince: Date.now() }); await w.answer(next);
  const writer = new UsageLedger(w.root); writer.db.exec('BEGIN IMMEDIATE');
  try { await w.service.collect(); } finally { writer.db.exec('ROLLBACK'); writer.close(); }
  assert.deepEqual(await w.collect(), { A: 2 });
});

test('conversations that the shared Codex server runs for a terminal belong to its account until the server lets go of them', async t => {
  const w = world(t, 'codex'), first = randomUUID(), second = randomUUID(), server = await w.server(w.a), cli = await w.cli(w.a);
  await server.ask(first);
  assert.deepEqual(await w.collect(), { A: 1 });
  await server.ask(second); await server.ask(first);
  assert.deepEqual(await w.collect(), { A: 3 }, 'the server keeps the first conversation open after /new');
  assert.deepEqual(w.runs().filter(run => run.process!.pid === server.pid).map(run => run.nativeId).sort(), [first, second].sort());
  await server.ask(second); await cli.exit();
  assert.deepEqual(await w.collect(), { A: 4 }, 'the server still has the last answer of a terminal that has closed');
  await server.close(first); await server.close(second); await w.collect();
  assert.deepEqual(w.runs().filter(run => run.endedAt === null), []);
});

test('two accounts that continue one Codex conversation keep their own requests while the first server still has it open', async t => {
  const w = world(t, 'codex'), id = randomUUID(), one = await w.server(w.a), two = await w.server(w.b), first = await w.cli(w.a);
  await one.ask(id); assert.deepEqual(await w.collect(), { A: 1 });
  // The first terminal gets one more answer and closes before the next check.
  await one.ask(id); await first.exit(); const second = await w.cli(w.b); await two.open(id);
  assert.deepEqual(await w.collect(), { A: 2 });
  await two.ask(id); assert.deepEqual(await w.collect(), { A: 2, B: 1 });
  await second.exit(); await w.cli(w.a, id); await w.collect(); await one.ask(id);
  assert.deepEqual(await w.collect(), { A: 3, B: 1 }, 'back in the first account, whose server never closed the conversation');
});

test('requests of two accounts that write one Codex conversation in turns between two checks stay without an account', async t => {
  const w = world(t, 'codex'), id = randomUUID(), one = await w.server(w.a), two = await w.server(w.b); await w.cli(w.a); await w.cli(w.b);
  await one.ask(id); await two.ask(id); assert.deepEqual(await w.collect(), { A: 1, B: 1 });
  for (const server of [two, one, two]) await server.ask(id);
  assert.deepEqual(await w.collect(), { A: 1, B: 2, unknown: 2 }, 'only what came after the last row of the first account is certain');
});

test('Codex without the shared server names its own conversations, and a subagent counts for the conversation that started it', async t => {
  const w = world(t, 'codex'), first = randomUUID(), child = randomUUID(), second = randomUUID(), cli = await w.cli(w.a);
  await cli.ask(first); await cli.ask(child, first);
  assert.deepEqual(await w.collect(), { A: 2 });
  await cli.ask(second); await cli.ask(first);
  assert.deepEqual(await w.collect(), { A: 4 });
  assert.deepEqual(w.runs().map(run => run.nativeId).sort(), [first, second, null].sort());
  await cli.ask(second); await cli.exit();
  assert.deepEqual(await w.collect(), { A: 4, unknown: 1 });
});

test('a lock in the profile of another account is no evidence', async t => {
  const w = world(t, 'codex'), id = randomUUID(), other = await w.server(w.b); await w.cli(w.a);
  mkdirSync(join(w.a.directory, 'app-server-daemon')); writeFileSync(join(w.a.directory, 'app-server-daemon', 'daemon.pid'), JSON.stringify({ pid: other.pid }));
  await other.ask(id);
  assert.deepEqual(await w.collect(), { unknown: 1 });
});

test('a Codex terminal that left the conversation it resumed stays known as running', async t => {
  const w = world(t, 'codex'), first = randomUUID(), second = randomUUID(), cli = await w.cli(w.a, first);
  await cli.ask(first); assert.deepEqual(await w.collect(), { A: 1 });
  await cli.open(second); await cli.close(first); await w.collect();
  assert.deepEqual(w.runs().filter(run => run.endedAt === null).map(run => [run.process!.pid, run.nativeId]), [[cli.pid, null]]);
  await cli.ask(second); assert.deepEqual(await w.collect(), { A: 2 });
});

test('a server record that cannot be read is named and does not keep a terminal from naming its own conversation', async t => {
  const w = world(t, 'codex'), id = randomUUID(), cli = await w.cli(w.a);
  mkdirSync(join(w.a.directory, 'app-server-daemon')); writeFileSync(join(w.a.directory, 'app-server-daemon', 'daemon.pid'), '{');
  await cli.ask(id);
  assert.deepEqual(await w.collect(), { A: 1 });
  assert.match(w.service.error!, /^외부 터미널에서 연 대화를 확인하지 못했습니다\. \(/);
});

test('what another account asked in a conversation between two checks is not counted for the terminal that kept it open', async t => {
  const w = world(t), shared = randomUUID(), other = randomUUID(), one = await w.cli(w.a), two = await w.cli(w.b);
  one.record({ sessionId: shared }); await w.ask(w.a, shared); two.record({ sessionId: other }); await w.ask(w.b, other);
  assert.deepEqual(await w.collect(), { A: 1, B: 1 });
  // The second terminal looks in with /resume, asks twice and leaves with /clear.
  await w.ask(w.a, shared); two.record({ sessionId: shared, sessionSince: Date.now() });
  for (const _ of [1, 2]) await w.ask(w.b, shared);
  const next = randomUUID(); two.record({ sessionId: next, sessionSince: Date.now() }); await w.ask(w.b, next);
  assert.deepEqual(await w.collect(), { A: 2, B: 2, unknown: 2 }, 'the first terminal asked before the other account came');
  // Another terminal does the same and has already closed.
  const three = await w.cli(w.b); three.record({ sessionId: shared, sessionSince: Date.now() }); await w.ask(w.b, shared); await three.exit();
  assert.deepEqual(await w.collect(), { A: 2, B: 2, unknown: 3 });
  await w.ask(w.a, shared);
  assert.deepEqual(await w.collect(), { A: 3, B: 2, unknown: 3 }, 'nobody else is in the conversation any more');
});

test('what a terminal of another account asked in the conversation of a work is not counted for the work', async t => {
  const w = world(t), shared = randomUUID(), other = randomUUID(), cli = await w.cli(w.b); w.work(w.a, shared);
  await w.ask(w.a, shared); cli.record({ sessionId: other }); await w.ask(w.b, other);
  assert.deepEqual(await w.collect(), { A: 1, B: 1 });
  cli.record({ sessionId: shared, sessionSince: Date.now() }); await w.ask(w.b, shared); cli.record({ sessionId: other, sessionSince: Date.now() });
  assert.deepEqual(await w.collect(), { A: 1, B: 1, unknown: 1 });
});

test('a prompt of another account that cannot be read can have been in any conversation', async t => {
  const w = world(t), shared = randomUUID(), cli = await w.cli(w.a), history = join(w.b.directory, 'history.jsonl');
  cli.record({ sessionId: shared }); await w.ask(w.a, shared); assert.deepEqual(await w.collect(), { A: 1 });
  appendFileSync(history, JSON.stringify({ display: 'q', timestamp: Date.now() }) + '\n'); await w.answer(shared);
  assert.deepEqual(await w.collect(), { A: 1, unknown: 1 }, 'the row names no conversation');
  await w.ask(w.a, shared); assert.deepEqual(await w.collect(), { A: 2, unknown: 1 }, 'the row is older than the last check');
  w.prompt(w.b, randomUUID()); appendFileSync(history, '{"display":"q","sess'); await w.answer(shared);
  assert.deepEqual(await w.collect(), { A: 2, unknown: 2 }, 'the row is still being written');
});

test('a terminal keeps what it asked in a conversation before a work of the same account opened it', async t => {
  const w = world(t), shared = randomUUID(), other = randomUUID(), cli = await w.cli(w.b); cli.record({ sessionId: other }); await w.collect();
  cli.record({ sessionId: shared, sessionSince: Date.now() }); await w.ask(w.b, shared); w.work(w.b, shared); await w.ask(w.b, shared);
  assert.deepEqual(await w.collect(), { B: 2 });
  // A work of the other account has a conversation open when the same happens there.
  const next = randomUUID(); w.work(w.a, next); await w.ask(w.a, next); await w.collect();
  cli.record({ sessionId: next, sessionSince: Date.now() }); await w.ask(w.b, next); w.work(w.b, next); await w.ask(w.b, next);
  assert.deepEqual(await w.collect(), { A: 1, B: 2, unknown: 2 });
});

test('a record that stays unreadable does not hide what another account asked', { skip: process.getuid?.() === 0 }, async t => {
  const w = world(t), shared = randomUUID(), one = await w.cli(w.a), broken = await w.cli(w.a);
  one.record({ sessionId: shared }); await w.ask(w.a, shared); assert.deepEqual(await w.collect(), { A: 1 });
  broken.record({ sessionId: randomUUID() }); chmodSync(broken.file, 0); await w.ask(w.b, shared);
  assert.deepEqual(await w.collect(), { A: 1, unknown: 1 });
  assert.match(w.service.error!, /^외부 터미널에서 연 대화를 확인하지 못했습니다\. \(/);
});

test('a profile folder that cannot be resolved does not hide what another account asked', async t => {
  const w = world(t), shared = randomUUID(), cli = await w.cli(w.a), loop = join(w.root, 'loop');
  symlinkSync(loop, loop); w.homes.unshift({ ...w.b, id: randomUUID(), directory: loop });
  cli.record({ sessionId: shared }); await w.ask(w.a, shared); await w.collect(); await w.ask(w.b, shared);
  assert.deepEqual(await w.collect(), { A: 1, unknown: 1 });
  assert.match(w.service.error!, /^외부 터미널에서 연 대화를 확인하지 못했습니다\. \(/);
});

test('an account that is the original CLI does not share its conversations with itself', async t => {
  const w = world(t), id = randomUUID(), cli = await w.cli(w.a), link = join(w.root, 'original');
  symlinkSync(w.a.directory, link); w.homes.push({ ...w.b, id: randomUUID(), directory: link });
  cli.record({ sessionId: id }); await w.ask(w.a, id);
  assert.deepEqual(await w.collect(), { A: 1 });
});

test('a conversation is shared as long as a claude that SwapDesk did not start has it open for another account', async t => {
  const w = world(t), id = randomUUID(), cli = await w.cli(w.a); cli.record({ sessionId: id }); await w.ask(w.a, id);
  assert.deepEqual(await w.collect(), { A: 1 });
  const other = await w.spawn(), file = join(w.b.directory, 'sessions', `${other.pid}.json`);
  writeFileSync(file, JSON.stringify({ pid: other.pid, cwd: '/project', sessionId: id, startedAt: Date.now(), kind: 'interactive' }));
  await w.ask(w.b, id); assert.deepEqual(await w.collect(), { A: 1, unknown: 1 });
  await w.answer(id); assert.deepEqual(await w.collect(), { A: 1, unknown: 2 }, 'its turn goes on after the check');
  // It crashed before the last check and left its record behind.
  await other.stop(); await w.collect(); await w.ask(w.a, id);
  assert.deepEqual(await w.collect(), { A: 2, unknown: 2 });
});

test('accounts in different conversations keep every request while their terminals open, change and close conversations', async t => {
  const w = world(t), first = randomUUID(), one = await w.cli(w.a), two = await w.cli(w.b);
  one.record({ sessionId: first }); two.record({ sessionId: randomUUID() }); await w.collect();
  await w.ask(w.a, first);
  for (const _ of [1, 2]) { const id = randomUUID(); two.record({ sessionId: id, sessionSince: Date.now() }); await w.ask(w.b, id); await w.collect(); await w.ask(w.a, first); }
  const three = await w.cli(w.b); three.record({ sessionId: randomUUID() }); await w.ask(w.a, first); await three.exit(); await two.exit();
  assert.deepEqual(await w.collect(), { A: 4, B: 2 });
});

test('a conversation that works of two accounts continue one after the other within one check keeps every request', async t => {
  for (const provider of ['claude', 'codex'] as const) {
    const w = world(t, provider), id = randomUUID(), first = w.work(w.a, id), one = w.codex(w.a, await w.spawn()), two = w.codex(w.b, await w.spawn());
    const ask = (owner: Account) => provider === 'claude' ? w.ask(owner, id) : (owner === w.a ? one : two).ask(id);
    await ask(w.a); await w.collect(); await ask(w.a); if (provider === 'codex') await one.close(id); w.end(first); await delay(5);
    w.work(w.b, id); await delay(5); await ask(w.b);
    assert.deepEqual(await w.collect(), { A: 2, B: 1 }, provider);
  }
});

test('what another account asked in a Codex conversation between two checks is not counted for the terminal that wrote last', async t => {
  const w = world(t, 'codex'), shared = randomUUID(), other = randomUUID(), one = await w.cli(w.a), two = await w.cli(w.b);
  await one.ask(shared); await two.ask(other); assert.deepEqual(await w.collect(), { A: 1, B: 1 });
  await delay(1000); await two.ask(shared); await two.close(shared); await two.ask(other); await one.ask(shared);
  assert.deepEqual(await w.collect(), { A: 1, B: 2, unknown: 2 }, 'nothing shows when the other account had left');
  await one.ask(shared); assert.deepEqual(await w.collect(), { A: 2, B: 2, unknown: 2 });
});

test('a Codex conversation is shared as long as a codex that SwapDesk did not start has it open for another account', async t => {
  const w = world(t, 'codex', false), id = randomUUID(), one = await w.server(w.a); await w.cli(w.a);
  await one.ask(id); await w.collect(); const other = w.codex(w.b, await w.spawn());
  for (const round of [1, 2]) {
    await other.ask(id); await one.ask(id);
    assert.deepEqual(await w.collect(), { A: 1 + round, unknown: round }, 'the last row of the other process shows that the next one is not its own');
  }
  // A crash leaves the lock file behind.
  await other.stop(); await w.collect(); await one.ask(id);
  assert.deepEqual(await w.collect(), { A: 4, unknown: 2 });
});

test('without the prompts of an account any conversation it opened or left can have been the shared one', async t => {
  for (const provider of ['claude', 'codex'] as const) {
    const w = world(t, provider, false), shared = randomUUID(), one = await w.cli(w.a), two = await w.cli(w.b), other = randomUUID();
    const ask = (cli: typeof one, id: string) => provider === 'claude' ? w.answer(id) : cli.ask(id);
    const move = async (cli: typeof one, id: string, sessionSince?: number) => { if (provider === 'claude') cli.record({ sessionId: id, sessionSince }); else await cli.open(id); await delay(5); };
    await move(one, shared); await move(two, other); await ask(one, shared); await ask(two, other); await w.collect();
    await ask(one, shared); await ask(two, other);
    assert.deepEqual(await w.collect(), { A: 2, B: 2 }, `${provider}: nothing was opened or left`);
    const next = randomUUID(); await ask(one, shared); await move(two, next, Date.now()); await ask(two, next);
    assert.deepEqual(await w.collect(), { A: 2, B: 3, unknown: 1 }, provider);
  }
});
