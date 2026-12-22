import { prepareAccountRemoval } from '../shared/account-removal.ts';
import { verifyDevelopmentBuild } from './release-inputs.mjs';
import { hiddenUI, installOwnedNetwork, ownedUIEnvironment } from './owned-ui-harness.mjs';
// Owned Electron instances + actual loopback transport + an external PTY. No provider traffic.
import { _electron as electron, expect } from '@playwright/test';
import { installOwnedClipboard, cleanupOwnedResources } from './owned-clipboard.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { createServer } from 'node:net';
import assert from 'node:assert/strict';
import * as pty from 'node-pty';
import { Store } from '../electron/store.ts';
import { blankUsage } from '../electron/domain.ts';
import { DEVICE_MAX_BODY_BYTES, deviceJsonBytes, deviceWireSchema } from '../shared/devices.ts';

if (!process.env.SWAPDESK_APP) verifyDevelopmentBuild();
const root = mkdtempSync(join(tmpdir(), 'swapdesk-device-ui-')), project = resolve('.');
const fixture = join(project, 'tests/fixtures/fake-cli.mjs');
mkdirSync('artifacts/ui', { recursive: true });
const nodes = [], errors = [], pairingSecrets = new Set(); let terminal, failure;
const deviceCacheFile = node => join(node.root, '.swapdesk/device-cache.json');
const snapshot = page => page.evaluate(() => window.relay.invoke({ type: 'snapshot' }));
const localSelection = (node, name, provider) => node.page.getByRole('button', { name: `${node.name} ${name} ${provider} CLI 계정 선택`, exact: true });
const freePort = () => new Promise(resolve => { const server = createServer(); server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); }); });
async function launch(node) {
  const env = ownedUIEnvironment(node.root, {}, null);
  node.app = await electron.launch({ executablePath: process.env.SWAPDESK_APP, args: process.env.SWAPDESK_APP ? [] : [project], env, timeout: 30000 });
  await installOwnedClipboard(node.app); await installOwnedNetwork(node.app, { allowLoopback: true });
  node.page = await node.app.firstWindow(); node.page.setDefaultTimeout(12000); node.page.on('pageerror', e => errors.push(e.message));
  await expect(node.page.getByRole('heading', { name: '대시보드.', exact: true })).toBeVisible();
  // The dashboard has subscribed now. A load-time notification can arrive before React subscribes.
  if (hiddenUI) await node.app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!process.env.SWAPDESK_TEST_ROOT || process.env.SWAPDESK_TEST_HIDDEN !== '1' || win.isVisible() || win.isFocusable())
      throw new Error('Expected an isolated hidden device fixture');
    win.webContents.send('relay:event', { type: 'visibility', visible: true });
  });
}
async function createPairing(node) {
  await node.page.getByRole('button', { name: '연결 코드 만들기', exact: true }).click();
  await expect.poll(async () => !!(await snapshot(node.page)).devices.pairing).toBe(true);
}
function seed(name, profiles) {
  const home = join(root, name), store = new Store(join(home, '.swapdesk'));
  store.state.settings = { ...store.state.settings, automaticUpdateChecks: false, autoDownloadUpdates: false, language: 'ko', claudePath: fixture, codexPath: fixture };
  for (const [slug, label, weeklyUsed = '21'] of profiles) {
    const directory = join(home, `.codex-${slug}`); mkdirSync(directory, { recursive: true }); writeFileSync(join(directory, '.fixture-auth.json'), '{}');
    writeFileSync(join(directory, '.fixture-weekly-used'), weeklyUsed);
    store.state.accounts.push({ id: randomUUID(), provider: 'codex', name: label, slug, directory, owned: true, email: `.codex-${slug}@example.test`, identity: `.codex-${slug}@example.test`, plan: 'plus', auth: 'connected', subscription: true, createdAt: Date.now(), renewalAt: null, usage: blankUsage(), schedule: { enabled: false, model: 'gpt-6-luna', nextRunAt: null, lastRunAt: null, lastWindow: null, state: 'off' }, browserProfile: '', manualCredits: [] });
  }
  if (store.state.accounts.length) store.state.active.codex = store.state.accounts[0].id; store.save();
  const node = { root: home, name, app: null, page: null }; nodes.push(node); return node;
}
async function settings(node) {
  await node.page.getByRole('button', { name: /^설정 v/, exact: true }).click();
  const details = node.page.locator('.device-settings');
  if (!(await details.evaluate(el => el.open))) await details.locator('summary').click();
  return details;
}
async function configure(node) {
  const panel = await settings(node); node.port = await freePort();
  await panel.getByRole('checkbox', { name: '여러 기기 연결 사용', exact: false }).check();
  await panel.getByLabel('이 기기 이름', { exact: true }).fill(node.name);
  await panel.getByLabel('이 기기 Tailscale IP', { exact: true }).selectOption('127.0.0.1');
  await panel.getByLabel('연결 포트', { exact: true }).fill(String(node.port));
  await panel.getByRole('button', { name: '기기 설정 저장', exact: true }).click();
  await expect.poll(async () => (await snapshot(node.page)).devices.listening).toBe(true);
  await expect(panel.getByRole('status')).toContainText(String(node.port));
}
async function assertDeviceAccountRows(page) {
  const table = page.getByRole('region', { name: '기기별 계정과 프로젝트', exact: true }).locator('table');
  const rows = table.locator('tbody tr');
  await expect(rows).toHaveCount(4);
  const layout = await table.evaluate(table => {
    const headings = Array.from(table.tHead.rows[0].cells, cell => cell.getBoundingClientRect());
    return Array.from(table.querySelectorAll('tbody tr'), row => {
      const cell = row.querySelector('td'), lines = cell.querySelector('.device-lines');
      const [, profile, reading] = lines.children;
      const bounds = cell.getBoundingClientRect(), gap = parseFloat(getComputedStyle(lines).rowGap);
      const extra = reading ? parseFloat(getComputedStyle(profile).lineHeight) + gap : 0;
      const visible = Array.from(lines.children).every((el, i) => {
        const box = el.getBoundingClientRect(), above = i ? el.previousElementSibling.getBoundingClientRect().bottom + gap : bounds.top;
        return box.height > 0 && box.top >= above - 1 && box.bottom <= bounds.bottom + 1 && el.scrollWidth <= el.clientWidth + 1;
      });
      const aligned = Array.from(row.cells).every(cell => {
        const { left, right } = cell.getBoundingClientRect();
        return headings.some(h => Math.abs(h.left - left) <= 1 && Math.abs(h.right - right) <= 1);
      });
      return { name: profile.textContent, height: row.getBoundingClientRect().height, extra, visible, aligned,
        lines: lines.childElementCount, reading: !!reading?.textContent && reading.title === `사용량 조회: ${reading.textContent}` };
    });
  });
  assert.deepEqual(layout.map(row => row.name).sort(), ['Later', '개인 계정', '보조 계정', '업무 프로필']);
  for (const row of layout) {
    const separate = ['개인 계정', '업무 프로필'].includes(row.name);
    assert.equal(row.lines, separate ? 3 : 2);
    assert.equal(row.reading, separate, `Unexpected profile timestamp for ${row.name}`);
    assert.ok(row.visible && row.aligned, `Clipped, overlapping or misaligned device row: ${row.name}`);
    assert.ok(row.height <= 37 + (separate ? row.extra : 0), `Device row too tall: ${row.name} (${row.height}px)`);
  }
}
async function deviceProfileSelection(node) {
  const state = await snapshot(node.page), codex = state.active.codex;
  const primary = state.accounts.find(account => account.slug === 'selected' && account.provider === 'claude');
  const spare = state.accounts.find(account => account.slug === 'spare' && account.provider === 'claude');
  const other = state.accounts.find(account => account.slug === 'other' && account.provider === 'codex');
  const shared = state.accounts.find(account => account.slug === 'shared' && account.provider === 'codex');
  assert.equal(codex, other.id, 'the account-group selection survives restart');
  await node.page.getByRole('button', { name: '전체 기기', exact: true }).click();
  await node.page.getByRole('tab', { name: '기기별 보기', exact: true }).click();
  const active = () => node.page.getByRole('region', { name: '기기별 사용 프로필', exact: true });
  const unused = () => node.page.getByRole('region', { name: '기기별 미선택 프로필', exact: true });
  const wait = join(primary.directory, '.fixture-identity-wait'), entered = join(primary.directory, '.fixture-identity-entered'), release = join(primary.directory, '.fixture-identity-release');
  // Finish the startup round before the fixture holds the next manual identity read.
  await node.page.evaluate(() => window.relay.invoke({ type: 'accounts.refresh' }));
  const refresh = node.page.locator('header').getByRole('button', { name: '새로고침', exact: true });
  await expect(refresh).toBeEnabled();
  writeFileSync(wait, 'hold');
  try {
    await refresh.click();
    await expect.poll(() => existsSync(entered)).toBe(true);
    await expect.poll(async () => (await snapshot(node.page)).refreshingAccountIds).toContain(primary.id);
    for (const [account, provider] of [[primary, 'Claude'], [spare, 'Claude'], [other, 'Codex']]) await expect(localSelection(node, account.name, provider)).toBeEnabled();
    await localSelection(node, spare.name, 'Claude').click();
    await expect.poll(async () => (await snapshot(node.page)).active.claude).toBe(spare.id);
    assert.equal(JSON.parse(readFileSync(join(node.root, '.swapdesk/state.json'), 'utf8')).active.claude, spare.id);
    await localSelection(node, primary.name, 'Claude').click();
    await expect.poll(async () => (await snapshot(node.page)).active.claude).toBe(primary.id);
    const during = await snapshot(node.page); assert.equal(during.active.codex, codex);
    assert.deepEqual(during.sessions.map(session => session.id), state.sessions.map(session => session.id));
    assert.ok(during.refreshingAccountIds.includes(primary.id)); assert.equal(existsSync(release), false);
  } finally { writeFileSync(release, 'resume'); }
  await expect(localSelection(node, spare.name, 'Claude')).toBeEnabled();
  for (const path of [wait, entered, release]) rmSync(path, { force: true });
  await expect(unused().getByRole('button', { name: `${node.name} ${spare.name} Claude CLI 계정 선택`, exact: true })).toBeEnabled();
  const spareSelection = localSelection(node, spare.name, 'Claude');
  await spareSelection.press('Enter');
  await expect(active().getByRole('button', { name: `${node.name} ${spare.name} Claude CLI 계정 선택`, exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(spareSelection).toBeFocused();
  await expect(unused().getByRole('button', { name: `${node.name} ${primary.name} Claude CLI 계정 선택`, exact: true })).toHaveAttribute('aria-pressed', 'false');
  assert.deepEqual((await snapshot(node.page)).active, { codex, claude: spare.id });
  assert.deepEqual(JSON.parse(readFileSync(join(node.root, '.swapdesk/state.json'), 'utf8')).active, { codex, claude: spare.id });
  await node.app.close(); node.app = null; await launch(node);
  assert.deepEqual((await snapshot(node.page)).active, { codex, claude: spare.id });
  await node.page.getByRole('button', { name: '전체 기기', exact: true }).click();
  await expect(localSelection(node, spare.name, 'Claude')).toHaveAttribute('aria-pressed', 'true');
  await localSelection(node, primary.name, 'Claude').click();
  await expect(localSelection(node, primary.name, 'Claude')).toHaveAttribute('aria-pressed', 'true');
  await active().getByRole('button', { name: `${node.name} ${shared.name} Codex CLI 계정 선택`, exact: true }).click();
  await expect(localSelection(node, shared.name, 'Codex')).toHaveAttribute('aria-pressed', 'true');
  await expect(unused().getByRole('button', { name: `${node.name} ${other.name} Codex CLI 계정 선택`, exact: true })).toHaveAttribute('aria-pressed', 'false');
  await localSelection(node, other.name, 'Codex').click();
  await expect(localSelection(node, other.name, 'Codex')).toHaveAttribute('aria-pressed', 'true');
  assert.deepEqual((await snapshot(node.page)).active, { codex, claude: primary.id });
  await node.page.getByRole('button', { name: '이 기기', exact: true }).click();
}
const deviceFile = node => join(node.root, '.swapdesk/devices.json');
function authorizationDigest(node) {
  const config = JSON.parse(readFileSync(deviceFile(node), 'utf8'));
  return createHash('sha256').update(JSON.stringify({ id: config.id,
    peers: config.peers.map(({ id, address, port, token, group }) => ({ id, address, port, token, group })),
    viewers: config.viewers.map(({ id, hash, group }) => ({ id, hash, group })),
  })).digest('hex');
}
async function installPairGate(node) {
  await node.app.evaluate(() => {
    const http = process.getBuiltinModule('http'), module = process.getBuiltinModule('module');
    const original = http.request, gate = { original, queuedRequests: 0, endedResponses: 0, statuses: [], requests: [], requestRelease: [], responseRelease: [] };
    globalThis.__swapdeskPairGate = gate;
    // Hold sends until both owners exist, then hold completion until both collision replies exist.
    http.request = function (...args) {
      if (args[0]?.path !== '/v3/pair/ready') return original.apply(this, args);
      const [options, callback] = args;
      const req = original.call(this, options, res => {
        const on = res.on;
        res.on = function (event, listener) {
          if (event !== 'end') return on.call(this, event, listener);
          return on.call(this, event, () => {
            gate.endedResponses++; gate.statuses.push(res.statusCode);
            gate.responseRelease.push(() => listener.call(res));
          });
        };
        callback(res);
      });
      const write = req.write, end = req.end, chunks = [];
      gate.requests.push(req);
      req.write = (...values) => { chunks.push(values); return true; };
      req.end = (...values) => {
        gate.queuedRequests++;
        gate.requestRelease.push(() => { for (const chunk of chunks) write.apply(req, chunk); end.apply(req, values); });
        return req;
      };
      return req;
    };
    module.syncBuiltinESMExports();
  });
  node.pairGate = true;
}
async function restorePairGate(node) {
  if (!node.pairGate) return;
  await node.app.evaluate(() => {
    const gate = globalThis.__swapdeskPairGate;
    if (!gate) return;
    const http = process.getBuiltinModule('http'), module = process.getBuiltinModule('module');
    http.request = gate.original; module.syncBuiltinESMExports();
    for (const req of gate.requests) req.destroy();
    for (const release of gate.responseRelease.splice(0)) release();
    delete globalThis.__swapdeskPairGate;
  });
  node.pairGate = false;
}
async function reciprocalCollision(left, right) {
  await settings(left); await settings(right);
  for (const node of [left, right]) await createPairing(node);
  const leftPairing = (await snapshot(left.page)).devices.pairing, rightPairing = (await snapshot(right.page)).devices.pairing;
  pairingSecrets.add(leftPairing.code); pairingSecrets.add(rightPairing.code);
  for (const [node, remote, pairing] of [[left, right, rightPairing], [right, left, leftPairing]]) {
    await node.page.getByLabel('상대 기기 Tailscale IP', { exact: true }).fill('127.0.0.1');
    await node.page.getByLabel('상대 기기 포트', { exact: true }).fill(String(remote.port));
    await node.page.getByLabel('상대 기기 연결 코드', { exact: true }).fill(pairing.code);
  }
  const previousAuthorization = [authorizationDigest(left), authorizationDigest(right)];
  try {
    await installPairGate(left); await installPairGate(right);
    await Promise.all([left, right].map(node => node.page.getByRole('button', { name: '기기 연결', exact: true }).click()));
    for (const node of [left, right]) await expect.poll(() => node.app.evaluate(() => globalThis.__swapdeskPairGate.queuedRequests)).toBe(1);
    const previousBytes = [left, right].map(node => readFileSync(deviceFile(node)));
    await Promise.all([left, right].map(node => node.app.evaluate(() => { for (const release of globalThis.__swapdeskPairGate.requestRelease.splice(0)) release(); })));
    for (const node of [left, right]) {
      await expect.poll(() => node.app.evaluate(() => globalThis.__swapdeskPairGate.endedResponses)).toBe(1);
      assert.deepEqual(await node.app.evaluate(() => globalThis.__swapdeskPairGate.statuses), [409]);
    }
    await Promise.all([left, right].map(node => node.app.evaluate(() => { for (const release of globalThis.__swapdeskPairGate.responseRelease.splice(0)) release(); })));
    for (const [index, node, pairing] of [[0, left, leftPairing], [1, right, rightPairing]]) {
      await expect(node.page.getByRole('alert')).toContainText('한쪽 기기');
      await expect(node.page.getByRole('button', { name: '기기 연결', exact: true })).toBeEnabled();
      assert.ok(readFileSync(deviceFile(node)).equals(previousBytes[index]), 'collision preserves the existing device file bytes');
      assert.equal(authorizationDigest(node), previousAuthorization[index]);
      const after = (await snapshot(node.page)).devices.pairing;
      assert.ok(after?.code === pairing.code && after.expiresAt === pairing.expiresAt, 'collision preserves the valid pairing code and expiry');
    }
    await left.page.screenshot({ animations: 'disabled', mask: [left.page.getByLabel('이 기기 연결 코드', { exact: true }), left.page.getByLabel('상대 기기 연결 코드', { exact: true })], path: 'artifacts/ui/fixture-devices-pair-collision.png' });
  } finally { await restorePairGate(left); await restorePairGate(right); }
  await left.page.getByRole('button', { name: '기기 연결', exact: true }).click();
  const refresh = async () => { for (const node of [left, right]) await node.page.evaluate(() => window.relay.invoke({ type: 'devices.refresh' })); };
  for (const node of [left, right]) await expect.poll(async () => {
    await refresh(); return (await snapshot(node.page)).devices.devices.some(device => !device.local && device.online);
  }).toBe(true);
  const savedAuthorization = [authorizationDigest(left), authorizationDigest(right)];
  const authenticate = async (node, remote) => {
    const own = JSON.parse(readFileSync(deviceFile(node), 'utf8')), other = JSON.parse(readFileSync(deviceFile(remote), 'utf8'));
    const response = await fetch(`http://127.0.0.1:${remote.port}/v2/status`, { headers: { Authorization: `Bearer ${own.peers.find(peer => peer.id === other.id).token}` } });
    assert.equal(response.status, 200); assert.equal((await response.json()).local.id, other.id);
  };
  await authenticate(left, right); await authenticate(right, left);
  await left.app.close(); left.app = null; await right.app.close(); right.app = null;
  await launch(left); await launch(right); await refresh();
  for (const [index, node] of [left, right].entries()) {
    await expect.poll(async () => { await refresh(); return (await snapshot(node.page)).devices.devices.some(device => !device.local && device.online); }).toBe(true);
    assert.equal(authorizationDigest(node), savedAuthorization[index]);
  }
  await authenticate(left, right); await authenticate(right, left);
  await settings(left); await settings(right);
}
async function peerRename(left, right) {
  const grants = [left, right].map(authorizationDigest), remoteId = (await snapshot(right.page)).devices.id;
  const renamed = 'W'.repeat(79) + 'B';
  const rename = async name => {
    const panel = await settings(right);
    await panel.getByLabel('이 기기 이름', { exact: true }).fill(name);
    await panel.getByRole('button', { name: '기기 설정 저장', exact: true }).click();
    await expect.poll(async () => (await snapshot(right.page)).devices.name).toBe(name);
    await expect.poll(async () => (await snapshot(right.page)).devices.listening).toBe(true);
  };
  const verify = async name => {
    await left.page.getByRole('button', { name: '대시보드', exact: true }).click();
    await left.page.getByRole('button', { name: '전체 기기', exact: true }).click();
    await left.page.getByRole('button', { name: '기기 새로고침', exact: true }).click();
    const chip = left.page.locator('.device-chip').filter({ hasText: name });
    await expect(chip).toContainText(name);
    assert.ok(await chip.evaluate(el => el.getBoundingClientRect().right <= el.parentElement.getBoundingClientRect().right + 1));
    await expect(left.page.locator('.device-table td strong').filter({ hasText: name }).first()).toHaveAttribute('title', name);
    await settings(left);
    const disconnect = left.page.getByRole('button', { name: `${name} 연결 해제`, exact: true });
    await expect(disconnect).toHaveCount(1); await expect(disconnect).toBeVisible();
    const row = left.page.locator('.device-settings .list-row').filter({ has: disconnect });
    await expect(row.locator('strong')).toHaveText(name);
    assert.ok(await row.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    const current = (await snapshot(left.page)).devices;
    assert.equal(current.peers.find(peer => peer.id === remoteId).name, name);
    assert.equal(current.viewers.find(viewer => viewer.id === remoteId).name, name);
    await expect.poll(() => JSON.parse(readFileSync(deviceCacheFile(left), 'utf8')).peers.find(peer => peer.id === remoteId)?.name).toBe(name);
    assert.deepEqual([left, right].map(authorizationDigest), grants);
  };
  await rename(renamed); await verify(renamed);
  await expect(left.page.getByRole('button', { name: `${right.name} 연결 해제`, exact: true })).toHaveCount(0);
  await left.app.close(); left.app = null; await launch(left); await settings(left);
  const restored = left.page.getByRole('button', { name: `${renamed} 연결 해제`, exact: true });
  await expect(restored).toHaveCount(1); await expect(restored).toBeVisible();
  assert.deepEqual([left, right].map(authorizationDigest), grants);
  await rename(right.name); await verify(right.name);
}
async function oversizedRelayCache(left, right, observer) {
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const grantDigests = [left, right, observer].map(authorizationDigest);
  const ids = await Promise.all([left, right, observer].map(async node => (await snapshot(node.page)).devices.id));
  // The independent Observer route is forwarded to Right; Right's own route is intentionally omitted.
  await left.app.close(); left.app = null;
  await observer.app.close(); observer.app = null;
  await right.app.close(); right.app = null;
  const original = readFileSync(deviceCacheFile(left)), seeded = JSON.parse(original.toString('utf8'));
  const receiverOriginal = JSON.parse(readFileSync(deviceCacheFile(right), 'utf8')).peers.find(peer => peer.id === ids[0]);
  assert.ok(receiverOriginal?.data && receiverOriginal.fetchedAt, 'receiver has a durable last-good producer cache');
  const peer = seeded.peers.find(peer => peer.id === ids[2]);
  assert.ok(peer?.data && JSON.parse(readFileSync(deviceFile(left), 'utf8')).peers.find(p => p.id === peer.id)?.group, 'producer has a separate authorized relay route');
  const wire = { ...peer.data, at: Date.now(), accounts: Array.from({ length: 500 }, (_, i) => ({ id: String(i), provider: 'codex', name: 'Owned size fixture', email: null, identity: null, auth: 'connected', selected: false, usageAt: null,
    windows: Array.from({ length: 32 }, () => ({ key: '', label: '', usedPercent: 10, resetsAt: null })) })) };
  const targetBytes = 3 * 1024 * 1024;
  let remaining = targetBytes - deviceJsonBytes(wire);
  for (const account of wire.accounts) for (const window of account.windows) for (const field of ['key', 'label']) {
    const count = Math.min(256, remaining); window[field] = 'k'.repeat(count); remaining -= count;
  }
  assert.equal(remaining, 0); assert.equal(deviceJsonBytes(deviceWireSchema.parse(wire)), targetBytes);
  peer.data = wire; peer.fetchedAt = Date.now();
  writeFileSync(deviceCacheFile(left), JSON.stringify(seeded), { mode: 0o600 });
  await launch(left); await launch(right);
  assert.equal(authorizationDigest(left), grantDigests[0]); assert.equal(authorizationDigest(right), grantDigests[1]);
  const producer = (await snapshot(left.page)).devices;
  assert.equal(producer.id, ids[0]); assert.equal(producer.configStatus, 'ready'); assert.equal(producer.devices.find(device => device.local).online, true);
  const receiverConfig = JSON.parse(readFileSync(deviceFile(right), 'utf8'));
  const response = await fetch(`http://127.0.0.1:${left.port}/v2/status`, { headers: { Authorization: `Bearer ${receiverConfig.peers.find(peer => peer.id === ids[0]).token}` } });
  const responseBytes = Buffer.from(await response.arrayBuffer());
  assert.equal(response.status, 503); assert.ok(responseBytes.length <= DEVICE_MAX_BODY_BYTES); assert.deepEqual(JSON.parse(responseBytes.toString('utf8')), { error: 'export-too-large' });
  await right.page.evaluate(() => window.relay.invoke({ type: 'devices.refresh' }));
  await expect.poll(async () => (await snapshot(right.page)).devices.devices.find(device => device.id === ids[0])?.online).toBe(false);
  const receiver = (await snapshot(right.page)).devices.devices.find(device => device.id === ids[0]);
  assert.match(receiver.error, /전송 크기 한도/);
  assert.equal(digest(JSON.stringify(receiver.data)), digest(JSON.stringify(receiverOriginal.data))); assert.equal(receiver.fetchedAt, receiverOriginal.fetchedAt);
  const receiverSaved = JSON.parse(readFileSync(deviceCacheFile(right), 'utf8')).peers.find(peer => peer.id === ids[0]);
  assert.equal(digest(JSON.stringify(receiverSaved.data)), digest(JSON.stringify(receiverOriginal.data))); assert.equal(receiverSaved.fetchedAt, receiverOriginal.fetchedAt);
  await settings(left); await expect(left.page.locator('#device-config-status')).toContainText('여러 기기의 공유 데이터가 전송 크기 한도');
  assert.equal((await snapshot(left.page)).devices.devices.find(device => device.local).online, true);
  assert.equal(authorizationDigest(left), grantDigests[0]); assert.equal(authorizationDigest(right), grantDigests[1]);
  await right.page.getByRole('button', { name: '대시보드', exact: true }).click();
  await right.page.getByRole('button', { name: '전체 기기', exact: true }).click();
  await expect(right.page.locator('.device-chip').filter({ hasText: left.name })).toContainText('오프라인');
  await expect(right.page.locator('.form-help').filter({ hasText: '상대 기기의 공유 데이터가 전송 크기 한도' })).toBeVisible();
  await left.page.screenshot({ animations: 'disabled', mask: [left.page.getByLabel('이 기기 연결 코드', { exact: true }), left.page.getByLabel('상대 기기 연결 코드', { exact: true })], path: 'artifacts/ui/fixture-devices-producer-size-error.png' });
  await right.page.screenshot({ animations: 'disabled', path: 'artifacts/ui/fixture-devices-receiver-size-error.png' });
  await left.app.close(); left.app = null; await right.app.close(); right.app = null;
  writeFileSync(deviceCacheFile(left), original, { mode: 0o600 }); assert.equal(digest(readFileSync(deviceCacheFile(left))), digest(original));
  await launch(left); await launch(right); await launch(observer);
  const refresh = async () => { for (const node of [left, right, observer]) await node.page.evaluate(() => window.relay.invoke({ type: 'devices.refresh' })); };
  for (const [index, node] of [left, right, observer].entries()) {
    await expect.poll(async () => { await refresh(); return (await snapshot(node.page)).devices.devices.filter(device => !device.local && device.online).length; }).toBe(2);
    assert.equal((await snapshot(node.page)).devices.id, ids[index]); assert.equal(authorizationDigest(node), grantDigests[index]);
  }
  for (const [node, remote] of [[left, right], [right, left]]) {
    const config = JSON.parse(readFileSync(deviceFile(node), 'utf8')), remoteId = (await snapshot(remote.page)).devices.id;
    const reply = await fetch(`http://127.0.0.1:${remote.port}/v2/status`, { headers: { Authorization: `Bearer ${config.peers.find(peer => peer.id === remoteId).token}` } });
    const bytes = Buffer.from(await reply.arrayBuffer()); assert.equal(reply.status, 200); assert.ok(bytes.length <= DEVICE_MAX_BODY_BYTES); assert.equal(JSON.parse(bytes.toString('utf8')).local.id, remoteId);
  }
  await settings(left); await settings(right);
  await expect(left.page.locator('#device-config-status')).not.toContainText('전송 크기 한도');
  assert.equal((await snapshot(left.page)).devices.error, undefined);
  writeFileSync('artifacts/ui/fixture-devices-size-boundary.json', JSON.stringify({ argv: process.argv, cwd: project, sourceHash: digest(readFileSync(join(project, 'scripts/devices-ui-smoke.mjs'))), packaged: !!process.env.SWAPDESK_APP,
    syntheticRelayBytes: targetBytes, bodyLimit: DEVICE_MAX_BODY_BYTES, failureStatus: response.status, failureBodyBytes: responseBytes.length,
    producerLocalOnline: true, receiverOfflineAndCachePreserved: true, closedAppOriginalCacheRestored: true, sameGrantBidirectionalAuthenticationRecovered: true, authorizationDigests: grantDigests, fixtureOnly: true }, null, 2));
}
try {
  const left = seed('MacBook', [['shared', '개인 계정', '91']]), right = seed('Linux-workstation', [['shared', '업무 프로필', '40'], ['other', '보조 계정']]), observer = seed('Observer', []);
  await launch(left); await launch(right); await launch(observer);
  await expect(left.page.getByRole('button', { name: '전체 기기', exact: true })).toHaveCount(0);
  await configure(left); await configure(right); await configure(observer);
  await createPairing(right);
  const code = await right.page.getByLabel('이 기기 연결 코드', { exact: true }).innerText();
  pairingSecrets.add(code);
  await left.page.getByLabel('상대 기기 Tailscale IP', { exact: true }).fill('127.0.0.1');
  await left.page.getByLabel('상대 기기 포트', { exact: true }).fill(String(right.port));
  await left.page.getByLabel('상대 기기 연결 코드', { exact: true }).fill('wrong-code');
  await left.page.getByRole('button', { name: '기기 연결', exact: true }).click();
  await expect(left.page.getByRole('alert')).toContainText('연결 코드');
  await left.page.getByLabel('상대 기기 연결 코드', { exact: true }).fill(code);
  await left.page.getByRole('button', { name: '기기 연결', exact: true }).click();
  await expect.poll(async () => (await snapshot(left.page)).devices.peers.length).toBe(1);
  await expect(right.page.getByRole('button', { name: 'MacBook 연결 해제', exact: true })).toBeVisible();
  assert.equal((await snapshot(right.page)).devices.pairing, null);
  await reciprocalCollision(left, right);
  await peerRename(left, right);
  await createPairing(observer);
  const observerCode = await observer.page.getByLabel('이 기기 연결 코드', { exact: true }).innerText();
  pairingSecrets.add(observerCode);
  await left.page.getByLabel('상대 기기 Tailscale IP', { exact: true }).fill('127.0.0.1');
  await left.page.getByLabel('상대 기기 포트', { exact: true }).fill(String(observer.port));
  await left.page.getByLabel('상대 기기 연결 코드', { exact: true }).fill(observerCode);
  await left.page.getByRole('button', { name: '기기 연결', exact: true }).click();
  await expect.poll(async () => (await snapshot(left.page)).devices.peers.length).toBe(2);
  const syncGroup = async () => { for (const node of [left, right, observer]) await node.page.evaluate(() => window.relay.invoke({ type: 'devices.refresh' })); };
  await syncGroup();
  for (const node of [right, observer]) await expect.poll(async () => { await syncGroup(); return (await snapshot(node.page)).devices.devices.length; }).toBe(3);
  assert.equal((await snapshot(observer.page)).accounts.length, 0);
  assert.equal((await snapshot(observer.page)).devices.peers.length, 1);
  await oversizedRelayCache(left, right, observer);
  await observer.page.getByRole('button', { name: '대시보드', exact: true }).click();
  await observer.page.getByRole('button', { name: '전체 기기', exact: true }).click();
  await expect(observer.page.locator('.device-table tbody')).toHaveCount(2);
  await expect(observer.page.locator('.device-table').getByText(/이 기기 미등록/)).toHaveCount(2);
  await expect(observer.page.locator('.device-table .table-cli button')).toHaveCount(0);

  // Install through the GUI, then launch from an independent terminal, not an app-managed session.
  await right.page.getByRole('button', { name: '터미널 연동 설정', exact: true }).click();
  await right.page.getByLabel('연동할 셸', { exact: true }).selectOption('zsh');
  await right.page.getByRole('button', { name: '터미널 연동 켜기', exact: true }).click();
  await expect.poll(async () => (await snapshot(right.page)).terminalIntegration.installed).toBe(true);
  await right.page.getByRole('button', { name: '닫기', exact: true }).click();
  const cwd = join(right.root, 'Projects', 'checkout-api'); mkdirSync(cwd, { recursive: true });
  terminal = pty.spawn(join(right.root, '.swapdesk/bin/codex'), [], { cwd, env: process.env, cols: 120, rows: 30 });
  let output = ''; terminal.onData(chunk => { output += chunk; });
  await expect.poll(() => output).toContain('TEST TERMINAL');
  await right.page.evaluate(() => window.relay.invoke({ type: 'devices.refresh' }));
  assert.equal((await snapshot(right.page)).devices.devices[0].data.work[0].project, 'checkout-api');
  assert.equal((await snapshot(right.page)).sessions.length, 0);
  await right.page.getByRole('button', { name: '대시보드', exact: true }).click();
  await right.page.getByRole('button', { name: '전체 기기', exact: true }).click();
  await expect(localSelection(right, '업무 프로필', 'Codex')).toHaveAttribute('aria-pressed', 'true');
  await localSelection(right, '보조 계정', 'Codex').click();
  await expect(localSelection(right, '보조 계정', 'Codex')).toHaveAttribute('aria-pressed', 'true');
  await expect(localSelection(right, '업무 프로필', 'Codex')).toHaveAttribute('aria-pressed', 'false');
  const selectedOtherId = (await snapshot(right.page)).accounts.find(account => account.slug === 'other').id;
  assert.deepEqual(JSON.parse(readFileSync(join(right.root, '.swapdesk/state.json'), 'utf8')).active, { codex: selectedOtherId });
  await right.page.getByRole('button', { name: '이 기기', exact: true }).click();
  await left.page.getByRole('button', { name: '대시보드', exact: true }).click();
  await left.page.getByRole('button', { name: '전체 기기', exact: true }).click();
  await left.page.getByRole('button', { name: '기기 새로고침', exact: true }).click();
  await expect(left.page.locator('.device-table tbody')).toHaveCount(2);
  let shared = left.page.locator('.device-table tbody').filter({ hasText: '.codex-shared@example.test' });
  await expect(shared.locator('tr')).toHaveCount(2);
  await expect(shared).toContainText('개인 계정'); await expect(shared).toContainText('업무 프로필');
  await expect(shared).toContainText('checkout-api'); await expect(shared).toContainText('1개 실행 중');
  await expect(shared.locator('.table-cli button')).toHaveCount(1);
  const personal = localSelection(left, '개인 계정', 'Codex');
  await personal.click();
  const setup = left.page.getByRole('dialog', { name: '터미널 연동', exact: true });
  await expect(setup).toBeVisible();
  await expect(setup.locator('.modal-feedback')).toContainText('개인 계정');
  await expect(setup.locator('.modal-feedback')).toContainText('터미널 연동을 설치하세요.');
  await setup.getByRole('button', { name: '닫기', exact: true }).click();
  await expect(left.page.locator('.toast')).toContainText('개인 계정');
  await expect(left.page.locator('.toast')).toContainText('터미널 연동을 설치하세요.');
  const selection = await snapshot(left.page);
  assert.equal(selection.active.codex, selection.accounts.find(account => account.slug === 'shared' && account.provider === 'codex').id);
  assert.equal(selection.terminalIntegration.installed, false);
  await expect(personal).toHaveAttribute('aria-pressed', 'false');
  await expect(personal).toHaveText('미적용');
  await expect(shared.locator('tr').filter({ hasText: '개인 계정' }).getByLabel('주간 9% 남음', { exact: true })).toBeVisible();
  await expect(shared.locator('tr').filter({ hasText: '업무 프로필' }).getByLabel('주간 60% 남음', { exact: true })).toBeVisible();
  await left.page.getByLabel('기기 상태 필터', { exact: true }).selectOption('low');
  await expect(shared.locator('tr')).toHaveCount(1);
  await expect(shared).toContainText('개인 계정');
  await left.page.getByLabel('기기 상태 필터', { exact: true }).selectOption('all');
  const other = left.page.locator('.device-table tbody').filter({ hasText: '.codex-other@example.test' });
  await expect(other).toContainText('이 기기 미등록');
  await expect(other.locator('.table-cli button')).toHaveCount(0);
  await expect(other.getByLabel('주간 79% 남음', { exact: true })).toBeVisible();
  const beforeFailure = (await snapshot(right.page)).accounts.find(a => a.slug === 'other');
  const errorFile = join(right.root, '.codex-other/.fixture-usage-error'); writeFileSync(errorFile, '429');
  await right.page.getByRole('button', { name: '보조 계정 Codex 설정', exact: true }).click();
  await right.page.getByRole('button', { name: '사용량 새로고침', exact: true }).click();
  await expect.poll(async () => (await snapshot(right.page)).accounts.find(a => a.slug === 'other').usage.error).toBeTruthy();
  const afterFailure = (await snapshot(right.page)).accounts.find(a => a.slug === 'other');
  assert.equal(afterFailure.auth, 'connected'); assert.equal(afterFailure.identity, beforeFailure.identity);
  assert.deepEqual(afterFailure.usage.windows, beforeFailure.usage.windows); assert.equal(afterFailure.usage.updatedAt, beforeFailure.usage.updatedAt);
  await right.page.getByRole('button', { name: '닫기', exact: true }).click();
  await expect(right.page.getByRole('row', { name: '보조 계정 Codex', exact: true })).toContainText('조회 제한');
  await expect(right.page.getByRole('row', { name: '보조 계정 Codex', exact: true }).locator('.quota-battery')).toHaveCount(0);
  await syncGroup();
  for (const node of [left, observer]) {
    const source = (await snapshot(node.page)).devices.devices.find(d => d.id === (JSON.parse(readFileSync(deviceFile(right), 'utf8')).id));
    assert.equal(source.online, true);
    const failed = source.data.accounts.find(a => a.id === afterFailure.id);
    assert.equal(failed.auth, 'connected'); assert.equal(failed.usageStatus, 'rate-limited'); assert.deepEqual(failed.windows, []);
  }
  await expect(other).toContainText('조회 제한'); await expect(other.getByLabel('주간 79% 남음', { exact: true })).toHaveCount(0);
  const observedOther = observer.page.locator('.device-table tbody').filter({ hasText: '.codex-other@example.test' });
  await expect(observedOther).toContainText('조회 제한'); await expect(observedOther.locator('.quota-battery')).toHaveCount(0);
  await observer.page.screenshot({ animations: 'disabled', path: 'artifacts/ui/fixture-group-429.png' });
  rmSync(errorFile);
  await right.page.getByRole('button', { name: '보조 계정 Codex 설정', exact: true }).click();
  await right.page.getByRole('button', { name: '사용량 새로고침', exact: true }).click();
  await expect.poll(async () => (await snapshot(right.page)).accounts.find(a => a.slug === 'other').usage.error).toBeUndefined();
  await right.page.getByRole('button', { name: '닫기', exact: true }).click();
  await syncGroup(); await expect(observedOther.getByLabel('주간 79% 남음', { exact: true })).toBeVisible();
  // Add and authenticate a profile after pairing; observers never create a local profile for it.
  await right.page.locator('header').getByRole('button', { name: '계정 추가', exact: true }).click();
  await right.page.getByRole('dialog').getByRole('button', { name: 'Codex', exact: true }).click();
  await right.page.getByLabel('계정 이름', { exact: true }).fill('Later');
  await right.page.getByRole('button', { name: '계정 등록', exact: true }).click();
  await expect(right.page.getByRole('dialog')).toHaveCount(0);
  await right.page.getByRole('button', { name: '대시보드', exact: true }).click();
  await right.page.getByRole('button', { name: '전체 기기', exact: true }).click();
  await expect(localSelection(right, 'Later', 'Codex')).toBeDisabled();
  await right.page.getByRole('button', { name: '이 기기', exact: true }).click();
  await right.page.locator('nav').getByRole('button', { name: '계정 3', exact: true }).click();
  await right.page.locator('.account-card').filter({ has: right.page.getByRole('heading', { name: 'Later', exact: true }) }).getByRole('button', { name: '로그인 연결', exact: true }).click();
  await expect.poll(async () => (await snapshot(right.page)).accounts.find(a => a.name === 'Later').auth).toBe('connected');
  const later = (await snapshot(right.page)).accounts.find(account => account.name === 'Later');
  await expect.poll(async () => (await snapshot(right.page)).sessions.find(session => session.kind === 'login' && session.accountId === later.id)?.loginState).toBe('complete');
  await expect.poll(async () => (await snapshot(right.page)).accounts.find(account => account.id === later.id).usage.updatedAt).not.toBeNull();
  const apiAccountFile = join(later.directory, '.fixture-account-response.json');
  writeFileSync(apiAccountFile, JSON.stringify({ account: { type: 'apiKey', email: later.email } }));
  await right.page.evaluate(id => window.relay.invoke({ type: 'account.refresh', id }), later.id);
  const unsupported = (await snapshot(right.page)).accounts.find(account => account.id === later.id);
  assert.equal(unsupported.auth, 'error'); assert.equal(unsupported.subscription, false);
  assert.match(unsupported.authError, /구독 계정/); assert.equal(unsupported.identity, later.identity);
  await right.page.getByRole('button', { name: '대시보드', exact: true }).click();
  await right.page.getByRole('button', { name: '전체 기기', exact: true }).click();
  await expect(localSelection(right, 'Later', 'Codex')).toBeDisabled();
  rmSync(apiAccountFile);
  await right.page.evaluate(id => window.relay.invoke({ type: 'account.refresh', id }), later.id);
  await expect(localSelection(right, 'Later', 'Codex')).toBeEnabled();
  await right.page.getByRole('button', { name: '이 기기', exact: true }).click();
  await syncGroup();
  for (const node of [left, observer]) await expect(node.page.locator('.device-table tbody').filter({ hasText: '.codex-later@example.test' })).toContainText('이 기기 미등록');
  assert.equal((await snapshot(left.page)).accounts.length, 1); assert.equal((await snapshot(observer.page)).accounts.length, 0);
  await observer.page.screenshot({ animations: 'disabled', path: 'artifacts/ui/fixture-group-empty-observer.png' });

  const selectionBefore = (await snapshot(left.page)).active;
  const selectedOnly = () => left.page.getByRole('button', { name: '선택된 계정만', exact: true });
  await expect(selectedOnly()).toHaveAttribute('aria-pressed', 'false');
  await selectedOnly().click();
  await expect(shared.locator('tr')).toHaveCount(1);
  await expect(shared).toContainText('개인 계정'); await expect(shared).not.toContainText('업무 프로필');
  await expect(left.page.locator('.device-table tbody tr')).toHaveCount(2);
  await expect(left.page.locator('.device-table')).not.toContainText('.codex-later@example.test');
  await expect(other).toContainText('보조 계정');
  await left.page.getByLabel('기기 상태 필터', { exact: true }).selectOption('running');
  await expect(left.page.locator('.device-table tbody tr')).toHaveCount(0);
  await left.page.getByLabel('기기 상태 필터', { exact: true }).selectOption('low');
  await expect(left.page.locator('.device-table tbody tr')).toHaveCount(1);
  await expect(shared.getByLabel('주간 9% 남음', { exact: true })).toBeVisible();
  await left.page.getByLabel('기기 현황 검색', { exact: true }).fill('Linux-workstation');
  await expect(left.page.locator('.device-table tbody tr')).toHaveCount(0);
  await left.page.getByLabel('기기 현황 검색', { exact: true }).fill('');
  await left.page.getByLabel('기기 상태 필터', { exact: true }).selectOption('all');
  await selectedOnly().focus(); await left.page.keyboard.press('Space');
  await expect(left.page.locator('.device-table tbody tr')).toHaveCount(4);
  await selectedOnly().click();
  await expect(observer.page.getByRole('button', { name: '선택된 계정만', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await left.app.close(); left.app = null; await launch(left); await syncGroup();
  shared = left.page.locator('.device-table tbody').filter({ hasText: '.codex-shared@example.test' });
  await left.page.getByRole('button', { name: '전체 기기', exact: true }).click();
  await expect(selectedOnly()).toHaveAttribute('aria-pressed', 'true');
  await expect(left.page.locator('.device-table tbody tr')).toHaveCount(2);
  assert.deepEqual((await snapshot(left.page)).active, selectionBefore);
  await left.page.screenshot({ animations: 'disabled', path: 'artifacts/ui/fixture-devices-selected-only.png' });
  await left.page.getByRole('button', { name: '기기 필터 초기화', exact: true }).click();
  await expect(selectedOnly()).toHaveAttribute('aria-pressed', 'false');
  await expect(left.page.locator('.device-table tbody tr')).toHaveCount(4);

  assert.equal((await snapshot(left.page)).devices.devices[1].data.work[0].email, '.codex-shared@example.test');
  await left.page.getByLabel('기기 상태 필터', { exact: true }).selectOption('running');
  await expect(left.page.locator('.device-table tbody tr')).toHaveCount(1);
  await expect(left.page.locator('.device-table tbody .table-cli')).toHaveText('—');
  await left.page.getByLabel('기기 현황 검색', { exact: true }).fill('missing-project');
  await expect(left.page.getByText('표시할 계정이 없습니다. 기기 연결 상태와 필터를 확인하세요.', { exact: true })).toBeVisible();
  await left.page.getByRole('button', { name: '기기 필터 초기화', exact: true }).click();
  await assertDeviceAccountRows(left.page);
  await left.page.screenshot({ animations: 'disabled', path: 'artifacts/ui/fixture-devices-dashboard.png' });
  await left.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(980, 740));
  await expect.poll(() => left.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await assertDeviceAccountRows(left.page);
  await left.page.screenshot({ animations: 'disabled', path: 'artifacts/ui/fixture-devices-compact.png' });
  await settings(left); await left.page.getByLabel('테마', { exact: true }).selectOption('light');
  await left.page.getByRole('button', { name: '화면 설정 저장', exact: true }).click();
  await expect.poll(() => left.page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe('light');
  await left.page.locator('.device-settings').scrollIntoViewIfNeeded();
  await left.page.screenshot({ animations: 'disabled', path: 'artifacts/ui/fixture-devices-settings-light.png' });
  await left.page.getByRole('button', { name: '대시보드', exact: true }).click();
  await right.app.close(); right.app = null;
  await left.page.getByRole('button', { name: '기기 새로고침', exact: true }).click();
  await expect(left.page.locator('.device-table').getByText('현재 상태 확인 불가', { exact: true })).toHaveCount(3);
  await selectedOnly().click();
  await expect(left.page.locator('.device-table').getByText('현재 상태 확인 불가', { exact: true })).toHaveCount(1);
  await expect(left.page.locator('.device-table').getByText('마지막 선택', { exact: true })).toHaveCount(1);
  await left.page.screenshot({ animations: 'disabled', path: 'artifacts/ui/fixture-devices-selected-light.png' });
  await selectedOnly().click();
  await left.page.screenshot({ animations: 'disabled', path: 'artifacts/ui/fixture-devices-offline.png' });
  const returningStore = new Store(join(right.root, '.swapdesk'));
  const manualCoupon = suffix => ({ id: `fixture-${suffix}`, title: 'Fixture coupon', source: 'manual', status: 'available', expiresAt: null });
  for (const slug of ['shared', 'other']) returningStore.state.accounts.find(a => a.slug === slug).manualCredits = [manualCoupon(slug)];
  for (const [slug, name, count] of [['selected', 'Claude 기본', 2], ['spare', 'Claude 보조', 1]]) {
    const directory = join(right.root, `.claude-${slug}`); mkdirSync(directory, { recursive: true }); writeFileSync(join(directory, '.fixture-auth.json'), '{}');
    writeFileSync(join(directory, '.fixture-identity-response.json'), JSON.stringify({ stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: `${slug}@example.test`, subscriptionType: 'max' }), code: 0 }));
    const profile = { id: randomUUID(), provider: 'claude', name, slug, directory, owned: true, email: `${slug}@example.test`, identity: `${slug}@example.test`, plan: 'max', auth: 'connected', subscription: true, createdAt: Date.now(), renewalAt: null, usage: blankUsage(), schedule: { enabled: false, model: 'haiku', nextRunAt: null, lastRunAt: null, lastWindow: null, state: 'off' }, browserProfile: '', manualCredits: Array.from({ length: count }, (_, i) => manualCoupon(`${slug}-${i}`)) };
    returningStore.state.accounts.push(profile); if (slug === 'selected') returningStore.state.active.claude = profile.id;
  }
  returningStore.save();
  await launch(right); await right.page.evaluate(() => window.relay.invoke({ type: 'devices.refresh' }));
  await deviceProfileSelection(right); await syncGroup();
  await left.page.getByRole('button', { name: '기기 새로고침', exact: true }).click();
  await expect(shared).toContainText('1개 실행 중');

  await left.page.getByRole('tab', { name: '계정별 보기', exact: true }).focus(); await left.page.keyboard.press('End');
  await expect(left.page.getByRole('tab', { name: '기기별 보기', exact: true })).toBeFocused();
  const activeProfiles = () => left.page.getByRole('region', { name: '기기별 사용 프로필', exact: true });
  const unusedProfiles = () => left.page.getByRole('region', { name: '기기별 미선택 프로필', exact: true });
  const profileRow = (region, device, name, provider) => region.getByRole('row', { name: `${device} ${name} ${provider}`, exact: true });
  await expect(activeProfiles().getByRole('rowgroup', { name: 'Observer', exact: true })).toContainText('등록된 프로필이 없습니다.');
  await expect(profileRow(activeProfiles(), right.name, '보조 계정', 'Codex').locator('.table-credits > span > span')).toHaveText(['3개', '수동 1개']);
  await expect(profileRow(activeProfiles(), right.name, '업무 프로필', 'Codex')).toContainText('1개 실행 중');
  await expect(profileRow(activeProfiles(), right.name, '업무 프로필', 'Codex').locator('.table-cli button')).toHaveCount(0);
  await expect(profileRow(unusedProfiles(), right.name, 'Claude 보조', 'Claude').locator('.table-cli button')).toHaveCount(0);
  await expect(profileRow(activeProfiles(), right.name, '업무 프로필', 'Codex').locator('.table-credits > span > span')).toHaveText(['3개', '수동 1개']);
  await expect(profileRow(activeProfiles(), left.name, '개인 계정', 'Codex').locator('.table-credits > span > span')).toHaveText(['3개']);
  await expect(profileRow(activeProfiles(), right.name, 'Claude 기본', 'Claude').locator('.table-credits > span > span')).toHaveText(['수동 2개']);
  await expect(profileRow(unusedProfiles(), right.name, 'Claude 보조', 'Claude').locator('.table-credits > span > span')).toHaveText(['수동 1개']);
  await expect(profileRow(unusedProfiles(), right.name, 'Later', 'Codex').locator('.table-credits > span > span')).toHaveText(['3개']);
  await expect(profileRow(activeProfiles(), left.name, '개인 계정', 'Codex').getByLabel('주간 9% 남음', { exact: true })).toBeVisible();
  await expect(profileRow(activeProfiles(), right.name, '업무 프로필', 'Codex').getByLabel('주간 60% 남음', { exact: true })).toBeVisible();
  await expect(profileRow(activeProfiles(), right.name, '보조 계정', 'Codex').getByLabel('주간 79% 남음', { exact: true })).toBeVisible();
  await expect(profileRow(activeProfiles(), right.name, '보조 계정', 'Codex').locator('time')).toHaveCount(2);
  assert.deepEqual(await activeProfiles().getByRole('rowgroup', { name: right.name, exact: true }).getByRole('row').evaluateAll(rows => rows.map(row => row.getAttribute('aria-label'))), [`${right.name} 보조 계정 Codex`, `${right.name} 업무 프로필 Codex`, `${right.name} Claude 기본 Claude`]);
  assert.deepEqual(await unusedProfiles().getByRole('rowgroup', { name: right.name, exact: true }).getByRole('row').evaluateAll(rows => rows.map(row => row.getAttribute('aria-label'))), [`${right.name} Later Codex`, `${right.name} Claude 보조 Claude`]);
  const creditFile = join(right.root, '.codex-other/.fixture-reset-credits.json');
  const refreshOther = async () => {
    await right.page.getByRole('button', { name: '보조 계정 Codex 설정', exact: true }).click();
    await right.page.getByRole('button', { name: '사용량 새로고침', exact: true }).click();
    await expect(right.page.getByRole('button', { name: '사용량 새로고침', exact: true })).toBeEnabled();
    await right.page.getByRole('button', { name: '닫기', exact: true }).click(); await syncGroup();
  };
  writeFileSync(creditFile, JSON.stringify({ availableCount: 0, credits: null }));
  await refreshOther();
  await expect(profileRow(activeProfiles(), right.name, '보조 계정', 'Codex').locator('.table-credits > span > span')).toHaveText(['0개', '수동 1개']);
  writeFileSync(errorFile, '429'); await refreshOther();
  await expect(profileRow(activeProfiles(), right.name, '보조 계정', 'Codex').locator('.table-credits > span > span')).toHaveText(['—', '수동 1개']);
  await expect(profileRow(activeProfiles(), right.name, '보조 계정', 'Codex').locator('.quota-battery')).toHaveCount(0);
  rmSync(errorFile); rmSync(creditFile); await refreshOther();
  await expect(profileRow(activeProfiles(), right.name, '보조 계정', 'Codex').locator('.table-credits > span > span')).toHaveText(['3개', '수동 1개']);
  const activeBeforeView = (await snapshot(left.page)).active;
  await left.page.getByLabel('기기 필터', { exact: true }).selectOption((await snapshot(right.page)).devices.id);
  await expect(activeProfiles().locator('tbody')).toHaveCount(1); await expect(unusedProfiles().locator('tbody')).toHaveCount(1);
  await left.page.getByRole('button', { name: '기기 필터 초기화', exact: true }).click();
  const deviceServiceFilter = left.page.getByRole('group', { name: '기기 서비스 필터', exact: true });
  await deviceServiceFilter.getByRole('button', { name: 'Claude Code', exact: true }).click();
  await expect(deviceServiceFilter.getByRole('button', { name: 'Claude Code', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(activeProfiles().locator('tbody tr')).toHaveCount(1); await expect(unusedProfiles().locator('tbody tr')).toHaveCount(1);
  await left.page.getByRole('button', { name: '기기 필터 초기화', exact: true }).click();
  await expect(deviceServiceFilter.getByRole('button', { name: '전체', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await selectedOnly().click();
  await expect(unusedProfiles()).toHaveCount(0);
  await expect(profileRow(activeProfiles(), right.name, '업무 프로필', 'Codex')).toHaveCount(0);
  await selectedOnly().click();
  await left.page.getByLabel('기기 상태 필터', { exact: true }).selectOption('running');
  await expect(activeProfiles().locator('tbody tr')).toHaveCount(1);
  await left.page.getByLabel('기기 현황 검색', { exact: true }).fill('missing-project');
  await expect(left.page.getByText('표시할 기기가 없습니다. 기기 연결 상태와 필터를 확인하세요.', { exact: true })).toBeVisible();
  await left.page.getByRole('button', { name: '기기 필터 초기화', exact: true }).click();
  assert.deepEqual((await snapshot(left.page)).active, activeBeforeView);
  await left.app.close(); left.app = null; await launch(left); await syncGroup();
  await left.page.getByRole('button', { name: '전체 기기', exact: true }).click();
  await expect(activeProfiles()).toBeVisible();
  await expect(left.page.getByRole('tab', { name: '기기별 보기', exact: true })).toHaveAttribute('aria-selected', 'true');
  assert.deepEqual((await snapshot(left.page)).active, activeBeforeView);
  assert.equal((await snapshot(left.page)).accounts.length, 1); assert.equal((await snapshot(observer.page)).accounts.length, 0);
  await settings(left); await left.page.getByLabel('테마', { exact: true }).selectOption('dark');
  await left.page.getByRole('button', { name: '화면 설정 저장', exact: true }).click();
  await expect.poll(() => left.page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe('dark');
  await left.page.getByRole('button', { name: '대시보드', exact: true }).click();
  await left.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 900));
  await expect.poll(() => left.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await left.page.screenshot({ animations: 'disabled', path: 'artifacts/ui/fixture-device-view-dark.png' });
  await left.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(980, 740));
  await expect.poll(() => left.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await left.page.screenshot({ animations: 'disabled', path: 'artifacts/ui/fixture-device-view-compact.png' });
  await activeProfiles().focus();
  for (let i = 0; i < 20; i++) await left.page.keyboard.press('ArrowRight', { delay: 50 });
  await expect.poll(() => activeProfiles().evaluate(region => region.scrollLeft)).toBeGreaterThan(0);
  await expect(profileRow(activeProfiles(), right.name, '보조 계정', 'Codex').locator('.table-credits')).toBeInViewport();
  await left.page.screenshot({ animations: 'disabled', path: 'artifacts/ui/fixture-device-view-compact-coupons.png' });
  await activeProfiles().evaluate(region => { region.scrollLeft = 0; });
  await settings(left); await left.page.getByLabel('테마', { exact: true }).selectOption('light');
  await left.page.getByRole('button', { name: '화면 설정 저장', exact: true }).click();
  await expect.poll(() => left.page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe('light');
  await left.page.getByRole('button', { name: '대시보드', exact: true }).click();
  await left.page.getByRole('tab', { name: '기기별 보기', exact: true }).scrollIntoViewIfNeeded();
  await left.page.screenshot({ animations: 'disabled', path: 'artifacts/ui/fixture-device-view-light.png' });
  await right.app.close(); right.app = null;
  await left.page.getByRole('button', { name: '기기 새로고침', exact: true }).click();
  await expect(activeProfiles().getByRole('rowgroup', { name: right.name, exact: true })).toContainText('마지막 선택');
  await expect(profileRow(activeProfiles(), right.name, '보조 계정', 'Codex').locator('.table-credits')).toHaveText('—');
  await expect(profileRow(unusedProfiles(), right.name, '업무 프로필', 'Codex')).toContainText('현재 상태 확인 불가');
  await left.page.screenshot({ animations: 'disabled', path: 'artifacts/ui/fixture-device-view-offline.png' });
  await launch(right); await syncGroup();
  await expect(profileRow(activeProfiles(), right.name, '업무 프로필', 'Codex')).toContainText('1개 실행 중');
  await left.page.getByRole('tab', { name: '기기별 보기', exact: true }).focus(); await left.page.keyboard.press('Home');
  await expect(left.page.getByRole('tab', { name: '계정별 보기', exact: true })).toBeFocused();
  await expect(left.page.locator('.device-table tbody').filter({ hasText: '.codex-shared@example.test' })).toContainText('1개 실행 중');
  const detachedSource = (await snapshot(right.page)).accounts.find(account => account.slug === 'shared');
  // The check that runs after launch refuses the removal with a request to wait, and it may not have started yet.
  await expect(async () => {
    await right.page.evaluate(command => window.relay.invoke(command), (await prepareAccountRemoval(await snapshot(right.page), detachedSource.id)).command);
  }).toPass({ timeout: 5000 });
  await syncGroup();
  assert.ok((await snapshot(right.page)).devices.devices[0].data.accounts.some(account => account.id.startsWith('launch:')));
  await right.page.getByRole('button', { name: '전체 기기', exact: true }).click();
  const detachedRow = right.page.getByRole('row', { name: `${right.name} 업무 프로필 Codex`, exact: true });
  await expect(detachedRow).toContainText('1개 실행 중');
  await expect(detachedRow.locator('.table-cli button')).toHaveCount(0);
  await right.page.getByRole('tab', { name: '계정별 보기', exact: true }).click();
  const detachedGroup = right.page.locator('.device-table tbody').filter({ hasText: '.codex-shared@example.test' });
  await expect(detachedGroup).toContainText('이 기기 미등록');
  await expect(detachedGroup.locator('.table-cli button')).toHaveCount(0);
  terminal.write('\x03');
  await expect.poll(async () => { await right.page.evaluate(() => window.relay.invoke({ type: 'devices.refresh' })); return (await snapshot(right.page)).devices.devices[0].data.work.length; }).toBe(0); terminal = null;
  await settings(right); await right.page.getByRole('button', { name: 'MacBook 연결 해제', exact: true }).click(); await right.page.getByRole('group', { name: 'MacBook 연결 해제', exact: true }).getByRole('button', { name: '연결 해제', exact: true }).click();
  await left.page.getByRole('button', { name: '기기 새로고침', exact: true }).click();
  await expect(left.page.locator('.device-dashboard')).toContainText('접근 권한이 해제');
  await settings(left);
  await left.page.getByRole('button', { name: 'Observer 연결 해제', exact: true }).click(); await left.page.getByRole('group', { name: 'Observer 연결 해제', exact: true }).getByRole('button', { name: '연결 해제', exact: true }).click();
  await expect.poll(async () => (await snapshot(left.page)).devices.peers.length).toBe(1);
  await left.page.getByRole('checkbox', { name: '여러 기기 연결 사용', exact: false }).uncheck();
  await left.page.getByRole('button', { name: '기기 설정 저장', exact: true }).click();
  await expect.poll(async () => (await snapshot(left.page)).devices.enabled).toBe(false);
  assert.equal((await snapshot(left.page)).devices.peers.length, 1);
  await expect(left.page.getByRole('button', { name: 'Linux-workstation 연결 해제', exact: true })).toHaveCount(0);
  await left.page.getByRole('button', { name: '대시보드', exact: true }).click();
  await expect(left.page.getByRole('button', { name: '전체 기기', exact: true })).toHaveCount(0);
  await expect(left.page.locator('.device-strip, .device-dashboard')).toHaveCount(0);
  await left.app.close(); left.app = null; await launch(left);
  assert.equal((await snapshot(left.page)).devices.enabled, false); assert.equal((await snapshot(left.page)).devices.peers.length, 1);
  await expect(left.page.getByRole('button', { name: '전체 기기', exact: true })).toHaveCount(0);
  await settings(left); await left.page.getByRole('checkbox', { name: '여러 기기 연결 사용', exact: false }).check();
  await left.page.getByRole('button', { name: '기기 설정 저장', exact: true }).click();
  await expect.poll(async () => (await snapshot(left.page)).devices.enabled).toBe(true);
  await left.page.getByRole('button', { name: 'Linux-workstation 연결 해제', exact: true }).click(); await left.page.getByRole('group', { name: 'Linux-workstation 연결 해제', exact: true }).getByRole('button', { name: '연결 해제', exact: true }).click();
  await expect.poll(async () => (await snapshot(left.page)).devices.peers.length).toBe(0);
  await left.page.getByRole('checkbox', { name: '여러 기기 연결 사용', exact: false }).uncheck();
  await left.page.getByRole('button', { name: '기기 설정 저장', exact: true }).click();
  await expect.poll(async () => (await snapshot(left.page)).devices.enabled).toBe(false);
  await left.app.close(); left.app = null; await launch(left);
  assert.equal((await snapshot(left.page)).devices.enabled, false); assert.equal((await snapshot(left.page)).devices.peers.length, 0);
  assert.equal(JSON.parse(readFileSync(join(left.root, '.swapdesk/devices.json'), 'utf8')).enabled, false);
  assert.deepEqual(errors, []);
  console.log('PASS: three owned Electron instances, reciprocal pairing collision without consuming codes or changing grants, one-side retry and bidirectional HTTP authentication/restart readback, bounded oversized-relay 503 with producer local online/UI error and receiver offline/unchanged last-good cache, same-grant recovery after closed-app cache restoration/restart, unequal account sets and names, empty observer, dynamic account registration, typed usage failure masking/recovery, transitive mutual pairing/error, metadata transport, grouped identities, quota readback, ordinary external PTY launch, pinned launch account after selection, local CLI-default actions in account/device views with provider-specific save/restart readback and auth/subscription disabling and independent default selection during held identity refresh, terminal setup/success feedback, static remote/unregistered/detached rows, selected-only filter/persistence/reset/offline readback, combined filters, dark/light/minimum-size UI, offline state, restart persistence, external exit, revocation, removal and disable.');
  console.log('Network traffic used test-only loopback. Provider identity/quota were fixtures; no real inference, login, or reset occurred.');
} catch (error) {
  failure = error;
  for (const n of nodes) if (n.page && !n.page.isClosed()) {
    const ownCode = n.page.getByLabel('이 기기 연결 코드', { exact: true });
    for (const code of await ownCode.allTextContents()) pairingSecrets.add(code);
    await n.page.screenshot({ animations: 'disabled', mask: [ownCode, n.page.getByLabel('상대 기기 연결 코드', { exact: true })], path: `artifacts/ui/device-failure-${n.name}.png` });
    let body = await n.page.locator('body').innerText();
    for (const code of pairingSecrets) if (code) body = body.split(code).join('[pairing code]');
    console.error(n.name, body.slice(-3500));
  }
  throw error;
} finally {
  await cleanupOwnedResources([() => terminal?.kill(), ...nodes.map(node => () => node.app?.close())], () => rmSync(root, { recursive: true, force: true }), failure);
}
