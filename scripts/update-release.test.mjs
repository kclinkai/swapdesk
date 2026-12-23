import { finished } from 'node:stream/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import macCodeSign from 'app-builder-lib/out/codeSign/macCodeSign.js';
import { MacTargetHelper } from 'app-builder-lib/out/mac/MacTargetHelper.js';
import { createPackage } from '@electron/asar';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, symlinkSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { dump } from 'js-yaml';
import { getConfig, validateConfiguration } from 'app-builder-lib/out/util/config/config.js';
import { updateRepository, updateBuildConfig, verifySigningIdentity, validateUpdateArtifacts } from './update-release.mjs';
import { requiredReleaseChecks } from './release-inputs.mjs';
import { captureUpdateCandidate, validateUpdateContents } from './update-contents.mjs';
import { publishUpdate, stageDraft } from './publish-update.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'swapdesk-update-assets-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const version = JSON.parse(readFileSync('package.json')).version;
  const files = ['zip', 'dmg'].map(ext => {
    const url = `SwapDesk-${version}-arm64.${ext}`, bytes = Buffer.from(`test-only archive ${ext}`); writeFileSync(join(root, url), bytes);
    return { url, size: bytes.length, sha512: createHash('sha512').update(bytes).digest('base64') };
  });
  const metadata = { version, files, path: files[0].url, sha512: files[0].sha512, releaseDate: new Date(0).toISOString() };
  const save = () => writeFileSync(join(root, 'latest-mac.yml'), dump(metadata)); save();
  return { root, version, metadata, save };
}

async function archiveFixture(t) {
  const f = fixture(t), app = join(f.root, 'mac-arm64/SwapDesk.app'), contents = join(app, 'Contents'), resources = join(contents, 'Resources'), source = join(f.root, 'asar-source');
  mkdirSync(resources, { recursive: true }); mkdirSync(join(source, 'dist-electron'), { recursive: true });
  writeFileSync(join(contents, 'Info.plist'), `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>${f.version}</string><key>CFBundleIdentifier</key><string>app.swapdesk</string></dict></plist>`);
  writeFileSync(join(resources, 'app-update.yml'), dump({ provider: 'github', owner: 'Example', repo: 'SwapDesk' }));
  symlinkSync('app-update.yml', join(resources, 'owned-resource-link'));
  writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'swapdesk', version: f.version, main: 'dist-electron/main.cjs' }));
  writeFileSync(join(source, 'dist-electron/build-inputs.json'), JSON.stringify({ schema: 1, version: f.version, inputs: { digest: 'a'.repeat(64), commit: 'a'.repeat(40) } }));
  await finished(await createPackage(source, join(resources, 'app.asar')));
  for (const file of f.metadata.files) {
    const path = join(f.root, file.url); rmSync(path);
    if (file.url.endsWith('.zip')) execFileSync('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, path]);
    else execFileSync('/usr/bin/hdiutil', ['create', '-srcfolder', join(f.root, 'mac-arm64'), '-volname', 'SwapDesk test', '-fs', 'HFS+', '-format', 'UDZO', path], { stdio: 'pipe' });
    const bytes = readFileSync(path); file.size = bytes.length; file.sha512 = createHash('sha512').update(bytes).digest('base64');
  }
  f.metadata.path = f.metadata.files[0].url; f.metadata.sha512 = f.metadata.files[0].sha512; f.save();
  const lockSha256 = createHash('sha256').update(readFileSync('package-lock.json')).digest('hex');
  const auditBytes = () => JSON.stringify({ schema: 1, checkedAt: new Date().toISOString(), status: 'passed', lockSha256,
    checks: [{ name: 'fixture', findings: [] }] });
  const local = (command, args, options) => command === 'git' && args.at(-1) === 'a'.repeat(40) + ':package-lock.json'
    ? readFileSync('package-lock.json') : command === process.execPath && args[0]?.endsWith('/release-security.mjs')
    ? writeFileSync(args[2], auditBytes()) : command === 'gh' ? (() => { throw new Error('Owned release fixture refuses external gh commands'); })() : ['/usr/bin/codesign', '/usr/bin/xcrun', '/usr/sbin/spctl'].includes(command) ? '' : execFileSync(command, args, { stdio: 'pipe', ...options });
  captureUpdateCandidate(f.root, f.version, 'https://github.com/Example/SwapDesk.git', { execute: local });
  assert.equal(JSON.parse(readFileSync(join(f.root, 'update-candidate.json'))).repository, 'Example/SwapDesk');
  const sourceCommit = 'a'.repeat(40), tree = 'b'.repeat(40);
  const exported = JSON.stringify({ sourceCommit, tree, version: f.version, files: [{ path: 'README.md', sha256: 'c'.repeat(64) }] });
  const publicSource = { sourceCommit, tree, manifestSha256: createHash('sha256').update(exported).digest('hex') };
  writeFileSync(join(f.root, 'public-export.json'), exported);
  mkdirSync(join(f.root, 'checks'));
  const security = { file: 'checks/security.json' }, bytes = auditBytes();
  writeFileSync(join(f.root, security.file), bytes);
  security.sha256 = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(join(f.root, 'validation-manifest.json'), JSON.stringify({ schema: 1, version: f.version, sourceCommit, publicSource, security, productInputsSha256: 'a'.repeat(64), signature: 'developer-id', notarized: true, validation: requiredReleaseChecks.map(name => ({ name, result: 'passed' })) }));
  return { ...f, app, local, security };
}

