import { createHash } from 'node:crypto';
import { constants, lstatSync, statSync, type Stats } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { isAbsolute, relative, join } from 'node:path';
import { TerminalControl } from '../shared/terminal-control';
import type { Provider } from '../shared/types';
import { ActivityJSONL, activityText, isActivityContent, isActivityLongText, type ActivityEvent } from './session-activity-json';
import type { CanonicalEdit } from './terminal-line';

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const glyphs = (text: string) => /^[\x20-\x7e]*$/.test(text) ? text.split('') : Array.from(segmenter.segment(text), part => part.segment);
const same = (a: { dev: number; ino: number }, b: { dev: number; ino: number }) => a.dev === b.dev && a.ino === b.ino;
const inside = (root: string, path: string) => { const r = relative(root, path); return r !== '..' && !r.startsWith('../') && !isAbsolute(r); };
// Only commands with a verified local dispatch are exempt from submission protection.
const localCommands: Record<Provider, Set<string>> = {
  codex: new Set(['/status', '/diff', '/pwd', '/cwd', '/debug-config', '/hooks', '/rollout', '/ps']),
  claude: new Set(['/status', '/help', '/cost', '/context']),
};
const codexBoundarySpace = /^[\u0009-\u000d\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\u0009-\u000d\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g;
export function codexSubmittedText(text: string) { return text.replace(codexBoundarySpace, ''); }
type Submission = { after: number; text: string | null; revision: number; recoveryBlocked?: boolean };
type ActiveTurn = { start: number; accepted: boolean; uncertain?: Submission };
const readBudget = 8 * 1024 * 1024;
const messageFilterBytes = 64 * 1024;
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
    const decoded = activityText(bytes.subarray(0, prefix + bytesRead));
    cursor.carry = decoded.tail;
    for (const event of cursor.parser.write(decoded.text)) accept(event);
  }
}

