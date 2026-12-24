import { test } from 'node:test';
import fs from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { assertPublicationHistory, directoryIdentity, prepareFilePublication, publicationBinary, readFileSnapshot, setFileReferenceGuard, setPublicationTransport } from '../electron/file-publication';
import { ProfileRoots, rebindRevision } from '../electron/profile-roots';
import { directoryVolumeIdentity } from '../electron/volume-identity';
import { inspectLegacyProfileVolumeRecovery, terminalFilesBinary } from '../electron/integration-files';
import { TerminalIntegration } from '../electron/terminal-integration';
import { Store } from '../electron/store';
import { simulateLegacyProfileDeviceChange, simulateTerminalDeviceChange } from './fixtures/terminal-volume-fixture';
import { account, temporary } from './helpers';
import { cliMetadataFixture } from './fixtures/identity-cli';
import { claudeKeychainService } from '../electron/runtime';
import type { TestContext } from 'node:test';
import { reconcileConversationRecords, writeConversationRecord, assertConversationJobs } from '../electron/conversation-job-records';

const entry = resolve('dist-electron/launcher.cjs');
function fixture(t: TestContext) {
  const home = temporary(t), data = join(home, '.swapdesk'); mkdirSync(data);
  const a = account(home, { provider: 'codex', slug: 'reboot', identity: 'original-provider-account', email: 'original@example.test' });
  const roots = new ProfileRoots(home, data, entry), path = join(data, 'profile-roots.json');
  return { home, data, a, roots, path };
}
test('missing registered profile identifies the original location without rebinding', t => {
  const { roots, a, path } = fixture(t);
  const before = roots.access(a, [a]), registry = readFileSync(path);
  renameSync(a.directory, a.directory + '-moved');
  const missing = (error: NodeJS.ErrnoException) => error.code === 'ENOENT' && error.message.includes('원본 폴더') && error.message.endsWith(a.directory);
  assert.throws(() => roots.access(a, [a]), missing);
  assert.throws(() => roots.currentAccess(a, [a]), missing);
  assert.throws(() => roots.inspectRebind(a, [a]), missing);
  assert.deepEqual(readFileSync(path), registry);
  renameSync(a.directory + '-moved', a.directory);
  assert.deepEqual(roots.access(a, [a]), before);
});

test('an account folder whose damaged registration record was moved away is registered again before it can be reconnected', t => {
  const { roots, a, path } = fixture(t); roots.access(a, [a]);
  renameSync(path, path + '-kept');
  assert.throws(() => roots.inspectRebind(a, [a]), /계정을 새로고침하면/);
  roots.access(a, [a]); assert.equal(roots.inspectRebind(a, [a]).root.requested, a.directory);
});

