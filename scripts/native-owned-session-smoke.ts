// Real native TUI + production Sessions; inference goes only to an owned loopback provider.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync, readFileSync, rmSync, appendFileSync, existsSync, readdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parse } from 'smol-toml';
import xterm from '@xterm/xterm';
import { Store, emptyState } from '../electron/store';
import { Providers } from '../electron/providers';
import { ProfileRoots } from '../electron/profile-roots';
import { Sessions } from '../electron/sessions';
import { SharedWorkspace } from '../electron/shared-workspace';
import { CliSettings } from '../electron/cli-settings';
import { directoryIdentity } from '../electron/file-publication';
import { accountEnv, findCli, run, ChildScope } from '../electron/runtime';
import { readCodexHeader } from '../electron/codex-binding';
import type { Account } from '../shared/types';
import * as pty from 'node-pty';
import { randomUUID, createHash } from 'node:crypto';
import { blankUsage } from '../electron/domain';
import { TerminalRouting, nativeCliExecutor } from '../electron/terminal-routing';
import { nativeIdentityWrapper } from './native-identity-wrapper';
import { argument, resolveNativeTarget, selectNativeExecutable } from './native-target.mjs';

async function switchSelected(target: Account) {
  const ids = store.state.sessions.filter(session => session.kind === 'work' && session.provider === target.provider && sessions.terminals.has(session.id) && session.accountId !== target.id).map(session => session.id);
  const preview = await sessions.switchPreview(target, ids);
  if (preview.sessions.some(session=>session.eligible)) await prepareCommon(target);
  const operation = await sessions.switchExecute(preview.id, preview.revision).finally(() => ids.forEach(replyToCursor));
  if (operation && operation.status !== 'complete') throw new Error(operation.entries.find(entry => entry.error)?.error ?? 'Native session switch incomplete');
  return operation;
}

