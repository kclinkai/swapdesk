import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, realpathSync, rmSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, statSync, symlinkSync, unlinkSync, renameSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { parse } from 'smol-toml';
import { Providers } from '../electron/providers';
import { directoryIdentity } from '../electron/file-publication';
import { unwrapCommandResult } from '../shared/response-schema';
import { Controller } from '../electron/controller';
import { ProfileRoots } from '../electron/profile-roots';
import { profilePermissionChange } from '../electron/profile-settings';
import { readStoredState, temporary } from './helpers';
import type { Account, Command, CommandResult, PermissionPreview, ProfileReconnect } from '../shared/types';
const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {}, copyText: async () => {}, readText: async () => '' };

test('public permission commands reject a registered root replaced with the default directory link', async t => {
  const home = temporary(t), c = new Controller(home, join(home, '.swapdesk'), host, () => {});
  mkdirSync(join(home, '.codex')); const defaults = join(home, '.codex/config.toml'); writeFileSync(defaults, 'sandbox_mode="read-only"');
  const destination = await c.invoke({ type: 'account.add', provider: 'codex', name: 'Destination' }) as Account;
  const source = await c.invoke({ type: 'account.add', provider: 'codex', name: 'Source' }) as Account;
  writeFileSync(join(source.directory, 'config.toml'), 'sandbox_mode="danger-full-access"');
  renameSync(destination.directory, destination.directory + '-original'); symlinkSync(join(home, '.codex'), destination.directory);
  await assert.rejects(c.invoke({ type: 'account.permissions.preview', id: destination.id, source: source.id }), /폴더|프로필/);
  assert.equal(readFileSync(defaults, 'utf8'), 'sandbox_mode="read-only"');
});

test('permission preview binds source and destination inodes even when replacement bytes are identical', async t => {
  const home = temporary(t), c = new Controller(home, join(home, '.swapdesk'), host, () => {});
  mkdirSync(join(home, '.codex')); const source = join(home, '.codex/config.toml'); writeFileSync(source, 'sandbox_mode="read-only"');
  const destination = await c.invoke({ type: 'account.add', provider: 'codex', name: 'Destination' }) as Account;
  const path = join(destination.directory, 'config.toml'); writeFileSync(path, 'model="keep"');
  for (const replaced of [source, path]) {
    const preview = await c.invoke({ type: 'account.permissions.preview', id: destination.id, source: 'default' }) as PermissionPreview;
    const original = readFileSync(replaced); renameSync(replaced, replaced + '.old'); writeFileSync(replaced, original);
    await assert.rejects(c.invoke({ type: 'account.permissions.apply', id: destination.id, source: 'default', revision: preview.revision }), /변경/);
    assert.equal(readFileSync(path, 'utf8'), 'model="keep"');
  }
});

test('root registration survives restart, rejects regular directory replacement, and stays private', async t => {
  let c: Controller;
  const home = temporary(t, () => c?.shutdown()), data = join(home, '.swapdesk');
  c = new Controller(home, data, host, () => {});
  mkdirSync(join(home, '.codex')); writeFileSync(join(home, '.codex/config.toml'), 'sandbox_mode="read-only"');
  const a = await c.invoke({ type: 'account.add', provider: 'codex', name: 'Private' }) as Account;
  const registry = join(data, 'profile-roots.json'); assert.equal(statSync(registry).mode & 0o777, 0o600);
  assert.ok(!('dev' in a) && !('ino' in a)); assert.equal('profileRoots' in c.snapshot(), false);
  assert.equal(readStoredState(data).accounts.find(account => account.id === a.id)?.directory, a.directory);
  await c.shutdown();
  c = new Controller(home, data, host, () => {});
  await c.invoke({ type: 'account.permissions.preview', id: a.id, source: 'default' });
  renameSync(a.directory, a.directory + '-original'); mkdirSync(a.directory);
  await assert.rejects(c.invoke({ type: 'account.permissions.preview', id: a.id, source: 'default' }), /폴더가 변경/);
  assert.equal(existsSync(join(a.directory, 'config.toml')), false);
});