function draftInfo(f, body, assets = []) {
  return { id: 'owned', tagName: 'v' + f.version, name: 'SwapDesk ' + f.version, body, isDraft: true, isPrerelease: false, assets };
}
function remoteApi({ tree = 'b'.repeat(40), version = '0.0.0' } = {}) {
  const commit = 'c'.repeat(40);
  let locked = false, current = 'v' + version;
  return args => {
    if (args[0] === 'release' && args[1] === 'edit') { assert.ok(locked); current = args[2]; return ''; }
    if (args[0] !== 'api') return undefined;
    if (args[1] === 'graphql') return JSON.stringify({ data: { repository: { latestRelease: { tagName: current } } } });
    if (args[1] === '--method') {
      if (args[2] === 'POST' && locked) throw new Error('Publication lock exists');
      locked = args[2] === 'POST'; return '';
    }
    if (args[1].includes('/commits/')) return JSON.stringify({ tree: { sha: tree } });
    if (args[1].includes('/ref/heads/')) assert.ok(locked);
    return JSON.stringify({ object: { type: 'commit', sha: commit } });
  };
}

test('update build configuration resolves through the real builder without secrets and refuses incomplete signing inputs', async t => {
  const repository = 'Example/SwapDesk', identity = 'Developer ID Application: Example (ABCD123456)', notaryProfile = 'owned-test-keychain-profile';
  const config = updateBuildConfig({ repository, identity, notaryProfile, afterSign: join(process.cwd(), 'scripts/notarize-update.cjs') });
  assert.equal(config.mac.identity, 'Example (ABCD123456)');
  const own = 'Apple Development: Example (EFGH123456)', old = macCodeSign.findIdentityRawResult;
  try {
    macCodeSign.findIdentityRawResult = Promise.resolve([own, identity].map(name => 'a'.repeat(40) + ' "' + name + '"'));
    const selected = await MacTargetHelper.prototype.findSigningIdentity.call({}, false, false, config.mac.identity, null, config.mac);
    assert.equal(selected.name, identity);
    assert.equal((await MacTargetHelper.prototype.findSigningIdentity.call({}, false, false, own, null, {})).name, own);
  } finally { macCodeSign.findIdentityRawResult = old; }
  const signature = `Identifier=app.swapdesk\nAuthority=${identity}\nTeamIdentifier=ABCD123456\nCodeDirectory flags=0x10000(runtime)`;
  verifySigningIdentity(identity, signature);
  assert.throws(() => verifySigningIdentity(identity, signature.replace('TeamIdentifier=ABCD123456', 'TeamIdentifier=XXXXXXXXXX')), /signature/);
  // The owner's certificate signs an app for the owner's Macs, never an update for other people.
  const ownSignature = `Identifier=app.swapdesk\nAuthority=${own}\nTeamIdentifier=ABCD123456\nCodeDirectory flags=0x0(none)`;
  verifySigningIdentity(own, ownSignature);
  for (const [from, to] of [[own, identity], ['ABCD123456', 'not set'], ['app.swapdesk', 'app.other']])
    assert.throws(() => verifySigningIdentity(own, ownSignature.replace(from, to)), /signature/);
  assert.throws(() => updateBuildConfig({ repository, identity: own, notaryProfile }), /Developer ID/);
  const base = JSON.parse(readFileSync('package.json')).build;
  const merged = { ...base, ...config, mac: { ...base.mac, ...config.mac } };
  await validateConfiguration(await getConfig(process.cwd(), null, merged));
  assert.deepEqual(config.mac.target, ['zip', 'dmg']); assert.equal(config.publish[0].private, false); assert.equal(config.mac.hardenedRuntime, true);
  assert.equal(JSON.stringify(config).includes(notaryProfile), false);
  assert.throws(() => updateBuildConfig({ repository }), /Developer ID/);
  assert.throws(() => updateBuildConfig({ repository, identity }), /notarytool/);
  assert.deepEqual(updateRepository('https://github.com/Example/SwapDesk.git'), { owner: 'Example', repo: 'SwapDesk' });
  for (const value of ['http://github.com/Example/SwapDesk', 'https://token@github.com/Example/SwapDesk', 'Example/SwapDesk?token=secret', 'Example/..']) assert.throws(() => updateRepository(value));
});

