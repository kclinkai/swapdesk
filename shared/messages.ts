// App-owned text: Korean source, English and Simplified Chinese translations.
// Re-assembled synchronously from the split per-locale catalogs for Node/Electron callers.
import { enMessages } from './messages-en';
import { zhMessages } from './messages-zh';

export { enMessages } from './messages-en';
export { zhMessages } from './messages-zh';

const assembled: Record<string, readonly [string, string]> = {};
for (const key of Object.keys(enMessages)) {
  assembled[key] = [enMessages[key], zhMessages[key]];
}
for (const key of Object.keys(zhMessages)) {
  if (!Object.hasOwn(assembled, key)) {
    assembled[key] = [enMessages[key] ?? key, zhMessages[key]];
  }
}

export const messages: Record<string, readonly [string, string]> = assembled;
