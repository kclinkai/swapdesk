import { createContext, useContext, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { displayEmails } from '../shared/email-display';
import { keyboardTaken } from './action-focus';
import { ConflictAction } from './ConflictAction';
import { ErrorBoundary } from './ErrorBoundary';
import { displayMessage, t } from './i18n';
import { Icon } from './icons';
import { Prose } from './Prose';

// A kept notice comes from a screen the user had left, so it also names what it is about there.
// `about` is a function, because the notice can outlast a change of the app language.
// `info` marks a notice about something that was not done or was no longer there.
// `unconfirmed` marks an error whose request may have succeeded.
// `used` marks the result of a request that used the subscription. It stays until the user closes it.
export type OperationNotice = { message: string; error?: boolean; unconfirmed?: boolean; info?: boolean; used?: boolean; about?: () => string; accountId?: string; keep?: boolean; serial: number };
type Tone = Pick<OperationNotice, 'error' | 'unconfirmed' | 'info'>;
export const noticeTone = ({ error, unconfirmed, info }: Tone) => unconfirmed ? 'warning' : error ? 'error' : info ? 'info' : 'success';
const noticeIcons = { error: 'alert', warning: 'alert', info: 'info', success: 'check' } as const;
export const NoticeIcon = ({ notice }: { notice: Tone }) => <Icon name={noticeIcons[noticeTone(notice)]}/>;
export const OperationNoticeContext = createContext<OperationNotice | null>(null);
export const OperationNoticeDismissContext = createContext<(() => void) | null>(null);

/** What a request in a dialog led to. Every dialog shows it in the same place of its window, so scrolling cannot hide it and it moves nothing. */
export function ModalNotice({ notice = {}, close, children }: { notice?: Tone; close: () => void; children: ReactNode }) {
  const name = notice.error ? t("오류 닫기") : t("알림 닫기");
  const node = useRef<HTMLDivElement>(null), from = useRef<EventTarget | null>(null);
  // The button that closes the notice leaves with it.
  useLayoutEffect(() => {
    const own = node.current;
    return () => { if (own?.contains(document.activeElement) && from.current instanceof HTMLElement) from.current.focus({ preventScroll: true }); };
  }, []);
  return <div ref={node} className={`modal-feedback ${noticeTone(notice)}`} role={notice.error ? 'alert' : 'status'}
    onFocus={event => { if (!event.currentTarget.contains(event.relatedTarget)) from.current = event.relatedTarget; }}>
    <NoticeIcon notice={notice}/>{children}
    <button type="button" className="icon-button" aria-label={name} title={name} onClick={close}><Icon name="close"/></button>
  </div>;
}

// A replacement dialog can take the same button during this layout pass.
const resizedOpeners = new WeakSet<HTMLButtonElement>();

function restoreAfterResize(trigger: Element | null) {
  if (!(trigger instanceof HTMLButtonElement) || !trigger.closest('main') || trigger.closest('dialog')) return;
  const width = document.body.clientWidth, { innerHeight, scrollY } = window;
  const inherited = resizedOpeners.has(trigger);
  const { top, bottom } = trigger.getBoundingClientRect();
  if (!inherited && (bottom <= 0 || top >= innerHeight)) return;
  return () => {
    if (!inherited && width === document.body.clientWidth && innerHeight === window.innerHeight) return;
    if (window.scrollY !== scrollY || document.activeElement !== trigger) return;
    resizedOpeners.add(trigger);
    queueMicrotask(() => {
      resizedOpeners.delete(trigger);
      if (document.activeElement !== trigger || window.scrollY !== scrollY || keyboardTaken()) return;
      const bounds = trigger.getBoundingClientRect();
      if (bounds.top < 0 || bounds.bottom > window.innerHeight)
        trigger.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
    });
  };
}

function focusInDialog(dialog: HTMLDialogElement, target: HTMLElement | null) {
  if (!target) return;
  target.focus({ preventScroll: true });
  const form = target.closest('form');
  const viewport = form && form.scrollHeight > form.clientHeight ? form : dialog;
  const bounds = viewport.getBoundingClientRect(), field = target.getBoundingClientRect();
  // A heading that stays in place covers what is scrolled under it.
  const top = Math.max(bounds.top, dialog.querySelector('.modal-sticky-head')?.getBoundingClientRect().bottom ?? bounds.top);
  if (field.top < top || field.bottom > bounds.bottom) {
    const nearest = { block: 'nearest', inline: 'nearest', container: 'nearest' } as const;
    target.scrollIntoView(nearest);
  }
}

export function useDialog(visible = true) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current, trigger = document.activeElement;
    if (!dialog || !visible) return;
    const reveal = restoreAfterResize(trigger);
    dialog.showModal();
    focusInDialog(dialog, dialog.querySelector<HTMLElement>('[data-initial-focus]:not(:disabled)'));
    return () => {
      const hadFocus = dialog.contains(document.activeElement);
      dialog.close();
      if (trigger instanceof HTMLElement && trigger.isConnected && !trigger.matches(':disabled')) trigger.focus({ preventScroll: true });
      else if (hadFocus || document.activeElement === document.body) window.dispatchEvent(new Event('relay:dialog-return'));
      reveal?.();
    };
  }, [visible]);
  return ref;
}