function readRegistry(path: string) { return JSON.parse(readFileSync(path, 'utf8')); }
function writeRegistry(path: string, value: unknown) { writeFileSync(path, JSON.stringify(value) + '\n'); }
function legacyPublicationFixture(t: TestContext) {
  const f = fixture(t), other = account(f.home, { provider: 'codex', slug: 'other' });
  const oldDevice = String(BigInt(directoryIdentity(f.data).dev) + 1n);
  const legacy = (a: typeof f.a) => ({ provider: a.provider, slug: a.slug, ...directoryIdentity(a.directory), dev: oldDevice });
  const first = { version: 1, roots: { [f.a.id]: legacy(f.a) } };
  prepareFilePublication(f.data, f.path, Buffer.from(JSON.stringify(first) + '\n'), null, [], entry, 'config').publish();
  const second = { version: 1, roots: { ...first.roots, [other.id]: legacy(other) } };
  prepareFilePublication(f.data, f.path, Buffer.from(JSON.stringify(second) + '\n'), readFileSnapshot(f.data, f.path), [], entry, 'config').publish();
  const records = join(f.data, '.swapdesk-publications');
  const receipts = readdirSync(records).map(name => join(records, name));
  for (const path of receipts) {
    const receipt = readRegistry(path); receipt.version = 1;
    for (const key of ['previous', 'incoming']) if (receipt[key]) receipt[key] = { dev: oldDevice, ino: receipt[key].ino, digest: receipt[key].digest };
    writeRegistry(path, receipt);
  }
  return { ...f, other, receipts };
}
async function terminalVolumeFixture(t: TestContext, recover = true, binOnly = false) {
  let terminal: TerminalIntegration | undefined;
  t.after(() => terminal?.shutdown());
  const f = fixture(t), a = { ...f.a, identity: null, email: null, auth: 'signed-out' as const }, other = account(f.home, { provider: 'claude', slug: 'other', auth: 'signed-out' });
  const store = new Store(f.data), accounts = [a, other]; f.roots.verify(a, accounts); f.roots.verify(other, accounts);
  writeFileSync(join(f.home, '.zshrc'), '# retained original\n', { mode: 0o640 });
  terminal = new TerminalIntegration(f.home, f.data, process.execPath, entry);
  await terminal.install('zsh', {});
  if (binOnly) {
    const transactions = join(f.data, 'terminal-recovery/transactions'), initial = readdirSync(transactions).find(name => name.endsWith('.intent.json'))!;
    await terminal.sync({ claude: '/owned/previous-provider' }); await terminal.sync({ claude: '/owned/current-provider' });
    // Emulate an installation predating journals: its first journal is absent,
    // while subsequent real launcher-only updates retain their full provenance.
    rmSync(join(transactions, initial)); rmSync(join(transactions, initial.slice(0, -'.intent.json'.length)), { recursive: true });
  }
  simulateLegacyProfileDeviceChange(f.data); simulateTerminalDeviceChange(f.data, true, 100, true);
  const sourceDev = String(BigInt(directoryIdentity(f.home).dev) + 100n);
  if (recover) { const inspection = await terminal.recoveryInspect(); await terminal.recoveryResolve(inspection.transactions[0].id, inspection.revision, 'keep-current'); }
  return { ...f, a, other, accounts, terminal, store, sourceDev };
}
for (const recovered of [false, true]) test(`legacy conversation preparation ${recovered ? 'inherits confirmed terminal volume recovery' : 'preserves its journal without confirmed volume recovery'}`, async t => {
  const f = await terminalVolumeFixture(t, recovered), nativeId = randomUUID();
  const path = writeConversationRecord({ version: 1, id: randomUUID(), provider: 'codex', nativeId, root: directoryIdentity(f.a.directory), phase: 'prepared', transactions: [] });
  const legacy = JSON.parse(readFileSync(path, 'utf8')); legacy.version = 1; legacy.root.dev = f.sourceDev; delete legacy.root.volume;
  writeFileSync(path, JSON.stringify(legacy)); const before = readFileSync(path);
  const reconcile = () => reconcileConversationRecords(f.a.directory, nativeId, entry, { home: f.home, directory: f.data });
  if (recovered) { reconcile(); assert.equal(existsSync(path), false); assertConversationJobs(f.a.directory, nativeId); }
  else { assert.throws(reconcile); assert.deepEqual(readFileSync(path), before); }
});
function stateBytes(directory: string) {
  return new Map(readdirSync(directory, { recursive: true }).map(name => join(directory, String(name))).filter(path => statSync(path).isFile()).map(path => [path, readFileSync(path)] as const));
}
for (const change of ['none', 'retained-bytes', 'retained-inode', 'missing-proof'] as const) test(`legacy transcript publication after reboot ${change === 'none' ? 'uses confirmed volume recovery without changing either transcript' : `preserves ${change} and refuses unconfirmed adoption`}`, async t => {
  const f = await terminalVolumeFixture(t, change !== 'missing-proof');
  const path = join(f.a.directory, 'session.jsonl');
  writeFileSync(path, 'original history\n');
  const receiptPath = prepareFilePublication(f.a.directory, path, Buffer.from('original history\ncontinued history\n'), readFileSnapshot(f.a.directory, path), [], entry).publish()!;
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  receipt.version = 1;
  for (const key of ['previous', 'incoming']) if (receipt[key]) receipt[key] = { dev: f.sourceDev, ino: receipt[key].ino, digest: receipt[key].digest };
  writeFileSync(receiptPath, JSON.stringify(receipt) + '\n');
  const retained = join(f.a.directory, receipt.retained);
  appendFileSync(path, 'subsequent native CLI history\n');
  if (change === 'retained-bytes') appendFileSync(retained, 'another branch\n');
  if (change === 'retained-inode') { const bytes = readFileSync(retained); renameSync(retained, retained + '-original'); writeFileSync(retained, bytes); }
  const before = [path, retained, receiptPath].map(file => readFileSync(file));
  const pin = receiptPath.replace('.json', '.rebind.json');
  if (change === 'none') {
    f.roots.verify(f.a, f.accounts);
    assertPublicationHistory(f.a.directory, path, entry);
    assert.equal(statSync(pin).mode & 0o777, 0o600);
    appendFileSync(retained, 'late conflicting write\n');
    assert.throws(() => assertPublicationHistory(f.a.directory, path, entry), /변경|보존/);
    assert.deepEqual(readFileSync(path), before[0]);
    assert.deepEqual(readFileSync(receiptPath), before[2]);
  } else {
    assert.throws(() => f.roots.verify(f.a, f.accounts), /변경|보존/);
    assert.equal(existsSync(pin), false);
    [path, retained, receiptPath].forEach((file, index) => assert.deepEqual(readFileSync(file), before[index]));
  }
});

test('new profile bindings save the volume UUID and inode while runtime guards retain the current device', t => {
  const { home, data, a, roots, path } = fixture(t), runtime = roots.verify(a, [a]);
  assert.deepEqual(runtime, directoryIdentity(a.directory));
  const saved = readRegistry(path).roots[a.id];
  assert.deepEqual(saved, { provider: a.provider, slug: a.slug, requested: runtime.requested, path: runtime.path, volume: directoryVolumeIdentity(runtime), ino: runtime.ino });
  assert.equal('dev' in saved, false); assert.equal(statSync(path).mode & 0o777, 0o600);
  const bytes = readFileSync(path);
  assert.deepEqual(new ProfileRoots(home, data, entry).verify(a, [a]), runtime);
  assert.deepEqual(readFileSync(path), bytes);
});

test('legacy profile device drift requires provider identity readback and explicit reconnect persists a reboot-safe binding', t => {
  const { home, data, a, roots, path } = fixture(t), runtime = directoryIdentity(a.directory);
  const oldDevice = String(BigInt(runtime.dev) + 1n);
  writeRegistry(path, { version: 1, roots: { [a.id]: { provider: a.provider, slug: a.slug, ...runtime, dev: oldDevice } } });
  const legacy = readFileSync(path), auth = join(a.directory, 'auth.json'); writeFileSync(auth, 'provider-owned-sentinel');
  assert.throws(() => roots.verify(a, [a]), /폴더가 변경/);
  assert.deepEqual(readFileSync(path), legacy);
  const preview = roots.inspectRebind(a, [a]);
  for (const identity of [
    { connected: false, identity: a.identity, email: a.email },
    { connected: true, identity: 'different-provider-account', email: a.email }
  ]) {
    assert.throws(() => roots.rebind([{ account: a, revision: preview.revision, identity }], [a]), /일치하지/);
    assert.deepEqual(readFileSync(path), legacy);
  }
  roots.rebind([{ account: a, revision: preview.revision, identity: { connected: true, identity: a.identity, email: a.email } }], [a]);
  const saved = readRegistry(path).roots[a.id];
  assert.equal(saved.volume, directoryVolumeIdentity(runtime)); assert.equal(saved.ino, runtime.ino); assert.equal('dev' in saved, false);
  assert.deepEqual(new ProfileRoots(home, data, entry).verify(a, [a]), runtime);
  assert.equal(readFileSync(auth, 'utf8'), 'provider-owned-sentinel');
});

