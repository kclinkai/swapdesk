import { shellQuote as quote } from '../shared/shell-quote';
import { mkdirSync, lstatSync, realpathSync, opendirSync, unlinkSync, accessSync, constants, openSync, fstatSync, fchmodSync, fsync, fsyncSync, closeSync, writeSync, renameSync, rmSync, writeFileSync, type Stats } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { promisify } from 'node:util';
import * as z from 'zod';
import type { Provider } from '../shared/types';
import { StateFileWriter, type PublicationHooks } from './state-file';
import { processBirth } from './external-sessions';
import { exclusiveStagingLock } from './staging-files';
import { errorMessage } from './system-error';

export type TerminalRoutingMode = 'managed' | 'native';
export type RouteRevisions = Partial<Record<Provider, string>>;
const providers = ['claude', 'codex'] as const;
const runId = z.string().uuid();
const runSchema = z.object({ version: z.literal(1), pid: z.number().int().positive(), provider: z.enum(providers), birth: z.string().min(1).optional(), startedAt: z.number().int().nonnegative() }).strict();
type Admission = z.infer<typeof runSchema>;
const executorDigest = z.string().regex(/^[a-f0-9]{64}$/);
const executorSchema = z.object({ version: z.literal(1), digest: executorDigest, previousDigest: executorDigest.optional() }).strict();
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const helperChanged = () => new Error('원래 CLI 실행 파일이 변경되었습니다. 원본을 보존하고 터미널 연동을 복구하세요.');
export type TerminalRun = { id?: string; pid?: number; provider?: Provider; startedAt?: number; status: 'active' | 'unknown' };
const sameRunFile = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mode === b.mode && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
export const terminalRoutingFile = (directory: string, provider: Provider) => join(directory, `terminal-routing-${provider}`);
export const launcherEntryFile = (entry: string) => entry.replace(/(\/app\.asar)\/.*$/, '$1');
export const nativeCliExecutor = (entry = join(process.cwd(), 'dist-electron/launcher.cjs')) => join(dirname(entry.replace(/\/app\.asar\//, '/app.asar.unpacked/')), 'native/cli-exec');
const synced = promisify(fsync);
// Quitting, choosing an account or the default CLI, and the first setup finish within one turn.
// Turning the integration on or off, refreshing and recovering it let the app respond while the
// disk answers. Both follow the same steps, and a failed save returns to the step that asked.
type Save = { now(): void; later(): Promise<void> };
const save = (writer: StateFileWriter, bytes: Buffer, expected: Buffer | null, hooks?: PublicationHooks): Save =>
  ({ now: () => writer.write(bytes, expected, hooks), later: () => writer.writeAsync(bytes, expected, hooks) });
function finish<T>(job: Generator<Save, T, void>): T {
  let step = job.next();
  while (!step.done) {
    let failure: { error: unknown } | undefined;
    try { step.value.now(); } catch (error) { failure = { error }; }
    step = failure ? job.throw(failure.error) : job.next();
  }
  return step.value;
}
async function finishLater<T>(job: Generator<Save, T, void>): Promise<T> {
  let step = job.next();
  while (!step.done) {
    let failure: { error: unknown } | undefined;
    try { await step.value.later(); } catch (error) { failure = { error }; }
    step = failure ? job.throw(failure.error) : job.next();
  }
  return step.value;
}
// Changes still waiting for the disk, by folder. The app holds more than one TerminalRouting.
const waiting = new Map<string, Promise<void>>();
class InvalidRouteError extends Error {}
export class RoutePublicationError extends Error {}
// Why a service runs the default CLI when the user did not choose it.
const nativeReasons = ['managed-on-restart', 'managed-on-first-account'];
// 'unassigned' runs the default CLI until the service gets its first default account, 'managed-on-restart' until the app starts again.
type RouteChange = TerminalRoutingMode | 'unassigned' | 'managed-on-restart';
function parseRoute(bytes: Buffer | null): { mode: TerminalRoutingMode | 'automatic'; binary: string; automatic: boolean; suspended: boolean; unassigned: boolean } {
  if (!bytes) return { mode: 'automatic', binary: '', automatic: false, suspended: false, unassigned: false };
  const content = bytes.toString('utf8');
  const lines = content.split('\n'), flags = lines.slice(2, -1);
  if (!isUtf8(bytes) || /[\u0000\r]/.test(content) || lines.length < 3 || lines.length > 5 || lines.at(-1) !== '' || !['native', 'managed', 'automatic'].includes(lines[0]) || (lines[1] && (!isAbsolute(lines[1]) || Buffer.byteLength(lines[1]) >= 1024))
    || new Set(flags).size !== flags.length || flags.some(flag => !['automatic', ...nativeReasons].includes(flag)) || flags.filter(flag => nativeReasons.includes(flag)).length > (lines[0] === 'native' ? 1 : 0)) throw new InvalidRouteError('터미널 실행 방식 기록이 올바르지 않습니다. 원본을 보존하고 터미널 연동을 확인하세요.');
  return { mode: lines[0] as TerminalRoutingMode | 'automatic', binary: lines[1], automatic: flags.includes('automatic'), suspended: flags.includes('managed-on-restart'), unassigned: flags.includes('managed-on-first-account') };
}
function readRoute(directory: string, provider: Provider) {
  return parseRoute(new StateFileWriter(terminalRoutingFile(directory, provider)).read(16384));
}
function processStatus(pid: number, birth?: string, recordedAt?: number): 'active' | 'unknown' | 'gone' {
  try {
    process.kill(pid, 0);
    if (!birth && recordedAt === undefined) return 'unknown';
    const actual = processBirth(pid);
    if (!birth) {
      const start = Date.parse(actual + ' GMT');
      return recordedAt !== undefined && Number.isFinite(start) && recordedAt < start ? 'gone' : 'unknown';
    }
    return actual ? actual === birth ? 'active' : 'gone' : 'unknown';
  } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'gone' : 'unknown'; }
}
export function terminalRoutingSelection(directory: string, provider: Provider) {
  try { return readRoute(directory, provider).mode; } catch { return 'unreadable' as const; }
}

/** While the app is closed, swapdesk-native continues conversations only with this file, so a missing one can never send them to another login. Earlier versions refuse a route with an unknown line, so it has its own file. */
export function noteOriginalAccount(directory: string, provider: Provider, original: boolean) {
  const file = join(directory, `terminal-original-account-${provider}`);
  if (original) writeFileSync(file, '', { mode: 0o600 });
  else rmSync(file, { force: true });
}

export function nativeLauncher(directory: string, executorDigest?: string, version: 1 | 2 = 2) {
  let launcher = String.raw`#!/bin/bash
# SwapDesk managed CLI launcher
set -f
if [[ "$1" == --disable ]]; then
  shift
  case "$1" in '') set -- claude codex ;; claude|codex) ;; *) printf '%s\n' 'Usage: swapdesk-native --disable [claude|codex]' >&2; exit 2 ;; esac
  if [[ "$#" -gt 2 ]]; then printf '%s\n' 'Usage: swapdesk-native --disable [claude|codex]' >&2; exit 2; fi
  for _swapdesk_native_provider in "$@"; do
    case "$_swapdesk_native_provider" in claude|codex) ;; *) exit 2 ;; esac
    _swapdesk_native_route=@DIRECTORY@/terminal-routing-"$_swapdesk_native_provider"
    _swapdesk_native_preferred=''
    if [[ -e "$_swapdesk_native_route" || -L "$_swapdesk_native_route" ]]; then
      if [[ ! -f "$_swapdesk_native_route" || -L "$_swapdesk_native_route" ]]; then printf '%s\n' 'SwapDesk: routing file changed; preserve it and inspect the terminal integration.' >&2; exit 1; fi
      { IFS= read -r _swapdesk_native_mode; IFS= read -r _swapdesk_native_preferred; } < "$_swapdesk_native_route"
    fi
    _swapdesk_native_temp="$(/usr/bin/mktemp "$_swapdesk_native_route.XXXXXXXX")" || exit 1
    if ! printf 'native\n%s\n' "$_swapdesk_native_preferred" > "$_swapdesk_native_temp" || ! /bin/chmod 600 "$_swapdesk_native_temp" || ! /bin/mv -f -- "$_swapdesk_native_temp" "$_swapdesk_native_route"; then
      /bin/rm -f -- "$_swapdesk_native_temp"; exit 1
    fi
  done
  printf '%s\n' 'SwapDesk terminal routing is now native. Re-enable it with terminal integration in SwapDesk.'
  exit 0
fi
_swapdesk_native_automatic=false
if [[ "$1" == --swapdesk-automatic ]]; then _swapdesk_native_automatic=true; shift; fi
_swapdesk_native_provider="$1"
case "$_swapdesk_native_provider" in claude|codex) shift ;; *) printf '%s\n' 'Usage: swapdesk-native claude|codex [arguments...]' >&2; exit 2 ;; esac
if [[ "\${SWAPDESK_NATIVE_PID:-}" == "$$" ]]; then
  printf '%s\n' 'SwapDesk: recursive CLI shim refused. Specify the original Claude or Codex executable.' >&2; exit 126
fi
for _swapdesk_native_argument in "$@"; do
  [[ "$_swapdesk_native_argument" == -- ]] && break
  case "$_swapdesk_native_argument" in --swapdesk-*) printf '%s\n' 'SwapDesk: account-specific options cannot use native routing. Re-enable SwapDesk or start a new native command.' >&2; exit 2 ;; esac
  if $_swapdesk_native_automatic; then
    case "$_swapdesk_native_provider:$_swapdesk_native_argument" in codex:resume|codex:fork|claude:-r|claude:-r?*|claude:--resume|claude:--resume=*|claude:-c|claude:--continue|claude:--session-id|claude:--session-id=*|claude:--fork-session)
      printf '%s\n' 'SwapDesk: resume requires an explicit account choice. Use swapdesk-native with this provider to resume in your native profile, or re-enable SwapDesk.' >&2; exit 2 ;;
    esac
  fi
done
_swapdesk_native_route=@DIRECTORY@/terminal-routing-"$_swapdesk_native_provider"
_swapdesk_native_preferred=''
if [[ -f "$_swapdesk_native_route" && ! -L "$_swapdesk_native_route" ]]; then { IFS= read -r _swapdesk_native_mode; IFS= read -r _swapdesk_native_preferred; } < "$_swapdesk_native_route"; fi
_swapdesk_native_bin=@BIN@
valid_candidate() {
  _swapdesk_native_candidate="$1"
  [[ "$_swapdesk_native_candidate" == /* && -f "$_swapdesk_native_candidate" && -x "$_swapdesk_native_candidate" ]] || return 1
  [[ "$_swapdesk_native_candidate" -ef "$0" ]] && return 1
  case "$_swapdesk_native_candidate" in */cmux-cli-shims/*|*/cmux-claude-wrapper|*/cmux-codex-wrapper) return 1 ;; esac
  _swapdesk_native_candidate_directory="$(cd -P -- "\${_swapdesk_native_candidate%/*}" 2>/dev/null && pwd -P)" || return 1
  [[ "$_swapdesk_native_candidate_directory" == "$_swapdesk_native_bin" ]] && return 1
  if /usr/bin/head -c 4096 "$_swapdesk_native_candidate" 2>/dev/null | /usr/bin/grep -Eq '^# (SwapDesk managed CLI launcher|cmux (claude|codex) wrapper)'; then return 1; fi
  return 0
}
launch_candidate() {
  valid_candidate "$1" || return 1
  shift
  export SWAPDESK_NATIVE_PID=$$
  exec "$_swapdesk_native_candidate" "$@"
  exit 126
}
if [[ -n "$_swapdesk_native_preferred" ]]; then launch_candidate "$_swapdesk_native_preferred" "$@"; fi
IFS=: read -r -a _swapdesk_native_directories <<< "\${PATH:-}"
for _swapdesk_native_directory in "\${_swapdesk_native_directories[@]}"; do launch_candidate "$_swapdesk_native_directory/$_swapdesk_native_provider" "$@"; done
printf 'SwapDesk: original %s CLI is unavailable or resolves to a recursive shim. Install the native CLI or specify its original executable in SwapDesk.\n' "$_swapdesk_native_provider" >&2
exit 127
`;
  if (version === 2) launcher = launcher
    .replace(/^([ \t]*)_swapdesk_native_preferred=''/gm, "$&\n$1_swapdesk_native_selection=''")
    .replaceAll('IFS= read -r _swapdesk_native_preferred; }', 'IFS= read -r _swapdesk_native_preferred; IFS= read -r _swapdesk_native_selection || :; }')
    .replace(String.raw`if ! printf 'native\n%s\n' "$_swapdesk_native_preferred" >`, String.raw`if ! { printf 'native\n%s\n' "$_swapdesk_native_preferred" && { [[ "$_swapdesk_native_selection" != automatic ]] || printf 'automatic\n'; }; } >`)
    .replace('if [[ -n "$_swapdesk_native_preferred" ]]; then', 'if [[ -n "$_swapdesk_native_preferred" && "$_swapdesk_native_selection" != automatic ]]; then')
    .replace("printf 'SwapDesk: original %s CLI", 'if [[ "$_swapdesk_native_selection" == automatic && -n "$_swapdesk_native_preferred" ]]; then launch_candidate "$_swapdesk_native_preferred" "$@"; fi\nprintf \'SwapDesk: original %s CLI');
  return launcher.replaceAll('\\${', '${').replace(/@(DIRECTORY|BIN)@/g, (_match, key: string) => quote(key === 'BIN' ? join(directory, 'bin') : directory)).replace('  exec "$_swapdesk_native_candidate" "$@"', executorDigest ? `  _swapdesk_native_executor=${quote(join(directory, 'bin/swapdesk-exec'))}
  if [[ ! -f "$_swapdesk_native_executor" || -L "$_swapdesk_native_executor" || ! -O "$_swapdesk_native_executor" || ! -x "$_swapdesk_native_executor" ]] || [[ "$(/usr/bin/stat -f '%Lp:%l' "$_swapdesk_native_executor" 2>/dev/null)" != '700:1' ]]; then
    printf '%s\\n' 'SwapDesk: the independent CLI executor is missing or its permissions changed. Repair terminal integration in SwapDesk.' >&2; exit 126
  fi
  _swapdesk_native_digest="$(/usr/bin/shasum -a 256 < "$_swapdesk_native_executor")" || exit 126
  if [[ "\${_swapdesk_native_digest%% *}" != ${quote(executorDigest)} ]]; then
    printf '%s\\n' 'SwapDesk: the independent CLI executor changed. Preserve it and repair terminal integration in SwapDesk.' >&2; exit 126
  fi
  exec "$_swapdesk_native_executor" "$_swapdesk_native_candidate" "$@"` : '  exec "$_swapdesk_native_candidate" "$@"');
}

export class TerminalRouting {
  readonly command: string;
  readonly receipt: string;
  private runsIdentity?: Stats;
  private moreRuns = false;
  constructor(readonly directory: string, readonly executorSource = nativeCliExecutor()) {
    this.command = join(directory, 'bin/swapdesk-native');
    this.receipt = join(directory, 'terminal-executor.json');
  }
  private later<T>(job: Generator<Save, T, void>): Promise<T> {
    const result = finishLater(job);
    const done = result.then(() => {}, () => {}).then(() => { if (waiting.get(this.directory) === done) waiting.delete(this.directory); });
    waiting.set(this.directory, done);
    return result;
  }
  // A saved route stays locked until the disk confirms it, also against this process. Wait here
  // before changing a route within one turn. Nothing is returned when no change is waiting.
  settled(): Promise<void> | undefined { return waiting.get(this.directory)?.then(() => this.settled()); }
  private *executable(file: string, writer: StateFileWriter, bytes: Buffer): Generator<Save, void, void> {
    writer.assertTarget(); const descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = fstatSync(descriptor), current = lstatSync(file);
      if (!before.isFile() || before.nlink !== 1 || before.uid !== process.getuid?.() || before.dev !== current.dev || before.ino !== current.ino || !writer.read()?.equals(bytes)) throw helperChanged();
      if ((before.mode & 0o7777) !== 0o700) { fchmodSync(descriptor, 0o700); yield { now: () => fsyncSync(descriptor), later: () => synced(descriptor) }; }
      const after = fstatSync(descriptor), target = lstatSync(file);
      if (after.nlink !== 1 || (after.mode & 0o7777) !== 0o700 || after.dev !== target.dev || after.ino !== target.ino || !writer.read()?.equals(bytes)) throw helperChanged();
    } finally { closeSync(descriptor); }
  }
  private runsDirectory(create = false) {
    const path = join(this.directory, 'terminal-runs'), current = lstatSync(path, { throwIfNoEntry: false });
    if (!current && this.runsIdentity) throw new Error('관리 CLI 실행 기록 폴더가 제거되었습니다. 남은 상태를 보존하고 터미널 연동을 확인하세요.');
    if (!current && !create) return;
    if (!current) { try { mkdirSync(path, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; } }
    const actual = lstatSync(path);
    if (!actual.isDirectory() || actual.isSymbolicLink() || realpathSync(path) !== join(realpathSync(this.directory), 'terminal-runs')) throw new Error('관리 CLI 실행 기록 폴더가 변경되었습니다. 원본을 보존하고 터미널 연동을 확인하세요.');
    if (this.runsIdentity && (actual.dev !== this.runsIdentity.dev || actual.ino !== this.runsIdentity.ino)) throw new Error('관리 CLI 실행 기록 폴더가 교체되었습니다. 원본을 보존하고 터미널 연동을 확인하세요.');
    this.runsIdentity ??= actual;
    return path;
  }
  private removeRun(file: string, writer: StateFileWriter, bytes: Buffer, identity: Stats) {
    this.runsDirectory();
    const current = writer.read(16384), stat = lstatSync(file);
    if (!current?.equals(bytes) || !sameRunFile(stat, identity)) throw new Error('관리 CLI 실행 기록이 변경되었습니다. 원본을 보존하고 터미널 연동을 확인하세요.');
    writer.assertTarget(); unlinkSync(file); writer.assertRoot(); this.runsDirectory();
  }
  private owner?: { pid: number; birth: string };
  private ownerIdentity() {
    if (this.owner?.pid === process.pid) return { ...this.owner };
    const birth = processBirth(process.pid);
    if (!birth) throw new Error('터미널 소유 프로세스의 시작 시각을 확인할 수 없습니다.');
    this.owner = { pid: process.pid, birth };
    return { ...this.owner };
  }
  claimOwner() { finish(this.ownerClaim()); }
  claimOwnerAsync() { return this.later(this.ownerClaim()); }
  private *ownerClaim(): Generator<Save, void, void> {
    const { pid, birth } = this.ownerIdentity(), writer = new StateFileWriter(join(this.directory, 'terminal-owner'));
    const bytes = Buffer.from(`${pid}\n${birth}\n`), previous = writer.read(1024);
    if (!previous?.equals(bytes)) yield save(writer, bytes, previous);
  }
  ownerStatus(): 'active' | 'unknown' | 'gone' {
    try {
      const bytes = new StateFileWriter(join(this.directory, 'terminal-owner')).read(1024);
      if (!bytes) return 'gone';
      const match = bytes.toString().match(/^(\d+)\n([^\n]+)\n$/);
      return match ? processStatus(Number(match[1]), match[2]) : 'unknown';
    } catch { return 'unknown'; }
  }
  // For 'automatic', swapdesk-native repeats these checks and reports a selection it cannot confirm.
  invocationMode(provider: Provider) {
    try {
      const route = readRoute(this.directory, provider);
      return route.suspended || (route.mode === 'managed' && this.ownerStatus() !== 'active') ? 'automatic' : route.mode;
    } catch { return 'automatic'; }
  }
  private fenceActive(bytes: Buffer | null) {
    if (!bytes?.length) return false;
    const record = z.object({ pid: z.number().int().positive(), birth: z.string().min(1), id: z.string().uuid() }).strict().parse(JSON.parse(bytes.toString()));
    return processStatus(record.pid, record.birth) !== 'gone';
  }
  // A full disk can leave this app's own fence in place. The next poll or separation releases it.
  private fence?: Buffer;
  holdManagedLaunches() {
    this.releaseManagedLaunches();
    const writer = new StateFileWriter(join(this.directory, 'terminal-separation')), previous = writer.read(1024);
    if (this.fenceActive(previous)) throw new Error('CLI 연결 분리가 진행 중입니다.');
    this.fence = Buffer.from(JSON.stringify({ ...this.ownerIdentity(), id: randomUUID() }));
    writer.write(this.fence, previous);
    return () => this.releaseManagedLaunches();
  }
  releaseManagedLaunches() {
    if (!this.fence) return;
    const writer = new StateFileWriter(join(this.directory, 'terminal-separation')), saved = writer.read(1024);
    if (saved?.equals(this.fence)) writer.write('', saved);
    this.fence = undefined;
  }
  assertAdmission(provider: Provider, explicitAccount = false) {
    if (this.fenceActive(new StateFileWriter(join(this.directory, 'terminal-separation')).read(1024))) throw new Error('CLI 연결 분리가 진행 중입니다. 완료된 뒤 다시 시도하세요.');
    if (!explicitAccount && readRoute(this.directory, provider).mode !== 'managed') throw new Error('원래 CLI 실행 모드가 켜져 있습니다. 원래 CLI 명령을 새로 실행하거나 SwapDesk 터미널 연동을 다시 켜세요.');
  }
  private writeEphemeralRun(file: string, writer: StateFileWriter, bytes: Buffer): Stats {
    writer.assertRoot();
    if (lstatSync(file, { throwIfNoEntry: false })) throw new Error('관리 CLI 실행 기록이 이미 존재합니다.');
    const temp = `${file}.${randomUUID()}.tmp`;
    let fd: number | undefined, renamed = false;
    try {
      fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW | exclusiveStagingLock | constants.O_NONBLOCK, 0o600);
      for (let offset = 0; offset < bytes.length;) {
        const written = writeSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!written) throw new Error('관리 CLI 실행 기록을 저장하지 못했습니다.');
        offset += written;
      }
      fchmodSync(fd, 0o600);
      const writtenStat = fstatSync(fd);
      writer.assertRoot();
      if (lstatSync(file, { throwIfNoEntry: false })) throw new Error('관리 CLI 실행 기록이 이미 존재합니다.');
      renameSync(temp, file);
      renamed = true;
      const identity = lstatSync(file);
      writer.assertRoot();
      if (!identity.isFile() || identity.dev !== writtenStat.dev || identity.ino !== writtenStat.ino || identity.size !== bytes.length) {
        throw new Error('관리 CLI 실행 기록을 저장하는 중 변경되었습니다.');
      }
      return identity;
    } finally {
      if (fd !== undefined) closeSync(fd);
      if (!renamed) { try { unlinkSync(temp); } catch {} }
    }
  }
  admit(provider: Provider, explicitAccount = false) {
    return this.admitOwner(provider, this.ownerIdentity(), explicitAccount);
  }
  admitProcess(provider: Provider, pid: number, explicitAccount = false) {
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('올바르지 않은 터미널 프로세스 ID입니다.');
    const birth = processBirth(pid);
    if (!birth) throw new Error('터미널 프로세스의 시작 시각을 확인할 수 없습니다.');
    return this.admitOwner(provider, { pid, birth }, explicitAccount);
  }
  private admitOwner(provider: Provider, owner: { pid: number; birth: string }, explicitAccount = false) {
    const directory = this.runsDirectory(true)!, file = join(directory, `${randomUUID()}.json`), writer = new StateFileWriter(file);
    const bytes = Buffer.from(JSON.stringify(runSchema.parse({ version: 1, ...owner, provider, startedAt: Date.now() })));
    const identity = this.writeEphemeralRun(file, writer, bytes); let released = false;
    const release = () => { if (!released) { this.removeRun(file, writer, bytes, identity); released = true; } };
    try { this.assertAdmission(provider, explicitAccount); } catch (error) { release(); throw error; }
    return { release, owner };
  }
  // Admission records are immutable. A publish or release changes the directory
  // stamp; the cleanup reader must neither reap runs nor invoke ps per record.
  admissionStamp() {
    const stat = lstatSync(join(this.directory, 'terminal-runs'), { bigint: true, throwIfNoEntry: false });
    if (!stat && !this.runsIdentity) return '';
    if (!stat?.isDirectory()) throw new Error('관리 CLI 실행 기록이 변경되었습니다.');
    return [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs].join(':');
  }
  readAdmissions() {
    const runs: Admission[] = [], directory = this.runsDirectory();
    if (!directory) return runs;
    const entries = opendirSync(directory);
    try {
      for (let count = 0; ; count++) {
        const item = entries.readSync();
        if (!item) return runs;
        if (count >= 1000 || this.inspectRun(directory, item.name, runs)) return null;
      }
    } finally { entries.closeSync(); }
  }
  private inspectRun(directory: string, name: string, mode: 'active' | 'idle' | Admission[] = 'active'): TerminalRun | undefined {
    const file = join(directory, name);
    let id: string | undefined, fd: number | undefined;
    try {
      const info = lstatSync(file);
      if (!info.isFile()) return { status: 'unknown' };
      if (name === '.DS_Store') return;
      const match = /^([a-f0-9-]{36})\.json(?:\.([a-f0-9-]{36})\.tmp)?$/.exec(name);
      if (!match || !runId.safeParse(match[1]).success) return { status: 'unknown' };
      if (info.nlink !== 1 || info.uid !== process.getuid?.()) return { status: 'unknown' };
      if (match[2]) {
        if (!runId.safeParse(match[2]).success || (info.mode & 0o777) !== 0o600) return { status: 'unknown' };
        // A writer holds O_EXLOCK across creation, rename and readback. A
        // locked temporary file cannot be a published admission.
        fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | exclusiveStagingLock);
        if (!sameRunFile(fstatSync(fd), info)) return { status: 'unknown' };
      } else id = match[1];
      const writer = new StateFileWriter(file), bytes = writer.read(16384);
      if (!bytes || !sameRunFile(info, lstatSync(file))) return { id, status: 'unknown' };
      const parsed = runSchema.safeParse(JSON.parse(bytes.toString('utf8')));
      if (!parsed.success) return { id, status: 'unknown' };
      const record = parsed.data;
      if (Array.isArray(mode)) {
        if (!id) return { status: 'unknown' };
        mode.push(record);
        return;
      }
      if (mode === 'idle') {
        try { process.kill(record.pid, 0); return; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return; }
      }
      // Codex cleanup relies on this record. A clock rollback can put a live
      // launcher's admission before its own start time in legacy records.
      const status = mode === 'idle' ? 'gone' : processStatus(record.pid, record.birth,
        record.provider === 'claude' ? record.startedAt : undefined);
      if (status === 'gone') this.removeRun(file, writer, bytes, info);
      else return { ...(id ? { id } : {}), ...record, status };
    } catch { return { ...(id ? { id } : {}), status: 'unknown' }; }
    finally { if (fd !== undefined) closeSync(fd); }
  }
  private lastCleanup = -Infinity;
  private cleanup?: Promise<void>;
  pruneRuns(force = false) {
    if (this.cleanup) return this.cleanup;
    const now = performance.now();
    if (!force && now - this.lastCleanup < 60_000) return;
    this.lastCleanup = now;
    this.cleanup = this.cleanExitedRuns().finally(() => { this.cleanup = undefined; });
    return this.cleanup;
  }
  private async cleanExitedRuns() {
    try {
      const directory = this.runsDirectory(); if (!directory) return;
      const entries = opendirSync(directory);
      try {
        for (let index = 0; ; index++) {
          if (index && index % 32 === 0) {
            await new Promise<void>(done => setImmediate(done));
            this.runsDirectory();
          }
          const item = entries.readSync(); if (!item) break;
          this.inspectRun(directory, item.name, 'idle');
        }
      } finally { entries.closeSync(); }
    } catch { /* Separation always performs a fresh, blocking inspection. */ }
  }
  activeRuns(): TerminalRun[] {
    this.moreRuns = false;
    try {
      const directory = this.runsDirectory(); if (!directory) return [];
      const result: TerminalRun[] = [], files: string[] = [], entries = opendirSync(directory);
      try { for (let count = 0; count <= 1000; count++) { const file = entries.readSync(); if (!file) break; files.push(file.name); } }
      finally { entries.closeSync(); }
      for (const name of files.slice(0, 1000)) {
        const run = this.inspectRun(directory, name);
        if (run) result.push(run);
      }
      this.runsDirectory();
      if (files.length > 1000 && !result.length) { this.moreRuns = true; return [{ status: 'unknown' }]; }
      return result;
    } catch { return [{ status: 'unknown' }]; }
  }
  async inspectRuns(): Promise<TerminalRun[]> {
    if (this.cleanup) await this.cleanup;
    while (true) {
      const runs = this.activeRuns();
      if (!this.moreRuns) return runs;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  }
  revision(provider: Provider) {
    const entry = lstatSync(terminalRoutingFile(this.directory, provider), { bigint: true, throwIfNoEntry: false });
    return entry ? `${entry.dev}:${entry.ino}:${entry.ctimeNs}` : '';
  }
  setMode(mode: RouteChange, selected?: readonly Provider[], revisions?: RouteRevisions) { finish(this.modeChange(mode, selected, revisions)); }
  setModeAsync(mode: RouteChange, selected?: readonly Provider[], revisions?: RouteRevisions) { return this.later(this.modeChange(mode, selected, revisions)); }
  private *modeChange(mode: RouteChange, selected?: readonly Provider[], revisions?: RouteRevisions) {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    yield* this.publishRoutes({}, mode, selected, undefined, revisions);
  }
  suspend() { finish(this.publishRoutes({}, 'suspend')); }
  suspendedProviders() { return providers.filter(provider => { try { return readRoute(this.directory, provider).suspended; } catch { return false; } }); }
  unassigned(provider: Provider) { return readRoute(this.directory, provider).unassigned; }
  restore(selected: readonly Provider[]) { return this.later(this.publishRoutes({}, 'restore', selected)); }
  private *publishRoutes(paths: Partial<Record<Provider, string>>, mode?: RouteChange | 'suspend' | 'restore', selected: readonly Provider[] = providers, automatic?: readonly Provider[], revisions?: RouteRevisions): Generator<Save, void, void> {
    const failures: string[] = [];
    for (const provider of selected) {
      try {
        const expected = revisions?.[provider];
        const observed = expected === undefined ? undefined : this.revision(provider);
        const guard = observed === undefined ? undefined : () => {
          if ((mode && observed !== expected) || this.revision(provider) !== observed) throw new Error('터미널 실행 방식이 변경되었습니다. 계정을 다시 선택하세요.');
        };
        const file = terminalRoutingFile(this.directory, provider), routeWriter = new StateFileWriter(file), previous = routeWriter.read(16384);
        if (!previous && (mode === 'suspend' || mode === 'restore')) continue;
        const route = parseRoute(previous);
        const binary = paths[provider] ?? route.binary, discover = automatic ? automatic.includes(provider) : route.automatic;
        if (binary && (!isAbsolute(binary) || Buffer.byteLength(binary) >= 1024 || /[\r\n\0]/.test(binary))) throw new Error('원본 CLI 실행 파일 경로는 절대 경로여야 하며 macOS 경로 길이 제한 이내이고 줄바꿈이 없어야 합니다.');
        let selection = route.mode, { suspended, unassigned } = route;
        if (mode === 'suspend' && selection === 'managed') { selection = 'native'; suspended = true; }
        else if (mode === 'restore' && suspended) { selection = 'managed'; suspended = false; }
        else if (mode && mode !== 'suspend' && mode !== 'restore') {
          selection = mode === 'managed' ? 'managed' : 'native'; suspended = mode === 'managed-on-restart'; unassigned = mode === 'unassigned';
        }
        const content = Buffer.from(`${selection}\n${binary}\n${discover ? 'automatic\n' : ''}${suspended ? 'managed-on-restart\n' : ''}${unassigned ? 'managed-on-first-account\n' : ''}`);
        if (!previous?.equals(content)) {
          yield save(routeWriter, content, previous, guard && {
            beforeReplace: guard,
            // Capture our own change before releasing the replacement lock.
            // A standalone --disable after that point owns a newer revision.
            verified: () => { if (revisions && observed === expected) revisions[provider] = this.revision(provider); },
          });
        } else guard?.();
      } catch (error) {
        if (mode === 'suspend' && error instanceof InvalidRouteError) {
          try {
            if (!lstatSync(join(this.directory, 'bin', provider), { throwIfNoEntry: false })) continue;
          } catch { /* An inaccessible launcher still requires a confirmed shutdown outcome. */ }
        }
        failures.push(`${provider}: ${errorMessage(error)}`);
      }
    }
    if (failures.length) throw new RoutePublicationError(failures.join('\n'));
  }
  helperStamp(): string | undefined {
    try {
      const bin = lstatSync(dirname(this.command), { bigint: true });
      if (!bin.isDirectory()) return;
      const files = [this.command, this.receipt].map(path => lstatSync(path, { bigint: true }));
      if (files.some(file => !file.isFile() || file.nlink !== 1n)) return;
      return [bin.dev, bin.ino, ...files.flatMap(file => [file.dev, file.ino, file.size, file.ctimeNs, file.mtimeNs, file.mode])].join(':');
    } catch { return; }
  }
  private inspectHelper() {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    this.runsDirectory(true);
    const bin = join(this.directory, 'bin'), existing = lstatSync(bin, { throwIfNoEntry: false });
    if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) throw new Error('터미널 실행 파일 폴더가 변경되었습니다. 연동 설정을 확인하세요.');
    mkdirSync(bin, { recursive: true, mode: 0o700 });
    if (realpathSync(bin) !== join(realpathSync(this.directory), 'bin')) throw new Error('터미널 실행 파일 폴더가 변경되었습니다. 연동 설정을 확인하세요.');
    const sourceWriter = new StateFileWriter(this.executorSource), source = sourceWriter.read();
    accessSync(this.executorSource, constants.X_OK);
    if (!source || !['cffaedfe', 'feedfacf', 'cefaedfe', 'feedface', 'cafebabe', 'bebafeca'].includes(source.subarray(0, 4).toString('hex'))) throw new Error('CLI 실행기를 확인할 수 없습니다. SwapDesk 앱을 다시 설치해 주세요.');
    const sourceDigest = digest(source), receiptWriter = new StateFileWriter(this.receipt), previousReceipt = receiptWriter.read();
    const receipt = previousReceipt ? executorSchema.parse(JSON.parse(previousReceipt.toString('utf8'))) : undefined;
    const writer = new StateFileWriter(this.command, {}, 0o700), expected = writer.read();
    if (expected && !expected.equals(source)) {
      const knownBinary = !!receipt && [receipt.digest, receipt.previousDigest].includes(digest(expected));
      const knownScript = [undefined, sourceDigest, receipt?.digest, receipt?.previousDigest].some(previous => ([1, 2] as const).some(version => expected.equals(Buffer.from(nativeLauncher(this.directory, previous, version)))));
      if ((!knownBinary && !knownScript) || lstatSync(this.command).nlink !== 1) throw new Error('원래 CLI 실행 파일이 변경되었습니다. 원본을 보존하고 터미널 연동을 확인하세요.');
    }
    const previousDigest = receipt?.digest !== sourceDigest ? receipt?.digest : receipt?.previousDigest;
    const nextReceipt = Buffer.from(JSON.stringify({ version: 1, digest: sourceDigest, ...(previousDigest ? { previousDigest } : {}) }));
    return { sourceWriter, source, receiptWriter, previousReceipt, nextReceipt, writer, expected };
  }
  private *activateHelper({ source, writer, receiptWriter, nextReceipt }: ReturnType<TerminalRouting['inspectHelper']>): Generator<Save, string, void> {
    yield* this.executable(this.command, writer, source);
    const stamp = this.helperStamp();
    if (!stamp || !writer.read()?.equals(source) || !receiptWriter.read()?.equals(nextReceipt)) throw helperChanged();
    return stamp;
  }
  async prepareFirstHelper(current: () => void, signal: AbortSignal) {
    const plan = this.inspectHelper();
    if (plan.expected || plan.previousReceipt) throw helperChanged();
    const original = lstatSync(this.executorSource);
    let receipt: Stats | undefined, stamp: string | undefined;
    const recheck = () => {
      current();
      this.runsDirectory();
      accessSync(this.executorSource, constants.X_OK);
      if (plan.writer.read() || !sameRunFile(original, lstatSync(this.executorSource)) || !plan.sourceWriter.read()?.equals(plan.source))
        throw helperChanged();
    };
    // Only the private names may wait. A published receipt can be reused
    // on a later retry if shutdown cancels the command before its rename.
    await plan.receiptWriter.writeAfterFileSync(plan.nextReceipt, null, recheck, failure => {
      if (failure) throw failure.error;
      receipt = lstatSync(this.receipt);
    }, signal);
    signal.throwIfAborted();
    await plan.writer.writeAfterFileSync(plan.source, null, () => {
      recheck();
      if (!receipt || !sameRunFile(receipt, lstatSync(this.receipt)) || !plan.receiptWriter.read()?.equals(plan.nextReceipt))
        throw helperChanged();
    }, failure => {
      if (failure) throw failure.error;
      stamp = finish(this.activateHelper(plan));
    }, signal);
    if (!stamp || this.helperStamp() !== stamp) throw helperChanged();
    return stamp;
  }
  prepare(...change: Parameters<TerminalRouting['preparation']>) { return finish(this.preparation(...change)); }
  prepareAsync(...change: Parameters<TerminalRouting['preparation']>) { return this.later(this.preparation(...change)); }
  private *preparation(paths: Partial<Record<Provider, string>> = {}, mode?: TerminalRoutingMode, automatic?: readonly Provider[], selected: readonly Provider[] = providers, revisions?: RouteRevisions): Generator<Save, string, void> {
    const plan = this.inspectHelper();
    if (!plan.previousReceipt?.equals(plan.nextReceipt)) yield save(plan.receiptWriter, plan.nextReceipt, plan.previousReceipt);
    if (!plan.expected?.equals(plan.source)) yield save(plan.writer, plan.source, plan.expected);
    const stamp = yield* this.activateHelper(plan);
    yield* this.publishRoutes(paths, mode, selected, automatic, revisions);
    if (this.helperStamp() !== stamp) throw helperChanged();
    return stamp;
  }
}
