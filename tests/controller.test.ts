import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, statSync, writeFileSync, readFileSync, mkdirSync, renameSync, rmSync, symlinkSync, fsyncSync, fstatSync, unlinkSync, readdirSync, realpathSync, chmodSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { UsageLedger } from '../electron/usage-ledger';
import { Controller, commandSchema, findChromiumBrowser, type Host } from '../electron/controller';
import { ReadonlyStatus } from '../electron/readonly-status';
import { safeError } from '../electron/runtime';
import { initialAppUpdate } from '../shared/app-updates-copy';
import { directoryIdentity } from '../electron/file-publication';
import { operationError } from '../electron/operation-error';
import { localizeMessage } from '../shared/localization';
import { Store } from '../electron/store';
import { parseStoredState } from '../electron/state-schema';
import { account, claudeLimit, readStoredState, temporary, removeAccount } from './helpers';
import type { Account, ManagedSession, Provider, Snapshot, SwitchOperation, SwitchPreview, WorkspaceInspection } from '../shared/types';
import { unwrapCommandResult, validateSnapshot } from '../shared/response-schema';
import { firstSchedule, scheduleExpectation } from '../shared/schedule-change';
import { accountRemovalRecords, prepareAccountRemoval } from '../shared/account-removal';
import { usageStatus, visibleUsageWindows } from '../shared/usage-status';
import { ProviderReadUnavailableError } from '../electron/providers';
import { normalizeClaudeUsage, normalizeCodexUsage, blankUsage, identityCompatible } from '../electron/domain';
import type { StateFileOperations } from '../electron/state-file';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { activityTone } from '../src/ActivityIcon';
import { unconfirmedResetMessage } from '../shared/reset-credits';
const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {}, copyText: async () => {}, readText: async () => '' };

function temporaryController(t: TestContext, testHost: Host = host) {
  let c: Controller;
  const root = temporary(t, () => c?.shutdown()), data = join(root, '.swapdesk');
  c = new Controller(root, data, testHost, () => {});
  return { root, data, c };
}
function storageIO(store: Store) { return (store as unknown as { writer: { io: StateFileOperations } }).writer.io; }
function useMockCodexReads(controller: Controller) {
  controller.providers.readAccount = async current => {
    const identity = await controller.providers.identity(current);
    if (!identity.connected || !identity.subscription || !identityCompatible(current, identity)) return { identity };
    try { return { identity, usage: await controller.providers.usage(current) }; }
    catch (usageError) { return { identity, usageError }; }
  };
}
function signInFixture(current: Account) {
  current.identity ??= 'owned-account';
  writeFileSync(join(current.directory, '.fixture-auth.json'), JSON.stringify({ accountUuid: current.identity, email: current.email ?? current.identity }));
  if (current.provider === 'codex') writeFileSync(join(current.directory, '.fixture-account-response.json'), JSON.stringify({ account: { type: 'chatgpt', accountId: current.identity, email: current.email, planType: 'plus' } }));
  else writeFileSync(join(current.directory, '.fixture-identity-response.json'), JSON.stringify({ code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: current.email, accountUuid: current.identity, subscriptionType: 'max' }) }));
}

function overlappingCodexFixture(root: string, initiallyUnsupported = true) {
  const binary = join(root, 'codex-probe.mjs'), owner = join(root, 'old-probe'), entered = join(root, 'old-entered'), release = join(root, 'old-release');
  writeFileSync(binary, `#!${process.execPath}
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
const args = process.argv.slice(2);
if (args.includes('--version')) console.log('codex-cli 0.163.0');
else if (args[0] === 'app-server' && args.includes('--help')) console.log('app-server generate-json-schema');
else if (args[0] === 'exec' && args.includes('--help')) console.log('exec --ephemeral --json --skip-git-repo-check --ignore-user-config --model --sandbox --disable');
else if (args.includes('--help')) {
  if (!existsSync(${JSON.stringify(owner)})) { writeFileSync(${JSON.stringify(owner)}, process.env.CODEX_HOME); writeFileSync(${JSON.stringify(entered)}, 'entered'); }
  const old = readFileSync(${JSON.stringify(owner)}, 'utf8') === process.env.CODEX_HOME;
  if (old) { while (!existsSync(${JSON.stringify(release)})) await delay(5); }
  const unsupported = old && ${initiallyUnsupported};
  if (unsupported && args.includes('--no-daemon')) { console.error('unexpected argument --no-daemon'); process.exitCode = 2; }
  else console.log('app-server resume login --no-alt-screen' + (unsupported ? '' : ' --no-daemon'));
} else { console.error('Only offline probes are permitted'); process.exitCode = 2; }
`, { mode: 0o700 });
  return { binary, entered, release };
}
async function waitForProbe(file: string) {
  const deadline = Date.now() + 5000;
  while (!existsSync(file)) { assert.ok(Date.now() < deadline, `Owned CLI probe did not enter ${file}`); await delay(5); }
}

function automaticCodexFixtures(root: string) {
  const firstDirectory = join(root, 'first-bin'), compatibleDirectory = join(root, 'compatible-bin'), log = join(root, 'cli-calls.jsonl');
  mkdirSync(firstDirectory); mkdirSync(compatibleDirectory);
  const first = join(firstDirectory, 'codex'), compatible = join(compatibleDirectory, 'codex'), fixture = pathToFileURL(resolve('tests/fixtures/fake-cli.mjs')).href;
  for (const [binary, supported] of [[first, false], [compatible, true]] as const) writeFileSync(binary, `#!${process.execPath}
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
const args=process.argv.slice(2), binary=${JSON.stringify(binary)}, supported=${supported};
appendFileSync(${JSON.stringify(log)},JSON.stringify({binary,args})+'\\n');
if(args.includes('--version')) { console.log('codex-cli '+(supported?'0.163.0':'0.145.0')); process.exit(0); }
if(args.includes('--help')&&args[0]!=='app-server'&&args[0]!=='exec') {
  if(supported&&existsSync(${JSON.stringify(join(root, 'hold-compatible'))})){writeFileSync(${JSON.stringify(join(root, 'compatible-entered'))},'entered');while(!existsSync(${JSON.stringify(join(root, 'release-compatible'))}))await delay(5);}
  if(!supported&&args.includes('--no-daemon')){console.error('unexpected argument --no-daemon');process.exit(2);}
  console.log('app-server resume login --no-alt-screen'+(supported?' --no-daemon':'')); process.exit(0);
}
await import(${JSON.stringify(fixture)});
`, { mode: 0o700 });
  return { first, compatible, log, path: `${firstDirectory}:${compatibleDirectory}:${process.env.PATH ?? ''}` };
}

