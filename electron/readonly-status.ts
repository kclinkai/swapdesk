import { lstatSync, statSync, realpathSync, type Stats } from 'node:fs';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { nativeDirectory } from './native-volume';
import { safeError } from './runtime';

const missing = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');
const stamp = (value: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number; mode: number; nlink: number }) => `${value.dev}:${value.ino}:${value.size}:${value.mtimeMs}:${value.ctimeMs}:${value.mode}:${value.nlink}`;

type Invalidate = (path?: string) => void;
type Fingerprint = { selected: string; retained: string; treePaths?: string[] };
const directTreeLimit = 128;
const same = (a: Fingerprint, b?: Fingerprint) => a.selected === b?.selected && a.retained === b.retained;
const watches = new Map<string, DirectoryWatch>();

// Share only the OS subscription. Each status owns its paths, validation and cache.
class DirectoryWatch {
  private readonly listeners = new Set<Invalidate>();
  private watcher?: Worker;
  private opening?: Promise<void>;
  private stopping?: Promise<void>;
  private retryAfter = 0;
  private identity?: string;
  private constructor(private readonly directory: string) {}
  static subscribe(directory: string, listener: Invalidate) {
    const group = watches.get(directory) ?? new DirectoryWatch(directory);
    watches.set(directory, group);
    group.listeners.add(listener);
    group.checkRoot();
    return group;
  }
  async unsubscribe(listener: Invalidate) {
    this.listeners.delete(listener);
    if (!this.listeners.size) {
      this.stop();
      await this.stopping;
      if (!this.listeners.size && watches.get(this.directory) === this) watches.delete(this.directory);
    }
  }
  private notify(path?: string) {
    for (const listener of this.listeners) {
      try { listener(path); } catch { listener(); }
    }
  }
  private stop() {
    const watcher = this.watcher;
    if (!watcher) return;
    this.watcher = undefined;
    this.opening = undefined;
    const stopping = watcher.terminate().then(() => {}, () => {}).finally(() => {
      if (this.stopping === stopping) {
        this.stopping = undefined;
        if (this.listeners.size && !this.watcher) this.checkRoot();
      }
    });
    this.stopping = stopping;
    this.notify();
  }
  private checkRoot() {
    try { this.check(statSync(this.directory)); } catch { this.check(); }
  }
  async ready() {
    if (this.stopping) await this.stopping;
    if (!this.watcher) this.checkRoot();
    await this.opening;
  }
  check(root?: Stats) {
    const identity = root?.isDirectory() ? `${root.dev}:${root.ino}` : undefined;
    if (this.watcher && this.identity === identity) return;
    this.stop();
    if (!identity || !this.listeners.size || this.stopping || performance.now() < this.retryAfter) return;
    try {
      const worker = new Worker(join(dirname(nativeDirectory), 'status-watch-worker.cjs'), {
        workerData: this.directory, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 128 },
      });
      this.watcher = worker;
      this.identity = identity;
      // Metadata may have been confirmed while there was no subscription.
      if (this.retryAfter) this.notify();
      this.retryAfter = 0;
      this.opening = new Promise(resolveReady => {
        const retired = (failed: boolean) => {
          resolveReady();
          if (worker !== this.watcher) return;
          this.retryAfter = performance.now() + 1000;
          if (failed) return this.stop();
          this.watcher = undefined;
          this.opening = undefined;
          this.notify();
        };
        worker.on('message', (name: string | true | null) => {
          if (worker !== this.watcher) return;
          if (name === true) {
            worker.unref();
            resolveReady();
          } else this.notify(name ? resolve(this.directory, name) : undefined);
        });
        worker.on('error', () => retired(true));
        worker.once('exit', () => retired(false));
      });
    } catch { this.retryAfter = performance.now() + 1000; }
  }
}

