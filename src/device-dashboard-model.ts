import { DEVICE_MAX_AGE, deviceIsCurrent, deviceUsageAt, deviceUsageStatus, groupDeviceAccounts, type DeviceAccountGroup, type DeviceAccountMember } from '../shared/device-usage';
import type { DeviceView } from '../shared/devices';
import { emailsHidden } from '../shared/email-display';
import { USAGE_MAX_AGE } from '../shared/usage-status';
import type { Account, AppState } from '../shared/types';
import { cachedCollator } from './i18n';

type DeviceProfileRow = { group: DeviceAccountGroup; member: DeviceAccountMember };
export type DeviceProfileGroup = { device: DeviceView; active: DeviceProfileRow[]; unselected: DeviceProfileRow[] };

type LocalAccounts=Account[]|ReadonlyMap<string,Account>;
export function localDeviceAccount(member:DeviceAccountMember,accounts:LocalAccounts):Account|undefined {
  if(!member.device.local||member.account.id.startsWith('launch:'))return undefined;
  const match=Array.isArray(accounts)?accounts.find(item=>item.id===member.account.id):accounts.get(member.account.id);
  return match&&match.provider===member.account.provider&&match.identity===member.account.identity&&match.email===member.account.email?match:undefined;
}

/**
 * While emails are hidden, different logins can look the same. The folder tells them apart. Another device does not
 * send its folders, so its logins show the end of their profile ID.
 */
export function deviceLoginHints(rows:readonly {key:string;text:string;member:DeviceAccountMember}[],accounts:LocalAccounts):ReadonlyMap<string,string> {
  const seen=new Map<string,number>();
  if(emailsHidden())for(const {text} of rows)seen.set(text,(seen.get(text)??0)+1);
  return new Map(rows.filter(({text})=>(seen.get(text)??0)>1).map(({key,member})=>
    [key,localDeviceAccount(member,accounts)?.directory.split('/').filter(Boolean).at(-1)??'#'+member.account.id.slice(-8)]));
}

export function deviceDashboardGroups(devices: DeviceView[], now: number, accounts: LocalAccounts, active: AppState['active'],orderByLogin=true): DeviceAccountGroup[] {
  const local=Array.isArray(accounts)?new Map(accounts.map(account=>[account.id,account])):accounts;
  const registered=(member:DeviceAccountMember)=>localDeviceAccount(member,local);
  return groupDeviceAccounts(devices, now,orderByLogin).map(group => ({
    ...group,
    localRegistered: group.members.some(member => !!registered(member)),
    members: group.members.map(member => {
      if (!member.device.local) return member;
      const account = registered(member);
      return { ...member, account: { ...member.account, selected: !!account && active[account.provider] === account.id } };
    }),
  }));
}

export function nextDeviceUpdate(devices:DeviceView[],now:number) {
  let next=Infinity;
  for(const device of devices){
    if(!device.online||device.fetchedAt===null)continue;
    if(device.fetchedAt>now+60000){next=Math.min(next,device.fetchedAt-60000);continue;}
    if(!deviceIsCurrent(device,now))continue;
    next=Math.min(next,device.fetchedAt+DEVICE_MAX_AGE);
    for(const account of device.data?.accounts??[]){
      const usageAt=deviceUsageAt(device,account);
      if(usageAt===null||deviceUsageStatus(device,account,now)!=='ready')continue;
      next=Math.min(next,usageAt+USAGE_MAX_AGE+1);
      for(const window of account.windows)if(window.resetsAt!==null&&window.resetsAt>now)next=Math.min(next,window.resetsAt);
    }
  }
  return next;
}

export function deviceProfileGroups(devices: DeviceView[], accounts: DeviceAccountGroup[], now: number): DeviceProfileGroup[] {
  const byName = cachedCollator({ numeric: true });
  const profiles = new Map(devices.map(device => [device.id, { device, active: [], unselected: [] } as DeviceProfileGroup]));
  for (const group of accounts) for (const member of group.members) {
    const device = profiles.get(member.device.id);
    if (!device) continue;
    const inUse = member.account.selected || deviceIsCurrent(member.device, now) && member.work.length > 0;
    device[inUse ? 'active' : 'unselected'].push({ group, member });
  }
  const sort = (a: DeviceProfileRow, b: DeviceProfileRow) => (a.member.account.provider === 'codex' ? 0 : 1) - (b.member.account.provider === 'codex' ? 0 : 1)
    || Number(b.member.account.selected) - Number(a.member.account.selected)
    || byName.compare(a.member.account.name,b.member.account.name) || a.member.account.id.localeCompare(b.member.account.id);
  return [...profiles.values()].map(device => ({ ...device, active: device.active.sort(sort), unselected: device.unselected.sort(sort) }));
}

export function deviceCreditSummary(member: DeviceAccountMember, now: number) {
  const credits = member.account.resetCredits;
  if (!credits || !deviceIsCurrent(member.device, now)) return null;
  const server = member.account.provider === 'claude' ? 0 : deviceUsageStatus(member.device, member.account, now) === 'ready' ? credits.serverCount : null;
  return { serverCount: server, manualCount: credits.manualCount };
}