test('automatic CLI selection uses the compatible binary for provider work and terminal configuration while explicit paths stay strict', async t => {
  let c!: Controller;
  const originalPath = process.env.PATH; t.after(async () => { process.env.PATH = originalPath; await c?.shutdown(); });
  const root = temporary(t), candidates = automaticCodexFixtures(root); process.env.PATH = candidates.path;
  c = new Controller(root, join(root, '.swapdesk'), host, () => {});
  const a = account(root, { provider: 'codex' }); c.store.commit({ accounts: [a], settings: { ...c.store.state.settings, claudePath: resolve('tests/fixtures/fake-cli.mjs') } });
  const initial = await c.invoke({ type: 'cli.refresh' }) as Snapshot;
  assert.equal(initial.settings.codexPath, ''); assert.equal(initial.cli.codex.path, candidates.compatible); assert.equal(initial.cli.codex.available, true);
  assert.equal(c.providers.binary(a), candidates.compatible);
  await c.invoke({ type: 'terminal.install', shell: 'zsh' });
  assert.equal(JSON.parse(readFileSync(c.terminalIntegration.configFile, 'utf8')).providers.codex, candidates.compatible);
  const login = await c.invoke({ type: 'account.login', id: a.id }) as ManagedSession;
  const deadline = Date.now() + 5000;
  while (login.loginState !== 'complete') { assert.ok(Date.now() < deadline, login.error); await delay(5); }
  let calls = readFileSync(candidates.log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(calls.some(call => call.binary === candidates.compatible && call.args[0] === 'login'));
  assert.ok(calls.some(call => call.binary === candidates.compatible && call.args[0] === 'app-server' && !call.args.includes('--help')));
  assert.ok(!calls.some(call => call.binary === candidates.first && !call.args.includes('--version') && !call.args.includes('--help')));
  const explicit = await c.invoke({ type: 'settings.update', settings: { codexPath: candidates.first }, expected: { codexPath: '' } }) as Snapshot;
  assert.equal(explicit.cli.codex.path, candidates.first); assert.equal(explicit.cli.codex.unsupported, true);
  await assert.rejects(c.invoke({ type: 'account.login', id: a.id }), (error: unknown) => (error as { code?: string }).code === 'unsupported');
  assert.equal(c.store.state.activities[0].title, '로그인 연결을 확인하지 못했습니다.');
  await c.invoke({ type: 'account.refresh', id: a.id });
  assert.equal(a.auth, 'connected'); assert.equal(a.usage.error, undefined); assert.equal(c.snapshot().cli.codex.unsupported, true);
  calls = readFileSync(candidates.log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(calls.some(call => call.binary === candidates.first && call.args[0] === 'app-server' && !call.args.includes('--help')));
  assert.equal(calls.filter(call => call.binary === candidates.compatible && call.args[0] === 'login').length, 1);
});

test('forced CLI discovery rechecks candidate order after an earlier installation becomes compatible', async t => {
  let c!: Controller;
  const originalPath = process.env.PATH; t.after(async () => { process.env.PATH = originalPath; await c?.shutdown(); });
  const root = temporary(t), candidates = automaticCodexFixtures(root); process.env.PATH = candidates.path;
  c = new Controller(root, join(root, '.swapdesk'), host, () => {});
  c.store.commit({ settings: { ...c.store.state.settings, claudePath: resolve('tests/fixtures/fake-cli.mjs') } });
  const initial = await c.invoke({ type: 'cli.refresh' }) as Snapshot; assert.equal(initial.cli.codex.path, candidates.compatible);
  writeFileSync(candidates.first, readFileSync(candidates.compatible, 'utf8').replace(JSON.stringify(candidates.compatible), JSON.stringify(candidates.first)));
  const updated = await c.invoke({ type: 'cli.refresh' }) as Snapshot;
  assert.equal(updated.cli.codex.path, candidates.first); assert.equal(updated.cli.codex.available, true); assert.equal(updated.settings.codexPath, '');
});

for (const fullInFlight of [false, true]) test(`RPC-only initial refresh ${fullInFlight ? 'waits for full discovery' : 'keeps its narrow fallback until full discovery'} and then uses the compatible selection`, async t => {
  let c!: Controller, release = () => {};
  const originalPath = process.env.PATH; t.after(async () => { release(); process.env.PATH = originalPath; await c?.shutdown(); });
  const root = temporary(t), candidates = automaticCodexFixtures(root); process.env.PATH = candidates.path;
  release = () => writeFileSync(join(root, 'release-compatible'), 'release');
  c = new Controller(root, join(root, '.swapdesk'), host, () => {});
  const a = account(root, { provider: 'codex' }); signInFixture(a);
  c.store.commit({ accounts: [a], settings: { ...c.store.state.settings, claudePath: resolve('tests/fixtures/fake-cli.mjs') } });
  let discovery: Promise<unknown> | undefined;
  if (fullInFlight) {
    writeFileSync(join(root, 'hold-compatible'), 'hold'); discovery = c.invoke({ type: 'cli.refresh' });
    await waitForProbe(join(root, 'compatible-entered'));
  }
  const refreshing = c.invoke({ type: 'account.refresh', id: a.id });
  if (fullInFlight) {
    await nextTurn();
    const calls = readFileSync(candidates.log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.ok(!calls.some(call => call.args[0] === 'app-server' && !call.args.includes('--help'))); release();
  }
  await refreshing;
  let calls = readFileSync(candidates.log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const firstRpc = calls.find(call => call.args[0] === 'app-server' && !call.args.includes('--help'));
  assert.equal(firstRpc.binary, fullInFlight ? candidates.compatible : candidates.first);
  if (!fullInFlight) { assert.equal(c.snapshot().cli.codex.path, ''); discovery = c.invoke({ type: 'cli.refresh' }); }
  await discovery; assert.equal(c.snapshot().cli.codex.path, candidates.compatible);
  await c.invoke({ type: 'account.refresh', id: a.id });
  calls = readFileSync(candidates.log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const latestRpc = calls.filter(call => call.args[0] === 'app-server' && !call.args.includes('--help')).at(-1)!;
  assert.equal(latestRpc.binary, candidates.compatible); assert.equal(c.providers.binary(a), candidates.compatible);
});

for (const oldCommand of ['account.login', 'cli.refresh'] as const) test(`a newer forced CLI refresh keeps its result after an older ${oldCommand} probe settles`, async t => {
  let c!: Controller, release = () => {};
  t.after(async () => { release(); await c?.shutdown(); });
  const root = temporary(t), fixture = overlappingCodexFixture(root);
  release = () => writeFileSync(fixture.release, 'release');
  c = new Controller(root, join(root, '.swapdesk'), host, () => {});
  const a = account(root, { provider: 'codex' }); c.store.commit({ accounts: [a], settings: { ...c.store.state.settings, codexPath: fixture.binary, claudePath: resolve('tests/fixtures/fake-cli.mjs') } });
  const pending = c.invoke(oldCommand === 'account.login' ? { type: oldCommand, id: a.id } : { type: oldCommand });
  const oldResult = oldCommand === 'account.login' ? assert.rejects(pending, (error: unknown) => (error as { code?: string }).code === 'unsupported') : pending;
  await waitForProbe(fixture.entered);
  const current = await c.invoke({ type: 'cli.refresh' }) as Snapshot;
  assert.equal(current.cli.codex.available, true); assert.equal(current.cli.codex.unsupported, undefined);
  assert.equal(current.cli.codex.version, 'codex-cli 0.163.0');
  release(); await oldResult;
  assert.deepEqual(c.snapshot().cli.codex, current.cli.codex);
  assert.equal(c.providers.binary(a), fixture.binary); assert.equal(c.sessions.terminals.size, 0);
});

test('a previous CLI selection cannot publish an unsupported result while its replacement is being verified', async t => {
  let c!: Controller, release = () => {};
  t.after(async () => { release(); await c?.shutdown(); });
  const root = temporary(t), old = overlappingCodexFixture(root), replacementRoot = join(root, 'replacement'); mkdirSync(replacementRoot);
  const replacement = overlappingCodexFixture(replacementRoot, false);
  release = () => { writeFileSync(old.release, 'release'); writeFileSync(replacement.release, 'release'); };
  c = new Controller(root, join(root, '.swapdesk'), host, () => {});
  const a = account(root, { provider: 'codex' }); c.store.commit({ accounts: [a], settings: { ...c.store.state.settings, codexPath: old.binary, claudePath: resolve('tests/fixtures/fake-cli.mjs') } });
  const pending = c.invoke({ type: 'account.login', id: a.id }), refused = assert.rejects(pending, (error: unknown) => (error as { code?: string }).code === 'unsupported');
  await waitForProbe(old.entered);
  const changed = c.invoke({ type: 'settings.update', settings: { codexPath: replacement.binary }, expected: { codexPath: old.binary } });
  await waitForProbe(replacement.entered);
  writeFileSync(old.release, 'release'); await refused;
  assert.equal(c.store.state.settings.codexPath, replacement.binary); assert.notEqual(c.snapshot().cli.codex.path, old.binary); assert.equal(c.snapshot().cli.codex.unsupported, undefined);
  writeFileSync(replacement.release, 'release');
  const current = await changed as Snapshot;
  assert.equal(current.cli.codex.available, true); assert.equal(current.cli.codex.path, replacement.binary); assert.equal(c.providers.binary(a), replacement.binary);
});

for (const latestSupported of [true, false]) test(`a positive CLI preflight waits for a newer forced ${latestSupported ? 'supported' : 'unsupported'} result before native login`, async t => {
  let c!: Controller, release = () => {};
  t.after(async () => { release(); await c?.shutdown(); });
  const root = temporary(t), binary = join(root, 'ordered-codex.mjs');
  writeFileSync(binary, `#!${process.execPath}
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const root=${JSON.stringify(root)}, args=process.argv.slice(2), state=join(process.env.CODEX_HOME,'probe-id');
function probeId() {
  if(existsSync(state)) return Number(readFileSync(state,'utf8'));
  const counter=join(root,'counter'), next=existsSync(counter)?Number(readFileSync(counter,'utf8'))+1:1;
  writeFileSync(counter,String(next)); writeFileSync(state,String(next));
  return next;
}
if(args.includes('--version')) {
  console.log('codex-cli 0.163.0');
} else if(args[0]==='app-server'&&args.includes('--help')) console.log('app-server generate-json-schema');
else if(args[0]==='exec'&&args.includes('--help')) console.log('exec --ephemeral --json --skip-git-repo-check --ignore-user-config --model --sandbox --disable');
else if(args.includes('--help')) {
  const id=probeId(), unsupported=id===1||(id===3&&!${latestSupported});
  if(id===2||id===3){writeFileSync(join(root,'entered-'+id),'entered');while(!existsSync(join(root,'release-'+id)))await delay(5);}
  if(unsupported&&args.includes('--no-daemon')){console.error('unexpected argument --no-daemon');process.exitCode=2;}
  else console.log('app-server resume login --no-alt-screen'+(unsupported?'':' --no-daemon'));
} else if(args[0]==='login') { writeFileSync(join(root,'native-login'),'started'); console.log('Login successful.'); }
else { console.error('Unexpected CLI operation'); process.exitCode=2; }
`, { mode: 0o700 });
  release = () => { for (const id of [2, 3]) writeFileSync(join(root, `release-${id}`), 'release'); };
  c = new Controller(root, join(root, '.swapdesk'), host, () => {});
  const a = account(root, { provider: 'codex' }); c.store.commit({ accounts: [a], settings: { ...c.store.state.settings, codexPath: binary, claudePath: resolve('tests/fixtures/fake-cli.mjs') } });
  t.mock.method(c, 'finishLogin', async () => {});
  await c.invoke({ type: 'cli.refresh' }); assert.equal(c.snapshot().cli.codex.unsupported, true);
  let oldSettled = false;
  const pending = c.invoke({ type: 'account.login', id: a.id }).finally(() => { oldSettled = true; });
  const oldResult = latestSupported ? pending : assert.rejects(pending, (error: unknown) => (error as { code?: string }).code === 'unsupported');
  await waitForProbe(join(root, 'entered-2'));
  const oldProbe = (c as unknown as { cliChecks: Map<string, { result: Promise<unknown> }> }).cliChecks.get('codex')!.result;
  const newer = c.invoke({ type: 'cli.refresh' }); await waitForProbe(join(root, 'entered-3'));
  writeFileSync(join(root, 'release-2'), 'release');
  await oldProbe; await nextTurn();
  assert.equal(oldSettled, false); assert.equal(existsSync(join(root, 'native-login')), false);
  writeFileSync(join(root, 'release-3'), 'release'); await newer; await oldResult;
  if (latestSupported) {
    assert.equal(c.snapshot().cli.codex.available, true);
    await waitForProbe(join(root, 'native-login'));
  } else {
    assert.equal(c.snapshot().cli.codex.unsupported, true); assert.equal(c.sessions.terminals.size, 0); assert.equal(existsSync(join(root, 'native-login')), false);
  }
});

async function sharedSkillDisplay(t: TestContext) {
  let c!: Controller; t.after(() => c.shutdown());
  const home = temporary(t), data = join(home, '.swapdesk'), registry = join(data, 'profile-roots.json');
  c = new Controller(home, data, { ...host, deviceTestLoopback: true }, () => {});
  const accounts = c.store.state.accounts, source = join(home, '.codex', 'skills');
  accounts.push(account(home, { provider: 'codex' }), account(home, { provider: 'codex' }));
  mkdirSync(source, { recursive: true });
  for (const a of accounts) symlinkSync(source, join(a.directory, 'skills'), 'dir');
  const bindings = { version: 1, roots: Object.fromEntries(accounts.map(a => [a.id, { provider: a.provider, slug: a.slug, ...directoryIdentity(a.directory) }])) };
  writeFileSync(registry, JSON.stringify(bindings));
  accounts.forEach(c.profileRoots.accessBatch(accounts));
  const ready = await c.sharedSkills.refreshStatus(accounts);
  assert.deepEqual(ready.map(row => row.status), ['shared', 'shared']);
  const [a, b] = accounts, validate = c.profileRoots.validate.bind(c.profileRoots);
  const duringDisplay = (mutate: () => void) => {
    let triggered = false;
    const check = t.mock.method(c.profileRoots, 'validate', (current: Account) => {
      if (!triggered && current === b) { triggered = true; mutate(); }
      validate(current);
    });
    try { const rows = c.sharedSkills.status(accounts); assert.ok(triggered); return rows; }
    finally { check.mock.restore(); }
  };
  return { c, a, b, data, registry, source, bindings, ready, accounts, duringDisplay };
}

test('skill display shares only the synchronous, healthy pass and retains per-row diagnostics', async t => {
  const { c, a, b, accounts, ready, duringDisplay } = await sharedSkillDisplay(t);
  const perRow = t.mock.method(c.profileRoots, 'currentAccessBatch');
  assert.deepEqual(c.snapshot().skillLinks, ready);
  assert.equal(perRow.mock.callCount(), 0);
  let unavailable = true;
  const validate = c.profileRoots.validate.bind(c.profileRoots);
  const check = t.mock.method(c.profileRoots, 'validate', (current: Account) => {
    if (current === a && unavailable) { unavailable = false; throw new Error('profile unavailable'); }
    validate(current);
  });
  assert.deepEqual(c.snapshot().skillLinks, [{ accountId: a.id, status: 'conflict', error: 'profile unavailable' }, ready[1]]);
  check.mock.restore();
  assert.equal(perRow.mock.callCount(), 1);
  assert.deepEqual(c.snapshot().skillLinks, ready);
  const slug = a.slug, changed = duringDisplay(() => { a.slug = 'moved'; });
  a.slug = slug;
  assert.equal(changed[0].status, 'conflict');
  assert.deepEqual(changed[1], ready[1]);
  assert.deepEqual(duringDisplay(() => { accounts.splice(0); }), []);
  assert.deepEqual(c.snapshot().skillLinks, []);
  accounts.push(b);
  assert.equal((await c.sharedSkills.refreshStatus(accounts))[0].status, 'shared');
});

for (const change of ['edit', 'replace', 'move root', 'alias profile', 'replace profile', 'broken link', 'move source']) test(`skill display rejects a stale success during ${change}`, async t => {
  const { c, data, registry, source, bindings, a, b, accounts, duringDisplay } = await sharedSkillDisplay(t);
  const perRow = t.mock.method(c.profileRoots, 'currentAccessBatch');
  const rows = duringDisplay(() => {
    if (change === 'alias profile') {
      renameSync(a.directory, a.directory + '-original'); symlinkSync(b.directory, a.directory, 'dir');
    } else if (change === 'replace profile') {
      renameSync(a.directory, a.directory + '-original'); mkdirSync(a.directory); symlinkSync(source, join(a.directory, 'skills'), 'dir');
    } else if (change === 'move source') {
      renameSync(source, source + '-original');
    } else if (change === 'broken link') {
      const link = join(a.directory, 'skills'); unlinkSync(link); symlinkSync(join(data, 'missing'), link, 'dir');
    } else {
      if (change === 'move root') { renameSync(data, data + '-original'); mkdirSync(data); }
      if (change === 'replace') renameSync(registry, registry + '.old');
      if (change === 'edit') bindings.roots[a.id].slug = 'changed';
      writeFileSync(registry, JSON.stringify(bindings));
    }
  });
  if (change === 'move root') { renameSync(data, data + '-copy'); renameSync(data + '-original', data); }
  assert.equal(rows[0].status, 'conflict');
  assert.equal(perRow.mock.callCount(), 1);
  if (change === 'edit') assert.match(rows[0].error!, /등록/);
  if (change === 'move root') assert.ok(rows.every(row => row.error?.includes('등록 기록이 있는 폴더')));
  if (change === 'alias profile') assert.match(rows[1].error!, /같은 계정 폴더/);
  if (change === 'move source') assert.ok((await c.sharedSkills.refreshStatus(accounts)).every(row => row.status === 'conflict'));
  if (change === 'replace') assert.equal((await c.sharedSkills.refreshStatus(accounts))[0].status, 'shared');
});

test('ten account refreshes coalesce state notifications and use the combined Codex read', async t => {
  let c!: Controller; t.after(() => c.shutdown());
  const root = temporary(t); let notices = 0, reads = 0;
  c = new Controller(root, join(root, '.swapdesk'), host, event => { if (event.type === 'state') notices++; });
  c.store.commit({ accounts: Array.from({ length: 10 }, () => account(root, { provider: 'codex', identity: 'owned-account' })) });
  c.providers.identity = async () => { assert.fail('separate identity query'); };
  c.providers.usage = async () => { assert.fail('separate usage query'); };
  c.providers.readAccount = async () => { reads++; return { identity: { connected: true, subscription: true, email: null, identity: 'owned-account', plan: 'plus' }, usage: blankUsage() }; };
  const result = await c.refreshAll(); await nextTurn();
  assert.equal(reads, 10); assert.equal(result.results.filter(result => result.status === 'success').length, 10);
  assert.ok(notices > 0 && notices <= 2, `${notices} state notifications`);
  assert.ok(readStoredState(c.dataDirectory).accounts.every(current => current.identity === 'owned-account'));
});

test('Codex login completion shares account readback and preserves a separate usage failure', async t => {
  let c!: Controller; t.after(() => c.shutdown());
  const root = temporary(t); c = new Controller(root, join(root, '.swapdesk'), host, () => {});
  const a = account(root, { provider: 'codex', auth: 'unknown', subscription: false });
  const session: ManagedSession = { id: randomUUID(), kind: 'login', accountId: a.id, provider: 'codex', name: 'Login', cwd: a.directory, nativeId: null, transcript: null, state: 'stopped', startedAt: Date.now(), loginState: 'checking' };
  c.store.commit({ accounts: [a], sessions: [session] }); let reads = 0;
  c.providers.identity = async () => { assert.fail('separate identity query'); };
  c.providers.usage = async () => { assert.fail('separate usage query'); };
  c.providers.readAccount = async () => { reads++; return { identity: { connected: true, subscription: true, email: null, identity: 'owned-account', plan: 'plus' }, usageError: new Error('temporary usage failure') }; };
  await c.finishLogin(session);
  assert.equal(reads, 1); assert.equal(session.loginState, 'complete'); assert.equal(a.auth, 'connected'); assert.equal(a.authError, undefined);
  assert.match(a.usage.error!, /temporary usage failure/);
  const stored = readStoredState(c.dataDirectory); assert.equal(stored.accounts[0].identity, 'owned-account'); assert.equal(stored.sessions[0].loginState, 'complete');
});

test('settings preserve shared skill application failure until its readback confirms recovery', async t => {
  let c!: Controller; t.after(() => c.shutdown());
  const root = temporary(t); c = new Controller(root, join(root, '.swapdesk'), host, () => {});
  const accounts = ['Work', 'Home'].map(name => account(root, { name })); c.store.commit({ accounts });
  let recovered = false; t.mock.method(c.sharedSkills, 'sync', () => {});
  t.mock.method(c.sharedSkills, 'refreshStatus', async () => recovered ? [] : ['Work', 'Home'].map(name => ({ accountId: accounts.find(a => a.name === name)!.id, status: 'conflict' as const, error: 'preserved skill conflict' })));
  const failed = await c.invoke({ type: 'settings.update', settings: { sharedSkills: true } }) as Snapshot;
  assert.deepEqual(failed.settingsApplication?.pending, { sharedSkills: true }); assert.match(failed.settingsApplication!.error!, /이유를 확인하세요\. 계정: Work · Home$/);
  assert.deepEqual(readStoredState(c.dataDirectory).settingsApplication, failed.settingsApplication);
  recovered = true; const result = await c.invoke({ type: 'settings.update', settings: {}, expected: { sharedSkills: true } }) as Snapshot;
  assert.equal(result.settingsApplication, undefined); assert.equal(readStoredState(c.dataDirectory).settingsApplication, undefined);
});

test('startup publishes Claude recovery warnings once and retains their individual order and history limit', async t => {
  const { c, data } = temporaryController(t);
  const fixture = resolve('tests/fixtures/fake-cli.mjs');
  const earlier = Array.from({ length: 300 }, (_, i) => ({ id: randomUUID(), at: 300 - i, title: String(i), level: 'info' as const }));
  c.store.commit({ activities: earlier, settings: { ...c.store.state.settings, claudePath: fixture, codexPath: fixture } });
  const directory = join(data, 'claude-settings-overlays');
  mkdirSync(directory, { recursive: true });
  for (const name of ['unrecognized', randomUUID() + '.json', 'leftover']) writeFileSync(join(directory, name), 'invalid');
  const names = readdirSync(directory);
  const writes = t.mock.method(storageIO(c.store), 'renameSync');
  await c.init();
  const saved = readStoredState(data).activities;
  assert.equal(writes.mock.callCount(), 1);
  assert.equal(new Set(saved.map(item => item.id)).size, 300);
  assert.deepEqual(saved.slice(3), earlier.slice(0, 297));
  assert.deepEqual(saved.slice(0, 3).map(item => item.detail?.includes('소유권')), [...names].reverse().map(name => name.endsWith('.json')));
  assert.deepEqual(readdirSync(directory), names);
});

for (const existing of [false, true]) test(`startup refresh leaves a checked ${existing ? 'existing' : 'new'} profile available`, async t => {
  const { root, c } = temporaryController(t);
  const untouched = account(root, { provider: 'codex' });
  c.store.commit({ accounts: [untouched] });
  const add = () => c.invoke({ type: 'account.add', provider: 'codex', name: 'Other profile' }) as Promise<Account>;
  const prior = existing ? await add() : undefined;
  c.store.state.settings.claudePath = c.store.state.settings.codexPath = resolve('tests/fixtures/fake-cli.mjs');
  const reads: string[] = [];
  let hold = false, release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  c.providers.readAccount = async a => {
    reads.push(a.id);
    if (hold) await held;
    return { identity: { connected: true, subscription: false, identity: null, email: null, plan: null } };
  };
  await c.init();
  const checked = prior ?? await add();
  await c.invoke({ type: 'account.refresh', id: checked.id });
  assert.equal(c.account(checked.id).auth, 'error');
  hold = true;
  const round = c.refreshAll('startup');
  const manual = c.invoke({ type: 'accounts.refresh' });
  try {
    await nextTurn();
    await assert.rejects(c.invoke({ type: 'schedule.update', id: checked.id, expected: scheduleExpectation(checked.schedule), enabled: true }), /구독 계정으로 로그인 상태/);
  } finally { release(); await round; }
  const report = await round;
  assert.deepEqual(await manual, report);
  assert.deepEqual(report.results.find(row => row.accountId === checked.id), { accountId: checked.id, status: 'skipped', reason: 'startup' });
  assert.deepEqual(reads, [checked.id, untouched.id]);
  reads.length = 0;
  await c.refreshAll();
  assert.deepEqual(reads.sort(), [checked.id, untouched.id].sort());
});

test('local startup completes while a remote poll waits and shutdown drains that poll', async t => {
  const root = temporary(t), c = new Controller(root, join(root, '.swapdesk'), { ...host, deviceTestLoopback: true }, () => {});
  c.store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  c.store.state.settings.codexPath = resolve('tests/fixtures/fake-cli.mjs');
  await c.devices.configure({ enabled: true, name: 'Owned device', address: '127.0.0.1', port: 0 });
  let release!: () => void, entered!: () => void, finished = false;
  const blocked = new Promise<void>(resolve => { release = resolve; }), waiting = new Promise<void>(resolve => { entered = resolve; });
  t.mock.method(c.devices, 'poll', async () => { entered(); await blocked; });
  try {
    await c.init(); await waiting;
    assert.equal(c.cli.claude.available, true); assert.equal(c.cli.codex.available, true);
    const drain = c.shutdown().then(() => { finished = true; });
    await nextTurn(); assert.equal(finished, false);
    release(); await drain; assert.equal(finished, true);
  } finally { release(); await c.shutdown(); }
});

test('shutdown waits for the pending device cache publication and reads the committed generation', async t => {
  let c!: Controller, release = () => {};
  t.after(async () => { release(); await c?.shutdown(); });
  const root = temporary(t), directory = join(root, '.swapdesk'), peerId = randomUUID();
  mkdirSync(directory);
  writeFileSync(join(directory, 'devices.json'), JSON.stringify({
    version: 1, id: randomUUID(), name: 'Before', enabled: true, address: '127.0.0.1', port: 0, viewers: [],
    peers: [{ id: peerId, name: 'Test peer', address: '127.0.0.1', port: 9, token: 'b'.repeat(64), fetchedAt: null }],
  }));
  c = new Controller(root, directory, { ...host, deviceTestLoopback: true }, () => {});
  await c.devices.configure({ enabled: true, name: 'Before', address: '127.0.0.1', port: 0 }); await c.devices.drain();
  const before = JSON.parse(readFileSync(c.devices.cacheFile, 'utf8')).epoch;
  const worker = (c.devices as unknown as { cacheWorker: import('node:worker_threads').Worker }).cacheWorker;
  const post = worker.postMessage.bind(worker); let pending: unknown;
  const held = t.mock.method(worker, 'postMessage', (payload: unknown) => { pending = payload; });
  release = () => { held.mock.restore(); if (pending) { const payload = pending; pending = undefined; post(payload); } };
  const current = c.devices.snapshot(); await c.devices.configure({ enabled: true, name: 'After', address: current.address, port: current.port });
  const expected = JSON.parse(readFileSync(c.devices.file, 'utf8')).cacheEpoch; assert.notEqual(expected, before);
  let settled = false; const shutdown = c.shutdown().finally(() => { settled = true; });
  await nextTurn(); assert.ok(pending); assert.equal(settled, false); assert.equal(JSON.parse(readFileSync(c.devices.cacheFile, 'utf8')).epoch, before);
  release(); await shutdown;
  const committed = JSON.parse(readFileSync(c.devices.cacheFile, 'utf8'));
  assert.equal(committed.epoch, expected);
  assert.deepEqual(committed.peers.map((peer: { id: string }) => peer.id), [peerId]);
  assert.equal((c.devices as unknown as { cacheWorker?: unknown }).cacheWorker, undefined);
});

test('shutdown surfaces a rejected device drain after waiting for it', async t => {
  let c!: Controller, fail = () => {};
  t.after(async () => { fail(); await c?.shutdown().catch(() => {}); });
  const root = temporary(t); c = new Controller(root, join(root, '.swapdesk'), host, () => {});
  const failure = new Error('owned device drain failure');
  const pending = new Promise<void>((_resolve, reject) => { fail = () => reject(failure); });
  t.mock.method(c.devices, 'drain', () => pending);
  let settled = false; const shutdown = c.shutdown(); void shutdown.then(() => { settled = true; }, () => { settled = true; });
  const rejected = assert.rejects(shutdown, (error: unknown) => error instanceof AggregateError && error.errors.includes(failure));
  await nextTurn(); assert.equal(settled, false); fail(); await rejected;
});

for (const boundary of ['before', 'during'] as const) test(`work identity change ${boundary} preparation refuses start and restart`, async t => {
  let c!: Controller; t.after(() => c.shutdown());
  const root = temporary(t); c = new Controller(root, join(root, '.swapdesk'), host, () => {});
  const a = account(root, { identity: 'registered-A' }); c.store.commit({ accounts: [a] });
  c.store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  let current = boundary === 'before' ? 'other-B' : 'registered-A', preparations = 0, dispatches = 0;
  c.providers.identity = async () => ({ connected: true, subscription: true, email: null, identity: current, plan: 'max' });
  t.mock.method(c as any, 'prepareWork', async () => { preparations++; current = 'other-B'; });
  t.mock.method(c.sessions, 'start', async () => { dispatches++; throw new Error('must not start'); });
  t.mock.method(c.sessions, 'restart', async () => { dispatches++; throw new Error('must not restart'); });
  await assert.rejects(c.invoke({ type: 'session.start', id: a.id, cwd: root, name: 'Identity check' }), /로그인 계정이 다릅니다/);
  const session: ManagedSession = { id: randomUUID(), accountId: a.id, provider: a.provider, kind: 'work', name: 'Stopped work', cwd: root, nativeId: null, transcript: null, state: 'stopped', startedAt: Date.now() };
  c.store.commit({ sessions: [session] });
  // The refusal is kept on the account until a later check confirms the registered login again.
  assert.equal(a.auth, 'error'); current = 'registered-A'; await c.refresh(a); assert.equal(a.auth, 'connected');
  current = boundary === 'before' ? 'other-B' : 'registered-A';
  await assert.rejects(c.invoke({ type: 'session.restart', id: session.id }), /로그인 계정이 다릅니다/);
  assert.equal(dispatches, 0); assert.equal(preparations, boundary === 'before' ? 0 : 2);
  assert.equal(a.identity, 'registered-A'); assert.equal(readStoredState(c.dataDirectory).accounts[0].identity, 'registered-A');
});

test('removal requires the reviewed set even when an archived session is replaced without changing the count', async t => {
  let c!: Controller; t.after(() => c.shutdown());
  const root = temporary(t); c = new Controller(root, join(root, '.swapdesk'), host, () => {});
  const original = account(root, { authError: 'Check profile' }), other = account(root, { name: 'Other' });
  const session: ManagedSession = { id: randomUUID(), accountId: original.id, provider: original.provider, kind: 'work',
    name: 'Past work', cwd: root, nativeId: null, transcript: null, state: 'stopped', startedAt: 1, archivedAt: 2 };
  c.store.commit({ accounts: [original, other], active: { claude: original.id }, sessions: [session] });
  const { command } = await prepareAccountRemoval(c.snapshot(), original.id);
  assert.equal(commandSchema.safeParse({ type: command.type, id: original.id }).success, false);
  assert.equal(commandSchema.safeParse({ ...command, revision: '' }).success, false);
  const replacement = { ...session, id: randomUUID() };
  c.store.commit({ sessions: [replacement] });
  await assert.rejects(c.invoke(command), /바뀌어 제거하지/);
  const retained = readStoredState(c.dataDirectory);
  assert.equal(retained.sessions[0].id, replacement.id);
  assert.equal(retained.active.claude, original.id);
  assert.equal(retained.accounts.length, 2);
  const current = await prepareAccountRemoval(c.snapshot(), original.id);
  const alert = c.store.state.notifications!.find(n => n.accountId === original.id)!;
  await c.invoke({ type: 'notifications.read', ids: [alert.id] });
  c.store.commit({ accounts: [{ ...original, usage: { ...original.usage, updatedAt: Date.now() } }, other],
    sessions: [replacement, { ...session, accountId: other.id }] });
  assert.equal((await prepareAccountRemoval(c.snapshot(), original.id)).command.revision, current.command.revision);
  await c.invoke(current.command);
  const saved = readStoredState(c.dataDirectory);
  assert.deepEqual(saved.accounts.map(a => a.id), [other.id]);
  assert.deepEqual(saved.sessions.map(s => s.id), [session.id]);
  assert.equal(saved.active.claude, undefined);
  assert.equal(saved.notifications?.length, 0);
  assert.ok(existsSync(original.directory));
});

test('removing a source account binds approval to its switch rows and retains other sources', async t => {
  const { root, data, c } = temporaryController(t);
  const source = account(root), peer = account(root), target = account(root);
  const sources = [source, source, peer];
  const sessions: ManagedSession[] = sources.map((_, i) => ({
    id: randomUUID(), accountId: target.id, provider: target.provider, kind: 'work', name: 'Work ' + i,
    cwd: root, nativeId: null, transcript: null, state: 'stopped', startedAt: 1,
  }));
  const entries = sessions.map((session, i) => ({
    sessionId: session.id, name: session.name, phase: 'completed' as const,
    source: { accountId: sources[i].id, nativeId: null, transcript: null },
    target: { accountId: target.id, nativeId: null, transcript: null },
  }));
  const operation = { id: randomUUID(), previewId: randomUUID(), targetId: target.id, provider: target.provider,
    revision: 3, createdAt: 1, updatedAt: 2, entries, status: 'complete' as const };
  c.store.commit({ accounts: [source, peer, target], sessions });
  c.store.commitSwitch({ ...operation, status: 'partial', entries: [entries[0], entries[1], { ...entries[2], phase: 'failed' }] });
  for (const a of [source, peer, target]) await assert.rejects(removeAccount(c, a.id), /전환 복구/);
  c.store.commitSwitch(operation);
  assert.deepEqual([source, peer, target].map(a =>
    accountRemovalRecords(c.store.state, a.id).removedSwitchEntries.length), [2, 1, 3]);
  const { command } = await prepareAccountRemoval(c.snapshot(), source.id);
  c.sessions.remove(sessions[0].id);
  await assert.rejects(c.invoke(command), /바뀌어 제거하지/);
  await removeAccount(c, source.id);
  const saved = readStoredState(data);
  assert.deepEqual(saved.switchOperations, [{ ...operation, entries: [entries[2]] }]);
  assert.deepEqual(saved.sessions.map(row => row.id), sessions.slice(1).map(row => row.id));
  await removeAccount(c, target.id);
  assert.deepEqual(readStoredState(data).switchOperations, []);
});

test('removing an account retains its service for activity filters without reassigning events after restart', async t => {
  const root = temporary(t), c = new Controller(root, join(root, '.swapdesk'), host, () => {});
  c.store.state.settings.codexPath = c.store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  const original = await c.invoke({ type: 'account.add', provider: 'codex', name: 'Studio' }) as Account;
  const registration = c.store.state.activities.find(event => event.accountId === original.id)!;
  c.store.log('global');
  await removeAccount(c, original.id);
  c.store.log('late warning', 'error', original.id);
  const replacement = await c.invoke({ type: 'account.add', provider: 'claude', name: original.name }) as Account;
  await c.shutdown();
  const { activities } = new Store(c.store.directory).state;
  assert.equal(activities.find(event => event.id === registration.id)?.accountId, original.id);
  const removed = activities.filter(event => event.accountId === original.id);
  assert.equal(removed.length, 3);
  assert.ok(removed.every(event => event.provider === 'codex'));
  assert.equal(activities.find(event => event.title === 'global')?.provider, undefined);
  assert.ok(activities.some(event => event.accountId === replacement.id && event.provider !== 'codex'));
});

test('notification commands persist only selected visible occurrences and retain activity history', async t => {
  const { root, data, c } = temporaryController(t);
  c.store.commit({ accounts: [account(root, { authError: 'first error' }), account(root, { authError: 'second error' })] });
  c.store.log('keep activity');
  const initial = c.snapshot(), first = initial.notifications![0], second = initial.notifications![1];
  await c.invoke({ type: 'notifications.read', ids: [first.id] });
  assert.equal(c.snapshot().notifications!.find(n => n.id === first.id)!.read, true);
  assert.equal(c.snapshot().notifications!.find(n => n.id === second.id)!.read, false);
  await c.invoke({ type: 'notifications.dismiss', ids: [first.id, randomUUID()] });
  assert.equal(c.snapshot().notifications!.filter(n => !n.dismissed).length, 1);
  await c.invoke({ type: 'notifications.dismiss', ids: [second.id] });
  assert.ok(readStoredState(data).notifications!.every(n => n.read && n.dismissed));
  assert.deepEqual(c.snapshot().activities, initial.activities);
  const bytes = readFileSync(c.store.file);
  assert.ok(commandSchema.safeParse({ type: 'notifications.dismiss', ids: Array.from({ length: 1001 }, () => randomUUID()) }).success);
  for (const command of [{ type: 'notifications.read', ids: [] }, { type: 'notifications.dismiss', ids: ['bad-id'] }, { type: 'notifications.read', ids: [first.id], all: true }]) await assert.rejects(c.invoke(command), /요청 형식/);
  assert.deepEqual(readFileSync(c.store.file), bytes);
});

test('repeated signed-out and unsubscribed identity readback preserves dismissed login notifications', async t => {
  for (const connected of [false, true]) {
    t.after(() => c.shutdown());
    const root = temporary(t), c = new Controller(root, join(root, '.swapdesk'), host, () => {});
    const a = account(root, { provider: 'codex' }); c.store.commit({ accounts: [a] });
    let identity = { connected, subscription: false, email: null, identity: 'owned-id', plan: null };
    t.mock.method(c.providers, 'identity', async () => identity); t.mock.method(c.providers, 'usage', async () => blankUsage());
    useMockCodexReads(c);
    await c.refresh(a);
    const first = c.snapshot().notifications!.find(n => n.kind === 'auth')!;
    await c.invoke({ type: 'notifications.dismiss', ids: [first.id] });
    await c.refresh(a); await c.refresh(a);
    assert.ok(c.snapshot().notifications!.find(n => n.id === first.id)!.dismissed);
    identity = { ...identity, connected: true, subscription: true }; await c.refresh(a);
    assert.ok(!c.snapshot().notifications!.some(n => n.kind === 'auth'));
    identity = { ...identity, connected, subscription: false }; await c.refresh(a);
    const recurring = c.snapshot().notifications!.find(n => n.kind === 'auth')!;
    assert.notEqual(recurring.id, first.id); assert.equal(recurring.dismissed, false);
  }
});

test('successful limit readback clears a denied manual kickoff warning on an off schedule', async t => {
  t.after(() => c.shutdown());
  const root = temporary(t), c = new Controller(root, join(root, '.swapdesk'), host, () => {});
  const a = account(root, { provider: 'codex' }); a.schedule.enabled = false; a.schedule.state = 'off'; a.schedule.nextRunAt = null;
  c.store.commit({ accounts: [a], settings: { ...c.store.state.settings, codexPath: resolve('tests/fixtures/fake-cli.mjs') } });
  const blocked = { ...blankUsage(), source: 'codex' as const, codexAccess: { accountId: null, ordinaryUsageAllowed: false, spendControlReached: false, rateLimitReachedType: null } };
  let usage = blocked, sends = 0;
  t.mock.method(c.providers, 'identity', async () => ({ connected: true, subscription: true, email: null, identity: 'verified-id', plan: null }));
  t.mock.method(c.providers, 'usage', async () => usage);
  useMockCodexReads(c);
  t.mock.method(c.providers, 'kickoff', async () => { sends++; throw new Error('must not send'); });
  await assert.rejects(c.invoke({ type: 'schedule.run', id: a.id }), /Codex가 일반 사용/);
  const first = c.snapshot().notifications!.find(n => n.kind === 'access')!;
  assert.equal(c.snapshot().notifications!.length, 1); assert.equal(a.schedule.state, 'off'); assert.ok(a.schedule.error);
  await c.invoke({ type: 'notifications.dismiss', ids: [first.id] });
  await c.refresh(a); assert.ok(c.snapshot().notifications!.find(n => n.id === first.id)!.dismissed);
  usage = { ...blocked, codexAccess: { ...blocked.codexAccess, ordinaryUsageAllowed: true } }; await c.refresh(a);
  assert.equal(a.schedule.error, undefined); assert.equal(a.schedule.enabled, false); assert.equal(sends, 0); assert.equal(c.snapshot().notifications!.length, 0);
});

test('Unicode account registration preserves readable folder identity through restart', async t => {
  let c!: Controller; t.after(() => c?.shutdown());
  const root = temporary(t), data = join(root, '.swapdesk'); c = new Controller(root, data, host, () => {});
  const name = 'a' + '𐐀'.repeat(24);
  await c.invoke({ type: 'account.add', provider: 'codex', name });
  const added = c.snapshot().accounts[0];
  assert.equal(added.slug, 'a' + '𐐨'.repeat(24)); assert.equal(added.directory, join(root, '.codex-' + added.slug));
  await c.shutdown();
  c = new Controller(root, data, host, () => {});
  assert.deepEqual(c.snapshot().accounts[0], added);
  assert.equal(c.profileRoots.verify(added, c.store.state.accounts).ino, String(statSync(added.directory).ino));
});
test('failed profile registration removes only an empty unchanged unpublished folder', async t => {
  const { root, c } = temporaryController(t);
  const existing = join(root, '.codex-kept'); mkdirSync(existing); writeFileSync(join(existing, 'sentinel'), 'keep');
  t.mock.method(c.profileRoots, 'verify', () => { throw new Error('controlled pre-registration failure'); });
  await assert.rejects(c.invoke({ type: 'account.add', provider: 'codex', name: 'Kept' }), /controlled/);
  assert.equal(existsSync(existing + '-2'), false); assert.equal(readFileSync(join(existing, 'sentinel'), 'utf8'), 'keep');
  assert.equal(c.snapshot().accounts.length, 0);
});
test('failed account publication preserves a directory already referenced by the profile registry', async t => {
  const { root, c } = temporaryController(t);
  const io = storageIO(c.store), original = io.fsyncSync;
  try {
    io.fsyncSync = () => { throw new Error('controlled state publication failure'); };
    await assert.rejects(c.invoke({ type: 'account.add', provider: 'codex', name: 'Referenced' }), /controlled/);
    assert.equal(c.snapshot().accounts.length, 0);
    const directory = join(root, '.codex-referenced'); assert.ok(existsSync(directory)); assert.deepEqual(readdirSync(directory), []);
    const saved = JSON.parse(readFileSync(join(c.store.directory, 'profile-roots.json'), 'utf8'));
    assert.equal(Object.values(saved.roots).length, 1); assert.equal((Object.values(saved.roots)[0] as any).requested, directory);
  } finally { io.fsyncSync = original; }
});
test('profile registration cleanup preserves the folder when a published registry root is replaced', async t => {
  const root = temporary(t), data = join(root, '.swapdesk'), c = new Controller(root, data, host, () => {});
  t.after(() => c.devices.close());
  const verify = c.profileRoots.verify.bind(c.profileRoots);
  t.mock.method(c.profileRoots, 'verify', (a: Account, accounts: Account[]) => { const identity = verify(a, accounts); renameSync(data, data + '-preserved'); mkdirSync(data); return identity; });
  await assert.rejects(c.invoke({ type: 'account.add', provider: 'codex', name: 'Referenced' }), /변경|저장/);
  const saved = JSON.parse(readFileSync(join(data + '-preserved', 'profile-roots.json'), 'utf8'));
  assert.equal(Object.values(saved.roots).length, 1); assert.ok(existsSync(join(root, '.codex-referenced')));
  assert.deepEqual(readdirSync(data), []); assert.deepEqual(readdirSync(join(root, '.codex-referenced')), []);
});
for (const auth of ['error', 'signed-out', 'unknown'] as const) test(`enabled reservations can be disabled after ${auth} readback and cannot be enabled without a subscription`, async t => {
  const { root, c } = temporaryController(t), a = account(root, { provider: 'codex', auth, subscription: false });
  c.store.state.accounts.push(a); c.store.save(); let sends = 0;
  c.providers.kickoff = async () => { sends++; };
  await c.invoke({ type: 'account.update', id: a.id, schedule: { expected: scheduleExpectation(a.schedule), enabled: false } });
  assert.equal(a.schedule.enabled, false); assert.equal(a.schedule.state, 'off'); assert.equal(a.schedule.nextRunAt, null);
  assert.equal(readStoredState(c.store.directory).accounts[0].schedule.enabled, false);
  await c.scheduler.tick(); assert.equal(sends, 0);
  await assert.rejects(c.invoke({ type: 'account.update', id: a.id, schedule: { expected: scheduleExpectation(a.schedule), enabled: true } }), /구독/);
  assert.equal(a.schedule.enabled, false); assert.equal(readStoredState(c.store.directory).accounts[0].schedule.enabled, false);
});

test('optional device export failure preserves full usage and unrelated local settings through restart', async t => {
  let c!: Controller; t.after(async () => { c?.devices.close(); await c?.devices.drain(); });
  const root = temporary(t); c = new Controller(root, join(root, '.swapdesk'), { ...host, deviceTestLoopback: true }, () => {}); const a = account(root, { provider: 'codex' });
  c.store.state.accounts.push(a); c.store.save();
  await c.devices.configure({ enabled: true, name: 'Owned device', address: '127.0.0.1', port: 0 });
  c.providers.identity = async () => ({ connected: true, subscription: true, email: null, identity: 'verified-id', plan: 'max' });
  c.providers.usage = async () => ({ ...blankUsage(), source: 'codex', updatedAt: Date.now(), windows: Array.from({ length: 33 }, (_, i) => ({ key: `codex:limit:${i}`, label: 'window', usedPercent: 10, resetsAt: Date.now() + 60000 })) });
  useMockCodexReads(c);
  await c.invoke({ type: 'account.refresh', id: a.id });
  const snapshot = c.snapshot(), local = snapshot.devices.devices.find(d => d.local)!;
  assert.equal(a.usage.windows.length, 33); assert.equal(snapshot.accounts[0].usage.windows.length, 33);
  assert.equal(local.online, false); assert.equal(local.data, undefined); assert.ok(local.error); assert.equal(local.fetchedAt, null);
  assert.ok(!local.error!.includes('codex:limit')); assert.equal(snapshot.devices.configStatus, 'ready');
  await c.invoke({ type: 'account.update', id: a.id, name: 'Still usable' });
  assert.equal(readStoredState(c.store.directory).accounts[0].usage.windows.length, 33);
  await c.shutdown();
  c = new Controller(root, join(root, '.swapdesk'), { ...host, deviceTestLoopback: true }, () => {});
  const restored = c.account(a.id);
  assert.equal(restored.name, 'Still usable'); assert.equal(restored.usage.windows.length, 33);
  restored.usage.windows.pop(); c.store.save();
  const recovered = c.snapshot().devices; assert.equal(recovered.id, snapshot.devices.id); assert.equal(recovered.devices[0].online, true); assert.equal(recovered.devices[0].error, undefined);
});
test('unsafe optional device storage refuses its IPC while account metadata remains writable', async t => {
  const { root, c } = temporaryController(t, { ...host, deviceTestLoopback: true }), a = account(root, { provider: 'codex' });
  c.store.state.accounts.push(a); c.store.save();
  await c.invoke({ type: 'devices.configure', enabled: false, name: 'Owned', address: '', port: 48171 });
  const file = c.devices.file, original = readFileSync(file), sentinel = join(root, 'foreign'); writeFileSync(sentinel, 'KEEP'); renameSync(file, file + '-preserved'); symlinkSync(sentinel, file);
  await assert.rejects(c.invoke({ type: 'devices.configure', enabled: false, name: 'Candidate', address: '', port: 48171 }), /보존|저장/);
  assert.equal(c.snapshot().devices.configStatus, 'invalid'); await c.invoke({ type: 'account.update', id: a.id, name: 'Local remains usable' });
  assert.equal(readStoredState(c.store.directory).accounts[0].name, 'Local remains usable'); assert.equal(readFileSync(sentinel, 'utf8'), 'KEEP'); assert.deepEqual(readFileSync(file + '-preserved'), original);
});
for (const failure of ['file-sync', 'rename', 'published-sync', 'unknown-target'] as const) {
  test(`account candidate ${failure} matches disk publication and cannot be revived by error logging`, async t => {
    const { root, c } = temporaryController(t), a = account(root);
    c.store.state.accounts.push(a); c.store.save();
    const before = structuredClone(a), schedule = a.schedule, settings = c.store.state.settings, io = storageIO(c.store);
    let failed = false, renames = 0;
    io.fsyncSync = fd => {
      if (!failed && (failure === 'file-sync' && fstatSync(fd).isFile() || failure === 'published-sync' && fstatSync(fd).isDirectory())) { failed = true; throw new Error('controlled save failure'); }
      fsyncSync(fd);
    };
    io.renameSync = (from, to) => {
      renames++;
      if (!failed && failure === 'rename') { failed = true; throw new Error('controlled save failure'); }
      renameSync(from, to);
      if (!failed && failure === 'unknown-target') { failed = true; unlinkSync(to); symlinkSync(join(root, 'sentinel'), to); }
    };
    writeFileSync(join(root, 'sentinel'), 'DO_NOT_OVERWRITE');
    await assert.rejects(c.invoke({ type: 'account.update', id: a.id, name: 'Candidate', schedule: { expected: scheduleExpectation(a.schedule), enabled: false } }));
    const published = failure === 'published-sync';
    assert.equal(a.name, published ? 'Candidate' : before.name); assert.equal(a.schedule.enabled, published ? false : before.schedule.enabled);
    assert.equal(c.store.state.accounts[0], a); assert.equal(a.schedule, schedule); assert.equal(c.store.state.settings, settings);
    if (failure === 'unknown-target') {
      assert.ok(c.snapshot().storageError); const count = renames;
      c.store.log('later error'); await c.scheduler.tick();
      await assert.rejects(c.invoke({ type: 'account.update', id: a.id, name: 'Another' }), /저장|확인|보존/);
      assert.equal(renames, count); assert.equal(readFileSync(join(root, 'sentinel'), 'utf8'), 'DO_NOT_OVERWRITE');
    } else {
      c.store.log('later error');
      const persisted = readStoredState(c.store.directory).accounts[0];
      assert.equal(persisted.name, a.name); assert.deepEqual(persisted.schedule, a.schedule);
    }
  });
}

test('both CLI paths share one durable application result after terminal sync', async t => {
  const { c, data, root } = temporaryController(t);
  const fixture = resolve('tests/fixtures/fake-cli.mjs');
  const settings = { claudePath: fixture, codexPath: fixture };
  const writes = t.mock.method(storageIO(c.store), 'renameSync');
  const sync = t.mock.method(c.terminalIntegration, 'sync', async () => {
    assert.deepEqual(readStoredState(data).settingsApplication?.pending, settings);
  });
  const result = await c.invoke({ type: 'settings.update', settings }) as Snapshot;
  assert.equal(sync.mock.callCount(), 1);
  assert.equal(result.settingsApplication, undefined);
  assert.equal(readStoredState(data).settingsApplication, undefined);
  assert.equal(writes.mock.callCount(), 2);

  settings.codexPath = join(root, 'missing-codex');
  const partial = await c.invoke({ type: 'settings.update', settings }) as Snapshot;
  assert.deepEqual(partial.settingsApplication?.pending, { codexPath: settings.codexPath });
  assert.ok(partial.settingsApplication?.error);
  assert.deepEqual(readStoredState(data).settingsApplication, partial.settingsApplication);
});

test('CLI path application retries both paths if the shared result cannot be published', async t => {
  const { c, data } = temporaryController(t);
  const fixture = resolve('tests/fixtures/fake-cli.mjs');
  const settings = { claudePath: fixture, codexPath: fixture };
  const io = storageIO(c.store);
  let round = 0;
  t.mock.method(c.terminalIntegration, 'sync', async () => {
    if (++round === 1) throw new Error('controlled sync failure');
    if (round === 2) io.fsyncSync = () => { throw new Error('controlled result failure'); };
  });
  const failed = await c.invoke({ type: 'settings.update', settings }) as Snapshot;
  assert.deepEqual(failed.settingsApplication?.pending, settings);
  assert.match(failed.settingsApplication!.error!, /controlled sync failure/);
  await assert.rejects(c.invoke({ type: 'settings.update', settings: {} }), /controlled result failure/);
  assert.deepEqual(readStoredState(data).settingsApplication?.pending, settings);
  assert.deepEqual(c.store.state.settingsApplication?.pending, settings);
  io.fsyncSync = fsyncSync;
  await c.invoke({ type: 'settings.update', settings: {} });
  assert.equal(round, 3);
  assert.equal(readStoredState(data).settingsApplication, undefined);
});

test('app-only settings publish once and preserve earlier pending work', async t => {
  let c!: Controller; t.after(() => c.shutdown());
  const home = temporary(t), directory = join(home, '.swapdesk'), states: Snapshot[] = [];
  const applied: Snapshot['settingsApplication'][] = [];
  c = new Controller(home, directory, { ...host, setLaunchAtLogin: () => {
    applied.push(readStoredState(directory).settingsApplication);
  } }, event => { if (event.type === 'state') states.push(event.snapshot); });
  const a = account(home, { provider: 'claude' });
  a.usage.error = 'usage unavailable';
  c.store.commit({ accounts: [a] });
  assert.equal(c.store.state.notifications?.length, 1);
  const writes = t.mock.method(storageIO(c.store), 'renameSync');
  const settings = { language: 'ko', closeToTray: false, terminalScreenReaderMode: 'on', unifiedStatusline: false, accountBanner: false };
  const result = await c.invoke({ type: 'settings.update', settings, expected: { language: 'en' } }) as Snapshot;
  await nextTurn();
  assert.equal(writes.mock.callCount(), 1);
  assert.equal(result.settingsApplication, undefined);
  assert.equal(states.at(-1)?.settings.language, 'ko');
  const saved = readStoredState(directory);
  assert.deepEqual(saved.settings, result.settings);
  assert.equal(saved.settingsApplication, undefined);
  await assert.rejects(c.invoke({ type: 'settings.update', settings: { language: 'en' }, expected: { language: 'en' } }), /설정이 다른 창/);
  assert.equal(writes.mock.callCount(), 1);

  const pending = { launchAtLogin: true, closeToTray: false };
  c.store.commit({ settings: { ...saved.settings, ...pending }, settingsApplication: { pending } });
  await c.invoke({ type: 'settings.update', settings: { language: 'en' } });
  assert.deepEqual(applied, [{ pending }]);
  assert.equal(readStoredState(directory).settingsApplication, undefined);
});

test('settings save precedes setup and returns durable pending application after failure', async t => {
  const controllers: Controller[] = []; t.after(async () => { for (const controller of controllers) await controller.shutdown(); });
  const root = temporary(t); let calls = 0, firstApplication: Snapshot['settingsApplication'];
  const c = new Controller(root, join(root, '.swapdesk'), { ...host, setLaunchAtLogin: () => {
    if (!calls) firstApplication = readStoredState(join(root, '.swapdesk')).settingsApplication;
    calls++; throw new Error('native setup failed');
  } }, () => {});
  controllers.push(c);
  let skills = 0; t.mock.method(c.sharedSkills, 'sync', () => { skills++; });
  const io = storageIO(c.store); let fail = true;
  io.fsyncSync = fd => { if (fail) { fail = false; throw new Error('controlled save failure'); } fsyncSync(fd); };
  await assert.rejects(c.invoke({ type: 'settings.update', settings: { launchAtLogin: true } }), /controlled/);
  assert.equal(calls, 0); assert.equal(c.store.state.settings.launchAtLogin, false);
  const snapshot = await c.invoke({ type: 'settings.update', settings: { launchAtLogin: true, closeToTray: false, sharedSkills: false }, expected: { launchAtLogin: false } }) as Snapshot;
  assert.deepEqual(firstApplication?.pending, { launchAtLogin: true, sharedSkills: false });
  assert.equal(calls, 1); assert.equal(c.store.state.settings.launchAtLogin, true);
  assert.equal(readStoredState(c.store.directory).settings.launchAtLogin, true);
  assert.equal(snapshot.settings.closeToTray, false); assert.deepEqual(snapshot.settingsApplication?.pending, { launchAtLogin: true });
  assert.match(snapshot.settingsApplication!.error!, /native setup failed/);
  assert.deepEqual(readStoredState(c.store.directory).settingsApplication, snapshot.settingsApplication);
  const retried = await c.invoke({ type: 'settings.update', settings: {}, expected: { launchAtLogin: snapshot.settings.launchAtLogin } }) as Snapshot;
  assert.equal(calls, 2); assert.equal(skills, 1); assert.deepEqual(retried.settingsApplication?.pending, { launchAtLogin: true });
  await assert.rejects(c.invoke({ type: 'settings.update', settings: { launchAtLogin: false }, expected: { launchAtLogin: false } }), /설정이 다른 창/);
  assert.equal(calls, 2);
  let successfulCalls = 0;
  await c.shutdown();
  const restarted = new Controller(root, c.dataDirectory, { ...host, setLaunchAtLogin: enabled => { assert.equal(enabled, true); successfulCalls++; } }, () => {});
  controllers.push(restarted);
  await restarted.init(); assert.equal(successfulCalls, 1); assert.equal(restarted.snapshot().settingsApplication, undefined);
  assert.equal(readStoredState(restarted.store.directory).settingsApplication, undefined);
});

test('launch at login stays pending until macOS reports the registration', async t => {
  const root = temporary(t, () => c.shutdown()); let status = 'requires-approval';
  const c = new Controller(root, join(root, '.swapdesk'), { ...host, launchAtLoginStatus: () => status }, () => {});
  const update = async (settings: Partial<Snapshot['settings']>) => (await c.invoke({ type: 'settings.update', settings }) as Snapshot).settingsApplication;
  let application = await update({ launchAtLogin: true });
  assert.deepEqual(application?.pending, { launchAtLogin: true });
  assert.match(application!.error!, /로그인 항목에서 SwapDesk를 허용/);
  status = 'not-found'; application = await update({});
  assert.match(application!.error!, /macOS에 반영하지 못했습니다/);
  status = 'enabled'; assert.equal(await update({}), undefined);
  application = await update({ launchAtLogin: false });
  assert.deepEqual(application?.pending, { launchAtLogin: false });
  status = 'not-registered'; assert.equal(await update({}), undefined);
});

test('a shell profile that cannot be read is reported and does not hold app updates', async t => {
  const root = temporary(t, () => c.shutdown()), c = new Controller(root, join(root, '.swapdesk'), host, () => {});
  symlinkSync(join(root, '.zshrc'), join(root, '.zshrc'));
  await c.terminalIntegration.refreshStatus();
  const { terminalIntegration } = c.snapshot();
  assert.equal(terminalIntegration.checking, undefined);
  assert.match(terminalIntegration.error!, /ELOOP.*\.zshrc/);
  assert.deepEqual(c.updateBlockers(), []);
});

function accountWithResetCredit(root: string) {
  const a = account(root, { provider: 'codex' });
  a.usage = { ...a.usage, source: 'codex', updatedAt: Date.now(), resetCount: 1, credits: [], resetCreditDetailsProvided: false,
    windows: [{ key: 'codex:primary:300', label: '5h', usedPercent: 100, resetsAt: Date.now() + 60_000 }] };
  return a;
}

test('redemption cannot send or retain an unsaved key after pre-publication failure', async t => {
  const root = temporary(t), c = new Controller(root, join(root, '.swapdesk'), host, () => {}), a = accountWithResetCredit(root);
  c.store.state.accounts.push(a); c.store.save(); let sends = 0, fail = true;
  c.refresh = async () => {};
  c.providers.consume = async (_account, _key, _creditId, beforeSend) => { beforeSend!(); sends++; return { outcome: 'reset' }; };
  storageIO(c.store).fsyncSync = fd => { if (fail) { fail = false; throw new Error('controlled key save failure'); } fsyncSync(fd); };
  await assert.rejects(c.invoke({ type: 'reset.use', id: a.id }), /controlled/);
  assert.equal(sends, 0); assert.equal(a.pendingRedemption, undefined);
  assert.equal(readStoredState(c.store.directory).accounts[0].pendingRedemption, undefined);
});

for (const phase of ['before-send', 'reset', 'alreadyRedeemed', 'noCredit', 'nothingToReset'] as const)
for (const directory of [false, true]) test(`reset ENOSPC reports ${phase} after ${directory ? 'replacement' : 'temporary write'} and preserves retry identity`, async t => {
  const root = temporary(t, () => c.shutdown()), data = join(root, '.swapdesk');
  let c = new Controller(root, data, host, () => {});
  const a = accountWithResetCredit(root);
  a.identity = 'original';
  a.usage.codexAccess = { accountId: 'workspace', ordinaryUsageAllowed: true, spendControlReached: null, rateLimitReachedType: null };
  c.store.commit({ accounts: [a] });
  const sends: string[] = [];
  let key = '', armed = false;
  c.refresh = async () => {};
  c.providers.consume = async (_account, request, _credit, beforeSend) => {
    key = request;
    armed = phase === 'before-send';
    beforeSend!();
    sends.push(request);
    armed = true;
    return { outcome: phase === 'before-send' ? 'reset' : phase };
  };
  const io = storageIO(c.store);
  io.fsyncSync = fd => {
    if (armed && fstatSync(fd).isDirectory() === directory) {
      armed = false;
      if (directory && phase === 'alreadyRedeemed') {
        const close = io.closeSync;
        io.closeSync = target => {
          io.closeSync = close;
          close(target);
          throw new Error('secondary cleanup failure');
        };
      }
      throw Object.assign(new Error('ENOSPC /fixture/private/state.json'), { code: 'ENOSPC' });
    }
    fsyncSync(fd);
  };
  const fresh = { type: 'reset.use' as const, id: a.id };
  await assert.rejects(c.invoke(fresh), error => {
    const failure = operationError(error);
    assert.equal(failure.code, 'storage');
    assert.equal(failure.retryable, false);
    const reason = phase === 'before-send' ? /보내지 않았습니다/ : phase === 'noCredit' ? /사용 가능한 리셋권이 없/
      : phase === 'nothingToReset' ? /리셋할 한도가 없/ : /리셋권 사용을 확인했습니다/;
    assert.match(failure.message, reason);
    for (const [locale, space, keyHint] of [
      ['ko', /저장 공간/, /같은 요청 번호/], ['en', /disk space/, /original request ID/], ['zh-CN', /磁盘空间/, /原请求编号/],
    ] as const) {
      const message = localizeMessage(failure.message, locale);
      assert.match(message, space);
      assert.match(message, keyHint);
      assert.doesNotMatch(message, /fixture|private|state.json|ENOSPC/);
    }
    return true;
  });
  assert.ok(key);
  await c.shutdown();
  c = new Controller(root, data, host, () => {});
  const restored = c.account(a.id);
  assert.equal(restored.identity, 'original');
  assert.equal(restored.usage.codexAccess?.accountId, 'workspace');
  const pending = phase === 'before-send' ? directory : !directory;
  assert.equal(restored.pendingRedemption?.idempotencyKey, pending ? key : undefined);
  assert.deepEqual(sends, phase === 'before-send' ? [] : [key]);
  c.refresh = async () => {};
  c.providers.consume = async (_account, request, _credit, beforeSend) => {
    beforeSend!(); sends.push(request); return { outcome: 'alreadyRedeemed' };
  };
  if (pending) {
    await assert.rejects(c.invoke(fresh), { code: 'uncertain' });
    await c.invoke({ ...fresh, expectedKey: key });
    assert.equal(readStoredState(data).accounts[0].pendingRedemption, undefined);
  }
  await assert.rejects(c.invoke({ ...fresh, expectedKey: key }), { code: 'conflict' });
  assert.deepEqual(sends, Array(Number(phase !== 'before-send') + Number(pending)).fill(key));
});

test('confirmed redemption with failed result save retains its durable key for retry', async t => {
  const root = temporary(t), c = new Controller(root, join(root, '.swapdesk'), host, () => {}), a = accountWithResetCredit(root);
  c.store.state.accounts.push(a); c.store.save(); const keys: string[] = [];
  c.refresh = async () => {};
  c.providers.consume = async (_account, key, _creditId, beforeSend) => {
    beforeSend!(); keys.push(key); let fail = true;
    storageIO(c.store).fsyncSync = fd => { if (fail) { fail = false; throw new Error('controlled result save failure'); } fsyncSync(fd); };
    return { outcome: 'reset' };
  };
  await assert.rejects(c.invoke({ type: 'reset.use', id: a.id }), /controlled/);
  assert.equal(a.pendingRedemption?.idempotencyKey, keys[0]);
  assert.equal(readStoredState(c.store.directory).accounts[0].pendingRedemption?.idempotencyKey, keys[0]);
  await assert.rejects(c.invoke({ type: 'reset.use', id: a.id, expectedKey: keys[0] }), /controlled/);
  assert.equal(keys.length, 2); assert.equal(keys[1], keys[0]);
});

for (const outcome of ['reset', 'alreadyRedeemed'] as const) test(`confirmed ${outcome} hides pre-reset windows through delayed readback and a failed quota save`, async t => {
  t.after(() => c.shutdown());
  const root = temporary(t), c = new Controller(root, join(root, '.swapdesk'), host, () => {}), a = accountWithResetCredit(root);
  const expectedKey = outcome === 'alreadyRedeemed' ? 'persisted-request' : undefined;
  if (expectedKey) a.pendingRedemption = { idempotencyKey: expectedKey };
  const identity = { connected: true, subscription: true, email: null, identity: 'known', plan: a.plan };
  a.identity = identity.identity;
  a.usage.codexAccess = { accountId: 'workspace', ordinaryUsageAllowed: false, spendControlReached: null, rateLimitReachedType: null };
  const before = a.usage, after = normalizeCodexUsage({ accountId: 'workspace', ordinaryUsageAllowed: true,
    rateLimits: { primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 } },
    rateLimitResetCredits: { availableCount: 0 } });
  c.store.commit({ accounts: [a] });
  let entered!: () => void, release!: () => void, failed = false;
  const waiting = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  const keys: string[] = [];
  c.providers.consume = async (_account, key, _creditId, beforeSend) => {
    beforeSend!(); keys.push(key);
    assert.equal(readStoredState(c.dataDirectory).accounts[0].pendingRedemption?.idempotencyKey, key);
    return { outcome };
  };
  c.providers.readAccount = async () => {
    if (!keys.length) return { identity, usage: before };
    entered(); await gate;
    storageIO(c.store).fsyncSync = fd => {
      if (!failed && fstatSync(fd).isFile()) { failed = true; throw new Error('controlled quota save failure'); }
      fsyncSync(fd);
    };
    return { identity, usage: after };
  };
  const result = c.invoke({ type: 'reset.use', id: a.id, expectedKey }) as Promise<Snapshot>;
  try {
    await Promise.race([waiting, result]);
    const during = readStoredState(c.dataDirectory).accounts[0];
    assert.equal(during.pendingRedemption, undefined); assert.equal(during.usage.resetCount, null);
    assert.equal(usageStatus(during), 'unknown'); assert.deepEqual(visibleUsageWindows(during), []);
    assert.deepEqual(during.usage.codexAccess, before.codexAccess);
    assert.equal((await c.refreshAll()).results[0].status, 'skipped');
  } finally { release(); }
  const returned = (await result).accounts[0];
  assert.ok(failed);
  for (const current of [returned, a, readStoredState(c.dataDirectory).accounts[0]]) {
    assert.equal(current.pendingRedemption, undefined); assert.equal(current.usage.resetCount, null);
    assert.match(current.usage.error!, /남은 리셋권 수/); assert.deepEqual(visibleUsageWindows(current), []);
    assert.deepEqual(current.usage.codexAccess, before.codexAccess);
  }
  await assert.rejects(c.invoke({ type: 'reset.use', id: a.id, expectedKey: keys[0] }), /변경/);
  await c.refresh(a, true); assert.deepEqual(a.usage, after);
  assert.equal(keys.length, 1); if (expectedKey) assert.equal(keys[0], expectedKey);
});

for (const publication of ['failed', 'saved', 'published-warning'] as const) test(`stopped session removal ${publication} reclaims only committed metadata and refuses deleted buffer access`, async t => {
  const root = temporary(t), c = new Controller(root, join(root, '.swapdesk'), host, () => {}), a = account(root, { provider: 'codex' });
  c.store.state.accounts.push(a); c.store.state.settings.codexPath = resolve('tests/fixtures/fake-cli.mjs');
  signInFixture(a);
  const s = await c.invoke({ type: 'session.start', id: a.id, cwd: root, name: 'Owned cache' }) as ManagedSession;
  t.after(async () => { if (c.sessions.terminals.has(s.id)) await c.sessions.stop(s.id); });
  const { setTimeout: delay } = await import('node:timers/promises'); const deadline = Date.now() + 10000;
  while (!c.sessions.buffers.get(s.id)?.includes('TEST TERMINAL')) { assert.ok(Date.now() < deadline); await delay(25); }
  await c.sessions.stop(s.id); const buffer = await c.invoke({ type: 'session.buffer', id: s.id });
  const io = storageIO(c.store); let failed = false;
  io.fsyncSync = fd => {
    if (!failed && (publication === 'failed' && fstatSync(fd).isFile() || publication === 'published-warning' && fstatSync(fd).isDirectory())) { failed = true; throw new Error('controlled remove failure'); }
    fsyncSync(fd);
  };
  if (publication === 'saved') await removeAccount(c, a.id);
  else await assert.rejects(removeAccount(c, a.id), /controlled|저장/);
  if (publication === 'failed') {
    assert.equal(c.store.state.accounts[0], a); assert.equal(c.store.state.sessions[0], s); assert.deepEqual(await c.invoke({ type: 'session.buffer', id: s.id }), buffer);
  } else {
    assert.equal(c.store.state.accounts.length, 0); assert.equal(c.store.state.sessions.length, 0);
    await assert.rejects(c.invoke({ type: 'session.buffer', id: s.id }), /작업을 찾을 수 없/);
    for (const key of ['buffers', 'sequences', 'generations', 'activities', 'discoveries', 'executions', 'restarting', 'switching', 'stopping']) assert.equal((c.sessions as any)[key].has(s.id), false, key);
    assert.equal(readStoredState(c.store.directory).sessions.length, 0); assert.ok(existsSync(a.directory));
  }
});

for (const provider of ['claude', 'codex'] as const) for (const replacement of ['default-link', 'new-inode'] as const) {
  test(`registered profile ${provider} ${replacement} refuses provider access without creating a session or touching credentials`, async t => {
    const root = temporary(t), c = new Controller(root, join(root, '.swapdesk'), host, () => {});
    t.after(async () => { for (const session of c.store.state.sessions) if (c.sessions.terminals.has(session.id)) await c.sessions.stop(session.id); });
    c.store.state.settings[provider === 'claude' ? 'claudePath' : 'codexPath'] = resolve('tests/fixtures/fake-cli.mjs');
    const a = await c.invoke({ type: 'account.add', provider, name: 'Protected' }) as Account;
    const defaults = join(root, `.${provider}`); mkdirSync(defaults, { recursive: true });
    const sentinel = join(defaults, '.fixture-auth.json'), bytes = JSON.stringify({ identity: 'default-sentinel' });
    writeFileSync(sentinel, bytes);
    renameSync(a.directory, a.directory + '-original');
    if (replacement === 'default-link') symlinkSync(defaults, a.directory);
    else mkdirSync(a.directory);
    const probe = t.mock.method(c as unknown as { beginCliCheck(): unknown }, 'beginCliCheck');
    await assert.rejects(c.invoke({ type: 'account.login', id: a.id }), /폴더|프로필/);
    assert.equal(probe.mock.callCount(), 0);
    for (const access of [() => c.providers.identity(a), () => c.providers.usage(a), () => c.providers.kickoff(a), () => c.providers.consume(a, 'owned-key')]) await assert.rejects(access(), /폴더|프로필/);
    await assert.rejects(c.sessions.start(a, root, 'Protected work'), /폴더|프로필/);
    c.sharedSkills.sync([a], false);
    assert.equal(c.sharedSkills.status([a])[0].status, 'conflict');
    assert.equal(c.sessions.terminals.size, 0); assert.equal(c.store.state.sessions.length, 0);
    assert.equal(readFileSync(sentinel, 'utf8'), bytes);
    assert.ok(existsSync(a.directory + '-original'));
  });
}

test('account edits merge independent changes and reject stale values or a replaced registration', async t => {
  const { root, data, c } = temporaryController(t);
  const a = account(root, { name: 'First', renewalAt: null });
  c.store.commit({ accounts: [a] });
  const expected = { createdAt: a.createdAt, name: a.name, renewalAt: a.renewalAt };
  const edit = { type: 'account.update', id: a.id, expected } as const;
  await c.invoke({ ...edit, name: 'Second' });
  await c.invoke({ ...edit, renewalAt: 123456 });
  await c.invoke(edit);
  assert.equal(a.name, 'Second');
  assert.equal(a.renewalAt, 123456);
  await assert.rejects(c.invoke({
    ...edit, expected: { ...expected, renewalAt: 123456 }, name: 'Third', renewalAt: 654321,
  }), { code: 'conflict' });
  for (const saved of [c.account(a.id), readStoredState(data).accounts[0]]) {
    assert.equal(saved.name, 'Second');
    assert.equal(saved.renewalAt, 123456);
  }
  await assert.rejects(c.invoke({ ...edit, renewalAt: 654321 }), { code: 'conflict' });
  const current = { createdAt: a.createdAt, name: a.name, renewalAt: a.renewalAt };
  await c.invoke({ ...edit, expected: current, renewalAt: null });
  const replacement = { ...a, createdAt: a.createdAt + 1 };
  c.store.commit({ accounts: [replacement] });
  await assert.rejects(c.invoke({ ...edit, expected: current, name: 'Third' }), { code: 'conflict' });
  assert.equal(c.account(a.id).name, 'Second');
  assert.equal(readStoredState(data).accounts[0].renewalAt, null);
});

test('unsupported timestamps are refused before account or persisted state changes', async t => {
  const root = temporary(t), c = new Controller(root, join(root, '.swapdesk'), host, () => {}), a = account(root);
  c.store.state.accounts.push(a); c.store.save();
  const original = structuredClone(a), bytes = readFileSync(c.store.file);
  for (const value of [1e16, -1, NaN, Infinity]) {
    await assert.rejects(c.invoke({ type: 'account.update', id: a.id, renewalAt: value }));
    await assert.rejects(c.invoke({ type: 'reset.add', id: a.id, title: 'Owned credit', expiresAt: value }));
    assert.deepEqual(a, original); assert.deepEqual(readFileSync(c.store.file), bytes);
  }
  for (const value of [0, 8_640_000_000_000_000, null]) {
    await c.invoke({ type: 'account.update', id: a.id, renewalAt: value });
    await c.invoke({ type: 'reset.add', id: a.id, title: 'Owned credit', expiresAt: value });
    assert.equal(readStoredState(c.store.directory).accounts[0].renewalAt, value);
  }
});

test('malformed usage readback preserves good windows and credits and remains restartable', async t => {
  const root = temporary(t), c = new Controller(root, join(root, '.swapdesk'), host, () => {}), a = account(root, { provider: 'codex' });
  a.usage = { ...blankUsage(), source: 'codex', updatedAt: Date.now(), resetCount: 1,
    windows: [{ key: 'codex:primary:300', label: '5시간', usedPercent: 12, resetsAt: Date.now() + 60000 }],
    credits: [{ id: 'owned', title: 'Owned credit', expiresAt: null, source: 'server', status: 'available' }] };
  c.store.state.accounts.push(a); c.store.save();
  const before = structuredClone(a.usage);
  c.providers.identity = async () => ({ connected: true, subscription: true, email: null, identity: 'verified-id', plan: 'max' });
  c.providers.usage = async () => normalizeCodexUsage({ rateLimits: {}, rateLimitsByLimitId: {}, rateLimitResetCredits: { availableCount: 1, credits: [{ id: 'fixture-credit', grantedAt: 1, resetType: 'codexRateLimits' }] } });
  useMockCodexReads(c);
  await c.invoke({ type: 'account.refresh', id: a.id });
  assert.deepEqual(a.usage.windows, before.windows); assert.deepEqual(a.usage.credits, before.credits);
  assert.ok(a.usage.error); assert.equal(a.usage.updatedAt, before.updatedAt);
  assert.deepEqual(readStoredState(c.store.directory).accounts[0].usage, a.usage);
  await assert.rejects(c.refresh(a, true));
  c.providers.usage = async () => before; await c.refresh(a, true);
  assert.equal(a.usage.error, undefined);
  await c.shutdown();
  assert.deepEqual(new Store(c.store.directory).state.accounts[0].usage, before);
});

test('malformed identity cannot replace a verified identity or allow mandatory readback', async t => {
  const root = temporary(t), c = new Controller(root, join(root, '.swapdesk'), host, () => {}), a = account(root, { identity: 'verified', email: 'owned@example.invalid', plan: 'max' });
  c.store.state.accounts.push(a); c.store.save();
  let usageReads = 0;
  c.providers.usage = async () => { usageReads++; return blankUsage(); };
  c.providers.identity = (async () => ({ connected: true, subscription: true, email: { secret: 'REJECTED_VALUE' }, identity: 'verified', plan: 42 })) as unknown as typeof c.providers.identity;
  await c.refresh(a);
  assert.equal(a.email, 'owned@example.invalid'); assert.equal(a.identity, 'verified'); assert.equal(a.plan, 'max');
  assert.equal(a.auth, 'connected'); assert.ok(a.authError); assert.ok(a.usage.error); assert.ok(!a.authError.includes('REJECTED_VALUE')); assert.equal(usageReads, 0);
  assert.equal(readStoredState(c.store.directory).accounts[0].identity, 'verified');
  await assert.rejects(c.refresh(a, true)); assert.equal(usageReads, 0);
});

for (const provider of ['codex', 'claude'] as const) test(`raw ${provider} quota failure stops public kickoff and redemption while preserving persisted quota`, async t => {
  t.after(async () => { await c.analytics.close(); await c.providers.scope.shutdown(); c.devices.close(); });
  const root = temporary(t), c = new Controller(root, join(root, '.swapdesk'), host, () => {}), a = account(root, { provider });
  c.store.state.settings[provider === 'codex' ? 'codexPath' : 'claudePath'] = resolve('tests/fixtures/fake-cli.mjs');
  if (provider === 'codex') writeFileSync(join(a.directory, '.fixture-auth.json'), '{}');
  else {
    writeFileSync(join(a.directory, '.fixture-auth.json'), JSON.stringify({ email: 'owned@example.test', accountUuid: 'owned-claude', subscriptionType: 'max' }));
    writeFileSync(join(a.directory, '.fixture-usage.json'), JSON.stringify({ limits: [{ kind: 'session', percent: '100', resets_at: '0' }] }));
  }
  a.usage = { ...blankUsage(), source: provider === 'codex' ? 'codex' : 'claude', updatedAt: 12345, resetCount: provider === 'codex' ? 2 : null,
    windows: [{ key: provider === 'codex' ? 'codex:secondary:10080' : 'five_hour', label: 'Owned exhausted limit', usedPercent: 100, resetsAt: Date.now() + 60000 }],
    credits: provider === 'codex' ? [{ id: 'owned-credit', title: 'Owned credit', expiresAt: null, source: 'server', status: 'available' }] : [] };
  c.store.state.accounts.push(a); c.store.save();
  if (provider === 'codex') writeFileSync(join(a.directory, '.fixture-rate-limits-response.json'), JSON.stringify({ rateLimits: { primary: { usedPercent: '100' } }, rateLimitResetCredits: { availableCount: 0, credits: [] } }));
  let sends = 0, consumptions = 0;
  c.providers.kickoff = async () => { sends++; };
  c.providers.consume = async () => { consumptions++; return { outcome: 'reset' }; };
  const before = structuredClone(a.usage);
  await c.invoke({ type: 'account.refresh', id: a.id });
  await assert.rejects(c.invoke({ type: 'schedule.run', id: a.id }), /사용량 응답/);
  a.schedule.enabled = true; a.schedule.nextRunAt = Date.now() - 1; a.schedule.state = 'scheduled'; c.store.save();
  await c.scheduler.tick();
  if (provider === 'codex') {
    await assert.rejects(c.invoke({ type: 'reset.use', id: a.id, creditId: 'owned-credit' }), /사용량 응답/);
    a.pendingRedemption = { idempotencyKey: 'persisted-uncertain-owned-key', creditId: 'owned-credit' }; c.store.save();
    c.providers.consume = async (_account, key, creditId) => {
      assert.equal(key, 'persisted-uncertain-owned-key'); assert.equal(creditId, 'owned-credit');
      throw new Error('Controlled reconciliation transport error');
    };
    await assert.rejects(c.invoke({ type: 'reset.use', id: a.id, creditId: 'owned-credit', expectedKey: a.pendingRedemption.idempotencyKey }), /Controlled reconciliation/);
    assert.equal(a.pendingRedemption.idempotencyKey, 'persisted-uncertain-owned-key');
  }
  assert.equal(sends, 0); assert.equal(consumptions, 0);
  for (const cached of [a.usage, readStoredState(c.store.directory).accounts[0].usage]) {
    assert.deepEqual(cached.windows, before.windows); assert.deepEqual(cached.credits, before.credits);
    assert.equal(cached.updatedAt, before.updatedAt); assert.equal(cached.resetCount, before.resetCount); assert.ok(cached.error);
  }
});
test('raw Claude malformed identity preserves verified metadata through public refresh and restart', async t => {
  const root = temporary(t), c = new Controller(root, join(root, '.swapdesk'), host, () => {}), a = account(root, { identity: 'owned-claude', email: 'verified@example.test', plan: 'max' });
  t.after(async () => { await c.providers.scope.shutdown(); c.devices.close(); });
  c.store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs'); c.store.state.accounts.push(a); c.store.save();
  writeFileSync(join(a.directory, '.fixture-identity-response.json'), JSON.stringify({ code: 0, stdout: JSON.stringify({ loggedIn: 'false', email: null, accountUuid: null, subscriptionType: null }) }));
  let reads = 0, sends = 0; c.providers.usage = async () => { reads++; return blankUsage(); }; c.providers.kickoff = async () => { sends++; };
  await c.invoke({ type: 'account.refresh', id: a.id });
  await assert.rejects(c.invoke({ type: 'schedule.run', id: a.id }));
  assert.equal(reads, 0); assert.equal(sends, 0);
  await c.shutdown();
  for (const cached of [a, new Store(c.store.directory).state.accounts[0]]) {
    assert.equal(cached.identity, 'owned-claude'); assert.equal(cached.email, 'verified@example.test'); assert.equal(cached.plan, 'max'); assert.equal(cached.subscription, true);
    assert.equal(cached.auth, 'connected'); assert.ok(cached.authError); assert.ok(cached.usage.error);
  }
});
for (const denied of ['ordinary', 'spend-control', 'reached-type'] as const) test(`public Codex ${denied} denial survives null readback and restart until backend recovery`, async t => {
  t.after(async () => { for (const c of controllers) await c.shutdown(); });
  const root = temporary(t), data = join(root, '.swapdesk'), controllers: Controller[] = [];
  const create = () => { const controller = new Controller(root, data, host, () => {}); controllers.push(controller); return controller; };
  const c = create(), a = account(root, { provider: 'codex' });
  c.store.state.settings.codexPath = resolve('tests/fixtures/fake-cli.mjs'); writeFileSync(join(a.directory, '.fixture-auth.json'), '{}');
  signInFixture(a);
  c.store.state.accounts.push(a); c.store.save();
  const rawFile = join(a.directory, '.fixture-rate-limits-response.json');
  const bucket = { primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 }, secondary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 3600 } };
  const write = (ordinaryUsageAllowed: boolean | null | undefined, flags = {}) => writeFileSync(rawFile, JSON.stringify({ rateLimits: { ...bucket, ...flags }, rateLimitsByLimitId: { codex: { ...bucket, ...flags } }, accountId: 'owned-account', ...(ordinaryUsageAllowed !== undefined ? { ordinaryUsageAllowed } : {}) }));
  write(denied === 'ordinary' ? false : undefined, denied === 'spend-control' ? { spendControlReached: true } : denied === 'reached-type' ? { rateLimitReachedType: 'workspace_member_usage_limit_reached' } : {});
  let sends = 0; c.providers.kickoff = async () => { sends++; };
  await assert.rejects(c.invoke({ type: 'schedule.run', id: a.id }), /Codex/);
  assert.equal(sends, 0); assert.equal(a.schedule.nextRunAt, null); assert.equal(a.schedule.state, 'waiting');
  write(null);
  await c.invoke({ type: 'account.refresh', id: a.id });
  await assert.rejects(c.invoke({ type: 'schedule.run', id: a.id }), /Codex/); assert.equal(sends, 0);
  await c.shutdown();
  const restarted = create(), restored = restarted.account(a.id); restarted.providers.kickoff = async () => { sends++; };
  assert.deepEqual(restored.usage.codexAccess, a.usage.codexAccess);
  await assert.rejects(restarted.invoke({ type: 'schedule.run', id: a.id }), /Codex/); assert.equal(sends, 0);
  write(true, { spendControlReached: false, rateLimitReachedType: 'workspace_member_usage_limit_reached' });
  await restarted.invoke({ type: 'schedule.run', id: a.id });
  assert.equal(sends, 1); assert.equal(restored.usage.codexAccess?.ordinaryUsageAllowed, true); assert.equal(restored.usage.codexAccess?.spendControlReached, false);
  assert.equal(restored.schedule.state, 'scheduled'); assert.ok(restored.schedule.nextRunAt! > Date.now());
  assert.deepEqual(readStoredState(data).accounts[0].usage.codexAccess, restored.usage.codexAccess);
});
test('a changed Codex usage account id refuses public kickoff and preserves the accepted snapshot', async t => {
  t.after(async () => { await c.analytics.close(); await c.providers.scope.shutdown(); c.devices.close(); });
  const root = temporary(t), c = new Controller(root, join(root, '.swapdesk'), host, () => {}), a = account(root, { provider: 'codex' });
  c.store.state.settings.codexPath = resolve('tests/fixtures/fake-cli.mjs'); signInFixture(a);
  c.store.state.accounts.push(a); c.store.save();
  const file = join(a.directory, '.fixture-rate-limits-response.json');
  writeFileSync(file, JSON.stringify({ rateLimits: { primary: { usedPercent: 14, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 3600 } }, ordinaryUsageAllowed: false, accountId: 'owned-account' }));
  await c.invoke({ type: 'account.refresh', id: a.id }); const before = structuredClone(a.usage); let sends = 0;
  assert.equal(before.codexAccess?.accountId, 'owned-account'); assert.equal(before.windows[0].usedPercent, 14);
  c.providers.kickoff = async () => { sends++; };
  writeFileSync(file, JSON.stringify({ rateLimits: {}, ordinaryUsageAllowed: true, accountId: 'foreign-account' }));
  await assert.rejects(c.invoke({ type: 'schedule.run', id: a.id }), /계정과 일치/); assert.equal(sends, 0);
  for (const cached of [a.usage, readStoredState(c.store.directory).accounts[0].usage]) {
    assert.deepEqual(cached.windows, before.windows); assert.deepEqual(cached.codexAccess, before.codexAccess); assert.equal(cached.updatedAt, before.updatedAt);
  }
});
test('valid large quota readback persists beyond the former state limit and leaves metadata writable', async t => {
  t.after(async () => { await c.analytics.close(); await c.providers.scope.shutdown(); c.devices.close(); });
  const root = temporary(t), c = new Controller(root, join(root, '.swapdesk'), host, () => {}), a = account(root, { provider: 'codex' });
  c.store.state.settings.codexPath = resolve('tests/fixtures/fake-cli.mjs'); writeFileSync(join(a.directory, '.fixture-auth.json'), '{}');
  c.store.state.accounts.push(a); c.store.save();
  await c.invoke({ type: 'account.refresh', id: a.id });
  const window = { usedPercent: 0, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 };
  writeFileSync(join(a.directory, '.fixture-rate-limits-response.json'), JSON.stringify({ rateLimits: { primary: window }, rateLimitsByLimitId: { codex: { primary: window }, review: { limitName: 'L'.repeat(1_100_000), primary: window, secondary: { ...window, windowDurationMins: 10080 } } } }));
  await c.invoke({ type: 'account.refresh', id: a.id });
  assert.deepEqual(readStoredState(c.store.directory).accounts[0].usage, a.usage);
  assert.ok(a.usage.windows.some(window => window.label.length > 1_000_000));
  await c.invoke({ type: 'account.update', id: a.id, name: 'Still writable' });
  assert.equal(readStoredState(c.store.directory).accounts[0].name, 'Still writable');
});
for (const publication of ['not-published', 'published-verified', 'publication-unknown'] as const) test(`public quota ${publication} matches disk readback and cannot replace an unpublished cache`, async t => {
  t.after(async () => { await c.analytics.close(); await c.providers.scope.shutdown(); c.devices.close(); });
  const root = temporary(t), c = new Controller(root, join(root, '.swapdesk'), host, () => {}), a = account(root, { provider: 'codex' });
  c.store.state.settings.codexPath = resolve('tests/fixtures/fake-cli.mjs'); writeFileSync(join(a.directory, '.fixture-auth.json'), '{}');
  c.store.state.accounts.push(a); c.store.save(); await c.invoke({ type: 'account.refresh', id: a.id });
  const before = structuredClone(a.usage), originalBytes = readFileSync(c.store.file), sentinel = join(root, 'owned-foreign-sentinel'); writeFileSync(sentinel, 'KEEP');
  writeFileSync(join(a.directory, '.fixture-rate-limits-response.json'), JSON.stringify({ rateLimits: { primary: { usedPercent: 17, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } }));
  const read = c.providers.readAccount.bind(c.providers), io = storageIO(c.store); let failed = false;
  c.providers.readAccount = async current => {
    const readback = await read(current);
    io.fsyncSync = fd => {
      if (!failed && (publication === 'not-published' && fstatSync(fd).isFile() || publication === 'published-verified' && fstatSync(fd).isDirectory())) { failed = true; throw new Error('controlled quota publication failure'); }
      fsyncSync(fd);
    };
    io.renameSync = (from, to) => {
      renameSync(from, to);
      if (!failed && publication === 'publication-unknown') { failed = true; unlinkSync(to); symlinkSync(sentinel, to); throw new Error('controlled unknown quota publication'); }
    };
    return readback;
  };
  await assert.rejects(c.invoke({ type: 'account.refresh', id: a.id }), publication === 'not-published' ? /controlled/ : /저장.*완료|저장 결과를 확인/);
  if (publication === 'published-verified') {
    assert.equal(a.usage.windows[0].usedPercent, 17); assert.deepEqual(readStoredState(c.store.directory).accounts[0].usage, a.usage);
  } else {
    assert.deepEqual(a.usage, before);
    if (publication === 'not-published') { assert.deepEqual(readFileSync(c.store.file), originalBytes); assert.deepEqual(readStoredState(c.store.directory).accounts[0].usage, before); }
    else { assert.ok(c.store.storageError); assert.equal(readFileSync(sentinel, 'utf8'), 'KEEP'); await assert.rejects(c.invoke({ type: 'account.update', id: a.id, name: 'Cannot resume ambiguous storage' })); }
  }
  if (publication !== 'publication-unknown') await c.invoke({ type: 'account.update', id: a.id, name: 'Still writable' });
});
test('the forecast of a limit comes from the saved reads of that account', async t => {
  const { root, c } = temporaryController(t), a = account(root), other = account(root), HOUR = 3_600_000, now = Date.now(), resetsAt = now + 2 * HOUR;
  c.store.state.accounts.push(a, other); c.store.save();
  await c.analytics.prepareLedger('initialize');
  const ledger = new UsageLedger(c.dataDirectory), read = (accountId: string, at: number, usedPercent: number) => ({ id: randomUUID(), value: { accountId, accountName: 'A', provider: 'claude' as const, at, status: 'ready' as const,
    windows: [{ key: 'five_hour', label: '5시간', usedPercent, resetsAt }] } });
  try { ledger.writeSamples([read(a.id, now - HOUR, 20), read(other.id, now - HOUR, 0), read(a.id, now, 60), read(other.id, now, 0)]); } finally { ledger.close(); }
  assert.deepEqual(await c.invoke({ type: 'analytics.forecast', id: a.id }), [{ key: 'five_hour', basis: HOUR, fullAt: now + HOUR }]);
  assert.deepEqual(await c.invoke({ type: 'analytics.forecast', id: other.id }), []);
});

test('a running Claude work updates the limits of its account between two reads', async t => {
  const { root, c } = temporaryController(t), a = account(root), reset = Math.floor(Date.now() / 1000) + 3600;
  c.store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  writeFileSync(join(a.directory, '.fixture-auth.json'), '{}');
  const fable = { key: 'seven_day_fable', label: 'Fable', usedPercent: 71, resetsAt: reset * 1000 }, updatedAt = Date.now() - 1000;
  a.usage = { ...blankUsage(), source: 'claude', updatedAt, windows: [{ key: 'five_hour', label: '5시간', usedPercent: 40, resetsAt: reset * 1000 }, fable] };
  c.store.state.accounts.push(a); c.store.save();
  a.email = a.identity = (await c.providers.identity(a)).identity; c.store.save();
  a.organization = { id: 'org-a', name: 'Team' }; c.store.save();
  const work = await c.invoke({ type: 'session.start', id: a.id, cwd: root, name: 'Limits' }) as ManagedSession;
  const used = () => a.usage.windows.find(window => window.key === 'five_hour')?.usedPercent;
  const answer = async (used_percentage: number, settled: () => boolean) => {
    writeFileSync(join(a.directory, '.fixture-rate-limits.json'), JSON.stringify({ five_hour: { used_percentage, resets_at: reset } }));
    c.sessions.terminals.get(work.id)!.write('hello\r');
    for (const end = performance.now() + 10000; !settled() && performance.now() < end;) { await c.pollSessions(); await delay(50); }
  };
  await answer(52, () => used() === 52);
  assert.equal(used(), 52); assert.equal(a.usage.updatedAt, updatedAt); assert.deepEqual(a.usage.windows.find(window => window.key === fable.key), fable);
  assert.deepEqual(readStoredState(c.store.directory).accounts[0].usage.windows, a.usage.windows);
  const replies = () => c.sessions.buffer(work.id).data.split('test reply').length - 1;
  // The process keeps the login it started with.
  const login = a.identity; a.identity = 'someone-else@example.test'; const before = replies();
  await answer(77, () => replies() > before); await delay(300); await c.pollSessions(); assert.equal(used(), 52);
  a.identity = login; await answer(80, () => used() === 80); assert.equal(used(), 80);
  a.organization = { id: 'org-b', name: 'Personal' }; const other = replies();
  await answer(85, () => replies() > other); await delay(300); await c.pollSessions(); assert.equal(used(), 80, 'another organization with the same email');
});
test('a failed Claude check keeps the previous limits and its reason only after durable error publication', async t => {
  t.after(async () => { await c.analytics.close(); await c.providers.scope.shutdown(); c.devices.close(); });
  const root = temporary(t), c = new Controller(root, join(root, '.swapdesk'), host, () => {}), a = account(root);
  c.store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  writeFileSync(join(a.directory, '.fixture-auth.json'), '{}');
  c.store.state.accounts.push(a); c.store.save();
  await c.invoke({ type: 'account.refresh', id: a.id }); assert.equal(a.usage.error, undefined);
  writeFileSync(join(a.directory, '.fixture-usage.json'), 'null');
  const before = structuredClone(a.usage), bytes = readFileSync(c.store.file), read = c.providers.usage.bind(c.providers), io = storageIO(c.store); let failed = false;
  c.providers.usage = async current => {
    try { return await read(current); }
    catch (error) {
      io.fsyncSync = fd => { if (!failed && fstatSync(fd).isFile()) { failed = true; throw new Error('controlled error publication failure'); } fsyncSync(fd); };
      throw error;
    }
  };
  await assert.rejects(c.invoke({ type: 'account.refresh', id: a.id }), /controlled error/);
  assert.deepEqual(a.usage, before); assert.deepEqual(readFileSync(c.store.file), bytes);
  c.providers.usage = read; await c.invoke({ type: 'account.refresh', id: a.id });
  assert.match(a.usage.error!, /사용 한도를 알려 주지 않았습니다/); assert.deepEqual({ ...a.usage, error: undefined }, { ...before, error: undefined });
  assert.deepEqual(readStoredState(c.store.directory).accounts[0].usage, a.usage);
});
for (const publication of ['not-published', 'published-verified', 'publication-unknown'] as const) test(`public identity ${publication} rejects storage failures before reading usage`, async t => {
  const root = temporary(t), c = new Controller(root, join(root, '.swapdesk'), host, () => {}), a = account(root, { identity: 'owned-id', email: 'owned@example.test', plan: 'max' });
  t.after(async () => { await c.providers.scope.shutdown(); c.devices.close(); });
  c.store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs'); c.store.state.accounts.push(a); c.store.save();
  writeFileSync(join(a.directory, '.fixture-identity-response.json'), JSON.stringify({ code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'owned@example.test', accountUuid: 'owned-id', subscriptionType: 'pro' }) }));
  const before = structuredClone(a), originalBytes = readFileSync(c.store.file), sentinel = join(root, 'owned-foreign-sentinel'); writeFileSync(sentinel, 'KEEP');
  const read = c.providers.identity.bind(c.providers), io = storageIO(c.store); let failed = false, usageReads = 0;
  c.providers.usage = async () => { usageReads++; return blankUsage(); };
  c.providers.identity = async current => {
    const identity = await read(current);
    io.fsyncSync = fd => {
      if (!failed && (publication === 'not-published' && fstatSync(fd).isFile() || publication === 'published-verified' && fstatSync(fd).isDirectory())) { failed = true; throw new Error('controlled identity publication failure'); }
      fsyncSync(fd);
    };
    io.renameSync = (from, to) => {
      renameSync(from, to);
      if (!failed && publication === 'publication-unknown') { failed = true; unlinkSync(to); symlinkSync(sentinel, to); throw new Error('controlled unknown identity publication'); }
    };
    return identity;
  };
  await assert.rejects(c.invoke({ type: 'account.refresh', id: a.id }), publication === 'not-published' ? /controlled/ : /저장.*완료|저장 결과를 확인/);
  assert.equal(usageReads, 0);
  if (publication === 'published-verified') { assert.equal(a.plan, 'pro'); assert.deepEqual(readStoredState(c.store.directory).accounts[0], a); }
  else {
    assert.deepEqual(a, before);
    if (publication === 'not-published') assert.deepEqual(readFileSync(c.store.file), originalBytes);
    else { assert.ok(c.store.storageError); assert.equal(readFileSync(sentinel, 'utf8'), 'KEEP'); await assert.rejects(c.invoke({ type: 'account.update', id: a.id, name: 'Cannot resume ambiguous storage' })); }
  }
  if (publication !== 'publication-unknown') { await c.invoke({ type: 'account.update', id: a.id, name: 'Still writable' }); assert.equal(readStoredState(c.store.directory).accounts[0].name, 'Still writable'); }
});

test('an old detail-form schedule request cannot reactivate an ambiguous send', async t => {
  const root = temporary(t), c = new Controller(root, join(root, '.swapdesk'), host, () => {}), a = account(root);
  c.store.state.accounts.push(a);
  a.usage.windows = [{ key: 'five_hour', label: '', usedPercent: 0, resetsAt: null }];
  const oldForm = { enabled: a.schedule.enabled, model: a.schedule.model };
  let sends = 0;
  c.scheduler.driver.refresh = async () => {};
  c.scheduler.driver.prepare = async () => {};
  c.scheduler.driver.send = async () => { sends++; throw new Error('transport lost after submission'); };
  await c.scheduler.tick();
  const stopped = structuredClone(a.schedule);
  await c.invoke({ type: 'account.update', id: a.id, name: 'Renamed' });
  await assert.rejects(c.invoke({ type: 'schedule.update', id: a.id, ...oldForm }));
  await c.scheduler.tick();
  const expected = scheduleExpectation(a.schedule);
  await assert.rejects(c.invoke({ type: 'schedule.run', id: a.id }), /이전 전송/);
  await assert.rejects(c.invoke({ type: 'schedule.run', id: a.id, expected }), /이전 전송/);
  await assert.rejects(c.invoke({ type: 'schedule.run', id: a.id, acknowledgeUncertain: true, expected: { ...expected, model: 'other' } }), /변경/);
  c.scheduler.driver.refresh = async () => { throw new Error('manual readback failed'); };
  await assert.rejects(c.invoke({ type: 'schedule.run', id: a.id, expected, acknowledgeUncertain: true }), /manual readback failed/);
  await assert.rejects(c.invoke({ type: 'schedule.update', id: a.id, expected, enabled: true }), /이전 전송/);
  assert.equal(sends, 1); assert.deepEqual(a.schedule, stopped);
  assert.equal(readStoredState(c.store.directory).accounts[0].name, 'Renamed');
});

test('a request without a confirmed result is recorded once, as something to check', async t => {
  const { root, c } = temporaryController(t), claude = account(root), codex = account(root, { provider: 'codex' });
  c.store.state.accounts.push(claude, codex);
  claude.usage.windows = [{ key: 'five_hour', label: '', usedPercent: 0, resetsAt: null }];
  c.scheduler.driver.refresh = async () => {};
  c.scheduler.driver.prepare = async () => {};
  c.scheduler.driver.send = async () => { throw new Error('transport lost after submission'); };
  const recorded = () => c.store.state.activities.splice(0).map(entry => [entry.title, activityTone(entry)]);
  const run = () => c.invoke({ type: 'schedule.run', id: claude.id, expected: scheduleExpectation(claude.schedule), acknowledgeUncertain: true });
  recorded();
  await assert.rejects(run(), /transport lost/);
  assert.deepEqual(recorded(), [['자동 개시 결과 확인이 필요합니다.', 'warning']]);
  // Nothing was sent this time, so the refusal is a failure of its own.
  c.scheduler.driver.refresh = async () => { throw new Error('readback failed'); };
  await assert.rejects(run(), /readback failed/);
  assert.deepEqual(recorded(), [['작업을 완료하지 못했습니다.', 'error']]);
  codex.pendingRedemption = { idempotencyKey: 'sent before' };
  await assert.rejects(c.invoke({ type: 'reset.use', id: codex.id }), /결과를 먼저 확인/);
  assert.deepEqual(recorded(), [['리셋권 사용 결과 확인이 필요합니다.', 'warning']]);
  // Records of earlier versions have the title of a failure.
  assert.equal(activityTone({ level: 'error', title: '작업을 완료하지 못했습니다.', detail: `${unconfirmedResetMessage}\nlost reply` }), 'warning');
});

for (const type of ['schedule.update', 'account.update'] as const) test(`${type} remembers that an automatic start has been on`, async t => {
  const { root, data, c } = temporaryController(t), [a, other] = [account(root), account(root)];
  for (const item of [a, other]) Object.assign(item.schedule, { enabled: false, state: 'off', nextRunAt: null });
  c.store.commit({ accounts: [a, other] });
  const change = (target: Account, fields: { enabled?: boolean; model?: string }) => {
    const schedule = { expected: scheduleExpectation(c.account(target.id).schedule), ...fields };
    return c.invoke(type === 'account.update' ? { type, id: target.id, schedule } : { type, id: target.id, ...schedule });
  };
  await change(a, { model: 'sonnet' });
  assert.equal(firstSchedule(readStoredState(data)), true);
  await change(a, { enabled: true });
  await change(a, { enabled: false });
  assert.equal(firstSchedule(await c.invoke({ type: 'snapshot' }) as Snapshot), false);
  assert.equal(firstSchedule(new Store(data).state), false);

  // An earlier version saved only the schedules themselves.
  const { scheduleUsed, ...earlier } = readStoredState(data);
  assert.equal(scheduleUsed, true);
  earlier.accounts[0].schedule.enabled = true;
  c.store.commit({ accounts: earlier.accounts, scheduleUsed: undefined });
  assert.ok(!('scheduleUsed' in readStoredState(data)));
  assert.equal(firstSchedule(c.store.state), false);
  await change(a, { enabled: false });
  assert.equal(firstSchedule(c.store.state), false);
});

test('"Pause all" saves its list with the starts it turns off, and only the user turns them on again', async t => {
  const { root, data, c } = temporaryController(t), rows = Array.from({ length: 4 }, () => account(root));
  c.store.commit({ accounts: rows });
  const saved = () => readStoredState(data), ids = rows.map(row => row.id);
  const change = (id: string, fields: { enabled: boolean; paused?: true; acknowledgeUncertain?: true }) =>
    c.invoke({ type: 'schedule.update', id, expected: scheduleExpectation(c.account(id).schedule), ...fields });
  // Each file on disk holds both, so an app that ends at any moment keeps them together.
  for (const [index, id] of ids.entries()) {
    await change(id, { enabled: false, paused: true });
    assert.deepEqual(saved().pausedStarts, ids.slice(0, index + 1));
    assert.equal(saved().accounts[index].schedule.enabled, false);
  }
  const reopened = new Store(data);
  assert.deepEqual(reopened.state.pausedStarts, ids);
  assert.ok(reopened.state.accounts.every(({ schedule }) => !schedule.enabled && schedule.nextRunAt === null));

  // One turned on and off by hand, one with an unknown result, one removed.
  await change(ids[0], { enabled: true });
  await change(ids[0], { enabled: false });
  assert.deepEqual(saved().pausedStarts, ids.slice(1));
  const unknown = c.account(ids[1]);
  c.store.commitAccount(unknown, { ...unknown, schedule: { ...unknown.schedule, state: 'uncertain', error: 'unknown' } });
  assert.deepEqual(saved().pausedStarts, ids.slice(2));
  c.store.commit({ accounts: c.store.state.accounts.filter(row => row.id !== ids[2]) });
  assert.deepEqual(saved().pausedStarts, [ids[3]]);

  // The list of the earlier window adds only starts that are off and settled.
  await change(ids[3], { enabled: true });
  assert.ok(!('pausedStarts' in saved()));
  await c.invoke({ type: 'schedule.adoptPaused', ids: [ids[0], ids[1], ids[3]] });
  assert.deepEqual(saved().pausedStarts, [ids[0]]);
  assert.deepEqual(saved().accounts.map(({ schedule }) => schedule.enabled), [false, false, true]);
  assert.deepEqual((await c.invoke({ type: 'snapshot' }) as Snapshot).pausedStarts, [ids[0]]);
  for (const pausedStarts of [[], [randomUUID()], [ids[0], ids[0]]]) assert.throws(() => parseStoredState({ ...saved(), pausedStarts }));
});

test('interrupted work that is left closed leaves the list, and later interruptions stay on it', async t => {
  const { root, data, c } = temporaryController(t), a = account(root);
  const sessions = Array.from({ length: 3 }, (): ManagedSession => ({ id: randomUUID(), kind: 'work', accountId: a.id, provider: a.provider, name: 'work', cwd: root, nativeId: null, transcript: null, state: 'stopped', startedAt: 1 }));
  const [first, second, third] = sessions.map(({ id }) => id);
  c.store.commit({ accounts: [a], sessions, interruptedWork: [first, second, third] });
  const snapshot = await c.invoke({ type: 'session.leaveClosed', ids: [first, third] }) as Snapshot;
  assert.deepEqual([snapshot.interruptedWork, readStoredState(data).interruptedWork], [[second], [second]]);
  await c.invoke({ type: 'session.leaveClosed', ids: [second] });
  assert.ok(!('interruptedWork' in readStoredState(data)));
});

test('account metadata and schedule changes commit together only against the expected schedule', async t => {
  const root = temporary(t), c = new Controller(root, join(root, '.swapdesk'), host, () => {}), a = account(root);
  c.store.state.accounts.push(a);
  const expected = scheduleExpectation(a.schedule), original = structuredClone(a);
  a.schedule.enabled = false; a.schedule.state = 'uncertain'; a.schedule.nextRunAt = null; a.schedule.error = 'Unknown send';
  const stopped = structuredClone(a.schedule);
  const activities = structuredClone(c.store.state.activities);
  await assert.rejects(c.invoke({ type: 'account.update', id: a.id, name: 'Partial', renewalAt: Date.now(), schedule: { expected, enabled: true } }), /상태/);
  assert.equal(a.name, original.name); assert.equal(a.renewalAt, original.renewalAt); assert.deepEqual(a.schedule, stopped);
  assert.deepEqual(c.store.state.activities.filter(activity => activity.level !== 'error'), activities);
  const persisted = readStoredState(c.store.directory).accounts[0];
  assert.equal(persisted.name, original.name); assert.equal(persisted.renewalAt, original.renewalAt); assert.deepEqual(persisted.schedule, stopped);
  await c.invoke({ type: 'account.update', id: a.id, name: 'Metadata only' });
  assert.deepEqual(a.schedule, stopped);
  await c.invoke({ type: 'account.update', id: a.id, schedule: { expected: scheduleExpectation(a.schedule), model: 'sonnet' } });
  assert.equal(a.schedule.state, 'uncertain'); assert.equal(a.schedule.error, 'Unknown send'); assert.equal(a.schedule.enabled, false);
  const latest = scheduleExpectation(a.schedule);
  await assert.rejects(c.invoke({ type: 'schedule.update', id: a.id, expected: latest, enabled: true }), /이전 전송/);
  await c.invoke({ type: 'schedule.update', id: a.id, expected: latest, enabled: true, acknowledgeUncertain: true });
  assert.equal(a.schedule.enabled, true); assert.equal(readStoredState(c.store.directory).accounts[0].name, 'Metadata only');
  await c.invoke({ type: 'account.update', id: a.id, schedule: { expected: scheduleExpectation(a.schedule), enabled: false, model: 'haiku' } });
  // Each entry says what changed from what, and an unchanged part keeps its one value.
  assert.deepEqual(c.store.state.activities.filter(({ title }) => title === '자동 개시 설정을 변경했습니다.').map(({ detail }) => detail),
    ['자동 개시 켜짐 → 꺼짐 · 모델 sonnet → haiku', '자동 개시 꺼짐 → 켜짐 · 모델 sonnet', `자동 개시 꺼짐 · 모델 ${original.schedule.model} → sonnet`]);
  await assert.rejects(c.invoke({ type: 'account.update', id: a.id, schedule: { expected: scheduleExpectation(a.schedule), enabled: 'true' } }));
  await assert.rejects(c.invoke({ type: 'account.update', id: a.id, schedule: { expected: scheduleExpectation(a.schedule), unexpected: true } }));
});

test('usage readback releases an unknown quota wait without reviving an uncertain send', async t => {
  t.after(() => c.shutdown());
  const root = temporary(t), c = new Controller(root, join(root, '.swapdesk'), host, () => {}), a = account(root);
  c.store.state.accounts.push(a); a.schedule.state = 'waiting'; a.schedule.nextRunAt = null;
  a.usage.windows = [{ key: 'five_hour', label: '', usedPercent: 0, resetsAt: Date.now() - 1000 }, { key: 'seven_day', label: '', usedPercent: 100, resetsAt: null }];
  c.providers.identity = async () => ({ connected: true, subscription: true, email: null, identity: 'verified-id', plan: 'max' });
  c.providers.usage = async () => structuredClone(a.usage);
  await c.invoke({ type: 'account.refresh', id: a.id }); assert.equal(a.schedule.state, 'waiting');
  await assert.rejects(c.invoke({ type: 'schedule.update', id: a.id, expected: scheduleExpectation(a.schedule), nextRunAt: Date.now() })); assert.equal(a.schedule.nextRunAt, null);
  a.usage.windows[1].usedPercent = 0;
  await c.invoke({ type: 'account.refresh', id: a.id }); assert.equal(a.schedule.state, 'scheduled'); assert.ok(a.schedule.nextRunAt);
  a.schedule.enabled = false; a.schedule.state = 'uncertain'; a.schedule.nextRunAt = null;
  await c.invoke({ type: 'account.refresh', id: a.id }); assert.equal(a.schedule.state, 'uncertain'); assert.equal(a.schedule.enabled, false);
  await assert.rejects(c.invoke({ type: 'account.update', id: a.id, browserProfile: 'ignored-setting' }));
});

test('work preparation reserves the account before identity readback and releases it after failure', async t => {
  let c: Controller;
  t.after(async () => { for (const s of c.store.state.sessions) await c.sessions.stop(s.id); });
  const root = temporary(t); c = new Controller(root, join(root, '.swapdesk'), host, () => {});
  const a = account(root, { email: 'fixture@example.invalid', identity: 'fixture' }), other = account(root);
  c.store.state.accounts.push(a, other); c.store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  writeFileSync(join(root, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true }));
  writeFileSync(join(a.directory, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: a.email } }));
  let entered!: () => void, release!: () => void;
  const gate = new Promise<void>(r => { release = r; }), waiting = new Promise<void>(r => { entered = r; });
  c.providers.identity = async () => { entered(); await gate; throw new Error('controlled readback failure'); };
  const starting = c.invoke({ type: 'session.start', id: a.id, cwd: root, name: 'Race' });
  const failed = assert.rejects(starting, /controlled readback failure/);
  await waiting;
  let preview!: Promise<SwitchPreview>;
  try {
    await assert.rejects(removeAccount(c, a.id), /진행 중/);
    await assert.rejects(c.invoke({ type: 'session.start', id: a.id, cwd: root, name: 'Duplicate' }), /진행 중/);
    const independent = account(root, { provider: 'codex' }); c.store.state.accounts.push(independent);
    signInFixture(independent);
    c.store.state.settings.codexPath = resolve('tests/fixtures/fake-cli.mjs');
    const independentSession = await c.invoke({ type: 'session.start', id: independent.id, cwd: root, name: 'Independent' }) as ManagedSession;
    assert.ok(c.sessions.terminals.has(independentSession.id));
    await c.invoke({ type: 'session.stop', id: independentSession.id }); await removeAccount(c, independent.id);
    assert.equal(c.store.state.sessions.length, 0); assert.equal(c.sessions.terminals.size, 0);
    preview = c.invoke({ type: 'session.switch.preview', targetId: other.id, sessionIds: [] }) as Promise<SwitchPreview>;
  } finally { release(); await failed; }
  assert.deepEqual((await preview).sessions, []);
  c.providers.identity = async () => ({ connected: true, subscription: true, email: a.email, identity: a.identity, plan: 'max' });
  const session = await c.invoke({ type: 'session.start', id: a.id, cwd: root, name: 'Retry' }) as { id: string };
  assert.ok(c.sessions.terminals.has(session.id)); assert.equal(c.store.state.accounts.length, 2);
  await c.invoke({ type: 'session.stop', id: session.id });
  await removeAccount(c, a.id);
  await assert.rejects(c.invoke({ type: 'session.start', id: a.id, cwd: root, name: 'Removed' }), /찾을 수/);
  assert.equal(c.sessions.terminals.size, 0); assert.equal(c.store.state.sessions.length, 0); assert.ok(existsSync(a.directory));
});

