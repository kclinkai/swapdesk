import { access, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as z from 'zod';
import { processBirth } from './external-sessions';

const processSchema = z.object({
  pid: z.number(), sessionId: z.string().uuid(), cwd: z.string().optional(), startedAt: z.number(), sessionSince: z.number().optional(),
  kind: z.string().optional(), jobId: z.string().optional(), parkedJobId: z.string().optional(),
});
const jobSchema = z.object({ movedFromSessionId: z.string().optional(), sessionId: z.string().uuid(), createdAt: z.iso.datetime() });
async function readProcess(directory: string, pid: number) {
  let text: string;
  try { text = await readFile(join(directory, 'sessions', `${pid}.json`), 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  let value: unknown;
  // The CLI can be rewriting the record; the next poll reads it again.
  try { value = JSON.parse(text); } catch { return; }
  const record = processSchema.safeParse(value).data;
  return record?.pid === pid ? record : undefined;
}
// Claude keeps running a conversation in a background process of the same account after ← or /background,
// even when its terminal closes. A crash leaves the record behind, and its PID can belong to another program.
const running = (record: { pid: number; startedAt: number }) => !(Date.parse(`${processBirth(record.pid)} UTC`) > record.startedAt);
async function processFiles(directory: string) {
  return (await readdir(join(directory, 'sessions')).catch(error => { if (error.code === 'ENOENT') return []; throw error; })).filter(name => /^\d+\.json$/.test(name));
}
type Matches = (record: { sessionId: string; jobId?: string }) => boolean;
function runsJob(record: Awaited<ReturnType<typeof readProcess>>, matches: Matches) {
  if (record?.kind !== 'bg' || !record.jobId || !matches(record)) return false;
  try { return running(record); }
  catch { return false; /* The process has ended. */ }
}
async function backgroundProcess(directory: string, matches: Matches) {
  return (await Promise.all((await processFiles(directory)).map(name => readProcess(directory, parseInt(name))))).find(record => runsJob(record, matches));
}
// The regular check asks for the same job of every work in the background, so the record that last named it is read first.
const jobProcesses = new Map<string, number>();
async function jobProcess(directory: string, job: string) {
  const key = join(directory, 'jobs', job), pid = jobProcesses.get(key), matches: Matches = record => record.jobId === job;
  const known = pid && await readProcess(directory, pid);
  if (known && runsJob(known, matches)) return known;
  const found = await backgroundProcess(directory, matches);
  if (found) jobProcesses.set(key, found.pid); else jobProcesses.delete(key);
  return found;
}
// No process has the PID (ESRCH), or it now belongs to a program of another user (EPERM).
const ended = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };
/** Every background job of the account that still runs. Rejects when a job could be missing from the answer. */
export async function backgroundClaudeJobs(directory: string) {
  await access(directory);
  const records = (await Promise.all((await processFiles(directory)).map(async name => {
    let text: string;
    try { text = await readFile(join(directory, 'sessions', name), 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    try { return [processSchema.parse(JSON.parse(text))]; }
    catch (error) { if (ended(parseInt(name))) return []; throw error; }
  }))).flat();
  return records.filter(record => record.kind === 'bg').flatMap(record => {
    // Checked first because reading the start time of an ended process has to launch ps.
    if (ended(record.pid)) return [];
    try { if (!running(record)) return []; }
    catch (error) { if (ended(record.pid)) return []; throw error; }
    const id = z.string().regex(/^[\w-]+$/).parse(record.jobId);
    // The terminal of a conversation moved with ← names its job before the job's copy of the conversation is saved.
    return [{ id, nativeIds: [record.sessionId, ...records.filter(item => item.parkedJobId === id).map(item => item.sessionId)] }];
  });
}
/** The background job that still runs this conversation, or the one opened in this terminal. */
export async function backgroundClaudeJob(directory: string, nativeId: string, pid?: number) {
  const parked = pid && (await readProcess(directory, pid))?.parkedJobId;
  const job = await backgroundProcess(directory, record => record.sessionId === nativeId || record.jobId === parked);
  return job && { id: job.jobId!, cwd: job.cwd };
}
// The CLI records the folder and conversation of each live process here and replaces them on /cd, /clear and /resume.
// After a move to the background the terminal shows a copy of its conversation, which the job's own process records.
// Versions without this record cannot be followed. A reused PID can expose an older process's record.
export async function openClaudeConversation(directory: string, pid: number, startedAt: number, attached?: string) {
  const record = await readProcess(directory, pid), own = record && record.startedAt >= startedAt ? record : undefined;
  const job = attached ?? own?.parkedJobId;
  if (job) {
    const background = await jobProcess(directory, job);
    return background && { cwd: background.cwd, moved: { nativeId: background.sessionId, at: background.sessionSince ?? background.startedAt, copied: true } };
  }
  return own && { cwd: own.cwd, moved: own.sessionSince === undefined ? undefined : { nativeId: own.sessionId, at: own.sessionSince, copied: false } };
}
/**
 * The background conversation that a first input of /background started from this one, which itself was never saved.
 * Only the job's record names both, and Claude drops the origin from it when the first turn ends.
 */
export async function startedClaudeConversation(directory: string, nativeId: string) {
  const jobs = join(directory, 'jobs');
  for (const name of await readdir(jobs).catch(error => { if (error.code === 'ENOENT') return []; throw error; })) {
    let text: string;
    try { text = await readFile(join(jobs, name, 'state.json'), 'utf8'); }
    catch (error) { if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code!)) continue; throw error; }
    let value: unknown;
    try { value = JSON.parse(text); } catch { continue; /* Claude is rewriting the record of another job. */ }
    const job = jobSchema.safeParse(value).data;
    if (job?.movedFromSessionId === nativeId) return { nativeId: job.sessionId, at: Date.parse(job.createdAt), copied: true };
  }
}
