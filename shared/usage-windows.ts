import type { Provider, Usage, UsageWindow } from './types';

// Provider IDs, display names and CLI aliases can use different separators and date suffixes.
function modelKey(value: string) {
  return value.trim().toLowerCase().replace(/[\s._]+/g, '-').replace(/^claude-/, '').replace(/-(?:latest|[0-9]{8})$/, '')
    .replace(/^(\d+(?:-\d+)*)-(opus|haiku|sonnet|fable)$/, '$2-$1');
}
export function claudeModelLimit(window: UsageWindow, model: string | null) {
  const prefix = window.key.startsWith('weekly_scoped:') ? 'weekly_scoped:' : 'seven_day_';
  if (!window.key.startsWith(prefix)) return false;
  if (model === null) return true;
  const selected = modelKey(model), scoped = modelKey(window.key.slice(prefix.length));
  const family = /^(?:haiku|opus|sonnet|fable)$/;
  const matches = (name: string) => name === selected || (family.test(name) && selected.startsWith(name + '-'))
    || (family.test(selected) && name.startsWith(selected + '-'));
  if (matches(scoped)) return true;
  return !/^(?:haiku|opus|sonnet|fable)-/.test(scoped) && matches(modelKey(window.label));
}

// Limit IDs can themselves contain colons. Match the whole normalized main key.
export function codexMainWindow(window: UsageWindow) {
  const match = /^codex:(primary|secondary):(?:0|unknown|([1-9]\d*))$/.exec(window.key);
  if (match) return { role: match[1], minutes: match[2] || undefined };
}

// Providers report the same reset a few seconds apart on each read.
export const RESET_DRIFT = 10 * 60_000;

/** The limits of the last report, and the exhausted limits that it left out. */
export function observedWindows({ windows, unreportedExhausted }: Usage) {
  return unreportedExhausted ? windows.concat(unreportedExhausted) : windows;
}

export type QuotaKind = 'short' | 'weekly' | 'fable';
export function quotaWindow(provider: Provider, windows: UsageWindow[], kind: QuotaKind): UsageWindow | undefined {
  if (provider === 'claude') {
    if (kind !== 'fable') return windows.find(w => w.key === (kind === 'short' ? 'five_hour' : 'seven_day'));
    return windows.reduce<UsageWindow | undefined>((highest, window) =>
      claudeModelLimit(window, 'fable') && (!highest || highest.usedPercent < window.usedPercent) ? window : highest, undefined);
  }
  if (kind === 'fable') return undefined;
  const duration = kind === 'short' ? '300' : '10080', opposite = kind === 'short' ? '10080' : '300';
  const role = kind === 'short' ? 'primary' : 'secondary';
  let assigned = false, byRole: UsageWindow | undefined, other: UsageWindow | undefined, durationOnly: UsageWindow | undefined;
  for (const window of windows) {
    const main = codexMainWindow(window);
    if (!main) {
      // A device snapshot can have a duration without a primary/secondary slot.
      if (window.key === 'codex:' + duration) durationOnly ??= window;
      continue;
    }
    if (main.minutes === duration) return window;
    if (main.minutes === opposite) { assigned = true; continue; }
    if (main.role === role) byRole ??= window;
    other ??= window;
  }
  return byRole ?? (assigned ? other : undefined) ?? durationOnly;
}
export function quotaWindows(provider: Provider, windows: UsageWindow[]) {
  return (['short', 'weekly', 'fable'] as const).flatMap(kind => {
    const window = quotaWindow(provider, windows, kind);
    return window ? [window] : [];
  });
}

/** What is left of a limit, as every window, menu and notification of the app shows it. */
export function quotaReading(usedPercent: number) {
  const remaining = Math.max(0, Math.min(100, 100 - usedPercent));
  const rounded = Number(remaining.toFixed(1));
  // Don't round a positive balance to zero or across the low-usage filter boundary.
  const percent = remaining > 0 && remaining < 1 ? '<1%' :
    remaining > 20 && rounded === 20 ? '>20%' :
    remaining < 100 && rounded === 100 ? '<100%' : `${rounded}%`;
  return { remaining, percent };
}
