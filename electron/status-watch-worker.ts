import { watch } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';

const parent = parentPort!;
const watcher = watch(workerData, { recursive: true }, (_event, name) => {
  try { parent.postMessage(name || null); } catch { /* Parent port closed. */ }
});
const closeWatcher = () => {
  try { watcher.close(); } catch { /* Best-effort watcher cleanup. */ }
};
watcher.on('error', () => {
  closeWatcher();
  try { parent.close(); } catch { /* Best-effort port cleanup. */ }
});
parent.once('close', closeWatcher);
parent.postMessage(true);
