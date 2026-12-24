import * as z from 'zod';
import { conversationId } from '../shared/conversation-id';
import { jobResultSchema, rootSchema } from './conversation-job-records';

const nativeArgumentsSchema = z.union([
  z.tuple([z.literal('identity'), z.string().min(1).max(4096), z.string().max(4096).regex(/^\d+$/), z.string().max(4096).regex(/^\d+$/)]),
  z.array(z.string().max(4096)).min(11).max(3595).refine(argv => argv[0] !== 'identity'),
]);
export const nativeRequestSchema = z.object({ type: z.literal('native'), version: z.literal(1), id: z.string().uuid(), requestId: z.string().uuid(), argv: nativeArgumentsSchema, payload: z.object({ path: z.string().max(4096), root: rootSchema, dev: z.string().regex(/^\d+$/), ino: z.string().regex(/^\d+$/), size: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) }).strict().optional(), reply: z.instanceof(SharedArrayBuffer).refine(value => value.byteLength === 256 * 1024) }).strict().refine(request => request.argv[0] !== 'identity' || request.payload === undefined);
const checkpointSchema = z.object({ type: z.literal('checkpoint'), version: z.literal(1), id: z.string().uuid(), reply: z.instanceof(SharedArrayBuffer).refine(value => value.byteLength === 256 * 1024) }).strict();
export const workerResponseSchema = z.union([
  z.object({ type: z.literal('ready'), version: z.literal(1), sqlite: z.literal(true) }).strict(),
  z.object({ type: z.literal('done'), version: z.literal(1), id: z.string().uuid(), ok: z.literal(true), result: jobResultSchema }).strict(),
  z.object({ type: z.literal('done'), version: z.literal(1), id: z.string().uuid(), ok: z.literal(false), error: z.string().max(4096), goalId: conversationId.optional() }).strict(),
  nativeRequestSchema,
  checkpointSchema,
  checkpointSchema.extend({ type: z.literal('recovery'), revision: z.string().regex(/^[a-f0-9]{64}$/) }),
]);
export type NativeRequest = z.infer<typeof nativeRequestSchema>;
export type NativeResponse = { status: number | null; stdout: string; stderr: string; error?: string };
export function settleNative(reply: SharedArrayBuffer, result: NativeResponse) {
  const bytes = Buffer.from(JSON.stringify(result));
  const header = new Int32Array(reply, 0, 2);
  if (bytes.length > reply.byteLength - 8) throw new Error('파일 저장 도구 응답 범위를 넘었습니다.');
  new Uint8Array(reply, 8, bytes.length).set(bytes); Atomics.store(header, 1, bytes.length); Atomics.store(header, 0, 1); Atomics.notify(header, 0);
}
