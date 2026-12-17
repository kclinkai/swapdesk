import { memo, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Account, Command, Snapshot } from '../shared/types';
import { accountLabels } from '../shared/account-label';
import { creditAvailable, expiresWithinDay, missingResetOwner } from '../shared/reset-credits';
import { usageRetryAt, usageStatusLabel } from '../shared/usage-status';
import { displayMessage, formatShortDateTime, t, useLocale } from './i18n';
import { redemptionRequest, resetOverview, type ResetRow } from './reset-model';
import { Icon } from './icons';
import { Button } from './Button';
import { Empty } from './Empty';
import { focusPageHeading } from './Navigation';
import { Modal } from './Modal';
import { useAccountPages } from './AccountPages';
import { accountSearch } from './dashboard-model';

type Act = (command: Command, success?: string, callerHandlesError?: boolean) => Promise<unknown>;
const service = (a: Account) => a.provider === 'claude' ? 'Claude Code' : 'Codex';
const DATETIME_MIN = '1970-01-01T00:00';
const DATETIME_MAX = '9999-12-31T23:59';
const MAX_TIMESTAMP = 8_640_000_000_000_000;

function toDateTimeLocal(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${String(d.getFullYear()).padStart(4, '0')}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function parseExpiryInput(value: string): { ok: true; value: number | null } | { ok: false } {
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, value: null };
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(trimmed);
  if (!match) return { ok: false };
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  const hour = Number(match[4]), minute = Number(match[5]), second = match[6] ? Number(match[6]) : 0;
  if (year < 1970 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return { ok: false };
  const date = new Date(year, month - 1, day, hour, minute, second, 0);
  const ms = date.getTime();
  if (!Number.isFinite(ms) || ms < 0 || ms > MAX_TIMESTAMP) return { ok: false };
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day
    || date.getHours() !== hour || date.getMinutes() !== minute || date.getSeconds() !== second) {
    return { ok: false };
  }
  return { ok: true, value: ms };
}

function creditHeading(row: ResetRow, serverTitle: string) {
  const { credit, kind } = row;
  if (credit && (kind === 'manual' || credit.title !== 'Codex 리셋권')) return credit.title;
  return kind === 'unknown' ? t("수량 확인 필요") : serverTitle;
}

function isExpiringRow(row: ResetRow, now: number): boolean {
  return !!row.credit && (row.kind !== 'server' || !!row.count) && expiresWithinDay(row.credit, now);
}

export function ManualCreditForm({ account, busy, act, onSaving, onAdded, onCancel, initialFocus }: {
  account?: Account; busy: boolean; act: Act; onSaving: (pending: boolean) => void; onAdded?: (rowId: string) => void; onCancel?: () => void; initialFocus?: boolean;
}) {
  const [title, setTitle] = useState(''), [expiry, setExpiry] = useState(''), [validationError, setValidationError] = useState('');
  const pending = useRef(false);
  const titleInput = useRef<HTMLInputElement>(null);
  const expiryInput = useRef<HTMLInputElement>(null);
  async function add(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!account || busy || pending.current) return;
    if (!title.trim()) {
      setValidationError(t("리셋권 이름을 입력하세요."));
      titleInput.current?.focus();
      return;
    }
    if (expiryInput.current?.validity.badInput) {
      setValidationError(t("유효한 만료 시각을 입력하세요."));
      expiryInput.current.focus();
      return;
    }
    const parsedExpiry = parseExpiryInput(expiry);
    if (!parsedExpiry.ok) {
      setValidationError(t("유효한 만료 시각을 입력하세요."));
      expiryInput.current?.focus();
      return;
    }
    setValidationError('');
    pending.current = true; onSaving(true);
    try {
      const result = await act({ type: 'reset.add', id: account.id, title: title.trim(), expiresAt: parsedExpiry.value }, t("리셋권을 등록했습니다.")) as Snapshot;
      setTitle(''); setExpiry(''); setValidationError('');
      const credit = result.accounts.find(a => a.id === account.id)?.manualCredits.at(-1);
      if (credit) onAdded?.(`${account.id}/manual/${credit.id}`);
    } catch { /* The active dialog keeps the readback error and the draft. */ }
    finally { pending.current = false; onSaving(false); }
  }
  return <form className="manual-credit-form" noValidate onSubmit={add}>
    <p className="form-help">{t("수동 메모는 서버 잔량에 더해지지 않습니다. 실제 사용은 제공자 공식 화면에서 진행하세요.")}</p>
    <div className="form-grid">
      <label className="field">{t("리셋권 이름")}
        <input ref={titleInput} required maxLength={100} data-initial-focus={initialFocus || undefined} disabled={busy} placeholder={t("예: 주간 무료 리셋")} value={title} onChange={e => { setTitle(e.target.value); setValidationError(''); }}/>
      </label>
      <label className="field">{t("만료 시각")}<input ref={expiryInput} type="datetime-local" min={DATETIME_MIN} max={DATETIME_MAX} disabled={busy} value={expiry} onChange={e => { setExpiry(e.target.value); setValidationError(''); }}/></label>
    </div>
    {validationError && <p role="alert" className="inline-error">{validationError}</p>}
    {onCancel ? <div className="modal-actions">
      <Button type="button" disabled={busy} onClick={onCancel}>{t("취소")}</Button>
      <Button type="submit" icon="plus" primary={!!onAdded} busy={pending.current} disabled={busy || !title.trim() || !account}
        title={!account ? t("계정을 선택하세요") : !title.trim() ? t("리셋권 메모 이름을 먼저 입력하세요.") : undefined}>{t("리셋권 등록")}</Button>
    </div> : <Button type="submit" icon="plus" primary={!!onAdded} busy={pending.current} disabled={busy || !title.trim() || !account}
      title={!account ? t("계정을 선택하세요") : !title.trim() ? t("리셋권 메모 이름을 먼저 입력하세요.") : undefined}>{t("리셋권 등록")}</Button>}
  </form>;
}

