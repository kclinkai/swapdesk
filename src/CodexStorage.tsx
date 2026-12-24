import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { StorageEntry, StorageLocation, StorageOutcome, StorageProgress, StorageReason, StorageReview, StorageScan } from '../shared/codex-storage';
import { protectedThreads, storageClockAhead } from '../shared/codex-storage-helpers';
import { Button } from './Button';
import { useDialog } from './Modal';
import { displayPath } from '../shared/display-path';
import { Icon } from './icons';
import { displayMessage, formatShortDateTime, intlLocale, t } from './i18n';
import './codex-storage.css';

const limit = 10_000;
const day = 86_400_000;
const pageSize = 24;
const validDays = (value: string) => /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 3650;
const count = (n: number) => n.toLocaleString(intlLocale());
const date = (at: number) => formatShortDateTime(at);

function size(bytes: number) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let unit = 0;
  while (bytes >= 1000 && unit < units.length - 1) { bytes /= 1000; unit++; }
  return bytes.toLocaleString(intlLocale(), { maximumFractionDigits: 2 }) + ' ' + units[unit];
}

function reason(key: StorageReason) {
  switch (key) {
    case 'active': return t("사용 중");
    case 'terminal': return t("터미널 보류");
    case 'terminal-check': return t("터미널 미확인");
    case 'recent': return t("최근 수정됨");
    case 'dependent': return t("다른 대화와 연결됨");
    case 'duplicate': return t("중복 ID");
    case 'unrecognized': return t("형식 미확인");
    case 'recovery': return t("복구 필요");
    case 'kept': return t("보존 중");
    case 'changed': return t("검사 후 변경됨");
    case 'restored': return t("파일 복원됨");
    case 'incomplete': return t("검사 미완료");
    case 'unavailable': return t("사용 불가");
    case 'failed': return t("처리 실패");
    case 'uncertain': return t("결과 미확인");
    case 'unattempted': return t("삭제 요청 안 함");
    case 'cancelled': return t("중지됨");
  }
}

function terminalHelp(hold?: StorageReason) {
  if (hold === 'terminal') return t("터미널에서 사용 중일 수 있는 대화는 건너뜁니다. 대화 선택이나 작업을 마친 뒤 목록을 새로고침하세요.");
  if (hold === 'terminal-check') return t("터미널 실행 상태를 확인할 수 없는 대화는 건너뜁니다. 잠시 후 목록을 새로고침하세요.");
}

function locationName(location: StorageLocation) {
  switch (location.kind) {
    case 'shared': return location.manualOnly ? t("원래 Codex에 연결된 공통 저장소") : t("공통 저장소");
    case 'default': return t("기본 저장소");
    case 'environment': return 'CODEX_HOME';
    case 'account': return t("계정 저장소");
    case 'unavailable': return t("사용 불가");
  }
}

function Folder({ location, home }: { location: StorageLocation; home: string }) {
  const kind = locationName(location), accounts = location.accounts.join(' · ');
  // Many rows can be the storage of an account, so there the account is the name.
  const named = accounts && (location.kind === 'account' || location.kind === 'unavailable');
  return <span className="cs-folder"><strong>{named ? accounts : kind}</strong>
    {accounts && <span>{named ? kind : accounts}</span>}
    <code>{displayPath(location.path, home)}</code>
    {location.kind === 'unavailable' && <small>{location.rule && !location.accounts.length
      ? t("연결된 Codex 계정이 없어 대화 조회와 자동 삭제를 멈췄습니다. 대화 파일은 그대로 있으며 Codex 계정을 추가하면 다시 사용할 수 있습니다.")
      : t("저장 위치를 확인할 수 없습니다.")}</small>}
    {location.receiptSpaceError && <small>{location.receiptSpaceError === 'before'
      ? pausedRule(location)
        ? t("저장 공간이 부족해 자동 삭제를 시작하지 못했습니다. 공간을 확보한 뒤 예약을 확인하고 재개하세요.")
        : t("저장 공간이 부족해 자동 삭제를 시작하지 못했습니다. 공간을 확보하면 다시 시도할 수 있습니다.")
      : t("저장 공간이 부족해 자동 삭제 결과 기록을 마치지 못했습니다. 공간을 확보한 뒤 남은 대화와 예약을 확인하세요.")}</small>}
    {location.clockIssue && <small>{location.clockIssue === 'ahead' ? t(storageClockAhead)
      : t("마지막 검사 뒤 이틀이 넘어 이 Mac의 날짜가 맞는지 먼저 확인합니다. 계정 사용량을 조회하면 자동 삭제를 이어서 실행합니다. 조회할 수 없으면 날짜를 확인한 뒤 자동 삭제를 껐다가 다시 켜세요.")}</small>}</span>;
}

function pausedRule(location: StorageLocation) {
  const status = location.rule?.last?.status;
  return status === 'uncertain' || status === 'paused';
}

function activeRule(location?: StorageLocation | null) {
  return !!location?.rule?.days && !pausedRule(location);
}

function ruleName(location: StorageLocation) {
  if (location.manualOnly) return t("수동 정리만 가능");
  if (pausedRule(location) && location.rule?.days) return t("자동 삭제 일시 중지 · {0}일", [location.rule.days]);
  return location.rule?.days ? t("자동 삭제 켜짐 · {0}일", [location.rule.days]) : t("자동 삭제 꺼짐");
}

function scheduleStatus(current?: StorageLocation, warn = true) {
  const status = current ? ruleName(current) : t("자동 삭제 상태 미확인");
  return warn && (!current || activeRule(current))
    ? status + ' · ' + t("창을 닫거나 30분간 창 상태를 확인하지 못하면 예약된 자동 삭제가 실행될 수 있습니다. 보존 상태를 확인하세요.")
    : status;
}

function Owner({ row, home }: { row: StorageEntry; home: string }) {
  const path = row.project && displayPath(row.project, home);
  const id = row.thread ?? row.key;
  return <span className="cs-owner">
    <strong title={row.name || path}>{row.name || path?.split('/').at(-1) || t("대화")}</strong>
    <small><code title={id}>{id.slice(-8)}</code>{path && <span title={path}>{path}</span>}</small>
  </span>;
}

function Days({ label, value, change, optional }: {
  label: string; value: string; change: (value: string) => void; optional?: boolean;
}) {
  return <label className="cs-days" title={label}><span>{label}</span>
    {optional && <span className="cs-short-days" aria-hidden="true">{t("최소 일수")}</span>}
    <input inputMode="numeric" aria-label={label} value={value} placeholder={optional ? t("전체") : undefined}
      aria-invalid={!(optional && !value) && !validDays(value)} onChange={e => change(e.target.value)}/>
  </label>;
}

function Space({ bytes, allocatedBytes }: { bytes: number; allocatedBytes: number }) {
  return <div className="cs-space">
    <span>{t("디스크 사용 크기")} <strong>{size(allocatedBytes)}</strong></span>
    <span>{t("파일 크기")} <strong>{size(bytes)}</strong></span>
  </div>;
}

function RowPages({ rows, children }: { rows: StorageEntry[]; children: (row: StorageEntry) => ReactNode }) {
  const [page, setPage] = useState(0), scroll = useRef<HTMLDivElement>(null);
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  // Preview valid digits without committing a prefix of an invalid page number.
  const [draft, setDraft] = useState<number | null>();
  const editing = draft !== undefined;
  const index = Math.min(draft ?? page, pages - 1), start = index * pageSize;
  const jump = useRef<HTMLInputElement>(null);
  if (page >= pages) setPage(pages - 1);
  const preview = (input: HTMLInputElement) => setDraft(input.validity.valid ? input.valueAsNumber - 1 : null);
  const turn = (next: number) => {
    if (next === 0 || next === pages - 1) jump.current?.focus({ preventScroll: true });
    setDraft(undefined);
    setPage(next);
  };
  useLayoutEffect(() => {
    if (!editing && jump.current) jump.current.value = String(index + 1);
  }, [index, editing]);
  // Committing a preview on blur must not move the row under a pointer press.
  useLayoutEffect(() => {
    if (scroll.current) scroll.current.scrollTop = 0;
    const input = jump.current;
    if (input?.parentElement?.contains(document.activeElement)) input.scrollIntoView({ block: 'nearest' });
  }, [index]);
  return <div className="cs-pages" data-single={rows.length === 1 || undefined}>
    <div className="cs-rows" ref={scroll} tabIndex={0} role="region" aria-label={t("대화 목록")}>
      {rows.slice(start, start + pageSize).map(children)}
    </div>
    {pages > 1 && <div className="account-pages">
      <button className="icon-button" aria-label={t("이전 대화 페이지")} title={t("이전 대화 페이지")} disabled={index === 0} onClick={() => turn(index - 1)}><Icon name="chevron"/></button>
      <input ref={jump} type="number" min={1} max={pages} required defaultValue={index + 1}
        aria-label={t("대화 페이지")} aria-keyshortcuts="Home End"
        onChange={e => {
          if (!(e.nativeEvent instanceof InputEvent && e.nativeEvent.isComposing)) preview(e.currentTarget);
        }}
        onCompositionEnd={e => preview(e.currentTarget)}
        onBlur={() => { setPage(index); setDraft(undefined); }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Escape' && editing) {
            e.preventDefault();
            e.stopPropagation();
            setDraft(undefined);
          } else if (e.key === 'Enter' || e.key === 'Home' || e.key === 'End') {
            e.preventDefault();
            turn(e.key === 'Home' ? 0 : e.key === 'End' ? pages - 1 : index);
          }
        }}/>
      <span>/ {count(pages)}</span>
      <span role="status">{count(start + 1)}–{count(Math.min(start + pageSize, rows.length))} / {count(rows.length)}</span>
      <button className="icon-button" aria-label={t("다음 대화 페이지")} title={t("다음 대화 페이지")} disabled={index === pages - 1} onClick={() => turn(index + 1)}><Icon name="chevron"/></button>
    </div>}
  </div>;
}

