import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { Account, Command, ManagedSession, Snapshot } from '../shared/types';
import { accountLabels } from '../shared/account-label';
import { CALENDAR_DATE_MAX, recentDays, startOfDay } from '../shared/calendar-date';
import { displayPath } from '../shared/display-path';
import { displayEmails } from '../shared/email-display';
import { pastConversationLimit, pastConversationPage, type PastConversation, type PastConversationQuery, type PastConversations as Page } from '../shared/past-conversations';
import { workStartReason } from '../shared/work-availability';
import { Button } from './Button';
import { displayMessage, formatShortDateTime, t, useLocale } from './i18n';
import { Icon, ProviderMark } from './icons';
import { useAccountChoiceFocus } from './LaunchAccounts';
import { Modal } from './Modal';
import { ServiceFilter } from './ServiceFilter';
import { sessionDisplayName } from './session-label';
import { estimateTerminalSize, loadTerminal } from './TerminalLoader';

type Props = {
  accounts: Account[];
  sessions: ManagedSession[];
  cli: Snapshot['cli'];
  home: string;
  /** The account that new work was about to use. */
  preferred?: string;
  close: () => void;
  openWork: (id: string) => void;
  busyAccount: (id: string) => boolean;
  act: (command: Command, success?: string) => Promise<unknown>;
};
type Period = 'all' | 'today' | '7' | '30' | 'custom';

const typingPause = 200;
const rowKey = (row: PastConversation) => `${row.provider}:${row.nativeId}:${row.accountIds[0]}`;
const errorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

/** The chosen conversation opens below its row, often past the end of the list, and grows once its folder is checked. */
function keepInView(row: HTMLElement | null) {
  if (!row) return;
  const nearest = { block: 'nearest', container: 'nearest' } as const;
  const observer = new ResizeObserver(() => {
    row.scrollIntoView(nearest);
    // Of a conversation taller than the list, the next step matters most.
    row.querySelector('.past-details > :last-child')?.scrollIntoView(nearest);
  });
  observer.observe(row);
  return () => observer.disconnect();
}

function dates(period: Period, from: string, to: string): Pick<PastConversationQuery, 'since' | 'until'> {
  if (period === 'all') return {};
  if (period !== 'custom') return { since: recentDays(period === 'today' ? 1 : Number(period)) };
  const day = (value: string, days = 0) => value ? startOfDay(new Date(`${value}T00:00`), days) : undefined;
  return { since: day(from), until: day(to, 1) };
}

/** The titles stay in this window and in the process that reads them. Closing the window ends both. */
function useConversations(query: Omit<PastConversationQuery, 'fresh'>, busy: { current: boolean }) {
  const [page, setPage] = useState<Page>(), [error, setError] = useState(''), [attempt, setAttempt] = useState(0);
  const fresh = useRef(true);
  useEffect(() => {
    let current = true;
    const load = async () => {
      try {
        for (let searching = true; searching && current;) {
          const next = await window.relay.invoke({ type: 'conversation.list', query: fresh.current ? { ...query, fresh: true } : query });
          fresh.current = false;
          if (!current) return;
          setError(''); setPage(next);
          searching = next.searching;
        }
      } catch (cause) { if (current) setError(errorText(cause)); }
    };
    const timer = setTimeout(() => void load(), fresh.current ? 0 : typingPause);
    return () => { current = false; clearTimeout(timer); };
  }, [query, attempt]);
  useEffect(() => () => {
    // A start that goes on without this window still reads the list. It is closed later on its own.
    if (!busy.current) void window.relay.invoke({ type: 'conversation.close' }).catch(() => { /* The list also closes on its own. */ });
  }, []);
  return { page, error, retry: () => { fresh.current = true; setError(''); setAttempt(value => value + 1); } };
}

