import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import type { Account } from '../shared/types';
import { directoryIdentity, type DirectoryIdentity } from './file-publication';
import type { UsageSource } from './usage-collector';

// These IDs identify read-only history sources, never a logged-in account.
const defaults = [
  { id: '00000000-0000-4000-8000-000000000001', provider: 'claude' as const, directory: '.claude', name: 'Claude Code' },
  { id: '00000000-0000-4000-8000-000000000002', provider: 'codex' as const, directory: '.codex', name: 'Codex' },
];

/** The profile folder of every account and of the original CLIs, which can also be accounts. */
export const cliHomes = (home: string, accounts: Account[]): Pick<Account, 'id' | 'provider' | 'directory'>[] =>
  [...accounts, ...defaults.map(({ id, provider, directory }) => ({ id, provider, directory: join(home, directory) }))];
export function analyticsSources(home: string, accounts: Account[], verify: (account: Account) => DirectoryIdentity, problems: string[]): UsageSource[] {
  const sources: UsageSource[] = [],registeredDefaults=new Set<string>();
  const byRoot=new Map<string,UsageSource>();
  for (const account of accounts) {
    try {
      const root=verify(account),key=`${account.provider}:${root.path}`;
      if(defaults.some(value=>value.provider===account.provider&&resolve(account.directory)===resolve(home,value.directory)))registeredDefaults.add(account.provider);
      if(byRoot.has(key))continue;
      let id=account.id;
      if(root.path!==resolve(account.directory)&&root.path!==directoryIdentity(account.directory).path){
        const digest=createHash('sha256').update(JSON.stringify([account.provider,root.path,root.ino])).digest('hex');
        id=`${digest.slice(0,8)}-${digest.slice(8,12)}-5${digest.slice(13,16)}-8${digest.slice(17,20)}-${digest.slice(20,32)}`;
      }
      const source={id,name:account.name,provider:account.provider,root};
      byRoot.set(key,source);sources.push(source);
    }
    catch { problems.push(`${account.name}: 계정 폴더 연결을 확인하지 못해 수집에서 제외했습니다.`); }
  }
  for (const source of defaults) {
    if(registeredDefaults.has(source.provider))continue;
    try {
      const root = directoryIdentity(join(home, source.directory));
      if (!sources.some(value => value.provider === source.provider && value.root.path === root.path)) {
        sources.push({ id: source.id, name: source.name, provider: source.provider, root });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') problems.push(`원래 ${source.name} CLI의 기록 폴더를 확인하지 못해 수집에서 제외했습니다.`);
    }
  }
  return sources;
}
