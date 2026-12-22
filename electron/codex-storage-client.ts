import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as z from 'zod';
import type { Settings } from '../shared/types';
import { currentCliStatus, resolveCliCapabilities, type CliStatus } from './cli-capabilities';
import { verifyDirectory, type DirectoryIdentity } from './file-publication';
import { volumeAddon } from './native-volume';
import { CodexRpc } from './rpc';
import { cliEnv, CliRunError, run, type ChildScope } from './runtime';

const supported = new WeakSet<CliStatus>();
const accepts = (type: string) => z.union([z.literal(type), z.array(z.string()).refine(types => types.includes(type))]).optional();
const filter = (type: string) => z.union([z.literal(true), z.object({ type: accepts(type) })]);
const deleteParams = z.object({
  type: accepts('object'), properties: z.object({ threadId: z.object({ type: z.literal('string') }) }),
  required: z.tuple([z.literal('threadId')]),
});
const listParams = z.object({
  type: accepts('object'),
  properties: z.object({
    archived: filter('boolean'), ancestorThreadId: filter('string'), attachedToThreadId: filter('string'),
    useStateDbOnly: filter('boolean'), sourceKinds: filter('array'),
  }),
  // Only these fields are present in both the inventory and relationship queries.
  required: z.array(z.enum(['archived', 'currentAccountOnly', 'limit', 'modelProviders', 'sourceKinds', 'useStateDbOnly'])).optional(),
});

// Older app servers ignore unknown filters. Check their actual contract in
// an empty provider home before relying on an empty descendants response.
async function supportsCleanup(cli: CliStatus, home: string, scope: ChildScope, signal: AbortSignal) {
  if (supported.has(cli)) return true;
  const folder = await mkdtemp(join(tmpdir(), 'swapdesk-codex-schema-'));
  try {
    const out = join(folder, 'schema');
    const result = await run(cli.path, ['app-server', 'generate-json-schema', '--experimental', '--out', out],
      { ...cliEnv(cli.path, home), CODEX_HOME: folder, CODEX_SQLITE_HOME: folder },
      { cwd: folder, scope, signal, timeout: 15000, completeStdoutBytes: 65536 });
    if (result.code !== 0) return false;
    const schema = async (name: string): Promise<unknown> => {
      try { return JSON.parse(await readFile(join(out, 'v2', name + '.json'), 'utf8')); }
      // A CLI without this method or schema format does not support cleanup.
      catch (error) { if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    };
    const [request, list] = await Promise.all([schema('ThreadDeleteParams'), schema('ThreadListParams')]);
    if (!deleteParams.safeParse(request).success || !listParams.safeParse(list).success) return false;
    signal.throwIfAborted();
    supported.add(cli);
    return true;
  } catch (error) {
    if (error instanceof CliRunError) await error.cleanup;
    throw error;
  } finally { await rm(folder, { force: true, recursive: true }); }
}

export type StorageConnection = {
  rpc: Pick<CodexRpc, 'call'>;
  current: () => boolean;
  readonly unexpectedDeletion: boolean;
  remove: (threadId: string) => Promise<boolean>;
  close: () => Promise<void>;
};
export async function connectStorage(home: string, settings: () => Settings, scope: ChildScope, root: DirectoryIdentity,
  signal: AbortSignal): Promise<StorageConnection | 'unsupported' | 'cli-unavailable' | 'cli-unsupported'> {
  if (!volumeAddon()?.rolloutUse) return 'unsupported';
  const preferred = settings().codexPath;
  const cli = await resolveCliCapabilities('codex', home, settings(), scope, { capability: 'codex-rpc', signal });
  signal.throwIfAborted();
  if (!cli.available) return cli.unsupported ? 'cli-unsupported' : 'cli-unavailable';
  const current = () => settings().codexPath === preferred && currentCliStatus('codex', cli);
  if (!current()) return 'cli-unavailable';
  verifyDirectory(root);
  const compatible = await supportsCleanup(cli, home, scope, signal).catch(error => { signal.throwIfAborted(); throw error; });
  signal.throwIfAborted();
  if (!current()) return 'cli-unavailable';
  if (!compatible) return 'cli-unsupported';
  verifyDirectory(root);
  const env = { ...cliEnv(cli.path, home), CODEX_HOME: root.path, CODEX_SQLITE_HOME: root.path };
  const rpc = new CodexRpc(cli.path, env, root.path, scope);
  let unexpected = false;
  let waiting: { id: string; notify(confirmed: boolean): void } | undefined;
  rpc.on('notification', (method: string, params: { threadId?: unknown } | undefined) => {
    if (method !== 'thread/deleted') return;
    if (!waiting || params?.threadId !== waiting.id) unexpected = true;
    waiting?.notify(!unexpected);
  });
  const cancel = () => { void rpc.close().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  const close = () => { signal.removeEventListener('abort', cancel); return rpc.close(); };
  try {
    await rpc.initialize();
    signal.throwIfAborted();
    if (!current()) { await close(); return 'cli-unavailable'; }
    verifyDirectory(root);
    return { rpc, current: () => !unexpected && current(), close,
      get unexpectedDeletion() { return unexpected; },
      async remove(threadId) {
        // A cancellation stops the next request. Finish reading any deletion
        // already sent before reporting what was removed.
        signal.throwIfAborted();
        const release = scope.holdForReply(rpc.child);
        signal.removeEventListener('abort', cancel);
        const notice = new Promise<boolean>(notify => { waiting = { id: threadId, notify }; });
        let timer: NodeJS.Timeout | undefined;
        try {
          const reply = await rpc.call('thread/delete', { threadId });
          if (reply === null || typeof reply !== 'object' || Array.isArray(reply) || Object.keys(reply).length) return false;
          const confirmed = await Promise.race([notice, new Promise<boolean>(resolve => {
            timer = setTimeout(() => resolve(false), 2000);
          })]);
          return confirmed && !unexpected;
        } finally {
          release();
          clearTimeout(timer);
          waiting = undefined;
          if (!signal.aborted) signal.addEventListener('abort', cancel, { once: true });
        }
      },
    };
  } catch (error) { await close(); throw error; }
}
