import type { OperationErrorData } from '../shared/types';
import { OperationError, RelayOperationError, StateValidationError } from '../shared/operation-error';
export { OperationError } from '../shared/operation-error';
import { safeError } from './runtime';
import { StatePublicationError } from './state-file';
import { UsageRateLimitedError } from './usage-rate-limit';

export function operationError(error: unknown): OperationErrorData {
  if (error instanceof OperationError || error instanceof RelayOperationError) return { code: error.code, message: safeError(error), retryable: error.retryable };
  if (error instanceof StatePublicationError || error instanceof StateValidationError) return { code: 'storage', message: safeError(error), retryable: false };
  if (error instanceof UsageRateLimitedError) return { code: 'cooldown', message: safeError(error), retryable: false };
  return { code: 'failed', message: safeError(error), retryable: false };
}
