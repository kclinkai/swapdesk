import { conversationId } from '../shared/conversation-id';
import { shellQuote } from '../shared/shell-quote';
import { constants, accessSync, existsSync, mkdirSync, statSync, realpathSync, lstatSync } from 'node:fs';
import { dirname, join, basename } from 'node:path';
import { homedir } from 'node:os';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import * as z from 'zod';
import { entry, managedContent, editIntegrationFiles, assertTerminalRecoveryReady, recoverIntegrationTransactions, inspectIntegrationRecovery, restoredIntegrationHistory, integrationRecoveryRecord, verifyIntegrationRecoverySources, markIntegrationRecoveryResolved, bindLegacyIntegrationVolumes, integrationConfigIdentity, integrationFileBytes, integrationProfileBytes, terminalFilesBinary, TerminalFileNative, type FileEdit, type IntegrationFileReceipt, type TerminalFileCheckpoint, type TerminalFileStamp } from './integration-files';
import type { Account, Provider, TerminalIntegrationStatus, TerminalShell } from '../shared/types';
import { replaceDamaged, StateFileWriter, StatePublicationError } from './state-file';
import { parseRecord, RecordError } from './state-records';
import { directoryIdentity } from './file-publication';
import { filesystemIdentityMatches, stableDirectoryIdentity, volumeIdentitySchema } from './volume-identity';
import type { Stats } from 'node:fs';
import { terminalRecoveryMessage } from './integration-files';
import { ReadonlyStatus } from './readonly-status';
import { TerminalRouting, RoutePublicationError, type RouteRevisions, terminalRoutingFile, terminalRoutingSelection, launcherEntryFile, nativeCliExecutor } from './terminal-routing';
import { errorMessage } from './system-error';

const start = '# >>> SwapDesk terminal integration >>>';
const end = '# <<< SwapDesk terminal integration <<<';
const unreadableConfig = '터미널 연동 설정을 읽을 수 없습니다. 원본 파일을 보존하고 확인하세요.';
const marker = '# SwapDesk managed CLI launcher';
const shells: TerminalShell[] = ['zsh', 'bash', 'fish'];
const launcherFilesystem = (process.getBuiltinModule?.('original-fs') as typeof import('node:fs') | undefined) ?? { accessSync, statSync, lstatSync };
export { shellQuote } from '../shared/shell-quote';
const profileSchema = z.object({
  shell: z.enum(shells), path: z.string().min(1), block: z.string().min(1), eol: z.enum(['\n', '\r\n']).optional(), trailingEol: z.boolean().optional(),
  separator: z.object({ prefixLength: z.number().int().nonnegative(), prefixDigest: z.string().regex(/^[a-f0-9]{64}$/) }).strict().optional(),
  createdIdentity: z.object({ dev: z.string().regex(/^\d+$/), ino: z.string().regex(/^\d+$/), volume: volumeIdentitySchema.optional() }).strict().optional(),
}).strict();
const configSchema = z.object({ version: z.literal(1), home: z.string(), stateFile: z.string(), runtime: z.string(), entry: z.string(),
  providers: z.partialRecord(z.enum(['claude', 'codex']), z.string()), profiles: z.array(profileSchema),
  launchers: z.partialRecord(z.enum(['claude', 'codex']), z.string()), warning: z.string().optional(), transactionId: z.string().uuid().optional(),
  launcherIdentities: z.partialRecord(z.enum(['claude', 'codex']), z.object({ dev: z.string().regex(/^\d+$/), ino: z.string().regex(/^\d+$/), volume: volumeIdentitySchema.optional() }).strict()).optional(),
}).strict();
type Profile = z.infer<typeof profileSchema>;
type Config = z.infer<typeof configSchema>;
export function parseTerminalConfig(file: string, bytes: Uint8Array): Config {
  const damaged = `터미널 연동 기록이 손상되었습니다. SwapDesk 창 위쪽 안내에서 원본을 보관하고 다시 만드세요: ${file}`, config = parseRecord(file, bytes, configSchema, damaged);
  if (config.stateFile !== join(dirname(file), 'state.json')) throw new RecordError('damaged', damaged);
  return config;
}
type InstallCheck = () => Promise<{ providers: Partial<Record<Provider, string>>; automatic: readonly Provider[]; enabled: readonly Provider[] }>;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const sameStamp = (a: TerminalFileStamp | null, b: TerminalFileStamp | null) => a === null ? b === null : !!b && filesystemIdentityMatches(a, b) && a.digest === b.digest && a.metadata === b.metadata && a.mode === b.mode && a.ctimeNs === b.ctimeNs && a.nlink === b.nlink;
const blockChanged = () => new Error('직접 변경한 터미널 연동 설정이 있어 자동 수정하지 않았습니다.');
const editedBlock = (path: string, line: number) => new Error(`${path} ${line}번째 줄에 있는 SwapDesk 연동 설정이 앱이 만든 내용과 달라 그대로 두었습니다. 파일을 열어 ‘${start}’ 줄부터 ‘${end}’ 줄까지 모두 지운 뒤 다시 시도하세요.`);
/** The first line with a marker, and the block when there is exactly one with both markers. */
function findBlock(bytes: Buffer) {
  const starts: number[] = [], ends: number[] = [];
  let line = 0, first = 0;
  for (let offset = 0; offset < bytes.length;) {
    const newline = bytes.indexOf(10, offset), limit = newline < 0 ? bytes.length : newline;
    const begin = offset === 0 && bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? 3 : offset;
    const contentEnd = limit > begin && bytes[limit - 1] === 13 ? limit - 1 : limit, text = bytes.subarray(begin, contentEnd);
    line++;
    if (text.equals(Buffer.from(start))) { starts.push(begin); first ||= line; }
    if (text.equals(Buffer.from(end))) { ends.push(contentEnd); first ||= line; }
    offset = newline < 0 ? bytes.length : newline + 1;
  }
  if (!first) return;
  const single = starts.length === 1 && ends.length === 1 && starts[0] < ends[0];
  return { line: first, start: starts[0], end: ends[0], block: single ? bytes.subarray(starts[0], ends[0]) : undefined };
}
function ownedRange(bytes: Buffer, profile: Pick<Profile, 'path' | 'block'>) {
  const found = findBlock(bytes);
  if (found && !found.block?.equals(Buffer.from(profile.block))) throw editedBlock(profile.path, found.line);
  return found;
}
// Lines and files after the block can change PATH, so the shell checks the order once more right before its first
// prompt, or before the command of a shell without a prompt. It runs the helper again only when the order changed.
// These lines are also pasted into open terminals, where zsh refuses comments.
function activationLines(shell: TerminalShell, bin: string) {
  const command = shellQuote(join(bin, 'swapdesk-native')), first = shellQuote(bin), path = `${command} --activation-path ${first}`;
  if (shell === 'fish') return `function _swapdesk_path
  if test -x ${command}
    set -l found (${path}); and set -gx PATH (string split -- : "$found")
  end
end
_swapdesk_path
if test "$PATH[1]" = ${first}
  function _swapdesk_ready --on-event fish_prompt
    functions -e _swapdesk_ready
    test "$PATH[1]" = ${first}; or _swapdesk_path
    functions -e _swapdesk_path
  end
else
  functions -e _swapdesk_path
end`;
  const activate = `_swapdesk_path() {
  local found
  if [ -x ${command} ] && found="$(${path})"; then export PATH="$found"; fi
  hash -r
}`;
  if (shell === 'zsh') return `${activate}
_swapdesk_ready() {
  emulate -L zsh
  precmd_functions=(\${precmd_functions:#_swapdesk_ready})
  [[ "$PATH:" = ${first}:* ]] || _swapdesk_path
  unfunction _swapdesk_path _swapdesk_ready
}
_swapdesk_path
if [[ "$PATH:" != ${first}:* ]]; then
  unfunction _swapdesk_path _swapdesk_ready
elif [[ -z "\${ZSH_EXECUTION_STRING-}" ]]; then
  typeset -ga precmd_functions
  precmd_functions=(_swapdesk_ready "\${precmd_functions[@]}")
elif [[ "$(trap)" != *DEBUG* ]]; then
  trap '[[ "$ZSH_EVAL_CONTEXT" = *file* ]] || { trap - DEBUG; _swapdesk_ready; }' DEBUG
fi`;
  // A tool may have saved PROMPT_COMMAND and call its first value at every prompt, so an empty function stays defined.
  return `${activate}
_swapdesk_ready() {
  local code=$? name
  for name in '_swapdesk_ready;' ';_swapdesk_ready' _swapdesk_ready; do PROMPT_COMMAND="\${PROMPT_COMMAND/$name/}"; done
  case "$PATH:" in ${first}:*) ;; *) _swapdesk_path ;; esac
  unset -f _swapdesk_path
  _swapdesk_ready() { return $?; }
  return $code
}
_swapdesk_path
case "$PATH:" in
  ${first}:*)
    if [ -n "\${BASH_EXECUTION_STRING-}" ]; then
      [ -n "$(trap -p DEBUG)" ] || trap '[ -n "\${BASH_SOURCE-}" ] || { trap - DEBUG; _swapdesk_ready; }' DEBUG
    else
      case "\${PROMPT_COMMAND-}" in *_swapdesk_ready*) ;; *) PROMPT_COMMAND="_swapdesk_ready\${PROMPT_COMMAND:+;$PROMPT_COMMAND}" ;; esac
    fi ;;
  *) unset -f _swapdesk_path _swapdesk_ready ;;
esac`;
}
// What earlier versions wrote, so that an unchanged block can be replaced.
function earlierActivationLines(shell: TerminalShell, bin: string) {
  const command = shellQuote(join(bin, 'swapdesk-native')), first = shellQuote(bin), path = `${command} --activation-path ${first}`, needed = `${command} --path-needed`, clean = `${command} --clean-path ${first}`;
  return shell === 'fish' ? [
    `if test -x ${command}\n  set -l _swapdesk_path (${path}); and set -gx PATH (string split -- : "$_swapdesk_path")\nend`,
    `if ${needed} 2>/dev/null\n  fish_add_path --path --prepend --move ${first}\nelse if test -x ${command}\n  set -l _swapdesk_clean (${clean}); and set -gx PATH (string split -- : "$_swapdesk_clean")\nend`,
    `fish_add_path --path --prepend --move ${first}`,
  ] : [
    `if [ -x ${command} ] && _swapdesk_path="$(${path})"; then\n  export PATH="$_swapdesk_path"\n  unset _swapdesk_path\nfi\nhash -r`,
    `if ${needed} 2>/dev/null; then\n  export PATH=${first}:"$PATH"\nelif [ -x ${command} ] && _swapdesk_clean="$(${clean})"; then\n  export PATH="$_swapdesk_clean"\n  unset _swapdesk_clean\nfi\nhash -r`,
    `export PATH=${first}:"$PATH"\nhash -r`,
  ];
}
function activationBlock(activation: string) {
  return [start, activation, end].join('\n');
}
/** The folder of the CLIs in a block that this or an earlier version wrote for any home. One changed character makes it the user's. */
function writtenFor(shell: TerminalShell, block: Buffer | undefined) {
  const command = block && /'(?:[^']|'"'"')*'/.exec(block.toString())?.[0];
  if (!command) return;
  const bin = command.slice(1, -1).replaceAll(`'"'"'`, "'").replace(/\/swapdesk-native$/, '');
  if (!bin.endsWith('/.swapdesk/bin')) return;
  const written = [activationLines(shell, bin), ...earlierActivationLines(shell, bin)].map(activationBlock);
  return written.some(text => block.equals(Buffer.from(text)) || block.equals(Buffer.from(text.replaceAll('\n', '\r\n')))) ? bin : undefined;
}
function launcherText(provider: Provider, command: string, target: string) {
  return `#!/bin/sh\n${marker}
if [ "\${SWAPDESK_NATIVE_PID:-}" = "$$" ]; then printf '%s\\n' 'SwapDesk: recursive native CLI shim refused.' >&2; exit 126; fi
if [ ! -x ${command} ]; then printf '%s\\n' 'SwapDesk: native helper unavailable. Use the original CLI path in terminal settings.' >&2; exit 126; fi
exec ${command} --dispatch ${provider} ${target} "$@"
`;
}
/** The contents when this app wrote the executable, wherever the app was at that time. */
function writtenLauncher(provider: Provider, bytes: Buffer) {
  const quoted = `'(?:[^']|'"'"')*'`, text = bytes.toString();
  const [, command, target] = new RegExp(`^exec (${quoted}) --dispatch ${provider} (${quoted} ${quoted} ${quoted}) "\\$@"$`, 'm').exec(text) ?? [];
  return command && bytes.equals(Buffer.from(launcherText(provider, command, target))) ? text : undefined;
}
function removeBlock(bytes: Buffer, profile: Profile) {
  const range = ownedRange(bytes, profile);
  if (!range) return bytes;
  const eol = Buffer.from(profile.eol ?? '\n');
  const finish = range.end + (profile.trailingEol && bytes.subarray(range.end, range.end + eol.length).equals(eol) ? eol.length : 0);
  let begin = range.start;
  if (profile.separator && !bytes.subarray(finish).length && begin === profile.separator.prefixLength + eol.length
    && bytes.subarray(begin - eol.length, begin).equals(eol) && hash(bytes.subarray(0, profile.separator.prefixLength)) === profile.separator.prefixDigest) begin -= eol.length;
  return Buffer.concat([bytes.subarray(0, begin), bytes.subarray(finish)]);
}
class UnreadableRouteError extends Error {
  constructor(files: string[]) { super(`터미널 실행 방식 기록을 읽지 못해 새 CLI가 SwapDesk 계정 대신 원래 CLI 계정으로 실행됩니다. 아래 파일을 다른 폴더로 옮긴 뒤 터미널 기본 계정을 다시 선택하세요. ${files.join(', ')}`); }
}
class TerminalClosingError extends Error { constructor() { super('앱 종료 중에는 터미널 연동을 변경할 수 없습니다.'); } }

