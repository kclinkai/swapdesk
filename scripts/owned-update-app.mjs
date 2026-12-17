import { build } from 'esbuild';
import { mkdirSync, writeFileSync, readFileSync, readdirSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';

export async function ownedUpdateApp(root, fixture) {
  if (!['tests/fixtures/app-updates-main.ts', 'tests/fixtures/native-app-updates-main.ts'].includes(fixture)) throw new Error('Select an explicit owned updater fixture');
  const directory = join(root, 'fixture-app'), binaries = join(directory, 'dist-electron'); mkdirSync(binaries, { recursive: true });
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: 'swapdesk-owned-update-test', version: JSON.parse(readFileSync('package.json')).version, main: 'dist-electron/main.cjs' }));
  for (const name of ['dist', 'resources', 'node_modules']) symlinkSync(resolve(name), join(directory, name));
  for (const name of readdirSync('dist-electron').filter(name => !['main.cjs', 'main.cjs.map'].includes(name))) symlinkSync(resolve('dist-electron', name), join(binaries, name));
  await build({ entryPoints: [fixture], outfile: join(binaries, 'main.cjs'), bundle: true, platform: 'node', format: 'cjs', external: ['electron', 'electron-updater', 'node-pty'] });
  writeFileSync(join(root, '.updates-fixture-owned'), 'test-only'); return directory;
}
