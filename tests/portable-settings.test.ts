import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from 'smol-toml';
import { SharedProfileSettings } from '../electron/shared-profile-settings';
import { SharedSkills } from '../electron/shared-skills';
import { SharedWorkspace } from '../electron/shared-workspace';
import { directoryIdentity } from '../electron/file-publication';
import { account, profileGuard, temporary } from './helpers';

let nativeRoot: string, entry: string;
before(() => {
  nativeRoot = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-portable-native-')));
  mkdirSync(join(nativeRoot, 'native')); entry = join(nativeRoot, 'launcher.cjs');
  const compiled = spawnSync('clang', [resolve('native/file-publication.c'), '-o', join(nativeRoot, 'native/file-publication')], { encoding: 'utf8' });
  assert.equal(compiled.status, 0, compiled.stderr);
  copyFileSync(resolve('dist-electron/native/terminal-files'), join(nativeRoot, 'native/terminal-files'));
  copyFileSync(resolve('dist-electron/conversation-worker.cjs'), join(nativeRoot, 'conversation-worker.cjs'));
});
after(() => rmSync(nativeRoot, { recursive: true, force: true }));
const write = (path: string, contents: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, contents); };

test('native detach keeps latest settings and private hooks while persisting portable Codex Goal storage', t => {
  const home = realpathSync(temporary(t)), directory = join(home, '.swapdesk'); mkdirSync(directory);
  const claude = account(home), codex = account(home, { provider: 'codex' }), target = join(home, '.codex/portable'); mkdirSync(target, { recursive: true });
  const claudeSettings = JSON.stringify({ theme: 'dark', statusLine: { command: `my-statusline ${join(dirname(entry), 'user-custom.cjs')}` }, hooks: { PreToolUse: [{ hooks: [{ type: 'http', url: 'https://private.invalid', headers: { Authorization: 'synthetic-local-only' } }] }] }, env: { PRIVATE: 'local' } });
  write(join(claude.directory, 'settings.json'), claudeSettings);
  write(join(codex.directory, 'config.toml'), 'model="latest-user-model"\n[agents]\nmax_depth=7\n[mcp_servers.private]\ncommand="local-server"\nenv={TOKEN="synthetic-codex-local"}\n');
  write(join(codex.directory, 'auth.json'), 'AUTH_UNCHANGED');
  const auth = lstatSync(join(codex.directory, 'auth.json'));
  const owner = new SharedProfileSettings(directory, entry), profiles = [claude, codex], guard = (p: { directory: string }) => directoryIdentity(p.directory);
  const prepared = owner.prepareDetach(profiles, { codex: target }, guard); assert.deepEqual(prepared.warnings, [{ accountId: claude.id, field: 'statusLine' }]); prepared.verify(); prepared.apply(); prepared.apply();
  assert.equal(readFileSync(join(claude.directory, 'settings.json'), 'utf8'), claudeSettings);
  const result = parse(readFileSync(join(codex.directory, 'config.toml'), 'utf8'));
  assert.equal(result.sqlite_home, target); assert.equal(result.model, 'latest-user-model');
  assert.equal((result.agents as any).max_depth, 7); assert.equal((result.mcp_servers as any).private.env.TOKEN, 'synthetic-codex-local');
  assert.equal(readFileSync(join(codex.directory, 'auth.json'), 'utf8'), 'AUTH_UNCHANGED'); assert.equal(lstatSync(join(codex.directory, 'auth.json')).ino, auth.ino);
  owner.prepareDetach(profiles, { codex: target }, guard).apply();
});

test('native detach refuses custom Goal paths and settings edits after preflight', t => {
  const home = realpathSync(temporary(t)), directory = join(home, '.swapdesk'); mkdirSync(directory);
  const a = account(home, { provider: 'codex' }), path = join(a.directory, 'config.toml'), target = join(home, '.codex/portable'); mkdirSync(target, { recursive: true });
  const owner = new SharedProfileSettings(directory, entry), guard = (p: { directory: string }) => directoryIdentity(p.directory);
  write(path, 'sqlite_home="/custom-user-storage"\nmodel="keep"\n');
  assert.throws(() => owner.prepareDetach([a], { codex: target }, guard), /sqlite_home/);
  write(path, 'model="preflight"\n'); const plan = owner.prepareDetach([a], { codex: target }, guard);
  write(path, 'model="changed-after-preflight"\n'); assert.throws(() => plan.apply(), /변경/);
  assert.equal(parse(readFileSync(path, 'utf8')).model, 'changed-after-preflight');
});

