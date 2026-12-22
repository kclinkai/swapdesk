import type { DatabaseSync } from 'node:sqlite';
import type { UsageEvent } from '../shared/analytics';

// The event tables exactly as version 6 (0.3.31) created them.
const schema = `CREATE TABLE events(id TEXT NOT NULL,at INTEGER NOT NULL,provider TEXT NOT NULL,account TEXT,project TEXT NOT NULL,work TEXT,model TEXT,origin TEXT NOT NULL,data TEXT NOT NULL,remote INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(id,origin));
  CREATE TABLE peer_retired(id TEXT NOT NULL,origin TEXT NOT NULL,PRIMARY KEY(id,origin)) WITHOUT ROWID;
  CREATE TABLE peer_scan(device TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(device,id));
  CREATE TABLE reconcile_queue(id TEXT PRIMARY KEY);
  CREATE TABLE correction_before(kind TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(kind,id));
  CREATE TABLE transcript_projects(id TEXT PRIMARY KEY,project_id TEXT NOT NULL,project TEXT NOT NULL) WITHOUT ROWID;
  CREATE TABLE usage_conflicts(id TEXT PRIMARY KEY,cache INTEGER NOT NULL,model INTEGER NOT NULL) WITHOUT ROWID;`;
const indexes = `CREATE INDEX events_time ON events(at,id);
  CREATE INDEX events_work ON events(work,at);
  CREATE UNIQUE INDEX events_local ON events(id) WHERE remote=0;
  CREATE INDEX events_page ON events(id,at) WHERE remote=0;
  CREATE INDEX events_peer_time ON events(origin,at,id) WHERE remote=1;
  CREATE INDEX events_execution ON events(provider,lower(coalesce(data->>'parentNativeId',data->>'nativeId')),at) WHERE remote=0;
  CREATE INDEX events_provider_time ON events(provider,at);
  CREATE INDEX events_account_time ON events(account,at);`;
const current = ['events', 'peer_retired', 'peer_scan', 'reconcile_queue', 'correction_before', 'usage_conflicts'];
const id = `lower(hex(e.id))`, joined = `events_v7 e JOIN event_scopes s ON s.id=e.scope`;
const request = `CASE substr(e.request,1,1) WHEN ':' THEN strftime('%Y-%m-%dT%H:%M:%S',e.at/1000,'unixepoch')||printf('.%03dZ',e.at%1000)||e.request
  WHEN '=' THEN substr(e.request,2) ELSE e.request END`;
const context = `CASE WHEN e.context IS NULL THEN e.input+e.cache_read+e.cache_write+e.cache_write_5m+e.cache_write_1h+e.cache_write_unknown WHEN e.context>=0 THEN e.context END`;
const data = `json_object('id',${id},'origin',s.origin,'provider',s.provider,'nativeId',s.native,'parentNativeId',s.parent,'requestId',${request},'at',e.at,
  'model',s.model,'accountId',s.account,'accountName',s.account_name,'projectId',s.project,'project',s.project_name,'workId',s.work,'executionId',s.execution,
  'input',e.input,'output',e.output,'cacheRead',e.cache_read,'cacheWrite',e.cache_write,'cacheWrite5m',e.cache_write_5m,'cacheWrite1h',e.cache_write_1h,
  'cacheWriteUnknown',e.cache_write_unknown,'contextTokens',${context},'attribution',s.attribution)`;

/** Stores the events of a current ledger again as an earlier version did. The caller keeps the connection open. */
export function storeAsLegacy(db: DatabaseSync, version: 4 | 6) {
  if (Number(db.prepare('SELECT count(*) AS n FROM event_corrections').get()!.n)) throw new Error('Corrections are not converted.');
  db.exec(`BEGIN IMMEDIATE; ${current.map(name => `ALTER TABLE ${name} RENAME TO ${name}_v7;`).join('')} ${schema}
    INSERT INTO events SELECT ${id},e.at,s.provider,s.account,s.project,s.work,s.model,s.origin,${data},s.remote FROM ${joined} ORDER BY e.n;
    INSERT INTO transcript_projects SELECT ${id},s.transcript,s.transcript_name FROM ${joined} WHERE s.transcript IS NOT NULL;
    INSERT INTO reconcile_queue SELECT ${id} FROM ${joined} JOIN reconcile_queue_v7 q ON q.event=e.n;
    INSERT INTO usage_conflicts SELECT ${id},q.cache,q.model FROM ${joined} JOIN usage_conflicts_v7 q ON q.event=e.n;
    INSERT INTO peer_retired SELECT ${id},s.origin FROM ${joined} JOIN peer_retired_v7 q ON q.event=e.n;
    INSERT INTO peer_scan SELECT q.device,${id} FROM ${joined} JOIN peer_scan_v7 q ON q.event=e.n;
    INSERT INTO correction_before SELECT kind,id,data FROM correction_before_v7;
    ${current.map(name => `DROP TABLE ${name}_v7;`).join('')} DROP TABLE event_corrections; DROP TABLE event_scopes;`);
  if (version === 6) db.exec(`${indexes} PRAGMA user_version=6; COMMIT;`);
  // Version 4 knew one origin per request and had no evidence tables yet.
  else db.exec(`CREATE TABLE legacy(id TEXT PRIMARY KEY,at INTEGER NOT NULL,provider TEXT NOT NULL,account TEXT,project TEXT NOT NULL,work TEXT,model TEXT,origin TEXT NOT NULL,data TEXT NOT NULL,remote INTEGER NOT NULL DEFAULT 0);
    INSERT INTO legacy SELECT * FROM events; DROP TABLE events; ALTER TABLE legacy RENAME TO events;
    CREATE INDEX events_time ON events(at); CREATE INDEX events_work ON events(work,at);
    ALTER TABLE peer_retired RENAME TO retired; CREATE TABLE peer_retired(id TEXT PRIMARY KEY); INSERT INTO peer_retired SELECT id FROM retired; DROP TABLE retired;
    DROP TABLE transcript_projects; DROP TABLE usage_conflicts; DROP TABLE source_changes; PRAGMA user_version=4; COMMIT;`);
}

/** Every stored event in either layout, read without the ledger's own conversion. */
export function eventRows(db: DatabaseSync): Array<UsageEvent & { remote: number }> {
  const legacy = db.prepare('PRAGMA table_info(events)').all().some(column => column.name === 'data');
  const rows = db.prepare(legacy ? 'SELECT data,remote FROM events ORDER BY id,origin'
    : `SELECT ${data} AS data,s.remote FROM events e JOIN event_scopes s ON s.id=e.scope ORDER BY e.id,s.origin`).all();
  return rows.map(row => ({ ...JSON.parse(String(row.data)), remote: row.remote }));
}

export function retiredOrigins(db: DatabaseSync, id: string) {
  return db.prepare(`SELECT s.origin FROM peer_retired r JOIN events e ON e.n=r.event JOIN event_scopes s ON s.id=e.scope WHERE e.id=unhex(?)`).all(id).map(row => row.origin);
}
