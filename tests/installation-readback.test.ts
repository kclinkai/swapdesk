import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { installationReadback, userRelaunchOptions } from '../electron/installation-readback';
import { TerminalRouting } from '../electron/terminal-routing';
import { temporary } from './helpers';

test('installation readiness binds a single request to the running app and a successful renderer snapshot', t => {
  const directory = temporary(t), nonce = 'c'.repeat(32);
  const request = '--swapdesk-startup-check=' + nonce, path = join(directory, '.startup-' + nonce + '.json');
  for (const args of [[], [request, request], [request + '/invalid']]) assert.equal(installationReadback(args, directory, '1'), undefined);
  const failed = installationReadback([request], directory, '1')!;
  failed('snapshot'); failed('failed'); failed('initialized');
  assert.equal(existsSync(path), false);
  const first = installationReadback([request], directory, '1')!;
  first('initialized'); assert.equal(existsSync(path), false);
  first('snapshot'); first('snapshot');
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { nonce, version: '1', pid: process.pid });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const nextNonce = 'b'.repeat(32);
  const next = installationReadback(['--swapdesk-startup-check=' + nextNonce], directory, '2')!;
  next('snapshot'); next('initialized');
  assert.equal(JSON.parse(readFileSync(join(directory, '.startup-' + nextNonce + '.json'), 'utf8')).version, '2');
});

test('a user restart after a background install does not replay the startup request', t => {
  const directory = temporary(t), request = '--swapdesk-startup-check=' + 'd'.repeat(32);
  const argv = ['SwapDesk', '--other', request, 'path with spaces'];
  const restart = userRelaunchOptions(argv);
  assert.deepEqual(restart.args, ['--other', 'path with spaces']);
  assert.equal(installationReadback(restart.args, directory, '1'), undefined);
  assert.ok(installationReadback(argv, directory, '1'));
  assert.deepEqual(userRelaunchOptions(['SwapDesk', request]), { args: [] });
  assert.deepEqual(userRelaunchOptions(['SwapDesk', '--other']), {});
});

test('routing target reports the actual shell or pinned executable without launching either one', t => {
  const root = temporary(t), directory = join(root, '.swapdesk'), path = join(root, 'shell');
  mkdirSync(path);
  const routing = new TerminalRouting(directory), fixed = join(root, 'codex'), candidate = join(path, 'codex');
  for (const file of [fixed, candidate]) writeFileSync(file, '#!/bin/sh\nexit 41\n', { mode: 0o700 });
  const probe = () => execFileSync(routing.command, ['--routing-target', 'codex'], { encoding: 'utf8', env: { PATH: path } }).trim();
  routing.prepare({ codex: fixed }, 'native');
  assert.equal(probe(), fixed);
  writeFileSync(join(directory, 'terminal-routing-codex'), 'native\n' + fixed + '\nautomatic\n');
  assert.equal(probe(), candidate);
});
