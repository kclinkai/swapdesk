import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UsageLedger } from '../electron/usage-ledger';
import { UsagePriceBook } from '../electron/usage-price-book';
import { PRICE_VERSION } from '../electron/usage-pricing';
import { temporary } from './helpers';

test('price history pages keep official and active rates accessible and recover the oldest custom rates', t => {
  const ledger = new UsageLedger(temporary(t));
  t.after(() => ledger.close());
  const book = new UsagePriceBook(ledger);
  let oldest = '';
  for (let revision = 0; revision < 130; revision++) {
    const view = book.update([{provider:'codex', model:'owned', input:revision + 1, output:1, cacheRead:1, cacheWrite5m:1, cacheWrite1h:1}], revision);
    if (!revision) oldest = view.activeVersion;
  }
  const first = book.view(), second = book.view(first.nextBeforeRevision);
  assert.ok(first.nextBeforeRevision);
  assert.equal(second.nextBeforeRevision, undefined);
  for (const page of [first, second]) {
    assert.ok(page.versions.length <= 128);
    assert.ok(page.versions.some(item => item.version === PRICE_VERSION));
    assert.ok(page.versions.some(item => item.version === first.activeVersion));
  }
  assert.ok(!first.versions.some(item => item.version === oldest));
  assert.ok(second.versions.some(item => item.version === oldest));
  assert.equal(book.read(oldest).overrides[0].input, 1);
  assert.equal(new Set([...first.versions, ...second.versions].map(item => item.version)).size, 131);
});

test('official price books from earlier releases stay listed after the official version changes', t => {
  const ledger = new UsageLedger(temporary(t));
  t.after(() => ledger.close());
  const earlier = { version: 'standard-usd-2000-01-01', createdAt: 0, revision: 0, rates: { 'gpt-old': { input: 1, output: 2, read: 0.1, write5m: 1.25, write1h: 1.25 } }, overrides: [] };
  ledger.setMetadata(`price-book:${earlier.version}`, JSON.stringify(earlier));
  const book = new UsagePriceBook(ledger), view = book.view();
  assert.equal(view.activeVersion, PRICE_VERSION);
  assert.deepEqual(view.versions.map(item => item.version).sort(), [PRICE_VERSION, earlier.version].sort());
  assert.equal(book.read(earlier.version).rates['gpt-old'].input, 1);
});
