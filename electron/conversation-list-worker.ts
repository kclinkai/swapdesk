import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { ConversationIndex } from './conversation-index';
import type { ConversationListReply, ConversationListRequest, ConversationListWorkerData } from './conversation-list';
import { errorMessage } from './system-error';

const port = parentPort!, { ledger, home } = workerData as ConversationListWorkerData;
let index: ConversationIndex | undefined;

/** The account of the last run of each conversation that the usage ledger knows. */
function lastAccounts(conversations: string[]) {
  const accounts = new Map<string, string>();
  if (!conversations.length || !existsSync(ledger)) return accounts;
  const db = new DatabaseSync(ledger, { readOnly: true });
  try {
    // The collector writes here at the same time.
    db.exec('PRAGMA busy_timeout=500; PRAGMA trusted_schema=OFF');
    const last = db.prepare('SELECT account FROM executions WHERE lower(native)=? ORDER BY started DESC LIMIT 1');
    for (const id of conversations) { const account = last.get(id)?.account; if (typeof account === 'string') accounts.set(id, account); }
  } finally { db.close(); }
  return accounts;
}

async function answer(request: ConversationListRequest): Promise<ConversationListReply> {
  if (request.fresh || !index) index = new ConversationIndex(request.roots, home);
  if (!request.query) return { found: await index.locate(request.root, request.nativeId) };
  const result = await index.find(request.query, request.query.limit);
  let accounts = new Map<string, string>(), ledgerError: string | undefined;
  // Without the ledger the list still opens conversations, and each row says that its account is unknown.
  try { accounts = lastAccounts(result.rows.map(row => row.nativeId)); } catch (error) { ledgerError = errorMessage(error); }
  return { page: { ...result, rows: result.rows.map(row => ({ ...row, lastAccountId: accounts.get(row.nativeId) })), total: index.total, unreadable: index.unreadable }, ledgerError };
}

// Each search takes a short turn, so a later one never waits for the whole list.
let turn = Promise.resolve();
port.on('message', (request: ConversationListRequest & { id: number }) => {
  turn = turn.then(async () => {
    try { port.postMessage({ id: request.id, reply: await answer(request) }); }
    catch (error) { port.postMessage({ id: request.id, error: errorMessage(error) }); }
  });
});
