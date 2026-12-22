import { explained } from './operation-error';
import { initialAppUpdate, updateUnavailableMessages, type AppUpdateView, type UpdateBlocker, type UpdateUnavailableReason } from '../shared/app-updates';

export type UpdateInfo = { version: string; notes: string; artifactId?: string };
export interface UpdateDownload {
  result: Promise<void>;
  cancel(): void;
}
export interface UpdateTransport {
  unavailableReason: UpdateUnavailableReason | null;
  check(): Promise<UpdateInfo | null>;
  download(progress: (value: NonNullable<AppUpdateView['progress']>) => void, version?: string): UpdateDownload;
  install(version?: string): void;
  onError(callback: (error: unknown) => void): () => void;
}
export interface AppUpdatesPort {
  snapshot(blockers: UpdateBlocker[]): AppUpdateView;
  subscribe(listener: () => void): () => void;
  preferences(value: { automaticUpdateChecks: boolean; autoDownloadUpdates: boolean }): void;
  start(): void;
  check(): Promise<void>;
  download(): Promise<void>;
  cancel(): Promise<void>;
  prepareInstall(blockers: UpdateBlocker[]): void;
  install(): void;
  close(): void;
}

// Updater messages can quote signed addresses and response headers. Codes identify the failure without them.
function failureCode(error: unknown) {
  const { code, domain } = (error ?? {}) as { code?: unknown; domain?: unknown };
  if (typeof code === 'string' && /^[A-Z0-9_]+$/.test(code)) return code;
  if (typeof code === 'number' && typeof domain === 'string' && /^[A-Za-z0-9.]+$/.test(domain)) return `${domain} ${code}`;
  return /net::ERR_[A-Z0-9_]+/.exec(String((error as Error | undefined)?.message))?.[0];
}
const because = (message: string, error: unknown) => explained(message, failureCode(error)).message;
const offline = (error: unknown) => /^(?:net::ERR_\w+|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|ENETDOWN|ETIMEDOUT)$/.test(failureCode(error) ?? '');