test('native detach rejects a redirected provider root without touching config', t => {
  const home = realpathSync(temporary(t)), directory = join(home, '.swapdesk'); mkdirSync(directory);
  const a = account(home, { provider: 'codex' }), path = join(a.directory, 'config.toml'), target = join(home, '.codex/portable'), foreign = join(home, 'foreign');
  mkdirSync(dirname(target)); mkdirSync(foreign); symlinkSync(foreign, target); write(path, 'model="keep"\n');
  const plan = new SharedProfileSettings(directory, entry).prepareDetach([a], { codex: target }, p => directoryIdentity(p.directory));
  assert.throws(() => plan.apply(), /폴더|변경/); assert.equal(readFileSync(path, 'utf8'), 'model="keep"\n');
});

test('skill detach shares one current portable copy and preserves original profile backups after app-data removal', async t => {
  const home = realpathSync(temporary(t)), directory = join(home, '.swapdesk'), a = account(home), b = account(home), source = join(home, '.claude/skills'), target = join(home, '.claude/portable');
  write(join(source, 'common/SKILL.md'), 'v1'); write(join(a.directory, 'skills/private/SKILL.md'), 'original-private');
  const manager = new SharedSkills(home, directory, p => directoryIdentity(p.directory)); t.after(() => manager.shutdown()); manager.sync([a,b], true);
  write(join(source, 'common/SKILL.md'), 'latest'); write(join(source, 'new/SKILL.md'), 'new');
  const external = join(home, 'external-skill'); write(join(external, 'SKILL.md'), 'external-materialized'); symlinkSync(external, join(source, 'external'));
  const plan = manager.prepareDetach([a,b], { claude: target }, entry); plan.verify(); mkdirSync(target); plan.apply(); plan.apply();
  assert.equal(realpathSync(join(a.directory, 'skills')), join(target, 'skills')); assert.equal(realpathSync(join(b.directory, 'skills')), join(target, 'skills'));
  assert.equal(lstatSync(join(a.directory, 'skills/common/SKILL.md')).ino, lstatSync(join(b.directory, 'skills/common/SKILL.md')).ino);
  assert.equal(readFileSync(join(a.directory, 'skills/common/SKILL.md'), 'utf8'), 'latest'); assert.ok(!lstatSync(join(target, 'skills/external')).isSymbolicLink());
  assert.equal(readFileSync(join(a.directory, `skills.swapdesk-backup-${a.id}/private/SKILL.md`), 'utf8'), 'original-private');
  await manager.shutdown(); rmSync(directory, { recursive: true }); rmSync(source, { recursive: true }); rmSync(external, { recursive: true });
  assert.equal(readFileSync(join(a.directory, 'skills/new/SKILL.md'), 'utf8'), 'new'); assert.equal(readFileSync(join(b.directory, 'skills/external/SKILL.md'), 'utf8'), 'external-materialized');
});

test('skill detach detects source changes and refuses a conflicting portable target before touching links', async t => {
  const home = realpathSync(temporary(t)), directory = join(home, '.swapdesk'), a = account(home), source = join(home, '.claude/skills'), target = join(home, '.claude/portable');
  write(join(source, 'common/SKILL.md'), 'first');
  const manager = new SharedSkills(home, directory, p => directoryIdentity(p.directory)); t.after(() => manager.shutdown()); manager.sync([a], true);
  const plan = manager.prepareDetach([a], { claude: target }, entry); write(join(source, 'common/SKILL.md'), 'new');
  mkdirSync(target); assert.throws(() => plan.apply(), /변경/); assert.equal(realpathSync(join(a.directory, 'skills')), source);
  write(join(target, 'skills/common/SKILL.md'), 'foreign'); assert.throws(() => manager.prepareDetach([a], { claude: target }, entry), /다릅니다/);
  assert.equal(readFileSync(join(target, 'skills/common/SKILL.md'), 'utf8'), 'foreign');
});

