import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext, runInContext } from 'node:vm';

const { installMemoryClipboard, installOwnedClipboard, assertOwnedClipboard, cleanupOwnedResources } = await import(new URL('../scripts/owned-clipboard.mjs', import.meta.url).href);

class ClipboardItem {
  readonly types: string[];
  constructor(private values: Record<string, unknown>) { this.types = Object.keys(values); }
  async getType(type: string) {
    if (!Object.hasOwn(this.values, type)) throw new Error('Missing type');
    const value = await this.values[type];
    return typeof value === 'string' ? new Blob([value], { type }) : value;
  }
}

function ownedApp(root: string | undefined = '/owned/fixture', closeFailure?: Error) {
  const osCalls: string[] = [], os = { text: 'user sentinel', formats: ['text/plain', 'text/html'] };
  const clipboard = Object.assign(Object.create({ readFutureFormat() { osCalls.push('readFutureFormat'); return os.text; } }), {
    readText: async () => { osCalls.push('readText'); return os.text; },
    writeText: async (text: string) => { osCalls.push('writeText'); os.text = text; },
    read: async () => { osCalls.push('read'); return []; },
    write: async () => { osCalls.push('write'); os.text = 'OS write'; },
    has: async () => { osCalls.push('has'); return true; },
    clear: () => { osCalls.push('clear'); os.text = ''; },
  });
  Object.defineProperty(clipboard, 'selection', { configurable: true, get() { osCalls.push('selection'); return clipboard; } });
  const context = createContext({ Blob, structuredClone, process: { env: { SWAPDESK_TEST_ROOT: root } } });
  const closing: string[] = [];
  const module = { clipboard, ClipboardItem, powerMonitor: { emit(event: string) { closing.push(event); } } };
  let closes = 0;
  const app = {
    async evaluate(fn: (...args: any[]) => unknown) { return await runInContext(`(${fn.toString()})`, context)(module); },
    async close() { closes++; closing.push('close'); if (closeFailure) throw closeFailure; },
  };
  return { app, clipboard, osCalls, os, closing, get closes() { return closes; } };
}

test('owned clipboard copies every format in memory and leaves concurrent OS contents untouched', async () => {
  const fixture = ownedApp();
  const receipt = await installOwnedClipboard(fixture.app);
  assert.equal(receipt.isolated, true);
  const { clipboard, os, osCalls } = fixture;
  const bookmark = { title: 'owned bookmark', url: 'https://example.test' };
  await clipboard.write([new ClipboardItem({
    'text/plain': Promise.resolve(new Blob(['owned code'], { type: 'text/plain' })),
    'text/html': '<b>owned code</b>',
    'application/x-owned-fixture': new Blob(['opaque']),
    'electron application/bookmark': bookmark,
  })]);
  bookmark.title = 'changed input';
  os.text = 'concurrent user change';
  assert.equal(await clipboard.readText(), 'owned code');
  assert.equal(await clipboard.has('text/html'), true);
  assert.equal(await clipboard.has('image/png'), false);
  const [item] = await clipboard.read();
  assert.deepEqual(item.types, ['text/plain', 'text/html', 'application/x-owned-fixture', 'electron application/bookmark']);
  assert.equal(await (await item.getType('text/html')).text(), '<b>owned code</b>');
  assert.deepEqual(await item.getType('electron application/bookmark'), { title: 'owned bookmark', url: 'https://example.test' });
  await clipboard.write([item]);
  assert.equal(await clipboard.readText(), 'owned code');
  await clipboard.writeText('next code');
  assert.equal(await clipboard.has('text/html'), false);
  await clipboard.selection.writeText('selected text');
  assert.equal(await clipboard.selection.readText(), 'selected text');
  assert.equal(await clipboard.readText(), 'next code');
  clipboard.clear();
  assert.equal((await clipboard.read()).length, 0);
  assert.equal(await clipboard.readText(), '');
  assert.equal(await clipboard.selection.readText(), 'selected text');
  await fixture.app.close();
  assert.deepEqual(fixture.closing, ['shutdown', 'close'], 'Closing must not wait for an answer about unfinished work');
  assert.equal(os.text, 'concurrent user change');
  assert.deepEqual(os.formats, ['text/plain', 'text/html']);
  assert.deepEqual(osCalls, []);
});

