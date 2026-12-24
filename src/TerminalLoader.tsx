import { useEffect, useLayoutEffect, useRef, useSyncExternalStore, type ComponentProps, type MouseEvent } from 'react';
import { boundedTerminalSize, type TerminalSize } from '../shared/terminal-size';
import { keyboardTaken } from './action-focus';
import { t } from './i18n';
import { Icon } from './icons';
import { focusPageHeading } from './Navigation';
import { terminalFontSize } from './terminal-font';

const INITIAL_MIN_COLS = 20;
const INITIAL_MAX_COLS = 500;
const INITIAL_MIN_ROWS = 5;
const INITIAL_MAX_ROWS = 200;

function clampInitialSize(cols: number, rows: number): TerminalSize {
  const safeCols = Number.isFinite(cols) ? Math.floor(cols) : 100;
  const safeRows = Number.isFinite(rows) ? Math.floor(rows) : 30;
  return boundedTerminalSize(
    Math.max(INITIAL_MIN_COLS, Math.min(INITIAL_MAX_COLS, safeCols)),
    Math.max(INITIAL_MIN_ROWS, Math.min(INITIAL_MAX_ROWS, safeRows)),
  );
}

export function estimateTerminalSize(container?: HTMLElement | null): TerminalSize {
  if (typeof window === 'undefined' || typeof document === 'undefined') return clampInitialSize(100, 30);
  const styles = getComputedStyle(document.documentElement);
  const fontSize = terminalFontSize(parseInt(styles.getPropertyValue('--dos-text-sm'), 10) || 13);
  const cellWidth = Math.max(6, fontSize * 0.62);
  const cellHeight = Math.max(14, fontSize * 1.25 * 1.25);
  const target = container?.clientWidth && container.clientHeight
    ? container
    : document.querySelector<HTMLElement>('.terminal-canvas') ?? document.querySelector<HTMLElement>('.terminal-panel');
  const rawWidth = target?.clientWidth ? Math.max(240, target.clientWidth - 20) : Math.max(480, window.innerWidth - 520);
  const rawHeight = target?.clientHeight ? Math.max(180, target.clientHeight - 20) : Math.max(320, Math.round(window.innerHeight * 0.56));
  return clampInitialSize(Math.max(40, Math.floor(rawWidth / cellWidth)), Math.max(12, Math.floor(rawHeight / cellHeight)));
}

type View = typeof import('./Terminal').Terminal;
let view: 'idle' | 'loading' | 'failed' | 'unavailable' | View = 'idle';
let previousFailure: unknown;
const listeners = new Set<() => void>();
const snapshot = () => view;

// Keep xterm out of startup and show it as soon as the module resolves.
// A single retry also recovers any retained login and work panels.
function publish(next: typeof view) {
  view = next;
  listeners.forEach(refresh => refresh());
}
async function load() {
  if (view !== 'idle' && view !== 'failed') return;
  publish('loading');
  // Catch failures of the stylesheet preloaded with the terminal module too.
  let loaded: View;
  try { loaded = (await import('./Terminal')).Terminal; }
  catch (error) {
    // Chromium may reuse the exact exception for a failed module evaluation.
    const cached = error instanceof Error && previousFailure === error;
    previousFailure = error;
    publish(cached ? 'unavailable' : 'failed');
    return;
  }
  previousFailure = undefined;
  publish(loaded);
}
let opening: { id: string; waiting: AbortController } | undefined;
function endOpening() { opening?.waiting.abort(); opening = undefined; }
/** Moves the keyboard to this work's terminal once it accepts input. A key or click before that leaves the user where they are. */
export function focusTerminal(id: string) {
  endOpening();
  const waiting = new AbortController(), { signal } = waiting;
  const stop = (event: Event) => { if (!(event instanceof KeyboardEvent && event.repeat)) endOpening(); };
  for (const name of ['keydown', 'pointerdown', 'visibilitychange']) document.addEventListener(name, stop, { capture: true, signal });
  // Without capture this is only the window's own blur, not one from an element in it.
  window.addEventListener('blur', stop, { signal });
  opening = { id, waiting };
}
export function loadTerminal() {
  return load();
}
function subscribe(refresh: () => void) {
  listeners.add(refresh);
  if (view === 'idle') void load();
  return () => listeners.delete(refresh);
}

