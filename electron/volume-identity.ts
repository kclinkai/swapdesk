import { spawnSync } from 'node:child_process';
import { nativeDirectory, volumeAddon } from './native-volume';
import { join } from 'node:path';
import * as z from 'zod';
import { directoryIdentity, verifyDirectory, type DirectoryIdentity } from './file-publication';

export type StableDirectoryIdentity = DirectoryIdentity & { volume: string };
export const volumeIdentitySchema = z.string().uuid();
const defaultBinary = join(nativeDirectory, 'terminal-files');

export function directoryVolumeIdentity(root: DirectoryIdentity, binary = defaultBinary): string {
  verifyDirectory(root);
  const reader = binary === defaultBinary ? volumeAddon()?.directoryVolumeIdentity : undefined;
  if (reader) {
    let volume: string;
    try { volume = reader(root.path, root.dev, root.ino); }
    catch { throw new Error('파일시스템의 영구 볼륨 식별자를 확인하지 못했습니다. 원본 폴더를 보존하고 확인하세요.'); }
    verifyDirectory(root);
    return volumeIdentitySchema.parse(volume);
  }
  const result = spawnSync(binary, ['identity', root.path, root.dev, root.ino], { encoding: 'utf8', timeout: 30_000, maxBuffer: 128 * 1024 });
  if (result.error || result.status !== 0) throw new Error('파일시스템의 영구 볼륨 식별자를 확인하지 못했습니다. 원본 폴더를 보존하고 확인하세요.');
  const identity = z.object({ ok: z.literal(true), volume: volumeIdentitySchema }).strict().parse(JSON.parse(result.stdout));
  verifyDirectory(root); return identity.volume;
}
export function stableDirectoryIdentity(path: string, binary = defaultBinary): StableDirectoryIdentity {
  const root = directoryIdentity(path); return { ...root, volume: directoryVolumeIdentity(root, binary) };
}
export function filesystemIdentityMatches(current: { dev: string; ino: string; volume?: string }, saved: { dev?: string; ino: string; volume?: string }): boolean {
  return current.ino === saved.ino && (saved.volume ? current.volume === saved.volume : current.dev === saved.dev);
}
