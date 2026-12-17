import type { HelpEntry, HelpPage } from './help-content';
export type HelpScope = 'page' | 'all' | 'topics' | 'terms';
const normalized = (value: string) => value.normalize('NFKC').toLocaleLowerCase('en-US').replace(/\s+/g, ' ').trim();

const index = new WeakMap<HelpEntry, { titles: string[]; aliases: string[]; text: string }>();
function searchable(entry: HelpEntry) {
  const cached = index.get(entry);
  if (cached) return cached;
  const titles = Object.values(entry.title).map(normalized), aliases = entry.aliases.map(normalized);
  const body = entry.type === 'topic' ? [entry.summary, entry.steps, entry.result, entry.troubleshooting] : [entry.summary];
  const text = [...titles, ...aliases, normalized(body.flatMap(field => Object.values(field)).join(' '))].join(' ');
  const record = { titles, aliases, text };
  index.set(entry, record);
  return record;
}

export function searchHelp(entries: readonly HelpEntry[], query: string, scope: HelpScope, page: HelpPage): HelpEntry[] {
  const q = normalized(query), words = q.split(' ');
  const matches: Array<{ entry: HelpEntry; score: number }> = [];
  for (const entry of entries) {
    if (scope === 'page' && entry.page !== page || scope === 'topics' && entry.type !== 'topic' || scope === 'terms' && entry.type !== 'term') continue;
    if (!q) { matches.push({ entry, score: Number(entry.type === 'topic') }); continue; }
    const { text, titles, aliases } = searchable(entry);
    if (words.every(word => text.includes(word))) {
      const score = titles.includes(q) ? 3 : aliases.includes(q) ? 2 : Number(titles.some(title => title.includes(q)));
      matches.push({ entry, score });
    }
  }
  return matches.sort((a, b) => b.score - a.score).map(match => match.entry);
}
