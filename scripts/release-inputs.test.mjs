import { finished } from 'node:stream/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, mkdtempSync, mkdirSync, cpSync, openSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearReleaseOverrides, productInputs, productDigest, fileDigest } from './release-preflight.mjs';
import { captureBuildInputs, verifyDevelopmentBuild, verifyBuildInputs, outputInventory, verifyPackagedBuild } from './release-inputs.mjs';
import { publishElectronBuild } from './build-output.mjs';
function releaseDependencyFixture(root) {
  const manifest = { name: 'swapdesk', version: '1.2.3', dependencies: { 'owned-lib': '2.0.0' }, devDependencies: { electron: '44.9.3' } };
  const lock = { lockfileVersion: 3, packages: { '': manifest, 'node_modules/owned-lib': { version: '2.0.0' }, 'node_modules/electron': { version: '44.9.3', dev: true }, 'node_modules/owned-lib/node_modules/transitive': { version: '3.0.0' }, 'node_modules/foreign-optional': { version: '4.0.0', optional: true, os: [process.platform === 'darwin' ? 'linux' : 'darwin'] } } };
  const installed = (path, version) => { mkdirSync(join(root, path), { recursive: true }); writeFileSync(join(root, path, 'package.json'), JSON.stringify({ version })); };
  const runtime = (path, version) => { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), `#!/bin/sh\n[ "$ELECTRON_RUN_AS_NODE" = 1 ] || exit 90\nprintf '%s' '${version}'\n`, { mode: 0o700 }); };
  const saveLock = () => writeFileSync(join(root, 'package-lock.json'), JSON.stringify(lock));
  writeFileSync(join(root, 'package.json'), JSON.stringify(manifest)); saveLock();
  for (const [path, value] of Object.entries(lock.packages)) if (path && !value.optional) installed(path, value.version);
  writeFileSync(join(root, 'node_modules/electron/path.txt'), 'owned-electron'); runtime('node_modules/electron/dist/owned-electron', '44.9.3');
  return { manifest, lock, installed, runtime, saveLock };
}
test('release hashing streams full and partial blocks and leaves borrowed file descriptors untouched', async t => {
  const { createHash } = await import('node:crypto');
  const { openSync, closeSync, readSync } = await import('node:fs');
  const root = mkdtempSync(join(tmpdir(), 'swapdesk-digest-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'test.zip'), bytes = Buffer.alloc(2 * 1024 * 1024 + 3, 81);
  bytes[1] = 2; bytes[bytes.length - 1] = 32;
  writeFileSync(file, bytes);
  assert.equal(fileDigest(file), createHash('sha256').update(bytes).digest('hex'));
  const fd = openSync(file, 'r'), one = Buffer.alloc(1);
  try {
    readSync(fd, one, 0, 1, null);
    assert.equal(fileDigest(fd, 'sha512', 'base64'), createHash('sha512').update(bytes).digest('base64'));
    readSync(fd, one, 0, 1, null);
    assert.equal(one[0], 2);
  } finally { closeSync(fd); }
});

test('release clears local UI overrides but keeps authorized release settings', () => {
  const env = { SWAPDESK_RENDERER_BASELINE_ROOT: 'old', SWAPDESK_RENDERER_CASE: 'login-input', SWAPDESK_STRICTMODE_UI: '1',
    SWAPDESK_UI_MAIN_ONLY: '1', SWAPDESK_DEV_URL: 'local', SWAPDESK_APP: 'other', SWAPDESK_CANONICAL_GIT_URL: 'approved' };
  clearReleaseOverrides(env);
  assert.deepEqual(env, { SWAPDESK_CANONICAL_GIT_URL: 'approved' });
});

test('macOS packaging trims bundled library copies and foreign PTY files but preserves runtime modules and notices', async () => {
  const { getNodeModuleFileMatcher } = await import('app-builder-lib/out/fileMatcher.js');
  const config = JSON.parse(readFileSync('package.json', 'utf8')).build;
  const matcher = getNodeModuleFileMatcher(process.cwd(), 'output', value => value, config.mac, { config, debugLogger: { isEnabled: false } });
  const include = matcher.createFilter();
  function included(relative) {
    const parts = relative.split('/');
    return parts.every((_, index) => {
      const file = join('node_modules', ...parts.slice(0, index + 1));
      return include(join(process.cwd(), file), { moduleFullFilePath: file, isDirectory: () => index < parts.length - 1 });
    });
  }
  for (const file of ['react/index.js', 'react-dom/cjs/react-dom-client.development.js', 'scheduler/index.js',
    'zod/v4/core/core.cjs', 'smol-toml/dist/index.js', '@xterm/xterm/lib/xterm.js',
    '@xterm/addon-fit/lib/addon-fit.js.map', '@fontsource-variable/plus-jakarta-sans/files/font.woff2',
    'node-pty/prebuilds/win32-arm64/pty.node', 'node-pty/prebuilds/darwin-arm64/pty.node', 'node-pty/bin/darwin-arm64-150/node-pty.node',
    'node-addon-api/napi-inl.h', 'js-yaml/dist/js-yaml.js', 'electron-updater/out/main.js.map',
    'node-pty/deps/winpty/src/winpty.gyp', 'node-pty/lib/windowsTerminal.js']) assert.equal(included(file), false, file);
  for (const file of ['react/package.json', 'react-dom/LICENSE',
    '@fontsource-variable/plus-jakarta-sans/LICENSE', 'node-pty/deps/winpty/LICENSE', 'node-pty/lib/unixTerminal.js',
    'node-pty/build/Release/pty.node', 'node-pty/build/Release/spawn-helper', 'node-addon-api/LICENSE.md', 'node-addon-api/package.json',
    'electron-updater/out/main.js', 'js-yaml/index.js', 'js-yaml/lib/loader.js', 'builder-util-runtime/out/index.js']) assert.equal(included(file), true, file);
});

test('Vite cannot implicitly ship files outside the renderer inputs', async t => {
  const { build } = await import('vite');
  const root = mkdtempSync(join(tmpdir(), 'swapdesk-public-input-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'public'));
  writeFileSync(join(root, 'public/local.txt'), 'outside the product');
  writeFileSync(join(root, 'index.html'), '<h1>SwapDesk</h1>');
  await build({ root, configFile: join(process.cwd(), 'vite.config.ts'), logLevel: 'silent' });
  assert.match(readFileSync(join(root, 'dist/index.html'), 'utf8'), /SwapDesk/);
  assert.throws(() => readFileSync(join(root, 'dist/local.txt')), { code: 'ENOENT' });
});

test('a failed native build keeps the selected terminal launcher and its build receipt', { skip: process.platform !== 'darwin' }, t => {
  const root = mkdtempSync(join(tmpdir(), 'swapdesk build-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const input of ['.dev-os/design', 'resources/design', 'src/design']) cpSync(input, join(root, input), { recursive: true });
  const output = join(root, 'dist-electron');
  mkdirSync(join(output, 'native'), { recursive: true });
  const files = ['launcher.cjs', 'native/cli-exec', 'build-inputs.json'];
  for (const file of files) writeFileSync(join(output, file), file);
  assert.throws(() => execFileSync(process.execPath, [join(process.cwd(), 'scripts/build.mjs')], { cwd: root, stdio: 'pipe' }),
    error => /ENOENT.*cli-option-values\.json/.test(String(error.stderr)));
  for (const file of files) assert.equal(readFileSync(join(output, file), 'utf8'), file);
  assert.equal(readdirSync(root).some(name => name.startsWith('.dist-electron-')), false);
});

test('Electron builds keep the active launcher readable and retire only the previous output', { skip: process.platform !== 'darwin' }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'swapdesk build-')), output = join(root, 'dist-electron');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const launcher = join(output, 'launcher.cjs'), unrelated = join(root, '.dist-electron-other');
  await publishElectronBuild(output, staging => writeFileSync(join(staging, 'launcher.cjs'), 'old'));
  mkdirSync(unrelated);
  writeFileSync(join(unrelated, 'keep'), 'other');
  symlinkSync(unrelated, join(output, 'native'));
  writeFileSync(join(output, 'obsolete.cjs'), 'retired');
  const reader = openSync(launcher, 'r');
  try {
    await publishElectronBuild(output, async staging => {
      writeFileSync(join(staging, 'launcher.cjs'), 'new');
      assert.equal(readFileSync(launcher, 'utf8'), 'old');
      mkdirSync(join(staging, 'native'));
      writeFileSync(join(staging, 'native/cli-exec'), 'new');
    });
    assert.equal(readFileSync(reader, 'utf8'), 'old');
  } finally { closeSync(reader); }
  assert.equal(readFileSync(launcher, 'utf8'), 'new');
  assert.equal(readFileSync(join(output, 'native/cli-exec'), 'utf8'), 'new');
  assert.deepEqual(readdirSync(output).sort(), ['launcher.cjs', 'native']);
  assert.deepEqual(readdirSync(unrelated), ['keep']);
  assert.deepEqual(readdirSync(root).sort(), ['.dist-electron-other', 'dist-electron']);
});

test('Electron publication refuses a linked output or an output replaced during compilation', { skip: process.platform !== 'darwin' }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'swapdesk build-')), output = join(root, 'dist-electron'), original = join(root, 'original');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(original); symlinkSync(original, output);
  await assert.rejects(publishElectronBuild(output, () => assert.fail()), /local directory/);
  rmSync(output); renameSync(original, output);
  writeFileSync(join(output, 'launcher.cjs'), 'old');
  await assert.rejects(publishElectronBuild(output, async staging => {
    writeFileSync(join(staging, 'launcher.cjs'), 'stale');
    renameSync(output, original); mkdirSync(output);
    writeFileSync(join(output, 'launcher.cjs'), 'new');
  }), /Build directory changed/);
  assert.equal(readFileSync(join(output, 'launcher.cjs'), 'utf8'), 'new');
  assert.equal(readFileSync(join(original, 'launcher.cjs'), 'utf8'), 'old');
  assert.deepEqual(readdirSync(root).sort(), ['dist-electron', 'original']);
  let replaced;
  await assert.rejects(publishElectronBuild(output, async staging => {
    replaced = staging;
    renameSync(staging, join(root, 'moved')); mkdirSync(staging);
    writeFileSync(join(staging, 'keep'), 'other');
  }), /Build directory changed/);
  assert.equal(readFileSync(join(replaced, 'keep'), 'utf8'), 'other');
  assert.equal(readFileSync(join(output, 'launcher.cjs'), 'utf8'), 'new');
});

