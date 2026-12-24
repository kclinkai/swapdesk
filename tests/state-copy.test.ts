import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, truncateSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { Controller } from '../electron/controller';
import { stateCopyNames } from '../electron/state-file';
import { Store } from '../electron/store';
import { temporary } from './helpers';

const [copy, earlier] = stateCopyNames;
const host = { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {}, copyText: async () => {}, readText: async () => '' };

test('a copy shares the saved state, keeps the one before it and writes nothing while the state is unchanged', t => {
  const directory = join(temporary(t), 'app'), calls: string[] = [];
  const store = new Store(directory, {}, 'ko'); store.commit({ recentProjects: [{ cwd: '/first', lastUsedAt: 1 }] });
  utimesSync(store.file, 1_000_000, 1_000_000);
  const first = readFileSync(store.file); store.keepCopy();
  assert.deepEqual(readFileSync(join(directory, copy)), first); assert.equal(lstatSync(join(directory, copy)).mode & 0o777, 0o600);
  assert.equal(lstatSync(join(directory, copy)).mtimeMs, 1_000_000_000, 'a copy keeps the time of its save');
  const inode = lstatSync(join(directory, copy)).ino; store.keepCopy();
  assert.equal(lstatSync(join(directory, copy)).ino, inode); assert.equal(existsSync(join(directory, earlier)), false);

  store.commit({ recentProjects: [{ cwd: '/second', lastUsedAt: 2 }] }); const second = readFileSync(store.file);
  const counted = new Store(directory, { fsyncSync: () => { calls.push('sync'); }, writeSync: ((...args: unknown[]) => { calls.push('write'); return (args[3] as number); }) as never });
  counted.keepCopy();
  assert.deepEqual([readFileSync(join(directory, copy)), readFileSync(join(directory, earlier)), calls], [second, first, []]);
  assert.equal(readdirSync(directory).some(name => name.endsWith('.tmp')), false);
});

test('a volume without clones gets a full copy', t => {
  const directory = join(temporary(t), 'app'), store = new Store(directory, { cloneStateTemporary: () => -1 }); store.keepCopy();
  assert.deepEqual(readFileSync(join(directory, copy)), readFileSync(store.file));
});

test('a state changed by another program never replaces a good copy', t => {
  const directory = join(temporary(t), 'app'), store = new Store(directory), { file } = store; store.keepCopy();
  const kept = readFileSync(join(directory, copy), 'utf8');
  store.commit({ recentProjects: [{ cwd: '/later', lastUsedAt: 2 }] }); truncateSync(file, 40);
  assert.throws(() => store.keepCopy());
  assert.equal(readFileSync(join(directory, copy), 'utf8'), kept); assert.equal(existsSync(join(directory, earlier)), false);
  assert.equal(readdirSync(directory).some(name => name.endsWith('.tmp')), false);
});

test('quitting keeps the last saved state and reports a copy that failed', async t => {
  let c!: Controller; const home = realpathSync(temporary(t, () => c.shutdown())), directory = join(home, '.swapdesk');
  c = new Controller(home, directory, host, () => {}); c.store.commit({ recentProjects: [{ cwd: '/last', lastUsedAt: 1 }] });
  await c.shutdown();
  assert.deepEqual(readFileSync(join(directory, copy)), readFileSync(c.store.file));
  c = new Controller(home, directory, host, () => {}); c.store.keepCopy = () => { throw new Error('EPERM'); };
  c.keepStateCopy(); c.keepStateCopy();
  assert.equal(c.store.state.activities.filter(event => event.title === '저장 파일의 사본을 남기지 못했습니다.').length, 1);
});
