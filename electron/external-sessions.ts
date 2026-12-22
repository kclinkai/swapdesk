import { execFileSync } from 'node:child_process';
import { closeSync, constants, fchmodSync, fstatSync, mkdirSync, lstatSync, openSync, realpathSync, renameSync, unlinkSync, writeSync, type Stats } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { setImmediate as yieldToMain } from 'node:timers/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import * as z from 'zod';
import type { Account } from '../shared/types';
import { deviceWorkSchema, type DeviceWork, type DeviceObservation } from '../shared/devices';
import { codexArguments } from './codex-arguments';
import { StateFileWriter } from './state-file';
import { volumeAddon } from './native-volume';
import { run, safeError, type ChildScope } from './runtime';

const recordSchema = deviceWorkSchema.extend({ id: z.string().uuid(), pid: z.number().int().positive(), birth: z.string().min(1).max(100) }).strict();
const enabledSchema = z.object({ enabled: z.boolean() }).passthrough();
const RECORD_MAX_BYTES = 16 * 1024;
const TRACKING_CONFIG_MAX_BYTES = 128 * 1024 * 1024;
const psEnv = { ...process.env, LC_ALL: 'C', TZ: 'UTC' };
type DirectoryPin = { requested: string; path: string; identity: Stats };
type RecordSnapshot = { file: string; identity: Stats; bytes: Buffer; record: z.infer<typeof recordSchema> };
const same = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;
const changed = () => new Error('외부 실행 관측 폴더나 기록이 변경되었습니다. 원본을 보존하고 앱을 다시 시작하세요.');
function entry(path: string) { try { return lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; } }
function directoryPin(directory: string): DirectoryPin {
  const requested = resolve(directory), identity = lstatSync(requested);
  if (!identity.isDirectory()) throw changed();
  const path = realpathSync(requested), canonical = lstatSync(path);
  if (!canonical.isDirectory() || !same(identity, canonical)) throw changed();
  return { requested, path, identity };
}
function assertDirectory(pin: DirectoryPin) {
  const current = directoryPin(pin.requested);
  if (current.path !== pin.path || !same(current.identity, pin.identity)) throw changed();
}
const json = (bytes: Buffer) => JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
const work = (record: z.infer<typeof recordSchema>, state: DeviceWork['state']): DeviceWork => deviceWorkSchema.parse({ id: record.id, accountId: record.accountId, provider: record.provider, name: record.name, email: record.email, identity: record.identity, project: record.project, startedAt: record.startedAt, state });

