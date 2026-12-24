import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join, resolve } from 'node:path';
import { LauncherDaemon } from '../electron/launcher-daemon';
import { resolveCliCapabilities } from '../electron/cli-capabilities';
import { CliSettings } from '../electron/cli-settings';
import { directoryIdentity } from '../electron/file-publication';
import { ProfileRoots } from '../electron/profile-roots';
import { Providers } from '../electron/providers';
import { ChildScope } from '../electron/runtime';
import { SharedWorkspace } from '../electron/shared-workspace';
import { Store } from '../electron/store';
import { TerminalIntegration } from '../electron/terminal-integration';
import { UsageLedger } from '../electron/usage-ledger';
import type { Account, Provider } from '../shared/types';
import { account } from './helpers';

function shortTemp(t: TestContext) {
  const root = realpathSync(mkdtempSync('/tmp/rd-ld-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeTestCli(path: string, provider: Provider, email: string, identity: string, options: { delayMs?: number; probeFile?: string } = {}) {
  const versionText = provider === 'claude' ? '2.1.300 (Claude Code)' : 'codex-cli 0.100.0';
  const helpText = provider === 'claude'
    ? '--resume --session-id --print --model --tools --strict-mcp-config --mcp-config --no-session-persistence --output-format --settings --claudeai --json'
    : 'app-server resume login --no-daemon --no-alt-screen generate-json-schema --ephemeral --json --skip-git-repo-check --ignore-user-config --model --sandbox --disable';
  const pause = options.delayMs ? `/bin/sleep ${(options.delayMs / 1000).toFixed(2)}` : ':';
  const log = options.probeFile ? `printf '%s\\n' '${path}' >> '${options.probeFile}'` : ':';
  writeFileSync(path, `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '%s\\n' '${versionText}'
  exit 0
fi
if [ "$1" = "--help" ] || [ "$2" = "--help" ] || [ "$3" = "--help" ]; then
  printf '%s\\n' '${helpText}'
  exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  ${log}
  ${pause}
  printf '{"loggedIn":true,"authMethod":"claude.ai","email":"%s","accountUuid":"%s","subscriptionType":"max"}\\n' '${email}' '${identity}'
  exit 0
fi
if [ "$1" = "app-server" ]; then
  while IFS= read -r _line; do
    case "$_line" in
      *'"method":"initialize"'*) printf '{"id":1,"result":{}}\\n' ;;
      *'"method":"account/read"'*)
        ${log}
        ${pause}
        printf '{"id":2,"result":{"account":{"type":"chatgpt","email":"%s","accountId":"%s","planType":"pro"}}}\\n' '${email}' '${identity}'
        ;;
    esac
  done
  exit 0
fi
exit 0
`, { mode: 0o700 });
}

async function prepareWork(home: string, directory: string, entry: string, store: Store, targets: Account[]) {
  const scope = new ChildScope();
  const roots = new ProfileRoots(home, directory, entry);
  const verify = (candidate: Account) => roots.access(candidate, store.state.accounts);
  const commonSettings = new CliSettings(directory, entry);
  const workspace = new SharedWorkspace(home, directory, entry, verify);
  try {
    for (const target of targets) {
      const status = await resolveCliCapabilities(target.provider, home, store.state.settings, scope, { capability: 'full', cacheDirectory: directory });
      assert.equal(status.available, true, status.reason);
      const digest = workspace.settings.validate(target);
      commonSettings.prepareShared(store.state.accounts, target, verify, { version: status.version, selectedOnly: true, validatedDigest: digest });
      await workspace.prepare(target);
      const work = workspace.access(target);
      if (work.directory !== target.directory) workspace.settings.sync([target], target, verify, directoryIdentity(work.directory));
    }
  } finally {
    await workspace.close();
    await scope.shutdown();
  }
}

function requestDaemon(socketPath: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolveReply, rejectReply) => {
    const socket = createConnection(socketPath);
    let data = '';
    const timer = setTimeout(() => { socket.destroy(); rejectReply(new Error('Daemon request timeout')); }, 3000);
    socket.on('connect', () => { socket.write(JSON.stringify({ sentAt: Date.now(), ...payload }) + '\n'); });
    socket.on('data', chunk => { data += chunk.toString('utf8'); });
    socket.on('error', err => { clearTimeout(timer); rejectReply(err); });
    socket.on('close', () => {
      clearTimeout(timer);
      try { resolveReply(JSON.parse(data.trim())); } catch (error) { rejectReply(error); }
    });
  });
}

