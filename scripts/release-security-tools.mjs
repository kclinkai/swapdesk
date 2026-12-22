import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { createRequire } from 'node:module';
import { delimiter, dirname, join, relative } from 'node:path';

const releaseNpm = { name: 'npm', version: '12.2.3', sha512: 'ovmNRRe76Jvcp1E6iOePQ6H9Zr4XMOrqgfaeGNhtRvP3XSl2Lo/a9C1N5/jRlLLrsqCem/omgGdZHpZ5a6yn1Q==' };
// Patched releases that keep the interface npm's own bundled copies use.
const bundledReplacements = [
  { name: 'glob', version: '13.0.7', sha512: 'wfsFgXQ8A3SEI9XGf7Nl3Y9l7ffSrGh7SUCT7vU/2CzYPep9kjxAn1S40F9OPKxAMGCVl7HtNlJhrCJUeUq83g==' },
  { name: 'tar', version: '7.5.24', sha512: 'to/OxuCk5DeVONcjjODT7aeoRq5NIPPlfPc0tNML+wLlnf6u5BcJz97Uukv3pT3jzorkFhUevylkAiBr+ZmV2w==' },
];

async function registryArchive({ name, version, sha512 }) {
  const hash = bytes => createHash('sha512').update(bytes).digest('base64');
  const hex = Buffer.from(sha512, 'base64').toString('hex');
  const cache = process.env.npm_config_cache || process.env.NPM_CONFIG_CACHE || join(homedir(), '.npm');
  try {
    const cached = readFileSync(join(cache, '_cacache/content-v2/sha512', hex.slice(0, 2), hex.slice(2, 4), hex.slice(4)));
    if (hash(cached) === sha512) return cached;
  } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR' && error.code !== 'EACCES') throw error; }
  const response = await fetch(`https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Cannot download release tool ${name}@${version}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (hash(bytes) !== sha512) throw new Error(`Release tool integrity mismatch: ${name}@${version}`);
  return bytes;
}

export async function prepareReleaseNpm(directory) {
  if (JSON.parse(readFileSync('package.json', 'utf8')).packageManager !== 'npm@' + releaseNpm.version) {
    throw new Error('The release npm archive must match package.json packageManager');
  }
  const npmRoot = join(directory, 'npm'), bin = join(directory, 'bin');
  const [npmBytes, ...replacementBytes] = await Promise.all([releaseNpm, ...bundledReplacements].map(registryArchive));
  const extract = (bytes, destination) => {
    mkdirSync(destination);
    execFileSync('/usr/bin/tar', ['-xz', '-f', '-', '--strip-components', '1', '-C', destination], { input: bytes });
  };
  extract(npmBytes, npmRoot);
  for (const [index, { name }] of bundledReplacements.entries()) {
    const bundled = join(npmRoot, 'node_modules', name);
    rmSync(bundled, { recursive: true });
    extract(replacementBytes[index], bundled);
  }
  mkdirSync(bin);
  for (const name of ['npm', 'npx']) symlinkSync(join(npmRoot, 'bin', name + '-cli.js'), join(bin, name));
  return bin;
}

function filesUnder(root, suffix) {
  const files = [];
  for (const entry of readdirSync(root, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && entry.name.endsWith(suffix)) files.push(join(entry.parentPath, entry.name));
  }
  return files;
}

export function installedNpmPackage() {
  for (const directory of process.env.PATH.split(delimiter)) {
    const executable = join(directory, 'npm');
    try { accessSync(executable, constants.X_OK); } catch { continue; }
    const path = realpathSync(executable), root = dirname(dirname(path));
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    if (manifest.name !== 'npm' || realpathSync(join(root, manifest.bin.npm)) !== path) break;
    return { root, version: manifest.version };
  }
  throw new Error('Cannot identify the npm CLI package selected on PATH');
}

export function bundledToolPackages() {
  const list = [], seen = new Set(), files = {};
  function add(asset, name, version) {
    const key = asset + ':' + name + '@' + version;
    if (!seen.has(key)) list.push({ asset, name, version, development: true });
    seen.add(key);
  }
  const licenses = [...filesUnder('node_modules/playwright', '.LICENSE'), ...filesUnder('node_modules/playwright-core', '.LICENSE')];
  files.playwright = licenses;
  for (const file of licenses) {
    for (const [, name, version] of readFileSync(file, 'utf8').matchAll(/^- (@?[^ @]+(?:\/[^ @]+)?)@(\d[^ \n]+) /gm)) add('playwright-bundle', name, version);
  }
  const chunks = filesUnder('node_modules/vite/dist/node/chunks', '.js');
  files.vite = chunks;
  for (const file of chunks) {
    for (const [, name, version] of readFileSync(file, 'utf8').matchAll(/\/\.pnpm\/((?:@[\w.-]+\+)?[\w.-]+)@(\d+\.\d+\.\d+(?:-[^_( /\\]+)?)/g)) add('vite-bundle', name.replace('+', '/'), version);
  }
  const npm = installedNpmPackage();
  for (const file of filesUnder(join(npm.root, 'node_modules'), 'package.json')) {
    if (!/\/node_modules\/(?:@[^/]+\/)?[^/]+\/package\.json$/.test(file)) continue;
    const manifest = JSON.parse(readFileSync(file, 'utf8'));
    if (manifest.name && manifest.version) add('host-npm', manifest.name, manifest.version);
  }
  for (const [asset, anchor] of [['playwright-bundle', 'fast-uri'], ['vite-bundle', 'postcss-selector-parser'], ['host-npm', 'minimatch']]) {
    if (!list.some(pkg => pkg.asset === asset && pkg.name === anchor)) throw new Error('Incomplete package inventory for ' + asset);
  }
  const npmRequire = createRequire(join(npm.root, 'package.json'));
  const globEntry = npmRequire.resolve('glob');
  const glob = JSON.parse(readFileSync(npmRequire.resolve('glob/package.json'), 'utf8'));
  return { list, npm: npm.version, npmGlob: { version: glob.version, entry: relative(npm.root, globEntry),
    entrySha256: createHash('sha256').update(readFileSync(globEntry)).digest('hex') }, files };
}
