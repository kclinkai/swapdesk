import { existsSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readReadonlySqlite } from './sqlite-readonly';
import { matchingFilePrefixes, type FileReference } from './file-publication';

export type HistoryRecord = { path: string; profile: string; snapshot: FileReference; timestamp?: string | null };
export type HistoryResolution = { path: string; expected: Record<string, string>; replaceDivergent?: boolean };
export type HistoryResolutions = Record<string, HistoryResolution>;
export class CodexHistoryConflict extends Error {
  constructor(readonly sessionId: string, readonly rolloutId: string, readonly choices: { path: string; profile: string; timestamp: string | null; replacesDestination: boolean }[], readonly expected: Record<string, string>) {
    super(`계정 폴더에 서로 다른 내용의 같은 세션이 있습니다. 일반 터미널에서 codex resume ${sessionId}를 실행하고 이어갈 기록을 선택하세요. 원본은 보존됩니다.`);
  }
}
function regular(path: string) {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('대화 선택 저장소가 일반 파일이 아닙니다. 기존 기록은 변경하지 않았습니다.');
    return true;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  return false;
}

function savedSelection(db: DatabaseSync, sessionId: string) {
  if (!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='selections'").get()) return undefined;
  return db.prepare('SELECT ignored FROM selections WHERE session_id=?').get(sessionId)?.ignored;
}
function readSelection(path: string, sessionId: string, home: string) {
  const sidecars = ['-wal', '-shm', '-journal'].map(suffix => regular(path + suffix));
  if (!regular(path)) {
    if (sidecars.some(Boolean)) throw new Error('대화 선택 저장소의 본 파일이 없습니다. 보존 기록을 확인하세요.');
    return undefined;
  }
  return readReadonlySqlite(path, [home], db => savedSelection(db, sessionId));
}

export function historySelection(home: string, sessionId: string) {
  const folder = join(home, '.swapdesk');
  const path = join(folder, 'codex-history.sqlite');
  const saved = readSelection(path, sessionId, home);
  if (saved !== undefined && typeof saved !== 'string') throw new Error('대화 선택 기록을 읽을 수 없습니다. 기존 기록은 변경하지 않았습니다.');
  const ignored: Record<string, string> = typeof saved === 'string' ? JSON.parse(saved) : {};
  if (!ignored || typeof ignored !== 'object' || Array.isArray(ignored) || Object.entries(ignored).some(([key, value]) => !isAbsolute(key) || !/^[a-f0-9]{64}$/.test(value))) throw new Error('대화 선택 기록을 읽을 수 없습니다. 기존 기록은 변경하지 않았습니다.');
  let changed = false, closed = false;
  const verify = () => {
    if (closed) throw new Error('대화 선택 준비가 종료됐습니다.');
    if (readSelection(path, sessionId, home) !== saved) throw new Error('대화 선택 기록이 준비 중 변경됐습니다. 기존 CLI를 종료한 뒤 다시 실행하세요.');
  };
  return {
    verify,
    select<T extends HistoryRecord>(rolloutId: string, records: T[], previous: T | undefined, resolution?: HistoryResolution): T[] {
      const fingerprints = Object.fromEntries(records.map(record => [record.path, record.snapshot.digest]));
      if (resolution && (Object.keys(resolution.expected).length !== records.length || records.some(record => resolution.expected[record.path] !== fingerprints[record.path]))) throw new Error('선택하는 동안 대화 기록이 변경되었습니다. 기존 CLI를 종료한 뒤 다시 실행하세요.');
      const candidates = records.filter(record => record === previous || ignored[record.path] !== fingerprints[record.path]);
      if (!candidates.length && !resolution) throw new Error('선택했던 대화 기록을 찾을 수 없습니다. 원래 계정 폴더를 연결한 뒤 다시 실행하세요.');
      const snapshots = (resolution ? records : candidates).map(record => record.snapshot);
      const comparisons = new Map<T, Set<FileReference>>();
      const extendsRecord = (longer: T, shorter: T) => {
        if (longer.snapshot.size < shorter.snapshot.size) return false;
        if (longer.snapshot.size === shorter.snapshot.size) return longer.snapshot.digest === shorter.snapshot.digest;
        let found = comparisons.get(longer);
        if (!found) { found = matchingFilePrefixes(longer.snapshot, snapshots); comparisons.set(longer, found); }
        return found.has(shorter.snapshot);
      };
      const longest = candidates[0];
      if (!resolution && candidates.every(record => extendsRecord(longest, record))) return candidates;
      if (rolloutId !== sessionId) throw new Error(`대화가 참조하는 원본 기록 ${rolloutId}에 서로 다른 내용이 있습니다. 참조 기록은 선택하거나 덮어쓰지 않았습니다. 원본 계정에서 이어가세요.`);
      if (!resolution) {
        const branches = candidates.filter((record, index) => !candidates.some((other, j) => j !== index && extendsRecord(other, record) && (other.snapshot.size > record.snapshot.size || j < index)));
        throw new CodexHistoryConflict(sessionId, rolloutId, branches.map(record => ({ path: record.path, profile: record.profile, timestamp: record.timestamp ?? null, replacesDestination: !!previous && !extendsRecord(record, previous) })), fingerprints);
      }
      const selected = records.find(record => record.path === resolution.path);
      if (!selected) throw new Error('선택한 대화 기록을 찾을 수 없습니다. 다시 실행하세요.');
      if (previous && !extendsRecord(selected, previous) && !resolution.replaceDivergent) throw new Error('대상 계정에 다른 대화 기록이 있습니다. 덮어쓰지 않았습니다. 해당 기록이 있는 계정이나 새 계정을 선택한 뒤 다시 실행하세요.');
      const compatible = records.filter(record => extendsRecord(selected, record));
      for (const record of records) {
        if (compatible.includes(record)) delete ignored[record.path];
        else ignored[record.path] = fingerprints[record.path];
      }
      changed = true;
      return compatible;
    },
    apply() {
      verify(); if (!changed) return;
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      if (!existsSync(path)) {
        try { writeFileSync(path, '', { flag: 'wx', mode: 0o600 }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      }
      for (const suffix of ['', '-wal', '-shm']) regular(path + suffix);
      const db = new DatabaseSync(path);
      try {
        db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE');
        if (savedSelection(db, sessionId) !== saved) throw new Error('대화 선택 기록이 준비 중 변경됐습니다. 기존 CLI를 종료한 뒤 다시 실행하세요.');
        db.exec('CREATE TABLE IF NOT EXISTS selections (session_id TEXT PRIMARY KEY, ignored TEXT NOT NULL)');
        db.prepare('INSERT INTO selections (session_id,ignored) VALUES (?,?) ON CONFLICT(session_id) DO UPDATE SET ignored=excluded.ignored').run(sessionId, JSON.stringify(ignored));
        db.exec('COMMIT');
      } finally { db.close(); }
    },
    close() { closed = true; },
  };
}
