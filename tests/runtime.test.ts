// CLI regression fixtures explicitly use the existing Korean locale.
import { test } from 'node:test';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import fs, { mkdirSync, writeFileSync, symlinkSync, readFileSync, renameSync, existsSync, mkdtempSync, rmSync, realpathSync, chmodSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { accountEnv, cliCandidates, cliEnv, findCli, run, ChildScope, safeError } from '../electron/runtime';
import { Store } from '../electron/store';
import { Providers } from '../electron/providers';
import { Sessions } from '../electron/sessions';
import { account, temporary, profileGuard } from './helpers';
import { identityCliFixture } from './fixtures/identity-cli';
import type { TestContext } from 'node:test';
import { TerminalIntegration } from '../electron/terminal-integration';
import { UsageLedger } from '../electron/usage-ledger';
test('recovery journal paths remain readable while actual credential-shaped values are hidden', () => {
  const path = '/owned/.swapdesk-conversation-jobs/record.json', token = 'sk-' + 'x'.repeat(32);
  const message = safeError(new Error(`${path} ${token} Bearer owned-secret`));
  assert.ok(message.includes(path)); assert.ok(!message.includes(token)); assert.ok(!message.includes('owned-secret'));
  const saved = JSON.stringify({ claudeAiOauth: { accessToken: 'owned-access', refreshToken: 'owned-refresh', expiresAt: 1 } });
  for (const text of [saved, JSON.stringify(saved)]) assert.doesNotMatch(safeError(new Error(`unreadable ${text}`)), /owned-(?:access|refresh)/);
});

test('CLI handoff preserves PID, arguments and account environment and reports exec failures without aborting or running a shell', async t => {
  const home = temporary(t), a = account(home), store = new Store(join(home,'.swapdesk'));
  store.state.settings.language = 'ko';
  store.state.settings.accountBanner = false;
  store.state.accounts = [a];store.state.active.claude = a.id;
  const binary = join(home,'owned-cli'),marker = join(home,'must-not-run'),entry=resolve('dist-electron/launcher.cjs');
  const env = {...process.env,OWNED_EXEC_ARGUMENT:"spaces ' and $(must-stay-literal)"};
  const integration = new TerminalIntegration(home,store.directory,process.execPath,entry);
  writeFileSync(binary,`#!${process.execPath}\nconsole.log(JSON.stringify({pid:process.pid,args:process.argv.slice(2),profile:process.env.CLAUDE_CONFIG_DIR,value:process.env.OWNED_EXEC_ARGUMENT}));\n`,{mode:0o700});
  store.state.settings.claudePath = binary;store.save();
  await integration.install('zsh',{claude:binary});
  const launched = await new Promise<{pid:number;stdout:string;stderr:string;code:number|null;signal:NodeJS.Signals|null}>((done,reject)=>{
    const child = spawn(join(integration.bin,'claude'),['--version',env.OWNED_EXEC_ARGUMENT],{cwd:home,env});
    let stdout='',stderr='';child.stdout.on('data',data=>stdout+=data);child.stderr.on('data',data=>stderr+=data);child.on('error',reject);
    child.on('close',(code,signal)=>done({pid:child.pid!,stdout,stderr,code,signal}));
  });
  assert.equal(launched.code,0,launched.stderr);assert.equal(launched.signal,null);
  assert.deepEqual(JSON.parse(launched.stdout),{pid:launched.pid,args:['--version',env.OWNED_EXEC_ARGUMENT],profile:a.directory,value:env.OWNED_EXEC_ARGUMENT});
  const cases = [
    {bytes:`touch '${marker}'\n`,code:126,message:/Invalid executable format/},
    {bytes:'#!/missing-owned-interpreter\n',code:127,message:/interpreter is missing/},
    {bytes:`#!${process.execPath}\n`,mode:0o600,code:1,message:/원본 CLI/},
  ];
  for(const value of cases){
    writeFileSync(binary,value.bytes);chmodSync(binary,value.mode??0o700);
    const result=spawnSync(join(integration.bin,'claude'),['--version'],{cwd:home,env,encoding:'utf8',timeout:10000});
    assert.equal(result.status,value.code,result.stderr);assert.equal(result.signal,null);assert.match(result.stderr,value.message);
    assert.doesNotMatch(result.stderr,/Native stack trace|process.execve failed/);assert.equal(existsSync(marker),false);
  }
});

test('a locked usage ledger does not block the selected CLI, which reports only a start it could not keep', async t => {
  const home=temporary(t),a=account(home,{identity:'owned-print-account'}),store=new Store(join(home,'.swapdesk')),binary=join(home,'owned-print-cli');
  const trace = join(home, 'cli-runs.jsonl');
  const mark = (event: string) => `require('node:fs').appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ event: ${JSON.stringify(event)}, time: Date.now() }) + '\\n');`;
  const cli = identityCliFixture([a], `${mark('work')} console.log('OWNED CLI STARTED '+process.env.CLAUDE_CONFIG_DIR);`)
    .replace("if (fixtureArgs[0] === 'auth' && fixtureArgs[1] === 'status') {", `if (fixtureArgs[0] === 'auth' && fixtureArgs[1] === 'status') { ${mark('identity')}`);
  writeFileSync(binary, cli, { mode: 0o700 });
  store.state.settings.claudePath=binary;store.state.settings.language='ko';store.state.accounts=[a];store.state.active.claude=a.id;store.save();
  const integration=new TerminalIntegration(home,store.directory,process.execPath,resolve('dist-electron/launcher.cjs'));
  await integration.install('zsh',{claude:binary});
  const ledger = new UsageLedger(store.directory), before = ledger.executions().length;
  const launch = () => spawnSync(join(integration.bin,'claude'), ['-p','private-owned-prompt'], { cwd:home, encoding:'utf8', timeout:30_000 });
  try {
    ledger.db.exec('BEGIN IMMEDIATE');
    try {
      const result = launch();
      assert.equal(result.status,0,result.stderr); assert.equal(result.signal,null); assert.ok(result.stdout.includes('OWNED CLI STARTED '+a.directory));
      assert.equal(result.stderr,'');
      const observations = readFileSync(trace,'utf8').trim().split('\n').map(line => JSON.parse(line) as { event:string; time:number });
      const work = observations.at(-1)!, identity = observations.at(-2)!;
      assert.equal(identity.event,'identity'); assert.equal(work.event,'work');
      t.diagnostic(`locked ledger: ${work.time - identity.time}ms from final identity to the provider CLI`);
      assert.ok(work.time - identity.time < 3500, `Fixture waited ${work.time - identity.time}ms after verifying its account`);
      assert.equal(ledger.executions().length,before);
      const queue=join(store.directory,'usage-starts.json'),kept=readFileSync(queue);
      assert.equal(JSON.parse(kept.toString()).length,1);
      writeFileSync(queue,'damaged');
      const lost=launch();
      assert.equal(lost.status,0,lost.stderr);assert.ok(lost.stdout.includes('OWNED CLI STARTED '+a.directory));
      assert.match(lost.stderr,/execution history error ERR_SQLITE_ERROR\/5/);
      assert.doesNotMatch(lost.stderr,/private-owned-prompt|Native stack trace/);
      writeFileSync(queue,kept);
    } finally { ledger.db.exec('ROLLBACK'); }
    assert.equal(ledger.recoverStarts().length,1);
    assert.equal(ledger.executions().length,before+1);
    const next = launch(); assert.equal(next.status,0,next.stderr); assert.doesNotMatch(next.stderr,/execution history error/);
    assert.equal(ledger.executions().length,before+2);
  } finally { ledger.close(); }

});

test('complete stdout captures split UTF-8 bytes and rejects overflow and invalid encoding', async () => {
  const result = await run(process.execPath, ['-e', "const b=Buffer.from('한글𐐀');process.stdout.write(b.subarray(0,1));setTimeout(()=>process.stdout.end(b.subarray(1)),10)"], process.env, { completeStdoutBytes: 64 });
  assert.equal(result.stdout, '한글𐐀'); assert.equal(result.code, 0);
  await assert.rejects(run(process.execPath, ['-e', "process.stdout.end('12345')"], process.env, { completeStdoutBytes: 4 }), /상한/);
  await assert.rejects(run(process.execPath, ['-e', 'process.stdout.end(Buffer.from([0xff]))'], process.env, { completeStdoutBytes: 64 }), /UTF-8/);
});
test('a CLI that gets no input reads the null device, never a socket it could wait on forever', async () => {
  const kind = (options?: Parameters<typeof run>[3]) => run('/usr/bin/stat', ['-f', '%HT'], {}, options).then(result => result.stdout.trim());
  assert.equal(await kind(), 'Character Device');
  assert.equal((await run('/bin/cat', [], {})).stdout, '');
  assert.equal((await run('/bin/cat', [], {}, { input: 'kept' })).stdout, 'kept');
});
test('deadline and stdout overflow return before descendant-owned pipes close', async t => {
  const scope = new ChildScope(); t.after(() => scope.shutdown());
  const root = temporary(t), markers = [join(root, 'timeout-descendant'), join(root, 'overflow-descendant')];
  const check = async (marker: string, options: Parameters<typeof run>[3], expected: RegExp) => {
    const descendant = `process.stderr.write('ready'); setTimeout(() => require('node:fs').writeFileSync(process.argv[1], 'exited'), 1500);`;
    const args = ['-e', `
      require('node:child_process').spawn(process.execPath, ['-e', process.argv[1], process.argv[2]], {
        stdio: ['ignore', process.stdout, process.stderr]
      });
      process.stdin.once('data', data => process.stdout.write(data));
      setInterval(() => {}, 100);
    `, descendant, marker];
    // Start the deadline only after the descendant has written through the inherited pipe.
    const child = scope.spawn(process.execPath, args);
    const [ready] = await once(child.stderr, 'data', { signal: AbortSignal.timeout(5000) });
    assert.equal(ready.toString(), 'ready');
    t.mock.method(scope, 'spawn', () => child, { times: 1 });
    const start = performance.now();
    await assert.rejects(run(process.execPath, args, process.env, { ...options, scope }), expected);
    assert.ok(performance.now() - start < 600, 'The API waited for an inherited pipe');
    assert.equal(existsSync(marker), false);
  };
  await check(markers[0], { timeout: 100 }, /시간/);
  const other = await run(process.execPath, ['-e', "process.stdout.write('other-account')"], process.env, { scope });
  assert.equal(other.stdout, 'other-account');
  await check(markers[1], { timeout: 3000, completeStdoutBytes: 2, input: 'oversized' }, /상한/);
  const end = Date.now() + 2500;
  while (!markers.every(marker => existsSync(marker))) { assert.ok(Date.now() < end, 'Fixture descendant did not finish'); await new Promise(resolve => setTimeout(resolve, 10)); }
});
test('owned scope shutdown drains a TERM-ignoring direct child and never closes another owner', async t => {
  const scope = new ChildScope(), unrelated = new ChildScope();
  t.after(() => unrelated.shutdown());
  const sentinel = unrelated.spawn(process.execPath, ['-e', "setInterval(()=>{},1000)"], { env: process.env });
  const child = scope.spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});process.stdout.write('ready');setInterval(()=>{},1000)"], { env: process.env });
  await new Promise(resolve => child.stdout.once('data', resolve));
  const start = performance.now(); await scope.shutdown();
  assert.ok(performance.now() - start >= 900 && performance.now() - start < 2200);
  assert.equal(child.signalCode, 'SIGKILL'); assert.equal(scope.size, 0); assert.equal(sentinel.exitCode, null); assert.equal(sentinel.signalCode, null);
  await assert.rejects(run(process.execPath, ['-e', ''], process.env, { scope }), /종료 중/);
  assert.equal(await scope.shutdown(), undefined);
});
test('a suspended event loop still gives an owned CLI time to report exit after escalation', async () => {
  const scope = new ChildScope();
  const child = scope.spawn(process.execPath, ['-e',
    "process.on('SIGTERM',()=>{});process.stdout.write('ready');setInterval(()=>{},1000)"]);
  await new Promise(resolve => child.stdout!.once('data', resolve));
  const stopped = scope.shutdown();
  // Stand in for sleep that spans both the initial grace period and a fixed deadline.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2100);
  await stopped;
  assert.equal(child.signalCode, 'SIGKILL');
  assert.equal(scope.size, 0);
});

