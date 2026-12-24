import { t, displayMessage } from './i18n';
import { memo, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { Command, Provider, Settings, Snapshot } from '../shared/types';
import { managedWorkReason, settingAvailable } from '../shared/settings-availability';
import { useActionFocus } from './action-focus';
import { installGuides } from './choose-cli';
import { Button } from './Button';
import { CliState } from './CliState';
import { ResultNote } from './ResultNote';
import { IntegrationTag } from './StateTag';
import { SwitchField } from './SwitchField';
import { displayPath } from '../shared/display-path';

const failureMessage = (failure: unknown) => failure instanceof Error ? failure.message : t("처리하지 못했습니다. 다시 시도하세요.");
const providerName = (provider: Provider) => provider === 'claude' ? 'Claude Code' : 'Codex';
type SettingsState = Pick<Snapshot, 'accounts' | 'cli' | 'cliSeparation' | 'dataDirectory' | 'home' | 'settings' | 'settingsApplication' | 'skillLinks' | 'terminalIntegration'>;
type Run = (command: Command, success?: string) => Promise<unknown>;
/** Mistakes here stop a CLI or move folders, so these wait for the save button of their panel. The rest are saved as they change. */
const pathSettings: ReadonlySet<string> = new Set<keyof Settings>(['claudePath', 'codexPath']);
const displaySettings: ReadonlySet<string> = new Set<keyof Settings>(['unifiedStatusline', 'accountBanner', 'sharedSkills']);

function useRun(act: Props['act']) {
  const [saving, setSaving] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const submitting = useRef(false), holdFocus = useActionFocus(saving);
  const run: Run = async (command, success) => {
    if (submitting.current) return;
    holdFocus(); submitting.current = true; setSaving(true); setError(''); setNotice('');
    try { const result = await act(command, undefined, true); if (success) setNotice(success); return result; }
    catch (failure) { setError(failureMessage(failure)); }
    finally { submitting.current = false; setSaving(false); }
  };
  async function reapply({ settings, settingsApplication }: SettingsState) {
    const pending = settingsApplication!.pending;
    const expected = Object.fromEntries(Object.keys(pending).map(key => [key, settings[key as keyof Settings]]));
    const result = await run({ type: 'settings.update', settings: pending, expected });
    if (result && !(result as Snapshot).settingsApplication) setNotice(t("저장한 설정을 적용했습니다."));
  }
  return { saving, error, setError, notice, setNotice, submitting, run, reapply };
}

type Props = { openStorage?: () => void; openTerminal: () => void; state: SettingsState; busy: boolean; act: (command: Command, success?: string, callerHandlesError?: boolean) => Promise<unknown> };
type PanelProps = Pick<Props, 'state' | 'busy' | 'act'> & { pending: boolean };

/** The draft and the save button of one panel. */
function useHeldSettings({ state, busy, act, pending }: PanelProps) {
  const [settings, setSettings] = useState<Settings>(() => ({ ...state.settings }));
  const { saving, error, setError, notice, setNotice, submitting, run, reapply } = useRun(act);
  const baseline = useRef<Partial<Settings>>({}), latest = useRef(state.settings);
  latest.current = state.settings;
  const keys = Object.keys(baseline.current) as Array<keyof Settings>;
  const dirty = keys.length > 0, locked = busy || saving;
  const applicable = (key: keyof Settings) => settingAvailable(state.cliSeparation.status, key);
  const unavailableDraft = keys.some(key => !applicable(key));
  const canRetry = (Object.keys(state.settingsApplication?.pending ?? {}) as (keyof Settings)[]).every(applicable);
  const conflict = !saving && keys.some(key => state.settings[key] !== baseline.current[key]);
  useEffect(() => {
    setSettings(draft => {
      const merged = { ...state.settings };
      for (const key of Object.keys(baseline.current) as Array<keyof Settings>) Object.assign(merged, { [key]: draft[key] });
      const fields = Object.keys(merged) as Array<keyof Settings>;
      return fields.length === Object.keys(draft).length && fields.every(key => Object.hasOwn(draft, key) && merged[key] === draft[key]) ? draft : merged;
    });
  }, [state.settings]);
  function edit<K extends keyof Settings>(key: K, value: Settings[K]) {
    if (!(key in baseline.current)) Object.assign(baseline.current, { [key]: latest.current[key] });
    if (value === latest.current[key]) delete baseline.current[key];
    setSettings(draft => ({ ...draft, [key]: value })); setError(''); setNotice('');
  }
  function cancel() { baseline.current = {}; setSettings({ ...latest.current }); setError(''); setNotice(''); }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (submitting.current || busy || !dirty || conflict || unavailableDraft) return;
    const patch: Partial<Settings> = {};
    for (const key of keys) Object.assign(patch, { [key]: settings[key] });
    const result = await run({ type: 'settings.update', settings: patch, expected: { ...baseline.current } });
    if (result && typeof result === 'object' && 'settings' in result) {
      baseline.current = {}; setSettings({ ...(result as Snapshot).settings }); setNotice((result as Snapshot).settingsApplication?.error ? '' : t("설정을 저장했습니다."));
    }
  }
  const actions = <>
    {pending && <PendingSettings state={state} disabled={locked || dirty || !canRetry} reapply={reapply}/>}
    {error && <p className="inline-error" role="alert" data-result tabIndex={-1}>{displayMessage(error)}</p>}
    {notice && <ResultNote>{displayMessage(notice)}</ResultNote>}
    {conflict && <p className="inline-error" role="alert">{t("편집 중인 설정이 다른 작업에서 변경됐습니다. 편집 취소로 최신 설정을 가져온 뒤 다시 설정하세요.")}</p>}
    <div className={dirty ? "modal-actions save-draft" : "modal-actions"}>
      {dirty && <span>{t("변경 {0}개 · 저장 전", [keys.length])}</span>}
      <Button type="button" disabled={locked || !dirty} onClick={cancel}>{t("편집 취소")}</Button>
      <Button primary type="submit" disabled={!dirty || conflict || busy || unavailableDraft} busy={saving}>{t("설정 저장")}</Button>
    </div>
  </>;
  return { settings, edit, run, save, locked, submitting, actions };
}

