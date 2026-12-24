import type { Account } from '../shared/types';
import { resetCredits } from '../shared/reset-credits';
import { visibleUsageWindows } from '../shared/usage-status';
import { relative, useNow } from './AccountUsage';
import { quotaReading } from '../shared/usage-windows';
import { displayMessage, formatShortDateTime, t } from './i18n';

/** Only what the service reported. It names the kind of limit, not the windows a credit resets. */
export function ResetImpact({ account, creditId }: { account: Account; creditId?: string }) {
  const now = useNow();
  const { serverCount } = resetCredits(account, now);
  const credit = account.usage.credits.find(item => item.source === 'server' && item.id === creditId);
  const windows = visibleUsageWindows(account, now);
  const expiry = credit?.expiresAt;
  return <section className="removal-impact">
    <h3>{t("리셋권과 지금 한도")}</h3>
    <ul>
      <li>{credit?.resetType === 'codexRateLimits' ? t("리셋 대상: Codex 사용 한도. 어느 구간이 리셋되는지는 서비스가 알려 주지 않습니다.") : t("리셋 대상: 서비스가 알려 주지 않았습니다.")}</li>
      {windows.map(w => <li key={w.key}>{t("{0} {1} 남음", [displayMessage(w.label), quotaReading(w.usedPercent).percent])} · {w.resetsAt === null ? t("리셋 시각 확인 필요") : t("{0} 리셋", [relative(w.resetsAt, now)])}</li>)}
      {!windows.length && <li>{t("남은 한도: 확인 필요")}</li>}
      <li>{t("만료: {0}", [expiry ? formatShortDateTime(expiry) : t("만료일 미제공")])}</li>
      {serverCount !== null && <li>{t("이 계정의 리셋권: {0}개", [serverCount])}</li>}
    </ul>
  </section>;
}
