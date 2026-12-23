import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { codexRolloutLookup, rolloutCopyId } from './codex-rollout';
import { explained } from './operation-error';

const version = (name: string) => Number(name.match(/^state_(\d+)\.sqlite$/)?.[1] ?? -1);

/** The copy of a conversation that Codex wrote last in this folder. Its database keeps the path, and Codex opens that file as long as it exists. */
export function savedRolloutCopy(directory: string, conversation: string) {
  const name = readdirSync(directory).filter(name => version(name) >= 0).sort((a, b) => version(a) - version(b)).at(-1);
  if (!name) return undefined;
  try {
    // Running Codex processes keep writing here. A connection of its own reads one consistent row, which a copy of the files would not.
    const db = new DatabaseSync(join(directory, name), { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF');
      if (!db.prepare("SELECT 1 FROM pragma_table_info('threads') WHERE name='rollout_path'").get()) return undefined;
      const path = db.prepare('SELECT rollout_path FROM threads WHERE id=?').get(conversation)?.rollout_path;
      return typeof path === 'string' && existsSync(path) ? rolloutCopyId(path, conversation) : undefined;
    } finally { db.close(); }
  } catch (error) {
    // SQLite calls this file malformed (11) or not a database (26). Codex replaces it with a new one, so there is no saved path left.
    if ([11, 26].includes((error as { errcode?: number }).errcode! & 0xff)) return undefined;
    throw explained('Codex가 이 대화의 어느 기록을 여는지 확인하지 못했습니다. 잠시 후 다시 시도하세요.', error);
  }
}

/**
 * The copy that Codex opens to resume a conversation. Going back to an earlier request continues it in another file.
 * Without a saved path, Codex takes the file that was started last. `added` is a copy that is about to arrive here.
 */
export function resumedRolloutCopy(directory: string, files: ReturnType<typeof codexRolloutLookup>, conversation: string, added = conversation) {
  const newest = [files.latest(conversation) ?? conversation, added].filter(copy => copy !== conversation).sort().at(-1);
  return newest ? savedRolloutCopy(directory, conversation) ?? newest : conversation;
}

/** The file that Codex opens in place of the connected one, if it can be told. */
export function resumedRollout(directory: string, path: string, conversation: string) {
  const files = codexRolloutLookup(directory), copy = resumedRolloutCopy(directory, files, conversation);
  const [next, ...others] = copy === rolloutCopyId(path, conversation) ? [] : files.find(copy);
  return others.length ? undefined : next;
}
