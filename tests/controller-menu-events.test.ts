import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { Controller, commandSchema } from '../electron/controller';
import { DEFAULT_CLAUDE_AUTOMATION_MODEL, DEFAULT_CODEX_AUTOMATION_MODEL } from '../shared/provider-defaults';
import { appEventSchema, parseAppEvent, unwrapCommandResult } from '../shared/response-schema';
import type { Account, AppEvent, ManagedSession } from '../shared/types';
import { account, temporary } from './helpers';

const host = {
  openFolder: async () => {},
  pickDirectory: async () => null,
  setLaunchAtLogin() {},
  copyText: async () => {},
  readText: async () => '',
};

test('appEventSchema and parseAppEvent accept all typed menu/tray events and reject invalid payloads', () => {
  const sessionId = randomUUID();
  const validEvents = [
    { type: 'open-settings' },
    { type: 'open-quick-jump' },
    { type: 'new-session' },
    { type: 'open-help' },
    { type: 'refresh-all' },
    { type: 'open-session', id: sessionId },
    { type: 'open-terminal-integration' },
    { type: 'show-expiring-credits' },
    { type: 'show-accounts' },
    { type: 'visibility', visible: true },
    { type: 'terminal', id: sessionId, data: 'ok', sequence: 1 },
  ] as const;

  for (const event of validEvents) {
    assert.deepEqual(appEventSchema.parse(event), event);
    assert.deepEqual(parseAppEvent(event), event);
  }

  const invalidEvents = [
    { type: 'open-quick-jump', extra: true },
    { type: 'new-session', id: sessionId },
    { type: 'open-help', topic: 'accounts' },
    { type: 'refresh-all', force: true },
    { type: 'open-session' },
    { type: 'open-session', id: 'not-a-uuid' },
    { type: 'open-session', id: sessionId, extra: 1 },
    { type: 'open-terminal-integration', extra: true },
    { type: 'unknown-event' },
    { type: 'state', snapshot: {} },
  ];

  for (const event of invalidEvents) {
    assert.equal(appEventSchema.safeParse(event).success, false);
    assert.throws(() => parseAppEvent(event));
  }
});

test('provider defaults single source of truth matches account.add defaults', async t => {
  assert.equal(DEFAULT_CLAUDE_AUTOMATION_MODEL, 'haiku');
  assert.equal(DEFAULT_CODEX_AUTOMATION_MODEL, 'gpt-6-luna');

  let c!: Controller;
  t.after(() => c?.shutdown());
  const home = temporary(t);
  c = new Controller(home, join(home, '.swapdesk'), host, () => {});

  const claude = await c.invoke({ type: 'account.add', provider: 'claude', name: 'Claude One' }) as Account;
  const codex = await c.invoke({ type: 'account.add', provider: 'codex', name: 'Codex One' }) as Account;
  assert.equal(claude.schedule.model, DEFAULT_CLAUDE_AUTOMATION_MODEL);
  assert.equal(codex.schedule.model, DEFAULT_CODEX_AUTOMATION_MODEL);
});

test('cliSettings.get succeeds even when a prior concurrent cliSettings write rejects', async t => {
  let c!: Controller;
  t.after(() => c?.shutdown());
  const home = temporary(t);
  c = new Controller(home, join(home, '.swapdesk'), host, () => {});

  const profile = account(home, { provider: 'claude' });
  c.store.commit({ accounts: [profile] });

  let rejectWrite!: (error: Error) => void;
  const writePromise = new Promise<never>((_, reject) => { rejectWrite = reject; });
  // Attach noop handler so Node does not flag the deferred rejection before cliSettings.get observes it.
  void writePromise.catch(() => {});
  (c as unknown as { cliSettingsFlight?: Promise<unknown> }).cliSettingsFlight = writePromise;

  const readPromise = c.invoke({ type: 'cliSettings.get' });
  await nextTurn();
  rejectWrite(new Error('simulated cliSettings write failure'));
  (c as unknown as { cliSettingsFlight?: Promise<unknown> }).cliSettingsFlight = undefined;

  const view = await readPromise as { revision: number };
  assert.equal(typeof view.revision, 'number');
});

