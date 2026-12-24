import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { Controller } from '../electron/controller';
import { UsageLedger } from '../electron/usage-ledger';
import { validateSnapshot } from '../shared/response-schema';
import type { AnalyticsReport } from '../shared/analytics';
import type { Account, ManagedSession, SwitchOperation, SwitchPreview } from '../shared/types';
import { account, readStoredState, temporary } from './helpers';
import { storeAsLegacy } from './legacy-ledger';

const cli = resolve('tests/fixtures/fake-cli.mjs');
const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin() {}, copyText: async () => {}, readText: async () => '' };
async function until(what: string, check: () => unknown) {
  for (const end = performance.now() + 30_000; !await check(); await delay(25)) assert.ok(performance.now() < end, `Timed out: ${what}`);
}

/** An app whose version 6 ledger keeps converting, under the write lock, until release(). */
function convertingApp(t: TestContext) {
  const apps: Controller[] = [];
  const home = temporary(t, async () => { for (const app of apps) await app.shutdown(); });
  const root = join(home, '.swapdesk'), file = join(root, 'usage.sqlite'), released = join(home, 'released'), held = join(home, 'held-worker.cjs');
  mkdirSync(root, { mode: 0o700 });
  const ledger = new UsageLedger(root);
  storeAsLegacy(ledger.db, 6); ledger.close();
  writeFileSync(held, `const { workerData } = require('node:worker_threads');
    if (workerData.task === 'migrate') {
      const db = new (require('node:sqlite').DatabaseSync)(${JSON.stringify(file)}), wait = new Int32Array(new SharedArrayBuffer(4));
      db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
      while (!require('node:fs').existsSync(${JSON.stringify(released)})) Atomics.wait(wait, 0, 0, 20);
      db.exec('ROLLBACK'); db.close();
    }
    require(${JSON.stringify(resolve('dist-electron/usage-worker.cjs'))});`);
  const open = () => {
    const app = new Controller(home, root, host, () => {}); apps.push(app);
    t.mock.method(app.analytics as unknown as { workerPath(): string }, 'workerPath', () => held);
    return app;
  };
  const app = open();
  const accounts = ['A', 'B'].map(name => {
    const value = account(home, { name, email: `${name}@example.test`, identity: `owned-${name}` });
    writeFileSync(join(value.directory, '.fixture-auth.json'), JSON.stringify({ accountUuid: value.identity, email: value.email }));
    writeFileSync(join(value.directory, '.fixture-identity-response.json'), JSON.stringify({ code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: value.email, accountUuid: value.identity, subscriptionType: 'max' }) }));
    writeFileSync(join(value.directory, '.fixture-token-usage.json'), JSON.stringify({ model: 'claude-opus-4-6', input: 10, output: 100, cached: 0 }));
    return value;
  });
  app.store.commit({ accounts, settings: { ...app.store.state.settings, claudePath: cli } });
  const sql = <T>(read: (db: DatabaseSync) => T) => { const db = new DatabaseSync(file); try { return read(db); } finally { db.close(); } };
  return { home, root, app, open, sql, accounts: app.store.state.accounts as [Account, Account], release: () => writeFileSync(released, ''),
    version: () => sql(db => Number(db.prepare('PRAGMA user_version').get()!.user_version)) };
}
type App = ReturnType<typeof convertingApp>;

async function answer({ app }: App, id: string, text: string) {
  const work = () => app.store.state.sessions.find(session => session.id === id)!;
  const answers = () => { const path = work().transcript; return path && existsSync(path) ? readFileSync(path, 'utf8').split('"output_tokens"').length : 0; };
  await until('terminal', () => app.sessions.buffers.get(id)?.includes('TEST TERMINAL'));
  const before = answers();
  app.sessions.terminals.get(id)!.write(`${text}\r`);
  await until('answer', async () => { await app.pollSessions(); return answers() > Math.max(before, 1) && work().state === 'idle'; });
}

/** Starts work on A, switches it to B and reconnects it there, all while the ledger converts. */
async function workWhileConverting(fixture: App) {
  const { app, home, accounts: [a, b], version } = fixture;
  app.analytics.start();
  assert.equal(app.snapshot().convertingUsage, true);
  validateSnapshot(app.snapshot());
  const { id } = await app.invoke({ type: 'session.start', id: a.id, cwd: home, name: 'Work' }) as ManagedSession;
  await answer(fixture, id, 'first');
  const preview = await app.invoke({ type: 'session.switch.preview', targetId: b.id, sessionIds: [id] }) as SwitchPreview;
  const switched = await app.invoke({ type: 'session.switch.execute', previewId: preview.id, revision: preview.revision }) as SwitchOperation;
  assert.equal(switched.status, 'complete');
  await answer(fixture, id, 'second');
  await app.invoke({ type: 'session.stop', id });
  await app.invoke({ type: 'session.restart', id });
  await answer(fixture, id, 'third');
  assert.equal(version(), 6);
  assert.equal(app.snapshot().convertingUsage, true);
  return id;
}

