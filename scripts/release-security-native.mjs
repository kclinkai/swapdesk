import { readFileSync } from 'node:fs';
import { parse as parseToml } from 'smol-toml';

// This is the Darwin ARM64 toolchain used to build the shipping app.
// Cargo inventories are source-lock matches, not a claim that every crate is linked.
const assets = [
  { name: 'Electron installer ZIP extractor', binary: '@electron-internal/extract-zip/index.darwin-universal.node',
    binarySha256: '94f79393c47cff7fce97d303e3fd58397179a21c48b1fd8d4fa705d608414154',
    lock: 'https://raw.githubusercontent.com/electron/extract-zip/v1.0.10/Cargo.lock', lockSha256: 'a84b1b1948a0486788a12fdf4f62b4e97d79ebfb3797f46b5f9d889424c2e79a' },
  { name: 'Rolldown', binary: '@rolldown/binding-darwin-arm64/rolldown-binding.darwin-arm64.node',
    binarySha256: '327fb9fd7339dc89cb89c8ae1463fae0efc793fdafe24b7ed134f0731081110e',
    lock: 'https://raw.githubusercontent.com/rolldown/rolldown/v1.4.0/Cargo.lock', lockSha256: '44e27ae081926214246ba406cbb7fd943ab423c65e663b61435791c6ccc7c492',
    reviewedAdvisories: '590f4692232078170f901f10693d0c8db9b1d00ca1526014b3e95d5f94140e59' },
  { name: 'Lightning CSS', binary: 'lightningcss-darwin-arm64/lightningcss.darwin-arm64.node',
    binarySha256: 'aee1601d7145d89f262d4c777f308ef06ed53046ee49b780d31a98f02db2e253',
    lock: 'https://raw.githubusercontent.com/parcel-bundler/lightningcss/v1.33.0/Cargo.lock', lockSha256: '907581b789997511b0e60ec6eea0e9e42f29cea5705bf641c5b7a112b2731794',
    reviewedAdvisories: 'aac30bae27afb9f0290a1bcec876dd453f25734844ac848655965085325205fe' },
  { name: 'esbuild', binary: '@esbuild/darwin-arm64/bin/esbuild', go: '1.26.5',
    binarySha256: '10b6243df618d374bb2d5c9cfbe7052e1405f6aa4e53a6164f11a91b9f2e1384',
    reviewedAdvisories: 'da02e3d84e59837577b05983d143e58a13e4ad10e9c93dbd83c896fab981c90d' },
];

export async function inspectNativeTools({ sourceBytes, jsonSource, sha256, now, reviewExpires, readOsv }) {
  const inventory = await Promise.all(assets.map(async asset => {
    const binary = readFileSync('node_modules/' + asset.binary), binarySha256 = sha256(binary);
    if (binarySha256 !== asset.binarySha256) throw new Error('Reassess native build tool and its upstream dependencies: ' + asset.name);
    let packages, ecosystem;
    if (asset.go) {
      if (!binary.includes('go' + asset.go)) throw new Error('Embedded Go toolchain marker changed');
      packages = [{ name: 'stdlib', version: asset.go }]; ecosystem = 'Go';
    } else {
      const bytes = await sourceBytes(asset.lock);
      if (sha256(bytes) !== asset.lockSha256) throw new Error('Upstream Cargo.lock changed: ' + asset.name);
      const entries = parseToml(bytes.toString()).package.filter(row => row.source?.startsWith('registry+'));
      packages = [...new Map(entries.map(({ name, version }) => [name + '@' + version, { name, version }])).values()];
      if (!packages.length) throw new Error('No registry packages in upstream Cargo.lock: ' + asset.name);
      ecosystem = 'crates.io';
    }
    const { data, sha256: responseSha256 } = await jsonSource('https://api.osv.dev/v1/querybatch', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
        queries: packages.map(({ name, version }) => ({ package: { ecosystem, name }, version })),
      }) });
    const advisories = readOsv(data, packages.map(pkg => [pkg]))
      .map(issue => issue.name + '@' + issue.version + ' ' + issue.id + ' ' + issue.modified).sort();
    const current = sha256(advisories.join('\n'));
    const status = !advisories.length ? 'clear' : asset.reviewedAdvisories === current && now.getTime() < Date.parse(reviewExpires)
      ? 'reviewed-development-exposure' : 'needs-review';
    return { name: asset.name, binarySha256, upstream: asset.lock ?? ('Go ' + asset.go), lockSha256: asset.lockSha256,
      sourcePackages: packages.length, responseSha256, advisories, status };
  }));
  return { inventory, findings: inventory.filter(item => item.advisories.length).map(item => ({ name: item.name, status: item.status,
    matches: item.advisories.length, owner: 'release-toolchain', expires: reviewExpires, reason: 'Build tool uses local trusted sources. Review its binary, source graph and reachable calls on change.' })) };
}