function CliPaths(props: PanelProps) {
  const { state } = props, cliLabel = useId(), [found, setFound] = useState('');
  const { settings, edit: change, run: send, save, locked, submitting, actions } = useHeldSettings(props);
  const pathLocked = locked || !settingAvailable(state.cliSeparation.status, 'claudePath');
  const run: Run = (command, success) => { if (!submitting.current) setFound(''); return send(command, success); };
  const edit: typeof change = (key, value) => { setFound(''); change(key, value); };
  async function findClis() {
    const result = await run({ type: 'cli.refresh' });
    if (!result) return;
    const missing = (['claude', 'codex'] as const).filter(provider => !(result as Snapshot).cli[provider].available);
    setFound(missing.length ? t("{0} CLI를 사용할 수 없습니다. 경로 아래에 표시된 이유를 확인하세요.", [missing.map(providerName).join(' · ')]) : t("CLI 연결을 다시 확인했습니다."));
  }
  async function choose(provider: Provider) {
    const result = await run({ type: 'cli.choose', provider });
    if (typeof result === 'string') edit(`${provider}Path`, result);
  }
  return <form className="settings-panel panel" onSubmit={save}><h2 tabIndex={-1} data-focus="cli-paths">{t("CLI 연결")}</h2>
    {state.cliSeparation.status !== 'connected' && <p className="form-help">{displayMessage(managedWorkReason(state.cliSeparation.status))}</p>}
    {state.cliSeparation.status !== 'unavailable' && <>
      <p>{state.cliSeparation.status === 'detached' ? t("실행 파일을 옮겼다면 새 경로를 저장한 뒤 터미널 연동에서 계정 명령을 다시 복사하세요.") : t("자동으로 찾은 실행 파일을 사용하거나 직접 경로를 지정하세요.")} {t("바꾼 뒤 아래 저장 버튼을 눌러야 적용됩니다.")}</p>
      {(['claude', 'codex'] as const).map(provider => <div className="field" key={provider}>
        <label htmlFor={`${cliLabel}-${provider}`}>{providerName(provider)}</label>
        <input id={`${cliLabel}-${provider}`} className="input-mono" disabled={pathLocked} value={settings[`${provider}Path`]} placeholder={state.cli[provider].path || t("실행 파일의 절대 경로")} onChange={e => edit(`${provider}Path`, e.target.value)}/>
        <small><CliState cli={state.cli[provider]}>{state.cli[provider].version ?? t("연결됨")} · {state.cli[provider].path}</CliState></small>
        <div className="row-controls" style={{ flexWrap: 'wrap' }}>
          <Button type="button" small icon="folder" disabled={pathLocked} onClick={() => void choose(provider)}>{t("실행 파일 선택")}</Button>
          <Button type="button" small icon="external" disabled={locked} onClick={() => void run({ type: "link.open", url: installGuides[provider] }, t("브라우저에서 설치 안내를 열었습니다."))}>{t("설치 안내 열기")}</Button>
          <Button type="button" small icon="copy" disabled={locked} onClick={() => void run({ type: "clipboard.copy", text: installGuides[provider] }, t("설치 안내 주소를 복사했습니다. 브라우저에 붙여넣으세요."))}>{t("설치 안내 주소 복사")}</Button>
        </div>
      </div>)}
      <Button type="button" small icon="refresh" disabled={locked} onClick={() => void findClis()}>{t("CLI 다시 찾기")}</Button>
      {found && <p className="form-help" role="status">{found}</p>}
      <p className="form-help">{t("빈 경로는 자동 탐색을 사용합니다.")}</p>
    </>}
    {actions}
  </form>;
}

