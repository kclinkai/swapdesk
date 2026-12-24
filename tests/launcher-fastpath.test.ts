import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, closeSync, constants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { createConnection } from 'node:net';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import * as pty from 'node-pty';
import { LauncherDaemon } from '../electron/launcher-daemon';
import { beginCodexRemoval } from '../electron/codex-storage-lock';
import { resolveCliCapabilities } from '../electron/cli-capabilities';
import { CliSettings } from '../electron/cli-settings';
import { directoryIdentity, prepareFilePublication, readFileSnapshot } from '../electron/file-publication';
import { ProfileRoots } from '../electron/profile-roots';
import { ChildScope } from '../electron/runtime';
import { SharedWorkspace } from '../electron/shared-workspace';
import { Store } from '../electron/store';
import { TerminalIntegration } from '../electron/terminal-integration';
import { UsageLedger } from '../electron/usage-ledger';
import type { Account, Provider } from '../shared/types';
import { account } from './helpers';

async function prepareFastpathState(home: string, directory: string, entry: string, store: Store, targets: Account[]) {
  const scope = new ChildScope();
  const roots = new ProfileRoots(home, directory, entry);
  const verify = (candidate: Account) => roots.access(candidate, store.state.accounts);
  const commonSettings = new CliSettings(directory, entry);
  const workspace = new SharedWorkspace(home, directory, entry, verify);
  try {
    const versions = new Map<Provider, string | undefined>();
    for (const provider of new Set(targets.map(item => item.provider))) {
      const status = await resolveCliCapabilities(provider, home, store.state.settings, scope, { capability: 'full', cacheDirectory: directory });
      assert.equal(status.available, true, status.reason);
      versions.set(provider, status.version);
    }
    for (const target of targets) {
      const digest = workspace.settings.validate(target);
      commonSettings.prepareShared(store.state.accounts, target, verify, { version: versions.get(target.provider), selectedOnly: true, validatedDigest: digest });
      await workspace.prepare(target);
      const work = workspace.access(target);
      if (work.directory !== target.directory) workspace.settings.sync([target], target, verify, directoryIdentity(work.directory));
    }
  } finally {
    await workspace.close();
    await scope.shutdown();
  }
}

function shortTemp(t: TestContext) {
  const root = realpathSync(mkdtempSync('/tmp/rd-fp-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeFastShellCli(
  path: string,
  provider: Provider,
  email: string,
  identity: string,
  options: { probeCounterFile?: string; identityOverrideFile?: string } = {},
) {
  const versionText = provider === 'claude' ? '2.1.300 (Claude Code)' : 'codex-cli 0.100.0';
  const helpText = provider === 'claude'
    ? '--resume --session-id --print --model --tools --strict-mcp-config --mcp-config --no-session-persistence --output-format --settings --claudeai --json'
    : 'app-server resume login --no-daemon --no-alt-screen generate-json-schema --ephemeral --json --skip-git-repo-check --ignore-user-config --model --sandbox --disable';
  const countProbe = options.probeCounterFile
    ? `printf 'x\\n' >> '${options.probeCounterFile}'`
    : ':';
  const resolveIdentity = options.identityOverrideFile
    ? `_ident='${identity}'; if [ -f '${options.identityOverrideFile}' ]; then IFS= read -r _ident < '${options.identityOverrideFile}'; fi`
    : `_ident='${identity}'`;
  const script = `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '%s\\n' '${versionText}'
  exit 0
fi
if [ "$1" = "--help" ] || [ "$2" = "--help" ] || [ "$3" = "--help" ]; then
  printf '%s\\n' '${helpText}'
  exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  ${countProbe}
  ${resolveIdentity}
  if [ "$_ident" = "LOGGED_OUT" ]; then
    printf '{"loggedIn":false}\\n'
  else
    printf '{"loggedIn":true,"authMethod":"claude.ai","email":"%s","accountUuid":"%s","subscriptionType":"max"}\\n' '${email}' "$_ident"
  fi
  exit 0
fi
if [ "$1" = "app-server" ]; then
  while IFS= read -r _line; do
    case "$_line" in
      *'"method":"initialize"'*)
        printf '{"id":1,"result":{}}\\n'
        ;;
      *'"method":"account/read"'*)
        ${countProbe}
        ${resolveIdentity}
        if [ "$_ident" = "LOGGED_OUT" ]; then
          printf '{"id":2,"result":{"account":null}}\\n'
        else
          printf '{"id":2,"result":{"account":{"type":"chatgpt","email":"%s","accountId":"%s","planType":"pro"}}}\\n' '${email}' "$_ident"
        fi
        ;;
    esac
  done
  exit 0
fi
if [ "$1" = "--hold" ]; then
  printf 'READY:%s\\n' "$$"
  read -r _line
  exit 0
fi
printf 'CLAUDE_CONFIG_DIR=%s\\n' "\${CLAUDE_CONFIG_DIR:-}"
printf 'CODEX_HOME=%s\\n' "\${CODEX_HOME:-}"
printf 'ANTHROPIC_API_KEY=%s\\n' "\${ANTHROPIC_API_KEY:-}"
printf 'OPENAI_API_KEY=%s\\n' "\${OPENAI_API_KEY:-}"
printf 'CLAUDECODE=%s\\n' "\${CLAUDECODE:-}"
printf 'ELECTRON_RUN_AS_NODE=%s\\n' "\${ELECTRON_RUN_AS_NODE:-}"
printf 'SWAPDESK_LEAK=%s\\n' "\${SWAPDESK_LEAK:-}"
printf 'CLAUDE_CODE_PROCESS_WRAPPER=%s\\n' "\${CLAUDE_CODE_PROCESS_WRAPPER:-}"
printf 'CUSTOM_USER_VAR=%s\\n' "\${CUSTOM_USER_VAR:-}"
printf 'NODE_OPTIONS=%s\\n' "\${NODE_OPTIONS:-}"
printf 'SWAPDESK_NODE_OPTIONS=%s\\n' "\${SWAPDESK_NODE_OPTIONS:-}"
printf 'SWAPDESK_LAUNCH_PID=%s\\n' "\${SWAPDESK_LAUNCH_PID:-}"
printf 'PID=%s\\n' "$$"
printf 'ARGC=%s\\n' "$#"
for a in "$@"; do
  printf 'ARG=%s\\n' "$a"
done
`;
  writeFileSync(path, script, { mode: 0o700 });
}

function seedCredentials(accountRecord: Account, token = 'initial-credential') {
  const file = accountRecord.provider === 'claude' ? '.credentials.json' : 'auth.json';
  writeFileSync(join(accountRecord.directory, file), JSON.stringify({ token }), { mode: 0o600 });
}

function countProbeLines(file: string) {
  if (!existsSync(file)) return 0;
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).length;
}

function parseKv(stdout: string) {
  const fields: Record<string, string> = {};
  const args: string[] = [];
  for (const line of stdout.split('\n')) {
    if (!line) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq);
    const value = line.slice(eq + 1);
    if (key === 'ARG') args.push(value);
    else fields[key] = value;
  }
  return { fields, args };
}

function runAsync(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeout?: number }) {
  return new Promise<{ status: number | null; stdout: string; stderr: string; elapsedMs: number }>((resolveRun, rejectRun) => {
    const started = performance.now();
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectRun(new Error(`Timeout running ${command} ${args.join(' ')}: ${stderr}`));
    }, options.timeout ?? 10_000);
    child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.once('error', err => { clearTimeout(timer); rejectRun(err); });
    child.once('close', code => {
      clearTimeout(timer);
      resolveRun({ status: code, stdout, stderr, elapsedMs: performance.now() - started });
    });
  });
}

function runPtyAsync(command: string, args: string[], options: { cwd: string; env: Record<string, string> }) {
  return new Promise<{ exitCode: number; signal?: number; output: string }>((resolvePty, rejectPty) => {
    const term = pty.spawn(command, args, { cwd: options.cwd, cols: 220, rows: 30, env: options.env });
    let output = '';
    const timer = setTimeout(() => { term.kill(); rejectPty(new Error(`PTY timeout: ${output}`)); }, 10_000);
    term.onData(chunk => { output += chunk; });
    term.onExit(({ exitCode, signal }) => { clearTimeout(timer); resolvePty({ exitCode, signal, output }); });
  });
}

function sendRawSocket(socketPath: string, payload: string | Buffer): Promise<{ data: string; closed: boolean }> {
  return new Promise((resolveSock, rejectSock) => {
    const socket = createConnection(socketPath);
    let data = '';
    const timer = setTimeout(() => { socket.destroy(); rejectSock(new Error('Raw socket timeout')); }, 3000);
    socket.on('connect', () => { socket.write(payload); });
    socket.on('data', chunk => { data += chunk.toString('utf8'); });
    socket.on('error', () => { clearTimeout(timer); resolveSock({ data, closed: true }); });
    socket.on('close', () => { clearTimeout(timer); resolveSock({ data, closed: true }); });
  });
}

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