test('terminal input frames are delivered only to the PTY that accepted the paste', async t => {
  let c: Controller;
  t.after(() => c.shutdown());
  const root = temporary(t);
  c = new Controller(root, join(root, '.swapdesk'), host, () => {});
  const a = account(root, { provider: 'codex', email: 'fixture@example.invalid' });
  signInFixture(a); c.store.state.accounts.push(a);
  c.store.state.settings.codexPath = resolve('tests/fixtures/fake-cli.mjs');
  const { id } = await c.invoke({ type: 'session.start', id: a.id, cwd: root, name: 'Interrupted paste' }) as ManagedSession;
  const waitFor = async (check: () => boolean) => {
    const end = Date.now() + 15_000;
    while (!check()) { assert.ok(Date.now() < end, 'Timed out waiting for the owned CLI'); await delay(25); }
  };
  const messages = () => {
    const sessions = join(a.directory, 'sessions');
    if (!existsSync(sessions)) return [];
    return readdirSync(sessions, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.jsonl')).flatMap(file =>
      readFileSync(join(sessions, file), 'utf8').trim().split('\n').filter(Boolean).map(row => JSON.parse(row))
        .filter(row => row.payload?.type === 'user_message').map(row => row.payload.message));
  };
  await waitFor(() => c.sessions.buffers.get(id)?.includes('TEST TERMINAL') === true);
  const first = await c.invoke({ type: 'session.buffer', id }) as { generation: number };
  assert.ok(first.generation > 0);
  assert.equal(c.snapshot().terminalGenerations?.[id], first.generation);
  const input = (generation: number, data: string) => c.invoke({ type: 'session.input', id, generation, data });
  const original = 'x'.repeat(49_999);
  assert.equal(await input(first.generation, original + '\r'), null);
  await waitFor(() => messages().length === 1);
  assert.deepEqual(messages(), [original]);
  await c.invoke({ type: 'session.stop', id });
  const interrupted = { code: 'conflict', retryable: false, message: /입력을 모두 전달하지 못했습니다/ };
  await assert.rejects(input(first.generation, 'tail after stop\r'), interrupted);
  assert.equal(c.sessions.input(id, 'direct call after stop'), false);
  // The terminal reports lost focus by itself, so nothing that a person typed is missing.
  assert.equal(await input(first.generation, '\x1b[O'), null);
  await c.invoke({ type: 'session.restart', id });
  const second = await c.invoke({ type: 'session.buffer', id }) as { generation: number };
  assert.ok(second.generation > first.generation);
  await assert.rejects(input(first.generation, 'tail after restart\r'), interrupted);
  assert.equal(await input(first.generation, '\x1b[O'), null);
  const { switching } = c.sessions as unknown as { switching: Set<string> };
  switching.add(id);
  await assert.rejects(input(second.generation, 'tail during a switch\r'), /계정 전환 중이라/);
  assert.equal(await input(second.generation, '\x1b[O'), null);
  switching.delete(id);
  assert.throws(() => commandSchema.parse({ type: 'session.input', id, data: 'unbound' }));
  assert.throws(() => commandSchema.parse({ type: 'session.input', id, data: 'invalid flag', generation: second.generation, plainMultiline: 'true' }));
  assert.equal(await input(second.generation, 'fresh input\r'), null);
  await waitFor(() => messages().includes('fresh input'));
  assert.deepEqual(messages(), [original, 'fresh input']);
});

