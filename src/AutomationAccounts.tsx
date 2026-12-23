import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent } from 'react';
import type { Account, Command, Snapshot } from '../shared/types';
import { accountEmail, accountLabels, nameKey } from '../shared/account-label';
import { scheduleEnableReason, scheduleExpectation, shownSchedule } from '../shared/schedule-change';
import { startSummary } from './AccountUsage';
import { Button } from './Button';
import { useAccountChoiceFocus } from './LaunchAccounts';
import { useAccountPages } from './AccountPages';
import { DistinctText, distinctFrom } from './DistinctText';
import { accountSearch, scheduleNeedsReview, upcomingStarts } from './dashboard-model';
import { Icon, ProviderMark } from './icons';
import { displayMessage, formatCompactResetTime, formatShortDateTime, t, useLocale } from './i18n';

const persistedPausedIds = new Set<string>();
const folderName = (directory: string) => directory.split('/').filter(Boolean).at(-1) ?? directory;

function prunePersistedPausedIds(accounts: Account[]): boolean {
  if (!persistedPausedIds.size) return false;
  const pausedEligible = new Set(accounts.filter(a => !a.schedule.enabled).map(a => a.id));
  let changed = false;
  for (const id of [...persistedPausedIds]) {
    if (!pausedEligible.has(id)) {
      persistedPausedIds.delete(id);
      changed = true;
    }
  }
  return changed;
}

