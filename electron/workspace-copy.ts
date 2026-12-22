import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import type { WorkspaceCopy } from '../shared/workspace-copy';
import type { FileReference } from './file-publication';
import { safeError } from './runtime';

const firstRead = 256 * 1024, readLimit = 16 * 1024 * 1024, textLimit = 160;
// Rows that the CLI writes in the user's name.
const note = /^(?:<(?:command|local-command|bash|task|system)-|\[Request interrupted by user)/;

function plain(content: unknown) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.some(part => part?.type === 'tool_result')) return '';
  return content.flatMap(part => typeof part?.text === 'string' ? [part.text] : []).join(' ');
}
function message(row: any): { side: 'request' | 'reply'; text: string } | undefined {
  if (row.type === 'assistant' && !row.isSidechain) return { side: 'reply', text: plain(row.message?.content) };
  if (row.type === 'user') {
    if (row.isMeta || row.isSidechain || row.isCompactSummary || typeof row.rowSource === 'string' && row.turnOrigin === undefined) return;
    const text = plain(row.message?.content);
    return note.test(text) ? undefined : { side: 'request', text };
  }
  if (row.type !== 'event_msg') return;
  const { type, message, item } = row.payload ?? {};
  if (type === 'user_message' || type === 'agent_message') return { side: type === 'user_message' ? 'request' : 'reply', text: plain(message) };
  if (type === 'item_completed' && (item?.type === 'UserMessage' || item?.type === 'AgentMessage')) return { side: item.type === 'UserMessage' ? 'request' : 'reply', text: plain(item.content) };
}
function shortened(text: string) {
  const line = safeError(text.replace(/\s+/g, ' ').trim());
  return line.length > textLimit ? line.slice(0, textLimit - 1) + '…' : line;
}

/** Reads a conversation from its end, because only its last messages tell two versions apart. */
export function describeCopy(file: FileReference, transcript: boolean): WorkspaceCopy {
  const fd = openSync(join(file.root.path, file.relative), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const { size, mtimeMs } = fstatSync(fd), edited = Math.max(0, Math.round(mtimeMs));
    if (!transcript) return { at: edited };
    for (let length = Math.min(firstRead, size);; length = Math.min(length * 8, readLimit, size)) {
      const bytes = Buffer.alloc(length), read = readSync(fd, bytes, 0, length, size - length);
      const lines = bytes.toString('utf8', 0, read).split('\n'), found: Partial<WorkspaceCopy> = {};
      if (length < size) lines.shift();
      for (const line of lines.reverse()) {
        let row: any;
        // The last line can still be unfinished, and a damaged one has no message to show.
        try { row = JSON.parse(line); } catch { continue; }
        if (!row || typeof row !== 'object') continue;
        const at = Date.parse(row.timestamp);
        if (found.at === undefined && at >= 0) found.at = at;
        const last = message(row);
        if (last && !found[last.side]) { const text = shortened(last.text); if (text) found[last.side] = text; }
        if (found.at !== undefined && found.request && found.reply) break;
      }
      if (found.request && found.reply || length === Math.min(readLimit, size)) return { at: edited, ...found };
    }
  } finally { closeSync(fd); }
}
