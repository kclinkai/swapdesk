import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, unlinkSync, rmdirSync, renameSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { inheritClaudeOnboarding } from '../electron/claude-onboarding';
import { TerminalIntegration } from '../electron/terminal-integration';
import { Store } from '../electron/store';
import { account, temporary, profileGuard } from './helpers';
import { directoryIdentity } from '../electron/file-publication';
import { cliMetadataFixture } from './fixtures/identity-cli';

const identity = { connected: true, subscription: true, email: 'a@example.test', identity: 'a@example.test' };

test('onboarding refuses FIFO but keeps a completed config beyond the old size limit', async t => {
  const home = temporary(t), a = account(home), path = join(a.directory, '.claude.json'); execFileSync('/usr/bin/mkfifo', [path]);
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
    'import {inheritClaudeOnboarding} from "./electron/claude-onboarding.ts";import {directoryIdentity} from "./electron/file-publication.ts";const a=JSON.parse(process.argv[2]);try{await inheritClaudeOnboarding(process.argv[1],a,async()=>({connected:true,subscription:true,email:"owned@example.test",identity:null}),()=>directoryIdentity(a.directory));process.exitCode=2;}catch{console.log("refused");}', home, JSON.stringify(a)],
  { cwd: process.cwd(), encoding: 'utf8', timeout: 3000 });
  assert.equal(result.error, undefined); assert.equal(result.status, 0); assert.match(result.stdout, /refused/);
  unlinkSync(path); const bytes = Buffer.from('{"hasCompletedOnboarding":true}' + ' '.repeat(2 * 1024 * 1024)); writeFileSync(path, bytes);
  assert.equal(await inheritClaudeOnboarding(home, a, async () => identity, () => directoryIdentity(a.directory)), false);
  assert.deepEqual(readFileSync(path), bytes);
});

test('onboarding refuses a profile redirected during authentication without writing the new directory', async t => {
  const home = temporary(t), a = account(home), target = join(home, 'foreign'); mkdirSync(target);
  const value = JSON.stringify({ oauthAccount: { emailAddress: identity.email } });
  writeFileSync(join(a.directory, '.claude.json'), value); writeFileSync(join(target, '.claude.json'), value);
  writeFileSync(join(home, '.claude.json'), '{"hasCompletedOnboarding":true}');
  const guard = profileGuard(home, join(home, '.swapdesk'), () => [a]);
  await assert.rejects(inheritClaudeOnboarding(home, a, async () => {
    renameSync(a.directory, a.directory + '-original'); symlinkSync(target, a.directory); return identity;
  }, guard), /폴더|프로필/);
  assert.equal(readFileSync(join(target, '.claude.json'), 'utf8'), value);
  assert.deepEqual(readdirSync(target), ['.claude.json']);
});

test('onboarding completion preserves settings when the expanded config exceeds 2 MiB', async t => {
  const home = temporary(t), a = account(home), path = join(a.directory, '.claude.json');
  writeFileSync(join(home, '.claude.json'), '{"hasCompletedOnboarding":true}');
  const original = { oauthAccount: { emailAddress: identity.email }, padding: Array(350000).fill(null) };
  assert.ok(Buffer.byteLength(JSON.stringify(original)) < 2 * 1024 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify({ ...original, hasCompletedOnboarding: true }, null, 2)) > 2 * 1024 * 1024);
  writeFileSync(path, JSON.stringify(original));
  const guard = () => directoryIdentity(a.directory);
  assert.equal(await inheritClaudeOnboarding(home, a, async () => identity, guard), true);
  const saved = readFileSync(path); assert.ok(saved.length > 2 * 1024 * 1024);
  assert.deepEqual(JSON.parse(saved.toString()), { ...original, hasCompletedOnboarding: true });
  assert.equal(await inheritClaudeOnboarding(home, a, async () => { throw new Error('completed setup needs no authentication'); }, guard), false);
  const base = JSON.stringify({ oauthAccount: { emailAddress: identity.email }, padding: '' });
  const oversizedCandidate = JSON.stringify({ oauthAccount: { emailAddress: identity.email }, padding: 'x'.repeat(2 * 1024 * 1024 - Buffer.byteLength(base) - 5) });
  writeFileSync(path, oversizedCandidate);
  assert.equal(await inheritClaudeOnboarding(home, a, async () => identity, guard), true);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { ...JSON.parse(oversizedCandidate), hasCompletedOnboarding: true });
  assert.equal(existsSync(`${path}.lock`), false);
  assert.deepEqual(readdirSync(a.directory), ['.claude.json']);
});

