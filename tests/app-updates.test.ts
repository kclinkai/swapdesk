import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AppUpdatesPanel } from '../src/AppUpdatesPanel';
import { setLocale } from '../src/i18n';
import type { Snapshot } from '../shared/types';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, writeFileSync, mkdirSync, chmodSync, rmSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { setImmediate as turn } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { AppUpdates, type UpdateInfo, type UpdateTransport } from '../electron/app-updates';
import { Controller, commandSchema } from '../electron/controller';
import { Store } from '../electron/store';
import { appUpdateSchema } from '../shared/app-updates';
import { developerSignatureVerified, githubUpdateConfigSchema } from '../electron/app-update-policy';
import { account, temporary } from './helpers';

const { nativeUpdateTransport } = createRequire(import.meta.url)('../electron/native-app-updates.ts') as typeof import('../electron/native-app-updates');

function gate<T>() { let resolve!: (value: T) => void, reject!: (error: Error) => void; const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; }); return { promise, resolve, reject }; }
function fixture(t: Parameters<typeof temporary>[0]) {
  let checks = 0, downloads = 0, installs = 0, cancelled = 0;
  let next: UpdateInfo | null = { version: '1.1.0', notes: 'Public release notes' }, failure = false;
  let download = gate<void>(); let report: (value: { percent: number; transferred: number; total: number; bytesPerSecond: number }) => void = () => {};
  let error: (cause: unknown) => void = () => {};
  const transport: UpdateTransport = {
    unavailableReason: null,
    async check() { checks++; if (failure) throw new Error('Bearer secret?token=private'); return next; },
    download(progress) { downloads++; report = progress; return { result: download.promise, cancel() { cancelled++; download.reject(new Error('cancelled')); } }; },
    install() { installs++; },
    onError(callback) { error = callback; return () => {}; },
  };
  const updates = new AppUpdates('1.0.0', transport, 30);
  updates.preferences({ automaticUpdateChecks: false, autoDownloadUpdates: false });
  t.after(() => updates.close());
  return { updates, transport, error: (cause: unknown = new Error('fixture')) => error(cause), report: () => report({ percent: 45, transferred: 45, total: 100, bytesPerSecond: 10 }), resolve: () => download.resolve(), reject: () => download.reject(new Error('bad archive?token=private')), retry: () => { download = gate<void>(); }, next: (value: UpdateInfo | null) => { next = value; }, fail: (value: boolean) => { failure = value; }, counts: () => ({ checks, downloads, installs, cancelled }) };
}
const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {}, copyText: async () => {}, readText: async () => '' };

test('update checks coalesce, downloads report real progress, cancellation releases before retry, and install is explicit', async t => {
  const f = fixture(t), check = f.updates.check(); assert.equal(f.updates.check(), check); await check;
  assert.equal(f.counts().checks, 1); assert.equal(f.updates.snapshot().status, 'available');
  const download = f.updates.download(); assert.equal(f.updates.download(), download); await Promise.resolve();
  f.report(); assert.equal(f.updates.snapshot().progress?.percent, 45);
  await f.updates.cancel(); await download;
  assert.equal(f.updates.snapshot().status, 'available'); assert.equal(f.counts().cancelled, 1);
  f.retry(); const retried = f.updates.download(); await Promise.resolve(); f.resolve(); await retried;
  assert.equal(f.updates.snapshot().status, 'ready'); assert.equal(f.counts().installs, 0);
  assert.equal(f.updates.snapshot(['sessions']).canInstall, false);
  assert.throws(() => f.updates.prepareInstall(['sessions']), /작업/);
  f.updates.prepareInstall([]); assert.equal(f.updates.snapshot().status, 'installing');
  f.updates.install(); assert.equal(f.counts().installs, 1);
  appUpdateSchema.parse(f.updates.snapshot());
});

test('network and download failures retain useful retry state and never surface transport secrets', async t => {
  const f = fixture(t); f.fail(true); await f.updates.check();
  assert.equal(f.updates.snapshot().status, 'error'); assert.doesNotMatch(JSON.stringify(f.updates.snapshot()), /secret|token=|Bearer/);
  f.fail(false); await f.updates.check(); const download = f.updates.download(); await Promise.resolve(); f.reject(); await download;
  assert.equal(f.updates.snapshot().status, 'error'); assert.equal(f.updates.snapshot().version, '1.1.0');
  f.retry(); const retry = f.updates.download(); await Promise.resolve(); f.resolve(); await retry;
  assert.equal(f.updates.snapshot().status, 'ready'); f.error(); assert.equal(f.updates.snapshot().status, 'error');
});

