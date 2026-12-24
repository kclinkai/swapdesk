import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../electron/store';
import { Scheduler } from '../electron/scheduler';
import { normalizeCodexUsage, scheduleReadback, unknownBeforeQuit } from '../electron/domain';
import { account as createAccount, temporary, readStoredState } from './helpers';
import type { Account } from '../shared/types';
import { setTimeout as delay } from 'node:timers/promises';
import { fsyncSync, fstatSync } from 'node:fs';
import type { StateFileOperations } from '../electron/state-file';
import { ProviderReadUnavailableError, ProviderSendNotStartedError } from '../electron/providers';
import { USAGE_MAX_AGE } from '../shared/usage-status';

function account(root: string, overrides: Partial<Account> = {}) {
  const a = createAccount(root, overrides);
  a.usage.windows = [{ key: a.provider === 'claude' ? 'five_hour' : 'codex:secondary:10080', label: '', usedPercent: 0, resetsAt: ended(a.provider) }];
  return a;
}
/** The reset that a provider reports for a limit that ended without a new message: Claude names none, Codex one that stays a week away. */
const ended = (provider: Account['provider']) => provider === 'claude' ? null : Date.now() + 7 * 24 * 60 * 60_000;

test('automatic Codex kickoff uses only main windows even when another limit ID includes a colon', async t => {
  const root = temporary(t), store = new Store(root), a = account(root, { provider: 'codex' });
  const resetsAt = Math.floor(Date.now() / 1000) + 3600;
  const weekly = { usedPercent: 0, windowDurationMins: 10080, resetsAt };
  const review = { limitId: 'codex:review', limitName: 'Shared', secondary: weekly };
  const main = { limitId: 'codex', limitName: 'Shared', secondary: { ...weekly, usedPercent: 54 } };
  const extra = { limitId: 'codex:primary', primary: { usedPercent: 100, windowDurationMins: 300, resetsAt } };
  store.commit({ accounts: [a] });
  const due = { ...a.schedule };
  for (const [rateLimits, rateLimitsByLimitId, expected] of [
    [review, { 'codex:review': review }, 0],
    [review, { 'codex:review': review, codex: main }, 0],
    [review, { 'codex:review': review, codex: { ...main, primary: { usedPercent: 100, resetsAt }, secondary: weekly } }, 0],
    [extra, { 'codex:primary': extra, codex: { ...main, secondary: weekly } }, 1],
  ] as const) {
    let sends = 0;
    a.schedule = { ...due };
    const scheduler = new Scheduler(store, {
      refresh: async current => { current.usage = normalizeCodexUsage({ rateLimits, rateLimitsByLimitId }); },
      send: async (_, check) => { check(); sends++; },
    }, () => {});
    await scheduler.tick();
    assert.equal(sends, expected);
    assert.equal(a.schedule.state, 'codex' in rateLimitsByLimitId ? 'scheduled' : 'waiting');
  }
});

test('a provider proof that sending never began restores the reservation and retries across restart', async t => {
  const root = temporary(t), store = new Store(root), a = account(root); store.commit({ accounts: [a] });
  const original = { ...a.schedule }; let dispatches = 0, blocked = true, now = Date.now();
  const driver = {
    refresh: async (current: Account) => { if (dispatches) current.usage.windows = [{ key: 'five_hour', label: '', usedPercent: 1, resetsAt: Date.now() + 3600000 }]; },
    send: async () => { if (blocked) throw new ProviderSendNotStartedError(new ProviderReadUnavailableError('identity transport unavailable', true)); dispatches++; },
  };
  let scheduler = new Scheduler(store, driver, () => {});
  for (let retry = 0; retry < 3; retry++) {
    await scheduler.tick(now);
    assert.equal(a.schedule.enabled, true); assert.equal(a.schedule.state, 'scheduled');
    assert.equal(a.schedule.lastWindow, original.lastWindow); assert.equal(a.schedule.lastRunAt, original.lastRunAt);
    const delay = 5000 * 2 ** retry;
    assert.ok(a.schedule.nextRunAt! >= now + delay && a.schedule.nextRunAt! <= Math.max(now, Date.now()) + delay); now = a.schedule.nextRunAt!;
  }
  const restarted = new Store(root); scheduler = new Scheduler(restarted, driver, () => {});
  assert.equal(restarted.state.accounts[0].schedule.state, 'scheduled');
  blocked = false; await scheduler.tick(now); assert.equal(dispatches, 1);
  assert.equal(restarted.state.accounts[0].schedule.state, 'scheduled'); assert.ok(restarted.state.accounts[0].schedule.lastWindow);
});

test('a definitive provider refusal before sending disables scheduling without uncertain send evidence', async t => {
  const root = temporary(t), store = new Store(root), a = account(root); store.commit({ accounts: [a] });
  const scheduler = new Scheduler(store, { refresh: async () => {}, send: async () => { throw new ProviderSendNotStartedError(new Error('account changed')); } }, () => {});
  await scheduler.tick();
  assert.equal(a.schedule.enabled, false); assert.equal(a.schedule.state, 'error'); assert.equal(a.schedule.lastWindow, null);
  assert.equal(readStoredState(root).accounts[0].schedule.state, 'error');
});

test('typed transient pre-send reads preserve enabled scheduling with bounded backoff and recover after restart', async t => {
  const root = temporary(t), store = new Store(root), a = account(root); store.commit({ accounts: [a] });
  let blocked = true, reads = 0, sends = 0, now = Date.now();
  const driver = { refresh: async (current: Account) => {
    reads++;
    if (blocked) throw new ProviderReadUnavailableError('temporary provider outage', true);
    if (sends) current.usage.windows = [{ key: 'five_hour', label: '', usedPercent: 1, resetsAt: Date.now() + 3600000 }];
  }, send: async () => { sends++; } };
  let scheduler = new Scheduler(store, driver, () => {});
  for (let attempt = 0; attempt < 9; attempt++) {
    await scheduler.tick(now);
    assert.equal(a.schedule.enabled, true); assert.equal(a.schedule.state, 'scheduled'); assert.equal(a.schedule.lastWindow, null);
    const delay = Math.min(300000, 5000 * 2 ** Math.min(attempt, 6));
    assert.ok(a.schedule.nextRunAt! >= now + delay && a.schedule.nextRunAt! <= Math.max(now, Date.now()) + delay);
    now = a.schedule.nextRunAt!;
  }
  assert.equal(sends, 0); assert.equal(reads, 9);
  const restarted = new Store(root); scheduler = new Scheduler(restarted, driver, () => {});
  await scheduler.tick(now - 1); assert.equal(reads, 9);
  blocked = false; await scheduler.tick(now); assert.equal(sends, 1);
  assert.equal(restarted.state.accounts[0].schedule.enabled, true); assert.equal(restarted.state.accounts[0].schedule.state, 'scheduled');
});

test('only typed retryable errors before the send marker preserve automatic scheduling', async t => {
  for (const stage of ['read', 'prepare', 'send'] as const) for (const error of [new Error('network timeout'), new ProviderReadUnavailableError('invalid response'), new ProviderReadUnavailableError('temporary provider outage', true)]) {
    const root = temporary(t), store = new Store(root), a = account(root); store.commit({ accounts: [a] });
    let sends = 0;
    const scheduler = new Scheduler(store, { refresh: async () => { if (stage === 'read') throw error; }, prepare: async () => { if (stage === 'prepare') throw error; }, send: async () => { sends++; throw error; } }, () => {});
    await scheduler.tick();
    const retry = stage !== 'send' && error instanceof ProviderReadUnavailableError && error.retryable;
    assert.equal(a.schedule.enabled, retry); assert.equal(a.schedule.state, retry ? 'scheduled' : stage === 'send' ? 'uncertain' : 'error');
    assert.equal(sends, stage === 'send' ? 1 : 0);
    assert.equal(readStoredState(root).accounts[0].schedule.enabled, retry);
  }
});

