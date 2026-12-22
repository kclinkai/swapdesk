import { _electron as electron, expect } from '@playwright/test';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, realpathSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { dump } from 'js-yaml';
import { ownedUIEnvironment, observeOwnedCommands, captureOwnedUIFailure } from './owned-ui-harness.mjs';
import { cleanupOwnedResources } from './owned-clipboard.mjs';
import { ownedUpdateApp } from './owned-update-app.mjs';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-updater-sdk-'))), output = resolve('artifacts/ui/app-updates-sdk'); mkdirSync(output, { recursive: true });
const currentVersion = JSON.parse(readFileSync('package.json')).version.split('.').map(Number), nextVersion = `${currentVersion[0]}.${currentVersion[1]}.${currentVersion[2] + 1}`;
const bytes = Buffer.alloc(8 * 1024 * 1024, 42), digest = createHash('sha512').update(bytes).digest('base64'), file = `SwapDesk-${nextVersion}-arm64.zip`;
let failCheck = true, corrupt = false, unfinished = true, transfers = 0;
const server = createServer((request, response) => {
  if (request.url?.split('?')[0] === '/latest-mac.yml') {
    response.writeHead(failCheck ? 503 : 200, { 'content-type': 'text/yaml' });
    response.end(failCheck ? 'Owned test offline' : dump({ version: nextVersion, files: [{ url: file, size: bytes.length, sha512: digest }], path: file, sha512: digest, releaseDate: new Date(0).toISOString() })); return;
  }
  if (request.url?.split('?')[0] !== `/${file}`) { response.writeHead(404); response.end(); return; }
  transfers++; const body = corrupt ? Buffer.alloc(bytes.length, 43) : bytes;
  response.writeHead(200, { 'content-length': body.length, 'content-type': 'application/zip' }); let offset = 0;
  const timer = setInterval(() => { const end = Math.min(body.length, offset + 128 * 1024); if (unfinished && end === body.length) return; response.write(body.subarray(offset, end)); offset = end; if (offset === body.length) { clearInterval(timer); response.end(); } }, 30);
  response.on('close', () => clearInterval(timer));
});
let app, page, failure, env, fixture; const errors = [];
const invoke = command => page.evaluate(command => window.relay.invoke(command), command), updates = async () => (await invoke({ type: 'snapshot' })).updates;
async function launch() {
  app = await electron.launch({ args: [fixture], env, timeout: 30000 });
  page = await app.firstWindow(); page.on('pageerror', error => errors.push(error.message)); await expect(page.getByRole('heading', { name: '대시보드.' })).toBeVisible(); await observeOwnedCommands(app);
}
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  env = ownedUIEnvironment(root, { SWAPDESK_OWNED_UPDATE_URL: `http://127.0.0.1:${server.address().port}/` });
  const stateFile = join(root, '.swapdesk/state.json'), initial = JSON.parse(readFileSync(stateFile)), cli = resolve('tests/fixtures/fake-cli.mjs');
  Object.assign(initial.settings, { automaticUpdateChecks: false, autoDownloadUpdates: false, claudePath: cli, codexPath: cli }); writeFileSync(stateFile, JSON.stringify(initial));
  fixture = await ownedUpdateApp(root, 'tests/fixtures/native-app-updates-main.ts');
  await launch(); await invoke({ type: 'updates.check' }); await expect.poll(async () => (await updates()).status).toBe('error');
  failCheck = false; await invoke({ type: 'updates.check' }); await expect.poll(async () => (await updates()).status).toBe('available');
  await invoke({ type: 'updates.download' }); await expect.poll(async () => (await updates()).progress?.transferred ?? 0, { timeout: 12000 }).toBeGreaterThan(0);
  await invoke({ type: 'updates.cancel' }); assert.equal((await updates()).status, 'available'); assert.equal(transfers, 1);
  unfinished = false; corrupt = true; await invoke({ type: 'updates.download' }); await expect.poll(async () => (await updates()).status, { timeout: 15000 }).toBe('error'); assert.equal(transfers, 2);
  corrupt = false; await invoke({ type: 'updates.download' }); await expect.poll(async () => (await updates()).status, { timeout: 15000 }).toBe('ready');
  failCheck = true;
  await invoke({ type: 'updates.check' });
  await expect.poll(async () => (await updates()).status).toBe('error');
  assert.equal((await updates()).canInstall, false);
  assert.equal((await updates()).version, null);
  const withheld = transfers;
  await assert.rejects(invoke({ type: 'updates.download' }), /먼저 새 업데이트를 확인/);
  assert.equal(transfers, withheld);
  assert.equal((await updates()).canInstall, false);
  failCheck = false;
  await invoke({ type: 'updates.check' });
  await expect.poll(async () => (await updates()).status).toBe('ready');
  const cached = join(root, 'update-cache/owned-sdk-cache/pending', file);
  assert.equal(createHash('sha512').update(readFileSync(cached)).digest('base64'), digest);
  await invoke({ type: 'settings.update', settings: { automaticUpdateChecks: true, autoDownloadUpdates: true } });
  const before = transfers; await app.close(); app = null; await launch();
  await expect.poll(async () => (await updates()).status, { timeout: 15000 }).toBe('ready'); assert.equal(transfers, before);
  await page.getByRole('button', { name: /^설정 v/ }).click(); await page.getByRole('region', { name: '앱 업데이트' }).screenshot({ path: join(output, 'sdk-cached-download.png') });
  assert.deepEqual(errors, []); assert.equal(readdirSync(join(root, '.swapdesk')).includes('auth.json'), false);
  console.log('PASS: actual electron-updater MacUpdater + Electron network through production transport/IPC, loopback feed failure/retry, measured bytes/progress, cancellation, SHA-512 corruption refusal and verified cached download after restart; owned cache/home, no public feed, native installation not invoked.');
} catch (error) { failure = error; await captureOwnedUIFailure({ app, page, root, output, error, rendererErrors: errors }); throw error; }
finally { await cleanupOwnedResources([() => app?.close(), () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); })], () => rmSync(root, { recursive: true, force: true }), failure); }