test('a start or reconnect refused by a login change shows that change on the account', async t => {
  const { c, root } = temporaryController(t);
  const cli = resolve('tests/fixtures/fake-cli.mjs');
  for (const provider of ['claude', 'codex'] as const) {
    const a = account(root, { provider, identity: 'registered', email: 'registered@example.test', name: provider });
    const session: ManagedSession = { id: randomUUID(), accountId: a.id, provider, kind: 'work', name: '새 작업', cwd: root, nativeId: null, transcript: null, state: 'stopped', startedAt: Date.now() };
    c.store.commit({ accounts: [...c.store.state.accounts, a], sessions: [...c.store.state.sessions, session], settings: { ...c.store.state.settings, [`${provider}Path`]: cli } });
    const saved = () => readStoredState(c.dataDirectory).accounts.find(item => item.id === a.id)!;
    for (const attempt of [
      () => c.invoke({ type: 'session.start', id: a.id, cwd: root, name: 'Refused' }),
      () => c.invoke({ type: 'session.restart', id: session.id }),
    ]) {
      signInFixture(a);
      await c.refresh(a);
      assert.equal(a.auth, 'connected');
      // An unanswered check is not a logout.
      const answer = join(a.directory, provider === 'codex' ? '.fixture-rpc-errors.json' : '.fixture-identity-response.json'), before = saved();
      const logged = c.store.state.activities.length, titles = () => c.store.state.activities.slice(0, c.store.state.activities.length - logged).map(event => event.title).reverse();
      const previous = existsSync(answer) ? readFileSync(answer) : undefined;
      writeFileSync(answer, JSON.stringify(provider === 'codex' ? { 'account/read': { code: 503, message: 'unavailable' } } : { code: 1, stdout: 'network error' }));
      await assert.rejects(attempt(), /못했습니다/);
      assert.deepEqual([a.auth, a.authError], ['connected', undefined]);
      assert.deepEqual(saved(), before);
      // The same refusal again adds no second record, even when the work was named in between.
      const work = c.sessions.get(session.id);
      c.store.commitSession(work, { ...work, name: 'Keep this request out of activity', autoName: true });
      await assert.rejects(attempt(), /못했습니다/);
      assert.deepEqual(titles(), ['작업을 시작하지 못했습니다.']);
      if (previous) writeFileSync(answer, previous); else unlinkSync(answer);
      // Another login is not the registered account, but nobody signed out.
      const { identity, email } = a;
      signInFixture({ ...a, identity: 'other', email: 'other@example.test' });
      await assert.rejects(attempt(), /registered@example\.test.*other@example\.test/);
      assert.equal(a.auth, 'error'); assert.match(a.authError!, /registered@example\.test.*other@example\.test/);
      assert.deepEqual([a.identity, a.email], [identity, email]);
      signInFixture(a);
      await c.refresh(a);
      for (const file of ['.fixture-auth.json', '.fixture-account-response.json', '.fixture-identity-response.json']) if (existsSync(join(a.directory, file))) unlinkSync(join(a.directory, file));
      await assert.rejects(attempt(), /로그인이 필요합니다/);
      assert.deepEqual([a.auth, a.authError, a.usage.error], ['signed-out', '로그인이 필요합니다.', '로그인이 필요합니다.']);
      assert.deepEqual([saved().auth, saved().identity, saved().email], ['signed-out', identity, email]);
      await c.refresh(a).catch(() => {});
      assert.deepEqual(titles(), ['작업을 시작하지 못했습니다.', '로그인 연결을 확인하지 못했습니다.', '작업을 시작하지 못했습니다.', '로그인이 풀렸습니다.', '작업을 시작하지 못했습니다.']);
      assert.ok(c.store.state.activities.slice(0, 5).every(event => event.accountId === a.id));
      assert.ok(['Refused', basename(root)].some(name => c.store.state.activities[0].detail!.startsWith(`${name}: 로그인이 필요합니다`)));
      assert.doesNotMatch(JSON.stringify(c.store.state.activities), /Keep this request/);
    }
  }
});