/** Read-only presentation cache. Mutation guards must use their own current evidence. */
export class ReadonlyStatus<T> {
  private value?: T;
  private fingerprint?: Fingerprint;
  private revision = 0;
  private invalid = true;
  private pendingDisplayed = false;
  private inspectionRequired = true;
  private checkedAt = 0;
  private flight?: Promise<T>;
  private failure?: string;
  private watch?: DirectoryWatch;
  private readonly watchPrefix: string;
  private watchedPaths: string[] = [];
  private readonly onChange = (path?: string) => {
    if (!path) return this.invalidate();
    const matches = (selected: string) => path === selected || path.startsWith(`${selected}/`) || selected.startsWith(`${path}/`);
    const paths = path.startsWith(this.watchPrefix) ? this.watchedPaths : this.paths();
    if (paths.some(matches) || this.trees.some(matches)) this.invalidate();
  };
  private closed = false;
  private closing?: Promise<void>;
  private subscribed = false;
  constructor(private readonly directory: string, private readonly paths: () => string[], private readonly trees: string[], private readonly inspect: () => T, private readonly unavailable: (failure?: string) => T, private readonly changed: () => void = () => {}, private readonly additionalPaths: () => string[] = () => [], private readonly tracking: 'events' | 'adaptive' = 'events') {
    this.watchPrefix = `${resolve(directory)}/`;
  }
  private ensureWatch() {
    this.watch ??= DirectoryWatch.subscribe(this.directory, this.onChange);
  }
  private subscribe() {
    if (this.subscribed) return;
    this.subscribed = true;
    if (this.tracking === 'events') this.ensureWatch();
    else if (this.fingerprint || this.flight) this.invalidate();
  }
  invalidate(inspect = false) { this.revision++; this.invalid = true; this.inspectionRequired ||= inspect; }
  private quick(treePaths?: string[], confirm = false) {
    // Only keep selections overlapping the watched directory for event filtering.
    // Every read still checks the current paths, including external profiles.
    const paths = this.paths();
    if (confirm) this.watchedPaths = paths.filter(path => path.startsWith(this.watchPrefix) || this.watchPrefix.startsWith(`${path}/`));
    const selected = [...new Set([this.directory, ...paths])].sort();
    if (treePaths) selected.push(...treePaths);
    return selected.map(path => {
      try {
        const own = lstatSync(path, { throwIfNoEntry: false });
        let root = own, target = '';
        if (own?.isSymbolicLink()) {
          try {
            const resolved = realpathSync.native(path);
            root = statSync(path);
            target = `${resolved}:${stamp(root)}`;
          } catch (error) { if (!missing(error)) throw error; target = 'missing'; }
        }
        if (path === this.directory && !this.closed) this.watch?.check(root);
        if (!own) return `${path}:missing`;
        return `${path}:${path === this.directory ? `${own.dev}:${own.ino}:${own.mode}` : stamp(own)}:${target}`;
      } catch (error) {
        if (path === this.directory && !this.closed) this.watch?.check();
        if (missing(error)) return `${path}:missing`;
        throw error;
      }
    }).join('\n');
  }
  // A scheduling hint only. Always call get() to check live metadata before display.
  hasCandidate(matches: (value: T) => boolean): boolean {
    return !this.closed && !this.invalid && this.value !== undefined && matches(this.value);
  }
  checking(): T { this.pendingDisplayed = true; return this.unavailable(); }
  private failed(): T { this.pendingDisplayed = true; return this.unavailable(this.failure); }
  get(): T {
    if (this.closed) return this.value ?? this.unavailable();
    this.subscribe();
    try { if (this.quick(this.fingerprint?.treePaths) !== this.fingerprint?.selected) this.invalid = true; }
    catch { this.invalid = true; }
    if (this.invalid || performance.now() - this.checkedAt >= 1000) void this.refresh().catch(() => {});
    if (this.invalid) return this.failure === undefined ? this.checking() : this.failed();
    return this.value ?? this.unavailable();
  }
  refresh(force = false, { subscribe = true } = {}): Promise<T> {
    if (this.closed) return Promise.resolve(this.value ?? this.unavailable());
    if (subscribe) this.subscribe();
    if (force) this.invalidate(true);
    if (this.flight) return this.flight;
    const task = this.validate();
    this.flight = task;
    void task.then(() => { this.flight = undefined; }, () => { this.flight = undefined; });
    return task;
  }
  private async metadata(allowShrink = true): Promise<Fingerprint | undefined> {
    if (this.watch) await this.watch.ready();
    if (this.closed) return;
    const selected: string[] = [], deferred: string[] = [];
    // On macOS closing a recursive watch can block the main thread for seconds.
    // Small trees fit in the existing readback. Include directories to detect new entries.
    const treePaths: string[] | undefined = this.subscribed && !this.watch ? [] : undefined;
    const visit = async (path: string, recursive: boolean, values: string[]) => {
      if (recursive && treePaths) {
        if (treePaths.length === directTreeLimit) { this.ensureWatch(); return; }
        treePaths.push(path);
      }
      try {
        const own = await lstat(path);
        if (this.closed) return;
        let target = '';
        if (own.isSymbolicLink()) {
          try {
            const resolved = await realpath(path);
            if (this.closed) return;
            target = `${resolved}:${stamp(await stat(path))}`;
          } catch (error) { if (!missing(error)) throw error; target = 'missing'; }
        }
        values.push(`${path}:${path === this.directory ? `${own.dev}:${own.ino}:${own.mode}` : stamp(own)}:${target}`);
        if (recursive && own.isDirectory()) {
          const names = await readdir(path);
          if (this.closed) return;
          for (const name of names.sort()) { await visit(join(path, name), true, values); if (this.closed || (treePaths && this.watch)) return; }
        }
      } catch (error) { if (missing(error)) values.push(`${path}:missing`); else throw error; }
    };
    for (const path of [...new Set([this.directory, ...this.paths()])].sort()) { await visit(path, false, selected); if (this.closed) return; }
    for (const path of this.trees) {
      await visit(path, true, treePaths ? selected : deferred);
      if (this.closed) return;
      // Restart once under the shared watch so that the entire scan is covered.
      if (treePaths && this.watch) return this.metadata(false);
    }
    const retained = new Set(this.additionalPaths());
    if (treePaths && treePaths.length + retained.size > directTreeLimit) {
      this.ensureWatch();
      return this.metadata(false);
    }
    // The recursive watch cannot invalidate shell originals staged outside its root.
    // Keep those paths in the direct budget and sweep the remainder asynchronously.
    const direct = treePaths ?? [];
    for (const path of retained) {
      const outside = this.watch && this.tracking === 'adaptive' && !path.startsWith(this.watchPrefix);
      const check = !!treePaths || (outside && direct.length < directTreeLimit);
      if (check) direct.push(path);
      await visit(path, false, check ? selected : deferred);
      if (this.closed) return;
    }
    // Release a large tree's worker after recovery. Leave room for small changes
    // near the direct limit without repeatedly starting and stopping the worker.
    if (allowShrink && this.watch && this.tracking === 'adaptive' && direct.length + deferred.length <= directTreeLimit / 2) {
      const watch = this.watch;
      this.watch = undefined;
      this.invalid = true;
      await watch.unsubscribe(this.onChange);
      if (!this.closed) return this.metadata(false);
      return;
    }
    return { selected: selected.join('\n'), retained: deferred.join('\n'), treePaths: direct };
  }
  private async validate(retry = true, discover = true): Promise<T> {
    let next: T;
    try {
      const revision = this.revision;
      const fingerprint = await this.metadata();
      if (this.closed || !fingerprint) return this.value ?? this.unavailable();
      let stable = true;
      if (!this.inspectionRequired && this.value !== undefined && same(fingerprint, this.fingerprint)) {
        next = this.value;
      } else {
        await new Promise<void>(resolve => setImmediate(resolve));
        if (this.closed) return this.value ?? this.unavailable();
        const before = [...this.additionalPaths()];
        next = this.inspect();
        // The first recovery inspection discovers retained files. Establish their
        // baseline once without spending the retry for an actual invalidation.
        const paths = this.additionalPaths();
        if (discover && (paths.length !== before.length || paths.some((path, i) => before[i] !== path))) {
          this.invalidate(true);
          return this.validate(retry, false);
        }
        const after = await this.metadata();
        if (this.closed) return this.value ?? this.unavailable();
        stable = same(fingerprint, after);
      }
      // Never pair an earlier inspection with a newer file stamp or consume
      // an invalidation delivered while the metadata reads were outstanding.
      if (!stable || this.quick(fingerprint.treePaths, true) !== fingerprint.selected || revision !== this.revision) {
        this.invalid = true;
        return retry ? this.validate(false, discover) : this.unavailable();
      }
      this.fingerprint = fingerprint;
      this.invalid = false;
      this.inspectionRequired = false;
      this.checkedAt = performance.now();
    } catch (error) {
      this.invalid = true;
      if (this.closed) return this.unavailable();
      if (retry) return this.validate(false, discover);
      const failure = safeError(error), repeated = this.failure === failure;
      this.failure = failure;
      if (!repeated) this.changed();
      return this.failed();
    }
    this.failure = undefined;
    const changed = this.pendingDisplayed || (next !== this.value && JSON.stringify(this.value) !== JSON.stringify(next));
    this.pendingDisplayed = false;
    this.value = next;
    if (changed && !this.closed) this.changed();
    return next;
  }
  close() {
    this.closed = true;
    return this.closing ??= Promise.all([this.watch?.unsubscribe(this.onChange), this.flight]).then(() => {});
  }
}