test('safe legacy profiles register once while corrupted registries block writes without damaging state', async t => {
  const home = temporary(t), data = join(home, '.swapdesk'); const c = new Controller(home, data, host, () => {});
  mkdirSync(join(home, '.codex')); writeFileSync(join(home, '.codex/config.toml'), 'sandbox_mode="read-only"');
  const a = await c.invoke({ type: 'account.add', provider: 'codex', name: 'Legacy' }) as Account;
  unlinkSync(join(data, 'profile-roots.json'));
  await c.invoke({ type: 'account.permissions.preview', id: a.id, source: 'default' });
  assert.ok(existsSync(join(data, 'profile-roots.json')));
  writeFileSync(join(data, 'profile-roots.json'), '{corrupt');
  await assert.rejects(c.invoke({ type: 'account.permissions.apply', id: a.id, source: 'default', revision: '0'.repeat(64) }), /등록 기록이 손상/);
  assert.equal(c.store.state.accounts.length, 1); assert.equal(existsSync(join(a.directory, 'config.toml')), false);
});

for (const provider of ['codex', 'claude'] as const) test(`${provider} permission apply refuses a root redirected after preview without writing backups into the default folder`, t => {
  const home = temporary(t), source = join(home, `.${provider}`), destination = join(home, `.${provider}-work`);
  mkdirSync(source); mkdirSync(destination);
  const file = provider === 'codex' ? 'config.toml' : 'settings.json';
  const text = provider === 'codex' ? 'sandbox_mode="read-only"' : '{"sandbox":{"enabled":true}}'; writeFileSync(join(source, file), text);
  const pending = profilePermissionChange(provider, source, destination);
  renameSync(destination, destination + '-original'); symlinkSync(source, destination);
  assert.throws(() => pending.apply(pending.preview.revision), /폴더|변경/);
  assert.equal(readFileSync(join(source, file), 'utf8'), text); assert.deepEqual(readdirSync(source), [file]); assert.deepEqual(readdirSync(destination + '-original'), []);
});

test('new profiles import selected settings only on request, once, without auth or trust', async t => {
  const home = temporary(t), c = new Controller(home, join(home, '.swapdesk'), host, () => {});
  mkdirSync(join(home, '.codex'));
  const original = 'model="fixture-model"\napproval_policy="never"\nsandbox_mode="danger-full-access"\n[sandbox_workspace_write]\nwritable_roots=["../shared"]\n[tui]\nstatus_line=["model-name"]\n[projects."/private-project"]\ntrust_level="trusted"\n[mcp_servers.private]\nurl="credential-sentinel"\n';
  writeFileSync(join(home, '.codex/config.toml'), original);
  writeFileSync(join(home, '.codex/auth.json'), 'auth-sentinel');
  mkdirSync(join(home, '.codex/rules')); const rules = 'prefix_rule(pattern=["fixture-command"], decision="allow")\n';
  writeFileSync(join(home, '.codex/rules/default.rules'), rules);
  const blank = await c.invoke({ type: 'account.add', provider: 'codex', name: 'Blank' }) as Account;
  assert.equal(existsSync(join(blank.directory, 'config.toml')), false);
  const imported = await c.invoke({ type: 'account.add', provider: 'codex', name: 'Imported', settingsSource: 'default' }) as Account;
  const text = readFileSync(join(imported.directory, 'config.toml'), 'utf8'), values = parse(text);
  assert.equal(values.approval_policy, 'never'); assert.equal(values.model, 'fixture-model');
  assert.deepEqual((values.sandbox_workspace_write as any).writable_roots, [join(home, 'shared')]);
  assert.equal(values.projects, undefined); assert.equal(values.mcp_servers, undefined);
  assert.equal(existsSync(join(imported.directory, 'auth.json')), false);
  assert.equal(existsSync(join(imported.directory, 'rules')), false);
  assert.equal(readFileSync(join(home, '.codex/rules/default.rules'), 'utf8'), rules);
  assert.equal(statSync(join(imported.directory, 'config.toml')).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(home, '.codex/config.toml'), 'utf8'), original);
  writeFileSync(join(home, '.codex/config.toml'), 'approval_policy="on-request"');
  assert.equal(readFileSync(join(imported.directory, 'config.toml'), 'utf8'), text);
  const copied = await c.invoke({ type: 'account.add', provider: 'codex', name: 'Copy', settingsSource: imported.id }) as Account;
  assert.equal(parse(readFileSync(join(copied.directory, 'config.toml'), 'utf8')).approval_policy, 'never');
});

