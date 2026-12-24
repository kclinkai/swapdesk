// Update the reference time after checking the intervening vendor/CNA records.
export const reviewedThrough = '2026-12-24T03:59:08.000Z';
const kevComponent = /\b(?:chromium|chrome|brotli|electron|node\.js|sqlite|undici|esbuild|rollup|rolldown|playwright|vite|claude code|codex cli)\b/i;
const reviewedKev = new Set(['CVE-2024-3157', 'CVE-2026-125350', 'CVE-2026-111497', 'CVE-2026-140097']);
const sqliteCveDigest = '9e52dfac615d8e519ede465e3aa761b1b6e5953af67636e2c4d4b5b4bc111c95';

export function assessKev(data) {
  if (!Array.isArray(data.vulnerabilities) || !Number.isInteger(data.count) || data.count < 1
    || data.vulnerabilities.length !== data.count || typeof data.dateReleased !== 'string') throw new Error('Incomplete KEV catalog');
  if (data.vulnerabilities.some(row => typeof row.cveID !== 'string' || typeof row.dateAdded !== 'string'
    || typeof row.product !== 'string' || typeof row.vendorProject !== 'string')) throw new Error('Incomplete KEV entry');
  return data.vulnerabilities.filter(record => record.dateAdded >= '2026-10-01'
    && kevComponent.test(record.vendorProject + ' ' + record.product) && !reviewedKev.has(record.cveID))
    .map(record => ({ id: record.cveID, product: record.product, status: 'needs-review', dateAdded: record.dateAdded }));
}