test('closing during mandatory readback drains without sending and preserves the unsent reservation', async t => {
  const root = temporary(t), store = new Store(root), a = account(root); store.state.accounts.push(a); store.save();
  const before = structuredClone(a.schedule); let release!: () => void, entered!: () => void, sends = 0;
  const held = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
  const scheduler = new Scheduler(store, { refresh: async () => { entered(); await held; }, send: async () => { sends++; } }, () => {});
  const running = scheduler.execute(a, true), rejected = assert.rejects(running, /종료/); await ready;
  const drain = scheduler.shutdown(); assert.equal(scheduler.shutdown(), drain); release(); await rejected; await drain;
  assert.equal(sends, 0); assert.deepEqual(readStoredState(root).accounts[0].schedule, before);
  await scheduler.tick(); await assert.rejects(scheduler.execute(a, true), /종료/); assert.equal(sends, 0);
});

test('closing after the send marker preserves uncertain state and prevents an automatic resend', async t => {
  const root = temporary(t), store = new Store(root), a = account(root); store.state.accounts.push(a); store.save();
  let release!: () => void, entered!: () => void, sends = 0;
  const held = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
  const scheduler = new Scheduler(store, { refresh: async () => {}, send: async () => { sends++; entered(); await held; } }, () => {});
  const running = scheduler.execute(a, true), rejected = assert.rejects(running, /종료/); await ready;
  const drain = scheduler.shutdown(); release(); await rejected; await drain;
  const restarted = readStoredState(root).accounts[0]; assert.equal(restarted.schedule.state, 'uncertain'); assert.equal(restarted.schedule.enabled, false); assert.equal(restarted.schedule.nextRunAt, null);
  assert.equal(restarted.schedule.error, unknownBeforeQuit);
  const next = new Scheduler(new Store(root), { refresh: async () => {}, send: async () => { sends++; } }, () => {}); await next.tick(); assert.equal(sends, 1);
});

test('exhausted Date-bound resets keep automatic and manual execution waiting and recover from readback', async t => {
  const maximum = 8_640_000_000_000_000;
  for (const provider of ['claude', 'codex'] as const) for (const offset of [0, 2999, 3000]) {
    const root = temporary(t), store = new Store(root), a = account(root, { provider }); store.state.accounts.push(a);
    const key = provider === 'claude' ? 'five_hour' : 'codex:secondary:10080'; let reset = maximum - offset, sends = 0;
    const scheduler = new Scheduler(store, { refresh: async () => { a.usage.windows = [{ key, label: 'quota', usedPercent: 100, resetsAt: reset }]; }, send: async () => { sends++; } }, () => {});
    await scheduler.tick();
    assert.equal(a.schedule.enabled, true); assert.equal(a.schedule.state, offset === 3000 ? 'scheduled' : 'waiting');
    assert.equal(a.schedule.nextRunAt, offset === 3000 ? maximum : null); assert.equal(a.schedule.lastRunAt, null); assert.equal(a.schedule.lastWindow, null);
    await assert.rejects(scheduler.execute(a, true), /리셋/); assert.equal(sends, 0);
    assert.equal(readStoredState(root).accounts[0].schedule.state, a.schedule.state);
    reset = Date.now() + 60000; await assert.rejects(scheduler.execute(a, true), /리셋/);
    assert.equal(a.schedule.state, 'scheduled'); assert.equal(a.schedule.nextRunAt, reset + 3000); assert.equal(sends, 0);
    Object.assign(a.schedule, { enabled: false, state: 'off', nextRunAt: null }); delete a.schedule.error; const off = structuredClone(a.schedule);
    reset = maximum; await assert.rejects(scheduler.execute(a, true), /소진된 한도가 있어 메시지를 보내지 않았습니다/); assert.deepEqual(a.schedule, off);
    // Older versions saved the reason of such a refusal.
    a.schedule.error = '소진된 한도의 리셋까지 자동 개시를 기다립니다.'; scheduler.reconcileReadback(a); assert.deepEqual(a.schedule, off);
  }
});

test('failed durable running marker never sends or persists an unsent running state', async t => {
  const root = temporary(t), store = new Store(root), a = account(root); store.state.accounts.push(a); store.save();
  const before = structuredClone(a.schedule); let sends = 0, failed = false;
  (store as unknown as { writer: { io: StateFileOperations } }).writer.io.fsyncSync = fd => { if (!failed) { failed = true; throw new Error('controlled marker failure'); } fsyncSync(fd); };
  const scheduler = new Scheduler(store, { refresh: async () => {}, send: async () => { sends++; } }, () => {});
  await assert.rejects(scheduler.execute(a, true), /controlled/);
  assert.equal(sends, 0); assert.deepEqual(a.schedule, before); assert.deepEqual(readStoredState(root).accounts[0].schedule, before);
});

test('a valid reset at the Date limit waits when the scheduling grace exceeds it', t => {
  const root = temporary(t), store = new Store(root), a = account(root); store.state.accounts.push(a);
  a.usage.windows = [{ key: 'five_hour', label: '5시간', usedPercent: 0, resetsAt: 8_640_000_000_000_000 }];
  scheduleReadback(a); assert.equal(a.schedule.nextRunAt, null); assert.equal(a.schedule.state, 'waiting');
  store.save(); assert.equal(readStoredState(root).accounts[0].usage.windows[0].resetsAt, 8_640_000_000_000_000);
});

test('exhausted windows with unknown resets wait without sending automatically or manually', async t => {
  for (const provider of ['claude', 'codex'] as const) {
    const root = temporary(t), store = new Store(root), a = account(root, { provider }); store.state.accounts.push(a);
    a.usage.windows = [
      { key: provider === 'claude' ? 'five_hour' : 'codex:secondary:10080', label: '', usedPercent: 0, resetsAt: Date.now() - 1000 },
      { key: provider === 'claude' ? 'seven_day' : 'codex:primary:300', label: '', usedPercent: 100, resetsAt: null },
    ];
    let sends = 0;
    const scheduler = new Scheduler(store, { refresh: async () => {}, send: async () => { sends++; } }, () => {});
    await scheduler.tick();
    assert.equal(sends, 0); assert.equal(a.schedule.state, 'waiting'); assert.equal(a.schedule.enabled, true); assert.equal(a.schedule.lastWindow, null);
    await assert.rejects(scheduler.execute(a, true), /리셋/);
    assert.equal(sends, 0); assert.equal(a.schedule.enabled, true); assert.equal(a.schedule.state, 'waiting');
    assert.equal(readStoredState(root).accounts[0].schedule.state, 'waiting');
  }
});

