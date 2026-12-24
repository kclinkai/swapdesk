import { formatDateTime } from './date-time';
import { formatLocales, type Locale } from './locale-info';
import type { MessageValues } from './localization';
import type { WorkspaceGoalView } from './workspace-goal';

const goalStatusMessages = {
  active: '진행 중', paused: '일시 정지', blocked: '차단됨', usage_limited: '사용 한도 도달', budget_limited: '예산 한도 도달', complete: '완료',
} satisfies Record<NonNullable<WorkspaceGoalView['status']>, string>;

export function workspaceGoalDescription(goal: WorkspaceGoalView, t: (source: string, values?: MessageValues) => string, language: Locale) {
  if (goal.status === null) return t('Goal 없음');
  const number = (value: string) => BigInt(value).toLocaleString(formatLocales[language]);
  const time = new Date(Number(goal.updatedAt));
  const updated = Number.isNaN(time.getTime()) ? number(goal.updatedAt) + ' ms' : formatDateTime(language, 'full', time.getTime());
  return [
    goal.objective, t(goalStatusMessages[goal.status]),
    t('토큰 {0} / {1} · 사용 시간 {2}초', [number(goal.tokensUsed), goal.tokenBudget === null ? '∞' : number(goal.tokenBudget), number(goal.timeUsedSeconds)]),
    t('갱신 시각 {0}', [updated]), t(goal.deferred ? '대화 계속하기 보류됨' : '대화 계속하기 보류 없음'),
  ].join(' · ');
}
