import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync, readFileSync, existsSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import * as pty from 'node-pty';
import { Store, emptyState } from '../electron/store';
import { Providers } from '../electron/providers';
import { ProfileRoots } from '../electron/profile-roots';
import { Sessions } from '../electron/sessions';
import { SharedWorkspace } from '../electron/shared-workspace';
import { findCli, run, accountEnv } from '../electron/runtime';
import { presentation } from '../electron/cli-presentation';
import { directoryIdentity } from '../electron/file-publication';
import { blankUsage } from '../electron/domain';
import type { Account, ManagedSession } from '../shared/types';
import { nativeIdentityWrapper } from './native-identity-wrapper';
import { argument, resolveNativeTarget, selectNativeExecutable } from './native-target.mjs';

const invocation = process.argv.slice(2);
if (['--app-executable', '--launcher', '--worker', '--native-dir', '--design-bundle'].some(flag => argument(invocation, flag)) || process.env.SWAPDESK_APP) {
  const target = await resolveNativeTarget(invocation);
  if (!target.packaged) throw new Error('Explicit packaged Claude mode requires the package executable and entries.');
  const { packagedClaudeSmoke } = await import('./claude-package-smoke');
  await packagedClaudeSmoke(target, invocation);
} else {
const target = await resolveNativeTarget([]);
const requested = argument(invocation, '--claude-binary');
if (requested && !isAbsolute(requested)) throw new Error('--claude-binary must be an absolute native executable');
const selectedNative = selectNativeExecutable(requested ?? findCli('claude', homedir(), emptyState().settings)), binary = selectedNative.path;
const nativeInput = () => { const path = realpathSync(binary), stat = statSync(path); return { path, dev: stat.dev, ino: stat.ino, bytes: stat.size, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') }; };
const nativeBefore = nativeInput();

/** Move a conversation between two owned accounts with Claude's account dialog switched on. */
async function switchAccounts(home: string, launcher: string, version: string) {
  const project = join(home, 'project'), id = randomUUID(), marker = 'Conversation started by the first account', dialog = 'belongstoanotheraccount';
  mkdirSync(project, { recursive: true });
  // These server flags enable the dialog. The CLI ignores them when telemetry or nonessential traffic is disabled,
  // so a sandbox blocks every remote connection and the system keychain instead.
  const flags = { tengu_serene_hammock: true, tengu_gleaming_frog: true }, now = Date.now();
  const isolation = `(version 1)(allow default)(deny network-outbound (remote ip "*:*"))(allow network-outbound (remote ip "localhost:*"))(deny process-exec (literal "/usr/bin/security") (literal "/usr/bin/open"))(deny file-read* file-write* (subpath ${JSON.stringify(join(homedir(), 'Library/Keychains'))}))`;
  const accounts = ['first', 'second'].map((label): Account => {
    const directory = join(home, `.claude-${label}`), email = `${label}@example.test`, accountUuid = randomUUID(), organizationUuid = randomUUID();
    mkdirSync(directory);
    writeFileSync(join(directory, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, lastOnboardingVersion: version.split(' ')[0], theme: 'dark', oauthAccount: { accountUuid, emailAddress: email, organizationUuid }, projects: { [project]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } }, cachedFeatureFlags: flags, cachedFeatureFlagsAt: now, cachedGrowthBookFeatures: flags, cachedGrowthBookFeaturesAt: now }));
    writeFileSync(join(directory, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'offline-fixture-not-a-credential', refreshToken: 'offline-fixture-not-a-credential', expiresAt: now + 3600000, scopes: ['user:inference', 'user:profile'], subscriptionType: 'max', rateLimitTier: 'default_claude_max_5x', accountUuid, organizationUuid } }), { mode: 0o600 });
    writeFileSync(join(directory, 'settings.json'), JSON.stringify({ disableAllHooks: true, tui: 'default' }));
    return { id: randomUUID(), provider: 'claude', name: label, slug: label, directory, owned: true, email, identity: accountUuid, plan: 'max', auth: 'connected', subscription: true, createdAt: now, renewalAt: null, manualCredits: [], usage: blankUsage(), schedule: { enabled: false, model: 'haiku', nextRunAt: null, lastRunAt: null, lastWindow: null, state: 'off' } };
  });
  const [first, second] = accounts, owner = JSON.parse(readFileSync(join(first.directory, '.claude.json'), 'utf8')).oauthAccount;
  const folder = join(first.directory, 'projects', project.replace(/[^a-zA-Z0-9]/g, '-')), userId = randomUUID(); mkdirSync(folder, { recursive: true });
  const common = { sessionId: id, cwd: project, isSidechain: false, userType: 'external', version: version.split(' ')[0], timestamp: new Date().toISOString() };
  writeFileSync(join(folder, `${id}.jsonl`), [
    { type: 'session-owner', accountUuid: owner.accountUuid, organizationUuid: owner.organizationUuid, via: 'login', sessionId: id },
    { ...common, type: 'user', uuid: userId, parentUuid: null, message: { role: 'user', content: 'Synthetic previous question' } },
    { ...common, type: 'assistant', uuid: randomUUID(), parentUuid: userId, message: { id: 'fixture-message', type: 'message', role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'text', text: marker }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  const store = new Store(join(home, 'app')), session: ManagedSession = { id: randomUUID(), kind: 'work', provider: 'claude', accountId: first.id, name: 'Moved conversation', cwd: project, nativeId: id, transcript: null, hasInput: true, state: 'stopped', startedAt: now };
  Object.assign(store.state.settings, { claudePath: nativeIdentityWrapper(home, selectedNative, accounts), unifiedStatusline: false, accountBanner: false });
  store.state.accounts.push(...accounts); store.state.sessions.push(session); store.save();
  const roots = new ProfileRoots(home, store.directory, launcher), access = (account: Account) => roots.access(account, store.state.accounts);
  let screen = '';
  const shown = () => stripVTControlCharacters(screen).replace(/\s/g, '');
  const open: typeof pty.spawn = (command, args, options) => {
    screen = '';
    const { DISABLE_TELEMETRY: _, ...inherited } = options.env!;
    const env = { ...inherited, HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1', NO_PROXY: '', DISABLE_AUTOUPDATER: '1' };
    return pty.spawn('/usr/bin/sandbox-exec', ['-p', isolation, command, ...args as string[], '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'], { ...options, env });
  };
  const until = async (check: () => boolean, message: string) => {
    for (const deadline = Date.now() + 30000; !check(); await delay(100)) if (Date.now() >= deadline) throw new Error(`${message}\n${stripVTControlCharacters(screen).slice(-4000)}`);
  };
  const conversation = async (label: string) => {
    await until(() => shown().includes(dialog) || shown().includes('forshortcuts'), `${label} did not reach the Claude prompt`);
    await delay(500);
    assert.ok(!shown().includes(dialog), `${label} stopped at the Claude account dialog`);
    assert.ok(shown().includes(marker.replace(/\s/g, '')), `${label} did not show the original conversation`);
    assert.equal(session.nativeId, id);
  };
  const sessions = new Sessions(store, new Providers(home, () => store.state.settings, access), event => {
    if (event.type === 'terminal') { screen += event.data; if (event.data.includes('\x1b[6n')) sessions.input(event.id, '\x1b[1;1R'); }
  }, () => {}, () => {}, undefined, open, undefined, new SharedWorkspace(home, store.directory, launcher, access));
  try {
    await sessions.restart(session.id); await conversation('The first account');
    let reason: string | undefined, preview!: Awaited<ReturnType<typeof sessions.switchPreview>>;
    for (const deadline = Date.now() + 10000; ; await delay(250)) {
      await sessions.poll(); preview = await sessions.switchPreview(second, [session.id]); reason = preview.sessions[0].reason;
      if (!reason) break;
      if (Date.now() >= deadline) throw new Error(`The conversation could not be switched: ${reason}`);
    }
    assert.equal((await sessions.switchExecute(preview.id, preview.revision))?.status, 'complete');
    await conversation('The switched account');
    await sessions.stop(session.id); await sessions.restart(session.id); await conversation('Reconnecting the switched account');
    await sessions.stop(session.id);
    // The same resume without SwapDesk's approval must still ask, or the checks above prove nothing.
    const typed = open(binary, ['--resume', session.transcript!], { name: 'xterm-256color', cols: 120, rows: 32, cwd: project, env: accountEnv(second, binary, home) });
    const exited = new Promise<void>(done => typed.onExit(() => done()));
    typed.onData(data => { screen += data; if (data.includes('\x1b[6n')) typed.write('\x1b[1;1R'); });
    try { await until(() => shown().includes(dialog), 'Claude did not show its account dialog for a resume typed by the user. Check the server flag names for this version.'); }
    finally { typed.kill('SIGTERM'); await exited; }
  } finally { await sessions.shutdown(); }
  return { sameIdAfterSwitch: true, sameIdAfterReconnect: true, typedResumeStillAsks: true };
}

const root = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-native-claude-'))), profile = join(root, '.claude-native-offline'), project = join(root, 'project');
mkdirSync(profile); mkdirSync(project);
try {
const versionEnv = { PATH: `${dirname(binary)}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: process.env.HOME, CLAUDE_CONFIG_DIR: profile, TMPDIR: root, HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1', NO_PROXY: '', DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
const version = (await run(binary, ['--version'], versionEnv, { cwd: project })).stdout.trim();
const store = new Store(join(root, 'app')); store.state.settings.claudePath = binary; store.state.settings.unifiedStatusline = false; store.state.settings.accountBanner = false;
const shared = invocation.includes('--shared-workspace'); if (shared) store.state.settings.unifiedStatusline = true;
const a: Account = { id: randomUUID(), provider: 'claude', name: 'Native offline', slug: 'native-offline', directory: profile, owned: true, email: 'fixture@example.test', identity: 'fixture@example.test', plan: 'max', auth: 'connected', subscription: true, createdAt: Date.now(), renewalAt: null, manualCredits: [], usage: blankUsage(), schedule: { enabled: false, model: 'haiku', nextRunAt: null, lastRunAt: null, lastWindow: null, state: 'off' } };
const config = JSON.stringify({ hasCompletedOnboarding: true, lastOnboardingVersion: version.split(' ')[0], oauthAccount: { accountUuid: randomUUID(), emailAddress: a.email, organizationUuid: randomUUID() }, theme: 'dark', projects: { [project]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } });
writeFileSync(join(profile, '.claude.json'), config);
const credentials = JSON.stringify({ claudeAiOauth: { accessToken: 'offline-fixture-not-a-credential', refreshToken: 'offline-fixture-not-a-credential', expiresAt: Date.now() + 3600000, scopes: ['user:inference', 'user:profile'], subscriptionType: 'max', rateLimitTier: 'default_claude_max_5x' } });
writeFileSync(join(profile, '.credentials.json'), credentials, { mode: 0o600 });
writeFileSync(join(profile, 'settings.json'), JSON.stringify({ disableAllHooks: !shared, tui: 'default' }));
const id = randomUUID(), userId = randomUUID(), folder = join(profile, 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'));
mkdirSync(folder, { recursive: true }); const path = join(folder, `${id}.jsonl`);
const common = { sessionId: id, cwd: project, isSidechain: false, userType: 'external', version: version.split(' ')[0], timestamp: new Date().toISOString() };
const marker = 'Preserved offline Claude conversation';
const bytes = [
  { ...common, type: 'user', uuid: userId, parentUuid: null, message: { role: 'user', content: 'Synthetic previous question' } },
  { ...common, type: 'assistant', uuid: randomUUID(), parentUuid: userId, message: { id: 'fixture-message', type: 'message', role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'text', text: marker }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
].map(row => JSON.stringify(row)).join('\n') + '\n'; writeFileSync(path, bytes);
const saved: ManagedSession = { id: randomUUID(), kind: 'work', provider: 'claude', accountId: a.id, name: 'Restored original', cwd: project, nativeId: id, transcript: null, hasInput: true, state: 'stopped', startedAt: Date.now() };
store.state.accounts.push(a); store.state.sessions.push(saved); store.save();
const restored = new Store(store.directory), session = restored.state.sessions[0];
restored.state.settings.claudePath = nativeIdentityWrapper(root, selectedNative, restored.state.accounts);
let spawns = 0, output = '', argsSeen: string[] = [];
const nativeHookRuns: { label: string; binary: string; cwd: string; argv: string[]; exitCode: number; sentinelWritten: boolean }[] = [];
const roots = new ProfileRoots(root, restored.directory, target.launcher);
const workspace = shared ? new SharedWorkspace(root, restored.directory, target.launcher, a => roots.access(a, restored.state.accounts)) : undefined;
if (workspace) { const work = await workspace.prepare(a); workspace.settings.sync(restored.state.accounts, a, value => roots.access(value, restored.state.accounts), directoryIdentity(work.directory)); }
const workingPath = workspace ? realpathSync(path) : path;
const sessions = new Sessions(restored, new Providers(root, () => restored.state.settings, a => roots.access(a, restored.state.accounts)), event => {
  if (event.type === 'terminal') { output += event.data; if (event.data.includes('\x1b[6n')) sessions.input(event.id, '\x1b[1;1R'); }
}, () => {}, () => {}, undefined, (command, args, options) => {
  assert.ok(Array.isArray(args), 'macOS native PTY launches require an argument array');
  spawns++; argsSeen = args;
  return pty.spawn(command, [...args, '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'], { ...options, env: { ...options.env, HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1', NO_PROXY: '', DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } });
}, undefined, workspace);
try {
  for (const label of ['control', 'wrapped']) {
    const hookMarker = join(root, `${label}-session-start`), quotedMarker = "'" + hookMarker.replace(/'/g, "'\\''") + "'";
    const settings = { disableAllHooks: false, hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `/usr/bin/touch ${quotedMarker}` }] }] } };
    const args = ['--resume', '--settings', JSON.stringify(settings), '--init-only', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--setting-sources', ''];
    const launch = label === 'wrapped' ? presentation(a, [a], { unifiedStatusline: true, accountBanner: false }, args, true, process.execPath, resolve('dist-electron')).args : args;
    const env = { ...accountEnv(a, binary, root), HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1', NO_PROXY: '', DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
    const result = await run(binary, launch, env, { cwd: project, timeout: 8000 });
    const evidence = { label, binary, cwd: project, argv: launch, exitCode: result.code, sentinelWritten: existsSync(hookMarker) };
    nativeHookRuns.push(evidence); console.log(JSON.stringify({ phase: 'picker-hook', ...evidence }));
    assert.equal(result.code, 0, `${label} picker init-only must exit successfully`); assert.ok(evidence.sentinelWritten, `${label} picker must preserve the caller SessionStart hook`);
  }
  sessions.resize(session.id, 180, 35);
  await sessions.restart(session.id);
  const deadline = Date.now() + 20000;
  while (!stripVTControlCharacters(output).replace(/\s/g, '').includes(marker.replace(/\s/g, ''))) { assert.ok(Date.now() < deadline, 'Native TUI did not display the original conversation'); await delay(100); }
  if (shared) while (!/Context100%left[\s\S]*Nativeoffline</.test(stripVTControlCharacters(output).replace(/\s/g, ''))) {
    if (Date.now() >= deadline) {
      const evidence=argument(invocation,'--evidence-root');
      if(evidence){mkdirSync(evidence,{recursive:true});writeFileSync(join(evidence,'owned-footer-output.txt'),stripVTControlCharacters(output));writeFileSync(join(evidence,'owned-footer-args.json'),JSON.stringify({args:argsSeen,settings:JSON.parse(readFileSync(join(profile,'settings.json'),'utf8'))},null,2));}
      throw new Error('Native Claude did not render the SwapDesk statusline');
    }
    await delay(100);
  }
  assert.equal(session.nativeId, id); assert.equal(session.transcript, workingPath); assert.ok(argsSeen.includes(workingPath)); assert.ok(!argsSeen.includes('--session-id'));
  await sessions.stop(session.id);
  assert.ok(readFileSync(path, 'utf8').startsWith(bytes)); assert.equal(readFileSync(join(profile, '.credentials.json'), 'utf8'), credentials);
  rmSync(path); session.transcript = null;
  await assert.rejects(sessions.restart(session.id), /원본 대화/); assert.equal(spawns, 1);
  await sessions.stop(session.id);
  renameSync(profile, profile + '-original'); const foreign = join(root, 'owned-foreign'); mkdirSync(foreign); writeFileSync(join(foreign, 'sentinel'), 'preserve'); symlinkSync(foreign, profile);
  try { await assert.rejects(sessions.restart(session.id), /폴더|변경|등록/); assert.equal(sessions.terminals.size, 0); assert.equal(readFileSync(join(foreign, 'sentinel'), 'utf8'), 'preserve'); assert.equal(existsSync(join(foreign, 'auth.json')), false); }
  finally { unlinkSync(profile); renameSync(profile + '-original', profile); }
  const accountSwitch = await switchAccounts(join(root, 'account-switch'), target.launcher, version);
  const nativeAfter = nativeInput(); assert.deepEqual(nativeAfter, nativeBefore);
  const result = { scope: 'source Sessions + actual native CLI + selected source worker/native inventory', sharedWorkspace: shared, nativeStatuslineRendered: shared, target, version, selectedNative, nativeBefore, nativeAfter, nativeInputUnchanged: true, nativeHookRuns, pickerCallerHookPreserved: true, replacedRootRefused: true, sameIdResume: true, originalPathRecovered: true, syntheticConversationDisplayed: true, missingOriginalSpawns: 0, authPreserved: true, accountSwitch, realProviderTurns: 0, identityMetadata: 'owned synthetic response; native work executable unchanged' };
  const evidence = argument(invocation, '--evidence-root');
  if (evidence) { if (!isAbsolute(evidence)) throw new Error('--evidence-root must be absolute'); mkdirSync(evidence, { recursive: true }); writeFileSync(join(evidence, 'source-claude-restart-result.json'), JSON.stringify(result, null, 2) + '\n'); }
  console.log(JSON.stringify(result));
} finally { try { await sessions.stop(session.id); } finally { await sessions.shutdown(); } }
} finally { rmSync(root, { recursive: true, force: true }); }
}
