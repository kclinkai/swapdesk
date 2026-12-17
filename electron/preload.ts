import { contextBridge, ipcRenderer } from 'electron';
import type { AppEvent, Bridge, Command, EventSelection, TerminalStream } from '../shared/types';
import { eventSelection, parseAppEvent, unwrapCommandResult } from '../shared/response-schema';
const subscribers = new Map<(event: AppEvent) => void, EventSelection | undefined>();
let streams: Promise<boolean> | undefined;
let selectionSent: Map<string, boolean> | null | undefined;
function syncStreams() {
  const ids = new Map<string, boolean>();
  let all = false;
  for (const selection of subscribers.values()) {
    if (!selection) { all = true; break; }
    if (selection.type === 'terminal' && (!selection.background || !ids.has(selection.id))) {
      ids.set(selection.id, !!selection.background);
    }
  }
  // A visibility handoff briefly has both listeners. Only transmit the
  // effective priority change, preserving retries after a failed selection.
  const previous = selectionSent;
  if (streams && (all ? previous === null : previous && previous.size === ids.size &&
      [...ids].every(([id, background]) => previous.get(id) === background))) return streams;
  selectionSent = all ? null : ids;
  const selection = all ? null : Array.from(ids, ([id, background]): TerminalStream => background ? { id, background } : id);
  const pending = ipcRenderer.invoke('relay:terminal-streams', selection).then(value => value === true, () => false);
  void pending.then(ok => { if (!ok && streams === pending) selectionSent = undefined; });
  return streams = pending;
}
function warn(message: string) {
  if (typeof console !== 'undefined' && typeof console.warn === 'function') console.warn(message);
}
function onEvent(_: unknown, value: unknown) {
  let event: AppEvent;
  try { event = parseAppEvent(value); }
  catch (error) {
    const type = value && typeof value === 'object' && 'type' in value && typeof (value as { type?: unknown }).type === 'string'
      ? (value as { type: string }).type.slice(0, 32).replace(/[^\w.-]/g, '')
      : 'unknown';
    const reason = error instanceof Error ? error.name : 'Error';
    warn(`SwapDesk dropped invalid app event (${type || 'unknown'}): ${reason}`);
    return;
  }
  for (const callback of [...subscribers.keys()]) {
    if (!subscribers.has(callback)) continue;
    try { callback(event); }
    catch (error) {
      const reason = error instanceof Error ? error.name : 'Error';
      warn(`SwapDesk event subscriber failed (${event.type}): ${reason}`);
    }
  }
}
const bridge: Bridge = {
  invoke: async <C extends Command>(command: C, knownSessions?: string) => {
    // Subscribe before reading the snapshot, so no tail can fall between the two.
    if (command.type === 'session.buffer' && streams && !(await streams) && !(await syncStreams()))
      throw new Error('앱 응답 형식을 확인하지 못했습니다. 다시 조회하세요.');
    return unwrapCommandResult(command, await ipcRenderer.invoke('relay:command', command, knownSessions), knownSessions);
  },
  subscribe: (callback, selection) => {
    const filter = eventSelection.parse(selection);
    const listener = (event: AppEvent) => {
      if (filter?.type === 'application' && event.type === 'terminal') return;
      if (filter?.type === 'terminal' && (event.type !== 'terminal' || event.id !== filter.id)) return;
      callback(event);
    };
    if (!subscribers.size) ipcRenderer.on('relay:event', onEvent);
    subscribers.set(listener, filter);
    if (filter?.type !== 'application') void syncStreams();
    return () => {
      if (!subscribers.delete(listener)) return;
      if (filter?.type !== 'application') void syncStreams();
      if (!subscribers.size) ipcRenderer.removeListener('relay:event', onEvent);
    };
  },
};
contextBridge.exposeInMainWorld('relay', bridge);