test('automatic checks and download preference take effect without repeated startup requests', async t => {
  const f = fixture(t); f.updates.preferences({ automaticUpdateChecks: true, autoDownloadUpdates: true }); f.updates.start(); f.updates.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.counts().checks, 1); assert.equal(f.counts().downloads, 1);
  f.resolve(); await f.updates.download();
  f.updates.preferences({ automaticUpdateChecks: false, autoDownloadUpdates: true });
  await new Promise(resolve => setTimeout(resolve, 45)); assert.equal(f.counts().checks, 1);
  f.updates.close(); assert.equal(f.counts().installs, 0); await assert.rejects(f.updates.check(), /종료/);
});

test('startup respects disabled checks and background polling retries after a failed request', async t => {
  const f = fixture(t); f.updates.start(); await new Promise(resolve => setTimeout(resolve, 45)); assert.equal(f.counts().checks, 0);
  f.fail(true); f.updates.preferences({ automaticUpdateChecks: true, autoDownloadUpdates: false });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(f.updates.snapshot().status, 'error');
  f.fail(false); f.next(null); await new Promise(resolve => setTimeout(resolve, 45));
  assert.equal(f.updates.snapshot().status, 'current'); assert.ok(f.counts().checks >= 2);
});

test('update failures name their code and only blame the connection for connection errors', async t => {
  const fail = (code: string) => Object.assign(new Error('https://example.test/latest-mac.yml?token=private'), { code });
  let checking: Error | undefined = fail('ENOTFOUND'), emit: (error: unknown) => void = () => {};
  const downloading = fail('ERR_CHECKSUM_MISMATCH');
  const updates = new AppUpdates('1.0.0', { unavailableReason: null, install() {},
    async check() { if (checking) throw checking; return { version: '1.1.0', notes: '' }; },
    download: () => ({ result: Promise.reject(downloading), cancel() {} }), onError(callback) { emit = callback; return () => {}; } });
  t.after(() => updates.close());
  updates.preferences({ automaticUpdateChecks: false, autoDownloadUpdates: false });
  const shown = () => { const { error } = updates.snapshot(); assert.doesNotMatch(error!, /token|private|example/); return error!; };
  await updates.check(); assert.match(shown(), /인터넷 연결.*\(ENOTFOUND\)$/);
  checking = fail('ERR_UPDATER_NO_PUBLISHED_VERSIONS');
  await updates.check(); assert.match(shown(), /^업데이트 정보를 읽지 못했습니다.*\(ERR_UPDATER_NO_PUBLISHED_VERSIONS\)$/);
  checking = undefined;
  await updates.check(); await updates.download(); assert.match(shown(), /배포본과 다릅니다.*\(ERR_CHECKSUM_MISMATCH\)$/);
  emit(Object.assign(new Error('signature'), { domain: 'SQRLCodeSignatureErrorDomain', code: -1 }));
  assert.match(shown(), /준비하지 못했습니다.*\(SQRLCodeSignatureErrorDomain -1\)$/);
});

test('unavailable distributions do not contact a feed and IPC rejects feed, token and restart overrides', async t => {
  const f = fixture(t); f.transport.unavailableReason = 'unsigned'; const unavailable = new AppUpdates('1.0.0', f.transport); t.after(() => unavailable.close());
  unavailable.start(); await assert.rejects(unavailable.check(), /정식/); assert.equal(f.counts().checks, 0);
  for (const extra of [{ url: 'http://127.0.0.1' }, { token: 'secret' }, { force: true }]) assert.equal(commandSchema.safeParse({ type: 'updates.install', ...extra }).success, false);
  for (const type of ['updates.check', 'updates.download', 'updates.cancel', 'updates.install']) assert.equal(commandSchema.safeParse({ type }).success, true);
});

