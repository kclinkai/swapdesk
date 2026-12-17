import type { CanonicalMode } from './native-volume';

export type TerminalLine = { bytes: number; widths: number; quoted: boolean; expiry?: NodeJS.Timeout };
export type CanonicalEdit = 'erase' | 'byteErase' | 'kill' | 'uncertain';

// The renderer sends the same keys in a raw TUI and at a canonical prompt.
// A key that usually clears text can be literal data in this PTY.
export function canonicalEdit(mode: CanonicalMode, previous: TerminalLine | undefined, data: string): CanonicalEdit | undefined {
  if (previous?.quoted || data.length !== 1) return;
  const key = data.charCodeAt(0);
  if (key === mode.erase) {
    if (previous) return mode.utf8 ? 'erase' : 'byteErase';
    return;
  }
  if (key === mode.kill) return 'kill';
  if (((key === 8 || key === 127) && mode.erase !== undefined) || (key === 21 && mode.kill !== undefined)) return 'uncertain';
}

// UTF-8 erase removes a code point, which may be only part of a grapheme.
// Keep just two bits per recent width, never the text. Older edits reclaim
// one byte conservatively. Mixed controls can change what the kernel kept.
function appendWidths(widths: number, text: string) {
  if (/[\x00-\x1f\x7f]/.test(text)) return 0;
  for (const point of text.slice(-32)) widths = (widths << 2) | (Buffer.byteLength(point) - 1);
  return widths >>> 0;
}

export function discardWidths(line?: TerminalLine) {
  if (!line?.expiry) return;
  clearTimeout(line.expiry);
  line.widths = 0;
  delete line.expiry;
}

// Commit the counters only when the write has been accepted. No timer for
// raw input, plain ASCII, completed lines, or idle terminals.
export function rememberLine(previous: TerminalLine | undefined, next?: TerminalLine) {
  if (!next?.widths) { discardWidths(previous); return next; }
  const line = previous ? Object.assign(previous, next) : next;
  if (line.expiry) line.expiry.refresh();
  else line.expiry = setTimeout(() => discardWidths(line), 30_000).unref();
  return line;
}

// An undefined result means an empty line. Null holds the entire frame.
export function nextLine(mode: CanonicalMode, previous: TerminalLine | undefined, data: string): TerminalLine | null | undefined {
  let bytes = previous?.bytes ?? 0, widths = mode.utf8 ? previous?.widths ?? 0 : 0;
  let quoted = previous?.quoted ?? false;
  if (!quoted && data.length === 1) {
    const key = data.charCodeAt(0);
    if (key === mode.erase) {
      bytes -= 1 + (widths & 3);
      return bytes > 0 ? { bytes, widths: widths >>> 2, quoted } : undefined;
    }
    if (key === mode.kill || key === mode.interrupt && mode.flush) return;
    if (key === mode.interrupt) return bytes ? { bytes, widths, quoted } : undefined;
    if (key === mode.literal && bytes + 1 < mode.limit) return { bytes, widths, quoted: true };
  }
  // Keep room for Enter. A successful canonical PTY write can still lose
  // excess bytes, including the tail of a bracketed paste.
  if (bytes + data.length > mode.limit) return null;
  bytes += Buffer.byteLength(data);
  if (bytes > mode.limit) return null;
  let last = -1;
  for (let i = 0; i < data.length; i++) {
    const key = data.charCodeAt(i);
    if (quoted) quoted = false;
    else if (key === mode.literal) quoted = true;
    else if (key === 13 && mode.cr || key === 10 && mode.lf) last = i;
  }
  if (bytes === mode.limit && last !== data.length - 1) return null;
  if (last >= 0) { data = data.slice(last + 1); bytes = Buffer.byteLength(data); widths = 0; }
  if (!bytes && !quoted) return;
  return { bytes, widths: mode.utf8 ? appendWidths(widths, data) : 0, quoted };
}