test('changed() isolates broadcast exceptions without crashing and continues broadcasting later updates', async t => {
  let c!: Controller;
  t.after(() => c?.shutdown());
  const home = temporary(t);
  let failNext = true;
  const received: AppEvent[] = [];
  c = new Controller(home, join(home, '.swapdesk'), host, event => {
    if (failNext) {
      failNext = false;
      throw new Error('simulated transient emit failure');
    }
    received.push(event);
  });

  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown) => { uncaught.push(error); };
  process.on('uncaughtException', onUncaught);
  t.after(() => process.off('uncaughtException', onUncaught));

  const errors: unknown[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { errors.push(args); });

  c.changed();
  await nextTurn();
  await nextTurn();

  assert.equal(uncaught.length, 0);
  assert.equal(received.length, 0);
  assert.equal(errors.length, 1);

  c.changed();
  await nextTurn();
  await nextTurn();

  assert.equal(uncaught.length, 0);
  assert.equal(received.length, 1);
  assert.equal(received[0].type, 'state');

  // Idle analytics notices with identical readback avoid redundant broadcasts.
  c.changed('analytics');
  await nextTurn();
  assert.equal(received.length, 1);
});

test('prepareWork caches steady-state work stamp, invalidates on profile edit, passes validatedDigest, and skips redundant identity check', async t => {
  let c!: Controller;
  t.after(() => c?.shutdown());
  const home = temporary(t);
  c = new Controller(home, join(home, '.swapdesk'), host, () => {});

  const first = account(home, { provider: 'claude' });
  first.identity = first.email = `${basename(first.directory)}@example.test`;
  const second = account(home, { provider: 'claude', name: 'Second' });
  second.identity = second.email = `${basename(second.directory)}@example.test`;
  c.store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  c.store.commit({ accounts: [first, second] });

  for (const profile of [first, second]) {
    writeFileSync(join(profile.directory, '.fixture-auth.json'), JSON.stringify({ email: profile.email }));
  }
  await c.invoke({ type: 'cli.refresh' });

  // The first start sets up the shared workspace, and the CLI then adds its own
  // folders there. Let that happen before recording the state a steady launch compares.
  const warmup = await c.invoke({ type: 'session.start', id: first.id, cwd: home, name: 'Warmup' }) as ManagedSession;
  // It creates the sessions folder last.
  for (const deadline = performance.now() + 15000; !existsSync(join(first.directory, 'sessions')); await delay(10)) assert.ok(performance.now() < deadline);
  await c.invoke({ type: 'session.stop', id: warmup.id });
  const settled = await c.invoke({ type: 'session.start', id: first.id, cwd: home, name: 'Settled' }) as ManagedSession;
  await c.invoke({ type: 'session.stop', id: settled.id });

  // Simulate analytics.prepareLedger('initialize') returning a pending Promise on steady-state launch.
  t.mock.method(c.analytics, 'prepareLedger', () => Promise.resolve());
  const prepareShared = t.mock.method(c.cliSettings, 'prepareShared');
  const workspacePrepare = t.mock.method(c.workspace, 'prepare');
  const workspaceSync = t.mock.method(c.workspace.settings, 'sync');
  const identityChecks = t.mock.method(c.providers, 'assertExecutionIdentity');

  // Unchanged second start hits the work-stamp fast-skip cache.
  const steady = await c.invoke({ type: 'session.start', id: first.id, cwd: home, name: 'Steady' }) as ManagedSession;
  try {
    assert.equal(identityChecks.mock.callCount(), 1, 'should not run redundant 2nd assertExecutionIdentity when only analytics ledger initialized');
    assert.equal(prepareShared.mock.callCount(), 0, 'unchanged steady-state launch must hit fast-skip work stamp');
    assert.equal(workspacePrepare.mock.callCount(), 0, 'unchanged steady-state launch must skip workspace.prepare');
  } finally {
    await c.invoke({ type: 'session.stop', id: steady.id });
  }

  // Editing the profile settings file invalidates the work stamp and passes validatedDigest through to workspace.prepare.
  writeFileSync(join(first.directory, 'settings.json'), JSON.stringify({ theme: 'dark' }));
  const afterEdit = await c.invoke({ type: 'session.start', id: first.id, cwd: home, name: 'After Edit' }) as ManagedSession;
  try {
    assert.equal(prepareShared.mock.callCount(), 1);
    assert.equal(prepareShared.mock.calls[0].arguments[3]?.selectedOnly, true);
    assert.equal(workspacePrepare.mock.callCount(), 1);
    assert.equal(typeof workspacePrepare.mock.calls[0].arguments[2], 'string', 'workspace.prepare must receive validatedDigest');
    if (workspaceSync.mock.callCount() > 0) {
      assert.deepEqual(workspaceSync.mock.calls[0].arguments[0], [first]);
    }
  } finally {
    await c.invoke({ type: 'session.stop', id: afterEdit.id });
  }
});