test('explicit terminal home-volume recovery migrates disconnected legacy profiles without provider identity readback', async t => {
  const { home, data, a, other, roots, path, accounts, sourceDev } = await terminalVolumeFixture(t);
  const proof = inspectLegacyProfileVolumeRecovery(home, data, sourceDev); assert.ok(proof);
  const auth = join(a.directory, 'auth.json'); writeFileSync(auth, 'provider-owned-sentinel');
  assert.throws(() => roots.inspectRebind(a, accounts), /로그인 식별자/);
  for (const current of [a, other]) {
    assert.deepEqual(roots.verify(current, accounts), directoryIdentity(current.directory));
    const saved = readRegistry(path).roots[current.id]; assert.equal(saved.volume, proof.volume); assert.equal('dev' in saved, false);
  }
  assertPublicationHistory(data, path);
  const saved = readFileSync(path); assert.deepEqual(new ProfileRoots(home, data, entry).verify(a, accounts), directoryIdentity(a.directory)); assert.deepEqual(readFileSync(path), saved);
  assert.equal(a.identity, null); assert.equal(a.auth, 'signed-out'); assert.equal(readFileSync(auth, 'utf8'), 'provider-owned-sentinel');
});

test('legacy profile recovery authenticates registry publications from multiple previous boots', async t => {
  const { home, data, a, roots, path, accounts, sourceDev } = await terminalVolumeFixture(t);
  const records = join(data, '.swapdesk-publications');
  const receipts = readdirSync(records).map(name => join(records, name));
  const origin = receipts.find(path => readRegistry(path).previous === null)!;
  const oldest = readRegistry(origin); oldest.incoming.dev = String(BigInt(sourceDev) + 1n); writeRegistry(origin, oldest);
  const retained = receipts.map(path => readRegistry(path)).filter(receipt => receipt.previous).map(receipt => join(data, receipt.retained));
  const before = [...receipts, ...retained].map(path => readFileSync(path));
  assert.deepEqual(roots.verify(a, accounts), directoryIdentity(a.directory));
  const saved = readRegistry(path).roots[a.id];
  assert.equal(saved.volume, inspectLegacyProfileVolumeRecovery(home, data, sourceDev)!.volume);
  assert.equal('dev' in saved, false); assertPublicationHistory(data, path);
  [...receipts, ...retained].forEach((path, index) => assert.deepEqual(readFileSync(path), before[index]));
  assert.deepEqual(new ProfileRoots(home, data, entry).verify(a, accounts), directoryIdentity(a.directory));
});

test('launcher-only terminal recovery proves the configured app bin when legacy journals have no home inode anchor', async t => {
  const { home, data, a, roots, path, accounts, sourceDev } = await terminalVolumeFixture(t, true, true);
  const proof = inspectLegacyProfileVolumeRecovery(home, data, sourceDev); assert.ok(proof); assert.equal(proof.anchor.kind, 'app-bin');
  assert.deepEqual(roots.verify(a, accounts), directoryIdentity(a.directory));
  assert.equal(readRegistry(path).roots[a.id].volume, proof.volume); assertPublicationHistory(data, path);
});

test('launcher-only volume recovery refuses a replaced app bin and preserves the registry history', async t => {
  const { home, data, a, roots, accounts } = await terminalVolumeFixture(t, true, true);
  const bin = join(data, 'bin'); renameSync(bin, bin + '-preserved'); mkdirSync(bin, { mode: 0o700 });
  const bytes = stateBytes(home); assert.throws(() => roots.verify(a, accounts)); assert.deepEqual(stateBytes(home), bytes);
});

test('launcher-only volume receipts cannot prove profiles under a different configured home', async t => {
  const { home, data, a, roots, accounts, terminal } = await terminalVolumeFixture(t, true, true), recovery = join(data, 'terminal-recovery'), transactions = join(recovery, 'transactions'), foreign = join(home, 'foreign-home'); mkdirSync(foreign);
  const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex'), digests = new Map<string, string>();
  const rewrite = (value: any): any => {
    if (Array.isArray(value)) return value.map(rewrite);
    if (!value || typeof value !== 'object') return value;
    if (typeof value.bytes === 'string' && typeof value.digest === 'string') {
      const config = JSON.parse(Buffer.from(value.bytes, 'base64').toString('utf8')); config.home = foreign;
      const bytes = Buffer.from(JSON.stringify(config)), digest = hash(bytes); digests.set(value.digest, digest); return { bytes: bytes.toString('base64'), digest };
    }
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, rewrite(entry)]));
  };
  const config = readRegistry(terminal.configFile), original = readFileSync(terminal.configFile); config.home = foreign; const current = Buffer.from(JSON.stringify(config)); digests.set(hash(original), hash(current)); writeFileSync(terminal.configFile, current);
  for (const name of readdirSync(transactions).filter(name => name.endsWith('.intent.json'))) {
    const id = name.slice(0, -'.intent.json'.length), intentPath = join(transactions, name), preparedPath = join(transactions, id, 'prepared.json'), journalPath = join(transactions, id, 'journal.json'), intent = Buffer.from(JSON.stringify(rewrite(readRegistry(intentPath)))), prepared = Buffer.from(JSON.stringify(rewrite(readRegistry(preparedPath)))), journal = readRegistry(journalPath);
    writeFileSync(intentPath, intent); writeFileSync(preparedPath, prepared); journal.preparedDigest = hash(prepared); writeRegistry(journalPath, journal);
    const binding = join(recovery, `${id}.volumes.json`);
    if (statSync(binding, { throwIfNoEntry: false })) { const value = readRegistry(binding); value.intentDigest = hash(intent); value.preparedDigest = hash(prepared); value.configDigest = digests.get(value.configDigest) ?? value.configDigest; writeRegistry(binding, value); }
  }
  const bytes = stateBytes(home); assert.throws(() => roots.verify(a, accounts)); assert.deepEqual(stateBytes(home), bytes);
});