for (const limitKey of ['max_threads', 'max_concurrent_threads_per_session']) test(`Codex copies ${limitKey} and keeps per-account agent limits across selection and restart`, async t => {
  const home = temporary(t), data = join(home, '.swapdesk'), c = new Controller(home, data, host, () => {});
  t.after(() => c.devices.close());
  mkdirSync(join(home, '.codex')); const source = join(home, '.codex/config.toml');
  const agents = { [limitKey]: 11, max_depth: 3, job_max_runtime_seconds: 2700, enabled: true, default_subagent_model: 'fixture-agent-model', default_subagent_reasoning_effort: 'high', interrupt_message: false };
  const original = `model="fixture-model"\n[agents]\n${limitKey}=11\nmax_depth=3\njob_max_runtime_seconds=2700\nenabled=true\ndefault_subagent_model="fixture-agent-model"\ndefault_subagent_reasoning_effort="high"\ninterrupt_message=false\n[agents.private]\ndescription="private role"\nconfig_file="agents/private.toml"\n[features]\nmulti_agent=false\nunrelated_feature=true\n[features.multi_agent_v2]\nenabled=true\nmax_concurrent_threads_per_session=17\nmessage_board_remote={url="credential-sentinel"}\n[projects."/private-project"]\ntrust_level="trusted"\n[mcp_servers.private]\nurl="credential-sentinel"\n[hooks]\nstop="private-hook"\n`;
  writeFileSync(source, original); writeFileSync(join(home, '.codex/auth.json'), 'auth-sentinel');
  const imported = await c.invoke({ type: 'account.add', provider: 'codex', name: 'Imported agents', settingsSource: 'default' }) as Account;
  const copied = await c.invoke({ type: 'account.add', provider: 'codex', name: 'Copied agents', settingsSource: imported.id }) as Account;
  const other = await c.invoke({ type: 'account.add', provider: 'codex', name: 'Independent agents' }) as Account;
  const independent = `[agents]\n${limitKey}=5\n[features]\nmulti_agent_v2=false\n`;
  writeFileSync(join(other.directory, 'config.toml'), independent);
  const contents = readFileSync(join(copied.directory, 'config.toml'), 'utf8'), settings = parse(contents);
  assert.deepEqual(JSON.parse(JSON.stringify(settings)), { model: 'fixture-model', agents, features: { multi_agent: false, multi_agent_v2: { enabled: true, max_concurrent_threads_per_session: 17 } } });
  assert.equal(readFileSync(join(imported.directory, 'config.toml'), 'utf8'), contents);
  assert.equal(existsSync(join(copied.directory, 'auth.json')), false); assert.equal(existsSync(join(copied.directory, 'agents')), false);
  assert.equal(readFileSync(source, 'utf8'), original);
  writeFileSync(source, `[agents]\n${limitKey}=29\n`);
  for (const account of [imported, copied, other]) c.store.commitAccount(account, { ...account, auth: 'connected', subscription: true });
  for (const account of [copied, other, imported]) await c.invoke({ type: 'terminal.select', id: account.id });
  await c.shutdown();
  const restarted = new Controller(home, data, host, () => {}); t.after(() => restarted.devices.close());
  assert.equal(restarted.snapshot().active.codex, imported.id);
  for (const account of [other, copied]) await restarted.invoke({ type: 'terminal.select', id: account.id });
  assert.equal(readFileSync(join(copied.directory, 'config.toml'), 'utf8'), contents);
  assert.equal(readFileSync(join(imported.directory, 'config.toml'), 'utf8'), contents);
  assert.equal(readFileSync(join(other.directory, 'config.toml'), 'utf8'), independent);
  assert.equal(readFileSync(source, 'utf8'), `[agents]\n${limitKey}=29\n`);
  assert.equal(readFileSync(join(home, '.codex/auth.json'), 'utf8'), 'auth-sentinel');
  await restarted.shutdown();
});

