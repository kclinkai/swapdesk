import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import * as pty from 'node-pty';
import { LauncherDaemon } from '../electron/launcher-daemon';
import { beginCodexRemoval } from '../electron/codex-storage-lock';
import { resolveCliCapabilities } from '../electron/cli-capabilities';
import { CliSettings } from '../electron/cli-settings';
import { directoryIdentity } from '../electron/file-publication';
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
  return new Promise<{ exitCode: number; output: string }>((resolvePty, rejectPty) => {
    const term = pty.spawn(command, args, { cwd: options.cwd, cols: 220, rows: 30, env: options.env });
    let output = '';
    const timer = setTimeout(() => { term.kill(); rejectPty(new Error(`PTY timeout: ${output}`)); }, 10_000);
    term.onData(chunk => { output += chunk; });
    term.onExit(({ exitCode }) => { clearTimeout(timer); resolvePty({ exitCode, output }); });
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
    accounts: [{ ...claudeAccount, auth: 'unknown' }],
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
  assert.match(swappedClaude.stderr, /Run default CLI directly:/);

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
