import { formatLocales, type Locale } from './locale-info';
import { removalIssues, removalNotice } from './account-removal';

export type LocaleCatalog = Readonly<Record<string, string>>;
export type MessageValues = readonly unknown[];

const catalogs: Partial<Record<Exclude<Locale, 'ko'>, LocaleCatalog>> = {};

const EN_SINGULARS: Record<string, string> = {
  accounts: 'account',
  bytes: 'byte',
  credits: 'credit',
  days: 'day',
  devices: 'device',
  files: 'file',
  hours: 'hour',
  items: 'item',
  links: 'link',
  minutes: 'minute',
  notes: 'note',
  notifications: 'notification',
  profiles: 'profile',
  records: 'record',
  results: 'result',
  routes: 'route',
  seconds: 'second',
  sessions: 'session',
  switches: 'switch',
  tokens: 'token',
  windows: 'window',
};

const EN_PLURAL_ALT = Object.keys(EN_SINGULARS).join('|');
const EN_SINGULAR_FOLLOW = new RegExp(`^( (?:[a-z-]+ ){0,3}?)(${EN_PLURAL_ALT})\\b(?! (?:are|were|have|differ)\\b)`);

function singularizeFollowingLiteral(literal: string): string {
  const match = EN_SINGULAR_FOLLOW.exec(literal);
  if (!match) return literal;
  const singular = EN_SINGULARS[match[2]];
  if (!singular) return literal;
  return `${match[1]}${singular}${literal.slice(match[0].length)}`;
}

function singularizeSuffix(suffix: string): string {
  return singularizeFollowingLiteral(suffix);
}

function isSingularCount(value: unknown): boolean {
  return value === 1 || value === '1';
}

const MAX_LOCALIZE_CACHE = 512;
const MAX_LOCALIZE_CACHE_KEY_LEN = 4096;
let localizeCacheEnRef: LocaleCatalog | undefined;
let localizeCacheZhRef: LocaleCatalog | undefined;
const localizeCache = new Map<string, string>();

export function registerLocaleCatalog(locale: Exclude<Locale, 'ko'>, catalog: LocaleCatalog): void {
  if (catalogs[locale] === catalog) return;
  catalogs[locale] = catalog;
  indexed = false;
  localizeCache.clear();
  localizeCacheEnRef = catalogs.en;
  localizeCacheZhRef = catalogs['zh-CN'];
}

export function hasLocaleCatalog(locale: Locale): boolean {
  return locale === 'ko' || catalogs[locale] !== undefined;
}

function hasSource(key: string): boolean {
  return Boolean(
    (catalogs.en && Object.hasOwn(catalogs.en, key)) ||
    (catalogs['zh-CN'] && Object.hasOwn(catalogs['zh-CN'], key)),
  );
}

export function translateWithCatalog(source: string, language: Locale, values: MessageValues = []): string {
  const translated = language === 'ko' ? source : catalogs[language]?.[source] ?? source;
  if (!values.length) return translated;
  if (language !== 'en') {
    return translated.replace(/\{(\d+)\}/g, (marker, index: string) =>
      Number(index) < values.length ? String(values[Number(index)] ?? '') : marker,
    );
  }
  const parts = translated.split(/(\{\d+\})/);
  for (let i = 1; i < parts.length; i += 2) {
    const idx = Number(parts[i].slice(1, -1));
    if (idx < values.length) {
      const raw = values[idx];
      parts[i] = String(raw ?? '');
      if (isSingularCount(raw) && i + 1 < parts.length) {
        parts[i + 1] = singularizeFollowingLiteral(parts[i + 1]);
      }
    }
  }
  return parts.join('');
}

// Notices may already be translated when the user changes language. Keep the
// canonical app message identifiable without touching unknown provider output.
const canonical = new Map<string, string>();
interface Template {
  source: string;
  template: string;
  rank: number;
  prefix: string;
  suffix: string;
  english: boolean;
  matcher?: { pattern: RegExp; slots: number[] };
}

const byStart = new Map<string, Template[]>();
const byEnd = new Map<string, Template[]>();
const unanchored: Template[] = [];
const durationLabels = new Set(['{0}분', '{0}시간', '{0}일']);
const slot = /\{\d+\}/;

