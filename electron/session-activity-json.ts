import type { Provider } from '../shared/types';

type Selection = true | { [key: string]: Selection } | [Selection];
const textContent: Selection = [{ type: true, text: true }];
const selection: Selection = {
  type: true, uuid: true, parentUuid: true, timestamp: true, isMeta: true, subtype: true,
  isApiErrorMessage: true, isCompactSummary: true, rowSource: true, turnOrigin: true, promptSource: true, operation: true, content: true,
  attachment: { type: true, prompt: textContent },
  message: { content: textContent, stop_reason: true },
  // An empty selection keeps only that the error is present, not its text.
  payload: { type: true, cwd: true, turn_id: true, client_id: true, message: true, error: {}, item: { type: true, client_id: true, content: textContent } },
};
type Frame = { kind: 'object' | 'array'; state: 'key' | 'colon' | 'value' | 'comma'; empty: boolean; selection?: Selection; key?: string; value?: any; };
type Token = { kind: 'string'; key: boolean; capture: boolean; raw?: string; escape: boolean; unicode: number } |
  { kind: 'number'; raw?: string; state: 'minus' | 'zero' | 'integer' | 'dot' | 'fraction' | 'exponent' | 'sign' | 'digits' } |
  { kind: 'literal'; value: string; offset: number };
export type ActivityEvent = { value: any; end: number };
export type ActivityLongText = { activityLongText: true };
type ActivityContent = { activityContent: true; allText: boolean; nonempty: boolean; toolCalls: number; toolResults: number; text?: string };
export function isActivityLongText(value: unknown): value is ActivityLongText { return !!value && typeof value === 'object' && (value as ActivityLongText).activityLongText === true; }
export function isActivityContent(value: unknown): value is ActivityContent { return !!value && typeof value === 'object' && (value as ActivityContent).activityContent === true; }

