import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import palette from '../shared/terminal-palette.json';

export type TerminalTheme = 'dark' | 'light' | 'ansi' | 'plain';
type Role = 'model' | 'context' | 'limit' | 'path' | 'account' | 'muted';
const rgb = (hex: string) => [1, 3, 5].map(start => parseInt(hex.slice(start, start + 2), 16));
const luminance = (color: number[]) => color.map(value => value / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
const contrast = (a: number[], b: number[]) => (Math.max(luminance(a), luminance(b)) + .05) / (Math.min(luminance(a), luminance(b)) + .05);
function foreground(role: Role, theme: 'dark' | 'light') {
  const colors = palette[theme], original = rgb(colors[role === 'muted' ? 'account' : role]), background = rgb(colors.background);
  const luma = Math.floor((77 * original[0] + 150 * original[1] + 29 * original[2]) / 256);
  const softened = original.map(channel => Math.floor((channel * 85 + luma * 15 + 50) / 100));
  if (contrast(softened, background) >= 4.5) return softened;
  const endpoint = theme === 'light' ? 0 : 255;
  for (let step = 1; step <= 255; step++) {
    const candidate = softened.map(channel => Math.round(channel + (endpoint - channel) * step / 255));
    if (contrast(candidate, background) >= 4.5) return candidate;
  }
  return [endpoint, endpoint, endpoint];
}
const colors = Object.fromEntries((['dark', 'light'] as const).map(theme => [theme, Object.fromEntries((Object.keys(palette.ansi) as Role[]).map(role => [role, foreground(role, theme).join(';')]))])) as Record<'dark' | 'light', Record<Role, string>>;

export function terminalColor(text: string, role: Role, theme: TerminalTheme) {
  if (!text || theme === 'plain') return text;
  const color = theme === 'ansi' ? palette.ansi[role] : `38;2;${colors[theme][role]}`;
  return `\x1b[0;${color}m${text}\x1b[0m`;
}
export function statuslineTheme(env = process.env, home = homedir()): TerminalTheme {
  if (env.NO_COLOR || env.FORCE_COLOR === '0' || env.TERM === 'dumb') return 'plain';
  let theme: unknown;
  try { theme = JSON.parse(readFileSync(env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, '.claude.json') : join(home, '.claude.json'), 'utf8')).theme; } catch {}
  if (typeof theme === 'string' && theme.endsWith('-ansi')) return 'ansi';
  if (typeof theme === 'string' && theme.startsWith('light')) return 'light';
  if (typeof theme === 'string' && theme.startsWith('dark')) return 'dark';
  return /(?:^|;)(?:7|15)$/.test(env.COLORFGBG ?? '') ? 'light' : 'dark';
}
