import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { reviewedThrough, vendorChecks } from './release-security-sources.mjs';
import { bundledToolPackages } from './release-security-tools.mjs';
import { inspectNativeTools } from './release-security-native.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const registry = 'https://registry.npmjs.org';
const reviewExpires = '2026-12-30T00:00:00Z';
const reviewed = [
  ['host-npm', 'glob', '13.0.7', ['GHSA-qxr8-q827-836c'],
    'Fixed only in glob@14.0.6, which needs dependencies npm@12.2.3 does not bundle. npm passes ignore patterns only when it maps workspaces, and this repository has none.'],
  ['host-npm', 'minimatch', '10.2.5', ['GHSA-g3hv-75wg-m249', 'GHSA-c859-jr93-m5j4'],
    'Fixed only in minimatch@11, which needs a dependency npm@12.2.3 does not bundle. The release passes npm no patterns, workspaces or package queries from outside the repository.'],
  ['host-npm', 'promzard', '4.0.0', ['GHSA-fc4x-77cm-c82f'],
    'No fixed release exists. npm loads promzard only for npm init, and the release runs only npm ci, npm run and npm audit.'],
  ['host-npm', 'tar', '7.5.24', [
    'GHSA-25mm-r35j-6hgm', 'GHSA-343g-5v7x-x325', 'GHSA-3wwj-8j6r-q339', 'GHSA-4pf9-5fpx-xmr6',
    'GHSA-5qxq-cgm8-6j7r', 'GHSA-6wwr-g865-f46r', 'GHSA-72fp-85cc-g945', 'GHSA-7c32-79xj-j3jp',
    'GHSA-9239-v992-p74f', 'GHSA-98v3-7xjr-fg83', 'GHSA-9hmx-4f52-v64x', 'GHSA-ffhw-4r4q-5cwv',
    'GHSA-gvrf-jx37-rjv5', 'GHSA-hqgx-p3r3-2cfg', 'GHSA-jmj2-9c5q-vw73', 'GHSA-mhqm-9wj8-w7r4',
    'GHSA-mpg7-vg3p-wc3m', 'GHSA-p96f-8xj2-g85p', 'GHSA-qv2w-fc3h-pm27', 'GHSA-rgjp-p5j7-w36x',
    'GHSA-wpwg-r92p-fjjh', 'GHSA-xm6h-2993-3ch9',
  ], 'Fixed only in tar@8, whose extract call returns a promise instead of the stream npm@12.2.3 writes to, so npm ci fails. The release extracts only lockfile archives that match their SHA-512 integrity, in an isolated checkout.'],
  ['playwright-bundle', 'semver', '6.3.1', ['GHSA-rfgr-cjwv-66j6'],
    'Playwright 1.66.1 bundles the same copy. Its Babel transform reads version ranges only from this repository.'],
  ['playwright-bundle', 'hono', '4.13.16', ['GHSA-fchq-xxfc-3c5m'],
    'Only the AWS Lambda adapters are affected. Playwright bundles the Node.js server adapter and the WebSocket helper, not those.'],
  ['vite-bundle', 'postcss-selector-parser', '7.1.6', ['GHSA-67xj-gfww-g738'],
    'Vite 8.4.5 bundles the same copy. Vite parses selectors only for CSS modules, and this repository has none.'],
  ['host-npm', 'postcss-selector-parser', '7.1.6', ['GHSA-67xj-gfww-g738'],
    'npm@12.2.3 is the latest release. npm parses selectors only for package queries, and the release passes none.'],
].flatMap(([asset, name, version, ids, reason]) => ids.map(id => ({ asset, id, name, version, owner: 'release-toolchain', reason })));

function lockedPackages(lock) {
  return Object.entries(lock.packages).filter(([path]) => path).map(([path, pkg]) => ({
    path, name: pkg.name ?? path.split('node_modules/').at(-1), version: pkg.version, development: pkg.dev === true,
  }));
}