test('release receipt binds product inputs and outputs, permits documentation changes, and refuses drift', () => {
  const original = process.cwd(), root = mkdtempSync(join(tmpdir(), 'swapdesk-release-inputs-'));
  const git = args => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  try {
    for (const path of ['src', 'docs', 'dist', 'dist-electron', 'resources/design']) mkdirSync(join(root, path), { recursive: true });
    writeFileSync(join(root, '.gitignore'), 'dist/\ndist-electron/\nnode_modules/\n');
    releaseDependencyFixture(root);
    writeFileSync(join(root, 'index.html'), '<script src="/src/app.ts"></script>');
    writeFileSync(join(root, 'src/app.ts'), 'export const version=1;');
    writeFileSync(join(root, 'docs/state.md'), 'Current state');
    writeFileSync(join(root, 'dist/app.js'), 'built renderer');
    writeFileSync(join(root, 'dist-electron/main.cjs'), 'built main');
    git(['init', '-q']); git(['add', '.']); git(['-c', 'user.name=Release Test', '-c', 'user.email=release@example.test', 'commit', '-qm', 'owned test inputs']);
    process.chdir(root);
    assert.throws(verifyDevelopmentBuild, /npm run build/);
    const receipt = captureBuildInputs(); assert.equal(verifyBuildInputs().inputs.digest, receipt.inputs.digest);
    assert.equal(productDigest(), receipt.inputs.digest);
    for (const mask of [0o600, 0o664, 0o644]) {
      chmodSync('src/app.ts', mask);
      assert.equal(productInputs({ requireClean: true }).digest, receipt.inputs.digest);
    }
    chmodSync('src/app.ts', 0o755);
    assert.notEqual(productInputs().digest, receipt.inputs.digest);
    chmodSync('src/app.ts', 0o644);
    git(['mv', 'src/app.ts', 'docs/retired.ts']);
    assert.throws(() => productInputs({ requireClean: true }), /src\/app.ts/);
    git(['mv', 'docs/retired.ts', 'src/app.ts']);
    writeFileSync('docs/state.md', 'Updated validation'); assert.equal(verifyBuildInputs().inputs.digest, receipt.inputs.digest);
    verifyDevelopmentBuild();
    writeFileSync('index.html', '<script>changed entry</script>'); assert.throws(() => verifyBuildInputs(), /Commit product inputs/);
    assert.throws(verifyDevelopmentBuild, /Product inputs changed/);
    writeFileSync('index.html', '<script src="/src/app.ts"></script>');
    writeFileSync('dist/app.js', 'changed output'); assert.throws(() => verifyBuildInputs(), /outputs changed/);
    assert.throws(verifyDevelopmentBuild, /Build outputs changed/);
    writeFileSync('dist/app.js', 'built renderer');
    writeFileSync('src/app.ts', 'export const version=2;'); assert.throws(() => verifyBuildInputs(), /Commit product inputs/);
    git(['add', 'src/app.ts']); git(['-c', 'user.name=Release Test', '-c', 'user.email=release@example.test', 'commit', '-qm', 'changed product']);
    assert.throws(() => verifyBuildInputs(), /inputs or outputs changed/);
    rmSync('src/app.ts');
    const removed = captureBuildInputs();
    verifyDevelopmentBuild();
    writeFileSync('src/untracked.ts', 'export const version=3;');
    assert.throws(verifyDevelopmentBuild, /Product inputs changed/);
    rmSync('src/untracked.ts');
    assert.equal(removed.inputs.clean, false); assert.equal(removed.inputs.files.includes('src/app.ts'), false);
    assert.throws(() => verifyBuildInputs(), /Commit product inputs/);
    git(['add', '-u', 'src/app.ts']); git(['-c', 'user.name=Release Test', '-c', 'user.email=release@example.test', 'commit', '-qm', 'remove product file']);
    assert.equal(verifyBuildInputs().inputs.digest, removed.inputs.digest);
  } finally { process.chdir(original); rmSync(root, { recursive: true, force: true }); }
});

