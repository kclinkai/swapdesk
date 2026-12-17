import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Controller } from '../electron/controller';
import { tmpdir } from 'node:os';
import { account } from './helpers';

const host = { openFolder: async (_path: string) => {}, pickDirectory: async () => null, setLaunchAtLogin() {}, copyText: async () => {}, readText: async () => '' };

test('opening an account folder remains available during that account’s background usage read', async t => {
  const home = mkdtempSync(join(tmpdir(), 'swapdesk-user-actions-')), opened: string[] = [];
  const controller = new Controller(home, join(home, '.swapdesk'), { ...host, openFolder: async path => { opened.push(path); } }, () => {});
  t.after(async () => { try { await controller.shutdown(); } finally { rmSync(home, { recursive: true, force: true }); } });
  const profile = account(home);
  controller.store.commit({ accounts: [profile] });
  let notifyStart!: () => void;
  let allowFinish!: () => void;
  const started = new Promise<void>(resolve => { notifyStart = resolve; });
  const finish = new Promise<void>(resolve => { allowFinish = resolve; });
  t.mock.method(controller.providers, 'identity', async () => {
    notifyStart();
    await finish;
    return { connected: false, subscription: false, email: null, identity: null, plan: null };
  });
  const reading = controller.refreshAll();
  try {
    await started;
    await controller.invoke({ type: 'account.folder', id: profile.id });
    assert.deepEqual(opened, [profile.directory]);
  } finally { allowFinish(); await reading; }
});

test('account web reports an immediately failing browser but accepts an existing-window handoff', async t => {
  const home = mkdtempSync(join(tmpdir(), 'swapdesk-user-actions-')), controller = new Controller(home, join(home, '.swapdesk'), host, () => {});
  t.after(async () => { try { await controller.shutdown(); } finally { rmSync(home, { recursive: true, force: true }); } });
  const profile = account(home);
  controller.store.commit({ accounts: [profile] });
  const chrome = join(home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  mkdirSync(dirname(chrome), { recursive: true });
  writeFileSync(chrome, '#!/bin/sh\nexit 17\n', { mode: 0o700 });
  const open = () => controller.invoke({ type: 'account.usagePage', id: profile.id });
  await assert.rejects(open(), /17/);
  // A delayed event loop can deliver the launch timer just before the exit.
  const emit = ChildProcess.prototype.emit;
  let expired = false;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delivery = t.mock.method(ChildProcess.prototype, 'emit', function(this: ChildProcess, event: string | symbol, ...args: unknown[]) {
    if (this.spawnfile === chrome && event === 'exit') {
      expired = true;
      t.mock.timers.tick(750);
    }
    return Reflect.apply(emit, this, [event, ...args]);
  });
  try {
    await assert.rejects(open(), /17/);
    assert.ok(expired);
  } finally { delivery.mock.restore(); t.mock.timers.reset(); }
  writeFileSync(chrome, '#!/bin/sh\nexit 0\n');
  await open();
});
