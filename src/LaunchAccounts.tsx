import { useId, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent } from 'react';
import type { Account, Snapshot } from '../shared/types';
import { accountEmail, accountFolderHint, loginWorkspace } from '../shared/account-label';
import { quotaReading, codexMainWindow } from '../shared/usage-windows';
import { workStartReason } from '../shared/work-availability';
import { useAccountPages } from './AccountPages';
import { accountQuotas, basicLimits, LimitHint, Meter, shortLimitNote, type BasicLimits } from './AccountUsage';
import { Button } from './Button';
import { displayPath } from '../shared/display-path';
import { DistinctText, distinctFrom } from './DistinctText';
import { NoResults } from './Empty';
import { displayMessage, formatShortDateTime, t } from './i18n';
import { Icon, ProviderMark } from './icons';
import { Modal } from './Modal';

// A readback can disable a choice or replace the account picker as the list changes size.
export function useAccountChoiceFocus(fallback: () => HTMLElement | null) {
  const focused = useRef<Element | null>(null);
  const returning = useRef(false);
  const fallbackRef = useRef(fallback);
  fallbackRef.current = fallback;
  const restore = (fromDialogClose = false) => {
    const choice = focused.current;
    // Native dialog close can restore a connected trigger during React's commit without a focus event.
    if (returning.current && document.activeElement?.closest('dialog[open]')) {
      if (!choice?.isConnected) focused.current = null;
      return;
    }
    if (!choice && !returning.current) return;
    returning.current = false;
    if (choice?.isConnected && !choice.matches(':disabled')) return;
    focused.current = null;
    if (fromDialogClose || document.activeElement === choice || document.activeElement === document.body) fallbackRef.current()?.focus();
  };
  useLayoutEffect(() => restore());
  useLayoutEffect(() => {
    const onReturn = () => { if (returning.current) restore(true); };
    window.addEventListener('relay:dialog-return', onReturn);
    return () => window.removeEventListener('relay:dialog-return', onReturn);
  }, []);
  return (event: FocusEvent) => {
    if (event.type === 'focus') focused.current = event.target;
    else if (event.relatedTarget instanceof Element) {
      const next = event.relatedTarget.closest('dialog[open]');
      returning.current = !!next && next !== event.target.closest('dialog[open]');
      if (!returning.current) focused.current = null;
    }
  };
}

export function LaunchTarget({ account, accounts, label, compact }: { account?: Account; accounts: Account[]; label: string; compact?: boolean }) {
  const duplicate = account && label !== account.name;
  const service = account && (account.provider === 'claude' ? 'Claude Code' : 'Codex');
  const name = (account?.name ?? label).replace(/\s+/g, ' ');
  const folder = useMemo(() => account && (duplicate || name.length > 20)
    ? accountFolderHint(account, accounts) : undefined, [account, accounts, duplicate, name]);
  const from = useMemo(() => folder || duplicate && !compact ? undefined
    : distinctFrom(name, accounts.map(other => other.name.replace(/\s+/g, ' ')))
      ?? (!duplicate && name.length > 12 ? new Intl.Segmenter().segment(name).containing(name.length - 8)?.index : undefined),
  [name, accounts, duplicate, compact, folder]);
  return <span className="launch-target" title={service && !duplicate ? `${service} · ${name}` : label}>
    {service && (!compact || duplicate && !folder) && <span>{service} · </span>}
    <bdi><DistinctText text={name} from={from}/>{!compact && duplicate && account.email && ` · ${accountEmail(account, accounts)!.replace(/\s+/g, ' ')}`}</bdi>
    {folder && <span className="launch-folder"> <Icon key={account?.id} name="folder"/><code><bdi>{folder}</bdi></code></span>}
  </span>;
}

export function LaunchQuota({ account, now, listed }: { account: Account; now: number; listed?: boolean }) {
  const { short, weekly, fable, absent, status } = accountQuotas(account, now);
  if (!short && !weekly && !fable) {
    return <p className="launch-reading">{t("남은 한도 · {0}", [absent.weekly])}</p>;
  }
  return <div className="launch-quotas">
    {(short || account.provider === 'claude') && <Meter window={short} label={displayMessage(short?.label) || t("5시간")} labelNode={!short && !listed && <LimitHint label={t("5시간")} tip={shortLimitNote(account, now)}/>} now={now} absent={absent.short} status={status}/>}
    <Meter window={weekly} label={displayMessage(weekly?.label) || t("주간")} now={now} absent={absent.weekly} status={status}/>
    {fable && <Meter window={fable} label="Fable" now={now} status={status}/>}
  </div>;
}

const given = ({ short, weekly }: BasicLimits) => [short, weekly].filter(window => !!window);

export function rankLaunchAccounts(accounts: Account[], now: number, cli?: Snapshot['cli']) {
  const ranked: { account: Account; used: number }[] = [], rest: Account[] = [];
  for (const account of accounts) {
    const limits = workStartReason(account, cli) ? undefined : basicLimits(account, now);
    if (limits) ranked.push({ account, used: limits.used });
    else rest.push(account);
  }
  ranked.sort((a, b) => a.used - b.used);
  return { count: ranked.length, accounts: ranked.map(entry => entry.account).concat(rest) };
}

