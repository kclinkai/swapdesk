import type { AppState, ManagedSession } from './types';

export const removalNotice = '계정은 목록에서 제거됐습니다. 다시 제거할 필요가 없습니다. 설정의 데이터 저장 위치를 확인하고 원본 파일을 보존하세요.';
// The detail holds the name. Earlier activity of the account is listed under it.
export const accountRemoved = '계정을 목록에서 제거했습니다. 계정 폴더는 보존했습니다.';
// The activity of 0.3.38 and earlier holds the other sentence.
export const isAccountRemoved = (title: string) => title === accountRemoved || title === '계정을 목록에서 제거했습니다. 로그인 폴더는 보존했습니다.';
export const removalIssues = {
  confirmed: 'CLI 설정 이력 정리 결과는 저장됐습니다.',
  cli: 'cli-settings.json에 설정 이력이 남아 있을 수 있습니다.',
  workspace: '공유 설정 이력이 남아 있을 수 있습니다.',
  skills: '공유 스킬 연결을 확인하세요.',
  terminal: '터미널 연동에서 ‘터미널 연동 끄기’를 눌러 새 터미널의 실행 방식을 확인하세요.',
  registry: '계정 목록 저장 후 확인할 사항이 있습니다.',
} as const;

export function accountRemovalRecords(state: Pick<AppState, 'sessions' | 'switchOperations' | 'folderAccounts'>, accountId: string) {
  const sessions: ManagedSession[] = [], removed: ManagedSession[] = [];
  for (const session of state.sessions) {
    (session.accountId === accountId ? removed : sessions).push(session);
  }
  const removedIds = new Set(removed.map(session => session.id));
  const removedSwitchEntries: [operationId: string, revision: number, sessionId: string][] = [];
  const switchOperations = (state.switchOperations ?? []).flatMap(operation => {
    const entries = operation.entries.filter(entry => {
      if (operation.targetId !== accountId && entry.source.accountId !== accountId &&
          entry.target?.accountId !== accountId && !removedIds.has(entry.sessionId)) return true;
      removedSwitchEntries.push([operation.id, operation.revision, entry.sessionId]);
      return false;
    });
    if (entries.length === operation.entries.length) return [operation];
    return entries.length ? [{ ...operation, entries }] : [];
  });
  const folderAccounts = state.folderAccounts?.filter(item => item.accountId !== accountId);
  const removedFolders = (state.folderAccounts ?? []).filter(item => item.accountId === accountId).map(item => item.cwd);
  return { sessions, removed, switchOperations, removedSwitchEntries, folderAccounts, removedFolders };
}

// A count alone cannot distinguish replacing one archived item with another.
// Only metadata affected by removal belongs here. Quota refreshes, read flags
// and activity for other profiles should not invalidate an open confirmation.
export function accountRemovalScope(state: AppState, id: string) {
  const a = state.accounts.find(account => account.id === id);
  if (!a) return '';
  const records = accountRemovalRecords(state, id);
  return JSON.stringify([
    a.id, a.createdAt, a.provider, a.name, a.email, a.identity, a.directory, a.owned, state.active[a.provider] === id,
    a.schedule.enabled, a.schedule.model,
    a.manualCredits.map(item => [item.id, item.status, item.title, item.expiresAt]),
    records.removed.map(row => [row.id, row.kind, row.startedAt, row.archivedAt, row.nativeId]),
    records.removedSwitchEntries,
    records.removedFolders,
    state.notifications?.filter(row => row.accountId === id).map(row => row.id) ?? [],
  ]);
}

export async function prepareAccountRemoval(state: AppState, id: string) {
  const removalScope = accountRemovalScope(state, id);
  if (!removalScope) throw new Error('계정을 찾을 수 없습니다.');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(removalScope));
  const revision = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  return { removalScope, command: { type: 'account.remove' as const, id, revision } };
}
