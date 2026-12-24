import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { randomUUID } from 'node:crypto';
import { DeviceSettings } from '../src/DeviceSettings';
import { DeviceDashboard } from '../src/DeviceDashboard';
import { setLocale } from '../src/i18n';
import type { DevicesSnapshot } from '../shared/devices';
import type { Account, AppState } from '../shared/types';
import { account, localDeviceData, temporary } from './helpers';

const now = Date.now(), id = randomUUID();
const base: DevicesSnapshot = { configStatus: 'ready', enabled: true, id, name: 'Owned device', address: '', port: 48171, addresses: [], listening: false, pairing: null, peers: [], viewers: [], devices: [] };
test('English and Chinese device failures are localized at settings and dashboard output', () => {
  const error = '이 포트는 사용 중입니다. 다른 포트로 저장하세요.';
  try {
    for (const locale of ['en', 'zh-CN'] as const) {
      setLocale(locale);
      const data: DevicesSnapshot = { ...base, error, devices: [{ id, name: 'Owned device', local: true, online: false, fetchedAt: null, error }] };
      const settings = renderToStaticMarkup(createElement(DeviceSettings, { data, busy: false, visible: true, terminalInstalled: false, terminalSetup() {}, act: async () => {} }));
      const dashboard = renderToStaticMarkup(createElement(DeviceDashboard, { data, now, busy: false, refresh() {}, settings() {}, accounts: [], active: {}, select() {} }));
      assert.ok(!settings.includes(error)); assert.ok(!dashboard.includes(error));
      assert.match(settings, locale === 'en' ? /port is in use/ : /端口/);
    }
  } finally { setLocale('en'); }
});