test('comparing and settling a forked conversation leaves its text out of activity and saved files', async t => {
  const { c, root, data } = temporaryController(t);
  const [source, target] = ['Personal', 'Company'].map(name => account(root, { provider: 'claude', name })), cwd = join(root, 'shop');
  mkdirSync(cwd); [source, target].forEach(signInFixture);
  c.store.commit({ accounts: [source, target], settings: { ...c.store.state.settings, claudePath: resolve('tests/fixtures/fake-cli.mjs') } });
  await c.refresh(source); await c.refresh(target);
  const { id } = await c.invoke({ type: 'session.start', id: source.id, cwd, name: '새 작업' }) as ManagedSession;
  const until = async (ready: () => boolean) => { for (const end = Date.now() + 20_000; !ready(); await delay(50)) { assert.ok(Date.now() < end, 'the work did not answer'); await c.sessions.poll(); } };
  await until(() => /TEST TERMINAL/.test(c.sessions.buffers.get(id) ?? ''));
  assert.ok(c.sessions.input(id, 'Keep this request out of activity\r'));
  await until(() => c.sessions.get(id).autoName === true && c.sessions.get(id).state === 'idle');
  assert.equal(c.sessions.get(id).name, 'Keep this request out of activity');
  const shared = realpathSync(c.sessions.get(id).transcript!), path = relative(realpathSync(join(data, 'workspaces', 'claude')), shared), copy = join(target.directory, path);
  const row = (type: string, content: string) => JSON.stringify({ type, timestamp: '2026-12-20T03:10:00.000Z', message: { role: type, content } }) + '\n';
  mkdirSync(dirname(copy), { recursive: true });
  writeFileSync(copy, readFileSync(shared, 'utf8').trimEnd().split('\n').slice(0, 1).join('\n') + '\n' + row('user', 'compared request') + row('assistant', 'compared reply'));

  const inspect = () => c.invoke({ type: 'account.workspace.inspect', id: target.id }) as Promise<WorkspaceInspection>;
  const choose = async () => { const { revision } = await inspect(); return c.invoke({ type: 'account.workspace.resolve', id: target.id, revision, selections: [{ path, use: 'original' }] }); };
  assert.deepEqual((await inspect()).conflicts.map(({ copies }) => [copies?.original.request, copies?.original.reply]), [['compared request', 'compared reply']]);
  await assert.rejects(choose(), /공통본을 쓰고 있습니다: shop\./);
  assert.match(c.store.state.activities[0].detail!, /공통본을 쓰고 있습니다: shop\./);
  await c.invoke({ type: 'session.stop', id });
  await choose();
  assert.deepEqual((await inspect()).conflicts, []);
  assert.match(readFileSync(shared, 'utf8'), /compared reply/);
  assert.doesNotMatch(JSON.stringify([c.store.state.activities, c.store.state.notifications]), /Keep this request|compared re/);
  await c.shutdown();
  // The shared conversations themselves are the only place for this text.
  const files = readdirSync(data, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).filter(file => !relative(data, file).startsWith('workspaces'));
  assert.ok(files.some(file => basename(file) === 'state.json'));
  assert.deepEqual(files.filter(file => /compared re(?:quest|ply)/.test(readFileSync(file, 'utf8'))), []);
});

