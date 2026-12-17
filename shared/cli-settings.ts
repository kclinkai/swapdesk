import * as z from 'zod';
import { cliValuesSchema } from './cli-values';

export const providerCliValuesSchema = z.object({ provider: z.enum(['claude', 'codex']), values: cliValuesSchema }).strict().superRefine(({ provider, values }, ctx) => {
  const forbidden = provider === 'claude' ? ['maxThreads', 'maxDepth', 'defaultSubagentModel', 'defaultSubagentEffort'] : ['language', 'promptCacheTtl', 'subagentPromptCacheTtl'];
  for (const key of forbidden) if (key in values) ctx.addIssue({ code: 'custom', path: ['values', key], message: '이 서비스에서 지원하지 않는 설정입니다.' });
});
const perAccount = z.object({ provider: z.enum(['claude', 'codex']), values: cliValuesSchema, originals: cliValuesSchema }).strict();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const cliObservations = z.record(z.string().uuid(), digest);
export const cliSettingsSchema = z.object({
  version: z.literal(1), revision: z.number().int().nonnegative(),
  defaults: z.object({ claude: cliValuesSchema, codex: cliValuesSchema }).strict(),
  overrides: z.record(z.string().uuid(), cliValuesSchema), applied: z.record(z.string().uuid(), perAccount),
  pending: z.record(z.string().uuid(), perAccount.extend({ before: digest.nullable(), after: digest })).optional(),
  sharedProviders: z.array(z.enum(['claude', 'codex'])).optional(),
  sharedNative: z.array(z.string().uuid()).optional(), explicitOverrides: z.array(z.string().uuid()).optional(),
}).strict();
export type CliSettingsState = z.infer<typeof cliSettingsSchema>;
export const cliSettingsViewSchema = z.object({
  revision: z.number().int().nonnegative(), defaults: z.object({ claude: cliValuesSchema, codex: cliValuesSchema }).strict(),
  observations: cliObservations.optional(),
  accounts: z.array(z.object({
    id: z.string().uuid(), provider: z.enum(['claude', 'codex']), name: z.string(), owned: z.boolean(), shared: z.boolean().optional(),
    workspaceShared: z.boolean().optional(), workspaceError: z.string().optional(), permissionsLocal: z.boolean().optional(),
    overrides: cliValuesSchema, effective: cliValuesSchema, applied: z.boolean(), error: z.string().optional(),
  }).strict()).max(4096),
}).strict();
export type CliSettingsView = z.infer<typeof cliSettingsViewSchema>;
