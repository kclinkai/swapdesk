import type { DeviceAccount, DeviceView, DeviceWork } from './devices';
import { quotaWindows } from './usage-windows';
import { currentWindows, USAGE_CLOCK_SKEW, USAGE_MAX_AGE, type UsageStatus } from './usage-status';

export type DeviceQuota = { usageAt: number | null; usageStatus: UsageStatus; windows: DeviceAccount['windows']; notOffered?: DeviceAccount['notOffered'] };
export type DeviceAccountMember = { device: DeviceView; account: DeviceAccount; work: DeviceWork[]; profileQuota?: DeviceQuota };
export type DeviceAccountGroup = DeviceQuota & { key: string; account: DeviceAccount; localRegistered: boolean; members: DeviceAccountMember[] };
export const DEVICE_MAX_AGE = 30_000;
export const deviceIsCurrent = (device: DeviceView, now: number) => device.online && device.fetchedAt !== null && device.fetchedAt > now - DEVICE_MAX_AGE && device.fetchedAt <= now + 60_000;
/**
 * When the usage was read, as a time of this Mac. The clock of the other Mac can differ, so only the age at its answer counts.
 * A read later than the answer has no known age, because that clock changed in between.
 */
export function deviceUsageAt(device: DeviceView, account: DeviceAccount) {
  if (account.usageAt === null || device.fetchedAt === null || !device.data || account.usageAt > device.data.at + USAGE_CLOCK_SKEW) return null;
  return device.fetchedAt - Math.max(0, device.data.at - account.usageAt);
}
export function deviceUsageStatus(device: DeviceView, account: DeviceAccount, now: number): UsageStatus {
  const usageAt = deviceUsageAt(device, account);
  // An account that was never signed in has no failure to report. A CLI that runs without its profile is only unknown.
  const signedOut = account.auth === 'signed-out' || account.auth === 'unknown' && account.usageStatus === 'unknown' && !account.id.startsWith('launch:');
  return signedOut ? 'signed-out' : account.usageStatus !== 'ready' ? account.usageStatus ?? 'unknown'
    : !deviceIsCurrent(device, now) || usageAt === null || now - usageAt > USAGE_MAX_AGE ? 'stale' : 'ready';
}
// A verified provider ID wins. Email fallback is merged only when it is unambiguous.
export function groupDeviceAccounts(devices: DeviceView[], now = Date.now(), orderByLogin=true): DeviceAccountGroup[] {
  const ids = new Map<string, Set<string>>();
  const stable = (a: DeviceAccount) => a.identity && a.identity.toLowerCase() !== a.email?.toLowerCase() ? a.identity : null;
  for (const d of devices) for (const a of d.data?.accounts ?? []) {
    const identity=stable(a);
    if (a.email && identity) { const key = `${a.provider}:${a.email.toLowerCase()}`; const values = ids.get(key) ?? new Set(); values.add(identity); ids.set(key, values); }
  }
  const loginKey = (device: DeviceView, account: DeviceAccount) => {
    const emailKey = account.email ? `${account.provider}:${account.email.toLowerCase()}` : null;
    const known = emailKey ? ids.get(emailKey) : undefined;
    const identity = stable(account) ?? (known?.size === 1 ? [...known][0] : null);
    return identity ? `${account.provider}:id:${identity}` : emailKey && !known?.size ? emailKey : `${device.id}:${account.id}`;
  };
  // Older versions and CLIs send no Claude organization. The email stays enough until two organizations use it.
  const organizations = new Map<string, Set<string>>();
  for (const device of devices) for (const account of device.data?.accounts ?? []) if (account.provider === 'claude' && account.workspaceKey) {
    const login = loginKey(device, account), keys = organizations.get(login) ?? new Set();
    keys.add(account.workspaceKey); organizations.set(login, keys);
  }
  const groups = new Map<string, DeviceAccountGroup>();
  for (const device of devices) {
    const workIndex = new Map<string, DeviceWork[]>();
    const workKey = (id:string,item: Pick<DeviceWork, 'provider' | 'identity' | 'email'>) => JSON.stringify([id, item.provider, item.identity, item.email]);
    for (const work of device.data?.work ?? []) { const key = workKey(work.accountId,work), entries = workIndex.get(key) ?? []; entries.push(work); workIndex.set(key, entries); }
    for (const account of device.data?.accounts ?? []) {
      const login = loginKey(device, account);
      const separated = account.provider === 'codex' ? account.workspaceKey
        : (organizations.get(login)?.size ?? 0) > 1 && (account.workspaceKey ?? `${device.id}:${account.id}`);
      const key = separated ? JSON.stringify([login, separated]) : login;
      const group = groups.get(key) ?? { key, account, usageAt: null, usageStatus: 'unknown', localRegistered: false, windows: [], members: [] };
      group.localRegistered ||= device.local && !account.id.startsWith('launch:');
      if (!group.account.email && account.email) group.account = account;
      group.members.push({ device, account, work: workIndex.size?workIndex.get(workKey(account.id,account))??[]:[] });
      groups.set(key, group);
    }
  }
  const result=[...groups.values()];
  for (const group of result) {
    // Keep the login summary, but a matching login alone cannot establish a shared Codex workspace.
    const separate = group.members.length > 1 && group.account.provider === 'codex' && !group.account.workspaceKey;
    let hasQuota = false;
    for (const member of group.members) {
      const { device, account } = member;
      const status = deviceUsageStatus(device, account, now), usageAt = deviceUsageAt(device, account);
      const windows = status === 'ready' ? currentWindows(account.windows, now) : [];
      if (separate) member.profileQuota = { usageStatus: status, usageAt: status === 'ready' ? usageAt : null, windows, notOffered: account.notOffered };
      if (status === 'ready' && usageAt !== null) {
        const usable = quotaWindows(account.provider, windows).length > 0;
        if (usable && !hasQuota || usable === hasQuota && (group.usageAt === null || usageAt > group.usageAt)) {
          group.usageAt = usageAt;
          group.windows = windows; group.notOffered = account.notOffered;
          group.usageStatus = 'ready';
          hasQuota = usable;
        }
      } else if (group.usageStatus !== 'ready' && (status === 'rate-limited' || group.usageStatus === 'unknown')) {
        group.usageStatus = status;
      }
    }
  }
  if(!orderByLogin)return result;
  return result.sort((a, b) => (a.account.email ?? a.account.name).localeCompare(b.account.email ?? b.account.name) || a.account.provider.localeCompare(b.account.provider));
}
