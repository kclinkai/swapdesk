import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { prepareFilePublication, publicationBinary, readFileReference, setPublicationTransport } from '../electron/file-publication';
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { setConversationMutationGuard } from '../electron/conversation-job-records';
import { SharedWorkspace } from '../electron/shared-workspace';
import { inspectWorkspaceFolder, mergeWorkspaceFolder, resolvePreservedWorkspaceFiles } from '../electron/shared-workspace-files';
import { account, profileGuard, temporary } from './helpers';

const entry = resolve('dist-electron/launcher.cjs');
function write(root: string, file: string, content: string) {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}
function message(id: string, text: string) {
  return JSON.stringify({ type: 'user', sessionId: id, uuid: randomUUID(), message: { role: 'user', content: text } }) + '\n';
}

test('a folder of overlapping Codex histories shares directory checks and validates every preserved original', t => {
  const home = temporary(t), original = join(home, 'original'), shared = join(home, 'shared');
  const records = Array.from({ length: 4 }, () => {
    const id = randomUUID(), path = `sessions/rollout-${id}.jsonl`;
    const head = JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n';
    const body = head + '{"type":"response_item"}\n';
    const source = write(original, path, body), target = write(shared, path, head);
    const receipt = prepareFilePublication(shared, target, Buffer.from(body), readFileReference(shared, target)).publish()!;
    const retained = join(shared, JSON.parse(readFileSync(receipt, 'utf8')).retained);
    return { source, target, retained, body, path };
  });
  let lookups = 0;
  setPublicationTransport(args => {
    assert.equal(args[0], 'identity'); lookups++;
    return spawnSync(publicationBinary(), args, { encoding: 'utf8' });
  });
  try {
    const leftovers = mergeWorkspaceFolder(original, shared, 'codex', 'sessions', entry, home);
    assert.deepEqual(leftovers.sort(), records.map(record => record.path).sort());
    assert.equal(lookups, 1);
  } finally { setPublicationTransport(); }
  let mutated = false;
  setConversationMutationGuard(() => { mutated = true; });
  setPublicationTransport(args => {
    const result = spawnSync(publicationBinary(), args, { encoding: 'utf8' });
    const { source, body } = records[0];
    renameSync(source, source + '.old'); writeFileSync(source, body);
    return result;
  });
  try { assert.throws(() => mergeWorkspaceFolder(original, shared, 'codex', 'sessions', entry, home), /변경/); }
  finally { setConversationMutationGuard(); setPublicationTransport(); }
  assert.equal(mutated, false);
  appendFileSync(records.at(-1)!.retained, 'late\n');
  assert.throws(() => mergeWorkspaceFolder(original, shared, 'codex', 'sessions', entry, home), /보존/);
  for (const { source, target, body } of records) {
    assert.equal(readFileSync(source, 'utf8'), body); assert.equal(readFileSync(target, 'utf8'), body);
  }
});

test('project memories have file conflicts and reject stale revisions before selecting either copy', t => {
  const home = temporary(t), original = join(home, 'original'), shared = join(home, 'shared');
  const path = 'projects/example/memory/MEMORY.md', from = write(original, path, 'account'), to = write(shared, path, 'common');
  assert.throws(() => mergeWorkspaceFolder(original, shared, 'claude', 'projects', entry, home), /공통 작업 파일의 내용이 다릅니다/);
  const [before] = inspectWorkspaceFolder(original, shared, 'projects');
  assert.equal(before.kind, 'file'); assert.equal(before.path, path);
  writeFileSync(from, 'edited account');
  assert.throws(() => mergeWorkspaceFolder(original, shared, 'claude', 'projects', entry, home, original, [{ ...before, use: 'original' }]), /공통 작업 파일의 내용이 다릅니다/);
  assert.equal(readFileSync(to, 'utf8'), 'common');
  const [current] = inspectWorkspaceFolder(original, shared, 'projects');
  assert.deepEqual(mergeWorkspaceFolder(original, shared, 'claude', 'projects', entry, home, original, [{ ...current, use: 'shared' }]), [path]);
  assert.equal(readFileSync(from, 'utf8'), 'edited account');
  assert.equal(readFileSync(to, 'utf8'), 'common');
  resolvePreservedWorkspaceFiles(original, shared, 'projects', [{ ...current, use: 'original' }], entry);
  assert.equal(readFileSync(to, 'utf8'), 'edited account');
  assert.equal(readFileSync(from, 'utf8'), 'edited account');
});