test('controller refuses active sessions and in-flight operations, freezes new work after install preparation, and preserves settings and provider bytes', async t => {
  const home = temporary(t), f = fixture(t), c = new Controller(home, join(home, '.swapdesk'), { ...host, updates: f.updates }, () => {});
  t.after(() => c.shutdown());
  await c.invoke({ type: 'settings.update', settings: { automaticUpdateChecks: false, autoDownloadUpdates: false, unifiedStatusline: false } });
  const a = account(home); c.store.state.accounts.push(a); c.store.save(); const auth = join(a.directory, 'auth.json'); writeFileSync(auth, '{"testOnly":"provider-owned-byte-preservation"}');
  const before = readFileSync(auth); await c.invoke({ type: 'updates.check' }); await f.updates.check(); await c.invoke({ type: 'updates.download' }); await Promise.resolve(); f.resolve(); await f.updates.download();
  await c.terminalIntegration.refreshStatus();
  assert.equal(c.snapshot().updates.canInstall, true);
  c.sessions.terminals.set('test-only-pty', {} as never);
  await assert.rejects(c.invoke({ type: 'updates.install' }), /작업/); c.sessions.terminals.clear();
  const held = gate<void>(); t.mock.method(c.host, 'copyText', () => held.promise);
  const operation = c.invoke({ type: 'clipboard.copy', text: 'test only' });
  assert.deepEqual(c.snapshot().updates.blockers, ['operations']); await assert.rejects(c.invoke({ type: 'updates.install' }), /작업/);
  held.resolve(); await operation;
  await c.invoke({ type: 'updates.install' }); assert.equal(c.snapshot().updates.status, 'installing');
  await assert.rejects(c.invoke({ type: 'account.add', provider: 'codex', name: 'late' }), /종료/);
  assert.equal(f.counts().installs, 0); await c.shutdown(); f.updates.install(); assert.equal(f.counts().installs, 1);
  const saved = new Store(c.store.directory).state.settings;
  assert.equal(saved.automaticUpdateChecks, false); assert.equal(saved.autoDownloadUpdates, false); assert.equal(saved.unifiedStatusline, false); assert.deepEqual(readFileSync(auth), before);
});

test('a ready update sends no new snapshots for keystrokes and clears observed operations once', async t => {
  t.after(() => c.shutdown());
  const home = temporary(t), f = fixture(t), events: string[][] = [];
  const c = new Controller(home, join(home, '.swapdesk'), { ...host, updates: f.updates }, event => {
    if (event.type === 'state') events.push(event.snapshot.updates.blockers);
  });
  f.updates.preferences({ automaticUpdateChecks: false, autoDownloadUpdates: false });
  await Promise.all([c.terminalIntegration.refreshStatus(), c.sharedSkills.refreshStatus(c.store.state.accounts)]);
  await f.updates.check();
  const download = f.updates.download(); f.resolve(); await download;
  await turn(); await turn();
  assert.equal(c.snapshot().updates.status, 'ready');
  const input = t.mock.method(c.sessions, 'input', () => true);
  const id = randomUUID();
  events.length = 0;
  for (let i = 0; i < 12; i++) {
    await c.invoke({ type: 'session.input', id, generation: 1, data: 'a' });
    await turn();
  }
  assert.equal(input.mock.callCount(), 12);
  assert.equal(events.length, 0);
  const first = gate<void>(), second = gate<void>();
  t.mock.method(c.host, 'copyText', (text: string) => text === '1' ? first.promise : second.promise);
  const write = (text: string) => c.invoke({ type: 'clipboard.copy', text });
  const one = write('1'), two = write('2');
  assert.ok(c.snapshot().updates.blockers.includes('operations'));
  first.resolve(); await one; await turn();
  assert.equal(events.length, 0);
  second.resolve(); await two; await turn();
  assert.equal(events.length, 1);
  assert.ok(!events[0].includes('operations'));
});

