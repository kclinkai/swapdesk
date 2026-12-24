/** Where `text` stops matching the most similar of `others`, moved back to the start of that word. Whole matches are not compared. */
export function distinctFrom(text: string, others: readonly string[]) {
  let shared = 0;
  for (const other of others) {
    let i = 0;
    while (i < text.length && text[i].toLowerCase() === other[i]?.toLowerCase()) i++;
    if (i < text.length || i < other.length) shared = Math.max(shared, i);
  }
  // A difference this close to the start is never cut off.
  if (shared < 6) return;
  const at = Math.min(shared, text.length - 1), word = text.slice(0, at).search(/[^\s_-]*$/);
  return word < 6 || at - word > 8 ? new Intl.Segmenter().segment(text).containing(at)!.index : word;
}

/** One line that is shortened before `from`, so that the part after it stays readable. Shortening a few letters would not make room. */
export function DistinctText({ text, from = 0 }: { text: string; from?: number }) {
  return from >= 6 ? <span className="distinct-text"><span>{text.slice(0, from)}</span><span>{text.slice(from)}</span></span> : text;
}
