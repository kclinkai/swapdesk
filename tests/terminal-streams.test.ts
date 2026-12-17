import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { parseAppEvent, terminalStreams } from '../shared/response-schema';
import type { Bridge, TerminalStream } from '../shared/types';

test('the built preload waits for terminal selection and recovers a failed subscription before hydration', async () => {
  const first = randomUUID(), second = randomUUID();
  const port = new EventEmitter(), selections: (TerminalStream[] | null)[] = [];
  let release!: () => void, snapshots = 0, failures = 0;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  const ipcRenderer = Object.assign(port, { invoke: async (channel: string, value: unknown) => {
    if (channel === 'relay:terminal-streams') {
      selections.push(terminalStreams.parse(value));
      if (selections.length === 1) await delayed;
      if (failures) { failures--; throw new Error('stream selection failed'); }
      return true;
    }
    assert.equal(channel, 'relay:command');
    snapshots++;
    return { ok: true, value: { data: 'current', sequence: 3, generation: 2 } };
  } });
  let relay!: Bridge;
  const contextBridge = { exposeInMainWorld: (name: string, bridge: Bridge) => { assert.equal(name, 'relay'); relay = bridge; } };
  runInNewContext(readFileSync('dist-electron/preload.cjs', 'utf8'), {
    require: (name: string) => { assert.equal(name, 'electron'); return { ipcRenderer, contextBridge }; },
    TextEncoder, TextDecoder, URL,
  });
  const count = { app: 0, first: 0, all: 0 };
  const app = relay.subscribe(() => count.app++, { type: 'application' });
  const one = relay.subscribe(() => count.first++, { type: 'terminal', id: first });
  const command = { type: 'session.buffer', id: first } as const;
  const loading = relay.invoke(command);
  await Promise.resolve(); assert.equal(snapshots, 0);
  release(); assert.equal((await loading).data, 'current');
  const duplicate = relay.subscribe(() => {}, { type: 'terminal', id: first });
  const two = relay.subscribe(() => {}, { type: 'terminal', id: second });
  assert.deepEqual(selections.at(-1), [first, second]);
  const sent = selections.length;
  const retained = relay.subscribe(() => {}, { type: 'terminal', id: second, background: true });
  assert.deepEqual(selections.at(-1), [first, second]);
  two();
  assert.deepEqual(selections.at(-1), [first, { id: second, background: true }]);
  const visible = relay.subscribe(() => {}, { type: 'terminal', id: second });
  assert.deepEqual(selections.at(-1), [first, second]);
  retained();
  assert.deepEqual(selections.at(-1), [first, second]);
  assert.equal(selections.length, sent + 2);
  duplicate(); duplicate();
  const all = relay.subscribe(() => count.all++);
  assert.equal(selections.at(-1), null);
  for (const id of [first, second]) port.emit('relay:event', null, { type: 'terminal', id, generation: 2, sequence: 4, data: '😀' });
  assert.deepEqual(count, { app: 0, first: 1, all: 2 });
  all(); failures = 1; visible();
  assert.equal((await relay.invoke(command)).sequence, 3);
  assert.deepEqual(selections.slice(-2), [[first], [first]]);
  failures = 2;
  const retry = relay.subscribe(() => {}, { type: 'terminal', id: second });
  await assert.rejects(relay.invoke(command), /앱 응답/); assert.equal(snapshots, 2);
  assert.equal((await relay.invoke(command)).generation, 2);
  retry(); one(); app();
  assert.deepEqual(selections.at(-1), []);
  assert.equal(port.listenerCount('relay:event'), 0);
});

test('terminal streams validate selected session IDs and the sending generation', () => {
  const event = { type: 'terminal', id: randomUUID(), sequence: 12, data: 'test' };
  for (const value of ['*', [1], ['unregistered'], undefined, { type: 'application' },
    [{ id: event.id, background: false }], [{ id: 'bad', background: true }], [{ id: event.id, background: true, extra: 1 }]]) {
    assert.equal(terminalStreams.safeParse(value).success, false);
  }
  for (const generation of [0, -1, '1', 0.5]) assert.throws(() => parseAppEvent({ ...event, generation }));
  assert.doesNotThrow(() => parseAppEvent({ ...event, generation: 2 }));
  assert.deepEqual(parseAppEvent({ type: 'open-settings' }), { type: 'open-settings' });
  assert.throws(() => parseAppEvent({ type: 'open-settings', extra: true }));
});

test('preload isolates subscriber exceptions and warns without leaking payloads on invalid events', () => {
  const port = new EventEmitter();
  const warnings: string[] = [];
  const ipcRenderer = Object.assign(port, { invoke: async () => true });
  let relay!: Bridge;
  const contextBridge = { exposeInMainWorld: (_name: string, bridge: Bridge) => { relay = bridge; } };
  runInNewContext(readFileSync('dist-electron/preload.cjs', 'utf8'), {
    require: () => ({ ipcRenderer, contextBridge }),
    console: { warn: (message: string) => warnings.push(String(message)) },
    TextEncoder, TextDecoder, URL,
  });
  let delivered = 0;
  const failing = relay.subscribe(() => { throw new Error('sensitive-token-body'); }, { type: 'application' });
  const healthy = relay.subscribe(event => { if (event.type === 'visibility' && event.visible) delivered++; }, { type: 'application' });
  port.emit('relay:event', null, { type: 'visibility', visible: true });
  assert.equal(delivered, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /subscriber failed.*visibility/);
  assert.equal(warnings[0].includes('sensitive-token-body'), false);
  port.emit('relay:event', null, { type: 'visibility', visible: 'bad', secret: 'do-not-log-token' });
  assert.equal(warnings.length, 2);
  assert.match(warnings[1], /dropped invalid app event.*visibility/);
  assert.equal(warnings[1].includes('do-not-log-token'), false);
  failing(); healthy();
  assert.equal(port.listenerCount('relay:event'), 0);
});