test('skill detach ignores Finder window settings in the source and portable target', async t => {
  const home = realpathSync(temporary(t)), directory = join(home, '.swapdesk'), a = account(home), source = join(home, '.claude/skills'), target = join(home, '.claude/portable');
  write(join(source, 'common/SKILL.md'), 'same'); write(join(target, 'skills/common/SKILL.md'), 'same');
  write(join(source, '.DS_Store'), 'window A'); write(join(target, 'skills/.DS_Store'), 'window B');
  const manager = new SharedSkills(home, directory, p => directoryIdentity(p.directory)); t.after(() => manager.shutdown()); manager.sync([a], true);
  const plan = manager.prepareDetach([a], { claude: target }, entry); write(join(source, '.DS_Store'), 'reopened in Finder'); plan.apply();
  assert.equal(realpathSync(join(a.directory, 'skills')), join(target, 'skills'));
  assert.equal(readFileSync(join(target, 'skills/.DS_Store'), 'utf8'), 'window B');
});

test('skill detach keeps a link that leads nowhere or back into its own folder as the same link', async t => {
  const home = realpathSync(temporary(t)), directory = join(home, '.swapdesk'), a = account(home), source = join(home, '.claude/skills'), target = join(home, '.claude/portable');
  const repo = join(home, 'repo'), links = { gone: join(home, 'deleted-repo'), self: 'self', 'good/ref.md': 'missing.md', 'linked/node_modules/linked': '..' };
  write(join(source, 'good/SKILL.md'), 'good'); write(join(repo, 'SKILL.md'), 'linked'); mkdirSync(join(repo, 'node_modules')); symlinkSync(repo, join(source, 'linked'));
  for (const [path, to] of Object.entries(links)) symlinkSync(to, join(source, path));
  const manager = new SharedSkills(home, directory, p => directoryIdentity(p.directory)); t.after(() => manager.shutdown()); manager.sync([a], true);
  assert.deepEqual((await manager.refreshStatus([a])).map(({ status, error }) => [status, error]), [['shared', undefined]]);
  const plan = manager.prepareDetach([a], { claude: target }, entry); plan.verify(); mkdirSync(target); plan.apply(); plan.apply();
  assert.equal(realpathSync(join(a.directory, 'skills')), join(target, 'skills'));
  for (const [path, to] of Object.entries(links)) assert.equal(readlinkSync(join(target, 'skills', path)), to, path);
  assert.equal(readFileSync(join(a.directory, 'skills/linked/SKILL.md'), 'utf8'), 'linked'); assert.equal(readFileSync(join(a.directory, 'skills/good/SKILL.md'), 'utf8'), 'good');
  // Another link with the same name in the target is not replaced.
  const other = join(home, '.claude/other'); mkdirSync(join(other, 'skills'), { recursive: true }); symlinkSync('elsewhere', join(other, 'skills/gone'));
  assert.throws(() => manager.prepareDetach([a], { claude: other }, entry), /다릅니다|변경/); assert.equal(readlinkSync(join(other, 'skills/gone')), 'elsewhere');
});

test('skill source relocation during workspace detach is verified by inode and content', async t => {
  const home = realpathSync(temporary(t)), directory = join(home, '.swapdesk'), a = account(home), shared = join(directory, 'workspaces/claude'), source = join(home, '.claude/skills'), target = join(home, '.claude/portable');
  write(join(shared, 'nested-skills/common/SKILL.md'), 'latest'); mkdirSync(dirname(source), { recursive: true }); symlinkSync(join(shared, 'nested-skills'), source);
  const manager = new SharedSkills(home, directory, p => directoryIdentity(p.directory)); t.after(() => manager.shutdown()); manager.sync([a], true);
  const descriptor = { id: a.id, provider: a.provider, directory: a.directory };
  const plan = manager.prepareDetach([descriptor], { claude: target }, entry, p => directoryIdentity(p.directory), (_provider, path) => directoryIdentity(path)); plan.verify(); renameSync(shared, target); plan.apply(); plan.apply();
  assert.equal(readFileSync(join(a.directory, 'skills/common/SKILL.md'), 'utf8'), 'latest');
  assert.equal(realpathSync(join(a.directory, 'skills')), join(target, 'skills')); assert.equal(existsSync(join(shared, 'nested-skills')), false);
  assert.equal(realpathSync(source), join(target, 'skills')); assert.equal(readFileSync(join(source, 'common/SKILL.md'), 'utf8'), 'latest');
});

