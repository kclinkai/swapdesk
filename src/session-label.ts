import type { ManagedSession } from '../shared/types';
import { awaitsWorkName, workFolderName } from '../shared/work-name';
import { t } from './i18n';

const loginSuffix = ' 로그인';
const workName = (session: ManagedSession) => awaitsWorkName(session) ? workFolderName(session.cwd) : session.name;
export function sessionDisplayName(session: ManagedSession) {
  if (session.kind !== 'login' || !session.name.endsWith(loginSuffix)) return workName(session);
  return t("{0} 로그인", [session.name.slice(0, -loginSuffix.length)]);
}
/** A saved switch keeps the name the work had then. */
export const switchedWorkName = (saved: string, session?: ManagedSession) => session?.name === saved ? sessionDisplayName(session) : saved;

/** When the user last started this work or sent it a request. */
export const lastUsed = ({ startedAt, usedAt = 0 }: ManagedSession) => Math.max(startedAt, usedAt);
export const newestFirst = (a: ManagedSession, b: ManagedSession) => lastUsed(b) - lastUsed(a);

/** The app closed during this browser login and has not read the account yet. */
export const interruptedLogin = (session: ManagedSession) => session.loginState === 'waiting' && session.state === 'stopped';

export const loginInProgress = (session: ManagedSession) => session.kind === 'login' &&
  (session.loginState === 'checking' || (session.state !== 'stopped' && session.state !== 'error' && (!session.loginState || session.loginState === 'waiting')));

export const ended = (session: ManagedSession) => session.state === 'stopped' || session.state === 'error';

/** Waiting is reported apart from the stored state and only refines work that is still running. */
export const shownState = (session: ManagedSession, waiting?: readonly string[]) => session.state === 'busy' && waiting?.includes(session.id) ? 'waiting' : session.state;
export const sessionLabel = (session: ManagedSession, waiting?: readonly string[]) => session.kind === 'login' && session.loginState
  ? ({ waiting: interruptedLogin(session) ? t("로그인 확인 중") : t("브라우저 로그인 중"), checking: t("로그인 확인 중"), complete: t("로그인 완료"), cancelled: t("로그인 취소됨"), error: t("로그인 확인 필요") })[session.loginState]
  : ({ starting: t("시작 중"), idle: t("입력 대기"), busy: t("응답 중"), waiting: t("응답 필요"), stopped: t("종료됨"), error: t("연결 확인"), switching: t("전환 중") })[shownState(session, waiting)];

export const awaitsResponse = (session: ManagedSession, waiting?: readonly string[]) => shownState(session, waiting) === 'waiting';
/** The tag color of a work state. Only work that needs the user has a warning color. */
export const sessionTone = (session: ManagedSession, waiting?: readonly string[]) =>
  ({ starting: 'accent', idle: 'success', busy: 'accent', waiting: 'warning', stopped: 'muted', error: 'danger', switching: 'accent' })[shownState(session, waiting)];

// Only a complete, displayed marker can bring archived work into Quick Jump.
export const isWorkMarker = (term: string) => /^#[\da-f]{8}(?:-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})?$/i.test(term);
export function workIdMatcher(marker?: string) {
  if (!marker?.startsWith('#') || marker.length === 1) return;
  const prefix = marker.slice(1).toLowerCase();
  return (id: string) => {
    const value = id.toLowerCase();
    return value.startsWith(prefix) || value.startsWith(prefix, value.length - 8);
  };
}

// Match the two fields shared by the compact card and workspace, even when project paths differ.
export function workMarkerIds(sessions: readonly ManagedSession[]) {
  let last: string | undefined, normalized = '';
  const key = (session: ManagedSession) => {
    const name = workName(session);
    if (name !== last) {
      last = name;
      normalized = name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
    }
    return session.accountId + '\0' + normalized;
  };
  // A suffix collision requires full IDs for everyone in that group.
  // Most names are unique. Allocate a suffix set only on the second occurrence.
  const groups = new Map<string, string | Set<string> | null>();
  for (const session of sessions) {
    const group = key(session), seen = groups.get(group);
    if (seen === null) continue;
    const suffix = session.id.slice(-8);
    if (seen === undefined) groups.set(group, suffix);
    else if (typeof seen === 'string') groups.set(group, seen === suffix ? null : new Set([seen, suffix]));
    else if (seen.has(suffix)) groups.set(group, null);
    else seen.add(suffix);
  }
  return (session: ManagedSession) => {
    const seen = groups.get(key(session));
    if (seen === null) return '#' + session.id;
    if (seen instanceof Set) return '#' + session.id.slice(-8);
  };
}

export function workMarkers(active: readonly ManagedSession[], started: (ms: number) => string) {
  const lookup = workMarkerIds(active);
  const markers = new Map<string, { id: string; detail: string }>();
  for (const session of active) {
    const id = lookup(session);
    if (!id) continue;
    markers.set(session.id, { id, detail: `${id} · ${started(session.startedAt)}` });
  }
  return markers;
}
