import { createReadStream, existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, dirname, basename, resolve } from 'node:path';
import * as z from 'zod';
import type { Account } from '../shared/types';
import { assertPublicationHistory, assertResumeFiles, directoryIdentity, linkedConversation, matchingFilePrefixes, readFileReference, streamFileReference, unchangedSnapshot, verifyDirectory, type FileReference, type DirectoryIdentity } from './file-publication';
import { assertConversationJobs } from './conversation-job-records';
import { ClaudeJsonlScanner } from './claude-jsonl';
export { claudeSettingsArgument, claudeResumeArgument } from './claude-arguments';
import { claudeResumeArgument } from './claude-arguments';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== '' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
}

export function claudeSessionFiles(profile: string, id: string) {
  if (!uuid.test(id)) throw new Error('Claude 대화 ID를 확인할 수 없습니다. 원본 세션 ID를 확인하세요.');
  const root = directoryIdentity(profile), projects = join(root.requested, 'projects');
  assertConversationJobs(root.requested, id.toLowerCase());
  let projectsEntry;
  try { projectsEntry = lstatSync(projects); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { verifyDirectory(root); return []; } throw error; }
  if (!projectsEntry.isDirectory() || projectsEntry.isSymbolicLink()) throw new Error('Claude 프로젝트 기록이 일반 디렉터리가 아닙니다. 탐색을 완료하지 못했습니다.');
  const projectsRoot = directoryIdentity(projects);
  if (projectsRoot.path !== join(root.path, 'projects')) throw new Error('Claude 프로젝트 기록이 계정 폴더 밖에 있습니다. 탐색을 완료하지 못했습니다.');
  const result: string[] = [];
  for (const folder of readdirSync(projectsRoot.path, { withFileTypes: true })) {
    const directory = join(projectsRoot.path, folder.name);
    if (folder.isSymbolicLink()) {
      // Projects that were moved leave links to another project folder, which is read there, or to another disk, which matters only to its own conversations.
      const path = join(directory, `${id.toLowerCase()}.jsonl`);
      if (existsSync(path) && dirname(dirname(realpathSync(path))) !== projectsRoot.path) throw linkedConversation(path);
      continue;
    }
    if (!folder.isDirectory()) continue;
    // Only a folder that holds the conversation needs every check below. The others just have to be real folders.
    if (!lstatSync(join(directory, `${id.toLowerCase()}.jsonl`), { throwIfNoEntry: false }) && lstatSync(directory).isDirectory()) continue;
    verifyDirectory(root); verifyDirectory(projectsRoot);
    const projectRoot = directoryIdentity(directory);
    if (projectRoot.path !== directory) throw new Error('Claude 프로젝트 폴더가 변경되었습니다. 탐색을 완료하지 못했습니다.');
    const path = join(projectRoot.path, `${id.toLowerCase()}.jsonl`);
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink() || realpathSync(path) !== path) throw new Error('Claude 대화 기록이 일반 파일이 아닙니다. 원본을 확인하세요.');
      result.push(path);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    verifyDirectory(projectRoot); verifyDirectory(projectsRoot); verifyDirectory(root);
  }
  verifyDirectory(projectsRoot); verifyDirectory(root); assertConversationJobs(root.requested, id.toLowerCase());
  return result;
}

const folderRow = z.object({ type: z.string(), relocatedCwd: z.string().optional(), worktreeSession: z.object({ worktreePath: z.string(), preEnterOriginalCwd: z.string().optional() }).nullish() });
/**
 * The project folder that Claude continues a conversation in: the one it has `opened`, or the last one recorded in the file.
 * Claude enters a worktree again by itself when it resumes, so the project is the folder it entered the worktree from.
 */
