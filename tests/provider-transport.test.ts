import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { temporary } from './helpers';

test('the default usage transport survives an excessive encoding chain and an incomplete body in an owned child', t => {
  const root = temporary(t), script = join(root, 'usage-transport.mjs');
  writeFileSync(script, `
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { createRequire } from 'node:module';
const require = createRequire(${JSON.stringify(pathToFileURL(resolve('package.json')).href)});
const { Agent, setGlobalDispatcher } = require('undici');
const { Providers, ProviderReadUnavailableError } = await import(${JSON.stringify(pathToFileURL(resolve('electron/providers.ts')).href)});
const server = createServer((_request, response) => {
  response.writeHead(200, { 'content-encoding': 'gzip, gzip, gzip, gzip, gzip, gzip', 'content-length': '1', connection: 'close' });
  response.flushHeaders(); response.end();
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const dispatcher = new Agent({ connect(options, callback) {
  if (options.hostname !== 'api.anthropic.com') return callback(new Error('Fixture refuses external requests'), null);
  const socket = connect(server.address().port, '127.0.0.1');
  socket.once('error', callback); socket.once('connect', () => { socket.removeListener('error', callback); callback(null, socket); });
} });
setGlobalDispatcher(dispatcher);
const profile = { id: 'owned', provider: 'claude', directory: ${JSON.stringify(root)}, owned: true, usage: { windows: [] } };
const providers = new Providers(${JSON.stringify(root)}, () => ({ claudeUsageEnabled: true }), () => ({}), {
  claudeAuthRenewal: 'disabled', claudeCredentialReader: async () => ({ accessToken: 'fixture-only', expiresAt: null, refreshable: false })
});
try {
  await assert.rejects(providers.usage(profile), ProviderReadUnavailableError);
  await new Promise(resolve => setTimeout(resolve, 150));
  console.log('owned-usage-transport-survived');
} finally {
  await providers.scope.shutdown(); await dispatcher.close();
  await new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
}
`);
  const child = spawnSync(process.execPath, ['--import', 'tsx', script], { cwd: resolve('.'), encoding: 'utf8', timeout: 10000, maxBuffer: 64 * 1024 });
  assert.equal(child.error, undefined); assert.equal(child.signal, null);
  assert.equal(child.status, 0, child.stderr); assert.match(child.stdout, /owned-usage-transport-survived/);
});
