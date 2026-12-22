import { formatFullDateTime, t, displayMessage, useLocale } from './i18n';
import { memo, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import type { Activity, Snapshot } from '../shared/types';
import { accountLabels, accountSearchLabels } from '../shared/account-label';
import { accountRemoved } from '../shared/account-removal';
import { emailsHidden } from '../shared/email-display';
import { Button } from './Button';
import { displayPath } from './display-path';
import { Icon } from './icons';

const ACTIVITY_PAGE_SIZE = 50;

function isPathDetail(level: Activity['level'], detail: string) {
  return level !== 'error' && detail.startsWith('/') && !detail.includes('\n');
}

const ActivityRow = memo(function ActivityRow({ level, title, detail, rawDetail, pathDetail, ownerName, ownerId, at, timestamp, details }: {
  level: Activity['level']; title: string; detail: string; rawDetail: string; pathDetail: boolean; ownerName: string; ownerId?: string;
  at: number; timestamp: string; details: (id: string) => void;
}) {
  return <div className="activity-row full"><span className={`activity-icon ${level}`}><Icon name={level === 'error' ? 'alert' : level === 'success' ? 'check' : 'activity'}/></span><div><strong>{title}</strong>
    {ownerId
      ? <button className="text-button activity-account" aria-label={t("계정 상세 열기") + ' · ' + ownerName} aria-haspopup="dialog"
          onClick={() => details(ownerId)}><span>{ownerName}</span><Icon name="chevron"/></button>
      : <small>{ownerName}</small>}
    {detail && (pathDetail
      ? <p title={rawDetail !== detail ? rawDetail : undefined}><code>{detail}</code></p>
      : <p>{detail}</p>)}
  </div><time dateTime={new Date(at).toISOString()}>{timestamp}</time></div>;
});

export function ActivityPanel({ accounts: registered, activities, home, visible, details }: Pick<Snapshot, 'accounts' | 'activities'> & { home?: string; visible: boolean; details: (id: string) => void }) {
  const [query, setQuery] = useState(''), [account, setAccount] = useState('all'), [provider, setProvider] = useState('all'), [level, setLevel] = useState('all'), [period, setPeriod] = useState('all');
  const deferredQuery = useDeferredValue(query);
  const [limit, setLimit] = useState(ACTIVITY_PAGE_SIZE);
  const [now, setNow] = useState(Date.now);
  const searchInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!visible || period === 'all') return;
    let timer: ReturnType<typeof setTimeout>;
    function refresh() {
      clearTimeout(timer);
      if (document.hidden) return;
      const time = Date.now(); setNow(time);
      const next = activities.reduce((boundary, event) => {
        const expires = event.at + Number(period) + 1;
        return expires > time ? Math.min(boundary, expires) : boundary;
      }, Infinity);
      if (Number.isFinite(next)) timer = setTimeout(refresh, Math.min(next - time, 2_147_483_647));
    }
    refresh(); document.addEventListener('visibilitychange', refresh);
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', refresh); };
  }, [period, activities, visible]);
  const reset = () => { setQuery(''); setAccount('all'); setProvider('all'); setLevel('all'); setPeriod('all'); };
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
    const removedNames = new Map(activities.flatMap(event => event.accountId && event.title === accountRemoved && event.detail ? [[event.accountId, event.detail]] : []));
    return activities.map(event => {
    const owner = owners.get(event.accountId ?? ''), service = owner?.provider ?? event.provider;
    const removedLabel = service ? t('제거된 계정 ({0})', [service === 'claude' ? 'Claude' : 'Codex']) : t('제거된 계정');
    const ownerName = labels.get(event.accountId ?? '') ?? (!event.accountId ? 'SwapDesk'
      : [removedNames.get(event.accountId), removedLabel].filter(Boolean).join(' · '));
    const title = displayMessage(event.title), rawDetail = event.title === accountRemoved ? '' : displayMessage(event.detail);
    const pathDetail = isPathDetail(event.level, rawDetail);
    const detail = pathDetail ? displayPath(rawDetail, home ?? '') : rawDetail;
    const search = `${title} ${rawDetail} ${detail} ${ownerName} ${event.title} ${event.detail ?? ''} ${searched.get(event.accountId ?? '') ?? ''}`.normalize('NFKC').trim().toLocaleLowerCase();
    return { event, owner, ownerName, service, title, detail, rawDetail, pathDetail, search, removed: !!event.accountId && !owner };
    });
  }, [activities, owners, labels, searched, home, locale, hidden]);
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
  const events = useMemo(() => rows.filter(({ event, service, search, removed }) =>
    (accountFilter === 'all' || (accountFilter === 'removed' ? removed : event.accountId === accountFilter))
    && (provider === 'all' || service === provider) && (level === 'all' || event.level === level)
    && (period === 'all' || now - event.at <= Number(period)) && search.includes(needle)),
  [rows, accountFilter, provider, level, period, now, needle]);
  useEffect(() => { setLimit(ACTIVITY_PAGE_SIZE); }, [needle, accountFilter, provider, level, period]);
  const shown = events.slice(0, limit);
  const remaining = events.length - shown.length;
  return <section className="panel" aria-label={t("활동 기록")}><div className="dashboard-filters"><label className="search-input dashboard-search"><Icon name="search"/><input ref={searchInput} aria-label={t("활동 검색")} placeholder={t("활동 검색")} type="search" value={query} onChange={e => setQuery(e.target.value)}/></label><label>{t("계정")}<select aria-label={t("활동 계정")} value={accountFilter} onChange={e => setAccount(e.target.value)}><option value="all">{t("전체 계정")}</option>{accounts.map(a => <option key={a.id} value={a.id}>{labels.get(a.id)}</option>)}{hasRemoved && <option value="removed">{t("제거된 계정")}</option>}</select></label><label>{t("서비스")}<select aria-label={t("활동 서비스")} value={provider} onChange={e => changeProvider(e.target.value)}><option value="all">{t("전체 서비스")}</option><option value="claude">Claude Code</option><option value="codex">Codex</option></select></label><label>{t("결과")}<select aria-label={t("활동 결과")} value={level} onChange={e => setLevel(e.target.value)}><option value="all">{t("전체 결과")}</option><option value="info">{t("안내")}</option><option value="success">{t("성공")}</option><option value="error">{t("오류")}</option></select></label><label>{t("기간")}<select aria-label={t("활동 기간")} value={period} onChange={e => setPeriod(e.target.value)}><option value="all">{t("전체 기간")}</option><option value="86400000">{t("최근 하루")}</option><option value="604800000">{t("최근 일주일")}</option><option value="2592000000">{t("최근 30일")}</option></select></label><button type="button" className="text-button" disabled={!hasFilters} title={!hasFilters ? t("초기화할 필터가 없습니다.") : undefined} onClick={reset}>{t("필터 초기화")}</button></div><p className="form-help" role="status">{t("{0} / {1}개 기록", [events.length, activities.length])}</p>
    {shown.map(({ event, title, detail, rawDetail, pathDetail, ownerName, owner }) => <ActivityRow key={event.id}
      level={event.level} title={title} detail={detail} rawDetail={rawDetail} pathDetail={pathDetail} ownerName={ownerName} ownerId={owner?.id}
      at={event.at} timestamp={formatFullDateTime(event.at)} details={details}/>)}
    {remaining > 0 && <div className="row-controls" style={{ marginTop: 'var(--dos-space-5)', justifyContent: 'center' }}><Button small type="button" onClick={() => setLimit(n => n + ACTIVITY_PAGE_SIZE)}>{t("더 보기 ({0}개 남음)", [remaining])}</Button></div>}
    {!events.length && <div className="quiet-empty"><Icon name={activities.length ? 'search' : 'history'}/><p>{activities.length ? t("조건에 맞는 활동이 없습니다.") : t("아직 활동이 없습니다.")}</p>{activities.length > 0 && <Button small type="button" onClick={() => { reset(); searchInput.current?.focus(); }}>{t("전체 기록 보기")}</Button>}</div>}</section>;
}
