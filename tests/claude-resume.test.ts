// CLI regression fixtures explicitly use the existing Korean locale.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, symlinkSync, realpathSync, renameSync, appendFileSync, chmodSync, createReadStream, statSync, openSync, writeSync, closeSync, truncateSync, fstatSync, lstatSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { claudeResumeArgument, prepareClaudeResume, readClaudeSession, claudeSessionFiles, managedClaudeResume, validateClaudeTransfer } from '../electron/claude-resume';
import { account as fixtureAccount, temporary, profileGuard } from './helpers';
import { cliMetadataFixture, identityCliFixture } from './fixtures/identity-cli';
import type { Account } from '../shared/types';
import { UsageLedger } from '../electron/usage-ledger';
import { Store } from '../electron/store';
import { TerminalIntegration } from '../electron/terminal-integration';
import { claudeRelaunch, claudeRelaunchArgs } from '../electron/claude-relaunch';
import { prepareFilePublication, readFileSnapshot, invalidatePublication, directoryIdentity } from '../electron/file-publication';
import { ClaudeSettingsOverlays } from '../electron/claude-settings';
import { enterConversationJob, writeConversationRecord } from '../electron/conversation-job-records';

function account(root: string, overrides: Partial<Account> = {}) {
  const current = fixtureAccount(root, overrides);
  current.identity ??= current.email ?? `owned-${current.id}`;
  return current;
}

function transcript(profile: string, id: string, suffix = '', project = '-project') {
  const folder = join(profile, 'projects', project); mkdirSync(folder, { recursive: true });
  const path = join(folder, `${id}.jsonl`);
  writeFileSync(path, JSON.stringify({ type: 'user', sessionId: id, uuid: 'message', message: { role: 'user', content: 'offline fixture' } }) + '\n' + suffix);
  return realpathSync(path);
}
function context(a: ReturnType<typeof account>, id: string, path: string) {
  const args = claudeRelaunchArgs(['--resume', path], { id, path }, a.directory, { CLAUDE_CONFIG_DIR: a.directory }, process.execPath, '/tmp/bundle', directoryIdentity(a.directory));
  return JSON.parse(JSON.parse(args[args.indexOf('--settings') + 1]).processWrapper).at(-1) as string;
}

function largeTranscript(profile: string, id: string, megabytes: number) {
  const path = transcript(profile, id), chunk = Buffer.alloc(64 * 1024, 'x');
  const row = Buffer.from(JSON.stringify({ type: 'system', sessionId: id, padding: 'x'.repeat(64 * 1024 - 256) }) + '\n');
  let length = statSync(path).size;
  const paddingBytes = (megabytes === 257 ? 128 : megabytes) * 1024 * 1024;
  const fd = openSync(path, 'a');
  const append = (bytes: Buffer | string) => {
    const buffer = typeof bytes === 'string' ? Buffer.from(bytes) : bytes;
    for (let offset = 0; offset < buffer.length;) offset += writeSync(fd, buffer, offset, buffer.length - offset);
  };
  try {
    while (length < paddingBytes) { append(row); length += row.length; }
    if (megabytes === 257) {
      append('{"type":"user","sessionId":"' + id + '","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"owned-tool","content":"');
      for (let count = 0; count < 129 * 16; count++) append(chunk);
      append('한😀\\n\\uD83D\\uDE00","unknown":[null,true,false,-0,1.25e-12,{"nested":"retained"}]}]}}\n');
    }
  } finally { closeSync(fd); }
  assert.ok(statSync(path).size > megabytes * 1024 * 1024);
  return path;
}

async function prefixDigest(path: string, size = statSync(path).size) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path, { start: 0, end: size - 1 })) hash.update(bytes);
  return hash.digest('hex');
}

function replaceBytes(path: string, position: number, bytes: Buffer) {
  const fd = openSync(path, 'r+');
  try { assert.equal(writeSync(fd, bytes, 0, bytes.length, position), bytes.length); }
  finally { closeSync(fd); }
}

test('internal Claude relaunch refuses a replaced profile inode before reading its transcript', t => {
  const home = temporary(t), a = account(home), id = randomUUID(), path = transcript(a.directory, id), encoded = context(a, id, path);
  renameSync(a.directory, a.directory + '-original'); mkdirSync(a.directory);
  assert.throws(() => claudeRelaunch(encoded, ['/usr/bin/claude', '--resume', id], { CLAUDE_CONFIG_DIR: a.directory }), /변경/);
  assert.equal(existsSync(join(a.directory, 'projects')), false);
  assert.ok(existsSync(path.replace(a.directory, a.directory + '-original')));
});

test('Claude ordinary and internal resumes refuse conflicted publication history while retaining both versions', t => {
  const home = temporary(t), a = account(home), id = randomUUID(), path = transcript(a.directory, id);
  const encoded = context(a, id, path);
  const previous = readFileSnapshot(a.directory, path)!, bytes = Buffer.concat([previous.bytes, Buffer.from('{"type":"system"}\n')]);
  const receipt = prepareFilePublication(a.directory, path, bytes, previous).publish()!; invalidatePublication(a.directory, receipt);
  assert.throws(() => prepareClaudeResume(home, a, [a], ['--resume', id]), /충돌|중단/);
  assert.throws(() => claudeRelaunch(encoded, ['/usr/bin/claude', '--resume', id], { CLAUDE_CONFIG_DIR: a.directory }), /충돌|중단/);
  assert.deepEqual(readFileSync(path), bytes);
  const record = JSON.parse(readFileSync(receipt, 'utf8')); assert.deepEqual(readFileSync(join(a.directory, record.retained)), previous.bytes);
});

