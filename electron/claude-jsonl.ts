import { JsonlString, jsonlText, unsavedConversation } from './jsonl-string';

const malformed = () => new Error('Claude 대화 기록의 형식이 올바르지 않습니다. 원본은 변경하지 않았습니다. ‘이전 대화 열기’에서 다른 대화를 찾거나 새 작업을 시작하세요.');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The whole file was read and holds no message. */
export class EmptyClaudeConversation extends Error {}

type Context = { kind: 'object' | 'array'; phase: 'keyOrEnd' | 'key' | 'colon' | 'valueOrEnd' | 'value' | 'commaOrEnd'; root: boolean; key: string };
type Field = 'key' | 'type' | 'sessionId' | null;
type NumberPhase = 'sign' | 'zero' | 'integer' | 'fractionStart' | 'fraction' | 'exponentStart' | 'exponentSign' | 'exponent';

/** Keep only root metadata while validating arbitrarily large JSONL records.
 *  Like the official CLI, skip a row that its writer left unfinished. */
export class ClaudeJsonlScanner {
  private tail: Buffer = Buffer.alloc(0);
  private started = false;
  private readonly id: string;
  private contexts: Context[] = [];
  private root: 'value' | 'done' = 'value';
  private token: 'string' | 'number' | 'literal' | null = null;
  private field: Field = null;
  private readonly string = new JsonlString(4096, malformed);
  private number: NumberPhase = 'integer';
  private literal = '';
  private literalOffset = 0;
  private rowType: string | undefined;
  private rowSessionId: string | null | undefined;
  private ended = true;
  private found = false;
  private messages = false;
  private unfinished = false;
  private blankNonJsonWhitespace = false;
  private failure: Error | undefined;

  constructor(nativeId: string | null, private readonly requireConversation = true) {
    if (!nativeId || !uuid.test(nativeId)) throw new Error('Claude 대화 ID를 확인할 수 없습니다. ‘이전 대화 열기’에서 대화를 찾아 여세요.');
    this.id = nativeId.toLowerCase();
  }

  push(bytes: Buffer) {
    if (this.failure) return;
    let text: string;
    try { ({ text, tail: this.tail } = jsonlText(this.tail.length ? Buffer.concat([this.tail, bytes]) : bytes)); }
    catch { this.failure = new Error('Claude 대화 기록의 UTF-8 인코딩이 올바르지 않습니다. 원본은 변경하지 않았습니다. ‘이전 대화 열기’에서 다른 대화를 찾거나 새 작업을 시작하세요.'); return; }
    if (!this.started && text) { this.started = true; if (text[0] === '\uFEFF') text = text.slice(1); }
    try { this.scan(text); }
    catch (error) { this.failure = error as Error; }
  }