test('a limit that the provider does not give is not shown as one to check again', t => {
  const root = temporary(t), week = { key: 'seven_day', label: '주간', usedPercent: 20, resetsAt: now + 90 * 3_600_000 };
  const a = account(root, { provider: 'claude', name: 'max', email: 'a@example.test', identity: 'login-a' });
  const cells = (windows: Account['usage']['windows'], source: Account['usage']['source'] = 'claude') => {
    a.usage = { ...a.usage, source, updatedAt: now, windows };
    const data: DevicesSnapshot = { ...base, devices: [{ id, name: 'Other Mac', local: false, online: true, fetchedAt: now, data: localDeviceData({ accounts: [a], active: {}, sessions: [] } as unknown as AppState, [], id, 'Other Mac') }] };
    const html = renderToStaticMarkup(createElement(DeviceDashboard, { data, now, busy: false, refresh() {}, settings() {}, accounts: [], active: {}, select() {} }));
    return [...html.matchAll(/<td rowspan="1">(.*?)<\/td>/gi)].map(match => match[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
  };
  try {
    for (const [locale, none, notGiven, unread] of [['ko', '5시간 한도 없음', '미제공', '조회 필요'], ['en', 'No 5-hour limit', 'Not provided', 'Check needed'], ['zh-CN', '无 5 小时额度', '未提供', '需要查询']] as const) {
      setLocale(locale);
      let [short, weekly, fable] = cells([week]); assert.equal(short, none); assert.match(weekly, /80%/); assert.equal(fable, notGiven);
      [short, , fable] = cells([week], 'claude-work'); assert.equal(short, unread); assert.equal(fable, unread);
      [short] = cells([week, { key: 'five_hour', label: '5시간', usedPercent: 40, resetsAt: now - 1000 }]); assert.equal(short, unread);
    }
  } finally { setLocale('en'); }
});

test('partial and legacy empty observations are never presented as no detected CLI', () => {
  for (const observation of ['partial', 'unavailable', undefined] as const) {
    const data: DevicesSnapshot = { ...base, devices: [{ id, name: 'Owned device', local: true, online: true, fetchedAt: now, data: { version: 1, id, name: 'Owned device', at: now, observation, accounts: [{ id: 'account', provider: 'codex', name: 'Owned profile', identity: 'owned', email: null, auth: 'connected', selected: true, usageAt: null, windows: [] }], work: [] } }] };
    const html = renderToStaticMarkup(createElement(DeviceDashboard, { data, now, busy: false, refresh() {}, settings() {}, accounts: [], active: {}, select() {} }));
    assert.doesNotMatch(html, /No detected CLI/); assert.match(html, /CLI observation needs attention/);
  }
});

test('device controls, table and footer all expire at the 30 second boundary',()=>{
  const data:DevicesSnapshot={...base,devices:[{id,name:'Peer',local:false,online:true,fetchedAt:now,data:{id,name:'Peer',version:1,at:now,observation:'complete',work:[],accounts:[{
    id:'profile',provider:'codex',name:'Test',email:null,identity:'stable',auth:'connected',selected:true,usageAt:null,windows:[],
  }]}}]};
  const render=(clock:number)=>renderToStaticMarkup(createElement(DeviceDashboard,{data,now:clock,busy:false,refresh(){},settings(){},accounts:[],active:{},select(){}}));
  setLocale('en');
  const live=render(now+29999),expired=render(now+30000);
  assert.match(live,/connection-dot/);
  assert.doesNotMatch(expired,/connection-dot/);
  assert.match(expired,/device-offline-dot/);
  assert.ok((expired.match(/offline/gi)??[]).length>=3);
});

test('pairing states disclose historical analytics before sharing and guide changed endpoints in each locale',()=>{
  const data:DevicesSnapshot={...base,listening:true,pendingPair:{attempt:randomUUID(),address:'127.0.0.1',port:48171,expiresAt:null,requiresPairing:true}};
  try{
    for(const locale of ['ko','en','zh-CN'] as const){
      setLocale(locale);
      const html=renderToStaticMarkup(createElement(DeviceSettings,{data,busy:false,visible:true,terminalInstalled:false,terminalSetup(){},act:async()=>{}}));
      assert.equal((html.match(/과거 사용량|past usage|历史用量/g)??[]).length,1);
      assert.equal((html.match(/<button[^>]*aria-describedby="pairing-scope"/g)??[]).length,2);
      assert.match(html,/연결 대기 취소|Cancel pending pairing|取消等待配对/);
      assert.doesNotMatch(html,/기기 연결 다시 확인|Resume device pairing|继续检查设备配对/);
      if(locale!=='ko')assert.doesNotMatch(html,/[가-힣]/);
    }
  }finally{setLocale('en');}
});

test('a pairing code that failed attempts used up gives way to its reason and the next step', () => {
  const render = (extra: Partial<DevicesSnapshot>) => renderToStaticMarkup(createElement(DeviceSettings, { data: { ...base, listening: true, ...extra }, busy: false, visible: true, terminalInstalled: false, terminalSetup() {}, act: async () => {} }));
  try {
    for (const [locale, reason, code] of [['ko', /10번 실패해 연결 코드를 없앴습니다\. 새 코드를 만들어/, /이 기기 연결 코드/], ['en', /removed after 10 failed attempts\. Create a new code/, /This device’s pairing code/], ['zh-CN', /失败 10 次，连接码已作废。请生成新连接码/, /此设备连接码/]] as const) {
      setLocale(locale);
      const blocked = render({ pairingBlocked: true }), ready = render({ pairing: { code: 'rd3.fixture', expiresAt: now + 60_000 } });
      assert.match(blocked, reason); assert.doesNotMatch(blocked, code);
      assert.match(ready, code); assert.doesNotMatch(ready, reason);
      // The other Mac needs all three values.
      assert.deepEqual([...ready.matchAll(/<dd[^>]*><code[^>]*>([^<]*)/g)].map(match => match[1]), [base.address, String(base.port), 'rd3.fixture']);
    }
  } finally { setLocale('en'); }
});

test('unverified Codex workspaces share one login heading but never share profile readings', () => {
  const email = 'same@example.test';
  const data: DevicesSnapshot = { ...base, devices: [95, 10].map((usedPercent, i) => {
    const id = randomUUID(), name = i ? 'Second' : 'First';
    return { id, name, local: false, online: true, fetchedAt: now, data: { version: 1, id, name, at: now, observation: 'complete', work: [], accounts: [{
      id: randomUUID(), name, provider: 'codex', email, identity: email, auth: 'connected', selected: !i, usageAt: now - (i ? 0 : 1000), usageStatus: 'ready',
      windows: [{ key: 'codex:10080', label: '주간', usedPercent, resetsAt: null }],
    }] } };
  }) };
  const render = () => renderToStaticMarkup(createElement(DeviceDashboard, { data, now, busy: false, refresh() {}, settings() {}, accounts: [], active: {}, select() {} }));
  const second = data.devices[1].data!.accounts[0];
  try {
    for (const locale of ['en', 'ko', 'zh-CN'] as const) {
      setLocale(locale);
      const html = render();
      assert.equal((html.match(/<tbody>/g) ?? []).length, 1);
      assert.match(html, /older versions|구버전|旧版/);
      const rows = html.split('<tbody>')[1].split('</tr>');
      assert.match(rows[0], />5%<\/strong>/);
      assert.match(rows[1], />90%<\/strong>/);
    }
    setLocale('en');
    for (const status of ['failed', 'rate-limited', undefined] as const) {
      second.usageStatus = status;
      const html = render();
      assert.match(html, />5%<\/strong>/);
      assert.doesNotMatch(html.split('<tbody>')[1].split('</tr>')[1], /quota-battery/);
    }
    second.usageStatus = 'ready';
    for (const device of data.devices) device.data!.accounts[0].workspaceKey = 'a'.repeat(64);
    assert.doesNotMatch(render(), /older versions|>5%<\/strong>/);
    assert.match(render(), />90%<\/strong>/);
    second.windows = [];
    assert.match(render(), />5%<\/strong>/);
  } finally { setLocale('en'); }
});

test('disconnect and reconnect distinguish namesakes while grouped devices have one row', () => {
  const peer = { id: randomUUID(), name: 'Studio', address: '100.64.0.8', port: 48171, group: true, requiresPairing: true };
  const viewer = { id: randomUUID(), name: 'Studio', createdAt: now };
  const data: DevicesSnapshot = {
    ...base, viewers: [viewer, { ...viewer, id: peer.id }, { ...viewer, id: randomUUID(), name: 'Solo' }],
    peers: [peer, { ...peer, id: randomUUID(), address: 'fd7a:115c:a1e0::9' }],
  };
  try {
    for (const locale of ['ko', 'en', 'zh-CN'] as const) {
      setLocale(locale);
      const html = renderToStaticMarkup(createElement(DeviceSettings, { data, busy: false, visible: true, terminalInstalled: false, terminalSetup() {}, act: async () => {} }));
      const actions = [...html.matchAll(/aria-label="([^"]*Studio[^"]*)"/g)].map(match => match[1]);
      assert.equal(new Set(actions).size, 5);
      assert.equal(actions.filter(name => name.includes(viewer.id.slice(-8))).length, 1);
      for (const [i, endpoint] of ['100.64.0.8:48171', '[fd7a:115c:a1e0::9]:48171'].entries()) {
        assert.equal(actions.filter(name => name.includes(endpoint) && name.includes(data.peers[i].id.slice(-8))).length, 2);
      }
      assert.ok(!html.includes(data.viewers[2].id.slice(-8)));
    }
  } finally { setLocale('en'); }
});

test('DeviceSettings uses heading summary with noValidate forms and DeviceDashboard distinguishes subscription vs login disabled titles', () => {
  try {
    setLocale('ko');
    const settingsHtml = renderToStaticMarkup(createElement(DeviceSettings, {
      data: { ...base, listening: true }, busy: false, visible: true, terminalInstalled: false, terminalSetup() {}, act: async () => {},
    }));
    assert.match(settingsHtml, /<summary>[\s\S]*<h2>여러 기기 연결<\/h2>/);
    assert.equal((settingsHtml.match(/<form[^>]*noValidate/gi) ?? []).length, 2);

    const unsubscribedId = randomUUID();
    const signedOutId = randomUUID();
    const authErrorId = randomUUID();
    const localAccount = (accountId: string, identity: string, auth: Account['auth'], subscription: boolean, authError?: string): Account => ({
      id: accountId, provider: 'codex', name: identity, slug: identity, directory: '/tmp/.codex-' + accountId,
      owned: true, createdAt: now, auth, authError, email: null, identity, plan: null, subscription, renewalAt: null,
      usage: { updatedAt: null, source: 'none', windows: [], resetCount: null, credits: [] },
      schedule: { enabled: false, model: 'gpt-5', state: 'off', nextRunAt: null, lastRunAt: null, lastWindow: null },
      manualCredits: [],
    });
    const dashboardData: DevicesSnapshot = {
      ...base,
      devices: [{
        id, name: 'Local Mac', local: true, online: true, fetchedAt: now,
        data: {
          version: 1, id, name: 'Local Mac', at: now, observation: 'complete', work: [],
          accounts: [
            { id: unsubscribedId, provider: 'codex', name: 'sub-1', email: null, identity: 'sub-1', auth: 'connected', selected: false, usageAt: null, windows: [] },
            { id: signedOutId, provider: 'codex', name: 'sub-2', email: null, identity: 'sub-2', auth: 'signed-out', selected: false, usageAt: null, windows: [] },
            { id: authErrorId, provider: 'codex', name: 'sub-3', email: null, identity: 'sub-3', auth: 'error', selected: false, usageAt: null, windows: [] },
          ],
        },
      }],
    };
    const dashboardHtml = renderToStaticMarkup(createElement(DeviceDashboard, {
      data: dashboardData, now, busy: false, refresh() {}, settings() {},
      accounts: [
        localAccount(unsubscribedId, 'sub-1', 'connected', false),
        localAccount(signedOutId, 'sub-2', 'signed-out', false),
        localAccount(authErrorId, 'sub-3', 'error', false, '로그인 연결을 확인하지 못했습니다.'),
      ],
      active: {}, select() {},
    }));
    assert.match(dashboardHtml, /title="구독 확인이 필요합니다\."/);
    assert.match(dashboardHtml, /title="로그인 연결이 필요합니다\."/);
    assert.match(dashboardHtml, /title="로그인 연결을 확인하지 못했습니다\."/);
    assert.match(dashboardHtml, /<th scope="col">터미널 기본 계정<\/th>/);
  } finally { setLocale('en'); }
});
