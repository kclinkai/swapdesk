import type * as z from 'zod';
import { newerPart } from './state-schema';

/** The file was read, but this version cannot use what is in it. */
export class RecordError extends Error {
  constructor(readonly problem: 'damaged' | 'newer', message: string) { super(message); }
}

/** Losing a record is the user's choice, so the `damaged` message leads to the button instead of starting over. */
export function parseRecord<T>(file: string, bytes: Uint8Array, schema: z.ZodType<T>, damaged: string): T {
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)); }
  catch { throw new RecordError('damaged', damaged); }
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw newerPart(value, result.error.issues, 1)
    ? new RecordError('newer', `더 새로운 SwapDesk에서 저장한 파일로 보입니다. 최신 버전을 설치한 뒤 다시 시도하세요: ${file}`)
    : new RecordError('damaged', damaged);
}