test('installed Claude launcher refuses disconnected work after legacy filesystem recovery and preserves signed-out state', async t => {
  const { home, data, other, path, accounts, terminal, store } = await terminalVolumeFixture(t, true, true);
  const calls = join(home, 'owned-cli-calls.jsonl'), cli = join(home, 'claude-fixture');
  writeFileSync(cli, `#!${process.execPath}\n${cliMetadataFixture()}\nconst fs=require('fs');const args=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(args)+'\\n');if(args[0]==='auth'&&args[1]==='status'){console.log(JSON.stringify({loggedIn:false,authMethod:'none'}));process.exit(1);}console.log('WORK_STARTED');`, { mode: 0o700 });
  store.state.accounts = accounts; store.state.active.claude = other.id; store.state.settings.claudePath = cli; store.state.settings.language = 'ko'; store.save();
  const result = spawnSync(join(terminal.bin, 'claude'), ['--resume'], { cwd: home, encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 1, result.stderr); assert.match(result.stderr, /로그인이 필요/); assert.doesNotMatch(result.stdout, /WORK_STARTED/);
  const invocations: string[][] = readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(invocations.length > 0); assert.ok(invocations.every(args => JSON.stringify(args) === JSON.stringify(['auth', 'status', '--json'])));
  assert.equal('dev' in readRegistry(path).roots[other.id], false); assert.equal(new Store(data).state.accounts.find(current => current.id === other.id)!.auth, 'signed-out');
  assert.equal(existsSync(join(other.directory, '.credentials.json')), false);
  assert.equal(existsSync(join(other.directory, '.claude.json')), false);
  assert.equal(existsSync(join(other.directory, 'projects')), false);
  assert.equal(existsSync(join(data, 'workspaces/claude')), false);
});

test('legacy migration refuses a foreign profile volume even when its inode and path match', async t => {
  const { home, data, a, path, accounts } = await terminalVolumeFixture(t);
  const wrapper = join(home, 'owned-volume-readback');
  writeFileSync(wrapper, `#!${process.execPath}\nconst {spawnSync}=require('child_process');const args=process.argv.slice(2);const result=spawnSync(${JSON.stringify(terminalFilesBinary(entry))},args,{encoding:'utf8'});if(result.status===0&&args[0]==='identity'&&args[1]===${JSON.stringify(directoryIdentity(a.directory).path)}){const value=JSON.parse(result.stdout);value.volume=${JSON.stringify(randomUUID())};process.stdout.write(JSON.stringify(value));}else{process.stdout.write(result.stdout||'');process.stderr.write(result.stderr||'');}process.exit(result.status??1);`, { mode: 0o700 });
  const bytes = stateBytes(home), roots = new ProfileRoots(home, data, entry, wrapper);
  assert.throws(() => roots.verify(a, accounts), /계정 폴더가 변경/); assert.deepEqual(stateBytes(home), bytes); assert.equal('dev' in readRegistry(path).roots[a.id], true);
});

test('legacy migration revalidates a stale terminal proof before creating any registry history pins', async t => {
  const { data, a, path, roots, accounts } = await terminalVolumeFixture(t);
  const recovery = join(data, 'terminal-recovery'), receipt = join(recovery, readdirSync(recovery).find(name => name.endsWith('.volumes.json'))!), registry = readFileSync(path), history = stateBytes(join(data, '.swapdesk-publications'));
  let external: Buffer | undefined;
  setPublicationTransport((args, input) => {
    if (!external && args[0] === 'identity') { const value = readRegistry(receipt); value.configDigest = '0'.repeat(64); external = Buffer.from(JSON.stringify(value)); writeFileSync(receipt, external); }
    return spawnSync(publicationBinary(entry), args, { encoding: 'utf8', input: input as Buffer | undefined });
  });
  try { assert.throws(() => roots.verify(a, accounts), /변경|원본/); }
  finally { setPublicationTransport(); }
  assert.ok(external); assert.deepEqual(readFileSync(receipt), external); assert.deepEqual(readFileSync(path), registry); assert.deepEqual(stateBytes(join(data, '.swapdesk-publications')), history);
  assert.equal('dev' in readRegistry(path).roots[a.id], true); assert.equal(a.auth, 'signed-out');
});

for (const change of ['unrecovered', 'missing-anchor', 'retained-original', 'changed-root', 'symlink-root', 'config-chain', 'registry-history', 'foreign-source-device'] as const) test(`legacy filesystem recovery refuses ${change} and preserves all remaining state`, async t => {
  const { home, data, a, roots, path, accounts, terminal } = await terminalVolumeFixture(t, change !== 'unrecovered');
  const recovery = join(data, 'terminal-recovery'), receipt = readdirSync(recovery).find(name => name.endsWith('.volumes.json'));
  if (change === 'missing-anchor') renameSync(join(recovery, receipt!), join(home, 'preserved-volume-receipt'));
  if (change === 'retained-original') {
    const intent = readdirSync(join(recovery, 'transactions')).find(name => name.endsWith('.intent.json'))!, id = intent.slice(0, -'.intent.json'.length);
    const prepared = readRegistry(join(recovery, 'transactions', id, 'prepared.json')), retained = prepared.files.find((file: any) => file.previous);
    appendFileSync(join(retained.stage, retained.stageName), 'divergent retained history');
  }
  if (change === 'changed-root' || change === 'symlink-root') { renameSync(a.directory, a.directory + '-preserved'); if (change === 'changed-root') mkdirSync(a.directory); else symlinkSync(a.directory + '-preserved', a.directory); }
  if (change === 'config-chain') { const config = readRegistry(terminal.configFile); config.warning = 'unproven config rewrite'; writeRegistry(terminal.configFile, config); }
  if (change === 'registry-history') { const receiptPath = readdirSync(join(data, '.swapdesk-publications')).find(name => name.endsWith('.json') && readRegistry(join(data, '.swapdesk-publications', name)).previous)!; const value = readRegistry(join(data, '.swapdesk-publications', receiptPath)); appendFileSync(join(data, value.retained), 'divergent registry history'); }
  if (change === 'foreign-source-device') { const value = readRegistry(path); value.roots[a.id].dev = String(BigInt(value.roots[a.id].dev) + 1n); writeRegistry(path, value); }
  const bytes = stateBytes(home);
  assert.throws(() => roots.verify(a, accounts));
  const after = stateBytes(home); assert.deepEqual([...after.keys()], [...bytes.keys()]); for (const [path, value] of bytes) assert.deepEqual(after.get(path), value);
});

test('verified profile reconnect migrates rebooted legacy publication receipts before publishing and survives another registration', t => {
  const { home, data, a, other, roots, path, receipts } = legacyPublicationFixture(t), accounts = [a, other];
  const registry = readFileSync(path), history = receipts.map(receipt => readFileSync(receipt));
  assert.throws(() => roots.verify(a, accounts), /폴더가 변경/);
  assert.throws(() => assertPublicationHistory(data, path), /보존된 원본/);
  const preview = roots.inspectRebind(a, accounts);
  assert.throws(() => roots.rebind([{ account: a, revision: preview.revision, identity: { connected: true, identity: 'different-provider-account', email: a.email } }], accounts), /일치하지/);
  assert.deepEqual(readFileSync(path), registry);
  receipts.forEach((receipt, index) => assert.deepEqual(readFileSync(receipt), history[index]));
  roots.rebind([{ account: a, revision: preview.revision, identity: { connected: true, identity: a.identity, email: a.email } }], accounts);
  assertPublicationHistory(data, path);
  const restarted = new ProfileRoots(home, data, entry);
  assert.deepEqual(restarted.verify(a, accounts), directoryIdentity(a.directory));
  const next = account(home, { provider: 'codex', slug: 'next' });
  restarted.verify(next, [...accounts, next]); assertPublicationHistory(data, path);
  assert.equal('dev' in readRegistry(path).roots[a.id], false);
});

test('verified profile reconnect preserves legacy receipts and registry when a retained original diverges', t => {
  const { data, a, other, roots, path, receipts } = legacyPublicationFixture(t), accounts = [a, other];
  const retained = receipts.map(receipt => readRegistry(receipt)).find(receipt => receipt.previous)!.retained;
  appendFileSync(join(data, retained), 'divergent-history');
  const registry = readFileSync(path), history = receipts.map(receipt => readFileSync(receipt));
  const preview = roots.inspectRebind(a, accounts);
  assert.throws(() => roots.rebind([{ account: a, revision: preview.revision, identity: { connected: true, identity: a.identity, email: a.email } }], accounts), /보존|변경/);
  assert.deepEqual(readFileSync(path), registry);
  receipts.forEach((receipt, index) => assert.deepEqual(readFileSync(receipt), history[index]));
});

test('legacy bindings with an exact current device and inode remain valid without an implicit migration', t => {
  const { a, roots, path } = fixture(t), runtime = directoryIdentity(a.directory);
  writeRegistry(path, { version: 1, roots: { [a.id]: { provider: a.provider, slug: a.slug, ...runtime } } });
  const legacy = readFileSync(path);
  assert.deepEqual(roots.verify(a, [a]), runtime); assert.deepEqual(readFileSync(path), legacy);
});

test('stable profile verification rejects a different volume with the same inode and preserves the binding', t => {
  const { a, roots, path } = fixture(t); roots.verify(a, [a]);
  const value = readRegistry(path); value.roots[a.id].volume = randomUUID(); writeRegistry(path, value);
  const bytes = readFileSync(path);
  assert.throws(() => roots.verify(a, [a]), /폴더가 변경/);
  assert.deepEqual(readFileSync(path), bytes);
});

test('stable profile verification and pending reconnect reject a replaced directory inode', t => {
  const { home, data, a, roots, path } = fixture(t); roots.verify(a, [a]);
  const preview = roots.inspectRebind(a, [a]), bytes = readFileSync(path);
  renameSync(a.directory, a.directory + '-preserved'); mkdirSync(a.directory);
  assert.throws(() => new ProfileRoots(home, data, entry).verify(a, [a]), /폴더가 변경/);
  a.pendingRedemption = { idempotencyKey: randomUUID() };
  assert.throws(() => roots.verify(a, [a]), /계정 폴더 다시 연결/);
  const unknown = { ...a, identity: null, email: null };
  assert.throws(() => roots.verify(unknown, [unknown]), /새 계정/);
  assert.throws(() => roots.inspectRebind(unknown, [unknown]), /저장된 로그인 식별자/);
  assert.throws(() => roots.rebind([{ account: a, revision: preview.revision, identity: { connected: true, identity: a.identity, email: a.email } }], [a]), /변경/);
  assert.deepEqual(readFileSync(path), bytes);
});

test('profile binding schemas strictly accept the separate legacy and stable shapes', t => {
  const { a, roots, path } = fixture(t); roots.verify(a, [a]);
  const value = readRegistry(path), saved = value.roots[a.id], runtime = directoryIdentity(a.directory);
  for (const invalid of [
    { ...saved, dev: runtime.dev },
    { ...saved, volume: 'not-a-volume-uuid' },
    { ...saved, extra: true },
    { provider: a.provider, slug: a.slug, ...runtime, volume: saved.volume },
    { provider: a.provider, slug: a.slug, ...runtime, dev: '' }
  ]) {
    writeRegistry(path, { version: 1, roots: { [a.id]: invalid } });
    const bytes = readFileSync(path);
    // Only a field that no known shape has comes from a newer version.
    assert.throws(() => roots.verify(a, [a]), 'extra' in invalid ? /더 새로운 SwapDesk에서 저장/ : /등록 기록이 손상/);
    assert.deepEqual(readFileSync(path), bytes);
  }
  writeRegistry(path, value); assert.equal(roots.verify(a, [a]).ino, saved.ino);
});

test('profile roots retain the live registry guard and reject foreign paths and account aliases', t => {
  const { home, data, a, roots, path } = fixture(t); roots.verify(a, [a]);
  const bytes = readFileSync(path), foreign = join(home, 'foreign'); mkdirSync(foreign);
  assert.throws(() => roots.verify({ ...a, directory: foreign }, [a]), /등록한 계정/);
  const alias = join(home, '.codex-other'); symlinkSync(a.directory, alias);
  const other = { ...a, id: randomUUID(), slug: 'other', directory: alias };
  assert.throws(() => roots.verify(a, [a, other]), /같은 계정 폴더/);
  assert.throws(() => roots.inspectRebind(a, [a, other]), /같은 계정 폴더/);
  const defaults = join(home, '.codex'); symlinkSync(a.directory, defaults);
  assert.throws(() => roots.verify(a, [a]), /원래 CLI 폴더/);
  assert.deepEqual(readFileSync(path), bytes);
  renameSync(data, data + '-preserved'); mkdirSync(data);
  assert.throws(() => roots.hasBinding(a), /등록 기록이 있는 폴더가 변경/);
  assert.deepEqual(readFileSync(join(data + '-preserved', 'profile-roots.json')), bytes);
});

test('a Claude Keychain service name does not depend on how the folder name is composed', () => {
  const service = (name: string) => claudeKeychainService({ provider: 'claude', directory: `/tmp/.claude-${name}` });
  assert.equal(service('회사'.normalize('NFD')), service('회사'.normalize('NFC')));
  assert.match(service('work'), /^Claude Code-credentials-[0-9a-f]{8}$/);
});

test('colliding Claude Keychain services stop existing profile access even when the other directory is absent', async t => {
  const home = realpathSync(temporary(t)), data = join(home, '.swapdesk'); mkdirSync(data);
  const names = new Map<string, string>(); let pair: [string, string] | undefined;
  for (let index = 0; index < 1_000_000; index++) {
    const slug = `profile-${index}`, directory = join(home, `.claude-${slug}`);
    const service = createHash('sha256').update(directory.normalize('NFC')).digest('hex').slice(0, 8), previous = names.get(service);
    if (previous) { pair = [previous, slug]; break; }
    names.set(service, slug);
  }
  assert.ok(pair, 'The bounded temporary profile search must find a real CLI namespace collision.');
  const a = account(home, { provider: 'claude', slug: pair[0], identity: 'fixture-account-A' }), b = account(home, { provider: 'claude', slug: pair[1], identity: 'fixture-account-B' });
  const roots = new ProfileRoots(home, data, entry), profiles = [a, b];
  roots.verify(a, [a]); roots.verify(b, [b]);
  const preview = roots.inspectRebind(a, [a]), registry = readFileSync(join(data, 'profile-roots.json'));
  writeFileSync(join(a.directory, '.credentials.json'), 'fixture-owned-A', { mode: 0o600 });
  writeFileSync(join(b.directory, '.credentials.json'), 'fixture-owned-B', { mode: 0o600 });
  assert.equal(claudeKeychainService(a), claudeKeychainService(b));
  for (const check of [() => roots.access(a, profiles), () => roots.currentAccess(a, profiles), () => roots.verify(a, profiles), () => roots.inspectRebind(a, profiles), () => roots.rebind([{ account: a, revision: preview.revision, identity: { connected: true, identity: a.identity, email: null } }], profiles)]) assert.throws(check, /키체인/);
  assert.equal(readFileSync(join(a.directory, '.credentials.json'), 'utf8'), 'fixture-owned-A');
  assert.equal(readFileSync(join(b.directory, '.credentials.json'), 'utf8'), 'fixture-owned-B');
  rmSync(b.directory, { recursive: true }); assert.throws(() => roots.access(a, profiles), /키체인/);
  assert.deepEqual(readFileSync(join(data, 'profile-roots.json')), registry);
});

test('read-only profile access uses confirmed current identity and invalidates changed registration and folders', t => {
  const { a, roots, path } = fixture(t);
  assert.throws(() => roots.currentAccess(a, [a]), /다시 확인/);
  const root = roots.verify(a, [a]);
  assert.deepEqual(roots.currentAccess(a, [a]), root);
  const readMock = t.mock.method(fs, 'readSync', () => { throw new Error('read-only access must not read history bytes'); });
  const nativeMock = t.mock.method(childProcess, 'spawnSync', () => { throw new Error('read-only access must not invoke native helpers'); });
  syncBuiltinESMExports();
  try { for (let index = 0; index < 20; index++) assert.deepEqual(roots.currentAccess(a, [a]), root); }
  finally { readMock.mock.restore(); nativeMock.mock.restore(); syncBuiltinESMExports(); }
  const value = readRegistry(path), original = readFileSync(path);
  value.roots[a.id].volume = '00000000-0000-0000-0000-000000000000'; writeRegistry(path, value);
  assert.throws(() => roots.currentAccess(a, [a]), /등록 기록/);
  writeFileSync(path, original); assert.deepEqual(roots.currentAccess(a, [a]), root);
  renameSync(a.directory, `${a.directory}-retained`); mkdirSync(a.directory);
  assert.throws(() => roots.currentAccess(a, [a]), /다시 확인/);
  assert.throws(() => roots.verify(a, [a]), /계정 폴더가 변경/);
});

test('bulk registration refuses a folder replaced after the initial scan and preserves other registrations', t => {
  const { home, a, path, roots } = fixture(t);
  const other = account(home, { provider: a.provider, slug: 'other' });
  const batch = roots.accessBatch([a, other]);
  renameSync(a.directory, a.directory + '-original');
  mkdirSync(a.directory);
  assert.throws(() => batch(a), /폴더가 변경/);
  assert.equal(existsSync(path), false);
  batch(other);
  assert.deepEqual(Object.keys(readRegistry(path).roots), [other.id]);
});

test('bulk registration rechecks aliases before enrolling an unregistered profile', t => {
  const { home, a, path, roots } = fixture(t);
  const other = account(home, { provider: a.provider, slug: 'other' });
  const batch = roots.accessBatch([a, other]);
  renameSync(other.directory, other.directory + '-original');
  symlinkSync(a.directory, other.directory);
  assert.throws(() => batch(a), /같은 계정 폴더/);
  assert.equal(existsSync(path), false);
});

test('a profile pass beyond the history limit retains hits and still checks every receipt', t => {
  const { home, path, roots } = fixture(t);
  const accounts = Array.from({ length: 9 }, (_, i) => account(home, { provider: 'codex', slug: 'history-' + i }));
  writeRegistry(path, { version: 1, roots: Object.fromEntries(accounts.map(a =>
    [a.id, { provider: a.provider, slug: a.slug, ...directoryIdentity(a.directory) }])) });
  const receipts = accounts.map(a => {
    const config = join(a.directory, 'config.toml'), folder = join(a.directory, '.swapdesk-publications');
    writeFileSync(config, '\n'); mkdirSync(folder);
    const { dev, ino, digest } = readFileSnapshot(a.directory, config)!;
    const receipt = join(folder, randomUUID() + '.json');
    writeRegistry(receipt, { version: 1, phase: 'verified', destination: 'config.toml', retained: '', previous: null, incoming: { dev, ino, digest } });
    return receipt;
  });
  const later = Date.now() + 3000;
  t.mock.method(Date, 'now', () => later);
  const scan = () => accounts.forEach(roots.accessBatch(accounts));
  scan();
  let streams = 0;
  setFileReferenceGuard(streaming => { if (streaming) streams++; });
  try { scan(); } finally { setFileReferenceGuard(); }
  assert.equal(streams, 2, 'The last two histories share the eighth slot.');
  for (const i of [0, 7, 8]) {
    const original = join(home, 'previous-' + i);
    renameSync(receipts[i], original);
    writeFileSync(receipts[i], '{}');
    assert.throws(scan, /보존 기록/);
    renameSync(original, receipts[i]);
    scan();
  }
});

test('read-only batches keep alias conflicts scoped to their profiles and observe replacements in the next read', t => {
  const f = fixture(t), a = f.a, b = account(f.home, { provider: a.provider, slug: 'other' });
  const accounts = [a, b]; f.roots.verify(a, accounts); f.roots.verify(b, accounts);
  const batch = f.roots.currentAccessBatch(accounts);
  assert.deepEqual(batch(a), f.roots.currentAccess(a, accounts));
  assert.deepEqual(batch(b), f.roots.currentAccess(b, accounts));
  renameSync(b.directory, b.directory + '-old');
  symlinkSync(a.directory, b.directory);
  const changed = f.roots.currentAccessBatch(accounts);
  assert.throws(() => changed(a)); assert.throws(() => changed(b));
});

test('a resume pass reads ownership once for each registered directory and rebuilds it for the next pass', t => {
  const f = fixture(t);
  const accounts = [f.a, ...Array.from({ length: 7 }, (_, i) => account(f.home, { provider: 'codex', slug: 'other-' + i }))];
  for (const profile of accounts) f.roots.verify(profile, accounts);
  const before = readFileSync(f.path);
  const owned = new Set(accounts.map(profile => profile.directory));
  const scan = t.mock.method(fs, 'statSync');
  syncBuiltinESMExports();
  try {
    const verify = f.roots.registeredAccessBatch(accounts);
    for (const profile of accounts) assert.equal(verify(profile).requested, profile.directory);
    assert.equal(scan.mock.calls.filter(call => owned.has(String(call.arguments[0]))).length, accounts.length);
  } finally { scan.mock.restore(); syncBuiltinESMExports(); }
  const [a, b, other] = accounts;
  renameSync(b.directory, b.directory + '-original');
  symlinkSync(a.directory, b.directory);
  const changed = f.roots.registeredAccessBatch(accounts);
  assert.throws(() => changed(a)); assert.throws(() => changed(b));
  assert.equal(changed(other).requested, other.directory);
  assert.deepEqual(readFileSync(f.path), before);
});

test('cold resume source verification reads stable or same-device legacy bindings without adopting unregistered profiles', t => {
  const f = fixture(t), accounts = [f.a], cold = () => new ProfileRoots(f.home, f.data, entry);
  assert.throws(() => cold().registeredAccessBatch(accounts)(f.a)); assert.equal(existsSync(f.path), false);
  const verified = f.roots.verify(f.a, accounts), before = readFileSync(f.path);
  assert.deepEqual(cold().registeredAccessBatch(accounts)(f.a), verified);
  assert.deepEqual(readFileSync(f.path), before); assert.throws(() => cold().registeredAccessBatch([])(f.a));
  const value = readRegistry(f.path), binding = value.roots[f.a.id];
  binding.volume = 'd2100c57-fde8-4213-8aa8-459d8039f5a2'; writeRegistry(f.path, value);
  assert.throws(() => cold().registeredAccessBatch(accounts)(f.a));
  delete binding.volume; binding.dev = verified.dev; writeRegistry(f.path, value);
  const legacy = readFileSync(f.path);
  assert.deepEqual(cold().registeredAccessBatch(accounts)(f.a), verified); assert.deepEqual(readFileSync(f.path), legacy);
  binding.dev = String(BigInt(verified.dev) + 1n); writeRegistry(f.path, value);
  const drift = readFileSync(f.path);
  assert.throws(() => cold().registeredAccessBatch(accounts)(f.a)); assert.deepEqual(readFileSync(f.path), drift);
});

test('pending Codex reconnect pins the reviewed login for a saved email with a matching workspace', t => {
  const a = account(temporary(t), { provider: 'codex', email: 'Member@example.test', pendingRedemption: { idempotencyKey: 'original' } });
  a.usage.codexAccess = { accountId: 'workspace', ordinaryUsageAllowed: null, spendControlReached: null, rateLimitReachedType: null };
  const current = { connected: true, subscription: true, email: 'Member@EXAMPLE.TEST', identity: 'login-a', workspaceId: 'workspace' };
  const revision = rebindRevision('preview', a, current);
  assert.notEqual(revision, 'preview');
  assert.notEqual(revision, rebindRevision('preview', a, { ...current, identity: 'login-b' }));
  assert.throws(() => rebindRevision('preview', a, { ...current, workspaceId: 'different' }), /일치하지/);
  const fallback = { ...a, identity: a.email };
  assert.equal(rebindRevision('preview', fallback, current), revision);
  assert.throws(() => rebindRevision('preview', fallback, { ...current, email: 'member@EXAMPLE.TEST' }), /일치하지/);
});

test('an older email-only retry can retain two domain spellings without losing the reviewed binding', t => {
  const email = 'Member@example.test';
  const a = account(temporary(t), { provider: 'codex', email, identity: 'Member@EXAMPLE.TEST', pendingRedemption: { idempotencyKey: 'original' } });
  const current = { connected: true, subscription: true, email, identity: email, workspaceId: null };
  const revision = rebindRevision('preview', a, current);
  assert.notEqual(revision, 'preview');
  assert.notEqual(revision, rebindRevision('preview', a, { ...current, email: 'Member@Example.test', identity: 'Member@Example.test' }));
  const bound = { ...a, usage: { ...a.usage, codexAccess: { accountId: 'workspace-a', ordinaryUsageAllowed: null, spendControlReached: null, rateLimitReachedType: null } } };
  const read = { ...current, workspaceId: 'workspace-a', email: 'Member@Example.test', identity: 'Member@Example.test' };
  assert.notEqual(rebindRevision('preview', bound, read), 'preview');
  assert.throws(() => rebindRevision('preview', bound, { ...read, workspaceId: 'workspace-b' }), /일치하지/);
  assert.throws(() => rebindRevision('preview', bound, { ...read, identity: 'other-id' }), /일치하지/);
  for (const identity of ['member@EXAMPLE.TEST', 'Member@other.test', 'fixed-id', ' Member@example.test'])
    assert.throws(() => rebindRevision('preview', { ...a, identity }, current), /일치하지/);
  for (const patch of [{ connected: false }, { subscription: false }, { workspaceId: 'new' }, { identity: 'other' }])
    assert.throws(() => rebindRevision('preview', a, { ...current, ...patch }), /일치하지/);
});

test('domain case recovery refuses a different or unverified pending owner', t => {
  const email = 'Member@example.test', upper = 'Member@EXAMPLE.TEST';
  const a = account(temporary(t), { provider: 'codex', email, identity: email, pendingRedemption: { idempotencyKey: 'original' } });
  const current = { connected: true, subscription: true, email: upper, identity: upper, workspaceId: null };
  for (const value of ['member@EXAMPLE.TEST', 'Other@EXAMPLE.TEST', 'Member@other.test', ' Member@EXAMPLE.TEST'])
    assert.throws(() => rebindRevision('preview', a, { ...current, email: value, identity: value }), /일치하지/);
  for (const patch of [{ connected: false }, { subscription: false }, { workspaceId: 'new' }, { identity: 'new-id' }])
    assert.throws(() => rebindRevision('preview', a, { ...current, ...patch }), /일치하지/);
  for (const patch of [{ identity: 'fixed-id' }, { pendingRedemption: undefined }, { provider: 'claude' as const }])
    assert.throws(() => rebindRevision('preview', { ...a, ...patch }, current), /일치하지/);
});
