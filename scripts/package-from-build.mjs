import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { resolve, sep } from 'node:path';
import { mkdirSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { verifyBuildInputs, verifyPackagedBuild } from './release-inputs.mjs';
import { argument, verifyPackagePlatform } from './native-target.mjs';
import { developmentIdentity, updateBuildConfig, signingQualifier, verifySigningIdentity } from './update-release.mjs';
import { captureUpdateCandidate } from './update-contents.mjs';
import { run } from './release-preflight.mjs';
export { run };
export async function packageFromBuild(argv = process.argv.slice(2)) {
  const receipt = verifyBuildInputs();
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('Release packaging requires macOS Apple Silicon');
  const explicitOutput = argument(argv, '--output');
  const output = resolve(explicitOutput ?? `artifacts/release/package-${Date.now()}-${process.pid}`);
  if (output === resolve('release') || output.startsWith(resolve('release') + sep)) throw new Error('Packaging requires a candidate outside the delivery directory');
  if (existsSync(output)) throw new Error('Package output must be a fresh candidate directory');
  mkdirSync(output, { recursive: true });
  const identity = process.env.SWAPDESK_SIGN_IDENTITY, development = developmentIdentity(identity);
  const updates = argv.includes('--updates');
  if (updates && !explicitOutput) throw new Error('Update assets require --output outside the delivery directory');
  const args = ['node_modules/electron-builder/out/cli/cli.js', '--publish', 'never', '--mac', ...(updates ? ['zip', 'dmg'] : ['dir']), '--arm64', '--config.npmRebuild=false', '--config.mac.notarize=false', `--config.directories.output=${output}`];
  if (updates) {
    const config = updateBuildConfig({ repository: process.env.SWAPDESK_UPDATE_REPOSITORY, identity, notaryProfile: process.env.SWAPDESK_NOTARY_PROFILE, afterSign: resolve('scripts/notarize-update.cjs') });
    const base = JSON.parse(readFileSync('package.json', 'utf8')).build;
    const merged = { ...base, ...config, mac: { ...base.mac, ...config.mac }, directories: { ...base.directories, output } };
    const configFile = resolve(output, 'update-builder.json');
    writeFileSync(configFile, JSON.stringify(merged, null, 2));
    args.push('--config', configFile);
  }
  if (development) args.push(`--config.mac.identity=${identity}`);
  else if (identity) { args.push(`--config.mac.identity=${signingQualifier(identity)}`, '--config.mac.hardenedRuntime=true', '--config.mac.entitlements=resources/entitlements.mac.plist', '--config.mac.entitlementsInherit=resources/entitlements.mac.plist'); }
  await run(process.execPath, args, { env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: identity ? 'true' : 'false' } });
  if (identity) {
    const signature = spawnSync('/usr/bin/codesign', ['--display', '--verbose=4', resolve(output, 'mac-arm64/SwapDesk.app')], { encoding: 'utf8' });
    if (signature.status !== 0) throw new Error('Cannot read the packaged signature');
    verifySigningIdentity(identity, signature.stderr + signature.stdout);
  }
  verifyBuildInputs();
  const packagedReceipt = verifyPackagedBuild(resolve(output, 'mac-arm64/SwapDesk.app'), receipt);
  verifyPackagePlatform(resolve(output, 'mac-arm64/SwapDesk.app'));
  const app = resolve(output, 'mac-arm64/SwapDesk.app');
  const updateAssets = updates ? captureUpdateCandidate(output, receipt.version, process.env.SWAPDESK_UPDATE_REPOSITORY) : null;
  process.stdout.write(`Packaged app: ${app}\n`);
  return { output, app, receipt: packagedReceipt, signed: Boolean(identity) && !development, notarized: updates, updateAssets };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await packageFromBuild();
