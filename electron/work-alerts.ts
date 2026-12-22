import type { Locale } from '../shared/locale';
import { translate } from '../shared/localization';
import type { ManagedSession } from '../shared/types';

export type WorkAlert = { kind: 'waiting' | 'done' | 'failed'; sessionId: string };
type Request = { since: number; waiting: boolean; dismiss?: () => void };

const LONG_REQUEST = 60_000;

/** Reports work that stopped for the user's answer and long requests that finished or failed. */
export class WorkAlerts {
  private requests = new Map<string, Request>();

  /** Without `show`, requests are still followed so a later change is judged correctly. */
  check(sessions: readonly ManagedSession[], waiting: ReadonlySet<string>, unfinished: (sessionId: string) => 'failed' | 'interrupted' | undefined, now: number, show?: (alert: WorkAlert) => (() => void) | undefined) {
    const open = new Set<string>(), alerts: WorkAlert[] = [];
    for (const session of sessions) {
      if (session.kind !== 'work') continue;
      const request = this.requests.get(session.id);
      if (session.state === 'busy') {
        open.add(session.id);
        const current = request ?? { since: now, waiting: false };
        this.requests.set(session.id, current);
        const waits = waiting.has(session.id);
        if (waits && !current.waiting) alerts.push({ kind: 'waiting', sessionId: session.id });
        else if (!waits) this.dismiss(current);
        current.waiting = waits;
      } else if (request && session.state === 'idle' && now - request.since >= LONG_REQUEST) {
        const reason = unfinished(session.id);
        // The user already knows about a request that they interrupted.
        if (reason !== 'interrupted') alerts.push({ kind: reason ?? 'done', sessionId: session.id });
      }
    }
    for (const [id, request] of this.requests) if (!open.has(id)) { this.dismiss(request); this.requests.delete(id); }
    for (const alert of alerts) {
      const dismiss = show?.(alert), request = this.requests.get(alert.sessionId);
      if (request) request.dismiss = dismiss;
    }
  }
  private dismiss(request: Request) { request.dismiss?.(); delete request.dismiss; }
}

/** Names only the work and its account, because notifications also appear on the lock screen. */
export function workAlertText(kind: WorkAlert['kind'], workName: string, accountName: string, language: Locale) {
  const t = (source: string, values?: readonly unknown[]) => translate(source, language, values);
  if (kind === 'failed') return { title: t('{0} · 요청 실패', [workName]), body: t('{0} 계정의 작업이 한도나 오류로 요청을 마치지 못했습니다.', [accountName]) };
  return kind === 'waiting'
    ? { title: t('{0} · 응답 필요', [workName]), body: t('{0} 계정의 작업이 승인이나 답변을 기다립니다.', [accountName]) }
    : { title: t('{0} · 작업 완료', [workName]), body: t('{0} 계정의 작업이 요청을 마쳤습니다.', [accountName]) };
}
