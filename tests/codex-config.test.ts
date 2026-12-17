import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse } from 'smol-toml';
import { editCodex, parseCodex } from '../electron/codex-config';
import { CliSettings } from '../electron/cli-settings';
import { directoryIdentity } from '../electron/file-publication';
import { initialProfileSettings } from '../electron/profile-settings';
import { SharedProfileSettings } from '../electron/shared-profile-settings';
import { account, temporary } from './helpers';

function fixture(t: TestContext) {
  const home = realpathSync(temporary(t));
  const make = (name: string) => {
    const path = join(home, name); mkdirSync(path, { mode: 0o700 }); return path;
  };
  const state = make('state'), workspace = make('workspace'), entry = resolve('dist-electron/launcher.cjs');
  const first = account(home, { provider: 'codex' }), second = account(home, { provider: 'codex' });
  return { home, first, second, state, workspace, cli: new CliSettings(state, entry), shared: new SharedProfileSettings(state, entry) };
}
const root = (a: { directory: string }) => directoryIdentity(a.directory);
const file = (directory: string) => join(directory, 'config.toml');

test('model updates retain a later comment, BOM, CRLF, exact scalar types, quoted keys and nested lookalikes', t => {
  const { first, cli } = fixture(t), path = file(first.directory);
  const original = [
    '\ufeff# 🦋',
    '"m\\u006fdel" = \'old\' # keep',
    'scale = 1.0',
    'gain = -0.0',
    'number = 0x1_FF',
    'created = 2026-01-02T03:04:05.123456+09:00',
    'message = """line one', '[agents]', 'model = "literal"', '"""',
    '"model.x" = [ { k = "literal# ]" }, # }, ]', ' { k = "done" } ]',
    '[[other]]', 'model = "local"',
  ].join('\r\n');
  writeFileSync(path, original);
  const current = cli.inspect([first], root);
  const latest = original + '\r\n# added after opening the settings';
  writeFileSync(path, latest);
  const saved = cli.update([first], 'codex', { model: 'new' }, current.revision, root);
  assert.equal(saved.accounts[0].applied, true);
  assert.equal(readFileSync(path, 'utf8'), latest.replace("'old'", '"new"'));
});

test('agent edits target the correct value in explicit, dotted and inline tables', () => {
  for (const input of [
    '[agents] # note\n"max_depth" = 2 # real\n[agents.other]\nmax_depth=2',
    '"ag\\u0065nts" . max_depth = 2\n[[agents.extra]]\nmax_depth=2',
    'agents={nested={a="#,}"}, max_depth = 2, other={ max_depth=2 }}',
    'agents={max_depth = 2,\n # comma, string\n other = "unrelated",\n}',
    'text = \'\'\'[agents]\nmax_depth=2\'\'\'\n[agents]\nmax_depth = 2',
  ]) {
    const desired = parseCodex(input);
    (desired.agents as Record<string, unknown>).max_depth = 5;
    assert.equal(editCodex(Buffer.from(input), desired), input.replace('max_depth = 2', 'max_depth = 5').replace('"max_depth" = 2', '"max_depth" = 5'));
  }
});

