// A rollout can move between an account and a shared workspace. A protection
// follows its thread across all local locations. Schedules stay location-bound.
export function protectedThreads(locations: Iterable<{ rule?: { kept: readonly string[] } }>) {
  const pins = new Set<string>();
  for (const { rule } of locations) if (rule) for (const key of rule.kept) pins.add(key);
  return pins;
}
