import { accountLabel } from '../shared/account-label';
import { Button } from './Button';
import { t, displayMessage } from './i18n';
import { useLayoutEffect, useRef, useState } from 'react';
import type { Account, Command, PermissionPreview } from '../shared/types';

export function ProfilePermissions({ account, accounts, busy, act }: { account: Account; accounts: Account[]; busy: boolean; act: (command: Command, success?: string, callerHandlesError?: boolean) => Promise<unknown> }) {
  const [source, setSource] = useState('default');
  const [preview, setPreview] = useState<PermissionPreview | null>(null);
  const [error, setError] = useState('');
  const [applied, setApplied] = useState(false);
  const [working, setWorking] = useState<'preview' | 'apply' | null>(null);
  const inspect = useRef<HTMLButtonElement>(null), summary = useRef<HTMLParagraphElement>(null);
  const previous = useRef(preview);
  useLayoutEffect(() => {
    if (busy || previous.current === preview) return;
    previous.current = preview;
    if (document.activeElement === document.body) (preview ? summary : inspect).current?.focus();
  }, [busy, preview]);
  if (!account.owned) return null;
  return <section aria-label={t("실행 권한 가져오기")}>
    <p>{t("가져온 권한은 이 계정에만 적용됩니다. 공통 권한으로 복귀하면 이후 변경 사항을 같은 서비스 계정과 공유합니다.")}</p>
    <label className="field">{t("권한을 가져올 프로필")}<select aria-label={t("권한을 가져올 프로필")} disabled={busy} value={source} onChange={e => { setSource(e.target.value); setPreview(null); setError(''); setApplied(false); }}>
      <option value="shared">{t("공통 권한으로 복귀")}</option>
      <option value="default">{t("기본 ~/.")}{account.provider}</option>
      {accounts.filter(a => a.provider === account.provider && a.owned && a.id !== account.id).map(a => <option key={a.id} value={a.id}>{accountLabel(a, accounts)}</option>)}
    </select></label>
    {!preview && <Button ref={inspect} type="button" disabled={busy || !!working} busy={working === 'preview'} onClick={() => { setError(''); setApplied(false); setWorking('preview'); void act({ type: 'account.permissions.preview', id: account.id, source }, undefined, true).then(value => setPreview(value as PermissionPreview)).catch(e => setError(e.message)).finally(() => setWorking(null)); }}>{t("가져올 권한 확인")}</Button>}
    {preview && <>
      <p role="status" ref={summary} tabIndex={-1}>{source === 'shared' ? t("공통 권한으로 복귀") : t("실행 권한은 이 계정에서만 관리합니다.")}</p>
      <ul>{preview.summary.map(line => <li key={line}>{(() => {
      const split = line.indexOf(': ');
      return split < 0 ? displayMessage(line) : t(line.slice(0, split) + ': {0}', [displayMessage(line.slice(split + 2))]);
    })()}</li>)}</ul><p className="form-help">{t("권한 항목만 교체합니다. 기존 설정 파일은 같은 폴더에 백업합니다. 명령어 옵션·프로젝트 설정·관리자 정책이 있으면 CLI에서 우선 적용될 수 있습니다.")}</p><div className="modal-actions">
      <Button type="button" disabled={busy || !!working} onClick={() => setPreview(null)}>{t("취소")}</Button>
      <Button primary type="button" disabled={busy || !!working} busy={working === 'apply'} onClick={() => { setError(''); setWorking('apply'); void act({ type: 'account.permissions.apply', id: account.id, source, revision: preview.revision }, undefined, true).then(() => { setPreview(null); setApplied(true); }).catch(e => { setPreview(null); setError(e.message); }).finally(() => setWorking(null)); }}>{t("이 권한으로 변경")}</Button>
    </div></>}
    {error && <p className="inline-error" role="alert">{displayMessage(error)}</p>}
    {applied && <p role="status">{t("권한 설정을 저장했습니다. CLI를 종료하고 다시 실행하세요.")}</p>}
  </section>;
}
