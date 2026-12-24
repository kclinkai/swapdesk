import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { Account } from '../shared/types';
import { assertCodexGoalStorage, prepareCodexGoal, type GoalResolution } from './codex-goals';
import { historySelection, type HistoryResolutions } from './codex-history';
import { assertPublicationHistory, assertResumeFiles, directoryIdentity, fileReferenceExtends, matchingFilePrefixes, prepareFilePublication, unchangedSnapshot, verifyDirectory, type FileReference } from './file-publication';
import { assertConversationJobs, beforeConversationMutation, directConversationJob } from './conversation-job-records';
import { codexArguments } from './codex-arguments';
import { resumedRolloutCopy, savedRolloutCopy } from './codex-state';
import { codexRolloutLookup, physicalRolloutId, readCodexRolloutReference, rolloutCopyId, verifyCodexRolloutHeader, type CodexHistoryBase, type CodexHeaderReference, type CodexExecution } from './codex-rollout';
import { duplicateConversation } from './jsonl-string';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A requested ID can require preservation even when it is not the resumed
// thread. A fork consumes the parent but starts a separate conversation.
export function codexHistoryRequest(args: string[]) {
  const tokens = codexArguments(args);
  const option = (name: string) => tokens.some(token => token.kind === 'option' && token.name === name);
  if (['--remote', '--cloud', '--help', '-h', '--version', '-V'].some(option)) return;
  const words = tokens.filter(token => token.kind === 'positional');
  const exec = words[0] && !words[0].literal && ['exec', 'e'].includes(words[0].value);
  const command = words[exec ? 1 : 0];
  if (!command || command.literal || command.value !== 'resume' && (exec || command.value !== 'fork')) return;
  const target = words[exec ? 2 : 1]?.value;
  const id = target && !option('--last') && uuid.test(target) ? target.toLowerCase() : undefined;
  // Names and unrestricted pickers can resolve outside the current project.
  // Never persist a supplied name or a possible prompt following --last.
  return {
    resumeId: command.value === 'resume' ? id : undefined,
    protect: id ?? (target !== undefined || option('--all') ? 'profile' : undefined),
  };
}

export function codexResumeId(args: string[]) {
  return codexHistoryRequest(args)?.resumeId ?? null;
}

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}
type Rollout = { path: string; profile: string; logicalId: string; size: number; snapshot: FileReference; header: CodexHeaderReference; timestamp: string | null; paginated: boolean; base: CodexHistoryBase | null };
function readRollout(path: string, profile: string, id: string, physical: boolean, recover?: (id: string) => void, execution?: CodexExecution): Rollout {
  const physicalId = physicalRolloutId(path) ?? id;
  if (physicalId !== id) recover?.(physicalId);
  assertConversationJobs(profile, [id, physicalId, path]);
  const { snapshot, metadata: meta, header, timestamp } = readCodexRolloutReference(profile, path, id, physical, execution);
  if (physical && meta.id !== id) recover?.(meta.id);
  assertConversationJobs(profile, meta.id); assertPublicationHistory(profile, path);
  return { path, profile, logicalId: meta.id, size: snapshot.size, snapshot, header, timestamp, paginated: meta.paginated, base: meta.base };
}

function destinationInside(account: Pick<Account, 'directory'>, destination: string) {
  let parent = dirname(destination); while (!existsSync(parent)) parent = dirname(parent);
  const actualTarget = realpathSync(account.directory), actualParent = realpathSync(parent);
  if (actualTarget !== actualParent && !inside(actualTarget, actualParent)) throw new Error('대상 대화 폴더가 계정 밖을 가리킵니다.');
}

type ResumeContext = {
  bound?: { profile: string; path: string; execution: CodexExecution };
  aliases?: { profile: string; path: string }[];
  files?: FileReference[];
  recover?: (id: string) => void;
};