test('a confirmed send waits for a newly exhausted unknown window without losing send evidence', async t => {
  for (const enabled of [true, false]) {
    const root = temporary(t), store = new Store(root), a = account(root); store.state.accounts.push(a); a.schedule.enabled = enabled;
    let reads = 0, sends = 0;
    const driver = { refresh: async () => { if (++reads > 1) a.usage.windows = [
      { key: 'five_hour', label: '', usedPercent: 1, resetsAt: Date.now() + 3600000 }, { key: 'seven_day', label: '', usedPercent: 100, resetsAt: null },
    ]; }, send: async () => { sends++; } };
    const scheduler = new Scheduler(store, driver, () => {}); await scheduler.execute(a, true); await scheduler.tick();
    assert.equal(sends, 1); assert.equal(a.schedule.state, enabled ? 'waiting' : 'off'); assert.equal(a.schedule.enabled, enabled);
    assert.equal(a.schedule.nextRunAt, null); assert.ok(a.schedule.lastRunAt); assert.ok(a.schedule.lastWindow);
  }
});

test('overlapping ticks send once and persist the next server reset', async t => {
  const root = temporary(t), store = new Store(root), a = account(root); store.state.accounts.push(a);
  let sends = 0, reads = 0; const future = Date.now() + 5 * 3600000;
  const scheduler = new Scheduler(store, { refresh: async a => { if (++reads > 1) a.usage.windows = [{ key: 'five_hour', label: '5시간', usedPercent: 1, resetsAt: future }]; }, send: async () => { sends++; await new Promise(resolve => setTimeout(resolve, 20)); } }, () => {});
  await Promise.all([scheduler.tick(), scheduler.tick()]); await scheduler.tick();
  assert.equal(sends, 1); assert.equal(a.schedule.nextRunAt, future + 3000); assert.equal(readStoredState(root).accounts[0].schedule.state, 'scheduled');
});
test('if ordinary work already opened a new window, automatic kickoff is skipped', async t => {
  const root = temporary(t), store = new Store(root), a = account(root); store.state.accounts.push(a);
  const past = Date.now() - 1000, future = Date.now() + 5 * 3600000;
  a.usage.windows = [{ key: 'five_hour', label: '', usedPercent: 100, resetsAt: past }];
  const scheduler = new Scheduler(store, { refresh: async a => { a.usage.windows[0] = { key: 'five_hour', label: '', usedPercent: 2, resetsAt: future }; }, send: async () => assert.fail('must not send') }, () => {});
  await scheduler.tick(); assert.equal(a.schedule.nextRunAt, future + 3000);
});
test('a usage refresh before a due tick cannot make an already active window send again', async t => {
  const root = temporary(t), store = new Store(root), a = account(root); store.state.accounts.push(a);
  const future = Date.now() + 5 * 3600000;
  a.usage.windows = [{ key: 'five_hour', label: '', usedPercent: 10, resetsAt: future }];
  const scheduler = new Scheduler(store, { refresh: async () => {}, send: async () => assert.fail('must not duplicate ordinary work') }, () => {});
  await scheduler.tick(); assert.equal(a.schedule.nextRunAt, future + 3000);
});
for (const provider of ['claude', 'codex'] as const) test(`${provider} cannot reuse a reset predating a confirmed kickoff after restart`, async t => {
  const root = temporary(t), store = new Store(root), a = account(root, { provider });
  let now = Date.now(), sends = 0, reset = ended(provider);
  t.mock.method(Date, 'now', () => now);
  const driver = {
    refresh: async (current: Account) => { current.usage.windows[0].resetsAt = reset; },
    send: async () => { sends++; reset = now + 3600000; },
  };
  const first = new Scheduler(store, driver, () => {});
  store.commit({ accounts: [a] });
  await first.tick();
  assert.equal(sends, 1);
  assert.equal(a.schedule.nextRunAt, reset! + 3000);
  await first.shutdown();
  const restored = new Store(root), current = restored.state.accounts[0];
  const scheduler = new Scheduler(restored, driver, () => {});
  const sentAt = current.schedule.lastRunAt!;
  for (const [clock, reported] of [[sentAt + 300000, sentAt - 6000], [sentAt + 300000, sentAt], [sentAt - 60000, sentAt - 6000]]) {
    now = clock; reset = reported;
    await driver.refresh(current);
    scheduler.reconcileReadback(current);
    await scheduler.tick();
    assert.equal(sends, 1);
    assert.equal(current.schedule.state, 'waiting');
    assert.equal(current.schedule.lastRunAt, sentAt);
  }
  now = sentAt + 300000;
  reset = sentAt + 1000;
  await driver.refresh(current);
  scheduler.reconcileReadback(current);
  reset = ended(provider);
  await Promise.all([scheduler.tick(), scheduler.tick()]);
  assert.equal(sends, 2);
  assert.equal(current.schedule.nextRunAt, reset! + 3000);
  now = current.schedule.nextRunAt! + 86400000;
  reset = current.schedule.lastRunAt! - 1000;
  await scheduler.tick();
  assert.equal(sends, 2);
  assert.equal(current.schedule.state, 'waiting');
  await scheduler.execute(current, true);
  assert.equal(sends, 3);
  assert.equal(current.schedule.state, 'scheduled');
});
test('a manual kickoff after clock rollback cannot make a previously consumed reset eligible again', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const provider of ['claude', 'codex'] as const) {
    const root = temporary(t), store = new Store(root), a = account(root, { provider });
    store.commit({ accounts: [a] });
    const first = now;
    let sends = 0;
    const driver = {
      refresh: async (current: Account) => {
        current.usage.updatedAt = now;
        current.usage.windows[0].resetsAt = !sends ? ended(provider) : sends === 1 && now === first ? first + 3600000 : first - 60000;
      },
      send: async () => { sends++; },
    };
    const scheduler = new Scheduler(store, driver, () => {});
    await scheduler.tick();
    assert.equal(a.schedule.lastRunAt, first);
    now -= 7200000;
    await scheduler.execute(a, true);
    assert.equal(sends, 2);
    await scheduler.shutdown();

    now = first + 60000;
    const restored = new Store(root);
    await new Scheduler(restored, driver, () => {}).tick();
    assert.equal(sends, 2);
    const saved = restored.state.accounts[0].schedule;
    assert.equal(saved.lastRunAt, first);
    assert.equal(saved.state, 'uncertain');
    assert.equal(saved.enabled, false);
    assert.equal(saved.nextRunAt, null);
  }
});
test('a clock change during a send cannot make an old reset confirm it and allow a replay', async t => {
  const root = temporary(t), store = new Store(root), a = account(root, { provider: 'codex' });
  let now = Date.now(), sends = 0;
  t.mock.method(Date, 'now', () => now);
  store.commit({ accounts: [a] });
  const sentAt = now;
  const refresh = async (current: Account) => { if (sends) current.usage.windows[0].resetsAt = sentAt - 60000; };
  const scheduler = new Scheduler(store, { refresh, send: async () => { sends++; now -= 1800000; } }, () => {});
  await scheduler.tick();
  now = sentAt + 60000;
  await scheduler.tick();
  assert.equal(sends, 1);
  const saved = readStoredState(root).accounts[0].schedule;
  assert.equal(saved.state, 'uncertain'); assert.equal(saved.enabled, false); assert.equal(saved.lastRunAt, sentAt);
});
test('automatic preflight rechecks a rolled back clock or expired usage without leaving a running marker', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const wait of [-1800000, USAGE_MAX_AGE, USAGE_MAX_AGE + 1]) {
    const root = temporary(t), store = new Store(root), a = account(root);
    store.commit({ accounts: [a] });
    let reads = 0, sends = 0;
    const scheduler = new Scheduler(store, {
      refresh: async current => {
        if (++reads === 1) now += USAGE_MAX_AGE + 1;
        else Object.assign(current.usage.windows[0], { usedPercent: 1, resetsAt: now + 3600000 });
        current.usage.updatedAt = now;
      },
      prepare: async () => { now += wait; },
      send: async () => { sends++; },
    }, () => {});
    await scheduler.tick();
    if (wait === USAGE_MAX_AGE) {
      assert.equal(sends, 1);
    } else {
      assert.equal(sends, 0);
      const saved = readStoredState(root).accounts[0].schedule;
      assert.equal(saved.state, 'scheduled'); assert.equal(saved.lastRunAt, null); assert.equal(saved.lastWindow, null);
      now = Math.max(saved.nextRunAt!, now + 15000);
      await scheduler.tick();
      assert.equal(sends, 0);
    }
    assert.equal(reads, 2); assert.equal(a.schedule.nextRunAt, now + 3603000);
  }
});
test('manual kickoff rejects expired preflight and keeps the reservation until a fresh request', async t => {
  let now = Date.now(), sends = 0;
  t.mock.method(Date, 'now', () => now);
  const root = temporary(t), store = new Store(root), a = account(root);
  a.schedule.nextRunAt = now + 3600000;
  store.commit({ accounts: [a] });
  const original = { ...a.schedule };
  let stage: 'prepare' | 'send' | 'rollback' | 'reset' | 'fresh' = 'prepare';
  const scheduler = new Scheduler(store, {
    refresh: async current => {
      current.usage.updatedAt = now;
      current.usage.windows[0].resetsAt = now + (stage === 'reset' ? 1000 : 3600000);
    },
    prepare: async () => { if (stage === 'prepare') now += USAGE_MAX_AGE + 1; },
    send: async (_, check) => {
      if (stage === 'rollback') now--;
      if (stage === 'reset') now += 1000;
      if (stage === 'send') now += USAGE_MAX_AGE + 1;
      if (stage === 'fresh') now += USAGE_MAX_AGE;
      try { check(); } catch (error) { throw new ProviderSendNotStartedError(error); }
      sends++;
    },
  }, () => {});
  for (stage of ['prepare', 'send', 'rollback', 'reset'] as const) {
    await assert.rejects(scheduler.execute(a, true), error => error instanceof ProviderReadUnavailableError && error.retryable);
    assert.equal(sends, 0);
    assert.deepEqual(readStoredState(root).accounts[0].schedule, original);
  }
  stage = 'fresh';
  await scheduler.execute(a, true);
  assert.equal(sends, 1);
  assert.equal(a.schedule.lastRunAt, now);
});
/** A provider with its own correct clock, and a Mac whose clock is ahead of it. A limit ends at its reset and only a message opens the next one. */
function clockAhead(t: TestContext, provider: Account['provider'], limits: Record<string, { used: number; reset: number | null }>) {
  const hour = 3_600_000, first = Object.keys(limits)[0], span = provider === 'claude' ? 5 * hour : 168 * hour;
  let time = Date.now(), ahead = 0;
  for (const limit of Object.values(limits)) if (limit.reset !== null) limit.reset += time;
  t.mock.method(Date, 'now', () => time + ahead);
  const root = temporary(t), store = new Store(root), a = account(root, { provider }), sent: number[] = [];
  const read = (current: Account) => {
    for (const limit of Object.values(limits)) if (limit.reset !== null && limit.reset <= time) Object.assign(limit, { used: 0, reset: null });
    const previous = { ...current, schedule: { ...current.schedule } };
    current.usage = { ...current.usage, updatedAt: Date.now(), windows: Object.entries(limits).map(([key, { used, reset }]) =>
      ({ key, label: '', usedPercent: used, resetsAt: reset ?? (provider === 'codex' ? time + span : null) })) };
    scheduler.reconcileReadback(current, Date.now(), previous);
  };
  const scheduler = new Scheduler(store, {
    refresh: async current => read(current),
    send: async (_, check) => { check(); sent.push(time); if (limits[first].reset === null) limits[first] = { used: 1, reset: time + span }; },
  }, () => {});
  read(a); scheduleReadback(a); store.commit({ accounts: [a] });
  return { a, store, scheduler, sent, read: () => read(a), time: () => time, set: (by: number) => { ahead = by; },
    async pass(ms: number) { for (const end = time + ms; time < end;) { time += 15_000; await scheduler.tick(); } } };
}
const minutes = (count: number) => count * 60_000;

