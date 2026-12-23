import { Fragment, memo, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Snapshot } from '../shared/types';
import { accountLabels, accountSearchLabels } from '../shared/account-label';
import { displayEmail } from '../shared/email-display';
import { workStartReason } from '../shared/work-availability';
import { Button } from './Button';
import { dashboardAvailability } from './dashboard-model';
import { displayPath, projectChoices } from '../shared/display-path';
import { formatShortDateTime, t, useLocale } from './i18n';
import { Icon, ProviderMark, type IconName } from './icons';
import { useDialog } from './Modal';
import { navigation, navTitle, type Page } from './Navigation';
import { isWorkMarker, lastUsed, newestFirst, sessionDisplayName, sessionLabel, shownState, workIdMatcher } from './session-label';

export type SettingsSectionId = 'language' | 'appearance' | 'common' | 'cli-paths' | 'cli-display' | 'launch' | 'alerts' | 'data' | 'conversations' | 'devices' | 'updates';
export type QuickJumpTarget = { type: 'page'; id: Page } | { type: 'account' | 'work'; id: string }
  | { type: 'setting'; id: SettingsSectionId }
  | { type: 'launch'; id: string; cwd?: string; suggested?: boolean }
  | { type: 'add' | 'terminal' | 'terminal-selection' | 'separation' | 'help' | 'storage' | 'refresh-all' | 'native-cli' };
type Target = QuickJumpTarget;
type EntryGroup = 'running' | 'actions' | 'nav' | 'accounts' | 'sessions' | 'projects';
type Entry = { name: string; nameLength: number; note: string; icon: IconName; provider?: 'claude' | 'codex'; running?: boolean; shortcut?: string; group?: EntryGroup; target: Target; search: string;
  usedAt?: number; duplicate?: string; projectTitle?: string };
type WorkLabels = { names: ReadonlyMap<string, string>; searched: ReadonlyMap<string, string> };
type Selection = { row: Entry; automatic?: boolean };

const pageSize = 8;
const normalize = (value: string) => value.normalize('NFKC').trim().toLowerCase();
// Names and query tokens use one space between words. Leave ordinary single spaces untouched.
const normalizeName = (name: string) => normalize(name).replace(/\s{2,}|[^\S ]/g, ' ');
const key = ({ target }: Entry) => target.type + ('id' in target ? target.id : '') + (target.type === 'launch' ? target.cwd ?? '' : '');

function entry(name: string, note: string, icon: IconName, target: Target, path = '', shortcut?: string, group?: EntryGroup): Entry {
  const normalizedName = normalizeName(name);
  return { name, nameLength: normalizedName.length, note, icon, shortcut, group, target, search: normalizedName + ' ' + normalize(note + ' ' + path) };
}

function workEntries(sessions: Snapshot['sessions'], labels: WorkLabels, home: string, waiting?: readonly string[], archivedMarker?: string) {
  const work: Entry[] = [], statuses = new Map<string, string>();
  const archived = workIdMatcher(archivedMarker);
  const rows = sessions.filter(s => s.kind === 'work' && (archived ? s.archivedAt && archived(s.id) : !s.archivedAt)).reverse().sort(newestFirst);
  // Many jobs share an account and project. Keep only the last label per account for this pass.
  const contexts = new Map<string, { cwd: string; state: string; note: string; search: string }>();
  const first = new Map<string, number>(), groups = new Map<string, Set<number>>();
  for (const s of rows) {
    let context = contexts.get(s.accountId);
    const state = shownState(s, waiting);
    if (!context || context.cwd !== s.cwd || context.state !== state) {
      if (!statuses.has(state)) statuses.set(state, sessionLabel(s, waiting));
      const account = labels.names.get(s.accountId);
      const shownCwd = s.cwd ? displayPath(s.cwd, home) : '';
      const note = (archived ? t("보관함") + ' · ' : '') + statuses.get(state)! + (account ? ' · ' + account : '') + (shownCwd ? ' · ' + shownCwd : '');
      context = { cwd: s.cwd, state, note, search: normalize(note + ' ' + s.cwd + ' ' + (labels.searched.get(s.accountId) ?? '')) };
      contexts.set(s.accountId, context);
    }
    const shown = sessionDisplayName(s), name = normalizeName(shown), index = work.length, previous = first.get(name);
    const running = !archived && s.state !== 'stopped' && s.state !== 'error';
    work.push({ name: shown, nameLength: name.length, note: context.note, search: name + ' ' + context.search, icon: 'terminal', running, group: running ? 'running' : 'sessions', target: { type: 'work', id: s.id }, usedAt: lastUsed(s) });
    if (previous === undefined) { first.set(name, index); continue; }
    for (const i of [previous, index]) {
      const match = work[i].search, group = groups.get(match);
      if (group) group.add(i);
      else groups.set(match, new Set([i]));
    }
  }
  for (const group of groups.values()) {
    if (group.size < 2) continue;
    const short = new Set(Array.from(group, i => rows[i].id.slice(-8))).size === group.size;
    for (const index of group) {
      const { id } = rows[index], marker = '#' + (short ? id.slice(-8) : id);
      work[index].duplicate = marker;
      work[index].search += ' ' + marker.toLowerCase();
    }
  }
  return work;
}

