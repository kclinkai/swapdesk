import * as z from 'zod';

export const DEVICE_LIMITS = { text: 256, windows: 32, accounts: 500, work: 1000 } as const;
export const DEVICE_MAX_BODY_BYTES = 2 * 1024 * 1024;
export const deviceJsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
const text = z.string().max(DEVICE_LIMITS.text);
const time = z.number().finite().nonnegative().max(8_640_000_000_000_000);
export const deviceAccountSchema = z.object({
  id: text, provider: z.enum(['claude', 'codex']), name: text,
  email: text.nullable(), identity: text.nullable(), workspaceKey:z.string().regex(/^[a-f0-9]{64}$/).optional(),
  auth: z.enum(['unknown', 'connected', 'signed-out', 'error']), selected: z.boolean(),
  usageAt: time.nullable(), windows: z.array(z.object({ key: text, label: text, usedPercent: z.number().finite().min(0).max(100), resetsAt: time.nullable() }).strict()).max(DEVICE_LIMITS.windows),
  usageStatus: z.enum(['ready', 'rate-limited', 'failed', 'stale', 'unknown']).optional(),
  notOffered: z.array(z.enum(['short', 'weekly', 'fable'])).max(3).optional(),
  resetCredits: z.object({ serverCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(), manualCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) }).strict().optional(),
}).strict();
export const deviceWorkSchema = z.object({
  id: text, accountId: text, provider: z.enum(['claude', 'codex']),
  email: text.nullable(), identity: text.nullable(), name: text,
  project: text, startedAt: time, state: z.enum(['running', 'unknown']),
}).strict();
export const deviceWireSchema = z.object({
  version: z.literal(1), id: z.string().uuid(), name: z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f\x7f]+$/), at: time,
  observation: z.enum(['complete', 'partial', 'unavailable']).optional(),
  accounts: z.array(deviceAccountSchema).max(DEVICE_LIMITS.accounts), work: z.array(deviceWorkSchema).max(DEVICE_LIMITS.work),
}).strict();
export type DeviceObservation = NonNullable<z.infer<typeof deviceWireSchema>['observation']>;
export type DeviceAccount = z.infer<typeof deviceAccountSchema>;
export type DeviceWork = z.infer<typeof deviceWorkSchema>;
export type DeviceWire = z.infer<typeof deviceWireSchema>;
export class DeviceExportError extends Error {
  constructor(readonly reason: 'invalid' | 'too-large' | 'window-limit' = 'invalid', cause?: unknown) {
    super(reason === 'window-limit' ? `사용 구간이 계정당 ${DEVICE_LIMITS.windows}개를 넘어 이 기기의 현황을 공유할 수 없습니다. 로컬 계정은 계속 사용할 수 있습니다.`
      : reason === 'too-large' ? '기기 공유 데이터가 2MiB 전송 상한을 넘었습니다. 공유할 데이터가 줄어들면 자동으로 복구됩니다. 로컬 계정은 계속 사용할 수 있습니다.'
      : '이 기기의 데이터를 공유할 수 없습니다. 공유 형식의 지원 범위를 넘었거나 상태를 확인할 수 없습니다. 로컬 계정은 계속 사용할 수 있습니다.', { cause });
  }
}
export function parseDeviceExport(value: unknown): DeviceWire {
  const result = deviceWireSchema.safeParse(value);
  if (!result.success) {
    const overflow = result.error.issues.every(issue => issue.code === 'too_big' && issue.path.length === 3
      && issue.path[0] === 'accounts' && issue.path[2] === 'windows');
    const [issue] = result.error.issues;
    throw overflow ? new DeviceExportError('window-limit') : new DeviceExportError('invalid', new Error(`${issue.path.join('.')} ${issue.code}`.trim()));
  }
  if (deviceJsonBytes({ version: 2, local: result.data, relayed: [] }) > DEVICE_MAX_BODY_BYTES) throw new DeviceExportError('too-large');
  return result.data;
}
export const deviceRelaySchema = z.object({ data: deviceWireSchema, path: z.array(z.string().uuid()).min(1).max(32), ageMs: time, online: z.boolean() }).strict().refine(v => v.path[0] === v.data.id && new Set(v.path).size === v.path.length);
export const deviceGroupSchema = z.object({ version: z.literal(2), local: deviceWireSchema, relayed: z.array(deviceRelaySchema).max(127) }).strict();
export const deviceCacheSchema = z.object({ version: z.literal(1), epoch: z.string().uuid(), peers: z.array(z.object({ id: z.string().uuid(), name: text, fetchedAt: time.nullable(), data: deviceWireSchema.optional(), relayed: z.array(deviceRelaySchema).max(127).optional() }).strict()).max(32) }).strict();
export type DeviceView = { id: string; name: string; local: boolean; online: boolean; fetchedAt: number | null; error?: string; data?: DeviceWire; via?: string };
export type DevicesSnapshot = {
  configStatus: 'ready' | 'invalid';
  enabled: boolean; id: string; name: string; address: string; port: number; addresses: string[];
  listening: boolean; error?: string; omittedRoutes?: number; pendingPair?: { attempt:string; requiresPairing:boolean; address: string; port: number; expiresAt: number | null };
  pairing: { code: string; expiresAt: number } | null;
  /** Failed attempts used up the last code. */
  pairingBlocked?: true;
  peers: { id: string; name: string; address: string; port: number; group?: boolean; requiresPairing?: boolean }[];
  viewers: { id: string; name: string; createdAt: number; requiresPairing?: boolean }[];
  devices: DeviceView[];
};