function TerminalPanel({ state, open }: { state: SettingsState; open: () => void }) {
  const { installed, routing } = state.terminalIntegration, blocked = managedWorkReason(state.cliSeparation.status);
  return <section className="settings-panel panel"><div className="settings-title"><h2 data-focus="terminal" tabIndex={-1}>{t("터미널 연동")}</h2>{!blocked && <IntegrationTag integration={state.terminalIntegration}/>}</div>
    <p>{blocked ? displayMessage(blocked) : !installed ? t("켜면 새 터미널에서 claude나 codex를 칠 때 ‘터미널 기본 계정’에서 고른 계정으로 실행됩니다.")
      : routing === 'native' ? t("새 CLI는 SwapDesk 계정 대신 원래 CLI 계정으로 실행됩니다.")
        : t("새 터미널에서 실행한 claude와 codex는 ‘터미널 기본 계정’에서 고른 계정을 사용합니다.")}</p>
    <Button type="button" icon="terminal" aria-haspopup="dialog" onClick={open}>{t("터미널 연동 열기")}</Button>
  </section>;
}

function CliDisplay(props: PanelProps) {
  const { state } = props, connected = state.cliSeparation.status === 'connected';
  const { settings, edit, run, save, actions, ...held } = useHeldSettings(props), locked = held.locked || !connected;
  const checkingSkills = state.skillLinks.some(link => link.checking), skillErrors = state.skillLinks.filter(link => link.error && !link.checking);
  const skillOwners = new Map<string, string>();
  if (skillErrors.length) {
    for (const { id, name } of state.accounts) if (!skillOwners.has(id)) skillOwners.set(id, name);
  }
  return <form className="settings-panel panel" onSubmit={save}><h2 data-focus="cli-display" tabIndex={-1}>{t("CLI 표시와 스킬")}</h2>
    <p>{t("터미널 연동 또는 앱에서 새로 실행한 CLI에 적용됩니다.")} {t("바꾼 뒤 아래 저장 버튼을 눌러야 적용됩니다.")}</p>
    <label className="checkbox-field"><input disabled={locked} type="checkbox" checked={settings.unifiedStatusline} onChange={e => edit("unifiedStatusline", e.target.checked)}/><span>{t("공통 상태줄 사용")}<small>{t("모델·남은 문맥·프로젝트 폴더를 표시합니다. Claude에는 계정과 한도별 남은 양·리셋 시각(Mac 현지 시간)도 표시합니다. 끄면 기존 상태줄 설정을 사용합니다.")}</small></span></label>
    <label className="checkbox-field"><input disabled={locked} type="checkbox" checked={settings.accountBanner} onChange={e => edit("accountBanner", e.target.checked)}/><span>{t("시작할 때 계정 표시")}<small>{t("두 CLI에 선택한 계정 이름과 이메일을 표시합니다. Codex 하단에는 계정을 고정할 수 없으며 시작 안내는 화면 갱신 시 사라질 수 있습니다.")}</small></span></label>
    <label className="checkbox-field"><input disabled={locked} type="checkbox" checked={settings.sharedSkills} onChange={e => edit("sharedSkills", e.target.checked)}/><span>{t("기본 폴더의 스킬 공유")}<small>{t("~/.claude/skills · ~/.codex/skills의 변경을 함께 사용합니다. 기존 계정 스킬은 백업하며, 끄면 원래 폴더로 복원합니다.")}</small></span></label>
    <p className="form-help">{t("로그인 정보는 계정별로 유지합니다. 공통 설정 변경은 다음에 작업을 시작하거나 이어갈 때부터 적용되며 상태줄 갱신과 스킬 다시 읽기는 각 CLI에 따릅니다.")}</p>
    {connected && state.settings.sharedSkills && <p className="form-help" role="status">{checkingSkills ? t("스킬 연결 상태를 확인하고 있습니다.") : t("{0} / {1}개 계정의 스킬 공유 중", [state.skillLinks.filter(link => link.status === 'shared').length, state.accounts.length])}</p>}
    {skillErrors.map(link => <p className="inline-error" key={link.accountId}>{skillOwners.get(link.accountId)}: {displayMessage(link.error)}</p>)}
    {state.skillLinks.some(link => !link.checking && (link.error || link.status === 'conflict')) && <Button type="button" small icon="refresh" disabled={locked} onClick={() => void run({ type: 'settings.update', settings: { sharedSkills: state.settings.sharedSkills }, expected: { sharedSkills: state.settings.sharedSkills } }, t("공유 스킬 상태를 다시 확인했습니다."))}>{t("공유 스킬 다시 확인")}</Button>}
    {actions}
  </form>;
}