const collect = (app: Controller) => app.invoke({ type: 'analytics.collect', query: { from: Date.now() - 3_600_000, to: Date.now() + 60_000 } }) as Promise<AnalyticsReport>;
/** Collects until every answer is counted, twice, so that a repeated import would show. */
async function collected(app: Controller) {
  await until('collection', async () => { const report = await collect(app); return report.total.events === 3 && !report.pending; });
  const report = await collect(app);
  assert.equal(report.error, undefined);
  assert.equal(report.total.events, 3);
  return { output: (id: string) => report.accounts.find(row => row.key === id)?.output ?? 0, unknown: report.unknownAttributionEvents };
}
const runs = (root: string, id: string) => { const ledger = new UsageLedger(root); try { return ledger.executions(id).reverse(); } finally { ledger.close(); } };

for (const failed of [false, true]) test(`work started, switched and reconnected while a ledger converts keeps its accounts ${failed ? 'after a rolled back conversion' : 'afterwards'}`, async t => {
  const fixture = convertingApp(t), { app, root, accounts: [a, b], version } = fixture;
  if (failed) fixture.sql(db => db.exec('CREATE TABLE event_scopes(taken INTEGER)'));
  const id = await workWhileConverting(fixture), nativeId = app.store.state.sessions.find(session => session.id === id)!.nativeId;
  if (failed) {
    const conversion = app.analytics.pendingMigration!;
    fixture.release();
    await assert.rejects(conversion, /기존 기록 파일을 보존/);
    assert.equal(version(), 6);
    await app.invoke({ type: 'session.stop', id });
    fixture.sql(db => db.exec('DROP TABLE event_scopes'));
    // The rolled back ledger refused the limits read meanwhile. The next check clears that failure.
    assert.match((await collect(app)).error ?? '', /한도 조회 이력을 저장하지 못했습니다/);
    await app.invoke({ type: 'account.refresh', id: b.id });
    await until('limit history', async () => !(await collect(app)).error);
  } else {
    await app.invoke({ type: 'session.stop', id });
    fixture.release();
  }
  const report = await collected(app);
  assert.equal(version(), 7);
  assert.equal(app.snapshot().convertingUsage, undefined);
  assert.deepEqual([report.output(a.id), report.output(b.id), report.unknown], [100, 200, 0]);
  const saved = runs(root, id);
  assert.deepEqual(saved.map(run => [run.accountId, run.nativeId, run.state]), [a, b, b].map(owner => [owner.id, nativeId, 'stopped']));
  for (const [index, run] of saved.entries()) assert.ok(run.startedAt < run.endedAt! && run.endedAt! <= (saved[index + 1]?.startedAt ?? Infinity));
});

test('a restart after the app was killed while its ledger converted keeps each run once', async t => {
  const fixture = convertingApp(t), { app, root, accounts: [a, b] } = fixture;
  const id = await workWhileConverting(fixture), journal = join(root, 'usage-endings.json'), killed = readFileSync(journal);
  // A killed app records nothing more. Its last run was still open.
  await app.shutdown();
  writeFileSync(journal, killed);
  assert.equal(fixture.version(), 6);
  fixture.release();
  const next = fixture.open();
  next.store.state.accounts.forEach(next.profileRoots.accessBatch(next.store.state.accounts));
  next.analytics.start();
  const report = await collected(next), saved = runs(root, id);
  assert.deepEqual(saved.map(run => [run.accountId, run.state]), [[a.id, 'stopped'], [b.id, 'stopped'], [b.id, 'interrupted']]);
  // Nothing proves how long the open run lasted, so its answer stays unattributed instead of being guessed.
  assert.deepEqual([report.output(a.id), report.output(b.id), report.unknown], [100, 100, 1]);
});

const savedSamples = (fixture: App) => fixture.sql(db => db.prepare('SELECT account FROM quota').all().map(row => row.account));

test('quitting while a ledger converts ends at once and keeps the limit samples and the open work', async t => {
  const fixture = convertingApp(t), { app, root, home, accounts: [a] } = fixture;
  app.analytics.start();
  app.analytics.sample(a, 'unknown');
  const { id } = await app.invoke({ type: 'session.start', id: a.id, cwd: home, name: 'Work' }) as ManagedSession;
  await answer(fixture, id, 'first');
  const quit = performance.now();
  await app.shutdown();
  assert.ok(performance.now() - quit < 5000, `The app took ${Math.round(performance.now() - quit)} ms to quit`);
  assert.equal(fixture.version(), 6);
  assert.deepEqual(savedSamples(fixture), [a.id]);
  fixture.release();
  const next = fixture.open();
  await next.analytics.prepareLedger();
  await next.analytics.collect();
  assert.equal(fixture.version(), 7);
  assert.deepEqual(savedSamples(fixture), [a.id]);
  const [run] = runs(root, id);
  assert.equal(run.accountId, a.id);
  assert.ok(run.endedAt! > run.startedAt);
});

test('a limit sample that cannot be saved while quitting leaves an activity', async t => {
  const fixture = convertingApp(t), { app, root, accounts: [a] } = fixture;
  fixture.sql(db => db.exec("CREATE TRIGGER full BEFORE INSERT ON quota BEGIN SELECT RAISE(ABORT,'no space'); END"));
  app.analytics.start();
  app.analytics.sample(a, 'unknown');
  await app.shutdown();
  assert.deepEqual(savedSamples(fixture), []);
  const activity = readStoredState(root).activities.find(item => item.title === '종료할 때 한도 조회 이력을 저장하지 못했습니다.');
  assert.equal(activity?.level, 'error');
  assert.match(activity!.detail!, /no space/);
});