// Codex plans have limits of different lengths. Those of Claude always have the same ones.
function comparablePeriods(limits: BasicLimits) {
  const minutes = given(limits).map(window => codexMainWindow(window)?.minutes);
  return minutes.includes(undefined) || new Set(minutes).size < minutes.length ? undefined : minutes.join();
}

export function launchAlternatives(selected: Account, accounts: Account[], now: number, cli: Snapshot['cli'], busy: (id: string) => boolean) {
  const read = (account: Account) => {
    if (account.pendingRedemption || ['manual', 'none'].includes(account.usage.source) || busy(account.id) || workStartReason(account, cli)) return;
    const limits = basicLimits(account, now);
    if (limits && limits.used <= 100 && given(limits).every(window => window.resetsAt !== null && window.usedPercent >= 0)) return limits;
  };
  const current = read(selected);
  if (!current || current.used < 80) return;
  const periods = selected.provider === 'codex' ? comparablePeriods(current) : '';
  if (periods === undefined) return;
  const workspace = loginWorkspace(selected);
  const peers: Account[] = [];
  let best: BasicLimits & { account: Account } | undefined;
  for (const account of accounts) {
    if (account.id === selected.id || account.provider !== selected.provider) continue;
    const other = loginWorkspace(account);
    if (account.identity === selected.identity && !(workspace && other && workspace !== other)) continue;
    const limits = read(account);
    if (!limits || limits.used >= 80 || periods && comparablePeriods(limits) !== periods) continue;
    peers.push(account);
    if (!best || limits.used < best.used) best = { ...limits, account };
  }
  if (best) return { current, best, peers };
}

export function remainingLimits(limits: BasicLimits) {
  return given(limits).map(w => t("{0} {1} 남음", [displayMessage(w.label), quotaReading(w.usedPercent).percent])).join(' · ');
}

type Props = {
  accounts: Account[];
  labels: ReadonlyMap<string, string>;
  cli: Snapshot['cli'];
  now: number;
  current: string;
  alternatives?: { selected?: Account; limits?: BasicLimits };
  home: string;
  visible?: boolean;
  cancel: () => void;
  choose: (id: string) => void;
};

