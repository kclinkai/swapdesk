import { lstatSync, mkdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Account } from '../shared/types';
import type { ProfileGuard } from './profile-roots';
import { readFileSnapshot, verifyDirectory } from './file-publication';

type Identity = { connected: boolean; subscription: boolean; email: string | null; identity: string | null };
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const canonical = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };

function readConfig(path: string, writable = false) {
  try {
    const stat = lstatSync(path);
    if (writable && (!stat.isFile() || stat.isSymbolicLink())) throw new Error();
    const canonical = realpathSync(path), snapshot = readFileSnapshot(dirname(canonical), canonical, false, Number.MAX_SAFE_INTEGER)!;
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(snapshot.bytes), value: unknown = JSON.parse(text);
    const current = lstatSync(path);
    if (current.dev !== stat.dev || current.ino !== stat.ino || current.mode !== stat.mode || realpathSync(path) !== canonical) throw new Error();
    if (!object(value)) throw new Error();
    return { text, value, mode: stat.mode & 0o777 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`Claude 초기 실행 설정을 읽지 못했습니다. ${path} 파일을 확인하세요.`);
  }
}

export async function inheritClaudeOnboarding(home: string, account: Account, verify: () => Promise<Identity>, guard: ProfileGuard) {
  const root = guard(account);
  if (account.provider !== 'claude' || canonical(account.directory) === canonical(join(home, '.claude'))) return false;
  const source = join(home, '.claude.json'), path = join(account.directory, '.claude.json');
  const initial = readConfig(path);
  if (!initial || initial.value.hasCompletedOnboarding === true || !object(initial.value.oauthAccount)) return false;
  if (readConfig(source)?.value.hasCompletedOnboarding !== true) return false;
  const identity = await verify();
  guard(account); verifyDirectory(root);
  if (!identity.connected || !identity.subscription || !identity.email) return false;
  if ((account.identity && identity.identity && account.identity !== identity.identity) || (account.email && account.email.toLowerCase() !== identity.email.toLowerCase())) throw new Error('추가한 계정과 현재 Claude 로그인 계정이 다릅니다. SwapDesk에서 계정을 확인하세요.');
  // Claude's config writer also holds this mkdir lock before replacing the JSON.
  const lock = `${path}.lock`;
  for (let attempt = 0; ; attempt++) {
    try { guard(account); verifyDirectory(root); mkdirSync(lock, { mode: 0o700 }); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (attempt >= 20) return false;
      await delay(50);
    }
  }
  const temporary = `${path}.swapdesk-${randomUUID()}.tmp`;
  const ownedLock = lstatSync(lock);
  let ownedTemporary: ReturnType<typeof lstatSync> | undefined;
  try {
    guard(account); verifyDirectory(root);
    const current = readConfig(path, true), defaults = readConfig(source)?.value;
    if (!current || current.value.hasCompletedOnboarding === true || defaults?.hasCompletedOnboarding !== true) return false;
    const oauth = current.value.oauthAccount;
    if (!object(oauth) || typeof oauth.emailAddress !== 'string' || oauth.emailAddress.toLowerCase() !== identity.email.toLowerCase()) return false;
    const next = { ...current.value, hasCompletedOnboarding: true };
    if (!Object.hasOwn(next, 'lastOnboardingVersion') && typeof defaults.lastOnboardingVersion === 'string') Object.assign(next, { lastOnboardingVersion: defaults.lastOnboardingVersion });
    const text = JSON.stringify(next, null, 2) + '\n';
    writeFileSync(temporary, text, { mode: current.mode, flag: 'wx' });
    ownedTemporary = lstatSync(temporary);
    guard(account); verifyDirectory(root);
    if (readConfig(path, true)?.text !== current.text) throw new Error('Claude 설정이 변경되었습니다. 잠시 후 다시 실행하세요.');
    renameSync(temporary, path);
    guard(account); verifyDirectory(root);
    if (readConfig(path, true)?.text !== text) throw new Error('Claude 초기 실행 설정의 저장 결과를 확인하지 못했습니다. 다시 설정을 확인하세요.');
    return true;
  } finally {
    try {
      verifyDirectory(root);
      const current = ownedTemporary && lstatSync(temporary, { throwIfNoEntry: false });
      if (current && current.dev === ownedTemporary!.dev && current.ino === ownedTemporary!.ino) unlinkSync(temporary);
      const currentLock = lstatSync(lock, { throwIfNoEntry: false });
      if (currentLock?.dev === ownedLock.dev && currentLock?.ino === ownedLock.ino) rmdirSync(lock);
    } catch { /* A replacement path belongs to its new owner. */ }
  }
}