const openLimits: [string, Account['provider'], Parameters<typeof clockAhead>[2]][] = [
  ['a 5-hour limit', 'claude', { five_hour: { used: 40, reset: minutes(30) } }],
  // One start message can leave the limit at 0%.
  ['a 5-hour limit without visible use', 'claude', { five_hour: { used: 0, reset: minutes(30) } }],
  ['a Codex weekly limit', 'codex', { 'codex:secondary:10080': { used: 40, reset: minutes(30) } }],
  ['a Codex weekly limit without visible use', 'codex', { 'codex:secondary:10080': { used: 0, reset: minutes(30) } }],
  ['another exhausted limit', 'claude', { five_hour: { used: 40, reset: minutes(15) }, seven_day: { used: 100, reset: minutes(30) } }],
];
for (const [title, provider, limits] of openLimits) test(`a clock that is ahead sends nothing while ${title} still runs at the provider`, async t => {
  const mac = clockAhead(t, provider, structuredClone(limits)), ends = mac.time() + minutes(30);
  mac.set(minutes(10));
  await mac.pass(minutes(29));
  assert.deepEqual(mac.sent, []);
  assert.equal(mac.a.schedule.enabled, true); assert.equal(mac.a.schedule.state, 'scheduled');
  assert.match(mac.a.schedule.error!, /날짜와 시간/);
  assert.equal(mac.store.state.activities.length, 1);
  await mac.pass(minutes(10));
  assert.equal(mac.sent.length, 1);
  assert(mac.sent[0] >= ends);
  assert.equal(mac.a.schedule.enabled, true); assert.equal(mac.a.schedule.state, 'scheduled'); assert.equal(mac.a.schedule.error, undefined);
});

test('a start that waits for an open limit keeps its short retry when the clock is corrected', async t => {
  const mac = clockAhead(t, 'claude', { five_hour: { used: 40, reset: minutes(30) } }), ends = mac.time() + minutes(30);
  mac.set(minutes(3 * 24 * 60));
  await mac.pass(minutes(15));
  mac.set(0);
  mac.read();
  assert(mac.a.schedule.nextRunAt! <= mac.time() + minutes(5));
  await mac.pass(minutes(25));
  assert.equal(mac.sent.length, 1);
  assert(mac.sent[0] >= ends);
  assert.equal(mac.a.schedule.enabled, true);
});

test('starts continue after a clock that was ahead for days is corrected', async t => {
  const hour = minutes(60), mac = clockAhead(t, 'claude', { five_hour: { used: 40, reset: minutes(1) } });
  await mac.pass(minutes(1) - 15_000);
  mac.set(72 * hour);
  await mac.pass(minutes(10));
  assert.equal(mac.sent.length, 1);
  // The new reset has passed on this clock, so the result stays for the user to check.
  assert.equal(mac.a.schedule.state, 'uncertain'); assert.equal(mac.a.schedule.enabled, false);
  mac.set(0);
  mac.read();
  assert(mac.a.schedule.lastRunAt! <= mac.time());
  mac.a.schedule.enabled = true; scheduleReadback(mac.a);
  assert.equal(mac.a.schedule.nextRunAt, mac.sent[0] + 5 * hour + 3000);
  await mac.pass(6 * hour);
  assert.equal(mac.sent.length, 2);
  assert.equal(mac.a.schedule.enabled, true); assert.equal(mac.a.schedule.state, 'scheduled');
});

