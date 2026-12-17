import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs, { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { openReadonlySqliteSnapshot, readReadonlySqlite } from '../electron/sqlite-readonly';
import { temporary } from './helpers';

function inventory(root: string) {
  const result: Record<string, unknown> = {};
  const visit = (path: string, key: string) => {
    const stat = lstatSync(path, { bigint: true });
    result[key] = { dev: String(stat.dev), ino: String(stat.ino), mode: String(stat.mode), size: String(stat.size), mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs), ...(stat.isFile() ? { hash: createHash('sha256').update(readFileSync(path)).digest('hex') } : {}) };
    if (stat.isDirectory()) for (const entry of readdirSync(path)) visit(join(path, entry), key + '/' + entry);
  };
  visit(root, '.'); return result;
}
function fixture(t: Parameters<typeof temporary>[0]) {
  const root = realpathSync(temporary(t)), path = join(root, 'owned.sqlite');
  const db = new DatabaseSync(path); db.exec('CREATE TABLE facts(value INTEGER NOT NULL); INSERT INTO facts VALUES(1)'); db.close();
  return { root, path };
}
function value(db: DatabaseSync) { return db.prepare('SELECT value FROM facts').get()?.value; }
function shadowPath(db: DatabaseSync) { return String(db.prepare('PRAGMA database_list').get()?.file); }
function recoverableWal(path: string) {
  const script = "import {DatabaseSync} from 'node:sqlite'; const db=new DatabaseSync(process.argv[1]); db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE facts SET value=2'); process.stdout.write('committed',()=>process.kill(process.pid,'SIGKILL'));";
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, path], { encoding: 'utf8', timeout: 5000 });
  assert.equal(child.error, undefined); assert.equal(child.signal, 'SIGKILL'); assert.equal(child.stdout, 'committed');
  assert.ok(existsSync(path + '-wal')); assert.ok(existsSync(path + '-shm')); unlinkSync(path + '-shm');
}

for (const mode of ['live WAL', 'recovery WAL without SHM'] as const) test(`readonly shadow replays ${mode} while preserving all original bytes and write metadata`, t => {
  const { root, path } = fixture(t); let writer: DatabaseSync | undefined;
  if (mode === 'live WAL') { writer = new DatabaseSync(path); writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE facts SET value=2'); }
  else recoverableWal(path);
  const modes = new Map<string, number>(), unlink = fs.unlinkSync;
  const mock = t.mock.method(fs, 'unlinkSync', (file: string) => {
    for (const name of [file, dirname(file)]) modes.set(name, lstatSync(name).mode & 0o777);
    unlink(file);
  }); syncBuiltinESMExports();
  try {
    const before = inventory(root), reader = openReadonlySqliteSnapshot(path, [root]), shadow = shadowPath(reader.db);
    try {
      assert.equal(value(reader.db), 2, 'The committed WAL must be read, rather than the stale immutable main database.');
      assert.ok(relative(root, shadow).startsWith('..'));
      assert.equal(modes.get(dirname(shadow)), 0o700);
      for (const suffix of ['', '-wal', '-shm']) assert.equal(modes.get(shadow + suffix), 0o600);
      assert.equal(existsSync(dirname(shadow)), false);
      assert.throws(() => reader.db.exec('UPDATE facts SET value=3'), /readonly/i);
    } finally { reader.close(); }
    assert.equal(existsSync(dirname(shadow)), false); assert.deepEqual(inventory(root), before);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); writer?.close(); }
});

test('a detached WAL reader keeps its pages after a checkpoint and never cleans a reused path', t => {
  const { root, path } = fixture(t), writer = new DatabaseSync(path), scratch = temporary(t);
  const inherited = process.env.TMPDIR; process.env.TMPDIR = scratch;
  try {
    writer.exec('PRAGMA journal_mode=WAL; UPDATE facts SET value=2');
    const reader = openReadonlySqliteSnapshot(path, [root]), shadow = shadowPath(reader.db);
    try {
      assert.equal(dirname(dirname(shadow)), realpathSync(scratch));
      mkdirSync(dirname(shadow));
      for (const suffix of ['', '-wal', '-shm']) writeFileSync(shadow + suffix, 'new file');
      const replacements = inventory(scratch);
      writer.exec('UPDATE facts SET value=3; PRAGMA wal_checkpoint(TRUNCATE)');
      reader.db.exec('PRAGMA shrink_memory');
      assert.equal(value(reader.db), 2);
      assert.throws(() => reader.close(), /변경/);
      assert.deepEqual(inventory(scratch), replacements);
      assert.equal(value(writer), 3);
    } finally { reader.close(); }
  } finally {
    if (inherited === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = inherited;
    writer.close();
  }
});

test('readonly shadow never opens or copies source SHM and allows another reader to change its read index', t => {
  const { root, path } = fixture(t), writer = new DatabaseSync(path); writer.exec('PRAGMA journal_mode=WAL; UPDATE facts SET value=2');
  const original = fs.openSync, observe = () => {
    const fd = original(path + '-shm', 'r');
    try { return readFileSync(fd); } finally { fs.closeSync(fd); }
  }, mock = t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
    assert.notEqual(String(args[0]), path + '-shm', 'The original SHM must not be opened by the snapshot reader.');
    return original(...args);
  }); syncBuiltinESMExports();
  try {
    const reader = openReadonlySqliteSnapshot(path, [root]);
    try {
      assert.equal(value(reader.db), 2);
      const before = observe(), observer = new DatabaseSync(path, { readOnly: true });
      try { assert.equal(value(observer), 2); } finally { observer.close(); }
      assert.notDeepEqual(observe(), before, 'An independent SQLite reader changed only its legitimate read index.');
    }
    finally { reader.close(); }
  } finally { mock.mock.restore(); syncBuiltinESMExports(); writer.close(); }
});

