import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, statSync, symlinkSync, renameSync, unlinkSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { currentCliStatus, probeCliCapabilities, resolveCliCapabilities } from '../electron/cli-capabilities';
import { ChildScope, missingCliReason } from '../electron/runtime';
import { Controller } from '../electron/controller';
import { Store } from '../electron/store';
import { operationError } from '../electron/operation-error';
import { localeSchema } from '../shared/locale';
import { localizeMessage, translate } from '../shared/localization';
import { temporary, account, readStoredState } from './helpers';
import type { ManagedSession, Snapshot, SwitchPreview } from '../shared/types';
const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin() {}, copyText: async () => {}, readText: async () => '' };

function codexCapabilityFixture(root: string, missing: string, hiddenFlagSupported = false) {
  const binary = join(root, 'codex.mjs'), requests = join(root, 'requests.jsonl');
  const fixture = pathToFileURL(resolve('tests/fixtures/fake-cli.mjs')).href;
  writeFileSync(binary, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(requests)}, JSON.stringify(args) + '\\n');
if (${JSON.stringify(missing === '--no-daemon' && !hiddenFlagSupported)} && args.includes('--no-daemon')) { console.error('unexpected argument --no-daemon'); process.exit(2); }
if (args.includes('--help')) {
  console.log(args[0] === 'app-server' ? ${JSON.stringify('app-server generate-json-schema'.replace(missing, ''))}
    : args[0] === 'exec' ? ${JSON.stringify('exec --ephemeral --json --skip-git-repo-check --ignore-user-config --model --sandbox --disable'.replace(missing, ''))}
    : ${JSON.stringify('app-server resume login --no-daemon --no-alt-screen'.replace(missing, ''))});
  process.exit(0);
}
await import(${JSON.stringify(fixture)});
`, { mode: 0o700 });
  return { binary, requests };
}

function codexControllerFixture(t: TestContext, missing: string) {
  const root = mkdtempSync(join(tmpdir(), 'swapdesk-test-'));
  const fixture = codexCapabilityFixture(root, missing);
  const controller = new Controller(root, join(root, '.swapdesk'), host, () => {});
  t.after(async () => { try { await controller.shutdown(); } finally { rmSync(root, { recursive: true, force: true }); } });
  return { root, controller, ...fixture };
}

function autoCodexFixture(t: TestContext) {
  const root = temporary(t), oldRoot = join(root, 'homebrew'), currentRoot = join(root, 'nvm'), brokenRoot = join(root, 'broken');
  for (const directory of [oldRoot, currentRoot, brokenRoot]) mkdirSync(directory);
  const old = codexCapabilityFixture(oldRoot, '--no-daemon'), current = codexCapabilityFixture(currentRoot, '');
  const oldPath = join(oldRoot, 'codex'), currentPath = join(currentRoot, 'codex'), brokenPath = join(brokenRoot, 'codex');
  symlinkSync(old.binary, oldPath); symlinkSync(current.binary, currentPath);
  symlinkSync(process.execPath, join(currentRoot, 'node'));
  writeFileSync(brokenPath, `#!${process.execPath}\nprocess.exitCode=1;\n`, { mode: 0o700 });
  const before = process.env.PATH; process.env.PATH = `${brokenRoot}:${oldRoot}:${currentRoot}:/usr/bin:/bin`;
  t.after(() => { if (before === undefined) delete process.env.PATH; else process.env.PATH = before; });
  const scope = new ChildScope(); t.after(() => scope.shutdown());
  return { root, oldPath, currentPath, scope, settings: new Store(join(root, '.swapdesk')).state.settings };
}

test('automatic discovery advances past broken and unsupported installations while an explicit selection stays strict', async t => {
  const { root, oldPath, currentPath, scope, settings } = autoCodexFixture(t);
  const automatic = await resolveCliCapabilities('codex', root, settings, scope);
  assert.equal(automatic.available, true); assert.equal(automatic.path, currentPath);
  const explicit = await resolveCliCapabilities('codex', root, { ...settings, codexPath: oldPath }, scope, { preferredPath: currentPath });
  assert.equal(explicit.available, false); assert.equal(explicit.unsupported, true); assert.equal(explicit.path, oldPath); assert.match(explicit.reason!, /--no-daemon/);
  const missing = await resolveCliCapabilities('codex', root, { ...settings, codexPath: join(root, 'missing') }, scope);
  assert.equal(missing.available, false); assert.equal(missing.path, '');
  const rejected = await resolveCliCapabilities('codex', root, settings, scope, { skip: path => path !== oldPath });
  assert.equal(rejected.unsupported, true); assert.equal(rejected.path, oldPath);
});

test('quota discovery prefers the verified work installation without removing the narrower explicit RPC capability', async t => {
  const { root, oldPath, currentPath, scope, settings } = autoCodexFixture(t);
  const preferred = await resolveCliCapabilities('codex', root, settings, scope, { capability: 'codex-rpc', preferredPath: currentPath });
  assert.equal(preferred.available, true); assert.equal(preferred.path, currentPath);
  const narrow = await resolveCliCapabilities('codex', root, { ...settings, codexPath: oldPath }, scope, { capability: 'codex-rpc' });
  assert.equal(narrow.available, true); assert.equal(narrow.path, oldPath);
});

test('offline capability reads preserve HOME, use an owned empty provider directory and reject missing commands', async t => {
  const root = temporary(t), binary = join(root, 'codex'); writeFileSync(binary, 'test file');
  const scope = new ChildScope(); t.after(() => scope.shutdown());
  const requests: string[][] = []; let owned = '';
  const status = await probeCliCapabilities('codex', binary, root, scope, false, async (_command, args, env, options) => {
    requests.push(args); assert.equal(env.HOME, process.env.HOME); owned = env.CODEX_HOME!; assert.ok(existsSync(owned)); assert.equal(options?.cwd, owned);
    return { code: 0, stderr: '', stdout: args[0] === '--version' ? 'codex-cli 999.0.0' : 'resume login --no-daemon --no-alt-screen' };
  });
  assert.equal(status.available, false); assert.equal(status.unsupported, true); assert.match(status.reason!, /app-server/);
  assert.deepEqual(requests[0], ['--version']);
  assert.deepEqual(requests.slice(1).map(args => args.join(' ')).sort(), ['--help', 'app-server --help', 'exec --help']);
  assert.equal(existsSync(owned), false);
});