test('release receipts refuse stale installed dependencies and mixed Electron binaries before accepting outputs', async () => {
  const { createPackage } = await import('@electron/asar');
  const original = process.cwd(), root = mkdtempSync(join(tmpdir(), 'swapdesk-release-dependencies-'));
  try {
    for (const path of ['dist', 'dist-electron', 'resources/design']) mkdirSync(join(root, path), { recursive: true });
    const f = releaseDependencyFixture(root);
    writeFileSync(join(root, 'LICENSE'), 'product license');
    mkdirSync(join(root, 'node_modules/owned-lib/bundled'));
    writeFileSync(join(root, 'node_modules/owned-lib/bundled/LICENSE.md'), 'dependency license');
    writeFileSync(join(root, 'node_modules/owned-lib/main.js'), 'exports.value = 1;');
    writeFileSync(join(root, '.gitignore'), 'dist/\ndist-electron/\nnode_modules/\n');
    for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=Release Test', '-c', 'user.email=release@example.test', 'commit', '-qm', 'owned dependency inputs']]) execFileSync('git', args, { cwd: root, stdio: 'pipe' });
    process.chdir(root);
    const receipt = captureBuildInputs(), saved = readFileSync('dist-electron/build-inputs.json');
    assert.equal(verifyBuildInputs().inputs.digest, receipt.inputs.digest);
    f.installed('node_modules/owned-lib', '1.0.0');
    assert.throws(() => captureBuildInputs(), /owned-lib; expected 2\.0\.0, found 1\.0\.0/);
    assert.throws(() => verifyBuildInputs(), /owned-lib/);
    assert.throws(verifyDevelopmentBuild, /npm ci.*owned-lib/);
    assert.deepEqual(readFileSync('dist-electron/build-inputs.json'), saved);
    f.installed('node_modules/owned-lib', '2.0.0');
    f.installed('node_modules/owned-lib/node_modules/transitive', '2.9.0');
    assert.throws(() => captureBuildInputs(), /transitive/);
    rmSync('node_modules/owned-lib/node_modules/transitive/package.json');
    assert.throws(() => verifyBuildInputs(), /Missing or invalid installed release dependency/);
    f.installed('node_modules/owned-lib/node_modules/transitive', '3.0.0');
    f.installed('node_modules/foreign-optional', '3.9.0');
    assert.throws(() => captureBuildInputs(), /foreign-optional/);
    rmSync('node_modules/foreign-optional', { recursive: true });
    f.installed('node_modules/electron', '44.4.5');
    assert.throws(() => captureBuildInputs(), /electron; expected 44\.9\.3, found 44\.4\.5/);
    f.installed('node_modules/electron', '44.9.3');
    f.runtime('node_modules/electron/dist/owned-electron', '44.4.5');
    assert.throws(() => captureBuildInputs(), /Electron runtime differs.*44\.9\.3.*44\.4\.5/);
    assert.throws(() => verifyBuildInputs(), /Electron runtime differs/);
    f.runtime('node_modules/electron/dist/owned-electron', '44.9.3');
    writeFileSync('package.json', JSON.stringify({ ...f.manifest, name: 'renamed-product' }));
    assert.throws(() => captureBuildInputs(), /requires the SwapDesk/);
    writeFileSync('package.json', JSON.stringify(f.manifest));
    assert.equal(verifyBuildInputs().inputs.digest, receipt.inputs.digest);
    const source = join(root, 'packaged-source'), app = join(root, 'SwapDesk.app');
    mkdirSync(join(source, 'dist-electron'), { recursive: true }); mkdirSync(join(app, 'Contents/Resources'), { recursive: true });
    writeFileSync('node_modules/owned-lib/main.js', 'exports.value = 2;');
    assert.throws(() => verifyBuildInputs(), /changed/);
    writeFileSync('node_modules/owned-lib/main.js', 'exports.value = 1;');
    assert.ok(receipt.inputs.files.includes('LICENSE'));
    cpSync('LICENSE', join(source, 'LICENSE'));
    cpSync('node_modules/owned-lib', join(source, 'node_modules/owned-lib'), { recursive: true });
    writeFileSync(join(source, 'dist-electron/build-inputs.json'), saved);
    await finished(await createPackage(source, join(app, 'Contents/Resources/app.asar')));
    f.runtime('SwapDesk.app/Contents/MacOS/SwapDesk', '44.4.5');
    assert.throws(() => verifyPackagedBuild(app, receipt), /Electron runtime differs.*44\.9\.3.*44\.4\.5/);
    f.runtime('SwapDesk.app/Contents/MacOS/SwapDesk', '44.9.3');
    assert.equal(verifyPackagedBuild(app, receipt).inputs.digest, receipt.inputs.digest);
    writeFileSync(join(source, 'LICENSE'), 'other');
    await finished(await createPackage(source, join(app, 'Contents/Resources/app.asar')));
    assert.throws(() => verifyPackagedBuild(app, receipt), /Packaged license differs/);
    cpSync('LICENSE', join(source, 'LICENSE'));
    const notice = 'node_modules/owned-lib/bundled/LICENSE.md';
    rmSync(join(source, notice));
    await finished(await createPackage(source, join(app, 'Contents/Resources/app.asar')));
    assert.throws(() => verifyPackagedBuild(app, receipt), /Missing dependency notice/);
    cpSync(notice, join(source, notice));
    writeFileSync(join(source, 'node_modules/owned-lib/main.js'), 'exports.value = 3;');
    await finished(await createPackage(source, join(app, 'Contents/Resources/app.asar')));
    assert.throws(() => verifyPackagedBuild(app, receipt), /dependency content differs/);
  } finally { process.chdir(original); rmSync(root, { recursive: true, force: true }); }
});