test('adding and removing fields preserves inline comments, implicit tables and untouched table arrays', () => {
  const original = [
    'agents={x=1, max_depth=2, # note,',
    ' y=3, z=4,}',
    'old.key = "lone"',
    '[[projects]] # remain',
    'notes = "]#,"',
    '[[rules]]',
    'id=1',
    '[rules.details]',
    'value=2',
  ].join('\n');
  const config = parseCodex(original);
  const edited = editCodex(Buffer.from(original), {
    ...config, agents: { max_depth: 2, enabled: true }, old: {}, rules: [{ id: 2 }], model: 'added',
  });
  assert.match(edited, /# note,/);
  assert.ok(edited.includes('[[projects]] # remain\nnotes = "]#,"'));
  assert.deepEqual(parse(edited), parse('model="added"\nagents={max_depth=2,enabled=true}\nold={}\n[[projects]]\nnotes="]#,"\n[[rules]]\nid=2'));
});

test('unsupported agent structures and integral floats stay untouched when applying a limit', t => {
  const { first, cli } = fixture(t), path = file(first.directory);
  let revision = 0;
  for (const text of ['agents=2001-01-01', 'agents.max_threads=3.0']) {
    writeFileSync(path, text);
    const result = cli.update([first], 'codex', { maxThreads: 4 }, revision, root);
    revision = result.revision;
    assert.equal(result.accounts[0].applied, false);
    assert.equal(readFileSync(path, 'utf8'), text);
  }
});

test('new sections and updated arrays of tables can be extended by later CLI edits', () => {
  const raw = 'model="starter"\n[[skills.config]]\nname="old"';
  const edited = editCodex(Buffer.from(raw), { model: 'starter', agents: { max_depth: 2 }, skills: { config: [{ name: 'next' }] } });
  assert.deepEqual(parse(edited + '\n[agents.reviewer]\nmodel="review"\n[[skills.config]]\nname="extra"'),
    parse('model="starter"\n[agents]\nmax_depth=2\n[agents.reviewer]\nmodel="review"\n[[skills.config]]\nname="next"\n[[skills.config]]\nname="extra"'));
});

test('ordinary skill tables can change while an account-specific list requires matching shared fields', t => {
  const { first, second, shared, workspace } = fixture(t);
  const source = file(first.directory), target = file(second.directory);
  const sync = () => shared.sync([first, second], first, root, directoryIdentity(workspace));
  const skills = '[[skills.config]]\npath="first"\nenabled=true\norder=2\n';
  writeFileSync(source, skills);
  writeFileSync(target, '# second\n' + skills.replace('true', 'false'));
  sync();
  assert.deepEqual(parse(readFileSync(target, 'utf8')), parse(skills));
  const local = 'env={LOCAL="only-here"}\n';
  writeFileSync(target, skills + local);
  writeFileSync(source, 'personality="pragmatic"\n' + skills);
  sync();
  assert.ok(readFileSync(target, 'utf8').includes(skills + local));
  assert.doesNotMatch(readFileSync(file(workspace), 'utf8'), /only-here/);
  const before = readFileSync(target);
  writeFileSync(source, 'personality="pragmatic"\n' + skills.replace('true', 'false'));
  assert.throws(sync, /목록 설정/);
  assert.deepEqual(readFileSync(target), before);
});

test('deleting the last shared skill survives a restart and repeated toggles do not accumulate empty statements', t => {
  const { first, second, shared, state, workspace } = fixture(t);
  const source = file(first.directory), target = file(second.directory);
  const sync = () => shared.sync([first, second], first, root, directoryIdentity(workspace));
  const raw = '[[skills.config]]\npath="writer"\nenabled=true\n';
  writeFileSync(source, raw);
  writeFileSync(target, '# notes\n');
  sync();
  const lengths: number[] = [];
  for (const enabled of [false, true, false]) {
    writeFileSync(source, raw.replace('true', String(enabled)));
    sync();
    lengths.push(readFileSync(target, 'utf8').length);
  }
  assert.equal(lengths[0], lengths[2]);
  writeFileSync(source, '# removed\n');
  sync();
  assert.equal(readFileSync(target, 'utf8'), '# notes\n');
  const reopened = new SharedProfileSettings(state, resolve('dist-electron/launcher.cjs'));
  reopened.sync([first, second], second, root, directoryIdentity(workspace));
  assert.equal(readFileSync(source, 'utf8'), '# removed\n');
  assert.equal(parse(readFileSync(file(workspace), 'utf8')).skills, undefined);
});

test('the legacy agent limit changes in place without detaching the comment', t => {
  const { first, cli } = fixture(t), path = file(first.directory);
  const raw = '  "agents" . "max_threads"  = 3 # local limit\n[agents.reviewer]\nmodel = "review"';
  writeFileSync(path, raw);
  const saved = cli.update([first], 'codex', { maxThreads: 5 }, 0, root);
  assert.equal(saved.accounts[0].applied, true);
  assert.equal(readFileSync(path, 'utf8'), raw.replace('"max_threads"  = 3', 'max_concurrent_threads_per_session  = 5'));
});

test('selected TOML values that cannot survive the ledger stop import and sharing before publication', t => {
  const { first, second, shared, home, workspace } = fixture(t);
  const workspaceFile = file(workspace), source = file(first.directory), target = file(second.directory);
  writeFileSync(workspaceFile, '# workspace');
  writeFileSync(target, '# second');
  for (const value of ['1.0', '-0.0', 'nan', 'inf', '2026-02-04T12:00:00.123456Z', '9223372036854775807']) {
    const raw = '[tui]\nscale=' + value;
    writeFileSync(source, raw);
    assert.throws(() => initialProfileSettings('codex', first.directory, home), /표현/);
    assert.throws(() => shared.sync([first, second], first, root, directoryIdentity(workspace)), /표현/);
    assert.equal(readFileSync(source, 'utf8'), raw);
    assert.equal(readFileSync(target, 'utf8'), '# second');
    assert.equal(readFileSync(workspaceFile, 'utf8'), '# workspace');
  }
});

test('shared settings and portable detach preserve local source without copying it to the workspace', t => {
  const { first, second, shared, workspace, home } = fixture(t);
  const local = '# my notes\r\nscale=1.0\r\nstamp=2026-02-04T12:00:00.123456Z\r\n';
  const target = file(second.directory);
  writeFileSync(file(first.directory), '# source\n[agents]\nenabled=true\nmax_depth=4\n[tui]\nratio=1.5\n');
  writeFileSync(target, local + '[agents] # mine\r\nmax_depth=8\r\n');
  shared.sync([first, second], first, root, directoryIdentity(workspace));
  const current = readFileSync(target, 'utf8');
  assert.ok(current.includes(local.slice(local.indexOf('scale='))));
  assert.ok(current.includes('# my notes\r\n') && current.includes('[agents] # mine\r\n') && current.includes('max_depth=8\r\n'));
  const workspaceText = readFileSync(file(workspace), 'utf8');
  assert.deepEqual(parse(workspaceText), parse('[agents]\nenabled=true\n[tui]\nratio=1.5'));
  assert.doesNotMatch(workspaceText, /#/);
  const portable = join(home, 'portable');
  mkdirSync(portable, { mode: 0o700 });
  shared.prepareDetach([second], { codex: portable }, root).apply();
  const detached = readFileSync(target, 'utf8'), ino = statSync(target).ino;
  assert.equal(parse(detached).sqlite_home, portable);
  assert.ok(detached.includes(local.slice(local.indexOf('scale='))));
  shared.prepareDetach([second], { codex: portable }, root).apply();
  assert.equal(statSync(target).ino, ino);
});
