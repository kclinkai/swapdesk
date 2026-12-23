import { displayPath } from '../shared/display-path';
import { memo, useMemo, useState } from 'react';
import type { Account, Command, Snapshot } from '../shared/types';
import { accountEmail, accountLabels } from '../shared/account-label';
import { usageStatus, visibleUsageWindows } from '../shared/usage-status';
import { codexAccessBlockReason } from '../shared/codex-access';
import { workStartReason } from '../shared/work-availability';
import { accountQuotas, authLabel, basicLimits, FableHint, LimitHint, Meter, shortLimitNote, startSummary, useNow } from './AccountUsage';
import { useAccountPages } from './AccountPages';
import { DistinctText, distinctFrom } from './DistinctText';
import { Button } from './Button';
import { resetCredits } from '../shared/reset-credits';
import { terminalAccountSelection } from './dashboard-model';
import { defaultLoginCommand } from './default-login';
import { Icon, ProviderMark } from './icons';
import { cachedCollator, cachedDateFormat, formatShortDateTime, t, displayMessage, useLocale } from './i18n';

export type AccountCardSort = 'default' | 'name' | 'quota' | 'service';

function renewalBadge(renewalAt: number | null, now: number): { label: string; tone: 'muted' | 'warning' | 'danger'; title: string } | null {
  if (renewalAt === null || !Number.isFinite(renewalAt)) return null;
  const target = new Date(renewalAt);
  if (Number.isNaN(target.getTime())) return null;
  const today = new Date(now);
  const targetDay = Date.UTC(target.getFullYear(), target.getMonth(), target.getDate());
  const todayDay = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  const diff = Math.round((targetDay - todayDay) / 86_400_000);
  const formatted = cachedDateFormat({ year: 'numeric', month: 'short', day: 'numeric' }).format(target);
  if (diff < 0) return { label: t("갱신일 지남"), tone: 'danger', title: formatted };
  if (diff === 0) return { label: t("오늘 갱신"), tone: 'warning', title: formatted };
  return { label: t("D-{0}", [diff]), tone: diff <= 7 ? 'warning' : 'muted', title: formatted };
}

type Props = {
  accounts: Account[];
  filters: string;
  sort?: AccountCardSort;
  rememberSettings: React.FocusEventHandler<HTMLButtonElement>;
  state: Snapshot;
  now?: number;
  onboardingId: string | null;
  managedReason?: string;
  busyAccount: (id: string) => boolean;
  details: (id: string, focusSection?: 'usage' | 'schedule') => void;
  launch: (id: string) => void;
  switchTo: (id: string) => void;
  select?: (account: Account) => void;
  fire: (command: Command, success?: string) => void;
  refresh: (id: string) => Promise<Snapshot | undefined>;
};