export const GeneralSettings = memo(function GeneralSettings({ state, busy, act, openStorage, openTerminal }: Props) {
  const waiting = Object.keys(state.settingsApplication?.pending ?? {}), panel = { state, busy, act };
  // One panel reports the settings that are not applied yet.
  const owner = waiting.some(key => pathSettings.has(key)) ? 'paths' : waiting.some(key => displaySettings.has(key)) ? 'display' : 'launch';
  return <>
    <CliPaths {...panel} pending={owner === 'paths'}/>
    <TerminalPanel state={state} open={openTerminal}/>
    <CliDisplay {...panel} pending={owner === 'display'}/>
    <LaunchSettings {...panel} pending={owner === 'launch'}/>
    <AlertSettings {...panel}/>
    <section className="settings-panel panel" aria-label={t("데이터 저장 위치")}><h2 data-focus="data" tabIndex={-1}>{t("데이터 저장 위치")}</h2><code title={state.dataDirectory}>{displayPath(state.dataDirectory, state.home)}</code><p>{t("계정 목록·예약·활동 기록은 이 기기에 저장됩니다. 로그인 비밀 값은 화면이나 활동 기록에 저장하지 않습니다.")}</p>
      {openStorage && state.cliSeparation.status === 'connected' && <Button type="button" icon="database" data-focus="conversations" aria-haspopup="dialog" onClick={openStorage}>{t("Codex 대화 저장 공간")}</Button>}
    </section>
  </>;
});

/** Saved settings that macOS or a CLI has not taken yet. */
function PendingSettings({ state, disabled, reapply }: { state: SettingsState; disabled: boolean; reapply: (state: SettingsState) => Promise<void> }) {
  return state.settingsApplication && <div className="detail-section"><p className="inline-error" role="alert" data-result tabIndex={-1}>{displayMessage(state.settingsApplication.error) || t("저장한 설정의 적용이 필요합니다.")}</p>
    <Button type="button" disabled={disabled} onClick={() => void reapply(state)}>{t("저장한 설정 다시 적용")}</Button></div>;
}

type Switchable = 'closeToTray' | 'launchAtLogin' | 'trayQuota' | 'hideEmails' | 'quotaAlerts' | 'workAlerts';

