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

  // Return the closing quote's index or -1 when this chunk ends inside the string.
  scan(text: string, start: number) {
    let offset = start;
    while (offset < text.length) {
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
      const c = text[offset++];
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