test('a terminal command stops an account whose settings differ and shares them once the difference is gone', async t => {
  const home = shortTemp(t), directory = join(home, '.swapdesk'), store = new Store(directory);
  const [first, original] = ['a', 'b'].map(name => account(home, { provider: 'claude', name, email: `${name}@example.test`, identity: `claude-id-${name}` }));
  const binary = join(home, 'fast-claude'), entry = resolve('dist-electron/launcher.cjs');
  writeFastShellCli(binary, 'claude', 'b@example.test', 'claude-id-b');
  for (const item of [first, original]) seedCredentials(item);
  store.commit({ accounts: [first, original], active: { claude: original.id }, settings: { ...store.state.settings, language: 'en', claudePath: binary } });
  const integration = new TerminalIntegration(home, directory, process.execPath, entry);
  t.after(() => integration.terminateOwned());
  await integration.install('zsh', { claude: binary });
  const file = (item: Account) => join(item.directory, 'settings.json'), read = (item: Account) => JSON.parse(readFileSync(file(item), 'utf8'));
  writeFileSync(file(first), '{"theme":"dark"}');
  await prepareFastpathState(home, directory, entry, store, [first]);
  const permissions = { deny: ['Read(./secret)'] }, mine = JSON.stringify({ theme: 'light', permissions });
  writeFileSync(file(original), mine);
  const daemon = new LauncherDaemon({ home, directory, runtime: process.execPath, entry, configFile: integration.configFile, getState: () => store.state });
  t.after(() => daemon.close());
  daemon.start();
  assert.equal(await daemon.waitReady(), true);
  const run = () => runAsync(join(integration.bin, 'swapdesk-native'), ['--dispatch', 'claude', process.execPath, entry, integration.configFile, '-p', 'hello'], { cwd: home, env: { HOME: home, PATH: '/usr/bin:/bin' } });
  for (let attempt = 0; attempt < 2; attempt++) {
    const stopped = await run();
    assert.equal(stopped.status, 1);
    assert.match(stopped.stderr, /settings \(theme\) differ from the shared settings\. Choose the values to use in Settings .*\nSwapDesk: Run the original CLI directly/);
    assert.ok(stopped.stderr.includes(file(original)));
    assert.equal(readFileSync(file(original), 'utf8'), mine);
  }
  writeFileSync(file(original), JSON.stringify({ permissions }));
  const started = await run();
  assert.equal(started.status, 0, started.stderr);
  assert.deepEqual(read(original), { permissions, theme: 'dark' });
  assert.deepEqual(read(first), { theme: 'dark' });
});
test('a terminal command cleans shared settings that an earlier version filled with another account\'s credential', async t => {
  const home = shortTemp(t), directory = join(home, '.swapdesk'), store = new Store(directory);
  const [owner, other] = ['a', 'b'].map(name => account(home, { provider: 'claude', name, email: `${name}@example.test`, identity: `claude-id-${name}` }));
  const binary = join(home, 'fast-claude'), entry = resolve('dist-electron/launcher.cjs');
  writeFastShellCli(binary, 'claude', 'b@example.test', 'claude-id-b');
  for (const item of [owner, other]) seedCredentials(item);
  store.commit({ accounts: [owner, other], active: { claude: other.id }, settings: { ...store.state.settings, language: 'en', claudePath: binary } });
  const integration = new TerminalIntegration(home, directory, process.execPath, entry);
  t.after(() => integration.terminateOwned());
  await integration.install('zsh', { claude: binary });
  await prepareFastpathState(home, directory, entry, store, [owner, other]);
  const file = (item: Account) => join(item.directory, 'settings.json'), ledger = join(directory, 'shared-profile-settings.json');
  const team = { source: { source: 'url', url: 'https://plugins.invalid/m.json', headers: { 'X-Api-Key': 'synthetic-key' } } };
  const settings = { theme: 'dark', extraKnownMarketplaces: { team } };
  writeFileSync(file(owner), JSON.stringify(settings));
  prepareFilePublication(other.directory, file(other), Buffer.from(JSON.stringify(settings)), readFileSnapshot(other.directory, file(other), true), [], entry, 'config').publish();
  const hashes = Object.fromEntries(Object.entries(settings).map(([key, value]) => [key, createHash('sha256').update(JSON.stringify(value)).digest('hex')]));
  writeFileSync(ledger, JSON.stringify({ version: 1, defaults: { claude: settings }, applied: {}, baselines: { [owner.id]: hashes, [other.id]: hashes } }));
  const daemon = new LauncherDaemon({ home, directory, runtime: process.execPath, entry, configFile: integration.configFile, getState: () => store.state });
  t.after(() => daemon.close());
  daemon.start();
  assert.equal(await daemon.waitReady(), true);
  const run = () => runAsync(join(integration.bin, 'swapdesk-native'), ['--dispatch', 'claude', process.execPath, entry, integration.configFile, '-p', 'hello'], { cwd: home, env: { HOME: home, PATH: '/usr/bin:/bin' } });
  const first = await run(), second = await run();
  for (const result of [first, second]) { assert.equal(result.status, 0, result.stderr); assert.ok(!(result.stdout + result.stderr).includes('synthetic-')); }
  assert.match(first.stderr, /Removed plugin marketplaces .*\(team\)/); assert.doesNotMatch(second.stderr, /Removed plugin marketplaces/);
  assert.ok(!readFileSync(ledger, 'utf8').includes('synthetic-'));
  assert.deepEqual(JSON.parse(readFileSync(file(other), 'utf8')), { theme: 'dark' });
  assert.deepEqual(JSON.parse(readFileSync(file(owner), 'utf8')), settings);
});

for (const args of [['-p', 'hello'], ['plugin', 'marketplace', 'list']]) test(`claude ${args.join(' ')} in a terminal first leaves the plugins folder that an earlier version shared`, async t => {
  const home = shortTemp(t), directory = join(home, '.swapdesk'), store = new Store(directory);
  const [owner, other] = ['a', 'b'].map(name => account(home, { provider: 'claude', name, email: `${name}@example.test`, identity: `claude-id-${name}` }));
  const binary = join(home, 'fast-claude'), entry = resolve('dist-electron/launcher.cjs');
  writeFastShellCli(binary, 'claude', 'b@example.test', 'claude-id-b');
  for (const item of [owner, other]) seedCredentials(item);
  store.commit({ accounts: [owner, other], active: { claude: other.id }, settings: { ...store.state.settings, language: 'en', claudePath: binary } });
  const integration = new TerminalIntegration(home, directory, process.execPath, entry);
  t.after(() => integration.terminateOwned());
  await integration.install('zsh', { claude: binary });
  await prepareFastpathState(home, directory, entry, store, [owner, other]);
  const shared = join(directory, 'workspaces/claude/plugins'), journal = join(directory, 'shared-workspace.json'), saved = JSON.parse(readFileSync(journal, 'utf8'));
  mkdirSync(shared); writeFileSync(join(shared, 'known_marketplaces.json'), JSON.stringify({ team: { source: { source: 'url', url: 'https://plugins.invalid/m.json', headers: { 'X-Api-Key': 'synthetic-key' } } } }));
  for (const item of [owner, other]) {
    symlinkSync(shared, join(item.directory, 'plugins'));
    saved.accounts[item.id].links.plugins = { target: { requested: shared, path: shared, volume: saved.roots.claude.volume, ino: String(lstatSync(shared).ino) }, hadOriginal: false, phase: 'linked' };
  }
  writeFileSync(journal, JSON.stringify(saved));
  let conversations = 0;
  const daemon = new LauncherDaemon({ home, directory, runtime: process.execPath, entry, configFile: integration.configFile, getState: () => store.state, onLaunch: () => conversations++ });
  t.after(() => daemon.close());
  daemon.start();
  assert.equal(await daemon.waitReady(), true);
  const run = () => runAsync(join(integration.bin, 'swapdesk-native'), ['--dispatch', 'claude', process.execPath, entry, integration.configFile, ...args], { cwd: home, env: { HOME: home, PATH: '/usr/bin:/bin' } });
  const first = await run(), second = await run();
  for (const result of [first, second]) { assert.equal(result.status, 0, result.stderr); assert.ok(!(result.stdout + result.stderr).includes('synthetic-')); }
  assert.match(first.stderr, /marketplaces that need credentials were not carried over.*\(team\)/); assert.doesNotMatch(second.stderr, /not carried over/);
  assert.equal(readFileSync(join(other.directory, 'plugins/known_marketplaces.json'), 'utf8'), '{}');
  assert.equal(readlinkSync(join(owner.directory, 'plugins')), shared);
  assert.equal(conversations, args[0] === '-p' ? 2 : 0);
});

