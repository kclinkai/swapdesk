import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assessKev, assessNvdRecord, changedNvd, reviewedThrough } from './release-security-sources.mjs';
import { assessFindings, readNpmAudit, readOsv } from './release-security.mjs';
import { prepareReleaseNpm } from './release-security-tools.mjs';

const path = 'node_modules/minimatch';
const lock = { packages: { '': {}, [path]: { version: '10.2.6', dev: true } } };
const id = 'GHSA-g3hv-75wg-m249';
const modified = '2026-11-04T17:01:25Z', afterReview = new Date(Date.parse(reviewedThrough) + 60000);
const issue = { name: 'minimatch', nodes: [path], via: [{ dependency: 'minimatch', source: 123, severity: 'moderate', url: 'https://github.com/advisories/' + id }] };
const result = (vulnerabilities, status = 1) => ({ status, stdout: JSON.stringify({ auditReportVersion: 2, vulnerabilities,
  metadata: { vulnerabilities: { total: Object.keys(vulnerabilities).length }, dependencies: { total: 1 } } }) });

test('npm audit distinguishes clean, attributed development findings and acquisition failures', () => {
  assert.deepEqual(readNpmAudit(result({}, 0), lock, 'all').findings, []);
  const finding = readNpmAudit(result({ minimatch: issue }), lock, 'all').findings[0];
  const now = afterReview, reviewed = { ...finding, asset: 'host-npm', version: '10.2.5' };
  assert.equal(assessFindings([reviewed], now)[0].status, 'reviewed-development-exposure');
  for (const change of [{ development: false }, { asset: 'lock' }, { version: '10.2.6' }, { id: 'different' }, { severity: 'high' }, { modified: afterReview.toISOString() }]) {
    assert.equal(assessFindings([{ ...reviewed, ...change }], now)[0].status, 'needs-review');
  }
  assert.equal(assessFindings([reviewed], new Date('2026-12-30T00:00:00Z'))[0].status, 'needs-review');
  assert.equal(readNpmAudit(result({ minimatch: issue }), lock, 'production').findings[0].development, false);
  for (const bad of [result({}, 1), result({ minimatch: issue }, 0), { status: 1, stdout: '{"error":{"code":"E503"}}' },
    { status: null, stdout: '' }, result({ parent: { name: 'parent', via: ['missing'], nodes: ['node_modules/parent'] } }),
    result({ minimatch: issue, parent: { name: 'parent', via: ['parent'], nodes: ['node_modules/parent'] } })]) {
    assert.throws(() => readNpmAudit(bad, lock, 'all'));
  }
});

test('release npm refuses altered tool archives before extraction and leaves an affected host glob under review', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'swapdesk-npm-integrity-'));
  const previous = process.env.npm_config_cache;
  process.env.npm_config_cache = directory;
  t.after(() => {
    if (previous === undefined) delete process.env.npm_config_cache; else process.env.npm_config_cache = previous;
    rmSync(directory, { recursive: true, force: true });
  });
  t.mock.method(globalThis, 'fetch', async () => new Response('unverified test archive'));
  await assert.rejects(prepareReleaseNpm(directory), /integrity mismatch/);
  assert.deepEqual(readdirSync(directory), []);
  const finding = { asset: 'host-npm', name: 'glob', version: '13.0.6', development: true, id: 'GHSA-3g3m-2fjr-6pw4', modified: '2026-11-30T16:00:17.656153Z' };
  assert.equal(assessFindings([finding], new Date('2026-12-23T00:00:00Z'))[0].status, 'needs-review');
});

test('OSV counts every queried group and exposes the affected lock copies', () => {
  const group = [{ path, name: 'minimatch', version: '10.2.6', development: true }];
  assert.deepEqual(readOsv({ results: [{}] }, [group]), []);
  assert.deepEqual(readOsv({ results: [{ vulns: [{ id, modified }] }] }, [group]), [{ ...group[0], id, modified }]);
  for (const response of [{}, { results: [] }, { results: [null] }, { results: [{ error: 'busy' }] }, { results: [{ vulns: [{}] }] }]) {
    assert.throws(() => readOsv(response, [group]));
  }
});

test('vendor checks retain newly relevant advisories and reject partial upstream pages', async () => {
  const kev = { cveID: 'CVE-2099-12345', product: 'Chromium', vendorProject: 'Google', dateAdded: '2026-12-01' };
  const data = { vulnerabilities: [kev], count: 1, dateReleased: '2026-12-01' };
  assert.equal(assessKev(data)[0].id, kev.cveID);
  assert.throws(() => assessKev({ ...data, count: 2 }));
  const cve = { id: kev.cveID, lastModified: '2026-12-01T00:00:00Z', references: [{ url: 'https://github.com/nodejs/undici/releases/tag/example' }] };
  const names = new Set(), upstreams = new Set(['nodejs/undici']);
  assert.equal(assessNvdRecord(cve, names, upstreams)[0].status, 'needs-review');
  assert.deepEqual(assessNvdRecord({ ...cve, references: [{ url: 'https://github.com/other/undici' }] }, names, upstreams), []);
  const onePage = { startIndex: 0, totalResults: 1, vulnerabilities: [{ cve }] };
  const run = data => changedNvd({ now: afterReview, names, upstreams,
    jsonSource: async () => ({ data, sha256: 'fixture' }), pause: async () => {} });
  assert.equal((await run(onePage)).findings[0].id, cve.id);
  await assert.rejects(run({ ...onePage, totalResults: 2 }));
});