test('single-Mac local external sessions surface in snapshot even when devices.enabled is false', async t => {
  let c!: Controller;
  t.after(() => c?.shutdown());
  const home = temporary(t);
  const directory = join(home, '.swapdesk');
  const snapshots: Array<unknown> = [];
  const workChanges = () => snapshots.filter((work, index) => !isDeepStrictEqual(work, snapshots[index - 1])).length;
  c = new Controller(home, directory, host, event => {
    if (event.type === 'state') snapshots.push((event.snapshot as { externalWork?: unknown }).externalWork);
  });

  assert.equal(c.devices.enabled, false);
  await c.pollDevices();
  await nextTurn();
  assert.equal(snapshots.length, 0, 'empty external-sessions must not trigger extra broadcasts when devices are disabled');

  const records = join(directory, 'external-sessions');
  const id = randomUUID();
  const accountId = randomUUID();
  mkdirSync(records, { recursive: true });
  writeFileSync(join(records, `${id}.json`), JSON.stringify({
    id, pid: 4321, birth: 'fixture-birth', accountId, provider: 'codex',
    name: 'Local Codex', email: null, identity: null, project: 'SwapDesk',
    startedAt: Date.now(), state: 'running',
  }));

  let live = true;
  t.mock.method(c.externalSessions as unknown as { processes: () => Promise<string> }, 'processes', async () => live ? '4321 fixture-birth S' : '');

  await c.pollDevices();
  await nextTurn();

  const view = unwrapCommandResult({ type: 'snapshot' }, { ok: true, value: c.snapshot() }) as { externalWork?: Array<{ id: string; project: string }> };
  assert.equal(view.externalWork?.length, 1);
  assert.equal(view.externalWork?.[0].id, id);
  assert.equal(view.externalWork?.[0].project, 'SwapDesk');
  assert.equal(workChanges(), 1);

  live = false;
  await c.pollDevices();
  await nextTurn();

  const afterExit = unwrapCommandResult({ type: 'snapshot' }, { ok: true, value: c.snapshot() }) as { externalWork?: unknown };
  assert.equal(afterExit.externalWork, undefined);
  assert.equal(workChanges(), 2);
});

test('Controller.shutdown chains sessions.shutdown before workspace.close', async t => {
  const home = temporary(t);
  const c = new Controller(home, join(home, '.swapdesk'), host, () => {});
  const order: string[] = [];
  let releaseSessions!: () => void;
  const sessionsDone = new Promise<void>(resolve => { releaseSessions = resolve; });

  const origSessionsShutdown = c.sessions.shutdown.bind(c.sessions);
  const origWorkspaceClose = c.workspace.close.bind(c.workspace);
  t.mock.method(c.sessions, 'shutdown', async (deadline: number) => {
    order.push('sessions:start');
    await sessionsDone;
    order.push('sessions:end');
    await origSessionsShutdown(deadline);
  });
  t.mock.method(c.workspace, 'close', async () => {
    order.push('workspace:close');
    await origWorkspaceClose();
  });

  const shuttingDown = c.shutdown();
  await nextTurn();
  assert.deepEqual(order, ['sessions:start'], 'workspace.close must wait until sessions.shutdown settles');
  releaseSessions();
  await shuttingDown;
  assert.equal(order[0], 'sessions:start');
  assert.equal(order[1], 'sessions:end');
  assert.equal(order.at(-1), 'workspace:close');
});