test('LauncherDaemon rejects cheap unlinked/onboarding guards before binary resolution or identity checks, enforces maxConnections/inFlight cap, and does not block on busy SQLite', async t => {
  const home = shortTemp(t);
  const directory = join(home, '.swapdesk');
  const store = new Store(directory);
  const claude = account(home, { provider: 'claude', name: 'A', email: 'a@example.test', identity: 'claude-id-a' });
  const cli = join(home, 'claude-cli');
  writeTestCli(cli, 'claude', 'a@example.test', 'claude-id-a');
  writeFileSync(join(claude.directory, '.credentials.json'), '{"token":"v1"}', { mode: 0o600 });
  store.commit({
    accounts: [claude],
    active: { claude: claude.id },
    settings: { ...store.state.settings, language: 'en', claudePath: cli },
  });

  const entry = resolve('dist-electron/launcher.cjs');
  const integration = new TerminalIntegration(home, directory, process.execPath, entry);
  t.after(() => integration.terminateOwned());
  await integration.install('zsh', { claude: cli });

  const daemon = new LauncherDaemon({
    home,
    directory,
    runtime: process.execPath,
    entry,
    configFile: integration.configFile,
    getState: () => store.state,
  });
  t.after(() => daemon.close());
  daemon.start();
  assert.equal(await daemon.waitReady(), true);

  const internal = daemon as unknown as {
    server: { maxConnections: number };
    inFlight: Set<Promise<void>>;
    resolveProviderBinary: (...args: unknown[]) => Promise<unknown>;
    verifyLiveIdentityBounded: (...args: unknown[]) => Promise<boolean>;
    devicesEnabledCached: () => boolean;
    routingSelectionCached: (provider: Provider) => string;
  };
  assert.equal(internal.server.maxConnections, 32);

  const token = readFileSync(daemon.tokenPath, 'utf8');
  const baseReq = {
    v: 1,
    token,
    provider: 'claude' as const,
    cwd: home,
    argv: ['-p', 'hello'],
    tty: false,
    stdinTty: false,
    stdoutTty: false,
    stderrTty: false,
    pid: process.pid,
    env: { PATH: '/usr/bin:/bin' },
    envKeys: [],
  };

  // 1. Unlinked account short-circuits BEFORE resolveProviderBinary and verifyLiveIdentityBounded!
  const resolveSpy = t.mock.method(internal, 'resolveProviderBinary');
  const verifySpy = t.mock.method(internal, 'verifyLiveIdentityBounded');
  const unlinkedReply = await requestDaemon(daemon.socketPath, baseReq);
  assert.deepEqual(unlinkedReply, { fallback: true });
  assert.equal(resolveSpy.mock.callCount(), 0, 'Unlinked account must not call resolveProviderBinary');
  assert.equal(verifySpy.mock.callCount(), 0, 'Unlinked account must not call verifyLiveIdentityBounded');

  // 2. Onboarding guard also short-circuits BEFORE resolveProviderBinary!
  await prepareWork(home, directory, entry, store, [claude]);
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true }));
  writeFileSync(join(claude.directory, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'claude-id-a' } }));
  const onboardingReply = await requestDaemon(daemon.socketPath, { ...baseReq, argv: [], tty: true, stdinTty: true, stdoutTty: true });
  assert.deepEqual(onboardingReply, { fallback: true });
  assert.equal(resolveSpy.mock.callCount(), 0, 'needsClaudeOnboarding must reject before resolveProviderBinary');
  rmSync(join(claude.directory, '.claude.json'));
  rmSync(join(home, '.claude.json'));

  // 3. inFlight >= 16 rejects immediately with FALLBACK.
  const blockers: Array<() => void> = [];
  const fakeTasks: Promise<void>[] = [];
  for (let i = 0; i < 16; i++) {
    const p = new Promise<void>(r => { blockers.push(r); });
    fakeTasks.push(p);
    internal.inFlight.add(p);
  }
  const overloadedReply = await requestDaemon(daemon.socketPath, baseReq);
  assert.deepEqual(overloadedReply, { fallback: true });
  assert.equal(resolveSpy.mock.callCount(), 0, 'Overloaded daemon must reject before starting request work');
  for (const p of fakeTasks) internal.inFlight.delete(p);
  for (const release of blockers) release();

  // 4. Busy SQLite (BEGIN IMMEDIATE held by another writer) never stalls recordTerminalStart (busyTimeout = 0).
  const ledger = new UsageLedger(directory);
  t.after(() => ledger.close());
  // The first request also fills the binary and identity caches. Other work on this Mac delays both kinds of
  // requests, so only a wait that every request during the lock has on top of the free ones is the ledger's.
  const elapsed = { free: Infinity, busy: Infinity };
  for (let attempt = 0; attempt <= 5; attempt++) for (const kind of ['free', 'busy'] as const) {
    if (kind === 'busy') ledger.db.exec('BEGIN IMMEDIATE');
    try {
      const t0 = performance.now(), reply = await requestDaemon(daemon.socketPath, baseReq);
      if (attempt) elapsed[kind] = Math.min(elapsed[kind], performance.now() - t0);
      assert.equal(reply.executable, cli);
    } finally { if (kind === 'busy') ledger.db.exec('ROLLBACK'); }
  }
  assert.ok(elapsed.busy - elapsed.free < 80, `Busy SQLite must not block the event loop, took ${elapsed.busy.toFixed(1)}ms instead of ${elapsed.free.toFixed(1)}ms`);

  // 5. routingSelectionCached & devicesEnabledCached reflect disk updates via stat validation.
  assert.equal(internal.routingSelectionCached('claude'), 'managed');
  assert.equal(internal.devicesEnabledCached(), false);
  writeFileSync(join(directory, 'devices.json'), JSON.stringify({ enabled: true }));
  assert.equal(internal.devicesEnabledCached(), true);
  writeFileSync(join(directory, 'devices.json'), JSON.stringify({ enabled: false }));
  assert.equal(internal.devicesEnabledCached(), false);
});