for (const stage of ['mkdtemp', 'rm'] as const) {
  test(`closing during CLI probe ${stage} finishes directory cleanup before shutdown returns`, async t => {
    const root = temporary(t), { binary, requests } = codexCapabilityFixture(root, '');
    const scope = new ChildScope(), controller = new AbortController();
    const settings = { ...new Store(join(root, '.swapdesk')).state.settings, codexPath: binary };
    let entered!: () => void, release!: () => void, directory = '';
    const blocked = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { mkdtemp, rm } = fs;
    const hold = () => { entered(); return gate; };
    const create = t.mock.method(fs, 'mkdtemp', async (prefix: string) => {
      if (stage === 'mkdtemp') await hold();
      directory = await mkdtemp(prefix);
      return directory;
    });
    const remove = t.mock.method(fs, 'rm', async (path: string, options: Parameters<typeof rm>[1]) => {
      if (stage === 'rm') await hold();
      return rm(path, options);
    });
    syncBuiltinESMExports();
    const scan = resolveCliCapabilities('codex', root, settings, scope, { capability: 'codex-rpc', signal: controller.signal });
    const shared = probeCliCapabilities('codex', binary, root, scope, false, undefined, 'codex-rpc');
    try {
      assert.equal(await Promise.race([blocked.then(() => true), shared.then(() => false)]), true);
      controller.abort();
      await assert.rejects(scan, { name: 'AbortError' });
      let drained = false;
      const closing = scope.shutdown().then(() => { drained = true; });
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(drained, false);
      release();
      await closing;
      assert.equal(create.mock.callCount(), 1);
      assert.equal(remove.mock.callCount(), 1);
      assert.ok(directory && !existsSync(directory));
      if (stage === 'rm') assert.deepEqual(readFileSync(requests, 'utf8').trim().split('\n').map(line => (JSON.parse(line) as string[]).join(' ')).sort(), ['--help', '--version']);
      else assert.equal(existsSync(requests), false);
      assert.equal(scope.size, 0);
    } finally {
      release();
      await Promise.allSettled([shared, scan, scope.shutdown()]);
      create.mock.restore(); remove.mock.restore(); syncBuiltinESMExports();
    }
  });
}

test('a changed executable during probe directory creation is never launched', async t => {
  const root = temporary(t), { binary, requests } = codexCapabilityFixture(root, '');
  const scope = new ChildScope(); t.after(() => scope.shutdown());
  const pending = probeCliCapabilities('codex', binary, root, scope, false, undefined, 'codex-rpc');
  codexCapabilityFixture(root, 'app-server');
  const status = await pending;
  assert.equal(status.available, false); assert.match(status.reason!, /변경/);
  assert.equal(existsSync(requests), false);
});

test('probe setup failure skips the CLI and failed cleanup cannot cache a successful check', async t => {
  const root = temporary(t), { binary, requests } = codexCapabilityFixture(root, '');
  const scope = new ChildScope(); t.after(() => scope.shutdown());
  const probe = () => probeCliCapabilities('codex', binary, root, scope, false, undefined, 'codex-rpc');
  const { rm } = fs;
  const create = t.mock.method(fs, 'mkdtemp', async () => { throw Object.assign(new Error('setup failed'), { code: 'ENOSPC' }); });
  const remove = t.mock.method(fs, 'rm', async (path: string, options: Parameters<typeof rm>[1]) => {
    await rm(path, options);
    throw new Error('cleanup failed');
  });
  syncBuiltinESMExports();
  try {
    const failed = await probe();
    assert.equal(failed.available, false); assert.match(failed.reason!, /디스크에 남은 공간이 없습니다/);
    // Work stays blocked after the cause is gone until this action checks the CLI again.
    for (const language of localeSchema.options)
      assert.ok(localizeMessage(failed.reason, language).includes(translate('CLI 다시 찾기', language)), language);
    assert.equal(existsSync(requests), false);
    assert.equal(remove.mock.callCount(), 0);
    create.mock.restore(); syncBuiltinESMExports();
    await assert.rejects(probe(), /cleanup failed/);
    remove.mock.restore(); syncBuiltinESMExports();
    assert.equal((await probe()).available, true);
    assert.equal(readFileSync(requests, 'utf8').trim().split('\n').length, 4);
  } finally {
    create.mock.restore(); remove.mock.restore(); syncBuiltinESMExports();
  }
});

test('a new version is accepted by advertised required functions rather than a fixed version allowlist', async t => {
  const root = temporary(t), binary = join(root, 'claude'); writeFileSync(binary, 'test file');
  const scope = new ChildScope(); t.after(() => scope.shutdown());
  const status = await probeCliCapabilities('claude', binary, root, scope, false, async (_command, args) => ({ code: 0, stderr: '', stdout: args[0] === '--version' ? 'Claude Code 999.0.0' : '--resume --session-id --print --model --tools --strict-mcp-config --mcp-config --no-session-persistence --output-format --settings --claudeai --json' }));
  assert.equal(status.available, true); assert.equal(status.version, 'Claude Code 999.0.0'); assert.equal(status.reason, undefined);
});

