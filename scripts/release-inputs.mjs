import { dependencyInventory, verifyPackagedDependencies } from './packaged-dependencies.mjs';
import { fileURLToPath } from 'node:url';
import { extractFile, statFile, uncache } from '@electron/asar';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, lstatSync, realpathSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join, isAbsolute, posix } from 'node:path';
import { tmpdir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { productInputs, productDigest } from './release-preflight.mjs';
export { productInputs, productDigest };
export { productPath } from './release-preflight.mjs';

export const requiredReleaseChecks = ['dependencies', 'security', 'security-fixtures', 'internal-operations', 'build', 'test', 'test:performance', 'test:release', 'test:public', 'test:ui', 'test:devices', 'source-ui-minimal-path', 'source-ui-broken-codex', 'source-native-offline', 'extracted-fixture-ui', 'extracted-ui-minimal-path', 'extracted-ui-broken-codex', 'extracted-fixture-devices', 'extracted-native-offline'];
export const volumeIdentityOutput = 'dist-electron/native/volume-identity.node';
const nativeOutput = path => path === volumeIdentityOutput || /^dist-electron\/native\/(?:cli-exec|terminal-files|file-publication)$/.test(path);
function releaseLock() {
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
  if (manifest.name !== 'swapdesk') throw new Error('Release dependency verification requires the SwapDesk package manifest');
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  if (![2, 3].includes(lock.lockfileVersion) || !lock.packages?.[''] || lock.packages[''].name !== manifest.name || lock.packages[''].version !== manifest.version) throw new Error('Release dependencies require the matching npm lockfile');
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    if (!isDeepStrictEqual(manifest[field] ?? {}, lock.packages[''][field] ?? {})) throw new Error(`Release ${field} differ from the npm lockfile`);
    for (const name of Object.keys(manifest[field] ?? {})) if (!lock.packages[`node_modules/${name}`]) throw new Error(`Missing declared release dependency in lockfile: ${name}`);
  }
  if (!manifest.devDependencies?.electron && !manifest.dependencies?.electron || typeof lock.packages['node_modules/electron']?.version !== 'string') throw new Error('SwapDesk release requires a locked Electron runtime');
  return lock;
}
function verifyElectronRuntime(executable, version) {
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  delete env.NODE_OPTIONS; delete env.NODE_PATH;
  let actual;
  try { actual = execFileSync(executable, ['-e', 'process.stdout.write(process.versions.electron || "")'], { env, encoding: 'utf8', timeout: 15_000, maxBuffer: 64 * 1024 }).trim(); }
  catch { throw new Error(`Cannot verify release Electron executable: ${executable}`); }
  if (actual !== version) throw new Error(`Release Electron runtime differs from lockfile: expected ${version}, found ${actual || 'non-Electron runtime'}`);
}
function verifyInstalledVersions(lock) {
  const accepts = (values, value) => !values || values.includes('any') || !values.includes(`!${value}`) && (!values.some(item => !item.startsWith('!')) || values.includes(value));
  for (const [path, expected] of Object.entries(lock.packages)) {
    if (!path) continue;
    if (!path.startsWith('node_modules/') || posix.normalize(path) !== path || expected.link || typeof expected.version !== 'string') throw new Error(`Unsupported release dependency lock entry: ${path}`);
    let installed;
    try { installed = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT' && expected.optional && (!accepts(expected.os, process.platform) || !accepts(expected.cpu, process.arch))) continue;
      throw new Error(`Missing or invalid installed release dependency: ${path}`);
    }
    if (installed.version !== expected.version) throw new Error(`Installed release dependency differs from lockfile: ${path}; expected ${expected.version}, found ${installed.version}`);
  }
}
export function verifyInstalledDependencies() {
  const lock = releaseLock();
  verifyInstalledVersions(lock);
  const path = readFileSync('node_modules/electron/path.txt', 'utf8').trim();
  if (!path || isAbsolute(path) || path.split(/[\\/]/).includes('..')) throw new Error('Invalid installed Electron executable path');
  verifyElectronRuntime(join(process.cwd(), 'node_modules/electron/dist', path), lock.packages['node_modules/electron'].version);
  return dependencyInventory(lock);
}
function nativePayload(bytes) {
  const directory = mkdtempSync(join(tmpdir(), 'swapdesk-native-payload-')), path = join(directory, 'helper');
  try {
    writeFileSync(path, bytes, { mode: 0o700 });
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', path], { stdio: 'pipe' });
    // The room for a removed signature stays in the segment size, so give both sides the same one first.
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--identifier', 'com.swapdesk.receipt', path], { stdio: 'pipe' });
    execFileSync('/usr/bin/codesign', ['--remove-signature', path], { stdio: 'pipe' });
    const payload = readFileSync(path);
    return { bytes: payload.length, sha256: createHash('sha256').update(payload).digest('hex') };
  } finally { rmSync(directory, { recursive: true, force: true }); }
}
export function outputInventory({ verifyNative = true } = {}) {
  const result = [];
  function walk(directory) { for (const name of readdirSync(directory).sort()) { const path = join(directory, name), stat = lstatSync(path); if (path === 'dist-electron/build-inputs.json') continue; if (stat.isDirectory()) walk(path); else { if (!stat.isFile()) throw new Error(`Build output must be regular: ${path}`); const bytes = readFileSync(path); result.push({ path, bytes: stat.size, sha256: createHash('sha256').update(bytes).digest('hex'), ...(verifyNative && nativeOutput(path) ? { nativePayload: nativePayload(bytes) } : {}) }); } } }
  for (const root of ['dist', 'dist-electron', 'resources/design']) walk(root);
  return result;
}
function assertVolumeIdentityOutput(receipt) {
  if (receipt.inputs.files?.includes('native/volume-identity.c') && !receipt.outputs.some(file => file.path === volumeIdentityOutput && file.nativePayload)) {
    throw new Error('Missing volume identity addon in build receipt');
  }
}
export function readPackagedBuildReceipt(archive) {
  uncache(archive);
  const receipt = JSON.parse(extractFile(archive, 'dist-electron/build-inputs.json').toString());
  assertVolumeIdentityOutput(receipt);
  if (receipt.outputs.some(file => file.path === volumeIdentityOutput)) {
    const unpacked = archive + '.unpacked', addon = join(unpacked, volumeIdentityOutput);
    if (!statFile(archive, volumeIdentityOutput, false).unpacked || realpathSync(addon) !== join(realpathSync(dirname(archive)), 'app.asar.unpacked', volumeIdentityOutput)) {
      throw new Error('Volume identity addon must be an unpacked file inside the selected app');
    }
  }
  return receipt;
}

