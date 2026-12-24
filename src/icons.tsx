import type { CSSProperties } from 'react';
const paths = {
  edit: 'M14 6l4 4 M4 20l5-1L21 7a2 2 0 0 0 0-3l-1-1a2 2 0 0 0-3 0L5 15z M13 20h7',
  command: 'M9 9H6a3 3 0 1 1 3-3v12a3 3 0 1 1-3-3h12a3 3 0 1 1-3 3V6a3 3 0 1 1 3 3H9',
  history: 'M3.8 3.8v4.5h4.5 M3.8 8.3A9 9 0 1 1 4.6 17.1 M12 7v5l3 2',
  help: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0 M9.3 9a2.7 2.7 0 1 1 4.3 2.2Q12 12 12 13.2 M12 16.8h.01',
  info: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0 M12 11.2v5.3 M12 7.6h.01',
  monitor: 'M4 4h16q1.5 0 1.5 1.5v10Q21.5 17 20 17H4q-1.5 0-1.5-1.5v-10Q2.5 4 4 4 M12 17v3 M8 20h8',
  globe: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0 M3 12h18 M12 3a4 9 0 0 1 0 18a4 9 0 0 1 0-18',
  download: 'M12 4v11 M7.5 10.5L12 15l4.5-4.5 M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3',
  database: 'M4 6a8 3 0 0 0 16 0a8 3 0 0 0-16 0 M4 6v12a8 3 0 0 0 16 0V6 M4 12a8 3 0 0 0 16 0',
  chart: 'M4 4v15a1 1 0 0 0 1 1h15 M9 16v-4 M14 16V6 M19 16v-7',
  archive: 'M3 4h18v4H3z M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8 M10 12h4',
  chat: 'M20 4H4a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h3v4l5-4h8a1 1 0 0 0 1-1V5a1 1 0 0 0-1-1 M8 9h8 M8 12.5h5',
  code: 'M8 7l-5 5 5 5 M16 7l5 5-5 5 M13.5 5l-3 14',
  devices: 'M9 17H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h13a1 1 0 0 1 1 1v3 M6.5 20.5H9 M13 11h7.5a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H13a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1 M16 18h1.5',
  copy: 'M11 9h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z M5 15a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2',
  switch: 'M4 7h16 M16 3l4 4-4 4 M20 17H4 M8 13l-4 4 4 4',
  sliders: 'M4 5h2.75 M11.25 5h8.75 M11.25 5a2.25 2.25 0 1 1-4.5 0a2.25 2.25 0 0 1 4.5 0 M4 12h8.75 M17.25 12h2.75 M17.25 12a2.25 2.25 0 1 1-4.5 0a2.25 2.25 0 0 1 4.5 0 M4 19h5.75 M14.25 19h5.75 M14.25 19a2.25 2.25 0 1 1-4.5 0a2.25 2.25 0 0 1 4.5 0',
  sort: 'M7 9l5-5 5 5 M7 15l5 5 5-5',
  'arrow-up': 'M12 19V5 M6 11l6-6 6 6',
  'arrow-down': 'M12 5v14 M6 13l6 6 6-6',
  grid: 'M4.5 3.5h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1z M14.5 3.5h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1z M4.5 13.5h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1z M14.5 13.5h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1z',
  users: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M16 3a4 4 0 0 1 0 8 M22 21v-2a4 4 0 0 0-3-3.87 M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0',
  terminal: 'M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1 M7 8l4 4-4 4 M14 16h3',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0 M12 7v5l3 2',
  ticket: 'M3 7a1 1 0 0 1 1-1h16a1 1 0 0 1 1 1v3a2 2 0 0 0 0 4v3a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-3a2 2 0 0 0 0-4V7 M15 6v2 M15 11.5v1 M15 16v2',
  settings: 'M12 9a3 3 0 1 1 0 6 3 3 0 0 1 0-6 M10.5 5.1L10.7 2.5L13.3 2.5L13.5 5.1L15.8 6L17.8 4.4L19.6 6.2L18 8.2L18.9 10.5L21.5 10.7L21.5 13.3L18.9 13.5L18 15.8L19.6 17.8L17.8 19.6L15.8 18L13.5 18.9L13.3 21.5L10.7 21.5L10.5 18.9L8.2 18L6.2 19.6L4.4 17.8L6 15.8L5.1 13.5L2.5 13.3L2.5 10.7L5.1 10.5L6 8.2L4.4 6.2L6.2 4.4L8.2 6Z',
  plus: 'M12 5v14 M5 12h14',
  'arrow-right': 'M5 12h14 M13 6l6 6-6 6',
  refresh: 'M18.6 3.5v4h-4 M5.4 20.5v-4h4 M4.1 10.7a8 8 0 0 1 14.5-3.2 M19.9 13.3a8 8 0 0 1-14.5 3.2',
  folder: 'M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z',
  external: 'M14 3h7v7 M21 3l-11 11 M10 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5',
  play: 'M7 4.5l12.5 7.5L7 19.5z', pause: 'M8 5v14 M16 5v14', close: 'M6 6l12 12 M6 18L18 6',
  chevron: 'M9 5l7 7-7 7',
  search: 'M20 20l-5-5 M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0',
  activity: 'M2 12h4l3-9 6 18 3-9h4', check: 'M5 12l4 4L19 6',
  alert: 'M12 3L2 21h20z M12 8.5v4.5 M12 17.2h.01',
  bell: 'M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9 M10 21h4',
  bolt: 'M13 2L4 14h7l-1 8 10-12h-7z', link: 'M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-2 2 M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l2-2',
} as const;
export type IconName = keyof typeof paths;
export const ICON_NAMES = Object.keys(paths) as readonly IconName[];
export function Icon({ name, className = '', style }: { name: IconName; className?: string; style?: CSSProperties }) {
  if (!(name in paths)) throw new Error(`Unknown icon: ${name}`);
  return <svg className={`icon ${className}`} style={style} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="var(--relay-icon-stroke, 1.75)" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]}/></svg>;
}
const CLAUDE_MARK = 'M18 12L21.8 12 M17.2 15L20.5 16.9 M15 17.2L16.9 20.5 M12 18L12 21.8 M9 17.2L7.1 20.5 M6.8 15L3.5 16.9 M6 12L2.2 12 M6.8 9L3.5 7.1 M9 6.8L7.1 3.5 M12 6L12 2.2 M15 6.8L16.9 3.5 M17.2 9L20.5 7.1';
const CODEX_MARK = 'M12 2.4L20.3 7.2v9.6L12 21.6L3.7 16.8V7.2z M7.3 9.3L10.2 12l-2.9 2.7 M13.1 14.7h3.6';
export function ProviderMark({ provider, decorative = false, size, id }: { provider: 'claude' | 'codex'; decorative?: boolean; id?: string; size?: 'sm' | 'md' | 'lg' }) {
  const sizeClass = size === 'sm' ? ' provider-mark-sm' : size === 'lg' ? ' provider-mark-lg' : '';
  return <span id={id} className={`provider-mark ${provider}${sizeClass}`} aria-hidden={decorative || undefined} role={decorative ? undefined : 'img'} aria-label={decorative ? undefined : provider === 'claude' ? 'Claude Code' : 'Codex'}>{provider === 'claude' ? <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="var(--relay-provider-stroke, 1.75)" strokeLinecap="round" aria-hidden="true"><path d={CLAUDE_MARK}/></svg> : <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="var(--relay-provider-stroke, 1.75)" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={CODEX_MARK}/></svg>}</span>;
}
