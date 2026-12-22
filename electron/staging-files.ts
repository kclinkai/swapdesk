import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readdirSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';

// Darwin open(2) record locks are not exported by Node's fs.constants.
export const sharedStagingLock = 0x10; // O_SHLOCK
export const exclusiveStagingLock = 0x20; // O_EXLOCK
const uuid = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}';
export const stagingId = new RegExp(`^${uuid}$`);

export function syncStagingFolder(directory: string) {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
/**
 * Opens bytes as the standard input of a native tool. The caller closes the descriptor.
 * Node's own pipe is a socket. macOS can lose the end of a socket's input just as the tool starts to wait for it,
 * and the tool then never returns. The contents can hold credentials, so the name is gone before they are written.
 */
export function openStandardInput(directory: string, bytes: Buffer) {
  const path = join(directory, `.swapdesk-input-${randomUUID()}`);
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    unlinkSync(path);
    // Positional writes leave the descriptor at byte zero for the tool.
    for (let offset = 0; offset < bytes.length;) offset += writeSync(fd, bytes, offset, bytes.length - offset, offset);
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}
function matchesStagingFile(path: string, dev: bigint, ino: bigint) {
  const observed = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return observed?.isFile() && observed.dev === dev && observed.ino === ino;
}
// Isolate the name before unlinking. An entry replaced during inspection must survive.
const isolatedName = new RegExp(`^\\.discard-${uuid}-(.+)$`);
export function discardStagingFile(directory: string, path: string, dev: bigint, ino: bigint, verify: () => void) {
  verify();
  if (!matchesStagingFile(path, dev, ino)) return;
  const name = basename(path);
  if (isolatedName.test(name)) { unlinkSync(path); return; }
  const isolated = join(directory, `.discard-${randomUUID()}-${name}`);
  renameSync(path, isolated);
  const held = lstatSync(isolated, { bigint: true });
  if (held.isFile() && held.dev === dev && held.ino === ino) { unlinkSync(isolated); return; }
  try { linkSync(isolated, path); } catch { /* Keep both entries when a new file owns the original name. */ }
  throw new Error(`대화 준비 파일이 변경되었습니다. 보존된 파일: ${isolated}`);
}

export function cleanPinnedStagingFiles(path: string, id: string | undefined, kind: 'payload' | 'stage', verify: () => void) {
  if (id !== undefined && !stagingId.test(id)) throw new Error('대화 준비 작업을 확인할 수 없습니다.');
  verify();
  const names = readdirSync(path);
  const isolated = new Map<string, string[]>();
  for (const name of names) {
    const claimed = isolatedName.exec(name);
    if (claimed) isolated.set(claimed[1], [...(isolated.get(claimed[1]) ?? []), name]);
  }
  for (const owner of names) {
    const receiptName = isolatedName.exec(owner)?.[1] ?? owner;
    const match = kind === 'payload'
      ? /^(([a-f0-9-]{36})-([a-f0-9-]{36})\.bin)\.(\d+)\.owned$/.exec(receiptName)
      : /^(\.swapdesk-draft-([a-f0-9-]{36}))\.(\d+)\.owned$/.exec(receiptName);
    if (!match || !stagingId.test(match[2]) || id && match[2] !== id || kind === 'payload' && !stagingId.test(match[3])) continue;
    const name = match[1], ino = BigInt(match[match.length - 1]);
    const anchor = join(path, owner);
    if (!lstatSync(anchor, { throwIfNoEntry: false })?.isFile()) continue;
    let descriptor: number;
    try { descriptor = openSync(anchor, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | exclusiveStagingLock); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EWOULDBLOCK' || code === 'EAGAIN') {
        if (kind === 'stage' && id) throw new Error('대화 파일 게시 도구가 실행 중입니다.');
        continue;
      }
      if (code === 'ENOENT' || code === 'ELOOP') continue;
      throw error;
    }
    try {
      const pin = fstatSync(descriptor, { bigint: true });
      if (!pin.isFile() || pin.ino !== ino || pin.uid !== BigInt(process.getuid!()) || (pin.mode & 0o777n) !== 0o600n) continue;
      const candidates = [name, ...(isolated.get(name) ?? [])].map(candidate => join(path, candidate));
      // Without a journal, require a second matching link even if cleanup already isolated the draft.
      if (kind === 'stage' && !id && (pin.nlink < 2n || !candidates.some(candidate => matchesStagingFile(candidate, pin.dev, ino)))) continue;
      verify();
      for (const candidate of candidates) discardStagingFile(path, candidate, pin.dev, ino, verify);
      discardStagingFile(path, anchor, pin.dev, ino, verify);
      syncStagingFolder(path);
    } finally { closeSync(descriptor); }
  }
  verify();
}
