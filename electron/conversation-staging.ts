import { closeSync, constants, fstatSync, fsyncSync, linkSync, mkdirSync, lstatSync, openSync, writeSync } from 'node:fs';
import { cleanPinnedStagingFiles, discardStagingFile, sharedStagingLock, stagingId, syncStagingFolder } from './staging-files';
import { join } from 'node:path';
import { directoryIdentity, verifyDirectory, streamFileReference, type PublicationInput, type DirectoryIdentity } from './file-publication';

function pinConversationPayload(folder: DirectoryIdentity, name: string, descriptor: number) {
  const stat = fstatSync(descriptor, { bigint: true });
  const path = join(folder.path, name);
  const owner = join(folder.path, `${name}.${stat.ino}.owned`);
  verifyDirectory(folder);
  linkSync(path, owner);
  const pin = lstatSync(owner, { bigint: true });
  if (!pin.isFile() || pin.dev !== stat.dev || pin.ino !== stat.ino) throw new Error('대화 준비 파일이 변경되었습니다.');
  syncStagingFolder(folder.path);
  return { path, root: folder, dev: String(stat.dev), ino: String(stat.ino) };
}

export function cleanConversationStaging(root: DirectoryIdentity, id: string | undefined, kind: 'payload' | 'stage') {
  verifyDirectory(root);
  const path = kind === 'payload' ? join(root.path, '.swapdesk-conversation-payloads') : root.path;
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  const folder = directoryIdentity(path);
  if (folder.path !== path) throw new Error('대화 준비 파일 폴더가 변경되었습니다.');
  cleanPinnedStagingFiles(path, id, kind, () => { verifyDirectory(root); verifyDirectory(folder); });
}

type Payload = { path: string; root: DirectoryIdentity; dev: string; ino: string; size: number };
export function withConversationPayload<T>(root: DirectoryIdentity, job: string, request: string, input: PublicationInput, check: () => void, use: (payload: Payload) => T): T {
  if (!stagingId.test(job) || !stagingId.test(request)) throw new Error('대화 준비 작업을 확인할 수 없습니다.');
  verifyDirectory(root);
  const directory = join(root.path, '.swapdesk-conversation-payloads');
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const folder = directoryIdentity(directory);
  if (folder.path !== directory) throw new Error('대화 준비 파일 폴더가 변경됐습니다.');
  const name = `${job}-${request}.bin`;
  const fd = openSync(join(directory, name), sharedStagingLock | constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  let pinned = false;
  try {
    const payload = pinConversationPayload(folder, name, fd);
    pinned = true;
    const size = Buffer.isBuffer(input) ? input.length : input.size;
    let offset = 0;
    const append = (bytes: Buffer) => {
      check();
      for (let start = 0; start < bytes.length;) {
        const written = writeSync(fd, bytes, start, bytes.length - start, offset);
        if (!written) throw new Error('대화 준비 파일을 저장하지 못했습니다.');
        start += written; offset += written;
      }
    };
    if (Buffer.isBuffer(input)) append(input); else streamFileReference(input, { push: append });
    if (offset !== size) throw new Error('대화 준비 파일의 크기를 확인하지 못했습니다.');
    fsyncSync(fd);
    return use({ ...payload, size });
  } finally {
    try {
      if (!pinned) {
        const stat = fstatSync(fd, { bigint: true });
        discardStagingFile(directory, join(directory, name), stat.dev, stat.ino, () => { verifyDirectory(root); verifyDirectory(folder); });
      }
    } finally { closeSync(fd); }
    cleanConversationStaging(root, job, 'payload');
  }
}
