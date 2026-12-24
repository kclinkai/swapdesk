import * as z from 'zod';

/** The ID that the CLI gave a conversation. Claude takes any of this shape (`--session-id`), so its version and variant stay unchecked. */
export const conversationId = z.guid();
