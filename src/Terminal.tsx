import { t, displayMessage } from './i18n';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Terminal as XTerm, type IBufferCell } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { lineCells, loginLinks, recentLoginUrls } from './login-links';
import { addressInText, terminalLink } from './terminal-links';
import { TerminalFind } from './TerminalFind';
import { Button } from './Button';
import { Modal } from './Modal';
import { ResultNote } from './ResultNote';
import { Icon } from './icons';
import { focusPageHeading } from './Navigation';
import { terminalBufferLimit, terminalReply } from '../shared/terminal-control';
import type { AppEvent } from '../shared/types';
import { keyboardTaken } from './action-focus';
import { pendingTerminalInput, writeTerminalInput } from './terminal-input';
import { maxFontSize, minFontSize, setFontOffset, terminalFontSize, useFontOffset } from './terminal-font';
import { boundedTerminalSize } from '../shared/terminal-size';
import terminalPalette from '../shared/terminal-palette.json';
type TerminalTheme = {
  background: string; foreground: string; cursor: string; cursorAccent: string;
  selectionBackground: string; selectionForeground: string;
  black: string; red: string; green: string; yellow: string; blue: string; magenta: string; cyan: string; white: string;
  brightBlack: string; brightRed: string; brightGreen: string; brightYellow: string; brightBlue: string; brightMagenta: string; brightCyan: string; brightWhite: string;
};
type TerminalAppearance = {
  fontFamily: string;
  fontSize: number;
  theme: TerminalTheme;
};
const appearanceCache = new Map<string, TerminalAppearance>();
const MAX_APPEARANCE_CACHE = 16;

