import { realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { claudeResumeArgument, claudeSettingsArgument, readClaudeSession, verifyClaudeSessionSnapshot } from './claude-resume';
import { fileReferenceExtends, verifyDirectory, type DirectoryIdentity } from './file-publication';
import { assertConversationJobs } from './conversation-job-records';
import { augmentClaudeSettings, readClaudeSettings, type ClaudeSettingsOverlays } from './claude-settings';
import * as z from 'zod';

const rootSchema = z.object({ requested: z.string().refine(isAbsolute), path: z.string().refine(isAbsolute), dev: z.string().regex(/^\d+$/), ino: z.string().regex(/^\d+$/) }).strict();
const sourceSchema = z.object({ root: rootSchema, relative: z.string(), dev: z.string().regex(/^\d+$/), ino: z.string().regex(/^\d+$/), length: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), digest: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
type Resume = { id: string; path: string; source?: z.infer<typeof sourceSchema> };
const contextSchema = z.object({ version: z.literal(2), id: z.string().uuid(), path: z.string().refine(isAbsolute), configDirectory: z.string().refine(isAbsolute).nullable(), root: rootSchema, source: sourceSchema, binary: z.string().refine(isAbsolute).nullable() }).strict();
type Context = z.infer<typeof contextSchema>;
const wrapperKey = 'CLAUDE_CODE_PROCESS_WRAPPER';

function hasWrapper(value: { [key: string]: unknown } | null | undefined) {
  const env = value?.env;
  return value?.processWrapper !== undefined || !!(env && typeof env === 'object' && Object.hasOwn(env, wrapperKey));
}

export function claudeRelaunchArgs(args: string[], resume: Resume, directory: string, env: NodeJS.ProcessEnv, runtime: string, bundleDirectory: string, root: DirectoryIdentity, overlays?: ClaudeSettingsOverlays, binary?: string) {
  verifyDirectory(root);
  if (env[wrapperKey] || hasWrapper(readClaudeSettings(join(directory, 'settings.json'))?.value)) return args;
  const { index, inline } = claudeSettingsArgument(args) ?? { index: -1, inline: false };
  const supplied = index < 0 ? {} : readClaudeSettings(inline ? args[index].slice('--settings='.length) : args[index] ?? '')?.value;
  if (!supplied) throw new Error('Claude 재시작 설정을 읽을 수 없습니다. 일반 설정 파일 또는 유효한 inline JSON을 지정하세요.');
  if (hasWrapper(supplied)) return args;
  const current = readClaudeSession(resume.path, resume.id);
  const source = resume.source ?? { root: current.root, relative: current.relative, dev: current.snapshot.dev, ino: current.snapshot.ino, length: current.snapshot.size, digest: current.snapshot.digest };
  verifyDirectory(source.root);
  if (current.root.path !== source.root.path || current.root.dev !== source.root.dev || current.root.ino !== source.root.ino || current.relative !== source.relative || current.snapshot.dev !== source.dev || current.snapshot.ino !== source.ino || !fileReferenceExtends(current.snapshot, { ...current.snapshot, size: source.length, digest: source.digest })) throw new Error('Claude 원본 대화가 변경되었습니다. 새 터미널 실행으로 원본을 다시 확인하세요.');
  verifyClaudeSessionSnapshot(current);
  assertConversationJobs(source.root.requested, resume.id);
  const context: Context = { version: 2, id: resume.id, path: resume.path, configDirectory: env.CLAUDE_CONFIG_DIR ?? null, root, source, binary: binary ? realpathSync(binary) : null };
  const prefix = [join(bundleDirectory.replace('/app.asar/', '/app.asar.unpacked/'), 'native/cli-exec'), '--swapdesk-node', runtime, join(bundleDirectory, 'claude-relaunch.cjs'), Buffer.from(JSON.stringify(context)).toString('base64url')];
  return augmentClaudeSettings(args, { processWrapper: JSON.stringify(prefix) }, overlays, true);
}

export function claudeRelaunch(encoded: string, command: string[], inherited: NodeJS.ProcessEnv) {
  let context: Context;
  try { context = contextSchema.parse(JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))); }
  catch { throw new Error('Claude 재시작 정보에 원본 대화 검증이 없습니다. 새 터미널 명령으로 다시 실행하세요.'); }
  if (!context || typeof context.id !== 'string' || typeof context.path !== 'string' || !isAbsolute(context.path)
    || (context.configDirectory !== null && typeof context.configDirectory !== 'string') || !isAbsolute(command[0] ?? '')) throw new Error('Claude 재시작 정보를 확인할 수 없습니다.');
  const [binary, ...args] = command;
  verifyDirectory(context.root);
  if ((inherited.CLAUDE_CONFIG_DIR ?? null) !== context.configDirectory) throw new Error('Claude 재시작 계정 폴더가 변경되었습니다. 원래 계정으로 다시 실행하세요.');
  const resume = claudeResumeArgument(args);
  let source: ReturnType<typeof readClaudeSession> | undefined;
  let sameBinary = context.binary === null;
  if (context.binary) try { sameBinary = realpathSync(binary) === context.binary; } catch { sameBinary = false; }
  if (resume?.id === context.id && sameBinary) {
    verifyDirectory(context.source.root);
    assertConversationJobs(context.source.root.requested, context.id);
    assertConversationJobs(context.root.requested, context.id);
    const current = readClaudeSession(context.path, context.id);
    if (context.path !== join(context.source.root.path, context.source.relative) || current.root.path !== context.source.root.path || current.snapshot.dev !== context.source.dev || current.snapshot.ino !== context.source.ino || !fileReferenceExtends(current.snapshot, { ...current.snapshot, size: context.source.length, digest: context.source.digest })) throw new Error('Claude 원본 대화가 교체되거나 변경되었습니다. 새 터미널 명령으로 원본을 다시 확인하세요.');
    if (resume.inline) args.splice(resume.index, 1, '--resume', context.path);
    else args[resume.index] = context.path;
    source = current;
  }
  const env = Object.fromEntries(Object.entries(inherited).filter((entry): entry is [string, string] => entry[1] !== undefined));
  delete env.ELECTRON_RUN_AS_NODE;
  if (source) {
    assertConversationJobs(context.source.root.requested, context.id);
    assertConversationJobs(context.root.requested, context.id);
    verifyClaudeSessionSnapshot(source);
    verifyDirectory(context.source.root);
  }
  verifyDirectory(context.root);
  return { binary, args: [binary, ...args], env };
}
