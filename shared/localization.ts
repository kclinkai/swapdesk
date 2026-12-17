import type { Locale } from './locale-info';
import { enMessages } from './messages-en';
import { zhMessages } from './messages-zh';
import {
  localizeMessageWithCatalog,
  numberLocale,
  registerLocaleCatalog,
  translateWithCatalog,
  type MessageValues,
} from './localization-runtime';

// In Vite client bundles, import.meta.env.SSR is statically replaced with false so
// the renderer never eagerly pulls both locale catalogs into the entry chunk;
// src/i18n dynamically loads only the active locale chunk into the shared runtime.
// Node/Electron main-process builds (esbuild / tsx) leave import.meta.env undefined
// and register both catalogs synchronously here.
if ((import.meta as { env?: { SSR?: boolean } }).env?.SSR !== false) {
  registerLocaleCatalog('en', enMessages);
  registerLocaleCatalog('zh-CN', zhMessages);
}

export type { MessageValues };
export { numberLocale };

export function translate(source: string, language: Locale, values: MessageValues = []): string {
  return translateWithCatalog(source, language, values);
}

export function localizeMessage(message: string | undefined | null, language: Locale): string {
  return localizeMessageWithCatalog(message, language);
}
