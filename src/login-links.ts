import type { IBuffer, IBufferRange } from '@xterm/xterm';

export function loginLinks(buffer: IBuffer, row: number): { text: string; range: IBufferRange }[] {
  let first = row - 1, last = row - 1;
  while (first > 0 && buffer.getLine(first)?.isWrapped && row - first < 100) first--;
  while (last + 1 < buffer.length && buffer.getLine(last + 1)?.isWrapped && last - first < 100) last++;
  let text = '';
  const positions: { x: number; y: number }[] = [];
  for (let y = first; y <= last; y++) {
    const line = buffer.getLine(y); if (!line) continue;
    for (let x = 0; x < line.length; x++) {
      const cell = line.getCell(x); if (!cell || cell.getWidth() === 0) continue;
      const chars = cell.getChars() || ' ';
      text += chars;
      for (let i = 0; i < chars.length; i++) positions.push({ x: x + 1, y: y + 1 });
    }
  }
  return [...text.matchAll(/https?:\/\/[^\s<>"'`]+/g)].flatMap(match => {
    const start = positions[match.index!], end = positions[match.index! + match[0].length - 1];
    return start && end && start.y <= row && end.y >= row ? [{ text: match[0], range: { start, end } }] : [];
  });
}

export function recentLoginUrls(buffer: IBuffer, previous: Map<string, string[]>): { urls: string[]; lines: Map<string, string[]> } {
  let first = Math.max(0, buffer.length - 150);
  const limit = Math.max(0, first - 100);
  while (first > limit && buffer.getLine(first)?.isWrapped) first--;
  const lines = new Map<string, string[]>(), urls = new Set<string>();
  for (let row = first; row < buffer.length;) {
    let text = buffer.getLine(row++)?.translateToString(false) ?? '';
    while (row < buffer.length && buffer.getLine(row)?.isWrapped) text += buffer.getLine(row++)!.translateToString(false);
    const found = lines.get(text) ?? previous.get(text) ?? text.match(/https?:\/\/[^\s<>"'`]+/g) ?? [];
    lines.set(text, found);
    for (const url of found) urls.add(url);
  }
  return { lines, urls: [...urls].slice(-3) };
}