export async function claudeProjectFolder(transcript: string | null, opened?: string) {
  let recorded: string | undefined, worktree: z.infer<typeof folderRow>['worktreeSession'], rest = '';
  const read = (line: string) => {
    if (!/"type":"(?:relocated|worktree-state)"/.test(line)) return;
    let value: unknown;
    try { value = JSON.parse(line); }
    catch { return; /* Claude skips a row that its writer left unfinished. Resuming refuses any other damage. */ }
    const row = folderRow.parse(value);
    if (row.type === 'relocated') recorded = row.relocatedCwd;
    else if (row.type === 'worktree-state') worktree = row.worktreeSession;
  };
  if (transcript) for await (const chunk of createReadStream(transcript, { encoding: 'utf8', highWaterMark: 1024 * 1024 })) {
    const lines = (rest + chunk).split('\n'); rest = lines.pop()!;
    lines.forEach(read);
  }
  read(rest);
  const folder = opened ?? recorded, project = folder && worktree?.worktreePath === folder ? worktree.preEnterOriginalCwd : folder;
  return project && existingFolder(project);
}
export function existingFolder(path: string) {
  try { return realpathSync.native(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

type ClaudeSessionReference = { path: string; snapshot: FileReference; root: DirectoryIdentity; relative: string };

export function readClaudeSession(path: string, id: string): ClaudeSessionReference {
  const projects = dirname(dirname(path));
  if (basename(projects) !== 'projects') throw new Error('Claude 원본 대화의 계정 폴더 위치를 확인할 수 없습니다. 이 작업을 목록에서 제거한 뒤 ‘이전 대화 열기’에서 대화를 다시 찾아 여세요.');
  const root = directoryIdentity(dirname(projects)), rel = relative(root.requested, resolve(path)), canonical = join(root.path, rel);
  if (!inside(root.requested, resolve(path)) || realpathSync(path) !== canonical) throw new Error('Claude 원본 대화가 계정 폴더 밖에 있습니다.');
  assertConversationJobs(root.requested, id.toLowerCase());
  assertPublicationHistory(root.requested, path);
  const scanner = new ClaudeJsonlScanner(id);
  const snapshot = readFileReference(root.requested, path, false, scanner)!;
  scanner.finish();
  const record = { path: canonical, snapshot, root, relative: rel };
  verifyClaudeSessionSnapshot(record);
  assertConversationJobs(root.requested, id.toLowerCase());
  return record;
}

export function verifyClaudeSessionSnapshot(record: ClaudeSessionReference) {
  verifyDirectory(record.root);
  assertPublicationHistory(record.root.requested, record.path);
  if (record.path !== join(record.root.path, record.relative) || !unchangedSnapshot(record.snapshot)) throw new Error('Claude 원본 대화가 검증 중 변경되었습니다. 기존 CLI를 종료한 뒤 다시 실행하세요.');
  assertPublicationHistory(record.root.requested, record.path);
  verifyDirectory(record.root);
}

export function validateClaudeSessionReference(snapshot: FileReference, nativeId: string | null, requireConversation = true) {
  const scanner = new ClaudeJsonlScanner(nativeId, requireConversation), path = join(snapshot.root.path, snapshot.relative);
  assertPublicationHistory(snapshot.root.requested, path);
  streamFileReference(snapshot, scanner);
  scanner.finish();
  assertPublicationHistory(snapshot.root.requested, path);
}

const diverged = (paths: string[]) => `같은 Claude 대화의 기록이 갈라졌습니다. 이어갈 파일 하나만 남기고 나머지는 다른 폴더로 옮기세요. 대화 파일: ${paths.join(', ')}`;

export class DivergedTransfer extends Error {
  constructor(message: string, readonly choices: { profile: string; path: string }[]) { super(message); }
}

export function validateClaudeTransfer(source: FileReference, target: Pick<Account, 'directory'>, nativeId: string | null, destination: string, previous: FileReference | null = null) {
  validateClaudeSessionReference(source, nativeId);
  const id = nativeId!.toLowerCase(), root = realpathSync(target.directory);
  assertConversationJobs(source.root.requested, id); assertConversationJobs(target.directory, id);
  if (previous && previous !== source && previous.size) validateClaudeSessionReference(previous, id, false);
  const incoming = join(root, relative(target.directory, destination));
  const records = claudeSessionFiles(root, id).filter(path => resolve(path) !== resolve(incoming)).map(path => {
    assertPublicationHistory(target.directory, path);
    return readClaudeSession(path, id).snapshot;
  });
  const candidates = [source, ...records].sort((a, b) => b.size - a.size), selected = candidates[0];
  const compatible = matchingFilePrefixes(selected, candidates);
  if (candidates.some(record => !compatible.has(record))) {
    const choices = [source, ...records].map(record => ({ profile: record.root.path, path: join(record.root.path, record.relative) }));
    throw new DivergedTransfer(diverged(choices.map(({ path }) => path)), choices);
  }
  for (const record of candidates) verifyClaudeSessionSnapshot({ path: join(record.root.path, record.relative), snapshot: record, root: record.root, relative: record.relative });
  assertConversationJobs(source.root.requested, id); assertConversationJobs(target.directory, id);
  if (candidates.length > 1) assertResumeFiles(candidates);
  return records;
}

export function managedClaudeResume(account: Pick<Account, 'directory'>, nativeId: string | null, transcript: string | null, files?: FileReference[]) {
  if (!nativeId || !uuid.test(nativeId)) throw new Error('Claude 대화 ID를 확인할 수 없습니다. ‘이전 대화 열기’에서 대화를 찾아 여세요.');
  const id = nativeId.toLowerCase(), root = realpathSync(account.directory);
  assertConversationJobs(account.directory, id);
  const paths = claudeSessionFiles(root, id);
  if (transcript) {
    const path = resolve(transcript), registered = resolve(account.directory);
    const base = inside(root, path) ? root : registered;
    if (!inside(base, path)) throw new Error('Claude 원본 대화가 이 계정 폴더 밖에 있습니다. 이 작업을 목록에서 제거한 뒤 ‘이전 대화 열기’에서 대화를 다시 찾아 여세요.');
    let stat;
    try { stat = lstatSync(transcript); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (stat) {
      if (!stat.isFile() || stat.isSymbolicLink() || realpathSync(transcript) !== join(root, relative(base, path))) throw new Error('Claude 원본 대화의 파일과 계정 폴더를 확인할 수 없습니다. 이 작업을 목록에서 제거한 뒤 ‘이전 대화 열기’에서 대화를 다시 찾아 여세요.');
      paths.push(transcript);
    }
  }
  const records = [...new Set(paths)].map(path => ({ ...readClaudeSession(path, id), path: realpathSync(path) }));
  if (!records.length) throw new Error('Claude 원본 대화 기록을 찾지 못했습니다. ‘이전 대화 열기’에서 다른 대화를 찾거나 새 작업을 시작하세요.');
  records.sort((a, b) => b.snapshot.size - a.snapshot.size);
  const selected = records[0], compatible = matchingFilePrefixes(selected.snapshot, records.map(record => record.snapshot));
  for (const record of records) {
    if (!compatible.has(record.snapshot)) throw new Error(diverged(records.map(({ path }) => path)));
    verifyClaudeSessionSnapshot(record);
  }
  for (const record of records) assertConversationJobs(record.root.requested, id);
  assertConversationJobs(account.directory, id);
  if (records.length > 1) assertResumeFiles(records.map(record => record.snapshot));
  files?.push(selected.snapshot);
  return selected.path;
}

export function prepareClaudeResume(home: string, account: Account, accounts: Account[], args: string[], lookupScope: 'global' | 'owned' = 'global', files?: FileReference[]) {
  if (account.provider !== 'claude') return null;
  const argument = claudeResumeArgument(args); if (!argument) return null;
  assertConversationJobs(account.directory, argument.id);
  const registered = new Set([account.directory, ...accounts.filter(a => a.provider === 'claude').map(a => a.directory)]);
  const profiles = [...registered].map(path => directoryIdentity(path));
  const defaults = join(home, '.claude');
  if (lookupScope === 'global' && !registered.has(defaults)) {
    try { profiles.push(directoryIdentity(defaults)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  const paths = [...new Set(profiles.flatMap(profile => {
    verifyDirectory(profile); const files = claudeSessionFiles(profile.requested, argument.id); verifyDirectory(profile); return files;
  }))];
  const records = paths.map(path => readClaudeSession(path, argument.id)).sort((a, b) => b.snapshot.size - a.snapshot.size);
  for (const profile of profiles) { verifyDirectory(profile); assertConversationJobs(profile.requested, argument.id); }
  if (!records.length) return null;
  const newest = records[0], compatible = matchingFilePrefixes(newest.snapshot, records.map(record => record.snapshot));
  for (const record of records) {
    if (!compatible.has(record.snapshot)) throw new Error('서로 다른 내용의 같은 Claude 세션이 있습니다. 사용할 원본 JSONL 파일 경로를 --resume에 직접 지정하세요.');
    verifyClaudeSessionSnapshot(record);
  }
  for (const profile of profiles) { verifyDirectory(profile); assertConversationJobs(profile.requested, argument.id); }
  if (records.length > 1) assertResumeFiles(records.map(record => record.snapshot));
  files?.push(newest.snapshot);
  const launchArgs = [...args];
  if (argument.inline) launchArgs.splice(argument.index, 1, '--resume', newest.path);
  else launchArgs[argument.index] = newest.path;
  return { id: argument.id, path: newest.path, args: launchArgs, source: { root: newest.root, relative: newest.relative, dev: newest.snapshot.dev, ino: newest.snapshot.ino, length: newest.snapshot.size, digest: newest.snapshot.digest } };
}
