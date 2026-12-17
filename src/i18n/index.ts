import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useInsertionEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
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

let language: Locale = 'en';
let revision = 0;
const listeners = new Set<() => void>();
const loadedLocales = new Set<Locale>(['ko']);
const pendingLoads = new Map<Exclude<Locale, 'ko'>, Promise<void>>();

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
      throw error;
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
  return localizeMessageWithCatalog(message, language);
};

export const localizeMessage = (message: string | undefined | null, targetLocale: Locale = language): string => {
  if (targetLocale !== 'ko' && !loadedLocales.has(targetLocale)) loadLocaleSyncInNode(targetLocale);
  return localizeMessageWithCatalog(message, targetLocale);
};

export const intlLocale = () => numberLocale(language);

export interface I18nContextValue {
  locale: Locale;
  loaded: boolean;
  setLocale: (next: Locale) => void;
  ensureLocaleLoaded: (locale: Locale) => Promise<void>;
  t: (source: string, values?: MessageValues) => string;
  displayMessage: (message: string | undefined | null) => string;
  intlLocale: () => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({ locale, children }: { locale?: Locale; children: ReactNode }) {
  const active = useLocale();
  const effective = locale ?? active;
  const loaded = isLocaleLoaded(effective);

  useEffect(() => {
    if (locale && locale !== language) setLocale(locale);
    else if (!isLocaleLoaded(effective)) void ensureLocaleLoaded(effective).catch(() => {});
  }, [locale, effective]);

  const value = useMemo<I18nContextValue>(
    () => ({
      locale: effective,
      loaded,
      setLocale,
      ensureLocaleLoaded,
      t,
      displayMessage,
      intlLocale,
    }),
    [effective, loaded],
  );

  return createElement(I18nContext.Provider, { value }, children);
}

export function useI18n(): I18nContextValue {
  const active = useLocale();
  const ctx = useContext(I18nContext);
  const loaded = isLocaleLoaded(active);
  return useMemo<I18nContextValue>(
    () => ctx ?? {
      locale: active,
      loaded,
      setLocale,
      ensureLocaleLoaded,
      t,
      displayMessage,
      intlLocale,
    },
    [ctx, active, loaded],
  );
}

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

const COMPACT_RESET_OPTIONS_CJK: Intl.DateTimeFormatOptions = {
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
};

const COMPACT_RESET_OPTIONS_EN: Intl.DateTimeFormatOptions = {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
};

const SHORT_DATETIME_OPTIONS: Intl.DateTimeFormatOptions = {
  dateStyle: 'short',
  timeStyle: 'short',
};

const FULL_DATETIME_OPTIONS: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  second: '2-digit',
};

const CHART_DATE_OPTIONS_EN: Intl.DateTimeFormatOptions = {
  month: 'short',
  day: 'numeric',
  timeZone: 'UTC',
};

const CHART_DATE_OPTIONS_CJK: Intl.DateTimeFormatOptions = {
  month: 'numeric',
  day: 'numeric',
  timeZone: 'UTC',
};

const shortDateTimeByZone = new Map<string, Intl.DateTimeFormatOptions>();
const fullDateTimeByZone = new Map<string, Intl.DateTimeFormatOptions>();
function zonedDateOptions(
  base: Intl.DateTimeFormatOptions,
  cache: Map<string, Intl.DateTimeFormatOptions>,
  timeZone: string,
): Intl.DateTimeFormatOptions {
  let opts = cache.get(timeZone);
  if (!opts) {
    if (cache.size >= MAX_FAST_VARIANTS) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    opts = Object.freeze({ ...base, timeZone });
    cache.set(timeZone, opts);
  }
  return opts;
}

export function formatCompactResetTime(ms: number): string {
  return cachedDateFormat(language === 'en' ? COMPACT_RESET_OPTIONS_EN : COMPACT_RESET_OPTIONS_CJK).format(ms);
}

export function formatShortDateTime(ms: number, timeZone?: string): string {
  return cachedDateFormat(timeZone ? zonedDateOptions(SHORT_DATETIME_OPTIONS, shortDateTimeByZone, timeZone) : SHORT_DATETIME_OPTIONS).format(ms);
}

export function formatFullDateTime(ms: number, timeZone?: string): string {
  return cachedDateFormat(timeZone ? zonedDateOptions(FULL_DATETIME_OPTIONS, fullDateTimeByZone, timeZone) : FULL_DATETIME_OPTIONS).format(ms);
}

export function formatChartDate(isoDate: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) return isoDate;
  const ms = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if (!Number.isFinite(ms)) return isoDate;
  return cachedDateFormat(language === 'en' ? CHART_DATE_OPTIONS_EN : CHART_DATE_OPTIONS_CJK).format(ms);
}

export function formatPlural(
  count: number,
  koTemplate: string,
  enSingular: string,
  enPlural: string,
  zhTemplate: string,
): string {
  const template = language === 'ko'
    ? koTemplate
    : language === 'zh-CN'
      ? zhTemplate
      : Math.abs(count) === 1
        ? enSingular
        : enPlural;
  if (!template.includes('{0}')) return template;
  return template.replaceAll('{0}', count.toLocaleString(intlLocale()));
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
