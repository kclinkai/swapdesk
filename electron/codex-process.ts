import { open, readFile, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import * as z from 'zod';
import type { OpenConversation } from './external-conversations';
import { run } from './runtime';
import { parseUsage, type ParserState } from './usage-parser';

type OpenFile = { ino: string; size: number; offset: number; path: string };
type Conversation = { cwd?: string; subagent: boolean; since: number; offset: number; until?: number; at: number };
const lockName = /^([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.lock$/, rowBytes = 1024 * 1024;
const serverSchema = z.object({ pid: z.number().int().positive() }), rowSchema = z.object({ timestamp: z.iso.datetime() });
const missing = (error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return; throw error; };

async function openFiles(pids: number[]) {
  const { code, stdout, stderr } = await run('/usr/sbin/lsof', ['-nPbw', '-o', '-p', pids.join(','), '-F0pfsoin'], { LC_ALL: 'en_US.UTF-8' }, { timeout: 5000, completeStdoutBytes: 8 * rowBytes });
  const processes = new Map<number, OpenFile[]>();
  let files: OpenFile[] = [];
  for (const line of stdout.split('\n')) {
    const fields = Object.fromEntries(line.split('\0').filter(Boolean).map(field => [field[0], field.slice(1)]));
    if (fields.p) processes.set(Number(fields.p), files = []);
    else if (fields.n && fields.o) files.push({ ino: fields.i, size: Number(fields.s), offset: Number(fields.o.replace(/^0t/, '')), path: fields.n });
  }
  // lsof also exits 1 when one of the processes has ended.
  if (code > 1 || code && stderr.trim()) throw new Error(stderr.trim() || `lsof exit ${code}`);
  return processes;
}
async function readPart(file: OpenFile, start: number, length: number) {
  const handle = await open(file.path, 'r');
  try { return (await handle.read(Buffer.alloc(length), 0, length, start)).buffer.toString('utf8'); }
  finally { await handle.close(); }
}
/** When the last row before the write position of a process was written, if that row can be read. */
async function lastWritten(file: OpenFile) {
  const start = Math.max(0, file.offset - rowBytes), rows = (await readPart(file, start, file.offset - start)).trimEnd();
  try { return Date.parse(rowSchema.parse(JSON.parse(rows.slice(rows.lastIndexOf('\n') + 1))).timestamp); }
  catch { return; /* The caller then counts the process as one that still writes, which leaves shared time without an account. */ }
}
async function header(file: OpenFile) {
  const state: ParserState = {};
  parseUsage('codex', JSON.parse((await readPart(file, 0, Math.min(file.size, rowBytes))).split('\n', 1)[0]), state);
  return { cwd: state.cwd, subagent: !!state.parentNativeId };
}

// What the previous checks read, by process and lock file. Without it a check reads the conversation again and claims less.
const known = new Map<string, Conversation>();

/**
 * The conversations that Codex processes have open in the profile they run for. Codex holds a lock file in the profile for
 * each one and creates it again on every opening. A background server holds it for another minute after the last terminal has
 * closed, while another account can already go on with the conversation. The write position of the server then stays behind
 * the end of the file, and `until` is the time of its last row.
 */
export async function openCodexConversations(terminals: { pid: number; home: string }[], at: number) {
  const failed = new Set<number>(), targets = new Map(terminals.map(({ pid, home }) => [`${home}:${pid}`, { pid, home, server: false }]));
  let problem: unknown;
  // Terminals of one profile share a server by default, which has their conversations open instead of them.
  for (const home of new Set(terminals.map(item => item.home))) try {
    const text = await readFile(join(home, 'app-server-daemon', 'daemon.pid'), 'utf8').catch(missing);
    if (!text) continue;
    const { pid } = serverSchema.parse(JSON.parse(text));
    targets.set(`${home}:${pid}`, { pid, home, server: true });
  } catch (error) { problem ??= error; }
  const files = await openFiles([...new Set([...targets.values()].map(item => item.pid))]), processes = [];
  if (known.size > 1000) known.clear();
  for (const item of targets.values()) try {
    const opened = files.get(item.pid), conversations = opened && await conversationsOf(item, opened, at);
    // A terminal without a lock leaves its conversations to the server, or its version has no locks.
    if (conversations || opened && item.server) processes.push({ ...item, conversations: conversations ?? [] });
  } catch (error) { failed.add(item.pid); problem ??= error; }
  return { processes, failed, problem };
}
// Codex replaces a lock that a crash left behind, so a file without a process never gets one again.
const abandoned = new Set<string>();
/**
 * Which of these conversations a CLI of the account has open, whoever started it, and which ones a crashed one opened after
 * `since`. Only the lock file is known, and lsof has to ask every process who holds it.
 */
export async function lockedCodexConversations(home: string, nativeIds: string[], since: number, at: number): Promise<OpenConversation[]> {
  const locks = (await Promise.all(nativeIds.map(async nativeId => {
    const path = join(home, 'thread-writer-locks', `${nativeId}.lock`), saved = await stat(path, { bigint: true }).catch(missing);
    return saved ? [{ nativeId, path, key: `${path}:${saved.ino}`, startedAt: Number(saved.birthtimeMs) }] : [];
  }))).flat().filter(lock => !abandoned.has(lock.key));
  if (!locks.length) return [];
  const { code, stdout, stderr } = await run('/usr/sbin/lsof', ['-nPw', '-t', '--', ...locks.map(lock => lock.path)], { LC_ALL: 'C' }, { timeout: 5000 });
  // lsof also exits 1 when no process has one of the files open.
  if (code > 1 || code && stderr.trim()) throw new Error(stderr.trim() || `lsof exit ${code}`);
  const pids = stdout.split('\n').filter(Boolean).map(Number);
  const { processes, problem } = pids.length ? await openCodexConversations(pids.map(pid => ({ pid, home })), at) : { processes: [] };
  if (problem) throw problem;
  const open = processes.flatMap(item => item.conversations);
  if (!pids.length) for (const { key } of locks) abandoned.add(key);
  return [...open.filter(item => nativeIds.includes(item.nativeId)),
    ...locks.filter(lock => lock.startedAt > since && !open.some(item => item.nativeId === lock.nativeId)).map(({ nativeId, startedAt }) => ({ nativeId, startedAt }))];
}
async function conversationsOf({ pid, home }: { pid: number; home: string }, files: OpenFile[], at: number) {
  const conversations = [];
  let locks = 0;
  for (const lock of files) {
    const nativeId = lockName.exec(basename(lock.path))?.[1]; if (!nativeId) continue;
    const saved = await stat(join(home, 'thread-writer-locks', basename(lock.path)), { bigint: true }).catch(missing);
    if (String(saved?.ino) !== lock.ino) continue;
    locks++;
    const file = files.filter(({ path }) => basename(path).startsWith('rollout-') && basename(path).includes(nativeId)).sort((a, b) => a.path < b.path ? -1 : 1).at(-1);
    // Codex creates the file with the first request.
    if (!file) continue;
    const key = `${pid}:${lock.ino}`, before = known.get(key), moved = before?.offset !== file.offset;
    const { cwd, subagent } = before ?? await header(file);
    const until = file.offset >= file.size ? undefined : !moved && before?.until || await lastWritten(file);
    // Another process wrote after this one, so its next row is newer than the last check that found it behind.
    const since = !before ? Number(saved!.birthtimeMs) : moved && before.until !== undefined ? before.at + 1 : before.since;
    known.set(key, { cwd, subagent, since, offset: file.offset, until, at });
    if (!subagent) conversations.push({ nativeId, startedAt: since, cwd, until });
  }
  return locks ? conversations : undefined;
}
