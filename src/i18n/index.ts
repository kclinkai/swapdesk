import { useInsertionEffect, useSyncExternalStore } from 'react';
import { displayEmails } from '../../shared/email-display';
import type { Locale } from '../../shared/locale-info';
import {
  hasLocaleCatalog,
  localizeMessageWithCatalog,
  numberLocale,
  registerLocaleCatalog,
  translateWithCatalog,
  type LocaleCatalog,
  type MessageValues,
} from '../../shared/localization-runtime';
import { displayPaths } from '../../shared/display-path';
import { dateTimeOptions, type DateTimeForm } from '../../shared/date-time';

let language: Locale = 'en';
let revision = 0;
const listeners = new Set<() => void>();
const loadedLocales = new Set<Locale>(['ko']);
const pendingLoads = new Map<Exclude<Locale, 'ko'>, Promise<void>>();
// The missing catalog cannot translate its own failure.
const loadFailures: Record<Exclude<Locale, 'ko'>, string> = {
  en: 'Could not load English, so the app is shown in Korean. Restart SwapDesk.',
  'zh-CN': '无法加载中文，应用暂以韩文显示。请重新启动 SwapDesk。',
};
const reportedLoads = new Set<Locale>();

function notify() {
  revision += 1;
  listeners.forEach(listener => listener());
}

function loadLocaleSyncInNode(locale: Locale): boolean {
  if (locale === 'ko') return true;
  if (loadedLocales.has(locale) || hasLocaleCatalog(locale)) {
    loadedLocales.add(locale);
    return true;
  }
  if (typeof window !== 'undefined') return false;
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  const getBuiltin = proc?.getBuiltinModule;
  if (typeof getBuiltin !== 'function') return false;
  try {
    const mod = getBuiltin('node:module') as { createRequire?: (url: string) => (id: string) => unknown } | undefined;
    if (!mod?.createRequire) return false;
    const req = mod.createRequire(import.meta.url);
    const suffix = locale === 'en' ? 'en' : 'zh';
    const loaded = req(`../../shared/messages-${suffix}`) as {
      enMessages?: LocaleCatalog;
      zhMessages?: LocaleCatalog;
    };
    const catalog = locale === 'en' ? loaded.enMessages : loaded.zhMessages;
    if (!catalog) return false;
    registerLocaleCatalog(locale, catalog);
    loadedLocales.add(locale);
    return true;
  } catch {
    return false;
  }
}

export function isLocaleLoaded(locale: Locale): boolean {
  if (locale === 'ko') return true;
  if (loadedLocales.has(locale) || hasLocaleCatalog(locale)) {
    loadedLocales.add(locale);
    return true;
  }
  return false;
}

export function ensureLocaleLoaded(locale: Locale): Promise<void> {
  if (isLocaleLoaded(locale)) return Promise.resolve();
  if (loadLocaleSyncInNode(locale)) return Promise.resolve();
  const target = locale as Exclude<Locale, 'ko'>;
  const existing = pendingLoads.get(target);
  if (existing) return existing;
  const load = (target === 'en'
    ? import('../../shared/messages-en').then(mod => {
        registerLocaleCatalog('en', mod.enMessages);
      })
    : import('../../shared/messages-zh').then(mod => {
        registerLocaleCatalog('zh-CN', mod.zhMessages);
      })
  ).then(
    () => {
      loadedLocales.add(target);
      pendingLoads.delete(target);
      notify();
    },
    error => {
      pendingLoads.delete(target);
      if (!reportedLoads.has(target)) console.error('SwapDesk could not load a language file:', target, error);
      reportedLoads.add(target);
      throw new Error(loadFailures[target], { cause: error });
    },
  );
  pendingLoads.set(target, load);
  return load;
}

if (typeof window !== 'undefined') {
  void ensureLocaleLoaded(language).catch(() => {});
}

export function setLocale(next: Locale) {
  const changed = next !== language;
  language = next;
  if (!isLocaleLoaded(next) && !loadLocaleSyncInNode(next)) {
    void ensureLocaleLoaded(next).catch(() => {});
  }
  if (changed) notify();
}

export function useLocale(): Locale {
  useSyncExternalStore(
    callback => {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
    () => revision,
    () => revision,
  );
  const current = language;
  // Resolve :lang() and fallback fonts before any child measures the translated page.
  useInsertionEffect(() => {
    if (typeof document !== 'undefined' && document.documentElement.lang !== current) {
      document.documentElement.lang = current;
    }
  }, [current]);
  return current;
}

export const t = (source: string, values?: MessageValues): string => {
  if (language !== 'ko' && !loadedLocales.has(language)) loadLocaleSyncInNode(language);
  return translateWithCatalog(source, language, values);
};

export const displayMessage = (message: string | undefined | null): string => {
  if (language !== 'ko' && !loadedLocales.has(language)) loadLocaleSyncInNode(language);
  return displayEmails(displayPaths(localizeMessageWithCatalog(message, language)));
};

export const localizeMessage = (message: string | undefined | null, targetLocale: Locale = language): string => {
  if (targetLocale !== 'ko' && !loadedLocales.has(targetLocale)) loadLocaleSyncInNode(targetLocale);
  return localizeMessageWithCatalog(message, targetLocale);
};

export const intlLocale = () => numberLocale(language);

const DEFAULT_DATE_FORMAT_OPTIONS: Intl.DateTimeFormatOptions = Object.freeze({});
const dateFormatByOptions = new WeakMap<object, Map<string, Intl.DateTimeFormat>>();
const dateFormatCache = new Map<string, Intl.DateTimeFormat>();
const MAX_DATE_FORMAT_CACHE = 32;
const MAX_FAST_VARIANTS = 16;

function currentSystemTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch {
    return '';
  }
}

