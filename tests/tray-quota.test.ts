import { test } from 'node:test';
import assert from 'node:assert/strict';
import { trayQuota, trayTitle } from '../electron/tray-quota';
import { account, temporary } from './helpers';

const now = new Date(2026, 11, 22, 14, 0).getTime(), hour = 3_600_000;

test('the menu shows what is left with each reset, or why the limits are not known', t => {
  const a = account(temporary(t), { provider: 'claude' }), today = now + 2 * hour, later = now + 70 * hour;
  a.usage = { ...a.usage, source: 'claude', updatedAt: now, windows: [
    { key: 'five_hour', label: '5시간', usedPercent: 93, resetsAt: today }, { key: 'seven_day', label: '주간', usedPercent: 60, resetsAt: later }] };
  assert.equal(trayQuota(a, now, 'ko'), '5시간 7% (16:00) / 주간 40% (12. 25. 12:00)');
  assert.match(trayQuota(a, now, 'en'), /^5h 7% \(4:00\sPM\) \/ 7d 40% \(Dec 25, 12:00\sPM\)$/);
  assert.equal(trayQuota(a, today + 1, 'ko'), '갱신 필요');
  a.usage.windows[0].resetsAt = null; a.usage.windows.pop();
  assert.equal(trayQuota(a, now, 'ko'), '5시간 7%');
  a.usage.error = '연결 실패';
  assert.equal(trayQuota(a, now, 'en'), 'Check failed');
  a.usage = { ...a.usage, error: undefined, updatedAt: null, windows: [] };
  assert.equal(trayQuota(a, now, 'ko'), '조회 필요');
});

test('the menu bar shows the tighter limit of each selected account and no number for an unconfirmed one', t => {
  const claude = account(temporary(t), { provider: 'claude' }), codex = account(temporary(t), { provider: 'codex' });
  claude.usage = { ...claude.usage, source: 'claude', updatedAt: now, windows: [
    { key: 'five_hour', label: '5시간', usedPercent: 10, resetsAt: now + hour }, { key: 'seven_day', label: '주간', usedPercent: 72, resetsAt: now + 70 * hour },
    { key: 'weekly_scoped:fable', label: 'Fable', usedPercent: 100, resetsAt: now + 70 * hour }] };
  assert.equal(trayTitle([claude, codex], now), 'Claude 28%  Codex –');
  codex.usage = { ...codex.usage, source: 'codex', updatedAt: now, windows: [{ key: 'codex:primary:300', label: '5시간', usedPercent: 100, resetsAt: now + hour }] };
  assert.equal(trayTitle([claude, codex], now), 'Claude 28%  Codex 0%');
  assert.equal(trayTitle([codex], now), 'Codex 0%');
  claude.usage.windows.shift();
  assert.equal(trayTitle([claude], now), 'Claude 28%', 'an account without a 5-hour limit');
  assert.equal(trayTitle([], now), '');
});

test('the menu shows the same rounded balance as the windows of the app, and never an unused rest as zero', t => {
  const a = account(temporary(t), { provider: 'claude' });
  for (const [used, expected] of [[100, '0%'], [99.6, '<1%'], [62.5, '37.5%'], [0.01, '<100%'], [0, '100%']] as const) {
    a.usage = { ...a.usage, source: 'claude', updatedAt: now, windows: [{ key: 'five_hour', label: '5시간', usedPercent: used, resetsAt: null }] };
    assert.equal(trayQuota(a, now, 'ko'), `5시간 ${expected}`);
    assert.equal(trayTitle([a], now), `Claude ${expected}`);
  }
});