function activeColorScheme(styles: CSSStyleDeclaration): 'dark' | 'light' {
  const scheme = styles.colorScheme.trim().toLowerCase();
  if (scheme === 'dark' || scheme === 'only dark') return 'dark';
  if (scheme === 'light' || scheme === 'only light') return 'light';
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function appearance(themeKey: string): TerminalAppearance {
  const styles = getComputedStyle(document.documentElement);
  const colorScheme = activeColorScheme(styles);
  const cacheKey = `${themeKey}:${colorScheme}`;
  const cached = appearanceCache.get(cacheKey);
  if (cached) return { ...cached, theme: { ...cached.theme } };
  const probe = document.createElement('span'); document.body.append(probe);
  const canvas = document.createElement('canvas'); canvas.width = 1; canvas.height = 1;
  const context = canvas.getContext('2d');
  const color = (variable: string, fallback: string) => {
    if (!context) return fallback;
    probe.style.color = '';
    probe.style.color = `var(${variable})`;
    const computed = getComputedStyle(probe).color;
    if (!computed) return fallback;
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = computed;
    context.fillRect(0, 0, 1, 1);
    const data = context.getImageData(0, 0, 1, 1).data;
    if (!data[3]) return fallback;
    return '#' + [...data].slice(0, 3).map(value => value.toString(16).padStart(2, '0')).join('');
  };
  try {
    const base = colorScheme === 'dark' ? terminalPalette.desktopAnsi.dark : terminalPalette.desktopAnsi.light;
    const result: TerminalAppearance = {
      fontFamily: styles.getPropertyValue('--dos-font-mono').trim(),
      fontSize: parseInt(styles.getPropertyValue('--dos-text-sm'), 10) || 13,
      theme: {
        ...base,
        background: color('--dos-fill-0', base.background),
        foreground: color('--dos-text-primary', base.foreground),
        cursor: color('--dos-accent-solid', base.cursor),
        cursorAccent: color('--dos-on-accent', base.cursorAccent),
        selectionBackground: color('--relay-terminal-selection', base.selectionBackground),
        selectionForeground: color('--dos-text-primary', base.selectionForeground),
      },
    };
    if (appearanceCache.size >= MAX_APPEARANCE_CACHE) {
      const oldest = appearanceCache.keys().next().value;
      if (oldest !== undefined) appearanceCache.delete(oldest);
    }
    appearanceCache.set(cacheKey, result);
    return { ...result, theme: { ...result.theme } };
  }
  finally { probe.remove(); }
}
// The found text is one selection in a full screen of output, so it stands out as much as the cursor.
const foundTheme = (theme: TerminalTheme): TerminalTheme => ({ ...theme, selectionBackground: theme.cursor, selectionForeground: theme.cursorAccent });
// Wide glyphs may leave a gap at a wrap. Widening can also pad rows of the
// prompt that xterm skipped when reflowing. Neither gap is part of the text.
function wrappedCells(terminal: XTerm, row: number, cell: IBufferCell) {
  const line = terminal.buffer.active.getLine(row);
  if (!line) return 0;
  let end = Math.min(line.length, terminal.cols);
  while (end) {
    const current = line.getCell(end - 1, cell);
    if (!current || current.getCode() || !current.getWidth()) break;
    end--;
  }
  return end;
}
// Keep a logical distance from the prompt without copying output text.
type ReadingPosition = { lines: number; cells: number };
function readingPosition(terminal: XTerm): ReadingPosition | undefined {
  const buffer = terminal.buffer.active;
  if (buffer.type !== 'normal' || buffer.viewportY >= buffer.baseY) return;
  let lines = 0, first = buffer.viewportY, cells = 0;
  for (let row = buffer.baseY + buffer.cursorY; row > buffer.viewportY; row--) {
    if (!buffer.getLine(row)?.isWrapped) lines++;
  }
  const cell = buffer.getNullCell();
  while (first > 0 && buffer.getLine(first)?.isWrapped) cells += wrappedCells(terminal, --first, cell);
  return { lines, cells };
}
function restoreReading(terminal: XTerm, position: ReadingPosition) {
  const buffer = terminal.buffer.active;
  if (buffer.type !== 'normal') return;
  let row = buffer.baseY + buffer.cursorY, remaining = position.lines;
  while (row > 0) {
    if (!buffer.getLine(row)?.isWrapped) {
      if (!remaining) break;
      remaining--;
    }
    row--;
  }
  // If the snapshot trimmed this part of the history, keep the oldest row.
  let cells = position.cells;
  const cell = buffer.getNullCell();
  while (!remaining && cells > 0 && buffer.getLine(row + 1)?.isWrapped) {
    cells -= wrappedCells(terminal, row, cell);
    if (cells < 0) break;
    row++;
  }
  terminal.scrollToLine(row);
}
export function Terminal({ id, generation, login = false, writable, themeKey, screenReaderMode, reportInputError, resumeFocus, takeInput, blank, beforeOutput }: { blank?: ReactNode; beforeOutput?: ReactNode; resumeFocus?: () => boolean; takeInput?: RefObject<(() => boolean) | null>; reportInputError?: (message: string) => void; id: string; generation?: number; login?: boolean; writable: boolean; themeKey: string; screenReaderMode: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const themeKeyRef = useRef(themeKey);
  themeKeyRef.current = themeKey;
  const inputState = useRef({ writable, generation });
  const [inputError, setInputError] = useState('');
  const updateStdin = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    const previous = inputState.current;
    if (previous.writable === writable && previous.generation === generation) return;
    inputState.current = { writable, generation };
    updateStdin.current?.();
    if ((writable && generation) || (!writable && previous.writable && generation === undefined)) reconnect.current?.();
  }, [writable, generation]);
  const opened = useRef<XTerm | null>(null);
  const updateAppearance = useRef<(() => void) | null>(null);
  const reconnect = useRef<(() => void) | null>(null);
  const [connectionError, setConnectionError] = useState('');
  const [connecting, setConnecting] = useState(true);
  const [recorded, setRecorded] = useState(true);
  const [urls, setUrls] = useState<string[]>([]);
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);
  const fontOffset = useFontOffset();
  const [baseFontSize, setBaseFontSize] = useState(13);
  const [finding, setFinding] = useState(0);
  const findingRef = useRef(false); findingRef.current = finding > 0;
  const [link, setLink] = useState<{ url: string; text: string } | null>(null);
  // An opened address can still be copied while its notice shows.
  const [copyNotice, setCopyNotice] = useState<{ text: string; error?: boolean; url?: string } | null>(null);
  useEffect(() => {
    if (!copyNotice || copyNotice.error) return;
    const timer = setTimeout(() => setCopyNotice(null), copyNotice.url ? 8000 : 3000);
    return () => clearTimeout(timer);
  }, [copyNotice]);
  async function copy(url: string) {
    try { await window.relay.invoke({ type: 'clipboard.copy', text: url }); setNotice({ text: t("로그인 주소를 복사했습니다. 이 계정의 브라우저에 붙여넣으세요.") }); }
    catch { setNotice({ text: t("주소를 복사하지 못했습니다. 다시 시도해 주세요."), error: true }); }
  }
  async function copyOutput(text: string, copied: string, failed: string, url?: string) {
    try { await window.relay.invoke({ type: 'clipboard.copy', text }); setCopyNotice({ text: copied }); }
    catch { setCopyNotice({ text: failed, error: true, url }); }
  }
  const copyAddress = (url: string) => copyOutput(url, t("주소를 복사했습니다."), t("주소를 복사하지 못했습니다. 다시 시도해 주세요."), url);
  async function openAddress(url: string) {
    setLink(null);
    try { await window.relay.invoke({ type: 'link.open', url }); setCopyNotice({ text: t("브라우저에서 주소를 열었습니다."), url }); }
    catch { setCopyNotice({ text: t("브라우저를 열지 못했습니다."), error: true, url }); }
  }
  async function copyVisibleBuffer() {
    const terminal = opened.current;
    if (!terminal) return;
    const buffer = terminal.buffer.active;
    const start = buffer.viewportY;
    const end = Math.min(buffer.length, start + terminal.rows);
    const chunks: string[] = [];
    for (let row = start; row < end; row++) {
      const line = buffer.getLine(row);
      if (!line) continue;
      const content = line.translateToString(true);
      if (line.isWrapped && chunks.length) chunks[chunks.length - 1] += content;
      else chunks.push(content);
    }
    while (chunks.length && !chunks[chunks.length - 1].trim()) chunks.pop();
    const text = chunks.join('\n');
    if (!text.trim()) {
      setCopyNotice({ text: t("복사할 터미널 출력이 없습니다."), error: true });
      return;
    }
    await copyOutput(text, t("터미널 출력을 복사했습니다."), t("터미널 출력을 복사하지 못했습니다. 다시 시도하거나 창을 줄인 뒤 복사하세요."));
  }
  useEffect(() => {
    if (!ref.current) return;
    let disposed = false;
    setUrls([]); setNotice(null); setCopyNotice(null); setLink(null); setConnectionError(''); setInputError(''); setConnecting(true);
    const contrastMedia = matchMedia('(prefers-contrast: more)');
    const minimumContrastRatio = () => (contrastMedia.matches ? 7 : 4.5);
    const initialAppearance = appearance(themeKeyRef.current);
    setBaseFontSize(initialAppearance.fontSize);
    const terminal = new XTerm({
      disableStdin: true, minimumContrastRatio: minimumContrastRatio(), cursorBlink: false, convertEol: true, lineHeight: 1.25,
      ...initialAppearance,
      fontSize: terminalFontSize(initialAppearance.fontSize),
      scrollback: 3000, screenReaderMode,
    });
    opened.current = terminal;
    const fit = new FitAddon(); terminal.loadAddon(fit); terminal.open(ref.current);
    const core = (terminal as unknown as { _core?: {
      viewport?: { syncScrollArea?: (immediate?: boolean) => void; _innerRefresh?: () => void; _currentRowHeight?: number; getLinesScrolled?: (event: WheelEvent) => number };
      coreService?: { onUserInput?: (listener: () => void) => { dispose(): void }; triggerDataEvent?(data: string, user: boolean): void };
      _keyDownSeen?: boolean; _keyPressHandled?: boolean;
      _compositionHelper?: { isComposing: boolean; _isSendingComposition: boolean; _compositionPosition: { end: number }; _finalizeComposition(wait: boolean): void };
      _coreBrowserService?: { _screenDprMonitor?: { dispose?(): void } };
      _renderService?: { dimensions: { css: { cell: { width: number; height: number } } } };
    } })._core;
    // xterm 5.5 does not cancel the viewport constructor timer or reset animation frame on dispose.
    const viewport = core?.viewport;
    if (typeof viewport?.syncScrollArea === 'function') {
      const syncScrollArea = viewport.syncScrollArea;
      viewport.syncScrollArea = function (immediate) { if (!disposed) return syncScrollArea.call(this, immediate); };
    }
    const scrollArea = terminal.element?.querySelector<HTMLElement>('.xterm-viewport');
    let lastScrollTop = 0;
    function syncClampedTail(event: Event) {
      // A shorter replay can clamp scrollTop without xterm setting it. If
      // another line arrived, sync before xterm treats that delayed scroll
      // as a request to read older output. Leave an actual scroll up alone.
      if (!scrollArea) return;
      const top = scrollArea.scrollTop, previous = lastScrollTop;
      lastScrollTop = top;
      if (top >= previous) return;
      const buffer = terminal.buffer.active;
      if (buffer.type !== 'normal' || buffer.viewportY !== buffer.baseY || !scrollArea.clientHeight ||
          top + scrollArea.clientHeight < scrollArea.scrollHeight - 1) return;
      viewport?.syncScrollArea?.(true);
      // Nobody scrolled. Passed on, this event makes xterm stop following the output: it either
      // reads the clamped position, or uses up its mark to ignore the event of the sync above.
      event.stopImmediatePropagation();
    }
    scrollArea?.addEventListener('scroll', syncClampedTail, true);
    // xterm 5.5 puts the thumb back on its own row at each refresh and ignores the next
    // scroll event. A user's scroll that Chromium has yet to report, or merges into that
    // event, would be lost. Follow every position that xterm did not set. A shorter
    // scroll area moves the thumb to its end without the user, and hiding the terminal
    // drops the position until xterm redraws.
    let thumb = 0, userScrolls = 0, background = !ref.current.clientWidth || !ref.current.clientHeight;
    function followThumb() {
      if (!scrollArea?.clientHeight) return;
      const range = scrollArea.scrollHeight - scrollArea.clientHeight, moved = !background && Math.abs(scrollArea.scrollTop - Math.min(thumb, range)) > 1;
      thumb = scrollArea.scrollTop;
      const buffer = terminal.buffer.active;
      if (!moved || range <= 0 || buffer.type !== 'normal') return;
      userScrolls++;
      const row = Math.round(thumb * buffer.baseY / range);
      if (row !== buffer.viewportY) terminal.scrollToLine(row);
    }
    if (typeof viewport?._innerRefresh === 'function') {
      const refresh = viewport._innerRefresh;
      viewport._innerRefresh = function () {
        if (disposed) return;
        followThumb();
        refresh.call(this);
        if (scrollArea?.clientHeight) thumb = scrollArea.scrollTop;
      };
    }
    scrollArea?.addEventListener('scroll', followThumb);
    // xterm 5.5 reads each wheel step from the thumb. A full scrollback drops its oldest
    // lines before the thumb follows, so the text would move by the lines that arrived.
    terminal.attachCustomWheelEventHandler(event => {
      const buffer = terminal.buffer.active;
      if (!viewport?.getLinesScrolled || buffer.type !== 'normal' || terminal.modes.mouseTrackingMode !== 'none' || !event.deltaY || event.shiftKey) return true;
      if (event.deltaY < 0 ? buffer.viewportY > 0 : buffer.viewportY < buffer.baseY) event.preventDefault();
      // From a reset to its next frame xterm divides by a row height of 0, then keeps NaN for every later step.
      if (viewport._currentRowHeight === 0) return false;
      userScrolls++;
      terminal.scrollLines(viewport.getLinesScrolled(event));
      return false;
    });
    const update = () => { if (disposed) return; const next = appearance(themeKeyRef.current); setBaseFontSize(next.fontSize); terminal.options.theme = findingRef.current ? foundTheme(next.theme) : next.theme; terminal.options.fontFamily = next.fontFamily; terminal.options.fontSize = terminalFontSize(next.fontSize); terminal.options.minimumContrastRatio = minimumContrastRatio(); resize(); };
    const updateContrast = () => { if (disposed) return; terminal.options.minimumContrastRatio = minimumContrastRatio(); };
    updateAppearance.current = update;
    const media = matchMedia('(prefers-color-scheme: dark)'); media.addEventListener('change', update);
    contrastMedia.addEventListener('change', updateContrast);
    // A find result can stay selected while a CLI that reads the mouse gets the click.
    let selected: string | undefined;
    const selection = () => JSON.stringify(terminal.getSelectionPosition());
    const pressing = () => { selected = selection(); };
    const activateLink = (event: MouseEvent, address: string, text: string) => {
      const target = terminalLink(address, text);
      // Releasing the mouse after selecting a part of the address is no click on it.
      if (!target || !event.isTrusted || event.button || terminal.hasSelection() && selection() !== selected) return;
      setFinding(0);
      if (login) void copy(address);
      // The browser may be signed in to another account. The person picks the web window of this one.
      else if (target.signIn) void copyOutput(address, t("로그인 주소를 복사했습니다. 이 계정의 브라우저에 붙여넣으세요."), t("주소를 복사하지 못했습니다. 다시 시도해 주세요."));
      else if (target.shown) void openAddress(target.url);
      else setLink({ url: target.url, text: text.trim() });
    };
    // A program can put any address behind the text it shows.
    terminal.options.linkHandler = { allowNonHttpProtocols: false, activate: (event, address, { start, end }) => {
      const { text, positions } = lineCells(terminal.buffer.active, start.y - 1, end.y - 1);
      activateLink(event, address, text.split('').filter((_, index) => {
        const { x, y } = positions[index];
        return (y > start.y || x >= start.x) && (y < end.y || x <= end.x);
      }).join(''));
    } };
    terminal.registerLinkProvider({ provideLinks: (row, callback) => callback(loginLinks(terminal.buffer.active, row, login ? undefined : addressInText)
      .map(({ text, range }) => ({ text, range, activate: event => activateLink(event, text, text) }))) });
    if (login) {
      let parsedLines = new Map<string, string[]>();
      terminal.onWriteParsed(() => {
        if (disposed) return;
        const next = recentLoginUrls(terminal.buffer.active, parsedLines);
        parsedLines = next.lines;
        setUrls(previous => previous.length === next.urls.length && previous.every((url, index) => url === next.urls[index]) ? previous : next.urls);
      });
    }
    let hydrated = false, fetching = false, overflow = false;
    // xterm 5.5 signals a real key or IME commit synchronously before onData.
    // Device replies produced by parsing the scrollback do not have this signal.
    let userInput = false, inputVersion = 0;
    const user = core?.coreService?.onUserInput?.(() => { userInput = true; inputVersion++; });
    // A composition can span a PTY replacement. xterm commits it on the timer
    // after compositionend, sometimes after the next syllable has started.
    const textarea = terminal.textarea;
    let composing: typeof inputState.current | undefined, committing: typeof inputState.current | undefined;
    let compositionTimer: ReturnType<typeof setTimeout> | undefined;
    const startComposition = () => { composing = inputState.current; };
    const finishComposition = () => {
      committing = composing; composing = undefined;
      clearTimeout(compositionTimer);
      compositionTimer = setTimeout(() => { committing = undefined; }, 0);
    };
    textarea?.addEventListener('compositionstart', startComposition);
    textarea?.addEventListener('compositionend', finishComposition);
    // xterm 5.5 empties its input on blur, before that timer reads the text. A hidden terminal or
    // window even blurs without compositionend. Send the text first, unless a key such as the ⌘
    // of a shortcut made xterm send it while the browser was still composing.
    const helper = core?._compositionHelper;
    let unsent = false;
    const endComposition = () => { unsent = !!helper?.isComposing; };
    const leaveComposition = () => {
      if (textarea && helper && (helper.isComposing || (unsent && helper._isSendingComposition))) {
        helper._compositionPosition.end = textarea.value.length;
        helper._finalizeComposition(false);
      }
      composing = undefined;
    };
    textarea?.addEventListener('compositionend', endComposition, true);
    textarea?.addEventListener('blur', leaveComposition, true);
    // xterm 5.5 drops text that comes without a key, such as an emoji or dictation, while it waits for
    // the release of a key. A shortcut that leaves the terminal releases its keys somewhere else.
    const forgetKeys = () => { if (core) core._keyDownSeen = core._keyPressHandled = false; };
    textarea?.addEventListener('blur', forgetKeys);
    // For a screen reader xterm leaves typed text in its input to be read out, and drops all of this text.
    const insertText = (event: Event) => {
      const { data, inputType, isComposing } = event as InputEvent;
      if (terminal.options.screenReaderMode && data && inputType === 'insertText' && !isComposing && core && !core._keyDownSeen && !helper?._isSendingComposition)
        core.coreService?.triggerDataEvent?.(data, true);
    };
    textarea?.addEventListener('input', insertText);
    // A key held since before the terminal took focus must not reach the prompt.
    let carried = false;
    terminal.attachCustomKeyEventHandler(event => {
      if (carried && event.repeat) { event.preventDefault(); return false; }
      if (event.type !== 'keypress') carried = false;
      const pressed = (letter: string) => event.code === `Key${letter}` || event.key.toUpperCase() === letter;
      const find = !event.shiftKey && pressed('F');
      if (event.type !== 'keydown' || !event.metaKey || event.ctrlKey || event.altKey || !find && !(event.shiftKey && pressed('K'))) return true;
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || composing || committing ||
          textarea !== document.activeElement || document.hidden || !document.hasFocus() ||
          keyboardTaken()) return true;
      event.preventDefault();
      if (!event.repeat) { if (find) setFinding(asked => asked + 1); else focusPageHeading(); }
      return false;
    });
    let replying: typeof inputState.current | undefined, reflowing: typeof inputState.current | undefined;
    let streamGeneration = inputState.current.generation;
    const accepting = () => inputState.current.writable && !!streamGeneration && streamGeneration === inputState.current.generation;
    const syncInput = () => { terminal.options.disableStdin = (!hydrated && replying !== inputState.current && reflowing !== inputState.current) || !accepting(); };
    updateStdin.current = syncInput;
    if (takeInput) takeInput.current = () => {
      if (!hydrated || !accepting()) return false;
      carried = true; terminal.focus();
      return true;
    };
    let sequence = 0, bufferedSize = 0, frame = 0;
    let buffered: { data: string; sequence: number; generation?: number }[] = [];
    let droppedThrough = 0;
    const follow = (generation?: number) => {
      if (generation && generation !== streamGeneration) { streamGeneration = generation; syncInput(); }
    };
    let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
    // Give xterm one live packet at a time. It keeps parsing queued writes
    // after disposal, and throws if its own queue grows past 50M code units.
    const waiting = new Map<number, string>();
    let nextPacket = 0, queuedSize = 0, writing = false, paused = false;
    let drained: (() => void) | undefined;
    const writeNext = () => {
      if (disposed) return;
      const data = paused ? undefined : waiting.get(nextPacket);
      if (data === undefined) {
        writing = false; drained?.(); drained = undefined;
        return;
      }
      waiting.delete(nextPacket++); queuedSize -= data.length;
      writing = true;
      terminal.write(data, writeNext);
    };
    const drainWrites = () => new Promise<void>(resolve => {
      if (writing) drained = resolve;
      else terminal.write('', resolve);
    });
    const parse = (data: string) => new Promise<void>(resolve => terminal.write(data, resolve));
    const hydrate = async (reflow = false, position?: ReadingPosition) => {
      if (disposed) return;
      if (fetching) { overflow = true; return; }
      clearTimeout(recoveryTimer);
      const target = inputState.current;
      const buffer = terminal.buffer.active;
      const initialTop = buffer.viewportY, initialRow = buffer.baseY + buffer.cursorY, inputAtStart = inputVersion;
      const drain = hydrated;
      reflowing = reflow && user && hydrated && accepting() ? target : undefined;
      fetching = true; hydrated = false; overflow = false;
      syncInput();
      if (!reflowing) setConnecting(true);
      setConnectionError('');
      try {
        // Reflow needs the original reading position. On reconnect, keep
        // queued output for a failed read without parsing it twice on success.
        if (drain) {
          paused = !reflow;
          await drainWrites();
          paused = false;
        }
        await pendingTerminalInput(id)?.catch(() => {});
        if (disposed) return;
        const snapshot = await window.relay.invoke({ type: 'session.buffer', id });
        if (disposed) return;
        if (snapshot.sequence < sequence || (snapshot.generation && target.generation && snapshot.generation < target.generation))
          throw new Error('앱 응답 형식을 확인하지 못했습니다. 다시 조회하세요.');
        waiting.clear(); queuedSize = 0;
        followThumb();
        const current = terminal.buffer.active, scrollsAtStart = userScrolls;
        if (reflow && (current.viewportY !== initialTop || current.baseY + current.cursorY !== initialRow)) position = readingPosition(terminal);
        const reading = snapshot.generation === streamGeneration && snapshot.generation === target.generation ? position : undefined;
        let visibleEnd = snapshot.data.length;
        if (reading && snapshot.sequence > sequence) {
          // Output already included in this snapshot may have arrived while
          // the renderer was waiting. Restore before parsing that suffix.
          let previous = sequence;
          for (const event of buffered) {
            if (event.sequence !== previous + 1 || event.sequence > snapshot.sequence) break;
            visibleEnd -= event.data.length; previous++;
          }
          if (previous !== snapshot.sequence) visibleEnd = snapshot.data.length;
        }
        const restore = () => {
          if (disposed || !reading || target !== inputState.current || inputVersion !== inputAtStart || userScrolls !== scrollsAtStart) return;
          if (visibleEnd <= 0) terminal.scrollToTop();
          else restoreReading(terminal, reading);
        };
        terminal.reset(); sequence = snapshot.sequence; streamGeneration = snapshot.generation;
        const allowReplies = () => {
          if (disposed || !target.generation || snapshot.generation !== target.generation || target !== inputState.current) return;
          // A replacement PTY may be announced while xterm still has queued writes.
          replying = target;
          if (terminal.options.disableStdin) syncInput();
        };
        const silence = () => { replying = undefined; };
        let cursor = snapshot.data.length === terminalBufferLimit && /^[\uDC00-\uDFFF]/.test(snapshot.data) ? 1 : 0;
        // A pending device query can cross the old end of the output.
        // Keep the same reply permissions across both parts of the query.
        const split = reading && visibleEnd > cursor && visibleEnd < snapshot.data.length;
        const writeThrough = (end: number, done: () => void) => {
          if (split && cursor < visibleEnd && visibleEnd <= end) {
            terminal.write(snapshot.data.slice(cursor, visibleEnd), restore);
            cursor = visibleEnd;
          }
          terminal.write(snapshot.data.slice(cursor, end), done);
          cursor = end;
        };
        if (snapshot.modes) terminal.write(snapshot.modes);
        // xterm runs each write callback before parsing the next queued chunk.
        // Allow replies only inside unanswered queries, even when a later
        // query has already been answered. Drain the last write before live I/O.
        for (const [start, end] of snapshot.replyRanges ?? []) {
          writeThrough(start, allowReplies);
          writeThrough(end, silence);
        }
        await new Promise<void>(resolve => writeThrough(snapshot.data.length, resolve));
        if (disposed) return;
        if (!split) restore();
        allowReplies();
        while (!disposed && !overflow && (buffered.length || droppedThrough > sequence)) {
          if (droppedThrough > sequence) { overflow = true; break; }
          const received = buffered; buffered = []; bufferedSize = 0;
          const fresh: string[] = [];
          for (const event of received) if (event.sequence > sequence) {
            if (event.sequence !== sequence + 1) { overflow = true; break; }
            follow(event.generation); fresh.push(event.data); sequence = event.sequence;
          }
          if (!overflow) await parse(fresh.join(''));
        }
        if (!disposed && !overflow) { hydrated = true; setRecorded(!!snapshot.data || !!snapshot.generation || sequence > snapshot.sequence); }
      } catch (error) {
        if (!disposed && waiting.size) { writeNext(); await drainWrites(); }
        buffered = []; bufferedSize = 0;
        if (!disposed) setConnectionError((error as Error).message);
      } finally {
        fetching = false; replying = undefined; reflowing = undefined;
        if (!disposed) {
          syncInput();
          if (overflow) recoveryTimer = setTimeout(() => { void hydrate(); }, target === inputState.current ? 250 : 0);
          else {
            setConnecting(false);
            if (resumeFocus?.() && hydrated && accepting()) terminal.focus();
          }
        }
      }
    };
    reconnect.current = () => { void hydrate(); };
    const receive = (event: AppEvent) => {
      if (event.type !== 'terminal' || event.id !== id || disposed) return;
      if (event.sequence <= sequence || (!hydrated && !fetching)) return;
      if (hydrated && event.sequence === sequence + 1 && queuedSize + event.data.length <= 50_000_000) {
        follow(event.generation);
        sequence = event.sequence;
        waiting.set(sequence, event.data); queuedSize += event.data.length;
        if (!writing) { nextPacket = sequence; writeNext(); }
        return;
      }
      if (hydrated) void hydrate();
      buffered.push(event); bufferedSize += event.data.length;
      if (bufferedSize > terminalBufferLimit || buffered.length > 1000) {
        // If the snapshot already covers this burst there is no gap to repair.
        droppedThrough = event.sequence; buffered = []; bufferedSize = 0;
      }
    };
    const subscribe = () => window.relay.subscribe(receive, { type: 'terminal', id, background });
    let unsubscribe = subscribe();
    let settle: ReturnType<typeof setTimeout> | undefined;
    let reported = false;
    const report = (size: { cols: number; rows: number }) => {
      reported = true;
      void window.relay.invoke({ type: 'session.resize', id, ...size })
        .catch(() => { /* Only a removed session or a closing app rejects a size. */ });
    };
    // xterm 5.5 moves its input only when the cursor moves in sight. Left below a terminal that got
    // smaller, the input scrolls the output out of the frame as soon as the Tab key reaches it.
    const placeInput = () => {
      const cell = core?._renderService?.dimensions.css.cell, { cursorX, cursorY } = terminal.buffer.active;
      if (!textarea || !cell) return;
      textarea.style.top = `${cursorY * cell.height}px`;
      textarea.style.left = `${Math.min(cursorX, terminal.cols - 1) * cell.width}px`;
    };
    const fitVisible = (settled = false) => {
      if (disposed || !ref.current?.clientWidth || !ref.current.clientHeight) return;
      const fitted = fit.proposeDimensions(); if (!fitted) return;
      const size = boundedTerminalSize(fitted.cols, fitted.rows);
      if (terminal.cols === size.cols && terminal.rows === size.rows) {
        // The CLI started with an estimate, which can differ even when xterm's own default fits.
        if (!reported) report(size);
        return;
      }
      // xterm 5.5 skips the cursor's logical line on reflow. Only a narrowing
      // that could truncate it needs a replay, once the window drag settles.
      const buffer = terminal.buffer.active, row = buffer.baseY + buffer.cursorY;
      const replay = size.cols < terminal.cols && buffer.type === 'normal'
        && (buffer.cursorX >= size.cols || buffer.getLine(row)?.isWrapped || buffer.getLine(row + 1)?.isWrapped
          || !!buffer.getLine(row)?.translateToString(true, size.cols));
      if (replay && !settled) { settle = setTimeout(() => fitVisible(true), 100); return; }
      const position = size.cols === terminal.cols ? undefined : readingPosition(terminal);
      terminal.resize(size.cols, size.rows);
      placeInput();
      // During a replay xterm has temporarily clipped the prompt's rows.
      // Its own cell offset is only meaningful once the text is parsed.
      if (position && (!replay || position.lines > 0)) {
        restoreReading(terminal, position);
        // A shorter scroll area can queue a browser scroll to the new bottom
        // before xterm's next frame. Sync it to the restored row now.
        viewport?.syncScrollArea?.(true);
      }
      report(size);
      if (replay) void hydrate(true, position);
    };
    const resize = () => { clearTimeout(settle); cancelAnimationFrame(frame); frame = requestAnimationFrame(() => fitVisible()); };
    const observer = new ResizeObserver(([entry]) => {
      if (disposed) return;
      const hidden = !entry.contentRect.width || !entry.contentRect.height;
      if (hidden !== background) {
        if (!hidden) viewport?._innerRefresh?.();
        // Retain a continuous stream while changing delivery priority.
        background = hidden;
        const previous = unsubscribe;
        unsubscribe = subscribe();
        previous();
      }
      if (hidden) { clearTimeout(settle); cancelAnimationFrame(frame); return; }
      resize();
    });
    observer.observe(ref.current);
    fitVisible();
    void hydrate();
    let pasting = false;
    const input = terminal.onData(data => {
      const target = inputState.current;
      const typed = userInput; userInput = false;
      if (disposed || !accepting() || !target.generation) return;
      const composition = committing ?? composing;
      if (typed && composition && composition !== target) {
        setInputError(t("작업 상태가 변경되어 입력을 모두 전달하지 못했습니다. 터미널 기록을 확인하세요."));
        return;
      }
      if (!hydrated && !(typed ? reflowing === target : replying === target && terminalReply(data))) return;
      const paste = pasting;
      pasting = false;
      const deviceReply = !!user && !typed && !!terminalReply(data);
      void writeTerminalInput(id, target.generation, data, deviceReply).then(() => {
        if (!disposed && target === inputState.current) {
          if (!deviceReply) setInputError('');
          if (paste) setNotice({ text: t("터미널에 붙여넣었습니다. 필요한 경우 Enter로 제출하세요.") });
        }
      }, error => {
        if (disposed) reportInputError?.(error.message);
        else { setInputError(error.message); setNotice(null); }
      });
    });
    const pasted = (event: ClipboardEvent) => {
      if (!hydrated || !accepting()) {
        event.preventDefault(); event.stopPropagation();
        if (inputState.current.writable) setInputError(t("터미널 연결이 끝난 뒤 다시 붙여넣어 주세요."));
        return;
      }
      if (!login) return;
      if (!event.clipboardData?.getData('text/plain')) { setNotice({ text: t("클립보드가 비어 있습니다."), error: true }); return; }
      setNotice(null); pasting = true;
      setTimeout(() => { pasting = false; }, 0);
    };
    const element = ref.current; element.addEventListener('paste', pasted, true); element.addEventListener('mousedown', pressing, true);
    return () => { disposed = true; clearTimeout(recoveryTimer); cancelAnimationFrame(frame); reconnect.current = null; updateStdin.current = null; buffered = []; opened.current = null; updateAppearance.current = null; media.removeEventListener('change', update); contrastMedia.removeEventListener('change', updateContrast); element.removeEventListener('paste', pasted, true); element.removeEventListener('mousedown', pressing, true); observer.disconnect(); input.dispose(); unsubscribe(); terminal.options.disableStdin = true;
      waiting.clear(); drained?.();
      scrollArea?.removeEventListener('scroll', followThumb);
      scrollArea?.removeEventListener('scroll', syncClampedTail, true);
      clearTimeout(settle); clearTimeout(compositionTimer); user?.dispose();
      textarea?.removeEventListener('compositionstart', startComposition);
      textarea?.removeEventListener('compositionend', finishComposition);
      textarea?.removeEventListener('compositionend', endComposition, true);
      textarea?.removeEventListener('blur', leaveComposition, true);
      textarea?.removeEventListener('blur', forgetKeys);
      textarea?.removeEventListener('input', insertText);
      // xterm 5.5 omits its pixel ratio monitor from CoreBrowserService disposal.
      core?._coreBrowserService?._screenDprMonitor?.dispose?.();
      terminal.dispose();
    };
  }, [id, login]);
  useEffect(() => { updateAppearance.current?.(); }, [themeKey, fontOffset, finding > 0]);
  useEffect(() => { if (opened.current) opened.current.options.screenReaderMode = screenReaderMode; }, [screenReaderMode]);
  const inputLabel = t("터미널 입력"), outputNotice = t("출력이 많아 모두 읽지 않습니다. 줄 단위로 이동해 읽으세요.");
  useEffect(() => {
    XTerm.strings.tooMuchOutput = outputNotice;
    opened.current?.textarea?.setAttribute('aria-label', inputLabel);
  }, [id, login, inputLabel, outputNotice]);
  const activeFontSize = terminalFontSize(baseFontSize);
  const replaced = !recorded && !writable && blank;
  return <>{inputError && <p className="inline-error terminal-error" role="alert">{displayMessage(inputError)}</p>}{(connecting || connectionError) && <div className="terminal-error" role={connectionError ? 'alert' : 'status'}><p>{connectionError ? displayMessage(connectionError) : t("터미널을 다시 연결하고 있습니다.")}</p>{connectionError && <button type="button" className="button small" disabled={connecting} onClick={() => reconnect.current?.()}>{t("다시 연결")}</button>}</div>}{login && urls.length > 0 && <div className="login-links"><p>{t("브라우저가 열리지 않거나 다른 브라우저로 로그인하려면 주소를 복사해 이 계정의 브라우저에 붙여넣으세요.")}</p>{urls.map(url => <button key={url} className="login-url" aria-label={t("로그인 주소 복사")} title={t("로그인 주소 복사")} onClick={() => void copy(url)}><Icon name="copy"/><span>{url}</span><small>{t("복사")}</small></button>)}</div>}{login && notice && <ResultNote error={notice.error}>{displayMessage(notice.text)}</ResultNote>}{beforeOutput}{replaced && <div className="quiet-empty">{blank}</div>}<div ref={ref} hidden={!!replaced} className="terminal-canvas" role="region" aria-label={t("CLI 터미널")} aria-description={[!writable && t("읽기 전용 터미널 기록"), t("터미널에서 ⇧⌘K를 누르면 작업 세션 제목으로 돌아갑니다.")].filter(Boolean).join(" ")}/>{!replaced && <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', flexWrap: 'wrap', gap: 'var(--dos-space-2)', padding: 'var(--dos-space-2) var(--dos-space-5)', borderTop: '1px solid var(--dos-border-hairline)', fontSize: 'var(--dos-text-xs)', color: 'var(--dos-text-secondary)' }}>
    {finding > 0 ? <TerminalFind asked={finding} terminal={() => opened.current} close={() => { setFinding(0); opened.current?.focus(); }}/> : <>
    {copyNotice && <span className="terminal-notice">
      <span className={copyNotice.error ? 'inline-error' : undefined} role={copyNotice.error ? 'alert' : 'status'}>{displayMessage(copyNotice.text)}</span>
      {copyNotice.url && <button type="button" className="text-button" onClick={() => void copyAddress(copyNotice.url!)}><Icon name="copy"/>{t("주소 복사")}</button>}
    </span>}
    <button type="button" className="text-button" aria-label={t("글자 작게")} title={t("글자 작게")} disabled={activeFontSize <= minFontSize} onClick={() => setFontOffset(activeFontSize - 1 - baseFontSize)}>A-</button>
    <button type="button" className="text-button" aria-label={t("글자 크기 초기화")} title={t("글자 크기 초기화")} disabled={fontOffset === 0} onClick={() => setFontOffset(0)}>{activeFontSize}px</button>
    <button type="button" className="text-button" aria-label={t("글자 크게")} title={t("글자 크게")} disabled={activeFontSize >= maxFontSize} onClick={() => setFontOffset(activeFontSize + 1 - baseFontSize)}>A+</button>
    <button type="button" className="text-button" aria-label={t("화면 출력 복사")} title={t("화면 출력 복사")} onClick={() => void copyVisibleBuffer()}><Icon name="copy"/>{t("화면 출력 복사")}</button>
    <button type="button" className="text-button" aria-label={t("터미널 출력에서 찾기")} title={`${t("터미널 출력에서 찾기")} (⌘F)`} aria-keyshortcuts="Meta+F" onClick={() => setFinding(asked => asked + 1)}><Icon name="search"/>{t("찾기")}</button>
    </>}
  </div>}
  {link && <Modal title={t("링크 열기")} description={t("화면에 보이는 글자와 실제로 여는 주소가 다를 수 있습니다. 사이트를 확인하세요.")} close={() => setLink(null)}>
    <dl className="terminal-link"><dt>{t("보이는 글자")}</dt><dd>{link.text}</dd><dt>{t("사이트")}</dt><dd><strong>{new URL(link.url).host}</strong></dd><dt>{t("실제 주소")}</dt><dd><code>{link.url}</code></dd></dl>
    <div className="modal-actions">
      <Button type="button" data-initial-focus onClick={() => setLink(null)}>{t("취소")}</Button>
      <Button type="button" icon="copy" onClick={() => { setLink(null); void copyAddress(link.url); }}>{t("주소 복사")}</Button>
      <Button type="button" primary icon="external" onClick={() => void openAddress(link.url)}>{t("브라우저에서 열기")}</Button>
    </div>
  </Modal>}</>;
}
