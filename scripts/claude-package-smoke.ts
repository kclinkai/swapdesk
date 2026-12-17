import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, appendFileSync, createReadStream } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import * as pty from 'node-pty';
import { Store } from '../electron/store';
import { blankUsage } from '../electron/domain';
import { TerminalRouting, nativeCliExecutor } from '../electron/terminal-routing';
import type { Account } from '../shared/types';
import { nativeIdentityWrapper } from './native-identity-wrapper';
import { identityCliFixture } from '../tests/fixtures/identity-cli';
import { argument, resolveNativeTarget, selectNativeExecutable } from './native-target.mjs';

type Target = Awaited<ReturnType<typeof resolveNativeTarget>>;
function nativeEnv(binary: string, profile: string, root: string): NodeJS.ProcessEnv {
  return { PATH: `${dirname(binary)}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: process.env.HOME, LANG: 'en_US.UTF-8', TERM: 'xterm-256color', CLAUDE_CONFIG_DIR: profile, HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1', NO_PROXY: '', DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', TMPDIR: root };
}
async function command(binary: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, input?: string) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((done, reject) => {
    const child = spawn(binary, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); child.stdout.destroy(); child.stderr.destroy(); }, 12000);
    child.stdout.on('data', value => stdout += value); child.stderr.on('data', value => stderr += value);
    child.stdin.on('error', () => {}); child.stdin.end(input ?? '');
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => { clearTimeout(timer); timedOut ? reject(new Error('Owned packaged command timeout')) : done({ code, stdout, stderr }); });
  });
}
function terminal(binary: string, args: string[], env: NodeJS.ProcessEnv, cwd: string) {
  const child = pty.spawn(binary, args, { env: env as Record<string, string>, cwd, cols: 180, rows: 40 });
  let output = '', ended = false;
  const closed = new Promise<number>(done => child.onExit(event => { ended = true; done(event.exitCode); }));
  child.onData(value => { output += value; if (value.includes('\x1b[6n')) child.write('\x1b[1;1R'); });
  return { child, closed, output: () => output, ended: () => ended, async stop() { if (ended) return; child.kill(); await Promise.race([closed, delay(4000)]); if (!ended) child.kill('SIGKILL'); await closed; } };
}
async function until(check: () => boolean, ownedTerminal: ReturnType<typeof terminal>, timeout = 20000) {
  const end = Date.now() + timeout;
  while (!check()) { assert.ok(!ownedTerminal.ended(), ownedTerminal.output()); assert.ok(Date.now() < end, 'Owned packaged native TUI deadline'); await delay(100); }
}

export async function packagedClaudeSmoke(target: Target, args: string[]) {
  assert.ok(target.packaged); assert.equal(target.sourceFallbacks, 0);
  const requestedBinary = argument(args, '--claude-binary'), evidenceArg = argument(args, '--evidence-root');
  const historyMiB = Number(argument(args, '--history-mib') ?? 0);
  assert.ok(Number.isSafeInteger(historyMiB) && historyMiB >= 0 && historyMiB <= 1024, '--history-mib must be an integer from 0 to 1024 for the owned offline fixture');
  assert.ok(requestedBinary && isAbsolute(requestedBinary), '--claude-binary must name the absolute native executable');
  const selectedNative = selectNativeExecutable(requestedBinary), binary = selectedNative.path;
  const nativeInput = () => { const stat = statSync(binary); return { path: binary, dev: stat.dev, ino: stat.ino, bytes: stat.size, sha256: createHash('sha256').update(readFileSync(binary)).digest('hex') }; };
  const nativeBefore = nativeInput();
  assert.ok(evidenceArg && isAbsolute(evidenceArg), '--evidence-root must be absolute');
  const evidence = resolve(evidenceArg); mkdirSync(evidence, { recursive: true });
  const root = realpathSync(mkdtempSync(join(evidence, 'packaged-claude-'))), project = join(root, 'project'), policy = join(root, 'policy');
  mkdirSync(project); mkdirSync(policy);
  const data = join(root, 'data'), store = new Store(data), profiles = ['a', 'b'].map(suffix => join(root, `.claude-package-${suffix}`));
  for (const path of profiles) mkdirSync(path);
  const accounts = profiles.map((directory, index): Account => ({ id: randomUUID(), provider: 'claude', directory, slug: `package-${index ? 'b' : 'a'}`, name: `Owned package ${index ? 'B' : 'A'}`, owned: true, auth: 'connected', subscription: true, email: 'owned@example.test', identity: 'owned@example.test', plan: 'max', createdAt: Date.now(), renewalAt: null, manualCredits: [], usage: blankUsage(), schedule: { enabled: false, model: 'haiku', nextRunAt: null, lastRunAt: null, lastWindow: null, state: 'off' } }));
  const [a, b] = accounts, env = nativeEnv(binary, a.directory, root), packageEnv = { ...env, ELECTRON_RUN_AS_NODE: '1' };
  const configFile = join(data, 'terminal.json'), fixture = join(root, 'claude-fixture.cjs'), records = join(root, 'fixture-executions.jsonl'), settingsFile = join(policy, 'settings.json');
  const suppliedSettings = '{"disableAllHooks":true,"permissions":{"deny":["Read(/secret.txt)"]},"env":{"OWNED_SETTING":"preserved"}}\n';
  writeFileSync(settingsFile, suppliedSettings, { flag: 'wx', mode: 0o600 });
  chmodSync(settingsFile, 0o640); // The preservation check also runs under a restrictive umask.
  const id = randomUUID(), folder = join(b.directory, 'projects', '-owned-project'); mkdirSync(folder, { recursive: true });
  let source = join(folder, `${id}.jsonl`);
  const userId = randomUUID(), marker = 'Preserved packaged native Claude history';
  let owned: ReturnType<typeof terminal> | undefined;
  const report: { cases: unknown[]; [key: string]: unknown } = { scope: 'actual-packaged-standalone-and-relaunch; native TUI and separate owned CLI fixture', target, selectedNative, binary, realProviderTurns: 0, identityMetadata: 'owned synthetic response; native work executable unchanged', sourceFallbacks: 0, cases: [] };
  const routing = new TerminalRouting(data, nativeCliExecutor(target.launcher));
  const save = (providerBinary: string, active = a.id) => {
    routing.prepare({ claude: providerBinary }, 'managed', [], ['claude']);
    routing.claimOwner();
    store.state.accounts = accounts; store.state.active.claude = active; store.state.settings.claudePath = providerBinary; store.save();
    writeFileSync(configFile, JSON.stringify({ version: 1, home: root, stateFile: store.file, entry: target.launcher, providers: { claude: providerBinary } }));
  };
  const prefixBytes = () => readFileSync(source);
  const prefixDigest = async (size: number) => {
    const hash = createHash('sha256');
    for await (const bytes of createReadStream(source, { start: 0, end: size - 1 })) hash.update(bytes);
    return hash.digest('hex');
  };
  try {
    const version = await command(binary, ['--version'], env, project); assert.equal(version.code, 0, version.stderr); report.version = version.stdout.trim();
    const credentials = JSON.stringify({ claudeAiOauth: { accessToken: 'owned-offline-not-a-credential', refreshToken: 'owned-offline-not-a-credential', expiresAt: Date.now() + 3600000, scopes: ['user:inference', 'user:profile'], subscriptionType: 'max', rateLimitTier: 'default_claude_max_5x' } });
    for (const account of accounts) {
      writeFileSync(join(account.directory, '.credentials.json'), credentials, { mode: 0o600 });
      writeFileSync(join(account.directory, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, lastOnboardingVersion: String(report.version).split(' ')[0], oauthAccount: { accountUuid: randomUUID(), emailAddress: account.email, organizationUuid: randomUUID() }, theme: 'dark', projects: { [project]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } }));
      writeFileSync(join(account.directory, 'settings.json'), '{"disableAllHooks":true,"tui":"default"}');
    }
    const common = { sessionId: id, cwd: project, isSidechain: false, userType: 'external', version: String(report.version).split(' ')[0], timestamp: new Date().toISOString() };
    const original = Buffer.from([
      { ...common, type: 'user', uuid: userId, parentUuid: null, message: { role: 'user', content: 'Owned synthetic previous question' } },
      { ...common, type: 'assistant', uuid: randomUUID(), parentUuid: userId, message: { id: 'owned-fixture-message', type: 'message', role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'text', text: marker }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n'); writeFileSync(source, original);
    if (historyMiB) {
      const padding = JSON.stringify({ type: 'progress', sessionId: id, padding: 'x'.repeat(64 * 1024 - 256) }) + '\n';
      for (let length = original.length; length <= historyMiB * 1024 * 1024; length += Buffer.byteLength(padding)) appendFileSync(source, padding);
    }
    const nativeHistorySize = statSync(source).size, nativeHistoryDigest = await prefixDigest(nativeHistorySize);
    save(nativeIdentityWrapper(root, selectedNative, accounts));
    owned = terminal(target.runtime, [target.launcher, configFile, 'claude', '--resume', id, '--permission-mode', 'plan', '--settings', settingsFile, '--setting-sources', 'user', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'], packageEnv, project);
    await until(() => stripVTControlCharacters(owned!.output()).replace(/\s/g, '').includes(marker.replace(/\s/g, '')), owned, historyMiB ? 60000 : 20000);
    assert.ok(owned.output().includes('Owned package A')); await owned.stop(); owned = undefined;
    assert.equal(await prefixDigest(nativeHistorySize), nativeHistoryDigest);
    assert.equal(readFileSync(settingsFile, 'utf8'), suppliedSettings); assert.equal(statSync(settingsFile).mode & 0o777, 0o640);
    for (const account of accounts) assert.equal(readFileSync(join(account.directory, '.credentials.json'), 'utf8'), credentials);
    report.cases.push({ kind: 'packaged-standalone-native', originalConversationDisplayed: true, sameId: id, selectedProfile: a.directory, sourceProfile: b.directory, historyBytes: nativeHistorySize, sourcePrefixDigest: nativeHistoryDigest, sourcePrefixPreserved: true, authPreserved: true, realProviderTurns: 0 });
    source = realpathSync(source);
    writeFileSync(source, original);
    writeFileSync(fixture, identityCliFixture(accounts, `const fs=require('fs'),args=process.argv.slice(2),step=Number(process.env.FIXTURE_RESTART||0),file=args[args.indexOf('--resume')+1],settingArg=args[args.indexOf('--settings')+1];
const settings=settingArg?JSON.parse(settingArg.startsWith('{')?settingArg:fs.readFileSync(settingArg,'utf8')):{};
const record={step,args,file,profile:process.env.CLAUDE_CONFIG_DIR,pid:process.pid,originalPid:process.env.FIXTURE_ORIGINAL_PID||String(process.pid),transition:process.env.CLAUDE_CODE_TUI_JUST_SWITCHED||null,electron:process.env.ELECTRON_RUN_AS_NODE||null,settings};fs.appendFileSync(${JSON.stringify(records)},JSON.stringify(record)+'\\n');
if(args.includes('--resume')&&step<2){fs.appendFileSync(file,JSON.stringify({type:'system',sessionId:${JSON.stringify(id)},fixtureStep:step})+'\\n');const state=JSON.parse(fs.readFileSync(${JSON.stringify(store.file)},'utf8'));state.active.claude=${JSON.stringify(b.id)};fs.writeFileSync(${JSON.stringify(store.file)},JSON.stringify(state));const prefix=JSON.parse(settings.processWrapper);process.execve(prefix[0],[...prefix,process.argv[1],'--resume',${JSON.stringify(id)},'--permission-mode','plan','--settings',settingArg],{...process.env,FIXTURE_RESTART:String(step+1),FIXTURE_ORIGINAL_PID:record.originalPid,CLAUDE_CODE_TUI_JUST_SWITCHED:step?'default':'fullscreen',CLAUDE_CODE_PROCESS_WRAPPER:settings.processWrapper});}
else console.log('OWNED_FIXTURE_COMPLETE');
`), { mode: 0o700 });
    save(fixture);
    owned = terminal(target.runtime, [target.launcher, configFile, 'claude', '--resume', id, '--permission-mode', 'plan', '--settings', settingsFile], packageEnv, project);
    const closed = await Promise.race([owned.closed, delay(12000).then(() => { throw new Error('Packaged two-restart deadline'); })]);
    assert.equal(closed, 0, owned.output()); owned = undefined;
    const executions = readFileSync(records, 'utf8').trim().split('\n').map(line => JSON.parse(line)); assert.equal(executions.length, 3);
    const wrapper = JSON.parse(executions[0].settings.processWrapper), encoded = wrapper.at(-1);
    assert.equal(wrapper[2], target.runtime); assert.equal(wrapper[3], target.relaunch);
    for (const record of executions) { assert.equal(record.file, source); assert.equal(record.profile, a.directory); assert.equal(String(record.pid), record.originalPid); assert.equal(record.electron, null); assert.equal(record.settings.disableAllHooks, true); assert.deepEqual(record.settings.permissions, { deny: ['Read(/secret.txt)'] }); assert.deepEqual(record.settings.env, { OWNED_SETTING: 'preserved' }); assert.equal(record.settings.statusLine.type, 'command'); assert.equal(record.args[record.args.indexOf('--permission-mode') + 1], 'plan'); }
    const overlayPath = executions[0].args[executions[0].args.indexOf('--settings') + 1];
    assert.equal(executions[2].transition, 'default'); assert.equal(dirname(overlayPath), dirname(settingsFile)); assert.equal(statSync(overlayPath).mode & 0o777, 0o600);
    assert.ok(prefixBytes().subarray(0, original.length).equals(original)); assert.equal(prefixBytes().toString().split('\n').filter(line => line.includes('fixtureStep')).length, 2);
    assert.equal(readFileSync(settingsFile, 'utf8'), suppliedSettings); assert.equal(statSync(settingsFile).mode & 0o777, 0o640);
    report.cases.push({ kind: 'packaged-two-execve-restarts-owned-fixture', samePid: true, sameId: id, sourcePrefixAndSameInodeAppend: true, accountEnvAndPermissionPreserved: true, activeAccountChangeIgnored: true, executable: target.runtime, relaunch: target.relaunch });
    const nativeStatusline = join(dirname(target.launcher).replace(/\/app\.asar(\/|$)/, '/app.asar.unpacked$1'), 'native', 'cli-exec');
    const statusCommand = executions[0].settings.statusLine.command;
    const usesNativeStatusline = statusCommand.includes(nativeStatusline) && statusCommand.includes('--swapdesk-statusline');
    const usesNodeStatusline = statusCommand.includes(target.runtime) && statusCommand.includes(join(dirname(target.launcher), 'statusline.cjs'));
    assert.ok(usesNativeStatusline || usesNodeStatusline, statusCommand);
    if (usesNativeStatusline) {
      const nativeFormatted = await command(nativeStatusline, ['--swapdesk-statusline', Buffer.from('Owned package A <owned@example.test>').toString('base64')], env, project, '{"model":{"display_name":"Owned Sonnet"},"context_window":{"remaining_percentage":80}}');
      assert.equal(nativeFormatted.code, 0, nativeFormatted.stderr); assert.match(stripVTControlCharacters(nativeFormatted.stdout), /Owned Sonnet.*Context 80% left.*Owned package A/);
    }
    const formatted = await command(target.runtime, [join(dirname(target.launcher), 'statusline.cjs'), Buffer.from('Owned package A <owned@example.test>').toString('base64')], packageEnv, project, '{"model":{"display_name":"Owned Sonnet"},"context_window":{"remaining_percentage":80}}');
    assert.equal(formatted.code, 0, formatted.stderr); assert.match(stripVTControlCharacters(formatted.stdout), /Owned Sonnet.*Context 80% left.*Owned package A/);
    report.cases.push({ kind: 'packaged-statusline-entry', formatterExecuted: true, sourceFallbacks: 0 });
    const validBytes = prefixBytes(), retained = source + '-retained';
    const blocked = async (label: string, mutate: () => void, restore: () => void) => {
      const count = readFileSync(records, 'utf8').split('\n').filter(Boolean).length;
      mutate(); try { const result = await command(target.runtime, [target.relaunch, encoded, fixture, '--resume', id, '--settings', settingsFile], packageEnv, project); assert.equal(result.code, 1, result.stdout + result.stderr); assert.ok(result.stderr.includes('SwapDesk:')); assert.equal(readFileSync(records, 'utf8').split('\n').filter(Boolean).length, count); report.cases.push({ kind: 'packaged-relaunch-refusal', label, providerSpawns: 0 }); } finally { restore(); }
    };
    const workingRoot = source.slice(0, source.indexOf('/projects/')), workingFolder = dirname(source);
    await blocked('source-root-replaced', () => { renameSync(workingRoot, workingRoot + '-retained'); mkdirSync(workingFolder, { recursive: true }); writeFileSync(source, validBytes); }, () => { rmSync(workingRoot, { recursive: true }); renameSync(workingRoot + '-retained', workingRoot); });
    await blocked('selected-root-replaced', () => { renameSync(a.directory, a.directory + '-retained'); mkdirSync(a.directory); }, () => { rmSync(a.directory, { recursive: true }); renameSync(a.directory + '-retained', a.directory); });
    await blocked('source-inode-replaced', () => { renameSync(source, retained); writeFileSync(source, validBytes); }, () => { rmSync(source); renameSync(retained, source); });
    await blocked('source-prefix-edited', () => writeFileSync(source, validBytes.toString().replace('Owned synthetic previous question', 'Changed synthetic question')), () => writeFileSync(source, validBytes));
    await blocked('source-truncated', () => writeFileSync(source, original.subarray(0, original.length - 1)), () => writeFileSync(source, validBytes));
    const old = Buffer.from(JSON.stringify({ id, path: source, configDirectory: a.directory })).toString('base64url');
    const oldResult = await command(target.runtime, [target.relaunch, old, fixture, '--resume', id], packageEnv, project); assert.equal(oldResult.code, 1); assert.match(oldResult.stderr, /새 터미널/);
    assert.equal(readFileSync(records, 'utf8').trim().split('\n').length, 3);
    report.cases.push({ kind: 'packaged-old-context-refusal', providerSpawns: 0 });
    for (let index = 0; index < 2; index++) {
      owned = terminal(target.runtime, [target.launcher, configFile, 'claude'], packageEnv, project); const code = await Promise.race([owned.closed, delay(12000).then(() => { throw new Error('Packaged recovery deadline'); })]); assert.equal(code, 0, owned.output()); owned = undefined;
    }
    assert.deepEqual(readdirSync(policy), ['settings.json']); assert.deepEqual(readdirSync(join(data, 'claude-settings-overlays')), []);
    for (const account of accounts) assert.equal(readFileSync(join(account.directory, '.credentials.json'), 'utf8'), credentials);
    report.cases.push({ kind: 'packaged-ended-pid-overlay-recovery', ownArtifactsRemoved: true, sourceSettingsBytesAndModePreserved: true });
    const targetAfter = await resolveNativeTarget(args);
    assert.deepEqual(targetAfter.inventory, target.inventory); assert.equal(targetAfter.designResolutionDigest, target.designResolutionDigest);
    report.targetAfter = targetAfter; report.packageInputsUnchanged = true;
    const nativeAfter = nativeInput(); assert.deepEqual(nativeAfter, nativeBefore);
    report.nativeBefore = nativeBefore; report.nativeAfter = nativeAfter; report.nativeInputUnchanged = true;
    report.sources = Object.fromEntries(['scripts/native-claude-restart-smoke.ts', 'scripts/claude-package-smoke.ts', 'scripts/native-target.mjs'].map(path => [path, createHash('sha256').update(readFileSync(path)).digest('hex')]));
    writeFileSync(join(evidence, 'packaged-claude-result.json'), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ scope: report.scope, cases: report.cases.length, realProviderTurns: 0, sourceFallbacks: 0 }));
  } catch (error) {
    writeFileSync(join(evidence, 'packaged-claude-failure.json'), JSON.stringify({ ...report, error: String(error), ownedTerminalOutput: owned?.output() ?? null }, null, 2) + '\n');
    throw error;
  } finally { if (owned) await owned.stop(); rmSync(root, { recursive: true, force: true }); }
}