test('Codex agent limits and multi-agent toggles are portable settings without importing role layers', async t => {
  const home = temporary(t), c = new Controller(home, join(home, '.swapdesk'), host, () => {}); t.after(() => c.devices.close());
  mkdirSync(join(home, '.codex')); const source = join(home, '.codex/config.toml');
  writeFileSync(source, '[agents]\nmax_threads=13\n');
  const agentsOnly = await c.invoke({ type: 'account.add', provider: 'codex', name: 'Agent limits', settingsSource: 'default' }) as Account;
  assert.deepEqual(JSON.parse(JSON.stringify(parse(readFileSync(join(agentsOnly.directory, 'config.toml'), 'utf8')))), { agents: { max_threads: 13 } });
  for (const enabled of [true, false]) {
    writeFileSync(source, `[features]\nmulti_agent=${enabled}\nmulti_agent_v2=${enabled}\n`);
    const a = await c.invoke({ type: 'account.add', provider: 'codex', name: 'Agent toggles', settingsSource: 'default' }) as Account;
    assert.deepEqual(JSON.parse(JSON.stringify(parse(readFileSync(join(a.directory, 'config.toml'), 'utf8')))), { features: { multi_agent: enabled, multi_agent_v2: enabled }, agents: { max_concurrent_threads_per_session: 13 } });
  }
  for (const contents of ['', 'message_board_remote={url="private-endpoint",bearer_token="credential-sentinel"}\n']) {
    writeFileSync(source, `[features.multi_agent_v2]\n${contents}`);
    const a = await c.invoke({ type: 'account.add', provider: 'codex', name: 'Agent feature table', settingsSource: 'default' }) as Account;
    assert.deepEqual(JSON.parse(JSON.stringify(parse(readFileSync(join(a.directory, 'config.toml'), 'utf8')))), { features: { multi_agent_v2: {} }, agents: { max_concurrent_threads_per_session: 13 } });
  }
  const roleOnly = '[agents.private]\ndescription="private role"\nconfig_file="agents/private.toml"\n'; writeFileSync(source, roleOnly);
  const roles = await c.invoke({ type: 'account.add', provider: 'codex', name: 'Role only', settingsSource: 'default' }) as CommandResult<{ type: 'account.add' } & Command>;
  assert.equal(roles.settingsMissing, true);
  assert.equal(readFileSync(source, 'utf8'), roleOnly);
  assert.doesNotMatch(readFileSync(join(roles.directory, 'config.toml'), 'utf8'), /private/);
  await c.shutdown();
});

test('Claude import preserves permission and statusline settings and excludes env, hooks, login and trust', async t => {
  const home = temporary(t), c = new Controller(home, join(home, '.swapdesk'), host, () => {});
  mkdirSync(join(home, '.claude'));
  const settings = { model: 'haiku', permissions: { defaultMode: 'acceptEdits', allow: ['Read'], deny: ['Bash(rm:*)'], ask: ['Write'] }, sandbox: { enabled: true }, statusLine: { type: 'command', command: 'status-script' }, outputStyle: 'Learning', theme: 'light', env: { ANTHROPIC_AUTH_TOKEN: 'private' }, hooks: { Stop: [] } };
  const original = JSON.stringify(settings);
  writeFileSync(join(home, '.claude/settings.json'), original);
  writeFileSync(join(home, '.claude.json'), '{"oauthAccount":{"emailAddress":"private"},"hasAcceptedDangerousMode":true,"theme":"dark"}');
  const a = await c.invoke({ type: 'account.add', provider: 'claude', name: 'Claude', settingsSource: 'default' }) as Account;
  assert.deepEqual(JSON.parse(readFileSync(join(a.directory, 'settings.json'), 'utf8')), { model: 'haiku', permissions: settings.permissions, sandbox: settings.sandbox, statusLine: settings.statusLine, outputStyle: 'Learning', theme: 'light' });
  assert.equal(readFileSync(join(home, '.claude/settings.json'), 'utf8'), original);
  assert.equal(existsSync(join(a.directory, '.claude.json')), false);
  await assert.rejects(c.invoke({ type: 'account.add', provider: 'codex', name: 'Mismatch', settingsSource: a.id }), /같은 서비스/);
  await assert.rejects(c.invoke({ type: 'account.add', provider: 'claude', name: 'Default', settingsSource: 'default', existing: true }), /기본 폴더 연결/);
});

test('new Codex accounts import native permission profiles and proxy enforcement without activating unused legacy profiles', async t => {
  const home = temporary(t), c = new Controller(home, join(home, '.swapdesk'), host, () => {});
  mkdirSync(join(home, '.codex')); const source = join(home, '.codex/config.toml');
  for (const permission of [':read-only', ':workspace', ':danger-full-access']) {
    const original = `model="fixture-model"\napproval_policy="never"\ndefault_permissions="${permission}"\n[profiles.unused]\napproval_policy="on-request"\nsandbox_mode="read-only"\n`;
    writeFileSync(source, original);
    const a = await c.invoke({ type: 'account.add', provider: 'codex', name: 'Native permissions', settingsSource: 'default' }) as Account;
    assert.deepEqual(JSON.parse(JSON.stringify(parse(readFileSync(join(a.directory, 'config.toml'), 'utf8')))), { model: 'fixture-model', approval_policy: 'never', default_permissions: permission });
    assert.equal(readFileSync(source, 'utf8'), original);
  }
  const original = 'approval_policy="on-request"\ndefault_permissions="edit"\n[permissions.base]\nextends=":workspace"\n[permissions.base.filesystem.":workspace_roots"]\n"**/*.env"="deny"\n[permissions.edit]\nextends="base"\n[permissions.edit.workspace_roots]\n"~/code/shared"=true\n[permissions.edit.network]\nenabled=true\n[permissions.edit.network.domains]\n"example.test"="allow"\n[features]\nnetwork_proxy=true\nunrelated_feature=true\n[mcp_servers.private]\nurl="auth-sentinel"\n';
  writeFileSync(source, original);
  const a = await c.invoke({ type: 'account.add', provider: 'codex', name: 'Custom permissions', settingsSource: 'default' }) as Account;
  const copied = parse(readFileSync(join(a.directory, 'config.toml'), 'utf8'));
  assert.deepEqual(copied.permissions, parse(original).permissions); assert.equal(copied.default_permissions, 'edit');
  assert.deepEqual(JSON.parse(JSON.stringify(copied.features)), { network_proxy: true }); assert.equal(copied.mcp_servers, undefined);
  assert.equal(readFileSync(source, 'utf8'), original);
  const text = readFileSync(join(a.directory, 'config.toml'), 'utf8');
  writeFileSync(source, 'default_permissions=":read-only"'); assert.equal(readFileSync(join(a.directory, 'config.toml'), 'utf8'), text);
});

