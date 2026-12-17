import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { Controller } from '../electron/controller';
import { account } from './helpers';

for (const action of ['stop', 'remove', 'archive', 'shutdown'] as const) {
  test(`owned PTY preparation cannot start after ${action}`, async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-start-')));
    const directory = join(home, '.swapdesk'), cli = resolve('tests/fixtures/fake-cli.mjs');
    const controller = new Controller(home, directory, {
      openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin() {},
      copyText: async () => {}, readText: async () => '',
    }, () => {});
    const profile = account(home, { provider: 'codex' });
    profile.identity = profile.email = basename(profile.directory) + '@example.test';
    controller.store.state.settings.codexPath = cli;
    controller.store.state.settings.claudePath = cli;
    controller.store.state.accounts.push(profile);
    controller.store.save();
    writeFileSync(join(profile.directory, '.fixture-auth.json'), '{}');
    let reached!: () => void, release!: () => void;
    const preparing = new Promise<void>(resolve => { reached = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const identity = controller.providers.assertExecutionIdentity.bind(controller.providers);
    controller.providers.assertExecutionIdentity = async (...args) => {
      const result = await identity(...args);
      if (controller.store.state.sessions.some(session => session.state === 'starting')) {
        reached(); await gate;
      }
      return result;
    };
    await controller.invoke({ type: 'cli.refresh' });
    const start = controller.sessions.start(profile, home, 'cancel');
    const rejected = assert.rejects(start, /종료|취소/);
    void rejected.catch(() => {});
    try {
      await Promise.race([preparing, start.then(() => { throw new Error('PTY started before cancellation'); })]);
      const id = controller.store.state.sessions[0].id;
      const stopping = action === 'shutdown' ? controller.shutdown() : controller.invoke({ type: 'session.stop', id });
      if (action !== 'shutdown') {
        await assert.rejects(controller.invoke({ type: 'session.remove', id }), /종료|처리/);
        await assert.rejects(controller.invoke({ type: 'session.archive', id }), /종료|처리/);
      }
      release(); await stopping; await rejected;
      if (action === 'archive') await controller.invoke({ type: 'session.archive', id });
      if (action === 'remove') await controller.invoke({ type: 'session.remove', id });
      const state = JSON.parse(readFileSync(join(directory, 'state.json'), 'utf8'));
      if (action === 'remove') assert.equal(state.sessions.length, 0);
      else {
        assert.equal(state.sessions[0].state, 'stopped');
        assert.equal(!!state.sessions[0].archivedAt, action === 'archive');
      }
      assert.equal(controller.sessions.terminals.has(id), false);
      assert.equal(controller.sessions.buffers.has(id), false);
      assert.equal(existsSync(join(profile.directory, '.fixture-session-starts.jsonl')), false);
    } finally {
      release(); await start.catch(() => {}); await controller.shutdown();
      rmSync(home, { recursive: true, force: true });
    }
  });
}
