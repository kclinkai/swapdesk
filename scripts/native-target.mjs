import { spawnSync, execFileSync } from 'node:child_process';
import { accessSync, closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPackagedBuildReceipt, volumeIdentityOutput } from './release-inputs.mjs';
import { argument, fileDigest } from './release-preflight.mjs';
export { argument };

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packageFlags = ['--app-executable', '--launcher', '--worker', '--native-dir', '--design-bundle'];

/** @param {NodeJS.ProcessEnv} overrides */
export function isolatedEnvironment(overrides = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(ANTHROPIC_|CLAUDE_|CLAUDECODE$|CODEX_|OPENAI_|ELECTRON_|VITE_|SWAPDESK_|NODE_PATH$|NODE_OPTIONS$)/.test(key)) delete env[key];
  return { ...env, HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost', DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ...overrides };
}

/** @param {string | undefined} requestedPath */
export function selectNativeExecutable(requestedPath) {
  if (!requestedPath || !isAbsolute(requestedPath)) throw new Error('Native CLI requires an absolute installed executable');
  const path = realpathSync(requestedPath);
  if ([resolve(requestedPath), path].some(value => value.includes('/.swapdesk/bin/'))) throw new Error('A managed launcher is not a native provider');
  accessSync(path, constants.X_OK);
  const initial = statSync(path), fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.dev !== initial.dev || stat.ino !== initial.ino) throw new Error('Native CLI changed during selection');
    const header = Buffer.alloc(4096), length = readSync(fd, header, 0, header.length, 0);
    if (header.subarray(0, length).toString('utf8').split(/\r?\n/).some(line => line.trim() === '# SwapDesk managed CLI launcher')) throw new Error('A managed launcher is not a native provider');
    return { requestedPath, path, bytes: stat.size, sha256: fileDigest(fd) };
  } finally { closeSync(fd); }
}

export function verifyPackagedPreloadSource(scriptSource, expected, electron) {
  if (!expected) throw new Error('Missing package preload inventory');
  const version = /^([1-9]\d*)\.\d+\.\d+$/.exec(electron);
  if (!version) throw new Error('Invalid Electron runtime version: ' + electron);
  const source = Buffer.from(scriptSource, 'utf8');
  // Starting with Electron 45, require the sandbox parameter list observed in V8.
  const parameters = Buffer.from(Number(version[1]) >= 45 ? '\n//# electronPreloadParameters=require,process,exports,module,global' : '');
  if (source.length !== expected.bytes + parameters.length || !source.subarray(expected.bytes).equals(parameters)) throw new Error('Unexpected Electron preload parameters or source length');
  const file = source.subarray(0, expected.bytes);
  const sha256 = createHash('sha256').update(file).digest('hex');
  if (sha256 !== expected.sha256) throw new Error('Loaded package preload bytes changed');
  return { sha256, bytes: file.length, debuggerSha256: createHash('sha256').update(source).digest('hex'), debuggerBytes: source.length };
}

