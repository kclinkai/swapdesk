import { existsSync, realpathSync } from 'node:fs';
import { join, relative, dirname, isAbsolute, resolve } from 'node:path';
import type { Account, ManagedSession } from '../shared/types';
import { assertPublicationHistory, assertResumeFiles, fileReferenceExtends, prepareFilePublication, readFileReference, type FileReference } from './file-publication';
import { DivergedTransfer } from './claude-resume';
import { assertConversationJobs } from './conversation-job-records';
import { readCodexRolloutReference, validateCodexTransfer } from './codex-rollout';

function inside(root: string, file: string) {
  const rel = relative(root, file);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/** Only transfer this conversation, never credentials or a provider's global database. */
export function copyTranscript(session: Pick<ManagedSession, 'transcript'> & Partial<Pick<ManagedSession, 'provider' | 'nativeId'>>, source: Pick<Account, 'directory'>, target: Pick<Account, 'directory'>, dryRun = false, entry?: string, validate?: (source: FileReference, destination: string, previous: FileReference | null) => FileReference[]) {
  if (!session.transcript) return null;
  const rel = relative(source.directory, session.transcript);
  const roots = session.provider === 'codex' ? ['sessions'] : session.provider === 'claude' ? ['projects'] : ['sessions', 'projects'];
  if (!inside(source.directory, session.transcript) || !roots.includes(rel.split('/')[0]) || !rel.endsWith('.jsonl')) throw new Error('세션 기록의 저장 위치를 확인할 수 없습니다.');
  if (!inside(realpathSync(source.directory), realpathSync(session.transcript))) throw new Error('계정 폴더 밖의 대화 기록은 이동할 수 없습니다.');
  const destination = join(target.directory, rel);
  assertConversationJobs(source.directory, session.transcript); assertConversationJobs(target.directory, destination);
  assertPublicationHistory(source.directory, session.transcript);
  let parent = dirname(destination);
  while (!existsSync(parent)) parent = dirname(parent);
  if (realpathSync(parent) !== realpathSync(target.directory) && !inside(realpathSync(target.directory), realpathSync(parent))) throw new Error('대상 세션 폴더가 계정 폴더 밖을 가리킵니다.');
  const same = resolve(destination) === resolve(session.transcript);
  const rollout = session.provider === 'codex' ? readCodexRolloutReference(source.directory, session.transcript, session.nativeId ?? null) : undefined;
  const sourceFile = rollout?.snapshot ?? readFileReference(source.directory, session.transcript)!;
  const previous = same ? sourceFile : readFileReference(target.directory, destination, true);
  const guards = [sourceFile, ...(rollout ? validateCodexTransfer(rollout, target, destination, previous) : []), ...(validate?.(sourceFile, destination, previous) ?? [])];
  if (same) { assertResumeFiles(guards); return destination; }
  if (previous && !fileReferenceExtends(sourceFile, previous)) throw new DivergedTransfer('대상 계정에 다른 내용의 같은 세션이 있습니다. 기존 기록을 보존하기 위해 전환을 중단했습니다.',
    [{ profile: source.directory, path: session.transcript }, { profile: target.directory, path: destination }]);
  const plan = prepareFilePublication(target.directory, destination, sourceFile, previous, guards, entry);
  if (!dryRun) plan.publish();
  return destination;
}
