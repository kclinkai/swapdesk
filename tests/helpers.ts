import type { Controller } from '../electron/controller';
import { prepareAccountRemoval } from '../shared/account-removal';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, realpathSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { Account, AppState } from '../shared/types';
import { parseDeviceExport, type DeviceObservation, type DeviceWire, type DeviceWork } from '../shared/devices';
import { localDevicePayload } from '../electron/device-local';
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

/** The payload of this device as a peer receives it. */
export function localDeviceData(state: AppState, external: DeviceWork[], id: string, name: string, observation: DeviceObservation = 'complete'): DeviceWire {
  return parseDeviceExport(localDevicePayload(state, external, id, name, observation));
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

/** One row of the `/usage` report of Claude Code: the 5-hour limit, the weekly limit, or the weekly limit of a model. */
export function claudeLimit(limit: 'session' | 'weekly_all' | { model: string }, percent: number, resetsAt: number | null = null) {
  const model = typeof limit === 'object' && { model: { id: null, display_name: limit.model }, surface: null };
  return { kind: model ? 'weekly_scoped' : limit, group: limit === 'session' ? 'session' : 'weekly', percent, resets_at: resetsAt === null ? null : new Date(resetsAt).toISOString(), scope: model || null, severity: 'normal', is_active: false };
}
