import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { UsageEvent } from '../shared/analytics';
import { directoryIdentity } from '../electron/file-publication';
import type { UsageSource } from '../electron/usage-collector';
import { UsageLedger, usageKey } from '../electron/usage-ledger';
import { storeAsLegacy } from './legacy-ledger';

type Provider = 'claude' | 'codex';
type Files = Record<string, unknown[]>;
/** Transcripts in the order that version 0.3.31 read them. A later entry of the same file replaces it. */
export type StoredCase = { provider: Provider; read: Files[]; deleted?: string[]; unverifiable?: true };
export type Stored = { events: Array<[native: string, request: string, at: number, model: string | null, input: number, output: number]>; cursors: Record<string, { offset: number; reader?: number; state: unknown }>; coverage: Record<string, unknown>; loss: boolean };

const iso = (at: number) => new Date(at).toISOString();
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const v7 = (at: number, n = 0) => { const hex = (1_797_900_000_000 + at).toString(16).padStart(12, '0'); return `${hex.slice(0, 8)}-${hex.slice(8)}-7000-8000-${String(n).padStart(12, '0')}`; };
const large = 'A'.repeat(1_200_000);
const claude = (native: string, id: string, at: number, extra = {}, speed = 'standard') => [0, 120].map(delay => ({ type: 'assistant', sessionId: native, cwd: '/owned/project', timestamp: iso(at + delay), ...extra,
  message: { id, model: 'claude-opus-5-5', usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, speed } } }));
