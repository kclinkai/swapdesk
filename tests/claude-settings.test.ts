import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { presentation } from '../electron/cli-presentation';
import { account, temporary, writeFileWithMode } from './helpers';
import { ClaudeSettingsOverlays, augmentClaudeSettings } from '../electron/claude-settings';

function setup(root: string) {
  const data = join(root, 'data'), policy = join(root, 'policy'); mkdirSync(data); mkdirSync(policy);
  const file = join(policy, 'settings.json'), original = '{"permissions":{"deny":["Read(/secret.txt)"]},"env":{"OWNED":"preserved"}}\n';
  writeFileWithMode(file, original, 0o640);
  return { data, policy, file, original };
}
function createCrash(data: string, file: string, phase: 'created' | 'ready' | 'managed-starting') {
  const code = `import fs from 'node:fs';import {syncBuiltinESMExports}from'node:module';
    const [data,file,phase]=process.argv.slice(1);
    if(phase==='created'){const open=fs.openSync;fs.openSync=function(path,...args){const fd=open(path,...args);if(String(path).includes('/.swapdesk-claude-settings-'))process.kill(process.pid,'SIGKILL');return fd;};syncBuiltinESMExports();}
    const {ClaudeSettingsOverlays,augmentClaudeSettings}=await import(${JSON.stringify(resolve('electron/claude-settings.ts'))});
    const owner=new ClaudeSettingsOverlays(data,phase==='managed-starting');const args=augmentClaudeSettings(['--settings',file],{statusLine:{type:'command',command:'owned'}},owner,true);
    if(phase==='managed-starting')owner.beforeSpawn();
    console.log(args[1]);process.kill(process.pid,'SIGKILL');`;
  return spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code, data, file, phase], { encoding: 'utf8', timeout: 10000 });
}

test('file augmentation preserves native dirname, original bytes and mode and only removes its own private artifacts', t => {
  const root = temporary(t), { data, file, original } = setup(root), owner = new ClaudeSettingsOverlays(data);
  const args = augmentClaudeSettings(['--settings', file], { statusLine: { type: 'command', command: 'owned' } }, owner, true), overlay = args[1];
  assert.equal(dirname(overlay), dirname(file)); assert.notEqual(overlay, file); assert.equal(statSync(overlay).mode & 0o777, 0o600);
  const actual = JSON.parse(readFileSync(overlay, 'utf8')); assert.deepEqual(actual.permissions, { deny: ['Read(/secret.txt)'] }); assert.deepEqual(actual.env, { OWNED: 'preserved' });
  new ClaudeSettingsOverlays(data).recover(); assert.ok(existsSync(overlay));
  assert.equal(readFileSync(file, 'utf8'), original); assert.equal(statSync(file).mode & 0o777, 0o640);
  owner.abort(); assert.equal(existsSync(overlay), false); assert.deepEqual(readdirSync(join(data, 'claude-settings-overlays')), []); assert.equal(readFileSync(file, 'utf8'), original);
});

test('Finder window settings in the folder of the overlays are not reported', t => {
  const root = temporary(t), { data } = setup(root), overlays = new ClaudeSettingsOverlays(data), folder = join(data, 'claude-settings-overlays');
  writeFileSync(join(folder, '.DS_Store'), 'window'); overlays.recover(); assert.deepEqual(overlays.warnings, []);
  writeFileSync(join(folder, 'note.txt'), 'mine'); overlays.recover(); assert.equal(overlays.warnings.length, 1);
  assert.equal(readFileSync(join(folder, 'note.txt'), 'utf8'), 'mine');
});

test('recovery preserves a managed spawn whose execution identity was not durably published', t => {
  const root = temporary(t), { data, file } = setup(root), crashed = createCrash(data, file, 'managed-starting'); assert.equal(crashed.signal, 'SIGKILL', crashed.stderr);
  const path = crashed.stdout.trim(), recovery = new ClaudeSettingsOverlays(data); recovery.recover();
  assert.ok(existsSync(path)); assert.equal(readdirSync(join(data, 'claude-settings-overlays')).length, 1); assert.equal(recovery.warnings.length, 1);
});

test('the launch guard rejects source edits after overlay creation and cleanup preserves those edits', t => {
  const root = temporary(t), { data, file } = setup(root), owner = new ClaudeSettingsOverlays(data);
  const args = augmentClaudeSettings(['--settings', file], { statusLine: {} }, owner, true);
  const updated = '{"permissions":{"deny":["Read(/secret.txt)","Edit(/secret.txt)"]}}\n'; writeFileSync(file, updated);
  assert.throws(() => owner.assertReady(), /변경/); owner.abort(); assert.equal(existsSync(args[1]), false); assert.equal(readFileSync(file, 'utf8'), updated);
});