test('skills-only profiles retain native sharing while app-data sources without portable roots block detach', async t => {
  const home = realpathSync(temporary(t)), directory = join(home, '.swapdesk'), a = account(home), source = join(home, '.claude/skills');
  write(join(source, 'common/SKILL.md'), 'native-current');
  const manager = new SharedSkills(home, directory, p => directoryIdentity(p.directory)); t.after(() => manager.shutdown()); manager.sync([a], true);
  const native = manager.prepareDetach([a], {}, entry); native.verify(); native.apply();
  assert.equal(realpathSync(join(a.directory, 'skills')), source); assert.equal(readFileSync(join(a.directory, 'skills/common/SKILL.md'), 'utf8'), 'native-current');
  const appSource = join(directory, 'app-skills'); renameSync(source, appSource); symlinkSync(appSource, source);
  assert.throws(() => manager.prepareDetach([a], {}, entry), /스킬 연결/);
  assert.equal(realpathSync(join(a.directory, 'skills')), appSource); assert.equal(readFileSync(join(appSource, 'common/SKILL.md'), 'utf8'), 'native-current');
});

test('fresh skill preparation resumes a journal-proven workspace move interrupted before finalization', async t => {
  const home = realpathSync(temporary(t)), directory = join(home, '.swapdesk'), a = account(home), accounts = [a], guard = profileGuard(home, directory, () => accounts);
  const workspace = new SharedWorkspace(home, directory, entry, guard); t.after(() => workspace.close());
  const shared = await workspace.prepare(a), source = join(home, '.claude/skills');
  write(join(shared.directory, 'nested-skills/current/SKILL.md'), 'latest-before-interruption'); mkdirSync(dirname(source), { recursive: true }); symlinkSync(join(shared.directory, 'nested-skills'), source);
  const skills = new SharedSkills(home, directory, guard); t.after(() => skills.shutdown()); skills.sync(accounts, true);
  const inspection = await workspace.inspectDetach(accounts), portable = inspection.portableRoots[0].directory;
  skills.prepareDetach(accounts, { claude: portable }, entry, profile => workspace.verifyDetachProfile(profile, accounts), (provider, path) => workspace.verifyPortableRoot(provider, path)).verify();
  await assert.rejects(workspace.detach(accounts, inspection.revision, () => { throw new Error('interrupted-before-skills-finalization'); }), /interrupted/);
  await workspace.close(); await skills.shutdown();
  assert.equal(existsSync(source), false); assert.ok(lstatSync(source).isSymbolicLink());
  const freshWorkspace = new SharedWorkspace(home, directory, entry, guard), freshSkills = new SharedSkills(home, directory, guard);
  t.after(async () => { await freshSkills.shutdown(); await freshWorkspace.close(); });
  const profiles = freshWorkspace.detachProfiles(), verify = (profile: (typeof profiles)[number]) => freshWorkspace.verifyDetachProfile(profile, accounts);
  assert.throws(() => freshSkills.prepareDetach(profiles, { claude: portable }, entry, verify), /변경/);
  const plan = freshSkills.prepareDetach(profiles, { claude: portable }, entry, verify, (provider, path) => freshWorkspace.verifyPortableRoot(provider, path));
  plan.verify(); const retry = await freshWorkspace.inspectDetach(accounts); await freshWorkspace.detach(accounts, retry.revision, () => plan.apply()); plan.apply();
  assert.equal(freshWorkspace.status().status, 'detached'); assert.equal(realpathSync(join(a.directory, 'skills')), join(portable, 'skills'));
  assert.equal(readFileSync(join(a.directory, 'skills/current/SKILL.md'), 'utf8'), 'latest-before-interruption');
  assert.equal(realpathSync(source), join(portable, 'skills')); assert.equal(readFileSync(join(source, 'current/SKILL.md'), 'utf8'), 'latest-before-interruption');
});

test('nested skill links into the moving workspace are refused before any relocation', async t => {
  const home = realpathSync(temporary(t)), directory = join(home, '.swapdesk'), a = account(home), source = join(home, '.claude/skills'), oldRoot = join(directory, 'workspaces/claude');
  write(join(oldRoot, 'embedded/SKILL.md'), 'keep'); mkdirSync(source, { recursive: true }); symlinkSync(join(oldRoot, 'embedded'), join(source, 'embedded'));
  const skills = new SharedSkills(home, directory, p => directoryIdentity(p.directory)); t.after(() => skills.shutdown()); skills.sync([a], true);
  assert.throws(() => skills.prepareDetach([a], { claude: join(home, '.claude/portable') }, entry), /내부 스킬 연결/);
  assert.equal(readFileSync(join(a.directory, 'skills/embedded/SKILL.md'), 'utf8'), 'keep'); assert.ok(existsSync(oldRoot));
});