test('Claude explicit UUID resumes preserve options while picker, file, remote and command arguments remain native', () => {
  const id = randomUUID();
  for (const args of [['--model', 'opus', '--resume', id], ['--dangerously-skip-permissions', '-r', id], [`--resume=${id}`], [`-r${id}`], ['--settings', 'auth', '--resume', id], ['--mcp-config', 'mcp', '--resume', id], ['--mcp-config={}', 'auth', '--resume', id], ['--plugin-dir', '/owned/plugin', '--resume', id]]) assert.equal(claudeResumeArgument(args)?.id, id);
  for (const args of [['--resume'], ['--resume', 'name'], ['--resume', '/path/session.jsonl'], ['--', '--resume', id], ['--system-prompt', '--resume', id], ['auth', '--resume', id], ['--teleport', '--resume', id], ['--resume', id, '--help'], ['--resume', id, '--resume', 'named'], ['--continue', '--resume', id]]) assert.equal(claudeResumeArgument(args), null);
});

test('installed Claude launcher opens a default-profile transcript without copying it and records forks separately', async t => {
  const home = temporary(t), a = account(home), id = randomUUID(), original = join(home, '.claude');
  const source = transcript(original, id), bytes = readFileSync(source), other = transcript(original, randomUUID());
  writeFileSync(join(original, '.credentials.json'), 'original-auth'); writeFileSync(join(a.directory, '.credentials.json'), 'selected-auth');
  const store = new Store(join(home, '.swapdesk')); store.state.settings.language = 'ko'; store.state.accounts = [a]; store.state.active.claude = a.id;
  const fixture = join(home, 'claude-fixture');
  writeFileSync(fixture, identityCliFixture([a], `const fs=require('fs');const args=process.argv.slice(2);const file=args[args.indexOf('--resume')+1];if(!fs.existsSync(file)){console.error('No conversation found');process.exit(1);} console.log(JSON.stringify({args,profile:process.env.CLAUDE_CONFIG_DIR,sessionId:JSON.parse(fs.readFileSync(file,'utf8').split('\\n')[0]).sessionId}));`), { mode: 0o700 });
  store.state.settings.claudePath = fixture; store.save();
  const integration = new TerminalIntegration(home, store.directory, process.execPath, resolve('dist-electron/launcher.cjs')); await integration.install('zsh', { claude: fixture });
  const result = spawnSync(join(integration.bin, 'claude'), ['--dangerously-skip-permissions', '--model', 'opus', '--resume', id, '--', '--fork-session'], { cwd: home, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const launched = JSON.parse(result.stdout);
  assert.deepEqual({ ...launched, args: launched.args.slice(0, 5) }, { args: ['--dangerously-skip-permissions', '--model', 'opus', '--resume', source], profile: a.directory, sessionId: id });
  const fork = spawnSync(join(integration.bin, 'claude'), ['--resume', id, '--fork-session'], { cwd: home, encoding: 'utf8' });
  assert.equal(fork.status, 0, fork.stderr);
  assert.deepEqual(JSON.parse(fork.stdout).args.slice(0, 3), ['--resume', source, '--fork-session']);
  const destination = randomUUID();
  const named = spawnSync(join(integration.bin, 'claude'), ['--resume', id, '--fork-session', '--session-id', destination], { cwd: home, encoding: 'utf8' });
  assert.equal(named.status, 0, named.stderr);
  assert.deepEqual(JSON.parse(named.stdout).args.slice(0, 5), ['--resume', source, '--fork-session', '--session-id', destination]);
  const missing = spawnSync(join(integration.bin, 'claude'), ['--resume', randomUUID(), '--fork-session', '--session-id', randomUUID()], { cwd: home, encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /No conversation found/);
  const ledger = new UsageLedger(store.directory);
  try {
    const [unresolved, explicit, branch, parent] = ledger.executions();
    assert.equal(unresolved.nativeId, null);
    assert.equal(parent.nativeId, id);
    assert.equal(branch.nativeId, null);
    assert.notEqual(branch.workId, parent.workId);
    assert.equal(explicit.nativeId, destination);
    assert.equal(explicit.accountId, a.id);
    assert.notEqual(explicit.workId, parent.workId);
    assert.notEqual(explicit.workId, branch.workId);
  } finally { ledger.close(); }
  assert.deepEqual(readFileSync(source), bytes); assert.ok(existsSync(other));
  assert.ok(lstatSync(join(a.directory, 'projects')).isSymbolicLink());
  assert.ok(!existsSync(join(a.directory, 'projects', '-project', `${id}.jsonl`)));
  assert.equal(readFileSync(join(original, '.credentials.json'), 'utf8'), 'original-auth'); assert.equal(readFileSync(join(a.directory, '.credentials.json'), 'utf8'), 'selected-auth');
});

test('installed Claude launcher skips the account dialog only for a conversation command copied from the app', async t => {
  const home = temporary(t), a = account(home), b = account(home), id = randomUUID(); transcript(a.directory, id);
  const store = new Store(join(home, '.swapdesk')); store.state.accounts = [a, b]; store.state.active.claude = b.id;
  const fixture = join(home, 'claude-fixture');
  writeFileSync(fixture, identityCliFixture([a, b], `console.log(JSON.stringify([process.env.CLAUDE_CONFIG_DIR, process.env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG ?? null]));`), { mode: 0o700 });
  store.state.settings.claudePath = fixture; store.save();
  const integration = new TerminalIntegration(home, store.directory, process.execPath, resolve('dist-electron/launcher.cjs')); await integration.install('zsh', { claude: fixture });
  const run = (command: string) => {
    const result = spawnSync('/bin/sh', ['-c', command], { cwd: home, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout);
  };
  const copied = await integration.command(b, { claude: fixture }, true, { sourceId: a.id, nativeId: id });
  assert.deepEqual(run(copied), [b.directory, '1']);
  assert.deepEqual(run(`${copied} -p 'next question'`), [b.directory, '1']);
  const accountOnly = await integration.command(b, { claude: fixture }), picker = await integration.command(b, { claude: fixture }, true);
  const typed = join(integration.bin, 'claude');
  for (const command of [typed, `${typed} --resume ${id}`, `${typed} --resume`, `${typed} --continue`, accountOnly, `${accountOnly} --resume ${id}`, picker])
    assert.deepEqual(run(command), [b.directory, null], command);
});

test('installed Claude launcher refuses an unsafe registered source before spawning or excluding it from resume history', async t => {
  const home = temporary(t), a = account(home), b = account(home), id = randomUUID(), target = transcript(a.directory, id), source = transcript(b.directory, id, '{"type":"system"}\n');
  const targetBytes = readFileSync(target), sourceBytes = readFileSync(source), spawns = join(home, 'owned-spawns.jsonl'), fixture = join(home, 'claude-fixture');
  writeFileSync(fixture, `#!${process.execPath}\nrequire('fs').appendFileSync(${JSON.stringify(spawns)},JSON.stringify(process.argv.slice(2))+'\\n');console.log('Owned native fixture');`, { mode: 0o700 });
  const store = new Store(join(home, '.swapdesk')); store.state.settings.language = 'ko'; store.state.accounts = [a, b]; store.state.active.claude = a.id; store.state.settings.claudePath = fixture; store.save();
  const guard = profileGuard(home, store.directory, () => store.state.accounts); guard(a); guard(b);
  const integration = new TerminalIntegration(home, store.directory, process.execPath, resolve('dist-electron/launcher.cjs')); await integration.install('zsh', { claude: fixture });
  const invoke = (args: string[]) => spawnSync(join(integration.bin, 'claude'), args, { cwd: home, encoding: 'utf8' });
  const baseline = invoke(['--version']); assert.equal(baseline.status, 0, baseline.stderr);
  renameSync(b.directory, b.directory + '-retained'); mkdirSync(b.directory); const replacement = transcript(b.directory, id, '{"type":"different"}\n'), replacementBytes = readFileSync(replacement);
  const blocked = invoke(['--resume', id]); assert.equal(blocked.status, 1); assert.match(blocked.stderr, /계정 폴더가 변경/);
  assert.equal(readFileSync(spawns, 'utf8').trim().split('\n').length, 1);
  assert.deepEqual(readFileSync(target), targetBytes); assert.deepEqual(readFileSync(source.replace(b.directory, b.directory + '-retained')), sourceBytes); assert.deepEqual(readFileSync(replacement), replacementBytes);
});

test('installed Claude launcher refuses a source removed during awaited onboarding identity readback', async t => {
  const home = temporary(t), a = account(home, { email: 'selected@example.test' }), b = account(home), id = randomUUID(), target = transcript(a.directory, id), source = transcript(b.directory, id, '{"type":"system"}\n');
  const targetBytes = readFileSync(target), sourceBytes = readFileSync(source), authCalls = join(home, 'auth-callback'), workCalls = join(home, 'work-executed'), fixture = join(home, 'claude-fixture');
  writeFileSync(join(home, '.claude.json'), '{"hasCompletedOnboarding":true,"lastOnboardingVersion":"owned"}');
  writeFileSync(join(a.directory, '.claude.json'), '{"hasCompletedOnboarding":false,"oauthAccount":{"emailAddress":"selected@example.test"}}');
  writeFileSync(fixture, `#!${process.execPath}\n${cliMetadataFixture()}\nconst fs=require('fs');if(process.argv[2]==='auth'){const probe=${JSON.stringify(authCalls)};const next=fs.existsSync(probe)?'onboarding callback':'preflight';if(next==='onboarding callback')fs.renameSync(${JSON.stringify(b.directory)},${JSON.stringify(b.directory + '-retained')});fs.writeFileSync(probe,next);console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',email:'selected@example.test'}));}else{fs.writeFileSync(${JSON.stringify(workCalls)},'unexpected work');console.log('Unexpected work');}`, { mode: 0o700 });
  const store = new Store(join(home, '.swapdesk')); store.state.settings.language = 'ko'; store.state.accounts = [a, b]; store.state.active.claude = a.id; store.state.settings.claudePath = fixture; store.save();
  const integration = new TerminalIntegration(home, store.directory, process.execPath, resolve('dist-electron/launcher.cjs')); await integration.install('zsh', { claude: fixture });
  const blocked = spawnSync(join(integration.bin, 'claude'), ['--resume', id], { cwd: home, encoding: 'utf8', timeout: 30000 });
  assert.equal(blocked.status, 1, blocked.stdout + blocked.stderr); assert.match(blocked.stderr, /ENOENT|폴더/); assert.equal(readFileSync(authCalls, 'utf8'), 'onboarding callback'); assert.equal(existsSync(workCalls), false);
  const preservedB = join(b.directory + '-retained', 'projects', '-project', `${id}.jsonl`);
  assert.deepEqual(readFileSync(preservedB), sourceBytes);
  assert.deepEqual(readFileSync(target), targetBytes);
  assert.equal(existsSync(join(b.directory + '-retained', `.swapdesk-workspace-originals-${b.id}`)), false);
});

for (const megabytes of [129, 257]) test(`installed Claude launcher resumes over-${megabytes === 129 ? 128 : 256} MiB history after each owned CLI exit${megabytes === 257 ? ' with a 129 MiB tool result' : ''}`, { timeout: 300000 }, async t => {
  let integration: TerminalIntegration | undefined;
  t.after(() => integration?.shutdown());
  const home = realpathSync(temporary(t)), a = account(home), id = randomUUID(); let source = largeTranscript(a.directory, id, megabytes);
  const retained = join(a.directory, `.swapdesk-workspace-originals-${a.id}`, 'projects', '-project', `${id}.jsonl`), common = join(home, '.swapdesk', 'workspaces', 'claude', 'projects', '-project', `${id}.jsonl`);
  const before = statSync(source), originalDigest = await prefixDigest(source), credential = join(a.directory, '.credentials.json');
  writeFileSync(credential, 'fixture selected credential');
  const store = new Store(join(home, '.swapdesk')); store.state.settings.language = 'ko'; store.state.accounts = [a]; store.state.active.claude = a.id;
  const fixture = join(home, 'closed-claude-fixture'), marker = join(home, 'fixture-executions');
  const exitRecord = JSON.stringify({ type: 'system', sessionId: id, fixture: 'fixture_cli_exit' }) + '\n';
  const nativeBody = `
const fs=require('node:fs'),path=require('node:path'),args=process.argv.slice(2),file=args[args.indexOf('--resume')+1];
const expected=path.join(process.env.CLAUDE_CONFIG_DIR,'projects','-project',${JSON.stringify(id + '.jsonl')});
if(fs.realpathSync(file)!==fs.realpathSync(expected)||!fs.existsSync(file))process.exit(2);
fs.appendFileSync(${JSON.stringify(marker)},'spawn\\n');fs.appendFileSync(file,${JSON.stringify(exitRecord)});
console.log(JSON.stringify({id:${JSON.stringify(id)},file,profile:process.env.CLAUDE_CONFIG_DIR}));
`;
  writeFileSync(fixture, identityCliFixture([a], nativeBody), { mode: 0o700 });
  store.state.settings.claudePath = fixture; store.save();
  const boundedRuntime = join(home, 'bounded-runtime');
  writeFileSync(boundedRuntime, `#!/bin/sh\nexec '${process.execPath}' --max-old-space-size=64 "$@"\n`, { mode: 0o700 });
  integration = new TerminalIntegration(home, store.directory, boundedRuntime, resolve('dist-electron/launcher.cjs'));
  await integration.install('zsh', { claude: fixture });
  const invoke = () => spawnSync(join(integration.bin, 'claude'), ['--resume', id], { cwd: home, encoding: 'utf8', timeout: 90000 });
  let sharedInode = 0;
  for (let iteration = 1; iteration <= 2; iteration++) {
    const result = invoke();
    assert.equal(result.error, undefined); assert.equal(result.status, 0, result.stderr);
    source = common;
    assert.deepEqual(JSON.parse(result.stdout), { id, file: source, profile: a.directory });
    if (iteration === 1) sharedInode = statSync(source).ino;
    assert.equal(statSync(source).ino, sharedInode); assert.equal(statSync(source).size, before.size + iteration * Buffer.byteLength(exitRecord));
  }
  assert.equal(sharedInode, before.ino); assert.equal(existsSync(retained), false);
  assert.equal(await prefixDigest(source, before.size), originalDigest);
  assert.equal(readFileSync(marker, 'utf8'), 'spawn\nspawn\n');
  assert.equal(readFileSync(credential, 'utf8'), 'fixture selected credential');
  assert.equal(existsSync(join(home, '.claude')), false); assert.equal(existsSync(join(a.directory, '.swapdesk-publications')), false);
  if (megabytes === 129) return;

  const encoded = context(a, id, source), command = ['/usr/bin/claude', '--resume', id], env = { CLAUDE_CONFIG_DIR: a.directory };
  appendFileSync(source, exitRecord);
  assert.equal(claudeRelaunch(encoded, command, env).args[2], source);
  const lateOffset = 129 * 1024 * 1024;
  replaceBytes(source, lateOffset, Buffer.from('y'));
  assert.throws(() => claudeRelaunch(encoded, command, env), /교체|변경/);
  replaceBytes(source, lateOffset, Buffer.from('x'));
  assert.equal(await prefixDigest(source, before.size), originalDigest);

  const completedSize = statSync(source).size, executions = readFileSync(marker, 'utf8');
  const invalidTails = [
    { bytes: Buffer.from('{broken-json}\n'), expected: /형식|읽을 수 없/ },
    { bytes: Buffer.concat([Buffer.from('{"type":"system","text":"'), Buffer.from([0xff]), Buffer.from('"}\n')]), expected: /형식|UTF-8/ },
  ];
  for (const tail of invalidTails) {
    appendFileSync(source, tail.bytes);
    try {
      const refused = invoke(); assert.equal(refused.error, undefined); assert.equal(refused.status, 1); assert.match(refused.stderr, tail.expected);
      assert.equal(readFileSync(marker, 'utf8'), executions); assert.equal(statSync(source).size, completedSize + tail.bytes.length);
    } finally { truncateSync(source, completedSize); }
  }

  const b = account(home), targetCredential = join(b.directory, '.credentials.json'); writeFileSync(targetCredential, 'fixture target credential');
  writeFileSync(fixture, identityCliFixture([a, b], nativeBody), { mode: 0o700 });
  store.state.accounts = [a, b]; store.state.active.claude = b.id; store.save();
  for (let iteration = 1; iteration <= 2; iteration++) {
    const result = invoke(); assert.equal(result.error, undefined); assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { id, file: source, profile: b.directory });
    assert.equal(realpathSync(join(b.directory, 'projects', '-project', `${id}.jsonl`)), source);
    assert.equal(statSync(source).ino, sharedInode); assert.equal(statSync(source).size, completedSize + iteration * Buffer.byteLength(exitRecord));
  }
  assert.equal(sharedInode, before.ino); assert.equal(existsSync(retained), false);
  assert.equal(readFileSync(credential, 'utf8'), 'fixture selected credential'); assert.equal(readFileSync(targetCredential, 'utf8'), 'fixture target credential');

});

test('Claude self-relaunch keeps the original transcript, account, PID, transition environment and explicit permissions across two restarts', async t => {
  const home = temporary(t), a = account(home), b = account(home), id = randomUUID();
  const source = transcript(join(home, '.claude'), id), bytes = readFileSync(source);
  const policy = join(home, 'policy'); mkdirSync(policy); const settingsFile = join(policy, 'settings.json'), originalSettings = '{"disableAllHooks":true,"permissions":{"deny":["Read(/secret.txt)"]}}'; writeFileSync(settingsFile, originalSettings, { mode: 0o640 });
  const store = new Store(join(home, '.swapdesk')); store.state.settings.language = 'ko'; store.state.accounts = [a, b]; store.state.active.claude = a.id;
  const fixture = join(home, 'claude-fixture');
  writeFileSync(fixture, identityCliFixture([a, b], `
const fs=require('fs');const args=process.argv.slice(2), step=Number(process.env.FIXTURE_RESTART||0);
const file=args[args.indexOf('--resume')+1], settingArg=args[args.indexOf('--settings')+1], settings=JSON.parse(settingArg.startsWith('{')?settingArg:fs.readFileSync(settingArg,'utf8'));
if(!fs.existsSync(file))throw Error('No conversation found');
if(step<2){
  fs.appendFileSync(file,JSON.stringify({type:'system',sessionId:${JSON.stringify(id)},fixtureStep:step})+'\\n');
  const stateFile=${JSON.stringify(store.file)};
  const state=JSON.parse(fs.readFileSync(stateFile,'utf8'));state.active.claude=${JSON.stringify(b.id)};fs.writeFileSync(stateFile,JSON.stringify(state));
  const prefix=JSON.parse(settings.processWrapper);
  const env={...process.env,FIXTURE_RESTART:String(step+1),FIXTURE_ORIGINAL_PID:process.env.FIXTURE_ORIGINAL_PID||String(process.pid),CLAUDE_CODE_TUI_JUST_SWITCHED:step?'default':'fullscreen',CLAUDE_CODE_PROCESS_WRAPPER:settings.processWrapper};
  process.execve(prefix[0],[...prefix,process.argv[1],'--resume',${JSON.stringify(id)},'--permission-mode','plan','--settings',settingArg],env);
}else console.log(JSON.stringify({file,profile:process.env.CLAUDE_CONFIG_DIR,pidPreserved:String(process.pid)===process.env.FIXTURE_ORIGINAL_PID,transition:process.env.CLAUDE_CODE_TUI_JUST_SWITCHED,permission:args[args.indexOf('--permission-mode')+1],hooksOff:settings.disableAllHooks,electronEnv:process.env.ELECTRON_RUN_AS_NODE||null}));
`), { mode: 0o700 });
  store.state.settings.claudePath = fixture; store.save();
  const integration = new TerminalIntegration(home, store.directory, process.execPath, resolve('dist-electron/launcher.cjs')); await integration.install('zsh', { claude: fixture });
  // Claude Code that runs this test after its own relaunch has a wrapper, and the launcher leaves the relaunch to it.
  const result = spawnSync(join(integration.bin, 'claude'), ['--resume', id, '--permission-mode', 'plan', '--settings', settingsFile], { cwd: home, env: { HOME: home, PATH: process.env.PATH }, encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { file: source, profile: a.directory, pidPreserved: true, transition: 'default', permission: 'plan', hooksOff: true, electronEnv: null });
  assert.ok(readFileSync(source).subarray(0, bytes.length).equals(bytes)); assert.equal(readFileSync(source, 'utf8').split('\n').filter(line => line.includes('fixtureStep')).length, 2); assert.equal(readFileSync(settingsFile, 'utf8'), originalSettings);
  assert.ok(lstatSync(join(a.directory, 'projects')).isSymbolicLink());
  assert.equal(existsSync(join(b.directory, 'projects')), false);
});

test('Claude self-relaunch hands the user NODE_OPTIONS back to the CLI when the app runtime refuses the value', t => {
  const home = temporary(t), a = account(home), id = randomUUID(), path = transcript(a.directory, id), cli = join(home, 'claude'), options = '--openssl-legacy-provider';
  writeFileSync(cli, '#!/bin/sh\nprintf "%s|" "$@" "$NODE_OPTIONS" "$SWAPDESK_NODE_OPTIONS" "$ELECTRON_RUN_AS_NODE"\n', { mode: 0o700 });
  const env = { CLAUDE_CONFIG_DIR: a.directory }, electron = createRequire(import.meta.url)('electron') as string;
  const args = claudeRelaunchArgs(['--resume', path], { id, path }, a.directory, env, electron, resolve('dist-electron'), directoryIdentity(a.directory));
  const [command, ...prefix] = JSON.parse(JSON.parse(args[args.indexOf('--settings') + 1]).processWrapper) as string[];
  const result = spawnSync(command, [...prefix, cli, '--resume', id], { cwd: home, env: { HOME: home, PATH: '/usr/bin:/bin', ...env, NODE_OPTIONS: options }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout, `--resume|${path}|${options}|||`);
});

test('Claude relaunch refuses changed accounts or damaged source and leaves unrelated child commands untouched', t => {
  const home = temporary(t), a = account(home), id = randomUUID(), path = transcript(join(home, '.claude'), id);
  const encoded = context(a, id, path);
  const env = { CLAUDE_CONFIG_DIR: a.directory, CLAUDE_CODE_TUI_JUST_SWITCHED: 'fullscreen' };
  const command = ['/usr/bin/claude', '--resume', id];
  assert.equal(claudeRelaunch(encoded, command, env).args[2], path);
  assert.throws(() => claudeRelaunch(encoded, command, { ...env, CLAUDE_CONFIG_DIR: home }), /계정 폴더/);
  writeFileSync(path, '{incomplete');
  assert.throws(() => claudeRelaunch(encoded, command, env), /형식/);
  for (const command of [['/usr/bin/claude', 'agents'], ['/usr/bin/claude', '--resume', randomUUID()]]) assert.deepEqual(claudeRelaunch(encoded, command, env), { binary: command[0], args: command, env });
});

test('Claude relaunch overlay preserves explicit settings and defers to existing process wrappers', t => {
  const home = temporary(t), a = account(home), id = randomUUID(), resume = { id, path: transcript(join(home, '.claude'), id) }, store = new Store(join(home, '.swapdesk')), overlays = new ClaudeSettingsOverlays(store.directory); store.state.settings.language = 'ko';
  const prepare = (args: string[], env = {}) => claudeRelaunchArgs(args, resume, a.directory, env, process.execPath, '/tmp/bundle', directoryIdentity(a.directory), overlays);
  const file = join(home, 'settings.json'), settings = { permissionMode: 'plan', env: { EXAMPLE: 'preserve' } };
  writeFileSync(file, JSON.stringify(settings));
  const args = ['--resume', resume.id, `--settings=${file}`], result = prepare(args), overlayPath = result[2].slice('--settings='.length), overlay = JSON.parse(readFileSync(overlayPath, 'utf8'));
  assert.equal(dirname(overlayPath), dirname(file));
  delete overlay.processWrapper; assert.deepEqual(overlay, settings); assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), settings);
  const literal = ['--resume', resume.id, '--system-prompt', '--settings'];
  assert.deepEqual(prepare(literal).slice(0, literal.length), literal);
  assert.deepEqual(prepare(args, { CLAUDE_CODE_PROCESS_WRAPPER: '/corp/launcher' }), args);
  for (const value of [{ processWrapper: '/corp/launcher' }, { env: { CLAUDE_CODE_PROCESS_WRAPPER: '/corp/launcher' } }]) {
    const explicit = ['--resume', resume.id, '--settings', JSON.stringify(value)]; assert.deepEqual(prepare(explicit), explicit);
    writeFileSync(join(a.directory, 'settings.json'), JSON.stringify(value)); assert.deepEqual(prepare(args), args);
  }
  overlays.abort();
});

test('Claude relaunch pins the source profile and immutable prefix while allowing complete same-inode appends', t => {
  const home = temporary(t), a = account(home), b = account(home), id = randomUUID(), path = transcript(b.directory, id), encoded = context(a, id, path), env = { CLAUDE_CONFIG_DIR: a.directory };
  const command = ['/usr/bin/claude', '--resume', id];
  for (const rows of ['{"type":"system"}\n', '{"type":"assistant","message":{"content":"끊', '\n{"type":"system"}\n']) {
    appendFileSync(path, rows); assert.equal(claudeRelaunch(encoded, command, env).args[2], path);
  }
  const bytes = readFileSync(path); renameSync(path, path + '-retained'); writeFileSync(path, bytes);
  assert.throws(() => claudeRelaunch(encoded, command, env), /교체|변경/);
  renameSync(b.directory, b.directory + '-retained'); mkdirSync(b.directory); transcript(b.directory, id);
  assert.throws(() => claudeRelaunch(encoded, command, env), /변경/);
  const old = Buffer.from(JSON.stringify({ id, path, configDirectory: a.directory, root: directoryIdentity(a.directory) })).toString('base64url');
  assert.throws(() => claudeRelaunch(old, command, env), /새 터미널/);
});

test('Claude relaunch refuses prefix edits and truncation even when the session ID remains valid', t => {
  const home = temporary(t), a = account(home), id = randomUUID(), path = transcript(a.directory, id), encoded = context(a, id, path), original = readFileSync(path), env = { CLAUDE_CONFIG_DIR: a.directory };
  writeFileSync(path, original.toString().replace('offline fixture', 'changed fixture'));
  assert.throws(() => claudeRelaunch(encoded, ['/usr/bin/claude', '--resume', id], env), /교체|변경/);
  writeFileSync(path, JSON.stringify({ type: 'user', sessionId: id }) + '\n');
  assert.throws(() => claudeRelaunch(encoded, ['/usr/bin/claude', '--resume', id], env), /교체|변경/);
});

test('Claude stable reads recheck the source file and profile after complete JSONL validation', t => {
  const home = temporary(t), a = account(home), id = randomUUID(), path = transcript(a.directory, id), bytes = readFileSync(path);
  const read = fs.readSync;
  let identity = statSync(path);
  let replace: (() => void) | undefined;
  const mock = t.mock.method(fs, 'readSync', (fd: number, ...args: any[]) => {
    const result = (read as any)(fd, ...args), current = fstatSync(fd);
    if (current.ino === identity.ino && current.dev === identity.dev && replace) { const action = replace; replace = undefined; action(); }
    return result;
  });
  syncBuiltinESMExports();
  try {
    replace = () => { renameSync(path, path + '-retained'); writeFileSync(path, bytes); };
    assert.throws(() => readClaudeSession(path, id), /변경/); assert.equal(replace, undefined);
    identity = statSync(path);
    replace = () => { renameSync(a.directory, a.directory + '-retained'); mkdirSync(a.directory); transcript(a.directory, id); };
    assert.throws(() => readClaudeSession(path, id), /변경/); assert.equal(replace, undefined);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test('Claude managed resume refuses a job ledger created during its final history readback', t => {
  const home = temporary(t), a = account(home), id = randomUUID(), path = transcript(a.directory, id), bytes = readFileSync(path);
  const identity = statSync(path), read = fs.readSync;
  let reads = 0, ledger: string | undefined;
  const mock = t.mock.method(fs, 'readSync', (fd: number, ...args: any[]) => {
    const result = (read as any)(fd, ...args), current = fstatSync(fd);
    if (current.dev === identity.dev && current.ino === identity.ino && ++reads === 3) {
      ledger = writeConversationRecord({ version: 1, id: randomUUID(), provider: 'claude', nativeId: id, root: directoryIdentity(a.directory), phase: 'conflict', transactions: [] });
    }
    return result;
  });
  syncBuiltinESMExports();
  try { assert.throws(() => managedClaudeResume(a, id, path), /이전 준비|작업 기록/); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(ledger); assert.ok(existsSync(ledger)); assert.deepEqual(readFileSync(path), bytes);
});

test('Claude candidate discovery checks the actual source ledger before reading history and retains legitimate own-job access', t => {
  const home = temporary(t), a = account(home), id = randomUUID(), source = transcript(join(home, '.claude'), id), bytes = readFileSync(source);
  const root = directoryIdentity(join(home, '.claude')), job = { version: 1 as const, id: randomUUID(), provider: 'claude' as const, nativeId: id, root, phase: 'publishing' as const, transactions: [] };
  const ledger = writeConversationRecord(job);
  for (const phase of ['prepared', 'publishing', 'conflict'] as const) {
    writeConversationRecord({ ...job, phase });
    for (const read of [() => claudeSessionFiles(root.path, id), () => readClaudeSession(source, id), () => prepareClaudeResume(home, a, [a], ['--resume', id])]) assert.throws(read, /이전 준비 작업/);
    assert.deepEqual(readFileSync(source), bytes); assert.deepEqual(readdirSync(a.directory), []); assert.ok(existsSync(ledger));
  }
  enterConversationJob(job.id);
  try {
    assert.deepEqual(claudeSessionFiles(root.path, id), [source]);
    assert.equal(prepareClaudeResume(home, a, [a], ['--resume', id])?.path, source);
    assert.equal(managedClaudeResume({ directory: root.path }, id, source), source);
    assert.deepEqual(readFileSync(source), bytes); assert.ok(existsSync(ledger));
  } finally { enterConversationJob(); }
});

test('Claude resume refuses missing registered profiles while treating only an unregistered default as optional', t => {
  const home = temporary(t), a = account(home), b = account(home), id = randomUUID(), target = transcript(a.directory, id), source = transcript(b.directory, id, '{"type":"system"}\n'), targetBytes = readFileSync(target), sourceBytes = readFileSync(source);
  renameSync(b.directory, b.directory + '-retained');
  assert.throws(() => prepareClaudeResume(home, a, [a, b], ['--resume', id]), /ENOENT|폴더/);
  assert.deepEqual(readFileSync(target), targetBytes); assert.deepEqual(readFileSync(source.replace(b.directory, b.directory + '-retained')), sourceBytes);
  assert.equal(prepareClaudeResume(home, a, [a], ['--resume', id])?.path, target); assert.equal(existsSync(join(home, '.claude')), false);
});

test('known Claude UUID discovery finds both ends of a 6001-file project and refuses incomplete project access', t => {
  const home = temporary(t), a = account(home), first = '00000000-0000-4000-8000-000000000000', last = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const firstPath = transcript(a.directory, first), lastPath = transcript(a.directory, last), project = dirname(firstPath);
  for (let index = 1; index <= 5999; index++) writeFileSync(join(project, `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}.jsonl`), 'unrelated owned fixture');
  assert.equal(readdirSync(project).length, 6001);
  assert.deepEqual(claudeSessionFiles(a.directory, first), [firstPath]); assert.deepEqual(claudeSessionFiles(a.directory, last), [lastPath]);
  assert.deepEqual(claudeSessionFiles(a.directory, randomUUID()), []);
  chmodSync(project, 0o000);
  try { assert.throws(() => claudeSessionFiles(a.directory, first), /EACCES|탐색/); }
  finally { chmodSync(project, 0o700); }
  assert.equal(readFileSync(firstPath, 'utf8').includes(first), true); assert.equal(readFileSync(lastPath, 'utf8').includes(last), true);
});

test('a linked project folder only refuses the conversations that are behind it', t => {
  const home = temporary(t), a = account(home), own = randomUUID(), moved = randomUUID(), ownPath = transcript(a.directory, own);
  const outside = join(home, 'disk'), projects = join(a.directory, 'projects'); mkdirSync(outside);
  const away = join(outside, `${moved}.jsonl`); writeFileSync(away, readFileSync(ownPath, 'utf8').replaceAll(own, moved));
  symlinkSync(dirname(ownPath), join(projects, '-same-project')); symlinkSync(join(home, 'unplugged'), join(projects, '-gone')); symlinkSync('-loop', join(projects, '-loop'));
  symlinkSync(outside, join(projects, '-moved'));
  assert.deepEqual(claudeSessionFiles(a.directory, own), [ownPath]); assert.equal(managedClaudeResume(a, own, ownPath), ownPath);
  assert.equal(prepareClaudeResume(home, a, [a], ['--resume', own])?.path, ownPath);
  assert.deepEqual(claudeSessionFiles(a.directory, randomUUID()), []);
  const reason = { message: `링크로 연결된 대화 폴더는 이어서 쓸 수 없습니다: ${join(projects, '-moved', `${moved}.jsonl`)}. 링크를 지우고 원본 폴더를 그 자리로 옮긴 뒤 다시 시도하세요.` };
  assert.throws(() => claudeSessionFiles(a.directory, moved), reason);
  // The copy behind the link can have continued on its own.
  transcript(a.directory, moved); assert.throws(() => managedClaudeResume(a, moved, null), reason);
});

test('looking for a Claude conversation adds two file checks for each project folder without it', t => {
  const home = temporary(t), a = account(home), id = randomUUID();
  const checks = () => {
    const calls = t.mock.method(fs, 'lstatSync'); syncBuiltinESMExports();
    try { assert.deepEqual(claudeSessionFiles(a.directory, id), []); return calls.mock.callCount(); }
    finally { calls.mock.restore(); syncBuiltinESMExports(); }
  };
  transcript(a.directory, randomUUID(), '', '-project-0'); const one = checks();
  for (let index = 1; index <= 20; index++) transcript(a.directory, randomUUID(), '', `-project-${index}`);
  assert.equal(checks() - one, 40);
  const path = transcript(a.directory, id, '', '-project-7'); assert.deepEqual(claudeSessionFiles(a.directory, id), [path]);
  const moved = transcript(a.directory, id, '', '-project-new'); assert.deepEqual(claudeSessionFiles(a.directory, id).sort(), [path, moved].sort());
});

test('Claude resume locates registered account history, follows its longest ancestor and refuses conflicting IDs', t => {
  const home = temporary(t), a = account(home), b = account(home), id = randomUUID();
  const original = transcript(a.directory, id), next = transcript(b.directory, id, '{"type":"system","sessionId":"' + id + '"}\n');
  const bytes = readFileSync(original), result = prepareClaudeResume(home, a, [a, b], [`--resume=${id}`])!;
  assert.deepEqual(result.args, ['--resume', next]); assert.deepEqual(readFileSync(original), bytes);
  writeFileSync(next, readFileSync(next, 'utf8') + '{"type":"mode","mode":"new"}\n');
  assert.equal(prepareClaudeResume(home, a, [a, b], ['--resume', id])?.path, next);
  writeFileSync(original, Buffer.concat([bytes, Buffer.from('{"type":"conflicting"}\n')]));
  assert.throws(() => prepareClaudeResume(home, a, [a, b], ['--resume', id]), /서로 다른 내용/);
  assert.equal(prepareClaudeResume(home, a, [a, b], ['--resume', randomUUID()]), null);
  assert.equal(prepareClaudeResume(home, { ...a, provider: 'codex' }, [a, b], ['--resume', id]), null);
});

test('Claude resume rejects malformed, partial, mismatched or linked transcripts without changing source or destination', t => {
  const home = temporary(t), a = account(home), id = randomUUID(), source = transcript(join(home, '.claude'), id);
  const good = readFileSync(source);
  for (const bytes of [Buffer.from('{"private":"invalid'), Buffer.from('{broken}\n'), Buffer.from('{"type":"user","sessionId":"other"}\n')]) {
    writeFileSync(source, bytes); assert.throws(() => prepareClaudeResume(home, a, [a], ['--resume', id])); assert.deepEqual(readFileSync(source), bytes);
  }
  writeFileSync(source, good);
  mkdirSync(join(a.directory, 'projects/project'), { recursive: true }); symlinkSync(source, join(a.directory, 'projects/project', `${id}.jsonl`));
  assert.throws(() => prepareClaudeResume(home, a, [a], ['--resume', id]), /일반 파일/); assert.deepEqual(readFileSync(source), good);
});

test('Claude resume and transfer keep a last row that its writer left unfinished', t => {
  const home = temporary(t), a = account(home), b = account(home), id = randomUUID(), source = transcript(a.directory, id), good = readFileSync(source);
  const row = Buffer.from(JSON.stringify({ type: 'assistant', sessionId: id, message: { role: 'assistant', content: '쓰다 만 답' } }));
  const continued = Buffer.from('\n' + JSON.stringify({ type: 'user', sessionId: id, message: { role: 'user', content: 'after it' } }) + '\n');
  for (const tail of [row.subarray(0, 20), row.subarray(0, row.length - 5), row, Buffer.concat([row.subarray(0, row.length - 5), continued])]) {
    const bytes = Buffer.concat([good, tail]); writeFileSync(source, bytes);
    assert.equal(prepareClaudeResume(home, a, [a, b], ['--resume', id])?.path, source); assert.equal(managedClaudeResume(a, id, source), source);
    const snapshot = readClaudeSession(source, id).snapshot;
    assert.deepEqual(validateClaudeTransfer(snapshot, b, id, join(b.directory, relative(a.directory, source))), []);
    assert.deepEqual(readFileSync(source), bytes);
  }
});

test('Claude streaming history accepts fragmented Unicode, escaped metadata and nested unknown values', t => {
  const home = temporary(t), a = account(home), id = randomUUID(), source = transcript(a.directory, id);
  const header = JSON.stringify({ type: 'system', sessionId: id }) + '\n \t\r\n';
  const prefix = '{"ty\\u0070e":"assistant","session\\u0049d":"' + id + '","message":{"role":"assistant","content":"';
  for (const fragment of ['한😀', '\\uD83D\\uDE00', '\\n\\t\\"\\\\']) {
    const padding = 'x'.repeat(64 * 1024 - Buffer.byteLength(header + prefix) - 1);
    const row = prefix + padding + fragment + '","sessionId":"nested-other","values":[null,true,false,-0,1.25e-12,{"label":"retained"}]},"extension":{"type":"user","sessionId":"nested-other"}}\r\n';
    assert.equal(JSON.parse(row).type, 'assistant');
    const bytes = Buffer.from(header + row); writeFileSync(source, bytes);
    assert.equal(prepareClaudeResume(home, a, [a], ['--resume', id])?.path, source);
    assert.equal(managedClaudeResume(a, id, source), source); assert.deepEqual(readFileSync(source), bytes);
  }
});

test('Claude streaming history rejects malformed tokens after a fragmented string and keeps source bytes', t => {
  const home = temporary(t), a = account(home), id = randomUUID(), source = transcript(a.directory, id), header = readFileSync(source, 'utf8');
  const prefix = '{"type":"system","padding":"', padding = 'x'.repeat(64 * 1024 - Buffer.byteLength(header + prefix) - 1);
  const invalid = ['","value":01}', '","value":1e+}', '","value":[true,]}', '","value":{"a":false,}}', '\\q"}', '\\u12g4"}', '","sessionId":null}', '","sessionId":"other"}'];
  for (const suffix of invalid) {
    const bytes = Buffer.from(header + prefix + padding + suffix + '\n'); writeFileSync(source, bytes);
    assert.throws(() => prepareClaudeResume(home, a, [a], ['--resume', id]), /형식|읽을 수 없|세션 ID/);
    assert.deepEqual(readFileSync(source), bytes); assert.equal(existsSync(join(a.directory, '.swapdesk-publications')), false);
  }
});

test('explicit Claude source lookup checks chosen history while global lookup still rejects an unreadable default', t => {
  const home = temporary(t), source = account(home), destination = account(home), id = randomUUID();
  const path = transcript(source.directory, id), original = readFileSync(path); symlinkSync(source.directory, join(home, '.claude'));
  assert.throws(() => prepareClaudeResume(home, destination, [source, destination], ['--resume', id]), /폴더/);
  const prepared = prepareClaudeResume(home, destination, [source, destination], ['--resume', id], 'owned');
  assert.equal(prepared?.path, path); assert.deepEqual(readFileSync(path), original);
  const target = transcript(destination.directory, id); writeFileSync(target, original.toString().replace('offline fixture', 'different destination'));
  const divergent = readFileSync(target);
  assert.throws(() => prepareClaudeResume(home, destination, [source, destination], ['--resume', id], 'owned'), /서로 다른/);
  assert.deepEqual(readFileSync(target), divergent); assert.deepEqual(readFileSync(path), original);
});