test('a manual start after a clock that was ahead is corrected confirms its new reset', async t => {
  const hour = minutes(60), mac = clockAhead(t, 'claude', { five_hour: { used: 0, reset: null } });
  mac.set(72 * hour);
  await mac.scheduler.execute(mac.a, true);
  assert.equal(mac.a.schedule.state, 'uncertain');
  mac.set(0);
  await mac.scheduler.execute(mac.a, true);
  assert.equal(mac.sent.length, 2);
  assert.equal(mac.a.schedule.state, 'off'); assert.equal(mac.a.schedule.error, undefined);
  assert.equal(mac.a.schedule.lastRunAt, mac.time());
});

test('ambiguous send is not retried, including after app restart', async t => {
  const root = temporary(t), store = new Store(root), a = account(root); store.state.accounts.push(a); let sends = 0;
  const driver = { refresh: async () => {}, send: async () => { sends++; throw new Error('network disconnected after sending'); } };
  const scheduler = new Scheduler(store, driver, () => {});
  await scheduler.tick(); await scheduler.tick(); await new Scheduler(new Store(root), driver, () => {}).tick();
  assert.equal(sends, 1); assert.equal(a.schedule.state, 'uncertain'); assert.equal(a.schedule.enabled, false);
});
test('failed post-send readback cannot confirm an old reset timestamp', async t => {
  const root = temporary(t), store = new Store(root), a = account(root); store.state.accounts.push(a); let reads = 0;
  a.usage.windows = [{ key: 'five_hour', label: '', usedPercent: 0, resetsAt: Date.now() + 3600000 }];
  const scheduler = new Scheduler(store, { refresh: async () => { if (++reads > 1) throw new Error('unavailable'); }, send: async () => {} }, () => {});
  await scheduler.execute(a, true); assert.equal(a.schedule.state, 'uncertain'); assert.equal(a.schedule.nextRunAt, null);
});
test('weekly exhaustion stops Haiku while unrelated Fable exhaustion does not', async t => {
  const root = temporary(t), store = new Store(root), a = account(root); store.state.accounts.push(a); let sends = 0;
  a.usage.windows.unshift({ key: 'seven_day', label: '', usedPercent: 100, resetsAt: Date.now() + 3600000 });
  const scheduler = new Scheduler(store, { refresh: async () => {}, send: async () => { sends++; } }, () => {});
  await scheduler.tick(); assert.equal(sends, 0); assert.equal(a.schedule.state, 'scheduled'); assert.equal(a.schedule.enabled, true);
  a.usage.windows[0].key = 'seven_day_fable'; a.schedule.nextRunAt = Date.now() - 1000;
  await scheduler.tick(); assert.equal(sends, 1);
});
test('a signed-out scheduled account stops without repeatedly throwing', async t => {
  const root = temporary(t), store = new Store(root), a = account(root, { auth: 'signed-out' }); store.state.accounts.push(a);
  const scheduler = new Scheduler(store, { refresh: async () => {}, send: async () => assert.fail('must not send') }, () => {});
  await scheduler.tick(); assert.equal(a.schedule.state, 'error'); assert.equal(a.schedule.enabled, false);
});
test('persisted in-flight send becomes uncertain on restart', t => {
  const root = temporary(t), store = new Store(root), a = account(root); a.schedule.state = 'running'; store.state.accounts.push(a); store.save();
  const restored = new Store(root).state.accounts[0]; assert.equal(restored.schedule.state, 'uncertain'); assert.equal(restored.schedule.enabled, false);
});

test('a changed quota reset can replace a scheduled exhaustion wait without sending', async t => {
  const root = temporary(t), store = new Store(root), a = account(root), now = Date.now();
  store.commit({ accounts: [a] });
  const scheduler = new Scheduler(store, { refresh: async () => {
    a.usage.windows[0].usedPercent = 100; a.usage.windows[0].resetsAt = now + 3600000;
  }, send: async () => assert.fail('exhausted window') }, () => {});
  await scheduler.tick(now);
  assert.equal(a.schedule.nextRunAt, now + 3603000); assert.ok(a.schedule.error);
  a.usage.windows[0].usedPercent = 0; a.usage.windows[0].resetsAt = now + 60000;
  scheduler.reconcileReadback(a, now);
  assert.equal(a.schedule.nextRunAt, now + 63000); assert.equal(a.schedule.error, undefined);
});

test('a missing report after a send stays uncertain and an off schedule is not enabled by a manual kickoff that cannot check', async t => {
  const root = temporary(t), store = new Store(root), a = account(root); store.state.accounts.push(a);
  let reads = 0, sends = 0; const missing = new ProviderReadUnavailableError('offline', true);
  const scheduler = new Scheduler(store, { refresh: async () => { if (++reads > 1) throw missing; }, send: async () => { sends++; } }, () => {});
  await scheduler.execute(a, true); await scheduler.tick();
  assert.equal(sends, 1); assert.equal(a.schedule.state, 'uncertain'); assert.equal(a.schedule.enabled, false);
  await assert.rejects(scheduler.execute(a, true), ProviderReadUnavailableError);
  assert.equal(sends, 1); assert.equal(a.schedule.enabled, false); assert.equal(a.schedule.nextRunAt, null);
});
test('an exhausted future weekly window cannot confirm a past target reset after send', async t => {
  const root = temporary(t), store = new Store(root), a = account(root); store.state.accounts.push(a);
  let reads = 0, sends = 0;
  const driver = { refresh: async () => { if (++reads > 1) a.usage.windows = [
    { key: 'five_hour', label: '', usedPercent: 1, resetsAt: Date.now() - 1 },
    { key: 'seven_day', label: '', usedPercent: 100, resetsAt: Date.now() + 3600000 },
  ]; }, send: async () => { sends++; } };
  await new Scheduler(store, driver, () => {}).tick();
  assert.equal(a.schedule.state, 'uncertain'); assert.equal(a.schedule.enabled, false); assert.equal(a.schedule.nextRunAt, null);
  await new Scheduler(new Store(root), driver, () => {}).tick(); assert.equal(sends, 1);
});

test('invalid target resets stay uncertain even when other windows can schedule later', async t => {
  for (const provider of ['claude', 'codex'] as const) for (const reset of [null, 'missing', 'now', NaN, Infinity] as const) {
    await t.test(`${provider} ${reset}`, async t => {
      const root = temporary(t), store = new Store(root), a = account(root, { provider }); store.state.accounts.push(a); let reads = 0;
      const scheduler = new Scheduler(store, { refresh: async () => {
        if (++reads < 2) return;
        const other = { key: provider === 'claude' ? 'seven_day' : 'codex:primary:300', label: '', usedPercent: 100, resetsAt: Date.now() + 3600000 };
        // Providers normalize non-finite reset timestamps to null before the controller commits usage.
        const resetsAt = reset === 'now' ? Date.now() : typeof reset === 'number' && Number.isFinite(reset) ? reset : null;
        a.usage.windows = reset === 'missing' ? [other] : [other, { key: provider === 'claude' ? 'five_hour' : 'codex:secondary:10080', label: '', usedPercent: 0, resetsAt }];
      }, send: async () => {} }, () => {});
      await scheduler.execute(a, true); assert.equal(a.schedule.state, 'uncertain'); assert.equal(a.schedule.nextRunAt, null);
      assert.equal(readStoredState(root).accounts[0].schedule.enabled, false);
    });
  }
});