test('a default-only direct skill link remains usable after relocation, including executable owner mode', async t => {
  const home = realpathSync(temporary(t)), directory = join(home,'.swapdesk'), a = account(home, { owned: false, slug: 'default', directory: join(home,'.claude') });
  const shared = join(directory, 'workspaces/claude'), source = join(home,'.claude/skills'), target = join(home,'.claude/portable');
  write(join(shared, 'nested-skills/SKILL.md'), 'current');
  writeFileSync(join(shared, 'nested-skills/run'), 'test-only', { mode: 0o700 });
  symlinkSync(join(shared, 'nested-skills'), source);
  const skills = new SharedSkills(home, directory, p => directoryIdentity(p.directory));
  t.after(() => skills.shutdown());
  const plan = skills.prepareDetach([a], { claude: target }, entry, p => directoryIdentity(p.directory), (_provider, path) => directoryIdentity(path));
  plan.verify(); renameSync(shared, target); plan.apply(); plan.apply();
  assert.equal(realpathSync(source), join(target, 'skills'));
  assert.equal(readFileSync(join(source,'SKILL.md'), 'utf8'), 'current');
  assert.equal(lstatSync(join(source,'run')).mode & 0o777, 0o700);
  assert.equal(lstatSync(join(source,'SKILL.md')).mode & 0o777, 0o600);
});

test('skills added while separated join the default folder, and conflicting edits keep their link', async t => {
  const home = realpathSync(temporary(t)), directory = join(home, '.swapdesk'), a = account(home), b = account(home), late = account(home), source = join(home, '.claude/skills'), root = join(home, '.claude/portable'), target = join(root, 'skills');
  write(join(source, 'common/SKILL.md'), 'v1'); write(join(a.directory, 'skills/private/SKILL.md'), 'original-private');
  const owns = (_provider: string, path: string) => path === root;
  const create = () => { const skills = new SharedSkills(home, directory, p => directoryIdentity(p.directory), undefined, undefined, undefined, undefined, undefined, owns); t.after(() => skills.shutdown()); return skills; };
  const manager = create(); manager.sync([a, b], true);
  const plan = manager.prepareDetach([a, b], { claude: root }, entry); mkdirSync(root); plan.apply();
  write(join(target, 'added/SKILL.md'), 'added while separated'); write(join(source, 'common/SKILL.md'), 'default edited');
  const read = async (skills: SharedSkills, item: typeof a) => (await skills.refreshStatus([a, b, late])).find(link => link.accountId === item.id)!;

  const again = create(); again.sync([a, b], true);
  assert.match((await read(again, a)).error!, /common\/SKILL\.md/);
  assert.equal(realpathSync(join(a.directory, 'skills')), target); assert.equal(readFileSync(join(source, 'common/SKILL.md'), 'utf8'), 'default edited');

  write(join(target, 'common/SKILL.md'), 'default edited'); again.sync([a], true);
  assert.equal((await read(again, a)).status, 'shared'); assert.equal(realpathSync(join(a.directory, 'skills')), source);
  assert.equal(readFileSync(join(source, 'added/SKILL.md'), 'utf8'), 'added while separated');
  assert.equal(realpathSync(join(b.directory, 'skills')), target, 'another account still uses the separated copy');
  assert.equal(readFileSync(join(a.directory, `skills.swapdesk-backup-${a.id}/private/SKILL.md`), 'utf8'), 'original-private');

  symlinkSync(target, join(late.directory, 'skills')); again.sync([a, b, late], true);
  for (const item of [a, b, late]) assert.equal(realpathSync(join(item.directory, 'skills')), source);
  assert.equal(existsSync(target), false); assert.equal(readdirSync(root).filter(name => name.startsWith('skills.swapdesk-backup-')).length, 1);
  write(join(source, 'common/SKILL.md'), 'edited after reconnecting');
  const next = again.prepareDetach([a, b, late], { claude: root }, entry); next.verify(); next.apply();
  assert.equal(readFileSync(join(late.directory, 'skills/common/SKILL.md'), 'utf8'), 'edited after reconnecting');
});
