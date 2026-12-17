import { isDeepStrictEqual } from 'node:util';
import { parse, stringify } from 'smol-toml';

type Table = Record<string, unknown>;
export const settingsTable = (value: unknown): value is Table =>
  !!value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);

// Keep 3 and 3.0 distinguishable until we know which fields will cross the JSON ledger.
export const parseCodex = (text: string) => parse(text, { integersAsBigInt: true });

function normalize(value: unknown, portable: boolean): unknown {
  if (typeof value === 'bigint') {
    if (Number.isSafeInteger(Number(value))) return Number(value);
  }
  if (Array.isArray(value)) return value.map(item => normalize(item, portable));
  if (settingsTable(value)) return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, normalize(v, portable)]));
  const losesFloatType = typeof value === 'number' && (!Number.isFinite(value) || Number.isInteger(value));
  if (portable && (typeof value === 'bigint' || value instanceof Date || losesFloatType)) {
    throw new Error('Codex 설정에 공통 설정으로 표현할 수 없는 날짜나 숫자가 있습니다. 기존 파일을 보존했습니다. CLI 설정에서 해당 값을 확인하세요.');
  }
  return value;
}

export const portableCodex = (selected: Table) => normalize(selected, true) as Table;
const equal = (a: unknown, b: unknown) => isDeepStrictEqual(a, b, { skipPrototype: true });
export const matchesSharedSettings = (local: unknown, shared: unknown) => equal(normalize(local, false), shared);
const key = (s: string) => /^[a-zA-Z0-9_-]+$/.test(s) ? s : JSON.stringify(s).replaceAll('\x7f', '\\u007f');
function literal(value: unknown): string {
  if (settingsTable(value)) return '{' + Object.entries(value).map(([name, item]) => key(name) + ' = ' + literal(item)).join(', ') + '}';
  if (Array.isArray(value)) return '[' + value.map(literal).join(', ') + ']';
  const line = stringify({ v: value });
  if (!line.startsWith('v = ')) throw new Error();
  return line.slice(4).trimEnd();
}

type Edit = { start: number; end: number; text: string };
type Section = { offset: number; kept?: number; additions: string[] };
type Change = { path: string[]; value: unknown };
const pathKey = (parts: string[]) => JSON.stringify(parts);