const helperUnavailable = '터미널 연동 실행 파일을 확인하지 못했습니다. 원본 CLI 경로로 실행하고 터미널 연동 파일을 확인하세요.';

export class TerminalIntegration {
  private readonly writer: StateFileWriter;
  private storageError?: string;
  readonly bin: string;
  readonly configFile: string;
  private readonly native: TerminalFileNative;
  private closing = false;
  private editing = false;
  private tail: Promise<void> = Promise.resolve();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly statusCache: ReadonlyStatus<TerminalIntegrationStatus>;
  private confirmedStatus?: TerminalIntegrationStatus;
  private statusPaths: string[] = [];
  private retainedPaths: string[] = [];
  private readonly routing: TerminalRouting;
  private readonly routingEpoch = { claude: 0, codex: 0 };
  private preparedHelper?: string | false;
  private firstHelper?: AbortController;
  private cachedRouting: 'managed' | 'native' | 'mixed' = 'native';
  private cachedRoutingByProvider: Record<Provider, 'managed' | 'native'> = { claude: 'native', codex: 'native' };
  private routingFingerprint?: string;
  constructor(readonly home: string, readonly directory: string, readonly runtime: string, readonly entry: string, private readonly operations: { native?: TerminalFileNative; checkpoint?: TerminalFileCheckpoint; changed?: () => void } = {}, changed = operations.changed) {
    this.bin = join(directory, 'bin'); this.configFile = join(directory, 'terminal.json');
    mkdirSync(directory, { recursive: true, mode: 0o700 }); this.writer = new StateFileWriter(this.configFile);
    this.routing = new TerminalRouting(directory, operations.native ? join(dirname(operations.native.binary), 'cli-exec') : nativeCliExecutor(entry));
    this.native = operations.native ?? new TerminalFileNative(terminalFilesBinary(entry));
    this.statusCache = new ReadonlyStatus(this.directory,
      () => [this.configFile, this.bin, this.routing.command, ...(['claude', 'codex'] as const).flatMap(provider => [join(this.bin, provider), terminalRoutingFile(this.directory, provider)]), ...shells.flatMap(shell => this.targets(shell)), ...this.statusPaths],
      [join(this.directory, 'terminal-recovery')], () => this.confirmedStatus = this.inspectStatus(),
      failure => ({
        installed: false, registered: this.confirmedStatus?.registered ?? false, shells: [], defaultShell: this.confirmedStatus?.defaultShell ?? 'zsh', bin: this.bin,
        ...(failure === undefined ? { checking: true } : { error: `터미널 연동 파일을 확인하지 못했습니다. (${failure})`, ...(this.recoveryPending() ? { recoveryRequired: true } : {}) }),
      }), changed, () => this.retainedPaths, 'adaptive');
  }
  private parseConfig(bytes: Buffer): Config {
    const config = parseTerminalConfig(this.configFile, bytes);
    if (config.home !== this.home) throw new Error(unreadableConfig);
    return config;
  }
  private emptyConfig(): Config {
    return { version: 1, home: this.home, stateFile: join(this.directory, 'state.json'), runtime: this.runtime, entry: this.entry, providers: {}, profiles: [], launchers: {} };
  }
  private read(): Config {
    try {
      if (this.storageError) throw new Error(this.storageError);
      assertTerminalRecoveryReady(this.directory, this.native.binary, paths => { this.retainedPaths = paths; });
      const bytes = this.writer.read();
      if (!bytes) return this.emptyConfig();
      const config = this.parseConfig(bytes);
      this.statusPaths = config.profiles.map(profile => profile.path);
      const recovery = join(this.directory, 'terminal-recovery');
      for (const provider of ['claude', 'codex'] as const) { const identity = config.launcherIdentities?.[provider]; if (identity) config.launcherIdentities![provider] = integrationConfigIdentity(join(this.bin, provider), identity, recovery, this.native.binary); }
      for (const profile of config.profiles) if (profile.createdIdentity) profile.createdIdentity = integrationConfigIdentity(profile.path, profile.createdIdentity, recovery, this.native.binary);
      return config;
    } catch (cause) { throw cause instanceof RecordError ? cause : new Error(unreadableConfig, { cause }); }
  }
  private async save(value: Config, expected: Buffer | null, verifyFiles?: () => Promise<void>) {
    try {
      const bytes = JSON.stringify(configSchema.parse(value));
      if (!verifyFiles) this.writer.write(bytes, expected);
      else await this.writer.writeAsync(bytes, expected, {
        afterFileSync: verifyFiles,
        beforeReplace: () => {
          if (!value.profiles.length) return;
          for (const provider of ['claude', 'codex'] as const) {
            if (!this.launcherContent(value, provider)) throw new Error('터미널 실행 파일을 확인하지 못했습니다.');
            accessSync(join(this.bin, provider), constants.X_OK);
          }
        },
      });
    }
    catch (error) { if (error instanceof StatePublicationError && error.publication === 'publication-unknown') this.storageError = error.message; throw error; }
  }
  private launcherContent(config: Config, provider: Provider) {
    const path = join(this.bin, provider), current = entry(path), bytes = current?.isFile() && integrationFileBytes(path) || undefined, expected = config.launchers[provider];
    if (current && (expected === undefined || !bytes?.equals(Buffer.from(expected)))) throw new Error(`${path} 파일이 SwapDesk가 만든 실행 파일과 달라 그대로 두었습니다. 파일을 다른 폴더로 옮긴 뒤 다시 시도하세요.`);
    const identity = config.launcherIdentities?.[provider];
    if (identity && current && !this.ownedIdentity(path, current, identity)) throw new Error('터미널 실행 파일이 교체되었습니다. 사용자 파일을 보존하고 연동 설정을 확인하세요.');
    return bytes;
  }
  private ownedIdentity(path: string, current: Stats, saved: { dev: string; ino: string; volume?: string }) {
    return filesystemIdentityMatches({ dev: String(current.dev), ino: String(current.ino), ...(saved.volume ? { volume: stableDirectoryIdentity(dirname(path), this.native.binary).volume } : {}) }, saved);
  }
  private operation<T>(task: () => Promise<T>) {
    if (this.closing) return Promise.reject<T>(new TerminalClosingError());
    const result = this.tail.then(() => { if (this.closing) throw new TerminalClosingError(); return task().finally(() => this.refreshStatus().then(() => {})); });
    this.tail = result.then(() => {}, () => {}); this.pending.add(result); void result.then(() => this.pending.delete(result), () => this.pending.delete(result)); return result;
  }
  async shutdown() { this.closing = true; const routing = this.suspendRouting(); const results = await Promise.allSettled([routing, ...this.pending]); await this.statusCache.close(); await this.native.close(); const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected' && !(result.reason instanceof TerminalClosingError)); if (failures.length) throw new AggregateError(failures.map(result => result.reason), '터미널 연동 저장을 종료하며 복구 상태를 보존했습니다.'); }
  terminateOwned() { this.closing = true; void this.suspendRouting().catch(() => {}); void this.statusCache.close(); this.native.terminateOwned(); }
  status(): TerminalIntegrationStatus {
    this.refreshRouting();
    const status = this.editing ? this.statusCache.checking() : this.statusCache.get();
    const available = typeof this.preparedHelper === 'string' && this.preparedHelper === this.routing.helperStamp();
    return {
      ...status, routing: this.cachedRouting, routingByProvider: { ...this.cachedRoutingByProvider },
      ...(available ? {
        nativeCommands: { claude: this.nativeCommand('claude'), codex: this.nativeCommand('codex') },
        nativeDisableCommand: `${shellQuote(this.routing.command)} --disable`,
      } : this.preparedHelper !== undefined && !this.editing ? { installed: false, error: status.error ?? helperUnavailable } : {}),
    };
  }
  private launcherAvailable() {
    try { launcherFilesystem.accessSync(this.runtime, constants.X_OK); return launcherFilesystem.statSync(launcherEntryFile(this.entry)).isFile(); } catch { return false; }
  }
  private inspectRouting(): { routing: 'managed' | 'native' | 'mixed'; routingByProvider: Record<Provider, 'managed' | 'native'> } {
    const available = this.launcherAvailable() && this.routing.ownerStatus() === 'active', routingByProvider = Object.fromEntries((['claude', 'codex'] as const).map(provider => [provider, terminalRoutingSelection(this.directory, provider) !== 'managed' || !available ? 'native' : 'managed'])) as Record<Provider, 'managed' | 'native'>;
    const modes = Object.values(routingByProvider);
    return { routing: modes.every(mode => mode === 'native') ? 'native' : modes.every(mode => mode === 'managed') ? 'managed' : 'mixed', routingByProvider };
  }
  private refreshRouting() {
    const fingerprint = [...(['claude', 'codex'] as const).map(provider => terminalRoutingFile(this.directory, provider)), this.runtime, launcherEntryFile(this.entry), join(this.directory, 'terminal-owner')].map(path => {
      try { const own = launcherFilesystem.lstatSync(path, { throwIfNoEntry: false }); if (!own) return 'missing'; const file = own.isSymbolicLink() ? launcherFilesystem.statSync(path) : own; return `${own.dev}:${own.ino}:${file.dev}:${file.ino}:${file.size}:${file.mode}:${file.mtimeMs}:${file.ctimeMs}`; } catch { return 'unavailable'; }
    }).join('|');
    if (fingerprint !== this.routingFingerprint) { const state = this.inspectRouting(); this.cachedRouting = state.routing; this.cachedRoutingByProvider = state.routingByProvider; this.routingFingerprint = fingerprint; }
  }
  nativeCommand(provider: Provider) { return `${shellQuote(this.routing.command)} ${provider}`; }
  activeRuns() { return this.routing.activeRuns(); }
  pruneRuns() { return this.routing.pruneRuns(); }
  inspectRuns() { return this.routing.inspectRuns(); }
  holdManagedLaunches() { return this.routing.holdManagedLaunches(); }
  releaseManagedLaunches() { this.routing.releaseManagedLaunches(); }
  prepareNative(providers: Partial<Record<Provider, string>> = {}, automatic?: readonly Provider[], selected?: readonly Provider[], revisions?: RouteRevisions) {
    try {
      this.binGuard()();
      this.preparedHelper = this.routing.prepare(providers, undefined, automatic, selected, revisions);
      this.refreshRouting();
    } catch (cause) { this.helperFailed(cause); }
  }
  private async prepareNativeAsync(providers: Partial<Record<Provider, string>>, automatic?: readonly Provider[], revisions?: RouteRevisions) {
    try {
      this.binGuard()();
      this.preparedHelper = await this.routing.prepareAsync(providers, undefined, automatic, undefined, revisions);
      this.refreshRouting();
    } catch (cause) { this.helperFailed(cause); }
  }
  refreshNative(providers: Partial<Record<Provider, string>>, automatic: readonly Provider[]) {
    return this.operation(() => this.whileEditing(() => this.prepareNativeAsync(providers, automatic)));
  }
  private helperFailed(cause: unknown): never {
    this.preparedHelper = false;
    if (cause instanceof SyntaxError || cause instanceof z.ZodError) throw new Error(helperUnavailable, { cause });
    throw cause;
  }
  private supersede(providers: readonly Provider[] = ['claude', 'codex']) {
    for (const provider of providers) this.routingEpoch[provider]++;
  }
  // Both take effect before returning unless another route is still reaching the disk.
  private async suspendRouting() { this.firstHelper?.abort(new TerminalClosingError()); this.supersede(); const saving = this.routing.settled(); if (saving) await saving; this.routing.suspend(); this.routesChanged(); }
  async nativeRouting(providers?: Provider[]) { this.supersede(providers); const saving = this.routing.settled(); if (saving) await saving; this.routing.setMode('native', providers); this.routesChanged(); }
  // A service that lost its last account runs the default CLI until it gets another one. A chosen default CLI stays chosen.
  async unassign(provider: Provider) {
    this.supersede([provider]); const saving = this.routing.settled(); if (saving) await saving;
    if (terminalRoutingSelection(this.directory, provider) !== 'native') this.routing.setMode('unassigned', [provider]);
    this.routesChanged();
  }
  private routesChanged() { this.refreshRouting(); this.statusCache.invalidate(); }
  // A route this app is still saving is its own earlier change, not a newer choice.
  private knownRoutes() {
    const read = () => ({ claude: this.routing.revision('claude'), codex: this.routing.revision('codex') });
    const known = this.routing.settled()?.then(read) ?? Promise.resolve(read());
    known.catch(() => {}); // A closing app refuses the change before reading this.
    return known;
  }
  select(provider: Provider, persistSelection: () => void, validateCli?: () => Promise<void>) {
    const epoch = ++this.routingEpoch[provider], routes = this.knownRoutes();
    return this.operation(async () => this.assign(provider, epoch, (await routes)[provider], persistSelection, validateCli))
      .then(() => { this.assertChoice(provider, epoch); });
  }
  // The first default account of a service turns its terminal command on, unless the user chose the default CLI.
  selectFirst(provider: Provider, confirm: () => void, validateCli: () => Promise<void>) {
    const epoch = this.routingEpoch[provider];
    const waits = () => epoch === this.routingEpoch[provider] && this.routing.unassigned(provider);
    return this.operation(async () => {
      const { [provider]: route } = await this.knownRoutes();
      if (!waits()) return;
      try { await this.assign(provider, epoch, route, confirm, validateCli); }
      // A choice made meanwhile decides, and reports its own result.
      catch (error) { if (waits()) throw error; }
    });
  }
  private assertChoice(provider: Provider, epoch: number) {
    if (this.closing) throw new TerminalClosingError();
    if (epoch !== this.routingEpoch[provider]) throw new Error('터미널 실행 방식이 변경되었습니다. 계정을 다시 선택하세요.');
  }
  private async assign(provider: Provider, epoch: number, previousRoute: string, persistSelection: () => void, validateCli?: () => Promise<void>) {
    const assertCurrent = () => this.assertChoice(provider, epoch);
    assertCurrent();
    const config = this.read(), installed = config.profiles.length > 0;
    if (installed) {
      const checkBin = this.binGuard();
      const checkInstallation = (current: Config) => {
        checkBin();
        if (!this.launcherAvailable()) throw new Error('앱의 CLI 실행 도구를 찾지 못했습니다. 앱을 다시 설치하세요.');
        if (!this.installedShells(current).length || !this.launcherContent(current, provider)) throw blockChanged();
        accessSync(join(this.bin, provider), constants.X_OK);
      };
      checkInstallation(config);
      if (validateCli) await validateCli();
      assertCurrent();
      if (this.routing.revision(provider) !== previousRoute) throw new Error('터미널 실행 방식이 변경되었습니다. 계정을 다시 선택하세요.');
      if (validateCli) checkInstallation(this.read());
      this.prepareNative({}, undefined, []); this.routing.claimOwner();
    }
    assertCurrent(); persistSelection(); assertCurrent();
    if (installed) {
      if (this.routing.revision(provider) !== previousRoute) throw new Error('터미널 실행 방식이 변경되었습니다. 계정을 다시 선택하세요.');
      this.routing.setMode('managed', [provider], { [provider]: previousRoute }); this.refreshRouting();
    }
  }
  assertReadyForUpdate() {
    if (this.storageError) throw new Error(this.storageError);
    try { assertTerminalRecoveryReady(this.directory, this.native.binary); }
    catch (error) {
      void this.refreshStatus().catch(() => {});
      throw error;
    }
  }
  async refreshStatus(): Promise<TerminalIntegrationStatus> {
    if (this.editing) return this.statusCache.checking();
    // A draining transaction still needs its final readback, even if it never had a subscriber.
    const status = await this.statusCache.refresh(true, { subscribe: !this.closing });
    return this.editing ? this.statusCache.checking() : status;
  }
  private installedShells(config: Config) {
    return shells.filter(shell => config.profiles.some(p => p.shell === shell) && this.targets(shell).every(path => {
      const profile = config.profiles.find(p => p.shell === shell && p.path === path);
      if (!profile) return false;
      const bytes = integrationProfileBytes(path), found = bytes && findBlock(bytes);
      if (!found) return false;
      if (found.block?.equals(Buffer.from(profile.block))) return true;
      if (writtenFor(shell, found.block)) return false; // Applying the integration again takes it over.
      throw editedBlock(path, found.line);
    }));
  }
  /** Records the lines this app wrote that the record does not have: after a reinstall, or in a shell file shared with another Mac. */
  private adoptBlocks(config: Config, shell: TerminalShell) {
    for (const path of this.targets(shell)) {
      const bytes = integrationProfileBytes(path), found = bytes && findBlock(bytes), recorded = config.profiles.find(profile => profile.path === path);
      if (!found || recorded && found.block?.equals(Buffer.from(recorded.block))) continue;
      if (!found.block || !writtenFor(shell, found.block)) throw editedBlock(path, found.line);
      const block = found.block.toString();
      if (recorded) recorded.block = block;
      else config.profiles.push({ shell, path, block, eol: block.includes('\r\n') ? '\r\n' : '\n', trailingEol: true });
    }
  }
  /** Records the executables this app wrote that the record does not have. */
  private adoptLaunchers(config: Config) {
    for (const provider of ['claude', 'codex'] as const) {
      const path = join(this.bin, provider), bytes = config.launchers[provider] === undefined && entry(path)?.isFile() && integrationFileBytes(path), content = bytes && writtenLauncher(provider, bytes);
      if (content) config.launchers[provider] = content;
    }
  }
  /** Starts a damaged record over from what this app wrote to the shell files and `bin`. Nothing changes while the user's own edits are there. */
  rebuild(damaged: Buffer) {
    return this.operation(async () => {
      const config = this.emptyConfig();
      this.binGuard()();
      for (const shell of shells) this.adoptBlocks(config, shell);
      this.adoptLaunchers(config);
      for (const provider of ['claude', 'codex'] as const) this.launcherContent(config, provider);
      return replaceDamaged(this.configFile, damaged, JSON.stringify(configSchema.parse(config)));
    });
  }
  private recoveryPending() {
    try { assertTerminalRecoveryReady(this.directory, this.native.binary); return false; } catch { return true; }
  }
  private inspectStatus(): TerminalIntegrationStatus {
    this.refreshRouting();
    const defaultShell = basename(process.env.SHELL ?? 'zsh');
    let registered = false;
    try {
      const config = this.read();
      registered = config.profiles.length > 0;
      const unreadable = (['claude', 'codex'] as const).filter(provider => registered && terminalRoutingSelection(this.directory, provider) === 'unreadable');
      if (unreadable.length) throw new UnreadableRouteError(unreadable.map(provider => terminalRoutingFile(this.directory, provider)));
      this.binGuard()();
      const installedShells = this.installedShells(config);
      const ready = config.profiles.length > 0 && (['claude', 'codex'] as const).every(p => { const path = join(this.bin, p); if (!this.launcherContent(config, p)) return false; try { accessSync(path, constants.X_OK); return true; } catch { return false; } });
      const installed = ready && installedShells.length > 0;
      const error = registered && !installed ? '연동 파일이 변경됐습니다. 원본을 확인한 뒤 다시 적용하거나 연동을 끄세요.' : config.warning;
      return { installed, registered, shells: installedShells, defaultShell: shells.includes(defaultShell as TerminalShell) ? defaultShell as TerminalShell : 'zsh', bin: this.bin, ...(error ? { error } : {}) };
    } catch (error) {
      const pending = this.recoveryPending(), recoveryRequired = pending || error instanceof UnreadableRouteError;
      const message = pending ? terminalRecoveryMessage : errorMessage(error);
      if (!registered) { try { const bytes = this.writer.read(); if (bytes) registered = configSchema.parse(JSON.parse(bytes.toString('utf8'))).profiles.length > 0; } catch {} }
      return { installed: false, registered, shells: [], defaultShell: 'zsh', bin: this.bin, error: message, ...(recoveryRequired ? { recoveryRequired } : {}) };
    }
  }
  sync(providers: Partial<Record<Provider, string>>, automatic?: readonly Provider[]) {
    return this.operation(() => this.whileEditing(() => this.performSync(providers, automatic)));
  }
  // A live journal is not a recovery request. operation() forces a readback on either outcome.
  private async whileEditing<T>(task: () => Promise<T>) {
    this.editing = true;
    try { return await task(); }
    finally { this.editing = false; }
  }
  private async performSync(providers: Partial<Record<Provider, string>>, automatic?: readonly Provider[]) {
    if (!entry(this.bin) && !entry(this.configFile) && !this.routing.revision('claude') && !this.routing.revision('codex')) {
      // Only the first setup can pause between the helper and each route.
      // A newer selection or a replacement owns its revision across turns.
      const epoch = { ...this.routingEpoch }, revisions = { claude: '', codex: '' };
      const check = this.binGuard();
      if (entry(this.routing.receipt)) this.prepareNative({}, undefined, []);
      else {
        const first = this.firstHelper = new AbortController();
        try {
          check();
          // The helper has no account or routing choice. A new selection
          // still wins the revision check before either route can change.
          const prepared = await this.routing.prepareFirstHelper(() => {
            if (this.closing) throw new TerminalClosingError();
            check();
            if (entry(this.configFile)) throw new Error('터미널 실행 방식이 변경되었습니다. 계정을 다시 선택하세요.');
          }, first.signal);
          if (prepared !== this.routing.helperStamp()) throw new Error(helperUnavailable);
          this.preparedHelper = prepared;
          this.refreshRouting();
        } catch (cause) {
          if (cause instanceof StatePublicationError && cause.publication === 'not-published' && cause.cause instanceof TerminalClosingError) throw cause.cause;
          if (!this.preparedHelper || this.preparedHelper !== this.routing.helperStamp()) this.preparedHelper = false;
          if (cause instanceof SyntaxError || cause instanceof z.ZodError) throw new Error(helperUnavailable, { cause });
          throw cause;
        } finally { this.firstHelper = undefined; }
      }
      check();
      const stamp = this.preparedHelper;
      let failure: RoutePublicationError | undefined;
      for (const provider of ['claude', 'codex'] as const) {
        if (!failure) {
          await nextTurn(); await nextTurn();
          if (this.closing) throw new TerminalClosingError();
          check();
          if (!stamp || stamp !== this.routing.helperStamp()) throw new Error(helperUnavailable);
          if (entry(this.configFile) || epoch.claude !== this.routingEpoch.claude || epoch.codex !== this.routingEpoch.codex ||
              revisions.claude !== this.routing.revision('claude') || revisions.codex !== this.routing.revision('codex')) {
            throw new Error('터미널 실행 방식이 변경되었습니다. 계정을 다시 선택하세요.');
          }
        }
        try { this.prepareNative(providers, automatic, [provider], revisions); }
        catch (error) {
          // As in a normal refresh, a provider failure must not skip its peer.
          if (!(error instanceof RoutePublicationError)) throw error;
          if (failure) throw new RoutePublicationError(failure.message + '\n' + error.message);
          failure = error;
        }
      }
      if (failure) { this.preparedHelper = false; throw failure; }
    } else await this.prepareNativeAsync(providers, automatic);
    await this.routing.pruneRuns(true);
    await recoverIntegrationTransactions(join(this.directory, 'terminal-recovery'), this.native);
    this.storageError = undefined;
    if (!existsSync(this.configFile)) return;
    const { config, refused } = await this.updateFiles(providers);
    if (this.closing) throw new TerminalClosingError();
    if (config.profiles.length && this.launcherAvailable() && this.installedShells(config).length) {
      await this.routing.claimOwnerAsync();
      if (this.closing) throw new TerminalClosingError();
    }
    const suspended = this.routing.suspendedProviders();
    if (suspended.length && config.profiles.length && this.launcherAvailable()) {
      if (!this.installedShells(config).length) throw blockChanged();
      await this.routing.restore(suspended.filter(provider => !!config.launchers[provider])); this.refreshRouting();
    }
    if (refused) throw refused;
  }
  private async updateFiles(providers: Partial<Record<Provider, string>>, shellLines = true): Promise<{ config: Config; refused?: unknown }> {
    const config = this.read();
    let changed = config.runtime !== this.runtime || config.entry !== this.entry
      || (['claude', 'codex'] as const).some(provider => config.providers[provider] !== providers[provider]);
    config.providers = providers; config.runtime = this.runtime; config.entry = this.entry;
    const edits: FileEdit[] = [];
    this.binGuard()();
    for (const provider of ['claude', 'codex'] as const) {
      const path = join(this.bin, provider);
      const content = this.launcherContent(config, provider);
      if (!config.launchers[provider]) continue;
      const expected = config.launchers[provider];
      if (!content) throw new Error('터미널 실행 파일이 변경되었습니다. 연동 설정을 확인하세요.');
      config.launchers[provider] = this.launcher(provider);
      changed ||= expected !== config.launchers[provider] || (statSync(path).mode & 0o777) !== 0o700;
      edits.push({ path, content: config.launchers[provider]!, mode: 0o700, managed: true, expected, expectedIdentity: config.launcherIdentities?.[provider] });
    }
    const launchers = edits.length;
    if (shellLines) for (const profile of config.profiles) {
      const block = activationBlock(this.activation(profile.shell)), saved = integrationProfileBytes(profile.path), found = saved && findBlock(saved);
      // A shell file shared between Macs can hold the lines of another version. Lines for another home wait for the user.
      if (!found?.block || writtenFor(profile.shell, found.block) !== this.bin || profile.block === block && found.block.equals(Buffer.from(block))) continue;
      const current = entry(profile.path);
      const ownedCreated = !!profile.createdIdentity && !!current?.isFile() && this.ownedIdentity(profile.path, current, profile.createdIdentity);
      changed = true;
      const prior = { ...profile, block: found.block.toString() };
      edits.push({ path: profile.path, ownedCreated, transform: bytes => {
        const range = bytes && ownedRange(bytes, prior);
        if (!range || !bytes) throw blockChanged();
        profile.block = block;
        return Buffer.concat([bytes.subarray(0, range.start), Buffer.from(profile.block), bytes.subarray(range.end)]);
      } });
    }
    if (!changed) { for (const edit of edits) accessSync(edit.path, constants.X_OK); }
    else {
      try { await this.editFiles(edits, config, files => this.recordCreatedProfiles(config, files)); }
      catch (refused) {
        if (this.closing || edits.length === launchers) throw refused;
        // A shell file that refuses the new lines, such as a locked one, still has the earlier ones. They keep working.
        return { config: (await this.updateFiles(providers, false)).config, refused };
      }
    }
    return { config };
  }
  private invocationArgs(provider: Provider) {
    return `${shellQuote(this.runtime)} ${shellQuote(this.entry)} ${shellQuote(this.configFile)} ${provider}`;
  }
  private invocation(provider: Provider) {
    return `ELECTRON_RUN_AS_NODE=1 ${this.invocationArgs(provider)}`;
  }
  private hasVerifiedDispatcher(): boolean {
    if (typeof this.preparedHelper !== 'string') return false;
    try {
      if (this.preparedHelper !== this.routing.helperStamp()) return false;
      accessSync(this.routing.command, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  private dispatchInvocation(provider: Provider) {
    if (this.hasVerifiedDispatcher()) {
      return `${shellQuote(this.routing.command)} --dispatch ${provider} ${shellQuote(this.runtime)} ${shellQuote(this.entry)} ${shellQuote(this.configFile)}`;
    }
    return this.invocation(provider);
  }
  private launcher(provider: Provider) {
    return launcherText(provider, shellQuote(this.routing.command), [this.runtime, this.entry, this.configFile].map(shellQuote).join(' '));
  }
  activation(shell: TerminalShell) { return activationLines(shell, this.bin); }
  targets(shell: TerminalShell) {
    if (shell === 'fish') return [join(this.home === homedir() ? process.env.XDG_CONFIG_HOME || join(this.home, '.config') : join(this.home, '.config'), 'fish/conf.d/swapdesk.fish')];
    if (shell === 'bash') return [join(this.home, '.bashrc'), ['.bash_profile', '.bash_login', '.profile'].map(name => join(this.home, name)).find(path => entry(path)) ?? join(this.home, '.bash_profile')];
    return [join(this.home === homedir() ? process.env.ZDOTDIR || this.home : this.home, '.zshrc')];
  }
  private binGuard(create = false) {
    if (create) mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (!entry(this.directory)) return () => { if (entry(this.directory)) throw new Error('터미널 연동 폴더가 변경되었습니다.'); };
    const root = realpathSync(this.directory), rootIdentity = statSync(this.directory), initial = entry(this.bin);
    if (initial && (!initial.isDirectory() || initial.isSymbolicLink() || realpathSync(this.bin) !== join(root, 'bin'))) throw new Error('터미널 실행 파일 폴더가 변경되었습니다. 연동 설정을 확인하세요.');
    let identity = initial;
    return () => {
      const currentRoot = statSync(this.directory);
      if (realpathSync(this.directory) !== root || currentRoot.dev !== rootIdentity.dev || currentRoot.ino !== rootIdentity.ino) throw new Error('터미널 연동 폴더가 변경되었습니다.');
      const current = entry(this.bin);
      if (current && (!current.isDirectory() || current.isSymbolicLink() || realpathSync(this.bin) !== join(root, 'bin'))) throw new Error('터미널 실행 파일 폴더가 변경되었습니다.');
      if (identity && (!current || current.dev !== identity.dev || current.ino !== identity.ino)) throw new Error('터미널 실행 파일 폴더가 변경되었습니다.');
      identity ??= current;
    };
  }
  private async editFiles(edits: FileEdit[], config: Config, prepare?: (files: IntegrationFileReceipt[]) => void, resolution?: { id: string; revision: string; action: 'restore-original' | 'keep-current'; sources: Array<{ path: string; file: TerminalFileStamp }> }, verifySources?: () => Promise<void>, configSelection?: { bytes: Buffer | null; file: TerminalFileStamp | null }) {
    const oldConfig = configSelection ? configSelection.bytes : this.writer.read(), configParent = directoryIdentity(dirname(this.configFile));
    const verifyConfig = async () => { if (configSelection && !sameStamp(await this.native.inspect(configParent, this.configFile), configSelection.file)) throw new Error('검사 후 터미널 연동 설정이 변경되었습니다. 다시 검사하세요.'); };
    await editIntegrationFiles(edits, this.binGuard(true), () => {}, join(this.directory, 'terminal-recovery'), {
      configFile: this.configFile, oldConfig, native: this.native, checkpoint: this.operations.checkpoint, resolution, verifySources: async () => { await verifyConfig(); await verifySources?.(); },
      prepare: (files, id) => { prepare?.(files); config.transactionId = id; config.launcherIdentities = {}; for (const provider of ['claude', 'codex'] as const) { const file = files.find(file => file.aliases.includes(join(this.bin, provider))); if (file) config.launcherIdentities[provider] = { dev: file.dev, ino: file.ino, volume: file.volume }; } return Buffer.from(JSON.stringify(configSchema.parse(config))); },
      publish: (bytes, verifyFiles) => this.save(configSchema.parse(JSON.parse(bytes.toString('utf8'))), oldConfig, verifyFiles),
    });
  }
  install(shell: TerminalShell, providers: Partial<Record<Provider, string>> | InstallCheck, automatic?: readonly Provider[], enabled: readonly Provider[] = ['claude', 'codex']) {
    const services = ['claude', 'codex'] as const;
    this.supersede();
    const epoch = { ...this.routingEpoch };
    const superseded = (provider: Provider) => epoch[provider] !== this.routingEpoch[provider];
    const routes = this.knownRoutes();
    const assertCurrent = () => {
      if (this.closing) throw new TerminalClosingError();
      if (services.every(superseded)) throw new Error('터미널 실행 방식이 변경되어 연동을 켜지 못했습니다. 터미널 연동을 다시 적용하세요.');
    };
    return this.operation(async () => {
      const revisions = await routes;
      assertCurrent();
      const checked = typeof providers === 'function' ? await providers() : { providers, automatic, enabled };
      assertCurrent();
      await this.whileEditing(async () => {
        await this.prepareNativeAsync(checked.providers, checked.automatic, revisions); assertCurrent();
        const route = async (enabled: 'managed' | 'managed-on-restart') => {
          for (const provider of services) {
            if (superseded(provider) || this.routing.revision(provider) !== revisions[provider]) continue;
            await this.routing.setModeAsync(checked.enabled.includes(provider) ? enabled : 'unassigned', [provider], revisions);
          }
        };
        // Once the shell lines are saved, the next start finishes a setup that ends before its routes are.
        const first = await this.performInstall(shell, checked.providers, async () => { await route('managed-on-restart'); assertCurrent(); }); assertCurrent();
        await this.routing.claimOwnerAsync();
        if (first) await route('managed');
        else {
          const suspended = this.routing.suspendedProviders().filter(provider => !superseded(provider));
          if (suspended.length) await this.routing.restore(suspended);
        }
        this.refreshRouting();
      });
    }).then(() => { assertCurrent(); });
  }
  private async performInstall(shell: TerminalShell, providers: Partial<Record<Provider, string>>, beforeFirst: () => Promise<void>) {
    await recoverIntegrationTransactions(join(this.directory, 'terminal-recovery'), this.native);
    this.storageError = undefined;
    if (!this.launcherAvailable()) throw new Error('앱의 CLI 실행 도구를 찾지 못했습니다. 앱을 다시 설치하세요.');
    const config = this.read(), first = config.profiles.length === 0, activation = this.activation(shell);
    const targets = this.targets(shell);
    config.profiles = config.profiles.filter(profile => profile.shell !== shell || targets.includes(profile.path) || entry(profile.path));
    this.binGuard()();
    this.adoptBlocks(config, shell); this.adoptLaunchers(config);
    const edits: FileEdit[] = targets.map(path => {
      const previous = config.profiles.find(p => p.path === path);
      const initial = entry(path), ownedCreated = !!previous?.createdIdentity && !!initial?.isFile() && this.ownedIdentity(path, initial, previous.createdIdentity);
      return { path, ownedCreated, transform: bytes => {
        const original = bytes ?? Buffer.alloc(0), range = ownedRange(original, previous ?? { path, block: '' });
        const eol = previous?.eol ?? '\n';
        const block = activationBlock(activation), blockBytes = Buffer.from(block), eolBytes = Buffer.from(eol);
        const current = entry(path), retainedIdentity = previous?.createdIdentity && current?.isFile() && this.ownedIdentity(path, current, previous.createdIdentity) ? previous.createdIdentity : undefined;
        const profile: Profile = { shell, path, block, eol, trailingEol: true, ...(retainedIdentity ? { createdIdentity: retainedIdentity } : {}) };
        let result: Buffer;
        if (range) {
          const oldEol = Buffer.from(previous!.eol ?? '\n'), ownsTrailing = !!previous!.trailingEol && original.subarray(range.end, range.end + oldEol.length).equals(oldEol);
          profile.trailingEol = ownsTrailing;
          if (previous!.separator) profile.separator = previous!.separator;
          result = Buffer.concat([original.subarray(0, range.start), blockBytes, ...(ownsTrailing ? [eolBytes] : []), original.subarray(range.end + (ownsTrailing ? oldEol.length : 0))]);
        } else {
          const needsSeparator = original.length > 0 && original.at(-1) !== 10;
          if (needsSeparator) profile.separator = { prefixLength: original.length, prefixDigest: hash(original) };
          result = Buffer.concat([original, ...(needsSeparator ? [eolBytes] : []), blockBytes, eolBytes]);
        }
        if (previous) config.profiles[config.profiles.indexOf(previous)] = profile;
        else config.profiles.push(profile);
        return result;
      } };
    });
    for (const provider of ['claude', 'codex'] as const) {
      this.launcherContent(config, provider);
    }
    config.providers = providers; config.runtime = this.runtime; config.entry = this.entry;
    const launcherEdits = (['claude', 'codex'] as const).map(provider => { const expected = config.launchers[provider]; config.launchers[provider] = this.launcher(provider); return { path: join(this.bin, provider), content: config.launchers[provider]!, mode: 0o700, managed: true, expected, expectedIdentity: config.launcherIdentities?.[provider] }; });
    config.warning = undefined;
    if (first) await beforeFirst();
    await this.editFiles([...launcherEdits, ...edits], config, files => this.recordCreatedProfiles(config, files));
    return first;
  }
  private recordCreatedProfiles(config: Config, files: IntegrationFileReceipt[]) {
    for (const profile of config.profiles) {
      const file = files.find(file => file.created && file.aliases.includes(profile.path));
      if (file) profile.createdIdentity = { dev: file.dev, ino: file.ino, volume: file.volume };
    }
  }
  uninstall() { return this.operation(() => this.whileEditing(() => this.performUninstall())); }
  private async performUninstall() {
    this.supersede(); await this.routing.setModeAsync('native'); this.routesChanged();
    await recoverIntegrationTransactions(join(this.directory, 'terminal-recovery'), this.native);
    this.storageError = undefined;
    const config = this.read();
    this.binGuard()();
    for (const shell of new Set(config.profiles.map(profile => profile.shell))) this.adoptBlocks(config, shell);
    const cleanupPaths = new Set(shells.flatMap(shell => this.targets(shell)));
    const edits: FileEdit[] = config.profiles.map(profile => ({ path: profile.path, transform: bytes => {
      if (bytes === null) return null;
      const content = removeBlock(bytes, profile), current = entry(profile.path);
      return !content.length && cleanupPaths.has(profile.path) && profile.createdIdentity && current?.isFile() && this.ownedIdentity(profile.path, current, profile.createdIdentity) ? null : content;
    } }));
    for (const provider of ['claude', 'codex'] as const) {
      this.launcherContent(config, provider);
    }
    const launcherEdits = (['claude', 'codex'] as const).map(provider => ({ path: join(this.bin, provider), content: null, managed: true, expected: config.launchers[provider], expectedIdentity: config.launcherIdentities?.[provider] }));
    config.warning = config.profiles.some(p => p.eol === undefined) ? '이전 셸 연동의 원래 파일과 구분 줄을 확인할 수 없어 보존했습니다. Bash 시작 파일을 확인하세요.' : undefined;
    config.profiles = []; config.launchers = {};
    await this.editFiles([...edits, ...launcherEdits], config);
  }
  // The restored launchers must still match the saved configuration. Its file identities belong
  // to the retired history, so a later restore finds nothing stale. Without them an empty shell
  // file created by the integration is kept when integration ends.
  private async inspectRestored() {
    const bytes = this.writer.read(), saved = () => bytes ? this.parseConfig(bytes) : undefined;
    const history = await restoredIntegrationHistory(join(this.directory, 'terminal-recovery'), () => saved()?.transactionId, this.native);
    if (!history) return;
    const config = saved();
    this.binGuard()();
    for (const provider of ['claude', 'codex'] as const) {
      const path = join(this.bin, provider);
      if (!managedContent(path, config?.launchers[provider])) continue;
      const file = lstatSync(path);
      if (file.uid !== process.getuid?.() || file.nlink !== 1 || (file.mode & 0o022) !== 0) throw blockChanged();
    }
    const revision = hash(Buffer.from(JSON.stringify([history.revision, bytes && hash(bytes)])));
    return { inspection: { revision, transactions: [history.transaction] }, apply: async () => {
      // Retiring the history last keeps the recovery available if the app stops between the two steps.
      if (config) this.writer.write(JSON.stringify(configSchema.parse({ ...config, transactionId: undefined, launcherIdentities: undefined, profiles: config.profiles.map(({ createdIdentity: _created, ...profile }) => profile) })), bytes);
      await history.retire();
      this.storageError = undefined;
    } };
  }
  restoredRevision() { return this.operation(async () => (await this.inspectRestored())?.inspection.revision); }
  reconnectRestored(revision: string) {
    return this.operation(async () => {
      const restored = await this.inspectRestored();
      if (restored?.inspection.revision !== revision) throw new Error('검사 후 연동 파일이 변경되었습니다. 다시 검사하세요.');
      await restored.apply();
    });
  }
  private async inspectRecovery(recovery: string) {
    const restored = await this.inspectRestored();
    if (restored) return restored.inspection;
    return inspectIntegrationRecovery(recovery, this.native, (transaction, config, record) => {
      let candidate: Config;
      try { candidate = this.recoveryConfig(config, record); }
      catch {
        transaction.error = unreadableConfig;
        transaction.recoverable = false;
        transaction.choices = [];
        return;
      }
      // An interrupted uninstall may already have restored a launcher.
      // Keeping these files cannot satisfy a config that requires its absence.
      for (const provider of ['claude', 'codex'] as const) {
        if (candidate.launchers[provider] === undefined && entry(join(this.bin, provider))) {
          transaction.choices = ['restore-original'];
          break;
        }
      }
    });
  }
  private recoveryConfig(config: Buffer | null, record: ReturnType<typeof integrationRecoveryRecord>) {
    const previous = record.intent.oldConfig;
    if (config && !(previous && config.equals(Buffer.from(previous.bytes, 'base64')))) return this.parseConfig(config);
    return this.parseConfig(Buffer.from(record.prepared!.candidateConfig.bytes, 'base64'));
  }
  recoveryInspect() {
    return this.operation(async () => {
      const inspection = await this.inspectRecovery(join(this.directory, 'terminal-recovery')), bytes = this.writer.read();
      // Without anything to recover, a damaged record is the reason to say.
      if (!inspection.transactions.length && bytes) this.parseConfig(bytes);
      return inspection;
    });
  }
  recoveryResolve(id: string, revision: string, action: 'restore-original' | 'keep-current') { return this.operation(() => this.performRecoveryResolve(id, revision, action)); }
  private async performRecoveryResolve(id: string, revision: string, action: 'restore-original' | 'keep-current') {
    const recovery = join(this.directory, 'terminal-recovery'), restored = await this.inspectRestored(), inspection = restored?.inspection ?? await this.inspectRecovery(recovery);
    const selected = inspection.transactions.find(transaction => transaction.id === id);
    if (inspection.revision !== revision || !selected?.recoverable || !selected.choices.includes(action)) throw new Error('검사 후 연동 파일이 변경되었습니다. 다시 검사하세요.');
    if (restored) { await restored.apply(); return true; }
    await bindLegacyIntegrationVolumes(recovery, revision, this.native, this.operations.checkpoint);
    const activeRevision = (await this.inspectRecovery(recovery)).revision;
    const selectedConfig = this.writer.read(), selectedConfigFile = await this.native.inspect(directoryIdentity(dirname(this.configFile)), this.configFile);
    if (selectedConfig === null ? selectedConfigFile !== null : selectedConfigFile?.digest !== hash(selectedConfig)) throw new Error('검사 후 터미널 연동 설정이 변경되었습니다. 다시 검사하세요.');
    const record = integrationRecoveryRecord(recovery, id, this.native.binary);
    const historical = configSchema.parse(JSON.parse(Buffer.from(record.prepared!.candidateConfig.bytes, 'base64').toString('utf8')));
    // A late write can belong to an older shell registration. Keep the current
    // catalog so later shells, provider paths and launcher versions survive.
    const candidate = this.recoveryConfig(selectedConfig, record);
    for (const provider of ['claude', 'codex'] as const) { const identity = candidate.launcherIdentities?.[provider]; if (identity) candidate.launcherIdentities![provider] = integrationConfigIdentity(join(this.bin, provider), identity, recovery, this.native.binary); }
    for (const profile of candidate.profiles) if (profile.createdIdentity) profile.createdIdentity = integrationConfigIdentity(profile.path, profile.createdIdentity, recovery, this.native.binary);
    const original = record.intent.oldConfig ? configSchema.parse(JSON.parse(Buffer.from(record.intent.oldConfig.bytes, 'base64').toString('utf8'))) : undefined;
    const files = record.prepared!.files, edits: FileEdit[] = [];
    if (action === 'restore-original') {
      const profiles = [...candidate.profiles, ...historical.profiles, ...(original?.profiles ?? [])].filter((profile, index, values) => values.findIndex(value => value.path === profile.path) === index);
      for (const profile of profiles) {
        const file = files.find(file => file.sources.some(source => source.requested === profile.path));
        let bytes: Buffer | null, metadataSource: FileEdit['metadataSource'];
        if (file) {
          const current = await this.native.inspect(file.parent, file.path), retained = await this.native.inspect(file.stageDirectory, join(file.stage, file.stageName));
          const source = file.previous && current && filesystemIdentityMatches(current, file.previous) ? file.path : file.previous && retained && filesystemIdentityMatches(retained, file.previous) ? join(file.stage, file.stageName) : null;
          if (file.previous && !source) throw new Error('실제 보존 원본을 확인하지 못했습니다. 파일 위치를 확인한 뒤 다시 검사하세요.');
          bytes = source ? integrationFileBytes(source) : null;
          if (source) metadataSource = { path: source, parent: source === file.path ? file.parent : file.stageDirectory, file: (source === file.path ? current : retained)! };
        } else bytes = entry(profile.path) ? integrationFileBytes(realpathSync(profile.path)) : null;
        const canonical = file?.path ?? (entry(profile.path) ? realpathSync(profile.path) : join(realpathSync(dirname(profile.path)), basename(profile.path)));
        const inspectedCurrent = selected.files.find(value => value.path === canonical)?.current;
        const expectedCurrent = file ? inspectedCurrent ?? null : await this.native.inspect(directoryIdentity(dirname(canonical)), canonical);
        const sourceDigest = bytes === null ? null : hash(bytes);
        if (bytes !== null) {
          const own = [original, historical, candidate].map(config => config?.profiles.find(value => value.path === profile.path)).filter((value): value is Profile => !!value);
          for (const previous of own) { try { bytes = removeBlock(bytes, previous); break; } catch {} }
          const left = findBlock(bytes); if (left) throw editedBlock(profile.path, left.line);
          const savedProof = file ? original?.profiles.find(value => value.path === profile.path)?.createdIdentity : profile.createdIdentity;
          const proof = savedProof ? integrationConfigIdentity(profile.path, savedProof, recovery, this.native.binary) : undefined;
          const source = file ? file.previous : expectedCurrent;
          if (!bytes.length && proof && source && filesystemIdentityMatches(source, proof) && this.targets(profile.shell).includes(profile.path)) bytes = null;
        }
        if (!file && (expectedCurrent?.digest ?? null) !== sourceDigest) throw new Error('검사 후 현재 연동 파일이 변경되었습니다. 다시 검사하세요.');
        edits.push({ path: profile.path, content: bytes, expectedCurrent, ...(metadataSource ? { mode: metadataSource.file.mode, metadataSource } : {}) });
      }
      for (const provider of ['claude', 'codex'] as const) {
        const path = join(this.bin, provider), canonical = join(realpathSync(this.bin), provider);
        const inspected = selected.files.find(file => file.path === canonical);
        const expectedCurrent = inspected ? inspected.current : await this.native.inspect(directoryIdentity(dirname(canonical)), canonical);
        const expected = [candidate, historical, original].map(config => config?.launchers[provider])
          .find(value => value !== undefined && hash(Buffer.from(value)) === expectedCurrent?.digest);
        if (expectedCurrent && expected === undefined) throw blockChanged();
        edits.push({ path, content: null, expectedCurrent, managed: true, expected });
      }
      candidate.profiles = []; candidate.launchers = {}; candidate.warning = undefined;
    } else {
      for (const profile of candidate.profiles) { const path = realpathSync(profile.path), bytes = integrationFileBytes(path); if (!bytes || !ownedRange(bytes, profile)) throw blockChanged(); const inspected = selected.files.find(file => file.path === path), expectedCurrent = inspected ? inspected.current : await this.native.inspect(directoryIdentity(dirname(path)), path); if (!expectedCurrent || hash(bytes) !== expectedCurrent.digest) throw new Error('검사 후 현재 연동 파일이 변경되었습니다. 다시 검사하세요.'); edits.push({ path: profile.path, content: bytes, expectedCurrent, ownedCreated: !!profile.createdIdentity && this.ownedIdentity(profile.path, statSync(profile.path), profile.createdIdentity) }); }
      if (!candidate.profiles.length) for (const file of files.filter(file => !file.sources.some(source => dirname(source.requested) === this.bin))) { const bytes = integrationFileBytes(file.path), left = bytes && findBlock(bytes); if (left) throw editedBlock(file.path, left.line); edits.push({ path: file.sources[0].requested, content: bytes, expectedCurrent: selected.files.find(value => value.path === file.path)!.current }); }
      for (const provider of ['claude', 'codex'] as const) { const path = join(this.bin, provider), expected = candidate.launchers[provider], inspected = selected.files.find(file => file.path === join(realpathSync(this.bin), provider)); const expectedCurrent = inspected ? inspected.current : await this.native.inspect(directoryIdentity(realpathSync(this.bin)), path); if (expected === undefined) { if (entry(path)) throw blockChanged(); edits.push({ path, content: null, managed: true, expectedCurrent }); } else { if (!managedContent(path, expected)) throw blockChanged(); accessSync(path, constants.X_OK); edits.push({ path, content: expected, mode: 0o700, managed: true, expected, expectedCurrent }); } }
    }
    const again = await this.inspectRecovery(recovery); if (again.revision !== activeRevision) throw new Error('검사 후 연동 파일이 변경되었습니다. 다시 검사하세요.');
    const expectedRetained = selected.files.filter(file => file.retainedState).map(file => ({ path: file.retained!, state: file.retainedState! }));
    const verifySources = async () => { verifyIntegrationRecoverySources(recovery, id, this.native.binary); for (const expected of expectedRetained) { const source = files.find(file => join(file.stage, file.stageName) === expected.path)!; const actual = await this.native.inspect(source.stageDirectory, expected.path); if (!sameStamp(actual, expected.state)) throw new Error('검사 후 보존 원본이 변경되었습니다. 다시 검사하세요.'); } };
    const sources = expectedRetained.map(source => ({ path: source.path, file: source.state }));
    await this.operations.checkpoint?.('before-recovery-transaction', { id });
    await this.editFiles(edits, candidate, receipts => { for (const profile of candidate.profiles) { const file = receipts.find(file => file.created && file.aliases.includes(profile.path)); if (file) profile.createdIdentity = { dev: file.dev, ino: file.ino, volume: file.volume }; } }, { id, revision, action, sources }, verifySources, { bytes: selectedConfig, file: selectedConfigFile });
    await verifySources();
    await markIntegrationRecoveryResolved(recovery, id, candidate.transactionId!, this.native, sources);
    // Only a legacy volume migration intentionally applies to other records.
    // Ordinary conflicts stay visible for independent review.
    if (record.bound) await recoverIntegrationTransactions(recovery, this.native);
    this.storageError = undefined;
    return false;
  }
  command(account: Account, providers: Partial<Record<Provider, string>>, resume = false, descriptor?: { sourceId: string; nativeId: string }) {
    return this.operation(async () => {
      if (descriptor && (!resume || !z.string().uuid().safeParse(descriptor.sourceId).success || !conversationId.safeParse(descriptor.nativeId).success)) throw new Error('원본 계정과 명시적인 대화 ID를 확인하세요.');
      const expected = this.writer.read(), config = this.read(); config.providers = providers; config.runtime = this.runtime; config.entry = this.entry;
      const serialized = Buffer.from(JSON.stringify(configSchema.parse(config)));
      if (!expected?.equals(serialized)) await this.save(config, expected);
      return `${this.dispatchInvocation(account.provider)} --swapdesk-once --swapdesk-account ${shellQuote(account.id)}${descriptor ? ` --swapdesk-source-account ${shellQuote(descriptor.sourceId)}` : ''}${resume ? account.provider === 'claude' ? ' --resume' : ' resume' : ''}${descriptor ? ` ${shellQuote(descriptor.nativeId)}` : ''}`;
    });
  }
}
