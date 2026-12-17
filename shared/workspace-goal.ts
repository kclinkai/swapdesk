import * as z from 'zod';

export const workspaceGoalStatuses = ['active', 'paused', 'blocked', 'usage_limited', 'budget_limited', 'complete'] as const;
const path = z.string().min(1).max(4096);
const count = z.string().regex(/^(?:0|[1-9][0-9]{0,18})$/);
const workspaceGoalViewSchema = z.discriminatedUnion('status', [
  z.object({ path, status: z.null() }).strict(),
  z.object({
    path, status: z.enum(workspaceGoalStatuses), objective: z.string().max(512),
    tokensUsed: count, tokenBudget: count.nullable(), timeUsedSeconds: count, updatedAt: count, deferred: z.boolean(),
  }).strict(),
]);
export const workspaceGoalSidesSchema = z.object({ original: workspaceGoalViewSchema, shared: workspaceGoalViewSchema }).strict();
export type WorkspaceGoalView = z.infer<typeof workspaceGoalViewSchema>;
