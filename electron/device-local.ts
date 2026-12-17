import { basename } from 'node:path';
import { createHash } from 'node:crypto';
import type { AppState } from '../shared/types';
import { parseDeviceExport, type DeviceAccount, type DeviceWork, type DeviceWire, type DeviceObservation } from '../shared/devices';
import { currentWindows } from '../shared/usage-status';
import { resetCredits } from '../shared/reset-credits';

export function localDeviceData(state: AppState, external: DeviceWork[], id: string, name: string, observation: DeviceObservation = 'complete'): DeviceWire {
  return parseDeviceExport(localDevicePayload(state, external, id, name, observation));
}

// DeviceService validates this projection at export. Never spread accounts, settings, sessions, or errors onto the wire.
export function localDevicePayload(state: Pick<AppState, 'accounts' | 'active' | 'settings' | 'sessions'>, external: DeviceWork[], id: string, name: string, observation: DeviceObservation = 'complete'): DeviceWire {
  const now = Date.now();
  const accounts: DeviceAccount[] = state.accounts.map(a => {
    const {serverCount,manualCount,status:readback}=resetCredits(a,now);
    const status=a.provider==='claude'&&!state.settings.claudeUsageEnabled?'unknown':readback;
    const workspace=a.provider==='codex'?a.usage.codexAccess?.accountId:null;
    return { id:a.id, provider:a.provider, name:a.name, email:a.email, identity:a.identity, auth:a.auth,
      ...(workspace?{workspaceKey:createHash('sha256').update('codex-workspace:'+workspace).digest('hex')}:{}),
      selected:state.active[a.provider]===a.id, usageAt:a.usage.updatedAt,usageStatus:status,
      windows:status==='ready'?currentWindows(a.usage.windows,now).map(w=>({key:w.key,label:w.label,usedPercent:Math.max(0,Math.min(100,w.usedPercent)),resetsAt:w.resetsAt})):[],
      resetCredits:{serverCount,manualCount},
    };
  });
  const profiles=new Map(accounts.map(a=>[a.id,a]));
  const work: DeviceWork[] = external.map(w => ({ ...w }));
  for (const s of state.sessions) {
    if (s.kind !== 'work' || ['stopped', 'error'].includes(s.state)) continue;
    const a = profiles.get(s.accountId); if (!a) continue;
    work.push({ id: s.id, accountId: a.id, provider: a.provider, name: a.name, email: a.email, identity: a.identity,
      project: basename(s.cwd), startedAt: s.startedAt, state: s.state === 'switching' ? 'unknown' : 'running' });
  }
  // Keep the launch identity visible after a profile is removed or re-authenticated.
  for (const w of work) {
    const a=profiles.get(w.accountId);
    if (a&&a.provider===w.provider&&a.email===w.email&&a.identity===w.identity) continue;
    const detached = 'launch:' + createHash('sha256').update(JSON.stringify([w.provider, w.accountId, w.identity, w.email])).digest('hex');
    w.accountId = detached;
    if(!profiles.has(detached)){
      const launch:DeviceAccount={id:detached,provider:w.provider,name:w.name,email:w.email,identity:w.identity,auth:'unknown',selected:false,usageAt:null,usageStatus:'unknown',windows:[]};
      accounts.push(launch);
      profiles.set(detached,launch);
    }
  }
  return { version: 1, id, name, at: now, observation, accounts, work };
}
