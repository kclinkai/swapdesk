import { formatShortDateTime, t, displayMessage } from './i18n';
import { quotaWindow, quotaWindows, type QuotaKind } from '../shared/usage-windows';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefCallback } from 'react';
import { deviceIsCurrent, type DeviceAccountMember, type DeviceQuota } from '../shared/device-usage';
import type { DevicesSnapshot } from '../shared/devices';
import { displayEmail } from '../shared/email-display';
import type { Account, AppState, Snapshot, TerminalIntegrationStatus } from '../shared/types';
import { workStartReason } from '../shared/work-availability';
import { Icon, ProviderMark } from './icons';
import { CreditCell, Quota } from './DashboardAccounts';
import { FableHint, notOfferedLabel, useNow } from './AccountUsage';
import { usageStatusLabel } from '../shared/usage-status';
import { deviceCreditSummary, deviceDashboardGroups, nextDeviceUpdate, deviceLoginHints, deviceProfileGroups, localDeviceAccount, type DeviceProfileGroup } from './device-dashboard-model';
import { ServiceFilter } from './ServiceFilter';
import { terminalAccountSelection } from './dashboard-model';

function resolvedDeviceTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}
function useDeviceTime() {
  const zone = resolvedDeviceTimeZone();
  return { zone, when: (at: number | null) => at === null ? t("확인 전") : formatShortDateTime(at, zone) };
}
function lowQuota(provider: Account['provider'], quota: DeviceQuota) {
  return quotaWindows(provider, quota.windows).some(window => window.usedPercent >= 80);
}
function quotaCells(provider: Account['provider'], quota: DeviceQuota, now: number, rowSpan?: number) {
  const weekly = quotaWindow(provider, quota.windows, 'weekly');
  const short = quotaWindow(provider, quota.windows, 'short');
  const fable = quotaWindow(provider, quota.windows, 'fable');
  const notice = displayMessage(usageStatusLabel[quota.usageStatus === 'ready' ? 'unknown' : quota.usageStatus]);
  const absent = (kind: QuotaKind) => quota.notOffered?.includes(kind) ? notOfferedLabel(kind, quota.windows.length > 0) : notice;
  const status = quota.usageStatus === 'failed' ? 'error' : quota.usageStatus === 'rate-limited' ? 'cooldown' : quota.usageStatus === 'ready' ? 'ready' : 'unknown';
  return {
    className: weekly && weekly.usedPercent >= 100 ? 'weekly-exhausted' : '',
    cells: <>
      <td rowSpan={rowSpan}><Quota window={short} now={now} absent={absent('short')} status={status} expectedLabel={t("5시간")}/></td>
      <td rowSpan={rowSpan}><Quota window={weekly} now={now} absent={absent('weekly')} status={status} expectedLabel={t("주간")}/></td>
      <td rowSpan={rowSpan}><Quota window={fable} now={now} absent={provider === 'codex' ? t("해당 없음") : absent('fable')} status={provider === 'codex' ? 'unknown' : status} expectedLabel="Fable"/></td>
    </>,
  };
}
const selectedOnlyKey = 'swapdesk.devices.selectedOnly';
const viewKey = 'swapdesk.devices.view';
type DeviceDashboardView = 'accounts' | 'devices';
type LocalSelection = { selectionRef: RefCallback<HTMLButtonElement>; accounts: ReadonlyMap<string,Account>; active: AppState['active']; cli?: Snapshot['cli']; select: (account: Account) => void; busy: boolean; busyAccount?: (id: string) => boolean; terminalIntegration?: TerminalIntegrationStatus };
export function DeviceDashboard({ data, now: explicitClock, visible = true, refresh, busy, busyAccount, settings, accounts, active, cli, select, terminalIntegration }: Omit<LocalSelection,'accounts' | 'selectionRef'> & { accounts:Account[]; data: DevicesSnapshot; now?: number; visible?: boolean; refresh: () => void; settings: () => void }) {
  const {zone,when}=useDeviceTime();
  const clock = useNow(explicitClock);
  const [tick, setTick] = useState(() => ({ base: clock, now: clock }));
  const now = tick.base === clock ? tick.now : clock;
  const next=useMemo(()=>nextDeviceUpdate(data.devices,now),[data.devices,now]);
  useEffect(()=>{
    if(!visible || !Number.isFinite(next))return;
    let timer:ReturnType<typeof setTimeout>;
    const update=()=>{
      clearTimeout(timer);
      if(document.hidden)return;
      const time=Date.now();
      if(time < now || time >= next) setTick({ base: clock, now: time });
      else timer=setTimeout(update,Math.min(2_147_483_647,Math.max(100,next-time)));
    };
    update();
    document.addEventListener('visibilitychange',update);
    return ()=>{clearTimeout(timer);document.removeEventListener('visibilitychange',update);};
  },[next, visible, clock, now]);
  const [query, setQuery] = useState(''), [selectedDevice, setDevice] = useState('all'), [provider, setProvider] = useState('all'), [attention, setAttention] = useState('all');
  const device=selectedDevice==='all'||data.devices.some(d=>d.id===selectedDevice)?selectedDevice:'all';
  useEffect(()=>{if(device!==selectedDevice)setDevice('all');},[device,selectedDevice]);
  const [view, setView] = useState<DeviceDashboardView>(() => { try { return localStorage.getItem(viewKey) === 'devices' ? 'devices' : 'accounts'; } catch { return 'accounts'; } });
  const chooseView = (value: DeviceDashboardView) => { setView(value); try { localStorage.setItem(viewKey, value); } catch {} };
  const [selectedOnly, setSelectedOnly] = useState(() => { try { return localStorage.getItem(selectedOnlyKey) === 'true'; } catch { return false; } });
  const selectOnly = (value: boolean) => { setSelectedOnly(value); try { localStorage.setItem(selectedOnlyKey, String(value)); } catch {} };
  const [rowLimit, setRowLimit] = useState(100);
  useEffect(() => setRowLimit(100), [view, query, device, provider, attention, selectedOnly]);
  const localAccounts=useMemo(()=>new Map(accounts.map(account=>[account.id,account])),[accounts]);
  // A profile can move between tables. Only restore focus if its button still had it at removal.
  const movedSelection = useRef<string | null>(null);
  const selectionRef = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;
    return () => { if (document.activeElement === button) movedSelection.current = button.id; };
  }, []);
  const selection = { accounts:localAccounts, active, cli, select, busy, busyAccount, terminalIntegration, selectionRef };
  const grouped = useMemo(() => deviceDashboardGroups(data.devices,now,localAccounts,active,view==='accounts'), [data.devices,localAccounts,active,now,view]);
  const groups = useMemo(() => {
    const search=query.normalize('NFKC').trim().toLocaleLowerCase();
    return grouped.flatMap(group=>{
      if(provider!=='all'&&group.account.provider!==provider)return [];
      if (attention === 'low' && !group.members[0]?.profileQuota && !lowQuota(group.account.provider, group)) return [];
      const members=group.members.filter(m=>(!selectedOnly||m.account.selected)
        &&(device==='all'||m.device.id===device)
        &&(attention!=='low'||!m.profileQuota||lowQuota(m.account.provider,m.profileQuota))
        &&(attention!=='offline'||!deviceIsCurrent(m.device,now))
        &&(attention!=='running'||deviceIsCurrent(m.device,now)&&m.work.some(w=>w.state==='running'))
        &&(!search||`${m.account.name} ${m.account.email??''} ${m.device.name} ${m.work.map(w=>w.project).join(' ')}`.normalize('NFKC').toLocaleLowerCase().includes(search)));
      return members.length?[{...group,members}]:[];
    });
  },[grouped,provider,attention,selectedOnly,device,query,now]);
  const profiles = useMemo(() => view==='accounts'?[]:deviceProfileGroups(data.devices.filter(d => (device === 'all' || d.id === device) && (attention !== 'offline' || !deviceIsCurrent(d, now))), groups, now)
    .filter(d => d.active.length || d.unselected.length || !query && provider === 'all' && !['low', 'running'].includes(attention)), [view,data.devices, groups, device, attention, query, provider, now]);
  useLayoutEffect(() => {
    const id = movedSelection.current;
    movedSelection.current = null;
    if (id && document.activeElement === document.body) document.getElementById(id)?.focus();
  }, [view, groups, profiles, rowLimit, active, localAccounts]);
  let profileBudget = rowLimit;
  const visibleGroups:typeof groups=[];
  if(view==='accounts'){
    let remaining=rowLimit;
    for(const group of groups){
      visibleGroups.push(group.members.length<=remaining?group:{...group,members:group.members.slice(0,remaining)});
      remaining-=group.members.length;
      if(remaining<=0)break;
    }
  }
  const visibleProfiles = profiles.flatMap(group => { const active = group.active.slice(0, profileBudget); profileBudget -= active.length; return active.length || !group.active.length ? [{ ...group, active }] : []; });
  const unselected = profiles.flatMap(group => { const unselected = group.unselected.slice(0, profileBudget); profileBudget -= unselected.length; return unselected.length ? [{ ...group, unselected }] : []; });
  const loginHints = deviceLoginHints(visibleGroups.map(g => ({ key: g.key, text: `${g.account.provider}:${displayEmail(g.account.email) ?? g.account.name}`,
    member: g.members.find(m => localDeviceAccount(m, localAccounts)) ?? g.members[0] })), localAccounts);
  const unselectedCount = profiles.reduce((sum, d) => sum + d.unselected.length, 0);
  const totalProfileCount = profiles.reduce((sum, d) => sum + d.active.length + d.unselected.length, 0);
  const totalRows = view === 'accounts' ? groups.reduce((sum, group) => sum + group.members.length, 0) : totalProfileCount;
  return <section className="device-dashboard" aria-label={t("전체 기기 현황")}>
    <div className="device-view-switch" role="tablist" aria-label={t("전체 기기 보기 기준")} onKeyDown={event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === 'Home' ? 'accounts' : event.key === 'End' ? 'devices' : view === 'accounts' ? 'devices' : 'accounts';
      chooseView(next); event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next === 'accounts' ? 0 : 1].focus();
    }}>
      {(['accounts', 'devices'] as const).map(value => <button key={value} id={`devices-${value}-tab`} className={`cli-select ${view === value ? 'is-selected' : ''}`} role="tab" aria-selected={view === value} aria-controls={`devices-${value}-panel`} tabIndex={view === value ? 0 : -1} onClick={() => chooseView(value)}><Icon name={value === 'accounts' ? 'users' : 'monitor'}/>{value === 'accounts' ? t("계정별 보기") : t("기기별 보기")}</button>)}
    </div>
    <div className="device-strip">{data.devices.map(d => <button type="button" key={d.id} className={`device-chip ${device === d.id ? 'is-selected' : ''}`} aria-pressed={device === d.id} onClick={() => setDevice(device === d.id ? 'all' : d.id)} title={d.error ? displayMessage(d.error) : t("마지막 확인: {0}", [when(d.fetchedAt)])}><span className={deviceIsCurrent(d,now) ? 'connection-dot' : 'device-offline-dot'} aria-hidden="true"/><strong>{d.name}{d.local ? t(" · 이 기기") : ''}</strong><span>{deviceIsCurrent(d,now) ? t("온라인") : t("오프라인")}</span></button>)}<button type="button" className="text-button" onClick={settings}><Icon name="settings"/>{t("기기 관리")}</button></div>
    {data.devices.filter(d => deviceIsCurrent(d, now) && d.data?.observation !== 'complete').map(d => <p className="form-help" role="status" key={`observation-${d.id}`}>{d.name} · {t(d.data?.observation === 'partial' ? "일부 CLI 실행만 확인했습니다. 전체 실행 현황은 확인이 필요합니다." : "CLI 실행 현황을 확인할 수 없습니다. 기기 연결과 앱 상태를 확인하세요.")}</p>)}
    {data.peers.some(peer=>peer.requiresPairing)&&<p className="form-help" role="status">{t("주소가 바뀌어 일부 기기에서 이 기기를 조회하지 못할 수 있습니다. 기기 관리에서 다시 연결하세요.")}</p>}
    {!data.peers.length && <p className="form-help">{t("고급 설정에서 다른 기기의 Tailscale IP와 연결 코드를 등록하면 여기에 함께 표시됩니다.")}</p>}
    <div className="dashboard-filters"><label className="search-input dashboard-search"><Icon name="search"/><input type="search" aria-label={t("기기 현황 검색")} placeholder={t("계정 · 기기 · 프로젝트")} value={query} onChange={e => setQuery(e.target.value)}/></label><ServiceFilter label={t("기기 서비스 필터")} value={provider} onChange={setProvider}/><label>{t("기기")}<select aria-label={t("기기 필터")} value={device} onChange={e => setDevice(e.target.value)}><option value="all">{t("전체 기기")}</option>{data.devices.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}</select></label><label>{t("상태")}<select aria-label={t("기기 상태 필터")} value={attention} onChange={e => setAttention(e.target.value)}><option value="all">{t("전체")}</option><option value="low">{t("잔여 20% 이하")}</option><option value="running">{t("CLI 실행 중")}</option><option value="offline">{t("오프라인")}</option></select></label><button type="button" className={`cli-select ${selectedOnly ? 'is-selected' : ''}`} aria-pressed={selectedOnly} title={t("각 기기의 새 CLI 기본 계정만 표시합니다. 오프라인 기기는 마지막 선택 기준입니다.")} onClick={() => selectOnly(!selectedOnly)}>{selectedOnly && <Icon name="check"/>}{t("선택된 계정만")}</button><button type="button" className="text-button" onClick={() => { setQuery(''); setProvider('all'); setDevice('all'); setAttention('all'); selectOnly(false); }}>{t("기기 필터 초기화")}</button><button type="button" className="button small" disabled={busy} onClick={refresh}><Icon name="refresh"/>{t("기기 새로고침")}</button></div>
    <div id={`devices-${view}-panel`} role="tabpanel" aria-labelledby={`devices-${view}-tab`} tabIndex={0}>
    {groups.some(g => g.members[0]?.profileQuota) && <p className="form-help" role="status">{t("같은 로그인이라도 Codex 작업 공간을 확인할 수 없으면 프로필별로 한도를 표시합니다. 구버전 앱은 작업 공간을 구분하지 못합니다.")}</p>}
    <div className="table-caption"><span aria-live="polite">{view === 'accounts' ? t("{0}개 로그인 계정 · {1}대 기기", [groups.length, device==='all'?data.devices.length:1]) : t("{0}대 기기 · {1}개 프로필", [profiles.length, profiles.reduce((sum, d) => sum + d.active.length + d.unselected.length, 0)])}</span><span>{t("남은 사용량 · 리셋 일시 ({0})", [zone])}</span></div>
    {view === 'devices' ? <>
      {profiles.length ? <DeviceProfileTable groups={visibleProfiles} section="active" now={now} {...selection}/> : <div className="quiet-empty"><Icon name="search"/><p>{t("표시할 기기가 없습니다. 기기 연결 상태와 필터를 확인하세요.")}</p></div>}
      {!selectedOnly && profiles.length > 0 && <section className="device-unselected" aria-label={t("미선택 프로필")}>
        <div className="device-section-heading"><h2>{t("미선택 프로필")}</h2><span>{t("{0} / {1}개 계정", [unselectedCount, totalProfileCount])}</span></div>
        {unselected.length ? <DeviceProfileTable groups={unselected} section="unselected" now={now} {...selection}/> : !unselectedCount && <p className="form-help">{t("미선택 프로필이 없습니다.")}</p>}
      </section>}
    </> : <>
    {groups.length ? <div className="quota-scroll" tabIndex={0} role="region" aria-label={t("기기별 계정과 프로젝트")}><table className="quota-table device-table"><thead><tr><th scope="col">{t("로그인 계정")}</th><th scope="col">{t("기기 / 프로필")}</th><th scope="col">{t("CLI / 시작 폴더")}</th><th scope="col">{t("새 CLI 기본 계정")}</th><th scope="col">{t("5시간")}</th><th scope="col">{t("주간")}</th><th scope="col" title={t("Claude 일부 요금제에서 제공되는 추가 한도입니다.")}><FableHint/></th></tr></thead>{visibleGroups.map(g => {
      const shared = g.members[0]?.profileQuota ? null : quotaCells(g.account.provider, g, now, g.members.length);
      const stale = shared && g.usageStatus !== 'ready';
      const registration = g.localRegistered ? '' : t(" · 이 기기에 등록하지 않은 계정입니다.");
      const detail = shared ? t("사용량 조회: {0}{1}", [when(g.usageAt), registration]) : t("프로필별 한도") + registration;
      return <tbody key={g.key}>{g.members.map((m, index) => {
        const quota = shared ?? quotaCells(m.account.provider, m.profileQuota!, now);
        const running = m.work.filter(w => w.state === 'running').length;
        const projects = [...new Set(m.work.map(w => w.project))].join(', ');
        const current = deviceIsCurrent(m.device, now);
        return <tr key={`${m.device.id}:${m.account.id}`} className={quota.className}>
          {index === 0 && <th scope="rowgroup" rowSpan={g.members.length}><div className="device-account"><ProviderMark provider={g.account.provider}/><span className="device-lines"><strong title={displayEmail(g.account.identity) ?? undefined}>{displayEmail(g.account.email) ?? g.account.name}</strong>{loginHints.has(g.key) && <span className="profile-folder">{loginHints.get(g.key)}</span>}<small className={stale ? 'table-login-needed' : ''} title={detail}>{!g.localRegistered ? t("이 기기 미등록 · ") : ''}{!shared ? t("프로필별 한도") : stale ? displayMessage(usageStatusLabel[g.usageStatus]) : when(g.usageAt)}</small></span></div></th>}
          <td><span className="device-lines"><strong title={m.device.via ? `${m.device.name} · ${t("{0} 경유", [m.device.via])}` : m.device.name}>{m.device.name}{!current ? t(" · 오프라인") : ''}</strong><small title={m.account.name}>{m.account.name}{m.account.auth === 'signed-out' ? t(" · 로그인 필요") : ''}</small>
            {m.profileQuota && <small className={m.profileQuota.usageStatus === 'ready' ? '' : 'table-login-needed'} title={t("사용량 조회: {0}{1}", [when(m.profileQuota.usageAt), ''])}>{m.profileQuota.usageStatus === 'ready' ? when(m.profileQuota.usageAt) : displayMessage(usageStatusLabel[m.profileQuota.usageStatus])}</small>}
          </span></td>
          <td><span className="device-lines"><strong className={current && running ? 'device-running' : ''}>{!current ? t("현재 상태 확인 불가") : running ? t(m.device.data?.observation === 'complete' ? "{0}개 실행 중" : "{0}개 이상 실행 중", [running]) : m.device.data?.observation !== 'complete' ? t("CLI 관측 확인 필요") : m.work.length ? t("실행 확인 필요") : t("감지된 CLI 없음")}</strong><small title={projects || undefined}>{projects || '—'}</small></span></td>
          <td className="table-cli"><DeviceCliSelection member={m} current={current} {...selection}/></td>
          {(!shared || index === 0) && quota.cells}
        </tr>;
      })}</tbody>;
    })}</table></div> : <div className="quiet-empty"><Icon name="search"/><p>{t("표시할 계정이 없습니다. 기기 연결 상태와 필터를 확인하세요.")}</p></div>}
    </>}
    </div>
    {totalRows > rowLimit && <button className="button small" onClick={() => setRowLimit(value => value + 100)}>{t("더 보기 ({0}/{1})", [Math.min(rowLimit, totalRows), totalRows])}</button>}
    <p className="form-help">{t("10초마다 기기 상태를 확인합니다. 실행 계정과 폴더명은 CLI를 시작한 시점 기준이며, 연동을 거쳐 새로 실행한 CLI만 감지합니다. ‘새 CLI 기본’ 변경은 실행 중인 CLI에 적용되지 않습니다.")}</p>
    {data.devices.filter(d => !deviceIsCurrent(d,now)).map(d => <p className="form-help" key={d.id}><span className="table-login-needed">{t("{0} · 오프라인", [d.name])}</span>{t(" · 마지막 확인 ")}{when(d.fetchedAt)}{d.error ? ` · ${displayMessage(d.error)}` : ''}</p>)}
  </section>;
}