for (const provider of ['claude', 'codex'] as const) test(`importing from a default ${provider} folder without settings registers the account and reports it`, async t => {
  let c: Controller;
  const home = temporary(t, () => c.shutdown());
  c = new Controller(home, join(home, '.swapdesk'), host, () => {});
  const folder = join(home, `.${provider}`), file = join(folder, provider === 'claude' ? 'settings.json' : 'config.toml');
  const add = async (name: string) => {
    const command = { type: 'account.add' as const, provider, name, settingsSource: 'default' };
    return unwrapCommandResult(command, { ok: true, value: JSON.parse(JSON.stringify(await c.invoke(command))) });
  };
  for (const [name, prepare] of [
    ['No folder', () => {}], ['No file', () => mkdirSync(folder, { recursive: true })],
    ['Nothing to copy', () => writeFileSync(file, provider === 'claude' ? '{"env":{"TOKEN":"secret"}}' : '[mcp_servers.private]\nurl="secret"')],
  ] as const) {
    prepare();
    const account = await add(name);
    assert.equal(account.settingsMissing, true, name);
    assert.ok(c.store.state.accounts.some(item => item.id === account.id && !('settingsMissing' in item)));
    assert.equal(existsSync(join(account.directory, basename(file))), false);
  }
  writeFileSync(file, provider === 'claude' ? '{"model":"opus"}' : 'model="gpt-6"');
  assert.equal((await add('Copied')).settingsMissing, undefined);
  const count = c.store.state.accounts.length;
  chmodSync(file, 0);
  await assert.rejects(add('Unreadable'), (error: Error) => error.message.includes(file) && /권한/.test(error.message) && !/EACCES/.test(error.message));
  chmodSync(file, 0o600); unlinkSync(file); symlinkSync(join(home, 'gone'), file);
  await assert.rejects(add('Broken link'));
  assert.equal(c.store.state.accounts.length, count);
});

test('a permission import from a folder without settings says there is nothing to import', async t => {
  let c: Controller;
  const home = temporary(t, () => c.shutdown());
  c = new Controller(home, join(home, '.swapdesk'), host, () => {});
  const account = await c.invoke({ type: 'account.add', provider: 'claude', name: 'Target' }) as Account;
  for (const prepare of [() => {}, () => mkdirSync(join(home, '.claude'), { recursive: true }), () => writeFileSync(join(home, '.claude/settings.json'), '{"model":"opus"}')]) {
    prepare();
    await assert.rejects(c.invoke({ type: 'account.permissions.preview', id: account.id, source: 'default' }), /가져올 실행 권한 설정이 없습니다/);
  }
});

test('corrupt and unsupported imports leave no profile or directory behind', async t => {
  const home = temporary(t), c = new Controller(home, join(home, '.swapdesk'), host, () => {});
  mkdirSync(join(home, '.codex'));
  for (const text of ['private-token="unterminated', 'profile="special"', 'model_provider="custom"']) {
    writeFileSync(join(home, '.codex/config.toml'), text);
    await assert.rejects(c.invoke({ type: 'account.add', provider: 'codex', name: 'Failed', settingsSource: 'default' }), e => e instanceof Error && !e.message.includes('private-token'));
    assert.equal(c.store.state.accounts.length, 0); assert.equal(existsSync(join(home, '.codex-failed')), false);
  }
});