test('LauncherDaemon + swapdesk-native --dispatch executes Claude and Codex in <25ms with isolated dirs, scrubbed env, and active lease/usage recording', async t => {
  const home = shortTemp(t);
  const directory = join(home, '.swapdesk');
  const store = new Store(directory);
  const claudeAccount = account(home, { provider: 'claude', name: 'Account A', email: 'a@example.test', identity: 'claude-id-a' });
  const codexAccount = account(home, { provider: 'codex', name: 'Account B', email: 'b@example.test', identity: 'codex-id-b' });
  const claudeBin = join(home, 'fast-claude');
  const codexBin = join(home, 'fast-codex');
  const claudeProbes = join(home, 'claude-probes.log');
  const codexProbes = join(home, 'codex-probes.log');
  writeFastShellCli(claudeBin, 'claude', 'a@example.test', 'claude-id-a', { probeCounterFile: claudeProbes });
  writeFastShellCli(codexBin, 'codex', 'b@example.test', 'codex-id-b', { probeCounterFile: codexProbes });
  seedCredentials(claudeAccount);
  seedCredentials(codexAccount);
  store.commit({
    accounts: [claudeAccount, codexAccount],
    active: { claude: claudeAccount.id, codex: codexAccount.id },
    settings: { ...store.state.settings, language: 'en', claudePath: claudeBin, codexPath: codexBin },
  });

  const entry = resolve('dist-electron/launcher.cjs');
  const integration = new TerminalIntegration(home, directory, process.execPath, entry);
  t.after(() => integration.terminateOwned());
  await integration.install('zsh', { claude: claudeBin, codex: codexBin });

  // Mirror Controller.init() + already-linked account workspace/settings before testing warm UDS fastpath.
  await prepareFastpathState(home, directory, entry, store, [claudeAccount, codexAccount]);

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
  await daemon.prewarmWork();
  assert.equal(countProbeLines(claudeProbes), 1, 'prewarmWork verifies Claude live identity once');
  assert.equal(countProbeLines(codexProbes), 1, 'prewarmWork verifies Codex live identity once');
  let fastpathConnections = 0;
  (daemon as unknown as { server?: { on: (ev: string, fn: () => void) => void } }).server!.on('connection', () => { fastpathConnections++; });

  const sockStat = lstatSync(daemon.socketPath);
  assert.equal(sockStat.isSocket(), true);
  assert.equal(sockStat.mode & 0o777, 0o600);
  const tokenStat = lstatSync(daemon.tokenPath);
  assert.equal(tokenStat.isFile(), true);
  assert.equal(tokenStat.mode & 0o777, 0o600);
  assert.match(readFileSync(daemon.tokenPath, 'utf8'), /^[0-9a-f]{64}$/);

  const poisonedEnv: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: '/usr/bin:/bin',
    ANTHROPIC_API_KEY: 'secret-anthropic-leak',
    OPENAI_API_KEY: 'secret-openai-leak',
    CLAUDECODE: '1',
    ELECTRON_RUN_AS_NODE: '1',
    SWAPDESK_LEAK: 'must-be-scrubbed',
    CODEX_HOME: '/wrong/codex/dir',
    CLAUDE_CONFIG_DIR: '/wrong/claude/dir',
    CLAUDE_CODE_PROCESS_WRAPPER: 'outer-wrapper',
    CUSTOM_USER_VAR: 'preserved-value',
  };

  const nativeDispatch = join(integration.bin, 'swapdesk-native');
  const dispatchClaudeWork = () => runAsync(nativeDispatch, ['--dispatch', 'claude', process.execPath, entry, integration.configFile, '-p', 'hello'], { cwd: home, env: poisonedEnv });
  const dispatchCodexWork = () => runAsync(nativeDispatch, ['--dispatch', 'codex', process.execPath, entry, integration.configFile, 'exec', 'hello'], { cwd: home, env: poisonedEnv });
  const dispatchClaudeFast = () => runAsync(nativeDispatch, ['--dispatch', 'claude', process.execPath, entry, integration.configFile, 'mcp', 'list'], { cwd: home, env: poisonedEnv });
  const dispatchCodexFast = () => runAsync(nativeDispatch, ['--dispatch', 'codex', process.execPath, entry, integration.configFile, 'login', 'status'], { cwd: home, env: poisonedEnv });

  // Warm up workspace links and SQLite ledger.
  const warmClaude = await dispatchClaudeWork();
  assert.equal(warmClaude.status, 0, warmClaude.stderr);
  const warmCodex = await dispatchCodexWork();
  assert.equal(warmCodex.status, 0, warmCodex.stderr);

  // Measure pure UDS fastpath execution latency (zero SQLite fsync contention) for Claude & Codex.
  const claudeFastTimes: number[] = [];
  for (let i = 0; i < 8; i++) {
    const res = await dispatchClaudeFast();
    assert.equal(res.status, 0, res.stderr);
    const { fields, args } = parseKv(res.stdout);
    assert.equal(fields.CLAUDE_CONFIG_DIR, claudeAccount.directory);
    assert.equal(fields.CODEX_HOME, '');
    assert.equal(fields.ANTHROPIC_API_KEY, '');
    assert.equal(fields.OPENAI_API_KEY, '');
    assert.equal(fields.CLAUDECODE, '');
    assert.equal(fields.ELECTRON_RUN_AS_NODE, '');
    assert.equal(fields.SWAPDESK_LEAK, '');
    assert.equal(fields.CLAUDE_CODE_PROCESS_WRAPPER, 'outer-wrapper');
    assert.equal(fields.CUSTOM_USER_VAR, 'preserved-value');
    assert.equal(fields.SWAPDESK_LAUNCH_PID, fields.PID);
    assert.deepEqual(args, ['mcp', 'list']);
    claudeFastTimes.push(res.elapsedMs);
  }
  const codexFastTimes: number[] = [];
  for (let i = 0; i < 8; i++) {
    const res = await dispatchCodexFast();
    assert.equal(res.status, 0, res.stderr);
    const { fields, args } = parseKv(res.stdout);
    assert.equal(fields.CODEX_HOME, codexAccount.directory);
    assert.equal(fields.CLAUDE_CONFIG_DIR, '');
    assert.equal(fields.ANTHROPIC_API_KEY, '');
    assert.equal(fields.OPENAI_API_KEY, '');
    assert.equal(fields.CLAUDECODE, '');
    assert.equal(fields.ELECTRON_RUN_AS_NODE, '');
    assert.equal(fields.SWAPDESK_LEAK, '');
    assert.equal(fields.CLAUDE_CODE_PROCESS_WRAPPER, '');
    assert.equal(fields.CUSTOM_USER_VAR, 'preserved-value');
    assert.equal(fields.SWAPDESK_LAUNCH_PID, fields.PID);
    assert.deepEqual(args, ['login', 'status']);
    codexFastTimes.push(res.elapsedMs);
  }

  // Verify full working commands (workspace + settings + UsageLedger) on the UDS fastpath.
  const claudeWorkTimes: number[] = [];
  for (let i = 0; i < 5; i++) {
    const res = await dispatchClaudeWork();
    assert.equal(res.status, 0, res.stderr);
    const { fields, args } = parseKv(res.stdout);
    assert.equal(fields.CLAUDE_CONFIG_DIR, claudeAccount.directory);
    assert.equal(fields.ANTHROPIC_API_KEY, '');
    assert.equal(fields.CUSTOM_USER_VAR, 'preserved-value');
    assert.equal(fields.SWAPDESK_LAUNCH_PID, fields.PID);
    assert.deepEqual(args, ['-p', 'hello']);
    claudeWorkTimes.push(res.elapsedMs);
  }
  const codexWorkTimes: number[] = [];
  for (let i = 0; i < 5; i++) {
    const res = await dispatchCodexWork();
    assert.equal(res.status, 0, res.stderr);
    const { fields, args } = parseKv(res.stdout);
    assert.equal(fields.CODEX_HOME, codexAccount.directory);
    assert.equal(fields.OPENAI_API_KEY, '');
    assert.equal(fields.CUSTOM_USER_VAR, 'preserved-value');
    assert.equal(fields.SWAPDESK_LAUNCH_PID, fields.PID);
    assert.deepEqual(args, ['exec', 'hello']);
    codexWorkTimes.push(res.elapsedMs);
  }

  const claudeFastMin = Math.min(...claudeFastTimes);
  const codexFastMin = Math.min(...codexFastTimes);
  const claudeFastMedian = median(claudeFastTimes);
  const codexFastMedian = median(codexFastTimes);
  const claudeWorkMedian = median(claudeWorkTimes);
  const codexWorkMedian = median(codexWorkTimes);
  t.diagnostic(`UDS fastpath latency: claude fast min=${claudeFastMin.toFixed(2)}ms median=${claudeFastMedian.toFixed(2)}ms work=${claudeWorkMedian.toFixed(2)}ms | codex fast min=${codexFastMin.toFixed(2)}ms median=${codexFastMedian.toFixed(2)}ms work=${codexWorkMedian.toFixed(2)}ms`);
  assert.ok(claudeFastMin < 25, `Expected Claude UDS fastpath <25ms, got min=${claudeFastMin.toFixed(2)}ms median=${claudeFastMedian.toFixed(2)}ms`);
  assert.ok(codexFastMin < 25, `Expected Codex UDS fastpath <25ms, got min=${codexFastMin.toFixed(2)}ms median=${codexFastMedian.toFixed(2)}ms`);
  assert.ok(claudeWorkMedian < 120, `Expected Claude working UDS fastpath median <120ms even under load, got ${claudeWorkMedian.toFixed(2)}ms`);
  assert.ok(codexWorkMedian < 120, `Expected Codex working UDS fastpath median <120ms even under load, got ${codexWorkMedian.toFixed(2)}ms`);

  // Verify installed shell shim uses --dispatch and hits the same fastpath cleanly.
  const shimRun = await runAsync(join(integration.bin, 'claude'), ['-p', 'via-shim'], { cwd: home, env: poisonedEnv });
  assert.equal(shimRun.status, 0, shimRun.stderr);
  assert.equal(parseKv(shimRun.stdout).fields.CLAUDE_CONFIG_DIR, claudeAccount.directory);
  assert.equal(fastpathConnections, 29, 'All warm-up, fastpath, working, and shim invocations must hit the UDS fastpath');
  assert.equal(countProbeLines(claudeProbes), 1, 'Unchanged credential stamp reuses verified Claude identity without re-probing');
  assert.equal(countProbeLines(codexProbes), 1, 'Unchanged credential stamp reuses verified Codex identity without re-probing');

  // Verify UsageLedger recorded executions for the working fastpath runs.
  const ledger = new UsageLedger(directory);
  try {
    assert.ok(ledger.executions().length >= 13, `Expected >=13 recorded executions, got ${ledger.executions().length}`);
  } finally {
    ledger.close();
  }

  // Verify active lease tracking while a fastpath-launched CLI stays alive.
  const held = spawn(nativeDispatch, ['--dispatch', 'claude', process.execPath, entry, integration.configFile, '--hold'], {
    cwd: home,
    env: poisonedEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => { if (held.exitCode === null) held.kill('SIGKILL'); });
  await new Promise<void>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error('Held CLI did not start')), 5000);
    held.stdout.on('data', chunk => {
      if (String(chunk).includes('READY:')) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    held.once('exit', code => { clearTimeout(timer); rejectReady(new Error(`Held CLI exited early: ${code}`)); });
  });
  assert.equal(integration.activeRuns().some(run => run.pid === held.pid && run.status === 'active'), true);
  const exited = new Promise<void>(resolveExit => held.once('exit', () => resolveExit()));
  held.stdin.end();
  await exited;
  assert.equal(integration.activeRuns().some(run => run.pid === held.pid), false);
});