test('scope closure cancels a pending CLI promise independently of inherited pipes', async t => {
  const scope = new ChildScope(); t.after(() => scope.shutdown());
  const pending = run(process.execPath, ['-e', "process.stdout.write('ready');setInterval(()=>{},1000)"], process.env, { scope });
  const outcome = assert.rejects(pending, /종료 중/);
  await scope.shutdown(); await outcome; assert.equal(scope.size, 0);
});
test('owned scope keeps a live child registered after a process operation error', async t => {
  const scope = new ChildScope(); t.after(() => scope.shutdown());
  const child = scope.spawn(process.execPath, ['-e', "process.stdout.write('ready');setInterval(()=>{},1000)"], { env: process.env });
  await new Promise(resolve => child.stdout.once('data', resolve));
  child.emit('error', new Error('Controlled signal operation failure'));
  child.emit('error', new Error('Controlled retry signal operation failure'));
  assert.equal(scope.size, 1); assert.equal(child.exitCode, null); assert.equal(child.signalCode, null);
  await scope.shutdown(); assert.equal(scope.size, 0); assert.ok(child.signalCode !== null);
});

for (const store of ['file', 'keyring'] as const) test(`a launch refuses a Codex login replaced during preparation when credentials are kept in a ${store}`, async t => {
  const home = temporary(t), a = account(home, { provider: 'codex', email: 'owner@example.test', identity: 'owner-id' }), state = new Store(join(home, '.swapdesk'));
  // The keyring variant keeps the login outside the profile, where SwapDesk cannot observe it.
  const login = store === 'file' ? join(a.directory, 'auth.json') : join(home, 'system-keyring.json');
  const signIn = (identity: string) => writeFileSync(login, JSON.stringify({ identity }), { mode: 0o600 });
  if (store === 'keyring') writeFileSync(join(a.directory, 'config.toml'), 'cli_auth_credentials_store = "keyring"\n', { mode: 0o600 });
  const binary = join(home, 'owned-codex'), other = join(home, 'replace-login');
  writeFileSync(binary, identityCliFixture([a], `console.log('STARTED AS ' + JSON.parse(require('node:fs').readFileSync(${JSON.stringify(login)}, 'utf8')).identity);`)
    .replace('accountId: fixtureIdentity.identity', 'accountId: observeLogin()')
    .replace('const fixtureArgs =', `function observeLogin() {
  const fs = require('node:fs'), { identity } = JSON.parse(fs.readFileSync(${JSON.stringify(login)}, 'utf8'));
  if (fs.existsSync(${JSON.stringify(other)})) fs.writeFileSync(${JSON.stringify(login)}, JSON.stringify({ identity: 'other-id' }));
  return identity;
}
const fixtureArgs =`), { mode: 0o700 });
  state.commit({ accounts: [a], active: { codex: a.id }, settings: { ...state.state.settings, language: 'ko', codexPath: binary, sharedSkills: false } });
  const integration = new TerminalIntegration(home, state.directory, process.execPath, resolve('dist-electron/launcher.cjs'));
  await integration.install('zsh', { codex: binary });
  const launch = () => spawnSync(join(integration.bin, 'codex'), ['exec', 'hello'], { cwd: home, env: { HOME: home, PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 30_000 });
  signIn('owner-id');
  const first = launch(); assert.equal(first.status, 0, first.stderr); assert.match(first.stdout, /STARTED AS owner-id/);
  writeFileSync(other, '');
  const replaced = launch();
  assert.doesNotMatch(replaced.stdout, /STARTED/); assert.notEqual(replaced.status, 0); assert.match(replaced.stderr, /이메일\(owner@example\.test\)은 같지만 계정 ID나 작업 공간이 추가한 계정과 다릅니다/);
});

test('standalone launcher refuses a replaced registered profile before exec', async t => {
  const home = temporary(t), a = account(home, { provider: 'codex' }), store = new Store(join(home, '.swapdesk')); store.state.settings.language = 'ko';
  const marker = join(home, 'spawned'), binary = join(home, 'codex-fixture');
  writeFileSync(binary, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)},'spawned');\n`, { mode: 0o700 });
  store.state.accounts = [a]; store.state.active.codex = a.id; store.state.settings.codexPath = binary; store.save();
  profileGuard(home, store.directory, () => store.state.accounts)(a);
  const integration = new TerminalIntegration(home, store.directory, process.execPath, resolve('dist-electron/launcher.cjs'));
  await integration.install('zsh', { codex: binary });
  const defaults = join(home, '.codex'); mkdirSync(defaults); writeFileSync(join(defaults, 'auth.json'), 'default sentinel');
  renameSync(a.directory, a.directory + '-original'); symlinkSync(defaults, a.directory);
  const result = spawnSync(join(integration.bin, 'codex'), ['login'], { cwd: home, encoding: 'utf8' });
  assert.notEqual(result.status, 0); assert.match(result.stderr, /폴더|프로필/);
  assert.equal(existsSync(marker), false); assert.equal(readFileSync(join(defaults, 'auth.json'), 'utf8'), 'default sentinel');
});

function finderEnvironment(t: TestContext) {
  for (const key of ['PATH', 'NVM_BIN', 'NVM_DIR', 'FNM_DIR', 'VOLTA_HOME', 'ASDF_DATA_DIR', 'MISE_DATA_DIR', 'BUN_INSTALL', 'PNPM_HOME']) {
    const before = process.env[key]; delete process.env[key];
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
  }
  process.env.PATH = '/usr/bin:/bin';
}

test('CLI lookup sorts only Homebrew Node formulas', t => {
  finderEnvironment(t);
  const home = temporary(t), arm = '/opt/homebrew/opt', intel = '/usr/local/opt';
  const names = t.mock.method(fs, 'readdirSync', (path: unknown) =>
    path === arm ? ['node@8', 'unrelated', 'node', 'node@20', 'node@22.3', 'node@x', 'nodejs'] : path === intel ? ['node@9', 'node@24'] : []);
  const order = t.mock.method(String.prototype, 'localeCompare');
  syncBuiltinESMExports();
  try {
    assert.deepEqual(cliEnv(join(home, 'fixture'), home).PATH!.split(':').filter(path => path.startsWith(arm + '/') || path.startsWith(intel + '/')),
      [arm + '/node@20/bin', arm + '/node@8/bin', arm + '/node/bin', intel + '/node@24/bin', intel + '/node@9/bin']);
    assert.ok(order.mock.calls.every(call => call.this !== 'unrelated' && call.arguments[0] !== 'unrelated'));
  } finally { order.mock.restore(); names.mock.restore(); syncBuiltinESMExports(); }
});

test('CLI lookup reuses unchanged Node installations and observes an added or removed version immediately', t => {
  finderEnvironment(t);
  const home = temporary(t), root = join(home, '.nvm/versions/node'), bin = (version: string) => join(root, version, 'bin');
  for (const version of ['v8.17.0', 'v20.1.0']) mkdirSync(bin(version), { recursive: true });
  const read = fs.readdirSync; let listings = 0;
  const names = t.mock.method(fs, 'readdirSync', (...args: any[]) => { if (args[0] === root) listings++; return (read as any)(...args); });
  syncBuiltinESMExports();
  try {
    const bins = () => cliEnv(join(home, 'fixture'), home).PATH!.split(':').filter(path => path.startsWith(root + '/'));
    assert.deepEqual(bins(), [bin('v20.1.0'), bin('v8.17.0')]);
    assert.deepEqual(bins(), [bin('v20.1.0'), bin('v8.17.0')]); assert.equal(listings, 1);
    mkdirSync(bin('v24.0.0'), { recursive: true });
    assert.deepEqual(bins(), [bin('v24.0.0'), bin('v20.1.0'), bin('v8.17.0')]);
    rmSync(join(root, 'v20.1.0'), { recursive: true });
    assert.deepEqual(bins(), [bin('v24.0.0'), bin('v8.17.0')]); assert.equal(listings, 3);
  } finally { names.mock.restore(); syncBuiltinESMExports(); }
});

test('CLI lookup finds bun, pnpm, yarn and earlier local Claude installs after the existing locations', t => {
  finderEnvironment(t);
  const home = temporary(t), settings = new Store(join(home, '.swapdesk')).state.settings;
  const install = (directory: string) => { mkdirSync(join(home, directory), { recursive: true }); writeFileSync(join(home, directory, 'claude'), '#!/bin/sh\n', { mode: 0o700 }); return join(home, directory, 'claude'); };
  const found = (env?: NodeJS.ProcessEnv) => [...cliCandidates('claude', home, settings, path => !path.startsWith(home + '/'), { env })];
  const defaults = ['.bun/bin', 'Library/pnpm/bin', 'Library/pnpm', '.yarn/bin', '.config/yarn/global/node_modules/.bin', '.claude/local'].map(install);
  assert.deepEqual(found(), defaults);
  const existing = ['.local/bin', '.local/share/mise/shims'].map(install);
  assert.deepEqual(found(), [...existing, ...defaults]);
  const moved = ['custom bun/bin', 'custom pnpm/bin', 'custom pnpm'].map(install);
  assert.deepEqual(found({ PATH: '/usr/bin:/bin', BUN_INSTALL: join(home, 'custom bun'), PNPM_HOME: join(home, 'custom pnpm') }), [...existing, ...moved, ...defaults.slice(3)]);
});

test('CLI discovery keeps candidate order, avoids duplicate launchers and never falls back from a skipped explicit path', t => {
  const home = temporary(t), first = join(home, 'first'), alias = join(home, 'alias'), second = join(home, 'second');
  for (const directory of [first, alias, second]) mkdirSync(directory);
  const old = join(first, 'codex'), current = join(second, 'codex');
  writeFileSync(old, `#!${process.execPath}\nconsole.log('old');\n`, { mode: 0o700 });
  writeFileSync(current, `#!${process.execPath}\nconsole.log('current');\n`, { mode: 0o700 });
  symlinkSync(old, join(alias, 'codex'));
  finderEnvironment(t); process.env.PATH = `${first}:${alias}:${second}:/usr/bin:/bin`;
  const settings = new Store(join(home, '.swapdesk')).state.settings, skip = (path: string) => !path.startsWith(home + '/');
  assert.deepEqual([...cliCandidates('codex', home, settings, skip)], [old, current]);
  assert.deepEqual([...cliCandidates('codex', home, { ...settings, codexPath: old }, path => path === old)], []);
  assert.equal(findCli('codex', home, { ...settings, codexPath: old }, path => path === old), '');
});