// `returnFocus` gives focus back to the control that started a request, for a dialog with several of them.
export function Modal({ title, description, children, close, wide, className, ariaLabel, includeNotice, pending, allowCloseWhilePending, returnFocus, dirty, visible = true, stickyHeader, footer }: {
  title: string; description?: ReactNode; children: ReactNode; close: () => void; wide?: boolean; className?: string; ariaLabel?: string; includeNotice?: boolean; pending?: boolean; allowCloseWhilePending?: boolean | string; returnFocus?: boolean; dirty?: boolean; visible?: boolean; stickyHeader?: boolean; footer?: ReactNode;
}) {
  const ref = useDialog(visible), descriptionId = useId();
  const processing = useRef<HTMLDivElement>(null), started = useRef<Element>(null);
  const [dismissed, setDismissed] = useState<OperationNotice | null>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog?.open) return;
    if (pending) { started.current = document.activeElement; focusInDialog(dialog, processing.current); return; }
    if (pending === undefined || dialog.contains(document.activeElement)) return;
    const control = started.current;
    if (returnFocus) { if (control instanceof HTMLElement && dialog.contains(control)) control.focus({ preventScroll: true }); }
    else focusInDialog(dialog, dialog.querySelector<HTMLElement>('[data-result]') ?? dialog.querySelector<HTMLElement>('[data-initial-focus]:enabled'));
  }, [pending]);
  const notice = useContext(OperationNoticeContext), initial = useRef(includeNotice ? 0 : notice?.serial ?? 0);
  const dismissNotice = useContext(OperationNoticeDismissContext);
  // Closing a newer notice can bring back one from before this dialog.
  const feedback = notice && notice.serial > initial.current && notice !== dismissed ? notice : null;
  // A result that was on show here is not told again after this dialog closes.
  const shown = useRef<(() => void) | null>(null);
  shown.current = feedback?.used ? dismissNotice : null;
  useLayoutEffect(() => () => shown.current?.(), []);
  const dialogClass = [wide ? 'wide' : '', className ?? ''].filter(Boolean).join(' ');
  const lockClose = Boolean(pending && !allowCloseWhilePending);
  return <dialog aria-label={ariaLabel ?? title} aria-describedby={description ? descriptionId : undefined}
    aria-busy={pending || undefined} data-pending={pending ? 'true' : undefined} data-dirty={dirty ? 'true' : undefined}
    ref={ref} className={dialogClass}
    onKeyDown={event => {
      if (lockClose && event.key === 'Escape') { event.preventDefault(); return; }
      // Holding Enter while opening a dialog must not activate its initial control.
      if (event.key === 'Enter' && event.repeat && !event.nativeEvent.isComposing) event.preventDefault();
    }}
    onCancel={event => { event.preventDefault(); if (!lockClose) close(); }}
    onMouseDown={event => { if (event.detail > 1 && event.target === event.currentTarget) event.preventDefault(); }}
    onClick={event => { if (!lockClose && event.detail <= 1 && event.target === event.currentTarget) close(); }}>
    <div className="modal-body">
      <div className={`modal-heading${stickyHeader ? ' modal-sticky-head' : ''}`}>
        <div><h2>{title}</h2>{description && <p id={descriptionId}>{typeof description === 'string' ? <Prose>{description}</Prose> : description}</p>}</div>
        <button type="button" className="icon-button" aria-label={t("닫기")} title={t("닫기")} disabled={lockClose} onClick={close}><Icon name="close"/></button>
      </div>
      <ErrorBoundary inline resetKey={visible ? 1 : 0}>{children}</ErrorBoundary>
      {footer && <div className="modal-sticky-foot">{footer}</div>}
    </div>
    {pending ? <div ref={processing} role="status" className="modal-feedback info" tabIndex={-1}><Icon name="refresh"/>
      <span>{typeof allowCloseWhilePending === 'string' ? allowCloseWhilePending : allowCloseWhilePending
        ? t("창을 닫아도 작업은 백그라운드에서 계속 진행됩니다.")
        : t("요청을 보냈습니다. 결과를 기다리는 동안에는 취소할 수 없습니다.")}</span></div>
    : feedback && <ModalNotice key={feedback.serial} notice={feedback} close={() => { setDismissed(feedback); dismissNotice?.(); }}>
      <span>{feedback.keep && feedback.about && <strong>{displayEmails(feedback.about())} · </strong>}{displayMessage(feedback.message)}</span>
      {feedback.error && <ConflictAction message={feedback.message} accountId={feedback.accountId}/>}
    </ModalNotice>}
  </dialog>;
}
