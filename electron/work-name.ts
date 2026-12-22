import { basename } from 'node:path';
import { localeSchema } from '../shared/locale';
import { translate } from '../shared/localization';
import type { ManagedSession } from '../shared/types';
import { safeError } from './runtime';

const defaultNames = new Set(localeSchema.options.map(language => translate('새 작업', language)));
const nameLength = 40;
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export const awaitsWorkName = ({ kind, name, autoName }: Pick<ManagedSession, 'kind' | 'name' | 'autoName'>) =>
  kind === 'work' && autoName === undefined && defaultNames.has(name);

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

/** A request can hold private text, so alerts, the menu bar and saved activity name the project folder instead. */
export const publicWorkName = (session: Pick<ManagedSession, 'kind' | 'name' | 'cwd' | 'autoName'>) =>
  session.autoName || awaitsWorkName(session) ? basename(session.cwd) || session.cwd : session.name;
