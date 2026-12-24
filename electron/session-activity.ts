import { createHash } from 'node:crypto';
import { constants, lstatSync, statSync, type Stats } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { isAbsolute, relative, join } from 'node:path';
import { TerminalControl } from '../shared/terminal-control';
import type { Provider } from '../shared/types';
import { ActivityJSONL, isActivityContent, isActivityLongText, type ActivityEvent } from './session-activity-json';
import { jsonlText } from './jsonl-string';
import type { CanonicalEdit } from './terminal-line';

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const glyphs = (text: string) => /^[\x20-\x7e]*$/.test(text) ? text.split('') : Array.from(segmenter.segment(text), part => part.segment);
// Both CLIs show a long paste as one label, and their keys treat it as a single character. The draft keeps it as one item.
const folded = (item = '') => item.length > 800 || item.length > 2 && /[\r\n]/.test(item);
const blank = (item: string) => !folded(item) && /\s/u.test(item);
const same = (a: { dev: number; ino: number }, b: { dev: number; ino: number }) => a.dev === b.dev && a.ino === b.ino;
const inside = (root: string, path: string) => { const r = relative(root, path); return r !== '..' && !r.startsWith('../') && !isAbsolute(r); };
// Only commands with a verified local dispatch are exempt from submission protection.
const localCommands: Record<Provider, Set<string>> = {
  codex: new Set(['/status', '/diff', '/pwd', '/cwd', '/debug-config', '/hooks', '/rollout', '/ps']),
  claude: new Set(['/status', '/help', '/cost', '/context']),
};
const codexBoundarySpace = /^[\u0009-\u000d\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\u0009-\u000d\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g;
function codexSubmittedText(text: string) { return text.replace(codexBoundarySpace, ''); }
// Claude records its own commands in tags instead of the submitted line. It drops trailing whitespace except inside a long paste.
function claudeSubmittedText(text: unknown) {
  if (typeof text !== 'string') return text;
  const shell = /^<bash-input>([\s\S]*)<\/bash-input>$/.exec(text);
  if (shell) return `!${shell[1]}`.trimEnd();
  const name = text.startsWith('<command-') && /<command-name>([^<]*)<\/command-name>/.exec(text);
  return name ? `${name[1]} ${/<command-args>([\s\S]*)<\/command-args>/.exec(text)?.[1] ?? ''}`.trim() : text.trimEnd();
}
function contentText(content: unknown) {
  if (typeof content === 'string' || isActivityLongText(content)) return content;
  if (isActivityContent(content) && content.allText) return content.text ?? (content.nonempty ? { activityLongText: true } : '');
}
const claudeInterrupted = (event: any, text: unknown) => event.type === 'user' && typeof text === 'string' && text.startsWith('[Request interrupted by user');
// The CLI also writes user rows for its own commands and notes; only rows with an origin start a request.
const claudeNote = (event: any, text: unknown) => event.isMeta || event.isCompactSummary || claudeInterrupted(event, text) || typeof event.rowSource === 'string' && event.turnOrigin === undefined;
// Wall-clock times are cut to whole milliseconds, so the converted time can be one early.
const monotonic = (time: number) => performance.now() - (Date.now() - time) + 1;
type Draft = { line: string[]; cursor: number };
// `text` is null when the editor may have held more than the typed keys. `idle` marks a request that Codex took at once.
type Submission = { after: number; text: string | null; typed: string; idle: boolean; revision: number; at: number; line: number; recoveryBlocked?: boolean; returns?: Draft };
type ActiveTurn = { start: number; accepted: boolean; at?: number; uncertain?: Submission; submittedAt?: number; text?: string | null; replied?: boolean; openCalls?: number };
const claudeWorking = /^[◐◑]/;
const claudeReplyDelay = 1000;
const claudeAnswerDelay = 500;
// Codex redraws within a few milliseconds after a key that changes its dialog or its editor.
const codexRedrawDelay = 250;
// The rest of a split key follows an Esc at once.
const escapeDelay = 500;
const readBudget = 8 * 1024 * 1024;
const messageFilterBytes = 64 * 1024;
type Key = { data: string; edit?: CanonicalEdit; at: number; after: number };
type Cursor = { offset: number; carry: Buffer; parser: ActivityJSONL };
type ActivityRead = Cursor & {
  events: ActivityEvent[]; keys: Set<string>; historical: Set<string>;
  history?: Cursor & { end: number; filter: Uint8Array };
};

async function readActivity(handle: FileHandle, cursor: Cursor, end: number, accept: (event: ActivityEvent) => void) {
  // A UTF-8 code point may leave up to three bytes for the next chunk.
  const bytes = Buffer.allocUnsafe(Math.min(64 * 1024, end - cursor.offset) + 3);
  while (cursor.offset < end) {
    const prefix = cursor.carry.copy(bytes);
    const { bytesRead } = await handle.read(bytes, prefix, Math.min(bytes.length - 3, end - cursor.offset), cursor.offset);
    if (!bytesRead) throw new Error();
    cursor.offset += bytesRead;
    const decoded = jsonlText(bytes.subarray(0, prefix + bytesRead));
    cursor.carry = decoded.tail;
    for (const event of cursor.parser.write(decoded.text)) accept(event);
  }
}

async function transcriptPath(profile: string, path: string) {
  const root = await realpath(profile), canonical = await realpath(path);
  if (!inside(root, canonical) || !inside(profile, path) || canonical !== join(root, relative(profile, path)) || await realpath(profile) !== root || (await lstat(path)).isSymbolicLink()) throw new Error();
  return canonical;
}

async function openTranscript(path: string, expected: Stats) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat(); if (!opened.isFile() || !same(expected, opened)) throw new Error();
    return handle;
  } catch (error) { await handle.close(); throw error; }
}

function requestText(provider: Provider, event: any) {
  const payload = event?.payload, content = event?.message?.content;
  let text: unknown;
  if (provider === 'codex') {
    if (event?.type !== 'event_msg') return;
    text = payload?.type === 'user_message' ? payload.message
      : payload?.type === 'item_completed' && payload.item?.type === 'UserMessage' ? contentText(payload.item.content) : undefined;
  } else {
    if (event?.type !== 'user' || isActivityContent(content) && content.toolResults) return;
    text = contentText(content);
    if (claudeNote(event, text)) return;
    if (typeof text === 'string') text = claudeSubmittedText(text);
  }
  // Clearing the screen says nothing about the work, and older files hold command output as a request.
  if (typeof text === 'string' && text.trim() && text !== '/clear' && !text.startsWith('<local-command-')) return text;
}