test('a refresh that finds a logout records it once', async t => {
  const { c, root } = temporaryController(t);
  const cli = resolve('tests/fixtures/fake-cli.mjs');
  const accounts = (['claude', 'codex'] as const).map(provider => account(root, { provider, name: provider }));
  c.store.commit({ accounts, settings: { ...c.store.state.settings, claudePath: cli, codexPath: cli } });
  accounts.forEach(a => signInFixture(a));
  await c.refreshAll();
  assert.deepEqual(accounts.map(a => a.auth), ['connected', 'connected']);
  for (const a of accounts) for (const file of ['.fixture-auth.json', '.fixture-account-response.json', '.fixture-identity-response.json']) if (existsSync(join(a.directory, file))) unlinkSync(join(a.directory, file));
  await c.refreshAll(); await c.refreshAll();
  assert.deepEqual(accounts.map(a => a.auth), ['signed-out', 'signed-out']);
  assert.deepEqual(c.store.state.activities.filter(event => event.title === '로그인이 풀렸습니다.').map(event => event.accountId).sort(), accounts.map(a => a.id).sort());
});

test('a queued start or restart cannot follow an ordinary directory replacement during account verification', async t => {
  const { c, root, data } = temporaryController(t);
  const a = account(root, { provider: 'codex' }), cwd = join(root, 'project');
  mkdirSync(cwd); signInFixture(a);
  c.store.state.settings.codexPath = resolve('tests/fixtures/fake-cli.mjs');
  c.store.commit({ accounts: [a], active: { codex: a.id } });
  const original = c.providers.assertExecutionIdentity.bind(c.providers);
  const starts = join(a.directory, '.fixture-session-starts.jsonl');
  const start = () => c.invoke({ type: 'session.start', id: a.id, cwd, name: 'Project' }) as Promise<ManagedSession>;
  const replaceDuringRead = async (request: () => Promise<unknown>, suffix: string) => {
    let enter!: () => void, release!: () => void;
    const waiting = new Promise<void>(resolve => { enter = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
    c.providers.assertExecutionIdentity = async (...args) => { enter(); await gate; return original(...args); };
    const pending = request();
    await waiting;
    try {
      renameSync(cwd, cwd + '-original');
      mkdirSync(cwd);
    } finally { c.providers.assertExecutionIdentity = original; release(); }
    await assert.rejects(pending, /기존 프로젝트 폴더/);
    assert.equal(c.sessions.terminals.size, 0);
    renameSync(cwd, cwd + suffix);
    renameSync(cwd + '-original', cwd);
  };
  const inspection = c.invoke({ type: 'cliSettings.get' });
  const queued = assert.rejects(start(), /기존 프로젝트 폴더/);
  renameSync(cwd, cwd + '-original');
  mkdirSync(cwd);
  await Promise.all([inspection, queued]);
  renameSync(cwd, cwd + '-queued');
  renameSync(cwd + '-original', cwd);
  await replaceDuringRead(start, '-first');
  assert.equal(existsSync(starts), false);
  assert.equal(c.store.state.sessions.length, 0);
  const session = await start();
  const deadline = Date.now() + 10000;
  while (!session.transcript) { assert.ok(Date.now() < deadline); await delay(25); await c.sessions.poll(); }
  await c.invoke({ type: 'session.stop', id: session.id });
  const launched = readFileSync(starts), history = readFileSync(session.transcript);
  await replaceDuringRead(() => c.invoke({ type: 'session.restart', id: session.id }), '-second');
  assert.deepEqual(readFileSync(starts), launched);
  assert.deepEqual(readFileSync(session.transcript), history);
  const saved = readStoredState(data);
  assert.equal(saved.active.codex, a.id);
  assert.equal(saved.sessions[0].nativeId, session.nativeId);
  assert.equal(saved.sessions[0].state, 'stopped');
});

for (const provider of ['claude', 'codex'] as const) test(`${provider} work whose project folder moved continues the same conversation in the folder the user chooses`, async t => {
  const { c, root, data } = temporaryController(t);
  const a = account(root, { provider }), project = join(root, 'project'), moved = join(root, 'renamed project');
  mkdirSync(project); signInFixture(a);
  c.store.state.settings[provider === 'claude' ? 'claudePath' : 'codexPath'] = resolve('tests/fixtures/fake-cli.mjs');
  c.store.commit({ accounts: [a], active: { [provider]: a.id } });
  if (provider === 'claude') {
    writeFileSync(join(root, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true }));
    writeFileSync(join(a.directory, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: a.email } }));
  }
  const { id } = await c.invoke({ type: 'session.start', id: a.id, cwd: project, name: 'Moved' }) as ManagedSession;
  const current = () => c.sessions.get(id), output = () => c.sessions.buffers.get(id) ?? '';
  const waitFor = async (check: () => boolean) => {
    const end = Date.now() + 15_000;
    while (!check()) { assert.ok(Date.now() < end, 'Timed out waiting for the owned CLI'); await delay(25); await c.sessions.poll(); }
  };
  const says = (text: string) => () => !!current().transcript && readFileSync(current().transcript!, 'utf8').includes(text);
  await waitFor(() => output().includes('TEST TERMINAL'));
  c.sessions.input(id, 'before the move\r'); await waitFor(says('before the move'));
  await c.invoke({ type: 'session.stop', id });
  const { nativeId, transcript } = current(), original = readFileSync(transcript!), saved = () => readStoredState(data).sessions[0];

  await c.invoke({ type: 'folder.account.set', cwd: project, id: a.id });
  renameSync(project, moved);
  const missing = { message: /기존 프로젝트 폴더/ };
  await assert.rejects(c.invoke({ type: 'session.restart', id }), missing);
  assert.match(saved().error!, missing.message, 'the work itself says what is missing, wherever it was reopened from');
  assert.equal(saved().cwd, project);
  await assert.rejects(c.invoke({ type: 'session.folder', sessionId: id }), missing);
  await assert.rejects(c.invoke({ type: 'session.restart', id, cwd: join(root, 'nowhere') }), /존재하는 프로젝트 폴더/);
  assert.equal(saved().cwd, project);
  assert.deepEqual(readFileSync(transcript!), original);

  await c.invoke({ type: 'session.restart', id, cwd: moved });
  assert.equal(current().cwd, moved); assert.equal(saved().cwd, moved); assert.equal(saved().error, undefined);
  assert.deepEqual(readStoredState(data).recentProjects?.map(item => item.cwd), [moved], 'new work opens in the new location');
  assert.deepEqual(readStoredState(data).folderAccounts, [{ cwd: moved, accountId: a.id }], 'and with the account of the folder');
  await waitFor(() => /Conversation resumed/.test(output()));
  c.sessions.input(id, 'after the move\r'); await waitFor(says('after the move'));
  assert.deepEqual([current().nativeId, current().transcript, current().error], [nativeId, transcript, undefined]);
  assert.deepEqual(readFileSync(transcript!).subarray(0, original.length), original);
  await c.invoke({ type: 'session.stop', id });
  await c.invoke({ type: 'session.restart', id });
  await waitFor(() => /Conversation resumed/.test(output()));
  await c.invoke({ type: 'session.stop', id });

  // Another folder now has the name. Only the user can say that it is the same project.
  renameSync(moved, moved + ' old'); mkdirSync(moved);
  await assert.rejects(c.invoke({ type: 'session.restart', id }), missing);
  await c.invoke({ type: 'session.restart', id, cwd: moved });
  await waitFor(() => /Conversation resumed/.test(output()));
  assert.equal(current().nativeId, nativeId);
});

for (const provider of ['claude', 'codex'] as const) test(`${provider} work whose folder moved continues on another account while its own account is signed out`, async t => {
  const { c, root, data } = temporaryController(t);
  const a = account(root, { provider }), target = account(root, { provider }), project = join(root, 'project'), moved = join(root, 'moved');
  mkdirSync(project); signInFixture(a); signInFixture(target);
  c.store.state.settings[provider === 'claude' ? 'claudePath' : 'codexPath'] = resolve('tests/fixtures/fake-cli.mjs');
  c.store.commit({ accounts: [a, target], active: { [provider]: a.id } });
  if (provider === 'claude') {
    writeFileSync(join(root, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true }));
    for (const item of [a, target]) writeFileSync(join(item.directory, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: item.email } }));
  }
  const { id } = await c.invoke({ type: 'session.start', id: a.id, cwd: project, name: 'Moved' }) as ManagedSession;
  const current = () => c.sessions.get(id), saved = () => readStoredState(data).sessions[0];
  const waitFor = async (check: () => boolean) => {
    const end = Date.now() + 15_000;
    while (!check()) { assert.ok(Date.now() < end, 'Timed out waiting for the owned CLI'); await delay(25); await c.sessions.poll(); }
  };
  await waitFor(() => (c.sessions.buffers.get(id) ?? '').includes('TEST TERMINAL'));
  await assert.rejects(c.invoke({ type: 'session.relocate', id, cwd: root }), /실행 중/);
  c.sessions.input(id, 'before the move\r');
  await waitFor(() => !!current().transcript && readFileSync(current().transcript!, 'utf8').includes('before the move'));
  await c.invoke({ type: 'session.stop', id });
  const { nativeId, transcript } = current(), original = readFileSync(transcript!);
  renameSync(project, moved);
  rmSync(join(a.directory, '.fixture-auth.json'), { force: true });
  c.store.commit({ accounts: [{ ...c.store.state.accounts[0], auth: 'signed-out' }, c.store.state.accounts[1]] });

  const check = () => c.invoke({ type: 'session.switch.preview', targetId: target.id, sessionIds: [id] }) as Promise<SwitchPreview>;
  assert.match((await check()).sessions[0].reason!, /기존 프로젝트 폴더/);
  assert.match(saved().error!, /기존 프로젝트 폴더/, 'the work offers its new location after the switch was refused');
  await assert.rejects(c.invoke({ type: 'session.restart', id, cwd: moved }), /로그인/);
  await assert.rejects(c.invoke({ type: 'session.relocate', id, cwd: join(root, 'nowhere') }), /존재하는 프로젝트 폴더/);
  assert.equal(saved().cwd, project);

  await c.invoke({ type: 'session.relocate', id, cwd: moved });
  assert.deepEqual([saved().cwd, saved().error, saved().nativeId, saved().transcript, saved().accountId], [moved, undefined, nativeId, transcript, a.id]);
  assert.deepEqual(readStoredState(data).recentProjects?.map(item => item.cwd), [moved], 'new work opens in the new location');
  assert.equal(c.sessions.terminals.size, 0);
  assert.deepEqual(readFileSync(transcript!), original);
  const preview = await check();
  assert.equal(preview.sessions[0].reason, undefined);
  const operation = await c.invoke({ type: 'session.switch.execute', previewId: preview.id, revision: preview.revision }) as SwitchOperation;
  assert.equal(operation.status, 'complete');
  await waitFor(() => /Conversation resumed/.test(c.sessions.buffers.get(id) ?? ''));
  assert.deepEqual([current().accountId, current().cwd, current().nativeId], [target.id, moved, nativeId]);
  assert.deepEqual(readFileSync(current().transcript!).subarray(0, original.length), original);
  await c.invoke({ type: 'session.stop', id });
});

/** Two signed-in accounts and work that really runs in the test CLI. */
function switchFixture(t: TestContext, provider: Account['provider']) {
  const { c, root, data } = temporaryController(t);
  const a = account(root, { provider }), target = account(root, { provider }), project = join(root, 'project');
  mkdirSync(project); signInFixture(a); signInFixture(target);
  c.store.state.settings[provider === 'claude' ? 'claudePath' : 'codexPath'] = resolve('tests/fixtures/fake-cli.mjs');
  c.store.commit({ accounts: [a, target], active: { [provider]: a.id } });
  if (provider === 'claude') {
    writeFileSync(join(root, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true }));
    for (const item of [a, target]) writeFileSync(join(item.directory, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: item.email } }));
  }
  const waitFor = async (check: () => boolean) => {
    const end = Date.now() + 15_000;
    while (!check()) { assert.ok(Date.now() < end, 'Timed out waiting for the owned CLI'); await delay(25); await c.sessions.poll(); }
  };
  const say = async (id: string, text: string) => {
    const current = () => c.sessions.get(id);
    c.sessions.input(id, `${text}\r`);
    await waitFor(() => !!c.sessions['activities'].get(id)?.safe && !!current().transcript && readFileSync(current().transcript!, 'utf8').includes(text));
  };
  const start = async (name: string) => {
    const { id } = await c.invoke({ type: 'session.start', id: a.id, cwd: project, name }) as ManagedSession;
    await waitFor(() => (c.sessions.buffers.get(id) ?? '').includes('TEST TERMINAL'));
    return id;
  };
  return { c, root, data, a, target, project, waitFor, say, start };
}

for (const provider of ['claude', 'codex'] as const) for (const action of ['source', 'target', 'retry'] as const) test(`${provider} work whose folder moved during an interrupted switch continues in the new location (${action})`, async t => {
  const { c, root, a, target, project, waitFor, say, start } = switchFixture(t, provider), moved = join(root, 'moved');
  const id = await start('Moved'), current = () => c.sessions.get(id);
  await say(id, 'before the move');
  const { nativeId } = current(), preview = await c.invoke({ type: 'session.switch.preview', targetId: target.id, sessionIds: [id] }) as SwitchPreview;
  const steps = c.sessions as unknown as Record<string, () => Promise<void>>;
  const interrupted = t.mock.method(steps, action === 'retry' ? 'stop' : 'spawn', async () => { throw new Error('fixture switch failure'); });
  const operation = await c.invoke({ type: 'session.switch.execute', previewId: preview.id, revision: preview.revision }) as SwitchOperation;
  interrupted.mock.restore();
  assert.equal(operation.status, action === 'retry' ? 'partial' : 'recovery-required');
  if (action === 'retry') await c.invoke({ type: 'session.stop', id });
  renameSync(project, moved);
  const request = { operationId: operation.id, revision: operation.revision };
  const recover = () => c.invoke(action === 'retry' ? { type: 'session.switch.retry', ...request, sessionIds: [id] }
    : { type: 'session.switch.recover', ...request, sessionId: id, action }) as Promise<SwitchOperation>;
  await assert.rejects(recover(), /새 위치 고르기/);
  assert.match(current().error!, /새 위치 고르기/, 'the work offers its new location after the recovery was refused');
  await assert.rejects(c.invoke({ type: 'session.restart', id, cwd: moved }), /계정 전환이 끝나지 않았습니다/);
  await c.invoke({ type: 'session.relocate', id, cwd: moved });
  assert.deepEqual([current().cwd, current().error, c.sessions.terminals.size], [moved, undefined, 0]);
  assert.equal((await recover()).status, 'complete');
  await waitFor(() => /Conversation resumed/.test(c.sessions.buffers.get(id) ?? ''));
  assert.deepEqual([current().accountId, current().cwd, current().nativeId], [action === 'source' ? a.id : target.id, moved, nativeId]);
  await c.invoke({ type: 'session.stop', id });
});

for (const provider of ['claude', 'codex'] as const) test(`${provider} work that started a new conversation after its switch stays switched when the app restarts`, async t => {
  const { c, root, data, a, target, waitFor, say, start } = switchFixture(t, provider);
  const id = await start('Switched'), other = await start('Interrupted');
  await say(id, 'before the switch'); await say(other, 'before the switch');
  const steps = c.sessions as unknown as Record<string, (session: ManagedSession, ...rest: unknown[]) => Promise<void>>, { spawn } = steps;
  const interrupted = t.mock.method(steps, 'spawn', async function (this: unknown, session: ManagedSession, ...rest: unknown[]) {
    if (session.id === other) throw new Error('fixture switch failure');
    return spawn.call(this, session, ...rest);
  });
  const preview = await c.invoke({ type: 'session.switch.preview', targetId: target.id, sessionIds: [id, other] }) as SwitchPreview;
  const { id: operationId, entries } = await c.invoke({ type: 'session.switch.execute', previewId: preview.id, revision: preview.revision }) as SwitchOperation;
  interrupted.mock.restore();
  assert.deepEqual(entries.map(entry => entry.phase), ['completed', 'recovery-required']);
  const first = c.sessions.get(id).nativeId;
  c.sessions.input(id, provider === 'claude' ? '/clear\r' : '/new\r');
  await waitFor(() => /NEW CONVERSATION/.test(c.sessions.buffers.get(id) ?? ''));
  await say(id, 'a new conversation');
  const { nativeId } = c.sessions.get(id);
  assert.notEqual(nativeId, first);
  await c.shutdown();
  // Earlier versions already saved this work as an unfinished switch.
  for (const saved of [false, true]) {
    if (saved) {
      const state = readStoredState(data), entry = state.switchOperations![0].entries[0];
      entry.phase = 'recovery-required'; entry.error = 'interrupted';
      writeFileSync(join(data, 'state.json'), JSON.stringify(state));
    }
    const next = new Controller(root, data, host, () => {});
    try {
      const operation = () => next.store.state.switchOperations!.find(item => item.id === operationId)!;
      assert.deepEqual(operation().entries.map(entry => entry.phase), [saved ? 'recovery-required' : 'completed', 'recovery-required']);
      if (saved) await next.invoke({ type: 'session.switch.recover', operationId, sessionId: id, action: 'target', revision: operation().revision });
      else await next.invoke({ type: 'session.restart', id });
      for (const end = Date.now() + 15_000; !/Conversation resumed/.test(next.sessions.buffers.get(id) ?? ''); await delay(25)) assert.ok(Date.now() < end, 'Timed out waiting for the owned CLI');
      assert.deepEqual([next.sessions.get(id).accountId, next.sessions.get(id).nativeId, operation().entries[0].phase], [target.id, nativeId, 'completed']);
      assert.equal(operation().entries[1].source.accountId, a.id);
    } finally { await next.shutdown(); }
  }
});

for (const provider of ['claude', 'codex'] as const) test(`${provider} work that kept running and started a new conversation returns to its account after a failed switch`, async t => {
  const { c, a, target, waitFor, say, start } = switchFixture(t, provider), id = await start('Kept');
  await say(id, 'before the switch');
  const failed = t.mock.method(c.sessions as unknown as Record<string, () => Promise<void>>, 'stop', async () => { throw new Error('fixture switch failure'); });
  const preview = await c.invoke({ type: 'session.switch.preview', targetId: target.id, sessionIds: [id] }) as SwitchPreview;
  const operation = await c.invoke({ type: 'session.switch.execute', previewId: preview.id, revision: preview.revision }) as SwitchOperation;
  failed.mock.restore();
  assert.equal(operation.entries[0].phase, 'failed');
  c.sessions.input(id, provider === 'claude' ? '/clear\r' : '/new\r');
  await waitFor(() => /NEW CONVERSATION/.test(c.sessions.buffers.get(id) ?? ''));
  await say(id, 'a new conversation');
  const { nativeId } = c.sessions.get(id);
  await c.invoke({ type: 'session.stop', id });
  const recovered = await c.invoke({ type: 'session.switch.recover', operationId: operation.id, sessionId: id, action: 'source', revision: operation.revision }) as SwitchOperation;
  assert.equal(recovered.status, 'complete');
  assert.deepEqual([c.sessions.get(id).accountId, c.sessions.get(id).nativeId], [a.id, nativeId]);
  await c.invoke({ type: 'session.stop', id });
});

test('choosing a folder never changes work whose Codex conversation cannot be confirmed', async t => {
  const { c, root, data } = temporaryController(t);
  const a = account(root, { provider: 'codex' }), project = join(root, 'project'), moved = join(root, 'moved');
  mkdirSync(project); signInFixture(a);
  c.store.state.settings.codexPath = resolve('tests/fixtures/fake-cli.mjs');
  c.store.commit({ accounts: [a], active: { codex: a.id } });
  const { id } = await c.invoke({ type: 'session.start', id: a.id, cwd: project, name: 'Lost' }) as ManagedSession;
  const end = Date.now() + 15_000;
  while (!c.sessions.get(id).transcript) { assert.ok(Date.now() < end); await delay(25); await c.sessions.poll(); }
  await c.invoke({ type: 'session.stop', id });
  const { transcript, cwd } = c.sessions.get(id);
  renameSync(project, moved); renameSync(transcript!, transcript + '.kept');
  await assert.rejects(c.invoke({ type: 'session.restart', id, cwd: moved }), /대화/);
  assert.equal(readStoredState(data).sessions[0].cwd, cwd);
  assert.equal(c.sessions.terminals.size, 0);
  renameSync(transcript + '.kept', transcript!);
  await c.invoke({ type: 'session.restart', id, cwd: moved });
  assert.equal(readStoredState(data).sessions[0].cwd, moved);
  await c.invoke({ type: 'session.stop', id });
});

test('a typed project folder loses a trailing space only when no folder has that name', async t => {
  const { c, root } = temporaryController(t);
  const a = account(root, { provider: 'codex' }), spaced = join(root, 'Space ');
  mkdirSync(join(root, 'Space')); signInFixture(a);
  c.store.state.settings.codexPath = resolve('tests/fixtures/fake-cli.mjs');
  c.store.commit({ accounts: [a], active: { codex: a.id } });
  const start = async (typedCwd?: true) => {
    const session = await c.invoke({ type: 'session.start', id: a.id, cwd: spaced, typedCwd, name: 'Folder' }) as ManagedSession;
    await c.invoke({ type: 'session.stop', id: session.id });
    return basename(session.cwd);
  };
  await assert.rejects(start(), /존재하는 프로젝트 폴더/);
  assert.equal(await start(true), 'Space');
  mkdirSync(spaced);
  assert.equal(await start(true), 'Space ');
  assert.equal(await start(), 'Space ');
});

