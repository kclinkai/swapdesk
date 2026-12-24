import { memo, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent } from 'react';
import type { Account, Command, Snapshot } from '../shared/types';
import { accountEmail, accountLabels, nameKey } from '../shared/account-label';
import { scheduleEnableReason, scheduleExpectation, shownSchedule } from '../shared/schedule-change';
import { startSummary, UsageState } from './AccountUsage';
import { Button } from './Button';
import { useActionFocus } from './action-focus';
import { NoResults } from './Empty';
import { StartReview } from './StartReview';
import { useAccountChoiceFocus } from './LaunchAccounts';
import { useAccountPages } from './AccountPages';
import { DistinctText, distinctFrom } from './DistinctText';
import { accountSearch, scheduleNeedsReview, upcomingStarts } from './dashboard-model';
import { Icon, ProviderMark } from './icons';
import { displayMessage, formatCompactResetTime, formatShortDateTime, t, useLocale } from './i18n';

const folderName = (directory: string) => directory.split('/').filter(Boolean).at(-1) ?? directory;

type Props = {
  accounts: Account[];
  pausedStarts?: Snapshot['pausedStarts'];
  cli?: Snapshot['cli'];
  managedReason?: string;
  busyAccount: (id: string) => boolean;
  details: (id: string, focusSection?: 'usage' | 'schedule') => void;
  toggle: (account: Account) => void;
  act?: (command: Command, success?: string, callerHandlesError?: boolean) => Promise<unknown>;
  /** Nothing was turned on yet. */
  first?: boolean;
};

// A held key can repeat on the replacement button after focus returns to it.
export function preventScheduleRepeat(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.repeat && (event.key === ' ' || event.key === 'Enter')) event.preventDefault();
}

export function useScheduleSwitch(fallback: () => HTMLElement | null, deps?: readonly unknown[]) {
  const focusedSwitch = useRef<{ row: HTMLElement; control: HTMLButtonElement } | null>(null);
  useLayoutEffect(() => {
    const focused = focusedSwitch.current, active = document.activeElement;
    if (!focused || active?.closest('dialog[open]')) return;
    const { row } = focused;
    const control = row.querySelector<HTMLButtonElement>('[role="switch"]');
    if (active !== control && active !== row && active !== document.body) { focusedSwitch.current = null; return; }
    if (!row.isConnected || !control) {
      focusedSwitch.current = null;
      fallback()?.focus();
    } else if (control.disabled) row.focus({ preventScroll: true });
    else if (active === row || control !== focused.control) control.focus({ preventScroll: true });
  }, deps);
  return (event: FocusEvent<HTMLElement>) => {
    if (event.target instanceof HTMLButtonElement && event.target.getAttribute('role') === 'switch')
      focusedSwitch.current = { row: event.currentTarget, control: event.target };
  };
}