export function assessNvdRecord(cve, names, upstreams) {
  if (typeof cve?.id !== 'string' || typeof cve.lastModified !== 'string') throw new Error('Invalid NVD record');
  const urls = (cve.references ?? []).map(r => r.url).filter(value => typeof value === 'string');
  const matches = urls.filter(value => {
    let url;
    try { url = new URL(value); } catch { return false; }
    if (url.hostname === 'github.com') return upstreams.has(url.pathname.toLowerCase().split('/').slice(1, 3).join('/'));
    if (url.hostname === 'www.npmjs.com') return names.has(url.pathname.replace(/^\/package\//, '').toLowerCase());
    return ['chromereleases.googleblog.com', 'issues.chromium.org', 'releases.electronjs.org', 'nodejs.org', 'sqlite.org', 'www.sqlite.org'].includes(url.hostname);
  });
  const productMatch = (cve.configurations ?? []).some(configuration => (configuration.nodes ?? []).some(node =>
    (node.cpeMatch ?? []).some(match => match.vulnerable && /:a:(?:google:chrome|electronjs:electron|nodejs:node\.js|sqlite:sqlite):/i.test(match.criteria))));
  if (!matches.length && !productMatch) return [];
  return [{ id: cve.id, status: 'needs-review', disposition: cve.vulnStatus, modified: cve.lastModified, matchedReferences: matches }];
}

export async function changedNvd({ jsonSource, now, names, upstreams, pause }) {
  if (now <= new Date(reviewedThrough)) throw new Error('Security review cutoff exceeds the release clock');
  let start = new Date(reviewedThrough).getTime(), pages = 0, records = 0;
  const digests = [], findings = new Map();
  while (start <= now.getTime()) {
    const end = Math.min(start + 90 * 86400000, now.getTime());
    let index = 0, total;
    do {
      // The public NVD API allows five requests per rolling 30 seconds.
      if (pages) await pause(6500);
      const url = new URL('https://services.nvd.nist.gov/rest/json/cves/2.0');
      url.search = new URLSearchParams({ lastModStartDate: new Date(start).toISOString(), lastModEndDate: new Date(end).toISOString(),
        startIndex: String(index), resultsPerPage: '2000' });
      const { data, sha256 } = await jsonSource(url);
      if (!Number.isInteger(data.totalResults) || data.totalResults < 0 || data.startIndex !== index || !Array.isArray(data.vulnerabilities)
        || data.vulnerabilities.length !== Math.min(2000, data.totalResults - index) || total !== undefined && total !== data.totalResults) throw new Error('Incomplete or changing NVD pagination');
      total = data.totalResults; digests.push(sha256); pages++; records += data.vulnerabilities.length;
      for (const item of data.vulnerabilities) {
        for (const finding of assessNvdRecord(item.cve, names, upstreams)) findings.set(finding.id, finding);
      }
      index += data.vulnerabilities.length;
    } while (index < total);
    start = end + 1;
  }
  return { since: reviewedThrough, records, pages, responseDigests: digests, findings: [...findings.values()] };
}

export function vendorChecks({ checked, jsonSource, sourceBytes, sha256, lock, packages, now, upstreams, pause }) {
  const electron = lock.packages['node_modules/electron'].version, undici = lock.packages['node_modules/undici'].version;
  const names = new Set(packages.map(pkg => pkg.name.toLowerCase()));
  return [
    checked('electron-undici-maintained-lines', async () => {
      const [et, ut, schedule] = await Promise.all([
        ...['electron', 'undici'].map(name => jsonSource('https://registry.npmjs.org/-/package/' + name + '/dist-tags')),
        jsonSource('https://releases.electronjs.org/schedule.json'),
      ]);
      const branches = { electron: et.data[electron.split('.')[0] + '-x-y'], undici: ut.data.seven };
      if (!Object.values(branches).every(v => typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v))) throw new Error('Supported branch release metadata unavailable');
      const findings = [];
      for (const [name, version] of Object.entries({ electron, undici })) {
        if (branches[name] !== version) findings.push({ name, version, available: branches[name], status: 'needs-review', reason: 'Review the supported branch changelog and native components.' });
      }
      const branch = schedule.data.find(row => row.branch === electron.split('.')[0] + '-x-y');
      if (!branch || !Number.isFinite(Date.parse(branch.eolDate))) throw new Error('Missing Electron support schedule');
      if (now.getTime() >= Date.parse(branch.eolDate)) findings.push({ name: 'electron', version: electron, status: 'needs-review', reason: 'The release branch is out of support.' });
      return { branches, electronEndOfLife: branch.eolDate, responseDigests: [et.sha256, ut.sha256, schedule.sha256], findings };
    }),
    checked('host-node-security', async () => {
      const { data, sha256 } = await jsonSource('https://nodejs.org/dist/index.json');
      const candidates = data.filter(row => row.security === true && row.version.startsWith('v24.'));
      if (!candidates.length) throw new Error('No Node 24 security release metadata');
      const latest = candidates[0].version;
      const [, requiredMinor, requiredPatch] = latest.slice(1).split('.').map(Number);
      const [major, minor, patch] = process.versions.node.split('.').map(Number);
      const patched = major === 24 && (minor > requiredMinor || minor === requiredMinor && patch >= requiredPatch);
      return { latestSecurityRelease: latest, responseSha256: sha256,
        findings: patched ? [] : [{ name: 'host-node', version: process.version, available: latest, status: 'needs-review' }] };
    }),
    checked('sqlite-vendor-cves', async () => {
      const raw = await sourceBytes('https://sqlite.org/cves.html'), ids = [...new Set(raw.toString().match(/CVE-\d{4}-\d{4,}/g) ?? [])].sort();
      if (!ids.length) throw new Error('Empty SQLite CVE list');
      const digest = sha256(ids.join('\n'));
      return { advisories: ids.length, advisorySetSha256: digest, responseSha256: sha256(raw), findings: digest === sqliteCveDigest ? []
        : [{ name: 'sqlite', status: 'needs-review', reason: 'Vendor CVE list changed. Compare SQLite source ID and product calls.' }] };
    }),
    checked('cisa-kev', async () => {
      const response = await jsonSource('https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json');
      return { catalogDate: response.data.dateReleased, responseSha256: response.sha256, findings: assessKev(response.data) };
    }),
    checked('nvd-changes', () => changedNvd({ jsonSource, now, names, upstreams, pause })),
  ];
}