for (const provider of ['claude', 'codex'] as const) test(`automatic ${provider} discovery selects the original installation behind cmux wrappers`, t => {
  const home = temporary(t), shimBin = join(home, 'cmux-cli-shims/surface'), copiedBin = join(home, 'cmux.app/Contents/Resources/bin');
  const nativeBin = join(home, provider === 'claude' ? '.local/bin' : '.nvm/versions/node/v24.22.1/bin');
  for (const directory of [shimBin, copiedBin, nativeBin]) mkdirSync(directory, { recursive: true });
  const shim = join(shimBin, provider), copied = join(copiedBin, provider), native = join(nativeBin, provider);
  writeFileSync(shim, `#!${process.execPath}\nconsole.log('integration wrapper');\n`, { mode: 0o700 });
  writeFileSync(copied, `#!/bin/sh\n# cmux ${provider} wrapper\nexit 0\n`, { mode: 0o700 });
  writeFileSync(native, `#!${process.execPath}\nconsole.log('original installation');\n`, { mode: 0o700 });
  finderEnvironment(t); process.env.PATH = `${shimBin}:${copiedBin}:${nativeBin}:/usr/bin:/bin`;
  const settings = new Store(join(home, '.swapdesk')).state.settings, skip = (path: string) => !path.startsWith(home + '/');
  assert.deepEqual([...cliCandidates(provider, home, settings, skip)], [native]);
  assert.equal(findCli(provider, home, settings, skip), native);
  assert.deepEqual([...cliCandidates(provider, home, settings, skip, { includeCmux: true })], [shim, copied, native]);
  assert.equal(findCli(provider, home, { ...settings, [`${provider}Path`]: shim }), shim);
});