test('macOS metadata validates the actual ZIP and DMG bytes and rejects corruption, traversal and symlink assets', t => {
  const f = fixture(t); const checked = validateUpdateArtifacts(f.root, f.version); assert.equal(checked.artifacts.length, 2);
  writeFileSync(join(f.root, f.metadata.files[0].url), 'corrupt'); assert.throws(() => validateUpdateArtifacts(f.root, f.version), /checksum/);
  f.metadata.files[0].url = '../escape.zip'; f.save(); assert.throws(() => validateUpdateArtifacts(f.root, f.version), /invalid/);
  f.metadata.files[0].url = `SwapDesk-${f.version}-arm64.zip`; rmSync(join(f.root, f.metadata.files[0].url));
  symlinkSync(join(f.root, f.metadata.files[1].url), join(f.root, f.metadata.files[0].url)); f.save();
  assert.throws(() => validateUpdateArtifacts(f.root, f.version), /regular/);
});

test('release publishing binds extracted ZIP and DMG apps and downloaded draft assets before publication', async t => {
  const f = await archiveFixture(t);
  const notes = join(f.root, 'notes.md'); writeFileSync(notes, 'Test-only release notes'); const commands = [];
  const api = remoteApi();
  const execute = (command, args, options) => {
    const apiResult = command === 'gh' ? api(args) : undefined;
    commands.push({ command, args });
    if (apiResult !== undefined) return apiResult;
    if (command === 'gh' && args[0] === 'repo') return JSON.stringify({ nameWithOwner: 'Example/SwapDesk', isPrivate: false });
    if (command === 'gh' && args[1] === 'view') return JSON.stringify(draftInfo(f, 'Test-only release notes',
      commands.some(({ args }) => args[1] === 'upload') ? [...f.metadata.files.map(file => ({ name: file.url })), { name: 'latest-mac.yml' }] : []));
    if (command === 'gh' && args[1] === 'download') for (const file of [...f.metadata.files.map(file => file.url), 'latest-mac.yml']) copyFileSync(join(f.root, file), join(args[args.indexOf('--dir') + 1], file));
    if (command === 'gh') return '';
    return f.local(command, args, options);
  };
  const published = publishUpdate({ directory: f.root, repository: 'https://github.com/Example/SwapDesk.git', notes, execute });
  assert.equal(createHash('sha256').update(readFileSync(published.security.file)).digest('hex'), published.security.sha256);
  const auditIndex = commands.findIndex(({ command, args }) => command === process.execPath && args[0]?.endsWith('/release-security.mjs'));
  assert.ok(auditIndex > commands.findIndex(({ args }) => args[1] === 'download'));
  assert.ok(commands.findIndex(({ args }) => args.includes('--draft=false')) > auditIndex);
  assert.equal(commands.at(-1).args[2], 'DELETE');
  assert.ok(commands.some(({ args }) => args.includes('--verify-tag'))); assert.ok(commands.some(({ args }) => args.includes('--notes-file') && args.includes(notes)));
  commands.length = 0;
  const privateRepo = (command, args, options) => command === 'gh' && args[0] === 'repo' ? JSON.stringify({ nameWithOwner: 'Example/SwapDesk', isPrivate: true }) : execute(command, args, options);
  assert.throws(() => publishUpdate({ directory: f.root, repository: 'Example/SwapDesk', notes, execute: privateRepo }), /public repository/);
  assert.equal(commands.some(({ args }) => args.includes('create')), false);

  commands.length = 0;
  const rejectedAudit = (command, args, options) => {
    if (command === process.execPath && args[0]?.endsWith('/release-security.mjs')) {
      writeFileSync(args[2], JSON.stringify({ schema: 1, status: 'needs-review' })); return;
    }
    return execute(command, args, options);
  };
  assert.throws(() => publishUpdate({ directory: f.root, repository: 'Example/SwapDesk', notes, execute: rejectedAudit }), /security/);
  assert.equal(commands.some(({ args }) => args.includes('--draft=false')), false);
  commands.length = 0;
  const wrongCommit = (command, args, options) => command === 'git' ? Buffer.from('other source lock') : execute(command, args, options);
  assert.throws(() => publishUpdate({ directory: f.root, repository: 'Example/SwapDesk', notes, execute: wrongCommit }), /committed candidate/);
  assert.equal(commands.length, 0);
  writeFileSync(join(f.root, f.security.file), '{}');
  assert.throws(() => publishUpdate({ directory: f.root, repository: 'Example/SwapDesk', notes, execute }), /checksum/);
  assert.equal(commands.length, 0);
});