export function ManualCreditDialog({ accounts, busyAccount, act, close, added }: {
  accounts: Account[]; busyAccount: (id: string) => boolean; act: Act; close: () => void; added: (rowId: string) => void;
}) {
  const [selected, setSelected] = useState(accounts.length === 1 ? accounts[0].id : '');
  const [saving, setSaving] = useState(false);
  const account = accounts.find(a => a.id === selected), labels = accountLabels(accounts, 'provider');
  return <Modal title={t("리셋권 수동 등록")} close={close} pending={saving}>
    <label className="field">{t("리셋권을 등록할 계정")}
      <select data-initial-focus={!selected || undefined} value={account?.id ?? ''} disabled={saving} onChange={e => setSelected(e.target.value)}>
        <option value="">{t("계정을 선택하세요")}</option>
        {accounts.map(a => <option key={a.id} value={a.id}>{labels.get(a.id)} · {service(a)}</option>)}
      </select>
    </label>
    <ManualCreditForm account={account} initialFocus={!!selected} busy={saving || !!account && busyAccount(account.id)} act={act} onSaving={setSaving} onAdded={added} onCancel={close}/>
  </Modal>;
}

export const ResetCredits = memo(function ResetCredits({ notice, accounts, now, busy, busyAccount, fire, act, confirm, confirming, register, reveal, checkAccountFirst, routeRevision, details, expiring }: {
  notice?: { accountId: string; message: string; error?: boolean; recover?: boolean; fallback: ReactNode };
  confirming?: boolean; expiring?: boolean; checkAccountFirst?: boolean; routeRevision?: number;
  accounts: Account[]; now: number; busy: boolean; busyAccount: (id: string) => boolean; fire: (command: Command, success?: string) => void;
  act?: Act;
  confirm: (value: { title: string; message: string; command: Command }) => void; register: () => void; reveal?: string;
  details: (id: string) => void;
}) {
  const summary = useMemo(() => resetOverview(accounts, now), [accounts, now]);
  const labels = useMemo(() => accountLabels(accounts, 'provider'), [accounts]);
  useLocale();
  const time = formatShortDateTime;
  const [filter, setFilter] = useState<'all' | 'expiring' | ResetRow['kind']>(expiring ? 'expiring' : 'all');
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<{ rowId: string; title: string; expiry: string; error: string } | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const savingEditRef = useRef(false);
  const editTitleInput = useRef<HTMLInputElement>(null);
  const editExpiryInput = useRef<HTMLInputElement>(null);
  const editReturnRow = useRef<string | null>(null);
  const [lastRouteRevision, setLastRouteRevision] = useState(routeRevision);
  if (routeRevision !== lastRouteRevision) {
    setLastRouteRevision(routeRevision);
    setFilter(expiring ? 'expiring' : 'all');
    setQuery('');
    setEditing(null);
  }
  const closeEdit = (rowId?: string) => {
    editReturnRow.current = rowId ?? editing?.rowId ?? null;
    setEditing(null);
  };
  const checkHint = t("계정만 조회하면 리셋권을 사용하지 않습니다.");
  const retryHint = t("‘이전 요청 확인’에서 재전송을 승인하면 처음 요청이 서버에 도착하지 않은 경우 리셋권이 차감될 수 있습니다.");
  const serverTitle = t("Codex 리셋권");
  const visible = useMemo(() => {
    const term = query.normalize('NFKC').trim().toLocaleLowerCase();
    if (!term && filter === 'all') return summary.rows;
    const matches = accountSearch(term);
    return summary.rows.filter(row => {
      if (filter === 'expiring') {
        if (!isExpiringRow(row, now)) return false;
      } else if (filter !== 'all' && row.kind !== filter) return false;
      return !term || matches(row.account) || creditHeading(row, serverTitle).normalize('NFKC').toLocaleLowerCase().includes(term);
    });
  }, [filter, query, summary, serverTitle, now]);
  const { groups, pager, scroll } = useAccountPages([{ key: 'credits', accounts: visible }], `${filter}:${query}:${routeRevision ?? 0}`, reveal, {
    previous: t("이전 리셋권 페이지"), page: t("리셋권 페이지"), next: t("다음 리셋권 페이지"),
  });
  const notified = notice && groups[0]?.accounts.find(row =>
    row.account.id === notice.accountId && (row.kind === 'pending' || row.kind === 'unknown' && !notice.error));
  useLayoutEffect(() => {
    if (!reveal) {
      if (checkAccountFirst && document.activeElement === document.body) focusPageHeading();
      return;
    }
    const card = scroll.current?.querySelector<HTMLElement>('[data-revealed]');
    const target = card?.querySelector<HTMLElement>(checkAccountFirst ? '[data-check-account]:enabled' : '[data-focus="pending-reset"]:enabled')
      ?? card ?? document.querySelector<HTMLElement>('.page-heading h1');
    target?.focus({ preventScroll: true });
    // Fit the account and failure above the check action where space permits.
    if (checkAccountFirst) card?.querySelector<HTMLElement>('[role=alert]')?.scrollIntoView({ block: 'nearest' });
    target?.scrollIntoView({ block: 'nearest' });
  }, [reveal, checkAccountFirst, routeRevision]);
  const returnTo = useRef<ResetRow | null>(null);
  useLayoutEffect(() => {
    const previous = returnTo.current, active = document.activeElement;
    if (!previous || confirming) return;
    // The same row can now refer to a different request. Do not restore its retry button.
    if (previous.kind === 'pending') {
      const pending = accounts.find(a => a.id === previous.account.id)?.pendingRedemption;
      if (pending && (pending.idempotencyKey !== previous.account.pendingRedemption?.idempotencyKey ||
          pending.creditId !== previous.account.pendingRedemption?.creditId)) {
        returnTo.current = null;
        if (active === document.body || active?.closest<HTMLElement>('[data-credit]')?.dataset.credit === previous.id) focusPageHeading();
        return;
      }
    }
    // Track the focused card itself. Its replacement can arrive before or after the command reply.
    if (active instanceof HTMLElement && active.dataset.credit === previous.id) return;
    returnTo.current = null;
    if (active !== document.body && !active?.matches(':disabled')) return;
    const cards = Array.from(scroll.current?.querySelectorAll<HTMLElement>('[data-credit]') ?? []);
    const card = cards.find(item => item.dataset.credit === previous.id)
      ?? cards.find(item => item.dataset.account === previous.account.id);
    const target = card?.querySelector<HTMLElement>('[data-focus="pending-reset"]:enabled')
      ?? card ?? document.querySelector<HTMLElement>('.page-heading h1');
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'nearest' });
  }, [accounts, confirming, groups]);
  useLayoutEffect(() => {
    if (editing || !editReturnRow.current) return;
    const rowId = editReturnRow.current;
    editReturnRow.current = null;
    const cards = Array.from(scroll.current?.querySelectorAll<HTMLElement>('[data-credit]') ?? []);
    const card = cards.find(item => item.dataset.credit === rowId);
    const trigger = card?.querySelector<HTMLElement>('[data-edit-credit]:enabled') ?? card;
    trigger?.focus({ preventScroll: true });
  }, [editing]);
  async function saveEdit(event: React.FormEvent<HTMLFormElement>, accountId: string, creditId: string, rowId: string, disabled: boolean) {
    event.preventDefault();
    if (!editing || disabled || savingEditRef.current) return;
    const nextTitle = editing.title.trim();
    if (!nextTitle) {
      setEditing(prev => prev ? { ...prev, error: t("리셋권 이름을 입력하세요.") } : prev);
      editTitleInput.current?.focus();
      return;
    }
    if (editExpiryInput.current?.validity.badInput) {
      setEditing(prev => prev ? { ...prev, error: t("유효한 만료 시각을 입력하세요.") } : prev);
      editExpiryInput.current.focus();
      return;
    }
    const parsedExpiry = parseExpiryInput(editing.expiry);
    if (!parsedExpiry.ok) {
      setEditing(prev => prev ? { ...prev, error: t("유효한 만료 시각을 입력하세요.") } : prev);
      editExpiryInput.current?.focus();
      return;
    }
    const command: Command = { type: 'reset.update', id: accountId, creditId, title: nextTitle, expiresAt: parsedExpiry.value };
    const success = t("리셋권을 수정했습니다.");
    if (!act) {
      fire(command, success);
      closeEdit(rowId);
      return;
    }
    savingEditRef.current = true;
    setSavingEdit(true);
    setEditing(prev => prev ? { ...prev, error: '' } : prev);
    try {
      await act(command, success, true);
      closeEdit(rowId);
    } catch (failure) {
      const raw = failure instanceof Error ? failure.message : t("처리하지 못했습니다. 다시 시도하세요.");
      const message = displayMessage(raw.replace(/^Error invoking remote method '[^']+': Error: /, ''));
      setEditing(prev => prev && prev.rowId === rowId ? { ...prev, error: message } : prev);
    } finally {
      savingEditRef.current = false;
      setSavingEdit(false);
    }
  }
  const refresh = (button: HTMLButtonElement, row: ResetRow) => {
    button.closest('article')?.focus({ preventScroll: true });
    returnTo.current = row;
    fire({ type: 'account.refresh', id: row.account.id });
  };
  const redeem = (row: ResetRow) => {
    const command = redemptionRequest(row, now);
    if (!command) return;
    returnTo.current = row;
    const { account, credit } = row;
    const subject = [account.name, service(account), account.email, account.directory].filter(Boolean).join(' · ');
    const creditTarget = !credit
      ? t("리셋권 1개를")
      : row.kind !== 'manual' && credit.title === 'Codex 리셋권'
        ? t("Codex 리셋권 1개를")
        : t("{0} 리셋권을", [creditHeading(row, serverTitle)]);
    confirm({
      title: command.expectedKey ? t("리셋권 사용 요청을 다시 보낼까요?") : t("Codex 리셋권을 사용할까요?"),
      message: command.expectedKey ? `${subject} · ${t("같은 요청 번호로 다시 보냅니다. 이전 요청이 서버에 도착하지 않았다면 지금 리셋권이 차감될 수 있습니다.")}`
        : t("{0} 계정에서 {1} 사용합니다. 사용 후 되돌릴 수 없습니다.", [subject, creditTarget]),
      command,
    });
  };
  const tabCounts = useMemo(() => {
    let server = 0, manual = 0, pending = 0, expiring = 0;
    for (const row of summary.rows) {
      if (row.kind === 'server') server++;
      else if (row.kind === 'manual') manual++;
      else if (row.kind === 'pending') pending++;
      if (isExpiringRow(row, now)) expiring++;
    }
    return { all: summary.rows.length, server, manual, pending, expiring };
  }, [summary.rows, now]);
  const toggleSummaryFilter = (next: 'server' | 'manual' | 'pending') =>
    setFilter(current => current === next ? 'all' : next);
  return <>
    {!notified && notice?.fallback}
    <div className="reset-summary">
      <button type="button" aria-pressed={filter === 'server'} onClick={() => toggleSummaryFilter('server')}><Icon name="ticket" className={summary.serverCount > 0 ? 'accent' : undefined}/><span>{t("확인된 서버 잔량")}</span><strong className={summary.serverCount === 0 ? 'summary-value-zero' : undefined}>{summary.serverCount}</strong></button>
      <button type="button" aria-pressed={filter === 'manual'} onClick={() => toggleSummaryFilter('manual')}><Icon name="edit"/><span>{t("미사용 수동 메모")}</span><strong className={summary.manualCount === 0 ? 'summary-value-zero' : undefined}>{summary.manualCount}</strong></button>
      <button type="button" className={summary.pending ? 'pending' : undefined} aria-pressed={filter === 'pending'} onClick={() => toggleSummaryFilter('pending')}><Icon name="clock"/><span>{t("결과 확인 필요")}{summary.pending === 0 && summary.unknown > 0 && <small style={{ display: 'block', color: 'var(--dos-text-muted)', fontSize: 'var(--dos-text-xs)' }}>{t("잔량 미확인 {0}개", [summary.unknown])}</small>}</span><strong className={summary.pending === 0 ? 'summary-value-zero' : undefined}>{summary.pending}</strong></button>
    </div>
    {summary.rows.length > 0 && <div className="filter-bar">
      <div className="segmented" role="group" aria-label={t("리셋권 보기")}>
        {([
          ['all', t("전체"), tabCounts.all],
          ['server', t("서버 리셋권"), tabCounts.server],
          ['manual', t("수동 메모"), tabCounts.manual],
          ['pending', t("결과 확인 필요"), tabCounts.pending],
        ] as const).map(([kind, label, count]) =>
          <button key={kind} type="button" aria-pressed={filter === kind} aria-description={t("{0}개 항목", [count])} onClick={() => setFilter(kind)}>
            {label} <span aria-hidden="true" className="segmented-count">{count}</span>
          </button>)}
        <button type="button" aria-pressed={filter === 'unknown'} aria-description={t("{0}개 항목", [summary.unknown])} onClick={() => setFilter('unknown')}>
          {t("잔량 미확인")} <span aria-hidden="true" className="segmented-count">{summary.unknown}</span>
        </button>
        <button type="button" aria-pressed={filter === 'expiring'} aria-description={t("{0}개 항목", [tabCounts.expiring])} onClick={() => setFilter('expiring')}>
          {t("곧 만료")} <span aria-hidden="true" className="segmented-count">{tabCounts.expiring}</span>
        </button>
      </div>
      <label className="search-input"><Icon name="search"/><input type="search"
        aria-label={t("계정, 이메일, 리셋권 이름 검색")} placeholder={t("계정, 이메일, 리셋권 이름 검색")} value={query} onChange={event => setQuery(event.target.value)}/></label>
      {pager}
    </div>}
    {visible.length ? <div className="credits-grid" ref={scroll} onClickCapture={event => {
      // Marking a memo used can move a different card under the second click.
      if (event.detail > 1 && event.target instanceof Element && event.target.closest('button')) {
        event.preventDefault();
        event.stopPropagation();
      }
    }}>
      {groups[0].accounts.map(row => {
        const { account: a, credit: c, kind, status, count } = row;
        const pending = kind === 'pending', unknown = kind === 'unknown', manual = kind === 'manual';
        const expired = c && (c.status === 'expired' || c.expiresAt !== null && c.expiresAt <= now);
        const ready = !pending && !unknown && (manual || !!count) && (!c || creditAvailable(c, now));
        const label = pending ? t("결과 확인 필요") : unknown ? displayMessage(usageStatusLabel[status === 'ready' ? 'unknown' : status])
          : c && ['used', 'redeemed'].includes(c.status) ? t("사용 완료") : expired ? t("만료됨")
          : ready ? manual ? t("미사용 메모") : t("사용 가능") : t("사용 불가");
        const heading = creditHeading(row, serverTitle);
        const name = labels.get(a.id)!;
        const retryAt = usageRetryAt(a.usage, now);
        const missing = pending ? missingResetOwner(a) : undefined;
        const issue = missing || a.authError || a.usage.error;
        const canRedeem = !!redemptionRequest(row, now);
        const unavailable = missing ? displayMessage(missing) : pending && !canRedeem
          ? t("먼저 ‘계정만 조회’로 이전 요청의 계정과 작업 공간을 확인하세요.") : undefined;
        const feedback = row === notified ? notice : undefined;
        const recovering = pending && feedback?.recover;
        const checkFirst = pending && (!canRedeem || a.auth !== 'connected' || !!a.authError || a.pendingRedemption?.verifyWorkspace);
        const disabled = busy || busyAccount(a.id);
        const highlighted = reveal === row.id;
        const unknownDanger = unknown && (status === 'failed' || !!a.usage.error || !!a.authError);
        const tagTone = pending ? 'warning' : unknownDanger ? 'danger' : unknown ? 'warning' : ready ? 'accent' : 'muted';
        const isEditing = manual && !!c && editing?.rowId === row.id;
        const redeemDisabledTitle = disabled ? t("처리 중…")
          : pending && !canRedeem ? (unavailable || t("먼저 ‘계정만 조회’로 이전 요청의 계정과 작업 공간을 확인하세요."))
          : !canRedeem ? (
            !a.subscription ? t("지원하는 구독 계정인지 확인하지 못했습니다. 사용량을 다시 확인하거나 로그인 연결을 확인하세요.")
            : c && ['used', 'redeemed'].includes(c.status) ? t("사용 완료")
            : expired ? t("만료됨")
            : t("사용 가능한 리셋권이 없습니다.")
          ) : undefined;
        return <article className={`credit-card ${kind}`} key={row.id} aria-label={c || unknown ? `${name} ${service(a)} ${heading}` : t("{0} Codex 리셋권", [name])}
          data-credit={row.id} data-account={a.id} data-revealed={highlighted || undefined} tabIndex={-1}>
          <div className="credit-top"><Icon name={manual ? 'edit' : pending ? 'clock' : 'ticket'}/><span>{manual ? t("수동 메모") : t("서버 리셋권")}</span>
            <span className={`tag ${tagTone}`}>{label}</span></div>
          <h2 style={{ fontSize: 'var(--dos-text-base)' }}>{heading}</h2>
          <button type="button" className="credit-account" aria-label={t("{0} 계정 상세 보기", [name])} onClick={() => details(a.id)}>
            <span>{name} · {service(a)}</span><Icon name="chevron"/>
          </button>
          {isEditing && editing && c ? <form className="detail-section compact" noValidate
            onKeyDown={event => {
              if (event.key === 'Escape' && !event.nativeEvent.isComposing && !savingEdit) {
                event.preventDefault();
                event.stopPropagation();
                closeEdit(row.id);
              }
            }}
            onSubmit={event => void saveEdit(event, a.id, c.id, row.id, disabled)}>
            <label className="field">{t("리셋권 이름")}
              <input ref={editTitleInput} autoFocus required maxLength={100} disabled={disabled || savingEdit} value={editing.title} onChange={e => setEditing({ ...editing, title: e.target.value, error: '' })}/>
            </label>
            <label className="field">{t("만료 시각")}
              <input ref={editExpiryInput} type="datetime-local" min={DATETIME_MIN} max={DATETIME_MAX} disabled={disabled || savingEdit} value={editing.expiry} onChange={e => setEditing({ ...editing, expiry: e.target.value, error: '' })}/>
            </label>
            {editing.error && <p role="alert" className="inline-error">{editing.error}</p>}
            <div className="credit-actions">
              <Button small type="button" disabled={disabled || savingEdit} onClick={() => closeEdit(row.id)}>{t("취소")}</Button>
              <Button small primary type="submit" busy={savingEdit} disabled={disabled || !editing.title.trim()} title={!editing.title.trim() ? t("리셋권 메모 이름을 먼저 입력하세요.") : undefined}>{t("저장")}</Button>
            </div>
          </form> : <>
            <div className="credit-expiry">
              {feedback && <span role={feedback.error ? 'alert' : 'status'} className={feedback.error ? 'credit-issue' : undefined}>{recovering && <strong>{name} · </strong>}{displayMessage(feedback.message)}</span>}
              {pending ? <>
                <strong>{missing ? t("이전 요청을 보낼 계정을 확인할 수 없습니다.") : unavailable || (checkFirst ? t("원래 계정과 작업 공간을 확인하세요.") : t("수량 확인 필요"))}</strong>
                {issue && issue !== feedback?.message && <span className="credit-issue">{displayMessage(issue)}</span>}
                {retryAt && <span>{t("{0} 이후 다시 조회하세요.", [time(retryAt)])}</span>}
                {(!feedback || feedback.error) && <span>{checkHint}</span>}
                {!missing && <span>{retryHint}</span>}
              </>
                : unknown ? <>
                  {issue && issue !== feedback?.message && <span className="credit-issue">{displayMessage(issue)}</span>}
                  <span>{retryAt ? t("{0} 이후 다시 조회하세요.", [time(retryAt)]) : t("최신 서버 잔량을 확인하려면 사용량을 새로고침하세요.")}</span>
                </>
                : c ? <><span>{t("유효기간")}</span><strong>{c.expiresAt !== null ? time(c.expiresAt) : t("만료일 미제공")}</strong></>
                : <><strong>{t("리셋권 {0}개", [count])}</strong><span>{t("만료일 미제공")}</span></>}
              {kind === 'server' && ready && !a.subscription && <span>{t("지원하는 구독 계정인지 확인하지 못했습니다. 사용량을 다시 확인하거나 로그인 연결을 확인하세요.")}</span>}
            </div>
            <div className="credit-actions">
              {pending && <>
                <Button small icon="refresh" primary={recovering} aria-description={`${name} · ${unavailable || checkHint}`} disabled={disabled || !!retryAt} data-check-account={!missing || undefined} data-focus={checkFirst && !missing ? 'pending-reset' : undefined}
                  onKeyDown={event => { if (event.repeat && event.key === 'Enter') event.preventDefault(); }}
                  onClick={event => refresh(event.currentTarget, row)}>{t("계정만 조회")}</Button>
                {checkFirst && <Button small aria-description={name} disabled={disabled} data-check-account={!!missing || undefined} data-focus={missing ? 'pending-reset' : undefined} onClick={() => details(a.id)}>{t("계정 상세 열기")}</Button>}
              </>}
              {unknown ? <Button small icon="refresh" disabled={disabled || !!retryAt} onClick={event => refresh(event.currentTarget, row)}>{t("사용량 새로고침")}</Button>
                : manual && c ? <>
                  <Button small icon="external" disabled={disabled} onClick={() => fire({ type: 'account.usagePage', id: a.id })}>{t("공식 화면 열기")}</Button>
                  <Button small disabled={disabled || !ready}
                    title={disabled ? t("처리 중…") : expired ? t("만료됨") : c.status !== 'available' ? t("사용 완료") : undefined}
                    onClick={event => {
                      event.currentTarget.closest('article')?.focus({ preventScroll: true });
                      returnTo.current = row;
                      fire({ type: 'reset.mark', id: a.id, creditId: c.id }, t("사용 완료로 표시했습니다."));
                    }}>{t("사용 완료 표시")}</Button>
                </> : <Button small primary={!checkFirst && !recovering} title={redeemDisabledTitle} aria-description={pending ? `${name} · ${unavailable || retryHint}` : undefined} data-focus={pending && !checkFirst ? 'pending-reset' : undefined} disabled={disabled || !canRedeem} onClick={() => redeem(row)}>
                  {pending ? t("이전 요청 확인") : t("리셋권 사용")}
                </Button>}
            </div>
            {manual && c && <div className="detail-section compact row-controls">
              <button type="button" className="text-button" data-edit-credit={row.id} disabled={disabled} onClick={() => setEditing({ rowId: row.id, title: c.title, expiry: toDateTimeLocal(c.expiresAt), error: '' })}><Icon name="edit"/>{t("편집")}</button>
              <button type="button" className="text-button danger-text right-label" disabled={disabled} onClick={() => confirm({
                title: t("수동 메모를 삭제할까요?"),
                message: t("{0} · {1} 수동 메모를 목록에서 제거합니다.", [name, heading]),
                command: { type: 'reset.remove', id: a.id, creditId: c.id },
              })}>{t("목록에서 제거")}</button>
            </div>}
          </>}
        </article>;
      })}
    </div> : summary.rows.length ? <Empty icon="ticket" title={t("이 조건에 맞는 리셋권이 없습니다.")} action={<Button onClick={() => { setFilter('all'); setQuery(''); }}>{t("전체 보기")}</Button>}/>
      : <Empty icon="ticket" title={t("등록된 리셋권이 없습니다.")} action={<Button icon="plus" disabled={busy || !accounts.length} title={!accounts.length ? t("계정을 추가하면 등록할 수 있습니다.") : busy ? t("처리 중…") : undefined} onClick={register}>{t("수동 메모 등록")}</Button>}>{t("Codex 계정의 사용량을 새로고침하거나 Claude 리셋권을 등록하세요.")}</Empty>}
  </>;
});
