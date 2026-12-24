import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Account } from '../shared/types';
import type { RecordProblem, StateRecord } from '../shared/state-records';
import { parseProfileRoots, unprovenProfile, unprovenReason } from './profile-roots';
import { parseCliSettings } from './cli-settings';
import { parseSharedSettings } from './shared-profile-settings';
import { parseTerminalConfig } from './terminal-integration';
import { StateFileWriter } from './state-file';
import { RecordError } from './state-records';
import { sqliteDamaged } from './sqlite-readonly';

type WatchedRecord = Exclude<StateRecord, 'usage.sqlite'>;
type Checked = { stamp: string; problem?: RecordProblem['problem']; value?: unknown };
type Block = { kind: 'record' | 'folder'; reason: string };
const parsed = (parse: (file: string, bytes: Uint8Array) => unknown) => (file: string) => {
  const bytes = new StateFileWriter(file).read(Number.MAX_SAFE_INTEGER);
  return bytes && parse(file, bytes);
};
function checkGoals(file: string) {
  let db: DatabaseSync | undefined, found: unknown;
  try { db = new DatabaseSync(file, { readOnly: true }); found = db.prepare('PRAGMA quick_check(1)').get()?.quick_check; }
  catch (error) {
    // A CLI that is saving holds the file (5), and after a crash the next one that opens it for writing restores it (8).
    if ([5, 8].includes(((error as { errcode?: number }).errcode ?? 0) & 0xff)) return;
    if (!sqliteDamaged(error)) throw error;
  } finally { db?.close(); }
  if (found !== 'ok') throw new RecordError('damaged', `${file}: ${String(found)}`);
}
const readers: Record<WatchedRecord, (file: string) => unknown> = {
  'profile-roots.json': parsed(parseProfileRoots), 'cli-settings.json': parsed(parseCliSettings),
  'shared-profile-settings.json': parsed(parseSharedSettings), 'shared-claude-preferences.json': parsed(parseSharedSettings),
  'codex-goals.sqlite': checkGoals, 'terminal.json': parsed(parseTerminalConfig),
};
const unregistered = '계정 폴더 등록 기록을 읽지 못해 작업을 시작할 수 없습니다. 화면 위쪽 안내를 확인하세요.';
const unshared = '공통 설정 기록을 읽지 못해 작업을 시작할 수 없습니다. 화면 위쪽 안내를 확인하세요.';

/** Watches the records that stop work when they cannot be read. It never changes them. */
export class StateRecords {
  private readonly checked = new Map<WatchedRecord, Checked>();
  constructor(private readonly directory: string) {}
  private check(record: WatchedRecord): Omit<Checked, 'stamp'> | undefined {
    const file = join(this.directory, record);
    for (let retry = false; ; retry = true) {
      try {
        const entry = lstatSync(file, { bigint: true, throwIfNoEntry: false });
        if (!entry) return; // The next use writes a new one.
        const stamp = `${entry.dev}:${entry.ino}:${entry.size}:${entry.mtimeNs}:${entry.ctimeNs}:${entry.mode}`, known = this.checked.get(record);
        if (known?.stamp === stamp) return known;
        const next: Checked = { stamp };
        try { next.value = readers[record](file); }
        catch (error) { if (!(error instanceof RecordError)) throw error; next.problem = error.problem; }
        this.checked.set(record, next);
        return next;
      } catch {
        // Another process can replace the file during the read. What stays unreadable is reported without a guess about its contents.
        if (retry) return { problem: 'unreadable' };
      }
    }
  }
  problems(): RecordProblem[] {
    return (Object.keys(readers) as WatchedRecord[]).flatMap(record => {
      const problem = this.check(record)?.problem;
      return problem ? [{ record, problem }] : [];
    });
  }
  /** Why each account cannot start work now. */
  blocks(accounts: Account[], problems = this.problems()) {
    const roots = this.check('profile-roots.json')?.value as ReturnType<typeof parseProfileRoots> | undefined;
    const damaged = (records: StateRecord[]) => problems.some(({ record }) => records.includes(record));
    const settings = damaged(['cli-settings.json', 'shared-profile-settings.json', 'shared-claude-preferences.json']), registry = damaged(['profile-roots.json']);
    const blocks = new Map<string, Block>();
    for (const account of accounts) {
      if (registry && account.owned) blocks.set(account.id, { kind: 'record', reason: unregistered });
      else if (settings) blocks.set(account.id, { kind: 'record', reason: unshared });
      else if (unprovenProfile(roots?.roots[account.id])) blocks.set(account.id, { kind: 'folder', reason: unprovenReason(account) });
    }
    return blocks;
  }
}
