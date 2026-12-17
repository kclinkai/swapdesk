// Track only xterm replies that have a corresponding output request. A pasted
// escape or an unsupported editing sequence must still protect the draft.
export function terminalReply(data: string) {
  if (data[0] !== '\x1b') return;
  if (data === '\x1b[?1;2c') return 'primary';
  if (data === '\x1b[>0;276;0c') return 'secondary';
  if (data === '\x1b[0n') return 'status';
  if (/^\x1b\[\??\d+;\d+R$/.test(data)) return data[2] === '?' ? 'private-cursor' : 'cursor';
  const mode = /^\x1b\[(\??\d+);[0-4]\$y$/.exec(data);
  if (mode) return 'mode-' + mode[1];
  const color = /^\x1b\]((?:4;\d+|1[012]));rgb:[\da-f/]+\x1b\\$/i.exec(data);
  if (color) return 'color-' + color[1];
}

export const terminalBufferLimit = 160_000;

export class TerminalControl {
  private offset = 0;
  private carry = '';
  private unanswered = new Map<number, { reply: string; end: number }>();
  private bracketedPaste = false;
  get bracketedPasteEnabled() { return this.bracketedPaste; }
  output(data: string) {
    const start = this.offset - this.carry.length;
    this.offset += data.length;
    if (this.unanswered.size) {
      for (const offset of this.unanswered.keys()) {
        if (offset >= this.offset - terminalBufferLimit) break;
        this.unanswered.delete(offset);
      }
    }
    if (!this.carry && !data.includes('\x1b') && !data.includes('\x9b')) return false;
    let requested = false;
    const text = this.carry + data;
    this.carry = '';
    const controls = /\x1bc|(?:\x1b\[|\x9b)!p|(?:\x1b\[|\x9b)([?>]?[0-9;]{0,128}\$?)([hlcnp])|\x1b\]((?:4;\d{1,3}|1[012]));\?(?:\x07|\x1b\\)/g;
    for (const match of text.matchAll(controls)) {
      const [, params, final, color] = match;
      let response: string | undefined;
      if (match[0] === '\x1bc' || match[0].endsWith('!p')) this.bracketedPaste = false;
      else if (color) {
        const index = color.startsWith('4;') ? Number(color.slice(2)) : undefined;
        if (index === undefined) response = 'color-' + color;
        else if (index < 256) response = 'color-4;' + index;
      } else if (final === 'h' || final === 'l') {
        if (params.startsWith('?') && params.slice(1).split(';').some(value => Number(value) === 2004)) this.bracketedPaste = final === 'h';
      } else if (final === 'c' && /^>?0*$/.test(params)) response = params.startsWith('>') ? 'secondary' : 'primary';
      else if (final === 'n') {
        const code = params.replace(/^(\??)0+(?=\d)/, '$1');
        response = code === '5' ? 'status' : code === '6' ? 'cursor' : code === '?6' ? 'private-cursor' : undefined;
      } else if (final === 'p') {
        // xterm reports a normalized numeric parameter, capped at INT32_MAX.
        const mode = /^(\??)(\d+)\$$/.exec(params);
        if (mode) response = 'mode-' + mode[1] + Math.min(Number(mode[2]), 0x7fff_ffff);
      }
      const position = start + match.index!;
      if (response && position >= this.offset - terminalBufferLimit) {
        this.unanswered.set(position, { reply: response, end: position + match[0].length });
        requested = true;
      }
    }
    this.carry = /(?:\x1b|\x1b\][\d;?]{0,12}\x1b?|(?:\x1b\[|\x9b)[?>]?[0-9;]{0,128}[$!]?)$/.exec(text.slice(-132))?.[0] ?? '';
    return requested;
  }
  consume(data: string) {
    if (!this.unanswered.size) return false;
    const reply = terminalReply(data);
    if (!reply) return false;
    for (const [position, expected] of this.unanswered) {
      if (expected.reply === reply) { this.unanswered.delete(position); return true; }
    }
    return false;
  }
  snapshot(data: string) {
    // A reply may settle a later query while an earlier one is still pending.
    // Coalesce adjacent requests across plain output, never across another
    // control sequence. Offsets refer to this snapshot's retained UTF-16 data.
    const base = this.offset - data.length;
    const replyRanges: [number, number][] = [];
    for (const [position, { end }] of this.unanswered) {
      if (position < base) continue;
      const start = position - base;
      const previous = replyRanges.at(-1);
      if (previous && !/[\x1b\x80-\x9f]/.test(data.slice(previous[1], start))) previous[1] = end - base;
      else replyRanges.push([start, end - base]);
    }
    return {
      ...(this.bracketedPaste && { bracketedPaste: true }),
      ...(replyRanges.length > 0 && { replyRanges }),
    };
  }
}