for (const mode of ['DELETE', 'PERSIST', 'TRUNCATE'] as const) test(`readonly shadow supports a committed cold ${mode} journal`, t => {
  const { root, path } = fixture(t), writer = new DatabaseSync(path);
  writer.exec(`PRAGMA journal_mode=${mode}; UPDATE facts SET value=2`); writer.close();
  if (mode === 'PERSIST') assert.ok(readFileSync(path + '-journal').subarray(0, 28).every(byte => byte === 0));
  if (mode === 'TRUNCATE') assert.equal(lstatSync(path + '-journal').size, 0);
  const before = inventory(root); assert.equal(readReadonlySqlite(path, [root], value), 2); assert.deepEqual(inventory(root), before);
});

test('an active rollback journal with dirty spilled pages cannot be read as committed Goal data', t => {
  const { root, path } = fixture(t), writer = new DatabaseSync(path);
  writer.exec("CREATE TABLE pages(id INTEGER PRIMARY KEY, value TEXT); PRAGMA cache_size=1; PRAGMA synchronous=FULL; BEGIN; INSERT INTO pages(value) VALUES(hex(randomblob(4096))); INSERT INTO pages(value) SELECT value FROM pages; INSERT INTO pages(value) SELECT value FROM pages; COMMIT; BEGIN IMMEDIATE; UPDATE pages SET value=hex(randomblob(4096)); UPDATE facts SET value=999");
  try {
    assert.ok(readFileSync(path + '-journal').subarray(0, 28).some(byte => byte !== 0));
    const before = inventory(root); assert.throws(() => openReadonlySqliteSnapshot(path, [root]), /rollback journal/); assert.deepEqual(inventory(root), before);
  } finally { writer.exec('ROLLBACK'); writer.close(); }
});

test('unknown partial rollback journals and linked or nonregular sidecars fail before SQLite source access', t => {
  for (const suffix of ['-wal', '-journal', '-shm']) {
    const { root, path } = fixture(t), outside = join(root, 'preserved'); writeFileSync(outside, 'preserved'); symlinkSync(outside, path + suffix);
    assert.throws(() => openReadonlySqliteSnapshot(path, [root])); assert.equal(readFileSync(outside, 'utf8'), 'preserved');
  }
  const { root, path } = fixture(t); writeFileSync(path + '-journal', Buffer.alloc(8));
  assert.throws(() => openReadonlySqliteSnapshot(path, [root]), /rollback journal/);
  unlinkSync(path + '-journal'); mkdirSync(path + '-wal'); assert.throws(() => openReadonlySqliteSnapshot(path, [root]));
});

for (const mutation of ['WAL commit', 'checkpoint'] as const) test(`${mutation} during paired snapshot capture refuses the mixed epoch`, t => {
  const { root, path } = fixture(t), writer = new DatabaseSync(path); writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE facts SET value=2');
  const read = fs.readSync; let changed = false;
  const mock = t.mock.method(fs, 'readSync', (...args: any[]) => {
    const count = (read as any)(...args);
    if (!changed) { changed = true; writer.exec(mutation === 'WAL commit' ? 'UPDATE facts SET value=3' : 'PRAGMA wal_checkpoint(TRUNCATE)'); }
    return count;
  }); syncBuiltinESMExports();
  try { assert.throws(() => openReadonlySqliteSnapshot(path, [root]), /변경/); assert.ok(changed); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); writer.close(); }
});

test('replaced source files fail final readback while the owned shadow is always removed', t => {
  const { root, path } = fixture(t), reader = openReadonlySqliteSnapshot(path, [root]), shadow = shadowPath(reader.db);
  assert.equal(value(reader.db), 1); renameSync(path, path + '.preserved'); writeFileSync(path, 'foreign replacement');
  assert.throws(() => reader.close(), /변경/); assert.equal(existsSync(dirname(shadow)), false); assert.equal(readFileSync(path, 'utf8'), 'foreign replacement');
});