export function cachedDateFormat(options?: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const locale = intlLocale();
  const timeZone = options?.timeZone ?? currentSystemTimeZone();
  const variantKey = `${locale}:${timeZone}`;
  const targetOptions = options ?? DEFAULT_DATE_FORMAT_OPTIONS;
  let variants = dateFormatByOptions.get(targetOptions);
  const fastHit = variants?.get(variantKey);
  if (fastHit) return fastHit;

  const key = `${variantKey}:${options ? JSON.stringify(options) : '{}'}`;
  let formatter = dateFormatCache.get(key);
  if (formatter) {
    dateFormatCache.delete(key);
    dateFormatCache.set(key, formatter);
  } else {
    if (dateFormatCache.size >= MAX_DATE_FORMAT_CACHE) {
      const oldest = dateFormatCache.keys().next().value;
      if (oldest !== undefined) dateFormatCache.delete(oldest);
    }
    formatter = new Intl.DateTimeFormat(locale, options);
    dateFormatCache.set(key, formatter);
  }
  if (!variants) {
    variants = new Map();
    dateFormatByOptions.set(targetOptions, variants);
  } else if (variants.size >= MAX_FAST_VARIANTS) {
    const oldest = variants.keys().next().value;
    if (oldest !== undefined) variants.delete(oldest);
  }
  variants.set(variantKey, formatter);
  return formatter;
}

const zonedDateTimeOptions = new Map<string, Intl.DateTimeFormatOptions>();
function zonedDateTime(form: DateTimeForm, timeZone: string): Intl.DateTimeFormatOptions {
  const key = `${language}:${form}:${timeZone}`;
  let opts = zonedDateTimeOptions.get(key);
  if (!opts) {
    if (zonedDateTimeOptions.size >= MAX_FAST_VARIANTS) {
      const oldest = zonedDateTimeOptions.keys().next().value;
      if (oldest !== undefined) zonedDateTimeOptions.delete(oldest);
    }
    opts = Object.freeze({ ...dateTimeOptions(language, form), timeZone });
    zonedDateTimeOptions.set(key, opts);
  }
  return opts;
}

export function formatCompactResetTime(ms: number, timeZone?: string): string {
  return cachedDateFormat(timeZone ? zonedDateTime('compact', timeZone) : dateTimeOptions(language, 'compact')).format(ms);
}

/** The time for today, the day for this year, and the full date before that. */
export function formatLastUsed(ms: number, now: number): string {
  const at = new Date(ms), today = new Date(now);
  const form = at.toDateString() === today.toDateString() ? 'time' : at.getFullYear() === today.getFullYear() ? 'day' : 'date';
  return cachedDateFormat(dateTimeOptions(language, form)).format(ms);
}

export function formatDate(ms: number, timeZone: string): string {
  return cachedDateFormat(zonedDateTime('date', timeZone)).format(ms);
}

/** The days from `from` to `last`, both included, with their year if one of them is not in this year. */
export function formatDayRange(from: number, last: number): string {
  const year = new Date().getFullYear(), form = [from, last].every(at => new Date(at).getFullYear() === year) ? 'day' : 'date';
  const [first, end] = [from, last].map(at => cachedDateFormat(dateTimeOptions(language, form)).format(at));
  return first === end ? first : `${first} ${language === 'ko' ? '~' : '–'} ${end}`;
}

export function formatShortDateTime(ms: number, timeZone?: string): string {
  return cachedDateFormat(timeZone ? zonedDateTime('short', timeZone) : dateTimeOptions(language, 'short')).format(ms);
}

export function formatFullDateTime(ms: number, timeZone?: string): string {
  return cachedDateFormat(timeZone ? zonedDateTime('full', timeZone) : dateTimeOptions(language, 'full')).format(ms);
}

export function formatChartDate(isoDate: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) return isoDate;
  const ms = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if (!Number.isFinite(ms)) return isoDate;
  return cachedDateFormat(zonedDateTime('day', 'UTC')).format(ms);
}

const DEFAULT_COLLATOR_OPTIONS: Intl.CollatorOptions = Object.freeze({});
const collatorByOptions = new WeakMap<object, Map<string, Intl.Collator>>();
const collatorCache = new Map<string, Intl.Collator>();
const MAX_COLLATOR_CACHE = 16;
export function cachedCollator(options?: Intl.CollatorOptions): Intl.Collator {
  const locale = intlLocale();
  const targetOptions = options ?? DEFAULT_COLLATOR_OPTIONS;
  let variants = collatorByOptions.get(targetOptions);
  const fastHit = variants?.get(locale);
  if (fastHit) return fastHit;

  const key = `${locale}:${options ? JSON.stringify(options) : '{}'}`;
  let collator = collatorCache.get(key);
  if (collator) {
    collatorCache.delete(key);
    collatorCache.set(key, collator);
  } else {
    if (collatorCache.size >= MAX_COLLATOR_CACHE) {
      const oldest = collatorCache.keys().next().value;
      if (oldest !== undefined) collatorCache.delete(oldest);
    }
    collator = new Intl.Collator(locale, options);
    collatorCache.set(key, collator);
  }
  if (!variants) {
    variants = new Map();
    collatorByOptions.set(targetOptions, variants);
  } else if (variants.size >= MAX_FAST_VARIANTS) {
    const oldest = variants.keys().next().value;
    if (oldest !== undefined) variants.delete(oldest);
  }
  variants.set(locale, collator);
  return collator;
}
