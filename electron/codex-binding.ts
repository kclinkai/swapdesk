import { constants, lstatSync, type BigIntStats } from 'node:fs';
import { lstat, open, realpath, readdir } from 'node:fs/promises';
import { dirname, join, relative, isAbsolute, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { CodexJsonlScanner } from './codex-jsonl';
import { conversationId } from '../shared/conversation-id';
import type { CodexBinding } from '../shared/types';

export const HEADER_CHUNK = 64 * 1024;
// Some file systems keep times in steps of up to two seconds, so a later change in the same step would look like none.
const SETTLED = 3000;
export const isUuid = (value: unknown): value is string => conversationId.safeParse(value).success;
export const recoveryHint = '계정 상세에서 ‘대화 이어가기 명령 복사’로 원본 대화를 선택하세요. 이어가지 않으려면 ‘새 작업’을 시작하세요.';
export function newCodexBinding(): CodexBinding {
  const executionId = randomUUID();
  return { version: 1, executionId, originator: `Codex SwapDesk ${executionId}`, status: 'pending' };
}
export function validBinding(value: unknown): value is CodexBinding {
  if (!value || typeof value !== 'object') return false;
  const v = value as CodexBinding;
  return v.invalid === undefined && v.version === 1 && isUuid(v.executionId) && v.originator === `Codex SwapDesk ${v.executionId}` && ['pending', 'verified', 'blocked'].includes(v.status) && (v.error === undefined || typeof v.error === 'string');
}
/** The mark that the app gave an earlier run. It is what connects a conversation in its folder to work. */
export function recordedCodexBinding(originator: unknown): CodexBinding | undefined {
  const binding = { version: 1, executionId: typeof originator === 'string' ? originator.slice(-36) : '', originator, status: 'verified' };
  return validBinding(binding) ? binding : undefined;
}
type Meta = { id?: string; cwd?: string; source?: string; originator?: string };
export type Header = { kind: 'complete'; meta: Meta } | { kind: 'pending' | 'malformed' } | { kind: 'unsafe'; cause?: unknown };
const fingerprint = (s: BigIntStats) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
// Codex adds lines to a conversation at any moment. Its first line, the only one read here, stays the same.
const sameHistory = (now: BigIntStats, before: BigIntStats) =>
  fingerprint(now) === fingerprint(before) || now.dev === before.dev && now.ino === before.ino && now.size > before.size;
const settled = (stat: BigIntStats, now: number) => now - Number(stat.ctimeMs) > SETTLED;
function inside(root: string, path: string) { const r = relative(root, path); return r !== '..' && !r.startsWith('../') && !isAbsolute(r); }
async function safePath(profile: string, path: string) {
  const [root, canonical, metadata] = await Promise.all([realpath(profile), realpath(path), lstat(path, { bigint: true })]);
  const expected = join(root, relative(profile, path));
  if (!inside(profile, path) || !inside(root, canonical) || canonical !== expected || metadata.isSymbolicLink()) throw new Error('unsafe');
  return metadata;
}

export async function readCodexHeader(profile: string, path: string): Promise<Header | { kind: 'missing' }> {
  try { return await readHeader(profile, path, await safePath(profile, path)); }
  catch (error) {
    // realpath can also report ENOENT for a broken link or a missing ancestor.
    const notFound = (cause: unknown) => cause instanceof Error && 'code' in cause && cause.code === 'ENOENT';
    const parent = dirname(path);
    if (notFound(error) && path === resolve(path) &&
        path.endsWith('.jsonl') && inside(join(profile, 'sessions'), parent)) {
      try {
        const before = await safePath(profile, parent);
        const absent = await lstat(path).then(() => false, notFound);
        if (absent && before.isDirectory() && fingerprint(before) === fingerprint(await safePath(profile, parent)))
          return { kind: 'missing' };
      } catch { /* Keep uncertain locations blocked. */ }
    }
    return { kind: 'unsafe', cause: error };
  }
}
async function readHeader(profile: string, path: string, before: BigIntStats): Promise<Header> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    if (!before.isFile()) return { kind: 'unsafe' };
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!sameHistory(await handle.stat({ bigint: true }), before)) return { kind: 'unsafe' };
    const scanner = new CodexJsonlScanner(); let position = 0, result: Header = { kind: 'pending' };
    const chunk = Buffer.allocUnsafe(Math.min(Number(before.size), HEADER_CHUNK));
    while (true) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (!bytesRead) break;
      const bytes = chunk.subarray(0, bytesRead), lf = bytes.indexOf(10);
      if (lf >= 0) {
        try {
          scanner.push(bytes.subarray(0, lf + 1)); scanner.finish();
          const parsed = scanner.firstRow, payload = parsed?.payload;
          const short = (value: unknown, max: number) => typeof value === 'string' && value.length <= max ? value : undefined;
          result = parsed?.type === 'session_meta' && payload && typeof payload === 'object' && !Array.isArray(payload)
            ? { kind: 'complete', meta: { id: short((payload as Meta).id, 64), cwd: short((payload as Meta).cwd, 4096), source: short((payload as Meta).source, 128), originator: short((payload as Meta).originator, 128) } }
            : { kind: 'malformed' };
        } catch { result = { kind: 'malformed' }; }
        break;
      }
      try { scanner.push(bytes); } catch { result = { kind: 'malformed' }; break; }
      position += bytesRead;
    }
    if (!sameHistory(await handle.stat({ bigint: true }), before) || !sameHistory(await safePath(profile, path), before)) return { kind: 'pending' };
    return result;
  } catch (cause) { return { kind: 'unsafe', cause }; }
  finally { await handle?.close(); }
}