export const firstRequestBytes = 1024 * 1024;
/** The request and Claude's folder in one line of a conversation file, or nothing for any other line. */
export function conversationLine(provider: Provider, line: string) {
  const event = new ActivityJSONL(0, provider).write(line)[0]?.value, cwd = provider === 'claude' ? event?.cwd : undefined;
  return { request: requestText(provider, event), cwd: typeof cwd === 'string' ? cwd : undefined };
}
/** Returns undefined until the conversation holds a request, and null when its long opening has none. */
export async function firstRequest(provider: Provider, profile: string, path: string) {
  await transcriptPath(profile, path);
  const before = await lstat(path), handle = await openTranscript(path, before);
  try {
    const cursor: Cursor = { offset: 0, carry: Buffer.alloc(0), parser: new ActivityJSONL(0, provider) };
    const end = Math.min(before.size, firstRequestBytes);
    let request: string | undefined;
    while (request === undefined && cursor.offset < end)
      await readActivity(handle, cursor, Math.min(end, cursor.offset + 64 * 1024), event => { request ??= requestText(provider, event.value); });
    return request ?? (before.size > firstRequestBytes ? null : undefined);
  } finally { await handle.close(); }
}

/** The last rows that Claude added to a conversation after `from`, with undefined for one that cannot be read whole. */
async function lastClaudeRows(profile: string, path: string, from = 0) {
  await transcriptPath(profile, path);
  const before = await lstat(path), handle = await openTranscript(path, before);
  try {
    const start = Math.max(from, before.size - 64 * 1024), length = Math.max(0, before.size - start), { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, start);
    return buffer.toString('utf8', 0, bytesRead).split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return undefined; /* The row is cut off at the start or still being written. */ } });
  } finally { await handle.close(); }
}

/**
 * Where Claude continued this conversation when it moved to the background after `since`. Claude then adds only its own
 * records to the previous file, so a later request or reply shows that the user went back to it.
 */
export async function continuedClaudeConversation(profile: string, path: string, since: number) {
  const last = (await lastClaudeRows(profile, path)).filter(row => !row || ['continued-in', 'user', 'assistant'].includes(row.type)).at(-1), at = Date.parse(last?.timestamp);
  if (last?.type === 'continued-in' && typeof last.continuedInSessionId === 'string' && at >= since) return { nativeId: last.continuedInSessionId as string, at, copied: true };
}

