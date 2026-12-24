// A rollout can move between an account and a shared workspace. A protection
// follows its thread across all local locations. Schedules stay location-bound.
export function protectedThreads(locations: Iterable<{ rule?: { kept: readonly string[] } }>) {
  const pins = new Set<string>();
  for (const { rule } of locations) if (rule) for (const key of rule.kept) pins.add(key);
  return pins;
}

export const storageClockAhead = '이 Mac의 날짜가 서비스가 알려 준 시각보다 하루 넘게 빠릅니다. 최근 대화를 지우지 않도록 자동 삭제를 건너뛰었습니다. 시스템 설정에서 날짜와 시간을 확인하세요.';