test('reset confirmation uses the clock after readback finishes', async t => {
  const root = temporary(t), store = new Store(root), a = account(root); store.state.accounts.push(a); let reads = 0;
  const scheduler = new Scheduler(store, { refresh: async () => {
    if (++reads < 2) return;
    a.usage.windows = [{ key: 'five_hour', label: '', usedPercent: 0, resetsAt: Date.now() + 5 }]; await delay(20);
  }, send: async () => {} }, () => {});
  await scheduler.execute(a, true); assert.equal(a.schedule.state, 'uncertain'); assert.equal(a.schedule.nextRunAt, null);
});

test('confirmed target keeps the common exhausted delay and manual active/off semantics', async t => {
  for (const enabled of [true, false]) {
    const root = temporary(t), store = new Store(root), a = account(root); store.state.accounts.push(a); a.schedule.enabled = enabled;
    const target = Date.now() + 3600000, blocker = target + 3600000; let reads = 0;
    a.usage.windows = [{ key: 'five_hour', label: '', usedPercent: 10, resetsAt: target }];
    const scheduler = new Scheduler(store, { refresh: async () => { if (++reads > 1) a.usage.windows.push({ key: 'seven_day', label: '', usedPercent: 100, resetsAt: blocker }); }, send: async () => {} }, () => {});
    await scheduler.execute(a, true); assert.equal(a.schedule.state, enabled ? 'scheduled' : 'off'); assert.equal(a.schedule.enabled, enabled);
    assert.equal(a.schedule.nextRunAt, blocker + 3000);
  }
});

test('a published running marker cleanup failure records that no message was sent', async t => {
  const root = temporary(t), store = new Store(root), a = account(root); store.state.accounts.push(a); store.save(); let failed = false, sends = 0;
  (store as unknown as { writer: { io: StateFileOperations } }).writer.io.fsyncSync = fd => { fsyncSync(fd); if (!failed && fstatSync(fd).isDirectory()) { failed = true; throw new Error('controlled directory sync failure'); } };
  const scheduler = new Scheduler(store, { refresh: async () => {}, send: async () => { sends++; } }, () => {});
  await assert.rejects(scheduler.execute(a, true), /저장/); assert.equal(sends, 0); assert.equal(a.schedule.state, 'uncertain'); assert.equal(a.schedule.enabled, false);
  assert.match(a.schedule.error!, /보내지 않았/); assert.equal(readStoredState(root).accounts[0].schedule.state, 'uncertain');
});

test('a waiting schedule is published with its activity and still saved if either sync fails', async t => {
  for (const fail of ['none', 'file', 'directory']) {
    const root = temporary(t), a = createAccount(root);
    let measuring = false, files = 0, directories = 0, changes = 0;
    const store = new Store(root, { fsyncSync(fd) {
      if (measuring) {
        const file = fstatSync(fd).isFile();
        const attempt = file ? ++files : ++directories;
        if (attempt === 1 && fail === (file ? 'file' : 'directory')) throw new Error('controlled sync failure');
      }
      fsyncSync(fd);
    } });
    store.commit({ accounts: [a] });
    const scheduler = new Scheduler(store, { refresh: async () => {}, send: async () => assert.fail('no reset') }, () => { changes++; });
    measuring = true;
    await scheduler.tick();
    assert.equal(files, fail === 'none' ? 1 : 2);
    assert.equal(directories, fail === 'directory' ? 2 : 1);
    assert.equal(changes, 1);
    const saved = readStoredState(root);
    assert.equal(saved.accounts[0].schedule.state, 'waiting');
    assert.equal(saved.notifications?.[0].message, a.schedule.error);
    assert.equal(saved.activities.length, fail === 'file' ? 0 : 1);
  }
});

test('a due reservation waits across restart when fresh readback loses the target or the reset of a used or Codex window', async t => {
  const now = Date.parse('2026-10-01T00:00:00+09:00');
  for (const provider of ['claude', 'codex'] as const) for (const missing of ['target', 'reset']) {
    const root = temporary(t), store = new Store(root), a = account(root, { provider });
    const target = a.usage.windows[0]; target.resetsAt = now - 6000;
    a.schedule.nextRunAt = now - 3000; store.commit({ accounts: [a] });
    const driver = { refresh: async (current: Account) => {
      current.usage.windows = missing === 'target' ? [] : [{ ...target, usedPercent: provider === 'claude' ? 1 : 0, resetsAt: null }];
    }, send: async () => assert.fail('no send without target reset') };
    const scheduler = new Scheduler(store, driver, () => {});
    await Promise.all([scheduler.tick(now), scheduler.tick(now)]);
    const restored = new Store(root);
    const waiting = restored.state.accounts[0]; assert.equal(waiting.schedule.state, 'waiting'); assert.equal(waiting.schedule.nextRunAt, null);
    assert.equal(waiting.schedule.enabled, true); assert.equal(waiting.schedule.lastWindow, null); assert.ok(waiting.schedule.error);
    await new Scheduler(restored, driver, () => {}).tick(now + 60000);
    target.resetsAt = Date.parse('2026-10-01T00:01:00+09:00');
    waiting.usage.windows = [target]; scheduleReadback(waiting, now);
    assert.equal(waiting.schedule.nextRunAt, Date.parse('2026-09-30T15:01:03Z'));
  }
});

test('a failed manual preflight retains an uncertain send even after transient failure, quota refusal or provider cancellation', async t => {
  const root = temporary(t), store = new Store(root), a = account(root, { provider: 'codex' });
  Object.assign(a.schedule, { enabled: false, state: 'uncertain', lastWindow: 'unclear', nextRunAt: null, error: 'lost response' });
  store.commit({ accounts: [a] }); const before = { ...a.schedule };
  let failure: 'transient' | 'denied' | 'quota' | 'prepare' | 'cancel' = 'transient';
  const scheduler = new Scheduler(store, {
    refresh: async () => {
      if (failure === 'transient') throw new ProviderReadUnavailableError('temporary', true);
      a.usage.codexAccess = { accountId: null, ordinaryUsageAllowed: failure !== 'denied', spendControlReached: false, rateLimitReachedType: null };
      a.usage.windows[0].usedPercent = failure === 'quota' ? 100 : 0;
      a.usage.windows[0].resetsAt = Date.now() + 60000;
    },
    prepare: async () => { if (failure === 'prepare') throw new Error('preflight failed'); },
    send: async () => { assert.equal(failure, 'cancel'); throw new ProviderSendNotStartedError(new Error('no send')); },
  }, () => {});
  for (failure of ['transient', 'denied', 'quota', 'prepare', 'cancel'] as const) {
    await assert.rejects(scheduler.execute(a, true));
    assert.deepEqual(a.schedule, before); assert.deepEqual(readStoredState(root).accounts[0].schedule, before);
  }
});