test('Codex accepts an unlisted no-daemon flag only after the isolated parser accepts it', async t => {
  const root = temporary(t), scope = new ChildScope(); t.after(() => scope.shutdown());
  const { binary, requests } = codexCapabilityFixture(root, '--no-daemon', true);
  const status = await probeCliCapabilities('codex', binary, root, scope, true);
  assert.equal(status.available, true); assert.equal(status.unsupported, undefined);
  const observed = readFileSync(requests, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[]);
  assert.ok(observed.findIndex(args => args.join(' ') === '--help') < observed.findIndex(args => args.join(' ') === '--no-daemon --help'));
  assert.deepEqual(observed.map(args => args.join(' ')).sort(), ['--help', '--no-daemon --help', '--version', 'app-server --help', 'exec --help']);
});

test('Codex reports the selected executable and version when its parser rejects no-daemon', async t => {
  const root = temporary(t), scope = new ChildScope(); t.after(() => scope.shutdown());
  const { binary, requests } = codexCapabilityFixture(root, '--no-daemon');
  const status = await probeCliCapabilities('codex', binary, root, scope, true);
  assert.equal(status.available, false); assert.equal(status.unsupported, true);
  assert.ok(status.reason?.includes(binary)); assert.ok(status.reason?.includes(status.version!));
  assert.match(status.reason!, /--no-daemon/);
  const observed = readFileSync(requests, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[]);
  assert.ok(observed.findIndex(args => args.join(' ') === '--help') < observed.findIndex(args => args.join(' ') === '--no-daemon --help'));
  assert.deepEqual(observed.map(args => args.join(' ')).sort(), ['--help', '--no-daemon --help', '--version', 'app-server --help', 'exec --help']);
});

test('a repaired delegated Codex runtime is rechecked without replacing its launcher', async t => {
  const root = temporary(t), scope = new ChildScope(); t.after(() => scope.shutdown());
  const binary = join(root, 'codex.cjs'), payload = join(root, 'payload.json');
  writeFileSync(binary, `#!${process.execPath}
const args=process.argv.slice(2),supported=JSON.parse(require('node:fs').readFileSync(${JSON.stringify(payload)},'utf8')).supported;
if(args[0]==='--version')console.log('codex-cli 0.163.0');
else if(args.includes('--no-daemon')&&!supported)process.exitCode=2;
else if(args[0]==='app-server')console.log('generate-json-schema');
else if(args[0]==='exec')console.log('--ephemeral --json --skip-git-repo-check --ignore-user-config --model --sandbox --disable');
else console.log('app-server resume login --no-alt-screen'+(supported?' --no-daemon':''));
`, { mode: 0o700 });
  writeFileSync(payload, JSON.stringify({ supported: false }));
  const before = statSync(binary, { bigint: true });
  const rejected = await probeCliCapabilities('codex', binary, root, scope);
  assert.equal(rejected.unsupported, true); assert.match(rejected.reason!, /--no-daemon/);
  writeFileSync(payload, JSON.stringify({ supported: true }));
  const after = statSync(binary, { bigint: true });
  for (const key of ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const) assert.equal(after[key], before[key]);
  const repaired = await probeCliCapabilities('codex', binary, root, scope);
  assert.equal(repaired.available, true); assert.equal(repaired.version, rejected.version);
});

test('formatted help on stderr supports the same actual CLI commands', async t => {
  const root = temporary(t), binary = join(root, 'codex.cjs'), scope = new ChildScope(); t.after(() => scope.shutdown());
  writeFileSync(binary, `#!${process.execPath}
const args=process.argv.slice(2);let text=args[0]==='--version'?'codex-cli 0.163.0':args[0]==='app-server'?'generate-json-schema':args[0]==='exec'?'--ephemeral --json --skip-git-repo-check --ignore-user-config --model --sandbox --disable':'app-server resume login --no-daemon --no-alt-screen';
process.stderr.write(text.split(' ').map(token=>'\\x1b[1m'+token+'\\x1b[0m').join(' '));
`, { mode: 0o700 });
  const status = await probeCliCapabilities('codex', binary, root, scope, true);
  assert.equal(status.available, true); assert.equal(status.version, 'codex-cli 0.163.0');
});

test('unsupported original CLI refuses native login and work startup with a typed actionable error', async t => {
  const root = temporary(t), binary = join(root, 'old claude');
  writeFileSync(binary, `#!/usr/bin/env node\nif(process.argv.includes('--version')) console.log('Claude Code old'); else console.log('unsupported help');\n`, { mode: 0o700 });
  const controller = new Controller(root, join(root, '.swapdesk'), host, () => {}); t.after(() => controller.devices.close());
  const a = account(root); controller.store.commit({ accounts: [a], settings: { ...controller.store.state.settings, claudePath: binary } });
  for (const command of [{ type: 'account.login', id: a.id }, { type: 'session.start', id: a.id, cwd: root, name: 'Blocked' }] as const) {
    await assert.rejects(controller.invoke(command), error => { assert.equal((error as { code: string }).code, 'unsupported'); assert.match((error as Error).message, /업데이트/); return true; });
  }
  assert.throws(() => controller.providers.binary(a), error => { assert.equal((error as { code: string }).code, 'unsupported'); return true; });
  assert.equal(controller.store.state.sessions.length, 0); assert.equal(controller.snapshot().cli.claude.available, false); assert.equal(controller.snapshot().cli.claude.unsupported, true);
});

