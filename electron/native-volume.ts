import { createRequire } from 'node:module';
import { join } from 'node:path';

const output = typeof __dirname === 'string' ? __dirname : join(process.cwd(), 'dist-electron');
export const nativeDirectory = join(output.replace(/\/app\.asar\//, '/app.asar.unpacked/'), 'native');
const addonPath = join(nativeDirectory, 'volume-identity.node');

export interface CanonicalMode {
  limit: number; cr: boolean; lf: boolean;
  utf8?: boolean; erase?: number; kill?: number; interrupt?: number; flush?: boolean; literal?: number;
}

interface RolloutWriteWatch { fd: number; token: bigint; generation: number | null }

interface VolumeAddon {
  directoryVolumeIdentity: (path: string, dev: string, ino: string) => string;
  /** The disk of any path, read without opening it. Null when the disk has no UUID, such as a network disk. */
  volumeUuid?: (path: string) => string | null;
  /** JSON state of one regular file in a verified directory, or 'null' when it is absent. */
  fileStamp?: (parent: string, dev: string, ino: string, name: string) => string;
  /** Sequential rollout checks only. Opens and closes the file, so the caller must not hold
   * POSIX record locks on it. An unavailable check or null result cannot confirm an idle file. */
  rolloutUse?: (absolutePath: string, dev: string, ino: string) => Promise<'idle' | 'active' | 'user-idle' | null>;
  /** Read-only, alternating absolute paths and metadata stamps, each terminated by NUL. */
  sameRollouts?: (batch: string) => Promise<boolean>;
  cloneStateTemporary?: (source: number, parent: number, name: string) => number;
  /** Register before the last snapshot. 'hold' stops removal. The caller closes source and any watch.fd. */
  watchRolloutWrites?: (source: number) => RolloutWriteWatch | 'hold' | null;
  /** Check once after unlink. Null means unobserved. A generation change can signal
   * a writable mapping even without a content edit. */
  rolloutMayHaveChanged?: (source: number, watch: RolloutWriteWatch) => boolean | null;
  /** Both descriptors remain caller-owned. False leaves any existing or unconfirmed copy in place. */
  restoreRemovedRollout?: (source: number, parent: number, name: string) => boolean;
  terminalInputMode?: (fd: number) => 0 | CanonicalMode | null;
  processBirth?: (pid: number) => string | null;
  /** Read-only Keychain metadata stamp (attributes only, never secret data). */
  keychainMetadataStamp?: (service: string) => string | null;
}
let loaded: VolumeAddon | null | undefined, failure: unknown;
// A damaged installation still works through slower checks, so say why they are used.
export function volumeAddonFailure() { volumeAddon(); return failure; }
export function volumeAddon() {
  if (loaded !== undefined) return loaded;
  try {
    const addon = createRequire(addonPath)(addonPath);
    if (typeof addon.directoryVolumeIdentity !== 'function') throw new Error('볼륨 식별 모듈의 형식을 확인하지 못했습니다.');
    loaded = addon as VolumeAddon;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'MODULE_NOT_FOUND' && code !== 'ERR_DLOPEN_FAILED') throw error;
    if (code === 'ERR_DLOPEN_FAILED') failure = error;
    loaded = null;
  }
  return loaded;
}
export function keychainMetadataStamp(service: string): string | null {
  try {
    return volumeAddon()?.keychainMetadataStamp?.(service) ?? null;
  } catch {
    return null;
  }
}
