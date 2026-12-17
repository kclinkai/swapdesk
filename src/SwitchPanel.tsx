import { formatShortDateTime, t, displayMessage } from './i18n';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Account, Command, Snapshot, SwitchOperation, SwitchPhase, SwitchPreview } from '../shared/types';
import { codexAccessBlockReason } from '../shared/codex-access';
import { terminalAccountSelection } from './dashboard-model';
import { accountLabels } from '../shared/account-label';
import { accountQuotas, quotaReading } from './AccountUsage';
import { displayPath } from './display-path';
import { sessionLabel } from './session-label';
import { switchReferences } from '../shared/switch-operation';
import { Button } from './Button';
import { Modal } from './Modal';

const phases: Record<SwitchPhase, string> = {
  planned: '전환 대기', 'source-stopped': '기존 작업 종료', prepared: '대화 준비 완료',
  'target-starting': '작업 시작 중', completed: '전환 완료', failed: '전환 실패',
  'not-attempted': '미실행', 'recovery-required': '복구 선택 필요', 'source-restored': '기존 계정 복구 완료',
};

function operationTitle(operation: SwitchOperation, target: string) {
  if (operation.status !== 'complete') {
    const status = operation.status === 'running' ? t("진행 중") : operation.status === 'partial' ? t("일부 완료") : t("복구 필요");
    return t("최초 전환 대상: {0} · {1}", [target, status]);
  }
  const restored = operation.entries.filter(entry => entry.phase === 'source-restored').length;
  if (!restored) return t("전환 완료 · {0}", [target]);
  if (restored === operation.entries.length) return t("기존 계정 복구 완료");
  return t("전환 {0}개 · 기존 계정 복구 {1}개", [operation.entries.length - restored, restored]);
}