function Identity({ row, home }: { row: StorageEntry; home: string }) {
  return <><Owner row={row} home={home}/>
    <span className="cs-time">{row.archived && <strong>{t("보관")} · </strong>}{date(row.modifiedAt)}</span>
    <span className="cs-size"><strong>{size(row.allocatedBytes)}</strong><small>{t("파일 {0}", [size(row.bytes)])}</small></span>
  </>;
}

function issueText(issue: NonNullable<StorageScan['issue']>) {
  switch (issue) {
    case 'connect': return t("Codex CLI에 연결하지 못했습니다.");
    case 'cli-unavailable': return t("Codex CLI를 실행할 수 없습니다. 설정 → CLI 연결에서 설치 상태와 실행 파일 경로를 확인하세요.");
    case 'cli-unsupported': return t("Codex CLI의 대화 정리 기능을 확인하지 못했습니다. CLI를 업데이트하거나 설정 → CLI 연결에서 다른 실행 파일을 선택하세요.");
    case 'unsupported': return t("파일 사용 여부를 확인할 수 없습니다. SwapDesk 업데이트를 확인하세요.");
    case 'unavailable': return t("저장 위치를 확인할 수 없습니다.");
    case 'index': return t("대화 색인을 확인할 수 없습니다.");
    case 'incomplete': return t("검사를 완료하지 못했습니다.");
  }
}

function allocated(rows: StorageEntry[]) {
  return rows.reduce((sum, row) => sum + row.allocatedBytes, 0);
}

function largest(a: StorageEntry, b: StorageEntry) {
  return b.allocatedBytes - a.allocatedBytes || b.bytes - a.bytes;
}

function eligibleForDeletion(row: StorageEntry) {
  return !row.reason && !row.kept && !row.pinLocked;
}

type IndexedSearch = { base: string; display: string; isHome: boolean };
function buildSearchIndex(rows: StorageEntry[], home: string): IndexedSearch[] {
  return rows.map(row => ({
    base: `${row.name ?? ''}\0${row.project ?? ''}\0${row.thread ?? row.key}`.normalize().toLowerCase(),
    display: row.project ? displayPath(row.project, home).normalize().toLowerCase() : '',
    isHome: !!home && row.project === home,
  }));
}
function matchesIndexed(entry: IndexedSearch, query: string) {
  if (!query) return true;
  if (entry.base.includes(query)) return true;
  if (query === '~') return entry.isHome;
  return query.startsWith('~/') && entry.display.includes(query);
}

function selection(rows: StorageEntry[]) {
  const selected = new Map<string, number>();
  for (const row of rows) selected.set(row.key, row.allocatedBytes);
  return selected;
}

