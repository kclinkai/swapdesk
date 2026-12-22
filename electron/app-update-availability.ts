import { app } from 'electron';
import { execFile } from 'node:child_process';
import { readFile, lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { load } from 'js-yaml';
import { DEVELOPER_ID_REQUIREMENT, developerSignatureVerified, githubUpdateConfigSchema } from './app-update-policy';
import type { UpdateUnavailableReason } from '../shared/app-updates';
import { AppUpdates, type UpdateTransport } from './app-updates';

const execute = promisify(execFile);
async function unavailableReason(): Promise<UpdateUnavailableReason | null> {
  if (process.platform !== 'darwin') return 'unsupported';
  if (!app.isPackaged) return 'development';
  const file = join(process.resourcesPath, 'app-update.yml');
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16_384) return 'invalid-config';
    if (!githubUpdateConfigSchema.safeParse(load(await readFile(file, 'utf8'))).success) return 'invalid-config';
  } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'unconfigured' : 'invalid-config'; }
  const bundle = dirname(dirname(dirname(process.execPath)));
  if (!bundle.endsWith('.app')) return 'verification-failed';
  try {
    const metadata = await execute('/usr/bin/codesign', ['--display', '--verbose=4', bundle], { timeout: 15_000, maxBuffer: 128 * 1024 });
    if (!developerSignatureVerified(metadata.stderr + metadata.stdout)) return 'unsigned';
    await execute('/usr/bin/codesign', ['--verify', '--deep', '--strict', '-R', DEVELOPER_ID_REQUIREMENT, bundle], { timeout: 30_000, maxBuffer: 128 * 1024 });
  } catch (error) { return typeof (error as { code?: unknown }).code === 'number' ? 'verification-failed' : 'verification-incomplete'; }
  return null;
}
function unavailableTransport(reason: UpdateUnavailableReason): UpdateTransport {
  const refuse = () => { throw new Error('Updater unavailable'); };
  return { unavailableReason: reason, check: async () => refuse(), download: refuse, install: refuse, onError: () => () => {} };
}
export async function createNativeAppUpdates() {
  const reason = await unavailableReason();
  if (reason) return new AppUpdates(app.getVersion(), unavailableTransport(reason));
  // The updater module takes about 3 MB, so only a build that can update loads it.
  const { nativeUpdater, nativeUpdateTransport } = await import('./native-app-updates');
  return new AppUpdates(app.getVersion(), nativeUpdateTransport(nativeUpdater()));
}