export class SessionActivity {
  readonly terminal = new TerminalControl();
  /** The terminal width decides where Claude wraps a draft. */
  columns = 80;
  private line: string[] = [];
  private lineSize = 0;
  private understood = true;
  // A verified VKILL can resolve this, but cannot resolve unrelated editor state.
  private uncertainLine = false;
  private cursor = 0;
  private revision = 0;
  private acknowledgedRevision = 0;
  private lastCR = false;
  private modelMenu = false;
  private codexView?: 'await-status' | 'await-model' | 'status' | 'model' | 'leave-status' | 'leave-model';
  private viewTail = '';
  private escape = '';
  private escapeFromMenu = false;
  private escapedAt = -Infinity;
  // The list of earlier requests may be open from here until the next Enter.
  private escapedTwice = false;
  // Both CLIs ignore a single Esc in an empty editor while idle.
  private escapedIdle = false;
  private bracketedPaste = false;
  private pasteStart = 0;
  // Claude keeps one draft aside with Ctrl+S, only in memory. The next request or another Ctrl+S puts it back.
  private aside?: Draft;
  // A draft may be aside or in the editor unnoticed until this many more requests are recorded exactly as typed.
  private unproven?: { requests: number; revision: number };
  private pending: Submission[] = [];
  private path?: string;
  private turns = new Map<string, ActiveTurn>();
  private messages = new Map<string, number>();
  private messageBytes = 0;
  private messageFilter?: Uint8Array;
  private historyIndexed = false;
  private legacyActive = false;
  private legacyDepth = 0;
  private legacyTurn?: ActiveTurn;
  private claudeChain = new Map<string, ActiveTurn>();
  private title = '';
  private titleSettledAt?: number;
  /** The CLI has stopped for the user's approval or answer. */
  waiting = false;
  /** Why the last recorded request ended without an answer. */
  unfinished?: 'failed' | 'interrupted';
  // Codex signals a question before its dialog opens, and the editor takes the keys until then. While the dialog takes them,
  // every screen update ends with a hidden cursor. Only its notes field shows one.
  private question?: { at: number; open: boolean; notes: boolean; keys: Key[] };
  private lineNumber = 0;
  // Recent keys that would answer a Claude question, until the transcript shows whether they did.
  private answers: { at: number; line: number; glyphs: number }[] = [];
  private startedCalls = 0;
  // Requests that Claude holds until the current one allows them.
  private queued = 0;
  private queuedAt = 0;
  // Codex shows its current conversation in the title, cut to a unique prefix.
  thread?: string;
  threadAt = 0;
  /** The folder that Codex recorded with the last request. The header of a conversation keeps its first one. */
  folder?: string;
  private threadChecked = false;
  private osc = '';
  private control: 'text' | 'escape' | 'osc' | 'oscEscape' | 'discard' = 'text';
  private offset = 0;
  private carry: Buffer = Buffer.alloc(0);
  private parser: ActivityJSONL;
  private readback?: ActivityRead;
  private identity?: { dev: number; ino: number };
  private broken = false;
  private failedReads = 0;
  private caughtUp = false;
  private movedAt?: number;
  constructor(readonly provider: Provider, path?: string | null) {
    this.path = path ?? undefined;
    if (path) try { const stat = lstatSync(path); if (!stat.isFile()) throw new Error(); this.offset = stat.size; this.historyIndexed = !this.offset; this.identity = stat; } catch { this.broken = true; }
    this.parser = new ActivityJSONL(this.offset, this.provider);
  }
  // The same process now writes another conversation. Requests sent before the move stay in the
  // previous file, and rows that the new file already held are history.
  /** A copy also holds the requests that were still running, so those are read again from it. */
  follow(path: string, at: number, copied = false) {
    if (copied) for (const turn of this.turns.values()) at = Math.min(at, turn.at || at);
    const moved = monotonic(at), command = this.returning;
    this.pending = this.pending.filter(item => item.at > moved).map(item => ({ ...item, after: 0 }));
    if (command && command.at <= moved) this.returnDraft(command);
    this.turns.clear(); this.claudeChain.clear(); this.legacyActive = false; this.legacyDepth = 0; this.legacyTurn = undefined;
    this.messages.clear(); this.messageBytes = 0; this.messageFilter = undefined; this.historyIndexed = true;
    this.path = path; this.identity = undefined; this.readback = undefined; this.caughtUp = false; this.queued = 0; this.startedCalls = 0; this.answers = [];
    this.offset = 0; this.carry = Buffer.alloc(0); this.parser = new ActivityJSONL(0, this.provider); this.movedAt = at;
  }
  private insert(text: string) {
    this.revision += /[\ud800-\udbff]/.test(text) ? Array.from(text).length : text.length;
    this.lastCR = false;
    if (/[\ud800-\udfff]/u.test(text)) this.understood = false;
    if (this.lineSize + text.length > 50000) { text = text.slice(0, Math.max(0, 50000 - this.lineSize)); this.understood = false; }
    this.lineSize += text.length;
    if (folded(this.line[this.cursor - 1]) || folded(this.line[this.cursor])) {
      const added = glyphs(text); this.line.splice(this.cursor, 0, ...added); this.cursor += added.length;
    } else if (this.cursor === this.line.length) {
      const boundary = this.line.pop() ?? '';
      for (const glyph of glyphs(boundary + text)) this.line.push(glyph);
      this.cursor = this.line.length;
    } else {
      // Re-segment the neighbours of the edit. A regional indicator or ZWJ
      // can change further boundaries, so expand until a whole glyph is stable.
      const start = Math.max(0, this.cursor - 1);
      const prefix = (this.line[this.cursor - 1] ?? '') + text;
      const position = start + glyphs(prefix).length;
      let end = this.cursor + 1;
      let changed = glyphs(prefix + this.line[this.cursor]);
      while (end < this.line.length && changed.at(-1) !== this.line[end - 1]) {
        end = Math.min(this.line.length, end + (end - this.cursor));
        changed = glyphs(prefix + this.line.slice(this.cursor, end).join(''));
      }
      this.line.splice(start, end - start, ...changed);
      this.cursor = Math.min(this.line.length, position);
    }
  }
  private remove(start: number, count: number) {
    for (const glyph of this.line.splice(start, count)) this.lineSize -= glyph.length;
  }
  private backspace(codePoint: boolean) {
    if (!this.cursor) return;
    if (codePoint) {
      // Darwin's canonical IUTF8 erase can leave part of a single grapheme.
      const glyph = this.line[this.cursor - 1];
      const units = glyph.length > 1 && glyph.codePointAt(glyph.length - 2)! > 0xffff ? 2 : 1;
      if (glyph.length > units) {
        this.line[this.cursor - 1] = glyph.slice(0, -units);
        this.lineSize -= units;
        return;
      }
    }
    this.remove(--this.cursor, 1);
  }
  private clearLine() { this.line = []; this.lineSize = 0; this.cursor = 0; this.uncertainLine = false; }
  private placeDraft({ line, cursor }: Draft) { this.line = line; this.lineSize = line.join('').length; this.cursor = cursor; this.aside = undefined; }
  private loseDraft(requests = 2, revision = this.revision) { this.aside = undefined; this.unproven = { requests, revision }; }
  // A command puts the draft back when it ends, because it may open a dialog first.
  private get returning() { return this.aside && this.pending.find(item => item.returns === this.aside); }
  private returnDraft({ revision, returns }: Submission) {
    if (this.revision === revision) this.placeDraft({ line: returns!.line, cursor: returns!.line.length });
    else { this.aside = undefined; this.uncertainLine = true; }
  }
  private setAside() {
    const text = this.line.join(''), empty = !text.trim();
    const unknown = !this.understood || this.uncertainLine || this.modelMenu || this.unproven || this.returning;
    // `!` and `?` alone leave the editor empty. A question or approval ignores the key then, and stops the title.
    if (unknown || /^[!?]$/.test(text) || empty && this.aside && this.busy && !claudeWorking.test(this.title)) {
      this.understood = false; this.loseDraft();
    } else if (!empty) { this.aside = { line: this.line, cursor: this.cursor }; this.clearLine(); }
    else if (this.aside) this.placeDraft(this.aside);
  }
  // Claude shows a dimmed suggestion in its empty editor. Tab or → turns it into a draft. Codex has none.
  private takeSuggestion() { if (this.provider === 'claude') this.uncertainLine = true; }
  private foldPaste() {
    const text = this.line.slice(this.pasteStart, this.cursor).join(''), plain = text.replace(/\r\n?/g, '\n'), size = Array.from(plain).length;
    if (this.provider === 'codex' ? size <= 1000 : size <= 800 && plain.split('\n').length < 4) return;
    this.line.splice(this.pasteStart, this.cursor - this.pasteStart, text); this.cursor = this.pasteStart + 1;
  }
  // These keys act on one line of the draft. Claude counts every wrapped row as a line, and its prompt takes some columns.
  private editLine(key: 'start' | 'end' | 'killStart' | 'killEnd') {
    const breaks = (item = '\n') => !folded(item) && /^[\r\n]/.test(item);
    let start = this.cursor, end = this.cursor;
    while (!breaks(this.line[start - 1])) start--;
    while (!breaks(this.line[end])) end++;
    const cells = this.line.slice(start, end).reduce((sum, item) => sum + (/^[ -~]$/.test(item) ? 1 : folded(item) ? 40 : item === '\t' ? 8 : 2), 0);
    if (this.provider === 'claude' && cells > this.columns - 8) this.uncertainLine = true;
    if (key === 'start') this.cursor = start;
    else if (key === 'end') this.cursor = end;
    else if (key === 'killEnd') this.remove(this.cursor, Math.max(1, end - this.cursor));
    else {
      // At the start of a line the key joins it to the line before.
      const from = start < this.cursor ? start : Math.max(0, start - 1);
      this.remove(from, this.cursor - from); this.cursor = from;
    }
  }
  input(data: string, edit?: CanonicalEdit) {
    if (this.terminal.consume(data)) return;
    if (this.question?.open) {
      const at = performance.now();
      // The dialog took the earlier keys if they neither closed it nor changed the editor.
      if (!this.question.notes && this.terminal.frames) this.question.keys = this.question.keys.filter(key => at - key.at < codexRedrawDelay);
      this.question.keys.push({ data, edit, at, after: this.transcriptEnd() });
      return;
    }
    this.type({ data, edit, at: performance.now() });
  }
  private transcriptEnd() {
    try { return this.path ? statSync(this.path).size : this.offset; } catch { this.broken = true; return this.offset; }
  }
  private ask() {
    this.waiting = true;
    this.question = { open: !this.terminal.frames || this.terminal.frameHidesCursor, notes: false, keys: [], ...this.question, at: performance.now() };
  }
  private questionFrame() {
    const question = this.question!;
    if (this.terminal.frameHidesCursor) { question.open = true; question.notes = false; question.keys = []; return; }
    if (!question.open || question.notes) return;
    if (question.keys.at(-1)?.data === '\t') { question.notes = true; return; }
    const at = performance.now(), keys = question.keys.filter(key => at - key.at < codexRedrawDelay);
    this.question = undefined; this.waiting = false;
    // One key closed the dialog. With more than one, the rest may already be in the editor.
    if (keys.length > 1 || keys.some(key => !/^(?:.|\x1b[[O][\d;]*[~A-Za-z])$/su.test(key.data))) { this.revision++; this.understood = false; }
  }
  // Without screen updates, or in the notes field, only the transcript shows that the question ended.
  private questionEnded(time: number, turnEnded: boolean) {
    const question = this.question;
    if (!question || time < question.at || (question.open ? this.terminal.frames && !question.notes : !turnEnded)) return;
    this.question = undefined; this.waiting = false;
    const closing = question.notes ? /^[\r\x1b\x03]$/ : /^[\r\x1b\x03ypan\d]$/;
    const last = question.keys.reduce((found, key, index) => !(key.at > time) && closing.test(key.data) ? index : found, -1);
    for (const key of question.keys.slice(last + 1)) this.type(key);
  }
  private type({ data, edit, at, after }: Omit<Key, 'after'> & { after?: number }) {
    // Both CLIs treat Option+Enter as Ctrl+J.
    if (data === '\x1b\r') data = '\n';
    if (this.editorState === 'empty') this.lineNumber++;
    const line = this.lineNumber;
    if (edit && data.length === 1 && this.understood && !this.escape && !this.codexView && !this.modelMenu &&
        !this.bracketedPaste && this.cursor === this.line.length) {
      this.lastCR = false;
      this.revision++;
      if (edit === 'kill') this.clearLine();
      else if (edit === 'uncertain' || edit === 'byteErase' && /[^\x00-\x7f]$/.test(this.line.at(-1) ?? '')) this.uncertainLine = true;
      else if (!this.uncertainLine) this.backspace(true);
      return;
    }
    if (this.codexView && data) {
      if (data === '\t' || data === '\x1b[Z') return;
      const view = this.codexView;
      this.viewTail = '';
      if (view === 'status' || view === 'model') {
        if (/^\x1b(?:\[|O)[ABCD]$/.test(data)) return;
        if (view === 'model' && (data === '\r' || data === '\n')) { this.codexView = 'leave-model'; return; }
        this.codexView = data === '\x1b' ? view === 'model' ? 'leave-model' : 'leave-status' : undefined;
      } else this.codexView = undefined;
    }
    let index = 0;
    while (index < data.length) {
      const char = String.fromCodePoint(data.codePointAt(index)!);
      if (!this.escape && (char >= ' ' && char !== '\x7f' || this.bracketedPaste && ['\r', '\n', '\t'].includes(char))) {
        const start = index;
        do { index += String.fromCodePoint(data.codePointAt(index)!).length; }
        while (index < data.length && (data[index] >= ' ' && data[index] !== '\x7f' || this.bracketedPaste && ['\r', '\n', '\t'].includes(data[index])));
        this.insert(data.slice(start, index)); continue;
      }
      index += char.length;
      // CRLF is one submission, including when the transport splits the pair.
      if (char === '\n' && this.lastCR && !this.bracketedPaste) { this.lastCR = false; continue; }
      this.lastCR = char === '\r' && !this.bracketedPaste;
      this.revision++;

      if (this.escape) {
        if (this.escape === '\x1b' && char !== '[' && char !== 'O') { this.escape = ''; if (this.line.length || this.uncertainLine) this.understood = false; this.escapedTwice ||= char === '\x1b'; }
        else {
          this.escape += char;
          if (this.escape === '\x1b[' || this.escape === '\x1bO') continue;
          if (/^\x1b\[[0-9;]*$/.test(this.escape) && this.escape.length < 32) continue;
          if (this.escape === '\x1b[200~') { this.bracketedPaste = true; this.pasteStart = this.cursor; }
          else if (this.escape === '\x1b[201~') { this.bracketedPaste = false; this.foldPaste(); }
          else if (/^\x1b\[\d{1,4};\d{1,4}R$/.test(this.escape)) this.modelMenu ||= this.escapeFromMenu;
          else if (this.escapeFromMenu && /^\x1b(?:\[|O)[ABCD]$/.test(this.escape)) this.modelMenu = true;
          else if (!this.modelMenu) {
            const sequence = this.escape;
            if (/^\x1b(?:\[|O)D$/.test(sequence)) this.cursor = Math.max(0, this.cursor - 1);
            else if (/^\x1b(?:\[|O)C$/.test(sequence)) {
              this.cursor = Math.min(this.line.length, this.cursor + 1);
              if (!this.line.length && ![...this.turns.values()].some(turn => turn.openCalls)) this.takeSuggestion();
            }
            // In an empty editor ↑ only recalls an earlier request. ↓ can also move the keys away from the editor.
            else if (/^\x1b(?:\[|O)A$/.test(sequence) && !this.line.length) this.uncertainLine = true;
            else if (/^\x1b(?:\[|O)H$|^\x1b\[(?:1|7)~$/.test(sequence)) this.editLine('start');
            else if (/^\x1b(?:\[|O)F$|^\x1b\[(?:4|8)~$/.test(sequence)) this.editLine('end');
            else if (sequence === '\x1b[3~') this.remove(this.cursor, 1);
            // Shift+Tab changes the mode of both CLIs and leaves the draft as it was.
            else if (sequence !== '\x1b[Z' || this.provider === 'codex' && this.escapedTwice) this.understood = false;
          }
          this.escape = ''; continue;
        }
      }
      if (char === '\x7f' || char === '\b') {
        this.backspace(false);
        continue;
      }
      if (char === '\x1b') {
        this.escapeFromMenu = this.modelMenu;
        this.escapedIdle = this.editorState === 'empty' && !this.escapedTwice && !this.busy;
        if (this.modelMenu) { this.modelMenu = false; this.clearLine(); this.understood = true; }
        this.escape = char; if (index === data.length) this.escapedAt = at;
        continue;
      }
      if ((char === '\r' || char === '\n') && !this.bracketedPaste) {
        // Ctrl+J adds a line in both CLIs. In Claude, so does Enter after a backslash.
        if (char === '\n' || this.provider === 'claude' && this.understood && this.line[this.cursor - 1] === '\\') {
          if (char === '\r') this.backspace(false);
          this.insert('\n'); continue;
        }
        // Codex lists earlier requests after a second Esc, with a hidden cursor. Enter puts the chosen one into its editor.
        const rewound = this.provider === 'codex' && this.escapedTwice && this.terminal.frameHidesCursor;
        // Claude lists them too, asks what to restore and then puts the chosen one into its editor.
        const restoring = this.provider === 'claude' && this.escapedTwice && !this.line.length;
        this.escapedTwice = false;
        if (rewound) { this.clearLine(); this.uncertainLine = true; continue; }
        if (this.uncertainLine || restoring) this.understood = false;
        const command = this.line.join('');
        const submitted = this.provider === 'codex' ? codexSubmittedText(command) : command.trimEnd();
        if (this.provider === 'codex' && this.understood && !this.modelMenu && index === data.length) {
          if (command === '/status') this.codexView = 'await-status';
          else if (command === '/model') this.codexView = 'await-model';
        }
        // Only the key brings a shell command back.
        const aside = this.aside?.line[0] === '!' ? undefined : this.aside, returns = this.understood && submitted ? aside : undefined;
        if (this.modelMenu && !command) this.modelMenu = false;
        else if (!this.understood || returns || submitted && command !== '/model' && !localCommands[this.provider].has(command)) {
          this.pending.push({ after: after ?? this.transcriptEnd(), text: this.understood ? submitted : null, typed: submitted, idle: this.idle, revision: this.revision, at, line: this.lineNumber, returns }); this.modelMenu = false;
        }
        if (this.understood && command === '/model') this.modelMenu = true;
        this.unfinished = undefined;
        this.clearLine();
        if (aside && (!this.understood || /^[!?]$/.test(submitted))) this.loseDraft();
        else if (returns && !submitted.startsWith('/')) this.placeDraft({ line: returns.line, cursor: returns.line.length });
        this.understood = true; this.lineNumber++;
      } else if (!this.bracketedPaste && (char === '\x01' || char === '\x05')) {
        // Pressed again at the edge of a line, Codex moves on to the next one.
        if (this.provider === 'codex') this.cursor = Math.max(0, Math.min(this.line.length, this.cursor + (char === '\x01' ? -1 : 1)));
        this.editLine(char === '\x01' ? 'start' : 'end');
      } else if (!this.bracketedPaste && char === '\x15') this.editLine('killStart');
      else if (!this.bracketedPaste && char === '\x0b') this.editLine('killEnd');
      else if (!this.bracketedPaste && char === '\x13' && this.provider === 'claude') this.setAside();
      else if (char === '\x03' && this.understood && (this.line.length || this.uncertainLine || this.provider === 'claude' && !this.escapedTwice) && !this.bracketedPaste && !this.modelMenu && !this.busy) this.clearLine();
      else if (char === '\t' && this.understood && !this.line.length && !this.modelMenu && !this.escapedTwice) this.takeSuggestion();
      else if (!this.bracketedPaste && char === '\x17') {
        const start = this.cursor;
        while (this.cursor > 0 && blank(this.line[this.cursor - 1])) this.cursor--;
        while (this.cursor > 0 && !blank(this.line[this.cursor - 1])) this.cursor--;
        this.remove(this.cursor, start - this.cursor);
      } else if (char >= ' ' && char !== '\x7f') { this.revision--; this.insert(char); }
      else if (!this.modelMenu) this.understood = false;
    }
    if (this.titleSettledAt !== undefined && (data === '\r' && line !== this.lineNumber || /^\d$/.test(data) && /^\d+$/.test(this.line.join(''))))
      this.answers = [...this.answers.slice(-7), { at: performance.now(), line, glyphs: data === '\r' ? Infinity : this.line.length }];
  }
  // Claude gives numbers and Enter to its question only while the editor is empty, and records the outcome within moments.
  // Whatever was typed up to that key belongs to the question. An Enter that reached the editor instead queues a request.
  private answered(time: number) {
    const answer = this.answers.filter(key => key.at <= time && time - key.at <= claudeAnswerDelay).at(-1);
    if (!answer || answer.glyphs === Infinity && !(this.queuedAt < answer.at)) return;
    const { line, glyphs } = answer;
    this.answers = this.answers.filter(key => key.at > answer.at);
    for (const key of this.answers) if (key.line === line) key.glyphs -= glyphs;
    for (const item of this.pending) if (item.line === line && item.text !== null) item.text = item.text.slice(glyphs);
    const answers = this.pending.filter(item => item.line === line && (glyphs === Infinity || item.text === ''));
    this.pending = this.pending.filter(item => !answers.includes(item));
    // The answer was no request, so the draft is still aside.
    const kept = answers.find(item => item.returns);
    if (kept && this.revision === kept.revision) { this.clearLine(); this.aside = kept.returns; }
    else if (kept) { this.understood = false; this.loseDraft(); }
    if (line === this.lineNumber) { this.remove(0, glyphs); this.cursor = Math.max(0, this.cursor - glyphs); }
  }
  output(data: string) {
    const { frames } = this.terminal, requested = this.terminal.output(data);
    if (this.question && this.terminal.frames !== frames) this.questionFrame();
    const view = this.codexView;
    if (view && view !== 'status' && view !== 'model') {
      // Esc from the reasoning picker returns to the model picker. Only an
      // editor redraw with a visible cursor confirms that the overlay closed.
      const output = this.viewTail + data;
      const closing = view === 'leave-status' || view === 'leave-model';
      const model = view === 'await-model' || view === 'leave-model';
      const returned = closing && output.includes('\x1b[?25h\x1b[?2026l');
      const visible = model ? /Select Model and Effort|Select Reasoning Level/.test(output)
        : view === 'await-status' && output.includes('Session status');
      if (returned || visible) {
        if (closing && this.escape === '\x1b') this.escape = '';
        if (model) this.modelMenu = false;
        this.codexView = returned ? undefined : model ? 'model' : 'status';
        this.viewTail = '';
      } else this.viewTail = output.slice(1 - 'Select Model and Effort'.length);
    }
    if (this.control === 'text' && !data.endsWith('\x1b') && !data.includes('\x1b]')) return requested;
    for (const char of data) {
      if (this.control === 'text') { if (char === '\x1b') this.control = 'escape'; }
      else if (this.control === 'escape') { this.control = char === ']' ? 'osc' : 'text'; this.osc = ''; }
      else if (this.control === 'oscEscape') {
        if (char === '\\') this.finishTitle();
        else { this.control = 'discard'; this.title = ''; }
      } else if (char === '\x07') this.finishTitle();
      else if (char === '\x1b') this.control = 'oscEscape';
      else if (this.control === 'osc') {
        if (this.osc.length < 1024) this.osc += char;
        else { this.osc = ''; this.title = ''; this.control = 'discard'; }
      }
    }
    return requested;
  }
  private finishTitle() {
    if (this.control !== 'discard' && /^(0|2);/.test(this.osc)) {
      this.title = this.osc.slice(2);
      const codex = this.provider === 'codex' && /^(.*?) \| ([0-9a-f-]{8,36})(?:\.\.\.)?$/.exec(this.title);
      if (codex) {
        this.title = codex[1]; this.threadChecked = false;
        if (codex[2] !== this.thread) { this.thread = codex[2]; this.threadAt = Date.now(); }
      }
    }
    // Codex sends this only for the prompts requested at launch. `9;4;` reports progress instead.
    if (this.provider === 'codex' && /^9;(?!4;)/.test(this.osc)) this.ask();
    if (this.provider === 'claude') {
      this.titleSettledAt = this.title.startsWith('✳') ? this.titleSettledAt ?? performance.now() : undefined;
      if (this.titleSettledAt === undefined) this.waiting = false;
    }
    this.osc = ''; this.control = 'text';
  }
  // A new Codex conversation has no file before its first request. The same conversation continues in another file after
  // it goes back to an earlier request, so the file read so far lacks the next one. Look again only after a title change.
  // Requests typed while another conversation was open are missing from this file for that reason alone.
  movedThread(nativeId: string, ended = false, elsewhere = false) {
    if (!this.thread || this.threadChecked && !ended) return;
    let at = this.threadAt;
    if (!elsewhere && nativeId.startsWith(this.thread)) {
      const missing = this.caughtUp && this.pending.find(item => item.after >= this.offset);
      if (!missing) return;
      at = Math.floor(Date.now() - (performance.now() - missing.at)) - 1;
    }
    this.threadChecked = true;
    return { nativeId: this.thread, at };
  }
  /** The folder that Claude recorded in this conversation after the last regular check. */
  async relocated(profile: string, path: string) {
    const row = (await lastClaudeRows(profile, path, this.offset)).filter(item => item?.type === 'relocated').at(-1);
    return typeof row?.relocatedCwd === 'string' ? row.relocatedCwd as string : undefined;
  }
  get working() { return this.turns.size > 0 || this.legacyActive || (this.provider === 'codex' ? /^(Working|Thinking|Waiting)(?:$|\s)/ : claudeWorking).test(this.title); }
  // A single failure can meet the CLI while it replaces the file. The next poll settles it.
  get unreadable() { return this.failedReads > 1; }
  get busy() { return this.pending.length > 0 || this.working; }
  /** Codex states in its title that it takes input. A new conversation has no file to read before its first request. */
  get ready() { return this.provider !== 'codex' || this.title === 'Ready' && this.control === 'text'; }
  get idle() { return !this.working && !this.broken && this.caughtUp && this.ready; }
  get inputState(): 'empty' | 'draft' | 'unknown' {
    return this.unproven ? 'unknown' : this.aside && this.editorState === 'empty' ? 'draft' : this.editorState;
  }
  private get editorState(): 'empty' | 'draft' | 'unknown' {
    return this.obscured || this.uncertainLine ? 'unknown' : this.line.length ? 'draft' : 'empty';
  }
  private get obscured() {
    const escaping = this.escape && !(this.escape === '\x1b' && this.escapedIdle && performance.now() - this.escapedAt > escapeDelay);
    return !!this.question?.keys.length || !this.understood || !!escaping || this.bracketedPaste || this.modelMenu || !!this.codexView && this.codexView !== 'await-status';
  }
  /** Only the text of the editor is unknown, so Ctrl+C settles it. Before the CLI has a title, the key can end it instead. */
  get clearable() { return this.uncertainLine && !this.obscured && !this.unproven && !this.busy && !!this.title; }
  get safe() {
    if (this.inputState !== 'empty' || !this.idle || this.pending.length || !this.path || !this.identity) return false;
    try { const current = lstatSync(this.path); return current.isFile() && same(current, this.identity) && current.size === this.offset; }
    catch { return false; }
  }
  get inputRevision() { return this.revision; }
  acknowledgedAfter(revision: number) { return this.acknowledgedRevision > revision; }
  pendingAtExit(revision: number) {
    const submitted = this.pending.find(item => item.revision > revision);
    if (!submitted || !this.path || !this.identity) return;
    try {
      const file = lstatSync(this.path);
      if (file.isFile() && same(file, this.identity) && file.size > submitted.after) return { file, revision };
    } catch { /* No stable receipt to check. */ }
  }
  private confirmSubmission(turn?: ActiveTurn, start = 0, count = 1) {
    const settled = this.pending.splice(start, count), last = settled.pop()!, { revision, at } = last;
    this.acknowledgedRevision = Math.max(this.acknowledgedRevision, revision);
    if (turn) { turn.submittedAt = at; turn.text = last.text; }
    // An unrecorded Enter may not have sent anything, so this request may be the one that put the draft back.
    if (settled.some(item => item.returns)) {
      this.loseDraft(1, revision);
      if (this.revision === revision) this.clearLine(); else this.uncertainLine = true;
    } else if (last.returns && last.returns === this.aside) this.returnDraft(last);
  }
  private complete(turn?: ActiveTurn) {
    const pending = turn?.uncertain;
    if (pending && !pending.recoveryBlocked && this.pending.length === 1 && this.pending[0] === pending && pending.revision === this.revision) this.confirmSubmission();
  }
  private acknowledge(text: unknown, end: number, started?: number, turn?: ActiveTurn, typedAt = NaN) {
    const pending = this.pending[0];
    // Claude records queued requests, its own commands and requests delivered to a running tool out of order, so each row settles one entry.
    // A request recorded exactly as typed also shows that the editor held nothing else.
    const index = this.pending.findIndex((item, n) => (!n || this.provider === 'claude' || item.idle) && !!text && text === (item.text ?? item.typed) && end > item.after && (started === undefined || started > item.after));
    if (index >= 0) {
      // Both CLIs handle input in order. Taking this request straight from the editor with nothing queued means they are done with everything before it.
      const item = this.pending[index], direct = this.provider === 'codex' || !this.queued && item.at <= typedAt;
      if (direct && this.unproven && item.text !== null && item.revision > this.unproven.revision && !--this.unproven.requests) this.unproven = undefined;
      this.confirmSubmission(turn, direct ? 0 : index, direct ? index + 1 : 1);
    }
    else if (pending?.text === null && !pending.recoveryBlocked && this.pending.length === 1 && pending.revision === this.revision && (typeof text === 'string' && text.length > 0 || isActivityLongText(text)) && started !== undefined && started > pending.after && end >= started && turn) turn.uncertain = pending;
  }
  private receiptKey(event: any) {
    if (this.provider === 'claude') {
      const receipt = event?.type === 'user' ? !event.isMeta && !(isActivityContent(event.message?.content) && event.message.content.toolResults)
        : event?.type === 'system' ? ['local_command', 'informational'].includes(event.subtype) : event?.type === 'attachment' && event.attachment?.type === 'queued_command';
      if (receipt && typeof event.uuid === 'string') return `claude:${event.uuid}`;
    } else if (event?.type === 'event_msg') {
      const payload = event.payload;
      const id = payload?.type === 'user_message' ? payload.client_id : payload?.type === 'item_completed' && payload.item?.type === 'UserMessage' ? payload.item.client_id : undefined;
      if (typeof id === 'string' && id) return `client:${id}`;
    }
  }
  private filter(key: string, filter = this.messageFilter, add = false) {
    if (!filter) return false;
    const hash = createHash('sha256').update(key).digest();
    let present = true;
    for (let n = 0; n < 4; n++) {
      const bit = hash.readUInt32LE(n * 4) % (filter.length * 8), byte = bit >>> 3, mask = 1 << (bit & 7);
      present &&= !!(filter[byte] & mask);
      if (add) filter[byte] |= mask;
    }
    return present;
  }
  private remember(key: string, end: number) {
    if (!this.messages.has(key)) this.messageBytes += key.length * 2;
    this.messages.set(key, end); this.filter(key, this.messageFilter ??= new Uint8Array(messageFilterBytes), true);
  }
  private event(event: any, end: number, historical: Set<string>) {
    if (!event || typeof event !== 'object' || this.movedAt !== undefined && Date.parse(event.timestamp) < this.movedAt) return;
    const time = monotonic(Date.parse(event.timestamp));
    if (this.provider === 'codex') {
      const turnEnded = event.type === 'event_msg' && ['task_complete', 'turn_aborted'].includes(event.payload?.type);
      if (turnEnded || event.type === 'response_item' && /_output$/.test(event.payload?.type)) this.questionEnded(time, turnEnded);
      if (event.type === 'turn_context' && typeof event.payload?.cwd === 'string') this.folder = event.payload.cwd;
    }
    if (this.provider === 'codex' && event.type === 'event_msg') {
      const payload = event.payload, id = typeof payload?.turn_id === 'string' ? payload.turn_id : undefined;
      if (payload?.type === 'task_started') {
        this.unfinished = undefined;
        if (this.turns.size || this.legacyActive) for (const pending of this.pending) if (pending.text === null) pending.recoveryBlocked = true;
        if (id) { if (!this.turns.has(id)) this.turns.set(id, { start: end, accepted: false }); }
        else { this.legacyDepth++; this.legacyActive = true; this.legacyTurn = { start: end, accepted: false }; }
      }
      const activeCount = this.turns.size + this.legacyDepth;
      const turn = activeCount === 1 ? id ? this.turns.get(id) : this.legacyActive ? this.legacyTurn : this.turns.values().next().value : undefined;
      const legacy = payload?.type === 'user_message', modern = payload?.type === 'item_completed' && payload.item?.type === 'UserMessage';
      const clientId = legacy ? payload.client_id : modern ? payload.item.client_id : undefined;
      const key = typeof clientId === 'string' && clientId ? `client:${clientId}` : undefined;
      if (turn && !turn.accepted && (legacy || modern)) {
        turn.accepted = true;
        if ((!modern || key) && !isActivityLongText(clientId) && (!key || !this.messages.has(key) && !historical.has(key))) this.acknowledge(legacy ? payload.message : contentText(payload.item.content), end, turn.start, turn);
        else for (const pending of this.pending) if (pending.text === null) pending.recoveryBlocked = true;
      }
      if (['task_complete', 'turn_aborted'].includes(payload?.type)) {
        this.unfinished = payload.type === 'turn_aborted' ? 'interrupted' : payload.error ? 'failed' : undefined;
        if (id) { const completed = this.turns.get(id); if (this.turns.size === 1 && !this.legacyActive) this.complete(completed); this.turns.delete(id); }
        else if (!this.turns.size) { if (this.legacyDepth === 1) this.complete(this.legacyTurn); this.legacyDepth = Math.max(0, this.legacyDepth - 1); this.legacyActive = this.legacyDepth > 0; if (!this.legacyActive) this.legacyTurn = undefined; }
      }
    } else if (this.provider === 'claude') {
      if (event.type === 'queue-operation') {
        if (event.operation === 'enqueue') { this.queued++; this.queuedAt = time; }
        else this.queued = Math.max(0, this.queued - 1);
        return;
      }
      if (event.type === 'call-started') {
        this.startedCalls++;
        // A call that needs no approval starts before its own row is written.
        if ([...this.turns.values()].some(turn => turn.openCalls)) this.answered(time);
        return;
      }
      const uuid = typeof event.uuid === 'string' ? event.uuid : undefined;
      const parent = typeof event.parentUuid === 'string' ? event.parentUuid : undefined;
      const content = event.message?.content;
      const { toolCalls, toolResults } = isActivityContent(content) ? content : { toolCalls: 0, toolResults: 0 };
      const text = contentText(content);
      const interrupted = claudeInterrupted(event, text), note = claudeNote(event, text);
      const previous = parent ? this.claudeChain.get(parent) : undefined;
      const replayed = uuid !== undefined && (this.messages.has(`claude:${uuid}`) || historical.has(`claude:${uuid}`));
      if (event.type === 'user' && !note && !toolResults) {
        if (replayed) {
          for (const pending of this.pending) if (pending.text === null) pending.recoveryBlocked = true;
          return;
        }
        if (uuid) this.remember(`claude:${uuid}`, end);
        // A conversation is linear: a request cannot follow one that is still running, and Claude takes a typed one only while idle.
        for (const turn of event.promptSource === 'typed' ? new Set(this.turns.values()) : previous ? [previous] : []) this.finishClaude(turn);
        if (this.turns.size || this.legacyActive) for (const pending of this.pending) if (pending.text === null) pending.recoveryBlocked = true;
        this.unfinished = undefined;
        const turn: ActiveTurn = { start: end, accepted: true, at: Date.parse(event.timestamp) };
        if (uuid) { this.turns.set(uuid, turn); this.claudeChain.set(uuid, turn); }
        else { this.legacyDepth++; this.legacyActive = true; this.legacyTurn = turn; }
        if (!isActivityLongText(event.uuid)) this.acknowledge(claudeSubmittedText(text), end, uuid ? end : undefined, turn, event.promptSource === 'typed' ? time : undefined);
      } else {
        const command = event.type === 'system' && event.subtype === 'local_command';
        if (!replayed) {
          const unknown = event.type === 'system' && typeof event.content === 'string' && /^Unknown command: (\S+)/.exec(event.content)?.[1];
          if (command) this.acknowledge(claudeSubmittedText(event.content), end);
          else if (unknown) this.acknowledge(this.pending.find(item => item.text?.split(/\s/, 1)[0] === unknown)?.text, end);
          else if (event.type === 'attachment' && event.attachment?.type === 'queued_command') this.acknowledge(claudeSubmittedText(contentText(event.attachment.prompt)), end);
        }
        const turn = previous ?? (!this.turns.size && this.legacyActive ? this.legacyTurn : undefined);
        if (event.type === 'user' && !turn && !replayed && typeof text === 'string') this.acknowledge(claudeSubmittedText(text), end);
        if ((interrupted || command) && this.escape === '\x1b') this.escape = '';
        if (!turn) return;
        if (uuid) this.claudeChain.set(uuid, turn);
        if (event.type === 'assistant') turn.replied = true;
        turn.openCalls = Math.max(0, (turn.openCalls ?? 0) + (event.type === 'assistant' ? toolCalls : -toolResults));
        // Questions and refusals record a result without starting the call.
        if (toolResults > this.startedCalls) this.answered(time);
        this.startedCalls = Math.max(0, this.startedCalls - toolResults);
        if (interrupted || event.type === 'assistant' && (event.isApiErrorMessage || event.message?.stop_reason === 'end_turn') || event.type === 'system' && event.subtype === 'turn_duration') {
          this.unfinished = interrupted ? 'interrupted' : event.isApiErrorMessage ? 'failed' : undefined;
          this.finishClaude(turn);
        }
      }
    }
  }
  private finishClaude(turn: ActiveTurn) {
    this.startedCalls = 0;
    if (this.turns.size + this.legacyDepth === 1) this.complete(turn);
    for (const [id, active] of this.turns) if (active === turn) this.turns.delete(id);
    for (const [id, active] of this.claudeChain) if (active === turn) this.claudeChain.delete(id);
    if (turn === this.legacyTurn) { this.legacyDepth = Math.max(0, this.legacyDepth - 1); this.legacyActive = this.legacyDepth > 0; if (!this.legacyActive) this.legacyTurn = undefined; }
  }
  // Interrupting before the first reply withdraws a request without recording its end.
  // An approval prompt also settles the title, but its tool call is already a reply.
  private dropWithdrawn(settledAt: number) {
    for (const turn of [...this.turns.values()]) {
      const submittedAt = turn.submittedAt ?? turn.uncertain?.at;
      if (turn.replied || submittedAt === undefined || submittedAt >= settledAt) continue;
      this.unfinished = 'interrupted'; this.finishClaude(turn);
      // After Esc, Claude puts the request back into the editor if that was empty.
      if (this.escapedAt < submittedAt) continue;
      if (turn.text && this.escape === '\x1b' && !this.line.length) { this.escape = ''; this.insert(turn.text); } else this.uncertainLine = true;
    }
  }
  async read(profile: string, path: string, current: () => boolean, atExit?: Stats) {
    this.caughtUp = false;
    const settledAt = this.titleSettledAt !== undefined && performance.now() - this.titleSettledAt >= claudeReplyDelay ? this.titleSettledAt : undefined;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      const canonical = await transcriptPath(profile, path), before = await lstat(path);
      if (!before.isFile() || (this.identity && !same(this.identity, before)) || before.size < this.offset) throw new Error();
      if (atExit && (path !== this.path || !same(before, atExit) || before.size !== atExit.size || before.ctimeMs !== atExit.ctimeMs)) return;
      handle = await openTranscript(path, before);
      let budget = readBudget;
      let readback: ActivityRead | undefined = this.readback && {
        ...this.readback, historical: new Set(this.readback.historical),
        history: this.readback.history && { ...this.readback.history, parser: this.readback.history.parser.clone(), filter: this.readback.history.filter.slice() },
      };
      if (!readback) {
        const end = Math.min(before.size, this.offset + budget);
        const cursor = { offset: this.offset, carry: this.carry, parser: end === this.offset ? this.parser : this.parser.clone() };
        const events: ActivityEvent[] = [], keys = new Set<string>();
        if (cursor.offset < end) await readActivity(handle, cursor, end, event => {
          events.push(event);
          const key = this.receiptKey(event.value); if (key) keys.add(key);
        });
        budget -= cursor.offset - this.offset;
        readback = { ...cursor, events, keys, historical: new Set() };
        if (keys.size && (!this.historyIndexed || [...keys].some(key => !this.messages.has(key) && this.filter(key)))) {
          readback.history = {
            offset: 0, end: this.parser.lastLineEnd, carry: Buffer.alloc(0), parser: new ActivityJSONL(0, this.provider),
            filter: this.messageFilter?.slice() ?? new Uint8Array(messageFilterBytes),
          };
        }
      }
      if (before.size < readback.offset) throw new Error();
      const { history, keys, historical } = readback;
      if (history) {
        // A final check has no later poll to finish a partial replay proof.
        if (atExit && history.end - history.offset > budget) return;
        const end = Math.min(history.end, history.offset + budget);
        if (history.offset < end) await readActivity(handle, history, end, event => {
          const key = this.receiptKey(event.value);
          if (key) { this.filter(key, history.filter, true); if (keys.has(key)) historical.add(key); }
        });
      }
      const after = await lstat(path);
      if (!same(before, after) || after.size < before.size || after.isSymbolicLink() || await realpath(path) !== canonical) throw new Error();
      if (atExit && (after.size !== atExit.size || after.ctimeMs !== atExit.ctimeMs)) return;
      if (!current()) return;
      if (history && history.offset < history.end) { this.readback = readback; return; }
      const { offset, carry, parser, events } = readback;
      if (history) { this.messageFilter = history.filter; this.historyIndexed = true; }
      for (const event of events) {
        this.event(event.value, event.end, historical);
        const key = this.receiptKey(event.value); if (key) this.remember(key, event.end);
      }
      this.offset = offset; this.carry = carry; this.parser = parser; this.identity = before; this.readback = undefined;
      // Eviction only drops a cache entry; the consumed transcript remains the exact replay authority.
      while (this.messages.size > 4096 || this.messageBytes > 1024 * 1024) {
        const key = this.messages.keys().next().value!;
        this.messageBytes -= key.length * 2; this.messages.delete(key);
      }
      this.path = path;
      this.caughtUp = offset === after.size && !carry.length && parser.complete; this.broken = false; this.failedReads = 0;
      if (this.caughtUp && settledAt !== undefined) this.dropWithdrawn(settledAt);
      // A running tool keeps the title moving, so an unanswered call under a settled title needs the user.
      if (this.provider === 'claude' && this.caughtUp) this.waiting = settledAt !== undefined && this.titleSettledAt === settledAt
        && [...this.turns.values(), ...(this.legacyTurn ? [this.legacyTurn] : [])].some(turn => turn.openCalls);
    } catch { if (current()) { this.broken = true; this.failedReads++; } }
    finally { await handle?.close(); }
  }
}