function Browser({ inventory, home, review, keep, release }: {
  inventory: StorageScan; home: string;
  review: (keys: string[], days?: number) => void;
  keep: (keys: string[]) => void;
  release: (row: StorageEntry) => void;
}) {
  const { rows, checkedAt, issue, detail, unreadable, location } = inventory;
  const [search, setSearch] = useState(''), [days, setDays] = useState(''), [order, setOrder] = useState('size');
  const deferredSearch = useDeferredValue(search);
  const [scope, setScope] = useState('all'), [selected, setSelected] = useState(new Map<string, number>());
  const actions = useRef<HTMLDivElement>(null);
  const clear = () => setSelected(new Map());
  const valid = !days || validDays(days);
  // Browser is keyed by scan. Pin updates preserve row positions and change only kept/reason.
  const [original] = useState(rows);
  const searchIndex = useMemo(() => buildSearchIndex(original, home), [original, home]);
  const bySize = useMemo(() => original.map((_, i) => i)
    .sort((a, b) => largest(original[a], original[b])), [original]);
  const sorted = useMemo(() => order === 'size' ? bySize : original.map((_, i) => i)
    .sort((a, b) => original[a].modifiedAt - original[b].modifiedAt), [original, bySize, order]);
  const searchable = scope === 'kept' ? rows : original;
  const matches = useMemo(() => {
    const query = deferredSearch.trim().normalize().toLowerCase(), cutoff = checkedAt - Number(days) * day;
    if (!valid) return [];
    if (!query && !days && scope === 'all') return sorted;
    return sorted.filter(i => {
      const row = searchable[i];
      return (!days || row.modifiedAt <= cutoff) && (scope !== 'archived' || row.archived) &&
        (scope !== 'kept' || row.kept) && matchesIndexed(searchIndex[i], query);
    });
  }, [searchable, searchIndex, sorted, valid, days, checkedAt, deferredSearch, scope]);
  const filtered = useMemo(() => {
    const current = matches.map(i => rows[i]);
    return scope === 'eligible' ? current.filter(eligibleForDeletion) : current;
  }, [rows, matches, scope]);
  const eligible = useMemo(() => issue ? [] : scope === 'eligible' ? filtered : filtered.filter(eligibleForDeletion),
    [filtered, issue, scope]);
  const lockedPins = useMemo(() => filtered.some(row => row.pinLocked), [filtered]);
  useLayoutEffect(() => {
    setSelected(previous => {
      if (!previous.size) return previous;
      const next = selection(eligible.filter(row => previous.has(row.key)));
      return previous.size === next.size ? previous : next;
    });
  }, [eligible]);
  const total = inventory.totalAllocatedBytes;
  const available = useMemo(() => allocated(eligible), [eligible]);
  const chosen = useMemo(() => [...selected.values()].reduce((sum, bytes) => sum + bytes, 0), [selected]);
  const kept = location.rule?.kept.length ?? 0;
  const bulk = useMemo(() => eligible.slice(0, limit), [eligible]);
  const bulkKeys = useMemo(() => eligible.length > limit ? new Set(bulk.map(row => row.key)) : null, [eligible, bulk]);
  const replaces = useMemo(() => {
    if (bulkKeys) for (const key of selected.keys()) if (!bulkKeys.has(key)) return true;
    return false;
  }, [bulkKeys, selected]);
  const all = !!selected.size && selected.size === bulk.length && !replaces;
  const toggle = ({ key, allocatedBytes }: StorageEntry) => {
    const next = new Map(selected);
    if (next.has(key)) next.delete(key); else next.set(key, allocatedBytes);
    setSelected(next);
  };
  return <>
    <div className="cs-summary">
      <div><span>{t("전체 {0}개 · 디스크 사용 크기", [count(rows.length)])}</span><strong>{size(total)}</strong></div>
      <div><span>{t("삭제 후보 {0}개", [count(eligible.length)])}</span><strong>{size(available)}</strong></div>
      <div><span>{t("선택 {0}개", [count(selected.size)])}</span><strong>{size(chosen)}</strong></div>
      <div className="cs-bar" aria-hidden="true"><span style={{ transform: 'scaleX(' + available / (total || 1) + ')' }}/>
        <span style={{ transform: 'scaleX(' + chosen / (total || 1) + ')' }}/></div>
    </div>
    {issue && <p className="cs-alert" role="alert"><Icon name="alert"/><span>{issueText(issue)} {displayMessage(detail)} {t("삭제와 자동 삭제 설정을 제한합니다. 다시 조회하세요.")}</span></p>}
    {!issue && detail && <p role="status">{t("보존 기록을 확인하지 못한 대화는 정리하지 않습니다.")} {displayMessage(detail)}</p>}
    {!!unreadable && <p role="status">{t("읽지 못한 파일 {0}개는 제외했습니다.", [count(unreadable)])}</p>}
    <div className="cs-filters">
      <label className="search-input cs-search"><Icon name="search"/><input type="search" aria-keyshortcuts="Meta+f Control+f"
        aria-label={t("이름, 프로젝트, ID 검색")} placeholder={t("이름, 프로젝트, ID")} value={search}
        onChange={e => { clear(); setSearch(e.target.value); }}/></label>
      <Days optional label={t("최소 경과일(수정 기준)")} value={days} change={value => { clear(); setDays(value); }}/>
      <select aria-label={t("대화 범위")} value={scope} onChange={e => { clear(); setScope(e.target.value); }}>
        <option value="all">{t("전체 대화")}</option><option value="archived">{t("보관 대화")}</option>
        <option value="eligible">{t("삭제 후보")}</option><option value="kept">{t("보존 중")}</option>
      </select>
      <select aria-label={t("정렬")} value={order} onChange={e => setOrder(e.target.value)}>
        <option value="size">{t("크기 큰 순")}</option><option value="oldest">{t("오래된 순")}</option>
      </select>
    </div>
    <div className="cs-line">
      <label><input type="checkbox" disabled={!eligible.length}
        ref={input => { if (input) input.indeterminate = !all && !!selected.size; }}
        checked={!!eligible.length && all}
        onChange={() => all ? clear() : setSelected(selection(bulk))}/>
        {replaces ? t("기존 선택을 모든 페이지의 삭제 후보 중 앞의 {0}개로 교체", [count(limit)]) :
          eligible.length > limit ? t("모든 페이지의 삭제 후보 중 앞의 {0}개 선택", [count(limit)]) : t("모든 페이지의 삭제 후보 {0}개 선택", [count(eligible.length)])}</label>
      {!!selected.size && <Button small icon="arrow-right" className="cs-jump"
        onClick={() => actions.current?.querySelector<HTMLButtonElement>('.primary')?.focus()}>{t("선택 검토로 이동")}</Button>}
      <small>{selected.size >= limit ? t("한 번에 {0}개까지 선택할 수 있습니다.", [count(limit)]) :
        selected.size ? t("기간이나 검색 범위를 바꾸면 선택이 해제됩니다.") : t("다시 열어도 수정일은 그대로일 수 있습니다. ‘보존’은 이 Mac의 모든 위치에 적용됩니다.")}</small>
    </div>
    {lockedPins && <small id="cs-pin-help">{t("ID가 중복되거나 불확실한 대화는 보존 상태를 바꿀 수 없습니다. 문제가 해결되면 다시 조회하세요.")}</small>}
    {!valid ? <p role="alert" className="cs-alert"><Icon name="alert"/><span>{t("1~3650 사이의 정수로 입력하세요.")}</span></p>
      : !filtered.length ? <p className="cs-empty" role="status">{rows.length ? t("조건에 맞는 대화가 없습니다.") : t("표시할 대화가 없습니다.")}</p>
      : <RowPages key={JSON.stringify([deferredSearch, days, scope, order])} rows={filtered}>{row => {
        const checked = selected.has(row.key);
        const disabled = !!issue || !eligibleForDeletion(row) || (!checked && selected.size >= limit);
        return <div className="cs-entry" key={row.key} data-checked={checked || undefined}>
          <label className="cs-identity">
            <input type="checkbox" disabled={disabled} checked={checked} onChange={() => toggle(row)}/>
            <Identity row={row} home={home}/>
            <span className="cs-reason">{row.reason ? reason(row.reason) : row.kept ? reason('kept') : ''}</span>
          </label>
          {row.pinLocked ? <span className="cs-pin" aria-describedby="cs-pin-help">{row.kept ? t("보존 중") : row.thread ? t("보존 안 함") : t("보존 미확인")}</span>
            : <Button small disabled={!row.kept && kept >= limit} aria-label={[row.kept ? t("보존 해제") : t("보존"), row.name, (row.thread ?? row.key).slice(-8)].filter(Boolean).join(' · ')}
            onClick={() => row.kept ? release(row) : keep([row.key])}>{row.kept ? t("보존 해제") : t("보존")}</Button>}
        </div>;
      }}</RowPages>}
    {kept + selected.size > limit || kept >= limit ? <small>{t("보존 한도는 저장소당 {0}개입니다.", [count(limit)])}</small> : null}
    <div className="cs-actions" ref={actions}>
      <strong role="status">{t("모든 페이지의 선택 합계 {0}개", [count(selected.size)])} · {size(chosen)}</strong>
      <Button small disabled={!selected.size} onClick={() => {
        actions.current?.closest('.cs-browser')?.querySelector<HTMLElement>('.cs-rows')?.focus();
        clear();
      }}>{t("선택 해제")}</Button>
      <Button small disabled={!selected.size || kept + selected.size > limit}
        title={!selected.size ? t("먼저 항목을 선택하세요.") : kept + selected.size > limit ? t("보존 한도는 저장소당 {0}개입니다.", [count(limit)]) : undefined}
        onClick={() => keep([...selected.keys()])}>{t("선택 보존")}</Button>
      <Button primary icon="arrow-right" disabled={!selected.size}
        title={!selected.size ? t("먼저 항목을 선택하세요.") : undefined}
        onClick={() => review([...selected.keys()], days ? Number(days) : undefined)}>{t("삭제 검토")}</Button>
    </div>
  </>;
}

function Warning() {
  return <div className="cs-alert"><Icon name="alert"/>
    <div><strong>{t("원본 파일이 영구 삭제되며 복구할 수 없습니다.")}</strong>
      <p>{t("이 위치를 쓰는 모든 계정에서 삭제한 대화를 Codex CLI로 이어갈 수 없습니다. 해당 대화의 종료된 SwapDesk 작업도 목록에서 사라집니다. 별도 입력 이력은 남고 색인에도 항목이 남을 수 있습니다.")}</p></div>
  </div>;
}

const allocationNote = () => t("APFS 복제본이나 스냅샷이 남아 있으면 삭제 후에도 여유 공간이 늘지 않을 수 있습니다.");
const firstCheck = () => t("대화 저장 공간 창을 닫으면 첫 검사가 곧 실행될 수 있습니다.");
const waiting = () => t("위치를 바꾸거나 메뉴 막대로 숨겨도 모든 위치의 자동 검사는 대기합니다. 창을 닫거나 30분간 창 상태를 확인하지 못하면 대기가 끝납니다.");
const closeBehavior = () => t("‘창을 닫아도 백그라운드에서 실행’을 끄면 앱 창을 닫을 때 SwapDesk가 종료됩니다.");

function ruleScope(candidates: number) {
  return t("이 위치 전체에서 현재 {0}개가 대상입니다. 검색과 선택은 적용되지 않습니다.", [count(candidates)]);
}

