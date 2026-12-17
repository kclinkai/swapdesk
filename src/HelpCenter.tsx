import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button } from './Button';
import { Modal } from './Modal';
import { Icon } from './icons';
import { t, useLocale } from './i18n';
import { helpEntries, helpTopics, type HelpPage } from './help-content';
import { searchHelp, type HelpScope } from './help-search';

function splitSentences(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '。') {
      const next = text[i + 1];
      const end = next === '”' || next === '」' || next === ')' ? i + 2 : i + 1;
      const chunk = text.slice(start, end).trim();
      if (chunk) parts.push(chunk);
      start = end;
      i = end - 1;
    } else if (ch === '.' || ch === '!' || ch === '?') {
      let end = i + 1;
      while (end < text.length && (text[end] === '”' || text[end] === '’' || text[end] === '"' || text[end] === ')')) end++;
      if (end === text.length || /\s/.test(text[end])) {
        const chunk = text.slice(start, end).trim();
        if (chunk) parts.push(chunk);
        start = end;
        i = end - 1;
      }
    }
  }
  const rest = text.slice(start).trim();
  if (rest) parts.push(rest);
  return parts;
}

function HelpSectionBody({ text, ordered = false }: { text: string; ordered?: boolean }) {
  const sentences = useMemo(() => splitSentences(text), [text]);
  if (sentences.length <= 1) return <p>{text}</p>;
  const List = ordered ? 'ol' : 'ul';
  return <List className="help-list">{sentences.map((sentence, index) => <li key={index}>{sentence}</li>)}</List>;
}

export function HelpCenter({ page, close, navigate }: { page: HelpPage; close: () => void; navigate: (page: HelpPage) => void }) {
  const language = useLocale(), searchId = useId();
  const input = useRef<HTMLInputElement>(null), list = useRef<HTMLUListElement>(null);
  const [query, setQuery] = useState(''), [scope, setScope] = useState<HelpScope>('page'), [selectedId, setSelectedId] = useState<string | null>(null);
  const results = useMemo(() => searchHelp(helpEntries, query, scope, page), [query, scope, page]);
  const selected = selectedId === null ? results[0] : results.find(entry => entry.id === selectedId) ?? results[0];
  function search(value: string, nextScope: HelpScope) {
    if (value === query && nextScope === scope) return;
    setQuery(value);
    setScope(nextScope);
    setSelectedId(null);
  }
  useLayoutEffect(() => { if (list.current) list.current.scrollTop = 0; }, [query, scope]);
  const related = selected ? helpTopics.find(topic => topic.page === selected.page)! : null;
  const scopes: Array<[HelpScope, string]> = [['page', t('이 페이지')], ['all', t('전체')], ['topics', t('도움말')], ['terms', t('용어')]];
  function onSearchKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || !results.length) return;
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const currentIndex = selected ? results.findIndex(entry => entry.id === selected.id) : -1;
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    const nextIndex = currentIndex < 0 ? 0 : Math.max(0, Math.min(results.length - 1, currentIndex + delta));
    setSelectedId(results[nextIndex].id);
    list.current?.querySelectorAll<HTMLButtonElement>('button')[nextIndex]?.scrollIntoView({ block: 'nearest' });
  }
  return <Modal wide className="help-dialog" title={t('도움말')} description={t('페이지 안내와 용어를 검색하세요.')} ariaLabel={t('도움말과 용어')} close={close}>
      <div className="help-search">
        <div className="field">
          <label htmlFor={searchId}>{t('전체 도움말·용어 검색')}</label>
          <div className="search-input">
            <Icon name="search"/>
            <input id={searchId} ref={input} data-initial-focus type="search" value={query}
              aria-label={t('전체 도움말·용어 검색')} placeholder={t('기능, 용어 또는 궁금한 내용을 검색하세요.')}
              onKeyDown={onSearchKeyDown}
              onChange={event => search(event.target.value, scope === 'page' && event.target.value.trim() ? 'all' : scope)}/>
          </div>
        </div>
        <div className="segmented" role="group" aria-label={t('검색 범위')}>{scopes.map(([value, label]) => <button type="button" key={value} aria-pressed={scope === value} onClick={() => search(value === 'page' ? '' : query, value)}>{label}</button>)}</div>
      </div>
      <p className="form-help" role="status">{t('검색 결과 {0}개', [results.length])}</p>
      {results.length ? <div className="help-layout"><ul ref={list} className="help-results" aria-label={t('도움말 목록')}>{results.map(entry => <li key={entry.id}><button type="button" className={selected?.id === entry.id ? 'selected' : ''} aria-pressed={selected?.id === entry.id} onClick={() => setSelectedId(entry.id)}><small>{entry.type === 'topic' ? t('도움말') : t('용어')}</small><strong>{entry.title[language]}</strong><span>{entry.summary[language]}</span></button></li>)}</ul>
        {selected && <article key={selected.id} className="help-article" aria-label={selected.title[language]}><small>{selected.type === 'topic' ? t('이 페이지에서 할 수 있는 일') : t('용어 설명')}</small><h3>{selected.title[language]}</h3><p>{selected.summary[language]}</p>{selected.type === 'topic' && <><h4>{selected.orderedSteps ? t('사용 순서') : t('주요 기능')}</h4><HelpSectionBody ordered={!!selected.orderedSteps} text={selected.steps[language]}/><h4>{t('결과 확인')}</h4><HelpSectionBody text={selected.result[language]}/><h4>{t('문제 해결')}</h4><HelpSectionBody text={selected.troubleshooting[language]}/></>}<div className="help-related"><span>{t('관련 페이지')}: {related?.title[language]}</span>{selected.page !== page && <Button type="button" small icon="arrow-right" onClick={() => navigate(selected.page)}>{t('페이지 열기')}</Button>}</div></article>}
      </div> : <div className="quiet-empty"><Icon name="search"/><h3>{t('검색 결과가 없습니다.')}</h3><p>{t('다른 검색어를 입력하거나 전체 목록을 확인하세요.')}</p><Button type="button" onClick={() => { search('', 'all'); input.current?.focus(); }}>{t('전체 목록 보기')}</Button></div>}
  </Modal>;
}