test('explicit permission changes replace modern policy only after preview and preserve unrelated feature settings', async t => {
  let c: Controller;
  const home = temporary(t, () => c?.shutdown());
  c = new Controller(home, join(home, '.swapdesk'), host, () => {});
  mkdirSync(join(home, '.codex')); const source = join(home, '.codex/config.toml');
  writeFileSync(source, 'approval_policy="never"\ndefault_permissions=":danger-full-access"\n[agents]\nmax_threads=4\n[features]\nnetwork_proxy=false\nmulti_agent=false\n[features.multi_agent_v2]\nenabled=false\nmax_concurrent_threads_per_session=7\n');
  const a = await c.invoke({ type: 'account.add', provider: 'codex', name: 'Explicit changes' }) as Account;
  const path = join(a.directory, 'config.toml'), original = 'model="keep-model"\nsandbox_mode="read-only"\ndefault_permissions="old"\n[permissions.old]\nextends=":read-only"\n[agents]\nmax_threads=19\n[features]\nnetwork_proxy=true\nunrelated_feature=true\nmulti_agent=true\n[features.multi_agent_v2]\nenabled=true\nmax_concurrent_threads_per_session=23\n[profiles.unused]\nmodel="keep-unused"\n';
  writeFileSync(path, original);
  const preview = await c.invoke({ type: 'account.permissions.preview', id: a.id, source: 'default' }) as PermissionPreview;
  assert.ok(preview.summary.some(line => line.includes(':danger-full-access')));
  assert.equal(readFileSync(path, 'utf8'), original);
  await c.invoke({ type: 'account.permissions.apply', id: a.id, source: 'default', revision: preview.revision });
  const result = parse(readFileSync(path, 'utf8'));
  assert.equal(result.default_permissions, ':danger-full-access'); assert.equal(result.sandbox_mode, undefined); assert.equal(result.permissions, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(result.features)), { network_proxy: false, unrelated_feature: true, multi_agent: true, multi_agent_v2: { enabled: true, max_concurrent_threads_per_session: 23 } });
  assert.deepEqual(JSON.parse(JSON.stringify(result.agents)), { max_threads: 19 });
  assert.deepEqual(result.profiles, parse(original).profiles); assert.equal(result.model, 'keep-model');
  const backup = readdirSync(a.directory).find(name => name.startsWith('config.toml.swapdesk-backup-'))!;
  assert.equal(readFileSync(join(a.directory, backup), 'utf8'), original);
});

test('editing permissions requires a fresh preview, preserves unrelated settings, and backs up the old file', async t => {
  let c: Controller;
  const home = temporary(t, () => c?.shutdown());
  c = new Controller(home, join(home, '.swapdesk'), host, () => {});
  mkdirSync(join(home, '.codex')); const source = join(home, '.codex/config.toml');
  writeFileSync(source, 'approval_policy="never"\nsandbox_mode="danger-full-access"\nmodel="do-not-copy"');
  const a = await c.invoke({ type: 'account.add', provider: 'codex', name: 'Existing' }) as Account;
  const path = join(a.directory, 'config.toml'), original = '# edited by hand\r\nmodel="keep-model"\r\napproval_policy="never" # review\r\n[tui]\r\nstatus_line=[]\r\n';
  writeFileSync(path, original); writeFileSync(join(a.directory, 'auth.json'), 'auth-sentinel');
  const preview = await c.invoke({ type: 'account.permissions.preview', id: a.id, source: 'default' }) as PermissionPreview;
  assert.deepEqual(preview.summary, ['명령 승인: never', '샌드박스: danger-full-access']);
  assert.equal(readFileSync(path, 'utf8'), original);
  writeFileSync(source, 'approval_policy="on-request"');
  await assert.rejects(c.invoke({ type: 'account.permissions.apply', id: a.id, source: 'default', revision: preview.revision }), /변경되었습니다/);
  assert.equal(readFileSync(path, 'utf8'), original);
  const next = await c.invoke({ type: 'account.permissions.preview', id: a.id, source: 'default' }) as PermissionPreview;
  await c.invoke({ type: 'account.permissions.apply', id: a.id, source: 'default', revision: next.revision });
  const result = parse(readFileSync(path, 'utf8')); assert.equal(result.model, 'keep-model'); assert.equal(result.approval_policy, 'on-request');
  assert.equal(readFileSync(path, 'utf8'), original.replace('"never"', '"on-request"'));
  const backup = readdirSync(a.directory).find(name => name.startsWith('config.toml.swapdesk-backup-'))!;
  assert.equal(readFileSync(join(a.directory, backup), 'utf8'), original);
  assert.equal(readFileSync(join(a.directory, 'auth.json'), 'utf8'), 'auth-sentinel');
  const same = profilePermissionChange('codex', join(home, '.codex'), a.directory);
  const inode = statSync(path).ino;
  let scopeChanged = false;
  same.apply(same.preview.revision, () => { scopeChanged = true; });
  assert.ok(scopeChanged);
  assert.equal(statSync(path).ino, inode);
  assert.deepEqual(readdirSync(a.directory).filter(name => name.startsWith('config.toml.swapdesk-backup-')), [backup]);
  const pending = profilePermissionChange('codex', join(home, '.codex'), a.directory);
  writeFileSync(path, 'model="concurrent-edit"');
  assert.throws(() => pending.apply(pending.preview.revision, () => { scopeChanged = false; }), /변경/);
  assert.ok(scopeChanged);
  unlinkSync(path); symlinkSync(source, path);
  assert.throws(() => profilePermissionChange('codex', join(home, '.codex'), a.directory), (error: Error) => error.message.includes(path) && error.message.includes('링크'));
});

