import { memo, useId, useState } from 'react';
import type { Command, Snapshot } from '../shared/types';
import { updateBlockerMessages, updateUnavailableMessages } from '../shared/app-updates-copy';
import { useActionFocus } from './action-focus';
import { Button } from './Button';
import { formatFullDateTime, t, displayMessage } from './i18n';
import { Icon } from './icons';
import { RunningWork } from './RunningWork';
import { SwitchField } from './SwitchField';
import { isRunning } from '../shared/running-work';

type Props = { state: Snapshot; busy: boolean; deferred?: boolean; act: (command: Command, success?: string, callerHandlesError?: boolean) => Promise<unknown>; defer: () => void; openWork: (id: string) => void };
export const AppUpdatesPanel = memo(function AppUpdatesPanel({ state, busy, deferred = false, act, defer, openWork }: Props) {
  const heading = useId(), detail = useId(), blockers = useId();
  const [pending, setPending] = useState(false), [error, setError] = useState('');
  const [pendingSettings, setPendingSettings] = useState<Partial<Pick<Snapshot['settings'], 'automaticUpdateChecks' | 'autoDownloadUpdates'>>>({});
  const update = state.updates;
  const canDownload = update.status === 'available' || (update.status === 'error' && !!update.version);
  const locked = busy || pending || update.status === 'installing', holdFocus = useActionFocus(locked);
  async function run(command: Command) {
    holdFocus(); setPending(true); setError('');
    try { await act(command, undefined, true); } catch (failure) { setError(failure instanceof Error ? failure.message : t('처리하지 못했습니다. 다시 시도하세요.')); }
    finally { setPending(false); setPendingSettings({}); }
  }
  function toggleSetting(key: 'automaticUpdateChecks' | 'autoDownloadUpdates', value: boolean) {
    setPendingSettings({ [key]: value });
    void run({ type: 'settings.update', settings: { [key]: value }, expected: { [key]: state.settings[key] } });
  }
  const status = update.status === 'checking' ? '새 버전을 확인하고 있습니다.'
    : update.status === 'current' ? '최신 버전입니다.'
    : update.status === 'downloading' ? '업데이트를 다운로드하고 있습니다.'
    : update.status === 'ready' ? '다운로드가 완료되었습니다. 준비되면 재시작하세요.'
    : update.status === 'installing' ? '작업을 저장하고 업데이트 설치를 준비하고 있습니다.'
    : update.status === 'available' ? '새 버전을 사용할 수 있습니다.'
    : update.status === 'error' ? '업데이트를 완료하지 못했습니다.'
    : '새 버전을 확인할 수 있습니다.';
  const listed = update.blockers.includes('sessions') && state.sessions.some(isRunning);
  const blocked = update.blockers.filter(reason => reason !== 'sessions' || !listed).map(reason => t(updateBlockerMessages[reason])).join(' ');
  const statusIcon = !update.enabled ? 'info'
    : update.status === 'error' ? 'alert'
    : update.status === 'ready' || update.status === 'current' ? 'check'
    : update.status === 'available' || update.status === 'downloading' ? 'download'
    : 'refresh';
  const statusTone = !update.enabled ? undefined
    : update.status === 'error' ? 'danger'
    : update.status === 'ready' || update.status === 'current' ? 'success' : 'accent';
  const spinning = update.status === 'checking' || update.status === 'installing';
  return <section className="settings-panel panel app-updates" aria-labelledby={heading}>
    <h2 id={heading} tabIndex={-1} data-focus="updates">{t('앱 업데이트')}</h2>
    <p>{t('현재 버전 {0}', [update.currentVersion])}{update.version && ` · ${t('새 버전 {0}', [update.version])}`}</p>
    {update.artifactVersion && canDownload && <p className="form-help">{update.artifactVersion === update.version
      ? t('설치 파일이 변경되었습니다. 업데이트를 다시 다운로드하세요.')
      : t('다운로드된 버전 {0} · 새 버전을 다운로드한 뒤 설치하세요.', [update.artifactVersion])}</p>}
    {update.artifactVersion && !update.version && ['current', 'error'].includes(update.status) &&
      <p className="form-help">{t('이전에 다운로드한 버전({0})은 현재 설치할 수 없습니다.', [update.artifactVersion])}</p>}
    <p id={detail} role="status" className={`row-controls${spinning ? ' terminal-loading' : ''}`} aria-busy={spinning || undefined}><Icon name={statusIcon} className={statusTone}/><span>{t(update.unavailableReason ? updateUnavailableMessages[update.unavailableReason] : status)}</span></p>
    {update.checkedAt !== null && <p className="form-help">{t('마지막 확인 {0}', [formatFullDateTime(update.checkedAt)])}</p>}
    {update.progress && <div><p>{t('{0}% 다운로드됨', [Math.floor(update.progress.percent)])}</p><progress aria-label={t('업데이트 다운로드')} aria-valuenow={Math.floor(update.progress.percent)} max={100} value={update.progress.percent}/></div>}
    {(update.error || error) && <p className="inline-error" role="alert">{displayMessage(error || update.error || '')}</p>}
    {update.notes && <details><summary>{t('이번 버전의 변경 사항')}</summary><p className="update-notes">{update.notes}</p></details>}
    <div className="detail-toolbar">
      <Button small type="button" icon="refresh" aria-busy={update.status === 'checking' || undefined} disabled={locked || !update.enabled || ['checking', 'downloading'].includes(update.status)} aria-describedby={detail} onClick={() => void run({ type: 'updates.check' })}>{t('업데이트 확인')}</Button>
      {canDownload && <Button primary small type="button" icon="download" disabled={locked} onClick={() => void run({ type: 'updates.download' })}>{t('업데이트 다운로드')}</Button>}
      {update.status === 'downloading' && <Button small type="button" disabled={pending} onClick={() => void run({ type: 'updates.cancel' })}>{t('다운로드 취소')}</Button>}
      {update.status === 'ready' && <>{!deferred && <Button small type="button" disabled={locked} onClick={defer}>{t('나중에')}</Button>}<Button primary small type="button" disabled={locked || !update.canInstall} aria-describedby={update.blockers.length ? blockers : undefined} title={blocked || undefined} onClick={() => void run({ type: 'updates.install' })}>{t('재시작하여 업데이트')}</Button></>}
    </div>
    {update.status === 'ready' && update.blockers.length > 0 && <div id={blockers}>
      {listed && <RunningWork sessions={state.sessions} message={t(updateBlockerMessages.sessions)} open={openWork}/>}
      {blocked && <p role="status" className="form-help">{blocked}</p>}
    </div>}
    <p className="form-help">{t('설치는 재시작을 선택할 때 진행합니다. 로그인, 설정, 대화 기록을 보존합니다.')}</p>
    <div className="detail-section"><p>{t('바꾸면 바로 저장됩니다.')}</p>
      <SwitchField disabled={locked} label={t('새 버전 자동 확인')} help={t('앱 시작 시와 6시간마다 확인합니다.')}
        checked={pendingSettings.automaticUpdateChecks ?? state.settings.automaticUpdateChecks} onChange={value => toggleSetting('automaticUpdateChecks', value)}/>
      <SwitchField disabled={locked} label={t('새 버전 자동 다운로드')} help={t('다운로드가 완료되면 알려드립니다. 설치 시점은 직접 선택합니다.')}
        checked={pendingSettings.autoDownloadUpdates ?? state.settings.autoDownloadUpdates} onChange={value => toggleSetting('autoDownloadUpdates', value)}/>
    </div>
  </section>;
});
