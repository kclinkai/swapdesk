import { type Locale } from '../shared/locale';
import { basename, join } from 'node:path';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { accountQualifier } from '../shared/account-label';
import type { Account, Provider, Settings } from '../shared/types';
import { shellQuote } from '../shared/shell-quote';
import { parseClaudeArguments, claudeSettingsArgument, claudeChangesLogin } from './claude-arguments';
import { augmentClaudeSettings, readClaudeSettings, statuslineOmitted, type ClaudeSettingsOverlays } from './claude-settings';
import { codexChangesLogin, codexCommandKind, codexConfigOverrides } from './codex-arguments';
import { formatStatusline, terminalText } from './statusline-format';

export { formatStatusline, terminalText };
const localized = (language: Locale, ko: string, en: string, zh: string) => language === 'ko' ? ko : language === 'zh-CN' ? zh : en;

const footerItems = ['model-with-reasoning', 'context-remaining', 'five-hour-limit', 'weekly-limit', 'current-dir'];
export function accountLabel(account: Account, accounts: readonly Account[], language: Locale = 'ko') {
  const name = terminalText(account.name), email = terminalText(account.email);
  const qualifier = terminalText(accountQualifier(account, accounts, false));
  const label = [name || email || localized(language, '계정 미확인', 'Account unknown', '账号未知'), qualifier].filter(Boolean).join(' · ');
  return name && email && email !== name ? `${label} <${email}>` : label;
}
export function codexChoiceLabels(home: string, accounts: Account[], language: Locale) {
  const labels = new Map<string, string>();
  for (const account of accounts) {
    if (account.provider !== 'codex') continue;
    const directory = realpathSync(account.directory);
    labels.set(directory, labels.has(directory) ? localized(language, '공통본', 'Shared version', '共享版本') : accountLabel(account, accounts, language));
  }
  const defaults = join(realpathSync(home), '.codex');
  return (profile: string) => {
    const path = realpathSync(profile);
    return labels.get(path) ?? (path === defaults ? localized(language, '원래 Codex', 'Original Codex CLI', '原始 Codex CLI') : terminalText(basename(path)));
  };
}
export const commandKind = (provider: Provider, args: string[]) => provider === 'claude' ? parseClaudeArguments(args).kind : codexCommandKind(args);
export const changesLogin = (provider: Provider, args: string[]) => provider === 'claude' ? claudeChangesLogin(args) : codexChangesLogin(args);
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
export function presentation(account: Account, accounts: readonly Account[], settings: Pick<Settings, 'unifiedStatusline' | 'accountBanner'> & Partial<Pick<Settings,'language'>>, args: string[], interactive: boolean, runtime: string, bundleDirectory: string, overlays?: ClaudeSettingsOverlays, limitsFile?: string) {
  let result = [...args];
  if (!interactive) return { args: result, banner: '' };
  if (settings.unifiedStatusline !== false) {
    let addition: string[] = [];
    if (account.provider === 'claude') {
      const label = Buffer.from(accountLabel(account, accounts, settings.language ?? 'en')).toString('base64');
      const nativeCliExec = nativeStatuslineBinary(bundleDirectory);
      const command = nativeCliExec
        ? `exec ${shellQuote(nativeCliExec)} --swapdesk-statusline ${shellQuote(label)}${limitsFile ? ` ${shellQuote(limitsFile)}` : ''}`
        : `ELECTRON_RUN_AS_NODE=1 ${shellQuote(runtime)} ${shellQuote(join(bundleDirectory, 'statusline.cjs'))} ${shellQuote(label)}`;
      const argument = claudeSettingsArgument(args);
      const statusLine = { type: 'command', command };
      if (!argument) addition = ['--settings', JSON.stringify({ statusLine })];
      else {
        const value = argument.inline ? args[argument.index].slice('--settings='.length) : args[argument.index];
        const supplied = readClaudeSettings(value ?? '', undefined, () => overlays?.warnings.push(statuslineOmitted));
        if (supplied && !Object.hasOwn(supplied.value, 'statusLine')) result = augmentClaudeSettings(result, { statusLine }, overlays);
      }
    }
    if (account.provider === 'codex' && !codexConfigOverrides(args).some(override => override.key.length === 2 && override.key[0] === 'tui' && override.key[1] === 'status_line')) addition = ['-c', `tui.status_line=${JSON.stringify(footerItems)}`];
    const end = result.indexOf('--');
    result.splice(end < 0 ? result.length : end, 0, ...addition);
  }
  return { args: result, banner: settings.accountBanner !== false ? `SwapDesk · ${account.provider === 'claude' ? 'Claude Code' : 'Codex'} · ${accountLabel(account, accounts, settings.language ?? 'en')}\r\n` : '' };
}
// A launch continues when its records cannot be saved. Report only a bounded error code.
export function launchRecordNotice(record: 'history' | 'work', error: unknown, language: Locale) {
  const failure = error as { code?: unknown; errcode?: unknown } | undefined;
  const code = typeof failure?.code === 'string' && /^(?:ERR_SQLITE_[A-Z_]+|SQLITE_[A-Z_]+|EACCES|EPERM|EROFS|ENOSPC|EIO|ENOENT)$/.test(failure.code) ? failure.code : 'UNKNOWN';
  const detail = code + (typeof failure?.errcode === 'number' && Number.isSafeInteger(failure.errcode) ? `/${failure.errcode}` : '');
  const lines = record === 'history' ? [
    localized(language, '실행 이력을 저장하지 못했습니다. 사용량 귀속은 다음 앱 실행에서 확인하세요.', 'Could not save execution history. Check usage attribution on the next app launch.', '无法保存运行历史，请在下次启动应用时检查用量归属。'),
    localized(language, `실행 이력 오류 (execution history error ${detail})`, `execution history error ${detail}`, `运行历史错误 (execution history error ${detail})`),
  ] : [
    localized(language, `이 작업을 기록하지 못해 기기 화면에 표시되지 않습니다. (work record error ${detail})`, `Could not record this work, so the device view will not show it. (work record error ${detail})`, `无法记录此任务，设备页面将不会显示。(work record error ${detail})`),
  ];
  return lines.map(line => `SwapDesk: ${line}\n`).join('');
}