test('a missing draft asset stops publication and retains the draft for recovery', async t => {
  const f = await archiveFixture(t);
  const notes = join(f.root, 'notes.md'); writeFileSync(notes, 'Fixture'); let published = false;
  const api = remoteApi();
  const execute = (command, args, options) => {
    if (command === 'gh' && args[0] === 'api') return api(args);
    if (command === 'gh' && args[0] === 'repo') return JSON.stringify({ nameWithOwner: 'Example/SwapDesk', isPrivate: false });
    if (command === 'gh' && args[1] === 'view') return JSON.stringify(draftInfo(f, 'Fixture'));
    if (args.includes('--draft=false')) published = true; if (command === 'gh') return ''; return f.local(command, args, options);
  };
  assert.throws(() => publishUpdate({ directory: f.root, repository: 'Example/SwapDesk', notes, execute }), /remains unpublished/); assert.equal(published, false);
});

test('self-consistent text archives are rejected before any repository command', async t => {
  const f = await archiveFixture(t), file = f.metadata.files[0];
  writeFileSync(join(f.root, file.url), 'self-consistent text pretending to be ZIP');
  const bytes = readFileSync(join(f.root, file.url)); file.size = bytes.length; file.sha512 = createHash('sha512').update(bytes).digest('base64'); f.metadata.sha512 = file.sha512; f.save();
  const notes = join(f.root, 'notes.md'); writeFileSync(notes, 'Fixture');
  let gh = 0;
  assert.throws(() => publishUpdate({ directory: f.root, repository: 'Example/SwapDesk', notes, execute(command, args, options) { if (command === 'gh') gh++; return f.local(command, args, options); } }));
  assert.equal(gh, 0);
  assert.throws(() => validateUpdateContents(f.root, f.version, { repository: 'Example/SwapDesk', execute: f.local }));
});

test('an archive containing a different app is rejected despite matching metadata checksums', async t => {
  const f = await archiveFixture(t);
  writeFileSync(join(f.app, 'Contents/Resources/unexpected'), 'changed product');
  const zip = f.metadata.files[0], path = join(f.root, zip.url); rmSync(path);
  execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', f.app, path]);
  rmSync(join(f.app, 'Contents/Resources/unexpected'));
  const bytes = readFileSync(path); zip.size = bytes.length; zip.sha512 = createHash('sha512').update(bytes).digest('base64'); f.metadata.sha512 = zip.sha512; f.save();
  const expected = JSON.parse(readFileSync(join(f.root, 'update-candidate.json')));
  assert.throws(() => validateUpdateContents(f.root, f.version, { repository: 'Example/SwapDesk', execute: f.local, expected: { inventory: expected.inventory, productInputsSha256: expected.productInputsSha256, sourceCommit: expected.sourceCommit } }), /differs/);
});