test('UDS fastpath interactive PTY emits banner and native statusline / Codex footer options', async t => {
  const home = shortTemp(t);
  const directory = join(home, '.swapdesk');
  const store = new Store(directory);
  const claudeAccount = account(home, { provider: 'claude', name: 'Account A', email: 'a@example.test', identity: 'claude-id-a' });
  const codexAccount = account(home, { provider: 'codex', name: 'Account B', email: 'b@example.test', identity: 'codex-id-b' });
  const claudeBin = join(home, 'fast-claude');
  const codexBin = join(home, 'fast-codex');
  writeFastShellCli(claudeBin, 'claude', 'a@example.test', 'claude-id-a');
  writeFastShellCli(codexBin, 'codex', 'b@example.test', 'codex-id-b');
  seedCredentials(claudeAccount);
  seedCredentials(codexAccount);
  store.commit({
    accounts: [claudeAccount, codexAccount],
    active: { claude: claudeAccount.id, codex: codexAccount.id },
    settings: { ...store.state.settings, language: 'en', claudePath: claudeBin, codexPath: codexBin, accountBanner: true, unifiedStatusline: true },
  });

  const entry = resolve('dist-electron/launcher.cjs');
  const integration = new TerminalIntegration(home, directory, process.execPath, entry);
  t.after(() => integration.terminateOwned());
  await integration.install('zsh', { claude: claudeBin, codex: codexBin });

  // Mirror Controller.init() + already-linked account workspace/settings before testing warm UDS fastpath.
  await prepareFastpathState(home, directory, entry, store, [claudeAccount, codexAccount]);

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
  let fastpathConnections = 0;
  (daemon as unknown as { server?: { on: (ev: string, fn: () => void) => void } }).server!.on('connection', () => { fastpathConnections++; });

  const baseEnv = { HOME: home, PATH: '/usr/bin:/bin', TERM: 'xterm-256color' };
  const claudePty = await runPtyAsync(join(integration.bin, 'claude'), [], { cwd: home, env: baseEnv });
  assert.equal(claudePty.exitCode, 0, claudePty.output);
  assert.match(claudePty.output, /SwapDesk · Claude Code · Account A <a@example\.test>/);
  assert.match(claudePty.output, /--settings/);
  assert.match(claudePty.output, /--swapdesk-statusline/);

  const codexPty = await runPtyAsync(join(integration.bin, 'codex'), [], { cwd: home, env: baseEnv });
  assert.equal(codexPty.exitCode, 0, codexPty.output);
  assert.match(codexPty.output, /SwapDesk · Codex · Account B <b@example\.test>/);
  assert.match(codexPty.output, /tui\.status_line=/);
  assert.equal(fastpathConnections, 2);

  // Inline --settings (e.g. cmux hooks) executes directly on the UDS fastpath and merges statusLine cleanly.
  const inlineHooks = { SessionStart: [{ hooks: [{ type: 'command', command: 'cmux hooks claude session-start' }] }] };
  const inlineSettingsPty = await runPtyAsync(join(integration.bin, 'claude'), ['--settings', JSON.stringify({ hooks: inlineHooks })], { cwd: home, env: baseEnv });
  assert.equal(inlineSettingsPty.exitCode, 0, inlineSettingsPty.output);
  assert.match(inlineSettingsPty.output, /cmux hooks claude session-start/);
  assert.match(inlineSettingsPty.output, /--swapdesk-statusline/);
  assert.equal(fastpathConnections, 3);

  // File-path --settings needing a same-pid overlay falls back cleanly to launcher.cjs.
  const fileSettingsPath = join(home, 'external-settings.json');
  writeFileSync(fileSettingsPath, JSON.stringify({ hooks: inlineHooks }), { mode: 0o600 });
  const fileSettingsPty = await runPtyAsync(join(integration.bin, 'claude'), ['--settings', fileSettingsPath], { cwd: home, env: baseEnv });
  assert.equal(fileSettingsPty.exitCode, 0, fileSettingsPty.output);
  assert.match(fileSettingsPty.output, /SwapDesk · Claude Code · Account A <a@example\.test>/);
  assert.match(fileSettingsPty.output, /--settings/);
  assert.equal(fastpathConnections, 4);
});

