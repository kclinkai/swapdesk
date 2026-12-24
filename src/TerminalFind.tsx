import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { Terminal } from '@xterm/xterm';
import { t } from './i18n';
import { Icon } from './icons';
import { outputMatches } from './terminal-search';

/** Selects one match after another in the output, starting from the newest. The CLI receives nothing. */
export function TerminalFind({ terminal, asked, close }: {
  terminal: () => Terminal | null;
  /** Changes each time the user asks to find something. */
  asked: number;
  close: () => void;
}) {
  const [text, setText] = useState(''), [found, setFound] = useState<{ at: number; total: number }>();
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus(); input.current?.select(); }, [asked]);
  function find(query: string, direction: 'here' | 'older' | 'newer') {
    const view = terminal();
    if (!view) return;
    const matches = outputMatches(view.buffer.active, view.cols, query), selected = view.getSelectionPosition()?.start;
    if (!matches.length) { view.clearSelection(); setFound(query ? { at: 0, total: 0 } : undefined); return; }
    // Output moves up while it is read, so continue from the selection and not from a number.
    const from = selected && selected.y * view.cols + selected.x, position = (index: number) => matches[index].row * view.cols + matches[index].column;
    let at = matches.length - 1;
    if (from !== undefined) {
      if (direction === 'newer') { at = matches.findIndex((_, index) => position(index) > from); if (at < 0) at = 0; }
      else { while (at >= 0 && (direction === 'here' ? position(at) > from : position(at) >= from)) at--; if (at < 0) at = matches.length - 1; }
    }
    const { row, column, length } = matches[at], top = view.buffer.active.viewportY;
    view.select(column, row, length);
    if (row < top || row >= top + view.rows) view.scrollToLine(Math.max(0, row - Math.floor(view.rows / 2)));
    setFound({ at: at + 1, total: matches.length });
  }
  const keys = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') { event.preventDefault(); close(); }
    else if (event.key === 'Enter' && event.target === input.current) { event.preventDefault(); find(text, event.shiftKey ? 'newer' : 'older'); }
    else if (event.metaKey && event.code === 'KeyF') { event.preventDefault(); input.current?.select(); }
  };
  return <div className="terminal-find" role="search" onKeyDown={keys}>
    <label className="search-input"><Icon name="search"/>
      <input ref={input} type="search" aria-label={t("터미널 출력에서 찾기")} placeholder={t("출력에서 찾기")} value={text}
        onChange={event => { setText(event.target.value); find(event.target.value, 'here'); }}/></label>
    <span role="status">{found && (found.total ? t("{0} / {1}", [found.at, found.total]) : t("결과 없음"))}</span>
    <button type="button" className="text-button" disabled={!found?.total} aria-label={t("이전 결과")} title={`${t("이전 결과")} (Enter)`} onClick={() => find(text, 'older')}><Icon name="chevron"/></button>
    <button type="button" className="text-button" disabled={!found?.total} aria-label={t("다음 결과")} title={`${t("다음 결과")} (⇧Enter)`} onClick={() => find(text, 'newer')}><Icon name="chevron"/></button>
    <button type="button" className="text-button" aria-label={t("찾기 닫기")} title={`${t("찾기 닫기")} (Esc)`} onClick={close}><Icon name="close"/></button>
  </div>;
}
