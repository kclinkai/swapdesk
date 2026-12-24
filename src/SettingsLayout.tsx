import { Children, isValidElement, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AppUpdatesPanel } from './AppUpdatesPanel';
import { DeviceSettings } from './DeviceSettings';
import { Icon, type IconName } from './icons';
import { t } from './i18n';

const compactQuery = '(max-width: 1240px), (max-height: 600px)';

export function SettingsLayout({ visible, managed, openDevices, dirtySections, children }: { visible: boolean; managed: boolean; openDevices: () => void; dirtySections?: Readonly<Record<string, boolean>>; children: ReactNode }) {
  const stack = useRef<HTMLDivElement>(null), index = useRef<HTMLDivElement>(null), menu = useRef<HTMLDetailsElement>(null);
  const resizing = useRef<HTMLElement | null>(null);
  const suspended = useRef<HTMLElement | null>(null);
  const interrupted = useRef<'devices' | 'common' | null>(null);
  const [compact, setCompact] = useState(() => matchMedia(compactQuery).matches);
  const [current, setCurrent] = useState('language');
  const [heldDrafts, setHeldDrafts] = useState('');
  const loading = useRef<MutationObserver | null>(null);
  function stopTracking() { loading.current?.disconnect(); loading.current = null; }
  function revealAfterResize(target: HTMLElement) {
    const rect = target.getBoundingClientRect();
    if (index.current?.contains(target) || rect.top < (menu.current?.offsetHeight ?? 0) || rect.bottom > window.innerHeight) {
      target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    // Rebase a pending read on the new scroll position, without restarting a cancelled watch.
    if (loading.current) { stopTracking(); keepShortcutVisible(target); }
  }
  useLayoutEffect(() => {
    if (!visible) { interrupted.current = null; if (menu.current) menu.current.open = false; return; }
    const root = stack.current!;
    const orderedAnchors = [...root.querySelectorAll<HTMLElement>('[data-focus], .device-settings > summary')];
    const anchors = [...orderedAnchors].reverse();
    const media = matchMedia(compactQuery);
    // An initial settings read may finish while the window is hidden or after it returns.
    const previous = suspended.current;
    let visibleField: Element | null = previous;
    let rafId = 0;
    suspended.current = null;
    function update() {
      const top = menu.current?.offsetHeight ?? 0;
      const focus = document.activeElement;
      const rect = focus && root.contains(focus) && !focus.closest('.save-draft') && focus.getBoundingClientRect();
      // Several shortcuts share a form. Use the last heading before the focused control.
      visibleField = rect && rect.bottom > top && rect.top < innerHeight ? focus : null;
      const focused = focus && visibleField && anchors.find(anchor =>
        anchor === focus || (anchor.compareDocumentPosition(focus) & Node.DOCUMENT_POSITION_FOLLOWING));
      const end = Math.ceil(scrollY + innerHeight) >= document.documentElement.scrollHeight;
      const reading = top + (innerHeight - top) / 4;
      const target = focused || (end ? anchors[0] : anchors.find(anchor => anchor.getBoundingClientRect().top <= reading));
      setCurrent(target?.dataset.focus ?? (target ? 'devices' : 'language'));
    }
    function scheduleUpdate() {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        update();
      });
    }
    function resize() {
      const focused = document.activeElement;
      // Respect a user who has scrolled away from an earlier field.
      const keep = focused instanceof HTMLElement && (focused === visibleField || index.current?.contains(focused)) ? focused : null;
      if (media.matches !== !!menu.current) {
        resizing.current = keep;
        setCompact(media.matches);
      } else if (keep) revealAfterResize(keep);
      update();
    }
    // Chromium blurs a removed input during the commit. Ignore ordinary blurs, even to the page body.
    let leavingPanel: 'devices' | 'common' | null = null;
    function leaving(event: FocusEvent) {
      const field = event.target;
      if (!managed) { interrupted.current = null; return; }
      if (event.relatedTarget || !(field instanceof HTMLElement)) return;
      leavingPanel = field.closest('.device-settings') ? 'devices' : field.closest('.cli-settings') ? 'common' : null;
      if (leavingPanel) queueMicrotask(() => { leavingPanel = null; });
    }
    const intersection = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver(() => scheduleUpdate(), { rootMargin: '-48px 0px -25% 0px', threshold: [0, 1] })
      : null;
    for (const anchor of orderedAnchors) intersection?.observe(anchor);
    const observer = new ResizeObserver(scheduleUpdate);
    for (const panel of root.children) observer.observe(panel);
    // These panels keep their own drafts, and their save bar shows them.
    const heldForms = ['cli-paths', 'cli-display'].map(target => [target, root.querySelector(`[data-focus="${target}"]`)?.closest('form')] as const);
    const syncDrafts = () => setHeldDrafts(heldForms.filter(([, form]) => form?.querySelector('.save-draft')).map(([target]) => target).join(' '));
    syncDrafts();
    const dirtyObserver = new MutationObserver(syncDrafts);
    for (const [, form] of heldForms) if (form) dirtyObserver.observe(form, { subtree: true, attributes: true, attributeFilter: ['class'] });
    root.addEventListener('focusin', update);
    root.addEventListener('focusout', leaving, true);
    window.addEventListener('scroll', scheduleUpdate, { passive: true });
    window.addEventListener('resize', resize);
    resize();
    if (previous && previous === document.activeElement) keepShortcutVisible(previous);
    if (interrupted.current) {
      const fallback = root.querySelector<HTMLElement>('[data-focus="cli-paths"]');
      if (!managed && document.activeElement === document.body) fallback?.focus();
      else {
        if (managed && document.activeElement === fallback)
          root.querySelector<HTMLElement>(interrupted.current === 'devices' ? '.device-settings > summary' : '[data-focus="common"]')?.focus();
        interrupted.current = null;
      }
    }
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      if (managed) interrupted.current = leavingPanel;
      suspended.current = loading.current && visibleField instanceof HTMLElement ? visibleField : null;
      stopTracking();
      intersection?.disconnect();
      observer.disconnect();
      dirtyObserver.disconnect();
      root.removeEventListener('focusin', update);
      root.removeEventListener('focusout', leaving, true);
      window.removeEventListener('scroll', scheduleUpdate);
      window.removeEventListener('resize', resize);
    };
  }, [visible, managed]);
  useLayoutEffect(() => {
    if (compact !== matchMedia(compactQuery).matches) return;
    const previous = resizing.current;
    resizing.current = null;
    if (!visible || !previous) return;
    if (document.activeElement === previous) return revealAfterResize(previous);
    if (previous.isConnected || document.activeElement !== document.body) return;
    if (menu.current) menu.current.open = true;
    const selector = previous instanceof HTMLButtonElement ? `button[value="${previous.value}"]` : '[aria-current]';
    index.current?.querySelector<HTMLElement>(selector)?.focus();
  }, [compact, visible]);
  function keepShortcutVisible(target: HTMLElement) {
    if (!visible || target.dataset.focus === 'common') return;
    // The first common-settings read can move both a shortcut and the field reached by Tab.
    const common = stack.current?.querySelector('[data-focus="common"]')?.parentElement;
    if (!common || !(common.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING) || common.querySelector('form, [role="alert"]')) return;
    const start = window.scrollY, initial = target.getBoundingClientRect().top;
    loading.current = new MutationObserver(() => {
      if (!common.querySelector('form, [role="alert"]')) return;
      stopTracking();
      if (document.activeElement !== target || window.scrollY !== start || !target.getClientRects().length) return;
      const rect = target.getBoundingClientRect();
      if (rect.top < (menu.current?.offsetHeight ?? 0) || rect.bottom > window.innerHeight) {
        window.scrollBy(0, rect.top - initial);
      }
    });
    loading.current.observe(common, { childList: true });
  }
  const ordered = useMemo(() => {
    const items = Children.toArray(children);
    const deviceIndex = items.findIndex(child => isValidElement(child) && child.type === DeviceSettings);
    if (deviceIndex < 0) return items;
    const [deviceNode] = items.splice(deviceIndex, 1);
    const updatesIndex = items.findIndex(child => isValidElement(child) && child.type === AppUpdatesPanel);
    if (updatesIndex >= 0) items.splice(updatesIndex, 0, deviceNode);
    else items.push(deviceNode);
    return items;
  }, [children]);
  const groups: ReadonlyArray<{ label: string; items: ReadonlyArray<readonly [string, string, IconName]> }> = [
    {
      label: t("기본"),
      items: [
        ['language', t("앱 언어"), 'globe'],
        ['appearance', t("화면"), 'monitor'],
      ],
    },
    {
      label: t("CLI"),
      items: [
        ['common', t("공통 CLI 설정"), 'settings'],
        ['cli-paths', t("CLI 연결"), 'code'],
        ['terminal', t("터미널 연동"), 'terminal'],
        ['cli-display', t("CLI 표시와 스킬"), 'sliders'],
        ['launch', t("실행과 연결"), 'play'],
        ['alerts', t("알림"), 'bell'],
      ],
    },
    {
      label: t("저장소·연결"),
      items: [
        ['data', t("데이터 저장 위치"), 'folder'],
        ['conversations', t("Codex 대화 저장 공간"), 'database'],
        ['devices', t("여러 기기 연결"), 'devices'],
      ],
    },
    {
      label: t("앱"),
      items: [
        ['updates', t("앱 업데이트"), 'download'],
      ],
    },
  ];
  const sections = groups.flatMap(group => group.items);
  const shortcuts = groups.flatMap(group => {
    const visibleItems = group.items.filter(([target]) => managed || (target !== 'common' && target !== 'devices' && target !== 'conversations'));
    if (!visibleItems.length) return [];
    return [
      <span key={`group-${group.label}`} className="settings-group-label" aria-hidden="true">{group.label}</span>,
      ...visibleItems.map(([target, label, icon]) => (
        <button key={target} type="button" value={target} aria-label={t("{0} 설정 위치로 이동", [label])}
          aria-current={current === target ? 'location' : undefined} onClick={() => {
            if (menu.current) menu.current.open = false;
            if (target === 'devices') { openDevices(); return; }
            const section = stack.current?.querySelector<HTMLElement>(`[data-focus="${target}"]`);
            section?.scrollIntoView({ block: 'start' });
            section?.focus({ preventScroll: true });
          }}><Icon name={icon}/><span>{label}</span>{(dirtySections?.[target] || heldDrafts.split(' ').includes(target)) && <span className="settings-index-dirty" role="img" aria-label={t("저장되지 않은 변경")} title={t("저장되지 않은 변경")}/>}</button>
      )),
    ];
  });
  const title = <strong>{t("설정 바로가기")}</strong>;
  return <div className="settings-layout" data-compact={compact || undefined}>
    <div ref={index} className="settings-index" role="group" aria-label={t("설정 바로가기")}>
      {compact ? <details ref={menu}
        onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false; }}
        onKeyDown={event => {
          if (event.key !== 'Escape' || !event.currentTarget.open) return;
          event.preventDefault();
          event.currentTarget.open = false;
          event.currentTarget.querySelector('summary')?.focus({ preventScroll: true });
        }}>
        <summary>{title}<span key={current}>{sections.find(([id]) => id === current)?.[1]}</span><Icon name="chevron"/></summary>
        <div>{shortcuts}</div>
      </details> : <>{title}{shortcuts}</>}
    </div>
    <div ref={stack} className="settings-stack" onFocus={event => keepShortcutVisible(event.target)} onBlur={stopTracking} onWheel={stopTracking}>{ordered}</div>
  </div>;
}
