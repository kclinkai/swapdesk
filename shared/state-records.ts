import * as z from 'zod';

/** Records next to state.json that this app can start over after damage, in the order to do so. */
export const stateRecords = ['profile-roots.json', 'cli-settings.json', 'shared-profile-settings.json', 'shared-claude-preferences.json', 'codex-goals.sqlite', 'terminal.json', 'usage.sqlite'] as const;
export const stateRecordSchema = z.enum(stateRecords);
export type StateRecord = z.infer<typeof stateRecordSchema>;
/** Only a damaged record can be started over. A newer one needs an update, and an unreadable one can still be intact. */
export const recordProblemSchema = z.object({ record: stateRecordSchema, problem: z.enum(['damaged', 'newer', 'unreadable']) }).strict();
export type RecordProblem = z.infer<typeof recordProblemSchema>;
/** Accounts whose folder could not be checked while the record was started over. */
export const rebuildReportSchema = z.object({ unconfirmed: z.array(z.string()) }).strict();
export type RebuildReport = z.infer<typeof rebuildReportSchema>;