function Policy({ location, inventory, home, save, protect, inspect, back }: {
  location: StorageLocation; inventory?: StorageScan; home: string; save: (days: number | null, candidates?: number) => void;
  protect: (key: string) => void; inspect: () => void; back: () => void;
}) {
  const { rule } = location, last = rule?.last;
  const [days, setDays] = useState(String(rule?.days ?? 90)), [agreed, setAgreed] = useState(false);
  const [search, setSearch] = useState('');
  const paused = pausedRule(location);
  const changed = paused || Number(days) !== rule?.days;
  const allowed = inventory && !inventory.issue && location.kind !== 'unavailable';
  const valid = validDays(days);
  const eligible = useMemo(() => allowed ? inventory.rows.filter(eligibleForDeletion).sort(largest) : [], [inventory, allowed]);
  const candidates = useMemo(() => {
    if (!inventory || !valid) return [];
    const cutoff = inventory.checkedAt - Number(days) * day;
    return eligible.filter(row => row.modifiedAt <= cutoff);
  }, [inventory, eligible, valid, days]);
  const candidateIndex = useMemo(() => buildSearchIndex(candidates, home), [candidates, home]);
  const totals = useMemo(() => ({
    space: size(allocated(candidates)), archived: count(candidates.filter(row => row.archived).length),
  }), [candidates]);
  const matches = useMemo(() => {
    const query = search.trim().normalize().toLowerCase();
    return query ? candidates.filter((_, index) => matchesIndexed(candidateIndex[index], query)) : candidates;
  }, [search, candidates, candidateIndex]);
  const atLimit = (rule?.kept.length ?? 0) >= limit;
  return <div className="cs-sheet">
    <h3>{ruleName(location)}</h3>
    {last && <div className="cs-note">{t("최근 정리 기록 · {0}", [date(last.at)])} · {
      last.status === 'done' ? t("검사 완료") : last.status === 'partial' ? t("일부 처리") :
        last.status === 'uncertain' ? t("결과 미확인") : last.status === 'paused' ? t("일시 중지") : t("사용 불가")}
      {last.status === 'uncertain' ? <>
        <p>{t("최종 삭제 수와 용량을 확인할 수 없습니다.")}</p>
        {last.deleted > 0 && <p>{t("확인된 삭제 {0}개", [count(last.deleted)])} · {t("디스크 사용 크기")} {size(last.allocatedBytes)}</p>}
      </> : <p>{t("삭제 {0}개 · 건너뜀 {1}개", [count(last.deleted), count(last.skipped)])} · {t("디스크 사용 크기")} {size(last.allocatedBytes)}</p>}
      {last.deleted > 0 && <small>{allocationNote()}</small>}
    </div>}
    {last?.status === 'paused' && <p className="cs-note">{t("요청에 따라 자동 삭제를 일시 중지했습니다. 재개하기 전에는 자동으로 삭제하지 않습니다.")}</p>}
    {last?.status === 'uncertain' && <p className="cs-alert" role="alert"><Icon name="alert"/><span>{t("이전 삭제 결과를 확인할 수 없어 자동 삭제를 멈췄습니다. 남은 대화를 확인한 후 재개하세요.")}</span></p>}
    {rule?.days && <div className="cs-line">
      <p>{t("끄면 자동 삭제 기간을 지우고 보존 목록은 유지합니다.")}</p>
      <Button onClick={() => save(null)}>{t("자동 삭제 끄기")}</Button>
    </div>}
    {allowed ? <>
      <p>{t("자동 삭제를 켜면 이 저장소에서 기간이 지난 기존 대화도 확인 없이 삭제합니다. 보관한 대화와 선택하지 않은 대화도 포함합니다. 보존한 대화는 제외합니다.")}</p>
      <p>{waiting()} <strong>{firstCheck()}</strong></p>
      <p>{t("이후 앱이 열려 있거나 메뉴 막대에서 실행 중이면 하루 간격으로 검사하고, 놓친 검사는 앱을 다시 열 때 실행합니다.")} {closeBehavior()}</p>
      <div className="cs-line">
        <Days label={t("마지막 수정 후 자동 삭제까지(일)")} value={days} change={value => { setDays(value); setAgreed(false); }}/>
        {valid ? <strong>{t("현재 삭제 후보 {0}개", [count(candidates.length)])} · {totals.space}</strong>
          : <p role="alert">{t("1~3650 사이의 정수로 입력하세요.")}</p>}
      </div>
      {valid && <small>{t("{0} 조회 기준 · 검사 시점에 따라 대상이 달라집니다.", [date(inventory.checkedAt)])}</small>}
      {valid && <details className="cs-preview">
        <summary>{t("자동 삭제 후보 확인 및 보존")}</summary>
        <p>{t("검색은 미리보기에만 적용됩니다.")}</p>
        <p>{t("보존은 즉시 저장되며 자동 삭제 설정을 취소해도 유지됩니다.")}</p>
        {atLimit && <small>{t("보존 한도는 저장소당 {0}개입니다.", [count(limit)])}</small>}
        <label className="search-input cs-search"><Icon name="search"/><input type="search" aria-label={t("자동 삭제 후보 검색")}
          placeholder={t("이름, 프로젝트, ID 검색")} value={search} onChange={e => { setAgreed(false); setSearch(e.target.value); }}/></label>
        {matches.length ? <RowPages key={JSON.stringify([days, search])} rows={matches}>{row =>
          <div key={row.key} className="cs-entry">
            <div className="cs-identity"><Identity row={row} home={home}/></div>
            <Button small disabled={atLimit} aria-label={[t("보존"), row.name, (row.thread ?? row.key).slice(-8)].filter(Boolean).join(' · ')}
              onClick={() => { setAgreed(false); protect(row.key); }}>{t("보존")}</Button>
          </div>
        }</RowPages> : <p role="status">{candidates.length ? t("조건에 맞는 대화가 없습니다.") : t("현재 삭제 후보가 없습니다.")}</p>}
      </details>}
      <Warning/>
      {valid && changed && <>
        <div className="cs-consent" id="cs-consent">
          <strong>{ruleScope(candidates.length)}</strong>
          <span>{t("보관 대화 {0}개 포함", [totals.archived])} · {totals.space} · <code>{displayPath(location.path, home)}</code></span>
        </div>
        <label className="checkbox-field">
          <input type="checkbox" aria-describedby="cs-consent" checked={agreed} onChange={e => setAgreed(e.target.checked)}/>
          {t("마지막 수정 후 {0}일이 지난 대화 파일을 자동으로 영구 삭제하는 데 동의합니다.", [Number(days)])}
        </label>
      </>}
    </> : <div className="cs-line"><p>{t("저장소를 정상적으로 조회한 뒤 자동 삭제를 설정하세요.")}</p>
      {location.kind !== 'unavailable' && <Button icon="refresh" onClick={inspect}>{t("후보 조회")}</Button>}
    </div>}
    <div className="cs-actions"><Button onClick={back}>{t("취소")}</Button>
      {allowed && <Button primary danger disabled={!valid || !agreed || !changed}
        title={!valid ? t("1~3650 사이의 정수로 입력하세요.") : changed && !agreed ? t("삭제 확인에 동의한 뒤 실행할 수 있습니다.") : undefined}
        aria-describedby={valid && changed ? 'cs-consent' : undefined} onClick={() => save(Number(days), candidates.length)}>
        {paused ? t("자동 삭제 재개") : rule?.days ? t("자동 삭제 기간 변경") : t("자동 삭제 켜기")}</Button>}
    </div>
  </div>;
}

function Exclusions({ title, items, inventory, home }: { title: string; items: StorageReview['skipped']; inventory: StorageScan; home: string }) {
  const omitted = useMemo(() => {
    if (!items.length) return;
    const totals = new Map<StorageReason, number>(), reasons = new Map<string, StorageReason>();
    for (const item of items) {
      totals.set(item.reason, (totals.get(item.reason) ?? 0) + 1);
      reasons.set(item.key, item.reason);
    }
    return { totals, reasons, rows: inventory.rows.filter(row => reasons.has(row.key)) };
  }, [inventory, items]);
  return omitted && <details className="cs-exclusions">
    <summary>{title} · {Array.from(omitted.totals, ([key, n]) => reason(key) + ' ' + count(n)).join(' · ')}</summary>
    {Array.from(omitted.totals.keys(), key => {
      const help = terminalHelp(key);
      return help && <small key={key}>{help}</small>;
    })}
    {!!omitted.rows.length && <RowPages rows={omitted.rows}>{row =>
      <div className="cs-entry" key={row.key}><Owner row={row} home={home}/><span>{reason(omitted.reasons.get(row.key)!)}</span></div>
    }</RowPages>}
  </details>;
}