const artifacts = await resolveNativeTarget(process.argv.slice(2));
const codexIndex = process.argv.indexOf('--codex');
const requestedBinary = codexIndex >= 0 ? process.argv[codexIndex + 1] : findCli('codex', homedir(), emptyState().settings);
assert.ok(requestedBinary && isAbsolute(requestedBinary), 'An absolute native Codex executable is required');
const binarySelection = selectNativeExecutable(requestedBinary), binary = binarySelection.path;
const root = realpathSync(mkdtempSync(join(tmpdir(), 'swapdesk-native-owned-')));
const store = new Store(join(root, 'app')), project = join(root, 'project'), profile = join(root, '.codex-native-offline');
mkdirSync(project); mkdirSync(profile);
store.state.settings.codexPath = binary; store.state.settings.accountBanner = false;
const a: Account = { id: randomUUID(), provider: 'codex', directory: profile, name: 'Native offline', slug: 'native-offline', owned: true, auth: 'connected', subscription: true, email: 'owned-native@example.test', identity: 'owned-native@example.test', plan: 'fixture', createdAt: Date.now(), renewalAt: null, browserProfile: '', manualCredits: [], usage: blankUsage(), schedule: { enabled: false, model: 'swapdesk-fixture', nextRunAt: null, lastRunAt: null, lastWindow: null, state: 'off' } };
store.state.accounts.push(a);
const roots = new ProfileRoots(root, store.directory, artifacts.launcher);
const nativeScope = new ChildScope();
const providers = new Providers(root, () => store.state.settings, account => roots.access(account, store.state.accounts), { scope: nativeScope });
// Apply isolation to child environments only, never the main process HOME or global env.
const blocked = { HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost', DISABLE_TELEMETRY: '1' };
const evidenceRoot = argument(process.argv.slice(2), '--evidence-root');
if (evidenceRoot && !isAbsolute(evidenceRoot)) throw new Error('--evidence-root must be absolute');
let phase = 'startup';
const requestTrace: unknown[] = [], inputTrace: unknown[] = []; let traceFailure = false;
function traceInput(sessionId: string, label: string, data: string) { phase = label; inputTrace.push({ at: Date.now(), label, data }); sessions.input(sessionId, data); }
function writeTrace(error?: unknown) {
  if (!evidenceRoot) return;
  mkdirSync(evidenceRoot, { recursive: true });
  const session = store.state.sessions.find(value => value.kind === 'work');
  writeFileSync(join(evidenceRoot, 'owned-http-trace.json'), JSON.stringify({ phase, requests: requestTrace, inputs: inputTrace, error: error instanceof Error ? error.message : error, terminal: session ? sessions.buffers.get(session.id) : undefined, transcript: session?.transcript && existsSync(session.transcript) ? readFileSync(session.transcript, 'utf8') : undefined }, null, 2) + '\n', { mode: 0o600 });
}
let requests = 0, titleRequests = 0, originMatches = true, marker = '', loopbackError: Error | undefined;
const titlePrefix = 'Generate a concise, single-line task title';
let hold = false, heldRequests = 0, release!: () => void;
let gate = Promise.resolve();
const server = createServer(async (request, response) => {
  const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const bytes = Buffer.concat(chunks); let body: any = {}, metadata: any = {};
  try { const parsed = JSON.parse(bytes.toString('utf8')); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed; } catch {}
  try { const parsed = JSON.parse(body.client_metadata?.['x-codex-turn-metadata'] ?? '{}'); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) metadata = parsed; } catch {}
  const lastUser = Array.isArray(body.input) ? body.input.filter((item: any) => item?.role === 'user').at(-1) : undefined;
  const userText = Array.isArray(lastUser?.content) ? lastUser.content.filter((part: any) => part?.type === 'input_text').map((part: any) => part.text).join('\n') : undefined;
  const title = metadata.thread_source === 'thread_title' && typeof userText === 'string' && userText.startsWith(titlePrefix) && userText.includes('\n\nUser prompt:\n');
  const user = metadata.thread_source === 'user' && metadata.thread_id === body.client_metadata?.thread_id && typeof metadata.thread_id === 'string';
  requestTrace.push({ sequence: requestTrace.length, at: Date.now(), phase, method: request.method, path: request.url, model: body.model, source: metadata.thread_source, threadId: metadata.thread_id, turnId: metadata.turn_id, inputCount: body.input?.length, userText: typeof userText === 'string' ? userText.slice(0, 1024) : undefined, bodyBytes: bytes.length, bodySha256: createHash('sha256').update(bytes).digest('hex') });
  if (request.method !== 'POST' || request.url !== '/v1/responses' || (!title && !user)) {
    loopbackError = new Error('Owned native provider received an unclassified request; inspect owned-http-trace.json');
    response.writeHead(422, { 'content-type': 'application/json' }); response.end('{"error":"unclassified owned request"}'); return;
  }
  if (title) titleRequests++; else requests++;
  originMatches &&= request.headers.originator === marker;
  if (hold && user) { heldRequests++; await gate; }
  if (response.destroyed) return;
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const item = { id: 'msg_fixture', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] };
  for (const event of [
    { type: 'response.created', response: { id: 'resp_fixture', status: 'in_progress' } },
    { type: 'response.output_item.added', output_index: 0, item },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'resp_fixture', status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } },
  ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  response.end();
});
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const port = (server.address() as { port: number }).port;
const configPath = join(profile, 'config.toml');
writeFileSync(configPath, `model="swapdesk-fixture"\nmodel_provider="swapdesk_fixture"\napproval_policy="never"\nsandbox_mode="read-only"\n[model_providers.swapdesk_fixture]\nname="SwapDesk local fixture"\nbase_url="http://127.0.0.1:${port}/v1"\nwire_api="responses"\nrequires_openai_auth=false\n[analytics]\nenabled=false\n`);
const authPath = join(profile, 'auth.json'), auth = '{"OPENAI_API_KEY":"fixture-never-sent-to-a-real-provider"}\n';
writeFileSync(authPath, auth, { mode: 0o600 });
const hookScript = join(profile, 'fixture-hook.mjs'), hookLog = join(profile, 'fixture-hook-log.jsonl'), hooksPath = join(profile, 'hooks.json');
writeFileSync(hookScript, `import { appendFileSync } from 'node:fs';\nlet input=''; for await (const chunk of process.stdin) input += chunk;\nconst value=JSON.parse(input);\nappendFileSync(${JSON.stringify(hookLog)}, JSON.stringify({event:value.hook_event_name,source:value.source,sessionId:value.session_id})+'\\n');\n`);
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const hooks = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `${quote(process.execPath)} ${quote(hookScript)}` }] }] } });
writeFileSync(hooksPath, hooks); appendFileSync(configPath, '[features]\nhooks=true\n');
appendFileSync(configPath, `[projects.${JSON.stringify(project)}]\ntrust_level="trusted"\n`);
const targetProfile = join(root, '.codex-native-target'); mkdirSync(targetProfile);
const target = { ...a, id: randomUUID(), directory: targetProfile, slug: 'native-target', name: 'Native target' }; store.state.accounts.push(target);
for (const file of ['config.toml', 'auth.json', 'hooks.json']) writeFileSync(join(targetProfile, file), readFileSync(join(profile, file)), { mode: 0o600 });
store.state.settings.codexPath = nativeIdentityWrapper(root, binarySelection, [a, target]);
const workspace = process.argv.includes('--shared-workspace') ? new SharedWorkspace(root, store.directory, artifacts.launcher, a => roots.access(a, store.state.accounts)) : undefined;
if (workspace) {
  new CliSettings(store.directory, artifacts.launcher).prepareShared(store.state.accounts, a, value => roots.access(value, store.state.accounts));
  const shared = await workspace.prepare(a);
  workspace.settings.sync(store.state.accounts, a, value => roots.access(value, store.state.accounts), directoryIdentity(shared.directory));
}
const workProfile = workspace?.access(a).directory ?? profile;
const assertTargetUntouched = () => assert.ok(!existsSync(join(targetProfile, 'sessions')));
async function prepareCommon(account: Account) {
  if (!workspace) return;
  new CliSettings(store.directory, artifacts.launcher).prepareShared(store.state.accounts, account, value => roots.access(value, store.state.accounts));
  workspace.settings.sync(store.state.accounts, account, value => roots.access(value, store.state.accounts), directoryIdentity(workProfile));
}
async function restart(id: string) { const session=store.state.sessions.find(value=>value.id===id)!;await prepareCommon(store.state.accounts.find(value=>value.id===session.accountId)!);await sessions.restart(id); }

