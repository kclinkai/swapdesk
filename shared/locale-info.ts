export type Locale = 'en' | 'zh-CN' | 'ko';
export const localeNames: Record<Locale, string> = { en: 'English', 'zh-CN': '中文', ko: '한국어' };
export const formatLocales: Record<Locale, string> = { en: 'en-US', 'zh-CN': 'zh-CN', ko: 'ko-KR' };

const systemLocales: Record<string, Locale> = { ko: 'ko', zh: 'zh-CN' };
/** The app language for a Mac language such as `ko-KR`. A language without a translation uses English. */
export const systemLocale = (tag = ''): Locale => systemLocales[tag.split('-')[0]] ?? 'en';