test('a failed manual read never advances a future automatic reservation', async t => {
  const root = temporary(t), store = new Store(root), a = account(root), now = Date.now();
  a.schedule.nextRunAt = now + 3600000;
  store.commit({ accounts: [a] }); const before = { ...a.schedule };
  for (const failure of [new ProviderReadUnavailableError('offline', true), new ProviderReadUnavailableError('Claude Code did not answer', true)]) {
    let sends = 0, reads = 0;
    const scheduler = new Scheduler(store, { refresh: async () => { if (++reads === 1) throw failure; }, send: async () => { sends++; } }, () => {});
    await assert.rejects(scheduler.execute(a, true));
    await scheduler.tick(now + 10000);
    assert.deepEqual(a.schedule, before); assert.equal(sends, 0); assert.equal(reads, 1);
  }
});

test('a Codex week that no message opened keeps its start instead of moving a week away on every read', async t => {
  const week = 7 * 24 * 60 * 60_000, minute = 60_000, first = Date.parse('2026-10-01T00:00:00Z'); let now = first; t.mock.method(Date, 'now', () => now);
  const free = () => 0, blocked = (at: number) => at < 10 * minute ? 100 : 0;
  for (const { name, reads, short = free, denied = () => false, opened, sent } of [
    { name: 'read within the reset grace', reads: [1000, 4000], sent: 4000 },
    { name: '5-hour limit exhausted at the reset', reads: [-30 * minute, 2 * minute, 12 * minute], short: blocked, sent: 12 * minute },
    { name: '5-hour limit found exhausted by the start', reads: [4000, 5 * minute, 12 * minute], short: blocked, sent: 12 * minute },
    { name: 'use denied once after the reset', reads: [4000, 5 * minute], denied: (at: number) => at >= 0 && at < minute, sent: 5 * minute },
    { name: 'week that ends early', reads: [-3 * week / 7, -minute, 4000], early: true, sent: 4000 },
    { name: 'week that ordinary work opened', reads: [1000, 5 * minute], opened: 2000, sent: undefined },
  ] as { name: string; reads: number[]; short?: (at: number) => number; denied?: (at: number) => boolean; opened?: number; sent?: number }[]) await t.test(name, async t => {
    const root = temporary(t), store = new Store(root), a = account(root, { provider: 'codex' }), reset = first + week, ended = name === 'week that ends early' ? reset - 3 * week / 7 : reset;
    const sends: number[] = [];
    const read = () => {
      const at = now - reset, worked = opened !== undefined && at >= opened, start = sends[0] ?? (worked ? reset + opened : now);
      a.usage = { ...a.usage, updatedAt: now, codexAccess: { accountId: null, ordinaryUsageAllowed: !denied(at), spendControlReached: null, rateLimitReachedType: null }, windows: [
        { key: 'codex:primary:300', label: '', usedPercent: short(at), resetsAt: reset + 10 * minute },
        { key: 'codex:secondary:10080', label: '', usedPercent: now < ended ? 60 : worked ? 1 : 0, resetsAt: now < ended ? reset : start + week },
      ] };
    };
    now = first + minute; read(); scheduleReadback(a); store.commit({ accounts: [a] }); assert.equal(a.schedule.nextRunAt! >= reset + 3000, true);
    const scheduler = new Scheduler(store, { refresh: async () => read(), send: async (_account, beforeSend) => { beforeSend(); sends.push(now); } }, () => {});
    for (const at of reads) { now = reset + at; const previous = structuredClone(a); read(); scheduler.reconcileReadback(a, now, previous); await scheduler.tick(); }
    assert.deepEqual(sends, sent === undefined ? [] : [reset + sent]);
    now += 5 * minute; const previous = structuredClone(a); read(); scheduler.reconcileReadback(a, now, previous); await scheduler.tick();
    assert.equal(sends.length, sent === undefined ? 0 : 1); assert.equal(a.schedule.state, 'scheduled'); assert.equal(a.schedule.nextRunAt, (sends[0] ?? reset + opened!) + week + 3000);
  });
});

test('a refused manual kickoff cannot advance the automatic target to an earlier secondary reset', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const provider of ['claude', 'codex'] as const) {
    const root = temporary(t), store = new Store(root), a = account(root, { provider });
    const target = now + 3600000, other = now + 60000;
    a.usage.windows[0].resetsAt = target;
    a.usage.windows.push({ key: provider === 'claude' ? 'seven_day' : 'codex:primary:300', label: '', usedPercent: 100, resetsAt: other });
    scheduleReadback(a); store.commit({ accounts: [a] });
    let sends = 0;
    const driver = {
      refresh: async (current: Account) => {
        if (now >= other) current.usage.windows[1].usedPercent = 0;
        if (sends || now > target) current.usage.windows[0].resetsAt = sends ? now + 3600000 : ended(provider);
      },
      send: async () => { sends++; },
    };
    await assert.rejects(new Scheduler(store, driver, () => {}).execute(a, true), /한도/);
    now = other + 3000;
    const restored = new Store(root), scheduler = new Scheduler(restored, driver, () => {});
    await scheduler.tick();
    assert.equal(sends, 0); assert.equal(restored.state.accounts[0].schedule.nextRunAt, target + 3000);
    now = target + 3000;
    await Promise.all([scheduler.tick(), scheduler.tick()]);
    assert.equal(sends, 1);
  }
});

test('slow preflight retries are measured from failure and ordinary work clears retry state', async t => {
  const root = temporary(t), store = new Store(root), a = account(root);
  store.commit({ accounts: [a] });
  let now = Date.now(), blocked = true;
  t.mock.method(Date, 'now', () => now);
  const scheduler = new Scheduler(store, {
    refresh: async () => {
      if (blocked) { now += 11000; throw new ProviderReadUnavailableError('temporary outage', true); }
      a.usage.windows[0].usedPercent = 1; a.usage.windows[0].resetsAt = now + 3600000;
    },
    send: async () => { assert.fail('used window must be skipped'); },
  }, () => {});
  await scheduler.tick(); assert.equal(a.schedule.nextRunAt, now + 5000);
  blocked = false; now += 5000; await scheduler.tick(); assert.equal(a.schedule.error, undefined);
  blocked = true; now = a.schedule.nextRunAt!; await scheduler.tick(); assert.equal(a.schedule.nextRunAt, now + 5000);
});

test('a removed queued account cannot interrupt unrelated due reservations', async t => {
  const root = temporary(t), store = new Store(root), first = account(root), removed = account(root), last = account(root);
  store.commit({ accounts: [first, removed, last] });
  const reads: string[] = [];
  const scheduler = new Scheduler(store, {
    refresh: async current => {
      reads.push(current.id);
      if (current === first) store.commit({ accounts: [first, last] });
      current.usage.windows[0].usedPercent = 10; current.usage.windows[0].resetsAt = Date.now() + 60000;
    },
    send: async () => assert.fail('used window'),
  }, () => {}, id => { assert.notEqual(id, removed.id); return true; });
  await scheduler.tick();
  assert.deepEqual(reads, [first.id, last.id]);
});

test('a clock rollback during the first account leaves later reservations until they are due', async t => {
  const root = temporary(t), store = new Store(root), first = account(root), second = account(root);
  store.commit({ accounts: [first, second] });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const reads: string[] = [];
  const scheduler = new Scheduler(store, {
    refresh: async current => {
      if (current === first) now -= 60000;
      reads.push(current.id);
      Object.assign(current.usage.windows[0], { usedPercent: 10, resetsAt: now + 3600000 });
    },
    send: async () => assert.fail('used window'),
  }, () => {});
  await scheduler.tick(); assert.deepEqual(reads, [first.id]);
  now = second.schedule.nextRunAt!;
  await scheduler.tick(); assert.deepEqual(reads, [first.id, second.id]);
});

