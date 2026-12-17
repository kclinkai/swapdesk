import type { Snapshot } from '../shared/types';

function sameAccountProviders(previous: Snapshot['accounts'], next: Snapshot['accounts']) {
  if (previous === next) return true;
  if (previous.length !== next.length) return false;
  for (let i = 0; i < previous.length; i++) {
    if (previous[i].id === next[i].id && previous[i].provider === next[i].provider) continue;
    const prevMap = new Map(previous.map(account => [account.id, account.provider]));
    if (prevMap.size !== next.length) return false;
    for (const account of next) if (prevMap.get(account.id) !== account.provider) return false;
    return true;
  }
  return true;
}

// A new window or a missed broadcast may not have the referenced list yet.
// Never paint a partial list or stitch a response to a different revision.
export function completeSnapshot(previous: Snapshot | null, next: Snapshot): Snapshot | null {
  const cache = next.sessionCache;
  if (!cache?.omitted) return next;
  const { change } = cache;
  if (!previous?.sessionCache || previous.version !== next.version || previous.sessionCache.omitted ||
      previous.sessionCache.id !== (change?.baseId ?? cache.id) ||
      previous.sessionCache.size !== cache.size || previous.sessions.length !== cache.size) return null;
  let sessions = previous.sessions;
  if (change) {
    const old = sessions[change.index], row = next.sessions.find(session => session.id === change.id);
    if (!old || !row || old.id !== row.id || old.kind !== 'work' || row.kind !== 'work' || old.loginState || row.loginState ||
        old.state === 'switching' || row.state === 'switching' || old.provider !== row.provider || old.accountId !== row.accountId) return null;
    sessions = sessions.slice();
    sessions[change.index] = row;
  }
  const accountsUnchanged = sameAccountProviders(previous.accounts, next.accounts);
  if (accountsUnchanged && (next.sessions.length === 0 || (change && next.sessions.length === 1 && next.sessions[0].id === change.id))) {
    return { ...next, sessions, sessionCache: { id: cache.id, size: cache.size, omitted: false } };
  }
  const providers = accountsUnchanged ? null : new Map(next.accounts.map(account => [account.id, account.provider]));
  // The wire schema checks references inside the packet. They must also
  // exist in the same order and under the same accounts in the restored list.
  let verified = 0;
  for (const session of sessions) {
    if (providers && providers.get(session.accountId) !== session.provider) return null;
    const referenced = next.sessions[verified];
    if (referenced?.id !== session.id) continue;
    if (referenced.accountId !== session.accountId || referenced.provider !== session.provider) return null;
    verified++;
    if (!providers && verified === next.sessions.length) break;
  }
  if (verified !== next.sessions.length) return null;
  return { ...next, sessions, sessionCache: { id: cache.id, size: cache.size, omitted: false } };
}
