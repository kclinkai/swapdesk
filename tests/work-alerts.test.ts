import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WorkAlerts, workAlertText, type WorkAlert } from '../electron/work-alerts';
import { publicWorkName } from '../shared/work-name';
import { localeSchema } from '../shared/locale';
import { translate } from '../shared/localization';
import type { ManagedSession } from '../shared/types';

const work = (id: string, state: ManagedSession['state'], kind: ManagedSession['kind'] = 'work') => ({ id, kind, state }) as ManagedSession;
function setup() {
  const alerts = new WorkAlerts(), shown: WorkAlert[] = [], dismissed: string[] = [], unfinished = new Map<string, 'failed' | 'interrupted'>();
  const check = (sessions: ManagedSession[], waiting: string[], now: number, enabled = true) => {
    shown.length = 0;
    alerts.check(sessions, new Set(waiting), id => unfinished.get(id), now, enabled ? alert => { shown.push(alert); return () => { dismissed.push(alert.sessionId); }; } : undefined);
    return shown.map(alert => `${alert.kind} ${alert.sessionId}`);
  };
  return { check, dismissed, unfinished };
}
test('work that needs an answer is reported once and its notification goes away after the answer', () => {
  const { check, dismissed } = setup();
  assert.deepEqual(check([work('a', 'busy')], [], 0), []);
  assert.deepEqual(check([work('a', 'busy')], ['a'], 1000), ['waiting a']);
  assert.deepEqual(check([work('a', 'busy')], ['a'], 2000), []); assert.deepEqual(dismissed, []);
  assert.deepEqual(check([work('a', 'busy')], [], 3000), []); assert.deepEqual(dismissed, ['a']);
  assert.deepEqual(check([work('a', 'busy')], ['a'], 4000), ['waiting a'], 'a second question is a new alert');
  assert.deepEqual(check([work('a', 'stopped')], [], 5000), []); assert.deepEqual(dismissed, ['a', 'a']);
});
test('only a request that ran for a minute and returned to the prompt is reported as finished', () => {
  const { check } = setup();
  check([work('short', 'busy'), work('long', 'busy'), work('stopped', 'busy'), work('failed', 'busy')], [], 0);
  assert.deepEqual(check([work('short', 'idle'), work('long', 'busy'), work('stopped', 'busy'), work('failed', 'busy')], [], 59_999), []);
  assert.deepEqual(check([work('short', 'idle'), work('long', 'idle'), work('stopped', 'stopped'), work('failed', 'error')], [], 60_000), ['done long']);
  assert.deepEqual(check([work('short', 'idle'), work('long', 'idle')], [], 120_000), []);
  check([work('long', 'busy')], [], 130_000);
  assert.deepEqual(check([work('long', 'idle')], [], 140_000), [], 'the next request starts its own time');
});
test('a long request that failed is not reported as finished, and one the user interrupted is not reported', () => {
  const { check, unfinished } = setup();
  check([work('limit', 'busy'), work('escaped', 'busy'), work('answered', 'busy')], [], 0);
  unfinished.set('limit', 'failed').set('escaped', 'interrupted');
  assert.deepEqual(check([work('limit', 'idle'), work('escaped', 'idle'), work('answered', 'idle')], [], 60_000), ['failed limit', 'done answered']);
});
test('login terminals and switched-off alerts report nothing, and turning alerts on does not repeat the past', () => {
  const { check } = setup();
  assert.deepEqual(check([work('login', 'busy', 'login')], ['login'], 0), []);
  check([work('a', 'busy')], ['a'], 0, false);
  assert.deepEqual(check([work('a', 'busy')], ['a'], 1000), []);
  assert.deepEqual(check([work('a', 'idle')], [], 90_000), ['done a']);
});
test('the notification names the work and the account in every language', () => {
  assert.deepEqual(workAlertText('waiting', '결제 화면', '업무용', 'ko'), { title: '결제 화면 · 응답 필요', body: '업무용 계정의 작업이 승인이나 답변을 기다립니다.' });
  for (const language of ['en', 'zh-CN'] as const) for (const kind of ['waiting', 'done', 'failed'] as const) {
    const text = workAlertText(kind, 'Checkout', 'Work', language);
    assert.ok(text.title.startsWith('Checkout · ')); assert.ok(text.body.includes('Work')); assert.doesNotMatch(text.title + text.body, /[가-힣]/);
  }
});
test('a name that came from a request never reaches the lock screen or the menu bar', () => {
  const named = (name: string, autoName?: boolean) => publicWorkName({ kind: 'work', name, autoName, cwd: '/Users/example/dev/shop' } as ManagedSession);
  assert.equal(named('비밀번호는 1234야', true), 'shop');
  for (const unnamed of localeSchema.options.map(language => translate('새 작업', language))) assert.equal(named(unnamed), 'shop');
  assert.equal(named('결제 화면'), '결제 화면'); assert.equal(named('결제 화면', false), '결제 화면');
});
