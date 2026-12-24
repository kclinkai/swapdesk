import { formatShortDateTime, t, displayMessage } from './i18n';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { Account, Command, Snapshot, SwitchOperation, SwitchPhase, SwitchPreview, SwitchProgress } from '../shared/types';
import { codexAccessBlockReason } from '../shared/codex-access';
import { workStartBlock } from '../shared/work-availability';
import { terminalAccountSelection } from './dashboard-model';
import { accountLabels } from '../shared/account-label';
import { accountQuotas, usedUpLimits } from './AccountUsage';
import { quotaReading } from '../shared/usage-windows';
import { displayPath } from '../shared/display-path';
import { LaunchQuota, rankLaunchAccounts } from './LaunchAccounts';
import { sessionDisplayName, sessionLabel, switchedWorkName } from './session-label';
import { switchReferences } from '../shared/switch-operation';
import { Button } from './Button';
import { ConflictAction } from './ConflictAction';
import { FindCli } from './SessionWorkspace';
import { Icon } from './icons';
import { Modal } from './Modal';
import { switchTitle } from './operation-name';
import { Prose } from './Prose';
import { Steps } from './Steps';

const phases: Record<SwitchPhase, string> = {
  planned: '전환 대기', 'source-stopped': '기존 작업 종료', prepared: '대화 준비 완료',
  'target-starting': '작업 시작 중', completed: '전환 완료', failed: '전환 실패',
  'not-attempted': '미실행', 'recovery-required': '복구 선택 필요', 'source-restored': '기존 계정 복구 완료',
};

// The switch itself reads a sign-in identity that is not known yet.
function targetBlock(account: Account, cli: Snapshot['cli']) {
  const block = workStartBlock(account, cli);
  return displayMessage(block?.kind === 'identity' ? codexAccessBlockReason(account) : block?.reason);
}

function waitingText(progress: SwitchProgress | undefined, accountName: (id: string) => string) {
  if (progress?.stage.kind !== 'waiting') return;
  const { for: reason, accountId } = progress.stage, account = accountId ? accountName(accountId) : '';
  switch (reason) {
    case 'switch': return t("앞선 계정 전환이 끝나면 자동으로 이어갑니다. 1분 안에 끝나지 않으면 멈춥니다.");
    case 'schedule': return t("{0} 계정의 자동 개시가 끝나면 자동으로 이어갑니다. 1분 안에 끝나지 않으면 멈춥니다.", [account]);
    case 'account': return t("{0} 계정의 처리가 끝나면 자동으로 이어갑니다. 1분 안에 끝나지 않으면 멈춥니다.", [account]);
    case 'work': return t("{0} 계정의 새 작업 준비가 끝나면 자동으로 이어갑니다. 1분 안에 끝나지 않으면 멈춥니다.", [account]);
  }
}