test('UDS fastpath falls back gracefully to launcher.cjs when daemon is stopped, returns fallback, or --swapdesk-once is passed', async t => {
  const home = shortTemp(t);
  const directory = join(home, '.swapdesk');
  const store = new Store(directory);
  const claudeAccount = account(home, { provider: 'claude', name: 'Account A', email: 'a@example.test', identity: 'claude-id-a' });
  const claudeBin = join(home, 'fast-claude');
  writeFastShellCli(claudeBin, 'claude', 'a@example.test', 'claude-id-a');
  // An account set for this folder in the app is not the terminal default.
  const folderOwner = account(home, { provider: 'claude', name: 'Account B', email: 'b@example.test', identity: 'claude-id-b' });
  store.commit({
    accounts: [claudeAccount, folderOwner],
    folderAccounts: [{ cwd: home, accountId: folderOwner.id }],
    scheduleUsed: true,
    active: { claude: claudeAccount.id },
    settings: { ...store.state.settings, language: 'en', claudePath: claudeBin },
  });

  const entry = resolve('dist-electron/launcher.cjs');
  const integration = new TerminalIntegration(home, directory, process.execPath, entry);
  t.after(() => integration.terminateOwned());
  await integration.install('zsh', { claude: claudeBin });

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

  const nativeDispatch = join(integration.bin, 'swapdesk-native');
  const env: NodeJS.ProcessEnv = { HOME: home, PATH: '/usr/bin:/bin', SWAPDESK_LANGUAGE: 'en' };

  // 1. Fresh unlinked account receives { fallback: true } cleanly without concurrent mutation races,
  // initializes workspace/settings via launcher.cjs, and subsequent launches hit UDS fastpath directly.
  let connections = 0;
  const server = (daemon as unknown as { server?: { on: (ev: string, fn: () => void) => void } }).server!;
  server.on('connection', () => { connections++; });
  const freshRes = await runAsync(
    nativeDispatch,
    ['--dispatch', 'claude', process.execPath, entry, integration.configFile, '-p', 'first-unlinked'],
    { cwd: home, env },
  );
  assert.equal(freshRes.status, 0, freshRes.stderr);
  assert.equal(parseKv(freshRes.stdout).fields.CLAUDE_CONFIG_DIR, claudeAccount.directory);
  assert.equal(connections, 1);

  // 2. Simple --swapdesk-once --swapdesk-account <uuid> hits UDS fastpath directly;
  //    --swapdesk-once with --resume falls back cleanly to launcher.cjs.
  const onceRes = await runAsync(
    nativeDispatch,
    ['--dispatch', 'claude', process.execPath, entry, integration.configFile, '--swapdesk-once', '--swapdesk-account', claudeAccount.id, '-p', 'once-ok'],
    { cwd: home, env },
  );
  assert.equal(onceRes.status, 0, onceRes.stderr);
  assert.equal(connections, 2, 'Simple --swapdesk-once --swapdesk-account <uuid> uses UDS fastpath');
  assert.equal(parseKv(onceRes.stdout).fields.CLAUDE_CONFIG_DIR, claudeAccount.directory);

  // 3. Daemon returns { fallback: true } on login changes -> launcher.cjs refuses with localized error.
  const loginRes = await runAsync(
    nativeDispatch,
    ['--dispatch', 'claude', process.execPath, entry, integration.configFile, 'auth', 'login'],
    { cwd: home, env },
  );
  assert.equal(loginRes.status, 1);
  assert.match(loginRes.stderr, /Terminal login and logout were not run/);
  assert.equal(connections, 3);

  // 4. Daemon returns { fallback: true } when account auth is not connected -> launcher.cjs handles it.
  store.commit({
    accounts: [{ ...claudeAccount, auth: 'unknown' }, folderOwner],
  });
  const unverifiedRes = await runAsync(
    nativeDispatch,
    ['--dispatch', 'claude', process.execPath, entry, integration.configFile, '-p', 'fallback-auth'],
    { cwd: home, env },
  );
  assert.equal(unverifiedRes.status, 0, unverifiedRes.stderr);
  assert.equal(parseKv(unverifiedRes.stdout).fields.CLAUDE_CONFIG_DIR, claudeAccount.directory);
  assert.equal(connections, 4);

  // 5. Daemon stopped -> cleans up socket/token and falls back to launcher.cjs seamlessly.
  await daemon.close();
  assert.equal(existsSync(daemon.socketPath), false);
  assert.equal(existsSync(daemon.tokenPath), false);
  const stoppedRes = await runAsync(
    nativeDispatch,
    ['--dispatch', 'claude', process.execPath, entry, integration.configFile, '-p', 'after-stop'],
    { cwd: home, env },
  );
  assert.equal(stoppedRes.status, 0, stoppedRes.stderr);
  assert.equal(parseKv(stoppedRes.stdout).fields.CLAUDE_CONFIG_DIR, claudeAccount.directory);
});

test('a command started by launcher.cjs keeps its complete output for a slow reader that shares one pipe with its errors', async t => {
  const home = shortTemp(t), directory = join(home, '.swapdesk'), store = new Store(directory);
  const target = account(home, { provider: 'codex', email: 'a@example.test', identity: 'codex-id-a' });
  const bin = join(home, 'fast-codex'), output = join(home, 'output.txt'), started = join(home, 'started'), size = 1_000_000;
  writeFastShellCli(bin, 'codex', 'a@example.test', 'codex-id-a');
  writeFileSync(output, 'x'.repeat(size));
  // cat stops at the first write that would block, like any CLI that expects a blocking pipe.
  writeFileSync(bin, readFileSync(bin, 'utf8').replace("printf 'CLAUDE_CONFIG_DIR=", `if [ "$1" = exec ]; then : > '${started}'; exec /bin/cat '${output}'; fi\nprintf 'CLAUDE_CONFIG_DIR=`));
  store.commit({ accounts: [target], active: { codex: target.id }, settings: { ...store.state.settings, language: 'en', codexPath: bin } });
  const integration = new TerminalIntegration(home, directory, process.execPath, resolve('dist-electron/launcher.cjs'));
  t.after(() => integration.terminateOwned());
  await integration.install('zsh', { codex: bin });
  const result = await runAsync('/bin/zsh', ['-f', '-o', 'pipefail', '-c', `'${join(integration.bin, 'codex')}' exec 2>&1 | (until [ -e '${started}' ]; do sleep 0.1; done; sleep 1; wc -c)`],
    { cwd: home, env: { HOME: home, PATH: '/usr/bin:/bin', TERM: 'xterm-256color' }, timeout: 30_000 });
  assert.deepEqual({ status: result.status, size: Number(result.stdout) }, { status: 0, size });
});

test('commands started together through launcher.cjs all start on the first use of two accounts, after a settings edit and while another process saves the shared settings', async t => {
  const home = shortTemp(t), directory = join(home, '.swapdesk'), store = new Store(directory);
  const accounts = (['claude', 'codex'] as const).map(provider => account(home, { provider, email: 'a@example.test', identity: 'id-a' }));
  const [claude, codex] = accounts, providers = { claude: join(home, 'fast-claude'), codex: join(home, 'fast-codex') };
  for (const { provider } of accounts) writeFastShellCli(providers[provider], provider, 'a@example.test', 'id-a');
  store.commit({ accounts, active: { claude: claude.id, codex: codex.id }, settings: { ...store.state.settings, language: 'en', claudePath: providers.claude, codexPath: providers.codex } });
  // The app registers the folder of an account when it adds the account.
  accounts.forEach(new ProfileRoots(home, directory, resolve('dist-electron/launcher.cjs')).accessBatch(accounts));
  const integration = new TerminalIntegration(home, directory, process.execPath, resolve('dist-electron/launcher.cjs'));
  t.after(() => integration.terminateOwned());
  await integration.install('zsh', providers);
  const run = async (target: Account) => {
    const { status, stdout, stderr } = await runAsync(join(integration.bin, target.provider), ['exec', 'hello'], { cwd: home, env: { HOME: home, PATH: '/usr/bin:/bin' }, timeout: 60_000 });
    const { fields, args } = parseKv(stdout);
    return { status, stderr, args, directory: fields.CLAUDE_CONFIG_DIR || fields.CODEX_HOME };
  };
  const together = async (count: number) => {
    const targets = Array.from({ length: count }, () => accounts).flat();
    assert.deepEqual(await Promise.all(targets.map(run)), targets.map(target => ({ status: 0, stderr: '', args: ['exec', 'hello'], directory: target.directory })));
  };
  await together(5);
  const settings = join(claude.directory, 'settings.json'), config = join(codex.directory, 'config.toml');
  const read = (file: string) => existsSync(file) ? readFileSync(file, 'utf8') : '';
  writeFileSync(settings, JSON.stringify({ ...JSON.parse(read(settings) || '{}'), cleanupPeriodDays: 41 }));
  writeFileSync(config, 'personality = "friendly"\n' + read(config));
  await together(5);
  assert.equal(JSON.parse(readFileSync(join(directory, 'workspaces/claude/settings.json'), 'utf8')).cleanupPeriodDays, 41);
  assert.match(readFileSync(join(directory, 'workspaces/codex/config.toml'), 'utf8'), /personality = "friendly"/);
  const saving = openSync(join(directory, 'cli-settings.json.lock'), constants.O_RDONLY | constants.O_NONBLOCK | 0x20 /* O_EXLOCK */);
  setTimeout(() => closeSync(saving), 1_500);
  await together(1);
});

test('launcher.cjs refuses a Claude login that moved to another organization with the same email', async t => {
  const home = shortTemp(t), directory = join(home, '.swapdesk'), store = new Store(directory), bin = join(home, 'fast-claude'), organization = join(home, 'organization');
  const target = account(home, { provider: 'claude', email: 'a@example.test', identity: 'a@example.test', organization: { id: 'company', name: 'Company Team' } });
  writeFastShellCli(bin, 'claude', 'a@example.test', 'company', { identityOverrideFile: organization });
  writeFileSync(bin, readFileSync(bin, 'utf8').replace('"accountUuid"', '"orgId"'));
  store.commit({ accounts: [target], active: { claude: target.id }, settings: { ...store.state.settings, language: 'en', claudePath: bin } });
  const integration = new TerminalIntegration(home, directory, process.execPath, resolve('dist-electron/launcher.cjs'));
  t.after(() => integration.terminateOwned());
  await integration.install('zsh', { claude: bin });
  const run = () => runAsync(join(integration.bin, 'claude'), ['-p', 'hello'], { cwd: home, env: { HOME: home, PATH: '/usr/bin:/bin' }, timeout: 30_000 });
  const same = await run();
  assert.equal(same.status, 0, same.stderr); assert.deepEqual(parseKv(same.stdout).args, ['-p', 'hello']);
  writeFileSync(organization, 'personal\n');
  const other = await run();
  assert.notEqual(other.status, 0); assert.equal(other.stdout, '');
  assert.match(other.stderr, /another organization \(personal\) instead of the original one \(Company Team\)/);
});

