import { _electron as electron, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, renameSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { ownedUIEnvironment, observeOwnedCommands } from './owned-ui-harness.mjs';

// Uninstalled shells must keep working when a previously provisioned helper or receipt is damaged.
for (const { damaged, detached } of [
  { damaged: 'terminal-executor.json' }, { damaged: 'bin/swapdesk-native' },
  { damaged: 'terminal-routing-codex' }, { damaged: 'terminal-routing-codex', detached: true },
]) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-startup-isolation-')));
  const data = join(home, '.swapdesk'), binary = join(home, 'original/bin/codex');
  const env = ownedUIEnvironment(home, { PATH: `${dirname(binary)}:${dirname(process.execPath)}:/usr/bin:/bin` });
  mkdirSync(dirname(binary), { recursive: true });
  writeFileSync(binary, readFileSync(resolve('tests/fixtures/fake-cli.mjs')), { mode: 0o700 });
  const stateFile = join(data, 'state.json'), state = JSON.parse(readFileSync(stateFile));
  Object.assign(state.settings, { claudePath: binary, codexPath: binary, sharedSkills: false, closeToTray: false });
  if (detached) state.cliDetachment = { status: 'detached' };
  writeFileSync(stateFile, JSON.stringify(state));
  const file = join(data, damaged), bytes = detached ? Buffer.from([0xff, 0x80]) : Buffer.from('unrecognized owned test data');
  mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, bytes, { mode: 0o600 });
  const inode = lstatSync(file).ino;
  let running;
  const originalVersion = () => {
    const result = spawnSync('codex', ['--version'], { cwd: home, env, encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0); assert.equal(result.stdout.trim(), '2.1.354 (SwapDesk test CLI)');
  };
  try {
    running = await electron.launch({ executablePath: process.env.SWAPDESK_APP, args: process.env.SWAPDESK_APP ? [] : [resolve('.')], env, timeout: 30000 });
    await observeOwnedCommands(running);
    const window = await running.firstWindow();
    await expect(window.locator('.page-heading h1')).toHaveText('대시보드.');
    const snapshot = () => window.evaluate(() => window.relay.invoke({ type: 'snapshot' }));
    await expect.poll(async () => (await snapshot()).terminalIntegration.error, { timeout: 15000 }).toBeTruthy();
    const ready = await snapshot();
    assert.equal(ready.cliSeparation.status, detached ? 'detached' : 'connected');
    const status = ready.terminalIntegration;
    assert.equal(status.registered, false); assert.equal(status.installed, false);
    assert.equal(status.nativeCommands, undefined); assert.equal(status.nativeDisableCommand, undefined);
    await window.locator('header').getByRole('button', { name: '터미널 연동', exact: true }).click();
    await expect(window.getByText(status.error, { exact: true })).toBeVisible();
    await window.getByText('앱 없이 기본 CLI 실행', { exact: true }).click();
    await expect(window.getByRole('button', { name: 'Codex 원본 실행 경로 복사' })).toBeVisible();
    assert.equal((await snapshot()).cli.codex.path, binary);
    await expect(window.getByRole('button', { name: 'Codex 기본 실행 명령 복사' })).toHaveCount(0);
    await assert.rejects(window.evaluate(() => window.relay.invoke({ type: 'terminal.install', shell: 'zsh' })));
    assert.equal(existsSync(join(home, '.zshrc')), false);
    assert.equal(lstatSync(file).ino, inode); assert.deepEqual(readFileSync(file), bytes);
    originalVersion();
    const exited = running.process();
    await running.close(); running = undefined;
    assert.equal(exited.exitCode, 0);
    originalVersion();
    assert.deepEqual(readFileSync(file), bytes);
    renameSync(file, file + '.preserved');
    running = await electron.launch({ executablePath: process.env.SWAPDESK_APP, args: process.env.SWAPDESK_APP ? [] : [resolve('.')], env, timeout: 30000 });
    await observeOwnedCommands(running);
    const restored = await running.firstWindow();
    await expect.poll(async () => (await restored.evaluate(() => window.relay.invoke({ type: 'snapshot' }))).terminalIntegration.nativeCommands?.codex, { timeout: 15000 }).toContain('swapdesk-native');
    assert.deepEqual(readFileSync(file + '.preserved'), bytes);
    if (damaged === 'bin/swapdesk-native') {
      writeFileSync(file, bytes);
      const afterEdit = await restored.evaluate(() => window.relay.invoke({ type: 'snapshot' }));
      assert.equal(afterEdit.terminalIntegration.nativeCommands, undefined);
      assert.equal(afterEdit.terminalIntegration.nativeDisableCommand, undefined);
      assert.ok(afterEdit.terminalIntegration.error);
    }
  } finally { if (running) await running.close(); rmSync(home, { recursive: true, force: true }); }
}
console.log('PASS: damaged terminal helper, receipt and route allow dashboard, preserve original execution and source files, and recover after repair.');