type Candidate = { path: string; header: Header };
// An account can have tens of thousands of these, so only what later scans use stays in memory.
type Finished = { ino: number; size: number; changed: number; malformed: boolean; id?: string; originator?: string };
type Folder = { fingerprint?: string; folders: string[]; files: Map<string, Finished | undefined> };
/** `others` are the finished conversations of other work, and `candidates` all other files. */
type Scan = { candidates: Candidate[]; others: Finished[]; incomplete: boolean };
export class CodexTranscripts {
  private scans = new Map<string, Promise<Scan>>();
  private folders = new Map<string, Folder>();
  /** Files that carry the `originator` are read on every scan, because one of them becomes the conversation of the work. */
  scan(profile: string, originator: string): Promise<Scan> {
    const key = `${originator}:${profile}`, existing = this.scans.get(key); if (existing) return existing;
    const scan = this.collect(profile, originator).finally(() => this.scans.delete(key));
    this.scans.set(key, scan); return scan;
  }
  private async collect(profile: string, originator: string): Promise<Scan> {
    const result: Scan = { candidates: [], others: [], incomplete: false }, visited = new Set<string>(), originators = new Map<string, string>();
    const directories = [join(profile, 'sessions')];
    const check = async (path: string, known?: Finished): Promise<Finished | undefined> => {
      if (known && known.originator !== originator) {
        // The file with this inode passed safePath when it was read, and nothing of it is read here.
        const now = lstatSync(path, { bigint: true }), size = Number(now.size);
        const untouched = size === known.size && Number(now.ctimeNs) === known.changed, longer = !known.malformed && size > known.size;
        if (Number(now.ino) === known.ino && (untouched || longer)) {
          if (known.malformed) result.candidates.push({ path, header: { kind: 'malformed' } }); else result.others.push(known);
          return known;
        }
      }
      const now = Date.now(), stat = await safePath(profile, path), header = await readHeader(profile, path, stat);
      const file: Finished = { ino: Number(stat.ino), size: Number(stat.size), changed: Number(stat.ctimeNs), malformed: header.kind !== 'complete' };
      if (header.kind === 'complete') {
        const { id, originator: marker } = header.meta;
        file.id = id;
        // One execution or CLI writes many files.
        if (marker !== undefined) { file.originator = originators.get(marker) ?? marker; originators.set(file.originator, file.originator); }
      }
      if (header.kind === 'complete' && file.originator !== originator) result.others.push(file); else result.candidates.push({ path, header });
      if (header.kind === 'complete' || header.kind === 'malformed' && settled(stat, now)) return file;
    };
    const visit = async (directory: string) => {
      visited.add(directory);
      try {
        const known = this.folders.get(directory);
        // The same inode and times mean that no entry was created, replaced, linked or removed since safePath checked this folder and its files.
        if (known?.fingerprint === fingerprint(lstatSync(directory, { bigint: true }))) {
          for (const path of known.folders) directories.push(path);
          for (const [name, file] of known.files) {
            // Codex only adds lines, which does not change the folder, so an unfinished first line is read again.
            if (file && !file.malformed && file.originator !== originator) result.others.push(file);
            else known.files.set(name, await check(join(directory, name), file));
          }
          return;
        }
        const now = Date.now(), before = await safePath(profile, directory);
        if (!before.isDirectory()) { result.incomplete = true; return; }
        const folder: Folder = { folders: [], files: new Map() }; let linked = false;
        for (const entry of await readdir(directory, { withFileTypes: true })) {
          const path = join(directory, entry.name);
          if (entry.isSymbolicLink()) { result.incomplete = linked = true; continue; }
          if (entry.isDirectory()) { directories.push(path); folder.folders.push(path); continue; }
          if (entry.name.endsWith('.jsonl')) folder.files.set(entry.name, await check(path, known?.files.get(entry.name)));
        }
        if (fingerprint(await safePath(profile, directory)) !== fingerprint(before)) result.incomplete = true;
        else if (!linked && settled(before, now)) folder.fingerprint = fingerprint(before);
        this.folders.set(directory, folder);
      } catch (error) { if (!(directory === join(profile, 'sessions') && (error as NodeJS.ErrnoException).code === 'ENOENT')) result.incomplete = true; }
    };
    let root: string;
    try { root = await realpath(profile); } catch { return { candidates: [], others: [], incomplete: true }; }
    while (directories.length) await visit(directories.pop()!);
    if (await realpath(profile).catch(() => '') !== root) result.incomplete = true;
    for (const path of this.folders.keys()) if (!visited.has(path) && inside(profile, path)) this.folders.delete(path);
    return result;
  }
}
