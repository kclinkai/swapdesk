import type { OperationErrorCode, OperationErrorData } from './types';

export const runningUnsaved = '작업은 실행 중이지만 상태 저장에 문제가 있습니다. 터미널과 저장 위치를 확인하세요.';
export const projectUnavailable = '기존 프로젝트 폴더가 원래 위치에 없습니다. 대화는 남아 있습니다. 디스크를 연결하거나 폴더를 복원한 뒤 다시 시도하세요. 폴더를 옮겼다면 종료된 작업에서 ‘이어가기’나 ‘다른 계정으로 전환’을 누른 뒤 ‘새 위치 고르기’로 새 폴더를 고르세요.';

export const projectMissing = '존재하는 프로젝트 폴더를 선택하세요.';
export const projectUnreadable = (detail: string) => `프로젝트 폴더를 읽을 수 없습니다. 폴더 권한과 디스크 연결을 확인한 뒤 다시 시도하세요. (${detail})`;
/** Opening a conversation that another program may be using could split its history. */
export const conversationUseUnknown = '다른 터미널에서 쓰고 있는 대화인지 확인하지 못해 열지 않았습니다. 이 대화를 쓰는 터미널이 있으면 종료하고 다시 여세요.';

export class OperationError extends Error {
  constructor(readonly code: OperationErrorCode, message: string, readonly retryable = false, cause?: unknown) { super(message, cause === undefined ? undefined : { cause }); }
}

/** Only for a request that never reached the server. The app also uses it to show one alert for every account. */
export const serverUnreachable = '서버에 연결하지 못했습니다. 인터넷 연결을 확인한 뒤 다시 조회하세요.';
/** Claude Code answered without limits, or did not answer. Neither tells a lost connection from a problem of one account. */
export const claudeUnreported = 'Claude Code가 지금 사용 한도를 알려 주지 않았습니다. 인터넷 연결을 확인하고 잠시 후 다시 조회하세요. 계속되면 이 계정으로 다시 로그인하세요.';
export const claudeUnreadable = 'Claude Code로 사용 한도를 확인하지 못했습니다. 잠시 후 다시 조회하세요.';
/** While macOS asks whether SwapDesk may use a disk or folder, Claude Code waits for the answer to open its files. */
export const claudeUnanswered = 'Claude Code가 제시간에 답하지 않아 사용 한도를 확인하지 못했습니다. SwapDesk의 접근 권한을 묻는 macOS 창이 떠 있으면 허용하고 다시 조회하세요.';
export const claudeUsageFailure = (message?: string) => message === claudeUnreported || message === claudeUnreadable || message === claudeUnanswered;

export class RelayOperationError extends Error {
  readonly code: OperationErrorData['code']; readonly retryable: boolean;
  constructor(error: OperationErrorData) { super(error.message); this.name = 'RelayOperationError'; this.code = error.code; this.retryable = error.retryable; }
}

export class StateValidationError extends Error {}
