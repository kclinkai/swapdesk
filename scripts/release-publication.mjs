import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileDigest } from './release-preflight.mjs';
import { appInventory } from './update-contents.mjs';

const zipName = 'SwapDesk-mac-arm64.zip';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const appInventorySha256 = app => sha256(JSON.stringify(appInventory(app)));

// Hold an OS-released lock on the stable parent, including the initial empty delivery.
// The staging path becomes the exact previous generation in the same syscall.
export function exchangeDelivery(staging, output) {
  execFileSync('/usr/bin/python3', ['-c', `
import ctypes, fcntl, os, stat, sys
staging, output = sys.argv[1:]
parent = os.open(os.path.dirname(output), os.O_RDONLY | os.O_DIRECTORY)
fcntl.flock(parent, fcntl.LOCK_EX)
try:
    os.mkdir(output, 0o755)
except FileExistsError:
    pass
if not stat.S_ISDIR(os.lstat(output).st_mode):
    raise ValueError("Delivery must be a real directory")
os.chmod(staging, stat.S_IMODE(os.stat(output).st_mode))
if set(os.listdir(output)) - {"mac-arm64", "SwapDesk-mac-arm64.zip", ".DS_Store"}:
    raise ValueError("Delivery contains unrelated files")
platform = os.path.join(output, "mac-arm64")
if os.path.lexists(platform):
    if not stat.S_ISDIR(os.lstat(platform).st_mode) or set(os.listdir(platform)) - {"SwapDesk.app", ".DS_Store"}:
        raise ValueError("Delivery mac-arm64 contains unrelated files")
for rel in (".DS_Store", "mac-arm64/.DS_Store"):
    finder = os.path.join(output, rel)
    if os.path.lexists(finder):
        if not stat.S_ISREG(os.lstat(finder).st_mode):
            raise ValueError("Unexpected Finder metadata")
        os.link(finder, os.path.join(staging, rel))
libc = ctypes.CDLL(None, use_errno=True)
if libc.renamex_np(os.fsencode(staging), os.fsencode(output), 2) != 0:
    raise OSError(ctypes.get_errno(), os.strerror(ctypes.get_errno()))
os.fsync(parent)
`, staging, output], { stdio: 'pipe' });
}

export function publishRelease({ output, candidate, appDirectory, archive, exchange = exchangeDelivery }) {
  if (!archive || !appDirectory) throw new Error('Both validated app and ZIP are required for delivery');
  candidate = realpathSync(candidate);
  mkdirSync(dirname(resolve(output)), { recursive: true });
  output = join(realpathSync(dirname(resolve(output))), resolve(output).split(sep).at(-1));
  const outside = relative(output, candidate);
  if (!outside || !(outside === '..' || outside.startsWith('..' + sep))) throw new Error('Release staging must be outside the delivery directory');
  if (!lstatSync(appDirectory).isDirectory() || !lstatSync(archive).isFile()) throw new Error('Invalid delivery candidate');
  // Avoid copying a complete delivery when a conflicting file is already
  // present. The locked exchange repeats this check for concurrent changes.
  const selected = lstatSync(output, { throwIfNoEntry: false });
  if (selected) {
    if (!selected.isDirectory() || readdirSync(output).some(name => !['mac-arm64', zipName, '.DS_Store'].includes(name))) {
      throw new Error('Delivery requires a dedicated directory containing the app and ZIP');
    }
    const platform = join(output, 'mac-arm64'), existing = lstatSync(platform, { throwIfNoEntry: false });
    if (existing && (!existing.isDirectory() || readdirSync(platform).some(name => name !== 'SwapDesk.app' && name !== '.DS_Store'))) {
      throw new Error('Delivery mac-arm64 must contain only SwapDesk.app and Finder metadata');
    }
  }
  const manifest = JSON.parse(readFileSync(join(candidate, 'manifest.json'), 'utf8'));
  const sameVolume = lstatSync(candidate).dev === lstatSync(dirname(output)).dev;
  const staging = mkdtempSync(sameVolume ? join(candidate, 'previous-') : join(dirname(output), '.swapdesk-delivery-'));
  try {
    const app = join(staging, 'mac-arm64/SwapDesk.app');
    mkdirSync(dirname(app));
    execFileSync('/usr/bin/ditto', [join(appDirectory, 'SwapDesk.app'), app]);
    execFileSync('/usr/bin/ditto', [archive, join(staging, zipName)]);
    if (appInventorySha256(app) !== manifest.appInventorySha256 || fileDigest(join(staging, zipName)) !== manifest.archive?.sha256) {
      throw new Error('Staged app or archive differs from validated delivery');
    }
  } catch (error) { rmSync(staging, { recursive: true, force: true }); throw error; }
  // Even an interrupted caller may have completed the exchange. Keep both directories.
  try { exchange(staging, output); }
  catch (error) {
    if (String(error.stderr).includes('Delivery mac-arm64 contains unrelated files')) {
      throw new Error(`Delivery mac-arm64 must contain only SwapDesk.app and Finder metadata. Existing files preserved. Staging: ${staging}`, { cause: error });
    }
    throw new Error(`Delivery exchange failed; inspect both ${output} and ${staging}`, { cause: error });
  }
  return { app: join(output, 'mac-arm64/SwapDesk.app'), archive: join(output, zipName), backup: staging };
}