test('LauncherDaemon runPrewarm parallelizes account prewarm and close() aborts in-flight verification promptly', async t => {
  const home = shortTemp(t);
  const directory = join(home, '.swapdesk');
  const store = new Store(directory);
  const claude = account(home, { provider: 'claude', name: 'A', email: 'a@example.test', identity: 'claude-id-a' });
  const codex = account(home, { provider: 'codex', name: 'B', email: 'b@example.test', identity: 'codex-id-b' });
  const claudeCli = join(home, 'claude-cli');
  const codexCli = join(home, 'codex-cli');
  writeTestCli(claudeCli, 'claude', 'a@example.test', 'claude-id-a');
  writeTestCli(codexCli, 'codex', 'b@example.test', 'codex-id-b');
  writeFileSync(join(claude.directory, '.credentials.json'), '{"token":"c1"}', { mode: 0o600 });
  writeFileSync(join(codex.directory, 'auth.json'), '{"token":"x1"}', { mode: 0o600 });
  store.commit({
    accounts: [claude, codex],
    active: { claude: claude.id, codex: codex.id },
    settings: { ...store.state.settings, language: 'en', claudePath: claudeCli, codexPath: codexCli },
  });

  const entry = resolve('dist-electron/launcher.cjs');
  const integration = new TerminalIntegration(home, directory, process.execPath, entry);
  t.after(() => integration.terminateOwned());
  await integration.install('zsh', { claude: claudeCli, codex: codexCli });
  await prepareWork(home, directory, entry, store, [claude, codex]);

  const roots = new ProfileRoots(home, directory, entry);
  const providers = new Providers(home, () => store.state.settings, candidate => roots.access(candidate, store.state.accounts));
  t.after(() => providers.scope.shutdown());

  let overlap = 0;
  let maxOverlap = 0;
  let releaseBarrier!: () => void;
  const barrier = new Promise<void>(r => { releaseBarrier = r; });
  const receivedBinaries = new Map<string, string | undefined>();
  const receivedSignals: AbortSignal[] = [];
  const origAssert = providers.assertExecutionIdentity.bind(providers);
  t.mock.method(providers, 'assertExecutionIdentity', async (acc: Account, opts?: { binary?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal }) => {
    receivedBinaries.set(acc.id, opts?.binary);
    if (opts?.signal) receivedSignals.push(opts.signal);
    overlap++;
    maxOverlap = Math.max(maxOverlap, overlap);
    if (overlap === 2) releaseBarrier();
    await barrier;
    overlap--;
    return origAssert(acc, opts);
  });

  const daemon = new LauncherDaemon({
    home,
    directory,
    runtime: process.execPath,
    entry,
    configFile: integration.configFile,
    getState: () => store.state,
    providers,
  });
  daemon.start();
  assert.equal(await daemon.waitReady(), true);
  await daemon.prewarmWork();
  assert.equal(maxOverlap, 2, 'runPrewarm must execute account prewarms in parallel');
  assert.equal(receivedBinaries.get(claude.id), claudeCli);
  assert.equal(receivedBinaries.get(codex.id), codexCli);
  assert.equal(receivedSignals.length, 2);

  // Verify close() aborts closeAbort signal immediately for in-flight verification.
  let observedAbort = false;
  t.mock.method(providers, 'assertExecutionIdentity', async (_acc: Account, opts?: { signal?: AbortSignal }) => {
    return await new Promise<never>((_res, rej) => {
      opts?.signal?.addEventListener('abort', () => {
        observedAbort = true;
        rej(opts.signal!.reason ?? new Error('aborted'));
      }, { once: true });
    });
  });

  // Reset work cache & trigger a request that enters verifyLiveIdentityBounded and hangs until close().
  const token = readFileSync(daemon.tokenPath, 'utf8');
  const slowReq = requestDaemon(daemon.socketPath, {
    v: 1,
    token,
    provider: 'claude',
    cwd: home,
    argv: ['-p', 'hang'],
    tty: false,
    stdinTty: false,
    stdoutTty: false,
    stderrTty: false,
    pid: process.pid,
    env: { PATH: '/usr/bin:/bin' },
    envKeys: [],
  }).catch(() => ({ fallback: true }));

  await new Promise(r => setTimeout(r, 30));
  const closeStart = performance.now();
  await daemon.close();
  const closeElapsed = performance.now() - closeStart;
  await slowReq;
  assert.equal(observedAbort, true, 'close() must abort closeAbort for in-flight identity verification');
  assert.ok(closeElapsed < 500, `close() must complete promptly without stalling, took ${closeElapsed.toFixed(1)}ms`);
});

