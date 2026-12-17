// Release startup runs before npm ci. Only Node built-ins are available here.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs';

export function clearReleaseOverrides(env) {
  for (const key of ['SWAPDESK_APP', 'SWAPDESK_UI_MAIN_ONLY', 'SWAPDESK_UI_MINIMAL_PATH', 'SWAPDESK_UI_BROKEN_CODEX',
    'SWAPDESK_RENDERER_CASE', 'SWAPDESK_RENDERER_BASELINE_ROOT', 'SWAPDESK_STRICTMODE_UI', 'SWAPDESK_TEST_ROOT',
    'SWAPDESK_TEST_UNDICI_PATH', 'SWAPDESK_DEV_URL', 'SWAPDESK_OWNED_UPDATE_URL']) delete env[key];
}

/**
 * @param {string[]} argv
 * @param {string} name
 * @returns {string | undefined}
 */
export function argument(argv, name) {
  const occurrences = argv.filter(value => value === name || value.startsWith(`${name}=`));
  if (occurrences.length > 1) throw new Error(`Duplicate ${name}`);
  if (!occurrences.length) return undefined;
  const flag = occurrences[0], value = flag === name ? argv[argv.indexOf(flag) + 1] : flag.slice(name.length + 1);
  if (!value || value.startsWith('--')) throw new Error(`${name} requires a value`);
  return value;
}

export function run(command, args, options = {}) { return new Promise((done, reject) => { const child = spawn(command, args, { stdio: 'inherit', ...options }); child.once('error', reject); child.once('close', code => code === 0 ? done() : reject(new Error(`${command} exited ${code}`))); }); }

// Hash large app binaries, ZIPs and disk images without retaining their bytes.
// Sequential reads also preserve the caller's offset when handed an open file.
let block;
export function fileDigest(input, algorithm = 'sha256', encoding = 'hex') {
  const own = typeof input !== 'number';
  const fd = own ? openSync(input, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) : input;
  try {
    const initial = fstatSync(fd);
    if (!initial.isFile()) throw new Error('Expected a regular release file');
    const hash = createHash(algorithm);
    block ??= Buffer.allocUnsafe(1024 * 1024);
    let position = 0;
    while (position < initial.size) {
      const bytes = readSync(fd, block, 0, Math.min(block.length, initial.size - position), position);
      if (!bytes) throw new Error('Release file truncated during validation');
      hash.update(block.subarray(0, bytes));
      position += bytes;
    }
    const after = fstatSync(fd);
    if (after.size !== initial.size || after.mtimeMs !== initial.mtimeMs || after.ctimeMs !== initial.ctimeMs) {
      throw new Error('Release file changed during validation');
    }
    return hash.digest(encoding);
  } finally { if (own) closeSync(fd); }
}

export const productPath = path => /^(electron\/|shared\/|src\/|native\/|ops\/|patches\/|resources\/|scripts\/|tests\/|\.env(?:\.[^/]*)?$|LICENSE$|index\.html$|electron-builder\.[^/]+$|\.(?:npmrc|nvmrc)$|package(?:-lock)?\.json$|tsconfig[^/]*\.json$|vite\.config\.|\.dev-os\/design\/)/.test(path);
const git = args => execFileSync('git', args, { encoding: 'utf8' });
export function productDigest(files) {
  const candidates = git(['ls-files', '--cached', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean).filter(productPath).sort();
  const hash = createHash('sha256');
  for (const file of candidates) {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile()) throw new Error(`Product input must be a regular file: ${file}`);
    files?.push(file);
    // Git preserves the executable bit, while group/other access depends on the checkout umask.
    const mode = stat.mode & 0o100 ? 0o755 : 0o644;
    hash.update(file + '\0' + mode + '\0');
    hash.update(readFileSync(file));
  }
  return hash.digest('hex');
}

export function productInputs({ requireClean = false } = {}) {
  const dirty = [...git(['diff', '--no-renames', '--name-only', 'HEAD', '-z']).split('\0'), ...git(['ls-files', '--others', '--exclude-standard', '-z']).split('\0')].filter(Boolean).filter(productPath);
  if (requireClean && dirty.length) throw new Error(`Commit product inputs before packaging: ${[...new Set(dirty)].join(', ')}`);
  const files = [];
  const digest = productDigest(files);
  return { commit: git(['rev-parse', 'HEAD']).trim(), digest, files, clean: dirty.length === 0 };
}
