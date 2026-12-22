import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual, types } from 'node:util';
import type { AppState, ManagedSession, SessionCache, Snapshot } from '../shared/types';

type Revision = { id: string; rows: ManagedSession[]; simple: boolean; privateRevision?: symbol; change?: SessionCache['change'] };
export type PrivateRowEdit = { from: symbol; to: symbol; index: number };

function identity({ name, autoName, state, archivedAt, hasInput, usedAt, ...fields }: ManagedSession) {
  return fields;
}

const scalar = (value: unknown) => value === null || (typeof value !== 'object' && typeof value !== 'function' && typeof value !== 'symbol');
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object';
const plain = (value: unknown): value is Record<string, unknown> => record(value) && !types.isProxy(value) &&
  Object.getPrototypeOf(value) === Object.prototype && !Object.getOwnPropertySymbols(value).length;

// Keep immutable strings shared with the live list. Copy every mutable record,
// falling back to the complete graph for legacy bindings or new nested fields.
function comparisonRows(sessions: ManagedSession[]): ManagedSession[] | undefined {
  if (types.isProxy(sessions)) return;
  const rows: ManagedSession[] = [];
  for (let index = 0; index < sessions.length; index++) {
    const session = sessions[index];
    if (!plain(session)) return;
    const row = { ...session };
    for (const key of Object.keys(row) as (keyof ManagedSession)[]) {
      if (key !== 'codexBinding' && !scalar(row[key])) return;
    }
    if (row.codexBinding !== undefined) {
      if (!plain(row.codexBinding)) return;
      const binding = { ...row.codexBinding };
      if (!Object.values(binding).every(scalar)) return;
      row.codexBinding = binding;
    }
    rows.push(row);
  }
  return rows;
}

// A simple private copy has only own scalar fields and an optional flat binding.
// Check key presence even for undefined fields, and allow different insertion orders.
function sameFields(saved: Record<string, unknown>, current: unknown): boolean {
  if (!plain(current) || Object.prototype.toString.call(current) !== '[object Object]') return isDeepStrictEqual(saved, current);
  const keys = Object.keys(current);
  let index = 0;
  for (const key in saved) {
    if (keys[index++] !== key && !Object.prototype.propertyIsEnumerable.call(current, key)) return false;
    const before = saved[key], after = current[key];
    if (!Object.is(before, after) && (!record(before) || !sameFields(before, after))) return false;
  }
  return index === keys.length;
}

function revision(previous: Revision | undefined, sessions: ManagedSession[], privateRevision?: symbol, privateEdit?: PrivateRowEdit): Revision {
  const full = () => {
    const rows = comparisonRows(sessions);
    return { id: randomUUID(), rows: rows ?? structuredClone(sessions), simple: !!rows, privateRevision };
  };
  if (!previous || previous.rows.length !== sessions.length) return full();
  // An untouched Store-owned private revision cannot have mutated since the last projection.
  if (privateRevision !== undefined && previous.privateRevision === privateRevision) return previous;
  // A single Store-owned private archive edit only touches the reported index.
  if (privateRevision !== undefined && privateEdit && previous.privateRevision === privateEdit.from && privateEdit.to === privateRevision) {
    const index = privateEdit.index;
    const old = previous.rows[index], row = sessions[index];
    if (old && row) {
      const compareFields = previous.simple && !Object.keys(Object.prototype).length;
      if (compareFields ? sameFields(old, row) : isDeepStrictEqual(old, row)) {
        return { ...previous, privateRevision };
      }
      if (row.kind === 'work' && !row.loginState && old.state !== 'switching' && row.state !== 'switching' &&
          isDeepStrictEqual(identity(old), identity(row))) {
        const replacement = structuredClone(row);
        const simple = previous.simple && !!comparisonRows([replacement]);
        previous.rows[index] = replacement;
        return { id: randomUUID(), rows: previous.rows, simple, privateRevision, change: { baseId: previous.id, id: row.id, index } };
      }
    }
    return full();
  }
  // Live rows and their nested bindings can mutate in place. Always compare
  // the entire ordered list against our private copy before updating it.
  const { rows } = previous;
  // Count the private copy's fields as we compare them, without allocating
  // a second key array per row and binding. Its prototype must add no keys.
  const compareFields = previous.simple && !Object.keys(Object.prototype).length;
  let change: SessionCache['change'];
  for (let index = 0; index < sessions.length; index++) {
    const old = rows[index], row = sessions[index];
    if (compareFields ? sameFields(old, row) : isDeepStrictEqual(old, row)) continue;
    if (change || row.kind !== 'work' || row.loginState || old.state === 'switching' || row.state === 'switching' ||
        !isDeepStrictEqual(identity(old), identity(row))) return full();
    change = { baseId: previous.id, id: row.id, index };
  }
  if (!change) return privateRevision === previous.privateRevision ? previous : { ...previous, privateRevision };
  const replacement = structuredClone(sessions[change.index]);
  const simple = previous.simple && !!comparisonRows([replacement]);
  rows[change.index] = replacement;
  return { id: randomUUID(), rows, change, simple, privateRevision };
}

export class SessionSnapshots {
  private previous?: Revision;
  private broadcastId?: string;
  private references?: { ids: string[]; positions: number[] };

  project(state: AppState, sessions: ManagedSession[], reuse?: string, privateRevision?: symbol, privateEdit?: PrivateRowEdit): Pick<Snapshot, 'sessions' | 'sessionCache'> {
    if (sessions.length < 128) {
      this.references = undefined;
      this.previous = undefined;
      this.broadcastId = undefined;
      return { sessions };
    }
    // A command reply and its broadcast can arrive in either order. Both may
    // refer to the last revision, but the first broadcast always needs a full list.
    const current = revision(this.previous, sessions, privateRevision, privateEdit);
    // Only an unchanged list or one display-only edit keeps the same ordered rows.
    if (current.rows !== this.previous?.rows) this.references = undefined;
    this.previous = current;
    const base = reuse === 'broadcast' ? this.broadcastId : reuse;
    const change = current.change?.baseId === base ? current.change : undefined;
    if (reuse === 'broadcast') this.broadcastId = current.id;
    const sessionCache = { id: current.id, size: sessions.length, omitted: base === current.id || !!change, ...(change && { change }) };
    if (!sessionCache.omitted) return { sessions, sessionCache };
    // Keep every switch reference locally checkable at the IPC boundary.
    const ids = state.switchOperations?.flatMap(operation => operation.entries.map(entry => entry.sessionId));
    if (!ids?.length) return { sessionCache, sessions: change ? [sessions[change.index]] : [] };
    if (change) ids.push(change.id);
    // The revision has checked every row in order. Switch entries can change
    // independently, so reuse only positions for the same requested IDs.
    const cached = this.references;
    let positions: number[];
    if (cached && ids.length === cached.ids.length && ids.every((id, i) => id === cached.ids[i])) {
      positions = cached.positions;
    } else {
      const referenced = new Set(ids);
      positions = [];
      for (let i = 0; i < sessions.length; i++) {
        if (referenced.has(sessions[i].id)) positions.push(i);
      }
      this.references = { ids, positions };
    }
    return { sessionCache, sessions: positions.map(index => sessions[index]) };
  }
}
