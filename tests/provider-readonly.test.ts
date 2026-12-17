import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { temporary } from './helpers';

async function probe(t: TestContext, prepare: (home: string) => void = () => {}, initializationFailure = false) {
  const root = temporary(t), home = join(root, 'home'), temporaryRoot = join(root, 'temporary');
  mkdirSync(home); mkdirSync(temporaryRoot); prepare(home);
  const binary = resolve('tests/fixtures/fake-cli.mjs');
  const code = `import {runReadonly} from ${JSON.stringify(pathToFileURL(resolve('scripts/provider-readonly.ts')).href)};const options=${JSON.stringify({ home, temporaryRoot, claudePath: binary, codexPath: binary })};${initializationFailure ? "Object.defineProperty(options,'claudePath',{get(){throw new Error('owned discovery failure')}});" : ''}process.exitCode=await runReadonly(options);`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { cwd: process.cwd(), env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = ''; child.stdout.on('data', data => { stdout += data; }); child.stderr.on('data', data => { stderr += data; });
  const exit = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  assert.equal(stderr, ''); assert.deepEqual(readdirSync(temporaryRoot), []); assert.equal(existsSync(join(home, '.swapdesk')), false);
  return { exit, home, rows: stdout.trim().split('\n').map(line => JSON.parse(line)) };
}
test('first read-only run requires no real registry and reports absent profiles as skipped', async t => {
  const { exit, rows } = await probe(t);
  assert.equal(exit, 0); assert.equal(rows.filter(row => row.status === 'passed').length, 2); assert.equal(rows.filter(row => row.status === 'skipped').length, 2);
});
test('initialization failures after temporary creation still clean the owned temporary root', async t => {
  const { exit, rows } = await probe(t, undefined, true);
  assert.equal(exit, 1); assert.equal(rows[0].check, 'read-only initialization'); assert.equal(rows[0].status, 'failed');
});
test('an inaccessible provider path is failed rather than counted as an absent profile', async t => {
  const { exit, rows } = await probe(t, home => { renameSync(home, home + '-preserved'); writeFileSync(home, 'Owned regular file prevents provider directory traversal'); });
  assert.equal(exit, 1); assert.equal(rows.filter(row => row.status === 'failed').length, 2); assert.equal(rows.filter(row => row.status === 'skipped').length, 0);
  assert.ok(rows.filter(row => row.status === 'failed').every(row => row.check === 'existing profile metadata'));
});
test('existing identity, usage and required model failures return a nonzero process exit and clean temporary roots', async t => {
  for (const kind of ['identity', 'usage', 'model']) {
    const { exit, rows, home } = await probe(t, home => {
      const provider = kind === 'identity' ? 'claude' : 'codex', directory = join(home, `.${provider}`); mkdirSync(directory);
      writeFileSync(join(directory, '.fixture-auth.json'), 'owned-auth-sentinel');
      if (kind === 'identity') writeFileSync(join(directory, '.fixture-identity-response.json'), JSON.stringify({ code: 0, stdout: '{}' }));
      if (kind === 'usage') writeFileSync(join(directory, '.fixture-rate-limits-response.json'), JSON.stringify({ rateLimits: { primary: { usedPercent: '100' } } }));
      if (kind === 'model') writeFileSync(join(directory, '.fixture-models.json'), JSON.stringify({ data: [] }));
    });
    assert.equal(exit, 1); const failures = rows.filter(row => row.status === 'failed');
    assert.equal(failures.length, 1, `${kind}: ${JSON.stringify(failures)}`);
    assert.equal(failures[0].check, kind === 'identity' ? 'existing profile metadata' : kind === 'usage' ? 'usage' : 'kickoff model availability');
    assert.equal(readFileSync(join(home, kind === 'identity' ? '.claude' : '.codex', '.fixture-auth.json'), 'utf8'), 'owned-auth-sentinel');
  }
});

test('read-only diagnostics distinguish supplemental weekly quota from a schedulable Codex reset', async t => {
  const { exit, rows } = await probe(t, home => {
    const path = join(home, '.codex'); mkdirSync(path);
    writeFileSync(join(path, '.fixture-auth.json'), '{}');
    const review = { limitId: 'review', primary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: 1800000000 } };
    writeFileSync(join(path, '.fixture-rate-limits-response.json'), JSON.stringify({ rateLimits: review, rateLimitsByLimitId: { review } }));
  });
  const usage = rows.find(row => row.provider === 'codex' && row.check === 'usage');
  assert.equal(exit, 0); assert.equal(usage?.status, 'passed'); assert.equal(usage.weeklyResetPresent, false);
});