/** Shows one piece of work and its possible accounts with sessionId, work to bring to one account with target, or only unfinished switches. */
export function SwitchPanel({ state, target, sessionId, close, finish, openTerminal, openAccount, openCliSettings, busy, act }: {
  state: Snapshot; target?: Account | null; sessionId?: string; close: () => void; busy: boolean;
  /** Opens the work. False keeps the result here, because the user has gone on to something else. */
  finish?: (sessionId: string, message: string, trigger: Element | null) => boolean | void; openTerminal?: () => void; openAccount?: (id: string) => void; openCliSettings?: () => void;
  act: (command: Command, success?: string, callerHandlesError?: boolean | (() => boolean)) => Promise<unknown>;
}) {
  const generation = useRef(0), resultId = useId();
  const work = useMemo(() => sessionId ? state.sessions.find(session => session.id === sessionId) : undefined, [state.sessions, sessionId]);
  const provider = target?.provider ?? work?.provider;
  const now = Date.now();
  const [chosenId, setChosenId] = useState(target?.id);
  // The state can show the new account before the reply to the switch arrives. Follow it only when no switch runs.
  const [sourceId, setSourceId] = useState(work?.accountId);
  const peers = useMemo(() => state.accounts.filter(account => account.provider === provider && account.id !== sourceId), [state.accounts, provider, sourceId]);
  const targetChoices = useMemo(() => {
    const able = peers.filter(account => account.id === chosenId || !targetBlock(account, state.cli));
    if (!work) return able;
    // An account whose limit was not read can still have usage left.
    const { accounts } = rankLaunchAccounts(able, now, state.cli);
    return [...accounts.filter(account => !usedUpLimits(account, now).length), ...accounts.filter(account => usedUpLimits(account, now).length)];
  }, [peers, chosenId, state.cli, state.settings, !work]);
  const activeTarget = targetChoices.find(account => account.id === chosenId) ?? target ?? targetChoices[0] ?? null;
  // Keep the first choice while later readings reorder the list.
  useEffect(() => { if (!chosenId && activeTarget) setChosenId(activeTarget.id); }, [chosenId, activeTarget?.id]);
  const [preview, setPreview] = useState<SwitchPreview | null>(null);
  const [request, setRequest] = useState<Command | null>(null), [error, setError] = useState<{ message: string; accountId?: string } | null>(null), [notice, setNotice] = useState('');
  const [canceling, setCanceling] = useState(false);
  // A switch goes on after its window closes, so a window opened later shows it as well.
  const progress = provider && state.switches?.find(item => item.kind !== 'preview' && (sessionId ? item.sessionIds.includes(sessionId) : item.targetId === activeTarget?.id)) || undefined;
  const pending = request !== null || !!progress;
  const labels = useMemo(() => accountLabels(state.accounts), [state.accounts]);
  const accountName = (id: string) => labels.get(id) ?? t("제거된 계정");
  const [expired, setExpired] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const operations = useMemo(() => [...(state.switchOperations ?? [])].sort((a, b) =>
    Number(a.status === 'complete') - Number(b.status === 'complete') || b.updatedAt - a.updatedAt), [state.switchOperations]);
  const connected = useMemo(() => new Set(state.accounts.filter(account => account.auth === 'connected' && account.subscription)
    .map(account => account.id)), [state.accounts]);
  const { referenced } = useMemo(() => switchReferences(operations), [operations]);
  const latest = target && operations.find(operation => operation.status === 'complete' && operation.targetId === activeTarget?.id);
  // Above the terminal, a record that comes and goes with a switch would resize the CLI that is starting.
  const passing = (operation: SwitchOperation) => !provider && !pending && operation.status === 'running';
  const displayed = showHistory ? operations : operations.filter(operation => operation === latest || operation.status !== 'complete' && !passing(operation) &&
    (!sessionId || operation.entries.some(entry => entry.sessionId === sessionId)));
  const sessions = useMemo(() => displayed.length ? new Map(state.sessions.map(session => [session.id, session])) : null, [state.sessions, !!displayed.length]);
  const { candidates, present } = useMemo(() => {
    const available = (session: Snapshot['sessions'][number]) => !session.archivedAt && !referenced.has(session.id) && session.state !== 'switching';
    if (work) return { candidates: available(work) ? [work] : [], present: 0 };
    const running = target ? state.sessions.filter(session => session.kind === 'work' && session.provider === provider && available(session) && !!state.terminalGenerations?.[session.id]) : [];
    const candidates = running.filter(session => session.accountId !== activeTarget?.id);
    return { candidates, present: running.length - candidates.length };
  }, [work, target, provider, activeTarget?.id, state.sessions, state.terminalGenerations, referenced]);
  if (!pending && candidates.length && work && work.accountId !== sourceId) { setSourceId(work.accountId); setChosenId(undefined); }
  const [checked, setChecked] = useState<string[]>([]);
  const selected = work ? candidates.map(session => session.id) : checked;
  const projects = useMemo(() => {
    const paths = new Map<string, string>(), groups = new Map<string, string[]>();
    const include = (session: Snapshot['sessions'][number]) => {
      const { id, cwd } = session;
      if (paths.has(id)) return;
      const path = displayPath(cwd, state.home);
      paths.set(id, path);
      const key = (sessionDisplayName(session) + '\0' + path).normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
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
    if (pending || checked.every(id => choices.has(id))) return;
    setChecked(ids => ids.filter(id => choices.has(id)));
    setPreview(null);
  }, [choices, pending, checked]);
  useEffect(() => {
    setExpired(false);
    if (!preview) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, preview.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [preview]);
  const blocked = busy || pending || !!state.storageError;
  useEffect(() => {
    generation.current++;
    setChecked([]); setPreview(null); setError(null); setNotice(''); setShowHistory(false); setRequest(null); setCanceling(false);
  }, [activeTarget?.id]);
  useEffect(() => () => { generation.current++; }, []);
  useEffect(() => { if (sessionId && !work) close(); }, [sessionId, !work]);
  async function submit(command: Command, message: string) {
    const version = generation.current, trigger = document.activeElement;
    setRequest(command); setError(null); setNotice('');
    try {
      const result = await act(command, undefined, () => version === generation.current || command.type === 'session.switch.preview');
      if (version !== generation.current) return;
      if (command.type === 'session.switch.preview') setPreview(result as SwitchPreview);
      else {
        const operation = command.type.startsWith('session.switch.') ? result as SwitchOperation | null : null;
        if (operation && finish) {
          const id = sessionId ?? (command.type === 'session.switch.recover' ? command.sessionId : command.type === 'session.switch.retry' ? command.sessionIds[0] : operation.entries[0].sessionId);
          const complete = operation.status === 'complete';
          // The records stay on the page, so finished work opens while other work of the same switch still waits.
          const opens = complete || !provider && operation.entries.some(entry => entry.sessionId === id && ['completed', 'source-restored'].includes(entry.phase));
          if (opens && finish(id, complete ? switchTitle(operation, accountName(operation.targetId)) : message, trigger) !== false) return;
        }
        if (command.type.startsWith('session.switch.') && !operation) message = t("전환을 취소했습니다.");
        else if (command.type === 'session.switch.execute') setChecked([]);
        if (command.type === 'terminal.select' && activeTarget) {
          const readback = result as Snapshot;
          const integration = readback?.terminalIntegration ?? state.terminalIntegration;
          message = !integration?.installed ? t("계정 선택을 저장했습니다. 적용하려면 터미널 연동을 켜세요.")
            : terminalAccountSelection(activeTarget, readback?.active ?? state.active, integration) === 'selected'
              ? t("계정 선택을 저장했습니다. 이미 열린 셸은 설정 명령을 붙여넣거나 새 터미널을 여세요.")
              : t("계정 선택을 저장했습니다. 터미널 연동에서 적용 상태를 확인하세요.");
        }
        setPreview(null); setNotice(message);
      }
    } catch (failure) {
      if (version === generation.current) {
        const operation = 'operationId' in command ? operations.find(({ id }) => id === command.operationId) : undefined;
        const accountId = command.type === 'session.switch.recover' && command.action === 'source'
          ? operation?.entries.find(entry => entry.sessionId === command.sessionId)?.source.accountId : operation?.targetId ?? activeTarget?.id;
        setPreview(null);
        setError({ message: failure instanceof Error ? failure.message : t("변경하지 못했습니다. 현재 작업 상태를 확인하고 다시 시도하세요."), accountId });
      }
    } finally { if (version === generation.current) setRequest(null); }
  }
  // A missing CLI stops every account of the service, and nothing in the details of an account helps.
  const cliMissing = !!peers.length && !!provider && !state.cli[provider].available;
  async function findCli() {
    const version = generation.current, shown = () => version === generation.current;
    setError(null);
    try { await act({ type: 'cli.refresh' }, undefined, shown); }
    catch (failure) { if (shown()) setError({ message: (failure as Error).message }); }
  }
  const findCliField = <FindCli find={findCli} openSettings={() => openCliSettings?.()}/>;
  async function cancel(id: string) {
    const version = generation.current, shown = () => version === generation.current;
    setCanceling(true); setError(null); setNotice('');
    try {
      if (!await act({ type: 'session.switch.cancel', id }, undefined, shown) && shown()) setNotice(t("이미 작업을 옮기기 시작해 취소하지 못했습니다."));
    } catch (failure) { if (shown()) setError({ message: (failure as Error).message }); }
    finally { if (shown()) setCanceling(false); }
  }
  const cancelButton = (item: SwitchProgress | undefined, small?: boolean) => item && item.stage.kind !== 'moving' &&
    <Button type="button" small={small} disabled={canceling} onClick={() => void cancel(item.id)}>{t("전환 취소")}</Button>;
  const hidden = operations.length - displayed.length;
  const operationSummary = (displayed.length > 0 || !!target && hidden > 0) && <section className="panel switch-history detail-section" aria-label={t("작업 전환 기록")}>
    <div className="row-controls" style={{ justifyContent: 'space-between', flexWrap: 'wrap', marginBottom: 'var(--dos-space-4)' }}><h3>{t("작업 전환 기록")}</h3>
      {!sessionId && (hidden > 0 || showHistory) && <Button type="button" small aria-expanded={showHistory} onClick={() => setShowHistory(value => !value)}>{showHistory ? t("완료 기록 접기") : t("완료 기록 {0}개 더 보기", [hidden])}</Button>}
    </div>
    {displayed.length > 0 && <p className="form-help">{t("완료된 작업은 그대로 두고, 전환이 끝나지 않은 작업만 다시 시도하거나 복구할 수 있습니다.")}</p>}
    {displayed.map(operation => <article key={operation.id}>
      <h4>{switchTitle(operation, accountName(operation.targetId))}</h4>
      <time dateTime={new Date(operation.createdAt).toISOString()}>{formatShortDateTime(operation.createdAt)}</time>
      {operation.entries.map(entry => {
        const session = sessions?.get(entry.sessionId), name = switchedWorkName(entry.name, session);
        const project = projects.get(entry.sessionId) ?? entry.sessionId;
        const resultAccount = entry.phase === 'source-restored' ? entry.source.accountId : entry.phase === 'completed' ? operation.targetId : undefined;
        const failed = ['failed', 'not-attempted'].includes(entry.phase);
        const retryable = failed && session?.accountId === entry.source.accountId && ['idle', 'stopped', 'error'].includes(session.state);
        const running = !!state.terminalGenerations?.[entry.sessionId];
        const keep = running && failed && session?.accountId === entry.source.accountId;
        const prepareAgain = entry.phase === 'recovery-required' && !entry.target && session?.accountId === entry.source.accountId;
        const sourceRemoved = !labels.has(entry.source.accountId);
        const targetRemoved = !labels.has(operation.targetId);
        const needsSourceLogin = !keep && !sourceRemoved && !connected.has(entry.source.accountId);
        const needsTargetLogin = !targetRemoved && !connected.has(operation.targetId);
        const recovering = request?.type === 'session.switch.recover' && request.operationId === operation.id && request.sessionId === entry.sessionId;
        const retrying = request?.type === 'session.switch.retry' && request.operationId === operation.id && request.sessionIds.includes(entry.sessionId);
        const targetReason = targetRemoved ? t("새 계정이 목록에서 제거되어 전환할 수 없습니다.")
          : needsTargetLogin ? t("새 계정으로 옮기려면 계정 화면에서 {0}의 구독 로그인을 확인하세요.", [accountName(operation.targetId)]) : undefined;
        const sourceReason = running && !keep ? t("실행 중인 작업을 먼저 종료한 뒤 복구하세요.")
          : sourceRemoved ? t("기존 계정이 목록에서 제거되어 복구할 수 없습니다.")
          : needsSourceLogin ? t("기존 계정으로 복구하려면 계정 화면에서 {0}의 구독 로그인을 확인하세요.", [accountName(entry.source.accountId)]) : undefined;
        const step = { operationId: operation.id, revision: operation.revision };
        const own = recovering || retrying ? state.switches?.find(item => item.kind !== 'preview' && item.sessionIds.includes(entry.sessionId)) : undefined;
        const status = waitingText(own, accountName) ?? (recovering ? t("계정 상태를 확인하고 작업 복구를 준비하고 있습니다.") : undefined);
        const choice = (action: string, accountId: string, command: Command, done: string, active: boolean, reason?: string) => {
          const label = `${action} · ${accountName(accountId)}`;
          const result = reason ?? (keep && accountId === entry.source.accountId ? t("실행 중인 작업을 {0}에서 그대로 계속합니다.", [accountName(accountId)])
            : t("{0}에서 CLI를 다시 열어 이 대화를 이어갑니다.", [accountName(accountId)]));
          return <div className="terminal-resume">
            <Button type="button" small busy={active} aria-label={[label, name, project].join(' · ')} aria-description={result} disabled={blocked || operation.status === 'running' || !!reason} title={reason} onClick={() => void submit(command, done)}>{label}</Button>
            <p className="form-help">{result}</p>
          </div>;
        };
        return <div className="folder-preview" key={entry.sessionId}>
          <div><strong>{name}</strong><span>{project}</span><span>{t("현재 계정: ")}{session ? accountName(session.accountId) : t("작업 기록 없음")} · {session ? sessionLabel(session, state.waitingSessions) : t("제거됨")}</span><span>{t(phases[entry.phase])}{resultAccount && <> · {accountName(resultAccount)}</>}</span>
            {entry.error && <p className="inline-error">{displayMessage(entry.error)} <ConflictAction message={entry.error} accountId={operation.targetId}/></p>}
            {status && <p className="form-help" role="status">{status}</p>}
            <div className="row-controls" style={{ flexWrap: 'wrap', marginTop: 'var(--dos-space-4)' }}>
              {cancelButton(own, true)}
              {retryable && choice(t("이 작업 다시 전환"), operation.targetId, { type: 'session.switch.retry', ...step, sessionIds: [entry.sessionId] }, t("전환 결과를 갱신했습니다."), retrying, targetReason)}
              {(failed || entry.phase === 'recovery-required') && <>
                {choice(keep ? t("기존 계정에서 계속") : t("기존 계정으로 복구"), entry.source.accountId, { type: 'session.switch.recover', ...step, sessionId: entry.sessionId, action: 'source' }, t("‘{0}’ 작업을 {1}에서 이어갑니다.", [name, accountName(entry.source.accountId)]), recovering && request.action === 'source', sourceReason)}
                {(entry.target || prepareAgain) && choice(prepareAgain ? t("새 계정으로 전환 재시도") : t("새 계정으로 복구"), operation.targetId, { type: 'session.switch.recover', ...step, sessionId: entry.sessionId, action: 'target' }, t("‘{0}’ 작업을 {1}에서 이어갑니다.", [name, accountName(operation.targetId)]), recovering && request.action === 'target', running ? t("실행 중인 작업을 먼저 종료한 뒤 복구하세요.") : targetReason)}
              </>}
            </div>
          </div>
        </div>;
      })}
    </article>)}
  </section>;
  const messages = <>{error && <p className="inline-error" role="alert" data-result tabIndex={-1}>{displayMessage(error.message)} <ConflictAction {...error}/></p>}{notice && <p role="status" data-result tabIndex={-1}>{displayMessage(notice)}</p>}</>;
  if (!provider) return <>{messages}{operationSummary}</>;
  const targetUnavailableReason = activeTarget ? targetBlock(activeTarget, state.cli) || undefined : undefined;
  // Claude Code continues limited work at its reset only from the process that met the limit.
  const stopsWaiting = (id: string, accountId: string) => {
    const source = provider === 'claude' && !!state.terminalGenerations?.[id] && state.accounts.find(account => account.id === accountId);
    return !!source && usedUpLimits(source, now).length > 0;
  };
  const targetNote = (account: Account) => {
    const limits = usedUpLimits(account, now), { short, weekly } = accountQuotas(account, now);
    if (limits.length) return t("{0} 한도가 소진된 계정입니다. 전환해도 리셋 전에는 응답을 받지 못합니다.", [limits.map(limit => displayMessage(limit.label)).join(' · ')]);
    if (!short && !weekly) return t("남은 한도를 확인하지 못한 계정입니다.");
  };
  const formatTargetOption = (account: Account) => {
    const { short, weekly, absent } = accountQuotas(account, now);
    const parts = [short && [t("5시간"), short] as const, weekly && [t("주간"), weekly] as const].filter(part => !!part)
      .map(([label, quota]) => `${label} ${t("{0} 남음", [quotaReading(quota.usedPercent).percent])}`);
    return [labels.get(account.id) ?? account.name, ...(parts.length ? parts : [absent.weekly])].join(' · ');
  };
  const checkHelp = t("가져올 작업을 선택하고 가능 여부를 확인하세요. 가져오기 전에 대화 기록과 작업 상태를 다시 확인합니다.");
  const result = { role: 'region', 'aria-label': sessionId ? t("전환 미리보기") : t("가져올 작업 미리보기"), 'aria-describedby': resultId, 'data-result': true, tabIndex: -1 } as const;
  const reviewed = activeTarget && preview?.targetId === activeTarget.id ? preview : undefined;
  const workTitle = (session: SwitchPreview['sessions'][number]) => <><strong>{switchedWorkName(session.name, candidates.find(({ id }) => id === session.id))}</strong> · {projects.get(session.id) ?? displayPath(session.cwd, state.home)}<br/></>;
  // One refused work stops the whole switch, so nothing about the others applies yet.
  const refused = reviewed?.sessions.filter(session => !session.eligible) ?? [];
  const refusal = (session: SwitchPreview['sessions'][number]) => displayMessage(session.reason) || t("현재 상태에서 전환할 수 없습니다.");
  const refusedReason = refused.length ? refused.map(refusal).join(' ') : undefined;
  const refusals = activeTarget && refused.length > 0 && <div {...result} className="info-strip warning">
    <Icon name="alert"/><div id={resultId}>{refused.map(session => <div key={session.id}>{!sessionId && workTitle(session)}{refusal(session)} <ConflictAction message={session.reason} accountId={activeTarget.id}/></div>)}</div>
  </div>;
  const switching = activeTarget && reviewed && !refused.length && <div {...result} style={{ marginTop: 'var(--dos-space-5)' }}>
    <div id={resultId}>{reviewed.sessions.map(session => <p key={session.id}>{workTitle(session)}{accountName(session.accountId)} → <strong>{accountName(activeTarget.id)}</strong><br/>{sessionId ? t("전환 가능") : t("가져올 수 있음")}{targetNote(activeTarget) && <><br/>{targetNote(activeTarget)}</>}{stopsWaiting(session.id, session.accountId) && <><br/>{t("현재 계정의 한도가 소진됐습니다. 전환하면 리셋 뒤 자동으로 이어가지 않으니 전환한 뒤 다시 요청하세요.")}</>}</p>)}
      {provider === 'claude' && <div className="info-strip warning"><Icon name="alert"/><p>{t("선택한 작업의 전체 대화 기록과 Claude가 읽은 파일 내용이 {0} 계정과 그 조직에 전달됩니다.", [accountName(activeTarget.id)])}</p></div>}
    </div>
    <p className="form-help">{t("작업 상태가 바뀌면 다시 확인해야 합니다.")}</p>
    {expired && <p className="inline-error" role="status">{t("전환 미리보기가 만료되거나 변경되었습니다. 다시 확인하세요.")}</p>}
  </div>;
  const targetLabel = sessionId ? t("전환할 계정") : t("받는 계정");
  const targetField = activeTarget && <>
    {(work || targetChoices.length > 1) && <label className="field">{targetLabel}
      <select data-initial-focus aria-label={targetLabel} disabled={blocked} value={activeTarget.id} onChange={event => setChosenId(event.target.value)}>
        {targetChoices.map(account => <option key={account.id} value={account.id}>{formatTargetOption(account)}</option>)}
      </select>
    </label>}
    <LaunchQuota account={activeTarget} now={now}/>
    {targetUnavailableReason && <p className="inline-error" role="status">{targetUnavailableReason}</p>}
    {cliMissing && findCliField}
  </>;
  // The preview and the switch it allows share one button. Without a valid preview the button checks again.
  const ready = preview && preview.targetId === activeTarget?.id && !expired && preview.expiresAt > now && preview.sessions.length > 0 && preview.sessions.every(session => session.eligible) ? preview : undefined;
  const watching = !request && progress, checking = request?.type === 'session.switch.preview', executing = request?.type === 'session.switch.execute';
  const works = progress?.sessionIds ?? preview?.sessions.map(session => session.id) ?? [];
  const rows = works.flatMap(id => state.sessions.find(session => session.id === id) ?? []);
  const starting = operations.some(({ entries }) => entries.some(entry => entry.phase === 'target-starting' && works.includes(entry.sessionId)))
    || rows.every(session => session.accountId === (progress ?? preview)?.targetId);
  const wait = waitingText(progress, accountName);
  const steps = (watching || executing) && <div className="switch-progress">
    {watching && <p><strong>{targetLabel}</strong> · {accountName(watching.targetId)}{!sessionId && rows.map(session => <span key={session.id}><br/>{sessionDisplayName(session)} · {displayPath(session.cwd, state.home)}</span>)}</p>}
    <Steps label={sessionId ? t("다른 계정으로 전환") : t("작업 가져오기")} steps={[t("계정 확인"), t("대화 연결"), t("터미널 시작")]} current={starting ? 2 : progress?.stage.kind === 'moving' ? 1 : 0}/>
    {wait && <p role="status">{wait}</p>}
  </div>;
  const checkingNote = checking && (waitingText(state.switches?.find(item => item.kind === 'preview' && item.sessionIds.some(id => selected.includes(id))), accountName)
    ?? t("전환할 수 있는지 확인하고 있습니다. 아직 바뀐 것은 없습니다."));
  const closable = request?.type !== 'terminal.select' && (checkingNote || t("창을 닫아도 전환은 계속됩니다. 끝나면 결과를 알려 드립니다."));
  const check = () => { if (activeTarget) void submit({ type: 'session.switch.preview', targetId: activeTarget.id, sessionIds: selected }, ''); };
  const actions = <div className="modal-actions">
    {cancelButton(progress)}
    <Button type="button" disabled={pending && !closable} onClick={close}>{pending && !checking && closable ? t("창만 닫기") : t("닫기")}</Button>
    {!watching && activeTarget && (!sessionId || candidates.length > 0) && <>
      {refusedReason && <Button type="button" busy={checking} disabled={blocked || !!targetUnavailableReason || !selected.length} onClick={check}>{t("다시 확인")}</Button>}
      <Button type="button" primary busy={checking && !refusedReason || executing}
        disabled={blocked || !!targetUnavailableReason || !selected.length || !!refusedReason} title={targetUnavailableReason || (!selected.length ? checkHelp : refusedReason)}
        aria-describedby={refusedReason && resultId}
        onClick={event => {
          if (event.detail > 1) return;
          if (ready) void submit({ type: 'session.switch.execute', previewId: ready.id, revision: ready.revision }, t("작업 전환 결과를 아래에서 확인하세요."));
          else check();
        }}>{ready || refusedReason ? sessionId ? t("{0} 계정으로 전환", [accountName(activeTarget.id)]) : t("{0} 계정으로 가져오기", [accountName(activeTarget.id)]) : sessionId ? t("전환 내용 보기") : t("가져올 내용 보기")}</Button>
    </>}
  </div>;
  if (sessionId) return <Modal wide stickyHeader title={t("다른 계정으로 전환")} pending={pending} allowCloseWhilePending={closable} close={close} footer={actions}
    description={work && [sessionDisplayName(work), accountName(work.accountId), sessionLabel(work, state.waitingSessions), projects.get(work.id) ?? displayPath(work.cwd, state.home)].join(' · ')}>
    <div className="switch-dialog">
      {messages}
      {steps}
      {!watching && !!candidates.length && (activeTarget ? <>
        {refusals}
        {targetField}
        {!refusals && <p className="form-help">{t("저장된 대화를 유지한 채 이 작업만 선택한 계정에서 이어갑니다. 다른 작업과 터미널 기본 계정은 바뀌지 않습니다.")}</p>}
        {switching}
      </> : cliMissing ? <>
        <p className="form-help">{targetBlock(peers[0], state.cli)}</p>
        {findCliField}
      </> : <>
        <p>{t("지금 전환할 수 있는 다른 {0} 계정이 없습니다. 아래 계정을 확인한 뒤 다시 전환하세요.", [provider === 'claude' ? 'Claude Code' : 'Codex'])}</p>
        {peers.map(account => <div className="row-controls" key={account.id} style={{ justifyContent: 'space-between' }}>
          <p><strong>{accountName(account.id)}</strong> · {targetBlock(account, state.cli)}</p>
          <Button type="button" small aria-label={`${t("계정 상세 열기")} · ${accountName(account.id)}`} onClick={() => openAccount?.(account.id)}>{t("계정 상세 열기")}</Button>
        </div>)}
      </>)}
      {operationSummary}
    </div>
  </Modal>;
  if (!activeTarget) return null;
  const selection = terminalAccountSelection(activeTarget, state.active, state.terminalIntegration);
  const current = selection === 'selected';
  return <Modal wide stickyHeader title={t("{0} 계정으로 작업 가져오기", [accountName(activeTarget.id)])}
    description={t("다른 계정에서 실행 중인 작업을 이 계정으로 가져옵니다. 아래에서 이 계정을 터미널 기본 계정으로 선택할 수도 있습니다.")}
    pending={pending} allowCloseWhilePending={closable} close={close} footer={actions}>
    <div className="switch-dialog">
      {messages}
      {steps}
      {refusals}
      {targetField}
      <section className="detail-section"><h3>{t("가져올 작업")}</h3><p className="form-help">{checkHelp}</p>
        {candidates.length > 64 && <p role="status">{selected.length} / 64 · {t("전환할 작업을 중복 없이 64개 이하로 선택하세요.")}</p>}
        {candidates.map(session => <label className="checkbox-field" key={session.id}><input type="checkbox" disabled={blocked || selected.length >= 64 && !selected.includes(session.id)} checked={selected.includes(session.id)} onChange={event => { setChecked(ids => event.target.checked ? [...ids, session.id] : ids.filter(id => id !== session.id)); setPreview(null); }}/><span>{sessionDisplayName(session)}<small>{accountName(session.accountId)} · {sessionLabel(session, state.waitingSessions)} · {projects.get(session.id)}</small></span></label>)}
        {peers.length < 2 ? <p className="form-help">{t("대화를 유지한 채 다른 계정에서 이어가려면 같은 서비스의 계정을 하나 더 추가하세요.")}</p> : <>
          {!candidates.length && <p className="form-help"><Prose>{t("다른 {0} 계정에서 실행 중인 작업이 없습니다. 종료된 작업은 작업 세션에서 ‘다른 계정으로 전환’을 누르세요.", [provider === 'claude' ? 'Claude Code' : 'Codex'])}</Prose></p>}
          {present > 0 && <p className="form-help"><Prose>{t("이미 이 계정에서 실행 중인 작업 {0}개는 가져올 필요가 없습니다. 다른 계정으로 옮기려면 작업 세션에서 ‘다른 계정으로 전환’을 누르세요.", [present])}</Prose></p>}
        </>}
        {switching}
      </section>
      <section className="detail-section compact"><h3>{t("터미널 기본 계정")}</h3><p className="form-help">{t("이미 실행 중인 앱 작업과 외부 터미널 작업은 유지됩니다.")}</p>
        {selection === 'inactive' && <p className="form-help">{t("이 계정을 선택했지만 터미널에 아직 적용되지 않았습니다.")}</p>}
        {!state.terminalIntegration?.installed && <p className="form-help">{t("선택한 계정은 터미널 연동을 켠 뒤 적용됩니다.")}</p>}
        <div className="row-controls" style={{ flexWrap: 'wrap', marginTop: 'var(--dos-space-4)' }}>
          <Button type="button" busy={request?.type === 'terminal.select'} disabled={blocked || current || !!targetUnavailableReason} title={targetUnavailableReason} onClick={() => void submit({ type: 'terminal.select', id: activeTarget.id }, '')}>{current ? t("현재 터미널 기본 계정") : selection === 'inactive' ? t("터미널에 적용") : t("터미널 기본 계정으로 선택")}</Button>
          {openTerminal && !state.terminalIntegration?.installed && <Button type="button" disabled={pending} onClick={openTerminal}>{t("터미널 연동")}</Button>}
        </div>
      </section>
      {operationSummary}
    </div>
  </Modal>;
}
