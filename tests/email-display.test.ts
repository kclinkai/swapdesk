import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { trayAccountName } from '../electron/tray-quota';
import { parseStoredState } from '../electron/state-schema';
import { Store } from '../electron/store';
import { accountLabels } from '../shared/account-label';
import { groupDeviceAccounts } from '../shared/device-usage';
import type { DeviceView } from '../shared/devices';
import { displayEmail, displayEmails, setEmailsHidden } from '../shared/email-display';
import { accountSearch } from '../src/dashboard-model';
import { deviceLoginHints } from '../src/device-dashboard-model';
import { displayMessage, setLocale } from '../src/i18n';
import { account, temporary } from './helpers';

afterEach(() => { setEmailsHidden(false); setLocale('ko'); });

test('an email is shown in full until the setting hides everything before its domain', () => {
  setLocale('ko');
  const failure = '로그인 실패: jane.doe+cli@mail.example.com, /node_modules/@scope/cli, cli@2.1.300, git@host';
  assert.equal(displayEmail('jane@example.com'), 'jane@example.com');
  assert.equal(displayMessage(failure), failure);
  assert.equal(displayEmails('No access for jane@example.com', true), 'No access for j***@example.com');
  setEmailsHidden(true);
  assert.equal(displayEmail('jane@example.com'), 'j***@example.com');
  assert.equal(displayEmail('a@example.com'), 'a***@example.com');
  assert.equal(displayEmail('ａnna@local'), 'ａ***@local');
  assert.equal(displayEmail('6f65b930-2192-4c6d-b988-f8caeb35a99f'), '6f65b930-2192-4c6d-b988-f8caeb35a99f');
  assert.equal(displayEmail(null), null);
  assert.equal(displayMessage(failure), '로그인 실패: j***@mail.example.com, /node_modules/@scope/cli, cli@2.1.300, git@host');
});

test('accounts with one name stay apart while their emails read the same, and search keeps the full email', t => {
  const root = temporary(t);
  const [first, second, linked] = ['work', 'work-2', 'default'].map((slug, i) => account(root, { name: 'Work', slug, email: `jane${i}@example.com` }));
  setEmailsHidden(true);
  const labels = [...accountLabels([first, second, linked]).values()];
  assert.equal(new Set(labels).size, 3);
  assert.equal(labels[1], 'Work · Claude Code · j***@example.com · .claude-work-2');
  assert.deepEqual([first, second].filter(accountSearch('jane1@example')), [second]);
  assert.equal(trayAccountName(first, true, false), 'Work (jane0@example.com)');
  assert.deepEqual([first, second, linked].map(a => trayAccountName(a, true, true)), ['Work (work)', 'Work (work-2)', 'Work (default)']);
  assert.equal(trayAccountName(first, false, true), 'Work');
});

test('logins on other devices that read the same get their folder or profile ID', t => {
  const root = temporary(t), now = Date.now();
  const mine = account(root, { name: 'Work', slug: 'mine', email: 'jane@example.com', identity: 'mine' });
  const profile = (id: string, email: string) => ({ id, provider: 'claude' as const, name: 'Work', email, identity: id === mine.id ? 'mine' : id, auth: 'connected' as const, selected: false, usageAt: null, windows: [] });
  const device = (id: string, local: boolean, accounts: ReturnType<typeof profile>[]) => ({ id, name: id, local, online: true, fetchedAt: now, error: null,
    data: { version: 1, id, name: id, at: now, observation: 'complete', accounts, work: [] } }) as unknown as DeviceView;
  const devices = [device('local', true, [profile(mine.id, 'jane@example.com')]), device('remote', false, [profile('remote-profile-00000001', 'john@example.com'), profile('remote-profile-00000002', 'ann@example.com')])];
  const rows = groupDeviceAccounts(devices, now, true).flatMap(group => group.members.map(member => ({ key: group.key, text: displayEmail(member.account.email)!, member })));
  assert.equal(deviceLoginHints(rows, [mine]).size, 0);
  setEmailsHidden(true);
  const hidden = rows.map(row => ({ ...row, text: displayEmail(row.member.account.email)! }));
  const hints = deviceLoginHints(hidden, [mine]);
  assert.deepEqual(hidden.map(row => [row.text, hints.get(row.key)]).sort(), [
    ['a***@example.com', undefined], ['j***@example.com', '#00000001'], ['j***@example.com', '.claude-mine'],
  ]);
});

test('the setting is off by default, is saved, and leaves the saved email alone', t => {
  const root = temporary(t), store = new Store(root), owner = account(root, { email: 'jane@example.com' });
  assert.equal(store.state.settings.hideEmails, false);
  store.commit({ accounts: [owner], settings: { ...store.state.settings, hideEmails: true } });
  const saved = JSON.parse(readFileSync(join(root, 'state.json'), 'utf8'));
  assert.equal(saved.accounts[0].email, 'jane@example.com');
  assert.equal(new Store(root).state.settings.hideEmails, true);
  delete saved.settings.hideEmails;
  assert.equal(parseStoredState(saved).settings.hideEmails, false);
});
