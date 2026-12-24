import type { IBuffer } from '@xterm/xterm';
import { lineCells } from './login-links';

/** `row` and `column` count from 0. `length` counts cells, across wrapped rows too. */
export type OutputMatch = { row: number; column: number; length: number };

const plain = (text: string) => text.normalize('NFC').toLowerCase();

/** Every place that shows the text, from the oldest output to the newest. Case makes no difference. */
export function outputMatches(buffer: IBuffer, columns: number, query: string): OutputMatch[] {
  const wanted = plain(query), matches: OutputMatch[] = [];
  if (!wanted) return matches;
  for (let first = 0, last = 0; first < buffer.length; first = ++last) {
    let shown = buffer.getLine(first)?.translateToString(false) ?? '';
    while (last + 1 < buffer.length && buffer.getLine(last + 1)?.isWrapped) shown += buffer.getLine(++last)!.translateToString(false);
    // Finding the cell of each letter costs much more than this.
    if (!plain(shown).includes(wanted)) continue;
    const { text, positions } = lineCells(buffer, first, last, plain);
    for (let at = text.indexOf(wanted); at >= 0; at = text.indexOf(wanted, at + wanted.length)) {
      const start = positions[at], end = positions[at + wanted.length - 1];
      matches.push({ row: start.y - 1, column: start.x - 1, length: (end.y - start.y) * columns + end.x + end.width - start.x });
    }
  }
  return matches;
}
