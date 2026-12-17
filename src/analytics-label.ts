import type { AnalyticsRow } from '../shared/analytics';
import { t } from './i18n';
export function analyticsLabel(group: string, row: AnalyticsRow, origin: string): string {
  if (group === 'accounts' && row.key.startsWith('unknown:')) return t('계정 미확인');
  if (group === 'models' && row.key.startsWith('unknown:')) return t('모델 미확인');
  if (group === 'devices' && row.key === origin) return t('이 기기');
  if (group === 'projects' && row.label.startsWith('이 기기 · ')) return `${t('이 기기')} · ${row.label.slice('이 기기 · '.length)}`;
  return row.label;
}