export function SwitchPanel({ state, target, initialSessionId, close, openTerminal, busy, act }: {
  state: Snapshot; target: Account | null; initialSessionId?: string; close: () => void; openTerminal?: () => void; busy: boolean;
  act: (command: Command, success?: string, callerHandlesError?: boolean) => Promise<unknown>;
}) {
  const generation = useRef(0);
  const [activeTargetId, setActiveTargetId] = useState<string | null>(target?.id ?? null);
  useEffect(() => { setActiveTargetId(target?.id ?? null); }, [target?.id]);
  const activeTarget = useMemo(
    () => !target ? null : activeTargetId && activeTargetId !== target.id
      ? (state.accounts.find(a => a.id === activeTargetId && a.provider === target.provider) ?? target)
      : target,
    [target, activeTargetId, state.accounts],
  );
  const [preview, setPreview] = useState<SwitchPreview | null>(null);
  const [request, setRequest] = useState<Command | null>(null), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const pending = request !== null;
  const labels = useMemo(() => accountLabels(state.accounts), [state.accounts]);
  const accountName = (id: string) => labels.get(id) ?? t("제거된 계정");
  const [expired, setExpired] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const operations = useMemo(() => [...(state.switchOperations ?? [])].sort((a, b) =>
    Number(a.status === 'complete') - Number(b.status === 'complete') || b.updatedAt - a.updatedAt), [state.switchOperations]);
  const completed = operations.filter(operation => operation.status === 'complete');
  const connected = useMemo(() => new Set(state.accounts.filter(account => account.auth === 'connected' && account.subscription)
    .map(account => account.id)), [state.accounts]);
  const displayed = showHistory ? operations : operations.filter(operation => operation.status !== 'complete' || (activeTarget && operation === completed[0]));
  const sessions = useMemo(() => displayed.length ? new Map(state.sessions.map(session => [session.id, session])) : null, [state.sessions, !!displayed.length]);
  const candidates = useMemo(() => {
    if (!activeTarget) return [];
    const { referenced } = switchReferences(operations);
    return state.sessions.filter(session => session.kind === 'work' && session.provider === activeTarget.provider && session.accountId !== activeTarget.id &&
      !session.archivedAt && !!state.terminalGenerations?.[session.id] && !referenced.has(session.id) && session.state !== 'switching');
  }, [activeTarget?.id, activeTarget?.provider, state.sessions, state.terminalGenerations, operations]);
  const targetChoices = useMemo(() => {
    if (!activeTarget) return [];
    return state.accounts.filter(account => account.provider === activeTarget.provider &&
      (account.id === activeTarget.id || (account.auth === 'connected' && account.subscription && !codexAccessBlockReason(account))));
  }, [activeTarget, state.accounts]);
  const [selected, setSelected] = useState<string[]>(() => initialSessionId && candidates.some(session => session.id === initialSessionId) ? [initialSessionId] : []);
  const projects = useMemo(() => {
    const paths = new Map<string, string>(), groups = new Map<string, string[]>();
    const include = ({ id, name, cwd }: Snapshot['sessions'][number]) => {
      if (paths.has(id)) return;
      const path = displayPath(cwd, state.home);
      paths.set(id, path);
      const key = (name + '\0' + path).normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
      const group = groups.get(key);
      if (group) group.push(id);
      else groups.set(key, [id]);
    };
    candidates.forEach(include);
    if (sessions) for (const operation of operations) for (const entry of operation.entries) {
      const row = sessions.get(entry.sessionId);
      if (row) include(row);
    }
    for (const ids of groups.values()) {
      if (ids.length < 2) continue;
      const unique = new Set(ids.map(id => id.slice(-8))).size === ids.length;
      for (const id of ids) paths.set(id, paths.get(id) + ' · #' + (unique ? id.slice(-8) : id));
    }
    return paths;
  }, [candidates, operations, sessions, state.home]);
  const choices = useMemo(() => new Set(candidates.map(session => session.id)), [candidates]);
  useEffect(() => {
    if (pending || selected.every(id => choices.has(id))) return;
    setSelected(ids => ids.filter(id => choices.has(id)));
    setPreview(null);
  }, [choices, pending, selected]);
  useEffect(() => {
    setExpired(false);
    if (!preview) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, preview.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [preview]);
  const blocked = busy || pending || !!state.storageError;
  useEffect(() => {
    generation.current++;
    setSelected(initialSessionId && choices.has(initialSessionId) ? [initialSessionId] : []);
    setPreview(null); setError(''); setNotice(''); setShowHistory(false); setRequest(null);
  }, [activeTarget?.id, initialSessionId]);
  async function submit(command: Command, message: string) {
    const version = generation.current;
    setRequest(command); setError(''); setNotice('');
    try {
      const result = await act(command, undefined, true);
      if (version !== generation.current) return;
      if (command.type === 'session.switch.preview') setPreview(result as SwitchPreview);
      else {
        if (command.type === 'session.switch.execute') setSelected([]);
        if (command.type === 'terminal.select' && activeTarget) {
          const readback = result as Snapshot;
          const integration = readback?.terminalIntegration ?? state.terminalIntegration;
          message = !integration?.installed ? t("계정 선택을 저장했습니다. 적용하려면 터미널 연동을 설치하세요.")
            : terminalAccountSelection(activeTarget, readback?.active ?? state.active, integration) === 'selected'
              ? t("계정 선택을 저장했습니다. 이미 열린 셸은 설정 명령을 붙여넣거나 새 터미널을 여세요.")
              : t("계정 선택을 저장했습니다. 터미널 연동에서 적용 상태를 확인하세요.");
        }
        setPreview(null); setNotice(message);
      }
    } catch (failure) {
      if (version === generation.current) {
        setPreview(null);
        setError(failure instanceof Error ? failure.message : t("변경하지 못했습니다. 현재 작업 상태를 확인하고 다시 시도하세요."));
      }
    } finally { if (version === generation.current) setRequest(null); }
  }
  const hidden = operations.length - displayed.length;
  const operationSummary = operations.length > 0 && <section className="panel switch-history detail-section" aria-label={t("작업 전환 기록")}>
    <div className="row-controls" style={{ justifyContent: 'space-between', flexWrap: 'wrap', marginBottom: 'var(--dos-space-4)' }}><h3>{t("작업 전환 기록")}</h3>
      {(hidden > 0 || showHistory) && <Button type="button" small aria-expanded={showHistory} onClick={() => setShowHistory(value => !value)}>{showHistory ? t("완료 기록 접기") : t("완료 기록 {0}개 더 보기", [hidden])}</Button>}
    </div>
    {displayed.length > 0 && <p className="form-help">{t("완료된 작업은 그대로 두고, 전환이 끝나지 않은 작업만 다시 시도하거나 복구할 수 있습니다.")}</p>}
    {displayed.map(operation => <article key={operation.id}>
      <h4>{operationTitle(operation, accountName(operation.targetId))}</h4>
      <time dateTime={new Date(operation.createdAt).toISOString()}>{formatShortDateTime(operation.createdAt)}</time>
      {operation.entries.map(entry => {
        const session = sessions?.get(entry.sessionId);
        const project = projects.get(entry.sessionId) ?? entry.sessionId;
        const actionName = (action: string, destination: string) =>
          [action, entry.name, project, accountName(destination)].join(' · ');
        const resultAccount = entry.phase === 'source-restored' ? entry.source.accountId : entry.phase === 'completed' ? operation.targetId : undefined;
        const failed = ['failed', 'not-attempted'].includes(entry.phase);
        const retryable = failed && session?.accountId === entry.source.accountId && ['idle', 'stopped', 'error'].includes(session.state);
        const running = !!state.terminalGenerations?.[entry.sessionId];
        const keep = running && failed && session?.accountId === entry.source.accountId;
        const restoreSource = keep ? t("기존 계정에서 계속") : t("기존 계정으로 복구");
        const prepareAgain = entry.phase === 'recovery-required' && !entry.target && session?.accountId === entry.source.accountId;
        const restoreTarget = prepareAgain ? t("새 계정으로 전환 재시도") : t("새 계정으로 복구");
        const sourceRemoved = !labels.has(entry.source.accountId);
        const targetRemoved = !labels.has(operation.targetId);
        const needsSourceLogin = !keep && !sourceRemoved && !connected.has(entry.source.accountId);
        const needsTargetLogin = !targetRemoved && !connected.has(operation.targetId);
        const recovering = request?.type === 'session.switch.recover' && request.operationId === operation.id && request.sessionId === entry.sessionId;
        const retryDisabledTitle = targetRemoved ? t("새 계정이 목록에서 제거되어 전환할 수 없습니다.")
          : needsTargetLogin ? t("새 계정으로 옮기려면 계정 화면에서 {0}의 구독 로그인을 확인하세요.", [accountName(operation.targetId)]) : undefined;
        const restoreSourceTitle = running && !keep ? t("실행 중인 작업을 먼저 종료한 뒤 복구하세요.")
          : sourceRemoved ? t("기존 계정이 목록에서 제거되어 복구할 수 없습니다.")
          : needsSourceLogin ? t("기존 계정으로 복구하려면 계정 화면에서 {0}의 구독 로그인을 확인하세요.", [accountName(entry.source.accountId)]) : undefined;
        const restoreTargetTitle = running ? t("실행 중인 작업을 먼저 종료한 뒤 복구하세요.")
          : retryDisabledTitle;
        return <div className="folder-preview" key={entry.sessionId}>
          <div><strong>{entry.name}</strong><span>{project}</span><span>{t("현재 계정: ")}{session ? accountName(session.accountId) : t("작업 기록 없음")} · {session ? sessionLabel(session) : t("제거됨")}</span><span>{t(phases[entry.phase])}{resultAccount && <> · {accountName(resultAccount)}</>}</span>
            {entry.error && <p className="inline-error">{displayMessage(entry.error)}</p>}
            {recovering && <p className="form-help" role="status">{t("계정 상태를 확인하고 작업 복구를 준비하고 있습니다.")}</p>}
            <div className="row-controls" style={{ flexWrap: 'wrap', marginTop: 'var(--dos-space-4)' }}>
              {retryable && <Button type="button" small busy={request?.type === 'session.switch.retry' && request.operationId === operation.id && request.sessionIds.includes(entry.sessionId)} aria-label={actionName(t("이 작업 다시 전환"), operation.targetId)} disabled={blocked || operation.status === 'running' || targetRemoved || needsTargetLogin} title={retryDisabledTitle} onClick={() => void submit({ type: 'session.switch.retry', operationId: operation.id, sessionIds: [entry.sessionId], revision: operation.revision }, t("전환 결과를 갱신했습니다."))}>{t("이 작업 다시 전환")}</Button>}
              {(failed || entry.phase === 'recovery-required') && <>
                {running && !keep && <p className="form-help">{t("실행 중인 작업을 먼저 종료한 뒤 복구하세요.")}</p>}
                <Button type="button" small busy={recovering && request?.type === 'session.switch.recover' && request.action === 'source'} aria-label={actionName(restoreSource, entry.source.accountId)} disabled={blocked || operation.status === 'running' || (running && !keep) || sourceRemoved || needsSourceLogin} title={restoreSourceTitle} onClick={() => void submit({ type: 'session.switch.recover', operationId: operation.id, sessionId: entry.sessionId, action: 'source', revision: operation.revision }, t("기존 계정 복구 결과를 갱신했습니다."))}>{restoreSource}</Button>
                {(entry.target || prepareAgain) && <Button type="button" small busy={recovering && request?.type === 'session.switch.recover' && request.action === 'target'} aria-label={actionName(restoreTarget, operation.targetId)} disabled={blocked || operation.status === 'running' || running || targetRemoved || needsTargetLogin} title={restoreTargetTitle} onClick={() => void submit({ type: 'session.switch.recover', operationId: operation.id, sessionId: entry.sessionId, action: 'target', revision: operation.revision }, t("새 계정 복구 결과를 갱신했습니다."))}>{restoreTarget}</Button>}
                {sourceRemoved && !keep && <p className="form-help">{t("기존 계정이 목록에서 제거되어 복구할 수 없습니다.")}</p>}
                {needsSourceLogin && <p className="form-help">{t("기존 계정으로 복구하려면 계정 화면에서 {0}의 구독 로그인을 확인하세요.", [accountName(entry.source.accountId)])}</p>}
                {targetRemoved && (retryable || entry.target || prepareAgain) && <p className="form-help">{t("새 계정이 목록에서 제거되어 전환할 수 없습니다.")}</p>}
                {needsTargetLogin && (retryable || entry.target || prepareAgain) && <p className="form-help">{t("새 계정으로 옮기려면 계정 화면에서 {0}의 구독 로그인을 확인하세요.", [accountName(operation.targetId)])}</p>}
              </>}
            </div>
          </div>
        </div>;
      })}
    </article>)}
  </section>;
  if (!activeTarget) return <>{error && <p className="inline-error" role="alert">{displayMessage(error)}</p>}{notice && <p role="status">{displayMessage(notice)}</p>}{operationSummary}</>;
  const selection = terminalAccountSelection(activeTarget, state.active, state.terminalIntegration);
  const current = selection === 'selected';
  const cliInfo = state.cli?.[activeTarget.provider];
  const accessReason = codexAccessBlockReason(activeTarget);
  const targetUnavailableReason = cliInfo && !cliInfo.available
    ? displayMessage(cliInfo.reason) || t("CLI 실행 파일을 찾지 못했습니다.")
    : activeTarget.auth !== 'connected' ? t("로그인 연결이 필요합니다.")
    : !activeTarget.subscription ? t("구독 확인이 필요합니다.")
    : accessReason ? displayMessage(accessReason) : undefined;
  const now = Date.now();
  const formatTargetOption = (account: Account) => {
    const name = labels.get(account.id) ?? account.name;
    const { short, weekly } = accountQuotas(account, { now, claudeUsageEnabled: state.settings?.claudeUsageEnabled ?? false });
    const parts = [name];
    if (short) parts.push(`${t("5시간")} ${quotaReading(short.usedPercent).percent}`);
    if (weekly) parts.push(`${t("주간")} ${quotaReading(weekly.usedPercent).percent}`);
    return parts.join(' · ');
  };
  return <Modal wide stickyHeader title={t("{0} 계정 사용", [accountName(activeTarget.id)])}
    description={t("다음 CLI 실행의 기본 계정과 현재 앱 작업의 전환을 각각 선택하세요.")}
    pending={pending} close={close}>
    <div className="switch-dialog">
      {error && <p className="inline-error" role="alert">{displayMessage(error)}</p>}{notice && <p role="status">{displayMessage(notice)}</p>}
      {targetChoices.length > 1 && <label className="field">{t("전환할 계정")}
        <select data-initial-focus aria-label={t("전환할 계정")} disabled={blocked} value={activeTarget.id} onChange={event => setActiveTargetId(event.target.value)}>
          {targetChoices.map(account => <option key={account.id} value={account.id}>{formatTargetOption(account)}</option>)}
        </select>
      </label>}
      {targetUnavailableReason && <p className="inline-error" role="status">{targetUnavailableReason}</p>}
      <section className="detail-section compact"><h3>{t("다음 CLI 실행")}</h3><p className="form-help">{t("이미 실행 중인 앱 작업과 외부 터미널 작업은 유지됩니다.")}</p>
        {selection === 'inactive' && <p className="form-help">{t("저장된 선택")} · {t("미적용")}</p>}
        {!state.terminalIntegration?.installed && <p className="form-help">{t("선택한 계정은 터미널 연동을 설치한 뒤 적용됩니다.")}</p>}
        <div className="row-controls" style={{ flexWrap: 'wrap', marginTop: 'var(--dos-space-4)' }}>
          <Button type="button" busy={request?.type === 'terminal.select'} disabled={blocked || current || !!targetUnavailableReason} title={targetUnavailableReason} onClick={() => void submit({ type: 'terminal.select', id: activeTarget.id }, '')}>{current ? t("현재 기본 계정") : t("다음 CLI 실행의 기본 계정으로 선택")}</Button>
          {openTerminal && !state.terminalIntegration?.installed && <Button type="button" small disabled={pending} onClick={openTerminal}>{t("터미널 연동")}</Button>}
        </div>
      </section>
      <section className="detail-section"><h3>{t("현재 앱 작업 전환")}</h3><p className="form-help">{t("전환할 작업을 선택하고 가능 여부를 확인하세요. 실행 전 대화 기록과 작업 상태를 다시 확인합니다.")}</p>
        {candidates.length > 64 && <p role="status">{selected.length} / 64 · {t("전환할 작업을 중복 없이 64개 이하로 선택하세요.")}</p>}
        {candidates.map(session => <label className="checkbox-field" key={session.id}><input type="checkbox" disabled={blocked || selected.length >= 64 && !selected.includes(session.id)} checked={selected.includes(session.id)} onChange={event => { setSelected(ids => event.target.checked ? [...ids, session.id] : ids.filter(id => id !== session.id)); setPreview(null); }}/><span>{session.name}<small>{accountName(session.accountId)} · {sessionLabel(session)} · {projects.get(session.id)}</small></span></label>)}
        {!candidates.length && <p className="form-help">{t("이 서비스에서 전환할 앱 작업이 없습니다.")}</p>}
        <Button type="button" busy={request?.type === 'session.switch.preview'} disabled={blocked || !!targetUnavailableReason || !selected.length} title={targetUnavailableReason || (!selected.length ? t("전환할 작업을 선택하고 가능 여부를 확인하세요. 실행 전 대화 기록과 작업 상태를 다시 확인합니다.") : undefined)} onClick={() => void submit({ type: 'session.switch.preview', targetId: activeTarget.id, sessionIds: selected }, '')}>{t("선택한 작업 전환 확인")}</Button>
        {preview?.targetId === activeTarget.id && <div role="region" aria-label={t("전환 미리보기")} style={{ marginTop: 'var(--dos-space-5)' }}>
          {preview.sessions.map(session => <p key={session.id}><strong>{session.name}</strong> · {projects.get(session.id) ?? displayPath(session.cwd, state.home)}<br/>{accountName(session.accountId)} → {accountName(activeTarget.id)}<br/>{session.eligible ? t("전환 가능") : displayMessage(session.reason) || t("현재 상태에서 전환할 수 없습니다.")}</p>)}
          <p className="form-help">{t("선택한 작업만 전환합니다. 기본 계정은 위에서 별도로 선택하세요. 작업 상태가 바뀌면 확인을 다시 수행해야 합니다.")}</p>
          {expired && <p className="inline-error" role="status">{t("전환 미리보기가 만료되거나 변경되었습니다. 다시 확인하세요.")}</p>}
          <Button type="button" primary busy={request?.type === 'session.switch.execute'} disabled={blocked || !!targetUnavailableReason || expired || !preview.sessions.length || preview.sessions.some(session => !session.eligible) || preview.expiresAt <= Date.now()} title={targetUnavailableReason || (expired || preview.expiresAt <= Date.now() ? t("전환 미리보기가 만료되거나 변경되었습니다. 다시 확인하세요.") : preview.sessions.some(session => !session.eligible) ? t("현재 상태에서 전환할 수 없습니다.") : undefined)} onClick={() => void submit({ type: 'session.switch.execute', previewId: preview.id, revision: preview.revision }, t("작업 전환 결과를 아래에서 확인하세요."))}>{t("확인한 작업 전환 실행")}</Button>
        </div>}
      </section>
      {operationSummary}
      <div className="modal-actions"><Button type="button" disabled={pending} onClick={close}>{t("닫기")}</Button></div>
    </div>
  </Modal>;
}