test('source byte changes are refused even when filesystem stamps report their captured values', t => {
  const { root, path } = fixture(t), stamp = lstatSync(path, { bigint: true }), lstat = fs.lstatSync, fstat = fs.fstatSync;
  let shadow = '', lsMock: ReturnType<typeof t.mock.method> | undefined, fdMock: ReturnType<typeof t.mock.method> | undefined;
  try {
    assert.throws(() => readReadonlySqlite(path, [root], db => {
      shadow = shadowPath(db); assert.equal(value(db), 1);
      const writer = new DatabaseSync(path); writer.exec('UPDATE facts SET value=2'); writer.close();
      lsMock = t.mock.method(fs, 'lstatSync', (...args: any[]) => String(args[0]) === path ? stamp : (lstat as any)(...args));
      fdMock = t.mock.method(fs, 'fstatSync', (...args: any[]) => {
        const stat = (fstat as any)(...args); return String(stat.dev) === String(stamp.dev) && String(stat.ino) === String(stamp.ino) ? stamp : stat;
      }); syncBuiltinESMExports();
      return value(db);
    }), /변경/);
    assert.equal(existsSync(dirname(shadow)), false);
  } finally { lsMock?.mock.restore(); fdMock?.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(readReadonlySqlite(path, [root], value), 2, 'The external committed update must remain intact.');
});

test('read, source verification and close errors are preserved together and cleanup still runs', t => {
  const { root, path } = fixture(t), close = DatabaseSync.prototype.close; let shadow = '';
  const mock = t.mock.method(DatabaseSync.prototype, 'close', function(this: DatabaseSync) { close.call(this); throw new Error('owned injected close failure'); });
  try {
    assert.throws(() => readReadonlySqlite(path, [root], db => {
      shadow = shadowPath(db); writeFileSync(path, 'changed while reading'); throw new Error('owned injected read failure');
    }), error => {
      assert.ok(error instanceof AggregateError); const text = error.errors.map(String).join('\n');
      assert.match(text, /injected read failure/); assert.match(text, /injected close failure/); assert.match(text, /변경/); return true;
    });
    assert.ok(shadow); assert.equal(existsSync(dirname(shadow)), false);
  } finally { mock.mock.restore(); }
});

test('an actual SQLite query failure removes its shadow without changing the original', t => {
  const { root, path } = fixture(t), before = inventory(root); let shadow = '';
  assert.throws(() => readReadonlySqlite(path, [root], db => { shadow = shadowPath(db); db.exec('SELECT * FROM missing_owned_table'); }), /no such table/);
  assert.ok(shadow); assert.equal(existsSync(dirname(shadow)), false); assert.deepEqual(inventory(root), before);
});

test('a failed shadow copy removes the owned partial file before returning its error', t => {
  const { root, path } = fixture(t), before = inventory(root), create = fs.mkdtempSync, write = fs.writeSync; let scratch = '';
  const mkMock = t.mock.method(fs, 'mkdtempSync', (...args: any[]) => { const result = (create as any)(...args); if (String(args[0]).includes('swapdesk-sqlite-read-')) scratch = String(result); return result; });
  const writeMock = t.mock.method(fs, 'writeSync', (...args: any[]) => { (write as any)(...args); throw new Error('owned partial copy failure'); }); syncBuiltinESMExports();
  try { assert.throws(() => openReadonlySqliteSnapshot(path, [root]), /partial copy failure/); assert.ok(scratch); assert.equal(existsSync(scratch), false); assert.deepEqual(inventory(root), before); }
  finally { mkMock.mock.restore(); writeMock.mock.restore(); syncBuiltinESMExports(); }
});

test('a database beyond 256 MiB is streamed into a private shadow without changing the source', t => {
  const { root, path } = fixture(t); truncateSync(path, 257 * 1024 * 1024);
  const before = lstatSync(path, { bigint: true });
  assert.equal(readReadonlySqlite(path, [root], value), 1);
  const after = lstatSync(path, { bigint: true });
  for (const key of ['ino', 'size', 'mtimeNs', 'ctimeNs'] as const) assert.equal(after[key], before[key]);
  assert.equal(existsSync(path + '-shm'), false);
});

test('an inherited temp path within the app or provider scope uses an outside owned directory', t => {
  const { root, path } = fixture(t), original = process.env.TMPDIR; process.env.TMPDIR = root;
  try {
    const before = inventory(root), reader = openReadonlySqliteSnapshot(path, [root]), shadow = shadowPath(reader.db);
    try { assert.equal(value(reader.db), 1); assert.ok(relative(root, shadow).startsWith('..')); }
    finally { reader.close(); }
    assert.deepEqual(inventory(root), before); assert.equal(existsSync(dirname(shadow)), false);
  } finally { if (original === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = original; }
});

test('a symlink temporary root falls back to an outside private directory without following the link', t => {
  const { root, path } = fixture(t), link = join(root, 'scratch-link'), inherited = process.env.TMPDIR;
  symlinkSync(root, link); process.env.TMPDIR = link;
  try {
    const reader = openReadonlySqliteSnapshot(path, [root]), shadow = shadowPath(reader.db);
    try { assert.equal(value(reader.db), 1); assert.ok(relative(root, shadow).startsWith('..')); }
    finally { reader.close(); }
    assert.equal(existsSync(dirname(shadow)), false);
  } finally { if (inherited === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = inherited; }
});