let prefetchScheduled = false;
export function prefetchTerminal(): (() => void) | undefined {
  if (prefetchScheduled || view !== 'idle' || typeof window === 'undefined') return;
  prefetchScheduled = true;
  let idleId: number | undefined;
  let timer: number | undefined;
  const run = () => {
    idleId = undefined;
    timer = undefined;
    if (view !== 'idle') return;
    void load();
  };
  timer = window.setTimeout(() => {
    timer = undefined;
    if (view !== 'idle') return;
    if (typeof window.requestIdleCallback === 'function') {
      idleId = window.requestIdleCallback(run, { timeout: 2000 });
    } else {
      run();
    }
  }, 1500);
  return () => {
    if (timer !== undefined) window.clearTimeout(timer);
    if (idleId !== undefined && typeof window.cancelIdleCallback === 'function') {
      window.cancelIdleCallback(idleId);
    }
    prefetchScheduled = false;
  };
}

export function TerminalShortcut() {
  return <button type="button" className="terminal-shortcut" onClick={focusPageHeading}
    title={t("터미널에서 ⇧⌘K를 누르면 작업 세션 제목으로 돌아갑니다.")} aria-keyshortcuts="Meta+Shift+K">
    <kbd aria-hidden="true">⇧⌘K</kbd> {t("터미널 밖으로 이동")}
  </button>;
}

export function TerminalLoader({ describedBy, ...props }: Omit<ComponentProps<View>, 'resumeFocus' | 'takeInput'> & { describedBy?: string }) {
  const Terminal = useSyncExternalStore(subscribe, snapshot, snapshot);
  const panel = useRef<HTMLDivElement>(null);
  const pending = useRef<AbortController | null>(null);
  const cancel = () => { pending.current?.abort(); pending.current = null; };
  useLayoutEffect(() => cancel, [props.id, props.generation, props.writable, props.login]);
  useLayoutEffect(() => {
    if (Terminal === 'failed' || Terminal === 'unavailable') cancel();
  }, [Terminal]);
  function retry(event: MouseEvent<HTMLButtonElement>) {
    if (!event.detail && event.currentTarget === document.activeElement && panel.current) {
      // Keep keyboard focus here while the retry button is replaced.
      panel.current.focus({ preventScroll: true });
      const request = new AbortController();
      pending.current = request;
      const options = { capture: true, signal: request.signal };
      for (const name of ['keydown', 'pointerdown', 'focusin', 'visibilitychange']) document.addEventListener(name, cancel, options);
      window.addEventListener('blur', cancel, options);
    }
    void load();
  }
  const takeInput = useRef<(() => boolean) | null>(null);
  function openInput() {
    if (opening?.id !== props.id || !panel.current?.getClientRects().length || !document.hasFocus() || document.hidden ||
        keyboardTaken() || document.activeElement?.matches('input, select, textarea') || !takeInput.current?.()) return;
    endOpening();
  }
  useLayoutEffect(() => {
    // A closing dialog and a revealed list row move focus after the terminal may already be ready.
    const settle = () => { if (opening?.id === props.id) requestAnimationFrame(openInput); };
    document.addEventListener('focusin', settle);
    return () => document.removeEventListener('focusin', settle);
  }, []);
  useEffect(openInput, [props.writable, props.generation]);
  function resumeFocus() {
    openInput();
    if (!pending.current) return false;
    cancel();
    return !!panel.current?.getClientRects().length && panel.current === document.activeElement && document.hasFocus() && !document.hidden;
  }
  return <div ref={panel} tabIndex={-1} role="group" aria-label={t("CLI 터미널")} aria-describedby={describedBy}>
    {typeof Terminal === 'string' && props.beforeOutput}
    {typeof Terminal !== 'string' ? <Terminal {...props} takeInput={takeInput} resumeFocus={resumeFocus}/> :
      Terminal === 'unavailable' ? <div className="terminal-error" role="alert">{t("터미널 화면을 다시 불러오지 못했습니다. 앱을 다시 열면 실행 중인 작업이 끊길 수 있습니다. 변경 내용을 저장하고 작업을 마친 뒤 앱을 다시 열어 주세요.")}</div> :
      Terminal === 'failed' ? <div className="terminal-error" role="alert"><p>{t("터미널 화면을 불러오지 못했습니다.")}</p>
        <button type="button" className="button small" onClick={retry}>{t("다시 불러오기")}</button></div> :
        <div className="quiet-empty terminal-loading" role="status" aria-live="polite"><Icon name="refresh"/><span>{t("터미널을 여는 중입니다.")}</span></div>}
    {props.login && typeof Terminal !== 'string' && <div className="terminal-footer"><TerminalShortcut/></div>}
  </div>;
}
