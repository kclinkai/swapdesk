const oid = /^[a-f0-9]{40}$/;
const lock = 'heads/swapdesk-stable-publication';
function api(execute, args) {
  const result = execute('gh', ['api', ...args], { encoding: 'utf8' });
  return result ? JSON.parse(result) : undefined;
}
export function publicTag(execute, repository, tag, expectedTree) {
  const base = 'repos/' + repository + '/git';
  let object = api(execute, [base + '/ref/tags/' + tag])?.object;
  const visited = new Set();
  while (object?.type === 'tag' && oid.test(object.sha) && !visited.has(object.sha)) {
    visited.add(object.sha);
    object = api(execute, [base + '/tags/' + object.sha])?.object;
  }
  if (object?.type !== 'commit' || !oid.test(object.sha) || !oid.test(expectedTree)) throw new Error('Public tag must resolve to an exported commit');
  const commit = api(execute, [base + '/commits/' + object.sha]);
  if (commit?.tree?.sha !== expectedTree) throw new Error('Public tag differs from the committed export tree');
  return object.sha;
}
function latest(execute, repository) {
  const [owner, name] = repository.split('/');
  const query = 'query($owner:String!,$name:String!){repository(owner:$owner,name:$name){latestRelease{tagName}}}';
  const response = api(execute, ['graphql', '-f', 'query=' + query, '-f', 'owner=' + owner, '-f', 'name=' + name]);
  const result = response?.data?.repository;
  if (!result || !Object.hasOwn(result, 'latestRelease') || response.errors?.length) throw new Error('Cannot verify current stable release');
  if (result.latestRelease === null) return null;
  if (typeof result.latestRelease.tagName !== 'string') throw new Error('Cannot verify current stable tag');
  return result.latestRelease.tagName;
}
function parts(tag) {
  if (!/^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(tag)) throw new Error('Invalid stable release tag');
  return tag.slice(1).split('.').map(BigInt);
}
export function promoteStable({ execute, repository, tag, commit, tree, confirmDraft }) {
  const version = parts(tag), base = 'repos/' + repository + '/git/refs';
  let requested = false, confirmed = false;
  // GitHub atomically rejects creation of an existing ref, across independent publishers.
  api(execute, ['--method', 'POST', base, '-f', 'ref=refs/' + lock, '-f', 'sha=' + commit]);
  try {
    if (publicTag(execute, repository, tag, tree) !== commit) throw new Error('Public tag moved while preparing its draft');
    const previous = latest(execute, repository);
    if (previous !== null) {
      const current = parts(previous);
      const changed = version.findIndex((part, index) => part !== current[index]);
      if (changed < 0 || version[changed] < current[changed]) throw new Error('Candidate must be newer than the current stable release');
    }
    confirmDraft?.();
    requested = true;
    execute('gh', ['release', 'edit', tag, '--repo', repository, '--draft=false', '--latest'], { stdio: 'inherit' });
    if (latest(execute, repository) !== tag) throw new Error('Published latest readback differs from this candidate');
    confirmed = true;
  } catch (cause) {
    if (!requested) throw cause;
    throw new Error(`Publication requested for ${tag}. Verify the remote release and latest tag before retrying`, { cause });
  } finally {
    try {
      const held = api(execute, ['repos/' + repository + '/git/ref/' + lock]);
      if (held?.object?.sha !== commit) throw new Error('Publication lock ownership changed');
      api(execute, ['--method', 'DELETE', base + '/' + lock]);
    } catch (cause) {
      const status = confirmed ? 'Published' : requested ? 'Publication status unknown' : 'Promotion not requested';
      throw new Error(`${status} for ${tag}. Inspect the release and publication lock before retrying`, { cause });
    }
  }
}
