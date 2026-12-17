import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { protectedThreads, type StorageLocation } from '../shared/codex-storage';
import type { Account } from '../shared/types';
import { verifyDirectory } from './file-publication';
import { filesystemIdentityMatches, stableDirectoryIdentity, type StableDirectoryIdentity } from './volume-identity';
import type { CodexStoragePolicy } from './codex-storage-policy';
import type { RetainedCodexWorkspace } from './shared-workspace';

export type CodexRoot = {
  origins?: (StableDirectoryIdentity | undefined)[];
  knownProfilesAtDefault?: ReadonlySet<string>;
  unverifiedProfiles?: boolean;
  location: StorageLocation; root?: StableDirectoryIdentity; profiles: Map<string, string>; pins: ReadonlySet<string>;
};
export function storageKey(...values: string[]) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

// Hold comparisons never traverse historical project paths. Preserve case and
// ".." components, which can refer to different directories through a link.
export function projectHoldPath(path: string) {
  if (!path.startsWith('/') || !(path.endsWith('/') || path.endsWith('/.') || path.includes('//') || path.includes('/./'))) return path;
  return '/' + path.split('/').filter(part => part && part !== '.').join('/');
}

function storageDirectory(path: string) {
  const requested = stableDirectoryIdentity(path);
  // The disk reader and app server need the on-disk spelling. Node's JS
  // realpath can retain a caller's case or Unicode normalization on macOS.
  const actual = realpathSync.native(path);
  if (requested.path === actual) return requested;
  const root = stableDirectoryIdentity(actual);
  verifyDirectory(requested);
  if (root.dev === requested.dev && root.volume === requested.volume && root.ino === requested.ino) return root;
}

// Discover only provider homes. Account aliases are resolved by the existing
// verified workspace mapping and never by following links in sessions/.
export function storageRoots(home: string, environment: string | undefined, accounts: Account[],
  access: (account: Account) => Account, rules: ReturnType<CodexStoragePolicy['all']>,
  retained?: () => RetainedCodexWorkspace | undefined) {
  const roots = new Map<string, CodexRoot>();
  const pins = protectedThreads(rules.values());
  const registered = new Set<string>();
  function register(path: string, paths = registered) {
    const requested = resolve(path);
    if (paths.has(requested)) return;
    paths.add(requested);
    // A linked or unavailable profile must not reappear as a standalone home.
    try { if (lstatSync(path).isDirectory()) paths.add(realpathSync.native(path)); }
    catch { /* The requested path is still reserved. */ }
  }
  function append(path: string, kind: StorageLocation['kind'], profile?: Account) {
    let root: StableDirectoryIdentity | undefined;
    if (kind !== 'unavailable') {
      try {
        const entry = lstatSync(path, { throwIfNoEntry: false });
        if (!entry && !profile) return;
        if (entry?.uid === process.getuid?.() && entry?.isDirectory()) root = storageDirectory(path);
      } catch { /* Unavailable locations must still allow turning off a saved policy. */ }
    }
    if (root && !profile && registered.has(root.path)) return;
    const id = root ? storageKey(root.path, root.volume, root.ino) : storageKey('unavailable', path);
    let item = roots.get(id);
    if (!item) {
      const rule = rules.get(id)?.rule;
      item = { root, pins, profiles: new Map(), location: {
        id, kind: root ? kind : 'unavailable', path: root?.path ?? path, accounts: [], ...(rule && { rule }),
      } };
      roots.set(id, item);
    }
    if (profile) {
      item.profiles.set(profile.id, profile.directory);
      item.location.accounts.push(profile.name);
      if (root && (kind === 'shared' || item.profiles.size > 1)) item.location.kind = 'shared';
    }
  }
  for (const account of accounts) {
    if (account.provider !== 'codex') continue;
    register(account.directory);
    try {
      const current = access(account);
      register(current.directory);
      append(current.directory, current.directory === account.directory ? 'account' : 'shared', account);
    } catch { append(account.directory, 'unavailable', account); }
  }
  let shared: RetainedCodexWorkspace | undefined, unknown = false;
  try { shared = retained?.(); } catch { unknown = true; }
  if (shared) for (const path of shared.profiles.values()) register(path);
  const standalone = join(home, '.codex');
  if (!registered.has(standalone)) append(standalone, 'default');
  if (environment && isAbsolute(environment) && resolve(environment) !== standalone && !registered.has(resolve(environment)))
    append(resolve(environment), 'environment');
  // A retained private profile is only a reference source. The default CLI
  // can still reach a fully verified shared workspace through its own links.
  // Never make an old schedule runnable by making that workspace visible.
  if (shared && !shared.unverifiedProfiles && !accounts.some(account => account.provider === 'codex') &&
      (!environment || (isAbsolute(environment) && resolve(environment) === standalone)) && [...shared.profiles.values()].includes(standalone)) {
    const root = shared.root;
    const id = storageKey(root.path, root.volume, root.ino), rule = rules.get(id)?.rule;
    if (!rule?.days) {
      roots.set(id, { root, pins, profiles: new Map(), location: {
        id, kind: 'shared', path: root.path, accounts: [], manualOnly: true, ...(rule && { rule }),
      } });
    }
  }
  const origins = [...roots.values()].map(item => item.root);
  if (unknown) origins.push(undefined);
  if (shared) {
    const { root, profiles, unverifiedProfiles } = shared;
    const visible = [...roots.values()].find(item => item.root && item.root.dev === root.dev && filesystemIdentityMatches(item.root, root));
    // Keep the local files in the reference scan, but a broken link cannot
    // turn the old profile into an independent cleanup target again.
    if (unverifiedProfiles) {
      const blocked = new Set<string>();
      for (const path of unverifiedProfiles) register(path, blocked);
      for (const item of roots.values()) {
        const { location } = item;
        if (!blocked.has(location.path)) continue;
        // An old schedule at this path already provides the recovery row.
        if (!location.rule && !item.profiles.size && [...rules.values()].some(rule => rule.path === location.path)) {
          roots.delete(location.id);
          continue;
        }
        item.root = undefined;
        location.kind = 'unavailable';
      }
    }
    if (!visible) origins.push(root);
    else {
      for (const [id, path] of profiles) visible.profiles.set(id, path);
      if (unverifiedProfiles) visible.unverifiedProfiles = true;
    }
  }
  for (const item of roots.values()) {
    item.origins = origins;
    // Only the default CLI folder can be re-added under a new account ID.
    // Removed profiles still bound to a shared workspace have a known owner.
    if (item.location.kind === 'default' || [...item.profiles.values()].includes(standalone)) {
      const known = new Set(accounts.filter(account => account.provider === 'codex').map(account => account.id));
      if (shared) for (const id of shared.profiles.keys()) known.add(id);
      item.knownProfilesAtDefault = known;
    }
  }
  // A stale rule alone is not a registered history source.
  for (const [id, { rule, path }] of rules) {
    if (!roots.has(id)) roots.set(id, {
      pins, profiles: new Map(), location: { id, kind: 'unavailable', path, rule, accounts: [] },
    });
  }
  return roots;
}
