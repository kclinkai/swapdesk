import type { OperationErrorCode, OperationErrorData } from './types';
export class OperationError extends Error {
  constructor(readonly code: OperationErrorCode, message: string, readonly retryable = false) { super(message); }
}

export class RelayOperationError extends Error {
  readonly code: OperationErrorData['code']; readonly retryable: boolean;
  constructor(error: OperationErrorData) { super(error.message); this.name = 'RelayOperationError'; this.code = error.code; this.retryable = error.retryable; }
}

export class StateValidationError extends Error {}