test('a GUI-launched npm CLI finds Node in the account machine’s separate nvm installation', async t => {
  const home = temporary(t), a = account(home);
  const cli = join(home, '.local/bin/claude'), node = join(home, '.nvm/versions/node/v24.15.0/bin/node');
  mkdirSync(dirname(cli), { recursive: true }); mkdirSync(dirname(node), { recursive: true });
  symlinkSync(process.execPath, node);
  writeFileSync(cli, '#!/usr/bin/env node\nconsole.log(JSON.stringify({profile:process.env.CLAUDE_CONFIG_DIR,args:process.argv.slice(2)}));\n', { mode: 0o700 });
  finderEnvironment(t);
  const result = await run(cli, ['auth', 'status', '--json'], accountEnv(a, cli, home));
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { profile: a.directory, args: ['auth', 'status', '--json'] });
});

test('a symlinked npm CLI uses Node from its installation prefix when the GUI PATH is minimal', async t => {
  const home = temporary(t), prefix = join(home, 'custom node installation'), a = account(home, { provider: 'codex' });
  const target = join(prefix, 'lib/node_modules/example-cli/bin/cli.js'), cli = join(home, '.local/bin/codex');
  mkdirSync(dirname(target), { recursive: true }); mkdirSync(dirname(cli), { recursive: true }); mkdirSync(join(prefix, 'bin'));
  symlinkSync(process.execPath, join(prefix, 'bin/node'));
  writeFileSync(target, '#!/usr/bin/env node\nconsole.log(JSON.stringify({profile:process.env.CODEX_HOME,args:process.argv.slice(2)}));\n', { mode: 0o700 });
  symlinkSync(target, cli); finderEnvironment(t);
  const result = await run(cli, ['login', 'status'], accountEnv(a, cli, home));
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { profile: a.directory, args: ['login', 'status'] });
});

