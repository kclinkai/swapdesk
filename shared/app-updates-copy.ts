export type UpdateBlocker = 'sessions' | 'operations' | 'recovery' | 'recovery-checking' | 'storage';
export type UpdateUnavailableReason = 'development' | 'unconfigured' | 'unsigned' | 'unsupported' | 'invalid-config' | 'verification-failed' | 'verification-incomplete';
export type AppUpdateStatus = 'unavailable' | 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'ready' | 'installing' | 'error';
export type AppUpdateProgress = {
  percent: number;
  transferred: number;
  total: number;
  bytesPerSecond: number;
};
export type AppUpdateView = {
  enabled: boolean;
  unavailableReason: UpdateUnavailableReason | null;
  status: AppUpdateStatus;
  currentVersion: string;
  version: string | null;
  artifactVersion: string | null;
  notes: string;
  checkedAt: number | null;
  progress: AppUpdateProgress | null;
  error: string | null;
  blockers: UpdateBlocker[];
  canInstall: boolean;
};

export function initialAppUpdate(currentVersion: string, unavailableReason: UpdateUnavailableReason | null = 'unconfigured'): AppUpdateView {
  return {
    enabled: unavailableReason === null,
    unavailableReason,
    status: unavailableReason ? 'unavailable' : 'idle',
    currentVersion,
    version: null,
    artifactVersion: null,
    notes: '',
    checkedAt: null,
    progress: null,
    error: null,
    blockers: [],
    canInstall: false,
  };
}

export const updateUnavailableMessages: Record<UpdateUnavailableReason, string> = {
  development: '개발 실행에서는 앱 업데이트를 사용할 수 없습니다. 배포된 앱을 사용하세요.',
  unconfigured: '이 배포본에는 업데이트 서버가 연결되지 않았습니다. 다음 정식 배포본을 설치하세요.',
  unsigned: '이 배포본은 자동 설치를 지원하지 않습니다. 서명된 정식 배포본을 설치하세요.',
  unsupported: '이 환경에서는 자동 업데이트를 사용할 수 없습니다.',
  'invalid-config': '업데이트 연결 설정을 확인하지 못했습니다. 정식 배포본을 다시 설치하세요.',
  'verification-failed': '앱 서명을 확인하지 못했습니다. 정식 배포본을 다시 설치하세요.',
  'verification-incomplete': '앱 서명 확인을 끝내지 못했습니다. 앱을 다시 시작하면 다시 확인합니다.',
};

export const updateBlockerMessages: Record<UpdateBlocker, string> = {
  sessions: '앱에서 실행 중인 작업과 로그인을 끝낸 뒤 업데이트하세요.',
  operations: '진행 중인 작업이 끝난 뒤 업데이트하세요.',
  'recovery-checking': '터미널 복구 상태를 확인하는 동안 설치를 보류합니다.',
  recovery: '계정 전환 또는 터미널 복구를 완료한 뒤 업데이트하세요.',
  storage: '설정 저장 문제를 해결한 뒤 업데이트하세요.',
};
