import type { OperationErrorCode, OperationErrorData } from './types';

export const projectUnavailable = '기존 프로젝트 폴더가 원래 위치에 없습니다. 대화는 남아 있습니다. 디스크를 연결하거나 폴더를 복원한 뒤 다시 시도하세요. 폴더를 옮겼다면 종료된 작업에서 재접속이나 다른 계정으로 전환을 누른 뒤 ‘새 위치 고르기’로 새 폴더를 고르세요.';

export class OperationError extends Error {
  constructor(readonly code: OperationErrorCode, message: string, readonly retryable = false, cause?: unknown) { super(message, cause === undefined ? undefined : { cause }); }
}

/** Only for a request that never reached the server. The app also uses it to show one alert for every account. */
export const serverUnreachable = '서버에 연결하지 못했습니다. 인터넷 연결을 확인한 뒤 다시 조회하세요.';

export class RelayOperationError extends Error {
  readonly code: OperationErrorData['code']; readonly retryable: boolean;
  constructor(error: OperationErrorData) { super(error.message); this.name = 'RelayOperationError'; this.code = error.code; this.retryable = error.retryable; }
}

export class StateValidationError extends Error {}
