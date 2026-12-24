const ownedApps = new WeakSet(), unaskedApps = new WeakSet();

export function installMemoryClipboard({ clipboard, ClipboardItem }) {
  if (!process.env.SWAPDESK_TEST_ROOT) throw new Error('Clipboard isolation requires an owned test root');
  if (globalThis.__swapdeskOwnedClipboard) return globalThis.__swapdeskOwnedClipboard.inspect();
  const protectedObjects = [], calls = {}, unsupported = [];
  const count = name => { calls[name] = (calls[name] ?? 0) + 1; };
  const methodNames = object => {
    const names = new Set();
    for (let owner = object; owner && owner !== Object.prototype; owner = Object.getPrototypeOf(owner)) {
      for (const name of Object.getOwnPropertyNames(owner)) {
        if (name !== 'constructor' && typeof Object.getOwnPropertyDescriptor(owner, name)?.value === 'function') names.add(name);
      }
    }
    return names;
  };
  const install = (object, prefix) => {
    let items = [];
    const cloneValue = value => value instanceof Blob ? value.slice(0, value.size, value.type) : structuredClone(value);
    const read = () => items.map(item => new ClipboardItem(Object.fromEntries(Object.entries(item).map(([type, value]) => [type, cloneValue(value)]))));
    const handlers = {
      async read() { return read(); },
      async write(next) {
        if (!Array.isArray(next)) throw new TypeError('Clipboard items must be an array');
        const candidate = await Promise.all(next.map(async item => {
          if (!Array.isArray(item.types) || typeof item.getType !== 'function') throw new TypeError('Clipboard item is invalid');
          return Object.fromEntries(await Promise.all(item.types.map(async type => [type, cloneValue(await item.getType(type))])));
        }));
        items = candidate;
      },
      async readText() {
        const text = items.find(item => Object.hasOwn(item, 'text/plain'))?.['text/plain'];
        return text instanceof Blob ? text.text() : typeof text === 'string' ? text : '';
      },
      async writeText(text) {
        if (typeof text !== 'string') throw new TypeError('Clipboard text must be a string');
        items = [{ 'text/plain': new Blob([text], { type: 'text/plain' }) }];
      },
      async has(type) { return items.some(item => Object.hasOwn(item, type)); },
      clear() { items = []; },
    };
    const methods = new Map();
    for (const name of new Set([...methodNames(object), ...Object.keys(handlers)])) {
      const replacement = (...args) => {
        count(`${prefix}${name}`);
        const handler = Object.hasOwn(handlers, name) ? handlers[name] : undefined;
        if (!handler) { unsupported.push(`${prefix}${name}`); throw new Error(`Owned clipboard does not support ${name}`); }
        return handler(...args);
      };
      Object.defineProperty(object, name, { configurable: true, enumerable: true, writable: true, value: replacement });
      methods.set(name, replacement);
    }
    protectedObjects.push({ object, methods });
  };
  install(clipboard, '');
  const selection = {};
  install(selection, 'selection.');
  Object.defineProperty(clipboard, 'selection', { configurable: true, enumerable: true, value: selection });
  const inspect = () => {
    for (const { object, methods } of protectedObjects) {
      if ([...methodNames(object)].some(name => object[name] !== methods.get(name))) throw new Error('Owned clipboard adapter was replaced or bypassed');
      for (const [name, method] of methods) if (object[name] !== method) throw new Error('Owned clipboard adapter is incomplete');
    }
    if (clipboard.selection !== selection) throw new Error('Owned selection clipboard adapter was replaced');
    if (unsupported.length) throw new Error(`Unsupported clipboard calls: ${unsupported.join(', ')}`);
    return { isolated: true, osCalls: 0, calls: { ...calls }, protectedMethods: [...protectedObjects[0].methods.keys()] };
  };
  globalThis.__swapdeskOwnedClipboard = { inspect };
  return inspect();
}

export async function assertOwnedClipboard(app) {
  return app.evaluate(() => {
    if (!globalThis.__swapdeskOwnedClipboard) throw new Error('Owned clipboard adapter is missing');
    return globalThis.__swapdeskOwnedClipboard.inspect();
  });
}

/** Closing an owned app ends its fixture work without the question that a user gets. */
export function closeWithoutQuestion(app) {
  if (unaskedApps.has(app)) return;
  unaskedApps.add(app);
  const close = app.close.bind(app);
  app.close = async (...args) => {
    try { await app.evaluate(({ powerMonitor }) => { powerMonitor.emit('shutdown'); }); }
    finally { await close(...args); }
  };
}

export async function installOwnedClipboard(app) {
  const receipt = await app.evaluate(installMemoryClipboard);
  closeWithoutQuestion(app);
  if (!ownedApps.has(app)) {
    ownedApps.add(app);
    const close = app.close.bind(app);
    app.close = async (...args) => {
      let failure;
      try { await assertOwnedClipboard(app); } catch (error) { failure = error; }
      try { await close(...args); }
      catch (error) { if (failure) throw new AggregateError([failure, error], 'Owned clipboard verification and app close failed', { cause: failure }); throw error; }
      if (failure) throw failure;
    };
  }
  return receipt;
}

export async function cleanupOwnedResources(closers, cleanup, failure) {
  const results = await Promise.allSettled(closers.map(close => Promise.resolve().then(close)));
  const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
  try { await cleanup(); } catch (error) { errors.push(error); }
  if (errors.length) throw new AggregateError(failure ? [failure, ...errors] : errors, 'Owned UI cleanup failed', failure ? { cause: failure } : undefined);
}
