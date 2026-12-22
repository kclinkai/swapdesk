import { test } from 'node:test';
import assert from 'node:assert/strict';
import { noticeAccountName } from '../shared/account-label';
import { conflictAccount } from '../shared/conflict-account';
import { localizeMessage } from '../shared/localization';
import { divergedHistory } from '../electron/shared-workspace-files';
import { account, temporary } from './helpers';

test('a conflict opens the account that keeps the other copy in every app language', t => {
  const home = temporary(t), message = divergedHistory('sessions/2026/12/22/rollout-1.jsonl').message;
  const [personal, company, claude] = [account(home, { provider: 'codex', name: '개인' }), account(home, { provider: 'codex', name: '회사: 본사' }), account(home, { name: '회사: 본사' })];
  const accounts = [claude, personal, company];
  for (const language of ['ko', 'en', 'zh-CN'] as const) {
    assert.equal(conflictAccount(localizeMessage(message, language), accounts, company.id), company, language);
    const named = localizeMessage(`${noticeAccountName(company, accounts)}: ${message}`, language);
    assert.equal(/[가-힣]/.test(named.replaceAll('회사: 본사', '')), language === 'ko', named);
    assert.equal(conflictAccount(named, accounts, personal.id), company, language);
  }
  assert.equal(conflictAccount(message, accounts), undefined);
  assert.equal(conflictAccount('계정을 찾을 수 없습니다.', accounts, personal.id), undefined);
});