test('work restart holds the same preparation reservation through native spawn', async t => {
  let c: Controller;
  t.after(async () => { for (const s of c.store.state.sessions) await c.sessions.stop(s.id); });
  const root = temporary(t); c = new Controller(root, join(root, '.swapdesk'), host, () => {});
  const a = account(root, { email: 'fixture@example.invalid', identity: 'fixture' }); c.store.state.accounts.push(a);
  signInFixture(a);
  c.store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  const s = await c.invoke({ type: 'session.start', id: a.id, cwd: root, name: 'Restart' }) as ManagedSession;
  const { setTimeout: delay } = await import('node:timers/promises');
  const deadline = Date.now() + 10000;
  while (!/TEST TERMINAL/.test(c.sessions.buffers.get(s.id) ?? '')) { assert.ok(Date.now() < deadline); await delay(25); }
  c.sessions.input(s.id, 'synthetic saved turn\r');
  while (!s.transcript || !readFileSync(s.transcript, 'utf8').includes('synthetic saved turn')) { assert.ok(Date.now() < deadline); await c.sessions.poll(); await delay(25); }
  await c.invoke({ type: 'session.stop', id: s.id });
  writeFileSync(join(root, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true }));
  writeFileSync(join(a.directory, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: a.email } }));
  let entered!: () => void, release!: () => void;
  const gate = new Promise<void>(r => { release = r; }), waiting = new Promise<void>(r => { entered = r; });
  c.providers.identity = async () => { entered(); await gate; return { connected: true, subscription: true, email: a.email, identity: a.identity, plan: 'max' }; };
  const restarting = c.invoke({ type: 'session.restart', id: s.id }); await waiting;
  try {
    await assert.rejects(removeAccount(c, a.id), /진행 중/);
    await assert.rejects(c.invoke({ type: 'session.restart', id: s.id }), /진행 중/);
  } finally { release(); await restarting; }
  assert.ok(c.sessions.terminals.has(s.id)); assert.equal(c.store.state.sessions.length, 1);
});

test('provider switch protects source metadata after its PTY exits and rejects competing preparations', async t => {
  let c: Controller;
  t.after(async () => { for (const s of c.store.state.sessions) await c.sessions.stop(s.id); });
  const root = temporary(t); c = new Controller(root, join(root, '.swapdesk'), host, () => {});
  const a = account(root, { provider: 'codex' }), target = account(root, { provider: 'codex' }); c.store.state.accounts.push(a, target);
  signInFixture(a); signInFixture(target);
  c.store.state.settings.codexPath = resolve('tests/fixtures/fake-cli.mjs');
  c.providers.identity = async current => ({ connected: true, subscription: true, email: current.email, identity: current.identity, plan: 'plus' });
  c.providers.usage = async () => a.usage;
  useMockCodexReads(c);
  const s = await c.invoke({ type: 'session.start', id: a.id, cwd: root, name: 'Switch' }) as ManagedSession;
  const { setTimeout: delay } = await import('node:timers/promises');
  const deadline = Date.now() + 10000;
  while (!s.transcript) { assert.ok(Date.now() < deadline); await delay(25); await c.sessions.poll(); }
  c.store.commitSession(s, { ...s, name: 'Keep this request out of activity', autoName: true });
  let entered!: () => void, release!: () => void;
  const gate = new Promise<void>(r => { release = r; }), waiting = new Promise<void>(r => { entered = r; });
  const preview = await c.invoke({ type: 'session.switch.preview', targetId: target.id, sessionIds: [s.id] }) as import('../shared/types').SwitchPreview;
  assert.equal(preview.sessions[0].eligible, true);
  c.providers.usage = async () => normalizeCodexUsage({ ordinaryUsageAllowed: false, rateLimits: {} });
  await assert.rejects(c.invoke({ type: 'session.switch.execute', previewId: preview.id, revision: preview.revision }), /Codex가 일반 사용/);
  assert.equal(s.accountId, a.id); assert.ok(c.sessions.terminals.has(s.id)); assert.equal(c.store.state.switchOperations!.length, 0);
  await assert.rejects(c.invoke({ type: 'session.start', id: target.id, cwd: root, name: 'Denied' }), /Codex가 일반 사용/);
  c.providers.usage = async () => normalizeCodexUsage({ ordinaryUsageAllowed: true, rateLimits: {} });
  const stop = c.sessions.stop.bind(c.sessions);
  c.sessions.stop = async (id, preserve) => {
    await stop(id, preserve);
    if (id === s.id && preserve) { entered(); await gate; }
  };
  const switching = c.invoke({ type: 'session.switch.execute', previewId: preview.id, revision: preview.revision });
  await waiting;
  try {
    assert.equal(c.sessions.terminals.has(s.id), false);
    await assert.rejects(removeAccount(c, a.id), /진행 중/);
    await assert.rejects(c.invoke({ type: 'session.start', id: a.id, cwd: root, name: 'Competing' }), /진행 중/);
    assert.equal(c.store.state.accounts.length, 2);
  } finally { release(); await switching; c.sessions.stop = stop; }
  assert.equal(s.accountId, target.id); assert.ok(c.sessions.terminals.has(s.id));
  assert.deepEqual(c.store.state.activities.map(event => [event.title, event.accountId, event.detail?.split(':')[0]]).slice(0, 3).reverse(),
    [['계정 전환을 완료하지 못했습니다.', target.id, 'Codex가 일반 사용을 허용하지 않았습니다. 사용량을 새로고침하여 허용 상태를 확인하세요.'], ['작업을 시작하지 못했습니다.', target.id, 'Denied'], ['작업의 계정을 전환했습니다.', target.id, basename(root)]]);
  assert.doesNotMatch(JSON.stringify(c.store.state.activities), /Keep this request/);
});

test('Codex profile reconnect rejects a different workspace with the same email at preview and apply', async t => {
  let c!: Controller; t.after(() => c?.shutdown());
  const home = temporary(t), directory = join(home, '.swapdesk');
  c = new Controller(home, directory, host, () => {});
  const email = 'member@example.test';
  const a = account(home, { provider: 'codex', identity: email, email });
  c.store.state.settings.codexPath = resolve('tests/fixtures/fake-cli.mjs');
  c.store.state.accounts.push(a);
  c.profileRoots.verify(a, [a]);
  const writeLogin = (workspace: string) => writeFileSync(join(a.directory, '.fixture-account-response.json'), JSON.stringify({
    account: { type: 'chatgpt', email, planType: 'plus' }, workspaceRouting: { chatgptAccountId: workspace },
  }));
  writeLogin('original-workspace');
  await c.invoke({ type: 'account.refresh', id: a.id });
  assert.equal(readStoredState(directory).accounts[0].usage.codexAccess?.accountId, 'original-workspace');

  const registry = join(directory, 'profile-roots.json'), binding = readFileSync(registry);
  renameSync(a.directory, a.directory + '-original');
  mkdirSync(a.directory);
  writeLogin('other-workspace');
  const preview = () => c.invoke({ type: 'account.reconnect.preview', id: a.id });
  await assert.rejects(preview(), /현재 로그인 계정이 다릅니다/);
  assert.deepEqual(readFileSync(registry), binding);

  writeLogin('original-workspace');
  const { revision } = await preview() as { revision: string };
  writeLogin('other-workspace');
  const apply = () => c.invoke({ type: 'account.reconnect.apply', id: a.id, revision });
  await assert.rejects(apply(), /현재 로그인 계정이 다릅니다/);
  assert.deepEqual(readFileSync(registry), binding);
  assert.equal(readStoredState(directory).accounts[0].usage.codexAccess?.accountId, 'original-workspace');

  writeLogin('original-workspace');
  await apply();
  assert.equal(c.profileRoots.verify(a, [a]).ino, String(statSync(a.directory).ino));
  assert.notDeepEqual(readFileSync(registry), binding);
});

for (const provider of ['claude', 'codex'] as const) test(`a linked default ${provider} folder is refused before the account is registered`, async t => {
  const { root, c } = temporaryController(t), directory = join(root, `.${provider}`), target = join(root, 'dotfiles', provider);
  mkdirSync(target, { recursive: true }); writeFileSync(join(target, 'notes'), 'kept'); symlinkSync(target, directory);
  c.store.state.settings[provider === 'claude' ? 'claudePath' : 'codexPath'] = resolve('tests/fixtures/fake-cli.mjs');
  const add = () => c.invoke({ type: 'account.add', provider, name: 'Default', existing: true }) as Promise<Account>;
  await assert.rejects(add(), (error: Error) => {
    assert.equal(error.message, `원래 CLI 폴더(~/.${provider})가 링크이거나 일반 폴더가 아니어서 추가할 수 없습니다. 실제 폴더로 바꾼 뒤 다시 추가하거나, 새 계정을 추가해 로그인하세요.`);
    for (const language of ['en', 'zh-CN'] as const) {
      const text = localizeMessage(error.message, language);
      assert.match(text, new RegExp(`~/\\.${provider}`)); assert.doesNotMatch(text, /[가-힣]/);
    }
    return true;
  });
  assert.deepEqual([c.store.state.accounts, c.store.state.activities], [[], []]);
  assert.deepEqual(readdirSync(target), ['notes']);
  unlinkSync(directory); renameSync(target, directory);
  const added = await add();
  assert.deepEqual([added.directory, added.auth, added.authError], [directory, 'signed-out', '로그인이 필요합니다.']);
});

test('a folder of the earlier app is reported without being read or changed', async t => {
  let old = ''; const root = temporary(t, async () => chmodSync(old, 0o700)); old = join(root, '.relaydesk');
  const without = new Controller(root, join(root, '.swapdesk'), host, () => {}); assert.equal(without.snapshot().earlierData, undefined); await without.shutdown();
  mkdirSync(old); writeFileSync(join(old, 'state.json'), 'owned original'); chmodSync(old, 0o000);
  const c = new Controller(root, join(root, '.swapdesk'), host, () => {}); await c.init();
  assert.equal(c.snapshot().earlierData, old);
  assert.doesNotThrow(() => validateSnapshot(c.snapshot()));
  await c.shutdown(); chmodSync(old, 0o700);
  assert.deepEqual(readdirSync(old), ['state.json']); assert.equal(readFileSync(join(old, 'state.json'), 'utf8'), 'owned original');
});

test('profile collision creates a separate directory and registration persists with private permissions', async t => {
  const root = temporary(t), controller = new Controller(root, join(root, '.swapdesk'), host, () => {});
  const first = await controller.invoke({ type: 'account.add', provider: 'claude', name: 'Work' }) as Account;
  const second = await controller.invoke({ type: 'account.add', provider: 'claude', name: 'Work' }) as Account;
  assert.equal(first.directory, join(root, '.claude-work')); assert.equal(second.directory, join(root, '.claude-work-2'));
  assert.equal(statSync(first.directory).mode & 0o777, 0o700);
  assert.equal(statSync(controller.store.file).mode & 0o777, 0o600);
  assert.equal(readStoredState(controller.dataDirectory).accounts.length, 2);
  await removeAccount(controller, first.id); assert.ok(existsSync(first.directory));
});
test('usage adapter outage preserves connected identity and surfaces a separate usage error', async t => {
  t.after(() => c.shutdown());
  const root = temporary(t), c = new Controller(root, join(root, '.swapdesk'), host, () => {}), a = account(root); c.store.state.accounts.push(a);
  c.providers.identity = async () => ({ connected: true, subscription: true, email: null, identity: 'original', plan: 'max' });
  c.providers.usage = async () => { throw new Error('usage temporarily unavailable'); };
  await assert.rejects(c.refresh(a, true)); assert.equal(a.auth, 'connected'); assert.equal(a.authError, undefined); assert.match(a.usage.error!, /unavailable/);
  c.providers.identity = async () => ({ connected: true, subscription: true, email: null, identity: 'other', plan: 'max' });
  await c.refresh(a); assert.equal(a.auth, 'error'); assert.equal(a.identity, 'original');
});
test('reset retry after transport loss and restart reuses its durable idempotency key', async t => {
  let c!: Controller; t.after(() => c?.shutdown());
  const root = temporary(t), dir = join(root, '.swapdesk'); c = new Controller(root, dir, host, () => {});
  const a = accountWithResetCredit(root); c.store.state.accounts.push(a); const keys: string[] = [];
  c.refresh = async () => {};
  c.providers.consume = async (_account, key, _creditId, beforeSend) => { beforeSend!(); keys.push(key); throw new Error('timeout'); };
  await assert.rejects(c.invoke({ type: 'reset.use', id: a.id }));
  await c.shutdown();
  c = new Controller(root, dir, host, () => {});
  c.providers.consume = async (_account, key) => { keys.push(key); return { outcome: 'alreadyRedeemed' }; };
  c.refresh = async () => {};
  await assert.rejects(c.invoke({ type: 'reset.use', id: a.id }), /이전에 요청/);
  await assert.rejects(c.invoke({ type: 'reset.use', id: a.id, expectedKey: 'other-key' }), /변경/);
  await assert.rejects(c.invoke({ type: 'reset.use', id: a.id, expectedKey: keys[0], creditId: 'different' }), /변경/);
  await c.invoke({ type: 'reset.use', id: a.id, expectedKey: keys[0] });
  await assert.rejects(c.invoke({ type: 'reset.use', id: a.id, expectedKey: keys[0] }), /변경/);
  assert.equal(keys.length, 2); assert.equal(keys[0], keys[1]); assert.equal(c.account(a.id).pendingRedemption, undefined);
});
test('an automatic kickoff survives an unreachable Codex service but stops after a send without a result', async t => {
  const { c, data, root } = temporaryController(t), a = account(root, { provider: 'codex', identity: 'owned-account' });
  signInFixture(a);
  c.store.commit({ accounts: [a], settings: { ...c.store.state.settings, codexPath: resolve('tests/fixtures/fake-cli.mjs') } });
  const file = (name: string) => join(a.directory, `.fixture-${name}`);
  const reset = (days: number) => writeFileSync(file('rate-limits-response.json'), JSON.stringify({ rateLimits: { secondary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + days * 86400 } } }));
  const fail = (method: string, message: string) => writeFileSync(file('rpc-errors.json'), JSON.stringify({ [method]: { code: -32603, message } }));
  const starts = () => existsSync(file('kickoff-starts.jsonl')) ? readFileSync(file('kickoff-starts.jsonl'), 'utf8').trim().split('\n').length : 0;
  const saved = () => readStoredState(data).accounts[0].schedule;
  const usage = 'https://chatgpt.com/backend-api/wham/usage';
  reset(7);
  for (const [method, message] of [
    ['account/rateLimits/read', `failed to fetch codex rate limits: GET ${usage} failed: 429 Too Many Requests; content-type=application/json; body={}`],
    ['account/rateLimits/read', `failed to fetch codex rate limits: GET ${usage} failed: 503 Service Unavailable; content-type=application/json; body={}`],
    ['account/rateLimits/read', `failed to fetch codex rate limits: error sending request for url (${usage})`],
    ['account/read', 'workspace routing discovery failed'],
  ]) {
    fail(method, message);
    const due = a.schedule.nextRunAt!;
    await c.scheduler.tick(Math.max(due, Date.now()));
    assert.deepEqual([saved().enabled, saved().state], [true, 'scheduled'], message);
    assert.ok(saved().nextRunAt! > due, message); assert.equal(starts(), 0);
  }
  unlinkSync(file('rpc-errors.json'));
  await c.scheduler.tick(a.schedule.nextRunAt!);
  assert.equal(starts(), 1); assert.deepEqual([saved().enabled, saved().state, saved().error], [true, 'scheduled', undefined]);
  writeFileSync(file('kickoff-error'), 'lost'); reset(8);
  await c.scheduler.tick(a.schedule.nextRunAt!);
  assert.equal(starts(), 2); assert.deepEqual([saved().enabled, saved().state, saved().nextRunAt], [false, 'uncertain', null]);
  unlinkSync(file('kickoff-error'));
  await c.scheduler.tick(Date.now() + 30 * 86400000); assert.equal(starts(), 2);
});
test('an automatic kickoff stops when Codex refuses the login or sends an unreadable quota', async t => {
  for (const [method, message] of [
    ['account/read', 'workspace routing discovery unauthorized (401)'],
    ['account/rateLimits/read', 'failed to fetch codex rate limits: GET https://chatgpt.com/backend-api/wham/usage failed: 401 Unauthorized; content-type=application/json; body={}'],
    ['account/rateLimits/read', 'failed to fetch codex rate limits: Decode error for https://chatgpt.com/backend-api/wham/usage: expected value at line 1 column 1; content-type=text/html; body=<html>'],
  ]) {
    const { c, data, root } = temporaryController(t), a = account(root, { provider: 'codex', identity: 'owned-account' });
    signInFixture(a);
    c.store.commit({ accounts: [a], settings: { ...c.store.state.settings, codexPath: resolve('tests/fixtures/fake-cli.mjs') } });
    writeFileSync(join(a.directory, '.fixture-rpc-errors.json'), JSON.stringify({ [method]: { code: -32603, message } }));
    await c.scheduler.tick();
    const { enabled, state, nextRunAt } = readStoredState(data).accounts[0].schedule;
    assert.deepEqual([enabled, state, nextRunAt], [false, 'error', null], message);
    assert.equal(existsSync(join(a.directory, '.fixture-kickoff-starts.jsonl')), false);
  }
});
test('bulk refresh after restart preserves a pending automatic retry for an empty window', async t => {
  let c!: Controller;
  t.after(() => c.shutdown());
  const root = temporary(t), data = join(root, '.swapdesk'), now = Date.now() + 60000;
  const a = account(root, { provider: 'codex', identity: 'verified' });
  c = new Controller(root, data, host, () => {});
  c.store.commit({ accounts: [a], settings: { ...c.store.state.settings, codexPath: resolve('tests/fixtures/fake-cli.mjs') } });
  c.providers.readAccount = async () => { throw new ProviderReadUnavailableError('temporary read failure', true); };
  await c.scheduler.tick(now);
  const retry = a.schedule.nextRunAt!;
  assert.equal(retry, now + 5000);
  await c.shutdown();
  c = new Controller(root, data, host, () => {});
  const identity = { connected: true, subscription: true, email: null, identity: a.identity, plan: a.plan };
  const resetsAt = Math.floor(now / 1000) + 3600;
  let sends = 0;
  c.providers.readAccount = async () => ({ identity, usage: normalizeCodexUsage({
    rateLimits: { secondary: { usedPercent: sends, windowDurationMins: 10080, resetsAt } },
  }) });
  c.providers.assertExecutionIdentity = async () => identity;
  c.providers.kickoff = async () => { sends++; };
  assert.equal((await c.refreshAll()).results[0].status, 'success');
  assert.equal(readStoredState(data).accounts[0].schedule.nextRunAt, retry);
  await c.scheduler.tick(retry - 1); assert.equal(sends, 0);
  await Promise.all([c.scheduler.tick(retry), c.scheduler.tick(retry)]);
  const saved = readStoredState(data).accounts[0].schedule;
  assert.equal(sends, 1); assert.equal(saved.nextRunAt, resetsAt * 1000 + 3000); assert.equal(saved.error, undefined);
});

for (const provider of ['codex', 'claude'] as const) test(`${provider} preserves a due kickoff while an exhausted limit loses its reset across a model edit and restart`, async t => {
  let c!: Controller, now = Math.floor(Date.now() / 1000) * 1000, sends = 0;
  t.mock.method(Date, 'now', () => now);
  const root = temporary(t, () => c.shutdown()), data = join(root, '.swapdesk');
  const identity = { connected: true, subscription: true, email: null, identity: 'verified', plan: 'max' };
  const target = now + (provider === 'codex' ? 604800000 : 18000000), release = now + 1800000;
  const model = provider === 'codex' ? 'gpt-6-mini' : 'sonnet';
  let reset: number | null = release, omitted = false;
  function open() {
    c = new Controller(root, data, host, () => {});
    t.mock.method(c as any, 'ensureCli', async () => {});
    c.providers.identity = c.providers.assertExecutionIdentity = async () => identity;
    c.providers.readAccount = async () => ({ identity, usage: normalizeCodexUsage({ rateLimits: {
      limitId: 'codex', primary: omitted ? null : { usedPercent: now < release ? 100 : 0, windowDurationMins: 300, resetsAt: reset === null ? null : reset / 1000 },
      secondary: { usedPercent: sends, windowDurationMins: 10080, resetsAt: target / 1000 },
    } }) });
    c.providers.usage = async () => normalizeClaudeUsage([claudeLimit('session', sends, sends ? target : null), ...(omitted ? [] : [claudeLimit('weekly_all', now < release ? 100 : 0, reset)])]);
    c.providers.kickoff = async (current, check) => { check?.(); assert.equal(current.schedule.model, model); sends++; };
  }
  open();
  const a = account(root, { provider, identity: identity.identity });
  c.store.commit({ accounts: [a] });
  await c.scheduler.tick();
  assert.equal(a.schedule.nextRunAt, release + 3000);
  now += 60000; reset = null;
  await c.invoke({ type: 'account.refresh', id: a.id });
  assert.equal(a.schedule.nextRunAt, null);
  omitted = true;
  await c.invoke({ type: 'account.refresh', id: a.id });
  assert.equal(a.usage.windows.length, 1);
  await assert.rejects(c.invoke({ type: 'schedule.run', id: a.id, expected: scheduleExpectation(a.schedule) }), /리셋/);
  await c.invoke({ type: 'account.update', id: a.id, schedule: { expected: scheduleExpectation(a.schedule), model } });
  await c.shutdown(); open();
  assert.equal(c.account(a.id).schedule.nextRunAt, null);
  now += 60000; reset = release; omitted = false;
  await c.invoke({ type: 'account.refresh', id: a.id });
  assert.equal(c.account(a.id).schedule.nextRunAt, release + 3000);
  now = release + 2999; await c.scheduler.tick(); assert.equal(sends, 0);
  now++; await c.scheduler.tick(); assert.equal(sends, 1);
  assert.equal(c.account(a.id).schedule.nextRunAt, target + 3000);
});

test('an omitted model limit still holds a kickoff after repeated reads but does not block another model', async t => {
  const { root, c } = temporaryController(t);
  let now = Math.floor(Date.now() / 1000) * 1000, sends = 0, missing = false;
  t.mock.method(Date, 'now', () => now);
  const a = account(root, { identity: 'verified' }); a.schedule.model = 'sonnet';
  const target = now + 18000000, weekly = now + 1800000, sonnet = now + 4500000;
  c.store.commit({ accounts: [a] });
  t.mock.method(c as any, 'ensureCli', async () => {});
  c.providers.identity = c.providers.assertExecutionIdentity = async () => ({ connected: true, subscription: true, email: null, identity: a.identity, plan: 'max' });
  c.providers.usage = async () => normalizeClaudeUsage([
    claudeLimit('session', sends, target), claudeLimit('weekly_all', now < weekly ? 100 : 0, weekly), ...(missing ? [] : [claudeLimit({ model: 'Sonnet' }, 100, sonnet)]),
  ]);
  c.providers.kickoff = async (_, check) => { check?.(); sends++; };
  await c.scheduler.tick(); assert.equal(a.schedule.nextRunAt, sonnet + 3000);
  missing = true; await c.refreshAll(); await c.refreshAll();
  assert.equal(a.schedule.nextRunAt, sonnet + 3000);
  assert.deepEqual(a.usage.windows.map(window => window.key), ['five_hour', 'seven_day']);
  now = weekly + 3000; await c.scheduler.tick();
  await assert.rejects(c.invoke({ type: 'schedule.run', id: a.id, expected: scheduleExpectation(a.schedule) }), /한도/);
  assert.equal(sends, 0);
  await c.invoke({ type: 'schedule.update', id: a.id, expected: scheduleExpectation(a.schedule), model: 'opus' });
  assert.equal(a.schedule.nextRunAt, now);
  await c.refreshAll();
  await c.invoke({ type: 'schedule.update', id: a.id, expected: scheduleExpectation(a.schedule), model: 'sonnet' });
  await c.scheduler.tick();
  assert.equal(a.schedule.nextRunAt, sonnet + 3000);
  await assert.rejects(c.invoke({ type: 'schedule.run', id: a.id, expected: scheduleExpectation(a.schedule) }), /한도/);
  assert.equal(sends, 0);
  await c.invoke({ type: 'schedule.update', id: a.id, expected: scheduleExpectation(a.schedule), model: 'opus' });
  await c.invoke({ type: 'schedule.run', id: a.id, expected: scheduleExpectation(a.schedule) });
  assert.equal(sends, 1);
});

test('periodic usage preserves a due weekly kickoff while the shorter limit is exhausted', async t => {
  const { root, c } = temporaryController(t);
  let now = Math.floor(Date.now() / 1000) * 1000;
  t.mock.method(Date, 'now', () => now);
  const a = account(root, { provider: 'codex', identity: 'verified' }), weekly = now + 604800000;
  let release = now + 3600000, omitted = false, sends = 0;
  c.store.commit({ accounts: [a] });
  t.mock.method(c as any, 'ensureCli', async () => {});
  const identity = { connected: true, subscription: true, email: null, identity: a.identity, plan: a.plan };
  c.providers.assertExecutionIdentity = async () => identity;
  c.providers.readAccount = async () => ({ identity, usage: normalizeCodexUsage({ rateLimits: {
    primary: omitted ? null : { usedPercent: 100, windowDurationMins: 300, resetsAt: release / 1000 },
    secondary: { usedPercent: sends, windowDurationMins: 10080, resetsAt: weekly / 1000 },
  } }) });
  c.providers.kickoff = async () => { sends++; };
  await c.scheduler.tick();
  assert.equal(a.schedule.nextRunAt, release + 3000);
  now += 300000;
  await c.refreshAll(); assert.equal(a.schedule.nextRunAt, release + 3000);
  release -= 600000;
  await c.refreshAll(); assert.equal(a.schedule.nextRunAt, release + 3000);
  omitted = true;
  await c.refreshAll(); await c.refreshAll();
  assert.equal(a.schedule.nextRunAt, release + 3000);
  await assert.rejects(c.invoke({ type: 'schedule.run', id: a.id, expected: scheduleExpectation(a.schedule) }), /한도/);
  assert.equal(sends, 0); assert.equal(a.schedule.nextRunAt, release + 3000);
  now = release + 3000;
  await c.scheduler.tick();
  assert.equal(sends, 1); assert.equal(a.schedule.nextRunAt, weekly + 3000);
});