test('an external Claude launch repairs an authenticated profile once and preserves auth, trust and permission choices', async t => {
  const home = temporary(t), a = account(home, { email: identity.email, identity: identity.identity }), store = new Store(join(home, '.swapdesk'));
  const source = '{"hasCompletedOnboarding":true,"lastOnboardingVersion":"2.1.283","hasAcceptedDangerousMode":true}'; writeFileSync(join(home, '.claude.json'), source);
  const path = join(a.directory, '.claude.json'), original = { oauthAccount: { emailAddress: identity.email }, theme: 'light', projects: {}, hasAcceptedDangerousMode: false };
  writeFileSync(path, JSON.stringify(original)); writeFileSync(join(a.directory, '.credentials.json'), 'credential sentinel');
  const binary = join(home, 'claude-fixture'), probes = join(home, 'probes');
  writeFileSync(binary, `#!${process.execPath}\n${cliMetadataFixture()}\nconst fs=require('node:fs'),path=require('node:path'); if(process.argv.includes('status')) { fs.appendFileSync(${JSON.stringify(probes)},'1'); console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',email:'a@example.test'})); }else { const c=JSON.parse(fs.readFileSync(path.join(process.env.CLAUDE_CONFIG_DIR,'.claude.json'))); console.log(c.hasCompletedOnboarding?'ready':'welcome-login'); }`, { mode: 0o700 });
  store.state.accounts = [a]; store.state.active.claude = a.id; store.state.settings.claudePath = binary; store.save();
  const integration = new TerminalIntegration(home, store.directory, process.execPath, resolve('dist-electron/launcher.cjs')); await integration.install('zsh', { claude: binary });
  for (let i = 0; i < 2; i++) {
    const result = spawnSync(join(integration.bin, 'claude'), ['--dangerously-skip-permissions'], { cwd: home, env: process.env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout.trim(), 'ready');
  }
  assert.equal(readFileSync(probes, 'utf8'), '1111');
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { ...original, hasCompletedOnboarding: true, lastOnboardingVersion: '2.1.283' });
  assert.equal(readFileSync(join(home, '.claude.json'), 'utf8'), source);
  assert.equal(readFileSync(join(a.directory, '.credentials.json'), 'utf8'), 'credential sentinel');
});

test('onboarding completion requires an existing completed setup and matching fresh authentication', async t => {
  const home = temporary(t), a = account(home), path = join(a.directory, '.claude.json');
  const original = JSON.stringify({ oauthAccount: { emailAddress: identity.email } }); writeFileSync(path, original);
  let probes = 0; const verify = async () => { probes++; return identity; };
  const guard = profileGuard(home, join(home, '.swapdesk'), () => [a]);
  assert.equal(await inheritClaudeOnboarding(home, a, verify, guard), false); assert.equal(probes, 0);
  writeFileSync(join(home, '.claude.json'), '{"hasCompletedOnboarding":true}');
  for (const readback of [{ ...identity, connected: false }, { ...identity, subscription: false }, { ...identity, email: 'other@example.test' }]) assert.equal(await inheritClaudeOnboarding(home, a, async () => readback, guard), false);
  await assert.rejects(inheritClaudeOnboarding(home, { ...a, email: 'registered@example.test' }, verify, guard), /등록한 계정/);
  assert.equal(readFileSync(path, 'utf8'), original);
  mkdirSync(join(home, '.claude'));
  assert.equal(await inheritClaudeOnboarding(home, { ...a, owned: false, slug: 'default', directory: join(home, '.claude') }, verify, guard), false);
  const codex = account(home, { provider: 'codex' });
  assert.equal(await inheritClaudeOnboarding(home, codex, verify, guard), false);
  writeFileSync(path, 'not valid JSON with private data'); await assert.rejects(inheritClaudeOnboarding(home, a, verify, guard), error => error instanceof Error && !error.message.includes('private data'));
  unlinkSync(path); symlinkSync(join(home, '.claude.json'), path); assert.equal(await inheritClaudeOnboarding(home, a, verify, guard), false);
  assert.equal(readFileSync(join(home, '.claude.json'), 'utf8'), '{"hasCompletedOnboarding":true}');
  unlinkSync(path); const target = join(home, 'linked-config.json'); writeFileSync(target, original); symlinkSync(target, path);
  await assert.rejects(inheritClaudeOnboarding(home, a, verify, guard)); assert.equal(readFileSync(target, 'utf8'), original);
});

test('the provider config lock protects concurrent edits and a changed login is never overwritten', async t => {
  const home = temporary(t), a = account(home), path = join(a.directory, '.claude.json');
  writeFileSync(join(home, '.claude.json'), '{"hasCompletedOnboarding":true}');
  writeFileSync(path, JSON.stringify({ oauthAccount: { emailAddress: identity.email } }));
  mkdirSync(`${path}.lock`);
  const guard = profileGuard(home, join(home, '.swapdesk'), () => [a]);
  const finished = inheritClaudeOnboarding(home, a, async () => identity, guard);
  const edited = { oauthAccount: { emailAddress: identity.email }, theme: 'light', unrelated: 'new value' };
  setTimeout(() => { writeFileSync(path, JSON.stringify(edited)); rmdirSync(`${path}.lock`); }, 80);
  assert.equal(await finished, true); assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { ...edited, hasCompletedOnboarding: true });
  assert.equal(existsSync(`${path}.lock`), false);
  writeFileSync(path, JSON.stringify({ oauthAccount: { emailAddress: identity.email } }));
  const changedLogin = '{"oauthAccount":{"emailAddress":"another@example.test"},"hasCompletedOnboarding":false}';
  assert.equal(await inheritClaudeOnboarding(home, a, async () => { writeFileSync(path, changedLogin); return identity; }, guard), false);
  assert.equal(readFileSync(path, 'utf8'), changedLogin);
});

test('an existing provider lock leaves optional onboarding to the CLI', async t => {
  const home = temporary(t), a = account(home), path = join(a.directory, '.claude.json');
  const bytes = JSON.stringify({ oauthAccount: { emailAddress: identity.email } });
  writeFileSync(join(home, '.claude.json'), '{"hasCompletedOnboarding":true}');
  writeFileSync(path, bytes);
  mkdirSync(path + '.lock');
  assert.equal(await inheritClaudeOnboarding(home, a, async () => identity, () => directoryIdentity(a.directory)), false);
  assert.equal(existsSync(path + '.lock'), true);
  assert.equal(readFileSync(path, 'utf8'), bytes);
});
