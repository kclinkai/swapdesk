import { stripVTControlCharacters } from 'node:util';
import { quotaReading } from '../shared/usage-windows';
import { terminalColor, type TerminalTheme } from './terminal-colors';

export const terminalText = (value: unknown, limit = 160) => typeof value === 'string'
  ? stripVTControlCharacters(value).replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, limit) : '';

const percent = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : null;
const left = (used: number | null) => used === null ? '—' : `${quotaReading(used).percent} left`;
function resetTimestamp(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const timestamp = value * 1000;
  return Number.isFinite(new Date(timestamp).getTime()) ? timestamp : null;
}
function resetDate(timestamp: number) {
  const date = new Date(timestamp), pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
// The status line is English regardless of app language: session details first, then all quota windows on one line.
export function formatStatusline(input: unknown, label: string, now = Date.now(), theme: TerminalTheme = 'dark') {
  const data = input && typeof input === 'object' ? input as Record<string, any> : {};
  const model = terminalText(data.model?.display_name) || terminalText(data.model?.id) || 'Claude';
  const effort = terminalText(data.effort?.level, 12);
  const contextLeft = percent(data.context_window?.remaining_percentage);
  const context = contextLeft === null ? percent(data.context_window?.used_percentage) : 100 - contextLeft;
  const quota = (key: string, title: string) => {
    const window = data.rate_limits?.[key], used = percent(window?.used_percentage), reset = resetTimestamp(window?.resets_at);
    const expired = reset !== null && reset <= now;
    const known = expired ? null : used;
    const date = expired || reset === null ? '—' : resetDate(reset);
    return terminalColor(`${title} ${left(known)} (${date})`, known === null ? 'muted' : 'limit', theme);
  };
  const cwd = terminalText(data.workspace?.current_dir ?? data.cwd);
  const header = [
    terminalColor(`${model}${effort ? ` ${effort}` : ''}`, 'model', theme),
    terminalColor(`Context ${left(context)}`, context === null ? 'muted' : 'context', theme),
    terminalColor(cwd, 'path', theme), terminalColor(terminalText(label), 'account', theme),
  ].filter(Boolean).join(terminalColor(' · ', 'muted', theme));
  const quotas = [quota('five_hour', '5hr'), quota('seven_day', 'Weekly'), ...(data.rate_limits?.spend_limit ? [quota('spend_limit', 'Spend')] : [])];
  return [header, quotas.join(terminalColor(', ', 'muted', theme))].join('\n');
}