const screens = new Map<string, { generation: number; screen: InstanceType<typeof xterm.Terminal>; replies: string[] }>();
function replyToCursor(id: string) {
  const current = screens.get(id);
  if (!current?.replies.length || sessions.liveGenerations()[id] !== current.generation) return;
  // The renderer becomes writable only after switch commit or rollback.
  if (sessions.snapshotSessions().some(session => session.id === id && session.state === 'switching')) return;
  for (const reply of current.replies.splice(0)) sessions.input(id, reply, current.generation);
}
async function screenText(id: string) {
  const screen = screens.get(id)?.screen; if (!screen) return '';
  await new Promise<void>(resolve => screen.write('', resolve));
  const buffer = screen.buffer.active;
  return Array.from({ length: screen.rows }, (_, row) => buffer.getLine(buffer.baseY + row)?.translateToString(true) ?? '').join('\n');
}
// Inject only the owned process factory; production ownership/args/readback stay unchanged.
const sessions = new Sessions(store, providers, event => {
  if (event.type === 'terminal') {
    const { id, generation } = event;
    assert.ok(generation);
    let current = screens.get(id);
    if (current?.generation !== generation) {
      current?.screen.dispose();
      const screen = new xterm.Terminal({ cols: 120, rows: 32, allowProposedApi: true });
      const replies: string[] = [];
      current = { generation, screen, replies };
      screens.set(id, current);
      screen.onData(reply => {
        if (screens.get(id)?.screen !== screen || !/^\x1b\[\d+;\d+R$/.test(reply)) return;
        replies.push(reply);
        replyToCursor(id);
      });
    }
    current.screen.write(event.data);
  }
}, () => {}, () => {}, artifacts.launcher, (binary, args, options) => {
  assert.ok(Array.isArray(args), 'macOS native PTY launches require an argument array');
  return pty.spawn(binary, [...args, '--dangerously-bypass-hook-trust'], { ...options, env: { ...options.env, ...blocked } });
}, undefined, workspace);
async function until(check: () => boolean | Promise<boolean>, timeout = 15000, interval = 100) {
  const deadline = Date.now() + timeout;
  while (!await check()) { if (loopbackError) throw loopbackError; assert.ok(Date.now() < deadline, 'Native TUI did not reach the expected state'); await delay(interval); }
}
async function observedInput(id: string, label: string, data: string, expected: RegExp, requireOutput = true) {
  const offset = (sessions.buffers.get(id) ?? '').length;
  traceInput(id, label, data);
  let rendered = '';
  await until(async () => { rendered = await screenText(id); return (!requireOutput || (sessions.buffers.get(id) ?? '').length > offset) && expected.test(rendered); });
  inputTrace.push({ at: Date.now(), label: `${label}-readback`, rendered: rendered.slice(-1800) });
  return rendered;
}
async function checkStatus(id: string, label: string) {
  traceInput(id, `${label}-type`, '/status');
  await delay(650);
  const status = await observedInput(id, `${label}-submit`, '\r', /Model provider:|Session status\s+v\d+\./);
  // Recent Codex versions open a tabbed status overlay instead of printing a row.
  if (/Session status\s+v\d+\./.test(status)) {
    assert.match(status, /Token usage:/);
    assert.match(status, /esc close/i);
    traceInput(id, `${label}-close`, '\x1b');
    await until(async () => !/Session status\s+v\d+\./.test(await screenText(id)));
  }
  await sessions.poll();
}
async function ready(id: string) {
  const current = screens.get(id);
  if (!current || current.generation !== sessions.liveGenerations()[id]) return false;
  return /Context\s*\d+%\s*left/.test(await screenText(id));
}
function completedTurns(session: { transcript: string | null }) {
  if (!session.transcript || !existsSync(session.transcript)) return 0;
  return new Set(readFileSync(session.transcript, 'utf8').split('\n').flatMap(line => {
    try { const event = JSON.parse(line); return event.type === 'event_msg' && event.payload?.type === 'task_complete' ? [event.payload.turn_id] : []; }
    catch { return []; }
  })).size;
}
try {
  const version = (await run(binary, ['--version'], { ...accountEnv(a, binary), ...blocked }, { scope: nativeScope })).stdout.trim();
  store.state.active.codex = a.id; store.save();
  const routing = new TerminalRouting(store.directory, nativeCliExecutor(artifacts.launcher));
  routing.prepare({ codex: binary }, 'managed', [], ['codex']);
  routing.claimOwner();
  const launcherConfig = join(store.directory, 'owned-native-launcher.json');
  writeFileSync(launcherConfig, JSON.stringify({ version: 1, home: root, stateFile: store.file, entry: artifacts.launcher, providers: { codex: binary } }));
  const standalone = await run(artifacts.runtime, [artifacts.launcher, launcherConfig, 'codex', '--version'], { ...accountEnv(a, binary, root), ...blocked, ELECTRON_RUN_AS_NODE: '1' }, { cwd: project, timeout: 10000, scope: nativeScope });
  assert.equal(standalone.code, 0, standalone.stderr); assert.equal(standalone.stdout.trim(), version);
  const session = await sessions.start(a, project, 'Native offline'); marker = session.codexBinding!.originator;
  await until(() => ready(session.id), 30000);
  traceInput(session.id, 'padded-type', '  Say exactly OK  '); await delay(650); traceInput(session.id, 'padded-submit', '\r');
  await until(async () => { await sessions.poll(); return !!session.transcript && requests > 0; });
  await until(async () => { await sessions.poll(); return completedTurns(session) > 0 && session.state === 'idle' && session.codexBinding?.status === 'verified'; });
  assert.ok((sessions as any).activities.get(session.id)?.safe);
  const beforeBom = completedTurns(session);
  traceInput(session.id, 'bom-type', '\uFEFFSay exactly OK\uFEFF'); await delay(650); traceInput(session.id, 'bom-submit', '\r');
  await until(async () => { await sessions.poll(); return completedTurns(session) > beforeBom && session.state === 'idle' && (sessions as any).activities.get(session.id)?.safe; }, 15000, 5);
  assert.ok(readFileSync(session.transcript!, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)).some(row => row.payload?.message === '\uFEFFSay exactly OK\uFEFF' || row.payload?.item?.content?.some((item: any) => item.text === '\uFEFFSay exactly OK\uFEFF')));
  const beforeLocal = requests, beforeLocalTotal = requestTrace.length;
  await checkStatus(session.id, '/status'); assert.equal(session.state, 'idle');
  traceInput(session.id, '/model-type', '/model'); await delay(650);
  await observedInput(session.id, '/model-submit', '\r', /Select Model and Effort/);
  await observedInput(session.id, 'model-confirm', '\r', /Select Reasoning Level/);
  assert.equal((sessions as any).activities.get(session.id)?.inputState, 'unknown', 'Reasoning picker must block switching');
  await observedInput(session.id, 'reasoning-back', '\x1b', /Select Model and Effort/);
  assert.equal((sessions as any).activities.get(session.id)?.inputState, 'unknown', 'Returning to model selection must still block switching');
  await observedInput(session.id, 'model-close', '\x1b', /Ask Codex to do anything/);
  await sessions.poll();
  assert.equal((sessions as any).activities.get(session.id)?.inputState, 'empty', 'Closing the model picker must not leave an Escape draft');
  traceInput(session.id, 'empty-enter', '\r'); await delay(250);
  traceInput(session.id, 'spaces-type', '  '); await delay(650); traceInput(session.id, 'spaces-enter', '\r'); await delay(250); await sessions.poll();
  assert.equal(session.state, 'idle'); assert.equal(requests, beforeLocal);
  const localCommandCounts = { userBefore: beforeLocal, userAfter: requests, allBefore: beforeLocalTotal, allAfter: requestTrace.length, titlesAfter: titleRequests };
  await observedInput(session.id, 'blank-input-clear', '\x05\x15', /Ask Codex to do anything/, false);
  phase = 'draft-edit';
  const draftTerminal = sessions.terminals.get(session.id), draftId = session.nativeId, draft = 'Owned unsubmitted input';
  await observedInput(session.id, 'draft-type', draft, /Owned unsubmitted input/); await sessions.poll();
  await assert.rejects(switchSelected(target), /입력/);
  assert.equal(sessions.terminals.get(session.id), draftTerminal); assert.equal(session.accountId, a.id); assert.equal(session.nativeId, draftId);
  assert.equal(requests, beforeLocal); assertTargetUntouched();
  assert.ok(!readFileSync(store.file, 'utf8').includes(draft));
  const deletionOffset = (sessions.buffers.get(session.id) ?? '').length;
  for (const _char of draft) { traceInput(session.id, 'draft-backspace', '\x7f'); await delay(25); }
  await until(async () => (sessions.buffers.get(session.id) ?? '').length > deletionOffset && (await screenText(session.id)).includes('Ask Codex to do anything'));
  inputTrace.push({ at: Date.now(), label: 'draft-empty-readback', rendered: (await screenText(session.id)).slice(-1800) });
  await checkStatus(session.id, 'draft-status');
  assert.equal(requests, beforeLocal); assert.equal(session.state, 'idle');
  phase = 'owned-held-turn';
  hold = true; gate = new Promise<void>(resolve => { release = resolve; });
  const sourceTerminal = sessions.terminals.get(session.id), sourcePath = session.transcript!;
  sessions.input(session.id, 'Wait for the owned loopback response'); await delay(650); sessions.input(session.id, '\r');
  await assert.rejects(switchSelected(target)); assert.equal(sessions.terminals.get(session.id), sourceTerminal);
  await until(async () => { await sessions.poll(); return heldRequests > 0 && session.state === 'busy'; });
  await checkStatus(session.id, 'held-status');
  assert.equal(session.state, 'busy'); await assert.rejects(switchSelected(target));
  assert.equal(sessions.terminals.get(session.id), sourceTerminal); assertTargetUntouched();
  sessions.input(session.id, '\x1b');
  await until(async () => { await sessions.poll(); return session.state === 'idle'; });
  assert.ok(readFileSync(sourcePath, 'utf8').includes('turn_aborted'));
  hold = false; release();
  phase = 'owned-after-cancellation';
  const beforeNextTurn = completedTurns(session), beforeNextRequests = requests;
  sessions.input(session.id, 'Say exactly OK after cancellation'); await delay(650); sessions.input(session.id, '\r');
  await until(async () => { await sessions.poll(); return requests > beforeNextRequests && completedTurns(session) > beforeNextTurn && session.state === 'idle'; });
  await sessions.stop(session.id);
  const id = session.nativeId!, path = session.transcript!, first = await readCodexHeader(workProfile, path);
  assert.equal(first.kind, 'complete'); if (first.kind !== 'complete') throw new Error('Missing native header');
  assert.equal(first.meta.originator, marker); assert.equal(first.meta.source, 'cli'); assert.equal(first.meta.cwd, project);
  const lines = readFileSync(path, 'utf8').split('\n'), header = JSON.parse(lines[0]);
  header.payload.base_instructions = { text: 'Offline synthetic long instructions. '.repeat(2400) };
  lines[0] = JSON.stringify(header); writeFileSync(path, lines.join('\n'));
  assert.ok(Buffer.byteLength(lines[0]) > 64000);
  sessions.buffers.delete(session.id);
  await restart(session.id);
  await until(() => ready(session.id), 30000);
  await until(() => (sessions.buffers.get(session.id) ?? '').includes('Say exactly OK'));
  // Native SessionStart hooks are materialized lazily on the first resumed turn.
  phase = 'owned-resume-turn';
  const beforeResumeTurn = requests;
  const beforeResumeComplete = completedTurns(session);
  sessions.input(session.id, 'Say exactly OK again'); await delay(650); sessions.input(session.id, '\r');
  await until(() => requests > beforeResumeTurn);
  await until(() => existsSync(hookLog) && readFileSync(hookLog, 'utf8').trim().split('\n').some(line => {
    const event = JSON.parse(line); return event.source === 'resume' && event.sessionId === id;
  }));
  await until(async () => { await sessions.poll(); return completedTurns(session) > beforeResumeComplete && session.state === 'idle'; });
  await checkStatus(session.id, 'resumed-status');
  assert.equal(session.state, 'idle');
  await switchSelected(target); assert.equal(session.nativeId, id); assert.equal(session.accountId, target.id); if (workspace) assert.equal(session.transcript, path);
  await until(() => ready(session.id), 30000);
  await until(async () => { await sessions.poll(); return session.state === 'idle'; });
  await switchSelected(a); assert.equal(session.nativeId, id); assert.equal(session.accountId, a.id); if (workspace) assert.equal(session.transcript, path);
  await until(() => ready(session.id), 30000);
  await sessions.stop(session.id);
  const resumed = await readCodexHeader(workProfile, path); assert.equal(resumed.kind, 'complete');
  if (resumed.kind === 'complete') { assert.equal(resumed.meta.id, id); assert.equal(resumed.meta.originator, marker); }
  const config = parse(readFileSync(configPath, 'utf8')); assert.equal(config.approval_policy, 'never'); assert.equal(config.sandbox_mode, 'read-only');
  assert.equal(readFileSync(hooksPath, 'utf8'), hooks);
  const hookEvents = readFileSync(hookLog, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(hookEvents.some(event => event.source === 'startup' && event.sessionId === id));
  assert.ok(hookEvents.some(event => event.source === 'resume' && event.sessionId === id));
  assert.equal(readFileSync(authPath, 'utf8'), auth); assert.ok(originMatches); assert.ok(requests > 0);
  if (loopbackError) throw loopbackError;
  assert.ok(requestTrace.every((record: any) => record.source !== 'user' || record.threadId === session.nativeId), 'User inference must belong to the managed native conversation');
  assert.deepEqual(requestTrace.filter((record: any) => record.source === 'user').map((record: any) => record.userText), ['Say exactly OK', '\uFEFFSay exactly OK\uFEFF', 'Wait for the owned loopback response', 'Say exactly OK after cancellation', 'Say exactly OK again'], 'Only explicitly submitted synthetic user turns may reach the loopback provider');
  const targetConfig = parse(readFileSync(join(targetProfile, 'config.toml'), 'utf8'));
  assert.equal(targetConfig.approval_policy, 'never'); assert.equal(targetConfig.sandbox_mode, 'read-only');
  assert.equal(readFileSync(join(targetProfile, 'auth.json'), 'utf8'), auth); assert.equal(readFileSync(join(targetProfile, 'hooks.json'), 'utf8'), hooks);
  if (workspace) {
    assert.ok(readdirSync(workProfile).some(name => /^state_\d+\.sqlite$/.test(name)));
    for (const local of [profile, targetProfile]) assert.equal(readdirSync(local).some(name => /^state_\d+\.sqlite$/.test(name)), false);
  }
  await sessions.stop(session.id);
  renameSync(profile, profile + '-original'); const foreign = join(root, 'owned-foreign'); mkdirSync(foreign); writeFileSync(join(foreign, 'sentinel'), 'preserve'); symlinkSync(foreign, profile);
  try { await assert.rejects(sessions.restart(session.id), /폴더|변경|등록/); assert.equal(sessions.terminals.size, 0); assert.equal(readFileSync(join(foreign, 'sentinel'), 'utf8'), 'preserve'); assert.equal(existsSync(join(foreign, 'auth.json')), false); }
  finally { unlinkSync(profile); renameSync(profile + '-original', profile); }
  assert.deepEqual(await resolveNativeTarget(process.argv.slice(2)), artifacts);
  const result = { version, identityMetadata: 'owned synthetic response; native work executable unchanged', sharedWorkspace: Boolean(workspace), sharedNativeSqlite: Boolean(workspace), replacedRootRefused: true, binary, binarySelection, artifacts, artifactInventoryReadbackMatched: true, sessionScope: artifacts.packaged ? 'source-sessions-with-packaged-worker-and-native' : 'source-sessions-with-built-worker-and-native', standaloneScope: artifacts.packaged ? 'packaged-standalone' : 'built-standalone', packagedMainExecuted: false, standaloneVersionMatched: true, statusOverride: 'tui.terminal_title=["status"]', nativeOwnedMarker: true, sourceCli: true, loopbackRequests: requestTrace.length, loopbackUserRequests: requests, loopbackTitleRequests: titleRequests, localCommandCounts, paddedPromptCompletionSafe: true, bomPromptPreservedAndCompletionSafe: true, localCommandsAddedUserTurns: 0, nativeMenuReadback: true, nativeMenuReturnCleared: true, nativeDraftRendered: true, nativeDraftBlocked: true, nativeDraftClearedWithBackspace: true, immediateAndDelayedSwitchBlocked: true, activeStatusStayedBusy: true, cancellationAndNextTurn: true, sameIdTransferRoundTrip: true, requestOriginMatches: originMatches, sameIdResume: true, longHeader: true, permissionsPreserved: true, authPreserved: true, fixtureHookStartupAndResume: true, hooksPreserved: true, testOnlyHookTrustBypass: true, realProviderTurns: 0 };
  const evidence = argument(process.argv.slice(2), '--evidence-root');
  if (evidence) { if (!isAbsolute(evidence)) throw new Error('--evidence-root must be absolute'); mkdirSync(evidence, { recursive: true }); writeFileSync(join(evidence, 'source-codex-owned-result.json'), JSON.stringify(result, null, 2) + '\n'); }
  console.log(JSON.stringify(result));
} catch (error) { traceFailure = true; writeTrace(error); throw error; }
finally {
  if (!traceFailure) writeTrace();
  release?.();
  try { for (const session of store.state.sessions) await sessions.stop(session.id); }
  finally {
    const cleanup = await Promise.allSettled([sessions.shutdown(), nativeScope.shutdown()]);
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    const failures = cleanup.filter(result => result.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), `Native ownership cleanup failed; fixture state preserved at ${root}`);
    for (const { screen } of screens.values()) screen.dispose();
    rmSync(root, { recursive: true, force: true });
  }
}
