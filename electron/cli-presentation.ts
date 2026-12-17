import { type Locale } from '../shared/locale';
import { basename, join } from 'node:path';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import type { Account, Provider, Settings } from '../shared/types';
import { shellQuote } from '../shared/shell-quote';
import { parseClaudeArguments, claudeSettingsArgument, claudeChangesLogin } from './claude-arguments';
import { augmentClaudeSettings, readClaudeSettings, type ClaudeSettingsOverlays } from './claude-settings';
import { codexChangesLogin, codexCommandKind, codexConfigOverrides } from './codex-arguments';
import { formatStatusline, terminalText } from './statusline-format';

export { formatStatusline, terminalText };
const localized = (language: Locale, ko: string, en: string, zh: string) => language === 'ko' ? ko : language === 'zh-CN' ? zh : en;

export const footerItems = ['model-with-reasoning', 'context-remaining', 'five-hour-limit', 'weekly-limit', 'current-dir'];
export function accountLabel(account: Pick<Account, 'name' | 'email'>, language: Locale = 'ko') {
  const name = terminalText(account.name), email = terminalText(account.email);
  return email && email !== name ? `${name} <${email}>` : name || email || localized(language, '계정 미확인', 'Account unknown', '账号未知');
}
export function codexChoiceLabels(home: string, accounts: Account[], language: Locale) {
  const labels = new Map<string, string>();
  for (const account of accounts) {
    if (account.provider !== 'codex') continue;
    const directory = realpathSync(account.directory);
    labels.set(directory, labels.has(directory) ? localized(language, '공통본', 'Shared version', '共享版本') : accountLabel(account, language));
  }
  const defaults = join(realpathSync(home), '.codex');
  return (profile: string) => {
    const path = realpathSync(profile);
    return labels.get(path) ?? (path === defaults ? localized(language, '기본 Codex', 'Default Codex', '默认 Codex') : terminalText(basename(path)));
  };
}
export const commandKind = (provider: Provider, args: string[]) => provider === 'claude' ? parseClaudeArguments(args).kind : codexCommandKind(args);
export const changesLogin = (provider: Provider, args: string[]) => provider === 'claude' ? claudeChangesLogin(args) : codexChangesLogin(args);
export const interactiveCommand = (provider: Provider, args: string[], tty: boolean) => tty && commandKind(provider, args) === 'interactive-work';
type CachedStatuslineBinary = { path: string; result: string | null; stamp: string };
const nativeStatuslineCache = new Map<string, CachedStatuslineBinary>();
function statuslineBinaryStamp(path: string): string {
  try {
    const st = statSync(path, { bigint: true });
    return st.isFile() ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.mode}` : 'nonfile';
  } catch {
    return 'missing';
  }
}
function nativeStatuslineBinary(bundleDirectory: string): string | null {
  const cached = nativeStatuslineCache.get(bundleDirectory);
  if (cached && statuslineBinaryStamp(cached.path) === cached.stamp) return cached.result;
  const path = join(bundleDirectory.replace(/\/app\.asar(\/|$)/, '/app.asar.unpacked$1'), 'native', 'cli-exec');
  const stamp = statuslineBinaryStamp(path);
  let result: string | null = null;
  if (stamp !== 'missing' && stamp !== 'nonfile') {
    try { accessSync(path, constants.X_OK); result = path; } catch { result = null; }
  }
  if (nativeStatuslineCache.size >= 16) nativeStatuslineCache.clear();
  nativeStatuslineCache.set(bundleDirectory, { path, result, stamp });
  return result;
}
export function presentation(account: Account, settings: Pick<Settings, 'unifiedStatusline' | 'accountBanner'> & Partial<Pick<Settings,'language'>>, args: string[], interactive: boolean, runtime: string, bundleDirectory: string, overlays?: ClaudeSettingsOverlays) {
  let result = [...args];
  if (!interactive) return { args: result, banner: '' };
  if (settings.unifiedStatusline !== false) {
    let addition: string[] = [];
    if (account.provider === 'claude') {
      const label = Buffer.from(accountLabel(account, settings.language ?? 'en')).toString('base64');
      const nativeCliExec = nativeStatuslineBinary(bundleDirectory);
      const command = nativeCliExec
        ? `exec ${shellQuote(nativeCliExec)} --swapdesk-statusline ${shellQuote(label)}`
        : `ELECTRON_RUN_AS_NODE=1 ${shellQuote(runtime)} ${shellQuote(join(bundleDirectory, 'statusline.cjs'))} ${shellQuote(label)}`;
      const argument = claudeSettingsArgument(args);
      const statusLine = { type: 'command', command };
      if (!argument) addition = ['--settings', JSON.stringify({ statusLine })];
      else {
        const value = argument.inline ? args[argument.index].slice('--settings='.length) : args[argument.index];
        const supplied = readClaudeSettings(value ?? '');
        if (supplied && !Object.hasOwn(supplied.value, 'statusLine')) result = augmentClaudeSettings(result, { statusLine }, overlays);
      }
    }
    if (account.provider === 'codex' && !codexConfigOverrides(args).some(override => override.key.length === 2 && override.key[0] === 'tui' && override.key[1] === 'status_line')) addition = ['-c', `tui.status_line=${JSON.stringify(footerItems)}`];
    const end = result.indexOf('--');
    result.splice(end < 0 ? result.length : end, 0, ...addition);
  }
  return { args: result, banner: settings.accountBanner !== false ? `SwapDesk · ${account.provider === 'claude' ? 'Claude Code' : 'Codex'} · ${accountLabel(account, settings.language ?? 'en')}\r\n` : '' };
}
