import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Controller } from '../electron/controller';
import { rebindRevision } from '../electron/profile-roots';
import { account, readStoredState, temporary } from './helpers';
import type { Account, ManagedSession } from '../shared/types';

const company = { orgId: '11111111-1111-4111-8111-111111111111', orgName: 'Company Team', subscriptionType: 'team' };
const personal = { orgId: '22222222-2222-4222-8222-222222222222', orgName: 'Personal', subscriptionType: 'max' };
const refusal = '이메일은 같지만 등록한 조직(Company Team)이 아니라 다른 조직(Personal)으로 로그인했습니다. 등록한 조직으로 다시 로그인하세요. 다른 조직을 쓰려면 새 계정으로 등록하세요.';

function setup(t: TestContext) {
  const controllers: Controller[] = [];
  const home = temporary(t, async () => { for (const controller of controllers) await controller.shutdown(); });
  const open = async () => {
    const controller = new Controller(home, join(home, '.swapdesk'), { openFolder: async () => {}, pickDirectory: async () => null, setLaunchAtLogin: () => {}, copyText: async () => {}, readText: async () => '' }, () => {});
    controller.store.state.settings.claudePath = resolve('tests/fixtures/fake-cli.mjs');
    controllers.push(controller); await controller.init(); return controller;
  };
  return { home, open };
}
// The field names come from `claude auth status --json` in Claude Code 2.1.354.
function answer(a: Account, organization: Partial<Record<keyof typeof company, string | null>>) {
  writeFileSync(join(a.directory, '.fixture-identity-response.json'), JSON.stringify({ code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'same@example.test', ...organization }) }));
}
async function login(controller: Controller, a: Account) {
  const session = await controller.invoke({ type: 'account.login', id: a.id }) as ManagedSession;
  const end = Date.now() + 10000;
  // A completed login is followed by a check of the limits.
  while (!['complete', 'error'].includes(session.loginState!) || controller.snapshot().refreshingAccountIds.length) { assert.ok(Date.now() < end, 'login did not finish'); await delay(20); }
  return session;
}
const start = (controller: Controller, a: Account, cwd: string) => controller.invoke({ type: 'session.start', id: a.id, cwd, name: 'work', cols: 80, rows: 24 }) as Promise<ManagedSession>;

test('signing in to another organization with the same email is refused until the registered one returns', async t => {
  const { home, open } = setup(t), controller = await open();
  const a = await controller.invoke({ type: 'account.add', provider: 'claude', name: 'Work' }) as Account;
  answer(a, company);
  assert.equal((await login(controller, a)).loginState, 'complete');
  answer(a, personal);
  const refused = await login(controller, a);
  assert.deepEqual([refused.loginState, refused.error], ['error', refusal]);
  assert.deepEqual([a.auth, a.authError, a.plan], ['error', refusal, 'team']);
  await assert.rejects(start(controller, a, home));

  answer(a, company);
  assert.equal((await login(controller, a)).loginState, 'complete');
  assert.equal((await start(controller, a, home)).accountId, a.id);

  // The other organization stays usable as its own account.
  const b = await controller.invoke({ type: 'account.add', provider: 'claude', name: 'Personal' }) as Account;
  answer(b, personal);
  assert.equal((await login(controller, b)).loginState, 'complete');
});

test('an organization changed outside the app stops the next work before it starts', async t => {
  const { home, open } = setup(t), controller = await open();
  const a = await controller.invoke({ type: 'account.add', provider: 'claude', name: 'Work' }) as Account;
  answer(a, company); await login(controller, a);
  answer(a, personal);
  await assert.rejects(start(controller, a, home), { code: 'auth', message: refusal });
  assert.equal(controller.store.state.sessions.filter(session => session.kind === 'work' && session.state !== 'error').length, 0);
});

test('an account saved without an organization adopts the first one it reads and refuses a later change', async t => {
  const { home, open } = setup(t);
  let controller = await open();
  const added = await controller.invoke({ type: 'account.add', provider: 'claude', name: 'Work' }) as Account;
  answer(added, { subscriptionType: 'team' }); await login(controller, added);
  await controller.shutdown();
  const file = join(home, '.swapdesk/state.json');
  assert.ok(!readFileSync(file, 'utf8').includes('organization'));

  controller = await open();
  const a = controller.store.state.accounts[0], before = { id: a.id, identity: a.identity, email: a.email };
  answer(a, company);
  await controller.invoke({ type: 'account.refresh', id: a.id });
  assert.deepEqual({ id: a.id, identity: a.identity, email: a.email }, before);
  assert.deepEqual([a.auth, a.authError], ['connected', undefined]);
  await controller.shutdown();
  assert.deepEqual(readStoredState(join(home, '.swapdesk')).accounts[0].organization, { id: company.orgId, name: 'Company Team' });

  controller = await open();
  const reopened = controller.store.state.accounts[0];
  answer(reopened, personal);
  await controller.invoke({ type: 'account.refresh', id: reopened.id });
  assert.deepEqual([reopened.auth, reopened.authError], ['error', refusal]);
});

test('a CLI that reports no organization keeps the login and the confirmed organization', async t => {
  const { home, open } = setup(t), controller = await open();
  const a = await controller.invoke({ type: 'account.add', provider: 'claude', name: 'Work' }) as Account;
  answer(a, company); await login(controller, a);
  for (const missing of [{}, { orgId: null, orgName: null }, { orgId: ' ', orgName: 'Personal' }]) {
    answer(a, { ...missing, subscriptionType: 'team' });
    await controller.invoke({ type: 'account.refresh', id: a.id });
    assert.equal(a.auth, 'connected');
    assert.equal(a.organization?.name, 'Company Team');
  }
  assert.equal((await start(controller, a, home)).accountId, a.id);
  answer(a, personal);
  await controller.invoke({ type: 'account.refresh', id: a.id });
  assert.equal(a.authError, refusal);
});

test('a renamed organization stays the same login and an unnamed one is still told apart', async t => {
  const { open } = setup(t), controller = await open();
  const a = await controller.invoke({ type: 'account.add', provider: 'claude', name: 'Work' }) as Account;
  answer(a, company); await login(controller, a);
  answer(a, { ...company, orgName: 'Renamed Team' });
  await controller.invoke({ type: 'account.refresh', id: a.id });
  assert.deepEqual([a.auth, a.organization?.name], ['connected', 'Renamed Team']);
  answer(a, { ...personal, orgName: null });
  await controller.invoke({ type: 'account.refresh', id: a.id });
  assert.equal(a.auth, 'error');
  assert.ok(a.authError?.includes('Renamed Team') && a.authError.includes(personal.orgId), a.authError);
});

test('a restored folder signed in to another organization cannot be reconnected', t => {
  const a = account(temporary(t), { email: 'same@example.test', identity: 'same@example.test', organization: { id: company.orgId, name: 'Company Team' } });
  const read = (organization?: Account['organization']) => ({ connected: true, subscription: true, email: a.email, identity: a.identity, organization });
  assert.equal(rebindRevision('checked', a, read({ id: company.orgId, name: null })), 'checked');
  assert.equal(rebindRevision('checked', a, read()), 'checked');
  assert.throws(() => rebindRevision('checked', a, read({ id: personal.orgId, name: 'Personal' })), /일치하지 않습니다/);
});
