import { memo, useEffect, useLayoutEffect, useRef } from 'react';
import { keyboardTaken } from './action-focus';
import { Icon, type IconName } from './icons';
import { intlLocale, t, useLocale } from './i18n';

export type Page = 'overview' | 'accounts' | 'sessions' | 'automation' | 'resets' | 'activity' | 'usage' | 'settings';
export const navigation: { id: Page; title: string; icon: IconName }[] = [
  { id: 'overview', title: '대시보드', icon: 'grid' },
  { id: 'accounts', title: '계정', icon: 'users' },
  { id: 'sessions', title: '작업 세션', icon: 'terminal' },
  { id: 'usage', title: '사용량·비용', icon: 'chart' },
  { id: 'automation', title: '자동 개시', icon: 'bolt' },
  { id: 'resets', title: '리셋권', icon: 'ticket' },
  { id: 'activity', title: '활동 기록', icon: 'history' },
  { id: 'settings', title: '설정', icon: 'settings' },
];

export function navTitle(entry: typeof navigation[number]): string {
  return entry.id === 'accounts' && intlLocale().startsWith('en') ? 'Accounts' : t(entry.title);
}

export function focusPageHeading() {
  window.scrollTo({ top: 0, left: 0 });
  // The large terminal hides the heading. Its button shows it again.
  const heading = document.querySelector<HTMLElement>('[data-wide] .terminal-panel > :not([hidden]) .terminal-size') ?? document.querySelector<HTMLElement>('.page-heading h1');
  heading?.focus({ preventScroll: true });
}

export const Navigation = memo(function Navigation({ page, navigate, jump, accounts, running, waiting, version, onNewSession, onRefreshAll }: {
  page: Page; navigate: (next: Page) => void; jump: () => void; accounts: number; running: number; waiting: number; version: string;
  onNewSession?: () => void; onRefreshAll?: () => void;
}) {
  useLocale();
  const sidebar = useRef<HTMLElement>(null);
  useEffect(() => {
    const root = sidebar.current!;
    // Zoom can move a focused button outside the menu, including while a dialog owns focus.
    function reveal() {
      const active = document.activeElement;
      if (!(active instanceof HTMLElement) || !root.contains(active) || !active.matches(':focus-visible')) return;
      const nearest = { block: 'nearest', inline: 'nearest', container: 'nearest' } as const;
      active.scrollIntoView(nearest);
    }
    const observer = new ResizeObserver(reveal);
    observer.observe(root);
    root.addEventListener('focusin', reveal);
    return () => { observer.disconnect(); root.removeEventListener('focusin', reveal); };
  }, []);
  useLayoutEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.repeat || !event.metaKey || event.ctrlKey || event.altKey) return;
      if (keyboardTaken()) return;
      const key = event.key.toLowerCase();
      if (event.shiftKey) {
        if (key === 'r' && onRefreshAll) {
          event.preventDefault();
          onRefreshAll();
        }
        return;
      }
      if (key === 'k') {
        event.preventDefault(); jump(); return;
      }
      if (key === 'n' && onNewSession) {
        event.preventDefault(); onNewSession(); return;
      }
      if (key === 'f') {
        const inputs = Array.from(document.querySelectorAll<HTMLInputElement>('.page input[type="search"]:not(:disabled)'));
        const target = inputs.find(input => !input.closest('[hidden]') && input.getClientRects().length > 0);
        if (target) {
          event.preventDefault();
          target.focus();
          target.select();
        }
        return;
      }
      const index = event.key === ',' ? navigation.length - 1 : Number(event.key) - 1;
      if (!Number.isInteger(index) || !navigation[index]) return;
      event.preventDefault(); navigate(navigation[index].id);
    }
    document.addEventListener('keydown', shortcut);
    return () => document.removeEventListener('keydown', shortcut);
  }, [navigate, jump, onNewSession, onRefreshAll]);
  const versionLabel = version === 'development' ? 'vdev' : `v${version}`;
  function item(entry: typeof navigation[number], index: number) {
    const { id, icon } = entry;
    const label = navTitle(entry);
    const count = id === 'accounts' ? accounts : id === 'sessions' && running > 0 ? running : null;
    const shortcutLabel = id === 'settings' ? `⌘${index + 1} / ⌘,` : `⌘${index + 1}`;
    const ariaShortcuts = id === 'settings' ? `Meta+${index + 1} Meta+,` : `Meta+${index + 1}`;
    return <button key={id} aria-current={page === id ? 'page' : undefined} className={`nav-item ${page === id ? 'selected' : ''}`}
      aria-keyshortcuts={ariaShortcuts} title={`${label}   ${shortcutLabel}`} onClick={() => navigate(id)}>
      <Icon name={icon}/><span>{label}</span>
      {id === 'sessions' && waiting > 0 && <span className="nav-count waiting" role="img" aria-label={t("응답 필요 {0}개", [waiting])} title={t("응답 필요 {0}개", [waiting])}><Icon name="alert"/>{waiting}</span>}
      {count !== null && <span className="nav-count">{count}</span>}
      {id === 'settings' && <span className="version" title={`v${version}`}>{versionLabel}</span>}
    </button>;
  }
  return <aside ref={sidebar} className="sidebar">
    <div className="window-drag"/>
    <div className="brand"><span className="brand-mark"><Icon name="link"/></span><span>Swap<span className="brand-light">Desk</span></span></div>
    <nav aria-label={t("주 메뉴")}>
      <div className="nav-label">{t("작업 공간")}</div>
      {navigation.slice(0, 3).map(item)}
      <div className="nav-label">{t("분석과 관리")}</div>
      {navigation.slice(3, -1).map((entry, i) => item(entry, i + 3))}
    </nav>
    <div className="sidebar-bottom">
      <div className="connection-box">
        <span className="connection-dot" aria-hidden="true"/>
        <div><strong>{t("로컬에서 실행 중")}</strong><small>{t("로그인 정보는 이 기기에 저장됩니다.")}</small></div>
      </div>
      {item(navigation.at(-1)!, navigation.length - 1)}
    </div>
  </aside>;
});