test('packaged platform gate rejects incompatible architecture, OS floor and external native libraries', async () => {
  const { verifyPackagePlatform } = await import('./native-target.mjs');
  let arch = 'arm64', minimum = '13.0', library = '/usr/lib/libSystem.B.dylib';
  const execute = (command, args) => {
    if (command.endsWith('/PlistBuddy')) return '13.0\n';
    if (command.endsWith('/lipo')) return arch + '\n';
    if (command.endsWith('/xcrun')) return `Load command 1\n cmd LC_BUILD_VERSION\n platform MACOS\n minos ${minimum}\n`;
    if (command.endsWith('/otool')) return `${args[1]}:\n\t${library} (compatibility version 1.0.0, current version 1.0.0)\n`;
    throw new Error('Unexpected platform inspection');
  };
  const oldPlatform = verifyPackagePlatform('/owned/SwapDesk.app', execute, []);
  assert.equal(oldPlatform.binaries.length, 5);
  const currentPlatform = () => verifyPackagePlatform('/owned/SwapDesk.app', execute, [{ path: 'dist-electron/native/volume-identity.node' }]);
  assert.equal(currentPlatform().binaries.length, 6);
  assert.equal(currentPlatform().binaries.at(-1).path, '/owned/SwapDesk.app/Contents/Resources/app.asar.unpacked/dist-electron/native/volume-identity.node');
  minimum = '27.0'; assert.throws(() => currentPlatform(), /platform contract/);
  minimum = '13.0'; arch = 'x86_64'; assert.throws(() => currentPlatform(), /platform contract/);
  arch = 'arm64'; library = '/opt/homebrew/lib/fixture.dylib'; assert.throws(() => currentPlatform(), /unbundled dependency/);
});

