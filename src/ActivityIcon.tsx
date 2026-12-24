import type { Activity } from '../shared/types';
import { unconfirmedReset, unconfirmedResetMessage } from '../shared/reset-credits';
import { unconfirmedStart, unreadStartReset } from '../shared/schedule-change';
import { Icon, type IconName } from './icons';

export type ActivityTone = Activity['level'] | 'warning';
const toneIcons = { info: 'activity', success: 'check', warning: 'alert', error: 'alert' } as const;

/** A request without a confirmed result may have succeeded, so it is something to check and not a failure. */
export function activityTone({ level, title, detail }: Pick<Activity, 'level' | 'title' | 'detail'>): ActivityTone {
  // Before 0.3.39 a reset without a result had the title of a failure.
  return [unconfirmedStart, unreadStartReset, unconfirmedReset].includes(title) || detail?.startsWith(unconfirmedResetMessage) ? 'warning' : level;
}

export function ActivityIcon({ tone, icon = toneIcons[tone] }: { tone: ActivityTone; icon?: IconName }) {
  return <span className={`activity-icon ${tone}`}><Icon name={icon}/></span>;
}
