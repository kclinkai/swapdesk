import { formatShortDateTime, t, displayMessage, useLocale } from './i18n';
import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { accountLabels } from '../shared/account-label';
import type { Account, AccountNotification, Command, Snapshot } from '../shared/types';
import { usageStatus } from '../shared/usage-status';
import { unconfirmedStartStep } from '../shared/schedule-change';
import { startTone, usageTone } from './AccountUsage';
import { ActivityIcon, type ActivityTone } from './ActivityIcon';
import { Icon } from './icons';
import { groupNotifications, type NotificationGroup } from './notification-groups';
import { claudeUnanswered } from '../shared/operation-error';

function preventRepeatedClick(event: React.MouseEvent) {
  if (event.detail > 1 && event.target instanceof Element && event.target.closest('button')) {
    event.preventDefault();
    event.stopPropagation();
  }
}

type BulkAction = 'notifications.read' | 'notifications.dismiss';
const titles = { access: '사용 한도 확인', auth: '로그인 확인', usage: '사용량 조회 확인', schedule: '자동 개시 확인' };
const causes = { connection: '인터넷 연결 확인', cli: 'CLI 연결 확인', usage: titles.usage };
const failedTogether = '사용량을 조회하지 못했습니다. 인터넷 연결을 확인한 뒤 전체 새로고침(⇧⌘R)을 실행하세요. 계속 실패하는 계정은 계정 화면에서 이유를 확인하세요.';
const icons = { access: 'alert', auth: 'link', usage: 'chart', schedule: 'bolt' } as const;
/** The same colors as the state of the account: red for a failure, yellow for something the user still has to do. */
function tone(kind: AccountNotification['kind'], account: Account | undefined): ActivityTone {
  if (kind === 'schedule') return account && startTone(account.schedule.state) === 'danger' ? 'error' : 'warning';
  return kind === 'access' || account && usageTone[usageStatus(account)] === 'warning' ? 'warning' : 'error';
}
const title = ({ cause, items: [item] }: NotificationGroup) => t(cause ? causes[cause] : titles[item.kind]);
export const Notifications = memo(function Notifications({ state, busy, act, details }: {
  state: Snapshot; busy: boolean; act: (command: Command, success?: string, callerHandlesError?: boolean | (() => boolean)) => Promise<unknown>; details: (id: string, focusSection?: 'schedule') => void;
}) {
  useLocale();
  const panel = useRef<HTMLDivElement>(null), generation = useRef(0);
  const close = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const pressed = useRef<{ type: BulkAction; pointer: boolean; items: AccountNotification[] } | null>(null);
  const cursor = useRef<{ element: HTMLElement; row: HTMLElement | null; limit: number; checking?: boolean } | null>(null);
  const [open, setOpen] = useState(false), [error, setError] = useState('');
  const [visible, setVisible] = useState(24);
  const { accounts, cli, notifications } = state;
  const items = useMemo(() => notifications?.filter(item => !item.dismissed) ?? [], [notifications]);
  const shown = useMemo(() => groupNotifications(items, { accounts, cli }), [items, accounts, cli]);
  const count = shown.reduce((total, group) => total + Number(group.items.some(item => !item.read)), 0);
  const groups = open ? shown : [];
  const labels = useMemo(() => open ? accountLabels(state.accounts) : null, [open, state.accounts]);
  const currentLabels = useRef(labels);
  useLayoutEffect(() => { currentLabels.current = labels; }, [labels]);
  useLayoutEffect(() => {
    const saved = cursor.current;
    if (!saved || saved.checking || !list.current) return;
    const expanded = !saved.row && saved.limit < visible;
    if (!expanded && saved.element.isConnected) return;
    cursor.current = null;
    if (!panel.current?.matches(':popover-open')) return;
    if (document.activeElement !== saved.element && document.activeElement !== document.body) return;
    // A readback can reorder the list before removing a focused alert.
    const index = Math.min(Number(saved.row?.dataset.index ?? saved.limit), visible - 1, groups.length - 1);
    const heading = list.current.children[index]?.querySelector('strong');
    (heading ?? close.current)?.focus({ preventScroll: !expanded });
  }, [open, visible, shown]);
  const submit = async (command: Command, row?: Element | null) => {
    // An in-flight command disables the action buttons. Keep keyboard focus in the list.
    (row?.querySelector('strong') ?? close.current)?.focus();
    // The pending account check owns focus if its alert resolves before the reply.
    const check = command.type === 'notifications.read' && cursor.current;
    if (check) check.checking = true;
    const opened = generation.current;
    const current = () => opened === generation.current && !!panel.current?.matches(':popover-open');
    setError('');
    try { await act(command, undefined, current); return current(); }
    catch { if (current()) setError(t("알림 변경을 저장하지 못했습니다. 다시 시도하세요.")); return false; }
    finally { if (check) check.checking = false; }
  };
  async function checkAccount(item: AccountNotification, button: HTMLButtonElement) {
    if (!item.read) {
      const row = button.closest('article');
      if (!await submit({ type: 'notifications.read', ids: [item.id] }, row)) return;
      if (document.activeElement !== document.body && !row?.contains(document.activeElement)) return;
      if (!currentLabels.current?.has(item.accountId)) {
        setError(t("계정을 찾을 수 없습니다."));
        close.current?.focus();
        return;
      }
    }
    panel.current?.hidePopover();
    details(item.accountId, item.kind === 'schedule' ? 'schedule' : undefined);
  }
  function bulkButton(type: BulkAction, label: string, disabled: boolean) {
    // An alert arriving between press and release belongs to the next action.
    return <button className="text-button" disabled={busy || disabled}
      onPointerDown={event => { if (event.button === 0) pressed.current = { type, pointer: true, items }; }}
      onPointerCancel={() => { pressed.current = null; }}
      onKeyDown={event => { if (event.key === ' ' && !event.repeat) pressed.current = { type, pointer: false, items }; }}
      // Temporarily disabling the button takes focus but can still allow a click on mouseup.
      onBlur={() => { if (pressed.current?.type === type && !pressed.current.pointer) pressed.current = null; }}
      onClick={event => {
        const start = pressed.current;
        pressed.current = null;
        const selected = start?.type === type && start.pointer === (event.detail > 0) ? start.items : items;
        const previous = selected === items ? null : new Set(selected.map(item => item.id));
        const ids: string[] = [];
        for (const item of items) {
          if (previous && !previous.has(item.id)) continue;
          if (type === 'notifications.dismiss' || !item.read) ids.push(item.id);
        }
        if (ids.length) void submit({ type, ids });
      }}>{label}</button>;
  }
  return <div className="notifications" onMouseDownCapture={preventRepeatedClick} onClickCapture={preventRepeatedClick}
    onKeyDown={event => { if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault(); }}>
    <button className="icon-button notification-trigger" aria-label={count ? t("알림 · 읽지 않음 {0}개", [count]) : t("알림")} aria-expanded={open} aria-controls="notifications-panel" popoverTarget="notifications-panel" title={count ? t("알림 · 읽지 않음 {0}개", [count]) : t("알림")}>
      <Icon name="bell"/>{count > 0 && <span className="notification-badge" aria-hidden="true">{count > 99 ? '99+' : count}</span>}
    </button>
    <div ref={panel} id="notifications-panel" className="notification-panel" popover="auto" role="region" aria-label={t("알림 목록")} onBeforeToggle={() => { generation.current++; cursor.current = null; pressed.current = null; }} onToggle={event => { setOpen(event.newState === 'open'); if (event.newState === 'closed') { setError(''); setVisible(24); } }}>
      <div className="notification-heading"><h2>{t("알림")}</h2><button ref={close} className="icon-button" aria-label={t("알림 목록 닫기")} title={t("알림 목록 닫기")} popoverTarget="notifications-panel" popoverTargetAction="hide"><Icon name="close"/></button></div>
      <div className="notification-actions">
        {bulkButton('notifications.read', t("모두 읽음"), !count)}
        {bulkButton('notifications.dismiss', t("전체 삭제"), !items.length)}
      </div>
      {error && <p className="inline-error" role="alert">{displayMessage(error)}</p>}
      <div ref={list} className="notification-list" onFocus={event => {
        cursor.current = { element: event.target, row: event.target.closest('article'), limit: visible };
      }} onBlur={event => { if (event.relatedTarget || event.target.isConnected) cursor.current = null; }}>
        {groups.length ? groups.slice(0, visible).map((group, index) => {
          const { key, items: [item] } = group, ids = group.items.map(item => item.id), read = group.items.every(item => item.read);
          const names = group.items.map(item => labels?.get(item.accountId) ?? t("계정"));
          const subject = ids.length > 1 ? t("계정 {0}개", [ids.length]) : names[0];
          const account = accounts.find(({ id }) => id === item.accountId);
          const dismissLabel = t("{0} {1} 알림 삭제", [subject, title(group)]);
          return <article data-index={index} className={`notification-item ${read ? '' : 'unread'}`} key={key}>
          <div className="notification-item-heading"><ActivityIcon tone={tone(item.kind, account)} icon={icons[item.kind]}/><strong tabIndex={-1}>{subject} · {title(group)}</strong><button className="icon-button" disabled={busy} aria-label={dismissLabel} title={dismissLabel} onClick={event => {
            const row = event.currentTarget.closest('article');
            void submit({ type: 'notifications.dismiss', ids }, row?.nextElementSibling ?? row?.previousElementSibling);
          }}><Icon name="close"/></button></div>
          <p>{group.cause === 'usage' && group.items.some(({ message }) => message !== claudeUnanswered) ? t(failedTogether) : displayMessage(item.message)}</p>
          {item.kind === 'schedule' && account?.schedule.state === 'uncertain' && <p>{t(unconfirmedStartStep)}</p>}
          {ids.length > 1 && <p>{names.join(' · ')}</p>}
          <div className="notification-item-actions">{!read && <span className="timeline-dot" aria-hidden="true"/>}<span>{read ? t("읽음") : t("읽지 않음")}</span><time dateTime={new Date(item.at).toISOString()}>{formatShortDateTime(item.at)}</time>{ids.length === 1 && <button className="text-button" disabled={busy} aria-haspopup="dialog"
            aria-label={[t("계정 확인"), names[0], title(group)].join(' · ')}
            onClick={event => void checkAccount(item, event.currentTarget)}>{t("계정 확인")}</button>}</div>
        </article>;
        }) : <div className="quiet-empty"><Icon name="bell"/><p>{t("알림이 없습니다.")}</p></div>}
        {visible < groups.length && <button className="button small" style={{ marginTop: 'var(--dos-space-4)' }} onClick={() => setVisible(n => n + 24)}>{t("더 보기 ({0}/{1})", [visible, groups.length])}</button>}
      </div>
    </div>
  </div>;
});
