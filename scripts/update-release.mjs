import { fileDigest } from './release-preflight.mjs';
import { readFileSync, lstatSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { load } from 'js-yaml';

export function updateRepository(value) {
  if (typeof value !== 'string') throw new Error('Set SWAPDESK_UPDATE_REPOSITORY to the public owner/repo');
  const repository = value.replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '');
  const match = /^([a-zA-Z0-9][a-zA-Z0-9-]{0,38})\/([a-zA-Z0-9_.-]{1,100})$/.exec(repository);
  if (!match || ['.', '..'].includes(match[2])) throw new Error('Expected a public GitHub owner/repo or HTTPS repository URL');
  return { owner: match[1], repo: match[2] };
}
export function repositoryName(value) {
  const { owner, repo } = updateRepository(value);
  return owner + '/' + repo;
}
export function signingQualifier(identity) {
  const match = /^Developer ID Application: ([^\r\n]+ \([A-Z0-9]{10}\))$/.exec(identity ?? '');
  if (!match) throw new Error('Expected a full Developer ID Application identity with Team ID');
  return match[1];
}
/**
 * An identity for the owner's own Macs. macOS then knows the next version as the same app and keeps the permissions it was given.
 * Gatekeeper, notarization and automatic updates still need a Developer ID.
 */
export function developmentIdentity(identity) {
  return /^Apple Development: [^\r\n]+ \([A-Z0-9]{10}\)$/.test(identity ?? '');
}
export function verifySigningIdentity(identity, metadata) {
  const fields = metadata.split(/\r?\n/);
  if (developmentIdentity(identity)) {
    // The name of this certificate ends with the ID of the person, not of the team.
    if (!fields.includes('Identifier=app.swapdesk') || !fields.includes('Authority=' + identity) || !/^TeamIdentifier=[A-Z0-9]{10}$/m.test(metadata)) throw new Error('Packaged signature does not match the selected Apple Development identity');
    return;
  }
  const qualifier = signingQualifier(identity);
  const team = qualifier.slice(-11, -1);
  if (!fields.includes('Identifier=app.swapdesk') || !fields.includes('Authority=' + identity) || !fields.includes('TeamIdentifier=' + team) || !/^CodeDirectory .*flags=.*runtime/m.test(metadata)) throw new Error('Packaged signature does not match the selected Developer ID and hardened runtime');
}
export function updateBuildConfig({ repository, identity, notaryProfile, afterSign }) {
  const github = updateRepository(repository);
  const qualifier = signingQualifier(identity);
  if (!notaryProfile) throw new Error('Automatic-update releases require SWAPDESK_NOTARY_PROFILE (notarytool keychain profile)');
  return {
    publish: [{ provider: 'github', ...github, private: false, releaseType: 'release' }],
    afterSign,
    mac: { target: ['zip', 'dmg'], artifactName: 'SwapDesk-${version}-${arch}.${ext}', identity: qualifier, hardenedRuntime: true, notarize: false, entitlements: 'resources/entitlements.mac.plist', entitlementsInherit: 'resources/entitlements.mac.plist' },
  };
}
export function validateUpdateArtifacts(directory, version) {
  const metadata = join(directory, 'latest-mac.yml');
  const metadataStat = lstatSync(metadata);
  if (!metadataStat.isFile() || metadataStat.isSymbolicLink() || metadataStat.size > 65_536) throw new Error('Invalid macOS update metadata');
  const info = load(readFileSync(metadata, 'utf8'));
  if (info?.version !== version || !/^\d+\.\d+\.\d+$/.test(version) || !Array.isArray(info.files) || !info.files.length) throw new Error('Update metadata must describe this stable version');
  const artifacts = [];
  for (const file of info.files) {
    if (typeof file.url !== 'string' || basename(file.url) !== file.url || !/^[a-zA-Z0-9_.-]+\.(zip|dmg)$/.test(file.url) || !file.url.includes(version) || artifacts.includes(file.url)) throw new Error('Update metadata has an invalid or duplicate asset');
    const path = join(directory, file.url), stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Update assets must be regular files');
    const sha512 = fileDigest(path, 'sha512', 'base64');
    if (sha512 !== file.sha512 || stat.size !== file.size) throw new Error('Update asset checksum or size does not match metadata');
    artifacts.push(file.url);
    if (existsSync(`${path}.blockmap`)) {
      const blockmap = lstatSync(`${path}.blockmap`);
      if (!blockmap.isFile() || blockmap.isSymbolicLink()) throw new Error('Invalid blockmap');
      artifacts.push(`${file.url}.blockmap`);
    }
  }
  const zip = info.files.find(file => file.url.endsWith('.zip'));
  if (!zip || !info.files.some(file => file.url.endsWith('.dmg')) || info.path !== zip.url || info.sha512 !== zip.sha512) throw new Error('A macOS update release requires ZIP, DMG and matching legacy ZIP metadata');
  return { version, metadata: 'latest-mac.yml', artifacts, zip: zip.url };
}
