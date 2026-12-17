import { extractFile, getRawHeader } from '@electron/asar';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export function dependencyInventory(lock) {
  const inventory = [];
  for (const [directory, entry] of Object.entries(lock.packages).sort(([a], [b]) => a.localeCompare(b))) {
    if (!directory || entry.dev) continue;
    if (!lstatSync(directory, { throwIfNoEntry: false }) && entry.optional) continue;
    const hash = createHash('sha256'), notices = [];
    function walk(relative) {
      for (const name of readdirSync(join(directory, relative)).sort()) {
        if (name === 'node_modules') continue;
        const file = join(relative, name);
        const absolute = join(directory, file), stat = lstatSync(absolute);
        if (stat.isDirectory()) walk(file);
        else {
          if (!stat.isFile()) throw new Error(`Unexpected runtime dependency entry: ${absolute}`);
          if (/^(?:licen[cs]es?|notice|copyright|copying|authors|patents|ofl|attribution)(?:[.-].+)?$/i.test(name)) notices.push(file);
          hash.update(JSON.stringify([file, stat.mode & 0o111, sha256(readFileSync(absolute))]) + '\n');
        }
      }
    }
    walk('');
    inventory.push({ directory, name: directory.split('node_modules/').at(-1), version: entry.version, sha256: hash.digest('hex'), notices });
  }
  return inventory;
}

const ignoredManifestFields = new Set(['dist', 'gitHead', 'build', 'jspm', 'ava', 'xo', 'nyc', 'eslintConfig', 'contributors', 'bundleDependencies', 'tags', 'scripts', 'keywords', 'bugs', 'babel']);
function sameManifest(input, packaged) {
  const original = JSON.parse(input), actual = JSON.parse(packaged);
  for (const key of Object.keys(original)) {
    if (!(key in actual) && (ignoredManifestFields.has(key) || key.startsWith('_'))) delete original[key];
  }
  return isDeepStrictEqual(original, actual);
}
function unsignedPayload(bytes, verifySignature) {
  const root = mkdtempSync(join(tmpdir(), 'swapdesk-dependency-signature-')), file = join(root, 'payload');
  try {
    writeFileSync(file, bytes, { mode: 0o700 });
    if (verifySignature) execFileSync('/usr/bin/codesign', ['--verify', '--strict', file], { stdio: 'pipe' });
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--identifier', 'com.swapdesk.receipt', file], { stdio: 'pipe' });
    execFileSync('/usr/bin/codesign', ['--remove-signature', file], { stdio: 'pipe' });
    return readFileSync(file);
  } finally { rmSync(root, { recursive: true, force: true }); }
}
function matches(archive, installed, relative) {
  const original = readFileSync(join(installed, relative));
  const packaged = extractFile(archive.path, join(archive.directory, relative));
  if (basename(installed) === 'node-pty' && /^(?:build\/Release\/(?:pty\.node|spawn-helper)|bin\/darwin-[^/]+\/node-pty\.node)$/.test(relative)) {
    const symbols = execFileSync('/usr/bin/nm', ['-ap', '-'], { input: packaged, encoding: 'utf8', stdio: 'pipe' });
    if (/\b(?:SO|OSO)[ \t]+\//.test(symbols)) throw new Error(`Packaged node-pty contains an absolute build path in its debug map: ${relative}`);
  }
  if (original.equals(packaged)) return true;
  if (relative === 'package.json' || relative.endsWith('/package.json')) return sameManifest(original, packaged);
  if (['cffaedfe', 'feedfacf', 'cafebabe', 'bebafeca', 'cefaedfe', 'feedface'].includes(original.subarray(0, 4).toString('hex'))) {
    return unsignedPayload(original, false).equals(unsignedPayload(packaged, true));
  }
  return false;
}

export function verifyPackagedDependencies(path, inventory) {
  const seen = new Set();
  function verifyModules(directory, tree) {
    for (const [name, child] of Object.entries(tree.files ?? {})) {
      const root = join(directory, name);
      if (name.startsWith('@')) { verifyModules(root, child); continue; }
      const pkg = JSON.parse(extractFile(path, join(root, 'package.json')));
      const moduleName = root.split('node_modules/').at(-1);
      const sources = inventory.filter(item => item.name === moduleName && item.version === pkg.version);
      if (!sources.length || sources.some(source => source.sha256 !== sources[0].sha256)) throw new Error(`Unverified or ambiguous packaged dependency: ${root}`);
      for (const source of sources) seen.add(source.directory);
      const source = sources[0].directory;
      // Bundled libraries still ship their notices, including those nested in a subtree.
      const missingNotices = new Set(sources[0].notices);
      function walk(relative, node) {
        for (const [name, entry] of Object.entries(node.files)) {
          const file = join(relative, name);
          if (file === 'node_modules') verifyModules(join(root, file), entry);
          else if (entry.files) walk(file, entry);
          else {
            if (entry.link || !matches({ path, directory: root }, source, file)) throw new Error(`Packaged dependency content differs: ${root}/${file}`);
            missingNotices.delete(file);
          }
        }
      }
      walk('', child);
      for (const file of missingNotices) throw new Error(`Missing dependency notice: ${root}/${file}`);
    }
  }
  verifyModules('node_modules', getRawHeader(path).header.files.node_modules ?? {});
  for (const entry of inventory) if (!seen.has(entry.directory)) throw new Error(`Missing packaged runtime dependency: ${entry.directory}`);
}