/** The settings that one panel saves as they change. */
export function useImmediateSettings({ state, busy, act, changed }: { state: Pick<Snapshot, 'settings'>; changed?: () => void } & Pick<Props, 'busy' | 'act'>) {
  const [changes, setChanges] = useState<Partial<Settings>>({}), [refused, setRefused] = useState<{ key: keyof Settings; message: string }>();
  const saving = Object.keys(changes).length > 0, settings = { ...state.settings, ...changes };
  // The control keeps focus while its own change is saved, and shows the saved value again if that fails.
  const control = { disabled: busy && !saving, 'aria-busy': saving || undefined };
  const wanted = useRef<Partial<Settings>>({});
  async function save<K extends keyof Settings>(key: K, value: Settings[K]) {
    const saving = key in wanted.current;
    Object.assign(wanted.current, { [key]: value });
    setChanges(current => ({ ...current, [key]: value })); setRefused(undefined); changed?.();
    if (saving) return;
    try {
      // A choice made while an earlier one is saved goes next, so the last choice wins.
      for (let saved = settings[key]; saved !== wanted.current[key];) {
        const sent = wanted.current[key]!;
        await act({ type: 'settings.update', settings: { [key]: sent }, expected: { [key]: saved } }, undefined, true);
        saved = sent;
      }
    } catch (failure) { setRefused({ key, message: failureMessage(failure) }); }
    finally { delete wanted.current[key]; setChanges(current => { const rest = { ...current }; delete rest[key]; return rest; }); }
  }
  const reason = (key: keyof Settings) => refused?.key === key && <p className="inline-error" role="alert">{displayMessage(refused.message)}</p>;
  const option = (key: Switchable, label: string, help?: string) => <>
    <SwitchField {...control} label={label} help={help} checked={settings[key]} onChange={value => void save(key, value)}/>
    {reason(key)}
  </>;
  return { settings, control, save, reason, option };
}

function LaunchSettings({ state, busy, act, pending }: PanelProps) {
  const { error, notice, setNotice, reapply } = useRun(act);
  const { settings, control, save, reason, option } = useImmediateSettings({ state, busy, act, changed: () => setNotice('') });
  return <form className="settings-panel panel" onSubmit={event => event.preventDefault()}><h2 data-focus="launch" tabIndex={-1}>{t("실행과 연결")}</h2><p>{t("바꾸면 바로 저장됩니다.")}</p>
    <label className="field">{t("터미널 화면 읽기")}<select {...control} aria-label={t("터미널 화면 읽기")} value={settings.terminalScreenReaderMode} onChange={e => void save("terminalScreenReaderMode", e.target.value as Settings["terminalScreenReaderMode"])}><option value="auto">{t("자동 · Mac 화면 읽기 감지")}</option><option value="on">{t("항상 켜기")}</option><option value="off">{t("끄기")}</option></select><small>{t("화면 읽기에 CLI 출력을 제공하며 열린 터미널에도 적용됩니다.")}</small></label>
    {reason('terminalScreenReaderMode')}
    {option('closeToTray', t("창을 닫아도 백그라운드에서 실행"), t("앱을 완전히 종료하면 원래 CLI로 돌아갑니다. 메뉴 막대에 두면 연동과 자동 개시가 계속됩니다. 컴퓨터가 잠들면 자동 개시가 멈춥니다."))}
    {option('launchAtLogin', t("Mac 로그인 시 실행"))}
    {pending && <PendingSettings state={state} disabled={busy} reapply={reapply}/>}
    {error && <p className="inline-error" role="alert" data-result tabIndex={-1}>{displayMessage(error)}</p>}
    {notice && <ResultNote>{displayMessage(notice)}</ResultNote>}
  </form>;
}

function AlertSettings(props: Omit<PanelProps, 'pending'>) {
  const { option } = useImmediateSettings(props);
  return <form className="settings-panel panel" onSubmit={event => event.preventDefault()}><h2 data-focus="alerts" tabIndex={-1}>{t("알림")}</h2><p>{t("바꾸면 바로 저장됩니다.")}</p>
    {option('quotaAlerts', t("한도 알림"), t("5시간·주간·Fable 한도가 10% 이하로 남거나 그 뒤에 리셋되면 Mac 알림으로 알려 줍니다."))}
    {option('workAlerts', t("작업 알림"), t("SwapDesk에서 실행한 작업이 승인이나 답변을 기다리거나, 1분 넘게 걸린 요청이 끝나거나 실패하면 알립니다. 지금 보고 있는 작업은 알리지 않습니다."))}
  </form>;
}