function DeviceCliSelection({ member, current, accounts, active, cli, select, busy, terminalIntegration, selectionRef }: LocalSelection & { member: DeviceAccountMember; current: boolean }) {
  const account = localDeviceAccount(member, accounts);
  if (!account) return <span className="table-unknown">{member.account.selected ? current ? t("저장된 선택") : t("마지막 선택") : '—'}</span>;
  const selection = terminalAccountSelection(account, active, terminalIntegration), selected = selection === 'selected';
  const startReason = workStartReason(account, cli);
  const connected = account.auth === 'connected' && account.subscription && !startReason;
  const blockedTitle = account.auth === 'connected' && !account.subscription
    ? t("구독 확인이 필요합니다.")
    : account.auth === 'error'
      ? displayMessage(account.authError) || t("로그인 연결을 확인하지 못했습니다.")
      : account.auth !== 'connected'
        ? t("로그인 연결이 필요합니다.")
        : startReason
          ? displayMessage(startReason)
          : t("로그인 연결이 필요합니다.");
  return <button type="button" id={`device-cli-${account.id}`} ref={selectionRef} className={`cli-select ${selected ? 'is-selected' : ''}`} aria-label={t("{0} {1} {2} CLI 계정 선택", [member.device.name, account.name, account.provider === 'codex' ? 'Codex' : 'Claude'])} aria-pressed={selected} aria-busy={busy || undefined} disabled={busy || !connected} title={!connected ? blockedTitle : selection !== 'unselected' ? t("이 계정을 선택하면 설치된 터미널 연동이 다시 켜집니다. 실행 중인 CLI의 계정은 바뀌지 않습니다.") : t("터미널 연동에 사용할 계정 선택")} onClick={() => select(account)}>{busy ? <Icon name="refresh"/> : selected && <Icon name="check"/>}{selected ? t("선택됨") : selection === 'inactive' ? t("미적용") : selection === 'saved' ? t("저장된 선택") : t("선택")}</button>;
}