function visibleEntries(matches: Entry[], offset: number, recentOnly: boolean, identified: number) {
  return matches.slice(offset, offset + pageSize).map((row, index) => {
    if (recentOnly && row.projectTitle) return { ...row, name: row.projectTitle };
    if (offset + index < identified && row.target.type === 'work')
      return { ...row, note: '#' + row.target.id + ' · ' + row.note };
    if (row.usedAt === undefined) return row;
    return { ...row, note: [formatShortDateTime(row.usedAt), row.duplicate, row.note].filter(Boolean).join(' · ') };
  });
}

function groupLabel(group: EntryGroup): string {
  switch (group) {
    case 'running': return t("작업 중");
    case 'actions': return t("주요 기능");
    case 'nav': return t("주 메뉴");
    case 'accounts': return t("계정");
    case 'sessions': return t("작업 세션");
    case 'projects': return t("최근 프로젝트");
  }
}

function actions(state: Snapshot) {
  const main = navigation.map((item, i) => entry(navTitle(item), t("주 메뉴"), item.icon, { type: 'page', id: item.id }, '', `⌘${i + 1}`, 'nav'));
  if (state.cliSeparation.status === 'connected' && state.accounts.length > 0 && !state.refreshProgress)
    main.push(entry(t("전체 새로고침"), t("계정"), 'refresh', { type: 'refresh-all' }, 'refresh reload', '⇧⌘R', 'actions'));
  if (state.cliSeparation.status === 'connected') main.push(entry(t("계정 추가"), t("계정"), 'plus', { type: 'add' }, '', undefined, 'actions'));
  main.push(entry(t("터미널 연동"), t("설정"), 'terminal', { type: 'terminal' }, '', undefined, 'actions'));
  if (state.cliSeparation.status === 'connected' && state.accounts.length > 0)
    main.push(entry(t("CLI 기본 계정 선택"), t("터미널 연동"), 'terminal', { type: 'terminal-selection' }, 'default account cli terminal', undefined, 'actions'));
  if (state.terminalIntegration.installed && state.terminalIntegration.routing !== 'native')
    main.push(entry(t("기본 CLI로 돌아가기"), t("터미널 연동"), 'terminal', { type: 'native-cli' }, 'native default cli', undefined, 'actions'));
  if (state.cliSeparation.status === 'connected')
    main.push(entry(t("Codex 대화 저장 공간"), t("자동 삭제 설정"), 'database', { type: 'storage' },
      [t("보존"), '오래된 코덱스 대화 삭제 디스크 용량 정리 저장공간',
        'disk space cleanup clean up delete old chats conversations', '磁盘空间 磁盘清理 清理磁盘 清理对话 删除对话 删除聊天'].join(' '), undefined, 'actions'));
  main.push(entry(t("완전 분리·삭제 준비"), t("터미널 연동"), 'terminal', { type: 'separation' },
    ['앱 삭제 제거 지우기 연결 해제', 'uninstall remove delete app disconnect separate', '卸载 删除应用 移除应用 断开 分离'].join(' '), undefined, 'actions'));
  main.push(entry(t("도움말"), t("전체 도움말·용어 검색"), 'help', { type: 'help' }, '', undefined, 'actions'));
  for (const a of state.accounts) {
    const shownDir = displayPath(a.directory, state.home);
    const note = [a.provider === 'claude' ? 'Claude Code' : 'Codex', displayEmail(a.email), shownDir].filter(Boolean).join(' · ');
    main.push({ ...entry(a.name, note, 'users', { type: 'account', id: a.id }, [a.directory, a.email].filter(Boolean).join(' '), undefined, 'accounts'), provider: a.provider });
  }
  const launches: Entry[] = [], shortcuts: Entry[] = [
    entry(t("앱 언어"), t("설정 바로가기"), 'globe', { type: 'setting', id: 'language' }, 'language locale', undefined, 'actions'),
    entry(t("화면"), t("설정 바로가기"), 'monitor', { type: 'setting', id: 'appearance' }, [t("테마"), t("화면 밀도"), t("움직임 줄이기")].join(' '), undefined, 'actions'),
    entry(t("CLI 연결"), t("설정 바로가기"), 'terminal', { type: 'setting', id: 'cli-paths' }, 'claude codex path', undefined, 'actions'),
    entry(t("CLI 표시와 스킬"), t("설정 바로가기"), 'sliders', { type: 'setting', id: 'cli-display' }, [t("공통 상태줄 사용"), t("기본 폴더의 스킬 공유")].join(' '), undefined, 'actions'),
    entry(t("실행과 연결"), t("설정 바로가기"), 'play', { type: 'setting', id: 'launch' }, [t("터미널 화면 읽기"), t("Mac 로그인 시 실행"), t("이메일 가리기")].join(' '), undefined, 'actions'),
    entry(t("알림"), t("설정 바로가기"), 'bell', { type: 'setting', id: 'alerts' }, [t("한도 알림"), t("작업 알림")].join(' '), undefined, 'actions'),
    entry(t("데이터 저장 위치"), t("설정 바로가기"), 'folder', { type: 'setting', id: 'data' }, state.dataDirectory, undefined, 'actions'),
    entry(t("앱 업데이트"), t("설정 바로가기"), 'download', { type: 'setting', id: 'updates' }, 'update version', undefined, 'actions'),
  ];
  if (state.cliSeparation.status === 'connected') {
    shortcuts.push(
      entry(t("공통 CLI 설정"), t("설정 바로가기"), 'sliders', { type: 'setting', id: 'common' }, t("공통 설정 서비스"), undefined, 'actions'),
      entry(t("Codex 대화 저장 공간"), t("설정 바로가기"), 'database', { type: 'setting', id: 'conversations' }, t("보존"), undefined, 'actions'),
      entry(t("기기 연결"), t("설정 바로가기"), 'link', { type: 'setting', id: 'devices' },
        [t("고급 설정 · 여러 기기 연결"), t("여러 기기 연결 사용")].join(' '), undefined, 'actions'),
    );
    const { first } = dashboardAvailability(state.accounts, state.cli, state.active);
    if (first) {
      launches.push(entry(t("새 작업"), t("작업 세션"), 'plus', { type: 'launch', id: first.id, suggested: true }, '', '⌘N', 'actions'));
      for (const { cwd, name, parent } of projectChoices(state.recentProjects ?? [], state.home)) {
        const folder = parent ? name + ' · ' + parent : name;
        const title = [folder, t("최근 프로젝트"), t("새 작업")].join(' · ');
        const shownCwd = cwd === state.home ? cwd : displayPath(cwd, state.home);
        launches.push({ ...entry(title, shownCwd, 'folder', { type: 'launch', id: first.id, cwd, suggested: true }, `${cwd} ${displayPath(cwd, state.home)}`, undefined, 'projects'),
          projectTitle: folder + ' · ' + t("새 작업") });
      }
    }
  }
  return { main, launches, shortcuts };
}

