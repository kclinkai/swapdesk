import * as z from 'zod';
import { cliValuesSchema } from './cli-values';

const unsupported = { claude: ['maxThreads', 'maxDepth', 'defaultSubagentModel', 'defaultSubagentEffort'], codex: ['language', 'promptCacheTtl', 'subagentPromptCacheTtl'] };
export const providerCliValuesSchema = z.object({ provider: z.enum(['claude', 'codex']), values: cliValuesSchema }).strict().superRefine(({ provider, values }, ctx) => {
  for (const key of unsupported[provider]) if (key in values) ctx.addIssue({ code: 'custom', path: ['values', key], message: '이 서비스에서 지원하지 않는 설정입니다.' });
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
}).strict().superRefine(({ defaults }, ctx) => {
  // A newer version can support the setting for this service too, so it is a field that this version does not know.
  for (const provider of ['claude', 'codex'] as const) {
    const keys = unsupported[provider].filter(key => key in defaults[provider]);
    if (keys.length) ctx.addIssue({ code: 'unrecognized_keys', keys, path: ['defaults', provider], input: defaults[provider] });
  }
});
export type CliSettingsState = z.infer<typeof cliSettingsSchema>;
// A missing value is not set. A null one can hold a credential, so it is only in the file.
const settingValues = z.array(z.object({ name: z.string(), value: z.string().nullable().optional() }).strict());
const settingsConflict = z.object({
  id: z.string(), provider: z.enum(['claude', 'codex']), file: z.string(), separable: z.boolean(),
  shared: settingValues, accounts: z.array(z.object({ id: z.string().uuid(), values: settingValues }).strict()),
}).strict();
export type SettingsConflict = z.infer<typeof settingsConflict>;
// The shared value, the value of one account, or the present value of each account as its exception.
export const settingsChoices = z.record(z.string(), z.union([z.literal('shared'), z.literal('each'), z.string().uuid()]));
export type SettingsChoices = z.infer<typeof settingsChoices>;
export const cliSettingsViewSchema = z.object({
  revision: z.number().int().nonnegative(), defaults: z.object({ claude: cliValuesSchema, codex: cliValuesSchema }).strict(),
  observations: cliObservations.optional(), conflicts: z.array(settingsConflict).optional(), conflictRevision: digest.optional(),
  accounts: z.array(z.object({
    id: z.string().uuid(), provider: z.enum(['claude', 'codex']), name: z.string(), owned: z.boolean(), shared: z.boolean().optional(),
    workspaceShared: z.boolean().optional(), workspaceError: z.string().optional(), permissionsLocal: z.boolean().optional(), hooksLocal: z.boolean().optional(), settingsLocal: z.array(z.string()).optional(),
    // `current` is what the account's file holds. `effective` is what it should hold.
    overrides: cliValuesSchema, effective: cliValuesSchema, current: cliValuesSchema.optional(), applied: z.boolean(), error: z.string().optional(),
  }).strict()).max(4096),
}).strict();
export type CliSettingsView = z.infer<typeof cliSettingsViewSchema>;
