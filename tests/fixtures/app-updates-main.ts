import { app } from 'electron';
import { readFileSync, writeFileSync, appendFileSync, existsSync, renameSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { startApplication } from '../../electron/application';
import { AppUpdates, type UpdateTransport } from '../../electron/app-updates';

const root = process.env.SWAPDESK_TEST_ROOT;
if (!root || !isAbsolute(root) || app.isPackaged || !existsSync(join(root, '.updates-fixture-owned'))) throw new Error('Update fixture requires an explicit owned Electron test root');
const plan = () => JSON.parse(readFileSync(join(root, 'update-plan.json'), 'utf8')) as { mode: 'current' | 'available' | 'failure'; finish: boolean; downloadFailure?: boolean };
const record = (action: string) => appendFileSync(join(root, 'update-actions.jsonl'), JSON.stringify({ action }) + '\n');
const transport: UpdateTransport = {
  unavailableReason: null,
  async check() {
    record('check'); await new Promise(resolve => setTimeout(resolve, 120));
    const { mode } = plan();
    if (mode === 'failure') throw new Error('net::ERR_INTERNET_DISCONNECTED');
    return mode === 'available' ? { version: '0.3.6', notes: 'Test-only public release notes <script>window.fixtureLeak = true</script>' } : null;
  },
  download(progress) {
    record('download'); let reject!: (error: Error) => void; let timer: ReturnType<typeof setInterval>;
    const result = new Promise<void>((resolve, fail) => {
      reject = fail;
      timer = setInterval(() => {
        progress({ percent: 40, transferred: 40, total: 100, bytesPerSecond: 20 });
        const { finish, downloadFailure } = plan();
        if (finish || downloadFailure) {
          clearInterval(timer);
          if (downloadFailure) fail(new Error('Test-only failed download'));
          else resolve();
        }
      }, 40);
    });
    return { result, cancel: () => { record('cancel'); clearInterval(timer); reject(new Error('Test-only cancelled')); } };
  },
  install() {
    const state = JSON.parse(readFileSync(join(root, '.swapdesk/state.json'), 'utf8'));
    const next = join(root, 'update-install.tmp');
    writeFileSync(next, JSON.stringify({ settings: state.settings, sessions: state.sessions.map((session: { state: string }) => session.state) }));
    renameSync(next, join(root, 'update-install.json'));
    record('install'); setImmediate(() => app.quit());
  },
  onError() { return () => {}; },
};
startApplication({ updatesFactory: async () => new AppUpdates(app.getVersion(), transport) });