test('a failed attach after device creation cleans only its owned image before retry', async t => {
  const f = await archiveFixture(t); let injected = false, attachments = 0;
  const execute = (command, args, options) => {
    if (command === '/usr/bin/hdiutil' && args[0] === 'attach') {
      attachments++; const result = f.local(command, args, options);
      if (!injected) { injected = true; throw new Error('Owned attach failed after creating its disk device'); }
      return result;
    }
    return f.local(command, args, options);
  };
  validateUpdateContents(f.root, f.version, { repository: 'Example/SwapDesk', execute });
  assert.ok(injected && attachments >= 2);
  const plist = execFileSync('/usr/bin/hdiutil', ['info', '-plist'], { stdio: 'pipe' });
  const info = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], { input: plist, encoding: 'utf8' }));
  assert.equal(info.images.some(image => String(image['image-path']).startsWith(f.root + '/')), false);
});

test('stable promotion rejects wrong-tree tags, older drafts and concurrent publication', async () => {
  const { publicTag, promoteStable } = await import('./stable-promotion.mjs');
  const commit = 'c'.repeat(40), tree = 'b'.repeat(40), repository = 'Example/SwapDesk', tag = 'v1.0.1';
  const api = remoteApi({ version: '1.1.0' });
  const execute = (_command, args) => api(args);
  assert.throws(() => publicTag(execute, repository, tag, 'd'.repeat(40)), /export tree/);
  assert.throws(() => promoteStable({ execute, repository, tag, commit, tree }), /newer/);
  api(['api','--method','POST']);
  assert.throws(() => promoteStable({ execute, repository, tag, commit, tree }), /lock exists/);
});

test('draft resume matches notes and downloaded bytes, fills only missing files and refuses replacement or published releases', t => {
  const f = fixture(t), notes = join(f.root, 'notes.md');
  writeFileSync(notes, 'Fixture\n');
  const files = [...f.metadata.files.map(file => file.url), 'latest-mac.yml'].map(file => ({
    file, sha256: createHash('sha256').update(readFileSync(join(f.root, file))).digest('hex'),
  }));
  const remote = draftInfo(f, 'Fixture', [{ id: 'zip', name: files[0].file }]);
  const uploads = [];
  let damaged = false;
  const execute = (command, args) => {
    assert.equal(command, 'gh');
    if (args[1] === 'view') return JSON.stringify(remote);
    if (args[1] === 'download') {
      for (const { name } of remote.assets) {
        const target = join(args[args.indexOf('--dir') + 1], name);
        if (damaged) writeFileSync(target, 'wrong');
        else copyFileSync(join(f.root, name), target);
      }
      return;
    }
    assert.equal(args[1], 'upload');
    for (const file of args.slice(3, args.indexOf('--repo'))) {
      const name = file.split('/').at(-1);
      uploads.push(name); remote.assets.push({ id: name, name });
    }
  };
  const resume = () => stageDraft({ execute, name: 'Example/SwapDesk', version: f.version, tag: remote.tagName, directory: f.root, notes, files, resumeDraft: true });
  remote.isDraft = false; assert.throws(resume, /not a draft/);
  remote.isDraft = true; remote.body = 'Other'; assert.throws(resume, /identity or notes/);
  remote.body = 'Fixture'; damaged = true; assert.throws(resume, /asset differs/);
  damaged = false; remote.assets.push({ name: 'extra' }); assert.throws(resume, /Unexpected draft assets/); remote.assets.pop();
  assert.deepEqual(uploads, []);
  const draft = resume();
  assert.deepEqual(uploads, files.slice(1).map(item => item.file));
  draft.confirm();
  uploads.length = 0;
  resume().confirm(); assert.deepEqual(uploads, []);
  remote.assets[0].id = 'replacement';
  assert.throws(draft.confirm, /changed/);
  remote.id = 'other';
  assert.throws(draft.confirm, /readback/);
});

test('publication distinguishes a failed latest readback from a failure before the edit request', async () => {
  const { promoteStable } = await import('./stable-promotion.mjs');
  const commit = 'c'.repeat(40), tree = 'b'.repeat(40), repository = 'Example/SwapDesk', tag = 'v1.0.1';
  const api = remoteApi();
  let requested = false, unlocked = false;
  const execute = (_command, args) => {
    if (args[1] === 'edit') requested = true;
    if (args[2] === 'DELETE') unlocked = true;
    if (requested && args[1] === 'graphql') throw new Error('readback failed');
    return api(args);
  };
  const options = { execute, repository, tag, commit, tree };
  assert.throws(() => promoteStable({ ...options, confirmDraft() { throw new Error('draft changed'); } }), /draft changed/);
  assert.equal(requested, false);
  unlocked = false;
  assert.throws(() => promoteStable(options), /Publication requested/);
  assert.equal(requested && unlocked, true);
});