test('sandboxed preload verification binds the full packaged bytes and exact Electron parameters', async () => {
  const { verifyPackagedPreloadSource } = await import('./native-target.mjs');
  const { createHash } = await import('node:crypto');
  const hash = text => createHash('sha256').update(text).digest('hex');
  const file = 'const value = "확인";\r\n', parameters = '\n//# electronPreloadParameters=require,process,exports,module,global';
  const source = file + parameters, expected = { bytes: Buffer.byteLength(file), sha256: hash(file) };
  assert.deepEqual(verifyPackagedPreloadSource(source, expected, '45.5.0'), {
    ...expected, debuggerSha256: hash(source), debuggerBytes: Buffer.byteLength(source)
  });
  assert.throws(() => verifyPackagedPreloadSource(source.replace('확인', '수정'), expected, '45.5.0'), /preload bytes changed/);
  for (const changed of [file, file.trimEnd() + parameters, source.replace('exports', 'unknown'), source + parameters, source + '\n']) {
    assert.throws(() => verifyPackagedPreloadSource(changed, expected, '45.5.0'), /parameters or source length/);
  }
  assert.deepEqual(verifyPackagedPreloadSource(file, expected, '44.11.6'), {
    ...expected, debuggerSha256: expected.sha256, debuggerBytes: expected.bytes
  });
  assert.throws(() => verifyPackagedPreloadSource(source, expected, '44.11.6'), /parameters or source length/);
  assert.throws(() => verifyPackagedPreloadSource(file, { ...expected, bytes: expected.bytes + 1 }, '44.11.6'), /parameters or source length/);
  assert.throws(() => verifyPackagedPreloadSource(file.replace('확인', '수정'), expected, '44.11.6'), /preload bytes changed/);
  assert.deepEqual(verifyPackagedPreloadSource(source, expected, '45.5.1'), verifyPackagedPreloadSource(source, expected, '45.5.0'));
  assert.throws(() => verifyPackagedPreloadSource(source.replace('exports', 'unknown'), expected, '45.5.1'), /parameters or source length/);
  assert.throws(() => verifyPackagedPreloadSource(file, expected, '45.5.1'), /parameters or source length/);
  for (const invalidVersion of [undefined, '', '45.x']) {
    assert.throws(() => verifyPackagedPreloadSource(file, expected, invalidVersion), /Invalid Electron runtime version/);
  }
});