test('invalid clipboard writes preserve the previous complete memory value', async () => {
  const fixture = ownedApp();
  await installOwnedClipboard(fixture.app);
  await fixture.clipboard.writeText('last complete value');
  await assert.rejects(fixture.clipboard.write([new ClipboardItem({ 'text/plain': Promise.reject(new Error('unavailable payload')) })]), /unavailable payload/);
  await assert.rejects(fixture.clipboard.write({}), /array/);
  assert.equal(await fixture.clipboard.readText(), 'last complete value');
  assert.deepEqual(fixture.osCalls, []);
  await fixture.app.close();
});

test('future clipboard methods fail safely instead of reaching an OS implementation', async () => {
  const fixture = ownedApp();
  await installOwnedClipboard(fixture.app);
  assert.throws(() => fixture.clipboard.readFutureFormat(), /does not support/);
  await assert.rejects(assertOwnedClipboard(fixture.app), /Unsupported clipboard calls/);
  await assert.rejects(fixture.app.close(), /Unsupported clipboard calls/);
  assert.equal(fixture.closes, 1);
  assert.deepEqual(fixture.osCalls, []);
});

test('missing or replaced isolation fails verification and still closes owned app resources', async () => {
  const missing = ownedApp();
  await assert.rejects(assertOwnedClipboard(missing.app), /missing/);
  const fixture = ownedApp();
  await installOwnedClipboard(fixture.app);
  fixture.clipboard.readText = async () => 'foreign adapter';
  await assert.rejects(fixture.app.close(), /replaced|incomplete/);
  assert.equal(fixture.closes, 1);
  assert.deepEqual(fixture.osCalls, []);
  const unowned = ownedApp('');
  await assert.rejects(unowned.app.evaluate(installMemoryClipboard), /owned test root/);
  assert.deepEqual(unowned.osCalls, []);
});

test('each owned app restart receives an independent empty clipboard', async () => {
  const first = ownedApp(), second = ownedApp();
  await installOwnedClipboard(first.app);
  await first.clipboard.writeText('previous process');
  await first.app.close();
  await installOwnedClipboard(second.app);
  assert.equal(await second.clipboard.readText(), '');
  await installOwnedClipboard(second.app);
  await second.app.close();
  assert.equal(second.closes, 1);
  assert.deepEqual(first.osCalls, []);
  assert.deepEqual(second.osCalls, []);
});

test('clipboard integrity and app-close failures are both preserved after closing is attempted', async () => {
  const closeFailure = new Error('Owned app close failed'), fixture = ownedApp('/owned/fixture', closeFailure);
  await installOwnedClipboard(fixture.app);
  fixture.clipboard.readText = async () => 'foreign adapter';
  await assert.rejects(fixture.app.close(), (error: unknown) => {
    assert.ok(error instanceof AggregateError); assert.match((error.cause as Error).message, /replaced|incomplete/);
    assert.equal(error.errors[0], error.cause); assert.equal(error.errors[1], closeFailure); return true;
  });
  assert.equal(fixture.closes, 1); assert.deepEqual(fixture.osCalls, []);
});

test('cleanup closes every owned instance, removes the fixture root and preserves failures', async () => {
  const closed: string[] = [];
  let rootRemoved = false;
  const original = new Error('UI flow failed'), closeError = new Error('Clipboard adapter changed');
  await assert.rejects(cleanupOwnedResources([
    () => { closed.push('first'); throw closeError; },
    async () => { closed.push('second'); },
    () => { closed.push('third'); },
  ], () => { rootRemoved = true; }, original), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.cause, original);
    assert.deepEqual(error.errors, [original, closeError]);
    return true;
  });
  assert.deepEqual(closed, ['first', 'second', 'third']);
  assert.equal(rootRemoved, true);
});
