import * as z from 'zod';
import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { codexRuleSchema, type CodexRule, type StorageLocation } from '../shared/codex-storage';
import { OperationError } from '../shared/operation-error';
import { StateFileWriter, StatePublicationError, STATE_FILE_MAX_BYTES } from './state-file';

const schema = z.object({
  version: z.literal(1),
  rules: z.array(codexRuleSchema.safeExtend({ path: z.string().min(1).max(4096) })).refine(rows =>
    new Set(rows.map(row => row.location)).size === rows.length),
}).strict();
type Saved = z.infer<typeof schema>['rules'][number];
type Checkpoint = NonNullable<CodexRule['last']>;
type Snapshot = { rules: Saved[]; before: Buffer | null };
const max = Number.MAX_SAFE_INTEGER;
const receiptSize = (last?: Checkpoint) => last ? Buffer.byteLength(',"last":' + JSON.stringify(last)) : 0;
const maxReceiptSize = receiptSize({
  status: 'unavailable', at: 8_640_000_000_000_000, deleted: max, skipped: max, bytes: max, allocatedBytes: max,
});
const changed = () => new OperationError('conflict', '대화 정리 설정이 변경되었습니다. 저장 위치를 다시 확인하세요.', true);

export class StorageSpaceError extends StatePublicationError {
  constructor(error: StatePublicationError) {
    super(error.publication, error);
    this.message = error.publication === 'not-published'
      ? '저장 공간이 부족해 대화 정리 설정을 저장하지 못했습니다. 공간을 확보한 뒤 다시 시도하세요.'
      : '저장 공간이 부족해 대화 정리 설정 저장을 마치지 못했습니다. 공간을 확보한 뒤 설정을 다시 확인하세요.';
  }
}

// A directory sync failure wraps the original errno. Cleanup can also add a secondary error.
function isDiskFull(error: unknown): boolean {
  if (error instanceof AggregateError) return isDiskFull(error.errors[0]);
  return error instanceof Error && ((error as NodeJS.ErrnoException).code === 'ENOSPC' || isDiskFull(error.cause));
}

// Keep retention choices out of ordinary dashboard snapshots. A scanner
// must never replace an unreadable policy with an empty list of exclusions.
export class CodexStoragePolicy {
  private writer: StateFileWriter;
  constructor(directory: string) {
    this.writer = new StateFileWriter(join(directory, 'codex-storage.json'));
  }
  private read(): Snapshot {
    try {
      const before = this.writer.read();
      if (!before) return { rules: [], before };
      const { rules } = schema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(before)));
      return { rules, before };
    } catch {
      throw new OperationError('storage', '대화 정리 설정을 읽을 수 없어 삭제를 중단했습니다. 설정 파일을 확인하세요.');
    }
  }
  private write(snapshot: Snapshot, rule?: Saved) {
    const rules = snapshot.rules.filter(row => row.location !== rule?.location && (row.days !== null || row.kept.length));
    if (rule && (rule.days !== null || rule.kept.length)) rules.push(rule);
    const bytes = Buffer.from(JSON.stringify(schema.parse({ version: 1, rules })));
    const reserved = rules.reduce((sum, row) => sum + (row.days ? maxReceiptSize - receiptSize(row.last) : 0), 0);
    if (bytes.length + reserved > STATE_FILE_MAX_BYTES) throw new OperationError('capacity', '보존할 대화가 너무 많습니다. 선택한 대화 수를 줄여 주세요.');
    try { this.writer.write(bytes, snapshot.before); }
    catch (error) {
      if (error instanceof StatePublicationError && isDiskFull(error.cause)) throw new StorageSpaceError(error);
      throw error;
    }
  }
  all(): Map<string, { path: string; rule: CodexRule }> {
    return new Map(this.read().rules.map(({ path, ...rule }) => [rule.location, { path, rule }]));
  }
  private current(location: StorageLocation, revision: string | null, pins?: ReadonlySet<string>) {
    const snapshot = this.read();
    const existing = snapshot.rules.find(row => row.location === location.id);
    if ((existing?.revision ?? null) !== revision || existing && existing.path !== location.path) throw changed();
    if (pins && !isDeepStrictEqual(pins, new Set(snapshot.rules.flatMap(row => row.kept)))) throw changed();
    return { snapshot, existing };
  }
  guard(location: StorageLocation, pins: ReadonlySet<string>) {
    const stamp = () => {
      this.writer.assertRoot();
      const entry = lstatSync(this.writer.file, { bigint: true, throwIfNoEntry: false });
      return entry ? [entry.dev, entry.ino, entry.size, entry.ctimeNs, entry.mtimeNs].join(':') : '';
    };
    const before = stamp();
    this.current(location, location.rule?.revision ?? null, pins);
    const verify = () => { if (stamp() !== before) throw changed(); };
    verify();
    return verify;
  }
  configure(location: StorageLocation, revision: string | null, days: number | null) {
    const { snapshot, existing } = this.current(location, revision);
    if (days === null && !existing?.days) return;
    this.write(snapshot, {
      location: location.id, path: location.path, days, enabledAt: days === null ? null : Date.now(),
      kept: existing?.kept ?? [], revision: randomUUID(),
    });
  }
  keep(location: StorageLocation, revision: string | null, keys: readonly string[], keep: boolean, pins: ReadonlySet<string>) {
    const { snapshot, existing } = this.current(location, revision, pins);
    if (!keep) {
      const removed = new Set(keys);
      let updated = false;
      for (const rule of snapshot.rules) {
        const kept = rule.kept.filter(key => !removed.has(key));
        if (kept.length === rule.kept.length) continue;
        rule.kept = kept;
        rule.revision = randomUUID();
        updated = true;
      }
      if (updated) this.write(snapshot);
      return;
    }
    const kept = new Set(existing?.kept);
    const size = kept.size;
    for (const key of keys) if (!pins.has(key)) kept.add(key);
    if (size === kept.size) return;
    if (kept.size > 10000) throw new OperationError('capacity', '보존할 대화가 너무 많습니다. 선택한 대화 수를 줄여 주세요.');
    this.write(snapshot, {
      location: location.id, path: location.path, days: null, enabledAt: null,
      ...existing, kept: [...kept], revision: randomUUID(),
    });
  }
  checkpoint(location: StorageLocation, last: Checkpoint | undefined) {
    const { snapshot, existing } = this.current(location, location.rule?.revision ?? null);
    if (!existing?.days) throw changed();
    const { path, ...next } = { ...existing, last, revision: randomUUID() };
    try { this.write(snapshot, { ...next, path }); }
    catch (error) {
      if (error instanceof StatePublicationError && error.publication === 'published-verified') location.rule = next;
      throw error;
    }
    location.rule = next;
  }
}
