import { workspaceGoalDescription } from '../shared/goal-presentation';
import { useEffect, useRef, useState } from 'react';
import type { Command, WorkspaceGoalView, WorkspaceInspection } from '../shared/types';
import { Button } from './Button';
import { displayMessage, intlLocale, t } from './i18n';

function GoalVersion({ goal }: { goal: WorkspaceGoalView }) {
  return <small>{workspaceGoalDescription(goal, t, intlLocale())} · <code>{goal.path}</code></small>;
}

export function WorkspaceConflictPanel({ accountId, busy = false, act, onPending }: {
  accountId: string;
  busy?: boolean;
  act?: (command: Command, success?: string, callerHandlesError?: boolean) => Promise<unknown>;
  onPending?: (pending: boolean) => void;
}) {
  const [choices, setChoices] = useState<Record<string, 'original' | 'shared'>>({});
  const [inspection, setInspection] = useState<WorkspaceInspection>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const owner = useRef(0);
  const running = useRef(false);
  const onPendingRef = useRef(onPending);
  onPendingRef.current = onPending;
  useEffect(() => {
    owner.current++;
    setInspection(undefined);
    setError('');
    setPending(false);
    if (running.current) {
      running.current = false;
      onPendingRef.current?.(false);
    }
    return () => {
      owner.current++;
      if (running.current) {
        running.current = false;
        onPendingRef.current?.(false);
      }
    };
  }, [accountId]);
  const isChoice = (conflict: WorkspaceInspection['conflicts'][number]) => conflict.missingShared || conflict.kind === 'goal' || conflict.kind === 'transcript';
  const hasChoice = inspection?.conflicts.some(isChoice) ?? false;
  const invoke = (command: Command) => act ? act(command, undefined, true) : window.relay.invoke(command);
  const run = async (resolve = false) => {
    if (running.current || busy) return;
    const request = ++owner.current;
    running.current = true;
    setPending(true);
    onPendingRef.current?.(true);
    setError('');
    try {
      if (resolve && inspection) {
        const selections = !hasChoice ? {} : { selections: inspection.conflicts.map(conflict => ({ path: conflict.path, use: isChoice(conflict) ? choices[conflict.path] : 'shared' as const })) };
        await invoke({ type: 'account.workspace.resolve', id: accountId, revision: inspection.revision, ...selections });
        if (request !== owner.current) return;
      }
      const result = await invoke({ type: 'account.workspace.inspect', id: accountId }) as WorkspaceInspection;
      if (request === owner.current) { setInspection(result); setChoices({}); }
    } catch (failure) { if (request === owner.current) { setInspection(undefined); setError(failure instanceof Error ? failure.message : t('공통 파일을 확인하지 못했습니다.')); } }
    finally {
      if (request === owner.current) {
        running.current = false;
        setPending(false);
        onPendingRef.current?.(false);
      }
    }
  };
  const locked = pending || busy;
  const missingChoice = Boolean(inspection?.conflicts.some(conflict => isChoice(conflict) && !choices[conflict.path]));
  return <section aria-label={t('공통 파일 충돌')}>
    <p className="form-help" style={{ marginTop: 0, marginBottom: 'var(--dos-space-4)' }}>{t('여러 계정이 공유하는 설정·대화 파일이 계정 원본과 다른지 확인합니다.')}</p>
    <Button type="button" small busy={pending} disabled={locked} onClick={() => void run()}>{t('공통 파일 충돌 확인')}</Button>
    {error && <p className="inline-error" role="alert">{displayMessage(error)}</p>}
    {inspection && !inspection.conflicts.length && (inspection.incomplete
      ? <><p className="form-help" role="status">{t('중단된 연결이 있습니다. 남은 작업 폴더를 연결한 뒤 분리할 수 있습니다.')}</p>
        <Button type="button" primary busy={pending} disabled={locked} onClick={() => void run(true)}>{t('작업 폴더 연결 완료')}</Button></>
      : <p className="form-help" role="status">{t('확인된 공통 파일 충돌이 없습니다.')}</p>)}
    {!!inspection?.conflicts.length && <>
      <p>{!hasChoice ? t('아래 공통본을 사용하며, 계정 원본은 보관 폴더에 보존합니다. 내용을 확인한 뒤 연결하세요.') : t('계속 사용할 내용을 항목마다 선택하세요.')}</p>
      <ul>{inspection.conflicts.map(conflict => <li key={conflict.path}><strong>{conflict.path}</strong>{!isChoice(conflict) ? <><p>{t('사용할 공통본')}: <code>{conflict.shared}</code></p><p>{t('보존할 계정 원본')}: <code>{conflict.original}</code></p></> :
        <fieldset disabled={locked}>
          <legend>{conflict.missingShared ? t('공통본 없음') : conflict.kind === 'goal' ? t('Codex Goal (자동 실행 작업 목표)') : t('대화 기록')} · {t('계속 사용할 내용')}</legend>
          {conflict.kind === 'goal' && <p className="form-help" style={{ marginTop: 0, marginBottom: 'var(--dos-space-3)' }}>{t('Codex Goal은 Codex 자동 실행 작업의 목표·진행 상태 파일입니다.')}</p>}
          {(['shared', 'original'] as const).map(side => <label className="checkbox-field" key={side}>
            <input type="radio" name={conflict.path} checked={choices[conflict.path] === side} onChange={() => setChoices(previous => ({ ...previous, [conflict.path]: side }))}/>
            <span>{conflict.missingShared ? side === 'shared' ? t('복원하지 않고 보관본 유지') : t('계정 원본으로 공통본 복원') : side === 'shared' ? t('공통본') : t('계정 원본')}
              {conflict.goal ? <GoalVersion goal={conflict.goal[side]}/> : <small>{conflict[side]}</small>}
            </span></label>)}
        </fieldset>}</li>)}</ul>
      <Button type="button" primary busy={pending} disabled={locked || missingChoice} title={missingChoice ? t('계속 사용할 내용을 항목마다 선택하세요.') : undefined} onClick={() => void run(true)}>{!hasChoice ? t('공통본 사용 및 원본 보존') : t('선택한 내용으로 계속')}</Button>
    </>}
  </section>;
}
