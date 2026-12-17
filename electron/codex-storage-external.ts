import { setImmediate, setTimeout } from 'node:timers/promises';
import { projectHoldPath } from './codex-storage-roots';
import { liveProcessBirths } from './external-sessions';
import { TerminalRouting } from './terminal-routing';
import type { ChildScope } from './runtime';
import { ledgerBusy, UsageLedger, usageKey, type TerminalSnapshot } from './usage-ledger';

export type TerminalHold = 'active' | 'terminal' | 'terminal-check';

export async function storageExternal(directory: string, scope: ChildScope, profiles: Pick<ReadonlySet<string>, 'has'>) {
  const routing = new TerminalRouting(directory);
  let stamp: string | undefined, admissions: ReturnType<TerminalRouting['readAdmissions']>;
  let pending = false;
  let reader: ReturnType<typeof UsageLedger.terminalReader> | undefined;
  let checked: TerminalSnapshot | undefined, closed = false;
  const threads = new Map<string, TerminalHold>(), projects = new Set<string>();
  let profileHeld = false;
  // A deletion pass refreshes for each row. Share the wait budget across the pass.
  const delays = [10, 35];
  async function refresh(retryBusy = true): Promise<void> {
    if (closed || scope.signal.aborted) return;
    let immediate = false;
    try {
      scope.assertOpen();
      reader ??= UsageLedger.terminalReader(directory);
      let next = reader.read();
      if (checked === next && stamp === routing.admissionStamp()) return;
      checked = undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        const before = routing.admissionStamp();
        if (before !== stamp) {
          admissions = routing.readAdmissions();
          stamp = before;
        }
        const runs = admissions?.filter(item => item.provider === 'codex');
        const launches = next.launches.filter(item => item.provider === 'codex');
        const owners = new Set(launches.flatMap(item => item.process ? [item.process.pid] : []));
        for (const run of runs ?? []) owners.add(run.pid);
        const pids = [...owners];
        const live = new Map<number, string>(), unknown = new Set<number>();
        for (let i = 0; i < pids.length; i += 100) {
          const batch = pids.slice(i, i + 100);
          const births = await liveProcessBirths(batch.join(','), scope).catch(() => null);
          if (closed || scope.signal.aborted) return;
          if (births) for (const [pid, birth] of births) live.set(pid, birth);
          else for (const pid of batch) unknown.add(pid);
        }
        // A new launcher can publish while the process table is being read.
        const current = reader.read();
        if (next !== current || stamp !== routing.admissionStamp()) { next = current; continue; }
        // The launcher acquires its lease before preparing any history. Only
        // narrow the hold to a thread or project after the ledger catches up.
        const published = new Set<number>();
        threads.clear();
        projects.clear();
        profileHeld = false;
        for (const { process, accountId, nativeId, projectId, directoryId, protect } of launches) {
          const verified = process && !unknown.has(process.pid);
          if (verified && live.get(process.pid) !== process.birth) continue;
          if (verified) published.add(process.pid);
          // A pass has one fixed storage root. Resolve account membership
          // once per live launch, but keep explicit thread holds across roots.
          if ((!nativeId || protect === 'profile') && profiles.has(accountId)) {
            // Deferred pickers retain only the input digest.
            if (protect === 'profile' || !directoryId) profileHeld = true;
            else {
              projects.add(projectId);
              if (directoryId !== projectId) projects.add(directoryId);
            }
          }
          if (protect && protect !== 'profile' && !threads.has(protect)) threads.set(protect, 'terminal');
          if (nativeId) {
            const id = nativeId.toLowerCase();
            if (verified || !threads.has(id)) threads.set(id, verified ? 'active' : 'terminal');
          }
        }
        pending = !runs || runs.some(run => {
          if (unknown.has(run.pid)) return true;
          const birth = live.get(run.pid);
          if (!birth) {
            // A missing ps row alone cannot establish that a launcher exited.
            try { process.kill(run.pid, 0); return true; }
            catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
          }
          // One published execution cannot account for multiple admissions.
          return !run.birth || birth === run.birth && !published.delete(run.pid);
        });
        checked = next;
        return;
      }
    } catch (error) {
      checked = undefined;
      if (!ledgerBusy(error)) return;
      immediate = retryBusy;
    }
    // Collection can change both snapshots or keep the WAL locked past one
    // turn. Keep the same reader identity and verify admissions and owners again.
    const delay = immediate ? 0 : delays.shift();
    if (delay === undefined || closed || scope.signal.aborted) return;
    stamp = undefined;
    if (delay) await setTimeout(delay);
    else await setImmediate();
    await refresh(false);
  }
  function projectHeld(origin: string, path: string) {
    if (projects.has(usageKey(`${origin}:${path}`))) return true;
    const normalized = path.normalize();
    return normalized !== path && projects.has(usageKey(`${origin}:${normalized}`));
  }
  function held(thread: string, cwd: string): TerminalHold | undefined {
    if (!checked || pending || closed || scope.signal.aborted) return 'terminal-check';
    const reason = threads.get(thread.toLowerCase());
    if (reason) return reason;
    if (profileHeld) return 'terminal';
    if (projects.size) {
      const path = projectHoldPath(cwd);
      if (projectHeld(checked.origin, path) || path !== cwd && projectHeld(checked.origin, cwd)) return 'terminal';
    }
  }
  function admissionsCurrent() {
    if (!checked || pending || closed || scope.signal.aborted) return false;
    try { return stamp === routing.admissionStamp(); }
    catch { return false; }
  }
  function current() {
    if (!checked || !reader) return false;
    try { return reader.isCurrent(checked) && admissionsCurrent(); }
    catch { return false; }
  }
  await refresh();
  return { refresh, held, current, admissionsCurrent, close() {
    if (closed) return;
    closed = true;
    reader?.close();
  } };
}