test('LauncherDaemon does not cross-contaminate request-scoped binaries across concurrent requests', async t => {
  const home = shortTemp(t);
  const directory = join(home, '.swapdesk');
  const store = new Store(directory);
  const claude = account(home, { provider: 'claude', name: 'A', email: 'a@example.test', identity: 'claude-id-a' });
  const binDir1 = join(home, 'env1/bin');
  const binDir2 = join(home, 'env2/bin');
  mkdirSync(binDir1, { recursive: true });
  mkdirSync(binDir2, { recursive: true });
  const cli1 = join(binDir1, 'claude');
  const cli2 = join(binDir2, 'claude');
  writeTestCli(cli1, 'claude', 'a@example.test', 'claude-id-a');
  writeTestCli(cli2, 'claude', 'a@example.test', 'claude-id-a');
  writeFileSync(join(claude.directory, '.credentials.json'), '{"token":"c1"}', { mode: 0o600 });
  store.commit({
    accounts: [claude],
    active: { claude: claude.id },
    settings: { ...store.state.settings, language: 'en', claudePath: '' },
  });

  const entry = resolve('dist-electron/launcher.cjs');
  const integration = new TerminalIntegration(home, directory, process.execPath, entry);
  t.after(() => integration.terminateOwned());
  await integration.install('zsh', { claude: cli1 });

  // Prepare work using cli1.
  store.state.settings.claudePath = cli1;
  await prepareWork(home, directory, entry, store, [claude]);
  store.state.settings.claudePath = '';
  store.save();

  const daemon = new LauncherDaemon({
    home,
    directory,
    runtime: process.execPath,
    entry,
    configFile: integration.configFile,
    getState: () => store.state,
  });
  t.after(() => daemon.close());
  daemon.start();
  assert.equal(await daemon.waitReady(), true);

  const token = readFileSync(daemon.tokenPath, 'utf8');
  const makeReq = (pathEnv: string) => requestDaemon(daemon.socketPath, {
    v: 1,
    token,
    provider: 'claude',
    cwd: home,
    argv: ['-p', 'concurrent'],
    tty: false,
    stdinTty: false,
    stdoutTty: false,
    stderrTty: false,
    pid: process.pid,
    env: { PATH: `${pathEnv}:/usr/bin:/bin` },
    envKeys: [],
  });

  // A late answer sends the terminal down the ordinary path, so a failure needs the time as well.
  const sent = performance.now(), took: number[] = [];
  const [reply1, reply2] = await Promise.all([binDir1, binDir2].map((binDir, i) => makeReq(binDir).finally(() => { took[i] = Math.round(performance.now() - sent); })));
  assert.equal(reply1.executable, cli1, `answered after ${took[0]} ms`);
  assert.equal(reply2.executable, cli2, `answered after ${took[1]} ms`);
  assert.equal(existsSync(join(directory, 'launcher.sock')), true);
});

