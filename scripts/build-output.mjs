import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

// Terminal shims treat a missing launcher as a request to use the original CLI.
// Keep the previous helpers and launcher visible until the whole directory is ready.
export async function publishElectronBuild(output, compile) {
  output = resolve(output);
  mkdirSync(output, { recursive: true });
  const previous = lstatSync(output, { bigint: true });
  if (!previous.isDirectory()) throw new Error('Build output must be a local directory');
  const staging = mkdtempSync(join(dirname(output), '.dist-electron-'));
  const next = lstatSync(staging, { bigint: true });
  let discard = next;
  try {
    await compile(staging);
    execFileSync('/usr/bin/python3', ['-I', '-c', `
import ctypes, fcntl, os, stat, sys
output, old_dev, old_ino, staging, new_dev, new_ino = sys.argv[1:]
parent = os.open(os.path.dirname(output), os.O_RDONLY | os.O_DIRECTORY)
fcntl.flock(parent, fcntl.LOCK_EX)
def check(path, dev, ino):
    current = os.lstat(path)
    if not stat.S_ISDIR(current.st_mode) or (current.st_dev, current.st_ino) != (int(dev), int(ino)):
        raise ValueError("Build directory changed: " + path)
    return current
check(staging, new_dev, new_ino)
previous = check(output, old_dev, old_ino)
os.chmod(staging, stat.S_IMODE(previous.st_mode))
if ctypes.CDLL(None, use_errno=True).renamex_np(os.fsencode(staging), os.fsencode(output), 2) != 0:
    raise OSError(ctypes.get_errno(), os.strerror(ctypes.get_errno()))
os.fsync(parent)
`, output, String(previous.dev), String(previous.ino), staging, String(next.dev), String(next.ino)], { stdio: 'pipe' });
    discard = previous;
  } finally {
    // A post-swap error or a replaced directory must not delete an unconfirmed generation.
    const current = lstatSync(staging, { bigint: true, throwIfNoEntry: false });
    if (current?.dev === discard.dev && current.ino === discard.ino) rmSync(staging, { recursive: true, force: true });
  }
}