type Props = {
  accounts: Account[];
  cli?: Snapshot['cli'];
  managedReason?: string;
  busyAccount: (id: string) => boolean;
  details: (id: string, focusSection?: 'usage' | 'schedule') => void;
  toggle: (account: Account) => void;
  act?: (command: Command, success?: string, callerHandlesError?: boolean) => Promise<unknown>;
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

export const AutomationAccounts = memo(function AutomationAccounts({ accounts, cli, managedReason, busyAccount, details, toggle, act }: Props) {
  useLocale();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'scheduled' | 'attention'>('all');
  const [pausedIds, setPausedIds] = useState<string[]>(() => {
    prunePersistedPausedIds(accounts);
    return [...persistedPausedIds];
  });
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkError, setBulkError] = useState('');
  const [bulkNotice, setBulkNotice] = useState('');
  const bulkLockRef = useRef(false);
  useEffect(() => {
    if (bulkBusy) return;
    if (prunePersistedPausedIds(accounts)) setPausedIds([...persistedPausedIds]);
  }, [accounts, bulkBusy]);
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
  const next = scheduled[0], at = next && next.schedule.nextRunAt;
  const status = { off: t("꺼짐"), scheduled: t("예약됨"), running: t("메시지 전송 중"), waiting: t("리셋 시각 대기"), error: t("실행 중단"), uncertain: t("결과 확인 필요") };
  const enabledAccounts = useMemo(() => accounts.filter(a => a.schedule.enabled), [accounts]);
  const resumableAccounts = useMemo(() => {
    if (!pausedIds.length) return [];
    const set = new Set(pausedIds);
    return accounts.filter(a => set.has(a.id) && !a.schedule.enabled && a.schedule.state !== 'uncertain' && !scheduleEnableReason(a));
  }, [accounts, pausedIds]);
  const runBulk = async (targets: Account[], enable: boolean) => {
    if (!act || bulkLockRef.current || bulkBusy || managedReason || !targets.length) return;
    bulkLockRef.current = true;
    setBulkBusy(true);
    setBulkError('');
    setBulkNotice('');
    const updated: string[] = [];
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
          await act({ type: 'schedule.update', id: account.id, enabled: enable, expected: scheduleExpectation(account.schedule) }, undefined, true);
          updated.push(account.id);
        } catch (failure) {
          failed++;
          if (!firstError) {
            const raw = failure instanceof Error ? failure.message : '';
            firstError = raw.replace(/^Error invoking remote method '[^']+': Error: /, '');
          }
        }
      }
      if (!enable && updated.length) {
        const activeIds = new Set(accounts.map(a => a.id));
        const updatedSet = new Set(updated);
        const enabledIds = new Set(accounts.filter(a => a.schedule.enabled && !updatedSet.has(a.id)).map(a => a.id));
        for (const id of [...persistedPausedIds]) {
          if (!activeIds.has(id) || enabledIds.has(id)) persistedPausedIds.delete(id);
        }
        for (const id of updated) persistedPausedIds.add(id);
        setPausedIds([...persistedPausedIds]);
      } else if (enable && updated.length) {
        for (const id of updated) persistedPausedIds.delete(id);
        prunePersistedPausedIds(accounts);
        setPausedIds([...persistedPausedIds]);
      }
      const skippedMessage = skipped > 0 ? t("진행 중인 {0}개 계정은 건너뛰었습니다.", [skipped]) : '';
      if (failed > 0) {
        let message: string;
        if (updated.length > 0) {
          const summary = t("{0}개 완료, {1}개 실패했습니다.", [updated.length, failed]);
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
  return <div className="automation-list" ref={scroll}>
    <section className="feature-banner">
      <div className="schedule-guide">
        <span className="feature-icon"><Icon name="bolt"/></span>
        <div><h2>{t("앱이 열려 있고 Mac이 깨어 있을 때 실행")}</h2>
          <p>{t("Claude는 5시간, Codex는 주간 리셋 후 짧은 메시지를 보내며, 보낼 때마다 구독 사용량을 씁니다.")}<br/>{t("작업 계정을 바꾸지 않고, 각 계정의 실행 환경에서 개시합니다.")}</p>
        </div>
      </div>
      {next && at != null ? <button key={next.id} className="schedule-next" onKeyDown={preventScheduleRepeat} onFocus={rememberNext} onBlur={rememberNext} onClick={() => details(next.id, 'schedule')}
        title={`${t("{0} 자동 개시 설정", [labels.get(next.id) ?? next.name])} · ${next.schedule.model}`}>
        <Icon name="clock"/>
        <span>{t("다음 예약 확인")}
          <strong>{formatCompactResetTime(at)}</strong>
          <span>{labels.get(next.id)} · {next.schedule.model}</span>
        </span>
        <Icon name="chevron"/>
      </button> : <span className="schedule-empty"><Icon name="clock"/>{managedReason || t("예정된 자동 개시가 없습니다.")}</span>}
    </section>
    <div className="dashboard-tools">
      <div className="segmented" role="group" aria-label={t("자동 개시 필터")}>
        {([['all', t("전체"), accounts.length], ['scheduled', t("예약됨"), scheduled.length], ['attention', t("확인 필요"), attention.length]] as const).map(([key, title, total]) =>
          <button key={key} type="button" aria-pressed={filter === key} onClick={() => setFilter(key)}>{title} <span>{total}</span></button>)}
      </div>
      <label className="search-input"><Icon name="search"/><input type="search" aria-label={t("계정 검색")} placeholder={t("이름 또는 이메일 검색")} value={query} onChange={event => setQuery(event.target.value)}/></label>
      {act && enabledAccounts.length >= 2 && <Button small icon="pause" busy={bulkBusy} disabled={!!managedReason} title={managedReason} onClick={() => void runBulk(enabledAccounts, false)}>{t("모두 일시 정지")}</Button>}
      {act && enabledAccounts.length < 2 && resumableAccounts.length > 0 && <Button small icon="play" busy={bulkBusy} disabled={!!managedReason} title={managedReason} onClick={() => void runBulk(resumableAccounts, true)}>{t("모두 재개")}</Button>}
      {pager}
      <span className="account-count" role="status">{t("{0} / {1}개 계정", [count, accounts.length])}</span>
    </div>
    {bulkError && <p role="alert" className="inline-error">{bulkError}</p>}
    {bulkNotice && <p role="status" className="form-help">{bulkNotice}</p>}
    {count ? <div className="panel table-panel">
      <div className="table-heading"><span>{t("계정")}</span><span>{t("개시 모델")}</span><span>{t("다음 실행")}</span><span>{t("자동 개시")}</span></div>
      {groups[0].accounts.map(a => {
        const label = labels.get(a.id) ?? a.name;
        const identity = label === a.name ? `${a.name} ${a.provider === 'claude' ? 'Claude' : 'Codex'}` : label;
        const folder = folderName(a.directory), email = accountEmail(a, accounts);
        const { enabled, model, state, nextRunAt, lastRunAt, error } = shownSchedule(a);
        const reason = managedReason || (!enabled ? displayMessage(scheduleEnableReason(a)) : '');
        const start = managedReason ? undefined : startSummary(a, 0, cli);
        const blocked = !!managedReason || !enabled && !!reason;
        return <div className="automation-row" key={a.id} onFocus={rememberSwitch} tabIndex={-1} role="group" aria-label={label}>
          <button type="button" className="table-account identity-cell" aria-haspopup="dialog" aria-label={t("{0} 계정 상세 보기", [identity])} title={t("{0} 상세 정보", [label])} onClick={() => details(a.id)}><ProviderMark decorative provider={a.provider}/><div><strong><DistinctText text={a.name} from={distinctFrom(a.name, names)}/></strong>{label !== a.name && <>{email && <small className="table-email">{email}</small>}<small className="profile-folder"><DistinctText text={folder} from={distinctFrom(folder, accounts.filter(other => nameKey(other.name) === nameKey(a.name)).map(other => folderName(other.directory)))}/></small></>}<small>{start?.hint && !start.warning ? t("5시간 한도 없음") : <>{a.provider === 'claude' ? t("5시간 구간") : t("주간 구간")} · {status[state]}</>}</small></div></button>
          <button type="button" className="model-chip" title={t("{0} 자동 개시 설정", [label])} onClick={() => details(a.id, 'schedule')}><span>{model}</span><Icon name="chevron"/></button>
          <div>
            <strong className={!enabled ? 'schedule-off' : undefined}>{managedReason && enabled ? t("일시 정지") : !enabled ? start?.hint ? start.label : t("예약 없음")
              : state === 'running' ? status.running : start?.hint ? start.label : nextRunAt !== null ? formatCompactResetTime(nextRunAt) : t("시각 확인 필요")}</strong>
            {lastRunAt !== null && <small className="schedule-reason">{t("최근 개시")} · <time dateTime={new Date(lastRunAt).toISOString()}>{formatShortDateTime(lastRunAt)}</time></small>}
            {reason && <small id={`schedule-reason-${a.id}`} className="schedule-reason">{reason}</small>}
            {start?.hint && start.hint !== reason && <small className="schedule-reason">{start.hint}</small>}
            {error && <small className="inline-error">{displayMessage(error)}</small>}
          </div>
          <div className="row-controls">
            <button type="button" key={String(enabled)} onKeyDown={preventScheduleRepeat} role="switch" aria-checked={enabled} aria-describedby={reason ? `schedule-reason-${a.id}` : undefined} aria-label={t("{0} 자동 개시", [label])} className="toggle" disabled={blocked || busyAccount(a.id) || bulkBusy} title={managedReason || (enabled ? t("자동 개시 끄기") : reason || t("자동 개시 켜기"))} onClick={event => { if (event.detail <= 1) toggle(a); }}><span/></button>
          </div>
        </div>;
      })}
    </div> : <div className="quiet-empty"><Icon name="clock"/><p>{t("검색 결과가 없습니다.")}</p><Button type="button" small onClick={() => { setFilter('all'); setQuery(''); }}>{t("전체 계정 보기")}</Button></div>}
  </div>;
});
