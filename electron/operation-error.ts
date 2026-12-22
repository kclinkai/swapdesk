import type { OperationErrorData } from '../shared/types';
import { OperationError, RelayOperationError, StateValidationError } from '../shared/operation-error';
export { OperationError } from '../shared/operation-error';
import { originalError, safeError } from './runtime';
import { StatePublicationError } from './state-file';

// Say what failed first. The original reason follows and is translated separately.
export function explained(message: string, cause: unknown) {
  const reason = cause === undefined ? '' : safeError(cause);
  return new Error(reason ? `${message} (${reason})` : message, { cause });
}

// A shown message can be general. Activity details also keep each original reason.
export function failureDetail(error: unknown) {
  const reasons: string[] = [], pending = [error];
  while (pending.length && reasons.length < 5) {
    const current = pending.shift();
    for (const reason of [safeError(current), originalError(current)])
      if (reason && !reasons.some(previous => previous.includes(reason))) reasons.push(reason);
    if (current instanceof AggregateError) pending.push(...current.errors);
    if (current instanceof Error && current.cause !== undefined) pending.push(current.cause);
  }
  return reasons.join('\n');
}

export function operationError(error: unknown): OperationErrorData {
  if (error instanceof OperationError || error instanceof RelayOperationError) return { code: error.code, message: safeError(error), retryable: error.retryable };
  if (error instanceof StatePublicationError || error instanceof StateValidationError) return { code: 'storage', message: safeError(error), retryable: false };
  return { code: 'failed', message: safeError(error), retryable: false };
}