test('launcher.cjs explains a system error like the app does, without a temporary file name', async t => {
  const home = shortTemp(t), directory = join(home, '.swapdesk'), store = new Store(directory), bin = join(home, 'fast-claude');
  const target = account(home, { provider: 'claude', email: 'a@example.test', identity: 'a@example.test' });
  writeFastShellCli(bin, 'claude', 'a@example.test', 'company');
  store.commit({ accounts: [target], active: { claude: target.id }, settings: { ...store.state.settings, language: 'en', claudePath: bin } });
  const integration = new TerminalIntegration(home, directory, process.execPath, resolve('dist-electron/launcher.cjs'));
  t.after(() => integration.terminateOwned());
  await integration.install('zsh', { claude: bin });
  const run = () => runAsync(join(integration.bin, 'claude'), ['-p', 'hello'], { cwd: home, env: { HOME: home, PATH: '/usr/bin:/bin' }, timeout: 30_000 });
  assert.equal((await run()).status, 0);
  const runs = join(directory, 'terminal-runs');
  chmodSync(runs, 0o500);
  const refused = await run().finally(() => chmodSync(runs, 0o700));
  assert.equal(refused.status, 1); assert.equal(refused.stdout, '');
  assert.equal(refused.stderr.split('\n')[0], `SwapDesk: No permission to open this file or folder. Check its permissions, then try again. Location: ${runs}`);
});

test('launcher.cjs hands the user NODE_OPTIONS to the CLI even when the app runtime itself refuses the value', async t => {
  const home = shortTemp(t), directory = join(home, '.swapdesk'), store = new Store(directory);
  const target = account(home, { provider: 'claude', email: 'a@example.test', identity: 'claude-id-a' }), bin = join(home, 'fast-claude');
  writeFastShellCli(bin, 'claude', 'a@example.test', 'claude-id-a');
  store.commit({ accounts: [target], active: { claude: target.id }, settings: { ...store.state.settings, language: 'en', claudePath: bin } });
  const integration = new TerminalIntegration(home, directory, createRequire(import.meta.url)('electron') as string, resolve('dist-electron/launcher.cjs'));
  t.after(() => integration.terminateOwned());
  await integration.install('zsh', { claude: bin });
  const run = (options: NodeJS.ProcessEnv) => runAsync(join(integration.bin, 'claude'), ['-p', 'hello', '--version'], { cwd: home, env: { HOME: home, PATH: '/usr/bin:/bin', ...options }, timeout: 30_000 });
  for (const value of ['--openssl-legacy-provider', '--use-openssl-ca --title="a b"', undefined]) {
    const result = await run(value === undefined ? { SWAPDESK_NODE_OPTIONS: '--stale' } : { NODE_OPTIONS: value });
    assert.equal(result.status, 0, result.stderr);
    const { fields, args } = parseKv(result.stdout);
    assert.deepEqual(args, ['-p', 'hello', '--version']);
    assert.equal(fields.CLAUDE_CONFIG_DIR, target.directory);
    assert.deepEqual([fields.NODE_OPTIONS, fields.SWAPDESK_NODE_OPTIONS, fields.ELECTRON_RUN_AS_NODE], [value ?? '', '', '']);
  }
});

test('a launch that stopped waiting for a stalled app is started and recorded once', async t => {
  const home = shortTemp(t), directory = join(home, '.swapdesk'), store = new Store(directory);
  const target = account(home, { provider: 'claude', email: 'a@example.test', identity: 'claude-id-a' }), bin = join(home, 'fast-claude'), entry = resolve('dist-electron/launcher.cjs');
  writeFastShellCli(bin, 'claude', 'a@example.test', 'claude-id-a');
  seedCredentials(target);
  store.commit({ accounts: [target], active: { claude: target.id }, settings: { ...store.state.settings, language: 'en', claudePath: bin } });
  const integration = new TerminalIntegration(home, directory, process.execPath, entry);
  t.after(() => integration.terminateOwned());
  await integration.install('zsh', { claude: bin });
  await prepareFastpathState(home, directory, entry, store, [target]);
  const daemon = new LauncherDaemon({ home, directory, runtime: process.execPath, entry, configFile: integration.configFile, getState: () => store.state });
  t.after(() => daemon.close());
  daemon.start();
  assert.equal(await daemon.waitReady(), true);
  await daemon.prewarmWork();
  let answered = 0;
  (daemon as unknown as { server?: { on: (ev: string, fn: () => void) => void } }).server!.on('connection', () => { answered++; });
  const launch = async (stall: number) => {
    const child = spawn(join(integration.bin, 'claude'), ['-p', 'hello'], { cwd: home, env: { HOME: home, PATH: '/usr/bin:/bin' }, stdio: 'ignore' });
    if (stall) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, stall);
    assert.equal(await new Promise(done => child.once('close', done)), 0);
    return child.pid;
  };
  const pids = [await launch(0), await launch(3_000)];
  const late = await sendRawSocket(daemon.socketPath, JSON.stringify({ v: 1, token: readFileSync(daemon.tokenPath, 'utf8'), provider: 'claude', cwd: home, argv: ['-p', 'late'], sentAt: Date.now() - 1_500,
    tty: false, stdinTty: false, stdoutTty: false, stderrTty: false, pid: process.pid, env: { PATH: '/usr/bin:/bin' }, envKeys: [] }) + '\n');
  assert.deepEqual(JSON.parse(late.data), { fallback: true });
  await daemon.close();
  assert.equal(answered, 3);
  const ledger = new UsageLedger(directory);
  try { assert.deepEqual(ledger.executions().map(row => row.process?.pid).sort(), pids.sort()); } finally { ledger.close(); }
});