export class AppUpdates implements AppUpdatesPort {
  private value: AppUpdateView;
  private listeners = new Set<() => void>();
  private checkFlight?: Promise<void>;
  private downloadFlight?: Promise<void>;
  private activeDownload?: UpdateDownload;
  private timer?: ReturnType<typeof setTimeout>;
  private started = false;
  private closed = false;
  private checkingEnabled = true;
  private autoDownload = true;
  private release?: UpdateInfo;
  private artifact?: UpdateInfo;
  private removeErrorListener: () => void;
  constructor(currentVersion: string, private transport: UpdateTransport, private interval = 6 * 60 * 60 * 1000) {
    this.value = initialAppUpdate(currentVersion, transport.unavailableReason);
    this.removeErrorListener = transport.onError(error => {
      if (this.closed || this.checkFlight || this.downloadFlight) return;
      this.artifact = undefined;
      this.publish({ artifactVersion: null, status: 'error', error: because('업데이트를 준비하지 못했습니다. 다시 확인하세요.', error), progress: null });
    });
  }
  snapshot(blockers: UpdateBlocker[] = []): AppUpdateView {
    return structuredClone({ ...this.value, blockers, canInstall: this.value.enabled && this.value.status === 'ready' && this.value.version !== null && this.value.artifactVersion === this.value.version && !blockers.length });
  }
  subscribe(listener: () => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private publish(value: Partial<AppUpdateView>) {
    this.value = { ...this.value, ...value };
    if (!this.closed) for (const listener of this.listeners) listener();
  }
  private assertEnabled() {
    if (this.closed) throw new Error('앱이 종료 중입니다.');
    if (this.value.unavailableReason) throw new Error(updateUnavailableMessages[this.value.unavailableReason]);
    if (this.value.status === 'installing') throw new Error('업데이트 설치를 준비 중입니다.');
  }
  preferences(value: { automaticUpdateChecks: boolean; autoDownloadUpdates: boolean }) {
    const resume = !this.checkingEnabled && value.automaticUpdateChecks;
    const startDownload = !this.autoDownload && value.autoDownloadUpdates;
    this.checkingEnabled = value.automaticUpdateChecks; this.autoDownload = value.autoDownloadUpdates;
    if (this.started) {
      this.schedule();
      if (resume) void this.check().catch(() => {});
      if (startDownload && this.value.status === 'available') void this.download().catch(() => {});
    }
  }
  start() {
    if (this.started || this.closed || !this.value.enabled) return;
    this.started = true;
    if (this.checkingEnabled) void this.check().catch(() => {});
    this.schedule();
  }
  private schedule() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.started || this.closed || !this.value.enabled || !this.checkingEnabled) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.check().catch(() => {}).finally(() => this.schedule());
    }, this.interval);
    this.timer.unref?.();
  }
  check(): Promise<void> {
    try { this.assertEnabled(); } catch (error) { return Promise.reject(error); }
    if (this.checkFlight) return this.checkFlight;
    if (this.downloadFlight) return Promise.resolve();
    this.publish({ status: 'checking', error: null });
    const flight = Promise.resolve().then(async () => {
      try {
        const info = await this.transport.check();
        if (this.closed) return;
        this.release = info ?? undefined;
        this.publish({ status: info ? this.artifact?.version === info.version && this.artifact.artifactId === info.artifactId ? 'ready' : 'available' : 'current', version: info?.version ?? null, notes: info?.notes ?? '', checkedAt: Date.now(), progress: null });
      } catch (error) {
        this.release = undefined;
        if (!this.closed) this.publish({ status: 'error', version: null, notes: '', error: because(offline(error)
          ? '업데이트를 확인하지 못했습니다. 인터넷 연결을 확인한 뒤 다시 시도하세요.' : '업데이트 정보를 읽지 못했습니다. 잠시 후 다시 시도하세요.', error) });
      }
    }).finally(() => {
      if (this.checkFlight === flight) this.checkFlight = undefined;
      if (!this.closed && this.autoDownload && this.value.status === 'available') void this.download().catch(() => {});
    });
    this.checkFlight = flight; return flight;
  }
  download(): Promise<void> {
    try { this.assertEnabled(); } catch (error) { return Promise.reject(error); }
    if (this.downloadFlight) return this.downloadFlight;
    if (this.checkFlight) return this.checkFlight.then(() => this.download());
    if (this.value.status === 'ready') return Promise.resolve();
    if (!this.release) return Promise.reject(new Error('먼저 새 업데이트를 확인하세요.'));
    const release = this.release;
    this.artifact = undefined;
    let cancelled = false;
    this.publish({ status: 'downloading', artifactVersion: null, error: null, progress: { percent: 0, transferred: 0, total: 0, bytesPerSecond: 0 } });
    const flight = Promise.resolve().then(async () => {
      try {
        const download = this.transport.download(progress => {
          if (!this.closed && this.value.status === 'downloading') this.publish({ progress });
        }, release.version);
        this.activeDownload = { result: download.result, cancel: () => { cancelled = true; download.cancel(); } };
        if (this.closed) this.activeDownload.cancel();
        await download.result;
        if (!this.closed) {
          if (!cancelled) this.artifact = release;
          this.publish({ status: cancelled ? 'available' : 'ready', artifactVersion: cancelled ? null : release.version, progress: null, error: null });
        }
      } catch (error) {
        if (!this.closed) this.publish({ status: cancelled ? 'available' : 'error', progress: null, error: cancelled ? null : because(
          (error as NodeJS.ErrnoException | undefined)?.code === 'ERR_CHECKSUM_MISMATCH' ? '내려받은 업데이트가 배포본과 다릅니다. 다시 다운로드하세요.'
            : '업데이트를 다운로드하지 못했습니다. 연결 또는 저장 공간을 확인한 뒤 다시 시도하세요.', error) });
      }
    }).finally(() => {
      if (this.downloadFlight === flight) this.downloadFlight = undefined;
      this.activeDownload = undefined;
    });
    this.downloadFlight = flight; return flight;
  }
  async cancel() {
    this.assertEnabled();
    // Wait for the transport to release its file before another download can start.
    await Promise.resolve();
    this.activeDownload?.cancel();
    await this.downloadFlight;
  }
  prepareInstall(blockers: UpdateBlocker[]) {
    this.assertEnabled();
    if (!this.snapshot(blockers).canInstall) throw new Error(blockers.length ? '진행 중인 작업 또는 복구를 완료한 뒤 업데이트하세요.' : '다운로드가 완료된 업데이트가 없습니다.');
    this.publish({ status: 'installing', error: null });
    if (this.timer) clearTimeout(this.timer);
  }
  install() {
    if (this.closed || this.value.status !== 'installing') throw new Error('업데이트 설치 준비를 먼저 완료하세요.');
    this.transport.install(this.value.artifactVersion ?? undefined);
  }
  close() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.activeDownload?.cancel();
    this.removeErrorListener(); this.listeners.clear();
  }
}