export function assessFindings(findings, now = new Date()) {
  return findings.map(finding => {
    const exception = reviewed.find(item => finding.development && item.asset === (finding.asset ?? 'lock') && item.id === finding.id && item.name === finding.name
      && (!finding.severity || ['low', 'moderate'].includes(finding.severity))
      && (!finding.modified || Date.parse(finding.modified) <= Date.parse(reviewedThrough))
      && item.version === finding.version && now.getTime() < Date.parse(reviewExpires));
    return { ...finding, status: exception ? 'reviewed-development-exposure' : 'needs-review',
      ...(exception && { owner: exception.owner, reason: exception.reason, expires: reviewExpires }) };
  });
}

export function readNpmAudit({ status, stdout, error }, lock, scope) {
  if (error || ![0, 1].includes(status)) throw new Error('npm audit did not complete');
  const report = JSON.parse(stdout);
  const vulnerabilities = report?.vulnerabilities, count = report?.metadata?.vulnerabilities?.total;
  if (report?.error || report?.auditReportVersion !== 2 || !vulnerabilities || typeof vulnerabilities !== 'object'
    || Array.isArray(vulnerabilities) || !Number.isInteger(count) || Object.keys(vulnerabilities).length !== count
    || !Number.isInteger(report.metadata?.dependencies?.total) || report.metadata.dependencies.total < 1
    || status !== (count ? 1 : 0)) throw new Error('Incomplete or inconsistent npm audit response');
  const packages = new Map(lockedPackages(lock).map(pkg => [pkg.path, pkg]));
  const findings = [], directNames = new Set(), references = new Map();
  function inspect(name) {
    const issue = vulnerabilities[name];
    if (!issue || issue.name !== name || !Array.isArray(issue.via) || !issue.via.length
      || !Array.isArray(issue.nodes) || !issue.nodes.length) throw new Error('Incomplete npm advisory chain: ' + name);
    const inherited = new Set();
    references.set(name, inherited);
    for (const via of issue.via) {
      if (typeof via === 'string') {
        if (!Object.hasOwn(vulnerabilities, via)) throw new Error('Missing npm advisory chain: ' + via);
        inherited.add(via); continue;
      }
      if (via?.dependency !== name || !Number.isInteger(via.source) || typeof via.url !== 'string') throw new Error('Unidentified npm advisory: ' + name);
      directNames.add(name);
      const id = /^https:\/\/github\.com\/advisories\/(GHSA-[a-z0-9-]+)$/.exec(via.url)?.[1] ?? String(via.source);
      for (const path of issue.nodes) {
        const pkg = packages.get(path);
        if (pkg?.name !== name) throw new Error('npm audit package missing from lock: ' + path);
        findings.push({ ...pkg, development: scope === 'all' && pkg.development, id, severity: via.severity, url: via.url });
      }
    }
  }
  for (const name of Object.keys(vulnerabilities)) inspect(name);
  const resolved = new Set(directNames);
  let prior;
  do {
    prior = resolved.size;
    for (const [name, inherited] of references) {
      if ([...inherited].some(parent => resolved.has(parent))) resolved.add(name);
    }
  } while (resolved.size !== prior);
  if (resolved.size !== count) throw new Error('npm audit returned unattributed dependency chains');
  return { reportSha256: sha256(stdout), totals: report.metadata.vulnerabilities, findings };
}

export function readOsv(response, groups) {
  if (!Array.isArray(response?.results) || response.results.length !== groups.length) throw new Error('Incomplete OSV batch');
  const findings = [];
  for (const [index, result] of response.results.entries()) {
    if (!result || typeof result !== 'object' || Array.isArray(result) || result.error
      || (result.vulns !== undefined && !Array.isArray(result.vulns))) throw new Error('Invalid OSV result');
    for (const issue of result.vulns ?? []) {
      if (typeof issue.id !== 'string' || !issue.id || !Number.isFinite(Date.parse(issue.modified))) throw new Error('OSV advisory has no identifier');
      for (const pkg of groups[index]) findings.push({ ...pkg, id: issue.id, modified: issue.modified });
    }
  }
  return findings;
}

async function checked(name, operation) {
  let message;
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return { name, ...await operation() }; }
    catch (error) { message = error.message; if (attempt < 2) await delay(1000 * (attempt + 1)); }
  }
  return { name, error: message, status: 'unverified' };
}

