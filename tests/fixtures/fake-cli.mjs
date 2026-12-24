#!/usr/bin/env node
// Test-only subprocess: exercises the real PTY/IPC/filesystem flow without provider traffic.
import { mkdirSync, writeFileSync, readFileSync, existsSync, appendFileSync, openSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join, basename } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('2.1.354 (SwapDesk test CLI)'); process.exit(0); }
// Capability probes must be read-only and work before profile initialization.
if (args.includes('--help')) {
  if (args[0] === 'app-server') console.log('app-server generate-json-schema');
  else if (args[0] === 'exec') console.log('exec --ephemeral --json --skip-git-repo-check --ignore-user-config --model --sandbox --disable');
  else if (args[0] === 'auth' && args[1] === 'login') console.log('auth login --claudeai');
  else if (args[0] === 'auth' && args[1] === 'status') console.log('auth status --json');
  else if (process.env.CLAUDE_CONFIG_DIR) console.log('--resume --session-id --print --model --tools --strict-mcp-config --mcp-config --no-session-persistence --output-format --settings --input-format --verbose --safe-mode --setting-sources');
  else console.log('app-server resume login --no-daemon --no-alt-screen');
  process.exit(0);
}
const home = process.env.CODEX_HOME ?? process.env.CLAUDE_CONFIG_DIR;
if (!home) throw new Error('The fixture must receive an isolated profile');
const auth = join(home, '.fixture-auth.json');
if (args[0] === '--relay-fixture-probe') { console.log(JSON.stringify({ home, cwd: process.cwd(), args: args.slice(1) })); process.exit(0); }
if (args.includes('--relay-fixture-resume-probe')) {
  const id = args[args.indexOf('resume') + 1];
  const relative = readdirSync(join(home, 'sessions'), { recursive: true }).find(path => path.endsWith(`${id}.jsonl`));
  console.log(JSON.stringify({ id, history: relative ? readFileSync(join(home, 'sessions', relative), 'utf8') : null })); process.exit(0);
}
if (args.includes('login')) {
  const modePath = join(home, '.fixture-login-mode');
  const mode = existsSync(modePath) ? readFileSync(modePath, 'utf8').trim() : 'success';
  if (['pending', 'code'].includes(mode)) console.log('https://claude.ai/oauth/authorize?client_id=swapdesk-fixture&state=fixture-state&code_challenge=fixture-challenge-abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz0123456789');
  process.stdout.write('Paste code here if prompted > ');
  if (mode === 'pending') await new Promise(() => { process.stdin.resume(); });
  if (mode === 'code') {
    process.stdin.setRawMode?.(true);
    const input = createInterface({ input: process.stdin });
    const code = await new Promise(resolve => input.once('line', resolve)); input.close();
    if (code !== 'fixture-pasted-code#state') { console.error('Invalid fixture code'); process.exit(2); }
    writeFileSync(join(home, '.fixture-code-received'), 'accepted');
  }
  if (mode !== 'false-success') {
    const email = `${basename(home)}@example.test`; writeFileSync(auth, JSON.stringify({ email }));
    if (process.env.CLAUDE_CONFIG_DIR) {
      const path = join(home, '.claude.json'), config = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
      writeFileSync(path, JSON.stringify({ ...config, oauthAccount: { emailAddress: email } }));
    }
  }
  console.log('Login successful.'); process.exit(0);
}
async function waitForIdentity() {
  if (existsSync(join(home, '.fixture-identity-wait'))) {
    writeFileSync(join(home, '.fixture-identity-entered'), 'waiting');
    while (!existsSync(join(home, '.fixture-identity-release'))) await new Promise(resolve => setTimeout(resolve, 10));
  }
}
if (args.includes('status')) {
  await waitForIdentity();
  const sequenceFile = join(home, '.fixture-identity-sequence.json');
  if (existsSync(sequenceFile)) {
    const sequence = JSON.parse(readFileSync(sequenceFile, 'utf8'));
    if (!Array.isArray(sequence) || sequence.length === 0) throw new Error('The identity fixture sequence must contain a response');
    const indexFile = join(home, '.fixture-identity-sequence-index');
    const index = existsSync(indexFile) ? Number(readFileSync(indexFile, 'utf8')) : 0;
    const result = sequence[Math.min(index, sequence.length - 1)];
    writeFileSync(indexFile, String(index + 1));
    appendFileSync(join(home, '.fixture-identity-requests.jsonl'), JSON.stringify({ profile: home, cwd: process.cwd(), args }) + '\n');
    process.stdout.write(result.stdout); process.exit(result.code);
  }
  const identityFile = join(home, '.fixture-identity-response.json');
  if (existsSync(identityFile)) { const result = JSON.parse(readFileSync(identityFile, 'utf8')); process.stdout.write(result.stdout); process.exit(result.code); }
  console.log(JSON.stringify({ loggedIn: existsSync(auth), authMethod: existsSync(auth) ? 'claude.ai' : 'none', email: existsSync(auth) ? `${basename(home)}@example.test` : null })); process.exit(existsSync(auth) ? 0 : 1);
}
// Claude reports limits from its own login, without a request to the model.
if (process.env.CLAUDE_CONFIG_DIR && args.includes('-p') && args.includes('--no-session-persistence')) {
  const print = value => console.log(JSON.stringify(value)), save = (name, value) => appendFileSync(join(home, name), JSON.stringify(value) + '\n');
  const entries = path => existsSync(path) ? readdirSync(path).map(name => join(path, name)) : [];
  // Claude Code reads local conversations for `/usage`, also in a subagents folder that links to another disk.
  const readConversations = () => { for (const project of entries(join(home, 'projects'))) for (const session of entries(project)) for (const file of entries(join(session, 'subagents'))) readFileSync(file); };
  let replied = false;
  const limits = request => {
    if (!request?.skip_behaviors) readConversations();
    // A start knows its own new window, while a separate check can still answer from an older copy.
    const started = join(home, '.fixture-started-usage.json'), file = replied && existsSync(started) ? started : join(home, '.fixture-usage.json'), hours = value => new Date(Date.now() + value * 3600000).toISOString();
    const rate_limits = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { limits: [
      { kind: 'session', group: 'session', percent: 12, resets_at: hours(3), scope: null, severity: 'normal', is_active: true },
      { kind: 'weekly_all', group: 'weekly', percent: 34, resets_at: hours(72), scope: null, severity: 'normal', is_active: false },
    ], extra_usage: null };
    save('.fixture-usage-reads.jsonl', { args, cwd: process.cwd(), request });
    return { session: {}, rate_limits };
  };
  const answer = async prompt => {
    if (prompt === '/usage') print({ type: 'assistant', message: { content: [{ type: 'text', text: 'Fixture usage' }] }, usage_report: limits() });
    else {
      save('.fixture-kickoff-starts.jsonl', { at: Date.now(), args, prompt });
      if (existsSync(join(home, '.fixture-kickoff-error'))) { console.error('Fixture lost response after submission'); process.exit(2); }
      await new Promise(resolve => setTimeout(resolve, 50)); replied = true;
    }
    print({ type: 'result', subtype: 'success', is_error: false, result: 'OK' });
  };
  let answers = Promise.resolve();
  if (!args.includes('--input-format')) await answer(args[args.indexOf('-p') + 1]);
  // A control request is answered at once, even while a message still waits for its reply.
  else for await (const line of createInterface({ input: process.stdin })) {
    const { type, message, request, request_id } = JSON.parse(line);
    if (type === 'control_request') print({ type: 'control_response', response: { subtype: 'success', request_id, response: { ...limits(request), rate_limits_available: true, behaviors: null } } });
    else answers = answers.then(() => answer(message.content));
  }
  await answers; process.exit(0);
}
if (args[0] === 'app-server') {
  const weekly = Math.floor(Date.now() / 1000) + 7 * 86400;
  createInterface({ input: process.stdin }).on('line', async line => {
    const request = JSON.parse(line); if (!('id' in request)) return;
    let result = {};
    const errorsFile = join(home, '.fixture-rpc-errors.json');
    const error = existsSync(errorsFile) && JSON.parse(readFileSync(errorsFile, 'utf8'))[request.method];
    if (request.method === 'account/rateLimitResetCredit/consume' && error) appendFileSync(join(home, '.fixture-reset-attempts.jsonl'), JSON.stringify(request.params) + '\n');
    if (error) { process.stdout.write(JSON.stringify({ id: request.id, error }) + '\n'); return; }
    if (request.method === 'initialize') result = { userAgent: 'test-cli' };
    if (request.method === 'account/read') {
      await waitForIdentity();
      const accountFile = join(home, '.fixture-account-response.json');
      result = existsSync(accountFile) ? JSON.parse(readFileSync(accountFile, 'utf8')) : { account: existsSync(auth) ? { type: 'chatgpt', email: `${basename(home)}@example.test`, planType: 'plus' } : null };
    }
    if (request.method === 'account/rateLimits/read') {
      if (existsSync(join(home, '.fixture-usage-error'))) { process.stdout.write(JSON.stringify({ id: request.id, error: { code: -32603, message: 'failed to fetch codex rate limits: GET https://fixture.invalid/backend-api/wham/usage failed: 429 Too Many Requests; content-type=application/json; body={}' } }) + '\n'); return; }
      const weeklyFile = join(home, '.fixture-weekly-used');
      const used = existsSync(weeklyFile) ? Number(readFileSync(weeklyFile, 'utf8')) : basename(home).includes('studio') ? 90 : 34;
      const creditsFile = join(home, '.fixture-reset-credits.json');
      const credits = existsSync(creditsFile) ? JSON.parse(readFileSync(creditsFile, 'utf8')) : { availableCount: 3, credits: null };
      const bucket = { primary: { usedPercent: 12, resetsAt: weekly - 6 * 86400, windowDurationMins: 300 }, secondary: { usedPercent: used, resetsAt: weekly, windowDurationMins: 10080 } };
      result = { rateLimits: bucket, rateLimitsByLimitId: { codex: bucket }, rateLimitResetCredits: credits };
      const limitsFile = join(home, '.fixture-rate-limits.json');
      if (existsSync(limitsFile)) {
        result.rateLimitsByLimitId = JSON.parse(readFileSync(limitsFile, 'utf8'));
        result.rateLimits = result.rateLimitsByLimitId.codex ?? bucket;
      }
      const responseFile = join(home, '.fixture-rate-limits-response.json');
      if (existsSync(responseFile)) result = JSON.parse(readFileSync(responseFile, 'utf8'));
    }
    if (request.method === 'model/list') {
      const modelsFile = join(home, '.fixture-models.json');
      result = existsSync(modelsFile) ? JSON.parse(readFileSync(modelsFile, 'utf8')) : { data: [{ id: 'gpt-6-luna', model: 'gpt-6-luna' }] };
    }
    if (request.method === 'account/rateLimitResetCredit/consume') {
      writeFileSync(join(home, '.fixture-reset-request.json'), JSON.stringify(request.params));
      appendFileSync(join(home, '.fixture-reset-attempts.jsonl'), JSON.stringify(request.params) + '\n');
      if (existsSync(join(home, '.fixture-reset-response-lost'))) { process.exit(1); }
      result = { outcome: 'reset' };
    }
    process.stdout.write(JSON.stringify({ id: request.id, result }) + '\n');
  });
} else if (args[0] === 'exec') {
  appendFileSync(join(home, '.fixture-kickoff-starts.jsonl'), JSON.stringify({ at: Date.now() }) + '\n');
  if (existsSync(join(home, '.fixture-kickoff-error'))) { console.error('Fixture lost response after submission'); process.exit(2); }
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }));
} else {
  appendFileSync(join(home, '.fixture-session-starts.jsonl'), JSON.stringify({ pid: process.pid, cwd: process.cwd(), args, originator: process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE, cols: process.stdout.columns, rows: process.stdout.rows }) + '\n');
  const modeFile = join(home, '.fixture-session-mode'), mode = existsSync(modeFile) ? readFileSync(modeFile, 'utf8') : '';
  const claude = !!process.env.CLAUDE_CONFIG_DIR && !process.env.CODEX_HOME;
  // Claude names the folder of its conversations after the project, so folders with the same number of Hangul letters share one.
  const conversations = folder => { const path = claude ? join(home, 'projects', folder.replace(/[^a-zA-Z0-9-]/g, '-')) : join(home, 'sessions'); mkdirSync(path, { recursive: true }); return path; };
  let cwd = process.cwd(), root = conversations(cwd);
  const resume = ['resume', '--resume'].includes(args[0]) ? args[1] : null;
  let nativeId = resume ?? (args.includes('--session-id') ? args[args.indexOf('--session-id') + 1] : randomUUID()), file;
  // The official CLI can hand its conversation to a background process, which copies it to a new one and outlives the terminal.
  const jobs = () => (existsSync(join(home, 'sessions')) ? readdirSync(join(home, 'sessions')) : []).flatMap(name => {
    // Another process can be writing or removing its own record.
    try { const record = JSON.parse(readFileSync(join(home, 'sessions', name), 'utf8')); return record.kind === 'bg' ? [record] : []; } catch { return []; }
  });
  let job = claude && args[0] === 'attach' ? args[1] : undefined;
  if (job) {
    const held = jobs().find(record => record.jobId === job);
    if (!held) { console.error(`No background session ${job}`); process.exit(1); }
    nativeId = held.sessionId; cwd = held.cwd; root = conversations(cwd); file = join(root, `${nativeId}.jsonl`);
  } else if (claude && resume?.startsWith('/')) {
    file = resume;
    // The official CLIs skip a row that its writer left unfinished, and start their first row below it.
    nativeId = readFileSync(file, 'utf8').split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } }).find(row => row.sessionId)?.sessionId;
  } else if (resume) {
    // The official Codex opens the file saved in its database, and the newest one without that record. It moves a damaged database aside and starts a new one.
    const state = join(home, 'state_5.sqlite'); let saved;
    if (!claude && existsSync(state)) {
      const db = new DatabaseSync(state, { readOnly: true });
      try { saved = db.prepare('SELECT rollout_path FROM threads WHERE id=?').get(resume)?.rollout_path; }
      catch (error) { if (error.errcode !== 26) throw error; renameSync(state, `${state}.damaged`); }
      finally { db.close(); }
    }
    const name = readdirSync(root).filter(name => name.includes(resume)).sort().at(-1);
    if (saved && existsSync(saved)) file = saved;
    else if (name) file = join(root, name);
  }
  const holder = claude && resume && jobs().find(record => record.sessionId === nativeId);
  if (holder) { console.error(`That session is running in the background (${holder.jobId}).`); process.exit(1); }
  if (resume && !file) { console.error('Test rollout was not transferred'); process.exit(2); }
  file ??= join(root, claude ? `${nativeId}.jsonl` : `rollout-${nativeId}.jsonl`);
  let unfinished = existsSync(file) && !readFileSync(file).toString().endsWith('\n');
  // The official Codex keeps the file of every conversation it opened, and the lock of each in its profile, open until it ends.
  // Without --no-daemon its background server does that in the official CLI, and this process does it here.
  const locks = join(home, 'thread-writer-locks'), locked = new Set(), written = new Map();
  const hold = () => {
    if (claude || locked.has(nativeId)) return;
    const lock = join(locks, `${nativeId}.lock`); mkdirSync(locks, { recursive: true }); rmSync(lock, { force: true }); openSync(lock, 'wx+'); locked.add(nativeId);
  };
  const rollout = () => {
    if (claude) return file;
    if (!written.has(file)) { const fd = openSync(file, 'a+'); readFileSync(fd); written.set(file, fd); }
    return written.get(file);
  };
  const event = value => { if (mode !== 'pending') appendFileSync(rollout(), (unfinished ? '\n' : '') + JSON.stringify({ timestamp: new Date().toISOString(), ...(claude ? { sessionId: nativeId } : {}), ...value }) + '\n'); unfinished = false; };
  let original;
  const begin = () => {
    if (existsSync(file)) return;
    if (original && existsSync(original)) writeFileSync(file, readFileSync(original, 'utf8').split('\n').filter(line => line && !line.includes('"continued-in"')).map(line => JSON.stringify({ ...JSON.parse(line), sessionId: nativeId }) + '\n').join(''));
    else event(claude ? { type: 'system', subtype: 'fixture_init', sessionId: nativeId } : { type: 'session_meta', payload: { id: nativeId, cwd, source: 'cli', history_mode: 'paginated', originator: process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE ?? 'codex_cli_rs', base_instructions: mode === 'long' ? '가'.repeat(24000) : '' } });
  };
  hold(); if (!claude && existsSync(file)) rollout();
  // The official Claude creates the file with the first request.
  if (mode !== 'unsaved') begin();
  // The official CLI keeps the conversation of each running process here and replaces it on /clear.
  const startedAt = Date.now(), registry = join(home, 'sessions', `${process.pid}.json`), attached = !!job;
  let since;
  const register = (moved = since) => {
    since = moved;
    if (!claude) return;
    mkdirSync(join(home, 'sessions'), { recursive: true });
    const held = job && jobs().find(record => record.jobId === job);
    if (held) writeFileSync(join(home, 'sessions', `${held.pid}.json`), JSON.stringify({ ...held, cwd, sessionId: nativeId, ...(moved ? { sessionSince: moved } : {}) }));
    else writeFileSync(registry, JSON.stringify({ pid: process.pid, sessionId: nativeId, cwd, startedAt, kind: 'interactive', ...(moved ? { sessionSince: moved } : {}) }));
  };
  if (!attached) register(); process.on('exit', () => { if (claude) rmSync(registry, { force: true }); for (const id of locked) rmSync(join(locks, `${id}.lock`), { force: true }); });
  // Claude moves the file of its conversation to the project folder it continues in and then records the folder.
  const relocate = folder => {
    cwd = folder; root = conversations(cwd); register();
    const moved = join(root, basename(file)), saved = existsSync(file);
    if (saved && moved !== file) renameSync(file, moved);
    file = moved; if (saved) appendFileSync(file, JSON.stringify({ type: 'relocated', sessionId: nativeId, relocatedCwd: cwd }) + '\n');
  };
  const background = () => {
    original = file; nativeId = randomUUID(); job = nativeId.slice(0, 8); file = join(root, `${nativeId}.jsonl`);
    const state = join(home, 'jobs', job, 'state.json'), record = { state: 'working', sessionId: nativeId, cwd, createdAt: new Date().toISOString() };
    mkdirSync(join(home, 'jobs', job), { recursive: true }); writeFileSync(`${state}.next`, JSON.stringify(record));
    writeFileSync(state, JSON.stringify({ ...record, movedFromSessionId: basename(original, '.jsonl') }));
    if (existsSync(original)) appendFileSync(original, JSON.stringify({ type: 'continued-in', timestamp: new Date().toISOString(), sessionId: basename(original, '.jsonl'), continuedInSessionId: nativeId }) + '\n');
    // Its first turn drops the origin from the job's record and creates the file of a conversation that was never saved.
    // This process ends with its record, so removing the test directory leaves nothing running.
    const { pid } = spawn('/bin/sh', ['-c', 'sleep 1; for next in "$@"; do [ -e "$next.next" ] && mv "$next.next" "$next"; done; while [ -e "$0/$$.json" ]; do sleep 0.1; done', join(home, 'sessions'), file, state], { detached: true, stdio: 'ignore' });
    writeFileSync(join(home, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId: nativeId, cwd, startedAt: Date.now(), kind: 'bg', jobId: job }));
    writeFileSync(registry, JSON.stringify({ ...JSON.parse(readFileSync(registry, 'utf8')), parkedJobId: job }));
  };
  const title = value => process.stdout.write(`\x1b]0;${value}${args.some(arg => arg.includes('"thread-id"')) ? ` | ${nativeId.slice(0, 29)}...` : ''}\x07`);
  let activeTurn, answer;
  // The official Codex reports a question only with these launch options and hides the cursor while its dialog is open.
  // Claude settles its title under an unanswered tool call.
  const frame = dialog => { if (!claude) process.stdout.write(`\x1b[?2026h\x1b[?25${dialog ? 'l' : 'h'}\x1b[?2026l`); };
  const ask = (turnId, finish) => {
    const call = { id: randomUUID(), name: 'Bash', input: { command: 'true' } };
    event(claude ? { type: 'assistant', uuid: randomUUID(), parentUuid: turnId, message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', ...call }] } }
      : { type: 'response_item', payload: { type: 'function_call', call_id: call.id, name: 'exec_command' } });
    if (claude) process.stdout.write('\x1b]0;✳ Claude Code\x07');
    else if (args.includes('tui.notification_method="osc9"')) process.stdout.write('\x1b]9;Approval requested: true\x07');
    console.log('\r\nWould you like to run the following command?'); frame(true);
    answer = () => {
      answer = undefined; frame(false);
      event(claude ? { type: 'user', uuid: randomUUID(), parentUuid: turnId, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: 'done' }] } }
        : { type: 'response_item', payload: { type: 'function_call_output', call_id: call.id } });
      finish();
    };
  };
  if (mode === 'defer-raw') {
    console.log('Preparing terminal');
    let brackets = false;
    while (!existsSync(join(home, '.fixture-enable-raw'))) {
      if (!brackets && existsSync(join(home, '.fixture-enable-brackets'))) { brackets = true; process.stdout.write('\x1b[?2004h'); }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  process.stdin.setRawMode?.(true); process.stdin.setEncoding('utf8'); let input = '', stashed = '', sent = '', escaped = 0, pasting = false, held = '';
  process.stdin.on('data', buffer => {
    // The official Codex lists earlier requests after a second Esc. Enter puts one back into the editor and continues in another file.
    escaped = !claude && !input && buffer.toString() === '\x1b' ? escaped + 1 : escaped > 1 && buffer.toString() === '\r' ? -1 : 0;
    if (escaped > 1) { frame(true); return; }
    if (escaped < 0) {
      const base = { thread_id: file.match(/([0-9a-f-]{36})\.jsonl$/)[1], end_ordinal_exclusive: 1, end_byte_offset: readFileSync(file).indexOf(10) + 1 };
      const header = JSON.parse(readFileSync(file, 'utf8').split('\n', 1)[0]).payload;
      const time = Date.now().toString(16).padStart(12, '0');
      file = join(root, `rollout-${nativeId}_${time.slice(0, 8)}-${time.slice(8)}-7000-8000-${randomUUID().slice(-12)}.jsonl`);
      event({ type: 'session_meta', payload: { ...header, history_base: base } });
      input = sent; frame(false); console.log('\r\nCONVERSATION REVERTED'); return;
    }
    if (claude && !input && !job && buffer.toString() === '\x1b[D') { background(); console.log('\r\nMOVED TO THE BACKGROUND'); return; }
    // In an empty editor ↑ recalls the last request, Codex ignores Tab, and Claude turns its suggestion into a draft.
    if (!input && !answer && ['\x1b[A', '\t'].includes(buffer.toString())) { input = buffer.toString() === '\t' ? claude ? 'suggested request' : '' : sent; process.stdout.write(input); return; }
    // A paste arrives between two marks, and its end mark can be split between reads. A line break inside it sends nothing.
    const text = held + buffer.toString().replace(/\x1b\[[IO]/g, '');
    held = (pasting || text.includes('\x1b[200~')) && /\x1b(\[(20?1?)?)?$/.exec(text)?.[0] || '';
    for (const char of text.slice(0, text.length - held.length).match(/\x1b\[20[01]~|[^]/gu) ?? []) {
      if (char.length > 2) { pasting = char === '\x1b[200~'; continue; }
      if (pasting && !answer) { input += char === '\r' ? '\n' : char; process.stdout.write(char === '\r' ? '\r\n' : char); continue; }
      if (answer) { if (char === 'y') answer(); else if (char === 'j') frame(true); continue; }
      if (char === '\r' || char === '\n') {
        const dispatchText = claude ? input.trim() : input.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');
        if (!dispatchText || ['/status', '/model', '/diff'].includes(dispatchText)) {
          if (dispatchText === '/status') appendFileSync(join(home, '.fixture-session-sizes.jsonl'), JSON.stringify({ nativeId, cols: process.stdout.columns, rows: process.stdout.rows }) + '\n');
          console.log('\r\nLOCAL COMMAND COMPLETE'); input = ''; continue;
        }
        if (claude && dispatchText === '/clear') {
          nativeId = randomUUID(); file = join(root, `${nativeId}.jsonl`); register(Date.now());
          event({ type: 'user', uuid: randomUUID(), rowSource: 'local', message: { role: 'user', content: '<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>' } });
          console.log('\r\nNEW CONVERSATION'); input = ''; continue;
        }
        if (claude && dispatchText.startsWith('/cd ')) {
          relocate(dispatchText.slice(4));
          event({ type: 'user', uuid: randomUUID(), rowSource: 'local', message: { role: 'user', content: `<command-name>/cd</command-name>\n<command-message>cd</command-message>\n<command-args>${cwd}</command-args>` } });
          console.log('\r\nFOLDER CHANGED'); input = ''; continue;
        }
        if (claude && job && dispatchText === '/stop') {
          event({ type: 'user', uuid: randomUUID(), rowSource: 'local', message: { role: 'user', content: '<command-name>/stop</command-name>\n<command-message>stop</command-message>\n<command-args></command-args>' } });
          rmSync(join(home, 'sessions', `${jobs().find(record => record.jobId === job).pid}.json`)); console.log('\r\nBACKGROUND STOPPED'); input = ''; continue;
        }
        if (claude && dispatchText.startsWith('/background ')) {
          background(); begin(); const uuid = randomUUID();
          event({ type: 'user', uuid, message: { role: 'user', content: dispatchText.slice(12) } });
          event({ type: 'assistant', uuid: randomUUID(), parentUuid: uuid, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } });
          if (!existsSync(original)) renameSync(file, `${file}.next`);
          process.exit(0);
        }
        // Resuming inside the CLI returns to an existing file and records no command.
        if (claude && dispatchText.startsWith('/resume ')) {
          nativeId = dispatchText.slice(8); file = join(root, `${nativeId}.jsonl`); register(Date.now());
          console.log('\r\nCONVERSATION RESUMED'); input = ''; continue;
        }
        // Codex names the new conversation at once but creates its file with the first request.
        if (!claude && (['/new', '/clear'].includes(dispatchText) || dispatchText.startsWith('/cd '))) {
          if (dispatchText.startsWith('/cd ')) cwd = dispatchText.slice(4);
          nativeId = randomUUID(); file = join(root, `rollout-${nativeId}.jsonl`); hold(); title('Ready');
          console.log('\r\nNEW CONVERSATION'); input = ''; continue;
        }
        // Codex stays in its current folder when it resumes a conversation from another one.
        if (!claude && dispatchText.startsWith('/resume ')) {
          nativeId = dispatchText.slice(8); file = join(root, readdirSync(root).filter(name => name.includes(nativeId)).sort().at(-1)); hold(); rollout(); title('Ready');
          console.log('\r\nCONVERSATION RESUMED'); input = ''; continue;
        }
        begin();
        const submitted = claude ? input : dispatchText, turnId = randomUUID(); activeTurn = turnId;
        // Both CLIs save the requests that ↑ recalls in the profile, Codex with whole seconds.
        appendFileSync(join(home, 'history.jsonl'), JSON.stringify(claude ? { display: submitted, pastedContents: {}, timestamp: Date.now(), project: cwd, sessionId: nativeId }
          : { session_id: nativeId, ts: Math.floor(Date.now() / 1000), text: submitted }) + '\n');
        title('Working');
        const start = () => {
          if (claude) event({ type: 'user', uuid: turnId, message: { role: 'user', content: submitted } });
          else {
            event({ type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } });
            event({ type: 'turn_context', payload: { turn_id: turnId, cwd } });
            if (mode !== 'modern') event({ type: 'event_msg', payload: { type: 'user_message', client_id: turnId, message: submitted } });
            if (mode === 'modern' || mode === 'mixed') event({ type: 'event_msg', payload: { type: 'item_completed', turn_id: turnId, item: { type: 'UserMessage', client_id: turnId, content: [{ type: 'text', text: submitted }] } } });
          }
          // The official Claude enters a worktree with a tool while it answers.
          if (submitted === 'Use a worktree') {
            const project = cwd, worktree = join(project, '.claude/worktrees/fixture'); mkdirSync(worktree, { recursive: true }); relocate(worktree);
            appendFileSync(file, JSON.stringify({ type: 'worktree-state', sessionId: nativeId, worktreeSession: { originalCwd: project, preEnterOriginalCwd: project, worktreePath: worktree } }) + '\n');
          }
          const finish = () => {
            const usageFile=join(home,'.fixture-token-usage.json'),usage=existsSync(usageFile)?JSON.parse(readFileSync(usageFile,'utf8')):null;
            if(usage&&!claude){const previous=readFileSync(file,'utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line)).findLast(row=>row.type==='event_msg'&&row.payload?.type==='token_count')?.payload.info.total_token_usage??{input_tokens:0,cached_input_tokens:0,output_tokens:0};const last={input_tokens:usage.input+usage.cacheRead+(usage.cacheWrite??0),cached_input_tokens:usage.cacheRead,cache_write_input_tokens:usage.cacheWrite??0,output_tokens:usage.output,reasoning_output_tokens:0};event({type:'turn_context',payload:{model:usage.model,cwd:process.cwd()}});event({type:'event_msg',payload:{type:'token_count',turn_id:turnId,info:{total_token_usage:{input_tokens:previous.input_tokens+last.input_tokens,cached_input_tokens:previous.cached_input_tokens+last.cached_input_tokens,output_tokens:previous.output_tokens+last.output_tokens,cache_write_input_tokens:(previous.cache_write_input_tokens??0)+last.cache_write_input_tokens},last_token_usage:last}}});}
            event(claude?{type:'assistant',uuid:randomUUID(),parentUuid:turnId,...(usage?{cwd:process.cwd()}:{}),message:{role:'assistant',stop_reason:'end_turn',...(usage?{id:randomUUID(),model:usage.model,usage:{input_tokens:usage.input,output_tokens:usage.output,cache_read_input_tokens:usage.cacheRead,cache_creation_input_tokens:(usage.cacheWrite5m??0)+(usage.cacheWrite1h??0),cache_creation:{ephemeral_5m_input_tokens:usage.cacheWrite5m??0,ephemeral_1h_input_tokens:usage.cacheWrite1h??0}}}:{})}}:{type:'event_msg',payload:{type:'task_complete',turn_id:turnId}});activeTurn=undefined;title('Ready');console.log('\r\nOK · test reply\r');
            // Claude runs its status line after each response, with the limits from that response.
            const limits=join(home,'.fixture-rate-limits.json');
            if(claude&&existsSync(limits))execFileSync('/bin/sh',['-c',JSON.parse(args[args.indexOf('--settings')+1]).statusLine.command],{input:JSON.stringify({rate_limits:JSON.parse(readFileSync(limits,'utf8'))})});
          };
          if (mode === 'delayed') {
            const timer = setInterval(() => { if (existsSync(join(home, '.fixture-complete-turn'))) { clearInterval(timer); finish(); } }, 10);
          } else if (submitted === 'Ask before running') ask(turnId, finish);
          else setTimeout(finish, 50);
        };
        if (mode === 'delayed') {
          console.log('\r\nSUBMISSION ACCEPTED');
          const timer = setInterval(() => { if (existsSync(join(home, '.fixture-start-turn'))) { clearInterval(timer); start(); } }, 10);
        } else start();
        sent = submitted; input = stashed; stashed = '';
      } else if (char === '\u001b') { input = ''; }
      else if (char === '\x7f' || char === '\b') { input = Array.from(input).slice(0, -1).join(''); process.stdout.write('\b \b'); }
      else if (char === '\u0003') { if (!input) process.exit(0); input = ''; }
      // Ctrl+S sets Claude's draft aside. The next request or another Ctrl+S puts it back.
      else if (claude && char === '\x13') [input, stashed] = input ? ['', input] : [stashed, ''];
      else { input += char; process.stdout.write(char); }
    }
  });
  process.stdin.resume();
  // Both CLIs ask the terminal to report when it gains or loses focus, and to mark pasted text.
  process.stdout.write('\x1b[?1004h\x1b[?2004h');
  // PTY tests may send a full paste as soon as they see this banner.
  console.log(`TEST TERMINAL · ${basename(home)} · ${nativeId}`);
  if (resume) console.log('Conversation resumed.');
  if (attached) console.log('Conversation attached.');
  title('Ready');
  if (mode === 'terminal-modes') process.stdout.write('\x1b[?25l\x1b[?1000h\x1b[?1006h' + 'x'.repeat(160_000) + '\r\nMODES SET');
  if (mode === 'terminal-queries') process.stdout.write('\x1b]4;999;?\x07\x1b[5n\x1b[c\x1b[>0c');
}
