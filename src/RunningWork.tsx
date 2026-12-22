import type { ManagedSession } from '../shared/types';
import { isRunning } from '../shared/running-work';
import { Button } from './Button';
import { t } from './i18n';
import { sessionDisplayName } from './session-label';

/** Work that has to end first, and a way to reach each one. */
export function RunningWork({ sessions, message, open }: { sessions: ManagedSession[]; message: string; open: (id: string) => void }) {
  const running = sessions.filter(isRunning);
  if (!running.length) return null;
  return <div className="inline-error" role="status">
    <p>{message}</p>
    {running.map(session => <div className="row-controls" key={session.id}>
      <p>{sessionDisplayName(session)}</p>
      <Button type="button" small aria-label={t("{0} 작업 열기", [sessionDisplayName(session)])} onClick={() => open(session.id)}>{t("작업 열기")}</Button>
    </div>)}
  </div>;
}
