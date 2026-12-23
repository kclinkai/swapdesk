import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const sha256 = contents => createHash('sha256').update(contents).digest('hex');

function applyPinnedPatch(source, patchName, original, corrected) {
  const contents = readFileSync(source);
  const current = sha256(contents);
  if (current === corrected) return;
  if (current !== original) throw new Error('Unexpected node-pty source: ' + basename(source));
  const staging = mkdtempSync(join(dirname(source), '.swapdesk-pty-'));
  try {
    const staged = join(staging, basename(source));
    writeFileSync(staged, contents, { mode: statSync(source).mode });
    execFileSync('/usr/bin/patch', ['-s', staged, fileURLToPath(new URL(patchName, import.meta.url))]);
    if (sha256(readFileSync(staged)) !== corrected) throw new Error('Unexpected patched node-pty file: ' + basename(source));
    renameSync(staged, source);
  } finally { rmSync(staging, { recursive: true, force: true }); }
}

if (process.platform === 'darwin') {
  const require = createRequire(resolve('package.json'));
  const manifest = require.resolve('node-pty/package.json');
  if (require(manifest).version !== '1.1.0') throw new Error('Verify the pinned node-pty patches before updating node-pty.');
  const root = dirname(manifest);
  // Backport the macOS descriptor cleanup from microsoft/node-pty#882 and #931.
  // Also keep the last output of a process while the app is too busy to read it.
  applyPinnedPatch(join(root, 'src/unix/pty.cc'), 'node-pty-1.1.0-darwin.patch',
    '5e1005d6bdcfbe97b486ee415419fe7adae99035047f07340fbad36419e0bae6',
    'ec3caae66835c0946378ac263a3fd1fe99f60df67b54028fe57261c2d044e147');
  // Darwin's linker debug map records absolute source and object paths in shipped binaries.
  applyPinnedPatch(join(root, 'binding.gyp'), 'node-pty-1.1.0-darwin-release.patch',
    '2e6fdfd713f8b3485dd4e2f4efe93bf5436a5ff4eec4deb45533b09b6932efff',
    'a04a1edf486113a310c65805cdb7a591ca1c1751acd4769eab0a34b4e8c60081');
}
