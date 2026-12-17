import type { ManagedSession } from '../shared/types';
import { t } from './i18n';

const loginSuffix = ' 로그인';
export function sessionDisplayName(session: ManagedSession) {
  if (session.kind !== 'login' || !session.name.endsWith(loginSuffix)) return session.name;
  return t("{0} 로그인", [session.name.slice(0, -loginSuffix.length)]);
}

export const sessionLabel = (session: ManagedSession) => session.kind === 'login' && session.loginState
  ? ({ waiting: t("브라우저 로그인 중"), checking: t("로그인 확인 중"), complete: t("로그인 완료"), cancelled: t("로그인 취소됨"), error: t("로그인 확인 필요") })[session.loginState]
  : ({ starting: t("시작 중"), idle: t("실행 중"), busy: t("작업 중"), stopped: t("종료됨"), error: t("연결 확인"), switching: t("전환 중") })[session.state];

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
  const key = ({ accountId, name }: ManagedSession) => {
    if (name !== last) {
      last = name;
      normalized = name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
    }
    return accountId + '\0' + normalized;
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

export function workMarkers(active: readonly ManagedSession[], locale?: string) {
  const lookup = workMarkerIds(active);
  const markers = new Map<string, { id: string; detail: string }>();
  let date: Intl.DateTimeFormat | undefined;
  for (const session of active) {
    const id = lookup(session);
    if (!id) continue;
    if (locale) date ??= new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'short' });
    markers.set(session.id, { id, detail: date ? `${id} · ${date.format(session.startedAt)}` : id });
  }
  return markers;
}
