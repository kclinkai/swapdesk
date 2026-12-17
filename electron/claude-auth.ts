import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { Account } from '../shared/types';
import { accountEnv, run, usesDefaultClaudeProfile, CliRunError, type ChildScope } from './runtime';
import type { ProfileGuard } from './profile-roots';
import { StateFileWriter } from './state-file';

export type ClaudeCredential = { accessToken: string; expiresAt: number | null; refreshable: boolean };
export class ClaudeCredentialReadError extends Error {
  constructor(readonly kind: 'absent' | 'unavailable', message: string) { super(message); }
}
const credentialObject = (value: unknown) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function claudeKeychainQuery(account: Pick<Account, 'provider' | 'directory'>) {
  const suffix = usesDefaultClaudeProfile(account) ? '' : `-${createHash('sha256').update(resolve(account.directory).normalize('NFC')).digest('hex').slice(0, 8)}`;
  let username: string;
  try { username = process.env.USER || userInfo().username; } catch { username = 'claude-code-user'; }
  if (!/^[a-zA-Z0-9._-]+$/.test(username)) username = 'claude-code-user';
  return ['find-generic-password', '-a', username, '-s', `Claude Code-credentials${suffix}`, '-w'];
}

export async function readClaudeCredential(account: Account, verify: ProfileGuard, scope?: ChildScope, reader: typeof run = run): Promise<ClaudeCredential> {
  scope?.assertOpen();
  verify(account);
  let credentials: any;
  let unavailable = false;
  if (process.platform === 'darwin') {
    try {
      const query = claudeKeychainQuery(account);
      const result = await reader('/usr/bin/security', query, process.env, { timeout: 8000, scope, completeStdoutBytes: 2 * 1024 * 1024 });
      if (result.code === 0) {
        try {
          credentials = JSON.parse(result.stdout);
          if (!credentialObject(credentials)) { credentials = undefined; unavailable = true; }
        } catch { unavailable = true; }
      } else if (result.code === 44) {
        const keychains = new Set<string>();
        for (const command of ['list-keychains', 'default-keychain']) {
          scope?.assertOpen(); verify(account);
          const listed = await reader('/usr/bin/security', [command, '-d', 'user'], process.env, { timeout: 2000, scope, completeStdoutBytes: 64 * 1024 });
          if (listed.code !== 0) throw new Error('Keychain search context unavailable');
          for (const line of listed.stdout.split('\n').map(line => line.trim()).filter(Boolean)) {
            const path: unknown = JSON.parse(line);
            if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) throw new Error('Invalid Keychain search context');
            keychains.add(path);
            if (keychains.size > 32) throw new Error('Keychain search context exceeds limit');
          }
        }
        if (keychains.size === 0) unavailable = true;
        else {
          scope?.assertOpen(); verify(account);
          const metadata = await reader('/usr/bin/security', [...query.slice(0, -1), ...keychains], process.env, { timeout: 2000, scope, completeStdoutBytes: 64 * 1024 });
          unavailable = metadata.code !== 44;
        }
      } else unavailable = true;
    } catch (error) {
      if (error instanceof CliRunError) await error.cleanup;
      unavailable = true;
    }
  }
  scope?.assertOpen();
  verify(account);
  if (!credentials) {
    try {
      const bytes = new StateFileWriter(join(account.directory, '.credentials.json')).read();
      if (bytes !== null) {
        credentials = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
        if (!credentialObject(credentials)) { credentials = undefined; unavailable = true; }
      }
    } catch { unavailable = true; }
  }
  scope?.assertOpen(); verify(account);
  if (!credentials && unavailable) throw new ClaudeCredentialReadError('unavailable', 'Claude 인증 저장소를 읽지 못했습니다. 기존 연결을 보존했습니다. 키체인 접근 상태를 확인한 뒤 다시 조회하세요.');
  const oauth = credentials?.claudeAiOauth;
  if (oauth == null || oauth.accessToken === '' && oauth.refreshToken === '' && oauth.expiresAt === 0) {
    if (unavailable) throw new ClaudeCredentialReadError('unavailable', 'Claude 로그인 정보를 확인하지 못했습니다. 기존 연결을 보존했습니다. 다시 조회하세요.');
    throw new ClaudeCredentialReadError('absent', '이 계정의 Claude 로그인 정보를 찾지 못했습니다. 계정 폴더에서 다시 로그인하세요.');
  }
  if (typeof oauth?.accessToken !== 'string' || !oauth.accessToken) throw new ClaudeCredentialReadError('unavailable', 'Claude 로그인 정보의 형식을 확인하지 못했습니다. 기존 연결을 보존했습니다.');
  if (oauth.expiresAt != null && (typeof oauth.expiresAt !== 'number' || !Number.isFinite(oauth.expiresAt))) throw new ClaudeCredentialReadError('unavailable', 'Claude 인증 만료 정보의 형식을 확인하지 못했습니다. 기존 연결을 보존했습니다.');
  return { accessToken: oauth.accessToken, expiresAt: typeof oauth.expiresAt === 'number' && Number.isFinite(oauth.expiresAt) ? oauth.expiresAt : null, refreshable: typeof oauth.refreshToken === 'string' && !!oauth.refreshToken };
}

export async function initializeClaudeAuth(account: Account, binary: string, home: string, verify: ProfileGuard, scope?: ChildScope) {
  verify(account);
  if (!account.owned || usesDefaultClaudeProfile(account)) throw new Error('기본 Claude 인증은 앱에서 변경하지 않습니다. 원래 Claude Code에서 로그인을 갱신한 뒤 다시 확인하세요.');
  const cwd = mkdtempSync(join(tmpdir(), 'swapdesk-claude-auth-')), requestId = randomUUID();
  try {
    const env = { ...accountEnv(account, binary, home), DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
    verify(account);
    const result = await run(binary, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--tools', '', '--safe-mode', '--setting-sources', '', '--settings', '{"disableAllHooks":true}'], env, {
      cwd, timeout: 30000, scope, input: JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'initialize' } }) + '\n',
    });
    const initialized = result.stdout.split('\n').some(line => {
      try { const message = JSON.parse(line); return message.type === 'control_response' && message.response?.request_id === requestId && message.response?.subtype === 'success'; }
      catch { return false; }
    });
    if (result.code !== 0 || !initialized) throw new Error('Claude 인증 초기화를 완료하지 못했습니다. Claude Code 버전과 로그인 상태를 확인하세요.');
  } catch (error) {
    if (error instanceof CliRunError) await error.cleanup;
    throw error;
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}