test('a refresh finds a CLI that was installed again and does not check a working one', async t => {
  for (const all of [true, false]) {
    let controller!: Controller;
    const root = temporary(t, () => controller.shutdown()), binary = join(root, 'codex'), log = join(root, 'calls');
    controller = new Controller(root, join(root, '.swapdesk'), host, () => {});
    const install = () => writeFileSync(binary, `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n');\nimport(${JSON.stringify(pathToFileURL(resolve('tests/fixtures/fake-cli.mjs')).href)});\n`, { mode: 0o700 });
    const probes = () => readFileSync(log, 'utf8').split('\n').filter(line => line === 'exec --help').length;
    const a = account(root, { provider: 'codex', name: 'Codex' }); writeFileSync(join(a.directory, '.fixture-auth.json'), '{}');
    install(); controller.store.commit({ accounts: [a], settings: { ...controller.store.state.settings, codexPath: binary } });
    const refresh = () => controller.invoke(all ? { type: 'accounts.refresh' } : { type: 'account.refresh', id: a.id });
    const status = () => controller.snapshot().cli.codex;
    await controller.invoke({ type: 'cli.refresh' }); assert.equal(status().available, true);
    const checked = probes();
    await refresh(); assert.equal(a.authError, undefined); assert.equal(probes(), checked);
    // The refresh is also the first to notice that the CLI is gone.
    unlinkSync(binary); await refresh();
    assert.equal(status().available, false); assert.equal(a.authError, status().reason);
    install(); await refresh();
    assert.equal(status().available, true); assert.equal(a.authError, undefined);
  }
});

test('finding a CLI again reads the accounts that could not be checked without it', async t => {
  let controller!: Controller;
  const root = temporary(t, () => controller.shutdown()), log = join(root, 'calls');
  controller = new Controller(root, join(root, '.swapdesk'), host, () => {});
  const install = (name: string) => {
    writeFileSync(join(root, name), `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n');\nimport(${JSON.stringify(pathToFileURL(resolve('tests/fixtures/fake-cli.mjs')).href)});\n`, { mode: 0o700 });
    return join(root, name);
  };
  const calls = (command: string) => readFileSync(log, 'utf8').split('\n').filter(line => line.startsWith(command) && !line.includes('--help')).length;
  const accounts = ['First', 'Second'].map(name => account(root, { provider: 'codex', name }));
  for (const { directory } of accounts) writeFileSync(join(directory, '.fixture-auth.json'), '{}');
  controller.store.commit({ accounts, settings: { ...controller.store.state.settings, codexPath: install('codex') } });
  const [first, second] = accounts, failures = () => accounts.map(a => a.authError ?? a.usage.error);
  const recovered = async () => {
    const end = Date.now() + 15_000;
    while (failures().some(Boolean) || controller.snapshot().refreshingAccountIds.length) { assert.ok(Date.now() < end, String(failures())); await delay(25); }
  };
  for (const find of [
    () => { install('codex'); return controller.invoke({ type: 'cli.refresh' }); },
    () => controller.invoke({ type: 'settings.update', settings: { codexPath: install('moved') }, expected: { codexPath: join(root, 'codex') } }),
  ]) {
    unlinkSync(join(root, 'codex')); await controller.invoke({ type: 'accounts.refresh' });
    assert.ok(failures().every(Boolean));
    await find(); await recovered();
    assert.ok(first.usage.windows.length && second.usage.windows.length);
  }
  // Accounts that were read are left alone, and nothing was sent to a model.
  const reads = calls('app-server');
  await controller.invoke({ type: 'cli.refresh' });
  assert.deepEqual(controller.snapshot().refreshingAccountIds, []); assert.equal(calls('app-server'), reads); assert.equal(calls('exec'), 0);
});

test('a CLI that cannot be used says whether it is gone, not executable or never found', async t => {
  const root = temporary(t), scope = new ChildScope(); t.after(() => scope.shutdown());
  const binary = join(root, 'bin/codex'), settings = new Store(join(root, '.swapdesk')).state.settings;
  mkdirSync(join(root, 'bin')); writeFileSync(binary, '#!/bin/sh\n', { mode: 0o600 });
  const chosen = async (codexPath: string) => { const status = await resolveCliCapabilities('codex', root, { ...settings, codexPath }, scope, { force: true }); assert.equal(status.available, false); return status.reason; };
  const denied = `CLI 파일에 실행 권한이 없습니다. 파일 권한을 확인하거나 CLI를 다시 설치하세요. 경로: ${binary}`;
  assert.equal(await chosen(binary), denied);
  assert.equal(missingCliReason('codex', root, settings, { PATH: join(root, 'bin') }), denied);
  assert.equal(await chosen(join(root, 'bin')), 'CLI 실행 파일을 읽을 수 없습니다. 실행 경로를 다시 확인하세요.');
  unlinkSync(binary);
  assert.equal(await chosen(binary), `지정한 위치에 CLI 실행 파일이 없습니다. 실행 파일을 다시 선택하거나 경로를 비우고 저장하세요. 경로: ${binary}`);
  assert.equal(missingCliReason('codex', root, settings, { PATH: join(root, 'bin') }), 'CLI를 찾지 못했습니다. 설치한 뒤 다시 찾거나 실행 파일을 선택하세요.');
});

