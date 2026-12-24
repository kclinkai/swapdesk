import { constants, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { displayPath } from '../shared/display-path';
import { pastFolderLength, type PastConversationQuery } from '../shared/past-conversations';
import type { Provider } from '../shared/types';
import { isUuid, recordedCodexBinding } from './codex-binding';
import { physicalRolloutId } from './codex-rollout';
import { safeError } from './runtime';
import { conversationLine, firstRequestBytes } from './session-activity';

export type ConversationRoot = { provider: Provider; directory: string };
type Head = { nativeId: string; title: string | null; cwd: string; originator?: string };
export type IndexedConversation = Head & { provider: Provider; root: number; path: string; modifiedAt: number };
/** `head` is null for a file that is no conversation of its own. */
type File = { root: number; path: string; modifiedAt: number; head?: Head | null };
type Search = Pick<PastConversationQuery, 'text' | 'provider' | 'since' | 'until'>;

const titleLength = 200;
const chunkBytes = 64 * 1024;
// Reads wait for the disk most of the time. More at once would hold up the other file work of the app.
const readers = 4;
const batchFiles = 16;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
// A longer one cannot be a folder. The user chooses the folder of a conversation without a known one.
const knownFolder = (cwd: string) => cwd.length <= pastFolderLength ? cwd : '';
const searchText = (value: string) => value.normalize('NFKC').toLowerCase();

function title(request: string) {
  const text = safeError(request).replace(/[\s\p{Cc}]+/gu, ' ').trim();
  // Never cut a character in half.
  return text.length > titleLength ? text.slice(0, titleLength - 1).replace(/[\uD800-\uDBFF]$/, '') + '…' : text;
}

/**
 * The conversations in the folders of the accounts, newest first. Opening it lists the folders. A title needs the
 * start of its file, so that is read only for the files a search reaches. Nothing here is written to disk.
 */
export class ConversationIndex {
  private readonly files: File[] = [];
  private readonly chunks = Array.from({ length: readers }, () => Buffer.allocUnsafe(chunkBytes));
  private search?: { key: string; position: number; found: IndexedConversation[]; seen: Set<string> };
  unreadable = 0;
  constructor(private readonly roots: ConversationRoot[], private readonly home: string) {
    for (const [index, root] of roots.entries()) this.list(index, root);
    this.files.sort((a, b) => b.modifiedAt - a.modifiedAt);
  }
  get total() { return this.files.length; }

  private list(root: number, { provider, directory }: ConversationRoot) {
    const top = join(directory, provider === 'claude' ? 'projects' : 'sessions'), folders = [top];
    while (folders.length) {
      const folder = folders.pop()!;
      try {
        // A link can lead out of the account folder. The checks before a resume refuse it too.
        if (realpathSync(folder) !== join(realpathSync(directory), folder.slice(directory.length))) { this.unreadable++; continue; }
        for (const entry of readdirSync(folder, { withFileTypes: true })) {
          const path = join(folder, entry.name);
          // Claude keeps other files, such as those of subagents, in a folder of the conversation.
          if (entry.isDirectory()) { if (provider === 'codex' || folder === top) folders.push(path); }
          else if (entry.isFile() && entry.name.endsWith('.jsonl') && (provider === 'claude' ? folder !== top && isUuid(entry.name.slice(0, -6)) : physicalRolloutId(entry.name))) {
            const stat = lstatSync(path, { throwIfNoEntry: false });
            if (stat?.isFile() && stat.size) this.files.push({ root, path, modifiedAt: stat.mtimeMs });
          }
        }
      } catch (error) { if (!missing(error)) this.unreadable++; }
    }
  }

  private async head({ root, path }: File, chunk: Buffer): Promise<Head | null> {
    const { provider } = this.roots[root];
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = await handle.stat();
      if (!stat.isFile()) return null;
      const head: Head = { nativeId: provider === 'claude' ? path.slice(-42, -6).toLowerCase() : '', title: null, cwd: '' };
      const end = Math.min(stat.size, firstRequestBytes);
      let position = 0, rest: Buffer = Buffer.alloc(0);
      while (position < end) {
        const { bytesRead } = await handle.read(chunk, 0, Math.min(chunkBytes, end - position), position);
        if (!bytesRead) break;
        position += bytesRead;
        const read = chunk.subarray(0, bytesRead), bytes = rest.length ? Buffer.concat([rest, read]) : read;
        let start = 0;
        for (let next = bytes.indexOf(10); next >= 0; next = bytes.indexOf(10, start)) {
          const line = bytes.subarray(start, next + 1); start = next + 1;
          if (provider === 'codex' && !head.nativeId) {
            const { type, payload } = JSON.parse(line.toString('utf8'));
            // Codex keeps the conversations of its agents and of `codex exec` here too, which no terminal has open.
            if (type !== 'session_meta' || !isUuid(payload?.id) || typeof payload.cwd !== 'string' || !['cli', 'vscode'].includes(payload.source)) return null;
            head.nativeId = payload.id.toLowerCase(); head.cwd = knownFolder(payload.cwd);
            if (payload.source === 'cli' && recordedCodexBinding(payload.originator)) head.originator = payload.originator;
            continue;
          }
          // A conversation without a known request still has a folder.
          const folder = provider === 'claude' && !head.cwd && line.includes('"cwd"');
          // Most other lines hold long output, which is not worth parsing.
          if (!folder && !(provider === 'claude' ? line.includes('"user"') : line.includes('user_message') || line.includes('UserMessage'))) continue;
          const { request, cwd } = conversationLine(provider, line.toString('utf8'));
          if (folder && cwd) head.cwd = knownFolder(cwd);
          if (request === undefined) continue;
          return { ...head, title: title(request) };
        }
        rest = Buffer.from(bytes.subarray(start));
      }
      // The first request of a long file can come later. A short one without any was never used.
      return stat.size > firstRequestBytes && head.nativeId ? head : null;
    } catch (error) {
      // The CLI can delete a file at any time. Resuming a damaged one would be refused.
      if (!missing(error)) this.unreadable++;
      return null;
    } finally { await handle?.close(); }
  }

  private async load(files: File[]) {
    const waiting = files.filter(file => file.head === undefined);
    await Promise.all(this.chunks.map(async chunk => {
      for (let file = waiting.shift(); file; file = waiting.shift()) file.head = await this.head(file, chunk);
    }));
  }
  private row(file: File): IndexedConversation | undefined {
    return file.head ? { ...file.head, provider: this.roots[file.root].provider, root: file.root, path: file.path, modifiedAt: file.modifiedAt } : undefined;
  }

  /** Looks for `limit` conversations until the time is up. Asking for the same again continues. */
  async find({ text, provider, since = -Infinity, until = Infinity }: Search, limit: number, budget = 150) {
    const key = JSON.stringify([text, provider, since, until]), words = searchText(text).split(/\s+/).filter(Boolean);
    if (this.search?.key !== key) this.search = { key, position: 0, found: [], seen: new Set() };
    const search = this.search, deadline = performance.now() + budget;
    // One more than asked for tells whether the list goes on.
    while (search.found.length <= limit && search.position < this.files.length && performance.now() < deadline) {
      const batch: File[] = [];
      while (batch.length < batchFiles && search.position < this.files.length) {
        const file = this.files[search.position++];
        if (file.modifiedAt >= since && file.modifiedAt < until && (!provider || this.roots[file.root].provider === provider)) batch.push(file);
      }
      await this.load(batch);
      for (const file of batch) {
        const row = this.row(file), id = row && `${row.root}:${row.nativeId}`;
        // After going back to an earlier request Codex continues a conversation in another file. The newest one comes first.
        if (!row || search.seen.has(id!)) continue;
        search.seen.add(id!);
        const content = words.length ? searchText(`${row.title ?? ''} ${row.cwd} ${displayPath(row.cwd, this.home)}`) : '';
        // Every ID holds almost any short number, so only its beginning counts.
        if (words.every(word => content.includes(word) || word.length >= 8 && row.nativeId.startsWith(word))) search.found.push(row);
      }
    }
    const more = search.found.length > limit;
    return { rows: search.found.slice(0, limit), more, searching: !more && search.position < this.files.length, checked: search.position };
  }

  /** The newest file of one conversation in the folder of an account. */
  async locate(root: number, nativeId: string) {
    const files = this.files.filter(file => file.root === root);
    // The name of the first file has the ID. Codex names the conversation of a later file inside it and in its name.
    for (const candidates of [files.filter(file => file.path.includes(nativeId)), files])
      for (let start = 0; start < candidates.length; start += batchFiles) {
        const batch = candidates.slice(start, start + batchFiles);
        await this.load(batch);
        const found = batch.map(file => this.row(file)).find(row => row?.nativeId === nativeId);
        if (found) return found;
      }
  }
}