test('prepareWork skips redundant second assertExecutionIdentity on first start when onboarding is untouched', async t => {
  let c!: Controller;
  t.after(() => c?.shutdown());
  const home = temporary(t);
  c = new Controller(home, join(home, '.swapdesk'), host, () => {});

  const profile = account(home, { provider: 'claude' });
  profile.identity = profile.email = `${basename(profile.directory)}@example.test`;
  c.store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  c.store.commit({ accounts: [profile] });
  writeFileSync(join(profile.directory, '.fixture-auth.json'), JSON.stringify({ email: profile.email }));
  await c.invoke({ type: 'cli.refresh' });

  const identityChecks = t.mock.method(c.providers, 'assertExecutionIdentity');
  const started = await c.invoke({ type: 'session.start', id: profile.id, cwd: home, name: 'First Start' }) as ManagedSession;
  try {
    assert.equal(identityChecks.mock.callCount(), 1, 'initial work launch without onboarding change must only assert identity once');
  } finally {
    await c.invoke({ type: 'session.stop', id: started.id });
  }
});

test('Controller.init starts LauncherDaemon before CLI refresh finishes and triggers prewarmWork afterwards', async t => {
  let c!: Controller;
  t.after(() => c?.shutdown());
  const home = temporary(t);
  c = new Controller(home, join(home, '.swapdesk'), host, () => {});

  let prewarmCalls = 0;
  let daemonAliveDuringCliRefresh = false;
  const origRefreshCli = (c as unknown as { refreshCli: () => Promise<void> }).refreshCli.bind(c);
  t.mock.method(c as unknown as { refreshCli: () => Promise<void> }, 'refreshCli', async () => {
    const daemon = (c as unknown as { launcherDaemon?: { prewarmWork?: () => Promise<void> } }).launcherDaemon;
    daemonAliveDuringCliRefresh = Boolean(daemon);
    if (daemon) {
      daemon.prewarmWork = async () => { prewarmCalls++; };
    }
    await origRefreshCli();
  });

  await c.init();
  assert.equal(daemonAliveDuringCliRefresh, true, 'LauncherDaemon must be started before refreshCli runs');
  assert.ok(prewarmCalls >= 1, 'Controller.init must invoke launcherDaemon.prewarmWork() after refreshCli finishes');
});

test('a fast launch path that cannot open leaves its reason in the activity log once', async t => {
  let c!: Controller;
  t.after(() => c?.shutdown());
  const home = temporary(t), directory = join(home, '.swapdesk');
  mkdirSync(directory, { mode: 0o700 }); writeFileSync(join(directory, 'launcher.sock'), 'another file');
  c = new Controller(home, directory, host, () => {});
  await c.init();
  const reported = c.store.state.activities.filter(activity => activity.title.startsWith('터미널 빠른 실행을 준비하지 못했습니다.'));
  assert.equal(reported.length, 1); assert.match(String(reported[0].detail), /EADDRINUSE/);
  assert.equal(readFileSync(join(directory, 'launcher.sock'), 'utf8'), 'another file');
});

test('blocking native dialogs (directory.pick, cli.choose, analytics.export picker) do not hang Controller.shutdown()', async t => {
  let c!: Controller;
  t.after(() => c?.shutdown());
  const home = temporary(t);
  const never = () => new Promise<string | null>(() => {});
  let csvPickerEntered!: () => void;
  const csvPickerReady = new Promise<void>(resolveReady => { csvPickerEntered = resolveReady; });
  let releaseCsvPicker!: (path: string | null) => void;
  const csvPickerPromise = new Promise<string | null>(resolvePicker => { releaseCsvPicker = resolvePicker; });

  c = new Controller(home, join(home, '.swapdesk'), {
    ...host,
    pickDirectory: never,
    pickExecutable: never,
    pickUsageCsvPath: () => {
      csvPickerEntered();
      return csvPickerPromise;
    },
  }, () => {});

  // Open all three native dialogs concurrently.
  const dirPick = c.invoke({ type: 'directory.pick' });
  const cliChoose = c.invoke({ type: 'cli.choose', provider: 'claude' });
  const csvExport = c.invoke({ type: 'analytics.export', query: { from: 0, to: 86_400_000 } });
  void dirPick.catch(() => {});
  void cliChoose.catch(() => {});
  void csvExport.catch(() => {});
  await csvPickerReady;

  const started = performance.now();
  await c.shutdown(500);
  assert.ok(performance.now() - started < 1500, 'shutdown must complete without hanging on open OS file pickers');

  // If the save dialog resolves after shutdown, verify() rejects and nothing is written.
  const lateTarget = join(home, 'late.csv');
  releaseCsvPicker(lateTarget);
  await assert.rejects(csvExport, /종료/);
  assert.throws(() => readFileSync(lateTarget));
});

