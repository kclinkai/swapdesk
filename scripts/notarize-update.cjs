const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { mkdtemp, rm } = require('node:fs/promises');
const { join } = require('node:path');
const execute = promisify(execFile);

module.exports = async context => {
  const profile = process.env.SWAPDESK_NOTARY_PROFILE;
  if (!profile) throw new Error('Missing notarytool keychain profile');
  const app = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  const { verifySigningIdentity } = await import('./update-release.mjs');
  const signature = await execute('/usr/bin/codesign', ['--display', '--verbose=4', app]);
  verifySigningIdentity(process.env.SWAPDESK_SIGN_IDENTITY, signature.stderr + signature.stdout);
  await execute('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
  const candidate = await mkdtemp(join(context.appOutDir, '.swapdesk-notary-'));
  try {
    const archive = join(candidate, 'upload.zip');
    await execute('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, archive]);
    const result = await execute('/usr/bin/xcrun', ['notarytool', 'submit', archive, '--keychain-profile', profile, '--wait', '--output-format', 'json'], { timeout: 30 * 60 * 1000, maxBuffer: 1024 * 1024 });
    if (JSON.parse(result.stdout).status !== 'Accepted') throw new Error('Apple did not accept this update candidate');
    await execute('/usr/bin/xcrun', ['stapler', 'staple', app]);
    await execute('/usr/bin/xcrun', ['stapler', 'validate', app]);
    await execute('/usr/sbin/spctl', ['--assess', '--type', 'execute', app]);
  } finally { await rm(candidate, { recursive: true, force: true }); }
};