function Confirmation({ review, inventory, home, days, back, remove, refresh, renew }: {
  review: StorageReview; inventory: StorageScan; home: string; days?: number; back: () => void;
  remove: () => void; refresh: () => void; renew: () => void;
}) {
  const warning = useRef<HTMLParagraphElement>(null);
  const allSkipped = !review.keys.length && review.skipped.length > 0 && !review.bytes && !review.allocatedBytes;
  const [agreed, setAgreed] = useState(false), [expired, setExpired] = useState(() => !allSkipped && Date.now() >= review.expiresAt);
  useEffect(() => {
    if (allSkipped) return;
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, review.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [review, allSkipped]);
  useLayoutEffect(() => {
    if (expired && document.activeElement === document.body) warning.current?.focus();
  }, [expired]);
  const rows = useMemo(() => {
    const entries = new Map(inventory.rows.map(row => [row.key, row]));
    return review.keys.map(key => entries.get(key)).filter(row => row !== undefined);
  }, [review, inventory]);
  const ready = !expired && rows.length > 0 && rows.length === review.keys.length &&
    review.allocatedBytes === allocated(rows) && review.bytes === rows.reduce((sum, row) => sum + row.bytes, 0);
  return <>
    <Exclusions title={t("검토에서 제외")} items={review.skipped} inventory={inventory} home={home}/>
    {allSkipped ? <p className="cs-note" role="status">{t("선택한 대화 {0}개가 모두 검토에서 제외되었습니다. 삭제한 파일은 없습니다.", [count(review.skipped.length)])}</p> : ready ? <>
      <div className="cs-line"><h3>{t("모든 페이지에서 영구 삭제할 대화 {0}개", [count(rows.length)])}</h3><Space {...review}/></div>
      <p>{days ? t("마지막 변경 후 {0}일 이상", [days]) : t("기간 제한 없음")} · {t("보관 대화 {0}개 포함", [count(rows.filter(row => row.archived).length)])}</p>
      <small>{t("검토 결과는 2분간 유효합니다.")} {allocationNote()}</small>
      <RowPages rows={rows}>{row => <div className="cs-identity" key={row.key}><Identity row={row} home={home}/></div>}</RowPages>
      <Warning/>
      <div className="cs-consent" id="cs-consent">
        <strong>{t("모든 페이지에서 영구 삭제할 대화 {0}개", [count(rows.length)])} · {size(review.allocatedBytes)}</strong>
        <span>{days ? t("마지막 변경 후 {0}일 이상", [days]) : t("기간 제한 없음")} · <code>{displayPath(inventory.location.path, home)}</code></span>
      </div>
      <label className="checkbox-field"><input type="checkbox" aria-describedby="cs-consent" checked={agreed} onChange={e => setAgreed(e.target.checked)}/>
        {t("대화 {0}개의 원본 삭제와 CLI 기록에 미치는 영향을 확인했습니다.", [count(rows.length)])}</label>
    </> : <p ref={warning} tabIndex={-1} role="alert" className="cs-alert"><Icon name="alert"/><span>{expired ? t("검토 시간이 지났습니다. 선택을 유지하고 다시 검토하거나 새 목록을 조회하세요.") : t("삭제할 대화를 확인하지 못했습니다. 다시 조회하세요.")}</span></p>}
    <div className="cs-actions"><Button onClick={back}>{allSkipped ? t("선택을 유지하고 목록으로 돌아가기") : t("취소")}</Button>
      {expired && <Button onClick={renew}>{t("선택 유지하고 다시 검토")}</Button>}
      {ready ? <Button key="delete" primary danger aria-describedby="cs-consent" disabled={!agreed}
        title={!agreed ? t("삭제 확인에 동의한 뒤 실행할 수 있습니다.") : undefined}
        onClick={() => Date.now() < review.expiresAt ? remove() : setExpired(true)}>
        {t("영구 삭제")}</Button> : <Button primary icon="refresh" onClick={refresh}>{t("다시 조회")}</Button>}
    </div>
  </>;
}

type Job = 'locations' | 'scanning' | 'checking' | 'deleting' | 'saving' | 'verifying';

function progressTitle(job?: Job, progress?: StorageProgress) {
  if (job === 'saving') return t("저장 중…");
  if (job === 'verifying') return t("설정을 확인하고 있습니다.");
  if (progress?.phase === 'deleting') return t("원본 삭제 중…");
  if (progress?.phase === 'checking') return t("삭제 대상 확인 중…");
  switch (progress?.scanStep) {
    case 'files': return t("대화 파일 찾는 중…");
    case 'connect': return t("Codex CLI 연결 확인 중…");
    case 'index': return t("Codex 대화 목록 대조 중…");
    case 'references': return t("사용 중이거나 연결된 대화 확인 중…");
    case 'dates': return t("대화의 마지막 변경 시각 확인 중…");
  }
  return job === 'checking' || job === 'deleting' ? t("삭제 대상 확인 중…") : t("저장소 조회 중…");
}

function Progress({ job, initial, source, home, finished }: {
  job?: Job; initial?: StorageProgress; source?: StorageLocation; home: string; finished?: (pauseLocation?: string) => void;
}) {
  const [progress, setProgress] = useState<StorageProgress | undefined>(initial);
  const [stopping, setStopping] = useState(false), [error, setError] = useState('');
  const [elapsed, setElapsed] = useState(0);
  const pauseLocation = useRef<string | undefined>(undefined);
  const cancellable = job !== 'locations' && job !== 'saving' && job !== 'verifying';
  useEffect(() => {
    if (!cancellable) return;
    const started = performance.now();
    let done = false, timer: number;
    const poll = async () => {
      try {
        const next = await window.relay.invoke({ type: 'codexStorage.progress' });
        if (done) return;
        if (initial && (!next.automatic || next.operation !== initial.operation)) { finished?.(pauseLocation.current); return; }
        if (job === 'scanning') setElapsed(Math.floor((performance.now() - started) / 1000));
        setProgress(next.phase !== 'idle' && !!initial === !!next.automatic ? next : undefined);
      } catch (failure) {
        if (!done && initial) setError(errorMessage(failure));
      }
      if (!done) timer = window.setTimeout(poll, 500);
    };
    timer = window.setTimeout(poll, 300);
    return () => { done = true; clearTimeout(timer); };
  }, [cancellable, initial, job]);
  const stop = async () => {
    if (!progress?.operation || stopping) return;
    pauseLocation.current = initial?.location;
    setStopping(true); setError('');
    try { await window.relay.invoke({ type: 'codexStorage.cancel', operation: progress.operation }); }
    catch (failure) { setStopping(false); setError(errorMessage(failure)); }
  };
  return <div className="cs-sheet">
    <div className="cs-line" role="status">
      <h3>{progressTitle(job, progress)}</h3>
      {progress?.filesFound !== undefined && <strong>{t("찾은 파일 {0}개", [count(progress.filesFound)])}</strong>}
      {!!progress?.total && <strong>{count(progress.processed)} / {count(progress.total)}</strong>}
    </div>
    {progress?.total ? <progress aria-label={t("진행률")} value={progress.processed} max={progress.total}/>
      : <div className="cs-scanning" aria-hidden="true"/>}
    {cancellable && <div className="cs-line cs-stop">
      {(job === 'deleting' || initial) && <p>{t("중지해도 이미 삭제한 파일은 복구되지 않습니다.")}
        {job === 'deleting' && activeRule(source) && <> {t("이번 삭제를 중지해도 자동 삭제 예약은 유지됩니다.")}</>}</p>}
      {!progress?.operation && <small>{t("진행 상태를 확인한 뒤 중지할 수 있습니다.")}</small>}
      <Button icon={initial ? 'pause' : undefined} disabled={stopping || !progress?.operation} onClick={stop}>{stopping ? t("중지 요청됨") : initial ? t("자동 삭제 일시 중지") : t("중지")}</Button>
      {elapsed >= 3 && progress?.operation && <small>{t("{0}초 경과", [count(elapsed)])}</small>}
    </div>}
    {error && <p role="alert">{error}</p>}
    {initial && <p className="cs-note">{t("자동 삭제 작업이 진행 중입니다. 이 대화상자를 닫아도 계속됩니다.")} {closeBehavior()}</p>}
    {source && <Folder location={source} home={home}/>}
  </div>;
}

function errorMessage(failure: unknown) {
  return failure instanceof Error ? displayMessage(failure.message.replace(/^Error invoking remote method '[^']+': Error: /, ''))
    : t("처리하지 못했습니다. 다시 시도하세요.");
}

type Overlay =
  | { mode: 'review'; details: StorageReview; keys: string[]; days?: number }
  | { mode: 'release'; row: StorageEntry }
  | { mode: 'policy'; target: StorageLocation }
  | { mode: 'result'; skipped: StorageReview['skipped']; result?: StorageOutcome; failure?: string; schedule?: StorageLocation | null };

export function CodexStorage({ close, home }: { close: () => void; home: string }) {
  const dialog = useDialog(), locked = useRef(false);
  const mounted = useRef(false), heldScan = useRef<string | undefined>(undefined);
  const heldView = useRef<string | undefined>(undefined);
  const renewedAt = useRef(0);
  const dismiss = (view: string) => {
    void window.relay.invoke({ type: 'codexStorage.release', view }).catch(() => {});
  };
  const hold = (scan?: string) => {
    const previous = heldScan.current;
    heldScan.current = scan;
    if (previous && previous !== scan) void window.relay.invoke({ type: 'codexStorage.release', scan: previous }).catch(() => {});
  };
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (heldView.current) dismiss(heldView.current);
      else hold();
      heldView.current = heldScan.current = undefined;
    };
  }, []);
  const [locations, setLocations] = useState<StorageLocation[]>([]);
  const [inventory, setInventory] = useState<StorageScan>();
  const [automatic, setAutomatic] = useState<StorageProgress>();
  const [overlay, setOverlay] = useState<Overlay>();
  const [job, setJob] = useState<Job | undefined>('locations');
  const [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [listError, setListError] = useState(''), [unverified, setUnverified] = useState(false);
  const terminal = useMemo(() => inventory?.rows.find(row =>
    row.reason === 'terminal' || row.reason === 'terminal-check')?.reason, [inventory]);
  const help = terminalHelp(terminal);
  const location = inventory?.location ?? (overlay?.mode === 'policy' ? overlay.target : undefined);
  const title = job === 'deleting' ? t("수동 삭제 진행 중") :
    overlay?.mode === 'policy' ? t("자동 삭제 설정") : overlay?.mode === 'release' ? t("보존 해제") :
    overlay?.mode === 'review' ? t("삭제 검토") : overlay?.mode === 'result' ? t("삭제 결과") : t("Codex 대화 저장 공간");
  const nested = !!overlay && overlay.mode !== 'result';
  const closeLabel = nested ? title + ' · ' + t("취소") : t("닫기");

  const restore = useRef<Partial<Record<'list' | 'preview', () => void>>>({});
  function remember(panel: 'list' | 'preview') {
    const root = dialog.current, focus = document.activeElement;
    if (!root || !inventory || !(focus instanceof HTMLElement)) return;
    const selector = panel === 'list' ? '.cs-browser' : '.cs-preview';
    const trigger = !!focus.closest('.cs-source');
    const listTop = root.querySelector(selector + ' .cs-rows')?.scrollTop ?? 0;
    const top = root.scrollTop, offset = focus.getBoundingClientRect().top;
    restore.current[panel] = () => {
      const list = root.querySelector<HTMLElement>(selector + ' .cs-rows');
      if (list) list.scrollTop = listTop;
      const target = trigger ? root.querySelector<HTMLElement>('.cs-source .button') :
        focus.isConnected && !focus.matches(':disabled') && !focus.closest('.cs-actions') ? focus :
          list ?? root.querySelector<HTMLElement>(selector + ' input[type=search]');
      root.scrollTop = top;
      target?.focus({ preventScroll: true });
      if (target === focus) root.scrollTop += focus.getBoundingClientRect().top - offset;
      else if (target && !list) target.scrollIntoView({ block: 'nearest' });
      if (!target) root.querySelector<HTMLElement>('h2')?.focus();
    };
  }

  const expired = () => t("목록이 만료되었거나 저장소가 바뀌었습니다. 갱신이 끊긴 동안 예약된 자동 삭제가 실행되었을 수 있습니다. 다시 조회하세요.");
  const holdWarning = () => t("목록과 자동 검사 대기 상태를 확인하지 못했습니다. 예약된 자동 삭제가 실행될 수 있습니다.");
  const refreshFailed = (why: string) => t("다시 조회하지 못했습니다. 이전 결과를 표시합니다.") + ' ' + why;
  const checkHold = (scan?: string) =>
    window.relay.invoke({ type: 'codexStorage.touch', view: heldView.current, scan }).catch(() => undefined);

  // Releasing a still-open scan can let automatic deletion start before the user
  // has a chance to correct a failed protection change.
  async function recoverList(saved: StorageScan, message: string) {
    const [retained, readback] = await Promise.all([
      checkHold(saved.scan),
      window.relay.invoke({ type: 'codexStorage.locations' }).catch(() => undefined),
    ]);
    if (!mounted.current || heldScan.current !== saved.scan) return;
    setOverlay(undefined); setNotice(''); restore.current = {};
    if (readback) setLocations(readback.locations);
    const previous = saved.location, current = readback?.locations.find(item => item.id === previous.id);
    const description = [message, scheduleStatus(current, !!retained)].filter(Boolean).join(' · ');
    const pins = protectedThreads(readback?.locations ?? []);
    if (retained && current && saved.rows.every(row => row.pinLocked || row.kept === pins.has(row.key)) &&
        previous.rule?.revision === current.rule?.revision && previous.path === current.path &&
        previous.kind === current.kind && JSON.stringify(previous.accounts) === JSON.stringify(current.accounts)) {
      setUnverified(false);
      setListError(description);
      return;
    }
    setUnverified(!retained);
    if (retained === false) { hold(); setInventory(undefined); }
    setError(description + ' ' + (retained === false ? expired() : t("목록이나 설정을 다시 확인해야 합니다. 저장소를 다시 조회하세요.")));
  }

  async function readSchedule(target: StorageLocation) {
    const readback = await window.relay.invoke({ type: 'codexStorage.locations' }).catch(() => undefined);
    if (readback) setLocations(readback.locations);
    const current = readback?.locations.find(item => item.id === target.id);
    return { current, missing: !!readback && !current };
  }

  async function showResult(skipped: StorageReview['skipped'], result?: StorageOutcome, failure?: string) {
    let schedule: StorageLocation | null | undefined;
    if (inventory?.location.rule?.days) {
      // A manual batch can renew the rule revision even when some files were skipped.
      setJob('verifying');
      schedule = (await readSchedule(inventory.location)).current ?? null;
    }
    setOverlay({ mode: 'result', result, skipped, failure, schedule });
  }

  async function run(task: Job, action: () => Promise<void>) {
    if (locked.current) return;
    if (!overlay && (task === 'saving' || task === 'checking')) remember('list');
    locked.current = true;
    setError(''); setListError(''); setNotice(''); setJob(task);
    try { await action(); }
    catch (failure) {
      if (task === 'saving' && overlay?.mode === 'result' && overlay.schedule) {
        setJob('verifying');
        const { current } = await readSchedule(overlay.schedule);
        setOverlay({ ...overlay, schedule: current ?? null });
        setError(errorMessage(failure));
        return;
      }
      if (inventory && (task === 'saving' || task === 'checking')) {
        await recoverList(inventory, errorMessage(failure));
        return;
      }
      if (task === 'saving' && overlay?.mode === 'policy') {
        // A schedule can be turned off from the location list without opening a scan.
        setJob('verifying');
        const { current, missing } = await readSchedule(overlay.target);
        const status = missing ? t("이전 저장 위치가 목록에 없습니다. 현재 위치의 자동 삭제 설정을 확인하세요.") : scheduleStatus(current);
        setOverlay(undefined);
        setError([errorMessage(failure), displayPath(overlay.target.path, home), status].join(' · '));
        return;
      }
      if (task === 'deleting' && overlay?.mode === 'review') {
        await showResult(overlay.details.skipped, undefined, errorMessage(failure));
        return;
      }
      if (task === 'locations') {
        setLocations([]);
        if (overlay?.mode === 'result') setOverlay({ ...overlay, schedule: null });
      }
      if (overlay?.mode === 'result') return setError(refreshFailed(errorMessage(failure)));
      setError(task === 'locations' ? errorMessage(failure) + ' · ' + scheduleStatus() : errorMessage(failure));
      hold(); setOverlay(undefined); setInventory(undefined);
    } finally { locked.current = false; setJob(undefined); }
  }

  const openLocations = (afterExpiry: boolean, pauseLocation?: string) => run('locations', async () => {
    setAutomatic(undefined);
    const { view, locations: opening } = await window.relay.invoke({ type: 'codexStorage.locations', open: true });
    if (!view) throw new Error(expired());
    if (!mounted.current) return dismiss(view);
    heldView.current = view;
    renewedAt.current = Date.now();
    setUnverified(false);
    hold();
    // The open view blocks new runs. An existing run can replace its provisional
    // uncertain receipt between opening the dialog and reporting idle.
    const status = await window.relay.invoke({ type: 'codexStorage.progress' });
    if (!mounted.current || heldView.current !== view) return;
    let locations = opening;
    if (status.automatic && status.operation) setAutomatic(status);
    else if (opening.some(item => item.rule?.last?.status === 'uncertain')) {
      if (status.phase !== 'idle') throw new Error(t("대화 저장 공간을 확인하고 있습니다. 완료 후 다시 시도하세요."));
      locations = (await window.relay.invoke({ type: 'codexStorage.locations' })).locations;
      if (!mounted.current || heldView.current !== view) return;
    }
    setLocations(locations);
    if (!afterExpiry || overlay?.mode !== 'result') { setInventory(undefined); setOverlay(undefined); }
    else {
      const current = locations.find(item => item.id === inventory?.location.id);
      if (overlay.schedule !== undefined || inventory?.location.rule?.days || current?.rule?.days)
        setOverlay({ ...overlay, schedule: current ?? null });
    }
    if (afterExpiry) setError(expired());
    if (pauseLocation) {
      const current = locations.find(item => item.id === pauseLocation);
      if (!current || activeRule(current))
        setError(scheduleStatus(current));
    }
  });
  const load = () => openLocations(false);
  useEffect(() => {
    let active = true;
    queueMicrotask(() => { if (active) void load(); });
    return () => { active = false; };
  }, []);

  const renewal = useRef(0);
  async function verifyHold() {
    const view = heldView.current, scan = heldScan.current;
    if (!view) return;
    const attempt = ++renewal.current;
    const receipt = overlay?.mode === 'result';
    const current = await checkHold(receipt ? undefined : scan);
    if (attempt !== renewal.current || locked.current || heldView.current !== view || heldScan.current !== scan) return;
    if (current) { renewedAt.current = Date.now(); setUnverified(false); return; }
    // Consent cannot survive an interruption. Keep the selection mounted only
    // while the same catalogue can still be verified.
    setUnverified(true); setNotice('');
    if (!receipt) setOverlay(undefined);
    if (current === false) {
      heldView.current = undefined;
      if (!receipt) setInventory(undefined);
      await openLocations(true);
    } else {
      const status = await window.relay.invoke({ type: 'codexStorage.progress' }).catch(() => undefined);
      if (attempt === renewal.current && !locked.current && heldView.current === view && status?.automatic && status.operation)
        setAutomatic(status);
    }
  }
  useEffect(() => {
    const interval = 10 * 60_000;
    const timer = window.setInterval(verifyHold, interval);
    const wake = () => {
      if (!document.hidden && Date.now() - renewedAt.current >= interval) void verifyHold();
    };
    window.addEventListener('focus', wake);
    document.addEventListener('visibilitychange', wake);
    return () => {
      ++renewal.current;
      clearInterval(timer);
      window.removeEventListener('focus', wake);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [overlay?.mode === 'result']);

  const scan = (target: StorageLocation, showRule = false) => run('scanning', async () => {
    const next = await window.relay.invoke({ type: 'codexStorage.scan', location: target.id });
    hold(next.scan);
    if (!mounted.current) return hold();
    if (overlay?.mode === 'result' && next.issue) return setError(refreshFailed(issueText(next.issue) + (next.detail ? ' ' + displayMessage(next.detail) : '')));
    setUnverified(false); setInventory(next); setOverlay(showRule ? { mode: 'policy', target: next.location } : undefined);
  });
  const refresh = () => location && scan(location);
  const returnLocation = useRef<string | null>(null);
  const back = () => {
    if (!inventory && overlay?.mode === 'policy') returnLocation.current = overlay.target.id;
    setOverlay(undefined);
  };
  const closeOrBack = () => {
    if (locked.current) return;
    if (nested) back();
    else close();
  };
  const update = (next: StorageLocation[], target: StorageLocation, preview = false) => {
    const current = next.find(item => item.id === target.id);
    if (!current) throw new Error(t("저장 위치를 확인할 수 없습니다."));
    setLocations(next);
    if (!preview) back();
    if (inventory && inventory.location.id === current.id) {
      const kept = protectedThreads(next);
      setInventory({ ...inventory, location: current, rows: inventory.rows.map(row =>
        row.pinLocked || row.kept === kept.has(row.key) ? row : { ...row, kept: kept.has(row.key), reason: row.reason === 'kept' ? undefined : row.reason }) });
    }
    return current;
  };
  const keep = (keys: string[], value: boolean) => inventory && run('saving', async () => {
    const target = inventory.location;
    const preview = overlay?.mode === 'policy';
    if (preview) remember('preview');
    const result = await window.relay.invoke({ type: 'codexStorage.keep', scan: inventory.scan,
      expected: target.rule?.revision ?? null, keys, keep: value });
    update(result.locations, target, preview);
    const kept = protectedThreads(result.locations);
    if (!keys.every(key => kept.has(key) === value)) throw new Error(t("보존 설정을 확인하지 못했습니다."));
    setNotice(value ? t("대화 {0}개를 보존했습니다.", [count(keys.length)]) : t("보존을 해제했습니다."));
  });
  const policy = (target: StorageLocation, days: number | null, candidates?: number) => run('saving', async () => {
    const result = await window.relay.invoke({ type: 'codexStorage.policy', location: target.id, expected: target.rule?.revision ?? null, days });
    // An offline location disappears with its last rule. Only a successful
    // reply for that exact revision can confirm the change without a row.
    const current = result.locations.find(item => item.id === target.id);
    const removed = !current && days === null && target.kind === 'unavailable' && target.rule?.kept.length === 0;
    if (overlay?.mode === 'result') {
      if (!current && !removed || current?.rule?.days) throw new Error(t("자동 삭제 설정을 확인하지 못했습니다."));
      setLocations(result.locations);
      setOverlay({ ...overlay, schedule: current ?? { ...target, rule: undefined } });
      return;
    }
    if (removed) {
      setLocations(result.locations); back(); setNotice(t("자동 삭제 꺼짐")); return;
    }
    const saved = update(result.locations, target);
    if ((saved.rule?.days ?? null) !== days || pausedRule(saved)) throw new Error(t("자동 삭제 설정을 확인하지 못했습니다."));
    setNotice(days && candidates !== undefined
      ? [ruleName(saved), displayPath(saved.path, home), ruleScope(candidates), firstCheck()].join(' · ')
      : ruleName(saved));
  });
  const review = (keys: string[], days?: number) => inventory && run('checking', async () => {
    const details = await window.relay.invoke({ type: 'codexStorage.review', scan: inventory.scan, keys, days });
    const selected = new Set(keys);
    if (!details.keys.every(key => selected.delete(key)) || !details.skipped.every(item => selected.delete(item.key)) || selected.size)
      throw new Error(t("삭제할 대화를 확인하지 못했습니다. 다시 조회하세요."));
    setOverlay({ mode: 'review', details, keys, days });
  });
  const remove = ({ ticket, skipped }: StorageReview) => run('deleting', async () => {
    const result = await window.relay.invoke({ type: 'codexStorage.delete', ticket });
    heldScan.current = undefined;
    await showResult(skipped, result);
  });

  useLayoutEffect(() => {
    const root = dialog.current;
    if (!root) return;
    if (!inventory || inventory.scan !== heldScan.current) restore.current = {};
    if (!job && !overlay && returnLocation.current) {
      const row = root.querySelector<HTMLElement>(`.cs-locations [data-location="${CSS.escape(returnLocation.current)}"]`);
      returnLocation.current = null;
      // Turning off a rule removes its button. The location still opens the same folder.
      const target = row?.querySelector<HTMLButtonElement>('.button:enabled') ?? row?.querySelector<HTMLButtonElement>('.cs-target:enabled');
      if (target) { target.focus(); return; }
    }
    const alert = root.querySelector<HTMLElement>('.cs-recovery');
    if (alert && !job) {
      root.scrollTop = 0;
      alert.focus({ preventScroll: true });
      return;
    }
    const panel = !overlay ? 'list' : overlay.mode === 'policy' ? 'preview' : undefined;
    if (!job && panel && restore.current[panel]) {
      restore.current[panel]();
      delete restore.current[panel];
      return;
    }
    root.scrollTop = 0;
    root.querySelector<HTMLElement>('h2')?.focus({ preventScroll: true });
  }, [job, overlay, inventory, listError, error, unverified]);

  const receipt = overlay?.mode === 'result' ? overlay : undefined;
  const result = receipt?.result;
  const uncertain = !result || result.status === 'uncertain';
  // While automatic deletion runs, its provisional receipt is not a pause.
  const schedule = automatic || unverified ? undefined : receipt?.schedule;
  const scheduledHere = activeRule(location) && schedule === undefined;
  const scheduledElsewhere = locations.some(item => item.id !== location?.id && activeRule(item));
  const otherChecks = t("다른 위치의 자동 검사도 이 창을 닫거나 30분간 창 상태를 확인하지 못하면 재개됩니다.");
  const scheduleNote = overlay?.mode === 'review'
    ? [scheduledHere && scheduleStatus(location), scheduledElsewhere && otherChecks].filter(Boolean).join(' ')
    : location && !scheduledHere ? otherChecks : waiting();
  const activeSchedule = activeRule(schedule) ? schedule : undefined;
  const showWarning = !!result?.receiptSpaceError || !!result?.detail || uncertain || !!error || unverified || !!activeSchedule || schedule === null;
  return <dialog ref={dialog} className="codex-storage" aria-labelledby="cs-title" onCancel={event => { event.preventDefault(); closeOrBack(); }}
    onMouseDown={event => { if (event.detail > 1 && event.target === event.currentTarget) event.preventDefault(); }}
    onClick={event => { if (!job && !locked.current && event.detail <= 1 && event.target === event.currentTarget) closeOrBack(); }}
    onClickCapture={event => {
      // Saving can move a different row or a confirmation under the second click.
      const target = event.target;
      if (event.detail > 1 && target instanceof Element && target.closest('button, .checkbox-field') && !target.closest('.account-pages')) {
        event.preventDefault();
        event.stopPropagation();
      }
    }}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === 'Escape') {
        // Let the search field clear itself without dismissing the storage hold.
        if (!event.repeat && event.target instanceof HTMLInputElement && event.target.type === 'search' && event.target.value) return;
        // A second native cancel can be non-cancelable after backing out of a review.
        event.preventDefault();
        if (!event.repeat) closeOrBack();
        return;
      }
      if (event.key === 'Enter' && event.repeat) event.preventDefault();
      if (!job && inventory && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
        const search = !overlay ? '.cs-browser input[type=search]' : overlay.mode === 'policy' ? '.cs-preview[open] input[type=search]' : '';
        if (search) { event.preventDefault(); dialog.current?.querySelector<HTMLInputElement>(search)?.select(); }
      }
    }}>
    <div className="cs-body">
      <div className="cs-heading">
        <h2 id="cs-title" data-initial-focus tabIndex={-1}><Icon name="database"/>{title}</h2>
        <button type="button" className="icon-button" aria-label={closeLabel} title={closeLabel} onClick={closeOrBack} disabled={!!job}><Icon name="close"/></button>
      </div>
      {job && <Progress key={job} job={job} home={home} source={job === 'deleting' ? location : undefined}/>}
      {!job && automatic && <Progress initial={automatic} finished={pauseLocation => openLocations(!!receipt, pauseLocation)} home={home} source={locations.find(item => item.id === automatic.location)}/>}
      {!job && !automatic && error && !receipt && <div className="cs-sheet"><p className="cs-alert cs-recovery" role="alert" tabIndex={-1}><Icon name="alert"/><span>{error} {unverified && holdWarning()}</span></p>
        <div className="cs-actions">
          <Button icon="refresh" onClick={load}>{t("저장 위치 다시 조회")}</Button>
          {inventory && !unverified && <Button icon="refresh" onClick={refresh}>{t("다시 조회")}</Button>}
        </div></div>}
      {!job && !automatic && !error && !overlay && (listError || unverified) && <div className="cs-line">
        <p className="cs-alert cs-recovery" role="alert" tabIndex={-1}>
          <Icon name="alert"/><span>{[listError, unverified && holdWarning()].filter(Boolean).join(' ')}</span>
        </p>
        {unverified ? <>
          <Button small icon="refresh" onClick={verifyHold}>{t("대기 상태 다시 확인")}</Button>
          <Button small icon="refresh" onClick={load}>{t("저장 위치 다시 조회")}</Button>
        </> : <Button small icon="refresh" onClick={refresh}>{t("다시 조회")}</Button>}
      </div>}
      {!!notice && <p className="cs-note" role="status">{notice}</p>}
      {!job && !error && !unverified && !automatic && !location && <>
        <p>{t("조회할 위치를 선택하세요. 일반·보관 대화를 함께 표시하며 대화 본문은 표시하지 않습니다.")} {t("SwapDesk에는 Claude 대화를 정리하는 기능이 없습니다.")}</p>
        <div className="cs-locations">{locations.map(target => <div key={target.id} className="cs-line" data-location={target.id}>
          <button className="cs-target" disabled={target.kind === 'unavailable'} title={target.kind === 'unavailable' ? t("저장 위치를 확인할 수 없습니다.") : undefined} onClick={() => scan(target)}>
            <Icon name="folder"/><Folder location={target} home={home}/>{!target.rule?.days && <small>{ruleName(target)}</small>}<Icon name="chevron"/>
          </button>
          {!!target.rule?.days && <Button small icon="settings" onClick={() => setOverlay({ mode: 'policy', target })}>{ruleName(target)}</Button>}
        </div>)}</div>
        {!locations.length && <p role="status">{t("조회할 저장소가 없습니다.")}</p>}
        <div className="cs-actions"><Button icon="refresh" onClick={load}>{t("새로고침")}</Button></div>
      </>}
      {!job && ((!error && !unverified) || receipt) && location && <div className="cs-line cs-source">
        <Folder location={location} home={home}/>
        {!overlay && <>
          {location.manualOnly ? <small>{ruleName(location)}</small> : <Button small icon="settings" onClick={() => { remember('list'); setNotice(''); setOverlay({ mode: 'policy', target: location }); }}>{ruleName(location)}</Button>}
          <Button small icon="folder" onClick={load}>{t("위치 변경")}</Button>
          {help ? <div className="cs-line cs-terminal">
            <small id="cs-terminal-help">{help}</small>
            <Button small icon="refresh" aria-describedby="cs-terminal-help" onClick={refresh}>{t("새로고침")}</Button>
          </div> : <button className="icon-button" aria-label={t("새로고침")} title={t("새로고침")} onClick={refresh}><Icon name="refresh"/></button>}
        </>}
      </div>}
      {!job && !error && !unverified && !automatic && (!overlay || receipt || overlay.mode === 'review') && (scheduledHere || scheduledElsewhere) &&
        <small>{scheduleNote}</small>}
      {inventory && !error && !receipt && <div className="cs-browser" hidden={!!job || !!overlay || unverified}>
        <Browser key={inventory.scan} inventory={inventory} home={home} review={review}
          keep={keys => keep(keys, true)} release={row => { remember('list'); setOverlay({ mode: 'release', row }); }}/>
      </div>}
      {overlay?.mode === 'policy' && location && <div hidden={!!job}>
        <Policy location={location} inventory={inventory} home={home} back={back} save={(days, candidates) => policy(location, days, candidates)}
          protect={key => keep([key], true)} inspect={() => scan(location, true)}/>
      </div>}
      {!job && overlay?.mode === 'release' && <div className="cs-sheet">
        <Owner row={overlay.row} home={home}/>
        <p>{t("이 Mac의 모든 위치에서 같은 대화의 보존을 해제합니다. 자동 삭제가 켜진 위치에서는 기간이 지난 대화가 다음 검사 때 삭제될 수 있습니다.")}</p>
        <div className="cs-actions"><Button onClick={back}>{t("취소")}</Button>
          <Button primary danger onClick={() => keep([overlay.row.key], false)}>{t("보존 해제")}</Button></div>
      </div>}
      {!job && overlay?.mode === 'review' && inventory && <Confirmation key={overlay.details.ticket} review={overlay.details} inventory={inventory} home={home} days={overlay.days} back={back}
        refresh={refresh} renew={() => review(overlay.keys, overlay.days)} remove={() => remove(overlay.details)}/>}
      {!job && receipt && inventory && <div className="cs-sheet">
        <div className="cs-line">
          <div>
            <h3 role="status" aria-describedby={result ? 'cs-count' : undefined}>{result?.receiptSpaceError === 'before' ? t("수동 삭제 시작 안 됨") :
              uncertain ? t("결과 미확인") : result.status === 'cancelled' ? t("수동 삭제 중지됨") :
              result.status === 'partial' || receipt.skipped.length ? t("일부 처리") : t("삭제 완료")}</h3>
            {result && <p id="cs-count">{uncertain ? t("확인된 삭제 {0}개", [count(result.deleted)]) :
              t("삭제 {0}개 · 건너뜀 {1}개", [count(result.deleted), count(result.skipped + receipt.skipped.length)])}</p>}
          </div>
          {activeSchedule && <Button aria-describedby="cs-disable"
            onClick={() => policy(activeSchedule, null)}>{t("자동 삭제 끄기")}</Button>}
        </div>
        {(showWarning || schedule) && <p className={showWarning ? 'cs-alert' : 'cs-note'} role={showWarning ? 'alert' : 'status'}>
          {showWarning && <Icon name="alert"/>}
          <span>{result?.receiptSpaceError && <>{result.receiptSpaceError === 'before'
            ? t("저장 공간이 부족해 삭제 전 기록 저장을 마치지 못했습니다. 공간을 확보하고 다시 조회하세요.")
            : t("저장 공간이 부족해 삭제 결과 기록을 마치지 못했습니다. 공간을 확보하고 남은 대화를 다시 조회하세요.")}<br/></>}
            {result?.omitted.some(row => row.reason === 'restored') ?
            t("대화 파일을 원래 위치에 복원했습니다. 다시 조회하고 Codex에서 대화를 열 수 있는지 확인하세요.") :
            uncertain && !result?.receiptSpaceError && t("삭제 결과를 확인할 수 없습니다. 재시도 전에 다시 조회하세요.")} {displayMessage(result?.detail)} {receipt.failure}
            {schedule !== undefined && <>{uncertain && <br/>}{schedule?.rule?.days && pausedRule(schedule)
              ? t("이 위치의 자동 삭제는 일시 중지 상태입니다. 남은 대화를 확인한 뒤 재개하세요.")
              : scheduleStatus(schedule ?? undefined)}</>}
            {error && <>{(uncertain || schedule !== undefined) && <br/>}{error}</>} {unverified && holdWarning()}
          </span>
        </p>}
        {activeSchedule && <small id="cs-disable">{t("끄면 자동 삭제 기간을 지우고 보존 목록은 유지합니다.")}</small>}
        {result && result.receiptSpaceError !== 'before' && (!uncertain || result.deleted > 0) && <>
          <h3>{uncertain ? t("삭제가 확인된 대화 파일 크기") : t("삭제한 대화 파일 크기")}</h3><Space {...result}/>
          <small>{allocationNote()}</small>
        </>}
        <Exclusions title={t("검토에서 제외")} items={receipt.skipped} inventory={inventory} home={home}/>
        {result && <Exclusions title={t("삭제 단계 상세")} items={result.omitted} inventory={inventory} home={home}/>}
        <div className="cs-actions"><Button onClick={close}>{t("닫기")}</Button>
          {!automatic && <Button icon="refresh" onClick={load}>{t("저장 위치 다시 조회")}</Button>}
          {!automatic && unverified && heldView.current && <Button icon="refresh" onClick={verifyHold}>{t("대기 상태 다시 확인")}</Button>}
          {!automatic && !unverified && <Button icon="refresh" primary onClick={refresh}>{t("다시 조회")}</Button>}</div>
      </div>}
    </div>
  </dialog>;
}
