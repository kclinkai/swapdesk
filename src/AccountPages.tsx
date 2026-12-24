import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Icon } from './icons';
import { t } from './i18n';

type Group<T> = { key: string; accounts: T[] };
type Page<T> = { start: number; end: number; groups: Group<T>[] };
/** Where a list was left. Its owner keeps this for a list that is mounted only while its screen is shown. */
export type ListPlace<Filters = object | string> = { filters?: Filters; index: number; scroll?: number };

export const accountPageSize = 24;

// Keep peers together for comparison unless the group needs a page of its own.
export function accountPages<T>(groups: Group<T>[]) {
  let page: Page<T> = { start: 0, end: 0, groups: [] };
  const pages = [page];
  for (const { key, accounts } of groups) {
    for (let offset = 0; offset < accounts.length; offset += accountPageSize) {
      if (page.groups.length && page.end - page.start + accounts.length - offset > accountPageSize) {
        page = { start: page.end, end: page.end, groups: [] };
        pages.push(page);
      }
      const rows = accounts.length <= accountPageSize ? accounts : accounts.slice(offset, offset + accountPageSize);
      page.groups.push({ key, accounts: rows });
      page.end += rows.length;
    }
  }
  return pages;
}

export function useAccountPages<T extends { id: string }>(groups: Group<T>[], filters?: object | string, revealId?: string | null, labels?: { previous: string; page: string; next: string }, place?: RefObject<ListPlace | null>) {
  const pages = useMemo(() => accountPages(groups), [groups]);
  const last = pages.length - 1;
  const target = useMemo(
    () => revealId ? pages.findIndex(page => page.groups.some(group => group.accounts.some(a => a.id === revealId))) : -1,
    [pages, revealId],
  );
  const [selection, setSelection] = useState(() => {
    const left = place?.current;
    return { filters, revealId, target, index: target >= 0 ? target : left && left.filters === filters ? left.index : 0 };
  });
  const requested = target >= 0 && (target !== selection.target || selection.revealId !== revealId) ? target : filters !== selection.filters ? 0 : selection.index;
  const index = Math.min(last, Math.max(0, requested));
  useEffect(() => {
    if (selection.filters !== filters || selection.revealId !== revealId || selection.target !== target || selection.index !== index) {
      setSelection({ filters, revealId, target, index });
    }
  }, [filters, revealId, target, index, selection]);
  const scroll = useRef<HTMLDivElement>(null);
  const select = useRef<HTMLSelectElement>(null);
  const initialized = useRef(false);
  useLayoutEffect(() => {
    if (place && (place.current?.filters !== filters || place.current?.index !== index)) place.current = { filters, index };
    // A new list starts at the top. Writing scrollTop during mount forces a synchronous layout.
    if (initialized.current && scroll.current) scroll.current.scrollTop = 0;
    initialized.current = true;
  }, [index, filters]);
  const change = (index: number, below: boolean) => {
    setSelection({ filters, revealId, target, index });
    // The next page starts at the top of the list, so focus moves to the control there.
    if (below) {
      select.current?.focus({ preventScroll: true });
      select.current?.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (index === 0 || index === last) select.current?.focus({ preventScroll: true });
    if (scroll.current && scroll.current.getBoundingClientRect().top < 0) scroll.current.scrollIntoView({ block: 'start' });
  };
  const controls = (below: boolean) => last > 0 && <div className="account-pages">
    <button type="button" className="icon-button" aria-label={labels?.previous ?? t("이전 계정 페이지")} title={labels?.previous ?? t("이전 계정 페이지")} disabled={index === 0} onClick={() => change(index - 1, below)}><Icon name="chevron"/></button>
    <select ref={below ? undefined : select} aria-label={labels?.page ?? t("계정 페이지")} value={index} onChange={event => change(Number(event.currentTarget.value), below)}>
      {pages.map(({ start, end }, i) => <option key={i} value={i}>{start + 1}–{end} / {pages[last].end}</option>)}
    </select>
    <button type="button" className="icon-button" aria-label={labels?.next ?? t("다음 계정 페이지")} title={labels?.next ?? t("다음 계정 페이지")} disabled={index === last} onClick={() => change(index + 1, below)}><Icon name="chevron"/></button>
  </div>;
  return { groups: pages[index].groups, count: pages[last].end, pager: controls(false), pagerBelow: controls(true), scroll };
}