test('Codex account refresh reads quotas when unrelated work capabilities are missing and keeps work blocked in either probe order', async t => {
  for (const missing of ['--no-daemon', '--ignore-user-config', 'generate-json-schema']) {
    for (const workFirst of [false, true]) {
      const { root, binary, controller } = codexControllerFixture(t, missing);
      const a = account(root, { provider: 'codex' });
      a.schedule.enabled = false; a.schedule.state = 'off'; a.schedule.nextRunAt = null;
      writeFileSync(join(a.directory, '.fixture-auth.json'), '{}');
      controller.store.commit({ accounts: [a], settings: { ...controller.store.state.settings, codexPath: binary } });
      const refuseWork = async () => {
        for (const command of [{ type: 'account.login', id: a.id }, { type: 'session.start', id: a.id, cwd: root, name: 'Blocked' }] as const) {
          await assert.rejects(controller.invoke(command), error => {
            assert.equal((error as { code: string }).code, 'unsupported');
            assert.ok((error as Error).message.includes(missing));
            return true;
          });
        }
        await assert.rejects(controller.providers.kickoff(a), error => { assert.equal((error as { code: string }).code, 'unsupported'); assert.equal(operationError(error).code, 'unsupported'); return true; });
        assert.throws(() => controller.providers.binary(a), error => { assert.equal((error as { code: string }).code, 'unsupported'); return true; });
        assert.equal(controller.snapshot().cli.codex.unsupported, true);
        assert.equal(controller.store.state.sessions.length, 0);
        assert.equal(existsSync(join(a.directory, '.fixture-kickoff-starts.jsonl')), false);
      };
      if (workFirst) await refuseWork();
      const statusBeforeRead = controller.snapshot().cli.codex;
      await controller.invoke({ type: 'account.refresh', id: a.id });
      const refreshed = controller.snapshot().accounts[0];
      assert.equal(refreshed.auth, 'connected'); assert.equal(refreshed.authError, undefined);
      assert.equal(refreshed.usage.error, undefined); assert.equal(refreshed.usage.source, 'codex');
      assert.equal(refreshed.usage.windows.length, 2); assert.ok(refreshed.usage.updatedAt);
      assert.deepEqual(readStoredState(controller.dataDirectory).accounts[0].usage, refreshed.usage);
      assert.deepEqual(controller.snapshot().cli.codex, statusBeforeRead);
      if (!workFirst) await refuseWork();
      await controller.invoke({ type: 'account.refresh', id: a.id });
      assert.equal(controller.snapshot().accounts[0].usage.error, undefined);
      assert.equal(controller.snapshot().accounts[0].usage.windows.length, 2);
      assert.equal(controller.snapshot().cli.codex.unsupported, true);
    }
  }
});

test('Codex account refresh refuses a CLI without app-server before provider requests and preserves cached usage', async t => {
  const { root, binary, requests, controller } = codexControllerFixture(t, 'app-server');
  const a = account(root, { provider: 'codex' });
  a.usage.windows = [{ key: 'codex:primary:300', label: '5시간', usedPercent: 12, resetsAt: Date.now() + 100000 }];
  const windows = structuredClone(a.usage.windows);
  writeFileSync(join(a.directory, '.fixture-auth.json'), '{}');
  controller.store.commit({ accounts: [a], settings: { ...controller.store.state.settings, codexPath: binary } });
  await controller.invoke({ type: 'account.refresh', id: a.id });
  const refreshed = controller.snapshot().accounts[0];
  assert.equal(refreshed.auth, 'connected'); assert.match(refreshed.usage.error!, /app-server/);
  assert.deepEqual(refreshed.usage.windows, windows);
  assert.deepEqual(readStoredState(controller.dataDirectory).accounts[0].usage.windows, windows);
  assert.deepEqual(readFileSync(requests, 'utf8').trim().split('\n').map(line => (JSON.parse(line) as string[]).join(' ')).sort(), ['--help', '--version']);
});

test('manual kickoff with an unsupported CLI fails before a send marker and persists a known error', async t => {
  const { root, binary, controller } = codexControllerFixture(t, '--no-daemon');
  const a = account(root, { provider: 'codex' });
  writeFileSync(join(a.directory, '.fixture-auth.json'), '{}');
  controller.store.commit({ accounts: [a], settings: { ...controller.store.state.settings, codexPath: binary } });
  await assert.rejects(controller.invoke({ type: 'schedule.run', id: a.id }), error => {
    assert.equal((error as { code: string }).code, 'unsupported'); return true;
  });
  const schedule = readStoredState(controller.dataDirectory).accounts[0].schedule;
  assert.equal(schedule.state, 'error'); assert.equal(schedule.enabled, false);
  assert.equal(schedule.lastWindow, null); assert.equal(schedule.lastRunAt, null);
  assert.equal(existsSync(join(a.directory, '.fixture-kickoff-starts.jsonl')), false);
});

test('account switching rechecks a replaced CLI before stopping the live source terminal', async t => {
  const { root, binary, controller } = codexControllerFixture(t, '');
  const source = account(root, { provider: 'codex' }), target = account(root, { provider: 'codex' });
  for (const value of [source, target]) {
    value.email = `${basename(value.directory)}@example.test`; value.identity = value.email;
    writeFileSync(join(value.directory, '.fixture-auth.json'), '{}');
  }
  controller.store.commit({ accounts: [source, target], settings: { ...controller.store.state.settings, codexPath: binary } });
  const session = await controller.invoke({ type: 'session.start', id: source.id, cwd: root, name: 'Keep running' }) as ManagedSession;
  const deadline = Date.now() + 10000;
  while (!session.transcript) { assert.ok(Date.now() < deadline, 'The owned fixture transcript was not discovered'); await delay(25); await controller.sessions.poll(); }
  const preview = await controller.invoke({ type: 'session.switch.preview', targetId: target.id, sessionIds: [session.id] }) as SwitchPreview;
  assert.equal(preview.sessions[0].eligible, true, preview.sessions[0].reason);
  const sourceTerminal = controller.sessions.terminals.get(session.id), transcript = readFileSync(session.transcript);
  assert.ok(sourceTerminal); assert.equal(controller.snapshot().cli.codex.available, true);
  const stop = controller.sessions.stop.bind(controller.sessions);
  const stopSpy = t.mock.method(controller.sessions, 'stop', (...args: Parameters<typeof stop>) => stop(...args));
  codexCapabilityFixture(root, '--no-daemon');
  await assert.rejects(controller.invoke({ type: 'session.switch.execute', previewId: preview.id, revision: preview.revision }), error => {
    assert.equal((error as { code: string }).code, 'unsupported'); return true;
  });
  assert.equal(stopSpy.mock.callCount(), 0);
  assert.equal(controller.sessions.terminals.get(session.id), sourceTerminal);
  assert.equal(session.accountId, source.id); assert.deepEqual(readFileSync(session.transcript), transcript);
  assert.equal(controller.store.state.switchOperations?.length ?? 0, 0);
  assert.equal(existsSync(join(target.directory, '.fixture-session-starts.jsonl')), false);
});