export function PastConversations({ accounts, sessions, cli, home, preferred, close, openWork, busyAccount, act }: Props) {
  const locale = useLocale();
  const [text, setText] = useState(''), [service, setService] = useState<'all' | Account['provider']>('all');
  const [period, setPeriod] = useState<Period>('all'), [from, setFrom] = useState(''), [to, setTo] = useState('');
  const [limit, setLimit] = useState(pastConversationPage), [selected, setSelected] = useState<string>();
  const starting = useRef(false);
  const query = useMemo(() => ({ text: text.trim(), ...(service !== 'all' && { provider: service }), ...dates(period, from, to), limit }), [text, service, period, from, to, limit]);
  const { page, error, retry } = useConversations(query, starting);
  const labels = useMemo(() => accountLabels(accounts), [accounts]);
  const works = useMemo(() => new Map(sessions.flatMap(session => session.kind === 'work' && session.nativeId ? [[`${session.provider}:${session.nativeId.toLowerCase()}`, session] as const] : [])), [sessions]);
  const search = useRef<HTMLInputElement>(null), list = useRef<HTMLDivElement>(null);
  const rememberChoice = useAccountChoiceFocus(() => search.current);
  const narrow = <T,>(set: (value: T) => void) => (value: T) => { setLimit(pastConversationPage); set(value); };
  const move = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const rows = Array.from(list.current?.querySelectorAll<HTMLButtonElement>('[aria-expanded]') ?? []), index = rows.findIndex(item => item === event.target);
    if (index < 0 && event.target !== search.current) return;
    event.preventDefault();
    const next = index + (event.key === 'ArrowDown' ? 1 : -1);
    if (next < 0) search.current?.focus(); else rows[next]?.focus();
  };
  const filtered = !!query.text || service !== 'all' || period !== 'all';
  return <Modal wide title={t("이전 대화 열기")} description={t("앱을 쓰기 전의 대화나 목록에서 제거한 작업을 찾아 새 작업으로 이어갑니다. 제목은 첫 질문입니다.")} close={close}>
    <div className="launch-compare" onFocus={rememberChoice} onKeyDown={move}>
      <div className="filter-bar">
        <label className="search-input"><Icon name="search"/>
          <input ref={search} data-initial-focus type="search" maxLength={200} aria-label={t("이전 대화 검색")} placeholder={t("첫 질문이나 폴더 검색")}
            value={text} onChange={event => narrow(setText)(event.target.value)}/>
        </label>
        <ServiceFilter label={t("서비스 필터")} value={service} onChange={narrow(setService)}/>
        <select className="past-period" aria-label={t("마지막으로 바뀐 때")} value={period} onChange={event => narrow(setPeriod)(event.target.value as Period)}>
          <option value="all">{t("전체 기간")}</option><option value="today">{t("오늘")}</option><option value="7">{t("최근 7일")}</option>
          <option value="30">{t("최근 30일")}</option><option value="custom">{t("기간 지정")}</option>
        </select>
        {period === 'custom' && <span className="row-controls">
          <input className="past-period" lang={locale} type="date" aria-label={t("시작일")} value={from} max={to || CALENDAR_DATE_MAX} onChange={event => narrow(setFrom)(event.target.value)}/>
          <input className="past-period" lang={locale} type="date" aria-label={t("종료일")} value={to} min={from || undefined} max={CALENDAR_DATE_MAX} onChange={event => narrow(setTo)(event.target.value)}/>
        </span>}
      </div>
      {error && <div className="inline-error" role="alert"><p>{displayMessage(error)}</p><Button type="button" small icon="refresh" onClick={retry}>{t("다시 시도")}</Button></div>}
      <p role="status" className="launch-reading">{!page ? !error && t("대화 목록을 읽고 있습니다.")
        : page.searching ? t("대화 {0}개 중 {1}개를 확인했습니다. 계속 찾고 있습니다.", [page.total, page.checked])
          : page.more ? t("최근 대화 {0}개를 보여 줍니다.", [page.rows.length])
            : page.rows.length ? t("대화 {0}개", [page.rows.length]) : filtered ? t("조건에 맞는 대화가 없습니다.") : t("이어갈 수 있는 대화가 없습니다.")}</p>
      <div className="launch-results" ref={list}>
        {page?.rows.map(row => {
          const key = rowKey(row), open = selected === key, user = row.lastAccountId ?? (row.accountIds.length === 1 ? row.accountIds[0] : undefined),
            work = works.get(`${row.provider}:${row.nativeId}`);
          return <div className="past-conversation" key={key} ref={open ? keepInView : undefined} data-selected={open || undefined}>
            <button type="button" className="recent-path" aria-expanded={open} onClick={() => setSelected(open ? undefined : key)}>
              <ProviderMark decorative provider={row.provider}/>
              <span><strong><bdi>{row.title === null ? t("첫 질문을 확인하지 못한 대화") : displayEmails(row.title)}</bdi></strong>
                <span className="past-facts">{row.provider === 'claude' ? 'Claude Code' : 'Codex'} · {formatShortDateTime(row.modifiedAt)}{user && labels.has(user) && ` · ${labels.get(user)}`}</span>
                {row.cwd ? <code>{displayPath(row.cwd, home)}</code> : <><br/><span className="past-facts">{t("폴더를 확인하지 못함")}</span></>}
              </span>
              {work ? <span className="tag accent">{t("앱에 있는 작업")}</span> : row.unmarked && <span className="tag muted">{t("앱 밖에서 시작")}</span>}
            </button>
            {open && (work ? <div className="past-details">
              <p className="launch-reading">{t("이미 앱의 작업에 연결된 대화입니다: {0}", [sessionDisplayName(work)])}</p>
              <Button type="button" primary small icon="arrow-right" onClick={() => { close(); openWork(work.id); }}>{t("작업 열기")}</Button>
            </div> : <OpenConversation row={row} accounts={accounts} labels={labels} cli={cli} home={home} preferred={preferred} starting={starting} busyAccount={busyAccount} act={act}/>)}
          </div>;
        })}
        {page?.more && (page.rows.length < pastConversationLimit
          ? <Button type="button" small onClick={() => setLimit(value => Math.min(value + pastConversationPage, pastConversationLimit))}>{t("더 보기")}</Button>
          : <p className="form-help">{t("대화가 더 있습니다. 검색어나 기간으로 범위를 좁히세요.")}</p>)}
      </div>
      {page && !page.searching && !page.more && <p className="form-help">{t("이 앱에 추가한 계정의 대화만 찾습니다. Codex에서 보관한 대화와 ‘codex exec’로 실행한 대화는 나오지 않습니다.")}</p>}
      {!!page?.unreadable && <p className="form-help" role="status">{t("읽지 못한 폴더나 대화 {0}개는 목록에 없습니다.", [page.unreadable])}</p>}
      <div className="modal-actions"><Button type="button" onClick={close}>{t("닫기")}</Button></div>
    </div>
  </Modal>;
}