test('Controller.shutdown respects custom timeoutMs parameter', async t => {
  const home = temporary(t);
  const c = new Controller(home, join(home, '.swapdesk'), host, () => {});
  const hung = new Promise<void>(() => {});
  (c as unknown as { pending: Set<Promise<unknown>> }).pending.add(hung);

  const started = performance.now();
  await assert.rejects(c.shutdown(120), /제한 시간/);
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 100 && elapsed < 1500, `custom shutdown timeout should expire near 120ms (took ${Math.round(elapsed)}ms)`);
});

test('session.folder validates sessionId, rejects foreign fields, and reveals only persisted session cwd', async t => {
  let c!: Controller;
  t.after(() => c?.shutdown());
  const home = temporary(t);
  const revealed: string[] = [];
  c = new Controller(home, join(home, '.swapdesk'), {
    ...host,
    showItemInFolder: path => { revealed.push(path); },
  }, () => {});

  const profile = account(home, { provider: 'codex' });
  const projectDir = join(home, 'owned-project');
  mkdirSync(projectDir, { recursive: true });
  const session: ManagedSession = {
    id: randomUUID(), kind: 'work', accountId: profile.id, provider: 'codex',
    name: 'Work', cwd: projectDir, nativeId: null, transcript: null, state: 'stopped', startedAt: Date.now(),
  };
  c.store.commit({ accounts: [profile], sessions: [session] });

  assert.equal(commandSchema.safeParse({ type: 'session.folder', sessionId: session.id }).success, true);
  assert.equal(commandSchema.safeParse({ type: 'session.folder', sessionId: 'not-a-uuid' }).success, false);
  assert.equal(commandSchema.safeParse({ type: 'session.folder', sessionId: session.id, path: '/etc' }).success, false);
  assert.equal(commandSchema.safeParse({ type: 'session.folder', sessionId: session.id, cwd: '/etc' }).success, false);

  const reply = await c.invoke({ type: 'session.folder', sessionId: session.id });
  assert.equal(reply, null);
  assert.equal(unwrapCommandResult({ type: 'session.folder', sessionId: session.id }, { ok: true, value: reply }), null);
  assert.deepEqual(revealed, [projectDir]);

  await assert.rejects(c.invoke({ type: 'session.folder', sessionId: randomUUID() }), /작업을 찾을 수 없/);
});

test('terminal.select triggers non-blocking launcherDaemon.prewarmWork for the selected account', async t => {
  let c!: Controller;
  t.after(() => c?.shutdown());
  const home = temporary(t);
  c = new Controller(home, join(home, '.swapdesk'), host, () => {});

  const profile = account(home, { provider: 'claude' });
  profile.auth = 'connected';
  profile.subscription = true;
  c.store.commit({ accounts: [profile] });

  const prewarmed: Array<string[] | undefined> = [];
  (c as unknown as { launcherDaemon?: { prewarmWork: (ids?: string[]) => Promise<void>; close: () => Promise<void> } }).launcherDaemon = {
    prewarmWork: async ids => { prewarmed.push(ids); },
    close: async () => {},
  };

  await c.invoke({ type: 'terminal.select', id: profile.id });
  assert.deepEqual(prewarmed, [[profile.id]]);
});

test('background broadcasts deduplicate identical snapshots via sameBroadcastSnapshot and emit on any field change', async t => {
  let c!: Controller;
  t.after(() => c?.shutdown());
  const home = temporary(t);
  const emitted: unknown[] = [];
  c = new Controller(home, join(home, '.swapdesk'), host, event => {
    if (event.type === 'state') emitted.push(event.snapshot);
  });

  c.changed('background');
  await nextTurn();
  assert.equal(emitted.length, 1);

  // Second identical background notice is deduplicated.
  c.changed('background');
  await nextTurn();
  assert.equal(emitted.length, 1);

  // Changing any snapshot field (e.g., settings) must emit.
  c.store.commit({ settings: { ...c.store.state.settings, closeToTray: !c.store.state.settings.closeToTray } });
  c.changed('background');
  await nextTurn();
  assert.equal(emitted.length, 2);

  // Repeating after the change is deduplicated again.
  c.changed('background');
  await nextTurn();
  assert.equal(emitted.length, 2);
});