test('failed state saving prevents installation and leaves the downloaded update ready', async t => {
  const home = temporary(t), f = fixture(t), c = new Controller(home, join(home, '.swapdesk'), { ...host, updates: f.updates }, () => {}); t.after(() => c.shutdown());
  f.updates.preferences({ automaticUpdateChecks: false, autoDownloadUpdates: false }); await f.updates.check(); const download = f.updates.download(); await Promise.resolve(); f.resolve(); await download;
  const mocked = t.mock.method(c.store, 'save', () => { throw new Error('storage failed'); });
  await assert.rejects(c.invoke({ type: 'updates.install' }), /storage failed/);
  assert.equal(f.updates.snapshot().status, 'ready'); assert.equal(f.counts().installs, 0); mocked.mock.restore(); await c.shutdown();
});

test('public update configuration rejects tokens, insecure endpoints, private repositories and prerelease channels', () => {
  const config = { provider: 'github', owner: 'Example', repo: 'SwapDesk', updaterCacheDirName: 'swapdesk-updater' };
  assert.equal(githubUpdateConfigSchema.safeParse(config).success, true);
  for (const change of [{ token: 'secret' }, { private: true }, { protocol: 'http' }, { host: 'example.test' }, { channel: 'beta' }, { repo: '..' }, { updaterCacheDirName: '..' }]) assert.equal(githubUpdateConfigSchema.safeParse({ ...config, ...change }).success, false);
  const developer = 'Authority=Developer ID Application: Example (ABCD123456)\nTeamIdentifier=ABCD123456\nCodeDirectory v=20500 flags=0x10000(runtime) hashes=4';
  assert.equal(developerSignatureVerified(developer), true); assert.equal(developerSignatureVerified('Signature=adhoc\nTeamIdentifier=not set\nCodeDirectory flags=0x2(adhoc)'), false);
  assert.equal(developerSignatureVerified(developer.replace('Developer ID Application', 'Apple Development')), false);
});

test('ready releases can discover newer feeds and cancelled downloads never install an older artifact', async t => {
  const f = fixture(t); await f.updates.check(); const first = f.updates.download(); await Promise.resolve(); f.resolve(); await first;
  assert.equal(f.updates.snapshot().artifactVersion, '1.1.0');
  await f.updates.check(); assert.equal(f.updates.snapshot().status, 'ready'); assert.equal(f.counts().checks, 2);
  f.fail(true); await f.updates.check(); assert.equal(f.updates.snapshot().canInstall, false);
  assert.equal(f.updates.snapshot().version, null); await assert.rejects(f.updates.download(), /확인하세요/);
  assert.equal(f.counts().downloads, 1);
  f.fail(false); f.next({ version: '1.2.0', notes: 'New release', artifactId: 'second' }); await f.updates.check();
  assert.equal(f.updates.snapshot().version, '1.2.0'); assert.equal(f.updates.snapshot().artifactVersion, '1.1.0');
  assert.equal(f.updates.snapshot().canInstall, false); assert.throws(() => f.updates.prepareInstall([]));
  f.retry(); const second = f.updates.download(); await Promise.resolve(); await f.updates.cancel(); await second;
  assert.equal(f.updates.snapshot().artifactVersion, null); assert.throws(() => f.updates.prepareInstall([]));
  f.retry(); const third = f.updates.download(); await Promise.resolve(); f.resolve(); await third;
  assert.equal(f.updates.snapshot().artifactVersion, '1.2.0'); assert.equal(f.updates.snapshot().canInstall, true);
  f.next({ version: '1.2.0', notes: 'Replaced release', artifactId: 'replacement' }); await f.updates.check();
  assert.equal(f.updates.snapshot().status, 'available'); assert.equal(f.updates.snapshot().canInstall, false);
});

test('replacing legacy update bytes invalidates the downloaded selection before installation', async t => {
  const updater = new EventEmitter(); let installs = 0;
  let info = { version: '1.1.0', path: 'SwapDesk-first-arm64.zip', sha512: Buffer.alloc(64, 1).toString('base64') };
  Object.assign(updater, { checkForUpdates: async () => ({ isUpdateAvailable: true, updateInfo: info }), downloadUpdate: async () => [], quitAndInstall: () => { installs++; } });
  const transport = nativeUpdateTransport(updater as Parameters<typeof nativeUpdateTransport>[0]);
  const updates = new AppUpdates('1.0.0', transport); t.after(() => updates.close());
  updates.preferences({ automaticUpdateChecks: false, autoDownloadUpdates: false });
  await updates.check(); await updates.download(); assert.equal(updates.snapshot().canInstall, true);
  for (const change of [{ path: 'SwapDesk-replaced-arm64.zip' }, { sha512: Buffer.alloc(64, 2).toString('base64') }]) {
    info = { ...info, ...change }; await updates.check();
    assert.equal(updates.snapshot().status, 'available'); assert.equal(updates.snapshot().canInstall, false);
    assert.throws(() => transport.install('1.1.0'), /artifact/);
    assert.throws(() => updates.prepareInstall([])); assert.equal(installs, 0);
    await updates.download(); assert.equal(updates.snapshot().canInstall, true);
  }
  updates.prepareInstall([]); updates.install(); assert.equal(installs, 1);
});