// Retain activity fields while validating every byte of ignored tool payloads.
export class ActivityJSONL {
  private frames: Frame[] = [];
  private token?: Token;
  private root?: any;
  private hasRoot = false;
  private blankNonJsonWhitespace = false;
  private position: number;
  lastLineEnd: number;
  constructor(offset = 0, private readonly provider?: Provider) { this.position = this.lastLineEnd = offset; }
  clone() {
    const copy = new ActivityJSONL(this.position, this.provider);
    copy.blankNonJsonWhitespace = this.blankNonJsonWhitespace;
    copy.lastLineEnd = this.lastLineEnd; copy.hasRoot = this.hasRoot;
    copy.root = structuredClone(this.root);
    copy.frames = this.frames.map(frame => ({ ...frame, value: structuredClone(frame.value) }));
    copy.token = this.token && { ...this.token };
    return copy;
  }
  get complete() { return this.position === this.lastLineEnd; }
  private selected(): Selection | undefined {
    const frame = this.frames.at(-1);
    if (!frame) return selection;
    if (frame.kind === 'array') return Array.isArray(frame.selection) ? frame.selection[0] : undefined;
    return frame.selection && frame.selection !== true && !Array.isArray(frame.selection) && frame.key !== undefined && Object.hasOwn(frame.selection, frame.key) ? frame.selection[frame.key] : undefined;
  }
  private accept(value: any) {
    const frame = this.frames.at(-1);
    if (!frame) { if (this.hasRoot) throw new Error('Multiple activity values'); this.root = value; this.hasRoot = true; return; }
    if (frame.state !== 'value') throw new Error('Unexpected activity value');
    if (frame.kind === 'array') {
      if (isActivityContent(frame.value)) {
        const summary = frame.value, text = value?.type === 'text' ? value.text : undefined;
        if (value?.type === 'tool_use') summary.toolCalls++;
        else if (value?.type === 'tool_result') summary.toolResults++;
        summary.allText &&= typeof text === 'string' || isActivityLongText(text);
        summary.nonempty ||= typeof text === 'string' && text.length > 0 || isActivityLongText(text);
        summary.text = summary.allText && typeof text === 'string' && summary.text !== undefined && summary.text.length + text.length <= 50000 ? summary.text + text : undefined;
      }
    } else if (frame.value && frame.key !== undefined && this.selected()) frame.value[frame.key] = value;
    frame.state = 'comma'; frame.empty = false;
  }
  write(text: string) {
    const events: ActivityEvent[] = [];
    let i = 0;
    if (this.position === 0 && text.startsWith('\uFEFF')) { this.position += 3; i++; }
    while (i < text.length) {
      const char = text[i];
      if (this.token?.kind === 'string') {
        const token = this.token;
        if (token.unicode) {
          if (!/[\da-f]/i.test(char)) throw new Error('Invalid activity escape');
          if (token.raw !== undefined) token.raw = token.raw.length < 300002 ? token.raw + char : undefined;
          token.unicode--; i++; this.position++; continue;
        }
        if (token.escape) {
          if (!'"\\/bfnrtu'.includes(char)) throw new Error('Invalid activity escape');
          if (token.raw !== undefined) token.raw = token.raw.length < 300002 ? token.raw + char : undefined;
          token.escape = false; if (char === 'u') token.unicode = 4;
          i++; this.position++; continue;
        }
        const special = /["\\\x00-\x1f]/g; special.lastIndex = i;
        const match = special.exec(text), end = match?.index ?? text.length;
        const part = text.slice(i, end);
        if (token.raw !== undefined) token.raw = token.raw.length + part.length <= 300002 ? token.raw + part : undefined;
        this.position += Buffer.byteLength(part); i = end;
        if (!match) continue;
        const control = text[i++]; this.position++;
        if (control < ' ') throw new Error('Control character in activity string');
        if (token.raw !== undefined) token.raw += control;
        if (control === '\\') { token.escape = true; continue; }
        let value = token.raw === undefined ? token.capture && !token.key ? { activityLongText: true } : undefined : JSON.parse(token.raw);
        if (typeof value === 'string' && value.length > (token.key ? 128 : 50000)) value = token.key ? undefined : { activityLongText: true };
        this.token = undefined;
        if (token.key) { const frame = this.frames.at(-1)!; frame.key = value; frame.state = 'colon'; }
        else this.accept(value);
        continue;
      }
      if (this.token?.kind === 'literal') {
        const token = this.token;
        if (char !== token.value[token.offset++]) throw new Error('Invalid activity literal');
        i++; this.position++;
        if (token.offset === token.value.length) { this.token = undefined; this.accept(token.value === 'null' ? null : token.value === 'true'); }
        continue;
      }
      if (this.token?.kind === 'number') {
        const token = this.token, digit = char >= '0' && char <= '9';
        if (token.state === 'minus' && digit) token.state = char === '0' ? 'zero' : 'integer';
        else if (token.state === 'integer' && digit || token.state === 'fraction' && digit || token.state === 'digits' && digit) { /* continue the number */ }
        else if ((token.state === 'zero' || token.state === 'integer') && char === '.') token.state = 'dot';
        else if (token.state === 'dot' && digit) token.state = 'fraction';
        else if (['zero', 'integer', 'fraction'].includes(token.state) && /e/i.test(char)) token.state = 'exponent';
        else if (token.state === 'exponent' && (char === '+' || char === '-')) token.state = 'sign';
        else if ((token.state === 'exponent' || token.state === 'sign') && digit) token.state = 'digits';
        else {
          if (!['zero', 'integer', 'fraction', 'digits'].includes(token.state)) throw new Error('Invalid activity number');
          this.token = undefined; this.accept(token.raw === undefined ? 1 : Number(token.raw)); continue;
        }
        if (token.raw !== undefined) token.raw = token.raw.length < 128 ? token.raw + char : undefined;
        i++; this.position++; continue;
      }
      if (char === '\n') {
        if (this.frames.length || this.provider !== 'claude' && !this.hasRoot && this.position !== this.lastLineEnd) throw new Error('Incomplete activity line');
        i++; this.position++; this.lastLineEnd = this.position;
        if (this.hasRoot) events.push({ value: this.root, end: this.position });
        this.hasRoot = false; this.root = undefined; this.blankNonJsonWhitespace = false; continue;
      }
      if (char === ' ' || char === '\t' || char === '\r') { i++; this.position++; continue; }
      const frame = this.frames.at(-1);
      if (this.provider === 'claude' && !frame && !this.hasRoot && !char.trim()) {
        this.blankNonJsonWhitespace = true; this.position += Buffer.byteLength(char); i++; continue;
      }
      if (this.blankNonJsonWhitespace) throw new Error('Non-JSON whitespace before an activity record');
      if (char === '}' || char === ']') {
        if (!frame || (char === '}') !== (frame.kind === 'object') || frame.state !== 'comma' && !(frame.empty && frame.state === (frame.kind === 'object' ? 'key' : 'value'))) throw new Error('Invalid activity container');
        this.frames.pop(); this.accept(frame.value); i++; this.position++; continue;
      }
      if (frame?.state === 'comma') {
        if (char !== ',') throw new Error('Missing activity comma');
        frame.state = frame.kind === 'object' ? 'key' : 'value'; i++; this.position++; continue;
      }
      if (frame?.state === 'colon') {
        if (char !== ':') throw new Error('Missing activity colon');
        frame.state = 'value'; i++; this.position++; continue;
      }
      if (frame?.state === 'key' && char !== '"' || !frame && this.hasRoot) throw new Error('Invalid activity value');
      if (char === '"') {
        const key = frame?.state === 'key', capture = key || !!this.selected();
        this.token = { kind: 'string', key, capture, raw: capture ? '"' : undefined, escape: false, unicode: 0 };
      }
      else if (char === '{' || char === '[') {
        if (this.frames.length >= 256) throw new Error('Activity nesting is too deep');
        const selected = this.selected(), object = char === '{';
        const value = selected ? object ? {} : Array.isArray(selected) ? { activityContent: true, allText: true, nonempty: false, toolCalls: 0, toolResults: 0, text: '' } : [] : undefined;
        this.frames.push({ kind: object ? 'object' : 'array', state: object ? 'key' : 'value', empty: true, selection: selected, value });
      } else if ('tfn'.includes(char)) this.token = { kind: 'literal', value: char === 't' ? 'true' : char === 'f' ? 'false' : 'null', offset: 1 };
      else if (char === '-' || char >= '0' && char <= '9') this.token = { kind: 'number', raw: char, state: char === '-' ? 'minus' : char === '0' ? 'zero' : 'integer' };
      else throw new Error('Invalid activity token');
      i++; this.position++;
    }
    return events;
  }
}

export function activityText(buffer: Buffer) {
  let end = buffer.length;
  for (let start = Math.max(0, end - 3); start < end; start++) {
    const byte = buffer[start], length = byte >= 0xc2 && byte <= 0xdf ? 2 : byte >= 0xe0 && byte <= 0xef ? 3 : byte >= 0xf0 && byte <= 0xf4 ? 4 : 0;
    if (length && start + length > end) { end = start; break; }
  }
  return { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, end)), tail: Buffer.from(buffer.subarray(end)) };
}
