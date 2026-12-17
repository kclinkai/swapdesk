import type { Account } from '../../shared/types';
import { buildSync } from 'esbuild';
import { fileURLToPath } from 'node:url';

const codexParser = buildSync({
  stdin: { contents: "export { codexArguments } from './codex-arguments';", resolveDir: fileURLToPath(new URL('../../electron', import.meta.url)) },
  bundle: true, platform: 'node', format: 'iife', globalName: 'fixtureCodexParser', write: false,
}).outputFiles[0].text;

export function cliMetadataFixture() {
  return `const fixtureMetadataArgs = process.argv.slice(2);
while (process.env.CODEX_HOME && fixtureMetadataArgs.length) {
  if (fixtureMetadataArgs[0] === '--dangerously-bypass-hook-trust') fixtureMetadataArgs.shift();
  else if (fixtureMetadataArgs[0] === '--enable' && fixtureMetadataArgs[1] === 'hooks') fixtureMetadataArgs.splice(0, 2);
  else if (fixtureMetadataArgs[0] === '-c' && fixtureMetadataArgs[1]?.startsWith('hooks.')) fixtureMetadataArgs.splice(0, 2);
  else break;
}
if (process.env.CLAUDE_CONFIG_DIR && fixtureMetadataArgs[0] === '--settings' && fixtureMetadataArgs.length > 1) fixtureMetadataArgs.splice(0, 2);
const fixtureProbe = (...args) => JSON.stringify(fixtureMetadataArgs) === JSON.stringify(args);
if (fixtureProbe('--version')) { console.log(process.env.CODEX_HOME ? 'codex-cli 999.0.0' : '999.0.0 (Claude Code)'); process.exit(0); }
const fixtureHelp = fixtureProbe('--help') || fixtureProbe('-h') || fixtureProbe('--no-daemon', '--help');
if (fixtureHelp || fixtureProbe('app-server', '--help') || fixtureProbe('exec', '--help') || fixtureProbe('auth', 'login', '--help') || fixtureProbe('auth', 'status', '--help')) {
  console.log(fixtureProbe('app-server', '--help') ? 'app-server generate-json-schema'
    : fixtureProbe('exec', '--help') ? 'exec --ephemeral --json --skip-git-repo-check --ignore-user-config --model --sandbox --disable'
    : fixtureProbe('auth', 'login', '--help') ? 'auth login --claudeai'
    : fixtureProbe('auth', 'status', '--help') ? 'auth status --json'
    : process.env.CODEX_HOME ? 'app-server resume login --no-daemon --no-alt-screen'
    : '--resume --session-id --print --model --tools --strict-mcp-config --mcp-config --no-session-persistence --output-format --settings --input-format --verbose --safe-mode --setting-sources');
  process.exit(0);
}
`;
}

export function identityCliFixture(accounts: Account[], body: string) {
  if (accounts.some(account => !account.identity)) throw new Error('Execution fixtures require a registered identity.');
  const identities = Object.fromEntries(accounts.map(account => [account.directory, { identity: account.identity, email: account.email }]));
  return `#!${process.execPath}
${codexParser}
const fixtureArgs = process.argv.slice(2);
const fixtureCommand = fixtureCodexParser.codexArguments(fixtureArgs).find(token => token.kind === 'positional' && !token.literal);
const fixtureIdentity = ${JSON.stringify(identities)}[process.env.CODEX_HOME || process.env.CLAUDE_CONFIG_DIR];
${cliMetadataFixture()}

if (fixtureArgs[0] === 'auth' && fixtureArgs[1] === 'status') {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', accountUuid: fixtureIdentity.identity, email: fixtureIdentity.email }));
} else if (fixtureCommand?.value === 'app-server') {
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const request = JSON.parse(line);
    if (!('id' in request)) return;
    const result = request.method === 'account/read' ? { account: { type: 'chatgpt', accountId: fixtureIdentity.identity, email: fixtureIdentity.email } } : {};
    process.stdout.write(JSON.stringify({ id: request.id, result }) + '\\n');
  });
} else {
${body}
}
`;
}
