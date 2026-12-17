import { closeSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const names = ['file-publication', 'terminal-files', 'cli-exec', 'volume-identity.node'];

function nodeHeaders() {
  const standard = resolve(dirname(realpathSync(process.execPath)), '..', 'include', 'node');
  if (existsSync(join(standard, 'node_api.h'))) return standard;
  // npm ci already built node-pty using the installed Electron headers.
  const gyp = JSON.parse(readFileSync('node_modules/node-pty/build/config.gypi', 'utf8').replace(/^#.*$/gm, ''));
  const electron = join(gyp.variables.nodedir, 'include', 'node');
  if (existsSync(join(electron, 'node_api.h'))) return electron;
  throw new Error('Cannot locate the Node-API headers used by the installed Node or Electron toolchain.');
}
function compile(staging) {
  const options = JSON.parse(readFileSync(resolve('electron/cli-option-values.json'), 'utf8'));
  const arrays = Object.entries(options).map(([key, values]) => `static const char *const ${key}Options[] = { ${values.map(value => JSON.stringify(value)).join(', ')}, NULL };`);
  writeFileSync(join(staging, 'cli-option-values.h'), arrays.join('\n'));
  for (const name of names) {
    const output = join(staging, name);
    const addon = name === 'volume-identity.node';
    const source = resolve('native', addon ? 'volume-identity.c' : `${name}.c`);
    const linker = addon ? ['-bundle', '-undefined', 'dynamic_lookup', '-Wl,-S', '-I', nodeHeaders()] : [];
    const frameworks = addon ? ['-framework', 'CoreFoundation', '-framework', 'Security'] : [];
    const result = spawnSync('/usr/bin/xcrun', ['clang', '-target', 'arm64-apple-macos13.0', '-std=c11', '-I', staging, '-O2', '-Wall', '-Wextra', '-Werror', '-Wno-deprecated-declarations', ...linker, source, ...frameworks, '-o', output], { stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`Native ${name} build failed (${result.status}).`);
    const info = statSync(output), magic = readFileSync(output).subarray(0, 4).toString('hex');
    if (!info.isFile() || info.size < 4 || !(info.mode & 0o111) || !['cffaedfe', 'feedfacf', 'cefaedfe', 'feedface', 'cafebabe', 'bebafeca'].includes(magic)) {
      throw new Error(`Native ${name} build did not produce an executable Mach-O file.`);
    }
    const architecture = spawnSync('/usr/bin/lipo', ['-archs', output], { encoding: 'utf8' });
    const target = spawnSync('/usr/bin/xcrun', ['vtool', '-show-build', output], { encoding: 'utf8' });
    if (architecture.status !== 0 || architecture.stdout.trim() !== 'arm64' || target.status !== 0 || !/\bminos 13\.0\b/.test(target.stdout)) {
      throw new Error(`Native ${name} must target arm64 and macOS 13.0.`);
    }
    const descriptor = openSync(output, 'r');
    try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
  }
}

export function buildNative(directory) {
  if (process.platform !== 'darwin') throw new Error('SwapDesk native publication requires macOS.');
  mkdirSync(directory, { recursive: true });
  const staging = mkdtempSync(join(directory, '.build-'));
  try {
    compile(staging);
    for (const name of names) renameSync(join(staging, name), join(directory, name));
    const descriptor = openSync(directory, 'r');
    try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
  } finally { rmSync(staging, { recursive: true, force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) buildNative(resolve('dist-electron/native'));