test('the terminal fast path leaves a start to the full launcher while a display setting is not shared yet', async t => {
  const home = shortTemp(t), directory = join(home, '.swapdesk'), store = new Store(directory);
  const accounts = ['a', 'b'].map(name => account(home, { provider: 'claude', name, email: 'a@example.test', identity: 'claude-id-a' })), [a] = accounts;
  const cli = join(home, 'claude-cli'); writeTestCli(cli, 'claude', 'a@example.test', 'claude-id-a');
  const preferences = (item: Account) => join(item.directory, '.claude.json');
  for (const item of accounts) {
    writeFileSync(join(item.directory, '.credentials.json'), '{"token":"v1"}', { mode: 0o600 });
    writeFileSync(preferences(item), JSON.stringify({ theme: 'dark' }));
  }
  store.commit({ accounts, active: { claude: a.id }, settings: { ...store.state.settings, language: 'en', claudePath: cli } });
  const entry = resolve('dist-electron/launcher.cjs'), integration = new TerminalIntegration(home, directory, process.execPath, entry);
  t.after(() => integration.terminateOwned());
  await integration.install('zsh', { claude: cli }); await prepareWork(home, directory, entry, store, accounts);
  const daemon = new LauncherDaemon({ home, directory, runtime: process.execPath, entry, configFile: integration.configFile, getState: () => store.state });
  t.after(() => daemon.close()); daemon.start(); assert.equal(await daemon.waitReady(), true);
  const start = (item: Account) => {
    store.commit({ active: { claude: item.id } });
    return requestDaemon(daemon.socketPath, { v: 1, token: readFileSync(daemon.tokenPath, 'utf8'), provider: 'claude', cwd: home, argv: ['-p', 'hello'],
      tty: false, stdinTty: false, stdoutTty: false, stderrTty: false, pid: process.pid, env: { PATH: '/usr/bin:/bin' }, envKeys: [] });
  };
  for (const item of accounts) assert.equal((await start(item)).executable, cli);
  // Claude saved a new theme for one account. Only the full launcher shares it, and the other account takes it at its own start.
  writeFileSync(preferences(a), JSON.stringify({ theme: 'light' }));
  for (const item of accounts) {
    assert.deepEqual(await start(item), { fallback: true }, item.name);
    await prepareWork(home, directory, entry, store, [item]);
    assert.equal(JSON.parse(readFileSync(preferences(item), 'utf8')).theme, 'light', item.name);
    assert.equal((await start(item)).executable, cli, item.name);
  }
});
