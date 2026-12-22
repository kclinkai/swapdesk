import { spawnSync } from 'node:child_process';
import { closeSync, constants, openSync } from 'node:fs';
import { nativeDirectory, volumeAddon } from './native-volume';
import { join } from 'node:path';
import * as z from 'zod';
import { systemErrorMessage } from './system-error';
import { directoryIdentity, verifyDirectory, type DirectoryIdentity } from './file-publication';

export type StableDirectoryIdentity = DirectoryIdentity & { volume: string };
export const volumeIdentitySchema = z.string().uuid();
const defaultBinary = join(nativeDirectory, 'terminal-files');

// The native check reports no reason. Opening the folder tells a denied one apart.
function unidentified(root: DirectoryIdentity, cause: unknown) {
  try { closeSync(openSync(root.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NONBLOCK)); }
  catch (error) { if (systemErrorMessage(error)) return error; }
  return new Error(`이 폴더가 있는 디스크를 확인하지 못했습니다. 디스크 연결을 확인하고 폴더는 옮기거나 지우지 마세요. 위치: ${root.path}`, { cause });
}
export function directoryVolumeIdentity(root: DirectoryIdentity, binary = defaultBinary): string {
  verifyDirectory(root);
  const reader = binary === defaultBinary ? volumeAddon()?.directoryVolumeIdentity : undefined;
  if (reader) {
    let volume: string;
    try { volume = reader(root.path, root.dev, root.ino); }
    catch (error) { throw unidentified(root, error); }
    verifyDirectory(root);
    return volumeIdentitySchema.parse(volume);
  }
  const result = spawnSync(binary, ['identity', root.path, root.dev, root.ino], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 30_000, maxBuffer: 128 * 1024 });
  if (result.error || result.status !== 0) throw unidentified(root, result.error ?? new Error(result.stderr));
  const identity = z.object({ ok: z.literal(true), volume: volumeIdentitySchema }).strict().parse(JSON.parse(result.stdout));
  verifyDirectory(root); return identity.volume;
}
export function stableDirectoryIdentity(path: string, binary = defaultBinary): StableDirectoryIdentity {
  const root = directoryIdentity(path); return { ...root, volume: directoryVolumeIdentity(root, binary) };
}
export function filesystemIdentityMatches(current: { dev: string; ino: string; volume?: string }, saved: { dev?: string; ino: string; volume?: string }): boolean {
  return current.ino === saved.ino && (saved.volume ? current.volume === saved.volume : current.dev === saved.dev);
}
