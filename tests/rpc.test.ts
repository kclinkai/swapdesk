import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { failureDetail } from '../electron/operation-error';
import { CodexRpc, CodexRequestError, CodexTransportError } from '../electron/rpc';
import { ChildScope } from '../electron/runtime';
import { temporary } from './helpers';

function rpc(t: TestContext, response: string) {
  const root = temporary(t), binary = join(root, 'rpc-fixture.mjs'), scope = new ChildScope();
  writeFileSync(binary, `#!${process.execPath}\nimport {createInterface} from 'node:readline';\ncreateInterface({input:process.stdin}).on('line',line=>{const request=JSON.parse(line);if(!('id' in request))return;${response}});`, { mode: 0o700 });
  const connection = new CodexRpc(binary, process.env, root, scope);
  t.after(() => connection.close());
  return { connection, scope };
}
test('provider RPC error messages retain the error code without exposing opaque server data', async t => {
  const { connection } = rpc(t, "process.stdout.write(JSON.stringify({id:request.id,error:{code:401,message:'SENSITIVE_RPC_BODY'}})+'\\n');");
  await assert.rejects(connection.call('account/read'), (error: unknown) => error instanceof CodexRequestError && error.code === 401 && !error.message.includes('SENSITIVE_RPC_BODY'));
});
test('a failure the official app-server reports as an internal error keeps its real cause', async t => {
  // Messages recorded from Codex 0.169.0, 0.177.3 and 0.179.0. All of them carry the code -32603.
  const http = (action: string, status: string, body = '{}') => `failed to ${action}: GET https://chatgpt.com/backend-api/wham/usage failed: ${status}; content-type=application/json; body=${body}`;
  const failures: [string, number | 'unreachable'][] = [
    [http('fetch codex rate limits', '429 Too Many Requests'), 429],
    [http('fetch codex rate limits', '503 Service Unavailable'), 503],
    [http('fetch codex rate limits', '401 Unauthorized'), 401],
    [http('fetch codex rate limits', '403 Forbidden', 'GET https://chatgpt.com/other failed: 503 Service Unavailable; error sending request for url (x)'), 403],
    ['workspace routing discovery unauthorized (401)', 401],
    ['failed to fetch codex rate limits: error sending request for url (https://chatgpt.com/backend-api/wham/usage)', 'unreachable'],
    ['failed to consume rate limit reset: error decoding response body', 'unreachable'],
    ['workspace routing discovery failed', 'unreachable'],
    ['failed to fetch codex rate limits: Decode error for https://chatgpt.com/backend-api/wham/usage: expected value at line 1 column 1; content-type=text/html; body=failed: 503 ', -32603],
    ['failed to load configuration: SENSITIVE_RPC_BODY', -32603],
  ];
  for (const [message, expected] of failures) {
    const { connection } = rpc(t, `process.stdout.write(JSON.stringify({id:request.id,error:{code:-32603,message:${JSON.stringify(message)}}})+'\\n');`);
    await assert.rejects(connection.call('account/read'), (error: unknown) => {
      if (expected === 'unreachable') assert.ok(error instanceof CodexTransportError, message);
      else assert.ok(error instanceof CodexRequestError && error.code === expected, `${message}: ${String(error)}`);
      assert.doesNotMatch((error as Error).message, /https|SENSITIVE/);
      return true;
    });
  }
  const { connection } = rpc(t, `process.stdout.write(JSON.stringify({id:request.id,error:{code:-32600,message:${JSON.stringify(http('fetch codex rate limits', '503 Service Unavailable'))}}})+'\\n');`);
  await assert.rejects(connection.call('account/read'), { code: -32600 });
});
test('invalid provider frames fail pending requests without an uncaught listener exception', async t => {
  const inputs = ['null', '4', '[]', '{"id":1}', '{"id":1,"result":null,"error":{"code":1,"message":"bad"}}', '{"id":1,"error":{"code":"1","message":"bad"}}', '{"id":null,"result":1}', '{"method":false}', '{"method":"notice","result":1}', '{invalid'];
  for (const input of inputs) {
    const { connection, scope } = rpc(t, `process.stdout.write(${JSON.stringify(input + '\n')});`);
    const results = await Promise.allSettled([connection.call('first'), connection.call('second')]);
    assert.ok(results.every(result => result.status === 'rejected'));
    await connection.close(); assert.equal(scope.size, 0);
    await assert.rejects(connection.call('after-close'), /응답 형식|종료/);
  }
});
test('framing bounds bytes before a newline and validates split UTF-8', async t => {
  for (const response of ["process.stdout.write(Buffer.alloc(8*1024*1024+1,97));", "process.stdout.write(Buffer.from([0xff,10]));", "process.stdout.write('{');process.stdout.end();"]) {
    const { connection } = rpc(t, response);
    await assert.rejects(connection.call('read'), /형식|완전/);
    await connection.close();
  }
  const { connection } = rpc(t, "const data=Buffer.from(JSON.stringify({id:request.id,result:{text:'한글𐐀'}})+'\\n');process.stdout.write(data.subarray(0,23));setTimeout(()=>process.stdout.write(data.subarray(23)),10);");
  assert.deepEqual(await connection.call('read'), { text: '한글𐐀' });
});
test('normal null results, notifications and string or integer approvals remain supported', async t => {
  const { connection } = rpc(t, `
    const send = frame => process.stdout.write(JSON.stringify(frame)+'\\n');
    if (request.method === 'read') {
      globalThis.readId = request.id;
      globalThis.approvals = new Set(['server-owned', 42]);
      send({method:'future/notification',params:{future:true}});
      for (const id of approvals) send({method:'approval',id});
    } else {
      if (request.result?.decision !== 'decline' || !approvals.delete(request.id)) process.exit(2);
      if (!approvals.size) send({id:readId,result:null});
    }
  `);
  const notifications: unknown[] = [];
  connection.on('notification', (method, params) => notifications.push([method, params]));
  assert.equal(await connection.call('read'), null);
  assert.deepEqual(notifications, [['future/notification', { future: true }]]);
});
test('request timeout, explicit close and scope shutdown settle all pending requests and drain the direct child', async t => {
  for (const mode of ['timeout', 'close', 'shutdown']) {
    const { connection, scope } = rpc(t, "setTimeout(()=>process.stdout.write(JSON.stringify({id:request.id,result:1})+'\\n'),200);");
    const calls = Promise.allSettled([connection.call('first', {}, 50), connection.call('second', {}, 1000)]);
    if (mode === 'close') await connection.close();
    if (mode === 'shutdown') await scope.shutdown();
    assert.ok((await calls).every(result => result.status === 'rejected'));
    await connection.close(); assert.equal(scope.size, 0);
    await assert.rejects(connection.call('late'), /지연|종료/);
  }
});

// Codex decides what it writes to stderr, and a failure cause is stored in the activity log.
for (const [name, ending, reason] of [
  ['exits', 'process.exit(3)', 'exit 3'],
  ['is killed', "process.kill(process.pid,'SIGKILL')", 'SIGKILL'],
  ['closes its input first', "process.stdin.destroy();setTimeout(()=>process.exit(3),50)", 'exit 3'],
]) test(`a Codex process that ${name} early leaves only how it ended as the cause`, async t => {
  for (let round = 0; round < 3; round++) {
    const { connection } = rpc(t, `process.stderr.write(process.pid+' owner@example.test private question');${ending};`);
    const first = connection.call('account/read');
    const late = delay(20 * round).then(() => connection.call('model/list'));
    for (const call of await Promise.allSettled([first, late])) {
      assert(call.status === 'rejected' && call.reason instanceof CodexTransportError);
      assert.equal(failureDetail(call.reason), 'Codex 연결이 종료되었습니다.\n' + reason);
    }
  }
});
