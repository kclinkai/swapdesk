import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

const day = 86_400_000;

export function storageFixture(root: string) {
  if (!/^swapdesk-(?:test|headless)-[a-z0-9]+$/i.test(basename(root)) ||
      dirname(root) !== realpathSync(tmpdir()) || realpathSync(root) !== root)
    throw new Error('Expected a temporary test home');
  const home = join(root, '.codex'), binary = join(root, 'storage-cli.mjs');
  const source = readFileSync(join(process.cwd(), 'tests/fixtures/storage-cli.mjs'), 'utf8');
  writeFileSync(binary, '#!' + process.execPath + '\nconst fixtureRoot = ' + JSON.stringify(root) + ';\n' + source, { mode: 0o700, flag: 'wx' });
  mkdirSync(home, { mode: 0o700 });
  function make(age = 90, options: { parent?: string; archived?: boolean; id?: string } = {}) {
    const id = options.id ?? randomUUID();
    const folder = join(home, options.archived ? 'archived_sessions' : 'sessions/2026/04/01');
    mkdirSync(folder, { recursive: true });
    const path = join(folder, 'rollout-2026-04-01T08-09-10-' + id + '.jsonl');
    const at = (Date.now() - age * day) / 1000;
    const timestamp = new Date(at * 1000).toISOString();
    const meta = { timestamp, type: 'session_meta', payload: { id, timestamp, cwd: root, originator: 'swapdesk-offline-test', parent_thread_id: options.parent } };
    const body = { timestamp, type: 'response_item', payload: { prompt: 'secret fixture content' } };
    writeFileSync(path, JSON.stringify(meta) + '\n' + JSON.stringify(body) + '\n', { mode: 0o600, flag: 'wx' });
    utimesSync(path, at, at);
    return { path, id, bytes: statSync(path).size };
  }
  return { home, binary, make };
}
