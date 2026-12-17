#!/usr/bin/env node
// Test-only subprocess: exercises the real PTY/IPC/filesystem flow without provider traffic.
import { mkdirSync, writeFileSync, readFileSync, existsSync, appendFileSync, readdirSync } from 'node:fs';
import { join, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('SwapDesk test CLI 1.0'); process.exit(0); }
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
if (args.includes('--input-format') && args.includes('stream-json')) {
  const input = readFileSync(0, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  appendFileSync(join(home, '.fixture-auth-initializations.jsonl'), JSON.stringify({ args, input, cwd: process.cwd() }) + '\n');
  if (input.length !== 1 || input[0].type !== 'control_request' || input[0].request?.subtype !== 'initialize') process.exit(2);
  const modePath = join(home, '.fixture-auth-mode'), mode = existsSync(modePath) ? readFileSync(modePath, 'utf8') : 'success';
  if (mode === 'success') {
    const file = join(home, '.credentials.json'), credentials = JSON.parse(readFileSync(file, 'utf8'));
    Object.assign(credentials.claudeAiOauth, { accessToken: 'fixture-refreshed-access', refreshToken: 'fixture-refreshed-refresh', expiresAt: Date.now() + 3600000 });
    writeFileSync(file, JSON.stringify(credentials), { mode: 0o600 });
  }
  console.log(JSON.stringify({ type: 'control_response', response: { subtype: mode === 'failure' ? 'error' : 'success', request_id: input[0].request_id } }));
  process.exit(0);
}
if (args[0] === 'app-server') {
  const weekly = Math.floor(Date.now() / 1000) + 7 * 86400;
  createInterface({ input: process.stdin }).on('line', async line => {
    const request = JSON.parse(line); if (!('id' in request)) return;
    let result = {};
    if (request.method === 'initialize') result = { userAgent: 'test-cli' };
    if (request.method === 'account/read') {
      await waitForIdentity();
      const accountFile = join(home, '.fixture-account-response.json');
      result = existsSync(accountFile) ? JSON.parse(readFileSync(accountFile, 'utf8')) : { account: existsSync(auth) ? { type: 'chatgpt', email: `${basename(home)}@example.test`, planType: 'plus' } : null };
    }
    if (request.method === 'account/rateLimits/read') {
      if (existsSync(join(home, '.fixture-usage-error'))) { process.stdout.write(JSON.stringify({ id: request.id, error: { code: 429, message: 'HTTP 429 Too many requests' } }) + '\n'); return; }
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
  appendFileSync(join(home, '.fixture-session-starts.jsonl'), JSON.stringify({ pid: process.pid, args, originator: process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE, cols: process.stdout.columns, rows: process.stdout.rows }) + '\n');
  const modeFile = join(home, '.fixture-session-mode'), mode = existsSync(modeFile) ? readFileSync(modeFile, 'utf8') : '';
  const claude = !!process.env.CLAUDE_CONFIG_DIR && !process.env.CODEX_HOME;
  const root = claude ? join(home, 'projects', process.cwd().replace(/[^a-zA-Z0-9-]/g, '-')) : join(home, 'sessions'); mkdirSync(root, { recursive: true });
  const resume = ['resume', '--resume'].includes(args[0]) ? args[1] : null;
  let nativeId = resume ?? (args.includes('--session-id') ? args[args.indexOf('--session-id') + 1] : randomUUID()), file;
  if (claude && resume?.startsWith('/')) {
    file = resume;
    nativeId = readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)).find(row => row.sessionId)?.sessionId;
  } else if (resume) {
    const name = readdirSync(root).find(name => name.includes(resume));
    if (name) file = join(root, name);
  }
  if (resume && !file) { console.error('Test rollout was not transferred'); process.exit(2); }
  file ??= join(root, claude ? `${nativeId}.jsonl` : `rollout-${nativeId}.jsonl`);
  const event = value => { if (mode !== 'pending') appendFileSync(file, JSON.stringify({ timestamp: new Date().toISOString(), ...(claude ? { sessionId: nativeId } : {}), ...value }) + '\n'); };
  if (!existsSync(file)) event(claude ? { type: 'system', subtype: 'fixture_init', sessionId: nativeId } : { type: 'session_meta', payload: { id: nativeId, cwd: process.cwd(), source: 'cli', originator: process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE ?? 'codex_cli_rs', base_instructions: mode === 'long' ? '가'.repeat(24000) : '' } });
  const title = value => process.stdout.write(`\x1b]0;${value}\x07`);
  let activeTurn;
  if (mode === 'defer-raw') {
    console.log('Preparing terminal');
    let brackets = false;
    while (!existsSync(join(home, '.fixture-enable-raw'))) {
      if (!brackets && existsSync(join(home, '.fixture-enable-brackets'))) { brackets = true; process.stdout.write('\x1b[?2004h'); }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  process.stdin.setRawMode?.(true); process.stdin.setEncoding('utf8'); let input = '';
  process.stdin.on('data', buffer => {
    for (const char of buffer.toString()) {
      if (char === '\r' || char === '\n') {
        const dispatchText = claude ? input.trim() : input.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');
        if (!dispatchText || ['/status', '/model', '/diff'].includes(dispatchText)) {
          if (dispatchText === '/status') appendFileSync(join(home, '.fixture-session-sizes.jsonl'), JSON.stringify({ nativeId, cols: process.stdout.columns, rows: process.stdout.rows }) + '\n');
          console.log('\r\nLOCAL COMMAND COMPLETE'); input = ''; continue;
        }
        const submitted = claude ? input : dispatchText, turnId = randomUUID(); activeTurn = turnId;
        title('Working');
        const start = () => {
          if (claude) event({ type: 'user', uuid: turnId, message: { role: 'user', content: submitted } });
          else {
            event({ type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } });
            if (mode !== 'modern') event({ type: 'event_msg', payload: { type: 'user_message', client_id: turnId, message: submitted } });
            if (mode === 'modern' || mode === 'mixed') event({ type: 'event_msg', payload: { type: 'item_completed', turn_id: turnId, item: { type: 'UserMessage', client_id: turnId, content: [{ type: 'text', text: submitted }] } } });
          }
          const finish = () => {
            const usageFile=join(home,'.fixture-token-usage.json'),usage=existsSync(usageFile)?JSON.parse(readFileSync(usageFile,'utf8')):null;
            if(usage&&!claude){const previous=readFileSync(file,'utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line)).findLast(row=>row.type==='event_msg'&&row.payload?.type==='token_count')?.payload.info.total_token_usage??{input_tokens:0,cached_input_tokens:0,output_tokens:0};const last={input_tokens:usage.input+usage.cacheRead+(usage.cacheWrite??0),cached_input_tokens:usage.cacheRead,cache_write_input_tokens:usage.cacheWrite??0,output_tokens:usage.output,reasoning_output_tokens:0};event({type:'turn_context',payload:{model:usage.model,cwd:process.cwd()}});event({type:'event_msg',payload:{type:'token_count',turn_id:turnId,info:{total_token_usage:{input_tokens:previous.input_tokens+last.input_tokens,cached_input_tokens:previous.cached_input_tokens+last.cached_input_tokens,output_tokens:previous.output_tokens+last.output_tokens,cache_write_input_tokens:(previous.cache_write_input_tokens??0)+last.cache_write_input_tokens},last_token_usage:last}}});}
            event(claude?{type:'assistant',uuid:randomUUID(),parentUuid:turnId,...(usage?{cwd:process.cwd()}:{}),message:{role:'assistant',stop_reason:'end_turn',...(usage?{id:randomUUID(),model:usage.model,usage:{input_tokens:usage.input,output_tokens:usage.output,cache_read_input_tokens:usage.cacheRead,cache_creation_input_tokens:(usage.cacheWrite5m??0)+(usage.cacheWrite1h??0),cache_creation:{ephemeral_5m_input_tokens:usage.cacheWrite5m??0,ephemeral_1h_input_tokens:usage.cacheWrite1h??0}}}:{})}}:{type:'event_msg',payload:{type:'task_complete',turn_id:turnId}});activeTurn=undefined;title('Ready');console.log('\r\nOK · test reply\r');
          };
          if (mode === 'delayed') {
            const timer = setInterval(() => { if (existsSync(join(home, '.fixture-complete-turn'))) { clearInterval(timer); finish(); } }, 10);
          } else setTimeout(finish, 50);
        };
        if (mode === 'delayed') {
          console.log('\r\nSUBMISSION ACCEPTED');
          const timer = setInterval(() => { if (existsSync(join(home, '.fixture-start-turn'))) { clearInterval(timer); start(); } }, 10);
        } else start();
        input = '';
      } else if (char === '\u001b') { input = ''; }
      else if (char === '\x7f' || char === '\b') { input = Array.from(input).slice(0, -1).join(''); process.stdout.write('\b \b'); }
      else if (char === '\u0003') process.exit(0);
      else { input += char; process.stdout.write(char); }
    }
  });
  process.stdin.resume();
  // PTY tests may send a full paste as soon as they see this banner.
  console.log(`TEST TERMINAL · ${basename(home)} · ${nativeId}`);
  if (resume) console.log('Conversation resumed.');
  title('Ready');
  if (mode === 'terminal-queries') process.stdout.write('\x1b]4;999;?\x07\x1b[5n\x1b[c\x1b[>0c');
}
