import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { argument, fileDigest } from './release-preflight.mjs';
import { publicTag, promoteStable } from './stable-promotion.mjs';
import { repositoryName, validateUpdateArtifacts } from './update-release.mjs';
import { requiredReleaseChecks } from './release-inputs.mjs';
import { validateUpdateContents } from './update-contents.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const lockDigest = () => digest(readFileSync('package-lock.json'));

function passedSecurity(bytes, lockSha256) {
  const report = JSON.parse(bytes);
  if (report.schema !== 1 || report.status !== 'passed' || report.lockSha256 !== lockSha256
    || !Number.isFinite(Date.parse(report.checkedAt)) || !Array.isArray(report.checks) || !report.checks.length
    || report.checks.some(check => typeof check.name !== 'string' || !check.name || check.error || !Array.isArray(check.findings)
      || check.findings.some(issue => issue.status !== 'reviewed-development-exposure'))) {
    throw new Error('Release security review is incomplete or the candidate lock has changed');
  }
  if (new Set(report.checks.map(check => check.name)).size !== report.checks.length) throw new Error('Duplicate release security result');
  return report;
}

export function stageDraft({ execute, name, version, tag, directory, notes, files, resumeDraft }) {
  const title = 'SwapDesk ' + version;
  const normalize = text => text.replace(/\r\n/g, '\n').trimEnd();
  const body = normalize(readFileSync(notes, 'utf8'));
  const view = () => JSON.parse(execute('gh', ['release', 'view', tag, '--repo', name, '--json',
    'id,tagName,name,body,isDraft,isPrerelease,assets'], { encoding: 'utf8' }));
  const verify = remote => {
    if (remote.isDraft !== true) throw new Error('Release is not a draft. Inspect publication status before retrying');
    if (!remote.id || remote.tagName !== tag || remote.name !== title || remote.isPrerelease !== false ||
        typeof remote.body !== 'string' || normalize(remote.body) !== body || !Array.isArray(remote.assets)) {
      throw new Error('Draft identity or notes differ from this candidate');
    }
    const names = new Set(remote.assets.map(asset => asset.name));
    if (names.size !== remote.assets.length || [...names].some(name => !files.some(file => file.file === name))) {
      throw new Error('Unexpected draft assets. Preserve the existing draft for review');
    }
    return names;
  };
  const download = (into, subset) => {
    execute('gh', ['release', 'download', tag, '--repo', name, '--dir', into], { stdio: 'inherit' });
    for (const file of subset) {
      const path = join(into, file.file);
      if (!lstatSync(path).isFile() || fileDigest(path) !== file.sha256) throw new Error('Draft asset differs from this candidate. Preserve the existing draft for review');
    }
  };
  if (!resumeDraft) {
    execute('gh', ['release', 'create', tag, '--repo', name, '--verify-tag', '--draft', '--title', title, '--notes-file', notes], { stdio: 'inherit' });
  }
  const initial = view(), present = verify(initial);
  if (present.size) {
    if (!resumeDraft) throw new Error('Unexpected assets on a new release draft');
    const existing = mkdtempSync(join(tmpdir(), 'swapdesk-existing-draft-'));
    try { download(existing, files.filter(item => present.has(item.file))); }
    finally { rmSync(existing, { recursive: true, force: true }); }
  }
  const missing = files.filter(item => !present.has(item.file));
  if (missing.length) execute('gh', ['release', 'upload', tag, ...missing.map(item => join(directory, item.file)), '--repo', name], { stdio: 'inherit' });
  const complete = () => {
    const remote = view(), names = verify(remote);
    if (remote.id !== initial.id || names.size !== files.length) throw new Error('Draft asset readback failed; release remains unpublished');
    return remote.assets.map(({ id, name, size, updatedAt, digest }) => JSON.stringify([name, id, size, updatedAt, digest])).sort().join('\n');
  };
  const approved = complete();
  return {
    download: into => download(into, files),
    confirm() { if (approved !== complete()) throw new Error('Draft assets changed during verification'); },
  };
}

