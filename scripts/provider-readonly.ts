import { homedir, tmpdir } from 'node:os';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Providers } from '../electron/providers';
import { emptyState } from '../electron/store';
import { blankUsage, schedulingWindow, resetWithGrace } from '../electron/domain';
import { readClaudeCredential } from '../electron/claude-auth';
import { ProfileRoots } from '../electron/profile-roots';
import { directoryIdentity, verifyDirectory } from '../electron/file-publication';
import { ChildScope, findCli, safeError } from '../electron/runtime';
import type { Account, Provider } from '../shared/types';

export type ReadonlyOptions = {
  home?: string; temporaryRoot?: string; claudePath?: string; codexPath?: string; claudeUsage?: boolean;
  entry?: string; log?: (result: Record<string, unknown>) => void;
};
export async function runReadonly(options: ReadonlyOptions = {}): Promise<number> {
  const home = options.home ?? homedir(), log = options.log ?? (result => console.log(JSON.stringify(result)));
  const scopes: ChildScope[] = [];
  let temporary: string | undefined, failed = false;
  const failure = (provider: Provider | undefined, check: string, error: unknown) => {
    failed = true; log({ ...(provider ? { provider } : {}), check, status: 'failed', error: safeError(error) });
  };
  try {
    temporary = mkdtempSync(join(options.temporaryRoot ?? tmpdir(), 'swapdesk-native-'));
    const settings = { ...emptyState().settings, claudeUsageEnabled: options.claudeUsage === true };
    settings.claudePath = options.claudePath ?? findCli('claude', home, settings);
    settings.codexPath = options.codexPath ?? findCli('codex', home, settings);
    const entry = options.entry ?? join(process.cwd(), 'dist-electron/launcher.cjs');
    const isolatedData = join(temporary, '.swapdesk'); mkdirSync(isolatedData, { mode: 0o700 });
    const isolatedRoots = new ProfileRoots(temporary, isolatedData, entry);
    const realScope = new ChildScope(), isolatedScope = new ChildScope(); scopes.push(realScope, isolatedScope);
    const existingRoots = new Map<Provider, ReturnType<typeof directoryIdentity>>();
    const providers = new Providers(home, () => settings, account => {
      const root = existingRoots.get(account.provider);
      if (!root || account.owned || account.slug !== 'default' || resolve(account.directory) !== resolve(join(home, `.${account.provider}`))) throw new Error('Existing default profile identity changed');
      verifyDirectory(root); return root;
    }, { scope: realScope, claudeAuthRenewal: 'disabled' });
    const isolatedProviders = new Providers(temporary, () => settings, account => isolatedRoots.access(account, [account]), { scope: isolatedScope, claudeAuthRenewal: 'disabled' });
    function profile(provider: Provider, directory: string, owned: boolean): Account {
      return { id: provider === 'claude' ? '00000000-0000-4000-a000-000000000001' : '00000000-0000-4000-a000-000000000002', provider, name: 'read-only check', slug: owned ? 'empty' : 'default', directory, owned, email: null, identity: null, plan: null, auth: 'unknown', subscription: false, createdAt: 0, renewalAt: null, usage: blankUsage(), schedule: { enabled: false, state: 'off', model: '', nextRunAt: null, lastRunAt: null, lastWindow: null }, browserProfile: '', manualCredits: [] };
    }
    for (const provider of ['claude', 'codex'] as const) {
      const directory = join(temporary, `.${provider}-empty`);
      try {
        mkdirSync(directory, { mode: 0o700 });
        const identity = await isolatedProviders.identity(profile(provider, directory, true));
        if (identity.connected) throw new Error('A fresh profile unexpectedly inherited an identity');
        log({ provider, check: 'fresh isolated profile', status: 'passed', connected: false, isolated: true });
      } catch (error) { failure(provider, 'fresh isolated profile', error); }
      const existing = join(home, `.${provider}`);
      const account = profile(provider, existing, false);
      let identity: Awaited<ReturnType<Providers['identity']>>;
      try {
        existingRoots.set(provider, directoryIdentity(existing));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') log({ provider, check: 'existing profile metadata', status: 'skipped', reason: 'Provider directory is absent' });
        else failure(provider, 'existing profile metadata', error);
        continue;
      }
      try {
        identity = await providers.identity(account);
        account.email = identity.email; account.identity = identity.identity;
        log({ provider, check: 'existing profile metadata', status: 'passed', connected: identity.connected, subscription: identity.subscription });
      } catch (error) { failure(provider, 'existing profile metadata', error); continue; }
      const skip = (check: string, reason: string) => log({ provider, check, status: 'skipped', reason });
      if (!identity.connected) { skip('usage', 'Profile is signed out'); if (provider === 'codex') skip('kickoff model availability', 'Profile is signed out'); continue; }
      if (!identity.subscription) {
        skip('usage', 'Profile has no supported subscription');
        if (provider === 'codex') skip('kickoff model availability', 'Profile has no supported subscription');
        continue;
      }
      if (provider === 'claude') {
        if (!options.claudeUsage) { skip('usage', 'Claude usage was not requested'); continue; }
        try {
          const credential = await readClaudeCredential(account, providers.verify, realScope);
          if (credential.expiresAt !== null && credential.expiresAt <= Date.now() + 60000) skip('usage', 'Credential expired or near expiry: authentication renewal is disabled');
          else {
            const usage = await providers.usage(account);
            log({ provider, check: 'usage', status: 'passed', windowKeys: usage.windows.map(window => window.key), fiveHourResetPresent: resetWithGrace(schedulingWindow({ ...account, usage })?.resetsAt ?? null) !== null });
          }
        } catch (error) { failure(provider, 'usage', error); }

      } else {
        try {
          const usage = await providers.usage(account);
          log({ provider, check: 'usage', status: 'passed', windowKeys: usage.windows.map(window => window.key), weeklyResetPresent: resetWithGrace(schedulingWindow({ ...account, usage })?.resetsAt ?? null) !== null, resetCountSupported: usage.resetCount !== null });
        } catch (error) { failure(provider, 'usage', error); }
        try {
          if (!await providers.hasCodexModel(account, 'gpt-6-luna')) throw new Error('Required kickoff model gpt-6-luna is unavailable');
          log({ provider, check: 'kickoff model availability', status: 'passed', kickoffModelAvailable: true });
        } catch (error) { failure(provider, 'kickoff model availability', error); }
      }
    }
  } catch (error) { failure(undefined, 'read-only initialization', error); }
  finally {
    for (const scope of scopes) try { await scope.shutdown(); } catch (error) { failure(undefined, 'owned process cleanup', error); }
    if (temporary) try { rmSync(temporary, { recursive: true, force: true }); } catch (error) { failure(undefined, 'temporary cleanup', error); }
  }
  return failed ? 1 : 0;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await runReadonly({ claudeUsage: process.argv.includes('--claude-usage') });