export const AccountCards = memo(function AccountCards({ accounts, filters, sort: sortProp, rememberSettings, state, now: explicitNow, onboardingId, managedReason, busyAccount, details, launch, switchTo, select, fire, refresh }: Props) {
  useLocale();
  const now = useNow(explicitNow);
  const [localSort, setLocalSort] = useState<AccountCardSort>('default');
  const sort = sortProp ?? localSort;
  const [request, setRequest] = useState<{ id: string; checkedAt?: number }>();
  async function checkUsage(account: Account) {
    const pending = { id: account.id };
    setRequest(pending);
    const result = await refresh(account.id);
    const after = result?.accounts.find(a => a.id === account.id);
    const checkedAt = after?.usage.updatedAt;
    const receipt = after && checkedAt && checkedAt > (account.usage.updatedAt ?? 0)
      && usageStatus(after) === 'ready'
      ? { id: account.id, checkedAt } : undefined;
    setRequest(current => current === pending ? receipt : current);
  }
  const sortedAccounts = useMemo(() => {
    if (sort === 'default') return accounts;
    const collator = cachedCollator({ numeric: true });
    if (sort === 'name') {
      return accounts.slice().sort((a, b) => collator.compare(a.name, b.name) || a.provider.localeCompare(b.provider));
    }
    if (sort === 'service') {
      return accounts.slice().sort((a, b) => a.provider.localeCompare(b.provider) || collator.compare(a.name, b.name));
    }
    const used = new Map<string, number>();
    for (const account of accounts) used.set(account.id, basicLimits(account, now)?.used ?? Infinity);
    return accounts.slice().sort((a, b) => {
      const left = used.get(a.id)!, right = used.get(b.id)!;
      return left === right ? collator.compare(a.name, b.name) : left - right;
    });
  }, [accounts, sort, now]);
  const labels = useMemo(() => accountLabels(state.accounts), [state.accounts]);
  const names = useMemo(() => state.accounts.map(account => account.name), [state.accounts]);
  const { groups, pager, pagerBelow, scroll } = useAccountPages([{ key: "", accounts: sortedAccounts }], `${filters}:${sort}`, onboardingId);
  const refreshing = useMemo(() => new Set(state.refreshingAccountIds), [state.refreshingAccountIds]);
  return <div className="account-list" ref={scroll}>
    {(sortProp === undefined ? accounts.length > 1 || pager : !!pager) && <div className="account-list-bar">
      {sortProp === undefined && accounts.length > 1 && <label className="account-sort-control"><span>{t("정렬")}</span>
        <select aria-label={t("계정 정렬")} value={sort} onChange={event => setLocalSort(event.target.value as AccountCardSort)}>
          <option value="default">{t("기본순")}</option>
          <option value="name">{t("이름순")}</option>
          <option value="quota">{t("잔여량 많은 순")}</option>
          <option value="service">{t("서비스별")}</option>
        </select>
      </label>}
      {pager}
    </div>}
    <div className="account-grid">{groups[0]?.accounts.map(account => {
      const { id, name, provider, schedule } = account;
      const label = labels.get(id) ?? name;
      const selection = terminalAccountSelection(account, state.active, state.terminalIntegration);
      const active = selection === 'selected', connected = account.auth === 'connected';
      const busy = busyAccount(id);
      const disabled = !!managedReason || busy;
      const reason = managedReason || displayMessage(workStartReason(account, state.cli));
      const accessReason = codexAccessBlockReason(account);
      const switchReason = managedReason
        || (!state.cli[provider].available ? displayMessage(state.cli[provider].reason) || t("CLI 실행 파일을 찾지 못했습니다.") : undefined)
        || (!account.subscription ? t("구독 확인이 필요합니다.") : undefined)
        || (accessReason ? displayMessage(accessReason) : undefined);
      const switchHint = switchReason || t("다른 계정에서 실행 중인 작업을 이 계정으로 옮깁니다."), selectHint = reason || t("터미널 연동에 사용할 계정 선택");
      const loginBusy = busy || !account.owned && refreshing.has(id);
      // The same action repeats on every card, so its description names the account.
      const about = (...notes: (string | undefined)[]) => [label, ...notes].filter(Boolean).join(' · ');
      const loginHint = !connected && (account.owned ? t("로그인 연결이 필요합니다.") : t("기본 계정은 원래 CLI에서 로그인합니다. 터미널에서 아래 명령으로 로그인한 뒤 ‘계정 상태 다시 확인’을 누르세요."));
      const loginCommand = !connected && !account.owned ? defaultLoginCommand(provider, state) : undefined;
      const problem = account.authError ?? account.usage.error;
      // The note above the actions already says that this account needs a sign-in.
      const issue = loginHint && problem === '로그인이 필요합니다.' ? '' : displayMessage(problem);
      const start = startSummary(account, now, state.cli);
      const startLabel = start ? t("자동 개시 {0}", [start.text ?? start.label]) : t("자동 개시 꺼짐");
      const checking = request?.id === id && request.checkedAt === undefined;
      const refreshed = request?.id === id && request.checkedAt === account.usage.updatedAt && usageStatus(account, now) === 'ready';
      const blocked = disabled || refreshing.has(id) || checking;
      const checked = refreshed && visibleUsageWindows(account, now).length > 0;
      const receipt = !refreshed ? undefined : checked ? t("사용량 확인 · {0}", [label]) : t("조회 완료 · 현재 사용량 미확인 · {0}", [label]);
      const { serverCount, manualCount } = resetCredits(account, now);
      const { short, weekly, fable, absent, fableOffered, status: quotaStatus } = accountQuotas(account, now);
      const path = displayPath(account.directory, state.home);
      const subtitle = accountEmail(account, state.accounts) ?? (provider === 'claude' ? 'Claude Code' : 'Codex');
      const renewal = renewalBadge(account.renewalAt, now);
      return <article key={id} aria-label={label} className={`account-card ${active ? 'is-active' : ''}`}>
        <div className="card-heading"><ProviderMark decorative={account.email == null || label !== name} provider={provider}/>
          <div className="account-identity">
            <h3 role="heading" aria-level={2} title={label}><button type="button" className="account-card-title" onClick={() => details(id)}><DistinctText text={name} from={distinctFrom(name, names)}/></button></h3><p title={subtitle}>{subtitle}</p>
            {label !== name && <p className="profile-folder">{path}</p>}
          </div>
          <button className="icon-button" aria-label={t("{0} 설정", [label])} title={t("{0} 설정", [label])} onFocus={rememberSettings} onBlur={rememberSettings} onClick={() => details(id)}><Icon name="settings"/></button>
        </div>
        <div className="card-tags">
          <span className={`tag ${connected ? 'success' : account.auth === 'error' ? 'danger' : 'muted'}`}>
            <Icon name={connected ? 'check' : account.auth === 'error' ? 'alert' : 'link'}/>{authLabel(account)}
          </span>
          {active ? <span className="tag accent">{t("CLI 기본 계정")}</span> : selection !== 'unselected' && <span className="tag muted">{t("저장된 선택")}{selection === 'inactive' && ' · ' + t("미적용")}</span>}
          {renewal && <span className={`tag ${renewal.tone}`} title={`${t("구독 갱신일 · 수동 기록")} · ${renewal.title}`}><Icon name="clock"/>{renewal.label}</span>}
          {account.plan && <span className="plan-tag">{account.plan}</span>}
        </div>
        {loginHint && <p className="card-connection-note"><Icon name="link"/><span>{loginHint}{loginCommand && <><br/><code>{loginCommand}</code></>}</span></p>}
        {connected && <div className="meters">
          {(provider === 'claude' || short) && <Meter window={short} label={displayMessage(short?.label) || t("5시간")} labelNode={!short && <LimitHint label={t("5시간")} tip={shortLimitNote(account, now)}/>} now={now} absent={absent.short} status={quotaStatus}/>}
          <Meter window={weekly} label={displayMessage(weekly?.label) || t("주간")} now={now} absent={absent.weekly} status={quotaStatus}/>
          {provider === 'claude' && <Meter window={fable} label="Fable" labelNode={<FableHint/>} labelTitle={t("Claude 일부 요금제에서 제공되는 추가 한도입니다.")} now={now} absent={absent.fable} status={fableOffered ? quotaStatus : 'unknown'}/>}
        </div>}
        {connected && !short && !weekly && account.usage.updatedAt !== null && <p className="form-help">{t("마지막 사용량 조회: ")}{formatShortDateTime(account.usage.updatedAt)}</p>}
        {connected && reason && reason !== issue && <p className="form-help">{reason}</p>}
        {issue && <p className="inline-error" role="status">{issue}</p>}
        <div className="card-meta">
          {start?.warning ? <button type="button" className="start-warning" aria-haspopup="dialog" onFocus={rememberSettings} onBlur={rememberSettings} onClick={() => details(id, 'schedule')}
            aria-label={`${startLabel} · ${t("{0} 자동 개시 설정", [label])}`} title={start.hint || displayMessage(schedule.error) || undefined}>
            <Icon name="alert"/>{startLabel}<Icon name="chevron"/>
          </button> : <span><Icon name="clock"/>{startLabel}</span>}
          <span><Icon name="ticket"/>{provider === 'claude' ? `${t("수동 메모")} ${t("{0}개", [manualCount])}`
            : account.pendingRedemption ? t("리셋권 결과 확인 필요 · 수동 {0}개", [manualCount])
            : serverCount === null ? t("서버 리셋권 확인 필요 · 수동 {0}개", [manualCount]) : t("서버 리셋권 {0}개 · 수동 메모 {1}개", [serverCount, manualCount])}</span>
          {connected && !active && select && <button type="button" className="text-button card-cli-select" disabled={disabled || !!reason}
            title={selectHint} aria-description={about(selectHint)} onClick={() => select(account)}>
            <Icon name="terminal"/>{t("CLI 기본 계정 선택")}
          </button>}
        </div>
        <div className="card-actions">
          {connected ? <>
            <Button small className="card-primary-action card-launch" icon="terminal" disabled={disabled || !!reason} title={reason || undefined} aria-description={about(reason)} onClick={() => launch(id)}>{t("새 작업")}</Button>
            <Button small icon="switch" onClick={() => switchTo(id)} disabled={disabled || !!switchReason} title={switchHint} aria-description={about(switchHint)}>{t("작업 가져오기")}</Button>
          </> : <>{loginCommand && <Button small icon="copy" aria-description={about(loginCommand)} onClick={() => fire({ type: 'clipboard.copy', text: loginCommand }, t("로그인 명령을 복사했습니다. 터미널에 붙여넣으세요."))}>{t("로그인 명령 복사")}</Button>}<Button small primary={!loginBusy} icon={loginBusy ? 'refresh' : 'link'} disabled={!!managedReason}
            aria-disabled={loginBusy || undefined} aria-busy={loginBusy} aria-description={about(loginHint || undefined, loginCommand)} title={managedReason}
            onKeyDown={e => { if (e.key === 'Enter' && e.repeat) e.preventDefault(); }}
            onClick={loginBusy ? undefined : () => fire({ type: account.owned ? 'account.login' : 'account.refresh', id })}>
            {account.owned ? t("로그인 연결") : t("계정 상태 다시 확인")}
          </Button></>}
          <button className={`icon-button refresh-button card-refresh-button${account.usage.error || account.authError ? ' attention' : ''}`} aria-label={t("{0} 사용량 새로고침", [label])} aria-description={receipt}
            aria-disabled={blocked} aria-busy={checking || refreshing.has(id)} data-checking={checking || undefined} data-checked={checked || undefined}
            title={managedReason || receipt || t("사용량 새로고침")}
            onBlur={() => setRequest(undefined)} onKeyDown={e => { if (e.key === 'Enter' && e.repeat) e.preventDefault(); }}
            onClick={blocked ? undefined : () => void checkUsage(account)}><Icon name={checked ? 'check' : 'refresh'}/></button>
        </div>
        <button className="path-link" title={t("Finder에서 폴더 열기 · {0}", [account.directory])} onClick={() => fire({ type: 'account.folder', id })}><Icon name="folder"/><span>{path}</span></button>
      </article>;
    })}</div>
    {pagerBelow}
  </div>;
});
