import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { account } from '../helpers';
import { directoryIdentity, prepareFilePublication } from '../../electron/file-publication';
const home = process.argv[2], offset = BigInt(process.argv[3] ?? '100');
const data = join(home, '.swapdesk'), path = join(data, 'profile-roots.json');
const profile = account(home, { provider: 'claude', slug: 'reboot-login-independent', name: 'Reboot Claude', auth: 'signed-out', identity: null, email: null,
  schedule: { enabled: false, model: 'haiku', nextRunAt: null, lastRunAt: null, lastWindow: null, state: 'off' } });
mkdirSync(data, { recursive: true });
const root = directoryIdentity(profile.directory), oldDevice = String(BigInt(root.dev) + offset);
const registry = { version: 1, roots: { [profile.id]: { provider: profile.provider, slug: profile.slug, ...root, dev: oldDevice } } };
prepareFilePublication(data, path, Buffer.from(JSON.stringify(registry) + '\n'), null, [], undefined, 'config').publish();
const records = join(data, '.swapdesk-publications');
for (const name of readdirSync(records)) {
  const receiptPath = join(records, name), receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  receipt.version = 1;
  receipt.incoming = { dev: oldDevice, ino: receipt.incoming.ino, digest: createHash('sha256').update(readFileSync(path)).digest('hex') };
  writeFileSync(receiptPath, JSON.stringify(receipt) + '\n');
}
console.log(JSON.stringify(profile));