test('Claude manual permission import changes only permissions and sandbox', t => {
  const home = temporary(t), source = join(home, '.claude'), destination = join(home, '.claude-work');
  mkdirSync(source); mkdirSync(destination);
  writeFileSync(join(source, 'settings.json'), JSON.stringify({ permissions: { defaultMode: 'acceptEdits', allow: ['Read'] }, sandbox: { enabled: true }, model: 'ignore-model' }));
  const path = join(destination, 'settings.json');
  writeFileSync(path, JSON.stringify({ model: 'keep-model', statusLine: { type: 'command', command: 'keep-command' }, permissions: { deny: ['Bash'] } }));
  const change = profilePermissionChange('claude', source, destination); change.apply(change.preview.revision);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { model: 'keep-model', statusLine: { type: 'command', command: 'keep-command' }, permissions: { defaultMode: 'acceptEdits', allow: ['Read'] }, sandbox: { enabled: true } });
});

test('explicit profile reconnect pins folder and registry and requires the original login identity', async t => {
  const home = temporary(t), data = join(home, '.swapdesk'), c = new Controller(home, data, host, () => {});
  const a = await c.invoke({ type: 'account.add', provider: 'codex', name: 'Reconnect' }) as Account;
  a.identity = 'original-account'; a.email = 'original@example.test';
  const roots = new ProfileRoots(home, data, join(process.cwd(), 'dist-electron/launcher.cjs'));
  renameSync(a.directory, a.directory + '-preserved'); mkdirSync(a.directory);
  const auth = join(a.directory, 'auth.json'); writeFileSync(auth, 'provider-owned-sentinel');
  assert.throws(() => roots.verify(a, [a]), /폴더가 변경/);
  const preview = roots.inspectRebind(a, [a]), registry = join(data, 'profile-roots.json'), saved = readFileSync(registry);
  assert.throws(() => roots.rebind([{ account: a, revision: preview.revision, identity: { connected: true, identity: 'different-account', email: a.email } }], [a]), /일치하지/);
  assert.deepEqual(readFileSync(registry), saved);
  roots.rebind([{ account: a, revision: preview.revision, identity: { connected: true, identity: a.identity, email: a.email } }], [a]);
  assert.equal(roots.verify(a, [a]).path, preview.root.path); assert.equal(readFileSync(auth, 'utf8'), 'provider-owned-sentinel');
  renameSync(a.directory, a.directory + '-second-preserved'); mkdirSync(a.directory);
  assert.throws(() => roots.rebind([{ account: a, revision: preview.revision, identity: { connected: true, identity: a.identity, email: a.email } }], [a]), /변경/);
  symlinkSync(a.directory, join(home, '.codex-other'));
  assert.throws(() => roots.inspectRebind(a, [{ ...a, id: '00000000-0000-4000-8000-000000000001', directory: join(home, '.codex-other') }, a]), /같은 계정 폴더/);
  assert.equal(readFileSync(join(a.directory + '-second-preserved', 'auth.json'), 'utf8'), 'provider-owned-sentinel');
});

