import { ownedUIEnvironment, observeOwnedCommands, captureOwnedUIFailure, openOwnedDetails, previewOwnedSwitch, switchOwnedSessions, rejectedOwnedSwitch } from './owned-ui-harness.mjs';
// Public IPC + owned Electron worker/native helper; fixture CLI, no provider traffic.
import { _electron as electron, expect } from '@playwright/test';
import { installOwnedClipboard, cleanupOwnedResources } from './owned-clipboard.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, realpathSync, existsSync, renameSync, symlinkSync, readdirSync, lstatSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, relative } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-provider-h-ui-')));
const output = resolve(process.env.SWAPDESK_PROVIDER_H_OUTPUT ?? 'artifacts/ui/provider-bindings');
const data = join(root, '.swapdesk'), fixture = join(root, 'fake-cli.mjs');
const env = ownedUIEnvironment(root);
let app, page, failure, completed = false, receipt;
const errors = [], claudeCases = [], owned = { root, fixture };
const invoke = command => page.evaluate(command => window.relay.invoke(command), command);
const snapshot = () => invoke({ type: 'snapshot' });
const sessionNow = async id => (await snapshot()).sessions.find(s => s.id === id);
const rejected = command => page.evaluate(async command => { try { await window.relay.invoke(command); return ''; } catch (error) { return error.message; } }, command);
const rows = file => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
function tree(directory) {
  if (!existsSync(directory)) return [];
  const result = [];
  function visit(path) {
    for (const name of readdirSync(path).sort()) {
      const file = join(path, name), stat = lstatSync(file);
      assert.ok(!stat.isSymbolicLink(), 'Owned history must not contain a symlink');
      result.push({ path: relative(directory, file), kind: stat.isDirectory() ? 'directory' : 'file', ...(stat.isFile() ? { sha256: sha256(readFileSync(file)) } : {}) });
      if (stat.isDirectory()) visit(file);
    }
  }
  visit(directory); return result;
}
const history = a => Object.fromEntries(['projects', 'sessions', 'archived_sessions', '.swapdesk-publications', '.swapdesk-conversation-jobs'].map(path => [path, tree(join(a.directory, path))]));
async function authenticate(provider, name) {
  const a = await invoke({ type: 'account.add', provider, name });
  writeFileSync(join(a.directory, '.fixture-auth.json'), '{}');
  await invoke({ type: 'account.refresh', id: a.id });
  await expect.poll(async () => (await snapshot()).accounts.find(value => value.id === a.id).auth).toBe('connected');
  return a;
}
async function show(s) {
  await page.locator('nav').getByRole('button', { name: /^작업 세션(?: |$)/ }).click();
  await page.locator('.session-list').getByRole('button').filter({ has: page.getByText(s.name, { exact: true }) }).click();
  await expect(page.locator('.terminal-panel:visible > div:not([hidden]) .xterm-helper-textarea')).toBeAttached();
  await expect(page.locator('.terminal-panel:visible > div:not([hidden])').getByText('터미널을 다시 연결하고 있습니다.')).toHaveCount(0);
}
async function localStatus(a, s) {
  const file = join(a.directory, '.fixture-session-sizes.jsonl'), count = rows(file).length;
  await page.locator('.terminal-panel:visible > div:not([hidden]) .xterm-helper-textarea').focus(); await page.keyboard.type('/status'); await page.keyboard.press('Enter');
  await expect.poll(() => rows(file).length).toBe(count + 1);
  assert.equal(rows(file).at(-1).nativeId, s.nativeId);
}
async function start(a, name) {
  const s = await invoke({ type: 'session.start', id: a.id, cwd: root, name }); await show(s);
  await expect.poll(async () => (await invoke({ type: 'session.buffer', id: s.id })).data.includes('TEST TERMINAL')).toBe(true);
  await page.locator('.terminal-panel:visible > div:not([hidden]) .xterm-helper-textarea').focus(); await page.keyboard.type('Owned completed synthetic turn'); await page.keyboard.press('Enter');
  await expect.poll(async () => (await invoke({ type: 'session.buffer', id: s.id })).data.includes('OK · test reply')).toBe(true);
  await expect.poll(async () => { const value = await sessionNow(s.id); return value.state === 'idle' && !!value.transcript && (value.provider === 'claude' || value.codexBinding?.status === 'verified'); }, { timeout: 30000 }).toBe(true);
  return sessionNow(s.id);
}
async function switchReady(a) {
  const deadline = Date.now() + 15000;
  while (true) {
    const error = await rejectedOwnedSwitch(invoke, a.id);
    if (!error) return;
    if (!/작업 완료를 확인하지 못했습니다|작업이 진행 중|재접속 또는 계정 전환 중/.test(error) || Date.now() > deadline) throw new Error(error);
    await delay(100);
  }
}
async function sameDOM() { assert.equal(await page.evaluate(() => globalThis.providerHTerminal === Array.from(document.querySelectorAll('.xterm')).find(node => node.getClientRects().length > 0)), true); }
function goalReadback(a, id) {
  const db = new DatabaseSync(join(dirname(realpathSync(join(a.directory, 'sessions'))), 'goals_1.sqlite'), { readOnly: true });
  try { return { goal: { ...db.prepare('SELECT * FROM thread_goals WHERE thread_id=?').get(id) }, deferred: !!db.prepare('SELECT thread_id FROM thread_goal_continuation_deferrals WHERE thread_id=?').get(id) }; }
  finally { db.close(); }
}
try {
  mkdirSync(output, { recursive: true }); mkdirSync(data, { recursive: true }); symlinkSync(process.execPath, join(root, 'node'));
  writeFileSync(fixture, readFileSync(resolve('tests/fixtures/fake-cli.mjs')), { mode: 0o700 });
  writeFileSync(join(data, 'state.json'), JSON.stringify({ version: 1, accounts: [], sessions: [], active: {}, activities: [], settings: { automaticUpdateChecks: false, autoDownloadUpdates: false, unifiedStatusline: true, accountBanner: true, sharedSkills: false, claudePath: fixture, codexPath: fixture, launchAtLogin: false, claudeUsageEnabled: false, closeToTray: true } }), { mode: 0o600 });
  app = await electron.launch({ executablePath: process.env.SWAPDESK_APP, args: process.env.SWAPDESK_APP ? [] : [resolve('.')], env, timeout: 30000 });
  Object.assign(owned, { pid: app.process().pid, executable: app.process().spawnfile }); writeFileSync(join(output, 'owned-app.json'), JSON.stringify(owned, null, 2));
  await installOwnedClipboard(app); await observeOwnedCommands(app);
  await app.evaluate(({ app }) => {
    app.setLoginItemSettings = () => {};
    const cp = process.getBuiltinModule('child_process'), originalSpawn = cp.spawn; globalThis.providerHNative = [];
    cp.spawn = function(binary, argv, options) {
      const child = originalSpawn.call(this, binary, argv, options);
      if (String(binary).endsWith('/file-publication')) {
        const record = { binary, argv: [...argv], cwd: options?.cwd ?? process.cwd(), exit: null }; globalThis.providerHNative.push(record);
        child.once('close', status => { record.exit = status; });
      }
      return child;
    };
    process.getBuiltinModule('module').syncBuiltinESMExports();
  });
  page = await app.firstWindow(); page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push(error.message));
  await expect(page.getByRole('heading', { name: '대시보드.' })).toBeVisible();
  const initial = await snapshot(); assert.equal(realpathSync(initial.home), root); assert.equal(realpathSync(initial.dataDirectory), data); assert.equal(initial.settings.claudePath, fixture); assert.equal(initial.settings.codexPath, fixture);
  const claudeSource = await authenticate('claude', 'Claude source'), claudeTarget = await authenticate('claude', 'Claude target');
  await invoke({ type: 'terminal.select', id: claudeSource.id });
  const cs = await start(claudeSource, 'Claude retained original'), originalHistory = readFileSync(cs.transcript), starts = join(claudeSource.directory, '.fixture-session-starts.jsonl');
  const originalStart = rows(starts).at(-1); assert.ok(Number.isInteger(originalStart.pid));
  await page.evaluate(() => { globalThis.providerHTerminal = Array.from(document.querySelectorAll('.xterm')).find(node => node.getClientRects().length > 0); }); await localStatus(claudeSource, cs);
  for (const kind of ['cross-id source', 'malformed source', 'malformed target duplicate']) {
    let duplicate;
    if (kind === 'cross-id source') { const changed = Buffer.from(originalHistory.toString('utf8').replace(cs.nativeId, randomUUID())); assert.equal(changed.length, originalHistory.length); writeFileSync(cs.transcript, changed); }
    else if (kind === 'malformed source') { const changed = Buffer.from(originalHistory); changed[0] = 33; writeFileSync(cs.transcript, changed); }
    else { const folder = join(claudeTarget.directory, 'projects', 'owned-damaged-duplicate'); mkdirSync(folder, { recursive: true }); duplicate = join(folder, `${cs.nativeId}.jsonl`); writeFileSync(duplicate, '{broken}\n'); }
    const sourceBytes = readFileSync(cs.transcript), targetBefore = history(claudeTarget), sourceBefore = history(claudeSource), sourceSpawns = rows(starts).length, targetStarts = join(claudeTarget.directory, '.fixture-session-starts.jsonl'), targetSpawns = rows(targetStarts).length;
    const nativeCount = await app.evaluate(() => globalThis.providerHNative.filter(record => ['publish', 'record'].includes(record.argv[0])).length);
    const assertHistoryUnchanged = () => {
      assert.deepEqual(readFileSync(cs.transcript), sourceBytes);
      assert.deepEqual(history(claudeSource), sourceBefore);
      assert.deepEqual(history(claudeTarget), targetBefore);
    };
    const preview = await invoke({ type: 'session.switch.preview', targetId: claudeTarget.id, sessionIds: [cs.id] });
    assert.equal(preview.sessions.length, 1); assert.equal(preview.sessions[0].id, cs.id);
    assert.equal(preview.sessions[0].eligible, false); assert.ok(preview.sessions[0].reason?.trim());
    assertHistoryUnchanged();
    const error = await rejected({ type: 'session.switch.execute', previewId: preview.id, revision: preview.revision });
    assert.ok(error.trim(), `Switch with ${kind} must report a refusal`);
    const after = await sessionNow(cs.id); assert.equal(after.accountId, claudeSource.id); assert.equal(after.nativeId, cs.nativeId); assert.equal(after.transcript, cs.transcript); assert.equal(after.state, 'idle'); assert.equal((await snapshot()).active.claude, claudeSource.id);
    assertHistoryUnchanged(); assert.equal(rows(starts).length, sourceSpawns); assert.equal(rows(targetStarts).length, targetSpawns);
    assert.equal(await app.evaluate(() => globalThis.providerHNative.filter(record => ['publish', 'record'].includes(record.argv[0])).length), nativeCount); await sameDOM(); await localStatus(claudeSource, cs);
    claudeCases.push({ kind, error, originalPid: originalStart.pid, sameTerminalDOM: true, noNewSpawnOrPublication: true, activeAndHistoryPreserved: true, originalPTYAcceptedStatus: true });
    writeFileSync(cs.transcript, originalHistory); if (duplicate) rmSync(duplicate);
  }
  await switchReady(claudeTarget); await expect.poll(async () => (await sessionNow(cs.id)).state).toBe('idle'); await sameDOM(); await localStatus(claudeTarget, cs);
  const cm = await sessionNow(cs.id); assert.equal(cm.accountId, claudeTarget.id); assert.equal(cm.nativeId, cs.nativeId); assert.deepEqual(readFileSync(cm.transcript), originalHistory); assert.deepEqual(readFileSync(cs.transcript), originalHistory);
  await page.screenshot({ animations: 'disabled', path: join(output, 'claude-restored-transfer.png') }); await invoke({ type: 'session.stop', id: cs.id });

  const codexSource = await authenticate('codex', 'Codex source'), donor = await authenticate('codex', 'Codex donor');
  const parentId = randomUUID(), physicalId = randomUUID(), logicalId = randomUUID(), archiveRelative = `archived_sessions/rollout-${physicalId}.jsonl`, parentRelative = `sessions/rollout-${parentId}.jsonl`;
  assert.notEqual(physicalId, logicalId);
  const archive = join(donor.directory, archiveRelative), parent = join(donor.directory, parentRelative);
  mkdirSync(join(donor.directory, 'archived_sessions'), { recursive: true }); mkdirSync(join(donor.directory, 'sessions'), { recursive: true });
  const archiveBytes = Buffer.from(JSON.stringify({ type: 'session_meta', payload: { id: logicalId, history_mode: 'paginated' } }) + '\n'); writeFileSync(archive, archiveBytes);
  const parentBytes = Buffer.from(JSON.stringify({ type: 'session_meta', payload: { id: parentId, history_mode: 'paginated', history_base: { thread_id: physicalId, end_ordinal_exclusive: 1, end_byte_offset: archiveBytes.length } } }) + '\n'); writeFileSync(parent, parentBytes);
  const initialArchiveInode = statSync(archive).ino, initialParentInode = statSync(parent).ino;
  const goalDb = new DatabaseSync(join(donor.directory, 'goals_1.sqlite')); try { goalDb.exec(readFileSync(resolve('tests/fixtures/codex-goals.sql'), 'utf8')); goalDb.prepare('INSERT INTO thread_goals VALUES (?,?,?,?,?,?,?,?,?)').run(logicalId, randomUUID(), 'Owned archived ancestry goal', 'paused', 123456, 23456, 345, 1000, 2000); goalDb.prepare('INSERT INTO thread_goal_continuation_deferrals VALUES (?)').run(logicalId); } finally { goalDb.close(); }
  const goal = goalReadback(donor, logicalId), privateGoalBytes = readFileSync(join(donor.directory, 'goals_1.sqlite'));
  const donorSession = await start(donor, 'Codex seed archived history');
  await invoke({ type: 'session.stop', id: donorSession.id });
  const afterDonor = JSON.parse(readFileSync(join(data, 'shared-workspace.json'), 'utf8'));
  assert.equal(afterDonor.accounts[donor.id].links.sessions.phase, 'linked');
  assert.notEqual(afterDonor.accounts[codexSource.id]?.links?.sessions?.phase, 'linked');
  const ds = await start(codexSource, 'Codex archive ancestry'); await invoke({ type: 'session.stop', id: ds.id });
  const workspace = JSON.parse(readFileSync(join(data, 'shared-workspace.json'), 'utf8'));
  assert.equal(realpathSync(join(donor.directory, 'sessions')), realpathSync(join(codexSource.directory, 'sessions')));
  for (const account of [codexSource, donor]) { assert.equal(workspace.accounts[account.id].links.sessions.phase, 'linked'); assert.equal(workspace.accounts[account.id].links.archived_sessions.phase, 'linked'); }
  assert.equal(workspace.roots.codex.path, dirname(realpathSync(join(codexSource.directory, 'sessions'))));
  assert.equal(statSync(archive).ino, initialArchiveInode); assert.equal(statSync(parent).ino, initialParentInode);
  assert.deepEqual(readFileSync(archive), archiveBytes); assert.deepEqual(readFileSync(parent), parentBytes);
  assert.deepEqual(goalReadback(codexSource, logicalId), goal); assert.deepEqual(goalReadback(donor, logicalId), goal);
  assert.deepEqual(readFileSync(join(donor.directory, 'goals_1.sqlite')), privateGoalBytes);
  const leafLines = readFileSync(ds.transcript, 'utf8').split('\n'), leafHeader = JSON.parse(leafLines[0]);
  Object.assign(leafHeader.payload, { history_mode: 'paginated', history_base: { thread_id: parentId, end_ordinal_exclusive: 1, end_byte_offset: parentBytes.length } }); leafLines[0] = JSON.stringify(leafHeader);
  const extended = Buffer.from(leafLines.join('\n') + '{"type":"event_msg","payload":{"type":"synthetic"}}\n');
  writeFileSync(ds.transcript, extended);
  const startsBeforeMissing = rows(join(codexSource.directory, '.fixture-session-starts.jsonl')).length;
  renameSync(archive, archive + '.owned-retained');
  assert.match(await rejected({ type: 'session.restart', id: ds.id }), /원본 기록/);
  assert.equal(rows(join(codexSource.directory, '.fixture-session-starts.jsonl')).length, startsBeforeMissing);
  assert.deepEqual(readFileSync(ds.transcript), extended); assert.deepEqual(readFileSync(archive + '.owned-retained'), archiveBytes);
  writeFileSync(archive, archiveBytes);
  const sharedInodes = { archive: statSync(archive).ino, parent: statSync(parent).ino, leaf: statSync(ds.transcript).ino };
  await invoke({ type: 'session.restart', id: ds.id }); await expect.poll(async () => { const s = await sessionNow(ds.id); return s.state === 'idle' && s.codexBinding?.status === 'verified'; }).toBe(true);
  const resumed = await sessionNow(ds.id); assert.equal(resumed.nativeId, ds.nativeId); assert.equal(resumed.codexBinding.originator, ds.codexBinding.originator); assert.deepEqual(readFileSync(resumed.transcript), extended);
  await page.evaluate(() => { globalThis.providerHTerminal = Array.from(document.querySelectorAll('.xterm')).find(node => node.getClientRects().length > 0); }); await localStatus(codexSource, ds);
  const nativeBeforeSwitch = await app.evaluate(() => globalThis.providerHNative.filter(record => ['publish', 'workspace-move'].includes(record.argv[0])).length);
  for (const target of [donor, codexSource]) {
    await switchReady(target); await expect.poll(async () => (await sessionNow(ds.id)).state).toBe('idle'); await sameDOM(); await localStatus(target, ds);
    const moved = await sessionNow(ds.id); assert.equal(moved.accountId, target.id); assert.equal(moved.nativeId, ds.nativeId); assert.equal(moved.codexBinding.originator, ds.codexBinding.originator);
    assert.equal(moved.transcript, resumed.transcript); assert.deepEqual(readFileSync(moved.transcript), extended);
    assert.deepEqual({ archive: statSync(archive).ino, parent: statSync(parent).ino, leaf: statSync(moved.transcript).ino }, sharedInodes);
    assert.deepEqual(readFileSync(archive), archiveBytes); assert.deepEqual(readFileSync(parent), parentBytes); assert.deepEqual(readFileSync(archive + '.owned-retained'), archiveBytes);
    assert.deepEqual(goalReadback(target, logicalId), goal); assert.deepEqual(goalReadback(target, ds.nativeId), { goal: {}, deferred: false });
  }
  assert.equal(await app.evaluate(() => globalThis.providerHNative.filter(record => ['publish', 'workspace-move'].includes(record.argv[0])).length), nativeBeforeSwitch);
  await page.screenshot({ animations: 'disabled', path: join(output, 'codex-archived-physical-ancestry.png') });
  const native = await app.evaluate(() => globalThis.providerHNative), archiveCalls = native.filter(record => record.argv[4] === archiveRelative);
  const initialMoves = archiveCalls.filter(record => record.argv[0] === 'workspace-move');
  assert.equal(initialMoves.length, 1); assert.equal(initialMoves[0].argv[1], donor.directory); assert.equal(initialMoves[0].exit, 0);
  assert.ok(String(initialMoves[0].binary).endsWith('/file-publication')); if (process.env.SWAPDESK_APP) assert.ok(initialMoves[0].binary.includes('/app.asar.unpacked/'));
  await invoke({ type: 'session.stop', id: ds.id }); assert.deepEqual(errors, []);
  receipt = { runtime: await app.evaluate(() => process.versions), packaged: !!process.env.SWAPDESK_APP, owned, claude: { cases: claudeCases, restoredSameIdTransfer: true }, codex: { leafId: ds.nativeId, parentId, archivedPhysicalId: physicalId, archivedLogicalId: logicalId, mixedTransitiveAncestry: true, initialArchivedMoveAndSharedRoundTrip: true, ancestorGoalNotInheritedByLeaf: true, goalAndDeferralPreserved: true, originalBytesPreserved: true, archiveCalls }, rendererErrors: errors, fixtureOnly: true, realProviderTurns: 0, clipboardIsolated: true, ownedCleanup: false };
  writeFileSync(join(output, 'result.json'), JSON.stringify(receipt, null, 2)); completed = true;
  console.log('PASS: public Claude invalid-history switch preserves original PTY/DOM/active/history and accepts local status, restored history transfers under the same ID; initial Codex workspace merge moves archived physical ancestry and its logical Goal; managed resume and account round trips keep common transcript inodes, bytes, paused Goal and deferral. Owned fixture CLI; provider turns 0.');
} catch (error) { failure = error; await captureOwnedUIFailure({ app, page, root, output, error, rendererErrors: errors }); if (page && !page.isClosed()) await page.screenshot({ animations: 'disabled', path: join(output, 'failure.png') }); throw error; }
finally {
  await cleanupOwnedResources([async () => { if (app) { const child = app.process(); await app.close(); Object.assign(owned, { closed: true, exitCode: child.exitCode, signal: child.signalCode }); writeFileSync(join(output, 'owned-app.json'), JSON.stringify(owned, null, 2)); } }], () => rmSync(root, { recursive: true, force: true }), failure);
  if (completed) { receipt.ownedCleanup = !existsSync(root) && owned.closed; writeFileSync(join(output, 'result.json'), JSON.stringify(receipt, null, 2)); assert.equal(receipt.ownedCleanup, true); }
}
