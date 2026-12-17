import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveUsageCsv } from '../electron/usage-csv-file';

test('CSV publication keeps the existing export when read permission changes before replacement', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'swapdesk-csv-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'usage.csv');
  writeFileSync(path, 'old\n');
  await assert.rejects(saveUsageCsv(path, 'private\n', () => { throw new Error('revoked'); }), /revoked/);
  assert.equal(readFileSync(path, 'utf8'), 'old\n');
  assert.deepEqual(readdirSync(directory), ['usage.csv']);
  await saveUsageCsv(path, 'new\n', () => {});
  assert.equal(readFileSync(path, 'utf8'), 'new\n');
  const link = join(directory, 'link.csv');
  symlinkSync(path, link);
  await assert.rejects(saveUsageCsv(link, 'overwrite\n', () => {}));
  assert.equal(readFileSync(path, 'utf8'), 'new\n');
});
