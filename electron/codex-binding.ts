import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath, readdir } from 'node:fs/promises';
import { dirname, join, relative, isAbsolute, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { CodexJsonlScanner } from './codex-jsonl';
import type { CodexBinding } from '../shared/types';

export const HEADER_CHUNK = 64 * 1024;
const HEADER_CACHE_LIMIT = 6000;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: unknown): value is string => typeof value === 'string' && uuid.test(value);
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
type Meta = { id?: unknown; cwd?: unknown; source?: unknown; originator?: unknown };
export type Header = { kind: 'complete'; meta: Meta } | { kind: 'pending' | 'malformed' | 'unsafe' };
const fingerprint = (s: BigIntStats) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
// Codex adds lines to a conversation at any moment. Its first line, the only one read here, stays the same.
const sameHistory = (now: BigIntStats, before: BigIntStats) =>
  fingerprint(now) === fingerprint(before) || now.dev === before.dev && now.ino === before.ino && now.size > before.size;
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
    return { kind: 'unsafe' };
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
  } catch { return { kind: 'unsafe' }; }
  finally { await handle?.close(); }
}

type Candidate = { path: string; header: Header };
type Scan = { candidates: Candidate[]; incomplete: boolean };
export class CodexTranscripts {
  private scans = new Map<string, Promise<Scan>>();
  private cache = new Map<string, { fingerprint: string; header: Header }>();
  scan(profile: string): Promise<Scan> {
    const existing = this.scans.get(profile); if (existing) return existing;
    const scan = this.collect(profile).finally(() => this.scans.delete(profile));
    this.scans.set(profile, scan); return scan;
  }
  private async collect(profile: string): Promise<Scan> {
    const result: Scan = { candidates: [], incomplete: false }, seen = new Set<string>();
    const directories = [join(profile, 'sessions')];
    let evictable: string[] | undefined;
    const visit = async (directory: string) => {
      try {
        const directoryBefore = await safePath(profile, directory);
        if (!directoryBefore.isDirectory()) { result.incomplete = true; return; }
        for (const entry of await readdir(directory, { withFileTypes: true })) {
          const path = join(directory, entry.name);
          if (entry.isSymbolicLink()) { result.incomplete = true; this.cache.delete(path); continue; }
          if (entry.isDirectory()) { directories.push(path); continue; }
          if (!entry.name.endsWith('.jsonl')) continue;
          seen.add(path);
          const stat = await safePath(profile, path), key = fingerprint(stat);
          const cached = this.cache.get(path);
          const hit = stat.isFile() && cached?.fingerprint === key;
          const header: Header = hit ? sameHistory(await safePath(profile, path), stat) ? cached.header : { kind: 'pending' } : await readHeader(profile, path, stat);
          if (header.kind === 'pending' || header.kind === 'unsafe') this.cache.delete(path);
          else if (!hit) {
            // Admit misses without evicting hits later in the same ordered scan.
            // Reserve at least half the cache for the other active profiles.
            if (!cached && this.cache.size >= HEADER_CACHE_LIMIT) {
              evictable ??= [...this.cache.keys()].filter(key => !inside(profile, key)).slice(HEADER_CACHE_LIMIT / 2);
              const victim = evictable.pop(); if (victim) this.cache.delete(victim);
            }
            if (cached || this.cache.size < HEADER_CACHE_LIMIT) this.cache.set(path, { fingerprint: key, header });
          }
          result.candidates.push({ path, header });
        }
        if (fingerprint(await safePath(profile, directory)) !== fingerprint(directoryBefore)) result.incomplete = true;
      } catch (error) { if (!(directory === join(profile, 'sessions') && (error as NodeJS.ErrnoException).code === 'ENOENT')) result.incomplete = true; }
    };
    let root: string;
    try { root = await realpath(profile); } catch { return { candidates: [], incomplete: true }; }
    while (directories.length) await visit(directories.pop()!);
    if (await realpath(profile).catch(() => '') !== root) result.incomplete = true;
    for (const path of this.cache.keys()) if (inside(profile, path) && !seen.has(path)) this.cache.delete(path);
    return result;
  }
}
