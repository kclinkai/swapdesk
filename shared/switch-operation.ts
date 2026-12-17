import type { SwitchEntry, SwitchOperation } from './types';

export function switchEntryResolved(entry: SwitchEntry) {
  return entry.phase === 'completed' || entry.phase === 'source-restored';
}

export function switchEntryRunning(entry: SwitchEntry) {
  return ['planned', 'source-stopped', 'prepared', 'target-starting'].includes(entry.phase);
}

export function switchStatus(entries: SwitchEntry[]): SwitchOperation['status'] {
  if (entries.some(switchEntryRunning)) return 'running';
  if (entries.some(entry => entry.phase === 'recovery-required')) return 'recovery-required';
  return entries.every(switchEntryResolved) ? 'complete' : 'partial';
}

// Keep the whole journal until all rows settle. A finished row can already reconnect.
export function switchReferences(operations: SwitchOperation[] = []) {
  const referenced = new Set<string>(), pending = new Set<string>();
  for (const operation of operations) {
    if (operation.status === 'complete') continue;
    for (const entry of operation.entries) {
      referenced.add(entry.sessionId);
      if (!switchEntryResolved(entry)) pending.add(entry.sessionId);
    }
  }
  return { referenced, pending };
}
