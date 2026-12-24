import type { ReactNode } from 'react';
import type { Snapshot } from '../shared/types';
import { t } from './i18n';

/** Whether a feature is on, beside its title. */
export const StateTag = ({ on, children }: { on: boolean; children?: ReactNode }) =>
  <span className={`tag ${on ? 'success' : 'muted'}`}>{children || (on ? t("켜짐") : t("꺼짐"))}</span>;

export function IntegrationTag({ integration: { installed, routing } }: { integration: Snapshot['terminalIntegration'] }) {
  const native = installed && routing === 'native';
  return <StateTag on={installed && !native}>{native && t("원래 CLI 사용 중")}</StateTag>;
}
