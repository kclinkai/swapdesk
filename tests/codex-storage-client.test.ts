import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { resolveCliCapabilities } from '../electron/cli-capabilities';
import { connectStorage } from '../electron/codex-storage-client';
import { directoryIdentity } from '../electron/file-publication';
import { ChildScope } from '../electron/runtime';
import { emptyState } from '../electron/store';
import { storageFixture } from './fixtures/storage-home';
import { temporary } from './helpers';

function client(t: TestContext) {
  const scope = new ChildScope();
  const root = realpathSync(temporary(t, () => scope.shutdown()));
  const { home, binary } = storageFixture(root);
  const settings = { ...emptyState().settings, codexPath: binary };
  const connect = async () => {
    const result = await connectStorage(root, () => settings, scope, directoryIdentity(home), new AbortController().signal);
    if (typeof result === 'string') return result;
    await result.close();
    return 'connected';
  };
  return { scope, root, home, binary, settings, connect };
}

test('storage rechecks cleanup parameters on probe expiry and on executable change', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { root, binary, connect } = client(t);
  appendFileSync(binary, `
if (args[1] === 'generate-json-schema') {
  const { required, listRequired, attached } = JSON.parse(readFileSync(join(fixtureRoot, 'contract'), 'utf8'));
  const folder = join(home, 'schema', 'v2');
  writeFileSync(join(folder, 'ThreadDeleteParams.json'), JSON.stringify({ required, properties: {
    threadId: { type: 'string' }, savedSideChatIds: { type: ['array', 'null'] }, mode: { type: 'string' },
  } }));
  writeFileSync(join(folder, 'ThreadListParams.json'), JSON.stringify({ required: listRequired, properties: {
    ancestorThreadId: { type: ['string', 'null'] }, archived: { type: ['boolean', 'null'] },
    attachedToThreadId: attached, useStateDbOnly: { type: 'boolean' }, sourceKinds: { type: ['array', 'null'] },
  } }));
}
`);
  const contract = (required: unknown, attached: unknown = { type: ['string', 'null'] }, listRequired?: string[]) =>
    writeFileSync(join(root, 'contract'), JSON.stringify({ required, attached, listRequired }));
  contract(['threadId']);
  assert.equal(await connect(), 'connected');
  contract(['threadId', 'mode']);
  now += 9999;
  assert.equal(await connect(), 'connected');
  now++;
  assert.equal(await connect(), 'cli-unsupported');
  contract(['threadId', 'savedSideChatIds']);
  assert.equal(await connect(), 'cli-unsupported');
  contract('threadId');
  assert.equal(await connect(), 'cli-unsupported');
  contract(['threadId'], false);
  assert.equal(await connect(), 'cli-unsupported');
  contract(['threadId'], { type: 'boolean' });
  assert.equal(await connect(), 'cli-unsupported');
  contract(['threadId'], {}, ['ancestorThreadId']);
  assert.equal(await connect(), 'cli-unsupported');
  contract(['threadId'], {}, ['archived', 'sourceKinds', 'limit']);
  assert.equal(await connect(), 'connected');
  contract(['threadId', 'mode']);
  appendFileSync(binary, '\n// replacement\n');
  assert.equal(await connect(), 'cli-unsupported');
});

test('a changed CLI selection skips obsolete schema generation and an obsolete server is closed', async t => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { scope, binary, settings, connect } = client(t);
  const start = scope.spawn.bind(scope), stages: string[] = [];
  scope.spawn = (file, args, options) => {
    const child = start(file, args, options);
    stages.push(args[1] ?? args[0]);
    if (args[0] === '--help') child.once('close', () => { settings.codexPath = binary + '.changed'; });
    if (args.length === 1 && args[0] === 'app-server')
      child.stdout.once('data', () => appendFileSync(binary, '\n// replacement\n'));
    return child;
  };
  assert.equal(await connect(), 'cli-unavailable');
  assert.deepEqual(stages, ['--version', '--help']);
  settings.codexPath = binary;
  assert.equal(await connect(), 'cli-unavailable');
  assert.deepEqual(stages, ['--version', '--help', 'generate-json-schema', 'app-server']);
  assert.equal(scope.size, 0);
});

for (const stage of ['--help', 'initialize']) {
  test(`storage stops after ${stage} if the profile folder was replaced`, async t => {
    const { scope, home, connect } = client(t);
    const start = scope.spawn.bind(scope), stages: string[] = [];
    const replace = () => {
      renameSync(home, home + '.previous');
      mkdirSync(home, { mode: 0o700 });
    };
    scope.spawn = (file, args, options) => {
      const child = start(file, args, options);
      const command = args[1] ?? args[0];
      stages.push(command);
      if (stage === '--help' && command === '--help') child.once('close', replace);
      if (stage === 'initialize' && command === 'app-server') child.stdout.once('data', replace);
      return child;
    };
    await assert.rejects(connect(), /변경 여부/);
    assert.deepEqual(stages, stage === '--help' ? ['--version', '--help'] :
      ['--version', '--help', 'generate-json-schema', 'app-server']);
    assert.equal(scope.size, 0);
  });
}

for (const stage of ['--version', 'generate-json-schema']) {
  test(`stopping a storage scan releases ${stage} without disrupting a shared probe`, async t => {
    const { scope, root, home, binary, settings } = client(t);
    const started = join(root, 'started'), resume = join(root, 'resume');
    writeFileSync(binary, readFileSync(binary, 'utf8').replace('const args =', `
if (process.argv.includes('${stage}') && !existsSync(join(fixtureRoot, 'resume'))) {
  writeFileSync(join(fixtureRoot, 'started'), process.cwd(), { flag: 'wx' });
  while (!existsSync(join(fixtureRoot, 'resume'))) await delay(5);
}
const args =`));
    const controller = new AbortController();
    const operation = connectStorage(root, () => settings, scope, directoryIdentity(home), controller.signal);
    const stopped = assert.rejects(operation, { name: 'AbortError' });
    for (let i = 0; i < 1000 && !existsSync(started); i++) await delay(5);
    assert(existsSync(started));
    const shared = resolveCliCapabilities('codex', root, settings, scope, { capability: 'codex-rpc' });
    controller.abort();
    try {
      await Promise.race([stopped, delay(2000, null, { ref: false }).then(() => assert.fail('scan still waiting on CLI'))]);
      if (stage === 'generate-json-schema') {
        assert.equal(scope.size, 0);
        assert(!existsSync(readFileSync(started, 'utf8')));
      } else assert.ok(scope.size >= 1);
    } finally {
      writeFileSync(resume, '');
      assert.equal((await shared).available, true);
      await stopped;
    }
    const retry = await connectStorage(root, () => settings, scope, directoryIdentity(home), new AbortController().signal);
    assert(typeof retry !== 'string');
    await retry.close();
    assert.equal(scope.size, 0);
  });
}