for (const change of ['append source', 'replace shared'] as const) test(`same-history decision rechecks both files after planning: ${change}`, t => {
  const home = temporary(t), original = join(home, 'original'), shared = join(home, 'shared'), id = randomUUID();
  const path = `projects/example/${id}.jsonl`, initial = message(id, 'before'), addition = message(id, 'late');
  const from = write(original, path, initial), to = write(shared, path, initial);
  setConversationMutationGuard(() => {
    setConversationMutationGuard();
    if (change === 'append source') appendFileSync(from, addition);
    else { writeFileSync(to + '.new', initial); renameSync(to + '.new', to); }
  });
  try { assert.throws(() => mergeWorkspaceFolder(original, shared, 'claude', 'projects', entry, home), /변경/); }
  finally { setConversationMutationGuard(); }
  assert.equal(readFileSync(from, 'utf8'), change === 'append source' ? initial + addition : initial);
  assert.equal(readFileSync(to, 'utf8'), initial);
});

test('an open writer appending after preservation leaves the folder prepared and a retry publishes the extra conversation', async t => {
  const home = realpathSync(temporary(t)), directory = join(home, '.swapdesk');
  mkdirSync(directory);
  const a = account(home, { provider: 'claude' }), b = account(home, { provider: 'claude' });
  const workspace = new SharedWorkspace(home, directory, entry, profileGuard(home, directory, () => [a, b]));
  t.after(() => workspace.close());
  const id = randomUUID(), path = `projects/example/${id}.jsonl`, first = message(id, 'first'), late = message(id, 'after rename');
  write(a.directory, path, first);
  const from = write(b.directory, path, first), fd = openSync(from, 'a'), inode = lstatSync(from).ino;
  t.after(() => closeSync(fd));
  const work = await workspace.prepare(a), to = join(work.directory, path);
  const retained = join(b.directory, `.swapdesk-workspace-originals-${b.id}`, path);
  const run = workspace.jobs.run.bind(workspace.jobs);
  let appended = false;
  t.mock.method(workspace.jobs, 'run', async (...args: Parameters<typeof run>) => {
    const [job] = args;
    if (job.workspaceChecks?.length && !appended) {
      assert.equal(lstatSync(retained).ino, inode);
      appendFileSync(fd, late);
      appended = true;
    }
    return run(...args);
  });
  await assert.rejects(workspace.prepare(b), /변경/);
  assert.ok(appended);
  assert.equal(existsSync(join(b.directory, 'projects')), false);
  assert.equal(JSON.parse(readFileSync(join(directory, 'shared-workspace.json'), 'utf8')).accounts[b.id].links.projects.phase, 'prepared');
  assert.equal(readFileSync(retained, 'utf8'), first + late);
  assert.equal(readFileSync(to, 'utf8'), first);
  await workspace.prepare(b);
  assert.equal(realpathSync(join(b.directory, path)), to);
  assert.equal(readFileSync(to, 'utf8'), first + late);
  assert.equal(lstatSync(retained).ino, inode);
});

test('retained transcripts compare by conversation ID across session directories and preserve diverging copies until selected', t => {
  const home = temporary(t), original = join(home, 'original'), shared = join(home, 'shared'), id = randomUUID();
  const fromPath = `projects/original/${id}.jsonl`, toPath = `projects/other/${id}.jsonl`;
  const first = message(id, 'first'), other = message(id, 'other'), from = write(original, fromPath, first), to = write(shared, toPath, first + other);
  assert.deepEqual(inspectWorkspaceFolder(original, shared, 'projects', true), []);
  appendFileSync(from, message(id, 'another branch'));
  const [conflict] = inspectWorkspaceFolder(original, shared, 'projects', true);
  assert.equal(conflict.shared, realpathSync(to)); assert.equal(conflict.kind, 'transcript');
  appendFileSync(to, message(id, 'new shared'));
  assert.throws(() => resolvePreservedWorkspaceFiles(original, shared, 'projects', [{ ...conflict, use: 'original' }], entry), /변경/);
  const [current] = inspectWorkspaceFolder(original, shared, 'projects', true), old = readFileSync(to);
  resolvePreservedWorkspaceFiles(original, shared, 'projects', [{ ...current, use: 'original' }], entry);
  assert.deepEqual(readFileSync(to), readFileSync(from));
  const journal = join(shared, '.swapdesk-publications');
  const receipt = JSON.parse(readFileSync(join(journal, readdirSync(journal).find(name => name.endsWith('.json'))!), 'utf8'));
  assert.deepEqual(readFileSync(join(shared, receipt.retained)), old);
});