class ObservationDirectory {
  private readonly parent: DirectoryPin;
  private root?: DirectoryPin;
  constructor(readonly directory: string) {
    this.parent = directoryPin(dirname(directory));
    if (entry(directory)) this.root = directoryPin(directory);
    assertDirectory(this.parent);
  }
  assertParent() { assertDirectory(this.parent); }
  access(create = false): DirectoryPin | null {
    this.assertParent();
    let current = entry(this.directory);
    if (!current && this.root) throw changed();
    if (!current && create) {
      try { mkdirSync(this.directory, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      current = entry(this.directory);
    }
    if (!current) { this.assertParent(); return null; }
    const root = directoryPin(this.directory);
    if (this.root && (root.path !== this.root.path || !same(root.identity, this.root.identity))) throw changed();
    this.root ??= root; this.assertParent(); assertDirectory(this.root); return this.root;
  }
  unchanged(snapshot: RecordSnapshot) {
    const before=snapshot.identity,after=lstatSync(snapshot.file);
    return after.isFile()&&same(before,after)&&before.size===after.size&&before.mtimeMs===after.mtimeMs&&before.ctimeMs===after.ctimeMs&&before.mode===after.mode;
  }
  read(file: string): RecordSnapshot {
    const root = this.access(); if (!root) throw changed();
    const identity = lstatSync(file), writer = new StateFileWriter(file), bytes = writer.read(RECORD_MAX_BYTES);
    const current = lstatSync(file); this.access(); writer.assertRoot();
    if (!bytes || !identity.isFile() || !same(identity, current) || identity.size !== current.size || identity.mtimeMs !== current.mtimeMs || identity.ctimeMs !== current.ctimeMs || identity.mode !== current.mode) throw changed();
    const record = recordSchema.parse(json(bytes));
    if (basename(file) !== `${record.id}.json`) throw changed();
    return { file, identity: current, bytes, record };
  }
  remove(snapshot: RecordSnapshot) {
    const current = this.read(snapshot.file);
    if (!same(current.identity, snapshot.identity) || !current.bytes.equals(snapshot.bytes)) throw changed();
    this.access(); const target = lstatSync(snapshot.file);
    if (!same(target, current.identity) || target.size !== current.identity.size || target.mtimeMs !== current.identity.mtimeMs || target.ctimeMs !== current.identity.ctimeMs || target.mode !== current.identity.mode) throw changed();
    unlinkSync(snapshot.file); this.access();
  }
}
let ownBirth: { pid: number; birth: string } | undefined;
export function processBirth(pid: number) {
  if (pid === process.pid && ownBirth?.pid === pid) return ownBirth.birth;
  const native = Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff ? volumeAddon()?.processBirth?.(pid) : undefined;
  const birth = native ?? execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', env: psEnv, timeout: 1500, maxBuffer: 1024 }).trim();
  if (pid === process.pid && birth) ownBirth = { pid, birth };
  return birth;
}
async function processTable(pids: string, scope?: ChildScope) {
  const result = await run('/bin/ps', ['-p', pids, '-o', 'pid=,lstart=,stat='], psEnv, { timeout: 2000, completeStdoutBytes: 128 * 1024, scope });
  if (![0, 1].includes(result.code)) throw new Error('외부 실행 프로세스 상태를 확인하지 못했습니다.');
  return result.stdout;
}
// Maps each live, non-zombie PID to its start time; a PID reused by another process has a different start time.
function processBirths(stdout: string) {
  const live = new Map<number, string>();
  for (const line of stdout.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(.+?)\s+(\S+)$/);
    if (match && !match[3].includes('Z')) live.set(Number(match[1]), match[2]);
  }
  return live;
}
export async function liveProcessBirths(pids: string, scope?: ChildScope) { return processBirths(await processTable(pids, scope)); }
export function launchProject(cwd: string, provider: Account['provider'], args: string[]) {
  let directory = cwd;
  if (provider === 'codex') for (const token of codexArguments(args)) {
    if (token.kind === 'option' && ['-C', '--cd'].includes(token.name) && token.value) directory = resolve(cwd, token.value);
  }
  return basename(directory) || directory;
}
// Called only by our wrapper, before execve preserves the process ID. Never store argv or prompts.
export function recordExternalLaunch(dataDirectory: string, account: Account, args: string[], cwd = process.cwd(), pid = process.pid) {
  const root = directoryPin(dataDirectory), writer = new StateFileWriter(join(dataDirectory, 'devices.json'));
  const bytes = writer.read(TRACKING_CONFIG_MAX_BYTES); assertDirectory(root);
  if (!bytes) return;
  const settings = enabledSchema.parse(json(bytes));
  if (!settings.enabled) return;
  const record = recordSchema.parse({ id: randomUUID(), pid, birth: processBirth(pid),
    accountId: account.id, provider: account.provider, name: account.name,
    email: account.email, identity: account.identity, project: launchProject(cwd, account.provider, args), startedAt: Date.now(), state: 'running',
  });
  assertDirectory(root);
  const directory = join(dataDirectory, 'external-sessions'), owner = new ObservationDirectory(directory);
  const pinned = owner.access(true)!; assertDirectory(root);
  const target = join(pinned.path, `${record.id}.json`);
  const temp = join(pinned.path, `.${record.id}.${randomUUID()}.tmp`);
  const payload = Buffer.from(JSON.stringify(record));
  let fd: number | undefined, tempIdentity: Stats | undefined, renamed = false;
  try {
    owner.access();
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    tempIdentity = fstatSync(fd);
    for (let offset = 0; offset < payload.length;) {
      const written = writeSync(fd, payload, offset, payload.length - offset, offset);
      if (!written) throw changed();
      offset += written;
    }
    fchmodSync(fd, 0o600);
    closeSync(fd); fd = undefined;
    owner.access(); assertDirectory(root);
    if (entry(target)) throw changed();
    const currentTemp = entry(temp);
    if (!currentTemp?.isFile() || !same(tempIdentity, currentTemp)) throw changed();
    renameSync(temp, target); renamed = true;
    owner.access(); assertDirectory(root);
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
    if (!renamed && tempIdentity) {
      try {
        owner.access();
        const currentTemp = entry(temp);
        if (currentTemp && same(tempIdentity, currentTemp)) unlinkSync(temp);
      } catch {}
    }
  }
}
const unreadable = (file: string, cause: unknown) => new Error(`${file}: ${safeError(cause)}`, { cause });
export class ExternalSessions {
  work: DeviceWork[] = [];
  incomplete = false;
  // The first record or check that kept this observation from completing.
  problem?: unknown;
  observation: DeviceObservation = 'unavailable';
  private polling = false;
  private owner?: ObservationDirectory;
  private verified=new Map<string,RecordSnapshot>();
  private readonly scope?: ChildScope;
  constructor(readonly directory: string, options: { scope?: ChildScope } = {}) {
    this.scope = options.scope;
    try { this.owner = new ObservationDirectory(directory); } catch (error) { this.incomplete = true; this.problem = error; }
  }
  private processes(pids: string) { return processTable(pids, this.scope); }
  async poll() {
    if (this.polling) return;
    this.polling = true;
    const observed: RecordSnapshot[] = [];
    try {
      this.scope?.assertOpen();
      if (!this.owner) throw this.problem;
      this.problem = undefined;
      if (!this.owner.access()) { this.verified.clear(); this.work = []; this.incomplete = false; this.observation = 'complete'; return; }
      const files = (await readdir(this.directory)).filter(f => /^[a-f0-9-]{36}\.json$/.test(f)); this.owner.access();
      const previous = new Map(this.work.map(item => [item.id, item])), next = new Map<string, DeviceWork>();
      const records = observed; let incomplete = files.length > 1000;
      let deadline=performance.now()+4;
      const checkpoint=async()=>{await yieldToMain();this.scope?.assertOpen();this.owner!.access();deadline=performance.now()+4;};
      for (const file of files.slice(0, 1000)) {
        if(performance.now()>=deadline)await checkpoint();
        try {
          const path=join(this.directory,file),cached=this.verified.get(path);
          // A cached snapshot only supplies the PID. We still verify the file bytes after ps.
          records.push(cached&&this.owner.unchanged(cached)?cached:this.owner.read(path));
        }
        catch (error) { incomplete = true; this.problem ??= unreadable(file, error); const prior = previous.get(file.slice(0, -5)); if (prior) next.set(prior.id, { ...prior, state: 'unknown' }); }
      }
      if (incomplete) for (const file of files.slice(1000)) { const prior = previous.get(file.slice(0, -5)); if (prior) next.set(prior.id, { ...prior, state: 'unknown' }); }
      const live = new Map<number, string>(); let succeeded = true;
      // Bound argv length and make no inference from process names or command lines.
      for (let i = 0; i < records.length; i += 100) {
        const pids = records.slice(i, i + 100).map(r => r.record.pid).join(',');
        try {
          this.scope?.assertOpen(); this.owner.access();
          const births = processBirths(await this.processes(pids)); this.scope?.assertOpen(); this.owner.access();
          for (const [pid, birth] of births) live.set(pid, birth);
        } catch (error) { succeeded = false; incomplete = true; this.problem ??= error; }
      }
      this.scope?.assertOpen(); this.owner.access();
      const verified=new Map<string,RecordSnapshot>();
      let cachedBytes=0;
      deadline=performance.now()+4;
      for (const snapshot of records) {
        if(performance.now()>=deadline)await checkpoint();
        this.scope?.assertOpen();
        const { record } = snapshot;
        const alive=live.get(record.pid)===record.birth;
        try {
          if(!alive&&succeeded){
            // remove re-reads and compares both the original inode and the full bytes.
            this.owner.remove(snapshot);
            continue;
          }
          const current=this.owner.read(snapshot.file);
          if(!same(current.identity,snapshot.identity)||!current.bytes.equals(snapshot.bytes))throw changed();
          if(cachedBytes+current.bytes.length<=1024*1024){
            verified.set(current.file,current);
            cachedBytes+=current.bytes.length;
          }
          next.set(record.id,work(record,alive?'running':'unknown'));
        } catch (error) { incomplete=true; this.problem ??= unreadable(basename(snapshot.file),error); next.set(record.id,work(record,'unknown')); }
      }
      this.verified=verified;
      this.scope?.assertOpen(); this.owner.access(); this.work = [...next.values()]; this.incomplete = incomplete; this.observation = incomplete ? 'partial' : 'complete';
    } catch (error) {
      this.problem ??= error;
      this.verified.clear();
      const retained = new Map<string, DeviceWork>(this.work.map(item => [item.id, { ...item, state: 'unknown' as const }]));
      for (const snapshot of observed) retained.set(snapshot.record.id, work(snapshot.record, 'unknown'));
      this.work = [...retained.values()]; this.incomplete = true; this.observation = 'unavailable';
    }
    finally { this.polling = false; }
  }
}