test('Claude identity and limit checks probe their own CLI contracts', async t => {
  const root = temporary(t), binary = join(root, 'claude'), scope = new ChildScope(); writeFileSync(binary, 'fixture'); t.after(() => scope.shutdown());
  let help = '--json', version = 'fixture';
  const runner = async (_binary: string, args: string[]) => ({ stdout: args[0] === '--version' ? version : help, stderr: '', code: 0 });
  const probe = (capability: 'claude-identity' | 'full' | 'claude-usage') => probeCliCapabilities('claude', binary, root, scope, false, runner, capability);
  assert.equal((await probe('claude-identity')).available, true);
  assert.equal((await probe('full')).available, false);
  const usage = '--print --model --input-format --output-format --verbose --no-session-persistence --strict-mcp-config --mcp-config --tools --safe-mode --setting-sources --settings';
  help = usage.replace('--safe-mode', '');
  assert.match((await probe('claude-usage')).reason!, /--safe-mode/);
  // An older Claude Code was not checked to report limits this way.
  help = usage;
  for (version of ['fixture', '1.9.999 (Claude Code)', '2.0.400 (Claude Code)', '2.1.272 (Claude Code)']) {
    const status = await probe('claude-usage');
    assert.equal(status.available, false); assert.equal(status.unsupported, true); assert.match(status.reason!, /Claude Code 2\.1\.273 이상이 필요합니다/);
    for (const locale of ['en', 'zh-CN'] as const) assert.doesNotMatch(localizeMessage(status.reason!, locale), /[가-힣]/);
  }
  version = '2.1.273 (Claude Code)'; assert.equal((await probe('claude-usage')).available, true);
});

for (const version of ['2.1.354', '2.2.0', '3.0.0']) test(`Claude Code ${version} can report limits`, async t => {
  const root = temporary(t), binary = join(root, 'claude'), scope = new ChildScope(); writeFileSync(binary, 'fixture'); t.after(() => scope.shutdown());
  const runner = async (_binary: string, args: string[]) => ({ stdout: args[0] === '--version' ? `${version} (Claude Code)` : '--print --model --input-format --output-format --verbose --no-session-persistence --strict-mcp-config --mcp-config --tools --safe-mode --setting-sources --settings', stderr: '', code: 0 });
  assert.equal((await probeCliCapabilities('claude', binary, root, scope, false, runner, 'claude-usage')).available, true);
});

test('concurrent native copy and RPC checks leave snapshot and terminal buffer responsive and invalidate replaced npm CLIs', async t => {
  const root = mkdtempSync(join(tmpdir(), 'swapdesk-npm-probe-')), metadata = join(root, 'node_modules/@openai/codex');
  const entry = join(metadata, 'bin/codex.mjs'), binary = join(root, 'codex'), versionReads = join(root, 'versions'), release = join(root, 'release');
  const copies: string[] = [];
  const controller = new Controller(root, join(root, '.swapdesk'), { ...host, copyText: async value => { copies.push(value); } }, () => {});
  t.after(async () => { await controller.shutdown(); rmSync(root, { recursive: true, force: true }); });
  mkdirSync(join(metadata, 'bin'), { recursive: true });
  writeFileSync(join(metadata, 'package.json'), JSON.stringify({ name: '@openai/codex', bin: { codex: 'bin/codex.mjs' } }));
  const fixture = (healthy: boolean) => `#!${process.execPath}
import { appendFileSync, existsSync } from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--version')) {
  appendFileSync(${JSON.stringify(versionReads)}, JSON.stringify({ profile: process.env.CODEX_HOME, healthy: ${healthy} }) + '\\n');
  const until = Date.now()+5000;
  while(!existsSync(${JSON.stringify(release)})) { if(Date.now()>until) process.exit(33); await new Promise(done=>setTimeout(done,10)); }
  await new Promise(done=>setTimeout(done,250));
  console.log('codex-cli fixture'); process.exit(${healthy ? 0 : 3});
}
await import(${JSON.stringify(pathToFileURL(resolve('tests/fixtures/fake-cli.mjs')).href)});
`;
  writeFileSync(entry, fixture(true), { mode: 0o700 }); symlinkSync(entry, binary);
  const a = account(root, { provider: 'codex' }), other = account(root), sessionId = randomUUID();
  writeFileSync(join(a.directory, '.fixture-auth.json'), '{}');
  controller.store.commit({ accounts: [a, other], settings: { ...controller.store.state.settings, codexPath: binary },
    sessions: [{ id: sessionId, accountId: other.id, provider: 'claude', nativeId: null, transcript: null, name: 'Other', cwd: root, kind: 'work', state: 'stopped', startedAt: Date.now() }] });
  const copy = () => controller.invoke({ type: 'separation.copyCommand', id: a.id });
  const start = performance.now(), eventLoop = new Promise<number>(resolve => setImmediate(() => resolve(performance.now() - start)));
  const pending = Promise.all([copy(), copy()]); let finished = false;
  pending.then(() => { finished = true; }, () => { finished = true; });
  const deadline = Date.now() + 10000;
  while (!existsSync(versionReads)) { assert.ok(Date.now() < deadline); await delay(5); }
  const [snapshot, buffer] = await Promise.all([controller.invoke({ type: 'snapshot' }), controller.invoke({ type: 'session.buffer', id: sessionId })]);
  const responsiveMs = performance.now() - start;
  assert.equal(finished, false); assert.ok((snapshot as Snapshot).accounts.some(value => value.id === other.id)); assert.deepEqual(buffer, { data: '', sequence: 0 });
  writeFileSync(release, 'fixture'); await pending;
  const reads = () => readFileSync(versionReads, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(reads().length, 1); assert.equal(copies.length, 2); assert.ok(copies.every(value => value.includes(binary)));
  t.diagnostic(`setImmediate ran at ${Math.round(await eventLoop)} ms; first snapshot and empty buffer completed at ${Math.round(responsiveMs)} ms; two copies finished at ${Math.round(performance.now()-start)} ms after a shared version probe.`);
  await controller.providers.identity(a); await controller.providers.identity(a);
  // Each narrow capability probes once. Every version read used the probe's empty
  // CODEX_HOME. The old synchronous npm check ran an additional unscoped CLI.
  assert.equal(reads().length, 2); assert.ok(reads().every(row => typeof row.profile === 'string' && row.profile !== a.directory));
  writeFileSync(entry + '.new', fixture(false), { mode: 0o700 }); renameSync(entry + '.new', entry);
  assert.throws(() => controller.providers.binary(a, 'codex-rpc'), /변경/);
  await assert.rejects(copy(), /독립 CLI/); await assert.rejects(controller.providers.identity(a), /CLI 버전/);
  assert.equal(copies.length, 2); assert.equal(reads().filter(row => !row.healthy).length, 2);
});

test('an unchanged npm entry rechecks its delegated installation and preserves narrower uses after a downgrade', async t => {
  const root = temporary(t), packageRoot = join(root, 'node_modules/@openai/codex'), bin = join(packageRoot, 'bin');
  const entry = join(bin, 'codex.mjs'), oldRuntime = join(root, 'older-payload'), scope = new ChildScope();
  t.after(() => scope.shutdown()); mkdirSync(bin, { recursive: true });
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: '@openai/codex', bin: 'bin/codex.mjs' }));
  writeFileSync(entry, `#!${process.execPath}
import { existsSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'exec' && args.includes('--help') && existsSync(${JSON.stringify(oldRuntime)})) {
  console.log('exec --ephemeral --json --skip-git-repo-check --model --sandbox --disable'); process.exit(0);
}
await import(${JSON.stringify(pathToFileURL(resolve('tests/fixtures/fake-cli.mjs')).href)});
`, { mode: 0o700 });
  assert.equal((await probeCliCapabilities('codex', entry, root, scope)).available, true);
  const before = statSync(entry, { bigint: true }); writeFileSync(oldRuntime, 'fixture');
  const later = Date.now() + 10_001; t.mock.method(Date, 'now', () => later);
  const full = await probeCliCapabilities('codex', entry, root, scope);
  assert.equal(full.unsupported, true); assert.match(full.reason!, /ignore-user-config/);
  for (const capability of ['native', 'codex-rpc'] as const)
    assert.equal((await probeCliCapabilities('codex', entry, root, scope, false, undefined, capability)).available, true);
  assert.equal(statSync(entry, { bigint: true }).ctimeNs, before.ctimeNs);
});

