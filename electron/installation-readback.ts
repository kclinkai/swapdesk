import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function installationNonce(args: string[]) {
  const requests = args.filter(arg => arg.startsWith('--swapdesk-startup-check='));
  if (requests.length === 1) return /^--swapdesk-startup-check=([a-f0-9]{32})$/.exec(requests[0])?.[1];
}

// Electron otherwise forwards the one-use installer request to a user restart.
export function userRelaunchOptions(argv: string[]) {
  const nonce = installationNonce(argv);
  return nonce ? { args: argv.slice(1).filter(arg => arg !== '--swapdesk-startup-check=' + nonce) } : {};
}

// Only the local installer requests a receipt. The first main-frame snapshot
// and main initialization can finish in either order.
export function installationReadback(args: string[], directory: string, version: string) {
  const nonce = installationNonce(args);
  if (!nonce) return;
  let initialized = false, observed = false, finished = false;
  return (phase: 'initialized' | 'snapshot' | 'failed') => {
    if (finished) return;
    if (phase === 'failed') { finished = true; return; }
    if (phase === 'snapshot') observed = true;
    if (phase === 'initialized') initialized = true;
    if (!observed || !initialized) return;
    finished = true;
    const receipt = { nonce, pid: process.pid, version };
    try {
      writeFileSync(join(directory, `.startup-${nonce}.json`), JSON.stringify(receipt), { flag: 'wx', mode: 0o600 });
    } catch {
      // The installation check times out without changing normal application startup.
      console.error('SwapDesk could not record installation startup readiness.');
    }
  };
}
