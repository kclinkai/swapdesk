import { lstatSync, readdirSync, mkdirSync, type Stats, type BigIntStats } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { createHash } from 'node:crypto';
import type { Provider, WorkspaceInspection, WorkspaceGoalView } from '../shared/types';
import { directoryIdentity, isFinderMetadata, verifyDirectory, matchesFileStat, readFileReference, unchangedSnapshot, fileReferenceExtends, prepareFilePublication, assertPublicationHistory, assertNoPendingPublications, moveWorkspaceEntry, type FileReference } from './file-publication';
import { readCodexRolloutReference } from './codex-rollout';
import { validateClaudeSessionReference } from './claude-resume';
import { assertConversationJobs, beforeConversationMutation } from './conversation-job-records';
import { codexGoalView, prepareCodexGoals, retainedCodexGoalIds, type CodexGoalConflict } from './codex-goals';
import { workspaceFolders } from './workspace-folders';
import { describeCopy } from './workspace-copy';
import { duplicateConversation } from './jsonl-string';

export { workspaceFolders };

const histories = new Set(['projects', 'sessions', 'archived_sessions']);
const uuid = /([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\.jsonl$/i;
function transcriptId(relative: string) {
  const parts = relative.split('/'), folder = parts[0], name = parts[parts.length - 1];
  if (!histories.has(folder)) return;
  const match = name.match(uuid);
  if (folder === 'projects' && (parts.length !== 3 || match?.[0] !== name)) return;
  return match?.[1]?.toLowerCase();
}
const entryAt = (path: string) => { try { return lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; } };

const separateLink = (relative: string) => new Error(`공유할 폴더에 별도 연결이 있습니다: ${relative}. 기존 연결을 보존했습니다. 링크를 지우고 원본을 그 자리로 옮긴 뒤 다시 시도하세요.`);
function unlinkedEntry(root: string, relative: string) {
  const entry = entryAt(join(root, relative)); if (entry?.isSymbolicLink()) throw separateLink(relative);
  return entry;
}
function walk(root: string, folder: string, visit: (relative: string, stat: Stats) => void, linked?: (relative: string) => void) {
  const pending = [folder];
  while (pending.length) {
    const relative = pending.pop()!, stat = entryAt(join(root, relative)); if (!stat) continue;
    if (linked && stat.isSymbolicLink()) { linked(relative); continue; }
    if (stat.isSymbolicLink() || !stat.isDirectory() && !stat.isFile()) throw separateLink(relative);
    visit(relative, stat);
    if (stat.isDirectory()) for (const name of readdirSync(join(root, relative))) pending.push(join(relative, name));
  }
}
/** Files still under the account folder; the caller compares them with the merge's intentional leftovers. */
export function workspaceFiles(root: string, folder: string) {
  const files: string[] = [];
  walk(root, folder, (relative, stat) => { if (stat.isFile() && !isFinderMetadata(basename(relative), stat)) files.push(relative); });
  return files;
}

type Decision = { kind: 'keep' | 'unlink' } | { kind: 'compare' | 'publish'; incoming: FileReference; previous: FileReference };
export type WorkspaceConflict = WorkspaceInspection['conflicts'][number] & { revision: string; settled?: string };
export type WorkspaceChoice = Pick<WorkspaceConflict, 'path' | 'revision' | 'settled'> & { use?: 'original' | 'shared' };
export type WorkspaceCheck = { path: string; target: string; revision: string };

const reserved = (path: string) => basename(path).startsWith('.swapdesk-preserved-');
export const divergedHistory = (relative: string) => new Error(`같은 대화의 기록이 갈라졌습니다: ${relative}. 계정 상세에서 공통 파일 충돌을 확인하고 이어갈 기록을 선택하세요. 두 원본을 보존했습니다.`);
const changedOverlap = (relative: string) => new Error(`확인하는 동안 공통 작업 파일이 변경되었습니다: ${relative}. 두 원본을 보존했습니다. 기존 CLI의 쓰기가 끝난 뒤 다시 확인하세요.`);
function revision(from: FileReference, to: FileReference | null) {
  // The account directory moves to its pinned backup; guard each actual file across that rename.
  return createHash('sha256').update(JSON.stringify([from, to].map(ref => ref && [ref.relative, ref.dev, ref.ino, ref.size, ref.digest]))).digest('hex');
}
// What a decision was about. It holds while the account's own copy is the reviewed one, however the shared copy continues.
const settled = (...reviewed: unknown[]) => createHash('sha256').update(JSON.stringify(['settled', ...reviewed])).digest('hex');
function pair(source: string, destination: string, relative: string, sharedRelative = relative) {
  const original = join(source, relative), shared = join(destination, sharedRelative), target = unlinkedEntry(destination, sharedRelative);
  if (!target) return;
  if (!target.isFile()) throw new Error(`공통 작업 파일의 종류가 다릅니다: ${relative}. 원본을 보존했습니다.`);
  return { incoming: readFileReference(source, original)!, previous: readFileReference(destination, shared)! };
}
function asConflict(from: FileReference, to: FileReference, kind: 'file' | 'transcript'): WorkspaceConflict {
  return { path: from.relative, original: join(from.root.path, from.relative), shared: join(to.root.path, to.relative), revision: revision(from, to), kind,
    // The CLIs only append to a conversation. Another file in its place is reviewed again.
    settled: settled(from.relative, from.size, from.digest, ...(kind === 'transcript' ? [to.ino] : [])),
    copies: { original: describeCopy(from, kind === 'transcript'), shared: describeCopy(to, kind === 'transcript') } };
}
function sharedTranscripts(destination: string, folder: string) {
  const shared = new Map<string, string[]>(), add = (relative: string) => {
    const id = transcriptId(relative);
    if (id) shared.set(id, [...(shared.get(id) ?? []), relative]);
  };
  // Other tools move old conversations to another disk and leave links. Only an account with the same conversation meets them.
  if (histories.has(folder)) for (const history of folder === 'projects' ? ['projects'] : ['sessions', 'archived_sessions'])
    walk(destination, history, (relative, stat) => { if (stat.isFile()) add(relative); }, add);
  return shared;
}
/** The shared folder that receives an account folder. Nothing below a link in its place is looked at. */
function sharedDirectory(destination: string, relative: string) {
  const target = unlinkedEntry(destination, relative);
  if (target && !target.isDirectory()) throw new Error('공통 작업 폴더가 변경되었습니다. 원본을 보존했습니다.');
  return target;
}
export function inspectWorkspaceFolder(source: string, destination: string, folder: string, retained = false): WorkspaceConflict[] {
  const from = directoryIdentity(source), to = directoryIdentity(destination), conflicts: WorkspaceConflict[] = [];
  const targets = sharedTranscripts(to.path, folder);
  walk(from.path, folder, (relative, stat) => {
    if (stat.isDirectory()) sharedDirectory(to.path, relative);
    if (!stat.isFile() || reserved(relative) || isFinderMetadata(basename(relative), stat)) return;
    const id = transcriptId(relative);
    const matches = id && targets.get(id);
    if (matches && matches.length > 1) throw changedOverlap(relative);
    const refs = pair(from.path, to.path, relative, matches ? matches[0] : relative);
    if (!refs) {
      if (retained) {
        const original = join(from.path, relative), incoming = readFileReference(from.path, original)!;
        conflicts.push({ path: relative, original, shared: join(to.path, relative), missingShared: true, kind: id ? 'transcript' : 'file', revision: revision(incoming, null), copies: { original: describeCopy(incoming, !!id) } });
      }
      return;
    }
    if (refs.incoming.digest === refs.previous.digest) return;
    if (id && fileReferenceExtends(refs.previous, refs.incoming)) return;
    if (id && !retained && fileReferenceExtends(refs.incoming, refs.previous)) return;
    conflicts.push(asConflict(refs.incoming, refs.previous, id ? 'transcript' : 'file'));
  });
  verifyDirectory(from); verifyDirectory(to); return conflicts.sort((a, b) => a.path.localeCompare(b.path));
}

export function resolvePreservedWorkspaceFiles(source: string, destination: string, folder: string, choices: WorkspaceChoice[], entry: string) {
  const selected = choices.filter(choice => choice.path.split('/')[0] === folder);
  if (!selected.length) return;
  const current = new Map(inspectWorkspaceFolder(source, destination, folder, true).map(conflict => [conflict.path, conflict]));
  for (const choice of selected) if (current.get(choice.path)?.revision !== choice.revision) throw changedOverlap(choice.path);
  for (const choice of selected) {
    if (choice.use !== 'original') continue;
    const conflict = current.get(choice.path)!;
    beforeConversationMutation();
    const incoming = readFileReference(source, conflict.original)!;
    const missing = revision(incoming, null) === choice.revision;
    const targetPath = missing ? join(destination, choice.path) : conflict.shared;
    const previous = readFileReference(destination, targetPath, true);
    if (revision(incoming, previous) !== choice.revision) throw changedOverlap(choice.path);
    const id = transcriptId(choice.path);
    if (id) {
      if (folder === 'projects') validateClaudeSessionReference(incoming, id, false);
      else readCodexRolloutReference(source, conflict.original, id, true);
    }
    prepareFilePublication(destination, targetPath, incoming, previous, [incoming], entry).publish();
  }
}

export function checkWorkspaceRetention(source: string, destination: string, folder: string, checks: WorkspaceCheck[]) {
  const remaining = new Set(workspaceFiles(source, folder).filter(path => !reserved(path)));
  for (const check of checks) {
    if (!remaining.delete(check.path)) throw changedOverlap(check.path);
    const refs = pair(source, destination, check.path, check.target);
    if (!refs || revision(refs.incoming, refs.previous) !== check.revision) throw changedOverlap(check.path);
  }
  if (remaining.size) throw changedOverlap(remaining.values().next().value!);
}

function codexWorkspaceIds(source: string, folder: string, overlaps: { path: string }[]) {
  const ids = new Set<string>(), divergent = new Set<string>(), conflicts = new Set(overlaps.map(item => item.path));
  if (folder === 'sessions' || folder === 'archived_sessions') {
    walk(source, folder, (relative, stat) => {
      const id = stat.isFile() && transcriptId(relative);
      if (id) {
        const logicalId = readCodexRolloutReference(source, join(source, relative), id, true).metadata.id;
        ids.add(logicalId);
        if (conflicts.has(relative)) divergent.add(logicalId);
      }
    });
  }
  return { ids, divergent };
}

function goalConflict(error: CodexGoalConflict, original: string, shared: string): WorkspaceConflict {
  const describe = (root: string): WorkspaceGoalView => {
    const choice = error.choices.find(item => item.profile === root);
    if (!choice) throw error;
    return codexGoalView(choice);
  };
  const summary = (view: WorkspaceGoalView) => {
    const detail = view.status === null ? 'Goal 없음' : `${view.objective} · ${view.status} · ${view.tokensUsed}/${view.tokenBudget ?? '∞'} tokens · ${view.timeUsedSeconds}s · ${view.updatedAt}${view.deferred ? ' · deferred' : ''}`;
    return `${detail} · ${view.path}`;
  };
  const goal = { original: describe(original), shared: describe(shared) };
  return { path: `Goal/${error.id}`, kind: 'goal', goal, original: summary(goal.original), shared: summary(goal.shared),
    revision: createHash('sha256').update(JSON.stringify(error.expected)).digest('hex'), settled: settled(error.id, { ...goal.original, path: undefined }) };
}

export function inspectWorkspaceGoals(home: string, source: string, target: string, folder: string, goalSource: string, retained = false, overlaps: WorkspaceConflict[] = []) {
  const { ids, divergent } = codexWorkspaceIds(source, folder, overlaps.filter(item => item.kind === 'transcript'));
  if (retained && folder === 'sessions') for (const id of retainedCodexGoalIds(home, target, goalSource)) ids.add(id);
  const conflicts: WorkspaceConflict[] = [];
  const goal = prepareCodexGoals(home, target, [goalSource], [...ids], [], undefined, true, {
    retained, divergent, conflict: error => { conflicts.push(goalConflict(error, goalSource, target)); return undefined; },
  });
  goal.close();
  return conflicts;
}

export function resolveWorkspaceGoals(home: string, source: string, target: string, folder: string, goalSource: string, choices: WorkspaceChoice[], publish?: () => void) {
  if (!choices.some(choice => choice.path.startsWith('Goal/')) || (folder !== 'sessions' && folder !== 'archived_sessions')) return publish?.();
  const { ids, divergent } = codexWorkspaceIds(source, folder, choices);
  for (const id of retainedCodexGoalIds(home, target, goalSource)) {
    // Ledger-only Goals are reviewed once, by the sessions job.
    if (folder === 'sessions') ids.add(id);
    else ids.delete(id);
  }
  const selected = choices.filter(choice => choice.path.startsWith('Goal/') && ids.has(choice.path.slice(5)));
  if (!selected.length) return publish?.();
  applyWorkspaceGoals(home, target, goalSource, selected.map(choice => choice.path.slice(5)), selected, true, divergent, publish);
}

function applyWorkspaceGoals(home: string, target: string, source: string, ids: string[], choices: WorkspaceChoice[], retained: boolean, divergent: Set<string>, publish?: () => void) {
  for (const choice of choices) if (choice.path.startsWith('Goal/')) divergent.add(choice.path.slice(5));
  const goal = prepareCodexGoals(home, target, [source], ids, [], undefined, false, { retained, divergent, validate: (id, expected) => {
    const choice = choices.find(item => item.path === `Goal/${id}`);
    if (choice && choice.revision !== createHash('sha256').update(JSON.stringify(expected)).digest('hex')) throw new Error('선택하는 동안 Goal이 변경되었습니다. 충돌을 다시 확인하세요.');
  }, conflict: error => {
    const current = goalConflict(error, source, target);
    const choice = choices.find(item => item.path === current.path);
    if (!choice?.use) throw error;
    return { profile: choice.use === 'original' ? source : target, expected: error.expected };
  } });
  try {
    if (publish) { beforeConversationMutation(); goal.stageBranch(); publish(); }
    goal.apply(beforeConversationMutation);
  } finally { goal.close(); }
}

// Moves account history into the shared folder. Subtrees without a shared path or
// conversation ID move by rename, keeping their inode; only overlaps are compared.
export function mergeWorkspaceFolder(source: string, destination: string, provider: Provider, folder: string, entry: string, home: string, goalSource = source, choices: WorkspaceChoice[] = [], checks: WorkspaceCheck[] = []) {
  if (!workspaceFolders[provider].includes(folder)) throw new Error('공유할 작업 폴더를 확인할 수 없습니다.');
  const sourceRoot = directoryIdentity(source), targetRoot = directoryIdentity(destination);
  if (sourceRoot.dev !== targetRoot.dev) throw new Error('계정 폴더와 공통 작업 공간이 서로 다른 디스크에 있어 합칠 수 없습니다. 기존 폴더를 보존했습니다.');
  const guard = () => { verifyDirectory(sourceRoot); verifyDirectory(targetRoot); };
  guard(); assertNoPendingPublications(sourceRoot.path, folder); assertConversationJobs(sourceRoot.path);

  const shared = sharedTranscripts(targetRoot.path, folder);
  const overlaps: { id: string; relative: string; from: string; path: string }[] = [];

  const decisions = new Map<string, Decision>(), descend = new Set<string>(), transcripts = new Map<string, string>(), identities = new Map<string, BigIntStats>();
  walk(sourceRoot.path, folder, (relative, stat) => {
    const observed = lstatSync(join(sourceRoot.path, relative), { bigint: true });
    if (String(stat.dev) !== String(observed.dev) || String(stat.ino) !== String(observed.ino)) throw new Error('공유할 원본 파일이 변경되었습니다. 원본을 보존했습니다.');
    identities.set(relative, observed);
    if (stat.isDirectory()) { if (sharedDirectory(targetRoot.path, relative)) descend.add(relative); return; }
    const target = unlinkedEntry(targetRoot.path, relative), id = transcriptId(relative);
    if (id) {
      const other = transcripts.get(id);
      if (other) throw duplicateConversation([other, relative].map(path => join(sourceRoot.path, path)));
      transcripts.set(id, relative);
    }
    const existing = id ? shared.get(id) ?? [] : [];
    if (existing.length > 1) throw duplicateConversation(existing.map(path => join(targetRoot.path, path)));
    if (existing.length) unlinkedEntry(targetRoot.path, existing[0]);
    // Publication backups belong to this account's history records and stay with its originals.
    const retained = basename(relative).startsWith('.swapdesk-preserved-');
    if (!target && !existing.length && !retained) return;
    for (let parent = dirname(relative); parent !== '.'; parent = dirname(parent)) descend.add(parent);
    if (retained || isFinderMetadata(basename(relative), stat)) { decisions.set(relative, { kind: 'keep' }); return; }
    // An interrupted move leaves the same inode at both paths; finishing it only removes the account link.
    if (target && target.dev === stat.dev && target.ino === stat.ino) { decisions.set(relative, { kind: 'unlink' }); return; }
    if (!existing.length) {
      const refs = pair(sourceRoot.path, targetRoot.path, relative);
      if (!refs) throw changedOverlap(relative);
      const different = refs.incoming.digest !== refs.previous.digest;
      const choice = different ? choices.find(item => item.path === relative && item.revision === revision(refs.incoming, refs.previous)) : undefined;
      if (different && !choice) throw new Error(`공통 작업 파일의 내용이 다릅니다: ${relative}. 계정 상세에서 공통 파일 충돌을 확인하고 사용할 공통본을 선택하세요. 원본을 보존했습니다.`);
      decisions.set(relative, { kind: choice?.use === 'original' ? 'publish' : 'compare', ...refs }); return;
    }
    overlaps.push({ id: id!, relative, from: join(sourceRoot.path, relative), path: join(targetRoot.path, existing[0]) });
  });

  if (overlaps.length) {
    const sources = overlaps.map(item => item.from), targets = overlaps.map(item => item.path);
    assertPublicationHistory(sourceRoot.path, sources, entry); assertConversationJobs(sourceRoot.path, sources);
    assertPublicationHistory(targetRoot.path, targets, entry); assertConversationJobs(targetRoot.path, targets);
  }
  const verified = new Map<string, { logicalId: string; snapshot: FileReference }>();
  for (const { id, relative, from, path } of overlaps) {
    const rollout = provider === 'codex' ? readCodexRolloutReference(sourceRoot.path, from, id, true) : undefined;
    const incoming = rollout?.snapshot ?? readFileReference(sourceRoot.path, from)!;
    if (!matchesFileStat(incoming, identities.get(relative)!)) throw changedOverlap(relative);
    if (rollout) verified.set(relative, { logicalId: rollout.metadata.id, snapshot: incoming });
    else validateClaudeSessionReference(incoming, id, false);
    const previous = readFileReference(targetRoot.path, path)!;
    if (previous.digest === incoming.digest || fileReferenceExtends(previous, incoming)) decisions.set(relative, { kind: 'compare', incoming, previous });
    else if (fileReferenceExtends(incoming, previous)) decisions.set(relative, { kind: 'publish', incoming, previous });
    else {
      const choice = choices.find(item => item.path === relative && item.revision === revision(incoming, previous));
      if (!choice?.use) throw divergedHistory(relative);
      decisions.set(relative, { kind: choice.use === 'original' ? 'publish' : 'compare', incoming, previous });
    }
  }

  function reconcile(relative: string, decision: Extract<Decision, { incoming: FileReference }>) {
    const { incoming, previous } = decision;
    if (!unchangedSnapshot(incoming) || !unchangedSnapshot(previous)) throw changedOverlap(relative);
    let active = previous;
    if (decision.kind === 'publish') {
      const destination = join(targetRoot.path, previous.relative);
      prepareFilePublication(targetRoot.path, destination, incoming, previous, [incoming], entry).publish();
      active = readFileReference(targetRoot.path, destination)!;
      if (active.digest !== incoming.digest) throw changedOverlap(relative);
    }
    checks.push({ path: relative, target: active.relative, revision: revision(incoming, active) });
  }

  if (provider === 'codex') {
    const ids = new Set<string>(), divergent = new Set<string>(), conflicts = new Set(choices.map(item => item.path));
    for (const [id, relative] of transcripts) {
      const record = verified.get(relative);
      if (record && !unchangedSnapshot(record.snapshot)) throw changedOverlap(relative);
      const logicalId = record?.logicalId ?? readCodexRolloutReference(sourceRoot.path, join(sourceRoot.path, relative), id, true).metadata.id;
      ids.add(logicalId);
      if (conflicts.has(relative)) divergent.add(logicalId);
    }
    // Stage the review before replacing a selected branch. A failed publish
    // must not leave the new Goal attached to the previous shared transcript.
    const replacements = [...verified].filter(([path, { logicalId }]) =>
      (conflicts.has(path) || conflicts.has(`Goal/${logicalId}`)) && decisions.get(path)?.kind === 'publish');
    guard();
    applyWorkspaceGoals(home, targetRoot.path, goalSource, [...ids], choices, false, divergent, replacements.length ? () => {
      for (const [path] of replacements) {
        const decision = decisions.get(path);
        if (decision?.kind !== 'publish') throw changedOverlap(path);
        beforeConversationMutation(); guard();
        reconcile(path, decision);
        decisions.set(path, { kind: 'keep' });
      }
    } : undefined);
  }

  const leftovers: string[] = [];
  const pending = [folder];
  while (pending.length) {
    const relative = pending.pop()!;
    guard();
    const from = join(sourceRoot.path, relative), to = join(targetRoot.path, relative), stat = lstatSync(from), observed = identities.get(relative);
    if (!observed || String(stat.dev) !== String(observed.dev) || String(stat.ino) !== String(observed.ino)) throw new Error('공유할 원본 파일이 변경되었습니다. 원본을 보존했습니다.');
    if (stat.isDirectory()) {
      if (!descend.has(relative)) { beforeConversationMutation(); guard(); moveWorkspaceEntry(sourceRoot, targetRoot, relative, observed, entry); continue; }
      if (!entryAt(to)) { beforeConversationMutation(); guard(); mkdirSync(to, { mode: 0o700 }); }
      if (directoryIdentity(to).path !== to) throw new Error('공통 작업 폴더가 변경되었습니다. 원본을 보존했습니다.');
      for (const name of readdirSync(from)) pending.push(join(relative, name));
      continue;
    }
    const decision = decisions.get(relative);
    beforeConversationMutation(); guard();
    if (!decision) {
      moveWorkspaceEntry(sourceRoot, targetRoot, relative, observed, entry); continue;
    }
    if (decision.kind === 'unlink') { moveWorkspaceEntry(sourceRoot, targetRoot, relative, observed, entry, true); continue; }
    if (decision.kind === 'compare' || decision.kind === 'publish') reconcile(relative, decision);
    leftovers.push(relative);
  }
  guard();
  return leftovers;
}