function indexTemplates() {
  canonical.clear();
  byStart.clear();
  byEnd.clear();
  unanchored.length = 0;

  const enCatalog = catalogs.en;
  const zhCatalog = catalogs['zh-CN'];
  if (!enCatalog && !zhCatalog) return;

  const sources: string[] = [];
  const seenSources = new Set<string>();
  if (enCatalog) {
    for (const key of Object.keys(enCatalog)) {
      seenSources.add(key);
      sources.push(key);
    }
  }
  if (zhCatalog) {
    for (const key of Object.keys(zhCatalog)) {
      if (!seenSources.has(key)) {
        seenSources.add(key);
        sources.push(key);
      }
    }
  }

  const templates: Template[] = [];
  const addTemplate = (source: string, template: string, english: boolean) => {
    if (!slot.test(template)) {
      if (!canonical.has(template)) canonical.set(template, source);
      return;
    }
    const literals = template.split(slot);
    const rank = literals.join('').trim().length;
    if (rank < 4 && !durationLabels.has(source)) return;
    const prefix = literals[0];
    const suffix = literals[literals.length - 1];
    templates.push({ source, template, rank, prefix, suffix, english });
    if (english && suffix) {
      const singularEnd = singularizeSuffix(suffix);
      if (singularEnd !== suffix) {
        templates.push({ source, template, rank, prefix, suffix: singularEnd, english: true });
      }
    }
  };

  for (const source of sources) {
    addTemplate(source, source, false);
    if (enCatalog && Object.hasOwn(enCatalog, source)) addTemplate(source, enCatalog[source], true);
    if (zhCatalog && Object.hasOwn(zhCatalog, source)) addTemplate(source, zhCatalog[source], false);
  }

  // Keep the original longest-literal, then catalog order across all three lookups.
  templates.sort((a, b) => b.rank - a.rank).forEach((row, order) => {
    row.rank = order;
    if (!row.prefix && !row.suffix) { unanchored.push(row); return; }
    const lookup = row.prefix ? byStart : byEnd;
    const key = row.prefix ? row.prefix[0] : row.suffix.slice(-1);
    const group = lookup.get(key);
    if (group) group.push(row);
    else lookup.set(key, [row]);
  });
}