// smol-toml validates the full document on both sides. Locate just the
// statements to splice, without materializing tokens for unrelated arrays.
function patch(source: string, before: Table, after: Table) {
  const changes = new Map<string, Change>(), empty = new Map<string, Change>(), parents = new Set<string>();
  function diff(path: string[], old: unknown, value: unknown) {
    if (path.length && equal(old, value)) return;
    if (settingsTable(old) && settingsTable(value)) {
      parents.add(pathKey(path));
      if (path.length && !Object.keys(value).length) empty.set(pathKey(path), { path, value });
      for (const name of new Set([...Object.keys(old), ...Object.keys(value)])) {
        diff([...path, name], Object.hasOwn(old, name) ? old[name] : undefined, Object.hasOwn(value, name) ? value[name] : undefined);
      }
    } else changes.set(pathKey(path), { path, value });
  }
  diff([], before, after);
  const edits: Edit[] = [];
  const sections = new Map<string, Section>();
  const replace = (start: number, end: number, text = '') => edits.push({ start, end, text });
  const newline = source.match(/\r?\n/)?.[0] ?? '\n';
  const covered = (path: string[]) => path.some((_, i) => changes.has(pathKey(path.slice(0, i + 1))));
  const afterLine = (offset: number) => {
    const end = source.indexOf('\n', offset);
    return end < 0 ? source.length : end + 1;
  };
  function eraseLine(start: number, end: number) {
    const next = afterLine(end);
    if (source.slice(end, next).trim()) replace(start, end);
    else replace(source.lastIndexOf('\n', start - 1) + 1, next);
  }
  let at = 0;
  function trivia() {
    while (at < source.length) {
      if (source[at] === '#') at = afterLine(at);
      else if (/\s/.test(source[at])) at++;
      else break;
    }
  }
  function quoted() {
    const quote = source[at], delimiter = source.startsWith(quote.repeat(3), at) ? quote.repeat(3) : quote;
    at += delimiter.length;
    while (at < source.length) {
      const end = source.indexOf(delimiter, at);
      if (end < 0) break;
      let start = end;
      if (quote === '"') while (source[start - 1] === '\\') start--;
      if ((end - start) % 2) { at = end + 1; continue; }
      at = end + delimiter.length;
      if (delimiter.length === 3) while (source[at] === quote) at++;
      return;
    }
    throw new Error();
  }
  const bare = /[A-Za-z0-9_-]+/y;
  function readKey(prefix: string[]) {
    const path = [...prefix];
    for (;;) {
      trivia();
      const start = at;
      if (source[at] === '"' || source[at] === "'") {
        quoted();
        const part = source.slice(start, at);
        path.push(part.includes('\\') ? parse('k=' + part).k as string : part.slice(1, -1));
      } else {
        bare.lastIndex = at;
        const match = bare.exec(source);
        if (!match) throw new Error();
        path.push(match[0]); at = bare.lastIndex;
      }
      const end = at;
      trivia();
      if (source[at] !== '.') return { path, start, end };
      at++;
    }
  }
  function skipValue() {
    let depth = 0;
    while (at < source.length) {
      const c = source[at];
      if (c === '"' || c === "'") quoted();
      else if (c === '[' || c === '{') { depth++; at++; }
      else if (depth && (c === ']' || c === '}')) { depth--; at++; }
      else if (!depth && (c === '#' || c === ',' || c === '}' || c === '\n')) break;
      else if (c === '#') at = afterLine(at);
      else at++;
    }
    while (at && /[ \t\r]/.test(source[at - 1])) at--;
  }
  function entry(prefix: string[], remove = false, inline = false): boolean {
    const start = at, name = readKey(prefix), path = name.path;
    if (source[at++] !== '=') throw new Error();
    trivia();
    const valueStart = at, id = pathKey(path);
    if (source[at] === '{' && parents.has(id)) {
      const section: Section = { offset: ++at, kept: 0, additions: [] };
      sections.set(id, section);
      let comma: number | undefined;
      for (;;) {
        trivia();
        if (source[at] === '}') {
          if (comma !== undefined && !section.kept) replace(comma, comma + 1);
          at++; break;
        }
        const keep = entry(path, false, true);
        if (comma !== undefined && (!keep || !section.kept)) replace(comma, comma + 1);
        if (keep) section.kept!++;
        trivia();
        comma = source[at] === ',' ? at++ : undefined;
      }
      return true;
    }
    skipValue();
    let change = changes.get(id);
    if (change && change.value === undefined && path.length === 2 && path[0] === 'agents' && path[1] === 'max_threads') {
      const field = 'max_concurrent_threads_per_session';
      const next = changes.get(pathKey(['agents', field]));
      if (next?.value !== undefined) {
        replace(name.start, name.end, field);
        changes.delete(pathKey(next.path));
        change = next;
      }
    }
    if (change && change.value !== undefined) {
      replace(valueStart, at, literal(change.value));
      changes.delete(id);
    } else if (remove || covered(path)) {
      if (inline) replace(start, at); else eraseLine(start, at);
      return false;
    }
    return true;
  }
  trivia();
  sections.set('[]', { offset: at === source.length ? at : source.lastIndexOf('\n', at - 1) + 1, additions: [] });
  let prefix: string[] = [], remove = false;
  while (at < source.length) {
    if (source[at] === '[') {
      const start = at++, array = source[at] === '[';
      if (array) at++;
      prefix = readKey([]).path;
      if (source[at++] !== ']' || array && source[at++] !== ']') throw new Error();
      remove = covered(prefix);
      if (remove) eraseLine(start, at);
      else if (parents.has(pathKey(prefix))) sections.set(pathKey(prefix), { offset: afterLine(at), additions: [] });
    } else entry(prefix, remove);
    trivia();
  }
  // Dotted keys can create an implicit table whose last member was removed.
  for (const [id, item] of empty) if (!sections.has(id)) changes.set(id, item);
  const tables: string[] = [];
  for (const { path, value } of changes.values()) {
    if (value === undefined) continue;
    let length = path.length - 1;
    while (length > 0 && !sections.has(pathKey(path.slice(0, length)))) length--;
    const section = sections.get(pathKey(path.slice(0, length)))!;
    // A newly created inline table cannot be extended later with [agents.name]
    // or [[skills.config]] headers. Keep new sections open to future edits.
    if (section.kept === undefined && (settingsTable(value) || Array.isArray(value) && value.length && value.every(settingsTable))) {
      const tree = path.reduceRight<unknown>((item, part) => ({ [part]: item }), value);
      tables.push(stringify(tree).trimEnd().replaceAll('\n', newline));
    } else section.additions.push(path.slice(length).map(key).join('.') + ' = ' + literal(value));
  }
  for (const { offset, kept, additions } of sections.values()) {
    if (!additions.length) continue;
    if (kept !== undefined) replace(offset, offset, additions.join(', ') + (kept ? ', ' : ''));
    else {
      const needsBreak = offset > 0 && source[offset - 1] !== '\n';
      replace(offset, offset, (needsBreak ? newline : '') + additions.join(newline) + (offset === source.length && needsBreak ? '' : newline));
    }
  }
  let cursor = 0;
  const parts: string[] = [];
  for (const { start, end, text } of edits.sort((a, b) => a.start - b.start || a.end - b.end)) {
    if (start < cursor || end < start) throw new Error();
    parts.push(source.slice(cursor, start), text);
    cursor = end;
  }
  const result = parts.join('') + source.slice(cursor);
  if (!tables.length) return result;
  const separator = result && !result.endsWith('\n') ? newline : '';
  return result + separator + tables.join(newline + newline) + (source.endsWith('\n') ? newline : '');
}


// Only reprint changed values in an existing profile. New profiles and the
// common workspace are built separately from their explicit allowlists.
export function editCodex(bytes: Buffer | undefined, next: Table) {
  try {
    const input = bytes?.toString('utf8') ?? '';
    const bom = input.startsWith('\ufeff') ? '\ufeff' : '';
    const source = input.slice(bom.length);
    const previous = parse(source, { integersAsBigInt: 'asNeeded' });
    const desired = normalize(next, false) as Table;
    if (equal(previous, desired)) return input;
    const edited = source ? patch(source, previous, desired) : stringify(desired);
    if (!equal(parse(edited, { integersAsBigInt: 'asNeeded' }), desired)) throw new Error();
    return bom + edited;
  } catch {
    throw new Error('Codex 설정을 원래 형식대로 편집할 수 없습니다. 기존 파일을 보존했습니다. CLI 설정에서 직접 수정하세요.');
  }
}
