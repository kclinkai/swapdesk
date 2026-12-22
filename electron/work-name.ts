import { safeError } from './runtime';

const nameLength = 40;
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Shortens the first request to a name, or returns nothing when it has no text to show. */
export function requestName(request: string) {
  const text = safeError(request).replace(/[\s\p{Cc}]+/gu, ' ').trim();
  let name = '', count = 0;
  for (const { segment } of segmenter.segment(text)) {
    // A stored name holds 80 UTF-16 units, and one emoji can use many of them.
    if (++count > nameLength || name.length + segment.length > 79) return `${name.trimEnd()}…`;
    name += segment;
  }
  return name;
}