test('durable ready ownership recovers an ended exec identity while creation intent preserves an unproven orphan', t => {
  const root = temporary(t), { data, file, original } = setup(root);
  const ready = createCrash(data, file, 'ready'); assert.equal(ready.signal, 'SIGKILL', ready.stderr);
  const path = ready.stdout.trim(); assert.ok(existsSync(path));
  const recovery = new ClaudeSettingsOverlays(data); recovery.recover(); assert.equal(existsSync(path), false); assert.deepEqual(recovery.warnings, [] as string[]);
  const created = createCrash(data, file, 'created'); assert.equal(created.signal, 'SIGKILL', created.stderr);
  const files = readdirSync(join(data, 'claude-settings-overlays')); assert.equal(files.length, 1);
  const record = JSON.parse(readFileSync(join(data, 'claude-settings-overlays', files[0]), 'utf8')); assert.equal(record.file, null); assert.ok(existsSync(record.path));
  recovery.recover(); assert.ok(existsSync(record.path)); assert.equal(readdirSync(join(data, 'claude-settings-overlays')).length, 1); assert.ok(recovery.warnings.some(warning => warning.includes('보존 위치')));
  assert.equal(readFileSync(file, 'utf8'), original);
});

test('recovery never removes an overlay replaced by another file even when bytes and permissions match', t => {
  const root = temporary(t), { data, file } = setup(root), crashed = createCrash(data, file, 'ready'); assert.equal(crashed.signal, 'SIGKILL', crashed.stderr);
  const path = crashed.stdout.trim(), bytes = readFileSync(path); renameSync(path, path + '-retained'); writeFileSync(path, bytes, { mode: 0o600 });
  const recovery = new ClaudeSettingsOverlays(data); recovery.recover();
  assert.deepEqual(readFileSync(path), bytes); assert.deepEqual(readFileSync(path + '-retained'), bytes); assert.equal(readdirSync(join(data, 'claude-settings-overlays')).length, 1); assert.equal(recovery.warnings.length, 1);
});

test('readonly settings use optional native pass-through and explicitly refuse mandatory relaunch augmentation', t => {
  const root = temporary(t), { data, policy, file, original } = setup(root), owner = new ClaudeSettingsOverlays(data), args = ['--settings', file];
  chmodSync(policy, 0o500);
  try {
    assert.deepEqual(augmentClaudeSettings(args, { statusLine: {} }, owner), args); assert.equal(owner.warnings.length, 1);
    assert.throws(() => augmentClaudeSettings(args, { processWrapper: 'owned' }, owner, true), /쓰기 가능한/);
    assert.equal(readFileSync(file, 'utf8'), original); assert.equal(statSync(file).mode & 0o777, 0o640);
  } finally { chmodSync(policy, 0o700); }
});

test('replacing the configured registry root refuses file augmentation and concurrent owners retain distinct artifacts', t => {
  const root = temporary(t), { data, file, original } = setup(root), a = new ClaudeSettingsOverlays(data), b = new ClaudeSettingsOverlays(data);
  const first = augmentClaudeSettings(['--settings', file], { statusLine: {} }, a, true)[1], second = augmentClaudeSettings(['--settings', file], { processWrapper: 'owned' }, b, true)[1];
  assert.notEqual(first, second); a.abort(); assert.ok(existsSync(second)); assert.equal(existsSync(first), false); b.abort();
  renameSync(data, data + '-retained'); mkdirSync(data);
  assert.throws(() => augmentClaudeSettings(['--settings', file], { statusLine: {} }, a, true), /재시작용/);
  assert.equal(readFileSync(file, 'utf8'), original); assert.deepEqual(readdirSync(data), []);
});

for (const limit of [2, 4]) test(`a file near ${limit} MiB supports chained status and required resume settings without orphaning overlays`, t => {
  const { data, file, policy } = setup(temporary(t));
  const source = JSON.stringify({ local: 'x'.repeat(limit * 1024 * 1024 - 25) });
  writeFileSync(file, source);
  const owner = new ClaudeSettingsOverlays(data);
  const status = augmentClaudeSettings(['--settings', file], { statusLine: { type: 'command', command: 'test-only' } }, owner);
  const resume = augmentClaudeSettings(status, { disableAutoCompact: true }, owner, true);
  owner.assertReady();
  assert.notEqual(status[1], file); assert.notEqual(resume[1], status[1]);
  assert.equal(JSON.parse(readFileSync(resume[1], 'utf8')).disableAutoCompact, true);
  owner.release();
  assert.deepEqual(readdirSync(policy), ['settings.json']); assert.equal(readFileSync(file, 'utf8'), source);
  assert.deepEqual(readdirSync(join(data, 'claude-settings-overlays')), []);
});

test('a settings file SwapDesk refuses to read says why the account status line is missing', t => {
  const root = temporary(t), { data, file } = setup(root), linked = join(root, 'linked.json');
  symlinkSync(file, linked);
  const shown = (path: string) => {
    const overlays = new ClaudeSettingsOverlays(data), args = ['--settings', path];
    const result = presentation(account(root), [], { unifiedStatusline: true, accountBanner: false }, args, true, process.execPath, process.cwd(), overlays);
    assert.deepEqual(result.args, args);
    return overlays.warnings;
  };
  assert.match(shown(linked)[0], /계정 상태줄을 추가하지 않았습니다/);
  // Claude reports these itself.
  assert.deepEqual(shown(join(root, 'missing.json')), []);
  assert.deepEqual(shown('{broken'), []);
});