export function prepareCodexResume(home: string, account: Pick<Account, 'provider' | 'directory'>, accounts: Pick<Account, 'provider' | 'directory'>[], args: string[], dryRun = false, goalResolution?: GoalResolution, historyResolutions: HistoryResolutions = {}, entry?: string, lookupScope: 'global' | 'owned' = 'global', context: ResumeContext = {}) {
  if (account.provider !== 'codex') return null;
  const requested = codexResumeId(args); if (!requested) return null;
  const id: string = requested;
  assertCodexGoalStorage(account.directory, args);
  assertConversationJobs(account.directory, id);
  const registered = [...new Set([account.directory, ...accounts.filter(a => a.provider === 'codex').map(a => a.directory)].map(p => resolve(p)))];
  const roots = registered.map(profile => directoryIdentity(profile));
  const defaults = resolve(join(home, '.codex'));
  if (lookupScope === 'global' && !registered.includes(defaults)) {
    try { roots.push(directoryIdentity(defaults)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  const target = resolve(account.directory), bound = context.bound;
  const aliases = new Map<string, Set<string>>(), physicalIds = new Set<string>();
  for (const record of [...(context.aliases ?? []), ...(bound ? [bound] : [])]) {
    const profile = resolve(record.profile);
    if (!record.path.endsWith('.jsonl') || !registered.includes(profile) || !inside(join(profile, 'sessions'), record.path)) throw new Error('세션 기록의 저장 위치를 확인할 수 없습니다.');
    if (!aliases.has(profile)) aliases.set(profile, new Set());
    aliases.get(profile)!.add(resolve(record.path));
    const physicalId = physicalRolloutId(record.path);
    if (physicalId && physicalId !== id) physicalIds.add(physicalId);
  }
  const recover = context.recover;
  const compared = new Set(roots.flatMap(root => ['sessions', 'archived_sessions'].map(folder => join(root.path, folder))));
  const lookup = () => {
    const profiles = roots.map(root => {
      verifyDirectory(root);
      return { root, files: codexRolloutLookup(root.requested, compared) };
    });
    const find = (rolloutId: string, physical: boolean) => profiles.flatMap(({ root, files: { find } }) => {
      const profile = root.requested;
      const paths = find(rolloutId, true);
      // The saved binding identifies a file by its header, which can have a
      // different UUID from the physical rollout filename.
      if (!physical && aliases.size) {
        const all = new Set(paths);
        for (const path of aliases.get(profile) ?? []) if (rolloutCopyId(path, id) === rolloutId) all.add(path);
        for (const key of physicalIds) for (const path of find(key, true)) if (rolloutCopyId(path, id) === rolloutId) all.add(path);
        return [...all].map(path => ({ path, profile }));
      }
      return paths.map(path => ({ path, profile }));
    });
    // This account opens the file that its own Codex saved, whatever the other accounts hold.
    const resumed = () => {
      const copy = profiles.map(({ root, files }) => resumedRolloutCopy(root.requested, files, id)).filter(copy => copy !== id).sort().at(-1);
      return copy ? savedRolloutCopy(target, id) ?? copy : id;
    };
    return { find, resumed };
  };
  const initial = lookup();
  const selection = historySelection(home, id);
  try {
  const plans: { lookupId: string; physical: boolean; records: Rollout[]; compatible: Rollout[]; newest: Rollout; previous: Rollout | undefined; destination: string }[] = [];
  const seen = new Set<string>();
  function prepare(rolloutId: string, physical = false): typeof plans[number] | null {
    if (seen.has(rolloutId)) throw new Error('대화의 원본 기록 참조가 순환합니다. 기존 기록은 변경하지 않았습니다.');
    seen.add(rolloutId);
    if (physical) recover?.(rolloutId);
    for (const root of roots) {
      verifyDirectory(root);
      assertConversationJobs(root.requested, rolloutId);
    }
    const conversation = physical ? rolloutId : id, paths = initial.find(rolloutId, physical);
    const eligible = ({ path, profile }: { path: string; profile: string }) =>
      physical || profile === target || !inside(join(profile, 'archived_sessions'), path);
    if (!paths.some(eligible)) {
      if (physical) throw new Error(`대화가 참조하는 원본 기록 ${rolloutId}을 찾을 수 없습니다. 원본 계정 폴더를 복원하거나 SwapDesk에 연결하세요.`);
      return null;
    }
    const records = paths.map(({ path, profile }) => readRollout(path, profile, conversation, physical, recover,
      !physical && bound && path === resolve(bound.path) && profile === resolve(bound.profile) ? bound.execution : undefined));
    records.sort((a, b) => b.size - a.size);
    const targetRecords = records.filter(record => record.profile === target);
    let previous = targetRecords[0];
    if (targetRecords.length > 1) {
      // Older releases could import an active copy beside an archived parent.
      // Keep both and use the active one only with a proven common history.
      const active = targetRecords.find(record => record.snapshot.relative.startsWith('sessions/'));
      const archive = targetRecords.find(record => record.snapshot.relative.startsWith('archived_sessions/'));
      if (targetRecords.length !== 2 || !active || !archive || !physicalRolloutId(active.path)
        || physicalRolloutId(active.path) !== physicalRolloutId(archive.path) || !fileReferenceExtends(active.snapshot, archive.snapshot)
        || historyResolutions[conversation]?.replaceDivergent) throw duplicateConversation(targetRecords.map(record => record.path));
      previous = active;
    }
    // An archive outside the destination can prove that a branch is stale,
    // but is never a resume source. A previously chosen branch stays valid
    // when another active branch already accounts for the archived bytes.
    const candidates = records.filter(eligible);
    let unmatched = records.filter(record => !eligible(record));
    for (const candidate of candidates) {
      // Both lists are longest first. Check all remaining prefix lengths in one read.
      if (!unmatched.length || candidate.size < unmatched[0].size) break;
      const prefixes = matchingFilePrefixes(candidate.snapshot, unmatched.map(record => record.snapshot));
      unmatched = unmatched.filter(record => !prefixes.has(record.snapshot));
    }
    if (unmatched.length) throw new Error(`다른 저장소의 보관 대화에 현재 기록에 없는 내용이 있습니다. 원래 Codex 계정에서 대화를 보관 해제한 뒤 다시 시도하세요. 보관 파일: ${unmatched[0].path}`);
    const compatible = selection.select(conversation, candidates, previous, historyResolutions[conversation]), newest = compatible[0];
    const destination = previous?.path ?? join(account.directory, relative(newest.profile, newest.path));
    destinationInside(account, destination);
    return { lookupId: rolloutId, physical, records, compatible, newest, previous, destination };
  }
  const root = prepare(bound ? rolloutCopyId(bound.path, id) : initial.resumed()); if (!root) return null;
  if (bound) {
    const pinned = root.records.find(record => record.path === resolve(bound.path) && record.profile === resolve(bound.profile));
    if (!pinned || !root.compatible.includes(pinned)) throw new Error('저장된 원본 대화와 현재 기록이 일치하지 않습니다.');
  }
  plans.push(root);
  for (let current = root; current.newest.base;) {
    const base = current.newest.base, source = prepare(base.thread_id.toLowerCase(), true)!;
    if (!source.newest.paginated || base.end_byte_offset > source.newest.size) throw new Error('대화의 원본 기록 참조 범위가 올바르지 않습니다. 기존 기록은 변경하지 않았습니다.');
    plans.push(source); current = source;
  }
  plans.reverse();
  const canonical = (snapshot: FileReference) => join(snapshot.root.path, snapshot.relative);
  const published = new Map<string, FileReference>();
  const ids = [...new Set([...seen, ...plans.flatMap(plan => plan.records.flatMap(record => [record.logicalId, physicalRolloutId(record.path) ?? record.logicalId]))])];
  const pathsByRoot = new Map(roots.map(root => [root.requested, [] as string[]]));
  for (const plan of plans) for (const record of plan.records) pathsByRoot.get(record.profile)!.push(record.path);
  const verifyJobs = () => {
    const currentPaths = lookup(), files: FileReference[] = [];
    for (const root of roots) {
      const paths = pathsByRoot.get(root.requested)!;
      assertConversationJobs(root.requested, paths.length ? [...ids, ...paths] : ids);
      if (paths.length) assertPublicationHistory(root.requested, paths);
    }
    for (const plan of plans) {
      const owned = published.get(plan.lookupId);
      const expected = new Set(plan.records.map(record => canonical(record.snapshot)));
      if (owned) expected.add(canonical(owned));
      const current = new Set(currentPaths.find(plan.lookupId, plan.physical).map(({ path, profile }) => join(rootsByPath.get(profile)!.path, relative(profile, path))));
      if (owned && physicalRolloutId(owned.relative) !== plan.lookupId) current.add(canonical(owned));
      if (current.size !== expected.size || [...current].some(path => !expected.has(path))) throw new Error('대화의 원본 파일 목록이 준비 중 변경됐습니다. 기존 CLI를 종료한 뒤 다시 실행하세요.');
      for (const record of plan.records) {
        if (owned && canonical(owned) === canonical(record.snapshot)) continue;
        verifyCodexRolloutHeader(record.profile, record.path, record.header, record.snapshot);
        files.push(record.snapshot);
      }
      if (owned) {
        const path = canonical(owned);
        verifyCodexRolloutHeader(account.directory, path, plan.newest.header, owned);
        files.push(owned);
      }
    }
    assertResumeFiles(files);
    return files;
  };
  const rootsByPath = new Map(roots.map(root => [root.requested, root]));
  const replacingBranch = !!root.previous && !root.compatible.includes(root.previous);
  const goal = prepareCodexGoal(home, account.directory, root.compatible.map(record => record.profile), id, args, goalResolution, dryRun, replacingBranch);
  let journal: ReturnType<typeof directConversationJob>;
  let failed = false;
  try {
    verifyJobs();
    selection.verify();
    if (!plans.every(plan => plan.records.every(record => unchangedSnapshot(record.snapshot)))) throw new Error('대화 기록이 변경되었습니다. 기존 CLI를 종료한 뒤 다시 실행하세요.');
    let changed = false;
    for (const plan of plans) {
      const { records, newest, previous, destination } = plan;
      if (previous && previous.size === newest.size && previous.snapshot.digest === newest.snapshot.digest) continue;
      verifyJobs();
      destinationInside(account, destination);
      const guards = records.filter(record => resolve(record.path) !== resolve(destination)).map(record => record.snapshot);
      const publication = prepareFilePublication(account.directory, destination, newest.snapshot, previous?.snapshot ?? null, guards, entry);
      verifyJobs();
      if (dryRun) continue;
      if (plan === root && replacingBranch) goal.stageBranch();
      journal ??= directConversationJob(roots[0], id, entry);
      journal?.add(publication.transaction);
      if (journal) verifyJobs();
      publication.publish(saved => {
        published.set(plan.lookupId, saved);
        pathsByRoot.get(target)!.push(canonical(saved));
      });
      verifyJobs();
      changed = true;
    }
    verifyJobs();
    if (dryRun) return null;
    changed = goal.apply(() => { beforeConversationMutation(); verifyJobs(); }) || changed;
    verifyJobs();
    selection.apply();
    const files = verifyJobs();
    journal?.complete();
    if (context.files) for (const file of files) context.files.push(file);
    return changed ? { id, destination: root.destination } : null;
  } catch (error) {
    failed = true;
    const failures = [error];
    try { journal?.preserve(); } catch (failure) { failures.push(failure); }
    try { goal.close(); } catch (failure) { failures.push(failure); }
    if (failures.length > 1) throw new AggregateError(failures, '대화 준비와 원본 변경 확인 또는 보존 기록 정리를 완료하지 못했습니다.');
    throw error;
  } finally { journal?.close(); if (!failed) goal.close(); }
  } finally { selection.close(); }
}