test('the final provider check restores the unsent reservation when its readback expired', async t => {
  let now = Math.floor(Date.now() / 1000) * 1000;
  t.mock.method(Date, 'now', () => now);
  for (const elapsed of [-1800000, 86400000, 2000]) {
    const { root, data, c } = temporaryController(t);
    const a = account(root, { provider: 'codex', identity: 'verified' });
    a.schedule.nextRunAt = now - 3600000;
    const original = { ...a.schedule };
    c.store.commit({ accounts: [a] });
    const spawn = t.mock.method(c.childScope, 'spawn', () => assert.fail('no dispatch with an expired readback'));
    t.mock.method(c as any, 'ensureCli', async () => {});
    c.providers.binary = () => resolve('tests/fixtures/fake-cli.mjs');
    c.providers.hasCodexModel = async () => true;
    const identity = { connected: true, subscription: true, email: null, identity: a.identity, plan: a.plan };
    let reads = 0;
    c.providers.readAccount = async () => {
      const first = ++reads === 1, reset = first ? now + (elapsed === 2000 ? 1000 : 7 * 86400000) : now + 3600000;
      return { identity, usage: normalizeCodexUsage({ rateLimits: { secondary: { usedPercent: first ? 0 : 2, windowDurationMins: 10080, resetsAt: reset / 1000 } } }) };
    };
    c.providers.assertExecutionIdentity = async () => {
      if (a.schedule.state === 'running') now += elapsed;
      return identity;
    };
    await c.scheduler.tick();
    assert.deepEqual(readStoredState(data).accounts[0].schedule, original);
    now += 15000;
    await c.scheduler.tick();
    assert.equal(reads, 2); assert.equal(spawn.mock.callCount(), 0);
    assert.equal(a.schedule.nextRunAt, now + 3603000);
  }
});
test('a new server reset updates an upcoming schedule while a due empty window remains eligible', async t => {
  t.after(() => c.shutdown());
  const root = temporary(t), c = new Controller(root, join(root, '.swapdesk'), host, () => {}), a = account(root); c.store.state.accounts.push(a);
  c.providers.identity = async () => ({ connected: true, subscription: true, email: null, identity: 'original', plan: 'max' });
  const next = Date.now() + 7200000;
  c.providers.usage = async () => ({ windows: [{ key: 'five_hour', label: '', usedPercent: 0, resetsAt: next }], updatedAt: Date.now(), source: 'claude', resetCount: null, credits: [] });
  a.schedule.nextRunAt = Date.now() + 3600000;
  await c.refresh(a); assert.equal(a.schedule.nextRunAt, next + 3000);
  const due = Date.now() - 1000; a.schedule.nextRunAt = due;
  await c.refresh(a); assert.equal(a.schedule.nextRunAt, due);
});
test('malformed IPC commands fail before invoking native code', () => {
  assert.throws(() => commandSchema.parse({ type: 'session.input', id: 'bad-id' }));
  assert.throws(() => commandSchema.parse({ type: 'session.resize', id: '64e0a393-6749-4184-b311-42d93451c646', cols: -1, rows: 20 }));
  assert.throws(() => commandSchema.parse({ type: 'settings.update', settings: { exec: 'dangerous' } }));
  assert.throws(() => commandSchema.parse({ type: 'unknown' }));
});
test('corrupt stored state is preserved instead of silently replaced', t => {
  const root = temporary(t), file = join(root, 'state.json'); writeFileSync(file, '{broken');
  assert.throws(() => new Store(root)); assert.equal(readFileSync(file, 'utf8'), '{broken');
});

test('failed target confirmation persists through ordinary usage refresh and Controller restart', async t => {
  let c!: Controller; t.after(() => c?.shutdown());
  const root = temporary(t), directory = join(root, '.swapdesk'); c = new Controller(root, directory, host, () => {});
  c.store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  const a = account(root); c.store.state.accounts.push(a); let sends = 0, reads = 0;
  c.providers.identity = async () => ({ connected: true, subscription: true, email: null, identity: 'fixture', plan: 'max' });
  c.providers.usage = async () => ({ windows: ++reads === 1 ? [{ key: 'five_hour', label: '', usedPercent: 0, resetsAt: null }] : [
    { key: 'five_hour', label: '', usedPercent: 1, resetsAt: Date.now() - 1 },
    { key: 'seven_day', label: '', usedPercent: 100, resetsAt: Date.now() + 3600000 },
  ], updatedAt: Date.now(), source: 'claude', resetCount: null, credits: [] });
  c.providers.kickoff = async () => { sends++; };
  await c.invoke({ type: 'schedule.run', id: a.id }); await c.invoke({ type: 'account.refresh', id: a.id });
  await c.shutdown();
  c = new Controller(root, directory, host, () => {}); await c.scheduler.tick();
  assert.equal(sends, 1); assert.equal(c.account(a.id).schedule.state, 'uncertain'); assert.equal(c.account(a.id).schedule.nextRunAt, null);
});

for (const change of ['replacement', 'same-inode-edit'] as const) test(`state target ${change} before publication preserves the external writer`, async t => {
  const root = temporary(t), c = new Controller(root, join(root, '.swapdesk'), host, () => {}), a = account(root);
  c.store.state.accounts.push(a); c.store.save(); const io = storageIO(c.store); let changed = false;
  io.fsyncSync = fd => {
    fsyncSync(fd);
    if (!changed && fstatSync(fd).isFile()) {
      changed = true;
      if (change === 'replacement') renameSync(c.store.file, c.store.file + '.original');
      writeFileSync(c.store.file, 'OWNED_EXTERNAL_WRITER');
    }
  };
  await assert.rejects(c.invoke({ type: 'account.update', id: a.id, name: 'Unpublished' }), /변경/);
  assert.equal(a.name, 'Personal'); assert.equal(readFileSync(c.store.file, 'utf8'), 'OWNED_EXTERNAL_WRITER');
});

for (const outcome of ['noCredit', 'nothingToReset'] as const) test(`a definitive ${outcome} clears the stored request and refreshes server balance`, async t => {
  let c!: Controller;
  t.after(() => c?.shutdown());
  const root = temporary(t), a = accountWithResetCredit(root);
  c = new Controller(root, join(root, '.swapdesk'), host, () => {});
  const request = { idempotencyKey: 'prior-confirmed-request' };
  a.pendingRedemption = request; c.store.commit({ accounts: [a] });
  let rereads = 0;
  c.providers.consume = async (_account, key) => { assert.equal(key, request.idempotencyKey); return { outcome }; };
  c.refresh = async current => {
    rereads++;
    const saved = readStoredState(c.store.directory).accounts[0];
    assert.equal(saved.pendingRedemption, undefined); assert.equal(saved.usage.resetCount, null);
    c.store.commitAccount(current, { ...current, usage: { ...current.usage, resetCount: outcome === 'noCredit' ? 1 : 2 } });
  };
  await assert.rejects(c.invoke({ type: 'reset.use', id: a.id, expectedKey: request.idempotencyKey }), /없습니다/);
  assert.equal(rereads, 1); assert.equal(a.pendingRedemption, undefined);
  assert.equal(a.usage.resetCount, outcome === 'noCredit' ? null : 2);
  assert.equal(readStoredState(c.store.directory).accounts[0].usage.resetCount, a.usage.resetCount);
});

for (const waiting of ['settings', 'automatic', 'both']) for (const retry of [false, true])
test(`a queued switch ${retry ? 'retry' : 'execution'} holds only its current PTY inputs during ${waiting}`, async t => {
  const { c, root } = temporaryController(t);
  const a = account(root, { provider: 'codex' }), target = account(root, { provider: 'codex' });
  c.store.state.accounts.push(a, target);
  signInFixture(a); signInFixture(target);
  c.store.state.settings.codexPath = resolve('tests/fixtures/fake-cli.mjs');
  c.providers.identity = async current => ({ connected: true, subscription: true, email: current.email, identity: current.identity, plan: 'plus' });
  c.providers.usage = async () => a.usage;
  useMockCodexReads(c);
  const start = (name: string) => c.invoke({ type: 'session.start', id: a.id, cwd: root, name }) as Promise<ManagedSession>;
  const work = await start('selected'), peer = await start('other');
  const deadline = Date.now() + 10000;
  while (!work.transcript || !peer.transcript) { assert.ok(Date.now() < deadline); await delay(25); await c.sessions.poll(); }
  const preview = await c.invoke({ type: 'session.switch.preview', targetId: target.id, sessionIds: [work.id] }) as import('../shared/types').SwitchPreview;
  assert.equal(preview.sessions[0].eligible, true);
  const send = (session: ManagedSession) => c.invoke({ type: 'session.input', id: session.id, generation: c.sessions.liveGenerations()[session.id], data: 'x' });
  const selected = t.mock.method(c.sessions.terminals.get(work.id)!, 'write');
  const unaffected = t.mock.method(c.sessions.terminals.get(peer.id)!, 'write');
  const initial = { type: 'session.switch.execute' as const, previewId: preview.id, revision: preview.revision };
  let cmd: typeof initial | { type: 'session.switch.retry'; operationId: string; revision: number; sessionIds: string[] } = initial;
  if (retry) {
    const stopping = t.mock.method(c.sessions, 'stop', async () => { throw new Error('owned stop failure'); });
    const failed = await c.invoke(initial) as import('../shared/types').SwitchOperation;
    stopping.mock.restore();
    assert.equal(failed.entries[0].phase, 'failed');
    assert.deepEqual([c.store.state.activities[0].title, c.store.state.activities[0].detail], ['계정 전환을 완료하지 못했습니다.', 'selected: owned stop failure']);
    cmd = { type: 'session.switch.retry', operationId: failed.id, revision: failed.revision, sessionIds: [work.id] };
  }
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  let finishCleanup!: () => void;
  const cleanup = new Promise<void>(resolve => { finishCleanup = resolve; });
  const storage = (c as any).codexStorage;
  if (waiting !== 'automatic') (c as any).cliSettingsRead = wait;
  if (waiting !== 'settings') {
    storage.writing = true;
    storage.progress.automatic = true;
    storage.automatic = cleanup.finally(() => { storage.writing = false; });
  }
  c.providers.usage = async () => normalizeCodexUsage({ ordinaryUsageAllowed: false, rateLimits: {} });
  const pending = c.invoke(cmd);
  const rejected = assert.rejects(pending, /Codex가 일반 사용/);
  const inputRefused = /계정 전환 중.*입력이 전달되지 않았.*현재 계정.*터미널 기록.*누락된 부분만/;
  try {
    await send(peer);
    assert.equal(unaffected.mock.callCount(), 1);
    await assert.rejects(send(work), inputRefused);
    assert.equal(selected.mock.callCount(), 0);
    if (waiting === 'both') {
      finishCleanup();
      await storage.automatic;
      await delay(0);
    }
    await assert.rejects(c.invoke(cmd), /계정 전환 중/);
    await assert.rejects(send(work), inputRefused);
  } finally {
    finishCleanup();
    (c as any).cliSettingsRead = undefined;
    release();
    await rejected;
  }
  await send(work);
  assert.equal(selected.mock.callCount(), 1);
  assert.equal(work.accountId, a.id);
});

test('only a selected account that is the one of the original CLI is noted for terminals without the app', async t => {
  const { c, root } = temporaryController(t), noted = () => existsSync(join(c.dataDirectory, 'terminal-original-account-codex'));
  const own = account(root, { provider: 'codex', name: 'Own' }), standard = account(root, { provider: 'codex', name: 'Default', slug: 'default', directory: join(root, '.codex'), owned: false });
  c.store.commit({ accounts: [own, standard] });
  for (const selected of [own, standard, own]) {
    await c.invoke({ type: 'terminal.select', id: selected.id });
    assert.equal(noted(), selected === standard);
  }
  // The note is gone before another account is saved, and a terminal setup that fails does not leave an old one.
  await c.invoke({ type: 'terminal.select', id: standard.id });
  const commit = c.store.commit.bind(c.store); let kept: boolean | undefined;
  c.store.commit = ((...args: Parameters<typeof commit>) => { if ('active' in args[0]) kept = noted(); return commit(...args); }) as typeof commit;
  await c.invoke({ type: 'terminal.select', id: own.id }); assert.equal(kept, false);
  writeFileSync(join(c.dataDirectory, 'terminal-original-account-codex'), '');
  t.mock.method(c.terminalIntegration, 'sync', async () => { throw new Error('The shell file is locked'); });
  await c.invoke({ type: 'cli.refresh' }); assert.equal(noted(), false);
});

test('manual reset update/remove, session rename, and per-provider terminal.native validate inputs and persist state', async t => {
  const { c, root } = temporaryController(t);
  const claude = account(root, { provider: 'claude', name: 'Claude A' });
  const codex = account(root, { provider: 'codex', name: 'Codex A' });
  const work: ManagedSession = { id: randomUUID(), kind: 'work', provider: 'claude', accountId: claude.id, name: 'Initial work', cwd: root, nativeId: null, transcript: null, state: 'stopped', startedAt: Date.now() };
  const login: ManagedSession = { id: randomUUID(), kind: 'login', provider: 'claude', accountId: claude.id, name: 'Login', cwd: root, nativeId: null, transcript: null, state: 'stopped', startedAt: Date.now(), loginState: 'complete' };
  c.store.commit({ accounts: [claude, codex], sessions: [work, login], active: { claude: claude.id, codex: codex.id } });

  // reset.add -> reset.update -> reset.remove
  const added = await c.invoke({ type: 'reset.add', id: claude.id, title: 'Bonus credit', expiresAt: 1_800_000_000_000 }) as Snapshot;
  const creditId = added.accounts[0].manualCredits[0].id;
  const updateCmd = { type: 'reset.update', id: claude.id, creditId, title: 'Renamed credit', expiresAt: null } as const;
  const updated = unwrapCommandResult(updateCmd, { ok: true, value: await c.invoke(updateCmd) });
  assert.equal(updated.accounts[0].manualCredits[0].title, 'Renamed credit');
  assert.equal(updated.accounts[0].manualCredits[0].expiresAt, null);
  assert.equal(commandSchema.safeParse({ type: 'reset.update', id: claude.id, creditId, title: '   ', expiresAt: null }).success, false);
  await assert.rejects(c.invoke({ type: 'reset.update', id: claude.id, creditId: 'missing', title: 'X', expiresAt: null }), /리셋권 메모를 찾을 수 없습니다/);
  const markCmd = { type: 'reset.mark', id: claude.id, creditId } as const;
  for (const [command, status] of [[markCmd, 'used'], [{ ...markCmd, undo: true }, 'available']] as const) {
    const marked = unwrapCommandResult(command, { ok: true, value: await c.invoke(command) });
    assert.deepEqual(marked.accounts[0].manualCredits, [{ ...updated.accounts[0].manualCredits[0], status }]);
  }
  const removeCmd = { type: 'reset.remove', id: claude.id, creditId } as const;
  const removed = unwrapCommandResult(removeCmd, { ok: true, value: await c.invoke(removeCmd) });
  assert.equal(removed.accounts[0].manualCredits.length, 0);
  await assert.rejects(c.invoke({ type: 'reset.remove', id: claude.id, creditId }), /리셋권 메모를 찾을 수 없습니다/);

  // session.rename
  const renameCmd = { type: 'session.rename', id: work.id, name: '  Focused session  ' } as const;
  const renamed = unwrapCommandResult(renameCmd, { ok: true, value: await c.invoke(renameCmd) });
  assert.equal(renamed.sessions.find(s => s.id === work.id)?.name, 'Focused session');
  assert.equal(readStoredState(c.dataDirectory).sessions.find(s => s.id === work.id)?.name, 'Focused session');
  await assert.rejects(c.invoke({ type: 'session.rename', id: login.id, name: 'Not work' }), /작업만 이름을/);
  assert.equal(commandSchema.safeParse({ type: 'session.rename', id: work.id, name: '   ' }).success, false);

  // terminal.native with optional provider
  const calls: Array<readonly Provider[] | undefined> = [];
  t.mock.method(c.terminalIntegration, 'nativeRouting', async (providers?: Provider[]) => { calls.push(providers); });
  unwrapCommandResult({ type: 'terminal.native', provider: 'claude' }, { ok: true, value: await c.invoke({ type: 'terminal.native', provider: 'claude' }) });
  unwrapCommandResult({ type: 'terminal.native', provider: 'codex' }, { ok: true, value: await c.invoke({ type: 'terminal.native', provider: 'codex' }) });
  unwrapCommandResult({ type: 'terminal.native' }, { ok: true, value: await c.invoke({ type: 'terminal.native' }) });
  assert.deepEqual(calls, [['claude'], ['codex'], undefined]);
  assert.equal(commandSchema.safeParse({ type: 'terminal.native', provider: 'invalid' }).success, false);
});

test('controller shutdown clears readbackTimer and rejects pending readbacks cleanly', async t => {
  const root = temporary(t);
  const c = new Controller(root, join(root, '.swapdesk'), host, () => {});
  const a = account(root);
  c.store.commit({ accounts: [a] });
  (c as any).queuedRefreshes.add(a.id);
  (c as any).queuedRefreshes.add(randomUUID());
  (c as any).queuedRefreshes.add(randomUUID());
  (c as any).refreshActive.total = 2;
  const pending = (c as any).queueReadback(a, () => a) as Promise<boolean>;
  const rejected = assert.rejects(pending, /종료/);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.ok((c as any).readbackTimer);
  await c.shutdown();
  assert.equal((c as any).readbackTimer, undefined);
  await rejected;
});

test('steady-state work session start skips redundant middle assertExecutionIdentity check', async t => {
  const { c, root } = temporaryController(t);
  const a = account(root, { provider: 'claude', email: 'steady@example.test', identity: 'steady@example.test' });
  c.store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
  c.store.commit({ accounts: [a] });
  signInFixture(a);
  const warmup = await c.invoke({ type: 'session.start', id: a.id, cwd: root, name: 'Warmup' }) as ManagedSession;
  await c.invoke({ type: 'session.stop', id: warmup.id });
  const checks = t.mock.method(c.providers, 'assertExecutionIdentity');
  const session = await c.invoke({ type: 'session.start', id: a.id, cwd: root, name: 'Steady' }) as ManagedSession;
  assert.equal(checks.mock.callCount(), 1);
  await c.invoke({ type: 'session.stop', id: session.id });
});

test('DirectoryWatch.stop() recovers cleanly when worker.terminate() rejects', async t => {
  const root = temporary(t);
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const realTerminate = Worker.prototype.terminate;
  let rejectOnce = true;
  const mock = t.mock.method(Worker.prototype, 'terminate', function(this: Worker) {
    if (rejectOnce) {
      rejectOnce = false;
      void realTerminate.call(this).catch(() => {});
      return Promise.reject(new Error('simulated terminate failure'));
    }
    return realTerminate.call(this);
  });
  try {
    let inspections = 0;
    const first = new ReadonlyStatus(root, () => [], [], () => ++inspections, () => 0, () => {}, () => [], 'events');
    await first.refresh(true);
    await first.close();
    // Flush microtasks so any unhandled rejection would surface immediately.
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.deepEqual(unhandled, []);

    // A subsequent ReadonlyStatus on the same directory must not be permanently wedged by this.stopping.
    const second = new ReadonlyStatus(root, () => [], [], () => ++inspections, () => 0, () => {}, () => [], 'events');
    try {
      const value = await second.refresh(true);
      assert.ok(value >= 2);
    } finally {
      await second.close();
    }
  } finally {
    mock.mock.restore();
  }
});

test('safeError redacts JSON token fields alongside raw bearer and API key tokens', () => {
  const raw = JSON.stringify({
    access_token: 'tok_access_secret_12345',
    refresh_token: 'tok_refresh_secret_67890',
    id_token: 'jwt_id_secret_abcdef',
    api_key: 'custom_api_key_xyz',
    authorization: 'Basic dXNlcjpwYXNz',
    safeField: 'keep-me',
  });
  const redacted = safeError(new Error(`upstream failed: ${raw}`));
  assert.doesNotMatch(redacted, /tok_access_secret|tok_refresh_secret|jwt_id_secret|custom_api_key_xyz|dXNlcjpwYXNz/);
  assert.match(redacted, /"access_token":"\[숨김\]"/);
  assert.match(redacted, /"refresh_token":"\[숨김\]"/);
  assert.match(redacted, /"id_token":"\[숨김\]"/);
  assert.match(redacted, /"api_key":"\[숨김\]"/);
  assert.match(redacted, /"authorization":"\[숨김\]"/);
  assert.match(redacted, /"safeField":"keep-me"/);

  const escaped = safeError(`nested: {\\"access_token\\": \\"nested_secret_999\\", \\"Authorization\\": \\"Token abc\\"} Bearer raw_bearer_tok`);
  assert.doesNotMatch(escaped, /nested_secret_999|Token abc|raw_bearer_tok/);
  assert.match(escaped, /Bearer \[숨김\]/);
});

test('account.usagePage detects Chromium-based macOS browsers and launches with isolated --user-data-dir', async t => {
  let c: Controller | undefined;
  const home = temporary(t, async () => { await c?.shutdown(); });
  const apps = join(home, 'Applications');
  assert.equal(findChromiumBrowser(home, [apps]), null);

  const vivaldi = join(apps, 'Vivaldi.app/Contents/MacOS/Vivaldi');
  mkdirSync(dirname(vivaldi), { recursive: true });
  writeFileSync(vivaldi, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  assert.deepEqual(findChromiumBrowser(home, [apps]), { name: 'Vivaldi', path: vivaldi });

  const brave = join(apps, 'Brave Browser.app/Contents/MacOS/Brave Browser');
  mkdirSync(dirname(brave), { recursive: true });
  const argsLog = join(home, 'brave-args.txt');
  writeFileSync(brave, `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(`${argsLog}.partial`)}\nmv ${JSON.stringify(`${argsLog}.partial`)} ${JSON.stringify(argsLog)}\n`, { mode: 0o700 });
  assert.deepEqual(findChromiumBrowser(home, [apps]), { name: 'Brave Browser', path: brave });

  const data = join(home, '.swapdesk');
  c = new Controller(home, data, host, () => {});
  const profile = account(home, { provider: 'claude' });
  c.store.commit({ accounts: [profile] });
  const webProfile = join(data, 'browser-profiles', profile.id);
  assert.equal(await c.invoke({ type: 'account.webProfile', id: profile.id }), null);
  assert.ok(!existsSync(webProfile));
  await c.invoke({ type: 'account.usagePage', id: profile.id });
  assert.equal(await c.invoke({ type: 'account.webProfile', id: profile.id }), webProfile);
  await waitForProbe(argsLog);
  const recorded = readFileSync(argsLog, 'utf8').trim().split('\n');
  assert.ok(recorded.includes(`--user-data-dir=${webProfile}`));
  assert.ok(recorded.includes('https://claude.ai/settings/usage'));
});

test('controller validates session start/restart dimensions, archiveMany schema, and unsubscribes updates on shutdown', async t => {
  const sid = randomUUID(), aid = randomUUID();
  assert.equal(commandSchema.safeParse({ type: 'session.start', id: aid, cwd: '/tmp', name: 'Work', cols: 120, rows: 36 }).success, true);
  assert.equal(commandSchema.safeParse({ type: 'session.start', id: aid, cwd: '/tmp', name: 'Work', cols: 19, rows: 36 }).success, false);
  assert.equal(commandSchema.safeParse({ type: 'session.start', id: aid, cwd: '/tmp', name: 'Work', cols: 501, rows: 36 }).success, false);
  assert.equal(commandSchema.safeParse({ type: 'session.start', id: aid, cwd: '/tmp', name: 'Work', cols: 120, rows: 4 }).success, false);
  assert.equal(commandSchema.safeParse({ type: 'session.start', id: aid, cwd: '/tmp', name: 'Work', cols: 120, rows: 201 }).success, false);
  assert.equal(commandSchema.safeParse({ type: 'session.start', id: aid, cwd: '/tmp', name: 'Work', cols: 120 }).success, false);
  assert.equal(commandSchema.safeParse({ type: 'session.restart', id: sid, cols: 100, rows: 30 }).success, true);
  assert.equal(commandSchema.safeParse({ type: 'session.restart', id: sid, cols: 100 }).success, false);
  assert.equal(commandSchema.safeParse({ type: 'session.archiveMany', ids: [sid] }).success, true);
  assert.equal(commandSchema.safeParse({ type: 'session.archiveMany', ids: [] }).success, false);
  assert.equal(commandSchema.safeParse({ type: 'session.archiveMany', ids: [sid, sid] }).success, false);

  let unsubscribed = 0;
  const fakeUpdates: NonNullable<Host['updates']> = {
    snapshot: () => initialAppUpdate('0.3.27'),
    subscribe: () => () => { unsubscribed++; },
    preferences: () => {},
    start: () => {},
    check: async () => {},
    download: async () => {},
    cancel: async () => {},
    prepareInstall: () => {},
    install: () => {},
    close: () => {},
  };
  const { c, root } = temporaryController(t, { ...host, updates: fakeUpdates });
  const a = account(root, { provider: 'claude' });
  const s1: ManagedSession = { id: randomUUID(), kind: 'work', provider: 'claude', accountId: a.id, name: 'S1', cwd: root, nativeId: null, transcript: null, state: 'stopped', startedAt: Date.now() };
  const s2: ManagedSession = { id: randomUUID(), kind: 'work', provider: 'claude', accountId: a.id, name: 'S2', cwd: root, nativeId: null, transcript: null, state: 'error', startedAt: Date.now() };
  c.store.commit({ accounts: [a], sessions: [s1, s2] });
  const archived = await c.invoke({ type: 'session.archiveMany', ids: [s1.id, s2.id] }) as Snapshot;
  assert.ok(archived.sessions.every(s => typeof s.archivedAt === 'number'));
  const restored = await c.invoke({ type: 'session.restoreMany', ids: [s1.id, s2.id] }) as Snapshot;
  assert.ok(restored.sessions.every(s => s.archivedAt === undefined));
  assert.equal(unsubscribed, 0);
  await c.shutdown();
  assert.equal(unsubscribed, 1);
});