test('an unreadable or stale terminal recovery snapshot never authorizes update installation', async t => {
  const home = temporary(t), directory = join(home, '.swapdesk'), f = fixture(t);
  const c = new Controller(home, directory, { ...host, updates: f.updates }, () => {});
  t.after(() => c.shutdown());
  await f.updates.check(); const download = f.updates.download(); f.resolve(); await download;
  await c.terminalIntegration.refreshStatus();
  const healthy = c.terminalIntegration.status();
  assert.equal(c.snapshot().updates.canInstall, true);
  const transactions = join(directory, 'terminal-recovery/transactions');
  mkdirSync(transactions, { recursive: true, mode: 0o700 });
  const intent = join(transactions, '10000000-1111-4444-8888-100000000000.intent.json');
  writeFileSync(intent, '{}', { mode: 0o600 });
  const stale = t.mock.method(c.terminalIntegration, 'status', () => healthy);
  await assert.rejects(c.invoke({ type: 'updates.install' }), /복구/);
  stale.mock.restore();
  chmodSync(transactions, 0);
  try {
    await c.terminalIntegration.refreshStatus();
    const pending = c.snapshot();
    assert.equal(pending.terminalIntegration.checking, undefined);
    assert.match(pending.terminalIntegration.error!, /열 권한이 없습니다\..*transactions/);
    assert.deepEqual(pending.updates.blockers, ['recovery']);
    assert.equal(appUpdateSchema.parse(pending.updates).canInstall, false);
    await assert.rejects(c.invoke({ type: 'updates.install' }), /복구/);
    assert.equal(f.updates.snapshot().status, 'ready');
  } finally { chmodSync(transactions, 0o700); }
  await c.terminalIntegration.refreshStatus();
  assert.equal(c.snapshot().updates.canInstall, false);
  rmSync(intent); await c.terminalIntegration.refreshStatus();
  assert.equal(c.snapshot().updates.canInstall, true);
  await c.invoke({ type: 'updates.install' });
  assert.equal(f.updates.snapshot().status, 'installing');
  assert.equal(f.counts().installs, 0);
  await c.shutdown();
});

test('withdrawn, unconfirmed and replaced releases show only actions supported by their current feed', async t => {
  const f = fixture(t);
  const render = () => renderToStaticMarkup(createElement(AppUpdatesPanel, {
    state: { settings: {}, updates: f.updates.snapshot() } as Snapshot,
    busy: false, act: async () => {}, defer: () => {}, openWork: () => {},
  }));
  await f.updates.check(); const download = f.updates.download(); f.resolve(); await download;
  f.next(null); await f.updates.check();
  setLocale('ko'); t.after(() => setLocale('en'));
  assert.match(render(), /이전에 다운로드한 버전\(1\.1\.0\)은 현재 설치할 수 없습니다/);
  assert.doesNotMatch(render(), /다운로드한 뒤 설치|업데이트 다운로드<|재시작하여 업데이트/);
  f.fail(true); await f.updates.check();
  assert.match(render(), /업데이트 확인/); assert.doesNotMatch(render(), /다운로드한 뒤 설치|업데이트 다운로드</);
  setLocale('zh-CN'); assert.match(render(), /目前无法安装/);
  setLocale('en'); assert.match(render(), /cannot be installed right now/);
  f.fail(false); f.next({ version: '1.1.0', artifactId: 'changed', notes: '' }); await f.updates.check();
  assert.match(render(), /installation file has changed/);
  f.next({ version: '1.2.0', notes: '' }); await f.updates.check();
  assert.match(render(), /Download the new version/);
});
