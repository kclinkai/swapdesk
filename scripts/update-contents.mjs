import { fileDigest } from './release-preflight.mjs';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, lstatSync, readlinkSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { extractFile } from '@electron/asar';
import { load } from 'js-yaml';
import { validateUpdateArtifacts, updateRepository, repositoryName } from './update-release.mjs';
import { DEVELOPER_ID_REQUIREMENT, githubUpdateConfigSchema } from '../electron/app-update-policy.ts';

export function appInventory(app) {
  const entries = [];
  function walk(directory, prefix = '') {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name), relative = prefix + name, stat = lstatSync(path);
      if (stat.isDirectory()) walk(path, relative + '/');
      else if (stat.isSymbolicLink()) {
        const link = readlinkSync(path), target = posix.normalize(posix.join(posix.dirname(relative), link));
        if (posix.isAbsolute(link) || target === '..' || target.startsWith('../')) throw new Error(`App link escapes its bundle: ${relative}`);
        entries.push({ path: relative, link });
      }
      else if (stat.isFile()) entries.push({ path: relative, mode: stat.mode & 0o777, bytes: stat.size, sha256: fileDigest(path) });
      else throw new Error(`Unexpected app entry: ${relative}`);
    }
  }
  if (!lstatSync(app).isDirectory() || lstatSync(app).isSymbolicLink()) throw new Error('Update app must be a real directory');
  walk(app); return entries;
}

function validateApp(app, version, repository, execute) {
  if (!lstatSync(app).isDirectory() || lstatSync(app).isSymbolicLink()) throw new Error('Update app must be a real directory');
  const contents = join(app, 'Contents'), resources = join(contents, 'Resources');
  execute('/usr/bin/codesign', ['--verify', '--deep', '--strict', '-R', DEVELOPER_ID_REQUIREMENT, app], { stdio: 'pipe' });
  execute('/usr/bin/xcrun', ['stapler', 'validate', app], { stdio: 'pipe' });
  execute('/usr/sbin/spctl', ['--assess', '--type', 'execute', app], { stdio: 'pipe' });
  const plistVersion = String(execute('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', join(contents, 'Info.plist')], { encoding: 'utf8' })).trim();
  const bundleId = String(execute('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIdentifier', join(contents, 'Info.plist')], { encoding: 'utf8' })).trim();
  const config = githubUpdateConfigSchema.parse(load(readFileSync(join(resources, 'app-update.yml'), 'utf8'))), expected = updateRepository(repository);
  if (plistVersion !== version || bundleId !== 'app.swapdesk') throw new Error('Archive app has the wrong product or version');
  if (config.provider !== 'github' || config.owner !== expected.owner || config.repo !== expected.repo || config.private === true) throw new Error('The signed app must point to this public update repository');
  const manifest = JSON.parse(extractFile(join(resources, 'app.asar'), 'package.json').toString());
  const build = JSON.parse(extractFile(join(resources, 'app.asar'), 'dist-electron/build-inputs.json').toString());
  if (manifest.name !== 'swapdesk' || manifest.version !== version || manifest.main !== 'dist-electron/main.cjs' || build.schema !== 1 || build.version !== version || !/^[a-f0-9]{64}$/.test(build.inputs?.digest) || !/^[a-f0-9]{40}$/.test(build.inputs?.commit)) throw new Error('Archive product build receipt is invalid');
  return { inventory: appInventory(app), productInputsSha256: build.inputs.digest, sourceCommit: build.inputs.commit };
}

