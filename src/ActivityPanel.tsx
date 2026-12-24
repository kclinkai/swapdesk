import { formatFullDateTime, t, displayMessage, useLocale } from './i18n';
import { memo, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import type { Activity, Snapshot } from '../shared/types';
import { accountLabels, accountSearchLabels } from '../shared/account-label';
import { isAccountRemoved } from '../shared/account-removal';
import { recentDays, startOfDay } from '../shared/calendar-date';
import { displayEmails, emailsHidden } from '../shared/email-display';
import { ActivityIcon, activityTone, type ActivityTone } from './ActivityIcon';
import { Button } from './Button';
import { NoResults } from './Empty';
import { Icon } from './icons';

const ACTIVITY_PAGE_SIZE = 50;

function isPathDetail(level: Activity['level'], detail: string) {
  return level !== 'error' && detail.startsWith('/') && !detail.includes('\n');
}

const ActivityRow = memo(function ActivityRow({ tone, title, detail, path, ownerName, ownerId, at, timestamp, details }: {
  tone: ActivityTone; title: string; detail: string; path: string; ownerName: string; ownerId?: string;
  at: number; timestamp: string; details: (id: string) => void;
}) {
  // One entry can cover several work sessions, each on its own line.
  const lines = detail.includes('\n') ? detail.split('\n') : undefined;
  return <div className="activity-row full event"><ActivityIcon tone={tone}/><div><strong>{title}</strong>
    <p>{ownerId
      ? <button className="text-button activity-account" aria-label={t("계정 상세 열기") + ' · ' + ownerName} aria-haspopup="dialog"
          onClick={() => details(ownerId)}>{ownerName}<Icon name="chevron"/></button>
      : ownerName}
    {detail && !lines && <> · {path ? <code title={path !== detail ? path : undefined}>{detail}</code> : detail}</>}</p>
    {lines && <ul>{lines.map((line, index) => <li key={index}>{line}</li>)}</ul>}
  </div><time dateTime={new Date(at).toISOString()}>{timestamp}</time></div>;
});

export function ActivityPanel({ accounts: registered, activities, visible, details }: Pick<Snapshot, 'accounts' | 'activities'> & { visible: boolean; details: (id: string) => void }) {
  const [query, setQuery] = useState(''), [account, setAccount] = useState('all'), [provider, setProvider] = useState('all'), [level, setLevel] = useState('all'), [period, setPeriod] = useState('all');
  const deferredQuery = useDeferredValue(query);
  const [limit, setLimit] = useState(ACTIVITY_PAGE_SIZE);
  const [today, setToday] = useState(() => startOfDay(new Date()));
  const searchInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!visible || period === 'all') return;
    let timer: ReturnType<typeof setTimeout>;
    function refresh() {
      clearTimeout(timer);
      if (document.hidden) return;
      const now = new Date(); setToday(startOfDay(now));
      timer = setTimeout(refresh, startOfDay(now, 1) - now.getTime());
    }
    refresh(); document.addEventListener('visibilitychange', refresh);
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', refresh); };
  }, [period, activities, visible]);
  // Clearing disables or removes the button that did it.
  const reset = () => { setQuery(''); setAccount('all'); setProvider('all'); setLevel('all'); setPeriod('all'); searchInput.current?.focus(); };
  const accountSignature = useMemo(
    () => JSON.stringify(registered.map(a => [a.id, a.provider, a.name, a.email, a.directory, a.createdAt])),
    [registered],
  );
  const owners = useMemo(() => new Map(registered.map(value => [value.id, value])), [accountSignature]);
  const hidden = emailsHidden();
  const labels = useMemo(() => accountLabels(registered), [accountSignature, hidden]);
  const searched = useMemo(() => accountSearchLabels(registered), [accountSignature]);
  const locale = useLocale();
  const rows = useMemo(() => {
    const removedNames = new Map(activities.flatMap(event => event.accountId && isAccountRemoved(event.title) && event.detail ? [[event.accountId, event.detail]] : []));
    return activities.map(event => {
    const owner = owners.get(event.accountId ?? ''), service = owner?.provider ?? event.provider;
    const removedLabel = service ? t('제거된 계정 ({0})', [service === 'claude' ? 'Claude' : 'Codex']) : t('제거된 계정');
    const ownerName = labels.get(event.accountId ?? '') ?? (!event.accountId ? 'SwapDesk'
      : [removedNames.get(event.accountId), removedLabel].filter(Boolean).join(' · '));
    const title = displayMessage(event.title), saved = isAccountRemoved(event.title) ? '' : event.detail ?? '';
    const detail = displayMessage(saved), path = isPathDetail(event.level, saved) ? displayEmails(saved) : '';
    const search = `${title} ${detail} ${ownerName} ${event.title} ${event.detail ?? ''} ${searched.get(event.accountId ?? '') ?? ''}`.normalize('NFKC').trim().toLocaleLowerCase();
    return { event, tone: activityTone(event), owner, ownerName, service, title, detail, path, search, removed: !!event.accountId && !owner };
    });
  }, [activities, owners, labels, searched, locale, hidden]);
  const hasRemoved = rows.some(row => row.removed);
  const accountFilter = owners.has(account) || account === 'removed' && hasRemoved ? account : 'all';
  const accounts = provider === 'all' ? registered : registered.filter(a => a.provider === provider);
  const changeProvider = (next: string) => {
    const selected = owners.get(account);
    if (next !== 'all' && selected && selected.provider !== next) setAccount('all');
    setProvider(next);
  };
  const needle = deferredQuery.normalize('NFKC').trim().toLocaleLowerCase();
  const hasFilters = Boolean(query || accountFilter !== 'all' || provider !== 'all' || level !== 'all' || period !== 'all');
  const since = period === 'all' ? 0 : recentDays(Number(period), new Date(today));
  const events = useMemo(() => rows.filter(({ event, tone, service, search, removed }) =>
    (accountFilter === 'all' || (accountFilter === 'removed' ? removed : event.accountId === accountFilter))
    && (provider === 'all' || service === provider) && (level === 'all' || tone === level)
    && event.at >= since && search.includes(needle)),
  [rows, accountFilter, provider, level, since, needle]);
  useEffect(() => { setLimit(ACTIVITY_PAGE_SIZE); }, [needle, accountFilter, provider, level, period]);
  const shown = events.slice(0, limit);
  const remaining = events.length - shown.length;
  return <section className="panel" aria-label={t("활동 기록")}><div className="dashboard-filters"><label className="search-input dashboard-search"><Icon name="search"/><input ref={searchInput} aria-label={t("활동 검색")} placeholder={t("활동 검색")} type="search" value={query} onChange={e => setQuery(e.target.value)}/></label><label>{t("계정")}<select aria-label={t("활동 계정")} value={accountFilter} onChange={e => setAccount(e.target.value)}><option value="all">{t("전체 계정")}</option>{accounts.map(a => <option key={a.id} value={a.id}>{labels.get(a.id)}</option>)}{hasRemoved && <option value="removed">{t("제거된 계정")}</option>}</select></label><label>{t("서비스")}<select aria-label={t("활동 서비스")} value={provider} onChange={e => changeProvider(e.target.value)}><option value="all">{t("전체 서비스")}</option><option value="claude">Claude Code</option><option value="codex">Codex</option></select></label><label>{t("결과")}<select aria-label={t("활동 결과")} value={level} onChange={e => setLevel(e.target.value)}><option value="all">{t("전체 결과")}</option><option value="info">{t("안내")}</option><option value="success">{t("성공")}</option><option value="warning">{t("확인 필요")}</option><option value="error">{t("오류")}</option></select></label><label>{t("기간")}<select aria-label={t("활동 기간")} value={period} onChange={e => setPeriod(e.target.value)}><option value="all">{t("전체 기간")}</option><option value="1">{t("오늘")}</option><option value="7">{t("최근 7일")}</option><option value="30">{t("최근 30일")}</option></select></label><button type="button" className="text-button" disabled={!hasFilters} title={!hasFilters ? t("초기화할 필터가 없습니다.") : undefined} onClick={reset}>{t("필터 초기화")}</button></div><p className="form-help" role="status">{t("{0} / {1}개 기록", [events.length, activities.length])}</p>
    {shown.map(({ event, tone, title, detail, path, ownerName, owner }) => <ActivityRow key={event.id}
      tone={tone} title={title} detail={detail} path={path} ownerName={ownerName} ownerId={owner?.id}
      at={event.at} timestamp={formatFullDateTime(event.at)} details={details}/>)}
    {remaining > 0 && <div className="row-controls" style={{ marginTop: 'var(--dos-space-5)', justifyContent: 'center' }}><Button small type="button" onClick={() => setLimit(n => n + ACTIVITY_PAGE_SIZE)}>{t("더 보기 ({0}개 남음)", [remaining])}</Button></div>}
    {!events.length && (activities.length ? <NoResults showAll={reset}>{t("조건에 맞는 활동이 없습니다.")}</NoResults>
      : <div className="quiet-empty"><Icon name="history"/><p>{t("아직 활동이 없습니다.")}</p></div>)}</section>;
}