export function LaunchAccounts({ accounts, labels, cli, now, current, alternatives, home, visible, cancel, choose }: Props) {
  const [query, setQuery] = useState('');
  const [byBalance, setByBalance] = useState(!!alternatives);
  const comparingPeers = !!alternatives;
  const profile = alternatives?.selected, currentLabel = labels.get(current);
  const currentName = profile && profile.name !== currentLabel ? `${displayPath(profile.directory, home)} · ${profile.name}` : currentLabel;
  const checked = (account: Account) => comparingPeers && account.usage.updatedAt != null &&
    t("{0} 조회", [formatShortDateTime(account.usage.updatedAt)]);
  const search = useRef<HTMLInputElement>(null);
  const rememberChoice = useAccountChoiceFocus(() => search.current);
  const rowId = useId();
  const term = query.normalize('NFKC').trim().toLocaleLowerCase();
  const matches = useMemo(() => term ? accounts.filter(account => {
    const provider = account.provider === 'claude' ? 'Claude Code' : 'Codex';
    const folder = displayPath(account.directory, home);
    const label = labels.get(account.id) ?? account.name;
    return `${account.name} ${account.email ?? ''} ${provider} ${folder} ${account.directory} ${label}`
      .normalize('NFKC').toLocaleLowerCase().includes(term);
  }) : accounts, [accounts, term, labels, home]);
  const comparison = useMemo(() => byBalance ? rankLaunchAccounts(matches, now, cli) : null,
    [byBalance, matches, now, cli]);
  const { groups, pager, scroll } = useAccountPages([{ key: 'matches', accounts: comparison?.accounts ?? matches }],
    `${byBalance}:${term}`, term || byBalance ? undefined : current);
  useLayoutEffect(() => {
    if (!term && !byBalance) scroll.current?.querySelector('[data-selected]')?.scrollIntoView({ block: 'nearest' });
  }, [current, term, byBalance]);
  // A quota refresh can move a focused choice to the other end of the ranking.
  // Follow keyboard focus only while the user keeps that choice in view.
  const visibleChoice = useRef<HTMLElement | null>(null);
  function inResults(target: HTMLElement) {
    const list = scroll.current?.getBoundingClientRect();
    const button = target.getBoundingClientRect();
    return list && button.top >= list.top && button.bottom <= list.bottom;
  }
  function trackChoice() {
    const active = document.activeElement;
    visibleChoice.current = active instanceof HTMLElement && active.matches('button:focus-visible') &&
      scroll.current?.contains(active) && inResults(active) ? active : null;
  }
  useLayoutEffect(() => {
    const target = visibleChoice.current;
    if (target && target === document.activeElement && target.matches(':focus-visible') && !inResults(target)) {
      const center = { block: 'center', inline: 'nearest', container: 'nearest' } as const;
      target.scrollIntoView(center);
    }
  }, [comparison, matches]);
  const move = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
    const options = Array.from(scroll.current?.querySelectorAll<HTMLButtonElement>('button:enabled') ?? []);
    const index = options.findIndex(item => item === event.target);
    if (index < 0 && event.target !== search.current) return;
    event.preventDefault();
    const next = index + (event.key === 'ArrowDown' ? 1 : -1);
    if (next < 0) search.current?.focus();
    else options[next]?.focus();
  };
  return <Modal wide visible={visible} title={alternatives ? t("다른 계정의 남은 한도 비교") : t("계정 비교")} description={t("이 작업에 사용할 계정을 고르세요. 터미널 기본 계정은 바뀌지 않습니다.")} close={cancel}>
    <div className="launch-compare" onFocus={rememberChoice} onKeyDown={move}>
      <div className="filter-bar">
        <label className="search-input"><Icon name="search"/>
          <input ref={search} data-initial-focus type="search" aria-label={t("계정 검색")} placeholder={t("이름, 이메일, 서비스, 폴더 검색")}
            value={query} onChange={event => setQuery(event.target.value)}/>
        </label>
        <Button type="button" className="launch-rank" icon={byBalance ? 'check' : 'sort'} aria-pressed={byBalance}
          onClick={() => setByBalance(value => !value)}>{t("남은 한도 많은 순")}</Button>
        {pager}
      </div>
      {alternatives && matches.length > 0 ? <p role="status" className="launch-reading">
        {t("같은 서비스에서 제공된 기본 한도가 모두 20% 넘게 남은 계정입니다. 요금제마다 총량이 다르며 모델별 한도는 제외합니다.")}
      </p> : comparison && matches.length > 0 && <p role="status" className="launch-reading">
        {comparison.count
          ? t("비교 대상 {0}개 · 제공된 기본 한도 중 가장 적게 남은 비율로 정렬합니다(80%와 30%가 남으면 30%). 모델별 한도는 제외합니다.", [comparison.count])
          : t("기본 한도를 확인한 실행 가능 계정이 없어 기존 순서를 유지합니다.")}
      </p>}
      <div className="launch-results" ref={scroll} onFocus={trackChoice} onScroll={trackChoice}>
        {!matches.length && (alternatives && !accounts.length
          ? <p className="form-help" role="status">{t("지금 남은 한도를 비교할 수 있는 다른 계정이 없습니다. 취소하면 작업명과 폴더를 유지한 채 돌아갑니다.")}</p>
          : <NoResults showAll={() => { setQuery(''); search.current?.focus(); }}><span role="status">{t("검색 결과가 없습니다.")}</span></NoResults>)}
        {groups[0]?.accounts.map(account => {
          const selected = account.id === current;
          const label = labels.get(account.id) ?? account.name;
          const provider = account.provider === 'claude' ? 'Claude Code' : 'Codex';
          const reason = workStartReason(account, cli);
          const info = `${rowId}-${account.id}`;
          const login = [accountEmail(account, profile ? [...accounts, profile] : accounts) ?? provider, alternatives && account.plan, checked(account)].filter(Boolean).join(' · ');
          return <div className="launch-option" key={account.id} data-selected={selected || undefined}>
            <div className="launch-identity"><ProviderMark id={`${info}-service`} provider={account.provider}/>
              <span><strong>{account.name}</strong><span id={`${info}-provider`} title={alternatives ? undefined : login}>{login}</span>
                <code id={`${info}-folder`}>{displayPath(account.directory, home)}</code>
              </span>
            </div>
            <div className="launch-limits" id={info}>{reason ? <p className="launch-reading">{displayMessage(reason)}</p> : <LaunchQuota listed account={account} now={now}/>}</div>
            <Button type="button" small icon={selected ? 'check' : undefined} disabled={!!reason}
              aria-pressed={selected} aria-label={t("{0} 작업 계정 선택", [label])}
              aria-describedby={`${alternatives || label === account.name ? `${info}-service ${info}-provider ` : ''}${info}-folder ${info}${alternatives?.limits ? ' ' + rowId : ''}`}
              onClick={() => choose(account.id)}>{selected ? t("선택됨") : t("선택")}</Button>
          </div>;
        })}
      </div>
      <div className="modal-actions">
        {currentLabel && <span className="launch-current" id={rowId} title={currentLabel}>
          <span>{t("선택됨")} · {currentName}</span>
          {profile && alternatives?.limits && <span>
            {[profile.plan, checked(profile), remainingLimits(alternatives.limits)].filter(Boolean).join(' · ')}
          </span>}
        </span>}
        <Button type="button" onClick={cancel}>{t("취소")}</Button>
      </div>
    </div>
  </Modal>;
}
