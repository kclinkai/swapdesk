import * as z from 'zod';

// Models and effort levels belong to each CLI and change with its releases; keep any
// single-line value the CLI accepts instead of an app-side catalogue.
const model = z.string().trim().min(1).max(200).regex(/^[^\u0000-\u001f\u007f]+$/);
const effort = z.string().trim().min(1).max(40).regex(/^[^\s\u0000-\u001f\u007f]+$/);
export const cliValuesSchema = z.object({
  model: model.optional(), effort: effort.optional(), language: z.string().trim().min(1).max(80).optional(),
  promptCacheTtl: z.enum(['5m', '1h']).optional(), subagentPromptCacheTtl: z.enum(['5m', '1h']).optional(),
  maxThreads: z.number().int().min(1).max(256).optional(), maxDepth: z.number().int().min(1).max(16).optional(),
  defaultSubagentModel: model.optional(), defaultSubagentEffort: effort.optional(),
}).strict();
export type CliValues = z.infer<typeof cliValuesSchema>;
