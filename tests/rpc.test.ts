import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CodexRpc, CodexRequestError } from '../electron/rpc';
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
