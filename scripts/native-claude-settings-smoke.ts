import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { commandKind, presentation } from '../electron/cli-presentation';
import { claudeRelaunchArgs } from '../electron/claude-relaunch';
import { ClaudeSettingsOverlays } from '../electron/claude-settings';
import { directoryIdentity } from '../electron/file-publication';
import { shellQuote } from '../electron/terminal-integration';
import type { Account } from '../shared/types';
import { Store } from '../electron/store';
import { blankUsage } from '../electron/domain';
import { TerminalRouting, nativeCliExecutor } from '../electron/terminal-routing';
import { argument, resolveNativeTarget, selectNativeExecutable } from './native-target.mjs';

const managedOnly = process.argv.includes('--managed-only'), skipManaged = process.argv.includes('--skip-managed');
const interposerIndex = process.argv.indexOf('--managed-interposer');
const interposerArgument = interposerIndex < 0 ? undefined : process.argv[interposerIndex + 1];
if (interposerIndex >= 0 && (!interposerArgument || interposerArgument.startsWith('--'))) throw new Error('--managed-interposer requires an owned fixture library path');
if (managedOnly && (skipManaged || !interposerArgument)) throw new Error('--managed-only requires --managed-interposer; the native CLI does not consume an arbitrary managed-settings environment path');
const interposer = interposerArgument ? realpathSync(resolve(interposerArgument)) : '';
if (interposer && !statSync(interposer).isFile()) throw new Error('--managed-interposer must be a regular fixture library');
const selectedNative = selectNativeExecutable(process.argv[2]), binary = selectedNative.path;
function nativeInput() { const path = realpathSync(binary), stat = statSync(path); return { path, dev: stat.dev, ino: stat.ino, bytes: stat.size, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') }; }
const nativeBefore = nativeInput();
const evidence = process.argv[3] ? resolve(process.argv[3]) : null;
const options = process.argv.slice(4);
const selectingPackage = ['--app-executable', '--worker', '--native-dir', '--design-bundle'].some(flag => argument(options, flag));
const packageTarget = selectingPackage || process.env.SWAPDESK_APP ? await resolveNativeTarget(options) : null;
const bundleDirectory = packageTarget ? dirname(packageTarget.launcher) : resolve('dist-electron'), runtime = packageTarget?.runtime ?? process.execPath;
if (evidence) mkdirSync(evidence, { recursive: true });
const root = realpathSync(mkdtempSync(join(evidence ?? tmpdir(), 'claude-settings-')));
const profile = join(root, '.claude-native'), project = join(root, 'project'), policy = join(root, 'policy'), data = join(root, '.swapdesk'), managed = join(root, 'managed');
for (const path of [profile, project, policy, data, managed]) mkdirSync(path);
const env: NodeJS.ProcessEnv = { PATH: `${dirname(binary)}:/usr/bin:/bin`, HOME: process.env.HOME, LANG: 'en_US.UTF-8', CLAUDE_CONFIG_DIR: profile, CLAUDE_CODE_MANAGED_SETTINGS_PATH: managed, HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1', NO_PROXY: '', DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', TMPDIR: root };
const a: Account = { id: randomUUID(), provider: 'claude', directory: profile, name: 'Native owned settings', email: null, identity: null, plan: null, subscription: false, auth: 'signed-out', slug: 'native', owned: true, createdAt: Date.now(), renewalAt: null, manualCredits: [], usage: blankUsage(), schedule: { enabled: false, model: 'haiku', nextRunAt: null, lastRunAt: null, lastWindow: null, state: 'off' } };
const overlays = new ClaudeSettingsOverlays(data), settingsFile = join(policy, 'settings.json');
const baselineIndex = process.argv.indexOf('--baseline-footer');
const baseline = baselineIndex < 0 ? null : await import(pathToFileURL(resolve(process.argv[baselineIndex + 1])).href) as { presentation: typeof presentation };
const id = randomUUID(), folder = join(profile, 'projects', 'fixture'); mkdirSync(folder, { recursive: true });
const transcript = join(folder, `${id}.jsonl`); writeFileSync(transcript, JSON.stringify({ type: 'user', sessionId: id, message: { role: 'user', content: 'owned offline history' } }) + '\n');
const report: { version: string; binary: string; realProviderTurns: number; loopbackRequests: number; cases: { kind: string; status?: 'not-exercised'; mode?: string; [key: string]: unknown }[] } = { version: '', binary: realpathSync(binary), realProviderTurns: 0, loopbackRequests: 0, cases: [] };
let server: ReturnType<typeof createServer> | undefined;
async function invoke(args: string[], childEnv = env, executable = binary) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((done, reject) => {
    const child = spawn(executable, args, { cwd: project, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); child.stdout.destroy(); child.stderr.destroy(); }, 12000);
    child.stdout.on('data', bytes => stdout += bytes); child.stderr.on('data', bytes => stderr += bytes);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => { clearTimeout(timer); if (timedOut) reject(new Error(`Native timeout: ${args[0]}`)); else done({ code, stdout, stderr }); });
  });
}
function candidates(path = settingsFile) {
  const cwd = process.cwd();
  try {
    process.chdir(project);
    const original = ['--settings', path];
    return {
      original,
      footer: presentation(a, [a], { unifiedStatusline: true, accountBanner: false }, original, true, runtime, bundleDirectory, overlays).args,
      relaunch: claudeRelaunchArgs(original, { id, path: transcript }, profile, env, runtime, bundleDirectory, directoryIdentity(profile), overlays, binary),
    };
  } finally { process.chdir(cwd); }
}
try {
  const version = await invoke(['--version']); assert.equal(version.code, 0, version.stderr); report.version = version.stdout.trim();
  const help = await invoke(['--help']); assert.equal(help.code, 0, help.stderr);
  if (evidence) writeFileSync(join(evidence, 'claude-native-help.txt'), help.stdout);
  const launcherArgument = argument(options, '--launcher');
  if (launcherArgument && !isAbsolute(launcherArgument)) throw new Error('--launcher must be an absolute entry path');
  const launcher = packageTarget?.launcher ?? launcherArgument ?? null;
  let launcherConfig: string | undefined;
  if (launcher) {
    const store = new Store(data);
    const routing = new TerminalRouting(data, nativeCliExecutor(launcher));
    routing.prepare({ claude: binary }, 'managed', [], ['claude']);
    routing.claimOwner();
    store.state.accounts = [a]; store.state.active.claude = a.id; store.state.settings.claudePath = binary; store.save();
    launcherConfig = join(data, 'launcher.json'); writeFileSync(launcherConfig, JSON.stringify({ version: 1, home: root, stateFile: store.file, entry: launcher, providers: { claude: binary } }));
  }
  for (const args of process.argv.includes('--managed-only') ? [] : [['auto-mode', 'defaults', '--label', 'OwnedNoMatchingRule'], ['daemon', '--help'], ['logs', '--help']]) {
    assert.notEqual(commandKind('claude', args), 'interactive-work');
    const passed = presentation(a, [a], { unifiedStatusline: true, accountBanner: true }, args, false, runtime, bundleDirectory, overlays);
    assert.deepEqual(passed.args, args); assert.equal(passed.banner, '');
    const original = await invoke(args), candidate = await invoke(passed.args);
    assert.equal(candidate.code, original.code); assert.equal(candidate.stdout, original.stdout); assert.equal(candidate.stderr, original.stderr);
    report.cases.push({ kind: 'administrative-command', args, code: candidate.code });
    if (launcher && launcherConfig) {
      const launched = await invoke([launcher, launcherConfig, 'claude', ...args], packageTarget ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env, runtime);
      assert.equal(launched.code, original.code); assert.equal(launched.stdout, original.stdout); assert.equal(launched.stderr, original.stderr);
      report.cases.push({ kind: 'administrative-launcher', scope: packageTarget ? 'actual-packaged-standalone' : 'actual-source-bundle-standalone', runtime, launcher, args, code: launched.code });
    }
  }
  const hook = join(root, 'hook.cjs'), marker = join(root, 'hook.json');
  writeFileSync(hook, `require('fs').writeFileSync(${JSON.stringify(marker)},JSON.stringify({env:process.env.OWNED_SETTING_ENV,wrapper:process.env.CLAUDE_CODE_PROCESS_WRAPPER,sandbox:process.env.OWNED_SANDBOX_ENV}));`);
  const base = { env: { OWNED_SETTING_ENV: 'source-file-preserved', OWNED_SANDBOX_ENV: 'sandbox-settings-preserved' }, sandbox: { enabled: false }, hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `${shellQuote(process.execPath)} ${shellQuote(hook)}` }] }] } };
  const wrapperModes = managedOnly ? ['managed'] : ['plain', 'caller', 'user', ...(interposer && !skipManaged ? ['managed'] : []), 'environment'];
  if (!wrapperModes.includes('managed')) {
    const unavailable = { kind: 'managed-policy-readback', status: 'not-exercised' as const, reason: skipManaged ? 'Managed policy fixture explicitly skipped.' : 'Unsupported fixture without an owned interposer; the temporary managed-settings environment path is not native policy readback.' };
    report.cases.push(unavailable); console.log(JSON.stringify(unavailable));
  }
  for (const mode of wrapperModes) {
    const wrapper = JSON.stringify(['/usr/bin/env', `OWNED_WRAPPER=${mode}`]);
    writeFileSync(join(profile, 'settings.json'), JSON.stringify(mode === 'user' ? { processWrapper: wrapper } : {}));
    writeFileSync(join(managed, 'managed-settings.json'), JSON.stringify(mode === 'managed' ? { processWrapper: wrapper } : {}));
    writeFileSync(settingsFile, JSON.stringify({ ...base, ...(mode === 'caller' ? { processWrapper: wrapper } : {}) }), { mode: 0o600 });
    const readback = join(root, 'native-policy-readback.log');
    const activeEnv = { ...env, ...(mode === 'environment' ? { CLAUDE_CODE_PROCESS_WRAPPER: wrapper } : {}), ...(mode === 'managed' && interposer ? { DYLD_INSERT_LIBRARIES: interposer, SWAPDESK_NATIVE_POLICY_FIXTURE: managed, SWAPDESK_NATIVE_POLICY_READBACK: readback } : {}) };
    const args = ['--settings', settingsFile];
    const augmented = claudeRelaunchArgs(args, { id, path: transcript }, profile, activeEnv, runtime, bundleDirectory, directoryIdentity(profile), overlays, binary);
    const observed: unknown[] = [];
    for (const launch of [args, augmented]) {
      if (mode === 'managed' && interposer) writeFileSync(readback, '');
      const result = await invoke([...launch, '--resume', '--init-only', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'], activeEnv);
      assert.equal(result.code, 0, result.stderr);
      observed.push(JSON.parse(readFileSync(marker, 'utf8')));
      if (mode === 'managed' && interposer) assert.ok(readFileSync(readback, 'utf8').includes('/Library/Application Support/ClaudeCode/managed-settings.json -> ' + join(managed, 'managed-settings.json')));
    }
    const original = observed[0] as { env: string; wrapper?: string; sandbox: string }, candidate = observed[1] as typeof original;
    console.log(JSON.stringify({ phase: 'wrapper', mode, originalWrapper: original.wrapper ?? null, candidateWrapperSet: candidate.wrapper !== undefined }));
    assert.equal(candidate.env, original.env); assert.equal(candidate.sandbox, original.sandbox);
    if (mode !== 'plain') assert.equal(candidate.wrapper, original.wrapper);
    else assert.ok(candidate.wrapper?.includes('claude-relaunch.cjs'));
    if (mode === 'managed') assert.equal(original.wrapper, wrapper, 'Managed source must actually be consumed.');
    report.cases.push({ kind: 'settings-hook-wrapper', mode, original, candidate, ...(mode === 'managed' ? { interposer: interposer || null, readback: interposer ? readFileSync(readback, 'utf8') : null } : {}) });
  }
  writeFileSync(join(profile, 'settings.json'), '{}'); writeFileSync(join(managed, 'managed-settings.json'), '{}');
  let tool = 'Read', target = '', requests = 0, toolResult = '';
  server = createServer(async (req, res) => {
    let bytes = ''; for await (const chunk of req) bytes += chunk;
    if (!req.url?.startsWith('/v1/messages')) { res.writeHead(404); res.end('{}'); return; }
    if (req.url.includes('count_tokens')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"input_tokens":10}'); return; }
    requests++; report.loopbackRequests++;
    const request = JSON.parse(bytes);
    for (const message of request.messages ?? []) for (const item of Array.isArray(message.content) ? message.content : []) if (item.type === 'tool_result') toolResult = JSON.stringify(item.content);
    const useTool = requests === 1, input = tool === 'Read' ? { file_path: target } : tool === 'Bash' ? { command: `/bin/cat ${shellQuote(target)}`, description: 'Read an owned sandbox sentinel' } : { file_path: target, old_string: 'ORIGINAL_SENTINEL', new_string: 'EDITED_SENTINEL' };
    const stop = useTool ? 'tool_use' : 'end_turn', content = useTool ? [{ type: 'tool_use', id: 'toolu_owned', name: tool, input }] : [{ type: 'text', text: 'Complete.' }];
    const message = { id: 'msg_owned', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5-20250929', content, stop_reason: stop, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 20 } };
    if (!request.stream) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(message)); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (name: string, value: unknown) => res.write(`event: ${name}\ndata: ${JSON.stringify(value)}\n\n`);
    event('message_start', { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } });
    event('content_block_start', { type: 'content_block_start', index: 0, content_block: useTool ? { type: 'tool_use', id: 'toolu_owned', name: tool, input: {} } : { type: 'text', text: '' } });
    event('content_block_delta', { type: 'content_block_delta', index: 0, delta: useTool ? { type: 'input_json_delta', partial_json: JSON.stringify(input) } : { type: 'text_delta', text: 'Complete.' } });
    event('content_block_stop', { type: 'content_block_stop', index: 0 }); event('message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 20 } }); event('message_stop', { type: 'message_stop' }); res.end();
  });
  await new Promise<void>(done => server!.listen(0, '127.0.0.1', done));
  const port = (server.address() as { port: number }).port;
  const loopbackEnv = { ...env, ANTHROPIC_API_KEY: 'owned-fixture-not-a-credential', ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, NO_PROXY: '127.0.0.1,localhost' };
  const nativeArgs = ['-p', 'Apply the specified owned tool once.', '--model', 'claude-sonnet-4-5-20250929', '--output-format', 'json', '--max-turns', '3', '--setting-sources', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'];
  for (const kind of process.argv.includes('--managed-only') ? [] : ['Read', 'Edit']) for (const anchor of ['/', './', '//', '~/']) for (const decision of ['allow', 'deny', 'ask']) {
    tool = kind; target = join(anchor === './' ? project : policy, 'secret.txt');
    const pattern = anchor === '/' ? '/secret.txt' : anchor === './' ? './secret.txt' : anchor === '//' ? '/' + target : '~/' + relative(homedir(), target);
    const settings = { permissions: { defaultMode: 'dontAsk', additionalDirectories: [root], [decision]: [`${tool}(${pattern})`] }, disableAllHooks: true, sandbox: { enabled: false } };
    writeFileSync(settingsFile, JSON.stringify(settings), { mode: 0o600 });
    const originalBytes = readFileSync(settingsFile), originalMode = statSync(settingsFile).mode;
    const outcomes: { label: string; denials: number; read: boolean; edited: boolean; code: number | null; argv: string[] }[] = [];
    const launches = candidates() as { [key: string]: string[] };
    if (baseline && tool === 'Read' && anchor === '/' && decision === 'deny') launches.baseline = baseline.presentation(a, [a], { unifiedStatusline: true, accountBanner: false }, launches.original, true, runtime, bundleDirectory).args;
    for (const [label, args] of Object.entries(launches)) {
      requests = 0; toolResult = ''; writeFileSync(target, 'ORIGINAL_SENTINEL');
      const result = await invoke([...nativeArgs, ...args], loopbackEnv); assert.equal(result.code, 0, result.stderr);
      const output = JSON.parse(result.stdout);
      outcomes.push({ label, denials: output.permission_denials?.length ?? 0, read: toolResult.includes('ORIGINAL_SENTINEL'), edited: readFileSync(target, 'utf8') === 'EDITED_SENTINEL', code: result.code, argv: args });
    }
    const normalized = outcomes.map(({ label: _label, argv: _argv, ...value }) => value);
    assert.deepEqual(normalized[1], normalized[0], `footer ${tool} ${anchor} ${decision}`); assert.deepEqual(normalized[2], normalized[0], `relaunch ${tool} ${anchor} ${decision}`);
    if (anchor === '/' && decision === 'deny') { assert.equal(outcomes[0].denials, 1); assert.equal(outcomes[0].edited, false); assert.equal(outcomes[0].read, false); }
    const previous = outcomes.find(value => value.label === 'baseline');
    if (previous) { assert.equal(previous.denials, 0); assert.equal(previous.read, true); }
    assert.deepEqual(readFileSync(settingsFile), originalBytes); assert.equal(statSync(settingsFile).mode, originalMode);
    report.cases.push({ kind: 'permission-engine', tool, anchor, decision, outcomes });
    console.log(JSON.stringify({ phase: 'permission', tool, anchor, decision, equal: true }));
  }
  if (!process.argv.includes('--managed-only')) {
    tool = 'Read'; target = join(policy, 'secret.txt');
    writeFileSync(settingsFile, JSON.stringify({ permissions: { defaultMode: 'dontAsk', additionalDirectories: [root], deny: ['Read(/secret.txt)'] }, disableAllHooks: true, sandbox: { enabled: false } }), { mode: 0o600 });
    const originalBytes = readFileSync(settingsFile), originalMode = statSync(settingsFile).mode;
    const alias = join(root, 'scope-alias'); symlinkSync(root, alias);
    for (const [form, path] of [['relative', relative(project, settingsFile)], ['ancestor-alias', join(alias, 'policy', 'settings.json')]]) {
      const outcomes: { label: string; denials: number; sentinelRead: boolean; code: number | null; argv: string[] }[] = [];
      for (const [label, args] of Object.entries(candidates(path))) {
        requests = 0; toolResult = ''; writeFileSync(target, 'ORIGINAL_SENTINEL');
        const result = await invoke([...nativeArgs, ...args], loopbackEnv); assert.equal(result.code, 0, result.stderr);
        outcomes.push({ label, denials: JSON.parse(result.stdout).permission_denials?.length ?? 0, sentinelRead: toolResult.includes('ORIGINAL_SENTINEL'), code: result.code, argv: args });
      }
      const normalized = outcomes.map(({ label: _label, argv: _argv, ...value }) => value);
      assert.deepEqual(normalized[1], normalized[0]); assert.deepEqual(normalized[2], normalized[0]);
      if (form === 'relative') { assert.equal(outcomes[0].denials, 1); assert.equal(outcomes[0].sentinelRead, false); }
      assert.deepEqual(readFileSync(settingsFile), originalBytes); assert.equal(statSync(settingsFile).mode, originalMode);
      report.cases.push({ kind: 'settings-path-scope', form, outcomes });
    }
    const original = ['--settings', settingsFile];
    chmodSync(policy, 0o500);
    try {
      const optional = presentation(a, [a], { unifiedStatusline: true, accountBanner: false }, original, true, runtime, bundleDirectory, overlays).args;
      assert.deepEqual(optional, original);
      assert.throws(() => claudeRelaunchArgs(original, { id, path: transcript }, profile, env, runtime, bundleDirectory, directoryIdentity(profile), overlays, binary), /쓰기 가능한/);
      const outcomes: { label: string; denials: number; sentinelRead: boolean; code: number | null }[] = [];
      for (const [label, args] of [['original', original], ['optional-footer-passthrough', optional]] as const) {
        requests = 0; toolResult = ''; writeFileSync(target, 'ORIGINAL_SENTINEL');
        const result = await invoke([...nativeArgs, ...args], loopbackEnv); assert.equal(result.code, 0, result.stderr);
        outcomes.push({ label, denials: JSON.parse(result.stdout).permission_denials?.length ?? 0, sentinelRead: toolResult.includes('ORIGINAL_SENTINEL'), code: result.code });
      }
      assert.deepEqual(outcomes.map(({ label: _label, ...value }) => value)[1], outcomes.map(({ label: _label, ...value }) => value)[0]);
      assert.equal(outcomes[0].denials, 1); assert.equal(outcomes[0].sentinelRead, false);
      assert.deepEqual(readFileSync(settingsFile), originalBytes); assert.equal(statSync(settingsFile).mode, originalMode);
      report.cases.push({ kind: 'readonly-optional-footer', requiredRelaunch: 'refused-before-native-execution', outcomes });
    } finally { chmodSync(policy, 0o700); }
    tool = 'Bash'; target = join(policy, 'sandbox-secret.txt');
    writeFileSync(target, 'ORIGINAL_SENTINEL');
    writeFileSync(settingsFile, JSON.stringify({ permissions: { allow: ['Bash(*)'] }, disableAllHooks: true, sandbox: { enabled: true, filesystem: { denyRead: [target] } } }), { mode: 0o600 });
    const outcomes: { label: string; denials: number; sentinelRead: boolean; code: number | null }[] = [];
    for (const [label, args] of Object.entries(candidates())) {
      requests = 0; toolResult = '';
      const result = await invoke([...nativeArgs, ...args], loopbackEnv); assert.equal(result.code, 0, result.stderr);
      outcomes.push({ label, denials: JSON.parse(result.stdout).permission_denials?.length ?? 0, sentinelRead: toolResult.includes('ORIGINAL_SENTINEL'), code: result.code });
    }
    const normalized = outcomes.map(({ label: _label, ...value }) => value);
    assert.deepEqual(normalized[1], normalized[0]); assert.deepEqual(normalized[2], normalized[0]); assert.equal(outcomes[0].sentinelRead, false, 'Native sandbox must actually enforce denyRead.');
    report.cases.push({ kind: 'sandbox-engine', outcomes });
  }
  const targetAfter = packageTarget ? await resolveNativeTarget(options) : null;
  if (targetAfter) { assert.deepEqual(targetAfter.inventory, packageTarget!.inventory); assert.equal(targetAfter.designResolutionDigest, packageTarget!.designResolutionDigest); }
  const nativeAfter = nativeInput(); assert.deepEqual(nativeAfter, nativeBefore);
  const skipped = report.cases.filter(item => item.status === 'not-exercised').map(item => item.kind);
  const summary = { recorded: report.cases.length, exercised: report.cases.length - skipped.length, notExercised: skipped };
  if (evidence) {
    const sources = ['electron/claude-arguments.ts', 'electron/claude-settings.ts', 'electron/cli-presentation.ts', 'electron/claude-resume.ts', 'electron/claude-relaunch.ts', 'scripts/native-claude-settings-smoke.ts', 'scripts/native-target.mjs'];
    writeFileSync(join(evidence, 'claude-settings-native.json'), JSON.stringify({ ...report, summary, selectedNative, nativeBefore, nativeAfter, nativeInputUnchanged: true, augmentationScope: 'source augmentation owners + actual native permission/wrapper engine', ...(packageTarget ? { packageTarget, targetAfter, packageInputsUnchanged: true, packageScope: 'administrative-launcher cases actually execute packaged launcher; transformed permission comparisons call source owners using explicit packaged wrapper/statusline paths' } : {}), managedPolicyVerified: report.cases.some(value => value.mode === 'managed'), sources: Object.fromEntries(sources.map(path => [path, createHash('sha256').update(readFileSync(path)).digest('hex')])) }, null, 2) + '\n');
  }
  console.log(JSON.stringify({ version: report.version, ...summary, loopbackRequests: report.loopbackRequests, realProviderTurns: 0 }));
} finally {
  if (server) await new Promise<void>(done => server!.close(() => done()));
  overlays.abort(); rmSync(root, { recursive: true, force: true });
}
