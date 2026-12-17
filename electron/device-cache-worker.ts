import { parentPort, workerData } from 'node:worker_threads';
import { realpathSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { StateFileWriter } from './state-file';
import { deviceCacheSchema } from '../shared/devices';

const root = dirname(workerData.file), identity = statSync(root);
if (identity.dev !== workerData.dev || identity.ino !== workerData.ino || realpathSync(root) !== workerData.root) throw new Error('Device cache folder changed');
const writer = new StateFileWriter(workerData.file);
parentPort!.on('message', (value: unknown) => {
  try { const cache = deviceCacheSchema.parse(value); writer.write(JSON.stringify(cache)); parentPort!.postMessage({ ok: true }); }
  catch { parentPort!.postMessage({ ok: false }); }
});
