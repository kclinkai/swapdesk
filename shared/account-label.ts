import { displayEmail } from './email-display';
import type { Account } from './types';

type Identity = Pick<Account, 'id' | 'name' | 'provider' | 'email' | 'directory'>;

const nameKey = (name: string) => name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();

const folder = (a: Identity) => a.directory.split('/').filter(Boolean).at(-1) || a.id;

function qualifiedName(account: Identity, email = displayEmail(account.email)) {
  return [account.name, account.provider === 'claude' ? 'Claude Code' : 'Codex', email, folder(account)].filter(Boolean).join(' · ');
}

// Long names can also look alike when only the beginning and end are visible.
export function accountFolderHint(account: Identity, accounts: readonly Identity[]) {
  const providerPrefix = `.${account.provider}-`;
  const suffix = (a: Identity) => {
    const value = folder(a);
    return value.startsWith(providerPrefix) ? value.slice(providerPrefix.length) : value;
  };
  const full = suffix(account), chars = Array.from(full), limit = 10;
  const key = nameKey(account.name);
  let prefix = -1;
  for (const peer of accounts) {
    if (peer.id === account.id || peer.provider !== account.provider) continue;
    const otherKey = nameKey(peer.name);
    if (key !== otherKey && (key.length <= 20 || otherKey.length <= 20 ||
        key.slice(0, 12) !== otherKey.slice(0, 12) || key.slice(-8) !== otherKey.slice(-8))) continue;
    if (chars.length <= limit) return full;
    const other = Array.from(suffix(peer));
    let i = 0;
    while (i < chars.length && chars[i] === other[i]) i++;
    prefix = Math.max(prefix, i);
  }
  if (prefix < 0) return;
  // Keep the distinguishing part, preferring whole hyphenated words.
  let start = Math.min(chars.length - limit, Math.max(0, prefix - limit / 2)), end = start + limit;
  const next = chars.indexOf('-', start), previous = chars.lastIndexOf('-', end);
  if (start && next >= 0 && next < prefix) start = next + 1;
  if (end < chars.length && previous > prefix) end = previous;
  return (start ? '…' : '') + chars.slice(start, end).join('') + (end < chars.length ? '…' : '');
}

export function accountLabel(account: Identity, accounts: readonly Identity[]) {
  const key = nameKey(account.name);
  return accounts.some(other => other.id !== account.id && nameKey(other.name) === key) ? qualifiedName(account) : account.name;
}

/** The name for notifications. They also appear on the lock screen, so repeated names never add an email. */
export function noticeAccountName(account: Identity, accounts: readonly Identity[]) {
  const key = nameKey(account.name);
  if (!accounts.some(other => other.id !== account.id && nameKey(other.name) === key)) return account.name;
  return `${account.name} (${[account.provider === 'claude' ? 'Claude Code' : 'Codex', accountFolderHint(account, accounts)].filter(Boolean).join(' · ')})`;
}

/** The ChatGPT workspace or Claude organization that the login of this account uses. */
export const loginWorkspace = (account: Account) => account.provider === 'codex' ? account.usage.codexAccess?.accountId : account.organization?.id;

/** Other accounts with the same login. An unknown workspace is not reported as the same. */
export function sameLogins(account: Account, accounts: readonly Account[]) {
  const workspace = loginWorkspace(account);
  if (!workspace || !account.identity) return [];
  return accounts.filter(other => other.id !== account.id && other.provider === account.provider &&
    other.identity === account.identity && loginWorkspace(other) === workspace);
}

export function accountLabels(accounts: readonly Identity[], scope: 'all' | 'provider' = 'all'): ReadonlyMap<string, string> {
  const keys = accounts.map(account => scope === 'provider' ? `${account.provider}:${nameKey(account.name)}` : nameKey(account.name));
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return new Map(accounts.map((account, i) => [account.id, counts.get(keys[i]) === 1 ? account.name : qualifiedName(account)]));
}

/** The same labels with the full email, so that a search still finds an account whose email is hidden. */
export function accountSearchLabels(accounts: readonly Identity[]): ReadonlyMap<string, string> {
  const shown = accountLabels(accounts);
  return new Map(accounts.map(account => [account.id, shown.get(account.id) === account.name ? account.name : qualifiedName(account, account.email)]));
}