export function captureBuildInputs() {
  const dependencies = verifyInstalledDependencies();
  const receipt = { schema: 1, dependencies, version: JSON.parse(readFileSync('package.json')).version, inputs: productInputs(), outputs: outputInventory() };
  assertVolumeIdentityOutput(receipt);
  writeFileSync('dist-electron/build-inputs.json', JSON.stringify(receipt, null, 2) + '\n');
  return receipt;
}
// Source launches may use freshly built, uncommitted edits. Compare the raw
// outputs here and reserve signature and runtime probes for build and release.
export function verifyDevelopmentBuild() {
  let lock;
  try {
    lock = releaseLock();
    verifyInstalledVersions(lock);
  } catch (error) {
    throw new Error(`Check dependencies in an independent checkout with npm ci, then run npm run build. ${error.message}`, { cause: error });
  }
  try {
    const receipt = JSON.parse(readFileSync('dist-electron/build-inputs.json', 'utf8'));
    assertVolumeIdentityOutput(receipt);
    if (receipt.schema !== 1 || receipt.version !== lock.packages[''].version || receipt.inputs?.digest !== productDigest()) throw new Error('Product inputs changed');
    const outputs = receipt.outputs.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 }));
    if (!isDeepStrictEqual(outputs, outputInventory({ verifyNative: false }))) throw new Error('Build outputs changed');
  } catch (error) {
    throw new Error(`Cannot use the local build. Rebuild with npm run build. ${error.message}`, { cause: error });
  }
}

export function verifyBuildInputs() {
  const dependencies = verifyInstalledDependencies();
  const receipt = JSON.parse(readFileSync('dist-electron/build-inputs.json', 'utf8')), current = productInputs({ requireClean: true });
  assertVolumeIdentityOutput({ ...receipt, inputs: current });
  if (receipt.schema !== 1 || !isDeepStrictEqual(receipt.dependencies, dependencies) || receipt.inputs.digest !== current.digest || JSON.stringify(receipt.outputs) !== JSON.stringify(outputInventory())) throw new Error('Built inputs or outputs changed; rebuild and verify before packaging');
  return { ...receipt, inputs: current };
}

export function verifyPackagedBuild(app, expected) {
  const resources = join(app, 'Contents/Resources'), archive = join(resources, 'app.asar');
  const receipt = readPackagedBuildReceipt(archive);
  if (receipt.schema !== 1 || !isDeepStrictEqual(receipt.dependencies, expected.dependencies) || receipt.version !== expected.version || receipt.inputs?.digest !== expected.inputs.digest || !isDeepStrictEqual(receipt.inputs.files, expected.inputs.files) || JSON.stringify(receipt.outputs) !== JSON.stringify(expected.outputs)) throw new Error('Packaged build receipt differs from verified production inputs');
  for (const file of expected.outputs) {
    if (!/^(dist\/|dist-electron\/|resources\/design\/)/.test(file.path) || file.path.split('/').includes('..')) throw new Error('Invalid production output path');
    const bytes = file.path.startsWith('resources/design/') ? readFileSync(join(resources, file.path.slice('resources/'.length))) : extractFile(archive, file.path);
    const matches = nativeOutput(file.path)
      ? file.nativePayload && JSON.stringify(nativePayload(bytes)) === JSON.stringify(file.nativePayload)
      : bytes.length === file.bytes && createHash('sha256').update(bytes).digest('hex') === file.sha256;
    if (!matches) throw new Error(`Packaged product output differs from the build: ${file.path}`);
  }
  if (expected.inputs.files?.includes('package-lock.json')) {
    if (expected.inputs.files.includes('LICENSE') && !extractFile(archive, 'LICENSE').equals(readFileSync('LICENSE'))) {
      throw new Error('Packaged license differs from the verified source');
    }
    const lock = releaseLock();
    verifyElectronRuntime(join(app, 'Contents/MacOS/SwapDesk'), lock.packages['node_modules/electron'].version);
    if (!isDeepStrictEqual(expected.dependencies, dependencyInventory(lock))) throw new Error('Installed runtime dependencies changed after the build');
    verifyPackagedDependencies(archive, expected.dependencies);
  }
  return receipt;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--capture')) captureBuildInputs();
  else if (process.argv.includes('--check-local')) verifyDevelopmentBuild();
}