export const AutomationAccounts = memo(function AutomationAccounts({ accounts, pausedStarts, cli, managedReason, busyAccount, details, toggle, act, first = false }: Props) {
  useLocale();
  const [query, setQuery] = useState('');
  const search = useRef<HTMLInputElement>(null);
  const [filter, setFilter] = useState<'all' | 'scheduled' | 'attention'>('all');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkError, setBulkError] = useState('');
  const [bulkNotice, setBulkNotice] = useState('');
  const bulkLockRef = useRef(false);
  const labels = useMemo(() => accountLabels(accounts), [accounts]);
  const names = useMemo(() => accounts.map(a => a.name), [accounts]);
  const scheduled = useMemo(() => managedReason ? [] : upcomingStarts(accounts, cli), [accounts, cli, managedReason]);
  const attention = useMemo(() => accounts.filter(a => scheduleNeedsReview(a, cli)), [accounts, cli]);
  const source = filter === 'scheduled' ? scheduled : filter === 'attention' ? attention : accounts;
  const filtered = useMemo(() => query ? source.filter(accountSearch(query)) : source, [source, query]);
  const { groups, count, pager, scroll } = useAccountPages([{ key: '', accounts: filtered }], `${filter}:${query}`);
  const activeFilter = () => scroll.current?.querySelector<HTMLElement>('.segmented [aria-pressed="true"]') ?? null;
  const rememberNext = useAccountChoiceFocus(() => scroll.current?.querySelector<HTMLElement>('.schedule-next') ?? activeFilter());
  const rememberSwitch = useScheduleSwitch(activeFilter, [accounts, managedReason, busyAccount, groups]);
  const holdBulk = useActionFocus(bulkBusy, activeFilter);
  const next = scheduled[0], at = next && next.schedule.nextRunAt;
  const status = { off: t("꺼짐"), scheduled: t("예약됨"), running: t("메시지 전송 중"), waiting: t("리셋 시각 대기"), error: t("실행 오류"), uncertain: t("결과 확인 필요") };
  const enabledAccounts = useMemo(() => accounts.filter(a => a.schedule.enabled), [accounts]);
  const pausable = enabledAccounts.length >= 2;
  const paused = act ? accounts.filter(a => pausedStarts?.includes(a.id)) : [];
  const resumableAccounts = paused.filter(a => !scheduleEnableReason(a));
  const runBulk = async (targets: Account[], enable: boolean) => {
    if (!act || bulkLockRef.current || bulkBusy || managedReason || !targets.length) return;
    bulkLockRef.current = true;
    holdBulk();
    setBulkBusy(true);
    setBulkError('');
    setBulkNotice('');
    let updated = 0;
    let failed = 0;
    let skipped = 0;
    let firstError = '';
    try {
      for (const account of targets) {
        if (busyAccount(account.id)) {
          skipped++;
          continue;
        }
        try {
          await act({ type: 'schedule.update', id: account.id, enabled: enable, expected: scheduleExpectation(account.schedule), ...(!enable && { paused: true }) }, undefined, true);
          updated++;
        } catch (failure) {
          failed++;
          if (!firstError) {
            const raw = failure instanceof Error ? failure.message : '';
            firstError = raw.replace(/^Error invoking remote method '[^']+': Error: /, '');
          }
        }
      }
      const skippedMessage = skipped > 0 ? t("진행 중인 {0}개 계정은 건너뛰었습니다.", [skipped]) : '';
      if (failed > 0) {
        let message: string;
        if (updated > 0) {
          const summary = t("{0}개 완료, {1}개 실패했습니다.", [updated, failed]);
          message = firstError ? `${summary} · ${displayMessage(firstError)}` : summary;
        } else {
          message = firstError ? displayMessage(firstError) : t("자동 개시 일괄 변경을 완료하지 못했습니다.");
        }
        setBulkError(skippedMessage ? `${message} · ${skippedMessage}` : message);
      } else if (skippedMessage) {
        setBulkNotice(skippedMessage);
      }
    } finally {
      bulkLockRef.current = false;
      setBulkBusy(false);
    }
  };
  const conditions = t("Claude는 5시간, Codex는 주간 한도에 맞춰 앱이 열려 있고 Mac이 깨어 있을 때만 실행합니다. 작업 계정은 바뀌지 않습니다.");
  return <div className="automation-list" ref={scroll}>
    {first ? <section className="feature-banner">
      <span className="feature-icon"><Icon name="bolt"/></span>
      <div><h2>{t("켜면 리셋될 때마다 짧은 메시지를 자동으로 보냅니다")}</h2>
        <p>{t("보낼 때마다 구독 사용량을 씁니다. 다음 사용 구간이 바로 시작돼 그다음 리셋이 늦어지지 않습니다. 켜기 전에는 아무것도 보내지 않습니다.")}<br/>{conditions}</p>
      </div>
    </section> : <section className="schedule-bar">
      {next && at != null ? <button key={next.id} className="schedule-next" onKeyDown={preventScheduleRepeat} onFocus={rememberNext} onBlur={rememberNext} onClick={() => details(next.id, 'schedule')}
        title={`${t("{0} 자동 개시 설정", [labels.get(next.id) ?? next.name])} · ${next.schedule.model}`}>
        <Icon name="bolt"/>
        {t("다음 예약 확인")}
        <strong>{formatCompactResetTime(at)}</strong>
        <span>{labels.get(next.id)} · {next.schedule.model}</span>
        <Icon name="chevron"/>
      </button> : <span className="schedule-empty"><Icon name="bolt"/>{managedReason || t("예정된 자동 개시가 없습니다.")}</span>}
      <details><summary>{t("자동 개시 안내")}</summary>
        <p>{t("리셋 직후 짧은 메시지로 다음 구간을 바로 시작해 그다음 리셋이 늦어지지 않게 하며, 보낼 때마다 구독 사용량을 씁니다.")}<br/>{conditions}</p>
      </details>
    </section>}
    <div className="filter-bar">
      <div className="segmented" role="group" aria-label={t("자동 개시 필터")}>
        {([['all', t("전체"), accounts.length], ['scheduled', t("예약됨"), scheduled.length], ['attention', t("확인 필요"), attention.length]] as const).map(([key, title, total]) =>
          <button key={key} type="button" aria-pressed={filter === key} onClick={() => setFilter(key)}>{title} <span>{total}</span></button>)}
      </div>
      <label className="search-input"><Icon name="search"/><input ref={search} type="search" aria-label={t("계정 검색")} placeholder={t("이름 또는 이메일 검색")} value={query} onChange={event => setQuery(event.target.value)}/></label>
      {act && (pausable || resumableAccounts.length > 0) && <Button small icon={pausable ? 'pause' : 'play'} busy={bulkBusy} disabled={!!managedReason} title={managedReason}
        onKeyDown={preventScheduleRepeat} onClick={() => void (pausable ? runBulk(enabledAccounts, false) : runBulk(resumableAccounts, true))}>{pausable ? t("모두 일시 정지") : t("모두 재개")}</Button>}
      {pager}
      <span className="account-count" role="status">{t("{0} / {1}개 계정", [count, accounts.length])}</span>
    </div>
    {bulkError && <p role="alert" className="inline-error">{bulkError}</p>}
    {bulkNotice && <p role="status" className="form-help">{bulkNotice}</p>}
    {count ? <div className="panel table-panel" onFocus={event => {
      // The browser leaves a button that is cut off at the edge where it is.
      if (event.currentTarget.scrollLeft && event.target.matches(':focus-visible')) event.target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }}>
      <div className="table-heading"><span>{t("계정")}</span><span>{t("개시 모델")}</span><span>{t("다음 실행")}</span><span>{t("자동 개시")}</span></div>
      {groups[0].accounts.map(a => {
        const label = labels.get(a.id) ?? a.name;
        const identity = label === a.name ? `${a.name} ${a.provider === 'claude' ? 'Claude' : 'Codex'}` : label;
        const folder = folderName(a.directory), email = accountEmail(a, accounts);
        const { enabled, model, state, nextRunAt, lastRunAt } = shownSchedule(a);
        const reason = managedReason || (!enabled ? displayMessage(scheduleEnableReason(a)) : '');
        const start = managedReason ? undefined : startSummary(a, 0, cli);
        const needsUser = start?.tone && (state === 'error' || state === 'uncertain' || state === 'waiting' || start.hint);
        const blocked = !!managedReason || !enabled && !!reason;
        return <div className="automation-row" key={a.id} onFocus={rememberSwitch} tabIndex={-1} role="group" aria-label={label}>
          <button type="button" className="table-account identity-cell" aria-haspopup="dialog" aria-label={t("{0} 계정 상세 보기", [identity])} title={t("{0} 상세 정보", [label])} onClick={() => details(a.id)}><ProviderMark decorative provider={a.provider}/><div><strong><DistinctText text={a.name} from={distinctFrom(a.name, names)}/></strong>{label !== a.name && <>{email && <small className="table-email">{email}</small>}<small className="profile-folder"><DistinctText text={folder} from={distinctFrom(folder, accounts.filter(other => nameKey(other.name) === nameKey(a.name)).map(other => folderName(other.directory)))}/></small></>}{a.auth === 'signed-out' && <UsageState status="signed-out"/>}<small>{start?.hint && !start.tone ? t("5시간 한도 없음") : <>{a.provider === 'claude' ? t("5시간 구간") : t("주간 구간")} · {status[state]}</>}</small></div></button>
          <button type="button" className="model-chip" title={t("{0} 자동 개시 설정", [label])} onClick={() => details(a.id, 'schedule')}><span>{model}</span><Icon name="chevron"/></button>
          <div>
            {needsUser ? <strong className={`usage-state ${start.tone}`}><Icon name="alert" className="quota-urgency-icon"/>{start.text ?? start.label}</strong> : <strong className={!enabled ? 'schedule-off' : undefined}>{managedReason && enabled ? t("일시 정지") : !enabled ? start?.hint ? start.label : paused.includes(a) ? t("일시 정지") : t("예약 없음")
              : state === 'running' ? status.running : start?.hint ? start.label : nextRunAt !== null ? formatCompactResetTime(nextRunAt) : t("시각 확인 필요")}</strong>}
            {lastRunAt !== null && <small className="schedule-reason">{t("최근 개시")} · <time dateTime={new Date(lastRunAt).toISOString()}>{formatShortDateTime(lastRunAt)}</time></small>}
            {reason && <small id={`schedule-reason-${a.id}`} className="schedule-reason">{reason}</small>}
            {start?.hint && start.hint !== reason && <small className="schedule-reason">{start.hint}</small>}
            <StartReview account={a} disabled={!!managedReason || busyAccount(a.id)} title={managedReason}
              refresh={act && (() => act({ type: 'account.refresh', id: a.id }))}/>
          </div>
          <div className="row-controls">
            <button type="button" key={String(enabled)} onKeyDown={preventScheduleRepeat} role="switch" aria-checked={enabled} aria-describedby={reason ? `schedule-reason-${a.id}` : undefined} aria-label={t("{0} 자동 개시", [label])} className="toggle" disabled={blocked || busyAccount(a.id) || bulkBusy} title={managedReason || (enabled ? t("자동 개시 끄기") : reason || t("자동 개시 켜기"))} onClick={event => { if (event.detail <= 1) toggle(a); }}><span/></button>
          </div>
        </div>;
      })}
    </div> : <NoResults showAll={() => { setFilter('all'); setQuery(''); search.current?.focus(); }}>{t("조건에 맞는 계정이 없습니다.")}</NoResults>}
  </div>;
});
