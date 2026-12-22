import * as z from 'zod';

const text = z.string().min(1).max(256).optional();
/** What the user needs to recognize one of two copies. `at` is the last record of a conversation, or the last edit of another file. */
const workspaceCopySchema = z.object({ at: z.number().int().nonnegative(), request: text, reply: text }).strict();
export const workspaceCopySidesSchema = z.object({ original: workspaceCopySchema, shared: workspaceCopySchema.optional() }).strict();
export type WorkspaceCopy = z.infer<typeof workspaceCopySchema>;