async function sourceBytes(url, options) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error('HTTP ' + response.status + ' at ' + new URL(url).origin);
  return Buffer.from(await response.arrayBuffer());
}

async function jsonSource(url, options) {
  const bytes = await sourceBytes(url, options);
  return { data: JSON.parse(bytes.toString()), sha256: sha256(bytes) };
}

export async function auditRelease() {
  const bytes = readFileSync('package-lock.json'), lock = JSON.parse(bytes), packages = lockedPackages(lock), now = new Date();
  const upstreams = new Set(['google/brotli', 'electron/electron', 'nodejs/node', 'nodejs/undici', 'sqlite/sqlite', 'chromium/chromium',
    'openai/codex', 'anthropics/claude-code', 'golang/go', 'microsoft/playwright', 'rolldown/rolldown', 'rust-lang/rust']);
  for (const pkg of packages) {
    let manifest;
    try { manifest = JSON.parse(readFileSync(pkg.path + '/package.json', 'utf8')); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    const url = typeof manifest.repository === 'string' ? manifest.repository : manifest.repository?.url;
    const repo = url?.match(/github\.com[/:]([^/]+)\/([^/#]+?)(?:\.git)?(?:[#/]|$)/i);
    if (repo) upstreams.add((repo[1] + '/' + repo[2]).toLowerCase());
  }
  const checks = await Promise.all([
    ...vendorChecks({ checked, jsonSource, sourceBytes, sha256, lock, packages, now, upstreams, pause: delay }),
    checked('native-build-tools', () => inspectNativeTools({ sourceBytes, jsonSource, sha256, now, reviewExpires, readOsv })),
    ...['all', 'production'].map(scope => checked('npm-' + scope, async () => {
      const npm = spawnSync('npm', ['audit', '--package-lock-only', '--json', '--audit-level=info', '--registry=' + registry,
        scope === 'all' ? '--include=dev' : '--omit=dev'], { encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
      const report = readNpmAudit(npm, lock, scope);
      return { ...report, findings: assessFindings(report.findings, now) };
    })),
    checked('osv-lock-and-bundles', async () => {
      const tools = bundledToolPackages();
      const grouped = new Map();
      for (const pkg of [...packages, ...tools.list]) {
        const key = pkg.name + '@' + pkg.version;
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key).push(pkg);
      }
      const groups = [...grouped.values()], findings = [], digests = [];
      for (let i = 0; i < groups.length; i += 1000) {
        const batch = groups.slice(i, i + 1000);
        const response = await jsonSource('https://api.osv.dev/v1/querybatch', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ queries: batch.map(([pkg]) => ({ package: { ecosystem: 'npm', name: pkg.name }, version: pkg.version })) }) });
        digests.push(response.sha256);
        findings.push(...readOsv(response.data, batch));
      }
      const assets = {};
      for (const pkg of tools.list) assets[pkg.asset] = (assets[pkg.asset] ?? 0) + 1;
      return { packages: groups.length, bundledNpm: tools.npm, bundledNpmGlob: tools.npmGlob, assets, scannedFiles: tools.files, responseDigests: digests, findings: assessFindings(findings, now) };
    }),
  ]);
  return { schema: 1, checkedAt: now.toISOString(), lockSha256: sha256(bytes), node: process.version,
    npm: spawnSync('npm', ['--version'], { encoding: 'utf8' }).stdout?.trim(), checks,
    status: checks.some(check => check.error) ? 'unverified' : checks.some(check => check.findings.some(issue => issue.status === 'needs-review')) ? 'needs-review' : 'passed' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [flag, output, ...extra] = process.argv.slice(2);
  if (flag !== '--output' || !output || extra.length) throw new Error('Usage: node scripts/release-security.mjs --output <receipt.json>');
  const result = await auditRelease();
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, JSON.stringify(result, null, 2) + '\n');
  process.stdout.write('Release security ' + result.status + ': ' + output + '\n');
  if (result.status !== 'passed') process.exitCode = 1;
}
