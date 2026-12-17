import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { CodexHistoryConflict } from '../electron/codex-history';
import { prepareCodexResume } from '../electron/codex-resume';
import { Controller } from '../electron/controller';
import type { StorageCommand, StorageResult } from '../shared/codex-storage';
import { storageFixture } from './fixtures/storage-home';
import { account, temporary } from './helpers';

function fixture(t: TestContext) {
  const root = realpathSync(temporary(t, () => c.shutdown()));
  const { home, binary, make } = storageFixture(root);
  const c: Controller = new Controller(root, join(root, '.swapdesk'), {
    openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {},
    copyText: async () => {}, readText: async () => '',
  }, () => {});
  const a = account(root, { provider: 'codex', directory: home, slug: 'default', owned: false });
  const b = account(root, { provider: 'codex' }), dest = account(root, { provider: 'codex' });
  c.store.state.accounts.push(a, b, dest);
  for (const profile of c.store.state.accounts) c.profileRoots.access(profile, c.store.state.accounts);
  c.store.state.settings.codexPath = binary;
  c.store.save();
  const call = async <C extends StorageCommand>(command: C) => await c.invoke(command) as StorageResult<C>;
  const scan = async () => {
    const { locations } = await call({ type: 'codexStorage.locations' });
    return call({ type: 'codexStorage.scan', location: locations.find(item => item.path === home)!.id });
  };
  return { root, a, b, dest, c, make, call, scan };
}

test('automatic cleanup leaves the longest continuation available to another profile', async t => {
  const { root, a, b, dest, c, make, call, scan } = fixture(t);
  const shared = await c.workspace.prepare(b);
  const latest = make(), independent = make(), bytes = readFileSync(latest.path, 'utf8');
  const view = await scan();
  await call({ type: 'codexStorage.policy', location: view.location.id, expected: null, days: 30 });
  await call({ type: 'codexStorage.release', scan: view.scan });
  const shorter = join(shared.directory, 'sessions', 'rollout-' + latest.id + '.jsonl');
  writeFileSync(shorter, bytes.slice(0, bytes.indexOf('\n') + 1));
  await c.storageTick();
  const resumed = prepareCodexResume(root, dest, [a, shared, dest], ['resume', latest.id], false, undefined, {},
    resolve('dist-electron/launcher.cjs'), 'owned')!;
  assert.equal(readFileSync(resumed.destination, 'utf8'), bytes);
  assert(existsSync(latest.path) && !existsSync(independent.path));
});

test('a same-size branch appearing after approval cannot erase a saved history choice', async t => {
  const { root, a, b, dest, make, call, scan } = fixture(t);
  const { id, path } = make(), bytes = readFileSync(path, 'utf8');
  const view = await scan();
  const ticket = await call({ type: 'codexStorage.review', scan: view.scan, keys: [view.rows[0].key] });
  assert.equal(ticket.keys.length, 1);
  mkdirSync(join(b.directory, 'sessions'));
  const other = join(b.directory, 'sessions', 'rollout-' + id + '.jsonl');
  const changed = bytes.replace('fixture content', 'fixture variant');
  assert.notEqual(changed, bytes);
  assert.equal(Buffer.byteLength(changed), Buffer.byteLength(bytes));
  writeFileSync(other, changed);
  const args = ['resume', id], profiles = [a, b, dest];
  let conflict: CodexHistoryConflict | undefined;
  try { prepareCodexResume(root, a, profiles, args, true); }
  catch (error) { assert(error instanceof CodexHistoryConflict); conflict = error; }
  assert(conflict);
  prepareCodexResume(root, a, profiles, args, false, undefined, { [id]: { path, expected: conflict.expected } });
  const outcome = await call({ type: 'codexStorage.delete', ticket: ticket.ticket });
  assert.equal(outcome.deleted, 0);
  assert.deepEqual(outcome.omitted, [{ key: view.rows[0].key, reason: 'duplicate' }]);
  const resumed = prepareCodexResume(root, dest, profiles, args)!;
  assert.equal(readFileSync(resumed.destination, 'utf8'), bytes);
  assert.equal(readFileSync(other, 'utf8'), changed);
});
