import { useCallback, useMemo, useRef, useState } from 'react';
import { accountLabels } from '../shared/account-label';
import { displayPath } from '../shared/display-path';
import type { Command, ManagedSession, Snapshot } from '../shared/types';
import { resumeBlock, useNow } from './AccountUsage';
import { Button } from './Button';
import { ConflictAction } from './ConflictAction';
import { displayMessage, t } from './i18n';
import { Icon } from './icons';
import { Modal } from './Modal';
import { ended, newestFirst, sessionDisplayName } from './session-label';
import { estimateTerminalSize } from './TerminalLoader';

/** Each start prepares its account and a CLI process, so only a few run at a time, and never two of one account. */
const together = 2;
type Step = 'waiting' | 'opening' | 'open' | { error: string };
type Act = (command: Command, success?: string, callerHandlesError?: () => boolean) => Promise<unknown>;

/** Reopens work one by one through the same command as its own button. One that fails leaves the others going. */
export function useReopening(act: Act) {
  const [steps, setSteps] = useState<ReadonlyMap<string, Step>>(new Map()), [shown, setShown] = useState(false);
  const latest = useRef({ act, shown }); latest.current = { act, shown };
  const running = [...steps.values()].some(step => step === 'waiting' || step === 'opening');
  const start = useCallback(async (sessions: ManagedSession[]) => {
    const queue = [...sessions], preparing = new Set<string>(), mark = (step: Step, ...marked: string[]) => setSteps(previous => new Map([...previous, ...marked.map(id => [id, step] as const)]));
    mark('waiting', ...sessions.map(({ id }) => id));
    const take = () => { const at = queue.findIndex(({ accountId }) => !preparing.has(accountId)); return at < 0 ? undefined : queue.splice(at, 1)[0]; };
    const next = async () => {
      for (let session = take(); session; session = take()) {
        const { id, accountId } = session;
        preparing.add(accountId); mark('opening', id);
        try { await latest.current.act({ type: 'session.restart', id, ...estimateTerminalSize() }, undefined, () => latest.current.shown); mark('open', id); }
        catch (error) { mark({ error: (error as Error).message }, id); }
        finally { preparing.delete(accountId); }
      }
    };
    await Promise.all(Array.from({ length: together }, next));
    // Results that the user has not seen stay on the dashboard only when some work did not open.
    if (!latest.current.shown) setSteps(previous => [...previous.values()].every(step => step === 'open') ? new Map() : previous);
  }, []);
  const open = useCallback(() => setShown(true), []), hide = useCallback(() => setShown(false), []);
  // The dashboard renders again only when this changes.
  return useMemo(() => ({ steps, running, shown, start, open, hide, close: () => { hide(); if (!running) setSteps(new Map()); } }), [steps, running, shown, start, open, hide]);
}
type Reopening = ReturnType<typeof useReopening>;

/** Work without a conversation has nothing to continue. */
const offered = ({ interruptedWork = [], emptySessions = [], sessions }: Snapshot) => sessions
  .filter(session => interruptedWork.includes(session.id) && !emptySessions.includes(session.id) && ended(session)).sort(newestFirst);

/** The card for recent work already continues a single one. */
export function InterruptedWork({ state, reopening }: { state: Snapshot; reopening: Reopening }) {
  const { steps, running, open } = reopening, count = offered(state).length;
  if (state.cliSeparation.status !== 'connected' || !steps.size && count < 2) return null;
  const opened = [...steps.values()].filter(step => step === 'open').length;
  return <section className="info-strip" role="status"><Icon name={running ? 'refresh' : 'terminal'}/>
    <p>{steps.size ? t("작업 {0}개 중 {1}개를 다시 열었습니다.", [steps.size, opened])
      : t("앱이 종료되면서 작업 {0}개가 중단됐습니다. 대화는 남아 있습니다.", [count])}</p>
    <Button aria-haspopup="dialog" onClick={open}>{steps.size ? t("결과 보기") : t("골라서 다시 열기")}</Button>
  </section>;
}

export function InterruptedWorkDialog({ state, reopening, act, openWork }: { state: Snapshot; reopening: Reopening; act: (command: Command) => Promise<unknown>; openWork: (id: string) => void }) {
  const now = useNow(), { steps, running, start, close } = reopening;
  // Opened work leaves the saved list. It stays here with its result.
  const [ids] = useState(() => [...new Set([...steps.keys(), ...offered(state).map(({ id }) => id)])]);
  const [skipped, setSkipped] = useState<ReadonlySet<string>>(new Set());
  const labels = useMemo(() => accountLabels(state.accounts), [state.accounts]);
  const rows = ids.flatMap(id => {
    const session = state.sessions.find(session => session.id === id), step = steps.get(id);
    return session ? [{ session, step, blocked: step || !ended(session) ? undefined : resumeBlock(session, state, now) }] : [];
  });
  const free = rows.filter(({ session, step, blocked }) => !blocked && ended(session) && (!step || typeof step === 'object'));
  const chosen = free.flatMap(({ session }) => skipped.has(session.id) ? [] : [session]);
  const opened = rows.filter(({ step }) => step === 'open'), finished = !running && !free.length && opened.length > 0;
  return <Modal wide stickyHeader title={t("중단된 작업 다시 열기")} close={close}
    description={t("앱이 종료되면서 중단된 작업입니다. 대화를 이어서 열기만 하고 메시지는 보내지 않습니다.")}
    footer={<div className="modal-actions">
      {free.length > 0 && !running && <Button type="button" onClick={() => { void act({ type: 'session.leaveClosed', ids }).then(close, () => { /* The app shows the error in this dialog. */ }); }}>{t("닫아 두기")}</Button>}
      <Button type="button" primary data-initial-focus disabled={!running && !finished && !chosen.length} aria-busy={running || undefined}
        onClick={() => { if (finished) { close(); openWork(opened[0].session.id); } else if (!running) void start(chosen); }}>
        {running ? t("{0} / {1} 여는 중", [rows.filter(({ step }) => step && step !== 'waiting' && step !== 'opening').length, steps.size])
          : finished ? t("작업 열기") : t("{0}개 다시 열기", [chosen.length])}</Button>
    </div>}>
    <div className="switch-dialog">
      {rows.map(({ session, step, blocked }) => <div key={session.id}>
        <label className="checkbox-field"><input type="checkbox" checked={step === 'open' || !ended(session) || chosen.includes(session) || step === 'waiting' || step === 'opening'}
          disabled={running || !free.some(row => row.session === session)}
          onChange={event => { const next = new Set(skipped); if (event.target.checked) next.delete(session.id); else next.add(session.id); setSkipped(next); }}/>
          <span>{sessionDisplayName(session)}<small>{labels.get(session.accountId) ?? t("제거된 계정")} · {displayPath(session.cwd, state.home)}</small>
            {step === 'waiting' ? <small role="status">{t("차례를 기다리고 있습니다.")}</small> : step === 'opening' ? <small role="status">{t("여는 중입니다.")}</small>
              : step === 'open' || !step && !ended(session) ? <small role="status">{t("다시 열었습니다.")}</small> : blocked && <small>{blocked}</small>}</span></label>
        {typeof step === 'object' && <p className="inline-error" role="alert">{displayMessage(step.error)} <ConflictAction message={step.error} accountId={session.accountId}/></p>}
      </div>)}
    </div>
  </Modal>;
}
