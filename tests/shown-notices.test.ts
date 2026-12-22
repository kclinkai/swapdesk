import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { ShownNotices } from '../electron/shown-notices';

setFlagsFromString('--expose-gc');
const collect = async () => { for (let i = 0; i < 3; i++) { (runInNewContext('gc') as () => void)(); await delay(0); } };

for (const end of ['click', 'close', 'failed'] as const) test(`a shown notification stays until ${end}, and is released after it`, async () => {
  const shown = new ShownNotices(), create = (held: boolean) => { const notice = new EventEmitter(); if (held) shown.hold(notice); return new WeakRef(notice); };
  const held = create(true), unheld = create(false); await collect();
  assert.equal(unheld.deref(), undefined, 'a notification that nothing holds is collected');
  assert.ok(held.deref()); await delay(0);
  held.deref()!.emit(end); await collect();
  assert.equal(held.deref(), undefined);
});