for (const first of ['target', 'peer', 'import']) test(`explicit permissions stay local and return to shared defaults after ${first} was synced first`, async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-profile-test-'))), c = new Controller(home, join(home, '.swapdesk'), host, () => {});
  t.after(async () => { try { await c.shutdown(); } finally { rmSync(home, { recursive: true, force: true }); } });
  const add = (name: string) => c.invoke({ type: 'account.add', provider: 'codex', name }) as Promise<Account>;
  const a = await add('Target'), b = await add('Peer');
  const file = (a: Account) => join(a.directory, 'config.toml');
  const read = (a: Account) => parse(readFileSync(file(a), 'utf8'));
  const common = 'approval_policy="on-request"\n[features]\nnetwork_proxy=true\nmulti_agent=true\n';
  writeFileSync(file(a), common); writeFileSync(file(b), common);
  writeFileSync(join(home, '.codex/config.toml'), 'approval_policy="never"\n[features]\nnetwork_proxy=false\n');
  const selected = first === 'target' ? a : b, root = directoryIdentity((await c.workspace.prepare(selected)).directory);
  const verify = c.profileRoots.accessBatch([a,b]);
  if (first !== 'import') c.workspace.settings.sync([selected], selected, verify, root);
  const apply = async (source: string) => {
    const preview = await c.invoke({ type: 'account.permissions.preview', id: a.id, source }) as PermissionPreview;
    await c.invoke({ type: 'account.permissions.apply', id: a.id, source, revision: preview.revision });
  };
  await apply('default');
  if (first === 'import') c.workspace.settings.sync([a], a, verify, root);
  c.workspace.settings.sync([a,b], a, verify, root);
  writeFileSync(file(a), readFileSync(file(a), 'utf8').replace(/multi_agent\s*=\s*true/, 'multi_agent=false'));
  c.workspace.settings.sync([a,b], a, verify, root);
  assert.equal((read(b).features as any).multi_agent, false);
  assert.equal(read(a).approval_policy, 'never'); assert.equal(read(b).approval_policy, 'on-request');
  assert.equal((read(a).features as any).network_proxy, false); assert.equal((read(b).features as any).network_proxy, true);
  assert.ok(c.workspace.settings.localAccounts().permissions.has(a.id));
  await apply('shared');
  c.workspace.settings.sync([a,b], a, verify, root);
  assert.equal(read(a).approval_policy, 'on-request'); assert.equal((read(a).features as any).network_proxy, true);
  assert.equal((read(a).features as any).multi_agent, false);
  assert.ok(!c.workspace.settings.localAccounts().permissions.has(a.id));
});

test('copied profile rebind requires explicit approval of the restored workspace backup and refuses stale copies', async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-profile-test-'))), c = new Controller(home, join(home, '.swapdesk'), host, () => {});
  t.after(async () => { try { await c.shutdown(); } finally { rmSync(home, { recursive: true, force: true }); } });
  const a = await c.invoke({ type: 'account.add', provider: 'codex', name: 'Restore' }) as Account;
  a.identity = 'synthetic-account';
  const work = await c.workspace.prepare(a);
  const retained = join(a.directory, '.swapdesk-workspace-originals-' + a.id, 'agents');
  mkdirSync(retained, { recursive: true });
  writeFileSync(join(retained, 'example.md'), 'old');
  writeFileSync(join(work.directory, 'agents/example.md'), 'shared');
  renameSync(a.directory, a.directory + '-old');
  cpSync(a.directory + '-old', a.directory, { recursive: true, verbatimSymlinks: true });
  t.mock.method(Providers.prototype, 'readRebindIdentity', async () => ({ connected: true, email: null, identity: a.identity, subscription: true, plan: 'demo' }));
  t.mock.method(c, 'refresh', async () => {});
  const inspect = async () => {
    const command = { type: 'account.reconnect.preview', id: a.id } as const;
    return unwrapCommandResult(command, { ok: true, value: await c.invoke(command) }) as ProfileReconnect;
  };
  const preview = await inspect(); assert.equal(preview.backup?.files, 1); assert.equal(preview.backup?.differences, 1);
  const apply = (revision: string, acceptBackup = false) => c.invoke({ type: 'account.reconnect.apply', id: a.id, revision, acceptBackup });
  await assert.rejects(apply(preview.revision), /보관본/);
  writeFileSync(join(retained, 'example.md'), 'new');
  await assert.rejects(apply(preview.revision, true), /변경/);
  await apply((await inspect()).revision, true);
  assert.equal((await c.workspace.prepare(a)).directory, work.directory);
  assert.equal(readFileSync(join(retained, 'example.md'), 'utf8'), 'new');
  assert.equal(readFileSync(join(work.directory, 'agents/example.md'), 'utf8'), 'shared');
  assert.equal((await c.workspace.inspectDetach([a])).linkedAccounts, 1);
});
