import type { Controller } from '../electron/controller';
import { prepareAccountRemoval } from '../shared/account-removal';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, realpathSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { TestContext } from 'node:test';
import type { Account } from '../shared/types';
import { readClaudeCredential } from '../electron/claude-auth';
import { blankUsage } from '../electron/domain';
import { ProfileRoots } from '../electron/profile-roots';
import { readStateJson } from '../electron/state-file';
import { parseStoredState } from '../electron/state-schema';
import { streamFileReference, type PublicationInput } from '../electron/file-publication';

export function smallPublicationFixtureInput(input?: PublicationInput) {
  if (!input || Buffer.isBuffer(input)) return input;
  if (input.size > 1024 * 1024) throw new Error('Publication transport fixtures must stay below 1 MiB.');
  const chunks: Buffer[] = []; streamFileReference(input, chunk => chunks.push(chunk));
  return Buffer.concat(chunks, input.size);
}

export async function removeAccount(controller: Controller, id: string) {
  const { command } = await prepareAccountRemoval(controller.store.state, id);
  return controller.invoke(command);
}

export function readStoredState(directory: string) {
  return parseStoredState(readStateJson(join(directory, 'state.json'), Number.MAX_SAFE_INTEGER));
}

export function writeFileWithMode(path: string, contents: string | Buffer, mode: number) {
  writeFileSync(path, contents, { mode: 0o600 });
  chmodSync(path, mode);
}

export function temporary(t: TestContext, beforeRemove?: () => Promise<void>) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'swapdesk-test-'));
  const remove = () => rmSync(root, { recursive: true, force: true });
  if (beforeRemove) t.after(async () => { try { await beforeRemove(); } finally { remove(); } });
  else t.after(remove);
  return root;
}
export function account(root: string, overrides: Partial<Account> = {}): Account {
  const id = randomUUID(), provider = overrides.provider ?? 'claude', slug = overrides.slug ?? `personal-${id.slice(0, 8)}`;
  const directory = overrides.directory ?? join(root, `.${provider}-${slug}`); mkdirSync(directory, { recursive: true });
  return { id, provider, name: 'Personal', slug, directory, owned: true, email: null, identity: null, plan: 'max', auth: 'connected', subscription: true, createdAt: Date.now(), renewalAt: null, usage: blankUsage(), schedule: { enabled: true, model: provider === 'claude' ? 'haiku' : 'gpt-6-luna', nextRunAt: Date.now() - 1000, lastRunAt: null, lastWindow: null, state: 'scheduled' }, browserProfile: '', manualCredits: [], ...overrides };
}

export function profileGuard(home: string, directory: string, accounts: () => Account[]) {
  mkdirSync(directory, { recursive: true });
  const roots = new ProfileRoots(home, directory, join(process.cwd(), 'dist-electron/launcher.cjs'));
  return (a: Account) => roots.access(a, accounts());
}

const fixtureKeychainReader: NonNullable<Parameters<typeof readClaudeCredential>[3]> = async (_binary, args) => {
  if (args[0] === 'list-keychains' || args[0] === 'default-keychain') return { stdout: `${JSON.stringify(resolve('tests/fixtures/absent.keychain-db'))}\n`, stderr: '', code: 0 };
  return { stdout: '', stderr: '', code: 44 };
};
export const fixtureClaudeCredentialReader: typeof readClaudeCredential = (current, verify, scope) => readClaudeCredential(current, verify, scope, fixtureKeychainReader);