function OpenConversation({ row, accounts, labels, cli, home, preferred, starting, busyAccount, act }: Pick<Props, 'accounts' | 'cli' | 'home' | 'preferred' | 'busyAccount' | 'act'> & {
  row: PastConversation; labels: ReadonlyMap<string, string>; starting: { current: boolean };
}) {
  const usable = accounts.filter(account => row.accountIds.includes(account.id));
  const [chosen, setChosen] = useState<string>(), [pending, setPending] = useState<'open' | 'pick' | 'copy'>();
  const [picked, setPicked] = useState<string>(), [found, setFound] = useState<string | null>();
  const alive = useRef(true), accountId = useId(), reasonId = useId();
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    let current = true;
    void (row.cwd ? window.relay.invoke({ type: 'folder.resolve', cwd: row.cwd }).catch(() => null /* A folder that cannot be checked needs another choice. */) : Promise.resolve(null)).then(path => { if (current) setFound(path); });
    return () => { current = false; };
  }, [row.cwd]);
  const known = usable.find(account => account.id === row.lastAccountId);
  const account = usable.find(item => item.id === chosen) ?? known ?? usable.find(item => item.id === preferred && !workStartReason(item, cli))
    ?? usable.find(item => !workStartReason(item, cli)) ?? usable[0];
  if (!account) return <div className="past-details"><p className="launch-reading">{t("이 대화를 열 계정이 앱에 없습니다.")}</p></div>;
  const reason = workStartReason(account, cli), cwd = picked ?? (found === null ? '' : row.cwd);
  // The button in use stays enabled, because a disabled one loses the keyboard focus.
  const run = async (kind: NonNullable<typeof pending>, work: () => Promise<unknown>) => {
    if (pending) return;
    setPending(kind);
    try { await work(); } catch { /* The app displays the error inside this dialog. */ }
    finally { if (alive.current) setPending(undefined); }
  };
  const open = () => run('open', async () => {
    starting.current = true;
    try { await act({ type: 'session.start', id: account.id, cwd, name: t("새 작업"), nativeId: row.nativeId, ...estimateTerminalSize() }); }
    finally { starting.current = false; }
  });
  return <div className="past-details">
    {row.unmarked && <p className="launch-reading">{t("앱 밖에서 시작한 Codex 대화에는 앱의 작업과 연결할 표시가 없어 여기서 열 수 없습니다. 아래 명령을 외부 터미널에 붙여넣으면 이어갈 수 있습니다.")}</p>}
    <div className="field"><label htmlFor={accountId}>{t("계정")}</label>
      <select id={accountId} value={account.id} disabled={!!pending} aria-describedby={reasonId} onChange={event => setChosen(event.target.value)}>
        {usable.map(item => {
          const blocked = workStartReason(item, cli);
          return <option key={item.id} value={item.id} disabled={!!blocked}>{labels.get(item.id)}{item.id === known?.id && ` · ${t("마지막으로 사용")}`}{blocked && ` · ${displayMessage(blocked)}`}</option>;
        })}
      </select>
      <small id={reasonId}>{reason ? displayMessage(reason)
        : known ? account.id === known.id ? t("이 대화를 마지막으로 사용한 계정입니다.") : t("지금까지의 대화 기록 전체가 {0} 계정과 그 조직에 전달됩니다.", [labels.get(account.id)])
          : usable.length > 1 ? t("이 대화를 마지막으로 사용한 계정을 확인하지 못했습니다. 지금까지의 대화 기록 전체가 {0} 계정과 그 조직에 전달됩니다.", [labels.get(account.id)]) : ''}</small>
    </div>
    {!row.unmarked && <div className="field"><span>{t("프로젝트 폴더")}</span>
      <div className="input-action">{cwd ? <code title={cwd}>{displayPath(cwd, home)}</code> : <span>{t("폴더를 선택하세요.")}</span>}
        <Button type="button" small icon="folder" disabled={pending === 'open'} aria-busy={pending === 'pick' || undefined} onClick={() => void run('pick', async () => {
          const path = await act({ type: 'directory.pick' });
          if (path && alive.current) setPicked(String(path));
        })}>{t("선택")}</Button></div>
      {found === null && !picked && <p className="inline-error" role="alert">{t("대화에 기록된 프로젝트 폴더를 찾지 못했습니다. 옮긴 폴더를 선택하면 그곳에서 이어갑니다.")}</p>}
    </div>}
    <div className="row-controls">
      {row.unmarked ? <Button type="button" primary small icon="copy" disabled={!!reason}
        onClick={() => void run('copy', () => act({ type: 'terminal.copyCommand', id: account.id, resume: true, sourceId: account.id, nativeId: row.nativeId, ...(found && { cwd: found }) }, t("이 계정의 원본 대화를 이어가는 명령을 복사했습니다. 외부 터미널에 붙여넣으세요.")))}>{t("대화 이어가기 명령 복사")}</Button>
        : <Button type="button" primary small icon={pending === 'open' ? 'refresh' : 'plus'} disabled={pending !== 'open' && (!!reason || !cwd || found === undefined || busyAccount(account.id))} aria-busy={pending === 'open' || undefined}
          onPointerEnter={() => void loadTerminal()} onFocus={() => void loadTerminal()} onClick={() => void open()}>{t("새 작업으로 이어가기")}</Button>}
      {pending === 'open' && <span className="launch-reading" role="status">{t("창을 닫아도 작업 시작은 계속됩니다.")}</span>}
    </div>
  </div>;
}
