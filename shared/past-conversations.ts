import * as z from 'zod';
import { conversationId } from './conversation-id';

export const pastConversationPage = 50;
export const pastConversationLimit = 1000;
export const pastFolderLength = 4096;

/** Negative before 1970, as for a file with such a date or a year that is still being typed. */
export const pastConversationTime = z.number().finite();

const conversation = z.object({
  provider: z.enum(['claude', 'codex']),
  nativeId: conversationId,
  /** The start of the first request, or null when it is too far into the file. */
  title: z.string().max(200).nullable(),
  /** Empty when the file names no folder that can exist. */
  cwd: z.string().max(pastFolderLength),
  modifiedAt: pastConversationTime,
  /** The accounts that read this conversation from their own or the shared folder. */
  accountIds: z.array(z.string().uuid()).min(1),
  /** The account of the last run that SwapDesk recorded. */
  lastAccountId: z.string().uuid().optional(),
  /** Codex started this conversation without the mark that connects it to work in the app. */
  unmarked: z.literal(true).optional(),
}).strict();
export type PastConversation = z.infer<typeof conversation>;

export const pastConversationsSchema = z.object({
  rows: z.array(conversation).max(pastConversationLimit),
  /** More conversations match than `rows` holds. */
  more: z.boolean(),
  /** The search has not looked at every conversation yet. The same request continues it. */
  searching: z.boolean(),
  checked: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  /** Folders and files that could not be read. */
  unreadable: z.number().int().nonnegative(),
}).strict();
export type PastConversations = z.infer<typeof pastConversationsSchema>;

export type PastConversationQuery = {
  text: string;
  provider?: 'claude' | 'codex';
  /** Limits of the last change, in milliseconds. */
  since?: number;
  until?: number;
  limit: number;
  /** Reads the folders again. A search that continues keeps the list it started with. */
  fresh?: true;
};