test('login skips an incomplete npm Codex install and preserves an explicit executable choice', async t => {
  const home = mkdtempSync(join(tmpdir(), 'swapdesk-runtime-login-'));
  let providers: Providers | undefined, sessions: Sessions | undefined;
  t.after(async () => {
    const owners = [sessions, providers?.scope].filter((owner): owner is Sessions | ChildScope => owner !== undefined);
    const results = await Promise.allSettled(owners.map(owner => Promise.resolve().then(() => owner.shutdown())));
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Owned runtime login resources did not finish shutdown; the fixture home was preserved.');
    rmSync(home, { recursive: true, force: true });
  });
  const a = account(home, { provider: 'codex' });
  const prefix = join(home, 'homebrew'), packageRoot = join(prefix, 'lib/node_modules/@openai/codex');
  const entry = join(packageRoot, 'bin/codex.js'), broken = join(prefix, 'bin/codex');
  const healthy = join(home, '.nvm/versions/node/v24.11.1/bin/codex');
  for (const path of [dirname(entry), dirname(broken), dirname(healthy)]) mkdirSync(path, { recursive: true });
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: '@openai/codex', bin: { codex: 'bin/codex.js' } }));
  writeFileSync(entry, `#!/usr/bin/env node\nrequire('node:child_process').spawn(require('node:path').join(__dirname, '../vendor/aarch64-apple-darwin/codex/codex'), process.argv.slice(2), {stdio:'inherit'}).on('error', e => { throw e; });\n`, { mode: 0o700 });
  symlinkSync(entry, broken); symlinkSync(process.execPath, join(dirname(healthy), 'node'));
  writeFileSync(healthy, '#!/usr/bin/env node\nconsole.log(JSON.stringify({args:process.argv.slice(2),profile:process.env.CODEX_HOME}));\n', { mode: 0o700 });
  finderEnvironment(t); process.env.PATH = `${dirname(broken)}:${dirname(healthy)}:/usr/bin:/bin`;
  const failed = await run(broken, ['login'], accountEnv(a, broken, home));
  assert.notEqual(failed.code, 0); assert.match(failed.stderr, /ENOENT/); assert.match(failed.stderr, /spawnargs:.*login/);
  const store = new Store(join(home, '.swapdesk')); store.state.settings.language = 'ko'; store.state.accounts = [a];
  providers = new Providers(home, () => store.state.settings, profileGuard(home, store.directory, () => store.state.accounts));
  assert.equal(providers.binary(a), healthy);
  sessions = new Sessions(store, providers, () => {}, () => {}, () => {});
  const session = await sessions.start(a, a.directory, 'Login', 'login');
  const end = Date.now() + 5000;
  while (sessions.terminals.has(session.id)) { assert.ok(Date.now() < end); await new Promise(resolve => setTimeout(resolve, 20)); }
  assert.equal(session.loginState, 'checking');
  assert.deepEqual(JSON.parse(sessions.buffers.get(session.id)!.trim()), { args: ['login'], profile: a.directory });
  store.state.settings.codexPath = broken;
  assert.equal(findCli('codex', home, store.state.settings), '');
  assert.throws(() => providers!.binary(a), error => (error as Error).message.startsWith('Codex CLI 실행을 확인하지 못했습니다 (exit 1)') && (error as Error).message.includes(broken));
  const installed = readFileSync(entry, 'utf8'); writeFileSync(entry, '#!/usr/bin/env node\nsetTimeout(() => {}, 30_000);\n');
  assert.throws(() => providers!.binary(a), /실행을 확인하지 못했습니다 \(ETIMEDOUT\)/); writeFileSync(entry, installed);
  store.state.settings.codexPath = healthy;
  assert.equal(providers.binary(a), healthy);
  assert.match(readFileSync(entry, 'utf8'), /vendor\/aarch64-apple-darwin\/codex\/codex/);
});