  private scan(value: string) {
    for (let offset = 0; offset < value.length; offset++) {
      this.ended = false;
      if (this.token === 'string') {
        offset = this.string.scan(value, offset);
        if (offset < 0) break;
      }
      const c = value[offset], code = value.charCodeAt(offset);
      if (c === '\n') {
        if (this.root === 'done') {
          if (this.rowSessionId !== undefined && (this.rowSessionId === null || this.rowSessionId.toLowerCase() !== this.id)) throw new Error('Claude 대화 파일과 세션 ID가 일치하지 않습니다.');
          if (this.rowType === 'user' || this.rowType === 'assistant') { this.messages = true; if (this.rowSessionId !== undefined) this.found = true; }
        } else if (this.contexts.length) this.unfinished = true;
        this.contexts = []; this.token = null; this.root = 'value';
        this.rowType = this.rowSessionId = undefined; this.blankNonJsonWhitespace = false; this.ended = true; continue;
      }
      if (this.token === 'string') {
        const parsed = this.string.value();
        if (this.field === 'key') {
          const context = this.contexts.at(-1)!;
          context.key = parsed ?? ''; context.phase = 'colon';
        } else {
          if (this.field === 'type') this.rowType = parsed;
          else if (this.field === 'sessionId') this.rowSessionId = parsed ?? null;
          this.completeValue();
        }
        this.token = null; continue;
      }
      if (this.token === 'literal') {
        if (c !== this.literal[this.literalOffset++]) throw malformed();
        if (this.literalOffset === this.literal.length) { this.token = null; this.completeValue(); }
        continue;
      }
      if (this.token === 'number') {
        const digit = code >= 48 && code <= 57;
        if (this.number === 'sign' && digit) { this.number = c === '0' ? 'zero' : 'integer'; continue; }
        if (this.number === 'integer' && digit || this.number === 'fraction' && digit || this.number === 'exponent' && digit) continue;
        if ((this.number === 'zero' || this.number === 'integer') && c === '.') { this.number = 'fractionStart'; continue; }
        if (this.number === 'fractionStart' && digit) { this.number = 'fraction'; continue; }
        if ((this.number === 'zero' || this.number === 'integer' || this.number === 'fraction') && (c === 'e' || c === 'E')) { this.number = 'exponentStart'; continue; }
        if (this.number === 'exponentStart' && (c === '+' || c === '-')) { this.number = 'exponentSign'; continue; }
        if ((this.number === 'exponentStart' || this.number === 'exponentSign') && digit) { this.number = 'exponent'; continue; }
        if (!['zero', 'integer', 'fraction', 'exponent'].includes(this.number) || !(c === '\r' || c === '\t' || c === ' ' || c === ',' || c === ']' || c === '}')) throw malformed();
        this.token = null; this.completeValue();
      }
      if (c === ' ' || c === '\t' || c === '\r') continue;
      const context = this.contexts.at(-1);
      if (!context && this.root === 'value' && !c.trim()) { this.blankNonJsonWhitespace = true; continue; }
      if (this.blankNonJsonWhitespace) throw malformed();
      if (context?.phase === 'colon') { if (c !== ':') throw malformed(); context.phase = 'value'; continue; }
      if (context?.phase === 'commaOrEnd') {
        if (c === ',') { context.phase = context.kind === 'object' ? 'key' : 'value'; continue; }
        if (c === (context.kind === 'object' ? '}' : ']')) { this.contexts.pop(); this.completeValue(); continue; }
        throw malformed();
      }
      if (context?.kind === 'object' && (context.phase === 'keyOrEnd' || context.phase === 'key')) {
        if (c === '}' && context.phase === 'keyOrEnd') { this.contexts.pop(); this.completeValue(); continue; }
        if (c !== '"') throw malformed();
        this.startString('key', context.root); continue;
      }
      if (context?.kind === 'array' && context.phase === 'valueOrEnd' && c === ']') { this.contexts.pop(); this.completeValue(); continue; }
      if (!context && this.root !== 'value') throw malformed();
      if (!context && c !== '{') throw malformed();
      const field = context?.root ? context.key === 'type' ? 'type' : context.key === 'sessionId' ? 'sessionId' : null : null;
      if (field === 'type') this.rowType = undefined;
      else if (field === 'sessionId') this.rowSessionId = null;
      if (c === '{' || c === '[') {
        this.contexts.push({ kind: c === '{' ? 'object' : 'array', phase: c === '{' ? 'keyOrEnd' : 'valueOrEnd', root: !context, key: '' }); continue;
      }
      if (c === '"') { this.startString(field, field !== null); continue; }
      if (c === 't' || c === 'f' || c === 'n') { this.token = 'literal'; this.literal = c === 't' ? 'true' : c === 'f' ? 'false' : 'null'; this.literalOffset = 1; continue; }
      if (c === '-' || code >= 48 && code <= 57) { this.token = 'number'; this.number = c === '-' ? 'sign' : c === '0' ? 'zero' : 'integer'; continue; }
      throw malformed();
    }
  }

  finish() {
    if (this.tail.length || !this.ended) this.push(Buffer.from('\n'));
    if (this.failure) throw this.failure;
    if (!this.requireConversation || this.found) return;
    if (this.messages) throw new Error('Claude 대화 기록에서 해당 세션을 확인하지 못했습니다.');
    if (this.unfinished) throw new Error(unsavedConversation);
    throw new EmptyClaudeConversation('아직 메시지를 보내지 않아 이어갈 대화가 없습니다. 첫 메시지를 보낸 뒤 다시 시도하거나 새 작업에서 계정을 골라 시작하세요.');
  }

  private startString(field: Field, capture: boolean) { this.token = 'string'; this.field = field; this.string.start(capture); }
  private completeValue() { const context = this.contexts.at(-1); if (context) context.phase = 'commaOrEnd'; else this.root = 'done'; }
}
