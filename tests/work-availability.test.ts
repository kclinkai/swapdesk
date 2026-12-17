import { test } from 'node:test';
import assert from 'node:assert/strict';
import { workStartReason } from '../shared/work-availability';
import { account, temporary } from './helpers';

test('manual work accepts a connected subscription despite unavailable usage', t => {
  const value = account(temporary(t), { provider: 'codex', identity: 'verified' });
  value.usage.error = 'owned network failure';
  assert.equal(workStartReason(value), undefined);
  value.usage.codexAccess = { accountId: null, ordinaryUsageAllowed: false, spendControlReached: null, rateLimitReachedType: null };
  assert.match(workStartReason(value)!, /일반 사용/);
});

test('all work entry points can explain login, subscription and CLI requirements', t => {
  const value = account(temporary(t));
  assert.ok(workStartReason(undefined));
  assert.match(workStartReason(value)!, /신원/);
  assert.match(workStartReason({ ...value, identity: '  ' })!, /신원/);
  assert.ok(workStartReason({ ...value, auth: 'signed-out' }));
  assert.ok(workStartReason({ ...value, subscription: false }));
  assert.equal(workStartReason(value, { claude: { available: false, path: '', reason: 'owned unavailable CLI' }, codex: { available: false, path: '' } }), 'owned unavailable CLI');
});