test('UDS fastpath security rejects wrong tokens, non-0600 socket/token, malformed payloads, and handles overlong paths', async t => {
  const home = shortTemp(t);
  const directory = join(home, '.swapdesk');
  const store = new Store(directory);
  const claudeAccount = account(home, { provider: 'claude', name: 'Account A', email: 'a@example.test', identity: 'claude-id-a' });
  const claudeBin = join(home, 'fast-claude');
  writeFastShellCli(claudeBin, 'claude', 'a@example.test', 'claude-id-a');
  store.commit({
    accounts: [claudeAccount],
    active: { claude: claudeAccount.id },
    settings: { ...store.state.settings, language: 'en', claudePath: claudeBin },
  });

  const entry = resolve('dist-electron/launcher.cjs');
  const integration = new TerminalIntegration(home, directory, process.execPath, entry);
  t.after(() => integration.terminateOwned());
  await integration.install('zsh', { claude: claudeBin });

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

  const realToken = readFileSync(daemon.tokenPath, 'utf8');
  const nativeDispatch = join(integration.bin, 'swapdesk-native');
  const env: NodeJS.ProcessEnv = { HOME: home, PATH: '/usr/bin:/bin', SWAPDESK_LANGUAGE: 'en' };

  // 1. Direct client with wrong token gets rejected with no execution plan leaked.
  const wrongToken = '0'.repeat(64) === realToken ? '1'.repeat(64) : '0'.repeat(64);
  const badAuth = await sendRawSocket(
    daemon.socketPath,
    JSON.stringify({
      v: 1,
      token: wrongToken,
      provider: 'claude',
      cwd: home,
      argv: ['-p', 'hi'],
      sentAt: Date.now(),
      tty: false,
      stdinTty: false,
      stdoutTty: false,
      stderrTty: false,
      pid: process.pid,
      env: {},
      envKeys: [],
    }) + '\n',
  );
  assert.equal(badAuth.data, '');

  // 2. Malformed JSON & oversized payload (>256 KiB) are rejected without crashing daemon.
  assert.equal((await sendRawSocket(daemon.socketPath, '{not valid json\n')).data, '');
  assert.equal((await sendRawSocket(daemon.socketPath, 'x'.repeat(260 * 1024) + '\n')).data, '');

  // 3. Tampered launcher.token on disk -> daemon rejects wrong token and native C falls back cleanly.
  writeFileSync(daemon.tokenPath, wrongToken, { mode: 0o600 });
  const tamperedRes = await runAsync(
    nativeDispatch,
    ['--dispatch', 'claude', process.execPath, entry, integration.configFile, '-p', 'wrong-token-fallback'],
    { cwd: home, env },
  );
  assert.equal(tamperedRes.status, 0, tamperedRes.stderr);
  assert.equal(parseKv(tamperedRes.stdout).fields.CLAUDE_CONFIG_DIR, claudeAccount.directory);

  // Restore real token and verify non-0600 token file is rejected before connecting.
  writeFileSync(daemon.tokenPath, realToken, { mode: 0o600 });
  chmodSync(daemon.tokenPath, 0o644);
  let connections = 0;
  const server = (daemon as unknown as { server?: { on: (ev: string, fn: () => void) => void } }).server!;
  server.on('connection', () => { connections++; });
  const badTokenModeRes = await runAsync(
    nativeDispatch,
    ['--dispatch', 'claude', process.execPath, entry, integration.configFile, '-p', 'bad-token-mode'],
    { cwd: home, env },
  );
  assert.equal(badTokenModeRes.status, 0, badTokenModeRes.stderr);
  assert.equal(connections, 0, 'Non-0600 token file must be rejected before connecting');

  // Restore token mode, weaken socket mode to 0o666 -> must be rejected before connecting!
  chmodSync(daemon.tokenPath, 0o600);
  chmodSync(daemon.socketPath, 0o666);
  const badSockModeRes = await runAsync(
    nativeDispatch,
    ['--dispatch', 'claude', process.execPath, entry, integration.configFile, '-p', 'bad-sock-mode'],
    { cwd: home, env },
  );
  assert.equal(badSockModeRes.status, 0, badSockModeRes.stderr);
  assert.equal(connections, 0, 'Non-0600 socket must be rejected before connecting');

  // Restore socket mode to 0o600 -> daemon is still healthy and immediately serves UDS fastpath!
  chmodSync(daemon.socketPath, 0o600);
  const healthyRes = await runAsync(
    nativeDispatch,
    ['--dispatch', 'claude', process.execPath, entry, integration.configFile, '-p', 'recovered'],
    { cwd: home, env },
  );
  assert.equal(healthyRes.status, 0, healthyRes.stderr);
  assert.equal(connections, 1);

  // 4. Overlong directory path exceeding macOS AF_UNIX 104-byte sun_path fails gracefully without throwing.
  const longDir = join(home, 'a'.repeat(50), 'b'.repeat(50), '.swapdesk');
  mkdirSync(longDir, { recursive: true, mode: 0o700 });
  const longDaemon = new LauncherDaemon({
    home,
    directory: longDir,
    runtime: process.execPath,
    entry,
    configFile: join(longDir, 'terminal.json'),
    getState: () => store.state,
  });
  longDaemon.start();
  assert.equal(await longDaemon.waitReady(), false);
  assert.match(String(longDaemon.failure), /경로가 너무 깁니다/);
  assert.equal(existsSync(longDaemon.socketPath), false);
  assert.equal(existsSync(longDaemon.tokenPath), false);
  await longDaemon.close();
});

test('UDS fastpath fails closed on credential swap and Keychain drift, and close() drains in-flight requests', async t => {
  const home = shortTemp(t);
  const directory = join(home, '.swapdesk');
  const store = new Store(directory);
  const claudeAccount = account(home, { provider: 'claude', name: 'Account A', email: 'a@example.test', identity: 'claude-id-a' });
  const codexAccount = account(home, { provider: 'codex', name: 'Account B', email: 'b@example.test', identity: 'codex-id-b' });
  const claudeBin = join(home, 'fast-claude');
  const codexBin = join(home, 'fast-codex');
  const claudeProbes = join(home, 'claude-probes.log');
  const codexProbes = join(home, 'codex-probes.log');
  const claudeOverride = join(home, 'claude-identity.txt');
  const codexOverride = join(home, 'codex-identity.txt');
  writeFastShellCli(claudeBin, 'claude', 'a@example.test', 'claude-id-a', {
    probeCounterFile: claudeProbes,
    identityOverrideFile: claudeOverride,
  });
  writeFastShellCli(codexBin, 'codex', 'b@example.test', 'codex-id-b', {
    probeCounterFile: codexProbes,
    identityOverrideFile: codexOverride,
  });
  seedCredentials(claudeAccount, 'cred-v1');
  seedCredentials(codexAccount, 'cred-v1');
  store.commit({
    accounts: [claudeAccount, codexAccount],
    active: { claude: claudeAccount.id, codex: codexAccount.id },
    settings: { ...store.state.settings, language: 'en', claudePath: claudeBin, codexPath: codexBin },
  });

  const entry = resolve('dist-electron/launcher.cjs');
  const integration = new TerminalIntegration(home, directory, process.execPath, entry);
  t.after(() => integration.terminateOwned());
  await integration.install('zsh', { claude: claudeBin, codex: codexBin });
  await prepareFastpathState(home, directory, entry, store, [claudeAccount, codexAccount]);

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

  const nativeDispatch = join(integration.bin, 'swapdesk-native');
  const env: NodeJS.ProcessEnv = { HOME: home, PATH: '/usr/bin:/bin', SWAPDESK_LANGUAGE: 'en' };

  // 1. Warm up file-backed identity cache: 1st call probes, 2nd call hits credential stamp cache.
  assert.equal((await runAsync(nativeDispatch, ['--dispatch', 'claude', process.execPath, entry, integration.configFile, '-p', 'warm-1'], { cwd: home, env })).status, 0);
  assert.equal((await runAsync(nativeDispatch, ['--dispatch', 'claude', process.execPath, entry, integration.configFile, '-p', 'warm-2'], { cwd: home, env })).status, 0);
  assert.equal(countProbeLines(claudeProbes), 1);

  assert.equal((await runAsync(nativeDispatch, ['--dispatch', 'codex', process.execPath, entry, integration.configFile, 'exec', 'warm-1'], { cwd: home, env })).status, 0);
  assert.equal((await runAsync(nativeDispatch, ['--dispatch', 'codex', process.execPath, entry, integration.configFile, 'exec', 'warm-2'], { cwd: home, env })).status, 0);
  assert.equal(countProbeLines(codexProbes), 1);

  // 2. Swapping credential files on disk immediately invalidates the stamp cache and fails closed.
  writeFileSync(claudeOverride, 'swapped-claude-id\n');
  seedCredentials(claudeAccount, 'cred-v2-swapped');
  const swappedClaude = await runAsync(nativeDispatch, ['--dispatch', 'claude', process.execPath, entry, integration.configFile, '-p', 'must-fail'], { cwd: home, env });
  assert.equal(swappedClaude.status, 1, 'Swapped Claude credentials must fail closed');
  assert.doesNotMatch(swappedClaude.stdout, /CLAUDE_CONFIG_DIR=/);
  assert.match(swappedClaude.stderr, /Run the original CLI directly:/);

  writeFileSync(codexOverride, 'LOGGED_OUT\n');
  seedCredentials(codexAccount, 'cred-v2-logged-out');
  const loggedOutCodex = await runAsync(nativeDispatch, ['--dispatch', 'codex', process.execPath, entry, integration.configFile, 'exec', 'must-fail'], { cwd: home, env });
  assert.equal(loggedOutCodex.status, 1, 'Logged-out Codex credentials must fail closed');
  assert.doesNotMatch(loggedOutCodex.stdout, /CODEX_HOME=/);

  // 3. Keychain-backed Claude account (.credentials.json absent) NEVER bypasses live verification.
  rmSync(claudeOverride);
  rmSync(join(claudeAccount.directory, '.credentials.json'));
  const beforeKeychainProbes = countProbeLines(claudeProbes);
  const kc1 = await runAsync(nativeDispatch, ['--dispatch', 'claude', process.execPath, entry, integration.configFile, '-p', 'keychain-1'], { cwd: home, env });
  assert.equal(kc1.status, 0, kc1.stderr);
  const kc2 = await runAsync(nativeDispatch, ['--dispatch', 'claude', process.execPath, entry, integration.configFile, '-p', 'keychain-2'], { cwd: home, env });
  assert.equal(kc2.status, 0, kc2.stderr);
  assert.ok(countProbeLines(claudeProbes) >= beforeKeychainProbes + 2, 'Keychain-backed Claude must run live verification on every launch');

  writeFileSync(claudeOverride, 'keychain-mismatch\n');
  const kcFail = await runAsync(nativeDispatch, ['--dispatch', 'claude', process.execPath, entry, integration.configFile, '-p', 'keychain-mismatch'], { cwd: home, env });
  assert.equal(kcFail.status, 1, 'Keychain identity drift must fail closed');
  assert.doesNotMatch(kcFail.stdout, /CLAUDE_CONFIG_DIR=/);

  // 4. Codex cleanup lock forces UDS fastpath to fall back so launcher waits for cleanup instead of racing.
  rmSync(codexOverride);
  seedCredentials(codexAccount, 'cred-v3-valid');
  const releaseCleanup = beginCodexRemoval(directory);
  assert.ok(releaseCleanup, 'beginCodexRemoval must acquire exclusive cleanup lock');
  let cleanupReleased = false;
  const releaseOnce = () => {
    if (!cleanupReleased) {
      cleanupReleased = true;
      releaseCleanup();
    }
  };
  const delayedRelease = setTimeout(releaseOnce, 120);
  let lockedCodex: Awaited<ReturnType<typeof runAsync>>;
  try {
    const started = performance.now();
    lockedCodex = await runAsync(nativeDispatch, ['--dispatch', 'codex', process.execPath, entry, integration.configFile, 'exec', 'after-cleanup'], { cwd: home, env });
    assert.equal(lockedCodex.status, 0, lockedCodex.stderr);
    assert.ok(performance.now() - started >= 100, 'Codex launch must wait for active cleanup lock instead of fastpath EXEC');
  } finally {
    clearTimeout(delayedRelease);
    releaseOnce();
  }

  // 5. daemon.close() waits for active in-flight tasks to settle before resolving.
  let releaseInFlight!: () => void;
  let settled = false;
  const gate = new Promise<void>(resolveGate => { releaseInFlight = resolveGate; }).then(() => { settled = true; });
  (daemon as unknown as { inFlight: Set<Promise<void>> }).inFlight.add(gate);
  const closing = daemon.close();
  await new Promise(resolveWait => setTimeout(resolveWait, 25));
  assert.equal(settled, false);
  let closeResolved = false;
  void closing.then(() => { closeResolved = true; });
  await new Promise(resolveWait => setTimeout(resolveWait, 10));
  assert.equal(closeResolved, false, 'close() must wait for inFlight tasks before completing');
  releaseInFlight();
  await closing;
  assert.equal(settled, true);
  assert.equal(closeResolved, true);
});

