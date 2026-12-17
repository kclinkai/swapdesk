import { app } from 'electron';
import electronUpdater, { CancellationToken, type AppUpdater } from 'electron-updater';
import { execFile } from 'node:child_process';
import { readFile, lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { load } from 'js-yaml';
import { DEVELOPER_ID_REQUIREMENT, developerSignatureVerified, githubUpdateConfigSchema } from './app-update-policy';
import type { AppUpdateView, UpdateUnavailableReason } from '../shared/app-updates';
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
  } catch { return 'verification-failed'; }
  return null;
}
export function nativeUpdateTransport(updater: AppUpdater, reason: UpdateUnavailableReason | null): UpdateTransport {
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  updater.autoRunAppAfterInstall = true;
  updater.allowPrerelease = false;
  updater.allowDowngrade = false;
  updater.logger = null;
  let selectedVersion: string | undefined, selectedArtifact: string | undefined, readyArtifact: string | undefined;
  updater.on('error', () => {});
  return {
    unavailableReason: reason,
    async check() {
      selectedVersion = selectedArtifact = undefined;
      const result = await updater.checkForUpdates();
      if (!result) throw new Error('Updater unavailable');
      if (!result.isUpdateAvailable) { selectedVersion = selectedArtifact = undefined; return null; }
      const info = result.updateInfo;
      if (typeof info.version !== 'string' || !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(info.version)) throw new Error('Invalid stable version');
      const notes = typeof info.releaseNotes === 'string' ? info.releaseNotes : Array.isArray(info.releaseNotes) ? info.releaseNotes.map(note => note.note).join('\n\n') : '';
      selectedVersion = info.version;
      selectedArtifact = JSON.stringify({ version: info.version, files: info.files, path: info.path, sha512: info.sha512, sha2: (info as typeof info & { sha2?: string }).sha2 });
      return { version: info.version, notes: notes.slice(0, 6000), artifactId: selectedArtifact };
    },
    download(progress, version) {
      if (!selectedArtifact || version && selectedVersion !== version) throw new Error('Update selection changed');
      const artifact = selectedArtifact; readyArtifact = undefined; let cancelled = false;
      const token = new CancellationToken();
      const listener = (value: NonNullable<AppUpdateView['progress']>) => {
        const finite = (number: number) => Number.isFinite(number) ? Math.max(0, number) : 0;
        progress({ percent: Math.min(100, finite(value.percent)), transferred: finite(value.transferred), total: finite(value.total), bytesPerSecond: finite(value.bytesPerSecond) });
      };
      updater.on('download-progress', listener);
      // On macOS this event means the ZIP is ready for the native verifier;
      // quitAndInstall starts that verifier only after SwapDesk drains its work.
      const result = updater.downloadUpdate(token).then(() => { if (!cancelled && selectedArtifact === artifact) readyArtifact = artifact; }).finally(() => updater.removeListener('download-progress', listener));
      return { result, cancel: () => { cancelled = true; readyArtifact = undefined; token.cancel(); } };
    },
    install: version => {
      if (!readyArtifact || readyArtifact !== selectedArtifact || version && version !== selectedVersion) throw new Error('Update artifact does not match the selected release');
      updater.quitAndInstall();
    },
    onError(callback) { updater.on('error', callback); return () => { updater.removeListener('error', callback); }; },
  };
}
export async function createNativeAppUpdates() {
  const reason = await unavailableReason();
  return new AppUpdates(app.getVersion(), nativeUpdateTransport(electronUpdater.autoUpdater, reason));
}