test('capability help checks run in parallel after --version and preserve requirement error order', async t => {
  const root = temporary(t), binary = join(root, 'codex'), scope = new ChildScope();
  writeFileSync(binary, 'fixture'); t.after(() => scope.shutdown());
  let inFlight = 0, maxInFlight = 0, release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const status = await probeCliCapabilities('codex', binary, root, scope, false, async (_command, args) => {
    if (args[0] === '--version') return { code: 0, stdout: 'codex-cli 1.0.0', stderr: '' };
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    if (inFlight === 3) release();
    await barrier;
    inFlight--;
    return { code: 0, stdout: args[0] === 'exec' ? '' : args[0] === 'app-server' ? 'generate-json-schema' : 'resume login --no-daemon --no-alt-screen', stderr: '' };
  });
  assert.equal(maxInFlight, 3);
  assert.equal(status.available, false); assert.equal(status.unsupported, true);
  assert.match(status.reason!, /app-server/);
});

test('a valid cached full capability satisfies narrower checks without re-probing and extends TTL for Mach-O binaries', async t => {
  const root = temporary(t), scope = new ChildScope(); t.after(() => scope.shutdown());
  const { binary, requests } = codexCapabilityFixture(root, '');
  const full = await probeCliCapabilities('codex', binary, root, scope);
  assert.equal(full.available, true);
  const countAfterFull = readFileSync(requests, 'utf8').trim().split('\n').length;
  for (const capability of ['codex-rpc', 'native'] as const) {
    const reused = await probeCliCapabilities('codex', binary, root, scope, false, undefined, capability);
    assert.equal(reused, full);
  }
  assert.equal(readFileSync(requests, 'utf8').trim().split('\n').length, countAfterFull);

  const claude = join(root, 'claude.mjs'), claudeLog = join(root, 'claude-requests.jsonl');
  writeFileSync(claude, `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(claudeLog)}, JSON.stringify(args) + '\\n');
if (args[0] === '--version') console.log('2.1.354 (Claude Code)');
else console.log('--resume --session-id --print --model --tools --strict-mcp-config --mcp-config --no-session-persistence --output-format --settings --claudeai --json --input-format --verbose --safe-mode --setting-sources');
`, { mode: 0o700 });
  const claudeFull = await probeCliCapabilities('claude', claude, root, scope);
  assert.equal(claudeFull.available, true);
  const claudeCount = readFileSync(claudeLog, 'utf8').trim().split('\n').length;
  for (const capability of ['claude-identity', 'native'] as const) {
    assert.equal(await probeCliCapabilities('claude', claude, root, scope, false, undefined, capability), claudeFull);
  }
  assert.equal(readFileSync(claudeLog, 'utf8').trim().split('\n').length, claudeCount);
  const usage = await probeCliCapabilities('claude', claude, root, scope, false, undefined, 'claude-usage');
  assert.equal(usage.available, true);
  assert.ok(readFileSync(claudeLog, 'utf8').trim().split('\n').length > claudeCount);

  const nativeStatus = await probeCliCapabilities('claude', process.execPath, root, scope, false, undefined, 'native');
  const scriptStatus = await probeCliCapabilities('claude', claude, root, scope, true, undefined, 'native');
  const baseNow = Date.now();
  let now = baseNow + 60_000;
  const clock = t.mock.method(Date, 'now', () => now);
  try {
    assert.equal(currentCliStatus('claude', nativeStatus, true), true);
    assert.equal(currentCliStatus('claude', scriptStatus, true), false);
    now = baseNow + 300_001;
    assert.equal(currentCliStatus('claude', nativeStatus, true), false);
  } finally { clock.mock.restore(); }
});