for (const provider of ['claude', 'codex'] as const) test(`${provider} fresh external execution survives an unrelated replaced profile while global UUID resume refuses it`, async t => {
  const home = temporary(t), selected = account(home, { provider }), unrelated = account(home, { provider }), store = new Store(join(home, '.swapdesk')); store.state.settings.language = 'ko';
  const marker = join(home, 'selected-execution'), binary = join(home, `${provider}-fixture`);
  writeFileSync(binary, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)},JSON.stringify({args:process.argv.slice(2),root:process.env.${provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'}}));\n`, { mode: 0o700 });
  store.state.accounts = [selected, unrelated]; store.state.active[provider] = selected.id; store.state.settings[`${provider}Path`] = binary; store.save();
  const guard = profileGuard(home, store.directory, () => store.state.accounts); guard(selected); guard(unrelated);
  const integration = new TerminalIntegration(home, store.directory, process.execPath, resolve('dist-electron/launcher.cjs'));
  await integration.install('zsh', { [provider]: binary });
  renameSync(unrelated.directory, unrelated.directory + '-retained'); mkdirSync(unrelated.directory);
  const launch = (args: string[]) => spawnSync(join(integration.bin, provider), args, { cwd: home, encoding: 'utf8' });
  const fresh = launch(['--version']); assert.equal(fresh.status, 0, fresh.stderr);
  assert.equal(JSON.parse(readFileSync(marker, 'utf8')).root, selected.directory);
  rmSync(marker);
  const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const resume = launch(provider === 'codex' ? ['resume', id] : ['--resume', id]);
  assert.notEqual(resume.status, 0); assert.match(resume.stderr, /계정 폴더가 변경/); assert.equal(existsSync(marker), false);
});

for (const provider of ['claude', 'codex'] as const) test(`${provider} shared exact-source resume survives unrelated broken profiles and refuses missing or divergent chosen history`, async t => {
  const home = temporary(t), destination = account(home, { provider, identity: `owned-${provider}` }), source = account(home, { provider }), unrelated = account(home, { provider }), store = new Store(join(home, '.swapdesk')); store.state.settings.language = 'ko';
  const marker = join(home, 'exact-execution'), binary = join(home, `${provider}-fixture`), id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  writeFileSync(binary, identityCliFixture([destination], `require('node:fs').writeFileSync(${JSON.stringify(marker)},JSON.stringify({args:process.argv.slice(2),root:process.env.${provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'}}));\n`), { mode: 0o700 });
  store.state.accounts = [destination, source, unrelated]; store.state.active[provider] = unrelated.id; store.state.settings[`${provider}Path`] = binary; store.save();
  const guard = profileGuard(home, store.directory, () => store.state.accounts); for (const value of store.state.accounts) guard(value);
  const relative = provider === 'codex' ? `sessions/rollout-${id}.jsonl` : `projects/owned/${id}.jsonl`;
  const path = join(source.directory, relative), target = join(destination.directory, relative);
  mkdirSync(dirname(path), { recursive: true });
  const history = provider === 'codex' ? JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n' + JSON.stringify({ type: 'event_msg', payload: { type: 'synthetic', message: 'owned source' } }) + '\n' : JSON.stringify({ type: 'user', sessionId: id, uuid: 'owned-message', message: { role: 'user', content: 'owned source' } }) + '\n';
  writeFileSync(path, history);
  renameSync(unrelated.directory, unrelated.directory + '-retained'); mkdirSync(unrelated.directory);
  const integration = new TerminalIntegration(home, store.directory, process.execPath, resolve('dist-electron/launcher.cjs'));
  await integration.install('zsh', { [provider]: binary });
  const command = await integration.command(destination, { [provider]: binary }, true, { sourceId: source.id, nativeId: id });
  const launch = () => spawnSync('/bin/sh', ['-c', command], { cwd: home, encoding: 'utf8' });
  const resumed = launch(); assert.equal(resumed.status, 0, resumed.stderr);
  const execution = JSON.parse(readFileSync(marker, 'utf8')); assert.equal(execution.root, destination.directory);
  assert.ok(execution.args.includes(provider === 'codex' ? id : realpathSync(path))); assert.equal(execution.args.some((arg: string) => arg.startsWith('--swapdesk-')), false);
  assert.equal(readFileSync(path, 'utf8'), history); rmSync(marker);
  assert.equal(realpathSync(target), realpathSync(path));
  const fork = join(store.directory,'workspaces',provider,provider === 'codex' ? `sessions/duplicate/rollout-${id}.jsonl` : `projects/duplicate/${id}.jsonl`);
  mkdirSync(dirname(fork), { recursive: true }); writeFileSync(fork, history.replace('owned source', 'divergent destination'));
  const divergent = readFileSync(fork); const blocked = launch(); assert.notEqual(blocked.status, 0); assert.equal(existsSync(marker), false); assert.deepEqual(readFileSync(fork), divergent); assert.equal(readFileSync(path,'utf8'),history);
  rmSync(fork);
  rmSync(path); const missing = launch(); assert.notEqual(missing.status, 0); assert.match(missing.stderr, /원본 계정/); assert.equal(existsSync(marker), false);
  const noId = spawnSync(join(integration.bin, provider), ['--swapdesk-account', destination.id, '--swapdesk-source-account', source.id, '--version'], { cwd: home, encoding: 'utf8' });
  assert.notEqual(noId.status, 0); assert.match(noId.stderr, /명시적인 대화 ID/);
  await assert.rejects(integration.command(destination, { [provider]: binary }, false, { sourceId: source.id, nativeId: id }), /대화 ID/);
});
