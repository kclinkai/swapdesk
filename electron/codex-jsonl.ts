import { iso } from 'zod';
import { JsonlString, jsonlText } from './jsonl-string';

const malformed = () => new Error('Codex 대화 기록의 형식이 올바르지 않습니다. 원본은 변경하지 않았습니다. ‘이전 대화 열기’에서 다른 대화를 찾거나 새 작업을 시작하세요.');

type Context = { kind: 'object' | 'array'; phase: 'keyOrEnd' | 'key' | 'colon' | 'valueOrEnd' | 'value' | 'commaOrEnd'; path: 'root' | 'payload' | 'base' | 'relation' | 'other'; key: string; target?: Record<string, unknown>; keys?: Set<string> };
type Field = 'key' | 'type' | 'timestamp' | 'payloadType' | null;
type NumberPhase = 'sign' | 'zero' | 'integer' | 'fractionStart' | 'fraction' | 'exponentStart' | 'exponentSign' | 'exponent';
const eventTime = iso.datetime({ offset: true });
const maxDepth = 64;
const agePrefix = /^\{"timestamp":"([0-9TZ:.+-]{1,64})","type":"([A-Za-z0-9_]{1,64})","payload":(?=\{)/;
const ageDelimiters = /[{}\[\]]/g;

// Only a complete, small record with these exact root keys can use the native
// parser. Parsing the payload alone keeps extra or duplicate root keys visible.
function compactAgeRow(text: string, start: number) {
  const window = text.slice(start, start + 4096);
  const end = window.indexOf('\n');
  if (end < 0 || window[end - 1] !== '}' || window[end - 2] !== '}') return;
  const prefix = agePrefix.exec(window);
  if (!prefix) return;
  const payload = window.slice(prefix[0].length, end - 1);
  // Even quoted openers count towards the depth bound. Stop probing complex
  // payloads early. A closing delimiter before the end can signal another root key.
  ageDelimiters.lastIndex = 0;
  let containers = 1, depth = 0;
  while (ageDelimiters.test(payload)) {
    const c = payload[ageDelimiters.lastIndex - 1];
    if (c === '{' || c === '[') {
      if (++containers > Math.min(16, maxDepth)) return;
      depth++;
    } else if (--depth === 0 && ageDelimiters.lastIndex < payload.length) return;
  }
  try { JSON.parse(payload); } catch { return; }
  return { timestamp: prefix[1], type: prefix[2], end: start + end };
}

export function codexEventTime(timestamp: unknown) {
  if (typeof timestamp !== 'string' || !eventTime.safeParse(timestamp).success) return;
  const at = Date.parse(timestamp);
  if (!Number.isFinite(at) || at <= 0) return;
  // Date.parse truncates fractions. A positive remainder is past an equal millisecond cutoff.
  return at + (/\.\d{3}0*[1-9]/.test(timestamp) ? 1 : 0);
}

const metadataKeys = {
  root: new Set(['type', 'timestamp', 'payload']),
  payload: new Set(['id', 'cwd', 'source', 'originator', 'history_mode', 'history_base']),
  base: new Set(['thread_id', 'end_ordinal_exclusive', 'end_byte_offset']),
  relation: new Set<string>(),
};

export function codexRelationName(key: string) {
  const name = key.replace(/_/g, '').toLowerCase();
  if (/^(?:source|subagent|id|historybase)$|(?:thread|session)id$|^(?:threadspawn|parent|fork|attached|sidechat)/.test(name)) return name;
}

/** Validate JSONL without retaining its rows, including large tool-result strings.
 *  Like the official CLI, skip a row that its writer left unfinished. The modes that decide on deletion refuse it. */
export class CodexJsonlScanner {
  private tail: Buffer = Buffer.alloc(0);
  private contexts: Context[] = [];
  private root: 'value' | 'done' = 'value';
  private token: 'string' | 'number' | 'literal' | null = null;
  private field: Field = null;
  private readonly string = new JsonlString(6 * 4096 + 2, malformed);
  private number: NumberPhase = 'integer';
  private literal = '';
  private literalOffset = 0;
  private rowType: string | undefined;
  private rowTimestamp: string | undefined;
  private payloadType: string | undefined;
  private ended = true;
  private readonly row: Record<string, unknown> = {};
  private valueTarget?: { target: Record<string, unknown>; key: string };
  private numberText = '';
  firstRow?: Record<string, unknown>;
  timestamp: string | null = null;
  latestEventAt = 0;
  private retained = 0;

  // Inventory reads one row. Bound its duplicate-key sets and retained
  // descriptors independently of the length of skipped instruction strings.
  constructor(private readonly mode?: 'inventory' | 'age') {}

  push(bytes: Buffer) {
    let text: string;
    try { ({ text, tail: this.tail } = jsonlText(this.tail.length ? Buffer.concat([this.tail, bytes]) : bytes)); } catch { throw malformed(); }
    this.scan(text);
  }

  private scan(value: string) {
    for (let offset = 0; offset < value.length; offset++) {
      this.ended = false;
      if (this.token === 'string') {
        offset = this.string.scan(value, offset);
        if (offset < 0) break;
      }
      const c = value[offset], code = value.charCodeAt(offset);
      if (c === '\n') { this.endRow(); continue; }
      if (this.token === 'string') {
        const parsed = this.string.value();
        if (this.field === 'key') {
          const context = this.contexts.at(-1)!;
          if (this.mode === 'inventory' || this.mode === 'age' && context.path === 'root') {
            const keys = context.keys ??= new Set();
            if (parsed === undefined || parsed.length > 256 || keys.size >= 256 || keys.has(parsed)) throw malformed();
            keys.add(parsed);
          }
          context.key = parsed ?? ''; context.phase = 'colon';
        } else {
          if (this.mode && this.valueTarget && parsed === undefined) throw malformed();
          this.captureValue(parsed ?? '\u0000');
          if (this.field === 'type') this.rowType = parsed ?? '\u0000';
          else if (this.field === 'timestamp') this.rowTimestamp = parsed;
          else if (this.field === 'payloadType') this.payloadType = parsed;
          this.completeValue();
        }
        this.token = null; continue;
      }
      if (this.token === 'literal') {
        if (c !== this.literal[this.literalOffset++]) throw malformed();
        if (this.literalOffset === this.literal.length) { this.captureValue(JSON.parse(this.literal)); this.token = null; this.completeValue(); }
        continue;
      }
      if (this.token === 'number') {
        if (this.valueTarget && /[0-9eE+.-]/.test(c)) this.numberText = this.numberText.length < 4096 ? this.numberText + c : 'Infinity';
        const digit = code >= 48 && code <= 57;
        if (this.number === 'sign' && digit) { this.number = c === '0' ? 'zero' : 'integer'; continue; }
        if (this.number === 'integer' && digit || this.number === 'fraction' && digit || this.number === 'exponent' && digit) continue;
        if ((this.number === 'zero' || this.number === 'integer') && c === '.') { this.number = 'fractionStart'; continue; }
        if (this.number === 'fractionStart' && digit) { this.number = 'fraction'; continue; }
        if ((this.number === 'zero' || this.number === 'integer' || this.number === 'fraction') && (c === 'e' || c === 'E')) { this.number = 'exponentStart'; continue; }
        if (this.number === 'exponentStart' && (c === '+' || c === '-')) { this.number = 'exponentSign'; continue; }
        if ((this.number === 'exponentStart' || this.number === 'exponentSign') && digit) { this.number = 'exponent'; continue; }
        if (!['zero', 'integer', 'fraction', 'exponent'].includes(this.number) || !(c === '\r' || c === '\t' || c === ' ' || c === ',' || c === ']' || c === '}')) throw malformed();
        this.captureValue(Number(this.numberText)); this.token = null; this.completeValue();
      }
      if (c === ' ' || c === '\t' || c === '\r') continue;
      const context = this.contexts.at(-1);
      if (context?.phase === 'colon') { if (c !== ':') throw malformed(); context.phase = 'value'; continue; }
      if (context?.phase === 'commaOrEnd') {
        if (c === ',') { context.phase = context.kind === 'object' ? 'key' : 'value'; continue; }
        if (c === (context.kind === 'object' ? '}' : ']')) { this.contexts.pop(); this.completeValue(); continue; }
        throw malformed();
      }
      if (context?.kind === 'object' && (context.phase === 'keyOrEnd' || context.phase === 'key')) {
        if (c === '}' && context.phase === 'keyOrEnd') { this.contexts.pop(); this.completeValue(); continue; }
        if (c !== '"') throw malformed();
        this.startString('key', context.path !== 'other' || this.mode === 'inventory'); continue;
      }
      if (context?.kind === 'array' && context.phase === 'valueOrEnd' && c === ']') { this.contexts.pop(); this.completeValue(); continue; }
      if (!context && this.root !== 'value') throw malformed();
      if (!context && c !== '{') throw malformed();
      if (!context && this.mode === 'age') {
        const row = compactAgeRow(value, offset);
        if (row) {
          this.rowTimestamp = row.timestamp; this.rowType = row.type;
          // Process LF normally so every timestamp gets the same validation and rounding.
          this.completeValue(); offset = row.end - 1; continue;
        }
      }
      const relation = this.mode === 'inventory' && (context?.path === 'payload' || context?.path === 'relation') && codexRelationName(context.key);
      this.valueTarget = context?.target && context.path !== 'other' && (metadataKeys[context.path].has(context.key) ||
        relation || this.mode === 'inventory' && context.path === 'payload' &&
        (context.key === 'timestamp' || context.key === 'subagent_history_start_ordinal')) ? { target: context.target, key: context.key } : undefined;
      if (this.mode && this.valueTarget && ++this.retained > 256) throw malformed();
      const field = context?.path === 'root' ? context.key === 'type' ? 'type' : context.key === 'timestamp' ? 'timestamp' : null : context?.path === 'payload' && context.key === 'type' ? 'payloadType' : null;
      if (field === 'type') this.rowType = undefined;
      else if (field === 'timestamp') this.rowTimestamp = undefined;
      else if (field === 'payloadType') this.payloadType = undefined;
      if (context?.path === 'root' && context.key === 'payload') this.payloadType = undefined;
      if (c === '{' || c === '[') {
        if (this.mode && this.contexts.length >= maxDepth) throw malformed();
        const path = !context ? 'root' : c === '{' && context.path === 'root' && context.key === 'payload' ? 'payload'
          : c === '{' && context.path === 'payload' && context.key === 'history_base' ? 'base'
          : c === '{' && relation ? 'relation' : 'other';
        // Later records only contribute type and timestamp fields.
        const target = this.firstRow || this.mode === 'age' ? undefined : !context ? this.row : {};
        if (this.valueTarget) this.captureValue(c === '{' ? target : []);
        this.contexts.push({ kind: c === '{' ? 'object' : 'array', phase: c === '{' ? 'keyOrEnd' : 'valueOrEnd', path, key: '', ...(path === 'other' ? {} : { target }) }); continue;
      }
      if (c === '"') { this.startString(field, field !== null || !!this.valueTarget); continue; }
      if (c === 't' || c === 'f' || c === 'n') { this.token = 'literal'; this.literal = c === 't' ? 'true' : c === 'f' ? 'false' : 'null'; this.literalOffset = 1; continue; }
      if (c === '-' || code >= 48 && code <= 57) { this.numberText = c; this.token = 'number'; this.number = c === '-' ? 'sign' : c === '0' ? 'zero' : 'integer'; continue; }
      throw malformed();
    }
  }

  finish() {
    if (!this.tail.length && this.ended) return;
    if (this.mode) throw malformed();
    this.push(Buffer.from('\n'));
  }

  private endRow() {
    if (this.root === 'done') {
      if (!this.rowType) throw malformed();
      if (this.mode === 'age') {
        // Restored and merged rollouts can have out-of-order timestamps.
        const at = codexEventTime(this.rowTimestamp);
        if (at === undefined) throw malformed();
        this.latestEventAt = Math.max(this.latestEventAt, at);
      } else if (this.rowType === 'response_item' || this.rowType === 'compacted' || this.rowType === 'event_msg' && ['user_message', 'agent_message', 'item_completed'].includes(this.payloadType ?? '')) {
        if (this.rowTimestamp && /^\d{4}-\d\d-\d\dT/.test(this.rowTimestamp) && Number.isFinite(Date.parse(this.rowTimestamp))) this.timestamp = this.rowTimestamp;
      }
      this.firstRow ??= this.row;
    } else if (this.mode || !this.contexts.length) throw malformed();
    this.contexts = []; this.token = null; this.valueTarget = undefined; this.root = 'value';
    this.rowType = this.rowTimestamp = this.payloadType = undefined; this.ended = true;
  }

  private startString(field: Field, capture: boolean) { this.token = 'string'; this.field = field; this.string.start(capture); }
  private captureValue(value: unknown) { if (this.valueTarget) this.valueTarget.target[this.valueTarget.key] = value; this.valueTarget = undefined; }
  private completeValue() { const context = this.contexts.at(-1); if (context) context.phase = 'commaOrEnd'; else this.root = 'done'; }
}
