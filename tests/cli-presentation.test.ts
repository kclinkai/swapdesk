import { randomUUID } from 'node:crypto';
import { parseClaudeArguments } from '../electron/claude-arguments';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import * as pty from 'node-pty';
import { changesLogin, codexChoiceLabels, commandKind, formatStatusline, presentation } from '../electron/cli-presentation';
import { TerminalIntegration } from '../electron/terminal-integration';
import { readLimitSample } from '../electron/limit-samples';
import { Store } from '../electron/store';
import type { Account } from '../shared/types';
import { quotaReading } from '../shared/usage-windows';
import { account, temporary, writeFileWithMode } from './helpers';
import { statuslineTheme } from '../electron/terminal-colors';
import { ClaudeSettingsOverlays } from '../electron/claude-settings';
import { identityCliFixture } from './fixtures/identity-cli';
import { UsageLedger } from '../electron/usage-ledger';

function actualSettings(args: string[]) {
  const index = args.findIndex(arg => arg === '--settings' || arg.startsWith('--settings='));
  const value = args[index] === '--settings' ? args[index + 1] : args[index].slice('--settings='.length);
  return { value, settings: JSON.parse(value.trim().startsWith('{') ? value : readFileSync(value, 'utf8')) };
}

test('footer uses remaining percentages, hides expired/unknown quota and sanitizes terminal content', () => {
  const data = { model: { display_name: 'Sonnet' }, effort: { level: 'high' }, context_window: { used_percentage: 25 }, rate_limits: { five_hour: { used_percentage: 20, resets_at: 2000 }, seven_day: { used_percentage: 100 } }, cwd: '/work/project' };
  const lines = stripVTControlCharacters(formatStatusline(data, 'A <a@example.test>', 1000_000)).split('\n');
  assert.equal(lines[0], 'Sonnet high · Context 75% left · /work/project · A <a@example.test>');
  assert.match(lines[1], /^5hr 80% left \(\d{4}-\d{2}-\d{2} \d{2}:\d{2}\), Weekly 0% left \(—\)$/); assert.equal(lines.length, 2);
  assert.match(formatStatusline(data, '', 3000_000), /5hr —/);
  assert.equal(stripVTControlCharacters(formatStatusline({}, '')), 'Claude · Context —\n5hr — (—), Weekly — (—)');
  const hostile = formatStatusline({ model: { display_name: '\x1b[2Jmodel\n' } }, '\x1b]0;bad\x07A\nB');
  assert.doesNotMatch(hostile.replace(/\x1b\[(?:0|0;38;2;\d+;\d+;\d+)m/g, ''), /\x1b/);
});

test('quota reset dates preserve independently known limits and reject expired or malformed times', () => {
  const now = Date.parse('2030-03-10T00:00:00Z');
  for (const resets_at of [null, undefined, '2030-03-11T00:00:00Z', NaN, Infinity, 9e20]) {
    const output = formatStatusline({ rate_limits: { five_hour: { used_percentage: 20, resets_at }, seven_day: { used_percentage: 100, resets_at: (now - 1) / 1000 } } }, '', now, 'plain');
    const lines = output.split('\n');
    assert.match(lines[1], /^5hr 80% left \(—\), Weekly — \(—\)$/);
    assert.equal(lines.length,2);
  }
  const resets_at = (now + 3600000) / 1000;
  const data = { rate_limits: { five_hour: { used_percentage: 100, resets_at }, seven_day: { resets_at }, spend_limit: { used_percentage: 50, resets_at } } };
  const lines = formatStatusline(data, '', now, 'plain').split('\n'), date = '\\(\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}\\)';
  assert.equal(lines.length, 2);
  assert.match(lines[1], new RegExp(`^5hr 0% left ${date}, Weekly — ${date}, Spend 50% left ${date}$`));
});

test('actual statusline command renders each reset in the terminal time zone across daylight saving changes', t => {
  const root = temporary(t), a = account(root), settings = new Store(join(root, '.swapdesk')).state.settings;
  const display = presentation(a, [a], settings, [], true, process.execPath, resolve('dist-electron'));
  const command = JSON.parse(display.args[1]).statusLine.command;
  const input = { rate_limits: {
    five_hour: { used_percentage: 20, resets_at: Date.parse('2030-03-10T06:30:00Z') / 1000 },
    seven_day: { used_percentage: 100, resets_at: Date.parse('2030-03-10T07:30:00Z') / 1000 },
  } };
  for (const [TZ, five, weekly] of [['UTC','06:30','07:30'],['Asia/Seoul','15:30','16:30'],['America/New_York','01:30','03:30']]) {
    const result = spawnSync('/bin/sh',['-c',command],{input:JSON.stringify(input),env:{...process.env,CLAUDE_CONFIG_DIR:a.directory,NO_COLOR:'1',TZ},encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    const lines = result.stdout.trim().split('\n');
    assert.equal(lines.length,2);
    assert.match(lines[1],new RegExp(`^5hr 80% left \\(2030-03-10 ${five}\\), Weekly 0% left \\(2030-03-10 ${weekly}\\)$`));
    assert.doesNotMatch(result.stdout,/\x1b/);
  }
});

test('footer emits scoped colors through its piped command and follows profile theme and no-color preferences', t => {
  const root = temporary(t), a = account(root), settings = new Store(join(root, '.swapdesk')).state.settings;
  const input = { model: { display_name: 'Sonnet' }, context_window: { remaining_percentage: 80 }, rate_limits: { five_hour: { used_percentage: 20 }, seven_day: { used_percentage: 70 } }, cwd: '/work' };
  const themeFile = join(a.directory, '.claude.json');
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CONFIG_DIR: a.directory, TERM: 'xterm-256color' }; delete env.NO_COLOR; delete env.FORCE_COLOR;
  const display = presentation(a, [a], settings, [], true, process.execPath, resolve('dist-electron'));
  const command = JSON.parse(display.args[1]).statusLine.command;
  const outputs: string[] = [];
  for (const theme of ['dark', 'light', 'dark-ansi']) {
    writeFileSync(themeFile, JSON.stringify({ theme }));
    const result = spawnSync('/bin/sh', ['-c', command], { input: JSON.stringify(input), env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /\x1b\[0;[\d;]+mSonnet\x1b\[0m/); assert.ok(result.stdout.endsWith('\x1b[0m\n'));
    assert.equal(stripVTControlCharacters(result.stdout).trim(), formatStatusline(input, a.name, Date.now(), 'plain'));
    const spans = [...result.stdout.matchAll(/\x1b\[0;([\d;]+)m([^\x1b]+)\x1b\[0m/g)];
    const color = (prefix: string) => spans.find(span => span[2].startsWith(prefix))![1];
    assert.equal(color('5hr'), color('Weekly')); assert.notEqual(color('Sonnet'), color('/work')); assert.notEqual(color('Context'), color('5hr'));
    outputs.push(result.stdout);
  }
  assert.notEqual(outputs[0], outputs[1]); assert.doesNotMatch(outputs[2], /38;2/);
  for (const override of [{ NO_COLOR: '1' }, { FORCE_COLOR: '0' }, { TERM: 'dumb' }]) {
    const result = spawnSync('/bin/sh', ['-c', command], { input: JSON.stringify(input), env: { ...env, ...override }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr); assert.doesNotMatch(result.stdout, /\x1b/);
  }
  writeFileSync(join(root, '.claude.json'), '{"theme":"light"}'); assert.equal(statuslineTheme({}, root), 'light');
  writeFileSync(themeFile, '{"theme":"auto"}'); assert.equal(statuslineTheme({ CLAUDE_CONFIG_DIR: a.directory, COLORFGBG: '0;15' }, root), 'light');
});

test('presentation preserves machine commands, explicit configuration and original provider files', t => {
  const root = temporary(t), a = account(root), s = new Store(join(root, '.swapdesk')).state.settings;
  const config = join(a.directory, 'settings.json'), original = '{"statusLine":{"command":"my-line"},"permissions":{"allow":[]}}\n'; writeFileSync(config, original);
  for (const [provider, args] of [['claude', ['auth', 'login']], ['claude', ['-p', 'hello']], ['claude', ['--safe-mode']], ['codex', ['-m', 'gpt', 'exec', 'hi']], ['codex', ['login']], ['codex', ['app-server']], ['codex', ['--version']]] as const) {
    assert.notEqual(commandKind(provider, [...args]), 'interactive-work');
    assert.deepEqual(presentation({ ...a, provider }, [a], s, [...args], false, process.execPath, resolve('dist-electron')).args, args);
  }
  assert.equal(commandKind('codex', ['-p', 'work', 'resume', 'id']), 'interactive-work');
  for (const provider of ['claude', 'codex'] as const) {
    const args = provider === 'claude' ? ['--settings', '{"statusLine":{"type":"command","command":"my-statusline"}}'] : ['-c', 'tui.status_line=["model-name"]'];
    assert.deepEqual(presentation({ ...a, provider }, [a], s, args, true, process.execPath, resolve('dist-electron')).args, args);
  }
  assert.deepEqual(presentation(a, [a], { unifiedStatusline: false, accountBanner: false }, ['--resume'], true, process.execPath, resolve('dist-electron')), { args: ['--resume'], banner: '' });
  const display = presentation(a, [a], s, ['hello'], true, process.execPath, resolve('dist-electron'));
  assert.ok(display.args.includes('--settings')); assert.equal(readFileSync(config, 'utf8'), original);
});

test('the start line, the status line and conversation choices tell accounts with one name and email apart', t => {
  const home = temporary(t), settings = new Store(join(home, '.swapdesk')).state.settings, email = 'kim@company.example';
  const profile = (slug: string, overrides: Partial<Account>) => account(home, { name: 'work', slug, email, ...overrides });
  const korea = profile('work', { organization: { id: 'korea', name: 'Company\x1b[2J Korea' } }), japan = profile('work-2', { email: 'Kim@company.example', organization: { id: 'japan', name: 'Company Japan' } });
  const unknown = profile('work-3', {}), other = profile('other', { name: 'other', organization: { id: 'japan', name: 'Company Japan' } });
  const codex = [profile('work', { provider: 'codex' }), profile('work-2', { provider: 'codex' })];
  const shown = (item: Account, accounts: Account[]) => {
    const { args, banner } = presentation(item, accounts, settings, [], true, process.execPath, resolve('dist-electron'));
    const label = banner.trim().split(' · ').slice(2).join(' · ');
    if (item.provider === 'claude') {
      const line = spawnSync('/bin/sh', ['-c', JSON.parse(args[1]).statusLine.command], { input: '{}', encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
      assert.equal(line.stdout.split('\n')[0], `Claude · Context — · ${label}`, line.stderr);
    }
    return label;
  };
  const accounts = [korea, japan, other, ...codex];
  assert.deepEqual(accounts.map(item => shown(item, accounts)), [
    'work · Company Korea <kim@company.example>', 'work · Company Japan <Kim@company.example>', 'other <kim@company.example>',
    'work · .codex-work <kim@company.example>', 'work · .codex-work-2 <kim@company.example>']);
  assert.equal(shown(unknown, [korea, unknown]), 'work · .claude-work-3 <kim@company.example>');
  assert.equal(shown(korea, [korea]), 'work <kim@company.example>');
  const choice = codexChoiceLabels(home, codex, 'en');
  assert.deepEqual(codex.map(item => choice(item.directory)), ['work · .codex-work <kim@company.example>', 'work · .codex-work-2 <kim@company.example>']);
});

test('Claude hook settings retain their fields while the selected account footer remains enabled', t => {
  const home = temporary(t), a = account(home, { name: 'Selected', email: 'selected@example.test' });
  const store = new Store(join(home, '.swapdesk')), settings = store.state.settings, overlays = new ClaudeSettingsOverlays(store.directory);
  const supplied = { preferredNotifChannel: 'notifications_disabled', hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'cmux hooks claude session-start' }] }] }, permissions: { deny: ['Read(.env)'] } };
  const path = join(home, 'hook settings.json'), original = JSON.stringify(supplied); writeFileSync(path, original);
  for (const args of [['--settings', original, '--model', 'opus'], [`--settings=${original}`, '--resume', 'session-id'], ['--settings', path], ['--resume', '--settings', original], ['-r', '--settings', path], ['--resume', `--settings=${original}`], ['--resume', 'named conversation', '--settings', original], ['--resume=conversation', '--settings', path], ['-rconversation', '--settings', original]]) {
    const display = presentation(a, [a], settings, args, true, process.execPath, resolve('dist-electron'), overlays);
    assert.equal(display.args.filter(arg => arg === '--settings' || arg.startsWith('--settings=')).length, 1);
    const { value, settings: actual } = actualSettings(display.args);
    if (!value.trim().startsWith('{')) { assert.equal(dirname(value), dirname(path)); assert.equal(statSync(value).mode & 0o777, 0o600); }
    const { statusLine, ...rest } = actual;
    assert.deepEqual(rest, supplied);
    assert.equal(statusLine?.type, 'command');
    const rendered = spawnSync('/bin/sh', ['-c', statusLine.command], { input: '{}', encoding: 'utf8' });
    assert.equal(rendered.status, 0, rendered.stderr); assert.match(rendered.stdout, /Selected <selected@example.test>/);
  }
  overlays.abort();
  assert.equal(readFileSync(path, 'utf8'), original);
  for (const value of ['not-a-settings-file', '{invalid-json', '[]', '{"statusLine":null}', '{"statusLine":{"type":"command","command":"explicit-footer"}}']) {
    for (const prefix of [[], ['--resume'], ['-r']]) {
      const args = [...prefix, '--settings', value];
      assert.deepEqual(presentation(a, [a], settings, args, true, process.execPath, resolve('dist-electron')).args, args);
    }
  }
});

test('Claude management arguments and option values share one interactive classification', () => {
  for (const command of ['auto-mode', 'daemon', 'logs', 'auth', 'remote-control', 'rc', 'self-hosted-runner', 'agents', 'mcp', 'plugin']) {
    assert.notEqual(commandKind('claude', [command, 'defaults']), 'interactive-work');
    assert.notEqual(commandKind('claude', ['--model', 'auto-mode', command]), 'interactive-work');
    assert.notEqual(commandKind('claude', ['--plugin-dir', '/owned/plugin', command]), 'interactive-work');
  }
  for (const args of [['--model', 'auto-mode'], ['--system-prompt', '--print'], ['--settings', 'auth'], ['--resume', 'auto-mode'], ['--', 'auto-mode'], ['Describe', 'auth'], ['--debug', 'auth'], ['--worktree', 'mcp'], ['--from-pr', '--settings', '{}'], ['--plugin-url', 'auth'], ['--remote-control-session-name-prefix', 'auto-mode'], ['--system-prompt-snapshot', 'auth'], ['--prompt-suggestions', 'auth'], ['--mcp-config={}', 'auth'], ['--tools=Read', 'auto-mode']]) assert.equal(commandKind('claude', args), 'interactive-work');
  for (const args of [['--print', 'hello'], ['-phello'], ['--output-format=json'], ['--sdk-url', 'http://localhost'], ['--bg'], ['--desktop'], ['--environment', 'owned'], ['--init-only'], ['--exec', 'auth'], ['--permission-prompts', 'auth'], ['--permission-prompt-tool', 'auth'], ['--include-hook-events']]) assert.notEqual(commandKind('claude', args), 'interactive-work');
});

test('Codex presentation interprets quoted configuration keys and consumes only parsed command tokens', t => {
  const root = temporary(t), a = account(root, { provider: 'codex' }), settings = new Store(join(root, '.swapdesk')).state.settings;
  const supplied = '"tui"."status_line"=["model-name"]';
  for (const args of [['-c', supplied], ['--config', supplied], [`--config=${supplied}`], [`-c${supplied}`], [`-c=${supplied}`], ['-c', 'model="owned"', '--config', supplied]]) assert.deepEqual(presentation(a, [a], settings, args, true, process.execPath, resolve('dist-electron')).args, args);
  for (const args of [['A prompt with tui.status_line=[]'], ['--', '--config', supplied], ['-c', '"tui.status_line"=[]']]) {
    const actual = presentation(a, [a], settings, args, true, process.execPath, resolve('dist-electron')).args;
    const end = actual.indexOf('--'), inserted = actual.findIndex(arg => arg.startsWith('tui.status_line='));
    assert.ok(inserted >= 0); if (end >= 0) assert.ok(inserted < end);
  }
  for (const args of [['--model', '--json'], ['--model=login'], ['-mexec'], ['--profile', 'login'], ['-pexec'], ['--image', 'login'], ['--', 'exec'], ['--', '--json']]) assert.equal(commandKind('codex', args), 'interactive-work');
  for (const args of [['--model=owned', 'exec', 'prompt'], ['-mowned', 'login'], ['--json'], ['--json=true'], ['--help']]) assert.notEqual(commandKind('codex', args), 'interactive-work');
});

test('work classification covers inline print, Codex aliases, literal prompts and administrative option values', () => {
  for (const args of [['-p', 'hello'], ['-phello'], ['--print=hello'], ['--output-format=json', 'hello']]) assert.equal(commandKind('claude', args), 'noninteractive-work');
  for (const args of [['exec', 'hello'], ['e', 'hello'], ['review'], ['-m', 'owned', 'e'], ['--config=model="exec"', 'review']]) assert.equal(commandKind('codex', args), 'noninteractive-work');
  for (const provider of ['claude', 'codex'] as const) {
    for (const args of [['--model', 'exec'], ['--model=exec'], ['--', 'exec'], ['--', '--help'], ['hello', 'exec']]) assert.equal(commandKind(provider, args), 'interactive-work');
    for (const args of [['--help'], ['--version'], ['--model', 'exec', '--help']]) assert.equal(commandKind(provider, args), 'administrative');
  }
  for (const args of [['auth', 'login'], ['--model', 'exec', 'update'], ['--help', '-phello']]) assert.equal(commandKind('claude', args), 'administrative');
  for (const args of [['login'], ['--model', 'exec', 'logout'], ['e', '--help']]) assert.equal(commandKind('codex', args), 'administrative');
});

for (const removed of [true, false]) test(`launcher rechecks the selected registration after CLI discovery: ${removed ? 'removed' : 'unrelated change'}`, async t => {
  const home = temporary(t), store = new Store(join(home, '.swapdesk'));
  const a = account(home, { identity: 'selected', email: 'selected@example.test' });
  const b = account(home, { identity: 'other', email: 'other@example.test' });
  const entry = resolve('dist-electron/launcher.cjs'), binary = join(home, 'fixture');
  const integration = new TerminalIntegration(home, store.directory, process.execPath, entry);
  t.after(() => integration.terminateOwned());
  store.commit({ accounts: [a, b], settings: { ...store.state.settings, language: 'en', claudePath: binary } });
  const next = join(home, 'next.json'), state = join(store.directory, 'state.json');
  writeFileSync(next, JSON.stringify({ ...store.state, accounts: removed ? [b] : [a] }), { mode: 0o600 });
  const gate = "if (fixtureProbe('--version')) {";
  const cli = identityCliFixture([a], "console.log('fixture-ran')").replace(gate, `${gate}
    const fs = require('node:fs');
    if (fs.existsSync(${JSON.stringify(next)})) fs.renameSync(${JSON.stringify(next)}, ${JSON.stringify(state)});`);
  writeFileSync(binary, cli, { mode: 0o700 });
  await integration.command(a, { claude: binary });
  const run = spawnSync(process.execPath, [entry, integration.configFile, 'claude', '--swapdesk-once', '--swapdesk-account', a.id, '-p', 'fixture'],
    { cwd: home, encoding: 'utf8', env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, TMPDIR: home } });
  assert.equal(existsSync(next), false);
  if (!removed) {
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /fixture-ran/);
    return;
  }
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /Account registration changed/);
  assert.doesNotMatch(run.stdout, /fixture-ran/);
  assert.ok(existsSync(a.directory));
  assert.ok(!existsSync(join(store.directory, 'cli-settings.json')));
});

test('real external PTY shows the pinned account, applies native footer options, and runs the packaged formatter offline', async t => {
  const root = temporary(t), home = join(root, "home with 'quote"); mkdirSync(home);
  const store = new Store(join(home, '.swapdesk')), a = account(home, { name: 'Account A', email: 'a@example.test', identity: 'account-a' }), b = account(home, { provider: 'codex', name: 'Account B', identity: 'account-b' });
  store.state.accounts = [a, b]; store.state.active = { claude: a.id, codex: b.id }; store.save();
  const binary = join(home, 'fixture');
  writeFileSync(binary, identityCliFixture([a, b], `console.log('ARGS:'+JSON.stringify(process.argv.slice(2)));`), { mode: 0o700 });
  const integration = new TerminalIntegration(home, store.directory, process.execPath, resolve('dist-electron/launcher.cjs'));
  store.state.settings.claudePath = binary; store.state.settings.codexPath = binary; store.save();
  await integration.install('zsh', { claude: binary, codex: binary });
  async function invoke(provider: string, args: string[] = []) {
    return new Promise<string>((done, reject) => {
      const terminal = pty.spawn(join(store.directory, 'bin', provider), args, { cwd: home, cols: 220, rows: 30, env: process.env as Record<string, string> });
      let output = ''; const timer = setTimeout(() => { terminal.kill(); reject(new Error('PTY timeout')); }, 10000);
      terminal.onData(data => { output += data; }); terminal.onExit(e => { clearTimeout(timer); e.exitCode ? reject(new Error(output)) : done(output); });
    });
  }
  const hooks = { SessionStart: [{ hooks: [{ type: 'command', command: 'cmux hooks claude session-start' }] }] };
  const output = await invoke('claude', ['--resume', '--settings', JSON.stringify({ hooks })]); assert.match(output, /SwapDesk · Claude Code · Account A <a@example.test>/);
  const args: string[] = JSON.parse(output.split('ARGS:')[1].trim()), setting = JSON.parse(args[args.indexOf('--settings') + 1]);
  assert.deepEqual(setting.hooks, hooks); assert.equal(args.filter(arg => arg === '--settings').length, 1);
  const fileSettings = join(home, 'source settings.json'), supplied = JSON.stringify({ hooks, permissions: { deny: ['Read(/secret.txt)'] } }); writeFileWithMode(fileSettings, supplied, 0o640);
  const fileOutput = await invoke('claude', ['--settings', fileSettings]), fileArgs: string[] = JSON.parse(fileOutput.split('ARGS:')[1].trim()), overlayPath = fileArgs[fileArgs.indexOf('--settings') + 1];
  assert.equal(dirname(overlayPath), dirname(fileSettings)); assert.notEqual(overlayPath, fileSettings); assert.equal(statSync(overlayPath).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(overlayPath, 'utf8')).permissions, { deny: ['Read(/secret.txt)'] }); assert.equal(readFileSync(fileSettings, 'utf8'), supplied); assert.equal(statSync(fileSettings).mode & 0o777, 0o640);
  await invoke('claude'); assert.equal(existsSync(overlayPath), false);
  store.state.active.claude = undefined; a.name = 'Later renamed'; store.save();
  const rendered = spawnSync('/bin/sh', ['-c', setting.statusLine.command], { input: JSON.stringify({ model: { display_name: 'Sonnet' }, context_window: { remaining_percentage: 80 } }), encoding: 'utf8' });
  assert.match(setting.statusLine.command, /^exec /);
  assert.equal(rendered.status, 0, rendered.stderr); assert.match(rendered.stdout, /Account A <a@example.test>/); assert.match(rendered.stdout, /Context 80% left/);
  const codex = await invoke('codex', ['resume', 'thread-id']); assert.match(codex, /SwapDesk · Codex · Account B/);
  const codexArgs = JSON.parse(codex.split('ARGS:')[1].trim()); assert.deepEqual(codexArgs.slice(0, 2), ['resume', 'thread-id']); assert.match(codexArgs[3], /^tui.status_line=/);
  assert.ok(!(await invoke('codex', ['login', 'status'])).includes('SwapDesk ·'));
  a.organization = { id: 'korea', name: 'Company Korea' };
  store.state.accounts.push(account(home, { name: a.name, email: a.email, identity: 'account-c', organization: { id: 'japan', name: 'Company Japan' } })); store.save();
  assert.match(await invoke('claude', ['--swapdesk-account', a.id]), /SwapDesk · Claude Code · Later renamed · Company Korea <a@example.test>/);
  store.state.accounts.pop(); store.save();
  store.state.settings.unifiedStatusline = false; store.state.settings.accountBanner = false; store.save();
  assert.equal((await invoke('codex')).trim(), 'ARGS:[]');
  const executions = () => { const ledger = new UsageLedger(store.directory); try { return ledger.executions().length; } finally { ledger.close(); } };
  const before = executions();
  for (const args of [['-phello'], ['--print=hello']]) assert.match(await invoke('claude', ['--swapdesk-account', a.id, ...args]), /ARGS:/);
  for (const args of [['e', 'hello'], ['review']]) assert.match(await invoke('codex', args), /ARGS:/);
  assert.equal(executions(), before + 4);
  const reads = join(home, 'identity-reads');
  writeFileSync(binary, identityCliFixture([a, b], `console.log('MUST NOT EXECUTE');`).replace("if (fixtureArgs[0] === 'auth' && fixtureArgs[1] === 'status') {", `if (fixtureArgs[0] === 'auth' && fixtureArgs[1] === 'status') {
    const fs = require('node:fs'), file = ${JSON.stringify(reads)};
    const reads = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) + 1 : 1;
    fs.writeFileSync(file, String(reads));
    if (reads > 1) fixtureIdentity.identity = 'different-account';`), { mode: 0o700 });
  // Steady-state non-interactive work avoids a redundant second identity probe when prepareWork and the saved login are unchanged.
  writeFileSync(join(a.directory, '.credentials.json'), '{}', { mode: 0o600 });
  assert.match(await invoke('claude', ['--swapdesk-account', a.id, '-phello']), /MUST NOT EXECUTE/);
  assert.equal(readFileSync(reads, 'utf8'), '1'); assert.equal(executions(), before + 5);
  // When prepareWork updates settings, launcher rechecks live identity and refuses execution on drift.
  rmSync(reads);
  rmSync(join(store.directory, 'cli-settings.json'));
  await assert.rejects(invoke('claude', ['--swapdesk-account', a.id, '-phello']), error => !/MUST NOT EXECUTE/.test(String(error)));
  assert.equal(readFileSync(reads, 'utf8'), '2'); assert.equal(executions(), before + 5);
});

test('installed launchers refuse terminal login changes and other-user execution without touching account credentials', async t => {
  for (const [provider, args] of [['codex', ['login']], ['codex', ['-c', 'model="x"', 'login', '--device-auth']], ['codex', ['logout']], ['claude', ['auth', 'login']], ['claude', ['auth', 'logout']]] as const) assert.equal(changesLogin(provider, [...args]), true, args.join(' '));
  for (const [provider, args] of [['codex', ['login', 'status']], ['codex', ['exec', 'login']], ['codex', ['--', 'login']], ['claude', ['auth', 'status']], ['claude', ['login']]] as const) assert.equal(changesLogin(provider, [...args]), false, args.join(' '));
  const home = temporary(t), store = new Store(join(home, '.swapdesk')), a = account(home, { name: 'Account A', identity: 'account-a' }), b = account(home, { provider: 'codex', name: 'Account B', identity: 'account-b' });
  store.state.accounts = [a, b]; store.state.active = { claude: a.id, codex: b.id };
  const binary = join(home, 'fixture'), marker = join(home, 'fixture-ran');
  writeFileSync(binary, identityCliFixture([a, b], `require('node:fs').appendFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)) + '\\n');`), { mode: 0o700 });
  store.state.settings.claudePath = binary; store.state.settings.codexPath = binary; store.save();
  writeFileSync(join(b.directory, 'auth.json'), 'registered credential');
  const integration = new TerminalIntegration(home, store.directory, process.execPath, resolve('dist-electron/launcher.cjs'));
  await integration.install('zsh', { claude: binary, codex: binary });
  for (const [provider, args] of [['codex', ['login']], ['claude', ['auth', 'login']]] as const) {
    const result = spawnSync(join(integration.bin, provider), args, { cwd: home, encoding: 'utf8', env: { ...process.env, SWAPDESK_LANGUAGE: 'en' } });
    assert.equal(result.status, 1, result.stderr); assert.match(result.stderr, /Terminal login and logout were not run/); assert.match(result.stderr, /swapdesk-native/);
  }
  assert.equal(existsSync(marker), false); assert.equal(readFileSync(join(b.directory, 'auth.json'), 'utf8'), 'registered credential');
  const status = spawnSync(join(integration.bin, 'codex'), ['login', 'status'], { cwd: home, encoding: 'utf8' });
  assert.equal(status.status, 0, status.stderr); assert.deepEqual(readFileSync(marker, 'utf8'), '["login","status"]\n');
  const foreign = spawnSync(process.execPath, [resolve('dist-electron/launcher.cjs'), '/private/tmp/terminal.json', 'codex'], { cwd: home, encoding: 'utf8', env: { ...process.env, SWAPDESK_LANGUAGE: 'en' } });
  assert.equal(foreign.status, 1); assert.match(foreign.stderr, /runs only as the user who installed SwapDesk/); assert.equal(existsSync('/private/tmp/terminal-runs'), false);
});

test('only a single explicit local Claude session UUID identifies a new conversation', () => {
  const id = randomUUID(), option = '--session-id=' + id.toUpperCase();
  assert.equal(parseClaudeArguments([option, 'prompt']).newSessionId, id);
  assert.equal(parseClaudeArguments(['--session-id', id, '--', '--resume']).newSessionId, id);
  for (const args of [
    ['--', option], ['--model', option], ['--session-id', 'name'], [option, '--session-id', id],
    ['--resume', option], ['-rname', option], ['--continue', option], ['--fork-session', option],
    ['--no-session-persistence', option], ['--remote', option], ['auth', 'status', option],
  ]) assert.equal(parseClaudeArguments(args).newSessionId, null);
});

test('a local Claude fork can name one destination distinct from its single source', () => {
  const source = randomUUID(), destination = randomUUID(), fork = '--fork-session';
  const named = ['--session-id', destination.toUpperCase()];
  for (const args of [
    ['--resume', source, fork, ...named], [fork, ...named, `--resume=${source}`],
    [`-r${source}`, `--session-id=${destination}`, fork],
  ]) {
    const parsed = parseClaudeArguments(args);
    assert.equal(parsed.newSessionId, destination);
    assert.equal(parsed.resume?.id, source);
  }
  const resume = ['--resume', source];
  for (const args of [
    [...resume, ...named], [...resume, fork, '--session-id', source.toUpperCase()],
    [...resume, fork, ...named, ...named], [...resume, ...resume, fork, ...named],
    [...resume, fork, fork, ...named], ['--resume', 'name', fork, ...named],
    ['--continue', fork, ...named], [...resume, fork, ...named, '--no-session-persistence'],
    ['--remote', ...resume, fork, ...named], [...resume, fork, ...named, '--remote-control'],
  ]) assert.equal(parseClaudeArguments(args).newSessionId, null);
});

test('native C --swapdesk-statusline matches formatStatusline byte-for-byte across themes, DST/TZ, Korean UTF-8, hostile VT, malformed JSON, and spend_limit', t => {
  const root = temporary(t);
  const configDir = join(root, '.claude-parity');
  mkdirSync(configDir, { recursive: true });
  const cliExec = resolve('dist-electron/native/cli-exec');
  const statuslineJs = resolve('dist-electron/statusline.cjs');
  assert.equal(existsSync(cliExec), true, 'dist-electron/native/cli-exec must exist');

  const baseEnv: NodeJS.ProcessEnv = { HOME: root, CLAUDE_CONFIG_DIR: configDir, TERM: 'xterm-256color', PATH: '/usr/bin:/bin' };
  const runNative = (input: string, label: string, env: NodeJS.ProcessEnv = baseEnv) => {
    const encoded = Buffer.from(label, 'utf8').toString('base64');
    const res = spawnSync(cliExec, ['--swapdesk-statusline', encoded], { input, env, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout;
  };
  const runNode = (input: string, label: string, env: NodeJS.ProcessEnv = baseEnv) => {
    const encoded = Buffer.from(label, 'utf8').toString('base64');
    const res = spawnSync(process.execPath, [statuslineJs, encoded], { input, env, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout;
  };

  // 1. Theme parity: dark, light, ansi, plain (NO_COLOR, FORCE_COLOR=0, TERM=dumb), COLORFGBG auto light/dark.
  const futureReset = Date.parse('2035-06-15T12:30:00Z') / 1000;
  const richPayload = {
    model: { display_name: 'Claude Sonnet 4' },
    effort: { level: 'high' },
    context_window: { used_percentage: 24.4 },
    rate_limits: {
      five_hour: { used_percentage: 19.2, resets_at: futureReset },
      seven_day: { used_percentage: 71.8, resets_at: futureReset + 86400 },
      spend_limit: { used_percentage: 42.3, resets_at: futureReset + 3600 },
    },
    workspace: { current_dir: '/work/swapdesk' },
    cwd: '/fallback/ignored',
  };
  const richJson = JSON.stringify(richPayload);
  const label = 'Work <work@example.test>';
  const themeFile = join(configDir, '.claude.json');
  for (const [profileTheme, extraEnv, expectedTheme] of [
    ['dark', {}, 'dark'],
    ['light', {}, 'light'],
    ['dark-ansi', {}, 'ansi'],
    ['dark', { NO_COLOR: '1' }, 'plain'],
    ['dark', { FORCE_COLOR: '0' }, 'plain'],
    ['dark', { TERM: 'dumb' }, 'plain'],
    ['auto', { COLORFGBG: '0;15' }, 'light'],
    ['auto', { COLORFGBG: '15;0' }, 'dark'],
  ] as const) {
    writeFileSync(themeFile, JSON.stringify({ theme: profileTheme }));
    const env = { ...baseEnv, ...extraEnv };
    const nativeOut = runNative(richJson, label, env);
    const nodeOut = runNode(richJson, label, env);
    const tsOut = formatStatusline(richPayload, label, Date.now(), expectedTheme) + '\n';
    assert.equal(nativeOut, nodeOut, `native vs node mismatch for ${profileTheme} ${JSON.stringify(extraEnv)}`);
    assert.equal(nativeOut, tsOut, `native vs formatStatusline mismatch for ${profileTheme} ${JSON.stringify(extraEnv)}`);
  }

  // 2. DST and timezone parity.
  writeFileSync(themeFile, JSON.stringify({ theme: 'dark' }));
  const dstPayload = JSON.stringify({
    model: { display_name: 'Opus' },
    rate_limits: {
      five_hour: { used_percentage: 20, resets_at: Date.parse('2030-03-10T06:30:00Z') / 1000 },
      seven_day: { used_percentage: 100, resets_at: Date.parse('2030-03-10T07:30:00Z') / 1000 },
    },
  });
  for (const TZ of ['UTC', 'Asia/Seoul', 'America/New_York', 'Europe/London']) {
    const env = { ...baseEnv, NO_COLOR: '1', TZ };
    assert.equal(runNative(dstPayload, label, env), runNode(dstPayload, label, env), `DST/TZ mismatch for ${TZ}`);
  }

  // 3. Korean UTF-8, emoji surrogate pairs, and UTF-16 truncation limits.
  const longKorean = '가나다라마바사아자차카타파하'.repeat(15) + '🚀🔥';
  const utf8Payload = {
    model: { display_name: `클로드 ${longKorean}` },
    effort: { level: '매우높은추론단계가나다라마바사' },
    context_window: { remaining_percentage: 88.9 },
    cwd: `/작업공간/한글경로/${'폴더/'.repeat(60)}`,
  };
  const koreanLabel = '개인 계정 <user@example.test>';
  const utf8Env = { ...baseEnv, NO_COLOR: '1' };
  const nativeUtf8 = runNative(JSON.stringify(utf8Payload), koreanLabel, utf8Env);
  assert.equal(nativeUtf8, runNode(JSON.stringify(utf8Payload), koreanLabel, utf8Env));
  assert.equal(nativeUtf8, formatStatusline(utf8Payload, koreanLabel, Date.now(), 'plain') + '\n');

  // 4. Hostile VT control sequences, C0/C1 controls, and bidi overrides.
  const hostilePayload = {
    model: { display_name: '\x1b[2J\x1b[31mSonnet\x1b[0m\u202eEvil\nNext' },
    effort: { level: '\x1b]0;title\x07hi\r\ngh' },
    cwd: '/safe/\x1b]8;;https://evil.test\x1b\\link\u009b31m\u2066dir',
  };
  const hostileLabel = '\x1b]0;bad\x07\x1b[1mA\nB\tC\u202e';
  const nativeHostile = runNative(JSON.stringify(hostilePayload), hostileLabel, baseEnv);
  assert.equal(nativeHostile, runNode(JSON.stringify(hostilePayload), hostileLabel, baseEnv));
  assert.equal(nativeHostile, formatStatusline(hostilePayload, hostileLabel, Date.now(), 'dark') + '\n');

  // 5. Malformed JSON, empty/non-object inputs, expired/malformed resets, edge percentages, spend_limit falsy/truthy.
  const edgeInputs: string[] = [
    '',
    '{malformed json',
    '[]',
    '"string-only"',
    'null',
    '{}',
    JSON.stringify({
      model: { id: 'claude-sonnet-4-id' },
      context_window: { used_percentage: 0, remaining_percentage: 33.9 },
      rate_limits: {
        five_hour: { used_percentage: -10, resets_at: 1000 },
        seven_day: { used_percentage: 120, resets_at: 9e20 },
        spend_limit: { used_percentage: 50.5, resets_at: futureReset },
      },
    }),
    JSON.stringify({ rate_limits: { spend_limit: false } }),
    JSON.stringify({ rate_limits: { spend_limit: null } }),
    JSON.stringify({ rate_limits: { five_hour: { used_percentage: 25, resets_at: '2035-01-01' } } }),
  ];
  // 6. What is left reads like in the app: never 0% while something is left, and never above or below a boundary it did not reach.
  const amounts = [0, 0.04, 0.4, 10.4, 12.25, 12.75, 66.1, 79.96, 80, 80.04, 89.6, 99.01, 99.6, 99.99, 100, ...Array.from({ length: 40 }, (_, i) => i * 2.537)].filter(used => used <= 100);
  for (const used of amounts) {
    const raw = JSON.stringify({ context_window: { used_percentage: used }, rate_limits: { five_hour: { used_percentage: used, resets_at: futureReset }, seven_day: { used_percentage: used } } });
    const shown = stripVTControlCharacters(runNative(raw, label, baseEnv)), { percent } = quotaReading(used);
    assert.ok(shown.startsWith(`Claude · Context ${percent} left`) && shown.includes(`5hr ${percent} left`) && shown.includes(`Weekly ${percent} left`), `${used} → ${shown}`);
    edgeInputs.push(raw, JSON.stringify({ context_window: { remaining_percentage: used } }));
  }
  for (const raw of edgeInputs) {
    assert.equal(runNative(raw, label, baseEnv), runNode(raw, label, baseEnv), `Edge input mismatch: ${raw}`);
  }
});

test('native C --swapdesk-statusline execution time stays fast (<20ms median)', t => {
  const root = temporary(t);
  const configDir = join(root, '.claude-bench');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, '.claude.json'), JSON.stringify({ theme: 'dark' }));
  const cliExec = resolve('dist-electron/native/cli-exec');
  const encodedLabel = Buffer.from('Bench <bench@example.test>', 'utf8').toString('base64');
  const input = JSON.stringify({
    model: { display_name: 'Sonnet 4' },
    effort: { level: 'high' },
    context_window: { used_percentage: 30 },
    rate_limits: {
      five_hour: { used_percentage: 15, resets_at: Date.parse('2035-06-15T12:30:00Z') / 1000 },
      seven_day: { used_percentage: 40, resets_at: Date.parse('2035-06-20T12:30:00Z') / 1000 },
    },
    cwd: '/work/project',
  });
  const env: NodeJS.ProcessEnv = { HOME: root, CLAUDE_CONFIG_DIR: configDir, TERM: 'xterm-256color', PATH: '/usr/bin:/bin' };
  for (let i = 0; i < 2; i++) {
    const warm = spawnSync(cliExec, ['--swapdesk-statusline', encodedLabel], { input, env, encoding: 'utf8' });
    assert.equal(warm.status, 0, warm.stderr);
  }
  const samples: number[] = [];
  for (let i = 0; i < 20; i++) {
    const start = performance.now();
    const res = spawnSync(cliExec, ['--swapdesk-statusline', encodedLabel], { input, env, encoding: 'utf8' });
    const elapsed = performance.now() - start;
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Sonnet 4 high/);
    samples.push(elapsed);
  }
  samples.sort((a, b) => a - b);
  const medianMs = samples[Math.floor(samples.length / 2)];
  t.diagnostic(`native C --swapdesk-statusline median: ${medianMs.toFixed(2)}ms (min=${samples[0].toFixed(2)}ms max=${samples.at(-1)!.toFixed(2)}ms)`);
  assert.ok(medianMs < 20, `Expected native statusline median <20ms, got ${medianMs.toFixed(2)}ms`);
});

test('native C --swapdesk-statusline streaming .claude.json theme scanner matches JSON.parse on large, escaped, duplicate, and invalid files', t => {
  const root = temporary(t);
  const configDir = join(root, '.claude-stream');
  mkdirSync(configDir, { recursive: true });
  const cliExec = resolve('dist-electron/native/cli-exec');
  const statuslineJs = resolve('dist-electron/statusline.cjs');
  const label = 'Stream <stream@example.test>';
  const encodedLabel = Buffer.from(label, 'utf8').toString('base64');
  const input = JSON.stringify({ model: { display_name: 'Sonnet' }, context_window: { used_percentage: 25 } });
  const baseEnv: NodeJS.ProcessEnv = { HOME: root, CLAUDE_CONFIG_DIR: configDir, TERM: 'xterm-256color', COLORFGBG: '15;0', PATH: '/usr/bin:/bin' };
  const runBoth = (claudeJson: string) => {
    writeFileSync(join(configDir, '.claude.json'), claudeJson);
    const native = spawnSync(cliExec, ['--swapdesk-statusline', encodedLabel], { input, env: baseEnv, encoding: 'utf8' });
    assert.equal(native.status, 0, native.stderr);
    const node = spawnSync(process.execPath, [statuslineJs, encodedLabel], { input, env: baseEnv, encoding: 'utf8' });
    assert.equal(node.status, 0, node.stderr);
    assert.equal(native.stdout, node.stdout);
  };
  // Large (~600 KiB) file with nested "theme": "light" ignored and top-level "theme": "light-ansi" at end.
  const largeBlob = 'x'.repeat(600 * 1024);
  runBoth(JSON.stringify({ nested: { theme: 'light', items: [{ theme: 'light-daltonized' }] }, blob: largeBlob, theme: 'light-ansi' }));
  // Duplicate top-level "theme" keys: last wins, including non-string overriding earlier string.
  runBoth('{"theme":"light","other":1,"theme":"dark"}');
  runBoth('{"theme":"light","other":[1,2,3],"theme":null}');
  // Unicode-escaped top-level key and value.
  runBoth('{"\\u0074heme":"\\u006cight"}');
  // Invalid trailing syntax after valid theme must fail closed to COLORFGBG fallback just like JSON.parse.
  runBoth('{"theme":"light", "broken": }');
  // Non-object root falls back to COLORFGBG.
  runBoth('["theme", "light"]');
});

test('the native status line leaves new limits for the app and keeps the file for repeated values', t => {
  const root = temporary(t), file = join(root, "limits 'a'.json"), a = account(root, { provider: 'claude' });
  const { args } = presentation(a, [a], { unifiedStatusline: true, accountBanner: false }, [], true, process.execPath, resolve('dist-electron'), undefined, file);
  const command = JSON.parse(args[args.indexOf('--settings') + 1]).statusLine.command;
  const draw = (rate_limits?: unknown) => {
    const result = spawnSync('/bin/sh', ['-c', command], { input: JSON.stringify({ rate_limits }), env: { HOME: root, PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
    assert.equal(result.status, 0); assert.match(result.stdout, /5hr .*Weekly /); return result.stderr;
  };
  assert.equal(draw(), ''); assert.equal(draw({ five_hour: { used_percentage: 12 }, seven_day: null }), ''); assert.equal(readLimitSample(file), undefined);
  const limits = { five_hour: { used_percentage: 12.5, resets_at: 2065523400 }, seven_day: { used_percentage: 60, resets_at: 2065955400 }, spend_limit: { used_percentage: 1, resets_at: 1 } };
  assert.equal(draw(limits), ''); const first = readLimitSample(file)!;
  assert.deepEqual(first.limits, { five_hour: { used: 12.5, resetsAt: 2065523400000 }, seven_day: { used: 60, resetsAt: 2065955400000 } });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  draw(limits); assert.equal(readLimitSample(file, first.at), undefined, 'a redraw is not a new response');
  draw({ seven_day: { used_percentage: 61, resets_at: 2065955400 } }); assert.deepEqual(readLimitSample(file, first.at)?.limits, { seven_day: { used: 61, resetsAt: 2065955400000 } });
  assert.deepEqual(readdirSync(root).filter(name => name.startsWith('limits')), [basename(file)]);
  rmSync(file); chmodSync(root, 0o500);
  try { assert.match(draw(limits), /could not save limits: Permission denied/, 'the line still appears'); } finally { chmodSync(root, 0o700); }
});
