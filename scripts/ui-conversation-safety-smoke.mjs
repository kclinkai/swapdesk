import { prepareAccountRemoval } from '../shared/account-removal.ts';
import { installOwnedNetwork, ownedUIEnvironment, observeOwnedCommands, captureOwnedUIFailure, openOwnedDetails, previewOwnedSwitch, switchOwnedSessions, rejectedOwnedSwitch, sendOwnedInput } from './owned-ui-harness.mjs';
import { _electron as electron, expect } from '@playwright/test';
import { installOwnedClipboard, cleanupOwnedResources } from './owned-clipboard.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, renameSync, symlinkSync, unlinkSync, rmSync, realpathSync, existsSync, readdirSync, statSync, createReadStream, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-conversation-safety-ui-'))), output = process.env.SWAPDESK_G_OUTPUT ?? 'artifacts/ui/conversation-safety';
mkdirSync(output, { recursive: true }); mkdirSync(join(root, '.swapdesk'));
const token = 'd'.repeat(64), viewerId = randomUUID(), deviceId = randomUUID(), fixture = resolve('tests/fixtures/fake-cli.mjs');
writeFileSync(join(root, '.swapdesk/devices.json'), JSON.stringify({ version: 1, id: deviceId, name: 'Owned G device', enabled: false, address: '', port: 0, peers: [], viewers: [{ id: viewerId, name: 'Owned observer', hash: createHash('sha256').update(token).digest('hex'), createdAt: Date.now(), group: true }] }), { mode: 0o600 });
const env = ownedUIEnvironment(root);
let app, page, executable, entry, failure; const errors = [], timings = [], restartGuards = [];
const invoke = command => page.evaluate(command => window.relay.invoke(command), command);
const snapshot = () => invoke({ type: 'snapshot' });
const rejected = command => page.evaluate(async command => { try { await window.relay.invoke(command); return ''; } catch (error) { return error.message; } }, command);
const accountNow = async id => (await snapshot()).accounts.find(a => a.id === id);
const sessionNow = async id => (await snapshot()).sessions.find(s => s.id === id);
const overview = () => page.locator('nav').getByRole('button', { name: '대시보드', exact: true }).click();
const accounts = () => page.locator('nav').getByRole('button', { name: /^계정 / }).click();
const freePort = () => new Promise(done => { const server = createServer(); server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => done(port)); }); });
async function http(mark) {
  const { devices } = await snapshot();
  mark?.('httpPort');
  return fetch(`http://127.0.0.1:${devices.port}/v2/status`, { headers: { Authorization: `Bearer ${token}` } });
}

