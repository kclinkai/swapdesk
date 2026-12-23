import { t, displayMessage } from './i18n';
import { memo, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { Command, Provider, Settings, Snapshot } from '../shared/types';
import { managedWorkReason, settingAvailable } from '../shared/settings-availability';
import { useActionFocus } from './action-focus';
import { Button } from './Button';
import { displayPath } from '../shared/display-path';

const providerName = (provider: Provider) => provider === 'claude' ? 'Claude Code' : 'Codex';
type SettingsState = Pick<Snapshot, 'accounts' | 'cli' | 'cliSeparation' | 'dataDirectory' | 'home' | 'settings' | 'settingsApplication' | 'skillLinks'>;
type Props = { openStorage?: () => void; state: SettingsState; busy: boolean; act: (command: Command, success?: string, callerHandlesError?: boolean) => Promise<unknown> };
export const GeneralSettings = memo(function GeneralSettings({ state, busy, act, openStorage }: Props) {
  const cliLabel = useId();
  const [settings, setSettings] = useState<Settings>(() => ({ ...state.settings }));
  const [saving, setSaving] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState(''), [found, setFound] = useState('');
  const baseline = useRef<Partial<Settings>>({}), latest = useRef(state.settings), submitting = useRef(false);
  latest.current = state.settings;
  const holdFocus = useActionFocus(saving);
  const keys = Object.keys(baseline.current) as Array<keyof Settings>;
  const dirty = keys.length > 0, locked = busy || saving;
  const managedUnavailable = state.cliSeparation.status !== 'connected';
  const managedLocked = locked || managedUnavailable;
  const pathLocked = locked || !settingAvailable(state.cliSeparation.status, 'claudePath');
  const applicable = (key: keyof Settings) => settingAvailable(state.cliSeparation.status, key);
  const managedDraft = keys.some(key => !applicable(key));
  const canRetry = (Object.keys(state.settingsApplication?.pending ?? {}) as (keyof Settings)[]).every(applicable);
  const conflict = !saving && keys.some(key => state.settings[key] !== baseline.current[key]);
  const skillErrors = state.skillLinks.filter(link => link.error);
  const skillOwners = new Map<string, string>();
  if (skillErrors.length) {
    for (const { id, name } of state.accounts) if (!skillOwners.has(id)) skillOwners.set(id, name);
  }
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
    setSettings(draft => ({ ...draft, [key]: value })); setError(''); setNotice(''); setFound('');
  }
  function cancel() { baseline.current = {}; setSettings({ ...latest.current }); setError(''); setNotice(''); }
  async function run(command: Command, success?: string) {
    if (submitting.current) return;
    holdFocus(); submitting.current = true; setSaving(true); setError(''); setNotice(''); setFound('');
    try { const result = await act(command, undefined, true); if (success) setNotice(success); return result; }
    catch (failure) { setError(failure instanceof Error ? failure.message : t("처리하지 못했습니다. 다시 시도하세요.")); }
    finally { submitting.current = false; setSaving(false); }
  }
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
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (submitting.current || busy || !dirty || conflict || managedDraft) return;
    const patch: Partial<Settings> = {};
    for (const key of keys) Object.assign(patch, { [key]: settings[key] });
    const result = await run({ type: 'settings.update', settings: patch, expected: { ...baseline.current } });
    if (result && typeof result === 'object' && 'settings' in result) {
      baseline.current = {}; setSettings({ ...(result as Snapshot).settings }); setNotice((result as Snapshot).settingsApplication?.error ? '' : t("설정을 저장했습니다."));
    }
  }
  async function reapply(pending: Partial<Settings>) {
    const expected = Object.fromEntries(Object.keys(pending).map(key => [key, state.settings[key as keyof Settings]]));
    const result = await run({ type: 'settings.update', settings: pending, expected });
    if (result && !(result as Snapshot).settingsApplication) setNotice(t("저장한 설정을 적용했습니다."));
  }
  return <>
    <form className="settings-panel panel" onSubmit={save}><h2 tabIndex={-1} data-focus="cli-paths">{t("CLI 연결")}</h2>{managedUnavailable && <p className="form-help">{displayMessage(managedWorkReason(state.cliSeparation.status))}</p>}{state.cliSeparation.status !== 'unavailable' && <><p>{state.cliSeparation.status === 'detached' ? t("실행 파일을 옮겼다면 새 경로를 저장한 뒤 터미널 연동에서 계정 명령을 다시 복사하세요.") : t("자동으로 찾은 실행 파일을 사용하거나 직접 경로를 지정하세요.")}</p>{(['claude', 'codex'] as const).map(provider => <div className="field" key={provider}><label htmlFor={`${cliLabel}-${provider}`}>{providerName(provider)}</label><input id={`${cliLabel}-${provider}`} disabled={pathLocked} value={settings[`${provider}Path`]} placeholder={state.cli[provider].path || t("실행 파일의 절대 경로")} onChange={e => edit(`${provider}Path`, e.target.value)}/><small>{state.cli[provider].available ? `${state.cli[provider].version ?? t("연결됨")} · ${state.cli[provider].path}` : (displayMessage(state.cli[provider].reason) || t("CLI를 찾지 못했습니다. 설치한 뒤 다시 찾거나 실행 파일을 선택하세요."))}</small><div className="row-controls" style={{ flexWrap: 'wrap' }}><Button type="button" small disabled={pathLocked} onClick={() => void choose(provider)}>{t("실행 파일 선택")}</Button><Button type="button" small disabled={locked} onClick={() => void run({ type: "clipboard.copy", text: provider === "claude" ? "https://code.claude.com/docs/en/setup" : "https://developers.openai.com/codex/cli/" }, t("공식 설치 안내 주소를 복사했습니다. 브라우저에 붙여넣으세요."))}>{t("공식 설치 안내 주소 복사")}</Button></div></div>)}<Button type="button" small icon="refresh" disabled={locked} onClick={() => void findClis()}>{t("CLI 다시 찾기")}</Button>{found && <p className="form-help" role="status">{found}</p>}<p className="form-help">{t("직접 지정한 경로는 설정 저장 후 적용됩니다. 빈 경로는 자동 탐색을 사용합니다.")}</p></>}<div className="detail-section"><h2 data-focus="cli-display" tabIndex={-1}>{t("CLI 표시와 스킬")}</h2><p>{t("터미널 연동 또는 앱에서 새로 실행한 CLI에 적용됩니다.")}</p><label className="checkbox-field"><input disabled={managedLocked} type="checkbox" checked={settings.unifiedStatusline} onChange={e => edit("unifiedStatusline", e.target.checked)}/><span>{t("공통 상태줄 사용")}<small>{t("모델·문맥 잔여·작업 폴더를 표시합니다. Claude에는 계정과 한도별 잔여량·리셋 날짜/시간(Mac 현지 시간)도 표시합니다. 끄면 기존 상태줄 설정을 사용합니다.")}</small></span></label><label className="checkbox-field"><input disabled={managedLocked} type="checkbox" checked={settings.accountBanner} onChange={e => edit("accountBanner", e.target.checked)}/><span>{t("시작할 때 계정 표시")}<small>{t("두 CLI에 선택한 계정 이름과 이메일을 표시합니다. Codex 하단에는 계정을 고정할 수 없으며 시작 안내는 화면 갱신 시 사라질 수 있습니다.")}</small></span></label><label className="checkbox-field"><input disabled={managedLocked} type="checkbox" checked={settings.sharedSkills} onChange={e => edit("sharedSkills", e.target.checked)}/><span>{t("기본 폴더의 스킬 공유")}<small>{t("~/.claude/skills · ~/.codex/skills의 변경을 함께 사용합니다. 기존 계정 스킬은 백업하며, 끄면 원래 폴더로 복원합니다.")}</small></span></label><p className="form-help">{t("로그인 정보는 계정별로 유지합니다. 공통 설정 변경은 다음 실행·재개부터 적용되며 상태줄 갱신과 스킬 다시 읽기는 각 CLI에 따릅니다.")}</p>{!managedUnavailable && state.settings.sharedSkills && <p className="form-help">{t("{0} / {1}개 계정의 스킬 공유 중", [state.skillLinks.filter(link => link.status === 'shared').length, state.accounts.length])}</p>}{skillErrors.map(link => <p className="inline-error" key={link.accountId}>{skillOwners.get(link.accountId)}: {displayMessage(link.error)}</p>)}{state.skillLinks.some(link => link.error || link.status === 'conflict') && <Button type="button" small icon="refresh" disabled={managedLocked} onClick={() => void run({ type: 'settings.update', settings: { sharedSkills: state.settings.sharedSkills }, expected: { sharedSkills: state.settings.sharedSkills } }, t("공유 스킬 상태를 다시 확인했습니다."))}>{t("공유 스킬 다시 확인")}</Button>}</div><div className="detail-section"><h2 data-focus="launch" tabIndex={-1}>{t("실행과 연결")}</h2><label className="field">{t("터미널 화면 읽기")}<select disabled={locked} aria-label={t("터미널 화면 읽기")} value={settings.terminalScreenReaderMode} onChange={e => edit("terminalScreenReaderMode", e.target.value as Settings["terminalScreenReaderMode"])}><option value="auto">{t("자동 · Mac 화면 읽기 감지")}</option><option value="on">{t("항상 켜기")}</option><option value="off">{t("끄기")}</option></select><small>{t("화면 읽기에 CLI 출력을 제공하며 열린 터미널에도 적용됩니다.")}</small></label><label className="checkbox-field"><input disabled={locked} type="checkbox" checked={settings.closeToTray} onChange={e => edit("closeToTray", e.target.checked)}/><span>{t("창을 닫아도 백그라운드에서 실행")}<small>{t("앱을 완전히 종료하면 기본 CLI로 돌아갑니다. 메뉴 막대에 두면 연동과 자동 개시가 계속됩니다. 컴퓨터가 잠들면 자동 개시가 멈춥니다.")}</small></span></label><label className="checkbox-field"><input disabled={locked} type="checkbox" checked={settings.launchAtLogin} onChange={e => edit("launchAtLogin", e.target.checked)}/><span>{t("Mac 로그인 시 실행")}</span></label><label className="checkbox-field"><input disabled={locked} type="checkbox" checked={settings.trayQuota} onChange={e => edit("trayQuota", e.target.checked)}/><span>{t("메뉴 막대에 남은 한도 표시")}<small>{t("새 터미널에서 사용할 계정의 5시간·주간 한도 중 더 적게 남은 값을 아이콘 옆에 표시합니다.")}</small></span></label><label className="checkbox-field"><input disabled={locked} type="checkbox" checked={settings.hideEmails} onChange={e => edit("hideEmails", e.target.checked)}/><span>{t("이메일 가리기")}<small>{t("앱과 메뉴 막대에서 계정 이메일을 a***@example.com처럼 표시합니다. 직접 지은 이름, 터미널 안의 출력, 복사하거나 내보낸 자료는 가리지 않습니다.")}</small></span></label></div><div className="detail-section"><h2 data-focus="alerts" tabIndex={-1}>{t("알림")}</h2><label className="checkbox-field"><input disabled={locked} type="checkbox" checked={settings.quotaAlerts} onChange={e => edit("quotaAlerts", e.target.checked)}/><span>{t("한도 알림")}<small>{t("5시간·주간·Fable 한도가 10% 이하로 남거나 그 뒤에 리셋되면 Mac 알림으로 알려 줍니다.")}</small></span></label><label className="checkbox-field"><input disabled={locked} type="checkbox" checked={settings.workAlerts} onChange={e => edit("workAlerts", e.target.checked)}/><span>{t("작업 알림")}<small>{t("SwapDesk에서 실행한 작업이 승인이나 답변을 기다리거나, 1분 넘게 걸린 요청이 끝나거나 실패하면 알립니다. 지금 보고 있는 작업은 알리지 않습니다.")}</small></span></label></div>{state.settingsApplication && <div className="detail-section"><p className="inline-error" role="alert" data-result tabIndex={-1}>{displayMessage(state.settingsApplication.error) || t("저장한 설정의 적용이 필요합니다.")}</p><Button type="button" disabled={locked || dirty || !canRetry} onClick={() => void reapply(state.settingsApplication!.pending)}>{t("저장한 설정 다시 적용")}</Button></div>}{error && <p className="inline-error" role="alert" data-result tabIndex={-1}>{displayMessage(error)}</p>}{notice && <p className="form-help" role="status" data-result tabIndex={-1}>{displayMessage(notice)}</p>}{conflict && <p className="inline-error" role="alert">{t("편집 중인 설정이 다른 작업에서 변경됐습니다. 편집 취소로 최신 설정을 가져온 뒤 다시 설정하세요.")}</p>}<div className={dirty ? "modal-actions save-draft" : "modal-actions"}>{dirty && <span>{t("변경 {0}개 · 저장 전", [keys.length])}</span>}<Button type="button" disabled={locked || !dirty} onClick={cancel}>{t("편집 취소")}</Button><Button primary type="submit" disabled={!dirty || conflict || busy || managedDraft} busy={saving}>{t("설정 저장")}</Button></div></form>
    <section className="settings-panel panel" aria-label={t("데이터 저장 위치")}><h2 data-focus="data" tabIndex={-1}>{t("데이터 저장 위치")}</h2><code title={state.dataDirectory}>{displayPath(state.dataDirectory, state.home)}</code><p>{t("계정 목록·예약·활동 기록은 이 기기에 저장됩니다. 로그인 비밀 값은 화면이나 활동 기록에 저장하지 않습니다.")}</p>
      {openStorage && !managedUnavailable && <Button type="button" icon="database" data-focus="conversations" aria-haspopup="dialog" onClick={openStorage}>{t("Codex 대화 저장 공간")}</Button>}
    </section>
  </>;
});
