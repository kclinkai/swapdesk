import { homedir, tmpdir } from 'node:os';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Providers } from '../electron/providers';
import { CodexRequestError } from '../electron/rpc';
import { emptyState } from '../electron/store';
import { ProfileRoots } from '../electron/profile-roots';
import { findCli, ChildScope } from '../electron/runtime';
import { blankUsage } from '../electron/domain';
import { copyTranscript } from '../electron/transcripts';
import type { Account, ManagedSession } from '../shared/types';
import { argument, isolatedEnvironment, resolveNativeTarget } from './native-target.mjs';
const target = await resolveNativeTarget();
if (target.packaged) {
  const args = [...process.argv.slice(2)];
  if (argument(args, '--providers') && argument(args, '--providers') !== 'codex') throw new Error('native-session-smoke packaged mode covers only Codex');
  if (!argument(args, '--providers')) args.push('--providers', 'codex');
  const status = await new Promise<number | null>((done, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./packaged-native-smoke.mjs', import.meta.url)), ...args], { env: process.env, cwd: process.cwd(), stdio: 'inherit' });
    child.once('error', reject); child.once('close', done);
  });
  if (status !== 0) throw new Error(`Packaged native main flow failed: ${status}`);
  process.exit(0);
}
const explicitCodex = argument(process.argv.slice(2), '--codex');
if (explicitCodex && !isAbsolute(explicitCodex)) throw new Error('--codex requires an absolute native CLI path');
const root = mkdtempSync(join(tmpdir(), 'swapdesk-native-session-'));
const scope = new ChildScope(), spawnOwned = scope.spawn.bind(scope);
try {
  const a: Account = { id: randomUUID(), name: 'Offline source', provider: 'codex', slug: 'offline-source', directory: join(root, '.codex-offline-source'), owned: true, auth: 'unknown', email: null, identity: null, plan: null, subscription: false, createdAt: Date.now(), renewalAt: null, usage: blankUsage(), manualCredits: [], schedule: { enabled: false, model: 'gpt-6-luna', nextRunAt: null, lastRunAt: null, lastWindow: null, state: 'off' } };
  const b: Account = { ...a, id: randomUUID(), name: 'Offline target', slug: 'offline-target', directory: join(root, '.codex-offline-target') };
  const settings = emptyState().settings; settings.codexPath = explicitCodex ?? findCli('codex', homedir(), settings);
  const data = join(root, '.swapdesk'); mkdirSync(data);
  const roots = new ProfileRoots(root, data, target.launcher);
  scope.spawn = (binary, args, options = {}) => spawnOwned(binary, args, { ...options, env: { ...options.env, HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1', NO_PROXY: '', DISABLE_TELEMETRY: '1' } });
  const providers = new Providers(root, () => settings, account => roots.access(account, [a, b]), { scope });
  mkdirSync(a.directory); mkdirSync(b.directory);
  const id = randomUUID(), timestamp = new Date().toISOString();
  const folder = join(a.directory, 'sessions', '2026', '09', '27'); mkdirSync(folder, { recursive: true });
  const path = join(folder, `rollout-2026-09-27T00-00-00-${id}.jsonl`);
  const lines = [
    { type: 'session_meta', payload: { id, timestamp, cwd: root, originator: 'codex_cli_rs', cli_version: '0.157.1', source: 'cli', model_provider: 'openai' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Synthetic offline history for resume validation.' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Offline fixture.' }] } },
  ];
  writeFileSync(path, lines.map(line => JSON.stringify({ timestamp, ...line })).join('\n') + '\n');
  const started = { thread: { id, path } };
  let idOnlyRejected = false;
  try { await providers.codex(b, rpc => rpc.call('thread/resume', { threadId: started.thread.id, cwd: root, approvalPolicy: 'never', sandbox: 'read-only' })); }
  catch (error) { if (!(error instanceof CodexRequestError) || error.code !== -32600) throw error; idOnlyRejected = true; }
  if (!idOnlyRejected) throw new Error('Expected an empty profile to lack the source conversation');
  const copied = copyTranscript({ transcript: started.thread.path } as ManagedSession, a, b, false, target.launcher);
  const resumed = await providers.codex(b, rpc => rpc.call('thread/resume', { threadId: started.thread.id, cwd: root, approvalPolicy: 'never', sandbox: 'read-only' }));
  if (resumed.thread.id !== started.thread.id) throw new Error('Resumed thread ID did not match');
  const version = spawnSync(settings.codexPath, ['--version'], { env: isolatedEnvironment({ CODEX_HOME: a.directory }), cwd: root, encoding: 'utf8', timeout: 5000 });
  if (version.error || version.status !== 0) throw new Error('Native Codex version probe failed');
  console.log(JSON.stringify({ scope: 'source-provider-and-transcript-api-native-offline', target, nativeBinary: settings.codexPath, version: version.stdout.trim(), nativeCodex: true, idOnlyRejected, profileTransfer: true, resumedSameId: true, copiedRolloutFound: !!copied, modelTurnsSent: 0, sourceFallbacks: 0 }));
} finally { try { await scope.shutdown(); } finally { rmSync(root, { recursive: true, force: true }); } }