test('two files of one conversation in an account or in the shared folder are named with what to do', t => {
  for (const doubled of ['original', 'shared']) {
    const home = temporary(t), original = join(home, 'original'), shared = join(home, 'shared'), id = randomUUID(), text = message(id, 'first');
    const paths = ['one', 'two'].map(folder => write(join(home, doubled), `projects/${folder}/${id}.jsonl`, text));
    write(doubled === 'original' ? shared : original, `projects/one/${id}.jsonl`, text);
    assert.throws(() => mergeWorkspaceFolder(original, shared, 'claude', 'projects', entry, home), (error: Error) =>
      error.message.includes('이어갈 파일 하나만 남기고') && paths.every(path => error.message.includes(path)));
    for (const path of paths) assert.equal(readFileSync(path, 'utf8'), text);
  }
});

test('account conflict selection publishes an ordinary project file through the worker and preserves both originals', async t => {
  const home = realpathSync(temporary(t)), directory = join(home, '.swapdesk');
  mkdirSync(directory);
  const a = account(home, { provider: 'claude' }), b = account(home, { provider: 'claude' });
  const workspace = new SharedWorkspace(home, directory, entry, profileGuard(home, directory, () => [a, b]));
  t.after(() => workspace.close());
  const path = 'projects/example/memory/MEMORY.md';
  write(a.directory, path, 'Shared A'); write(b.directory, path, 'Original B');
  const work = await workspace.prepare(a);
  await assert.rejects(workspace.prepare(b), /공통 작업 파일의 내용이 다릅니다/);
  const preview = await workspace.inspect(b);
  assert.equal(preview.conflicts[0].path, path);
  await workspace.resolve(b, preview.revision, [{ path, use: 'original' }]);
  assert.equal(readFileSync(join(b.directory, path), 'utf8'), 'Original B');
  assert.equal(readFileSync(join(b.directory, `.swapdesk-workspace-originals-${b.id}`, path), 'utf8'), 'Original B');
  const backups = readdirSync(dirname(join(work.directory, path))).filter(name => name.startsWith('.swapdesk-preserved-'));
  assert.ok(backups.some(name => readFileSync(join(dirname(join(work.directory, path)), name), 'utf8') === 'Shared A'));
});

test('a file appearing only in pinned originals is restored only with a current explicit selection', t => {
  const home = realpathSync(temporary(t)), original = join(home, 'original'), shared = join(home, 'shared');
  mkdirSync(shared);
  const path = 'projects/example/memory/after-link.md', from = write(original, path, 'only account copy'), to = join(shared, path);
  const [missing] = inspectWorkspaceFolder(original, shared, 'projects', true);
  assert.equal(missing.original, from); assert.ok(missing.shared.includes(to));
  resolvePreservedWorkspaceFiles(original, shared, 'projects', [{ ...missing, use: 'shared' }], entry);
  assert.equal(existsSync(to), false);
  resolvePreservedWorkspaceFiles(original, shared, 'projects', [{ ...missing, use: 'original' }], entry);
  assert.equal(readFileSync(to, 'utf8'), 'only account copy'); assert.equal(readFileSync(from, 'utf8'), 'only account copy');
  writeFileSync(to, 'new shared');
  assert.throws(() => resolvePreservedWorkspaceFiles(original, shared, 'projects', [{ ...missing, use: 'original' }], entry), /변경/);
  assert.equal(readFileSync(to, 'utf8'), 'new shared');
});
