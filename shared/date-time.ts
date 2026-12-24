import { formatLocales, type Locale } from './locale-info';

const time12 = { hour: 'numeric', minute: '2-digit' } as const, time24 = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } as const;
// The browser's own short style cuts the year to two digits in Korean and English.
const named = { month: 'short', day: 'numeric' } as const, numeric = { month: 'numeric', day: 'numeric' } as const, year = { year: 'numeric' } as const;
const english = {
  time: time12,
  day: named,
  date: { ...year, ...named },
  compact: { ...named, ...time12 },
  short: { ...year, ...named, ...time12 },
  full: { ...year, ...named, ...time12, second: '2-digit' },
} satisfies Record<string, Intl.DateTimeFormatOptions>;
export type DateTimeForm = keyof typeof english;
const hours24: Record<DateTimeForm, Intl.DateTimeFormatOptions> = {
  time: time24,
  day: numeric,
  date: { ...year, ...numeric },
  compact: { ...numeric, ...time24 },
  short: { ...year, ...numeric, ...time24 },
  full: { ...year, ...numeric, ...time24, second: '2-digit' },
};

/** How windows, menus, notifications and terminal prompts write a date and a time. English names the month and uses AM and PM; Korean and Chinese use numbers and 24 hours. */
export const dateTimeOptions = (language: Locale, form: DateTimeForm): Intl.DateTimeFormatOptions => (language === 'en' ? english : hours24)[form];
export const formatDateTime = (language: Locale, form: DateTimeForm, ms: number) =>
  new Intl.DateTimeFormat(formatLocales[language], dateTimeOptions(language, form)).format(ms);
