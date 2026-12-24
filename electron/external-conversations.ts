import { open as openFile, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import * as z from 'zod';
import type { WorkExecution } from '../shared/analytics';
import type { Provider } from '../shared/types';
import { recordedClaudeConversations, runningClaudeConversation } from './claude-process';
import { lockedCodexConversations, openCodexConversations } from './codex-process';
import { liveProcessBirths } from './external-sessions';

/** The profile folder of each account and of the original CLIs, where the CLIs keep their own records. */
export type Homes = ReadonlyMap<string, { provider: Provider; directory: string }>;
/** A time in which an account could have written to a conversation, or to any one if nothing names it. It was there by `seen`. */
export type Visit = { provider: Provider; accountId: string; nativeId: string | null; from: number; seen: number; until: number };

/** A conversation that a process has open. Another process has written to it since `until`. */
export type OpenConversation = { nativeId: string; startedAt: number; cwd?: string; until?: number };
/** Everything that one process has open, with a launch of the account that it runs for. A server works for the terminals of the account. */
export type OpenConversations = { run: WorkExecution; process: NonNullable<WorkExecution['process']>; server?: boolean; conversations: OpenConversation[] };

/** Which launches still run, and which conversations the CLIs themselves record as open in them. */
export async function observeLaunches(runs: WorkExecution[], homes: Homes, at: number) {
  const open = new Map<number, Omit<OpenConversations, 'process'>>(), unread = new Set<WorkExecution>();
  let problem: unknown;
  for (const run of runs) {
    const home = homes.get(run.accountId)?.directory, { pid, birth } = run.process!;
    if (!home || run.provider !== 'claude') continue;
    try {
      const conversation = await runningClaudeConversation(home, pid, Date.parse(`${birth} UTC`));
      if (!conversation) continue;
      // A conversation moved to the background continues in another process, which can outlive this one.
      if (conversation.pid !== pid) open.set(pid, { run, conversations: [] });
      open.set(conversation.pid, { run, conversations: [conversation] });
    } catch (error) { unread.add(run); problem ??= error; }
  }
  const codex = runs.flatMap(run => { const home = homes.get(run.accountId)?.directory; return home && run.provider === 'codex' ? [{ run, pid: run.process!.pid, home }] : []; });
  if (codex.length) try {
    const { processes, failed, problem: reason } = await openCodexConversations(codex.map(({ pid, home }) => ({ pid, home })), at);
    problem ??= reason;
    for (const { run, pid } of codex) if (failed.has(pid)) unread.add(run);
    for (const { pid, home, server, conversations } of processes) open.set(pid, { run: codex.find(item => item.home === home)!.run, server, conversations });
  } catch (error) { for (const { run } of codex) unread.add(run); problem ??= error; }
  const live = await liveProcessBirths([...new Set([...runs.map(run => run.process!.pid), ...open.keys()])].join(','));
  return {
    live, problem,
    // Without its record a running CLI can be in any conversation, so its launch waits for the next check.
    checked: runs.filter(run => !unread.has(run) || live.get(run.process!.pid) !== run.process!.birth),
    open: [...open].flatMap(([pid, item]) => {
      const birth = live.get(pid), { process } = item.run;
      // The PID of an ended launch can already belong to another program.
      return birth && (pid !== process!.pid || birth === process!.birth) ? [{ ...item, process: { pid, birth } }] : [];
    }),
  };
}

const missing = (error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return; throw error; };
const promptSchema = z.union([
  z.object({ sessionId: z.string(), timestamp: z.number() }).transform(row => ({ nativeId: row.sessionId, from: row.timestamp, seen: row.timestamp })),
  // Codex saves whole seconds.
  z.object({ session_id: z.string(), ts: z.number() }).transform(row => ({ nativeId: row.session_id, from: row.ts * 1000, seen: row.ts * 1000 + 999 })),
]);
const readPrompt = (line: string) => { try { return promptSchema.safeParse(JSON.parse(line)).data; } catch { /* The CLI can still be writing this row. */ } };
/**
 * The conversations in which an account sent a prompt after `since`, from the history that its CLI keeps for the arrow keys.
 * A row that cannot be read, or that the CLI is still writing, can name any conversation.
 */
async function askedConversations(directory: string, since: number): Promise<Pick<Visit, 'nativeId' | 'from' | 'seen'>[] | undefined> {
  const file = await openFile(join(directory, 'history.jsonl'), 'r').catch(missing);
  if (!file) return;
  try {
    const { size, mtimeMs } = await file.stat();
    if (mtimeMs <= since) return [];
    for (let length = 64 * 1024; ; length *= 4) {
      const start = Math.max(0, size - length), { buffer } = await file.read(Buffer.alloc(size - start), 0, size - start, start);
      const rows = buffer.toString('utf8').split('\n').slice(start ? 1 : 0).filter(Boolean).map(readPrompt);
      const known = rows.map(row => !!row && row.seen <= since).lastIndexOf(true);
      if (start && known < 0) continue;
      if (!rows.length) return;
      return rows.map(row => row ?? { nativeId: null, from: since + 1, seen: since + 1 }).filter((row, index) => row.seen > since && (row.nativeId !== null || index > known));
    }
  } finally { await file.close(); }
}

/**
 * When other accounts could have written to the conversations of `runs` after `since`. A launch only shows where its process
 * is at each check, and a CLI that SwapDesk did not start has none, so this reads the records of every account that shares a
 * provider with a run of another one.
 */
export async function visitedConversations(homes: Homes, runs: Pick<Visit, 'provider' | 'accountId' | 'nativeId'>[], since: number, at: number) {
  const visits: Visit[] = [], folders = new Map<string, string | void>();
  let problem: unknown;
  if (!runs.length) return { visits, problem };
  // An account can be the original CLI, also through a link.
  for (const [accountId, { directory }] of homes) try { folders.set(accountId, await realpath(directory).catch(missing)); }
  catch (error) { problem ??= error; }
  for (const [accountId, { provider, directory }] of homes) try {
    const folder = folders.get(accountId); if (!folder) continue;
    const others = runs.filter(run => run.provider === provider && run.accountId !== accountId && folders.get(run.accountId) !== folder).map(run => run.nativeId!);
    if (!others.length) continue;
    const own = runs.filter(run => run.accountId === accountId).map(run => run.nativeId!);
    const asked = await askedConversations(directory, since);
    const open: OpenConversation[] = provider === 'claude' ? await recordedClaudeConversations(directory, since)
      : await lockedCodexConversations(directory, [...new Set(others)].filter(id => !own.includes(id)), since, at);
    for (const { nativeId, startedAt, until = at } of open) visits.push({ provider, accountId, nativeId, from: startedAt, seen: startedAt, until });
    for (const { nativeId, from, seen } of asked ?? []) visits.push({ provider, accountId, nativeId: nativeId && nativeId.toLowerCase(), from: Math.max(from, since + 1), seen, until: at });
    if (asked) continue;
    // Without the history a changed record only shows that some conversation was opened or left.
    const records = await stat(join(directory, provider === 'claude' ? 'sessions' : 'thread-writer-locks')).catch(missing);
    const changed = Math.max(records?.mtimeMs ?? 0, ...open.map(item => item.startedAt));
    if (changed > since) visits.push({ provider, accountId, nativeId: null, from: since + 1, seen: since + 1, until: Math.min(Math.ceil(changed), at) });
  } catch (error) { problem ??= error; }
  return { visits, problem };
}