test('a launch whose records cannot be saved still starts and says so the same way with and without the UDS fastpath, but one without its account environment does not start', async t => {
  const home = shortTemp(t), directory = join(home, '.swapdesk'), store = new Store(directory), binary = join(home, 'fast-claude');
  const claudeAccount = account(home, { provider: 'claude', name: 'Account A', email: 'a@example.test', identity: 'claude-id-a' });
  writeFastShellCli(binary, 'claude', 'a@example.test', 'claude-id-a');
  seedCredentials(claudeAccount);
  store.commit({ accounts: [claudeAccount], active: { claude: claudeAccount.id }, settings: { ...store.state.settings, language: 'en', claudePath: binary, accountBanner: false } });
  const entry = resolve('dist-electron/launcher.cjs'), integration = new TerminalIntegration(home, directory, process.execPath, entry);
  t.after(() => integration.terminateOwned());
  await integration.install('zsh', { claude: binary });
  await prepareFastpathState(home, directory, entry, store, [claudeAccount]);
  const unsavedStarts: string[] = [];
  const daemon = new LauncherDaemon({ home, directory, runtime: process.execPath, entry, configFile: integration.configFile, getState: () => store.state, onUnsavedStart: (value, error) => unsavedStarts.push(`${value.id}: ${(error as Error).message}`) });
  t.after(() => daemon.close());
  daemon.start();
  assert.equal(await daemon.waitReady(), true);
  await daemon.prewarmWork();
  const env = { HOME: home, PATH: '/usr/bin:/bin', TERM: 'xterm-256color' }, shim = join(integration.bin, 'claude');
  const work = async () => { const result = await runAsync(shim, ['-p', 'private-prompt'], { cwd: home, env }); assert.equal(result.status, 0, result.stderr); assert.equal(parseKv(result.stdout).fields.CLAUDE_CONFIG_DIR, claudeAccount.directory); return result.stderr; };
  const interactive = async () => { const result = await runPtyAsync(shim, [], { cwd: home, env }); assert.deepEqual([result.exitCode, result.signal], [0, 0], result.output); assert.match(result.output, /CLAUDE_CONFIG_DIR/); return result.output.split(/\r?\n/).filter(line => line.startsWith('SwapDesk:')); };
  const queue = join(directory, 'usage-starts.json'), queued = () => existsSync(queue) ? JSON.parse(readFileSync(queue, 'utf8')) as { accountId: string }[] : [];
  const file = join(directory, 'usage.sqlite'), records = join(directory, 'external-sessions');
  writeFileSync(join(directory, 'devices.json'), JSON.stringify({ enabled: true }), { mode: 0o600 });
  let connections = 0;
  (daemon as unknown as { server: { on: (event: string, listener: () => void) => void } }).server.on('connection', () => { connections++; });

  assert.equal(await work(), ''); assert.deepEqual(await interactive(), []); assert.ok(readdirSync(records).length);
  const ledger = new UsageLedger(directory), recorded = ledger.executions().length;
  ledger.db.exec('BEGIN IMMEDIATE');
  const settled = () => Promise.all((daemon as unknown as { inFlight: Set<Promise<void>> }).inFlight);
  try {
    assert.equal(await work(), ''); await settled();
    assert.deepEqual(queued().map(item => item.accountId), [claudeAccount.id]); assert.deepEqual(unsavedStarts, []);
    chmodSync(queue, 0o644); assert.equal(await work(), ''); await settled(); chmodSync(queue, 0o600);
    assert.deepEqual(unsavedStarts, [`${claudeAccount.id}: 터미널 실행 이력의 임시 저장 파일을 확인하세요.`]);
    assert.deepEqual(await Promise.all(Array.from({ length: 8 }, work)), Array(8).fill('')); await settled();
    assert.equal(queued().length, 9); assert.equal(unsavedStarts.length, 1);
  } finally { ledger.db.exec('ROLLBACK'); }
  assert.equal(ledger.executions().length, recorded); ledger.close();

  const observe = async () => {
    chmodSync(records, 0o500);
    const unrecorded = await interactive();
    chmodSync(records, 0o700); linkSync(file, `${file}.link`);
    const unsaved = await work();
    unlinkSync(`${file}.link`);
    return { unrecorded, unsaved };
  };
  const fast = await observe();
  assert.deepEqual(fast.unrecorded, ['SwapDesk: Could not record this work, so the device view will not show it. (work record error EACCES)']);
  assert.match(fast.unsaved, /^SwapDesk: Could not save execution history\. .*\nSwapDesk: execution history error UNKNOWN\n$/);
  assert.equal(connections, 14);

  // A missing or leftover profile variable would start the CLI under another account.
  const fixtures = join(home, 'native'), foreign = { ...env, CODEX_HOME: '/another/profile' };
  mkdirSync(fixtures); copyFileSync(join(integration.bin, 'swapdesk-native'), join(fixtures, 'installed'));
  writeFileSync(join(fixtures, 'cli-option-values.h'), Object.keys(JSON.parse(readFileSync(resolve('electron/cli-option-values.json'), 'utf8'))).map(name => `static const char *const ${name}Options[]={NULL};`).join('\n'));
  for (const [call, parameters, values, variable] of [['setenv', 'const char *name, const char *value, int replace', 'name, value, replace', 'CLAUDE_CONFIG_DIR'], ['unsetenv', 'const char *name', 'name', 'CODEX_HOME']]) {
    const source = join(fixtures, `${call}.c`), helper = join(integration.bin, 'swapdesk-native');
    writeFileSync(source, `#include <errno.h>\n#include <stdlib.h>\n#include <string.h>
static int fixture_${call}(${parameters}) { if (!strcmp(name, "${variable}")) { errno = ENOMEM; return -1; } return ${call}(${values}); }
#define ${call} fixture_${call}\n#include ${JSON.stringify(resolve('native/cli-exec.c'))}\n`);
    const compiled = await runAsync('/usr/bin/xcrun', ['clang', '-I', fixtures, source, '-o', helper], { cwd: home, env: process.env, timeout: 60_000 });
    assert.equal(compiled.status, 0, compiled.stderr);
    const refused = await runAsync(helper, ['--dispatch', 'claude', process.execPath, entry, integration.configFile, '-p', 'hello'], { cwd: home, env: foreign });
    assert.equal(refused.status, 126, refused.stderr); assert.equal(refused.stdout, '');
    assert.equal(refused.stderr, 'SwapDesk: could not prepare the selected account environment: Cannot allocate memory. Nothing was started.\n');
  }
  assert.equal(connections, 16);
  // As the app does. macOS kills a signed executable whose file was rewritten in place after a run.
  renameSync(join(fixtures, 'installed'), join(integration.bin, 'swapdesk-native'));
  await daemon.close();
  assert.deepEqual(await observe(), fast);
  assert.equal(connections, 16);
});