function matching(rows: Entry[], terms: string[]) {
  if (!terms[0]) return { exact: [], other: rows };
  const exact: Entry[] = [], other: Entry[] = [], phrase = terms.join(' ');
  for (const row of rows) {
    if (!terms.every(term => row.search.includes(term))) continue;
    if (row.nameLength === phrase.length && row.search.startsWith(phrase)) exact.push(row);
    else other.push(row);
  }
  return { exact, other };
}

function matchingWork(rows: Entry[], terms: string[], marker?: string) {
  const identified: Entry[] = [];
  const byId = workIdMatcher(marker);
  if (!marker || !byId) return { ...matching(rows, terms), identified };
  const named: Entry[] = [], remaining = terms.filter(term => term !== marker);
  for (const row of rows) {
    if (row.target.type === 'work' && byId(row.target.id)) {
      if (remaining.every(term => row.search.includes(term))) identified.push(row);
    } else if (row.search.includes(marker)) named.push(row);
  }
  return { ...matching(named, terms), identified };
}

const isProject = (row: Entry) => !!row.projectTitle;

export const QuickJump = memo(function QuickJump({ state, close, choose }: { state: Snapshot; close: () => void; choose: (target: Target) => void }) {
  const locale = useLocale(), dialog = useDialog(), list = useId(), input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState(''), [cursor, setCursor] = useState<Selection | null>();
  const [recentOnly, setRecentOnly] = useState(false);
  const [otherSelection, setOtherSelection] = useState<Selection | null>();
  const { main, launches, shortcuts } = useMemo(() => actions(state), [state.accounts, state.cliSeparation.status, state.terminalIntegration.installed, state.terminalIntegration.routing, Boolean(state.refreshProgress), state.cli, state.active, state.recentProjects, state.home, state.dataDirectory, locale]);
  // A usage refresh clones accounts, but only the displayed label per ID affects work search.
  const labels = useMemo(() => {
    const names = accountLabels(state.accounts), searched = accountSearchLabels(state.accounts);
    return { names, searched, signature: JSON.stringify([...names, ...searched]) };
  }, [state.accounts]);
  const isRunningWork = (s: Snapshot['sessions'][number]) => s.kind === 'work' && !s.archivedAt && s.state !== 'stopped' && s.state !== 'error';
  // Even PageDown from the first item lands in main. A project-only search needs no full work index.
  const [browsedWork, setBrowsedWork] = useState(false);
  const preview = !browsedWork && main.length > pageSize;
  const workCount = useMemo(() => preview
    ? state.sessions.reduce((count, s) => count + Number(s.kind === 'work' && !s.archivedAt && !isRunningWork(s)), 0) : 0, [preview, state.sessions]);
  const waitingWork = state.waitingSessions?.join();
  const current = useMemo(() => preview
    ? workEntries(state.sessions.filter(isRunningWork), labels, state.home, state.waitingSessions)
    : workEntries(state.sessions, labels, state.home, state.waitingSessions),
    [preview, state.sessions, waitingWork, labels.signature, state.home, locale]);
  const terms = useMemo(() => normalize(query).split(/\s+/), [query]);
  const marker = terms.find(isWorkMarker);
  const work = useMemo(() => {
    if (!marker || preview) return current;
    const archived = workEntries(state.sessions, labels, state.home, state.waitingSessions, marker);
    return archived.length ? current.concat(archived) : current;
  }, [current, marker, preview]);
  const found = useMemo(() => recentOnly ? null : matchingWork(work, terms, marker), [work, terms, marker, recentOnly]);
  const identified = found?.identified.length ?? 0;
  const matches = useMemo(() => {
    const launch = matching(found ? launches : launches.filter(isProject), terms);
    if (!found) return launch.exact.concat(launch.other);
    const primary = matching(main, terms);
    if (!terms[0]) {
      const runningWork: Entry[] = [], inactiveWork: Entry[] = [];
      for (const row of found.other) (row.running ? runningWork : inactiveWork).push(row);
      const quickActions: Entry[] = [], projectRows: Entry[] = [];
      for (const row of launch.other) (isProject(row) ? projectRows : quickActions).push(row);
      return runningWork.concat(quickActions, primary.other, inactiveWork, projectRows);
    }
    // A task ID takes precedence over a different task, account or project named after it.
    const section = matching(terms[0] ? shortcuts : [], terms);
    return found.identified.concat(primary.exact, found.exact, launch.exact, section.exact, primary.other, found.other, launch.other, section.other);
  }, [main, found, launches, shortcuts, terms]);
  const total = matches.length + (recentOnly ? 0 : workCount);
  const showProjects = recentOnly || launches.some(isProject);
  const placeholder = recentOnly ? t("프로젝트 폴더") : t("메뉴, 계정, 작업 검색");
  const cursorKey = cursor && key(cursor.row);
  // Fresh readback can reveal an ID behind a name or a second match after an automatic choice.
  const conflict = cursor?.automatic && identified > 0 && (identified > 1 || key(matches[0]) !== cursorKey);
  const index = !matches.length || cursor === null || conflict ? -1
    : cursor ? matches.findIndex(row => key(row) === cursorKey) : identified > 1 ? -1 : 0;
  const selected = matches[index], target = selected?.target;
  const other = otherSelection?.row;
  const otherRows = other?.target.type === 'work' ? work : other?.target.type === 'launch' ? launches
    : other?.target.type === 'setting' ? shortcuts : main;
  useLayoutEffect(() => {
    // A removed target stays cleared even when it disappeared in the hidden scope.
    if (!other || otherRows.includes(other)) return;
    const saved = key(other);
    if (!otherRows.some(row => key(row) === saved)) setOtherSelection(null);
  }, [otherRows, other]);
  const switchScope = () => {
    const restore = otherSelection === undefined && selected?.projectTitle ? cursor : otherSelection;
    // A restored project follows all work rows, even after the project query was cleared.
    if (recentOnly && (query || restore?.row.projectTitle)) setBrowsedWork(true);
    setOtherSelection(selected ? cursor : null);
    setCursor(restore);
    setRecentOnly(value => !value);
    input.current?.focus({ preventScroll: true });
  };
  const account = target?.type === 'account' && state.cliSeparation.status === 'connected'
    ? state.accounts.find(a => a.id === target.id) : undefined;
  const defaultLaunch = useMemo(() => state.cliSeparation.status === 'connected'
    ? dashboardAvailability(state.accounts, state.cli, state.active).first
    : undefined, [state.cliSeparation.status, state.accounts, state.cli, state.active]);
  const launchAccount = target?.type === 'account'
    ? (account && !workStartReason(account, state.cli) ? account : undefined)
    : !matches.length && !recentOnly
      ? defaultLaunch
      : undefined;
  const launch = launchAccount ? () => {
    close();
    choose({ type: 'launch', id: launchAccount.id, suggested: !account });
  } : undefined;
  const pendingIndex = useRef<number | null>(null);
  const offset = Math.max(0, Math.floor(index / pageSize) * pageSize);
  useLayoutEffect(() => {
    if (pendingIndex.current === null || preview) return;
    const next = pendingIndex.current;
    pendingIndex.current = null;
    if (matches.length) setCursor({ row: matches[Math.max(0, Math.min(matches.length - 1, next))] });
  }, [matches, preview]);
  useLayoutEffect(() => {
    // Only a fresh query may select its first match. A lost selection stays cleared even if it returns.
    if (cursor === undefined && matches.length) setCursor(index < 0 ? null : { row: matches[0], automatic: true });
    else if (cursor && index < 0) setCursor(null);
  }, [cursor, matches, index]);
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (dialog.current?.open && (active === document.body || active?.matches(':disabled'))) {
      input.current?.focus({ preventScroll: true });
    }
  }, [!!launch, offset, total, showProjects]);
  const selectedIndexRef = useRef(index);
  selectedIndexRef.current = index;
  useLayoutEffect(() => {
    const results = document.getElementById(list);
    if (!results) return;
    // Enter still opens the active result when zoom or a resize shrinks the list.
    const nearest = { block: 'nearest', container: 'nearest' } as const;
    const observer = new ResizeObserver(() => {
      const current = selectedIndexRef.current;
      if (current >= 0) document.getElementById(`${list}-${current}`)?.scrollIntoView(nearest);
    });
    observer.observe(results);
    return () => observer.disconnect();
  }, [list, recentOnly]);
  useLayoutEffect(() => {
    if (index < 0) { input.current?.focus({ preventScroll: true }); return; }
    const nearest = { block: 'nearest', container: 'nearest' } as const;
    document.getElementById(`${list}-${index}`)?.scrollIntoView(nearest);
  }, [list, index, query, recentOnly]);
  const move = (next: number) => {
    if (!recentOnly && preview) {
      pendingIndex.current = next;
      setBrowsedWork(true);
      input.current?.focus({ preventScroll: true });
      return;
    }
    if (!recentOnly) setBrowsedWork(true);
    setCursor({ row: matches[Math.max(0, Math.min(matches.length - 1, next))] });
    input.current?.focus({ preventScroll: true });
  };
  const select = (row: Entry) => { close(); choose(row.target); };
  const rows = visibleEntries(matches, offset, recentOnly, identified);
  const showGroups = !terms[0] && !recentOnly;
  return <dialog className="jump-dialog" aria-label={t("빠른 이동")} ref={dialog} onCancel={close}
    onKeyDown={event => {
      if (!event.nativeEvent.isComposing && event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        if (!event.repeat) close();
      }
    }}
    onMouseDown={e => { if (e.detail > 1 && e.target === e.currentTarget) e.preventDefault(); }}
    onClick={e => { if (e.target === e.currentTarget) close(); }}>
    <div className="jump-content">
      <div className="jump-input">
        <Icon name="search"/>
        <input ref={input} data-initial-focus type="search" autoComplete="off" spellCheck={false} role="combobox"
          aria-label={placeholder} placeholder={placeholder} value={query} onChange={e => { if (!recentOnly) setBrowsedWork(true); pendingIndex.current = null; setQuery(e.target.value); setCursor(undefined); setOtherSelection(undefined); }}
          aria-controls={list} aria-expanded="true" aria-autocomplete="list" aria-activedescendant={index < 0 ? undefined : `${list}-${index}`}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === 'Escape') { event.preventDefault(); close(); return; }
            if (event.key === 'Enter' && event.metaKey) {
              event.preventDefault();
              if (!event.repeat) launch?.();
              return;
            }
            if (!matches.length) return;
            const direction = { ArrowDown: 1, ArrowUp: -1, PageDown: pageSize, PageUp: -pageSize }[event.key];
            if (direction) { event.preventDefault(); move(index + direction); }
            if (event.key === 'Enter') {
              event.preventDefault();
              if (event.repeat || index < 0) return;
              select(matches[index]);
            }
          }}/>
        {showProjects && <Button small icon={recentOnly ? 'check' : 'history'} primary={recentOnly} aria-pressed={recentOnly} aria-controls={list}
          title={recentOnly ? t("전체 보기") : t("최근 프로젝트")}
          onClick={switchScope}>
          {t("최근 프로젝트")}
        </Button>}
        <button type="button" aria-label={t("닫기")} title={t("닫기")} className="icon-button" onClick={close}><Icon name="close"/></button>
      </div>
      <div className="jump-results" key={recentOnly ? 'projects' : 'all'} id={list} role="listbox" aria-label={t("빠른 이동")}>
        {rows.map((row, ix) => {
          const prevGroup = ix > 0 ? rows[ix - 1].group : undefined;
          const heading = showGroups && row.group && row.group !== prevGroup ? groupLabel(row.group) : null;
          const hideSubtitle = showGroups && row.group === 'nav';
          return <Fragment key={key(row)}>
            {heading && <div role="presentation" aria-hidden="true" className="jump-group-label">{heading}</div>}
            <div role="option" data-project={isProject(row) ? '' : undefined} data-work-id={offset + ix < identified ? '' : undefined}
              id={`${list}-${ix + offset}`} aria-selected={index === ix + offset} aria-setsize={total}
              aria-posinset={ix + offset + 1} onClick={() => select(row)} title={`${row.name} · ${row.note}`}>
              {row.provider ? <ProviderMark decorative provider={row.provider}/> : <Icon name={row.icon}/>}<div><strong>{row.name}</strong>{!hideSubtitle && <small>{row.note}</small>}</div>
              {row.shortcut ? <kbd>{row.shortcut}</kbd> : <Icon name="arrow-right"/>}
            </div>
          </Fragment>;
        })}
      </div>
      {!matches.length && <p className="form-help" role="status">{t("검색 결과가 없습니다.")}</p>}
      {!!matches.length && index < 0 && <p className="form-help" role="status">{identified > 1
        ? t("ID 일부가 같은 작업이 여러 개입니다. 열 작업을 선택하세요.")
        : t("검색 결과가 바뀌었습니다. 다시 선택하세요.")}</p>}
      <div className="jump-footer">
        {launch && <Button small primary aria-keyshortcuts="Meta+Enter" onClick={launch}>
          {t("새 작업")} <kbd aria-hidden>⌘↵</kbd>
        </Button>}
        <span>{t("↑ ↓ 이동 · Enter 열기 · Esc 닫기").split(/(↑ ↓|Enter|Esc)/g).map((part, i) =>
          part === '↑ ↓' || part === 'Enter' || part === 'Esc' ? <kbd key={i} style={part === '↑ ↓' ? { marginInlineStart: 0 } : undefined}>{part}</kbd> : part
        )}</span>
        <span role="status">{total ? `${offset + 1}–${Math.min(offset + pageSize, total)} / ${total}` : '0'}</span>
        <button type="button" className="icon-button" aria-label={t("이전 검색 결과")} title={t("이전 검색 결과")} disabled={!offset} onClick={() => move(offset - pageSize)}><Icon name="chevron"/></button>
        <button type="button" className="icon-button" aria-label={t("다음 검색 결과")} title={t("다음 검색 결과")} disabled={offset + pageSize >= total} onClick={() => move(offset + pageSize)}><Icon name="chevron"/></button>
      </div>
    </div>
  </dialog>;
});