let indexed = false;
function ensureIndexed() {
  if (indexed) return;
  indexed = true;
  indexTemplates();
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compile(row: Template) {
  const duration = durationLabels.has(row.source);
  const slots: number[] = [];
  const parts = row.template.split(/(\{\d+\})/);
  const expression = parts.map((part, pos) => {
    if (/^\{\d+\}$/.test(part)) {
      slots.push(Number(part.slice(1, -1)));
      return duration ? '(\\d+)' : '([\\s\\S]*?)';
    }
    if (row.english && pos > 0 && pos % 2 === 0) {
      const match = EN_SINGULAR_FOLLOW.exec(part);
      if (match) {
        const singular = EN_SINGULARS[match[2]];
        if (singular) {
          return `${escapeRegex(match[1])}(?:${escapeRegex(match[2])}|${escapeRegex(singular)})${escapeRegex(part.slice(match[0].length))}`;
        }
      }
    }
    return escapeRegex(part);
  }).join('');
  return { slots, pattern: new RegExp(`^${expression}$`) };
}

type Match = { rank: number; source: string; values: string[] };
function search(message: string, templates?: Template[], best?: Match): Match | undefined {
  if (!templates) return best;
  for (const row of templates) {
    if (best && best.rank <= row.rank) break;
    if (!message.startsWith(row.prefix) || !message.endsWith(row.suffix)) continue;
    const { pattern, slots } = row.matcher ??= compile(row);
    const result = pattern.exec(message);
    if (!result) continue;
    const values: string[] = [];
    let valid = true;
    for (const [i, index] of slots.entries()) {
      if (values[index] !== undefined && values[index] !== result[i + 1]) { valid = false; break; }
      values[index] = result[i + 1];
    }
    if (valid) return { rank: row.rank, source: row.source, values };
  }
  return best;
}

const removalStages = new Map<string, number>([
  [removalIssues.confirmed, 1], [removalIssues.cli, 1], [removalIssues.workspace, 2],
  [removalIssues.skills, 3], [removalIssues.registry, 4],
]);
const removalReasons = new Set([
  '공통 설정 기록을 읽을 수 없습니다. 파일을 보존한 뒤 상태 폴더에서 확인하세요.',
  '파일을 교체한 뒤 저장 결과를 확인하지 못했습니다. 원본을 보존하고 앱을 다시 시작하세요.',
  '파일을 교체했지만 디렉터리 저장 동기화를 완료하지 못했습니다. 저장 결과를 다시 확인하세요.',
  '상태 저장 폴더 또는 임시 파일이 변경되었습니다. 저장 결과를 확인하세요.',
  '다른 프로세스가 상태를 저장하고 있습니다.',
  '등록한 폴더를 확인할 수 없어 스킬 연결을 보존했습니다.',
  '등록한 폴더를 확인할 수 없습니다.',
  '연결 이후 스킬 폴더가 변경되어 자동 복원하지 않았습니다. 백업을 확인하세요.',
  '원본 스킬 백업이 없어 연결을 유지합니다.',
]);

// A name or filename can equal a short label, so only text with a sentence end counts as a message.
const sentence = /[.!?。]/;
function computeLocalizedMessage(message: string, language: Locale): string {
  if (hasSource(message) && !slot.test(message)) return translateWithCatalog(message, language);
  const end = message.indexOf('\n');
  if (end > 0) {
    const first = message.slice(0, end);
    const isRemoval = first === removalNotice || (ensureIndexed(), canonical.get(first) === removalNotice);
    if (isRemoval) {
      // Only this notice has paired status and detail lines. A filename or
      // provider error may itself be a valid translation key.
      const lines = message.split('\n');
      if (lines.length % 2 === 0) return message;
      lines[0] = translateWithCatalog(removalNotice, language);
      let previous = 0;
      for (let i = 1; i < lines.length; i += 2) {
        const rawStage = lines[i];
        const stage = hasSource(rawStage) && !slot.test(rawStage)
          ? rawStage : (ensureIndexed(), canonical.get(rawStage) ?? '');
        const order = removalStages.get(stage);
        if (!order || order <= previous || !previous && stage === removalIssues.registry) return message;
        previous = order;
        lines[i] = translateWithCatalog(stage, language);
        const rawReason = lines[i + 1];
        const reason = hasSource(rawReason) && !slot.test(rawReason)
          ? rawReason : (ensureIndexed(), canonical.get(rawReason));
        if (reason && removalReasons.has(reason)) lines[i + 1] = translateWithCatalog(reason, language);
      }
      return lines.join('\n');
    }
    // Activity details list one failure or cause per line, after an app message or the name of the work.
    const lines = message.split('\n');
    const shown = lines.map(line => sentence.test(line) ? computeLocalizedMessage(line, language) : line);
    if ((shown[0] !== first || first.includes(': ')) && shown.some((line, i) => line !== lines[i])) return shown.join('\n');
  }
  ensureIndexed();
  const source = canonical.get(message);
  if (source) return translateWithCatalog(source, language);
  // A limit for one model is labeled with that model's own name.
  const [, model, window] = /^(.+ · )(주간|기본 한도|추가 한도|\d+(?:분|시간))$/.exec(message) ?? [];
  if (window) return model + computeLocalizedMessage(window, language);
  // An app message can be followed by another one that says what to do next.
  for (const { index, 0: end } of message.matchAll(/[.!?。] ?/g)) {
    const parts = [message.slice(0, index + 1), message.slice(index + end.length)]
      .map(part => hasSource(part) && !slot.test(part) ? part : canonical.get(part));
    if (parts[0] && parts[1]) return parts.map(part => translateWithCatalog(part!, language)).join(language === 'zh-CN' ? '' : ' ');
  }
  let match = search(message, byStart.get(message[0]));
  match = search(message, byEnd.get(message.slice(-1)), match);
  match = search(message, unanchored, match);
  // A work can be named like an app label such as '샌드박스: {0}'. Then a message follows instead of a value.
  const label = match && /^[^{}]+: \{0\}[^.!?]*$/.test(match.source);
  if (match && !label) {
    // After a complete sentence, a value is the reason: another app message, not a name.
    const reason = /[.!?] \(?\{(\d+)\}\)?$/.exec(match.source);
    if (reason) match.values[Number(reason[1])] = computeLocalizedMessage(match.values[Number(reason[1])], language);
    return translateWithCatalog(match.source, language, match.values);
  }
  // A known failure can carry its original reason in parentheses.
  const [, known, reason] = /^([\s\S]+?[.!?。]) \(([\s\S]+)\)$/.exec(message) ?? [];
  if (known) {
    const shown = computeLocalizedMessage(known, language);
    if (shown !== known || hasSource(known)) return `${shown} (${computeLocalizedMessage(reason, language)})`;
  }
  // A detail can start with the name of its work, which stays as the user wrote it.
  const [, name, rest] = /^(.+?: )([\s\S]+)$/.exec(message) ?? [];
  if (name && sentence.test(rest)) {
    const shown = computeLocalizedMessage(rest, language);
    if (shown !== rest) return name + shown;
  }
  return match ? translateWithCatalog(match.source, language, match.values) : message;
}

export function localizeMessageWithCatalog(message: string | undefined | null, language: Locale): string {
  if (!message) return message ?? '';
  if (localizeCacheEnRef !== catalogs.en || localizeCacheZhRef !== catalogs['zh-CN']) {
    localizeCache.clear();
    localizeCacheEnRef = catalogs.en;
    localizeCacheZhRef = catalogs['zh-CN'];
  }
  const cacheable = message.length <= MAX_LOCALIZE_CACHE_KEY_LEN;
  const cacheKey = cacheable ? `${language}\0${message}` : '';
  if (cacheable) {
    const cached = localizeCache.get(cacheKey);
    if (cached !== undefined) {
      localizeCache.delete(cacheKey);
      localizeCache.set(cacheKey, cached);
      return cached;
    }
  }
  const result = computeLocalizedMessage(message, language);
  if (cacheable) {
    if (localizeCache.size >= MAX_LOCALIZE_CACHE) {
      const oldest = localizeCache.keys().next().value;
      if (oldest !== undefined) localizeCache.delete(oldest);
    }
    localizeCache.set(cacheKey, result);
  }
  return result;
}

export const numberLocale = (language: Locale) => formatLocales[language];
