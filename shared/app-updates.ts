import * as z from 'zod';
import type { AppUpdateView, UpdateBlocker, UpdateUnavailableReason } from './app-updates-copy';

export {
  initialAppUpdate,
  updateBlockerMessages,
  updateUnavailableMessages,
  type AppUpdateProgress,
  type AppUpdateStatus,
  type AppUpdateView,
  type UpdateBlocker,
  type UpdateUnavailableReason,
} from './app-updates-copy';

const updateBlockerSchema: z.ZodType<UpdateBlocker> = z.enum(['sessions', 'operations', 'recovery', 'recovery-checking', 'storage']);
const updateUnavailableSchema: z.ZodType<UpdateUnavailableReason> = z.enum(['development', 'unconfigured', 'unsigned', 'unsupported', 'invalid-config', 'verification-failed', 'verification-incomplete']);
export const appUpdateSchema: z.ZodType<AppUpdateView> = z.object({
  enabled: z.boolean(),
  unavailableReason: updateUnavailableSchema.nullable(),
  status: z.enum(['unavailable', 'idle', 'checking', 'current', 'available', 'downloading', 'ready', 'installing', 'error']),
  currentVersion: z.string().min(1).max(128),
  version: z.string().min(1).max(128).nullable(),
  artifactVersion: z.string().min(1).max(128).nullable(),
  notes: z.string().max(6000),
  checkedAt: z.number().finite().nonnegative().nullable(),
  progress: z.object({ percent: z.number().finite().min(0).max(100), transferred: z.number().finite().nonnegative(), total: z.number().finite().nonnegative(), bytesPerSecond: z.number().finite().nonnegative() }).strict().nullable(),
  error: z.string().max(4096).nullable(),
  blockers: z.array(updateBlockerSchema).max(4).refine(items => new Set(items).size === items.length),
  canInstall: z.boolean(),
}).strict().refine(value => value.enabled === (value.unavailableReason === null) && value.canInstall === (value.enabled && value.status === 'ready' && value.version !== null && value.artifactVersion === value.version && value.blockers.length === 0));
