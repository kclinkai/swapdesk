import electronUpdater, { CancellationToken, type AppUpdater } from 'electron-updater';
import type { AppUpdateView } from '../shared/app-updates';
import type { UpdateTransport } from './app-updates';

export const nativeUpdater = () => electronUpdater.autoUpdater;
export function nativeUpdateTransport(updater: AppUpdater): UpdateTransport {
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  updater.autoRunAppAfterInstall = true;
  updater.allowPrerelease = false;
  updater.allowDowngrade = false;
  updater.logger = null;
  let selectedVersion: string | undefined, selectedArtifact: string | undefined, readyArtifact: string | undefined;
  updater.on('error', () => {});
  return {
    unavailableReason: null,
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
