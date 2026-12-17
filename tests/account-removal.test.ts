import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountRemovalRecords } from '../shared/account-removal';
import type { ManagedSession, SwitchOperation } from '../shared/types';

test('account removal preview and commit select the same archived sessions and switch history', () => {
  const session = (id: string, accountId: string, kind: 'login' | 'work'): ManagedSession => ({
    id, accountId, kind, name: id, provider: 'codex', state: 'stopped', cwd: '/', nativeId: null, transcript: null, startedAt: 0,
  });
  const sessions = [session('login', 'a', 'login'), { ...session('past', 'a', 'work'), archivedAt: 1 }, session('other', 'b', 'work')];
  const operation = (id: string, targetId: string, source: string, target: string, sessionId = 'old'): SwitchOperation => ({
    id, targetId, provider: 'codex', previewId: id, revision: 1, status: 'complete', createdAt: 1, updatedAt: 2,
    entries: [{ sessionId, name: 'old', phase: 'completed', source: { accountId: source, nativeId: null, transcript: null },
      target: { accountId: target, nativeId: null, transcript: null } }],
  });
  const switchOperations = [
    operation('overall', 'a', 'c', 'b'), operation('from', 'c', 'a', 'c'), operation('to', 'c', 'c', 'a'),
    operation('session', 'c', 'b', 'c', 'past'), operation('unrelated', 'c', 'b', 'c', 'other'),
  ];
  const result = accountRemovalRecords({ sessions, switchOperations }, 'a');
  assert.deepEqual(result.removed, sessions.slice(0, 2));
  assert.deepEqual(result.sessions, sessions.slice(2));
  assert.deepEqual(result.switchOperations, switchOperations.slice(-1));
  assert.equal(sessions.length, 3);
  assert.equal(switchOperations.length, 5);
});