function DeviceProfileTable({ groups, section, now, ...selection }: LocalSelection & { groups: DeviceProfileGroup[]; section: 'active' | 'unselected'; now: number }) {
  const {when}=useDeviceTime();
  return <div className="quota-scroll" tabIndex={0} role="region" aria-label={section === 'active' ? t("기기별 사용 프로필") : t("기기별 미선택 프로필")}><table className="quota-table device-table device-profile-table"><thead><tr><th scope="col">{t("기기")}</th><th scope="col">{t("프로필")}</th><th scope="col">{t("CLI / 시작 폴더")}</th><th scope="col">{t("새 CLI 기본 계정")}</th><th scope="col">{t("5시간")}</th><th scope="col">{t("주간")}</th><th scope="col" title={t("Claude 일부 요금제에서 제공되는 추가 한도입니다.")}><FableHint/></th><th scope="col">{t("리셋권")}</th></tr></thead>{groups.map(({ device, ...profiles }) => {
    const rows = profiles[section], current = deviceIsCurrent(device, now);
    const loginHints = deviceLoginHints([...profiles.active, ...profiles.unselected].map(({ member: m }) => ({ key: m.account.id, text: `${m.account.provider}:${m.account.name}:${displayEmail(m.account.email)}`, member: m })), selection.accounts);
    const deviceCell = <th scope="rowgroup" rowSpan={Math.max(1, rows.length)}><span className="device-lines"><strong title={device.name}>{device.name}{device.local ? t(" · 이 기기") : ''}</strong><small title={t("마지막 확인: {0}{1}", [when(device.fetchedAt), device.via ? t(" · {0} 경유", [device.via]) : ''])}>{current ? t("온라인") : t("오프라인 · 마지막 확인")}{!current ? ` ${when(device.fetchedAt)}` : ''}</small></span></th>;
    return <tbody key={device.id} aria-label={device.name}>{rows.length ? rows.map(({ group, member: m }, index) => {
      const reading = m.profileQuota ?? group;
      const quota = quotaCells(m.account.provider, reading, now);
      const running = m.work.filter(w => w.state === 'running').length;
      const projects = [...new Set(m.work.map(w => w.project))].join(', ');
      const credits = deviceCreditSummary(m, now);
      return <tr key={m.account.id} aria-label={`${device.name} ${m.account.name} ${m.account.provider === 'codex' ? 'Codex' : 'Claude'}`} className={quota.className}>
        {index === 0 && deviceCell}
        <th scope="row"><div className="device-account"><ProviderMark provider={m.account.provider}/><span className="device-lines"><strong title={m.account.name}>{m.account.name}</strong><small title={t("{0} · 사용량 조회: {1}", [displayEmail(m.account.email) ?? t("이메일 확인 필요"), when(reading.usageAt)])}>{displayEmail(m.account.email) ?? (m.account.auth === 'signed-out' ? t("로그인 필요") : t("이메일 확인 필요"))}</small>{loginHints.has(m.account.id) && <span className="profile-folder">{loginHints.get(m.account.id)}</span>}</span></div></th>
        <td><span className="device-lines"><strong className={current && running ? 'device-running' : ''}>{!current ? t("현재 상태 확인 불가") : running ? t(m.device.data?.observation === 'complete' ? "{0}개 실행 중" : "{0}개 이상 실행 중", [running]) : m.device.data?.observation !== 'complete' ? t("CLI 관측 확인 필요") : m.work.length ? t("실행 확인 필요") : t("감지된 CLI 없음")}</strong><small title={projects || undefined}>{projects || '—'}</small></span></td>
        <td className="table-cli"><DeviceCliSelection member={m} current={current} {...selection}/></td>
        {quota.cells}
        <CreditCell provider={m.account.provider} balance={credits} checkedAt={when(device.fetchedAt)}/>
      </tr>;
    }) : <tr>{deviceCell}<td colSpan={7} className="table-unknown">{!current ? t("현재 선택 상태 확인 불가") : device.data?.accounts.length ? t("선택하거나 실행 중인 프로필이 없습니다.") : device.data ? t("등록된 프로필이 없습니다.") : t("프로필 정보 확인 필요")}</td></tr>}</tbody>;
  })}</table></div>;
}