export function verifyPackagePlatform(app, execute = execFileSync, outputs = readPackagedBuildReceipt(join(app, 'Contents/Resources/app.asar')).outputs) {
  const contents = join(app, 'Contents'), native = join(contents, 'Resources/app.asar.unpacked/dist-electron/native');
  const declared = String(execute('/usr/libexec/PlistBuddy', ['-c', 'Print :LSMinimumSystemVersion', join(contents, 'Info.plist')], { encoding: 'utf8' })).trim();
  if (declared !== '13.0' && declared !== '13.0.0') throw new Error('SwapDesk app must declare macOS 13.0 support');
  const binaries = [join(contents, 'MacOS/SwapDesk'), join(contents, 'Frameworks/Electron Framework.framework/Electron Framework'), ...['file-publication', 'terminal-files', 'cli-exec'].map(name => join(native, name))];
  if (outputs.some(file => file.path === volumeIdentityOutput)) binaries.push(join(contents, 'Resources/app.asar.unpacked', volumeIdentityOutput));
  const result = [];
  for (const path of binaries) {
    const arch = String(execute('/usr/bin/lipo', ['-archs', path], { encoding: 'utf8' })).trim();
    const build = String(execute('/usr/bin/xcrun', ['vtool', '-show-build', path], { encoding: 'utf8' }));
    const minimum = /\bminos (\d+)\.(\d+)(?:\.(\d+))?\b/.exec(build);
    if (arch !== 'arm64' || !minimum || Number(minimum[1]) > 13 || Number(minimum[1]) === 13 && (Number(minimum[2]) !== 0 || Number(minimum[3] ?? 0) !== 0)) throw new Error(`Packaged binary exceeds the app platform contract: ${path}`);
    let dependencies;
    if (path.startsWith(native + '/')) {
      if (Number(minimum[1]) !== 13) throw new Error(`Native helper target must match macOS 13.0: ${path}`);
      dependencies = String(execute('/usr/bin/otool', ['-L', path], { encoding: 'utf8' })).split(/\r?\n/).slice(1).map(line => line.trim().split(/\s+\(/)[0]).filter(Boolean);
      if (!dependencies.length || dependencies.some(path => !path.startsWith('/usr/lib/') && !path.startsWith('/System/Library/'))) throw new Error(`Native helper has an unbundled dependency: ${path}`);
    }
    result.push({ path, arch, minimumOS: minimum[0].split(' ')[1], ...(dependencies ? { dependencies } : {}) });
  }
  return { declaredMinimumOS: declared, binaries: result, olderMacExecutionVerified: false };
}

export async function resolveNativeTarget(argv = process.argv.slice(2)) {
  const selected = Object.fromEntries(packageFlags.map(flag => [flag, argument(argv, flag)]));
  const packaged = Object.values(selected).some(Boolean);
  if (process.env.SWAPDESK_APP && !packaged) throw new Error('SWAPDESK_APP alone does not select packaged native code. Supply all explicit package entry options.');
  if (packaged && Object.values(selected).some(value => !value)) throw new Error(`Packaged native mode requires ${packageFlags.join(', ')}`);
  for (const [flag, value] of Object.entries(selected)) if (value && (!isAbsolute(value) || resolve(value) !== value)) throw new Error(`${flag} must be a normalized absolute path`);
  let runtime = process.execPath, resources, bundleDirectory = join(project, 'dist-electron');
  if (packaged) {
    runtime = selected['--app-executable'];
    if (dirname(dirname(runtime)).split('/').at(-1) !== 'Contents' || dirname(runtime).split('/').at(-1) !== 'MacOS') throw new Error('Package executable must be inside an app Contents/MacOS directory');
    resources = join(dirname(dirname(runtime)), 'Resources');
    bundleDirectory = join(resources, 'app.asar', 'dist-electron');
  }
  const launcher = join(bundleDirectory, 'launcher.cjs'), relaunch = join(bundleDirectory, 'claude-relaunch.cjs');
  const worker = join(packaged ? bundleDirectory.replace('/app.asar/', '/app.asar.unpacked/') : bundleDirectory, 'conversation-worker.cjs');
  const nativeDirectory = join(dirname(worker), 'native');
  const designDirectory = packaged ? join(resources, 'design') : join(project, 'resources/design');
  const designBundle = join(designDirectory, 'dev-os-design.bundle.json');
  const expected = { '--launcher': launcher, '--worker': worker, '--native-dir': nativeDirectory, '--design-bundle': designBundle };
  if (packaged) for (const [flag, path] of Object.entries(expected)) if (selected[flag] !== path) throw new Error(`${flag} does not belong to the selected package: expected ${path}`);
  const selectedRelaunch = argument(argv, '--relaunch');
  if (selectedRelaunch && selectedRelaunch !== relaunch) throw new Error('--relaunch does not belong to the selected bundle');
  if (process.env.SWAPDESK_APP && process.env.SWAPDESK_APP !== runtime) throw new Error('SWAPDESK_APP and --app-executable disagree');
  const platform = packaged ? verifyPackagePlatform(dirname(dirname(dirname(runtime)))) : undefined;
  const workerPaths = [worker, ...['cli-settings', 'usage', 'codex-storage', 'device-cache', 'status-watch']
    .map(name => join(dirname(worker), name + '-worker.cjs'))];
  const paths = [runtime, launcher, relaunch, ...workerPaths, join(bundleDirectory, 'main.cjs'), join(bundleDirectory, 'preload.cjs'),
    join(bundleDirectory, 'statusline.cjs'), join(nativeDirectory, 'file-publication'), join(nativeDirectory, 'terminal-files'),
    join(nativeDirectory, 'cli-exec'), designBundle];
  const addon = join(nativeDirectory, 'volume-identity.node');
  const volumeIdentityAddon = !packaged || platform.binaries.some(file => file.path === addon) ? addon : undefined;
  if (volumeIdentityAddon) paths.push(volumeIdentityAddon);
  const probe = String.raw`
    const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),modules=require('node:module');
    const input=JSON.parse(process.argv[1]),inventory=[];
    function file(name,executable=false){if(inventory.some(value=>value.path===name))return;const stat=fs.statSync(name);if(!stat.isFile())throw Error('Expected regular file: '+name);if(executable)fs.accessSync(name,fs.constants.X_OK);inventory.push({path:name,bytes:stat.size,sha256:crypto.createHash('sha256').update(fs.readFileSync(name)).digest('hex'),executable});}
    for(const name of input.paths)file(name,name===input.runtime||(name.startsWith(input.nativeDirectory+'/')&&name!==input.volumeIdentityAddon));
    function walk(directory){for(const name of fs.readdirSync(directory).sort()){const full=path.join(directory,name),stat=fs.lstatSync(full);if(stat.isSymbolicLink())throw Error('Linked design resource: '+full);if(stat.isDirectory())walk(full);else if(!input.paths.includes(full))file(full);}}
    walk(input.designDirectory);
    const bundle=JSON.parse(fs.readFileSync(input.designBundle,'utf8'));if(typeof bundle.css!=='string'||!/^sha256:[a-f0-9]{64}$/.test(bundle.receipt?.resolutionDigest))throw Error('Invalid design bundle');
    const unpackedRoot=path.dirname(input.worker);
    for (const name of [...input.workerPaths,...input.paths.filter(value=>value.startsWith(input.nativeDirectory+'/'))])
      if(!fs.realpathSync(name).startsWith(fs.realpathSync(unpackedRoot)+'/'))throw Error('Entry escaped selected bundle: '+name);
    let volumeIdentity;
    if (input.volumeIdentityAddon) {
      const addon = require(input.volumeIdentityAddon);
      const directory = fs.realpathSync(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'swapdesk-volume-addon-')));
      try {
        const stat = fs.statSync(directory, { bigint: true });
        const args = [directory, stat.dev.toString(), stat.ino.toString()];
        const helper = path.join(input.nativeDirectory, 'terminal-files');
        const native = JSON.parse(require('node:child_process').execFileSync(helper, ['identity', ...args], { encoding: 'utf8', timeout: 5000 }));
        const volume = addon.directoryVolumeIdentity(...args);
        if (!native.ok || typeof volume !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(volume) || volume !== native.volume) {
          throw Error('Volume identity addon disagrees with the native directory identity');
        }
        volumeIdentity = { napi: process.versions.napi, verifiedAgainstTerminalFiles: true };
      } finally { fs.rmdirSync(directory); }
    }
    let pty=null;
    if(input.packaged){
      const manifest=JSON.parse(fs.readFileSync(path.join(input.resources,'app.asar/package.json'),'utf8'));if(manifest.main!=='dist-electron/main.cjs')throw Error('Unexpected package main');
      const roots=['app.asar','app.asar.unpacked'].map(name=>path.join(input.resources,name,'node_modules/node-pty'));
      const belongs=name=>roots.some(root=>name.startsWith(root+'/'));
      const selectedRequire=modules.createRequire(path.join(input.resources,'app.asar/dist-electron/main.cjs'));
      const entry=selectedRequire.resolve('node-pty'),manifestPath=selectedRequire.resolve('node-pty/package.json');
      if(!belongs(entry)||!belongs(manifestPath))throw Error('node-pty resolved outside selected package: '+entry);
      selectedRequire('node-pty');
      const loaded=Object.keys(modules._cache).filter(name=>name.includes('/node_modules/node-pty/')).sort();
      if(!loaded.length||loaded.some(name=>!belongs(name)))throw Error('Loaded node-pty module escaped selected package');
      const addons=loaded.filter(name=>name.endsWith('.node')).map(name=>{
        const physical=name.replace('/app.asar/','/app.asar.unpacked/'),helper=path.join(path.dirname(physical),'spawn-helper');
        for(const dependency of [physical,helper]){if(!fs.realpathSync(dependency).startsWith(fs.realpathSync(roots[1])+'/'))throw Error('PTY native dependency escaped selected package: '+dependency);file(dependency,dependency===helper);}
        return {loaded:name,physical,helper};
      });
      if(!addons.length)throw Error('Selected package did not load a native PTY addon');
      function dependencies(directory){for(const name of fs.readdirSync(directory).sort()){const full=path.join(directory,name),stat=fs.lstatSync(full);if(stat.isSymbolicLink())throw Error('Linked PTY dependency: '+full);if(stat.isDirectory())dependencies(full);else if(name.endsWith('.js')||name==='package.json')file(full);}}
      dependencies(path.dirname(manifestPath));for(const name of loaded)file(name);
      pty={entry,manifest:manifestPath,loaded,addons};
    }
    const db = new (require('node:sqlite').DatabaseSync)(':memory:');
    const sqlite = db.prepare('SELECT sqlite_version() AS version, sqlite_source_id() AS sourceId').get();
    db.close();
    process.stdout.write(JSON.stringify({inventory,pty,volumeIdentity,sqlite,runtimeVersions:process.versions,designResolutionDigest:bundle.receipt.resolutionDigest,node:process.versions.node,electron:process.versions.electron??null}));
  `;
  const payload = { paths, runtime, worker, workerPaths, nativeDirectory, volumeIdentityAddon, designDirectory, designBundle, resources, packaged };
  const result = spawnSync(runtime, ['-e', probe, JSON.stringify(payload)], { env: isolatedEnvironment({ ELECTRON_RUN_AS_NODE: '1' }), cwd: project, encoding: 'utf8', timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`Selected bundle inventory probe failed: ${result.error?.message ?? result.stderr.trim()}`);
  /** @type {{
   *   inventory: {path: string, bytes: number, sha256: string, executable: boolean}[],
   *   pty: null | {entry: string, manifest: string, loaded: string[], addons: {loaded: string, physical: string, helper: string}[]},
   *   volumeIdentity?: {napi: string, verifiedAgainstTerminalFiles: boolean},
   *   sqlite: {version: string, sourceId: string}, runtimeVersions: NodeJS.ProcessVersions,
   *   designResolutionDigest: string, node: string, electron: string | null
   * }} */
  const receipt = JSON.parse(result.stdout);
  if (packaged && !receipt.electron) throw new Error('Selected package executable did not report an Electron runtime');
  if (packaged) {
    for (const addon of receipt.pty.addons) {
      for (const key of ['physical', 'helper']) {
        const architectures = execFileSync('/usr/bin/lipo', ['-archs', addon[key]], { encoding: 'utf8' }).trim().split(/\s+/);
        if (!architectures.includes('arm64')) throw new Error('Loaded PTY payload cannot run on arm64: ' + addon[key]);
        addon[key + 'Architectures'] = architectures;
      }
    }
  }
  return { runtime, launcher, relaunch, worker, workerPaths, nativeDirectory, designBundle, ...(platform ? { platform } : {}), ...receipt, packaged, scope: packaged ? 'packaged-entries' : 'source-entries', sourceFallbacks: 0, probe: { executable: runtime, argv: ['-e', '<inventory probe>', JSON.stringify(payload)], exit: result.status } };
}
