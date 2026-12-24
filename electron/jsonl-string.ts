export const unsavedConversation = '대화 기록이 다 저장되지 않아 이어갈 수 없습니다. 이 대화를 연 CLI가 있으면 종료한 뒤 다시 시도하고, 없으면 새 작업을 시작하세요. 원본은 변경하지 않았습니다.';
export const duplicateConversation = (paths: string[]) => new Error(`같은 대화의 파일이 여러 개 있습니다. 이어갈 파일 하나만 남기고 나머지는 다른 폴더로 옮긴 뒤 다시 시도하세요. 대화 파일: ${paths.join(', ')}`);

/** A JSON string can span chunks. Validate every escape, retaining only bounded metadata. */
export class JsonlString {
  // Consume complete runs in the decoder's current chunk. Only a trailing
  // escape needs individual validation across chunk boundaries.
  private readonly body = /[^"\\\x00-\x1f]*(?:\\(?:["\\/bfnrt]|u[\da-fA-F]{4})[^"\\\x00-\x1f]*)*/y;
  private captured: string | undefined;
  private escaped = false;
  private unicode = 0;

  constructor(private readonly limit: number, private readonly malformed: () => Error) {}

  start(capture: boolean) { this.captured = capture ? '"' : undefined; }

  // Return the index of the closing quote, or of the newline that cuts the string off,
  // or -1 when this chunk ends inside the string.
  scan(text: string, start: number) {
    let offset = start;
    while (offset < text.length) {
      if (text[offset] === '\n') { this.escaped = false; this.unicode = 0; return offset; }
      if (this.unicode) {
        if (!/[a-fA-F0-9]/.test(text[offset++])) throw this.malformed();
        this.unicode--; continue;
      }
      if (this.escaped) {
        const c = text[offset++]; this.escaped = false;
        if (c === 'u') this.unicode = 4;
        else if (!'"\\/bfnrt'.includes(c)) throw this.malformed();
        continue;
      }
      this.body.lastIndex = offset;
      if (!this.body.test(text)) throw this.malformed();
      offset = this.body.lastIndex;
      if (offset === text.length) break;
      const c = text[offset];
      if (c === '\n') continue;
      offset++;
      if (c === '"') { this.capture(text, start, offset); return offset - 1; }
      if (c !== '\\') throw this.malformed();
      this.escaped = true;
    }
    this.capture(text, start, text.length);
    return -1;
  }

  private capture(text: string, start: number, end: number) {
    if (this.captured !== undefined) this.captured = this.captured.length + end - start <= this.limit ? this.captured + text.slice(start, end) : undefined;
  }

  value(): string | undefined {
    const raw = this.captured; this.captured = undefined;
    return raw === undefined ? undefined : JSON.parse(raw);
  }
}

const utf8 = () => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
/** Give a character that the row was cut off in one `?` for each of its bytes, so positions stay those of the file. */
function rowText(bytes: Buffer) {
  const text = utf8().decode(bytes, { stream: true });
  return text + '?'.repeat(bytes.length - Buffer.byteLength(text));
}
/** Decode the whole characters of a JSONL chunk and leave the start of the next one in `tail`. Invalid bytes throw. */
export function jsonlText(chunk: Buffer) {
  let end = chunk.length;
  for (let start = Math.max(0, end - 3); start < end; start++) {
    const byte = chunk[start], length = byte >= 0xc2 && byte <= 0xdf ? 2 : byte >= 0xe0 && byte <= 0xef ? 3 : byte >= 0xf0 && byte <= 0xf4 ? 4 : 0;
    if (length && start + length > end) { end = start; break; }
  }
  const bytes = chunk.subarray(0, end), tail = Buffer.from(chunk.subarray(end));
  try { return { text: utf8().decode(bytes), tail }; }
  catch {
    // A row cut off inside a character fails here too. `rowText` refuses the other invalid bytes.
    const rows: string[] = []; let start = 0;
    for (let newline; (newline = bytes.indexOf(10, start)) >= 0; start = newline + 1) rows.push(rowText(bytes.subarray(start, newline)));
    return { text: [...rows, rowText(bytes.subarray(start))].join('\n'), tail };
  }
}