test('packaging binds the embedded receipt and renderer bytes to the verified production build', async t => {
  const { createPackage } = await import('@electron/asar');
  const { createHash } = await import('node:crypto');
  const { verifyPackagedBuild } = await import('./release-inputs.mjs');
  const root = mkdtempSync(join(tmpdir(), 'swapdesk-packaged-inputs-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'source'), app = join(root, 'SwapDesk.app'), resources = join(app, 'Contents/Resources');
  for (const path of [join(source, 'dist'), join(source, 'dist-electron'), resources]) mkdirSync(path, { recursive: true });
  const renderer = Buffer.from('verified renderer'), output = { path: 'dist/index.html', bytes: renderer.length, sha256: createHash('sha256').update(renderer).digest('hex') };
  const receipt = { schema: 1, version: '1.2.3', inputs: { digest: 'b'.repeat(64) }, outputs: [output] };
  writeFileSync(join(source, 'dist/index.html'), renderer); writeFileSync(join(source, 'dist-electron/build-inputs.json'), JSON.stringify(receipt));
  await finished(await createPackage(source, join(resources, 'app.asar'))); assert.equal(verifyPackagedBuild(app, receipt).inputs.digest, receipt.inputs.digest);
  writeFileSync(join(source, 'dist/index.html'), 'stale renderer'); await finished(await createPackage(source, join(resources, 'app.asar')));
  assert.throws(() => verifyPackagedBuild(app, receipt), /product output differs/);
});

test('packaging rejects local PTY debug paths even when the installed and packaged bytes match', { skip: process.platform !== 'darwin' }, async t => {
  const { createPackageWithOptions } = await import('@electron/asar');
  const { verifyPackagedDependencies } = await import('./packaged-dependencies.mjs');
  const root = mkdtempSync(join(tmpdir(), 'swapdesk-pty-paths-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'source'), installed = join(source, 'node_modules/node-pty');
  const object = join(root, 'fixture.o'), clean = join(root, 'clean'), debug = join(root, 'debug');
  const outputs = ['build/Release/pty.node', 'build/Release/spawn-helper', 'bin/darwin-arm64-149/node-pty.node'];
  for (const relative of outputs) mkdirSync(join(installed, relative, '..'), { recursive: true });
  writeFileSync(join(installed, 'package.json'), JSON.stringify({ name: 'node-pty', version: '1.1.0' }));
  writeFileSync(join(root, 'fixture.c'), 'int main(void) { return 0; }');
  const clang = args => execFileSync('/usr/bin/xcrun', ['clang', ...args], { stdio: 'pipe' });
  clang(['-g', '-c', join(root, 'fixture.c'), '-o', object]);
  clang([object, '-o', debug]); clang([object, '-Wl,-S', '-o', clean]);
  const archive = join(root, 'app.asar');
  for (const relative of outputs) cpSync(clean, join(installed, relative));
  await finished(await createPackageWithOptions(source, archive, { unpackDir: 'node_modules' }));
  const inventory = [{ directory: installed, name: 'node-pty', version: '1.1.0' }];
  verifyPackagedDependencies(archive, inventory);
  for (const relative of outputs) {
    const packaged = join(archive + '.unpacked/node_modules/node-pty', relative);
    cpSync(debug, join(installed, relative)); cpSync(debug, packaged);
    assert.throws(() => verifyPackagedDependencies(archive, inventory), error => error.message.includes('absolute build path') && error.message.includes(relative));
    cpSync(clean, join(installed, relative)); cpSync(clean, packaged);
  }
});

test('addon receipt requires its signed native payload and rejects an ASAR-only copy', { skip: process.platform !== 'darwin' }, async t => {
  const { createPackage, createPackageWithOptions } = await import('@electron/asar');
  const original = process.cwd(), root = mkdtempSync(join(tmpdir(), 'swapdesk-addon-receipt-'));
  t.after(() => { process.chdir(original); rmSync(root, { recursive: true, force: true }); });
  const source = join(root, 'source'), app = join(root, 'SwapDesk.app'), resources = join(app, 'Contents/Resources');
  for (const dir of ['dist', 'dist-electron/native', 'resources/design']) mkdirSync(join(source, dir), { recursive: true });
  mkdirSync(resources, { recursive: true });
  process.chdir(source);
  const program = join(root, 'fixture.c'), relative = 'dist-electron/native/volume-identity.node', archive = join(resources, 'app.asar');
  const receipt = { schema: 1, version: '0.3.26', inputs: { digest: 'c'.repeat(64), files: ['native/volume-identity.c'] }, outputs: [] };
  function writeReceipt() { writeFileSync('dist-electron/build-inputs.json', JSON.stringify(receipt)); }
  writeReceipt();
  await finished(await createPackage(source, archive));
  assert.throws(() => verifyPackagedBuild(app, receipt), /Missing volume identity addon/);
  writeFileSync(program, 'int fixture(void) { return 1; }');
  execFileSync('/usr/bin/xcrun', ['clang', '-target', 'arm64-apple-macos13.0', '-bundle', program, '-o', relative]);
  receipt.outputs = outputInventory();
  assert.ok(receipt.outputs.find(entry => entry.path === relative).nativePayload.sha256);
  writeReceipt();
  await finished(await createPackage(source, archive));
  assert.throws(() => verifyPackagedBuild(app, receipt), /unpacked file/);
  await finished(await createPackageWithOptions(source, archive, { unpack: '**/native/*' }));
  const packaged = join(archive + '.unpacked', relative);
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--identifier', 'swapdesk.owned-addon', packaged], { stdio: 'pipe' });
  assert.equal(verifyPackagedBuild(app, receipt).inputs.digest, receipt.inputs.digest);
  cpSync('/usr/bin/true', packaged);
  assert.throws(() => verifyPackagedBuild(app, receipt));
});

test('packaged native payload permits a valid replacement signature and rejects changed executable code', { skip: process.platform !== 'darwin' }, async () => {
  const { createPackageWithOptions } = await import('@electron/asar');
  const original = process.cwd(), root = mkdtempSync(join(tmpdir(), 'swapdesk-native-receipt-'));
  const source = join(root, 'source'), app = join(root, 'SwapDesk.app'), resources = join(app, 'Contents/Resources');
  try {
    for (const directory of ['dist', 'dist-electron/native', 'resources/design']) mkdirSync(join(source, directory), { recursive: true });
    mkdirSync(resources, { recursive: true });
    const program = join(root, 'helper.c'), helper = join(source, 'dist-electron/native/cli-exec');
    const compile = destination => execFileSync('/usr/bin/xcrun', ['clang', '-target', 'arm64-apple-macos13.0', program, '-o', destination], { stdio: 'pipe' });
    writeFileSync(program, 'int main(void) { return 1; }'); compile(helper);
    process.chdir(source);
    const receipt = { schema: 1, version: '1.2.3', inputs: { digest: 'c'.repeat(64) }, outputs: outputInventory() };
    assert.ok(receipt.outputs[0].nativePayload.sha256);
    writeFileSync('dist-electron/build-inputs.json', JSON.stringify(receipt));
    await finished(await createPackageWithOptions(source, join(resources, 'app.asar'), { unpack: '**/native/*' }));
    const packaged = join(resources, 'app.asar.unpacked/dist-electron/native/cli-exec');
    const sign = (identifier = 'swapdesk.owned-test') => execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--identifier', identifier, packaged], { stdio: 'pipe' });
    // A certificate needs more room than the linker's signature and leaves a larger segment size behind.
    for (const identifier of [undefined, 'swapdesk.' + 'x'.repeat(40_000)]) {
      sign(identifier);
      assert.equal(verifyPackagedBuild(app, receipt).inputs.digest, receipt.inputs.digest);
    }
    writeFileSync(program, 'int main(void) { return 2; }'); compile(packaged); sign();
    assert.throws(() => verifyPackagedBuild(app, receipt), /product output differs/);
    execFileSync('/usr/bin/codesign', ['--remove-signature', packaged], { stdio: 'pipe' });
    assert.throws(() => verifyPackagedBuild(app, receipt));
  } finally { process.chdir(original); rmSync(root, { recursive: true, force: true }); }
});
