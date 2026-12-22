import * as z from 'zod';
export { formatLocales, type Locale } from './locale-info';

export const localeSchema = z.enum(['en', 'zh-CN', 'ko']);