export class SessionActivity {
  readonly terminal = new TerminalControl();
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
  private bracketedPaste = false;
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
  private osc = '';
  private control: 'text' | 'escape' | 'osc' | 'oscEscape' | 'discard' = 'text';
  private offset = 0;
  private carry: Buffer = Buffer.alloc(0);
  private parser: ActivityJSONL;
  private readback?: ActivityRead;
  private identity?: { dev: number; ino: number };
  private broken = false;
  private caughtUp = false;
  constructor(readonly provider: Provider, path?: string | null) {
    this.path = path ?? undefined;
    if (path) try { const stat = lstatSync(path); if (!stat.isFile()) throw new Error(); this.offset = stat.size; this.historyIndexed = !this.offset; this.identity = stat; } catch { this.broken = true; }
    this.parser = new ActivityJSONL(this.offset, this.provider);
  }
  private insert(text: string) {
    this.revision += /[\ud800-\udbff]/.test(text) ? Array.from(text).length : text.length;
    this.lastCR = false;
    if (/[\ud800-\udfff]/u.test(text)) this.understood = false;
    if (this.lineSize + text.length > 50000) { text = text.slice(0, Math.max(0, 50000 - this.lineSize)); this.understood = false; }
    this.lineSize += text.length;
    if (this.cursor === this.line.length) {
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
  input(data: string, edit?: CanonicalEdit) {
    if (this.terminal.consume(data)) return;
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
        if (this.escape === '\x1b' && char !== '[' && char !== 'O') { this.escape = ''; if (this.line.length) this.understood = false; }
        else {
          this.escape += char;
          if (this.escape === '\x1b[' || this.escape === '\x1bO') continue;
          if (/^\x1b\[[0-9;]*$/.test(this.escape) && this.escape.length < 32) continue;
          if (this.escape === '\x1b[200~') this.bracketedPaste = true;
          else if (this.escape === '\x1b[201~') this.bracketedPaste = false;
          else if (/^\x1b\[\d{1,4};\d{1,4}R$/.test(this.escape)) this.modelMenu ||= this.escapeFromMenu;
          else if (this.escapeFromMenu && /^\x1b(?:\[|O)[ABCD]$/.test(this.escape)) this.modelMenu = true;
          else if (!this.modelMenu) {
            const sequence = this.escape;
            if (/^\x1b(?:\[|O)D$/.test(sequence)) this.cursor = Math.max(0, this.cursor - 1);
            else if (/^\x1b(?:\[|O)C$/.test(sequence)) this.cursor = Math.min(this.line.length, this.cursor + 1);
            else if (/^\x1b(?:\[|O)H$|^\x1b\[(?:1|7)~$/.test(sequence)) this.cursor = 0;
            else if (/^\x1b(?:\[|O)F$|^\x1b\[(?:4|8)~$/.test(sequence)) this.cursor = this.line.length;
            else if (sequence === '\x1b[3~') this.remove(this.cursor, 1);
            else this.understood = false;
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
        if (this.modelMenu) { this.modelMenu = false; this.clearLine(); this.understood = true; }
        this.escape = char; continue;
      }
      if ((char === '\r' || char === '\n') && !this.bracketedPaste) {
        if (this.uncertainLine) this.understood = false;
        const command = this.line.join('');
        const submitted = this.provider === 'codex' ? codexSubmittedText(command) : command;
        if (this.provider === 'codex' && this.understood && !this.modelMenu && index === data.length) {
          if (command === '/status') this.codexView = 'await-status';
          else if (command === '/model') this.codexView = 'await-model';
        }
        if (this.modelMenu && !command) this.modelMenu = false;
        else if (this.understood && command === '/model') this.modelMenu = true;
        else if (!this.understood || ((this.provider === 'codex' ? submitted : command.trim()) && !localCommands[this.provider].has(command))) {
          let after = this.offset;
          try { if (this.path) after = statSync(this.path).size; } catch { this.broken = true; }
          this.pending.push({ after, text: this.understood ? submitted : null, revision: this.revision }); this.modelMenu = false;
        }
        this.clearLine(); this.understood = true;
      } else if (!this.bracketedPaste && char === '\x01') this.cursor = 0;
      else if (!this.bracketedPaste && char === '\x05') this.cursor = this.line.length;
      else if (!this.bracketedPaste && char === '\x15') { this.remove(0, this.cursor); this.cursor = 0; }
      else if (!this.bracketedPaste && char === '\x0b') this.remove(this.cursor, this.line.length - this.cursor);
      else if (!this.bracketedPaste && char === '\x17') {
        const start = this.cursor;
        while (this.cursor > 0 && /\s/u.test(this.line[this.cursor - 1])) this.cursor--;
        while (this.cursor > 0 && !/\s/u.test(this.line[this.cursor - 1])) this.cursor--;
        this.remove(this.cursor, start - this.cursor);
      } else if (char >= ' ' && char !== '\x7f') { this.revision--; this.insert(char); }
      else if (!this.modelMenu) this.understood = false;
    }
  }
  output(data: string) {
    const requested = this.terminal.output(data);
    if (this.provider !== 'codex') return requested;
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
    if (this.control !== 'discard' && /^(0|2);/.test(this.osc)) this.title = this.osc.slice(2);
    this.osc = ''; this.control = 'text';
  }
  get working() { return this.turns.size > 0 || this.legacyActive || (this.provider === 'codex' && /^(Working|Thinking|Waiting)(?:$|\s)/.test(this.title)); }
  get busy() { return this.pending.length > 0 || this.working; }
  get idle() { return !this.working && !this.broken && this.caughtUp && (this.provider !== 'codex' || this.title === 'Ready' && this.control === 'text'); }
  get inputState(): 'empty' | 'draft' | 'unknown' {
    if (!this.understood || this.uncertainLine || this.escape || this.bracketedPaste || this.modelMenu || this.codexView && this.codexView !== 'await-status') return 'unknown';
    return this.line.length ? 'draft' : 'empty';
  }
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
  private confirmSubmission() {
    this.acknowledgedRevision = this.pending.shift()!.revision;
  }
  private complete(turn?: ActiveTurn) {
    const pending = turn?.uncertain;
    if (pending && !pending.recoveryBlocked && this.pending.length === 1 && this.pending[0] === pending && pending.revision === this.revision) this.confirmSubmission();
  }
  private acknowledge(text: unknown, end: number, started?: number, turn?: ActiveTurn) {
    const pending = this.pending[0];
    if (pending && pending.text !== null && text === pending.text && end > pending.after && (started === undefined || started > pending.after)) this.confirmSubmission();
    else if (pending?.text === null && !pending.recoveryBlocked && this.pending.length === 1 && pending.revision === this.revision && (typeof text === 'string' && text.length > 0 || isActivityLongText(text)) && started !== undefined && started > pending.after && end >= started && turn) turn.uncertain = pending;
  }
  private text(content: unknown) {
    if (typeof content === 'string' || isActivityLongText(content)) return content;
    if (isActivityContent(content) && content.allText) return content.text ?? (content.nonempty ? { activityLongText: true } : '');
  }
  private receiptKey(event: any) {
    if (this.provider === 'claude') {
      if (event?.type === 'user' && !event.isMeta && !(isActivityContent(event.message?.content) && event.message.content.toolResult) && typeof event.uuid === 'string') return `claude:${event.uuid}`;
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
    if (!event || typeof event !== 'object') return;
    if (this.provider === 'codex' && event.type === 'event_msg') {
      const payload = event.payload, id = typeof payload?.turn_id === 'string' ? payload.turn_id : undefined;
      if (payload?.type === 'task_started') {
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
        if ((!modern || key) && !isActivityLongText(clientId) && (!key || !this.messages.has(key) && !historical.has(key))) this.acknowledge(legacy ? payload.message : this.text(payload.item.content), end, turn.start, turn);
        else for (const pending of this.pending) if (pending.text === null) pending.recoveryBlocked = true;
      }
      if (['task_complete', 'turn_aborted'].includes(payload?.type)) {
        if (id) { const completed = this.turns.get(id); if (this.turns.size === 1 && !this.legacyActive) this.complete(completed); this.turns.delete(id); }
        else if (!this.turns.size) { if (this.legacyDepth === 1) this.complete(this.legacyTurn); this.legacyDepth = Math.max(0, this.legacyDepth - 1); this.legacyActive = this.legacyDepth > 0; if (!this.legacyActive) this.legacyTurn = undefined; }
      }
    } else if (this.provider === 'claude') {
      const uuid = typeof event.uuid === 'string' ? event.uuid : undefined;
      const parent = typeof event.parentUuid === 'string' ? event.parentUuid : undefined;
      const content = event.message?.content;
      const toolResult = isActivityContent(content) && content.toolResult;
      if (event.type === 'user' && !event.isMeta && !toolResult) {
        if (uuid && (this.messages.has(`claude:${uuid}`) || historical.has(`claude:${uuid}`))) {
          for (const pending of this.pending) if (pending.text === null) pending.recoveryBlocked = true;
          return;
        }
        if (uuid) this.remember(`claude:${uuid}`, end);
        if (this.turns.size || this.legacyActive) for (const pending of this.pending) if (pending.text === null) pending.recoveryBlocked = true;
        const turn = { start: end, accepted: true };
        if (uuid) { this.turns.set(uuid, turn); this.claudeChain.set(uuid, turn); }
        else { this.legacyDepth++; this.legacyActive = true; this.legacyTurn = turn; }
        if (!isActivityLongText(event.uuid)) this.acknowledge(this.text(content), end, uuid ? end : undefined, turn);
      } else {
        const turn = (parent ? this.claudeChain.get(parent) : undefined) ?? (!this.turns.size && this.legacyActive ? this.legacyTurn : undefined);
        if (turn && uuid) this.claudeChain.set(uuid, turn);
        if (turn && ((event.type === 'assistant' && event.message?.stop_reason === 'end_turn') || (event.type === 'system' && event.subtype === 'turn_duration'))) {
          if (this.turns.size + this.legacyDepth === 1) this.complete(turn);
          for (const [id, active] of this.turns) if (active === turn) this.turns.delete(id);
          for (const [id, active] of this.claudeChain) if (active === turn) this.claudeChain.delete(id);
          if (turn === this.legacyTurn) { this.legacyDepth = Math.max(0, this.legacyDepth - 1); this.legacyActive = this.legacyDepth > 0; if (!this.legacyActive) this.legacyTurn = undefined; }
        }
      }
    }
  }
  async read(profile: string, path: string, current: () => boolean, atExit?: Stats) {
    this.caughtUp = false;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      const root = await realpath(profile), canonical = await realpath(path);
      if (!inside(root, canonical) || !inside(profile, path) || canonical !== join(root, relative(profile, path)) || await realpath(profile) !== root || (await lstat(path)).isSymbolicLink()) throw new Error();
      const before = await lstat(path);
      if (!before.isFile() || (this.identity && !same(this.identity, before)) || before.size < this.offset) throw new Error();
      if (atExit && (path !== this.path || !same(before, atExit) || before.size !== atExit.size || before.ctimeMs !== atExit.ctimeMs)) return;
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const opened = await handle.stat(); if (!opened.isFile() || !same(before, opened)) throw new Error();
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
        if (history.offset === history.end && (!history.parser.complete || history.carry.length)) throw new Error();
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
      this.caughtUp = offset === after.size && !carry.length && parser.complete; this.broken = false;
    } catch { if (current()) this.broken = true; }
    finally { await handle?.close(); }
  }
}