test('legacy Codex permission omission is compatible on first read but never cancels prior denial', async t => {
  const { normalizeCodexUsage, mergeCodexAccess } = await import('../electron/domain');
  for (const denied of [false, true]) {
    const root = temporary(t), store = new Store(root), a = account(root, { provider: 'codex' });
    const snapshot = { rateLimits: { secondary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } };
    if (denied) a.usage = normalizeCodexUsage({ ...snapshot, ordinaryUsageAllowed: false });
    store.commit({ accounts: [a] });
    let sends = 0;
    const scheduler = new Scheduler(store, {
      refresh: async () => { a.usage = mergeCodexAccess(a.usage, normalizeCodexUsage(snapshot)); },
      send: async () => { sends++; },
    }, () => {});
    await scheduler.tick();
    assert.equal(sends, denied ? 0 : 1);
    assert.equal(a.schedule.state, denied ? 'waiting' : 'scheduled');
  }
});

test('persistent not-published write failures leave schedule memory equal to disk and never mask manual errors', async t => {
  const root = temporary(t);
  let blockWrites = false, attempts = 0;
  const store = new Store(root, {
    fsyncSync(fd) {
      if (blockWrites && fstatSync(fd).isFile()) { attempts++; throw new Error('persistent disk full'); }
      fsyncSync(fd);
    },
  });
  const a = createAccount(root);
  store.commit({ accounts: [a] });
  const before = structuredClone(a.schedule);
  const scheduler = new Scheduler(store, { refresh: async () => {}, send: async () => assert.fail('must not send') }, () => {});
  blockWrites = true;
  await assert.rejects(scheduler.tick(), /persistent disk full/);
  assert.deepEqual(a.schedule, before);
  assert.deepEqual(readStoredState(root).accounts[0].schedule, before);

  // Manual execution preserves its thrown error even if saving fails and does not double-save in finally.
  attempts = 0;
  const failingManual = new Scheduler(store, {
    refresh: async () => { throw new Error('primary manual failure'); },
    send: async () => assert.fail('must not send'),
  }, () => {});
  await assert.rejects(failingManual.execute(a, true), /primary manual failure/);
  assert.equal(attempts, 1);
  assert.deepEqual(a.schedule, before);
  assert.deepEqual(readStoredState(root).accounts[0].schedule, before);
});

test('a kickoff whose result cannot be saved stays off and never repeats the paid message', async t => {
  for (const manual of [true, false]) for (const outcome of ['sent', 'unclear'] as const) {
    const root = temporary(t), label = `${manual ? 'manual' : 'automatic'} ${outcome}`;
    let full = false, sends = 0;
    const store = new Store(root, { fsyncSync(fd) {
      if (full && fstatSync(fd).isFile()) throw Object.assign(new Error('ENOSPC: no space left on device, fsync'), { code: 'ENOSPC' });
      fsyncSync(fd);
    } });
    const a = account(root, { provider: 'codex' }), due = Date.now() + (manual ? 60_000 : -1000);
    a.schedule.nextRunAt = due;
    store.commit({ accounts: [a] });
    const driver = {
      // The provider reports the ended window after the send.
      refresh: async (current: Account) => { current.usage = { ...current.usage, updatedAt: Date.now(), windows: [{ ...current.usage.windows[0], resetsAt: sends ? due : ended('codex') }] }; },
      send: async () => { sends++; full = true; if (outcome === 'unclear') throw new Error('network disconnected after sending'); },
    };
    const scheduler = new Scheduler(store, driver, () => {});
    await assert.rejects(manual ? scheduler.execute(a, true) : scheduler.tick(),
      manual && outcome === 'unclear' ? /network disconnected/ : /디스크에 남은 공간이 없습니다/, label);
    assert.equal(sends, 1, label);
    assert.equal(a.schedule.state, 'uncertain', label); assert.equal(a.schedule.enabled, false, label);
    assert.match(a.schedule.error!, /디스크에 남은 공간이 없습니다/, label);
    if (outcome === 'unclear') assert.match(a.schedule.error!, /network disconnected/, label);

    full = false;
    await scheduler.tick(due + 1000);
    assert.equal(sends, 1, label);
    store.log('later save');
    assert.equal(readStoredState(root).accounts[0].schedule.state, 'uncertain', label);
    await new Scheduler(new Store(root), driver, () => {}).tick(due + 1000);
    assert.equal(sends, 1, label);
  }
});

test('turning starts on for a Codex week that no message has opened asks for the first start instead of planning a week ahead', async t => {
  const WEEK = 7 * 24 * 60 * 60_000, root = temporary(t), store = new Store(root), a = account(root, { provider: 'codex' }); let now = Date.now(), opened: number | undefined, sends = 0;
  t.mock.method(Date, 'now', () => now); store.commit({ accounts: [a] });
  const read = () => { a.usage.updatedAt = now; a.usage.windows = [{ key: 'codex:secondary:10080', label: '', usedPercent: 0, resetsAt: (opened ?? now) + WEEK }]; };
  const scheduler = new Scheduler(store, { refresh: async () => read(), send: async (_, check) => { check(); sends++; opened = now; } }, () => {});
  const plan = () => [a.schedule.state, a.schedule.nextRunAt, sends];
  read(); a.schedule = { ...a.schedule, enabled: true, nextRunAt: null, lastRunAt: null }; scheduleReadback(a);
  assert.deepEqual(plan(), ['waiting', null, 0]); assert.match(a.schedule.error!, /지금 한 번 개시/);
  for (let hour = 1; hour <= 3; hour++) { now += 60 * 60_000; read(); scheduler.reconcileReadback(a, now); await scheduler.tick(now); assert.deepEqual(plan(), ['waiting', null, 0]); }
  // The first start opens the week. The report just after it looks the same, and the next reset is known.
  await scheduler.execute(a, true, now); assert.deepEqual(plan(), ['scheduled', opened! + WEEK + 3000, 1]); assert.equal(a.schedule.error, undefined);
  for (const later of [10_000, 60 * 60_000]) { now += later; const previous = structuredClone(a); read(); scheduler.reconcileReadback(a, now, previous); assert.deepEqual(plan(), ['scheduled', opened! + WEEK + 3000, 1]); }
});

test('a Codex week that ordinary work opens plans the start that waited for it', async t => {
  const WEEK = 7 * 24 * 60 * 60_000, root = temporary(t), store = new Store(root), a = account(root, { provider: 'codex' }); let now = Date.now();
  t.mock.method(Date, 'now', () => now); store.commit({ accounts: [a] });
  const scheduler = new Scheduler(store, { refresh: async () => {}, send: async () => assert.fail('nothing may be sent') }, () => {});
  const read = (resetsAt: number, usedPercent: number) => { const previous = structuredClone(a); a.usage.updatedAt = now; a.usage.windows = [{ key: 'codex:secondary:10080', label: '', usedPercent, resetsAt }]; scheduler.reconcileReadback(a, now, previous); };
  a.usage.updatedAt = now; a.schedule = { ...a.schedule, enabled: true, nextRunAt: null, lastRunAt: null }; scheduleReadback(a); assert.equal(a.schedule.state, 'waiting');
  const reset = now + WEEK; now += 5 * 60_000; read(reset, 0);
  assert.deepEqual([a.schedule.state, a.schedule.nextRunAt, a.schedule.error], ['scheduled', reset + 3000, undefined]);
});