export function publishUpdate({ directory, repository, notes, resumeDraft = false, execute = execFileSync }) {
  const name = repositoryName(repository);
  const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
  const receipt = JSON.parse(readFileSync(join(directory, 'update-candidate.json'), 'utf8'));
  if (receipt.schema !== 1 || receipt.version !== version || repositoryName(receipt.repository) !== name) throw new Error('Update candidate verification manifest does not match this release');
  const verification = JSON.parse(readFileSync(join(directory, 'validation-manifest.json'), 'utf8'));
  if (verification.schema !== 1 || verification.version !== version || verification.sourceCommit !== receipt.sourceCommit || verification.productInputsSha256 !== receipt.productInputsSha256 || verification.signature !== 'developer-id' || verification.notarized !== true || !Array.isArray(verification.validation) || requiredReleaseChecks.some(name => !verification.validation.some(check => check.name === name && check.result === 'passed')) || verification.validation.some(check => check.result !== 'passed')) throw new Error('Update candidate requires completed signed release validation');
  const exported = readFileSync(join(directory, 'public-export.json'));
  const publicSource = verification.publicSource;
  const manifest = JSON.parse(exported);
  if (!publicSource || createHash('sha256').update(exported).digest('hex') !== publicSource.manifestSha256 ||
      publicSource.sourceCommit !== verification.sourceCommit || manifest.sourceCommit !== verification.sourceCommit ||
      manifest.tree !== publicSource.tree || manifest.version !== version || !Array.isArray(manifest.files) || !manifest.files.length) {
    throw new Error('Invalid committed public export receipt');
  }
  const auditReference = verification.security, checksDirectory = join(directory, 'checks');
  if (auditReference?.file !== 'checks/security.json' || !/^[a-f0-9]{64}$/.test(auditReference.sha256)
    || !lstatSync(checksDirectory).isDirectory() || !lstatSync(join(directory, auditReference.file)).isFile()) {
    throw new Error('Signed release validation is missing its private security receipt');
  }
  const savedAudit = readFileSync(join(directory, auditReference.file)), lockSha256 = lockDigest();
  if (digest(savedAudit) !== auditReference.sha256) throw new Error('Release security receipt checksum differs from the verified candidate');
  const original = passedSecurity(savedAudit, lockSha256);
  if (!/^[a-f0-9]{40}$/.test(receipt.sourceCommit)
    || digest(execute('git', ['--no-replace-objects', 'show', receipt.sourceCommit + ':package-lock.json'], { stdio: 'pipe' })) !== lockSha256) {
    throw new Error('Release security lock differs from the committed candidate source');
  }
  const expectedFiles = validateUpdateArtifacts(directory, version);
  const files = [...expectedFiles.artifacts, expectedFiles.metadata].map(file => ({ file, sha256: fileDigest(join(directory, file)) }));
  if (JSON.stringify(files) !== JSON.stringify(receipt.files)) throw new Error('Update assets differ from the verified candidate manifest');
  const expectedApp = { inventory: receipt.inventory, productInputsSha256: receipt.productInputsSha256, sourceCommit: receipt.sourceCommit };
  const { assets: validated } = validateUpdateContents(directory, version, { repository, execute, expected: expectedApp });
  const noteStat = lstatSync(notes);
  if (!noteStat.isFile() || noteStat.isSymbolicLink() || noteStat.size > 65_536) throw new Error('Release notes must be a regular Markdown file');
  const inspection = JSON.parse(execute('gh', ['repo', 'view', name, '--json', 'nameWithOwner,isPrivate'], { encoding: 'utf8' }));
  if (inspection.isPrivate || inspection.nameWithOwner.toLowerCase() !== name.toLowerCase()) throw new Error('Update publishing requires the selected public repository');
  const tag = `v${version}`;
  const publicCommit = publicTag(execute, name, tag, publicSource.tree);
  const draft = stageDraft({ execute, name, version, tag, directory, notes, files, resumeDraft });
  const downloaded = mkdtempSync(join(tmpdir(), 'swapdesk-release-readback-'));
  try {
    draft.download(downloaded);
    validateUpdateContents(downloaded, version, { repository, execute, expected: expectedApp, candidate: false });
    if (!readFileSync(join(downloaded, validated.metadata)).equals(readFileSync(join(directory, validated.metadata)))) throw new Error('Uploaded metadata differs; release remains unpublished');
  } finally { rmSync(downloaded, { recursive: true, force: true }); }
  // Keep the draft private until advisories have been rechecked for the exact candidate lock.
  const auditPath = join(mkdtempSync(join(checksDirectory, 'publication-')), 'security.json');
  const started = Date.now();
  execute(process.execPath, [fileURLToPath(new URL('./release-security.mjs', import.meta.url)), '--output', auditPath], { stdio: 'inherit' });
  const currentBytes = readFileSync(auditPath), current = passedSecurity(currentBytes, lockSha256);
  const coverage = new Set(current.checks.map(check => check.name));
  if (original.checks.some(check => !coverage.has(check.name)) || Date.parse(current.checkedAt) < started || Date.parse(current.checkedAt) > Date.now() || lockDigest() !== lockSha256
    || current.checks.some(check => check.findings.some(issue => !(Date.parse(issue.expires) > Date.now())))) {
    throw new Error('Publication requires a current security review of the verified candidate');
  }
  promoteStable({ execute, repository: name, tag, commit: publicCommit, tree: publicSource.tree, confirmDraft: draft.confirm });
  return { repository: name, tag, publicCommit, publicTree: publicSource.tree, assets: files.map(item => item.file).sort(), security: { file: auditPath, sha256: digest(currentBytes) } };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2), directory = argument(argv, '--candidate'), notes = argument(argv, '--notes');
  if (!directory || !notes) throw new Error('Usage: npm run publish:update -- --candidate <validated package directory> --notes <Markdown file> [--resume-draft]');
  const result = publishUpdate({ directory: resolve(directory), repository: process.env.SWAPDESK_UPDATE_REPOSITORY, notes: resolve(notes), resumeDraft: argv.includes('--resume-draft') });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
