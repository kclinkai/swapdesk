const scenarios = [
  'app-updates', 'app-updates-native', 'cli-settings', 'analytics', 'analytics-charts',
  'usage-resume', 'past-conversations', 'provider-settings', 'conversation-safety', 'codex-storage', 'auth-scheduling', 'provider-bindings',
  'renderer-accessibility', 'terminal-recovery', 'terminal-routing', 'terminal-startup', 'separation', 'workspace-flows',
  'bootstrap-recovery', 'state-recovery', 'background', 'date-theme', 'dev', 'dev-shutdown', 'localization-help',
];
const sourceOnly = new Set(['app-updates-native', 'bootstrap-recovery', 'state-recovery', 'dev', 'dev-shutdown']);
export function uiScenarios({ packaged, mainOnly = false }) {
  if (mainOnly) return ['localization-help'];
  return scenarios.filter(name => !packaged || !sourceOnly.has(name));
}
export function runUiScenario(name) {
  return import(name === 'separation' ? './ui-cli-separation-smoke.mjs' : './ui-' + name + '-smoke.mjs');
}