async function measureOwner(timeoutMessage, update) {
  const elapsedMs = {};
  const begin = performance.now();
  const mark = stage => { elapsedMs[stage] = Math.round(performance.now() - begin); };
  const requests = Promise.all([
    snapshot().then(() => mark('snapshot')),
    update?.().then(() => mark('accountUpdate')),
    http(mark).then(response => {
      mark('httpHeaders');
      assert.equal(response.status, 200);
      return response.arrayBuffer();
    }).then(() => mark('httpBody')),
  ]);
  let timer;
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        mark('timeout');
        reject(new Error(`${timeoutMessage} (elapsedMs=${JSON.stringify(elapsedMs)})`));
      }, 1000);
    });
    await Promise.race([requests, deadline]);
    return Math.round(performance.now() - begin);
  } finally { clearTimeout(timer); }
}
async function launch() {
  app = await electron.launch({ executablePath: process.env.SWAPDESK_APP, args: process.env.SWAPDESK_APP ? [] : [resolve('.')], env, timeout: 30000 }); executable = app.process().spawnfile;
  await installOwnedClipboard(app); await observeOwnedCommands(app); await installOwnedNetwork(app, { allowLoopback: true });
  await app.evaluate(({ app }) => { app.setLoginItemSettings = () => {};  });
  writeFileSync(join(output, 'owned-app.json'), JSON.stringify({ root, pid: app.process().pid, executable, fixture }, null, 2));
  page = await app.firstWindow(); page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push(error.message));
  await expect(page.getByRole('heading', { name: '대시보드.' })).toBeVisible();
}
function standalone(a, args) {
  const result = spawnSync(executable, [entry, join(root, '.swapdesk/terminal.json'), a.provider, '--swapdesk-once', '--swapdesk-account', a.id, ...args], { env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 10000 });
  assert.equal(result.error, undefined); assert.notEqual(result.status, 0); return result.stderr;
}
async function heldConversation(after = false) {
  await app.evaluate(async (_, after) => {
    const threads = process.getBuiltinModule('worker_threads'), prototype = threads.Worker.prototype;
    const originalPost = prototype.postMessage, originalEmit = prototype.emit;
    globalThis.gHeld = false; globalThis.gRelease = undefined;
    prototype.postMessage = function(message, ...rest) {
      if (message?.type !== 'job' || message.job?.action !== 'transfer' || message.job.dryRun) return originalPost.call(this, message, ...rest);
      prototype.postMessage = originalPost;
      const worker = this;
      if (after) {
        const id = message.job.id;
        prototype.emit = function(event, value, ...values) {
          if (this !== worker || event !== 'message' || value?.type !== 'done' || value.id !== id) return originalEmit.call(this, event, value, ...values);
          prototype.emit = originalEmit; globalThis.gHeld = true;
          globalThis.gRelease = () => { globalThis.gHeld = false; return originalEmit.call(worker, event, value, ...values); };
          return true;
        };
        return originalPost.call(this, message, ...rest);
      }
      globalThis.gHeld = true;
      globalThis.gRelease = () => { globalThis.gHeld = false; return originalPost.call(worker, message, ...rest); };
    };
  }, after);
}
async function held() { await expect.poll(() => app.evaluate(() => !!globalThis.gHeld), { timeout: 90000 }).toBe(true); }
async function release() { await app.evaluate(() => globalThis.gRelease?.()); }
async function digest(path, size = statSync(path).size) { const hash = createHash('sha256'); for await (const bytes of createReadStream(path, { start: 0, end: size - 1 })) hash.update(bytes); return hash.digest('hex'); }
async function previewCompletedTurn(sessionId, targetId) {
  await expect.poll(async () => (await sessionNow(sessionId)).state, { timeout: 30000 }).toBe('idle');
  await sendOwnedInput(invoke, sessionId, 'synthetic completed transfer turn\r');
  let preview;
  await expect.poll(async () => {
    preview = await invoke({ type: 'session.switch.preview', targetId, sessionIds: [sessionId] });
    return preview.sessions.find(item => item.id === sessionId)?.eligible;
  }, { timeout: 60000 }).toBe(true);
  return preview;
}
async function startWork(a) {
  // Startup refresh holds the same account lock before any session is created.
  const deadline = Date.now() + 30000; let session;
  while (!session) {
    try { session = await invoke({ type: 'session.start', id: a.id, cwd: root, name: 'Owned G conversation' }); }
    catch (error) { if (!error.message.includes('작업 준비 또는 계정 처리가 진행 중입니다. 잠시 기다려 주세요.') || Date.now() > deadline) throw error; await delay(100); }
  }
  await expect.poll(async () => (await invoke({ type: 'session.buffer', id: session.id })).data.includes('TEST TERMINAL')).toBe(true);
  await sendOwnedInput(invoke, session.id, 'synthetic completed turn\r');
  await expect.poll(async () => { const value = await sessionNow(session.id); return value.state === 'idle' && !!value.transcript && value.codexBinding?.status === 'verified'; }, { timeout: 30000 }).toBe(true);
  await invoke({ type: 'session.stop', id: session.id }); return sessionNow(session.id);
}
try {
  await launch(); await invoke({ type: 'settings.update', settings: { claudePath: fixture, codexPath: fixture, sharedSkills: false } });
  const a = await invoke({ type: 'account.add', provider: 'codex', name: 'G Source' }), b = await invoke({ type: 'account.add', provider: 'codex', name: 'G Other' });
  for (const account of [a, b]) { writeFileSync(join(account.directory, '.fixture-auth.json'), '{}'); await invoke({ type: 'account.refresh', id: account.id }); }
  await page.locator('header').getByRole('button', { name: '터미널 연동', exact: true }).click(); await page.getByRole('button', { name: '터미널 연동 켜기', exact: true }).click(); await expect(page.getByRole('button', { name: '현재 터미널 설정 명령 복사', exact: true })).toBeVisible(); await page.getByRole('button', { name: '닫기', exact: true }).click();
  entry = JSON.parse(readFileSync(join(root, '.swapdesk/terminal.json'), 'utf8')).entry;
  for (const provider of ['codex', 'claude']) {
    const account = provider === 'codex' ? a : await invoke({ type: 'account.add', provider, name: 'G Claude' });
    const foreign = join(root, `foreign-${provider}`); mkdirSync(foreign); writeFileSync(join(foreign, 'sentinel'), 'owned-foreign'); renameSync(account.directory, account.directory + '-original'); symlinkSync(foreign, account.directory);
    await accounts(); const card = page.locator('.account-card').filter({ has: page.getByRole('heading', { name: account.name, exact: true }) }); if (await card.getByRole('button', { name: '로그인 연결', exact: true }).count()) await card.getByRole('button', { name: '로그인 연결', exact: true }).click(); else { await card.getByRole('button', { name: `${account.name} 설정`, exact: true }).click(); await page.getByRole('button', { name: '다시 로그인', exact: true }).click(); }
    await expect(page.getByRole('alert')).toContainText(/폴더|변경|등록/); if (await page.getByRole('dialog').count()) await page.getByRole('button', { name: '닫기', exact: true }).click();
    assert.match(standalone(account, ['login']), /폴더|변경|등록/); assert.equal(readFileSync(join(foreign, 'sentinel'), 'utf8'), 'owned-foreign'); assert.equal(existsSync(join(foreign, '.fixture-auth.json')), false); unlinkSync(account.directory); renameSync(account.directory + '-original', account.directory);
  }
  await overview(); await page.getByRole('button', { name: 'G Source Codex 설정', exact: true }).click(); await page.getByLabel('표시 이름', { exact: true }).fill('Retained candidate');
  const data = join(root, '.swapdesk'); renameSync(data, data + '-original'); mkdirSync(data);
  try { await page.getByRole('dialog').getByRole('button', { name: '설정 저장', exact: true }).click(); await expect(page.getByRole('alert')).toContainText(/변경|저장/); await expect(page.getByLabel('표시 이름', { exact: true })).toHaveValue('Retained candidate'); await expect(page.getByRole('dialog').getByRole('alert')).toContainText(/변경|저장/); await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible(); assert.equal((await accountNow(a.id)).name, 'G Source'); await page.screenshot({ animations: 'disabled', path: join(output, 'candidate-error.png') }); }
  finally { rmSync(data, { recursive: true }); renameSync(data + '-original', data); }
  await page.getByRole('dialog').getByRole('button', { name: '설정 저장', exact: true }).click(); await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('button', { name: /^설정 v/, exact: true }).click(); await app.evaluate(({ app }) => { app.setLoginItemSettings = () => { throw new Error('Owned native setup failure'); }; });
  await page.getByRole('switch', { name: 'Mac 로그인 시 실행', exact: true }).check();
  const general = page.locator('form.settings-panel').filter({ has: page.getByRole('heading', { name: '실행과 연결', exact: true }) });
  await expect(general.getByRole('alert').filter({ hasText: 'Owned native setup failure' })).toBeVisible();
  await expect(general.getByRole('button', { name: '저장한 설정 다시 적용', exact: true })).toBeEnabled();
  const savedSettings = await snapshot(), persistedSettings = JSON.parse(readFileSync(join(root, '.swapdesk/state.json'), 'utf8'));
  assert.equal(savedSettings.settings.launchAtLogin, true); assert.deepEqual(savedSettings.settingsApplication.pending, { launchAtLogin: true });
  assert.deepEqual(persistedSettings.settingsApplication, savedSettings.settingsApplication);
  await page.screenshot({ animations: 'disabled', path: join(output, 'saved-setup-error.png') });
  const loginItem = status => app.evaluate(({ app }, status) => {
    app.setLoginItemSettings = () => {}; app.getLoginItemSettings = () => ({ openAtLogin: status === 'enabled', status });
  }, status);
  await loginItem('requires-approval');
  await general.getByRole('button', { name: '저장한 설정 다시 적용', exact: true }).click();
  await expect(general.getByRole('alert').filter({ hasText: '시스템 설정 → 일반 → 로그인 항목에서 SwapDesk를 허용' })).toBeVisible();
  await page.screenshot({ animations: 'disabled', path: join(output, 'login-item-approval.png') });
  await loginItem('enabled');
  await general.getByRole('button', { name: '저장한 설정 다시 적용', exact: true }).click();
  await expect(general.getByRole('button', { name: '저장한 설정 다시 적용', exact: true })).toHaveCount(0);
  assert.equal((await snapshot()).settingsApplication, undefined); assert.equal(JSON.parse(readFileSync(join(root, '.swapdesk/state.json'), 'utf8')).settingsApplication, undefined);
  assert.equal((await snapshot()).settings.launchAtLogin, true);
  // Keeps an observed unsafe device root blocked until restored storage is reread at restart.
  assert.equal((await snapshot()).devices.configStatus, 'invalid');
  assert.match(await rejected({ type: 'devices.configure', enabled: true, name: 'Owned G device', address: '127.0.0.1', port: await freePort() }), /원본.*보존|다시 시작/);
  await app.close(); app = null; await launch();
  assert.equal((await snapshot()).devices.configStatus, 'ready');
  assert.equal((await snapshot()).settings.launchAtLogin, true);
  assert.equal((await accountNow(a.id)).name, 'Retained candidate');
  // Restart refresh owns each account briefly; wait for its readback before changing fixture usage.
  const refreshDeadline = Date.now() + 30000;
  while (true) {
    try { await invoke({ type: 'account.refresh', id: a.id }); break; }
    catch (error) { if (!error.message.includes('이 계정의 작업이 진행 중입니다. 잠시 기다려 주세요.') || Date.now() > refreshDeadline) throw error; await delay(100); }
  }
  await invoke({ type: 'devices.configure', enabled: true, name: 'Owned G device', address: '127.0.0.1', port: await freePort() });
  const limitsFile = join(a.directory, '.fixture-rate-limits.json'), limits = count => Object.fromEntries(Array.from({ length: count }, (_, i) => [i === 0 ? 'codex' : `owned${i}`, { primary: { usedPercent: 12, resetsAt: Math.floor(Date.now() / 1000) + 600, windowDurationMins: 300 }, secondary: null }]));
  writeFileSync(limitsFile, JSON.stringify(limits(33))); await invoke({ type: 'account.refresh', id: a.id }); assert.equal((await accountNow(a.id)).usage.windows.length, 33); assert.equal((await snapshot()).devices.configStatus, 'ready'); assert.equal((await http()).status, 503);
  await overview(); await expect(page.getByRole('row', { name: 'Retained candidate Codex', exact: true })).toBeVisible();
  writeFileSync(limitsFile, JSON.stringify(limits(32))); await invoke({ type: 'account.refresh', id: a.id }); assert.equal((await accountNow(a.id)).usage.windows.length, 32); assert.equal((await http()).status, 200); assert.equal((await snapshot()).devices.id, deviceId); assert.equal(JSON.parse(readFileSync(join(data, 'devices.json'), 'utf8')).viewers[0].id, viewerId);
  writeFileSync(limitsFile, JSON.stringify({ codex: { primary: { usedPercent: 100, resetsAt: 8640000000000, windowDurationMins: 300 }, secondary: { usedPercent: 0, resetsAt: Math.floor(Date.now() / 1000) - 1, windowDurationMins: 10080 } } })); await invoke({ type: 'account.refresh', id: a.id });
  { const schedule = (await accountNow(a.id)).schedule; const { enabled, model, state, nextRunAt, lastRunAt, lastWindow } = schedule; await invoke({ type: 'schedule.update', id: a.id, expected: { enabled, model, state, nextRunAt, lastRunAt, lastWindow }, enabled: true }); }
  await overview(); await page.getByRole('button', { name: 'Retained candidate Codex 설정', exact: true }).click(); await page.getByRole('button', { name: '지금 한 번 개시', exact: true }).click(); await expect(page.getByRole('alert')).toContainText(/리셋|표현/); assert.equal((await accountNow(a.id)).schedule.state, 'waiting'); assert.equal((await accountNow(a.id)).schedule.enabled, true); assert.equal((await accountNow(a.id)).schedule.nextRunAt, null); assert.equal(existsSync(join(a.directory, '.fixture-kickoff-starts.jsonl')), false); await page.getByRole('button', { name: '닫기', exact: true }).click(); rmSync(limitsFile); await invoke({ type: 'account.refresh', id: a.id }); assert.notEqual((await accountNow(a.id)).schedule.state, 'waiting');
  await app.close(); app = null; await launch(); assert.equal((await snapshot()).settings.launchAtLogin, true); assert.equal((await accountNow(a.id)).name, 'Retained candidate');
  const session = await startWork(a), unrelated = await invoke({ type: 'account.add', provider: 'claude', name: 'Unrelated observer' });
  const padding = JSON.stringify({ type: 'event_msg', payload: { type: 'synthetic', padding: 'x'.repeat(64 * 1024 - 128) } }) + '\n';
  const goalDb = new DatabaseSync(join(a.directory, 'goals_1.sqlite')); goalDb.exec(readFileSync(resolve('tests/fixtures/codex-goals.sql'), 'utf8'));
  goalDb.prepare('INSERT INTO thread_goals VALUES (?,?,?,?,?,?,?,?,?)').run(session.nativeId, randomUUID(), 'Synthetic packaged goal', 'paused', 123456, 23456, 345, 1000, 2000); goalDb.prepare('INSERT INTO thread_goal_continuation_deferrals VALUES (?)').run(session.nativeId); goalDb.close();
  const privateGoalPath = join(a.directory, 'goals_1.sqlite'), privateGoalBytes = readFileSync(privateGoalPath);
  const sharedCodexRoot = JSON.parse(readFileSync(join(data, 'shared-workspace.json'), 'utf8')).roots.codex.path;
  copyFileSync(privateGoalPath, join(sharedCodexRoot, 'goals_1.sqlite'));
  for (const megabytes of [128, 256]) {
    const source = (await sessionNow(session.id)).transcript, destination = megabytes === 128 ? b : a;
    const desired = megabytes * 16; for (let i = Math.floor(statSync(source).size / (64 * 1024)); i < desired; i++) appendFileSync(source, padding);
    await invoke({ type: 'session.restart', id: session.id });
    const preview = await previewCompletedTurn(session.id, destination.id);
    await heldConversation(); const resume = invoke({ type: 'session.switch.execute', previewId: preview.id, revision: preview.revision });
    void resume.catch(() => {}); await Promise.race([held(), resume.then(result => { throw new Error(`Transfer settled before its worker request: ${JSON.stringify(result)}`); })]);
    const ownerResponseMs = await measureOwner('Electron owner blocked while the conversation worker was held',
      () => invoke({ type: 'account.update', id: unrelated.id, name: `Other ${megabytes}` }));
    timings.push({ historyMiB: megabytes, ownerResponseMs });
    await overview(); await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(980, 740));
    for (const mode of ['dark', 'light']) { await invoke({ type: 'appearance.update', appearance: { mode, density: 'comfortable', reduceMotion: false } }); await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); await page.locator('nav').getByRole('button', { name: '대시보드', exact: true }).focus(); await page.keyboard.press('Tab'); assert.ok(await page.evaluate(() => !!document.activeElement)); await page.screenshot({ animations: 'disabled', path: join(output, `held-${megabytes}-${mode}.png`) }); }
    await delay(2100); await release(); assert.equal((await resume).status, 'complete'); await expect.poll(async () => (await sessionNow(session.id)).state).toBe('idle'); await invoke({ type: 'session.stop', id: session.id }); const current = await sessionNow(session.id); assert.equal(current.nativeId, session.nativeId); assert.equal(realpathSync(current.transcript), realpathSync(source)); assert.equal(await digest(current.transcript, statSync(source).size), await digest(source)); assert.deepEqual(readFileSync(privateGoalPath), privateGoalBytes); const goal = new DatabaseSync(join(sharedCodexRoot, 'goals_1.sqlite'), { readOnly: true }); try { const saved = goal.prepare('SELECT status,tokens_used,time_used_seconds FROM thread_goals WHERE thread_id=?').get(session.nativeId); assert.equal(saved.status, 'paused'); assert.equal(saved.tokens_used, 23456); assert.equal(saved.time_used_seconds, 345); assert.equal(goal.prepare('SELECT count(*) n FROM thread_goal_continuation_deferrals WHERE thread_id=?').get(session.nativeId).n, 1); } finally { goal.close(); }
  }
  await page.locator('nav').getByRole('button', { name: /작업 세션/ }).click(); await page.locator('.session-list button').filter({ has: page.getByText(session.name, { exact: true }) }).click(); await expect(page.locator('.terminal-panel:visible > div:not([hidden]) .xterm-helper-textarea')).toBeAttached();
  await invoke((await prepareAccountRemoval(await snapshot(), a.id)).command); await expect(page.getByRole('button', { name: '새 작업 시작', exact: true })).toBeVisible(); await expect(page.getByText('작업을 시작하면 터미널이 여기에 표시됩니다.', { exact: true })).toBeVisible(); assert.match(await rejected({ type: 'session.buffer', id: session.id }), /작업을 찾을 수 없/); await overview(); await expect(page.getByRole('row', { name: 'Retained candidate Codex', exact: true })).toHaveCount(0); assert.ok(existsSync(a.directory));
  const claude = (await snapshot()).accounts.find(account => account.provider === 'claude'), claudeTarget = await invoke({ type: 'account.add', provider: 'claude', name: 'G Claude target' });
  for (const account of [claude, claudeTarget]) { writeFileSync(join(account.directory, '.fixture-auth.json'), '{}'); await invoke({ type: 'account.refresh', id: account.id }); }
  const claudeWork = await invoke({ type: 'session.start', id: claude.id, cwd: root, name: 'Large Claude UI' });
  await expect.poll(async () => (await invoke({ type: 'session.buffer', id: claudeWork.id })).data.includes('TEST TERMINAL')).toBe(true); await sendOwnedInput(invoke, claudeWork.id, 'synthetic Claude turn\r');
  await expect.poll(async () => { const work = await sessionNow(claudeWork.id); return work.state === 'idle' && !!work.transcript; }, { timeout: 30000 }).toBe(true);
  const claudeSaved = await sessionNow(claudeWork.id), claudePadding = JSON.stringify({ type: 'system', sessionId: claudeSaved.nativeId, padding: 'x'.repeat(64 * 1024 - 128) }) + '\n';
  for (let length = statSync(claudeSaved.transcript).size; length <= 257 * 1024 * 1024; length += Buffer.byteLength(claudePadding)) appendFileSync(claudeSaved.transcript, claudePadding);
  const claudeSize = statSync(claudeSaved.transcript).size; await heldConversation();
  const switching = (async () => { const deadline = Date.now() + 60000; while (true) { try { return await switchOwnedSessions(invoke, claudeTarget.id); } catch (error) { if (!/작업 완료를 확인하지 못했습니다|응답 또는 도구 실행이 끝난 후 전환하세요/.test(error.message) || Date.now() > deadline) throw error; await delay(100); } } })();
  void switching.catch(() => {}); await Promise.race([held(), switching.then(() => { throw new Error('transfer completed without the worker gate'); })]);
  timings.push({ provider: 'claude', historyMiB: 257, ownerResponseMs: await measureOwner('Claude transfer blocked Electron owner') });
  await delay(2100); await release(); await switching; const moved = await sessionNow(claudeWork.id); assert.equal(moved.nativeId, claudeSaved.nativeId); assert.equal(moved.accountId, claudeTarget.id); assert.equal(realpathSync(moved.transcript), realpathSync(claudeSaved.transcript)); await invoke({ type: 'session.stop', id: claudeWork.id }); assert.equal(await digest(moved.transcript, claudeSize), await digest(claudeSaved.transcript, claudeSize));
  await invoke({ type: 'session.restart', id: claudeWork.id }); await expect.poll(async () => (await sessionNow(claudeWork.id)).state, { timeout: 30000 }).toBe('idle'); await invoke({ type: 'session.stop', id: claudeWork.id }); assert.equal((await sessionNow(claudeWork.id)).nativeId, claudeSaved.nativeId); assert.equal(await digest(moved.transcript, claudeSize), await digest(claudeSaved.transcript, claudeSize));
  // A shared-file transfer still owns a durable switch operation before its worker result is applied.
  for (const forced of [false, true]) {
    const target = await invoke({ type: 'account.add', provider: 'codex', name: forced ? 'Crash target' : 'Quit target' }); writeFileSync(join(target.directory, '.fixture-auth.json'), '{}'); await invoke({ type: 'account.refresh', id: target.id });
    const work = await startWork(target), longer = work.transcript; appendFileSync(longer, padding);
    const receiver = await invoke({ type: 'account.add', provider: 'codex', name: forced ? 'Crash receiver' : 'Quit receiver' }); writeFileSync(join(receiver.directory, '.fixture-auth.json'), '{}'); await invoke({ type: 'account.refresh', id: receiver.id });
    await invoke({ type: 'session.restart', id: work.id });
    const preview = await previewCompletedTurn(work.id, receiver.id);
    await heldConversation(true); const pending = rejected({ type: 'session.switch.execute', previewId: preview.id, revision: preview.revision }).catch(() => 'owned app closed');
    await Promise.race([held(), pending.then(result => { throw new Error(`Transfer settled before worker completion: ${result}`); })]);
    const operation = (await snapshot()).switchOperations.find(item => item.entries.some(entry => entry.sessionId === work.id));
    assert.equal(operation.status, 'running'); assert.equal(operation.entries[0].phase, 'source-stopped');
    const sourceStartsPath = join(target.directory, '.fixture-session-starts.jsonl'), sourceStartsBefore = readFileSync(sourceStartsPath);
    const startsPath = join(receiver.directory, '.fixture-session-starts.jsonl');
    const startsBytes = () => existsSync(startsPath) ? readFileSync(startsPath) : null;
    const startsBefore = startsBytes();
    const size = statSync(longer).size, bytes = await digest(longer, size), closed = app.waitForEvent('close');
    if (forced) app.process().kill('SIGKILL');
    else { await app.evaluate(({ app }) => app.quit()); await delay(100); assert.equal(app.process().exitCode, null); await release(); }
    await closed; await pending.catch(() => {}); app = null;
    if (forced) {
      unlinkSync(join(target.directory, '.fixture-auth.json'));
      writeFileSync(join(receiver.directory, '.fixture-identity-wait'), 'hold');
    }
    await launch();
    const recovered = (await snapshot()).switchOperations.find(item => item.id === operation.id);
    assert.equal(recovered.status, 'recovery-required'); assert.equal(recovered.entries[0].phase, 'recovery-required');
    assert.deepEqual(readFileSync(sourceStartsPath), sourceStartsBefore); assert.deepEqual(startsBytes(), startsBefore);
    let restartError, busyRefusals = 0;
    await expect.poll(async () => {
      const error = await rejected({ type: 'session.restart', id: work.id });
      assert.deepEqual(startsBytes(), startsBefore);
      const message = error.split('\n', 1)[0].replace(/^Error invoking remote method 'relay:command': Error: /, '');
      if (message === '작업 준비 또는 계정 처리가 진행 중입니다. 잠시 기다려 주세요.') { busyRefusals++; return false; }
      restartError = error; return true;
    }, { timeout: 5000 }).toBe(true);
    assert.match(restartError, /계정 전환이 끝나지 않았습니다\. 작업 전환 기록에서 이어갈 계정을 고르세요\./);
    assert.equal(await digest(work.transcript), bytes);
    const canonical = (await sessionNow(work.id)).transcript; assert.equal(realpathSync(canonical), realpathSync(work.transcript));
    assert.deepEqual(readFileSync(sourceStartsPath), sourceStartsBefore);
    assert.deepEqual(startsBytes(), startsBefore);
    restartGuards.push({ forced, busyRefusals, unresolvedSwitchRefusal: true, fixtureSessionStartsUnchanged: true });
    if (forced) {
      assert.equal(recovered.entries[0].target, undefined);
      await expect.poll(() => existsSync(join(receiver.directory, '.fixture-identity-entered')), { timeout: 15000 }).toBe(true);
      await expect.poll(async () => (await accountNow(target.id)).auth, { timeout: 15000 }).toBe('signed-out');
      assert.ok((await snapshot()).refreshingAccountIds.includes(receiver.id));
      await page.locator('nav').getByRole('button', { name: /작업 세션/ }).click();
      const history = page.getByRole('region', { name: '작업 전환 기록' });
      await expect(history.getByRole('button', { name: /^기존 계정으로 복구 · Crash target.* · Owned G conversation · / })).toBeDisabled();
      await expect(history.getByText(/기존 계정으로 복구하려면 계정 화면에서 Crash target.*구독 로그인을 확인하세요/)).toBeVisible();
      const retry = history.getByRole('button', { name: /^새 계정으로 전환 재시도 · Crash receiver.* · Owned G conversation · / });
      await expect(retry).toBeEnabled();
      const commands = () => app.evaluate(() => globalThis.__swapdeskOwnedCommands.filter(row => row.type === 'session.switch.recover'));
      try {
        await retry.press('Enter');
        await expect(history.getByRole('status').filter({ hasText: '작업 복구를 준비하고 있습니다.' })).toBeVisible();
        await expect(retry).toBeDisabled();
        await expect.poll(async () => (await commands()).map(row => row.settled)).toEqual([false]);
        assert.deepEqual(startsBytes(), startsBefore);
      } finally { writeFileSync(join(receiver.directory, '.fixture-identity-release'), 'continue'); }
      await expect.poll(async () => (await commands())[0]?.settled, { timeout: 30000 }).toBe(true);
      assert.deepEqual((await commands()).map(row => row.status), ['fulfilled']);
      // The work opens as after the first switch, instead of a line above the records.
      await expect(page.locator('.toast')).toContainText('전환 완료 · Crash receiver');
      await expect(page.locator(`.session-item[data-session-id="${work.id}"]`)).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator('.terminal-panel > div:not([hidden]) .xterm-helper-textarea')).toBeFocused();
      await page.screenshot({ animations: 'disabled', path: join(output, 'resumed-switch.png') });
      await expect.poll(async () => (await snapshot()).switchOperations.find(item => item.id === operation.id)?.status,
        { timeout: 30000 }).toBe('complete');
      await expect.poll(async () => (await sessionNow(work.id)).state, { timeout: 30000 }).toBe('idle');
      const resumed = await sessionNow(work.id);
      assert.equal(resumed.accountId, receiver.id);
      assert.equal(resumed.nativeId, work.nativeId);
      assert.equal(realpathSync(resumed.transcript), realpathSync(work.transcript));
      assert.deepEqual(readFileSync(sourceStartsPath), sourceStartsBefore);
      assert.equal(await digest(resumed.transcript, size), bytes);
      const started = JSON.parse(startsBytes().subarray(startsBefore?.length ?? 0).toString().trim());
      assert.ok(started.args.includes(work.nativeId));
      restartGuards.at(-1).manualRecovery = { destinationStarts: 1, originalStarts: 0, sameNativeId: true, historyPrefixPreserved: true, waitedForStartupRead: true, recoveryRequests: 1 };
      await invoke({ type: 'session.stop', id: work.id });
    }
  }
  assert.deepEqual(errors, []); writeFileSync(join(output, 'responsiveness.json'), JSON.stringify({ runtime: await app.evaluate(() => process.versions), timings, restartGuards, fixtureOnly: true, realProviderTurns: 0 }, null, 2));
  console.log('PASS: root refusal in GUI and standalone, failed edit input retained, saved native-setup failure and restart, optional export 503/recovery with ID/grants preserved, overflow waiting/no-send, removed UUID buffer refusal.');
  console.log('PASS: actual Electron worker Codex 128/256 MiB and Claude >257 MiB held shared-file transfer and repeated resume; snapshot, unrelated mutation and authenticated HTTP respond before release; minimum dark/light/keyboard screens; explicit A→B→A same-ID history, paused Goal/tokens/time/deferral; graceful drain and forced shutdown before worker result application preserve shared history and leave unresolved switches blocked; native publication crash durability is covered by the native fixture tests.');
} catch (error) { failure = error; await captureOwnedUIFailure({ app, page, root, output, error, rendererErrors: errors }); if (page && !page.isClosed()) await page.screenshot({ animations: 'disabled', path: join(output, 'failure.png') }); throw error; }
finally {
  await cleanupOwnedResources([async () => { if (app) { try { await release(); } catch {} await app.close(); } }], () => rmSync(root, { recursive: true, force: true }), failure);
}