const notice = (native: string, id: string, at: number) => ({ type: 'assistant', sessionId: native, cwd: '/owned/project', timestamp: iso(at), message: { id, model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
const usage = (input: number) => ({ input_tokens: input, cached_input_tokens: 0, output_tokens: input / 10 });
const meta = (id: string, at: number, extra = {}, written = at) => ({ timestamp: iso(written), type: 'session_meta', payload: { id, timestamp: iso(at), cwd: '/owned/project', ...extra } });
const turn = (at: number) => [{ timestamp: iso(at), type: 'event_msg', payload: { type: 'task_started', turn_id: v7(at) } }, { timestamp: iso(at), type: 'turn_context', payload: { turn_id: v7(at), model: 'gpt-6.1-sol' } }];
const count = (at: number, total: number, last: number) => ({ timestamp: iso(at), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: usage(total), last_token_usage: usage(last) } } });
const ask = (native: string, at: number, total: number, last: number) => [...turn(at), { timestamp: iso(at), type: 'token_usage_record', payload: { thread_id: native, usage: usage(last) } }, count(at, total, last)];
// Codex writes the rows of the source again with the time of the fork, below the headers of every source.
const copy = (rows: object[], at: number) => rows.map(row => ({ ...row, timestamp: iso(at) }));
const forked = (id: string, at: number, from: string) => meta(id, at, { forked_from_id: from });
const continued = (id: string, at: number, from: string) => meta(id, at, { forked_from_id: from, history_base: { thread_id: from, end_ordinal_exclusive: 9, end_byte_offset: 900 } });
// Going back to an earlier request continues the conversation in another file, which names the file with the rows before it.
const back = (id: string, at: number, file?: string) => meta(id, at, { history_mode: 'paginated', ...(file ? { history_base: { thread_id: file, end_ordinal_exclusive: 9, end_byte_offset: 900 } } : {}) });
const rollout = (id: string) => `sessions/rollout-2026-12-22T00-00-00-${id}.jsonl`;
const chat = (id: string) => `projects/project/${id}.jsonl`;

function cases(): Record<string, StoredCase> {
  const a = uuid(1), b = uuid(2), history = (native: string, extra = {}) => [1, 2, 3].flatMap(n => claude(native, `msg_${n}`, n * 1000, extra));
  const p = v7(1000, 1), c = v7(5000, 2), g = v7(8000, 3);
  const source = [meta(p, 1000), ...ask(p, 1100, 1000, 1000), ...ask(p, 2000, 3000, 2000)];
  const child = [forked(c, 5000, p), ...copy(source, 5002), ...ask(c, 5200, 4500, 1500)];
  const grandchild = [forked(g, 8000, c), ...copy(child, 8002), ...ask(g, 8200, 5000, 500)];
  const later = [...source, ...ask(p, 6000, 6000, 3000)];
  const longer = [forked(c, 5000, p), ...copy(source, 5002), ...ask(c, 5200, 9000, 6000)];
  const single = [meta(p, 1000), ...ask(p, 1100, 1000, 1000)];
  const second = { [rollout(`${p}_${v7(4000, 4)}`)]: [back(p, 4000, p), ...ask(p, 5000, 2500, 1500), ...ask(p, 6000, 3100, 600)] };
  const third = { [rollout(`${p}_${v7(7000, 5)}`)]: [back(p, 7000), ...ask(p, 7100, 700, 700), ...ask(p, 7200, 1500, 800)] };
  return {
    'a Claude fork repeats the responses of its source': { provider: 'claude', read: [{ [chat(a)]: history(a) }, { [chat(b)]: [...history(b, { forkedFrom: { sessionId: a } }), ...claude(b, 'msg_4', 9000)] }] },
    'Claude notices count as requests': { provider: 'claude', read: [{ [chat(a)]: [...history(a), notice(a, uuid(8), 3500), notice(a, uuid(9), 3700)] }] },
    'Claude fast mode has the standard price': { provider: 'claude', read: [{ [chat(a)]: [...claude(a, 'msg_1', 1000), ...claude(a, 'msg_2', 2000, {}, 'fast')] }] },
    'a large Claude row counts as lost usage': { provider: 'claude', read: [{ [chat(a)]: [...claude(a, 'msg_1', 1000), { parentUuid: null, type: 'user', message: { role: 'user', content: large }, sessionId: a }, ...claude(a, 'msg_2', 2000)] }] },
    'a large Codex row counts as lost usage': { provider: 'codex', read: [{ [rollout(p)]: [...single, { timestamp: iso(1500), type: 'response_item', payload: { type: 'message', image: large } }, count(2000, 3000, 2000)] }] },
    'requests after a context overflow are missing': { provider: 'codex', read: [{ [rollout(p)]: [...source, count(3200, 0, 0), ...ask(p, 4000, 400, 400), ...ask(p, 5000, 900, 500)] }] },
    'requests of a Codex fork belong to its source': { provider: 'codex', read: [{ [rollout(p)]: source }, { [rollout(c)]: child }, { [rollout(g)]: grandchild }, { [rollout(p)]: later }] },
    'a source read after its Codex forks lacks its own requests': { provider: 'codex', read: [{ [rollout(g)]: grandchild }, { [rollout(c)]: child }, { [rollout(p)]: later }] },
    'a fork that continues the counters lacks its first request': { provider: 'codex', read: [{ [rollout(p)]: later, [rollout(c)]: [continued(c, 5000, p), ...ask(c, 5200, 4500, 1500)], [rollout(g)]: [continued(g, 8000, c), ...ask(g, 8200, 5000, 500)] }] },
    'a failed first request of a fork repeats the request of its source': { provider: 'codex', read: [{ [rollout(p)]: single, [rollout(c)]: [continued(c, 5000, p), ...turn(5100), count(5200, 1000, 1000), ...ask(c, 5300, 1500, 500)] }] },
    'a failed first request repeats a request from two forks before': { provider: 'codex', read: [{ [rollout(p)]: single }, { [rollout(c)]: [forked(c, 5000, p), ...copy(single, 5002)] }, { [rollout(g)]: [continued(g, 8000, c), ...turn(8100), count(8200, 1000, 1000), ...ask(g, 8300, 1500, 500)] }] },
    'a source and its fork pass the same totals': { provider: 'codex', read: [{ [rollout(p)]: single }, { [rollout(c)]: [forked(c, 5000, p), ...copy(single, 5002), ...ask(c, 5200, 3000, 2000), ...ask(c, 5300, 6000, 3000)] }, { [rollout(p)]: later }] },
    'a deleted fork left its time on the requests of its source': { provider: 'codex', read: [{ [rollout(c)]: child.slice(0, -4) }, { [rollout(p)]: later }], deleted: [rollout(c)] },
    'requests are missing after a conversation went back to an earlier request': { provider: 'codex', read: [{ [rollout(p)]: source }, second, third] },
    'requests are missing from before a conversation went back to an earlier request': { provider: 'codex', read: [second, { [rollout(p)]: source }, third] },
    'the fork that took the requests of its source was deleted': { provider: 'codex', read: [{ [rollout(c)]: longer }, { [rollout(p)]: later }], deleted: [rollout(c)], unverifiable: true },
  };
}
export const storedCases = cases();
export const profile = '11111111-1111-4111-8111-111111111111';
export const transcript = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
export function writeFiles(directory: string, files: Files) {
  for (const [path, rows] of Object.entries(files)) { mkdirSync(dirname(join(directory, path)), { recursive: true }); writeFileSync(join(directory, path), transcript(rows)); }
}
export const currentFiles = ({ read, deleted }: StoredCase): Files => Object.fromEntries(Object.entries(Object.assign({}, ...read) as Files).filter(([path]) => !deleted?.includes(path)));

// The rows, cursors and checkpoints that the released collectors stored for the cases above. 0.3.34 stored only these wrongly.
const read = (version: string) => JSON.parse(readFileSync(join(import.meta.dirname, `fixtures/usage-${version}.json`), 'utf8')) as Record<string, Stored>;
export const stored = { '0.3.31': read('0.3.31'), '0.3.34': read('0.3.34') };

/** A profile with the current transcripts, and a ledger in the format and state that this version left behind. */
export function restore(root: string, name: string, version: keyof typeof stored = '0.3.31'): { ledger: string; source: () => UsageSource } {
  const { provider } = storedCases[name], { events, cursors, coverage, loss } = stored[version][name];
  const directory = join(root, 'profile'), path = join(root, 'ledger');
  mkdirSync(directory); mkdirSync(path);
  writeFiles(directory, currentFiles(storedCases[name]));
  const ledger = new UsageLedger(path);
  ledger.localEvents(events.map(([nativeId, requestId, at, model, input, output]): UsageEvent => ({
    id: usageKey(`${provider}:${nativeId}:${requestId}`), origin: ledger.origin, provider, nativeId, parentNativeId: null, requestId, at, model, accountId: null, accountName: '계정 미확인',
    projectId: usageKey(`${ledger.origin}:/owned/project`), project: 'project', workId: null, executionId: null, input, output, cacheRead: 0, cacheWrite: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheWriteUnknown: 0, contextTokens: input, attribution: 'unknown',
  })));
  for (const [file, { offset, reader, state }] of Object.entries(cursors)) {
    // The cursor of a deleted file goes with it.
    if (storedCases[name].deleted?.includes(file)) continue;
    const id = usageKey(`${profile}:${file}`), { dev, ino, mtimeMs, size } = statSync(join(directory, file));
    ledger.saveSource(id, { dev: String(dev), ino: String(ino), offset, skip: false, ...(reader ? { reader } : {}), state, modified: mtimeMs, size });
    ledger.db.prepare('INSERT INTO scan_files(id,source,path,pending,modified,loss) VALUES(?,?,?,0,?,?)').run(id, profile, file, mtimeMs, Number((state as { partial?: boolean }).partial === true));
  }
  for (const [native, value] of Object.entries(coverage)) ledger.setMetadata(`coverage:${usageKey(native)}`, JSON.stringify(value));
  ledger.setMetadata('collection-loss', String(loss));
  if (version === '0.3.31') { ledger.db.exec("DELETE FROM metadata WHERE key='claude-copies'"); storeAsLegacy(ledger.db, 6); }
  else ledger.setMetadata('reader', '1');
  ledger.close();
  return { ledger: path, source: () => ({ id: profile, name: 'Profile', provider, root: directoryIdentity(directory) }) };
}
