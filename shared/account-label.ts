import { displayEmail, displayEmails } from './email-display';
import type { Account } from './types';

type Identity = Pick<Account, 'id' | 'name' | 'provider' | 'email' | 'directory' | 'organization'>;

export const nameKey = (name: string) => name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();

// Another device does not send its folders, so the end of the profile ID stands in for them.
const folder = (a: Identity) => a.directory.split('/').filter(Boolean).at(-1) || `#${a.id.slice(-8)}`;

const service = (a: Identity) => a.provider === 'claude' ? 'Claude Code' : 'Codex';

const sameEmail = (a: Identity, b: Identity) => a.provider === b.provider && a.email?.toLowerCase() === b.email?.toLowerCase();

/** The organization, only where another account uses the same email with a different one. */
export function accountOrganization(account: Identity, accounts: readonly Identity[], hideEmails?: boolean) {
  const { email, organization } = account;
  return email && organization?.name && accounts.some(other => other.organization?.id !== organization.id && sameEmail(account, other))
    ? displayEmails(organization.name, hideEmails) : undefined;
}

// Puts the organization first, because long lines are cut at the end.
const emailLine = (email: string, organization?: string | null) => [organization, displayEmail(email)].filter(Boolean).join(' · ');
export const accountEmail = (account: Identity, accounts: readonly Identity[]) => account.email && emailLine(account.email, accountOrganization(account, accounts));
/** For a login that is not in the list, so nothing shows whether another account has the same email. */
export const loginEmail = ({ email, organization }: Pick<Account, 'email' | 'organization'>) => email && emailLine(email, organization?.name && displayEmails(organization.name));

function qualifiedName(account: Identity, accounts: readonly Identity[], login = accountEmail(account, accounts)) {
  return [account.name, service(account), login, folder(account)].filter(Boolean).join(' · ');
}

/**
 * What a menu or a terminal adds to a name and email that another account also has: the organization,
 * or the folder where the organization is unknown or reads the same.
 */
export function accountQualifier(account: Identity, accounts: readonly Identity[], hideEmails: boolean) {
  const key = nameKey(account.name);
  const same = accounts.filter(other => other.id !== account.id && nameKey(other.name) === key && sameEmail(account, other));
  if (!same.length) return;
  const organization = accountOrganization(account, same, hideEmails);
  return organization && same.every(other => displayEmails(other.organization?.name ?? '', hideEmails) !== organization) ? organization : folder(account);
}

/** The name for the menu bar. Repeated names also show what tells them apart, without the email while emails are hidden. */
export function trayAccountName(account: Identity, accounts: readonly Identity[], hideEmails: boolean) {
  const key = nameKey(account.name), same = accounts.filter(other => other.id !== account.id && nameKey(other.name) === key);
  if (!same.length) return account.name;
  const peers = same.filter(other => other.provider === account.provider);
  const login = [accountQualifier(account, peers, hideEmails), !hideEmails && account.email].filter(Boolean).join(' · ') || folder(account);
  return `${account.name} (${[peers.length < same.length && service(account), peers.length > 0 && login].filter(Boolean).join(' · ')})`;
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
  return accounts.some(other => other.id !== account.id && nameKey(other.name) === key) ? qualifiedName(account, accounts) : account.name;
}

/** The name for notifications. They also appear on the lock screen, so repeated names never add an email. */
export function noticeAccountName(account: Identity, accounts: readonly Identity[]) {
  const key = nameKey(account.name);
  if (!accounts.some(other => other.id !== account.id && nameKey(other.name) === key)) return account.name;
  return `${account.name} (${[service(account), accountFolderHint(account, accounts)].filter(Boolean).join(' · ')})`;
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
  return new Map(accounts.map((account, i) => [account.id, counts.get(keys[i]) === 1 ? account.name : qualifiedName(account, accounts)]));
}

/** The same labels with the full email, so that a search still finds an account whose email is hidden. */
export function accountSearchLabels(accounts: readonly Identity[]): ReadonlyMap<string, string> {
  const shown = accountLabels(accounts);
  return new Map(accounts.map(account => [account.id, shown.get(account.id) === account.name ? account.name
    : qualifiedName(account, accounts, [accountOrganization(account, accounts, false), account.email].filter(Boolean).join(' · '))]));
}
