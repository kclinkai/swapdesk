import assert from 'node:assert/strict';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const args = process.argv.slice(2);
const home = process.env.CODEX_HOME;
if (args[0] === '--version') console.log('codex-cli fixture');
else if (args[0] === '--help') console.log('app-server resume login --no-daemon --no-alt-screen');
else if (args[1] === '--help') console.log(args[0] === 'app-server'
  ? 'app-server generate-json-schema'
  : 'exec --ephemeral --json --skip-git-repo-check --ignore-user-config --model --sandbox --disable');
else if (args[0] === 'app-server' && args[1] === 'generate-json-schema') {
  assert.equal(realpathSync(home), process.cwd());
  assert.equal(process.env.CODEX_SQLITE_HOME, home);
  assert.deepEqual(args.slice(2, 4), ['--experimental', '--out']);
  const folder = join(home, 'schema', 'v2');
  assert.equal(args[4], join(home, 'schema'));
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'ThreadDeleteParams.json'), JSON.stringify({ properties: { threadId: { type: 'string' } }, required: ['threadId'] }));
  writeFileSync(join(folder, 'ThreadListParams.json'), JSON.stringify({ properties: {
    ancestorThreadId: {}, archived: {}, attachedToThreadId: {}, useStateDbOnly: {}, sourceKinds: {},
  } }));
} else {
  assert.deepEqual(args, ['app-server']);
  assert.equal(process.cwd(), home);
  assert.equal(process.env.CODEX_SQLITE_HOME, home);
  assert.equal(realpathSync(home), home);
  assert(home.startsWith(fixtureRoot + '/'));
  const mode = () => existsSync(join(home, 'mode')) ? readFileSync(join(home, 'mode'), 'utf8') : '';
  function rows(archived) {
    const root = join(home, archived ? 'archived_sessions' : 'sessions');
    if (!existsSync(root)) return [];
    return readdirSync(root, { recursive: true }).filter(name => name.endsWith('.jsonl')).map(name => {
      const path = join(root, name);
      assert.equal(realpathSync(path), path);
      const { payload } = JSON.parse(readFileSync(path, 'utf8').split('\n')[0]);
      const { id, parent_thread_id: parentThreadId } = payload;
      // Codex lists the folder of the latest turn. The file keeps the first one.
      const cwd = mode().startsWith('moved:') ? mode().slice(6) : payload.cwd;
      assert.equal(payload.originator, 'swapdesk-offline-test');
      return {
        id, sessionId: id, cwd, path, cliVersion: 'fixture', source: 'cli', projectId: null, modelProvider: 'openai',
        ephemeral: false, preview: 'never copy this prompt', turns: [], status: { type: 'notLoaded' }, name: 'Example',
        createdAt: 1, updatedAt: Math.floor(statSync(path).mtimeMs / 1000), parentThreadId,
      };
    });
  }
  const send = message => process.stdout.write(JSON.stringify(message) + '\n');
  for await (const line of createInterface({ input: process.stdin })) {
    const { method, id, params } = JSON.parse(line);
    if (method === 'initialized') continue;
    let result = {};
    if (method === 'thread/list') {
      const related = params.ancestorThreadId || params.attachedToThreadId;
      const data = rows(params.archived).filter(row => !related || row.parentThreadId === related);
      result = { data, nextCursor: null };
    } else if (method === 'thread/loaded/list') {
      result = { data: mode().startsWith('loaded:') ? [mode().slice(7)] : [], nextCursor: null };
    } else if (method === 'thread/read' || method === 'thread/delete') {
      const thread = [...rows(true), ...rows(false)].find(row => row.id === params.threadId);
      assert(thread);
      if (method === 'thread/read') {
        assert.equal(params.includeTurns, false);
        if (mode() === 'open-on-read') {
          const fd = openSync(thread.path, 'r');
          process.once('exit', () => closeSync(fd));
          writeFileSync(join(home, 'opened'), thread.id);
        }
        if (mode() === 'late-cascade' && existsSync(join(home, 'requested')))
          send({ method: 'thread/deleted', params: { threadId: 'unexpected' } });
        if (mode() === 'wait-for-shutdown' && existsSync(join(home, 'requested'))) {
          // The parent may terminate this process the instant it sees the marker.
          writeFileSync(join(home, 'checking-next.tmp'), thread.id);
          renameSync(join(home, 'checking-next.tmp'), join(home, 'checking-next'));
          continue; // Leave thread/read pending until shutdown closes the connection.
        }
        result = { thread };
      } else {
        assert.deepEqual(Object.keys(params), ['threadId']);
        appendFileSync(join(home, 'requested'), thread.id + '\n');
        if (mode() === 'pause') await delay(400);
        if (mode().startsWith('protect:')) {
          const job = join(home, 'automations', 'active');
          mkdirSync(job, { recursive: true, mode: 0o700 });
          writeFileSync(join(job, 'automation.toml'), 'kind="heartbeat"\nthread_id="' + mode().slice(8) + '"\n', { mode: 0o600 });
        }
        if (mode() !== 'retained') unlinkSync(thread.path);
        while (mode() === 'hold-delete-reply') await delay(10);
        if (mode() === 'lost') process.exit(0);
        if (mode() === 'cascade') send({ method: 'thread/deleted', params: { threadId: 'unexpected' } });
        send({ method: 'thread/deleted', params: { threadId: thread.id } });
      }
    } else assert.equal(method, 'initialize');
    send({ id, result });
  }
}