test('version and help probes run concurrently in one wave and interactive tier avoids extra subcommand probes', async t => {
  const root = temporary(t), scope = new ChildScope(); t.after(() => scope.shutdown());
  const binary = join(root, 'codex'); writeFileSync(binary, 'fixture');
  let inFlight = 0, maxInFlight = 0, release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const status = await probeCliCapabilities('codex', binary, root, scope, false, async (_command, args) => {
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    if (inFlight === 2) release();
    await barrier;
    inFlight--;
    return { code: 0, stdout: args[0] === '--version' ? 'codex-cli 1.0.0' : 'app-server resume login --no-daemon --no-alt-screen', stderr: '' };
  }, 'interactive');
  assert.equal(status.available, true);
  assert.equal(maxInFlight, 2);

  const claude = join(root, 'claude'); writeFileSync(claude, 'fixture');
  const seen: string[][] = [];
  const claudeStatus = await probeCliCapabilities('claude', claude, root, scope, false, async (_command, args) => {
    seen.push(args);
    return { code: 0, stdout: args[0] === '--version' ? 'Claude Code 2.1.0' : '--resume --session-id --print --model --tools --strict-mcp-config --mcp-config --no-session-persistence --output-format --settings', stderr: '' };
  }, 'interactive');
  assert.equal(claudeStatus.available, true);
  assert.deepEqual(seen.map(args => args.join(' ')).sort(), ['--help', '--version']);
});

test('npm codex wrapper with verified Mach-O native payload gets 5-minute TTL and invalidates on payload replacement', async t => {
  if (process.platform !== 'darwin' || (process.arch !== 'arm64' && process.arch !== 'x64')) return;
  const root = temporary(t), scope = new ChildScope(); t.after(() => scope.shutdown());
  const triple = process.arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
  const packageRoot = join(root, 'node_modules/@openai/codex');
  const entry = join(packageRoot, 'bin/codex.mjs');
  const payload = join(packageRoot, 'vendor', triple, 'codex/codex');
  mkdirSync(join(packageRoot, 'bin'), { recursive: true });
  mkdirSync(join(packageRoot, 'vendor', triple, 'codex'), { recursive: true });
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: '@openai/codex', bin: 'bin/codex.mjs' }));
  writeFileSync(payload, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x00, 0x00, 0x00]), { mode: 0o700 });
  const { binary: baseFixture } = codexCapabilityFixture(root, '');
  writeFileSync(entry, readFileSync(baseFixture, 'utf8'), { mode: 0o700 });

  const baseNow = Date.now();
  const status = await probeCliCapabilities('codex', entry, root, scope, false, undefined, 'interactive');
  assert.equal(status.available, true);
  let now = baseNow + 60_000;
  const clock = t.mock.method(Date, 'now', () => now);
  try {
    assert.equal(currentCliStatus('codex', status, true), true);
    writeFileSync(payload, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x01, 0x02, 0x03, 0x04, 0x05]), { mode: 0o700 });
    assert.equal(currentCliStatus('codex', status, true), false);
  } finally { clock.mock.restore(); }
});

test('disk-backed capability cache serves cold scopes without spawning and reprobes on stat mismatch or corruption', async t => {
  const root = temporary(t), cacheDir = join(root, '.swapdesk');
  mkdirSync(cacheDir, { mode: 0o700 });
  const { binary, requests } = codexCapabilityFixture(root, '');
  const firstScope = new ChildScope(); t.after(() => firstScope.shutdown());
  const first = await probeCliCapabilities('codex', binary, root, firstScope, false, undefined, 'interactive', cacheDir);
  assert.equal(first.available, true);
  const callsAfterFirst = readFileSync(requests, 'utf8').trim().split('\n').length;
  assert.equal(callsAfterFirst, 2);
  assert.equal(existsSync(join(cacheDir, 'cli-capabilities.json')), true);

  const secondScope = new ChildScope(); t.after(() => secondScope.shutdown());
  const cached = await probeCliCapabilities('codex', binary, root, secondScope, false, undefined, 'interactive', cacheDir);
  assert.equal(cached.available, true);
  assert.equal(cached.version, first.version);
  assert.equal(currentCliStatus('codex', cached, true), true);
  assert.equal(readFileSync(requests, 'utf8').trim().split('\n').length, callsAfterFirst);

  writeFileSync(join(cacheDir, 'cli-capabilities.json'), '{corrupt json', { mode: 0o600 });
  const thirdScope = new ChildScope(); t.after(() => thirdScope.shutdown());
  const afterCorrupt = await probeCliCapabilities('codex', binary, root, thirdScope, false, undefined, 'interactive', cacheDir);
  assert.equal(afterCorrupt.available, true);
  assert.equal(readFileSync(requests, 'utf8').trim().split('\n').length, callsAfterFirst + 2);

  writeFileSync(binary, readFileSync(binary, 'utf8') + '\n// changed\n', { mode: 0o700 });
  const fourthScope = new ChildScope(); t.after(() => fourthScope.shutdown());
  const afterStatChange = await probeCliCapabilities('codex', binary, root, fourthScope, false, undefined, 'interactive', cacheDir);
  assert.equal(afterStatChange.available, true);
  assert.equal(readFileSync(requests, 'utf8').trim().split('\n').length, callsAfterFirst + 4);
});
