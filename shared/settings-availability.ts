import type { CliSeparationView, Settings } from './types';

// Paths remain useful to independent CLI commands after separation completes.
export function settingAvailable(status: CliSeparationView['status'], key: keyof Settings) {
  switch (key) {
    case 'unifiedStatusline':
    case 'accountBanner':
    case 'sharedSkills': return status === 'connected';
    case 'claudePath':
    case 'codexPath': return status === 'connected' || status === 'detached';
    default: return true;
  }
}

export const workspaceReadError = '공유 작업 공간 상태를 읽을 수 없어 계정 작업을 중지했습니다.';

export function managedWorkReason(status: CliSeparationView['status']) {
  switch (status) {
    case 'connected': return undefined;
    case 'unavailable': return workspaceReadError;
    case 'detaching': return '분리를 마무리해야 합니다. 오류를 확인한 뒤 다시 분리할 데이터를 확인하세요.';
    case 'detached': return 'CLI 연결이 분리되어 앱에서 실행할 수 없습니다. 터미널 연동에서 앱 없이 쓰는 계정 명령을 확인하세요.';
  }
}