function imageDevices(image, execute) {
  const plist = execute('/usr/bin/hdiutil', ['info', '-plist'], { stdio: 'pipe', maxBuffer: 8 * 1024 * 1024 });
  const info = JSON.parse(String(execute('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], { input: plist, stdio: 'pipe', maxBuffer: 8 * 1024 * 1024 })));
  return new Set((info.images ?? []).filter(value => value['image-path'] === resolve(image)).flatMap(value => {
    const device = value['system-entities']?.find(entity => /^\/dev\/disk\d+$/.test(entity['dev-entry']))?.['dev-entry'];
    if (!/^\/dev\/disk\d+$/.test(device)) throw new Error('Cannot establish ownership of the update image device');
    return [device];
  }));
}
function detachImage(image, owned, execute) {
  const current = imageDevices(image, execute);
  for (const device of owned) if (current.has(device)) execute('/usr/bin/hdiutil', ['detach', device], { stdio: 'pipe' });
}

export function validateUpdateContents(directory, version, { repository, execute = execFileSync, expected, candidate = true } = {}) {
  const assets = validateUpdateArtifacts(directory, version);
  const selected = candidate ? validateApp(join(directory, 'mac-arm64/SwapDesk.app'), version, repository, execute) : expected;
  if (!selected?.inventory?.length || !selected.productInputsSha256) throw new Error('Update candidate requires a verified app inventory');
  if (expected && JSON.stringify(selected) !== JSON.stringify(expected)) throw new Error('Update candidate app differs from its verification manifest');
  for (const name of assets.artifacts.filter(name => /\.(zip|dmg)$/.test(name))) {
    const root = mkdtempSync(join(tmpdir(), 'swapdesk-update-archive-'));
    const image = join(directory, name), ownedDevices = new Set();
    let bodyError;
    try {
      let app;
      if (name.endsWith('.zip')) {
        const listing = String(execute('/usr/bin/unzip', ['-Z1', join(directory, name)], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }));
        if (!listing.split(/\r?\n/).filter(Boolean).every(path => !path.startsWith('/') && !path.split('/').includes('..') && /^(SwapDesk\.app\/|__MACOSX\/)/.test(path))) throw new Error('Update ZIP contains unexpected paths');
        const details = String(execute('/usr/bin/unzip', ['-Z', '-l', join(directory, name)], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }));
        for (const line of details.split(/\r?\n/)) {
          const entry = /^l[rwxstST-]{9}\s+\S+\s+\S+\s+\d+\s+\S+\s+\d+\s+\S+\s+\S+\s+\S+\s+(.+)$/.exec(line);
          if (!entry) continue;
          const link = String(execute('/usr/bin/unzip', ['-p', join(directory, name), entry[1]], { encoding: 'utf8', maxBuffer: 4096 }));
          const target = posix.normalize(posix.join(posix.dirname(entry[1]), link));
          if (posix.isAbsolute(link) || !/^(SwapDesk\.app\/|__MACOSX\/)/.test(target)) throw new Error('Update ZIP link escapes its extraction root');
        }
        execute('/usr/bin/ditto', ['-x', '-k', join(directory, name), root], { stdio: 'pipe' });
        app = join(root, 'SwapDesk.app');
      } else {
        const mount = join(root, 'volume'); mkdirSync(mount);
        const before = imageDevices(image, execute), failures = [];
        for (let attempt = 0; ; attempt++) {
          let failure;
          try { execute('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mount, image], { stdio: 'pipe' }); }
          catch (error) { failure = error; failures.push(error); }
          finally { for (const device of imageDevices(image, execute)) if (!before.has(device)) ownedDevices.add(device); }
          if (!failure) break;
          detachImage(image, ownedDevices, execute); ownedDevices.clear();
          if (attempt === 2) throw new AggregateError(failures, `Unable to mount owned update image: ${name}`);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500 * (attempt + 1));
        }
        app = join(mount, 'SwapDesk.app');
      }
      const actual = validateApp(app, version, repository, execute);
      if (JSON.stringify(actual) !== JSON.stringify(selected)) throw new Error(`Update archive app differs from the verified candidate: ${name}`);
    } catch (error) { bodyError = error; throw error; }
    finally {
      try { if (name.endsWith('.dmg')) detachImage(image, ownedDevices, execute); }
      catch (cleanup) { throw new AggregateError(bodyError ? [bodyError, cleanup] : [cleanup], `Update image cleanup failed; owned extraction retained at ${root}`); }
      rmSync(root, { recursive: true, force: true });
    }
  }
  return { assets, ...selected };
}

export function captureUpdateCandidate(directory, version, repository, options = {}) {
  const validated = validateUpdateContents(directory, version, { repository, ...options });
  const files = [...validated.assets.artifacts, validated.assets.metadata].map(file => ({ file, sha256: fileDigest(join(directory, file)) }));
  const receipt = { schema: 1, version, repository: repositoryName(repository), files, inventory: validated.inventory, productInputsSha256: validated.productInputsSha256, sourceCommit: validated.sourceCommit };
  writeFileSync(join(directory, 'update-candidate.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  return validated.assets;
}
