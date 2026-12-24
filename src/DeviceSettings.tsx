import { formatFullDateTime, t, displayMessage, useLocale } from './i18n';
import { Fragment, memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Command, Snapshot } from '../shared/types';
import type { DevicesSnapshot } from '../shared/devices';
import { useActionFocus } from './action-focus';
import { Button } from './Button';
import { FieldError } from './FieldError';
import { Icon } from './icons';
import { ResultNote } from './ResultNote';
import { StateTag } from './StateTag';

type Problem = { message: string; field?: string };
const noProblem: Problem = { message: '' };
const problemId = (field: string) => `device-${field}-error`;
const problemProps = (problem: Problem, field: string, description?: string) => ({ 'aria-invalid': problem.field === field || undefined,
  'aria-describedby': [description, problem.field === field && problemId(field)].filter(Boolean).join(' ') || undefined });
const problemText = (problem: Problem, field: string) => problem.field === field && <FieldError id={problemId(field)}>{problem.message}</FieldError>;

function deviceHost(address: string) {
  return address.includes(':') ? '[' + address + ']' : address;
}

function connectionRows(data: DevicesSnapshot) {
  const grouped = new Set(data.peers.filter(peer => peer.group).map(peer => peer.id));
  const viewers = data.viewers.filter(viewer => !grouped.has(viewer.id));
  const rows = [...viewers, ...data.peers];
  type Row = typeof rows[number];
  const byName = new Map<string, Row[]>();
  for (const row of rows) {
    const key = row.name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
    const group = byName.get(key);
    if (group) group.push(row);
    else byName.set(key, [row]);
  }
  const details = new Map<Row, string>();
  for (const group of byName.values()) {
    if (group.length < 2) continue;
    const unique = new Set(group.map(row => row.id.slice(-8))).size === group.length;
    for (const row of group) {
      const hint = 'address' in row ? deviceHost(row.address) + ':' + row.port : formatFullDateTime(row.createdAt);
      details.set(row, hint + ' · #' + (unique ? row.id.slice(-8) : row.id));
    }
  }
  const label = (row: Row) => details.has(row) ? row.name + ' · ' + details.get(row) : row.name;
  return { viewers, details, label };
}

export const DeviceSettings = memo(function DeviceSettings({ data, busy, act, visible: selected, suspended = false, terminalInstalled, terminalSetup, focusRequest = 0, onDirtyChange }: {
  suspended?: boolean; focusRequest?: number; onDirtyChange?: (dirty: boolean) => void;
  data: DevicesSnapshot; busy: boolean; visible: boolean; terminalInstalled: boolean; terminalSetup: () => void;
  act: (command: Command, success?: string, callerHandlesError?: boolean) => Promise<unknown>;
}) {
  useLocale();
  const visible = selected && !suspended;
  const [now, setNow] = useState(Date.now);
  const codeExpires = data.pairing?.expiresAt, pendingExpires = data.pendingPair?.expiresAt;
  useEffect(() => {
    if (!visible || !codeExpires && !pendingExpires) return;
    let timer: ReturnType<typeof setTimeout>;
    function refresh() {
      clearTimeout(timer);
      if (document.hidden) return;
      const time = Date.now(); setNow(time);
      const delay = Math.min(...[codeExpires, pendingExpires].flatMap(end => end && end > time ? [(end - time - 1) % 60_000 + 1] : []));
      if (Number.isFinite(delay)) timer = setTimeout(refresh, delay);
    }
    refresh(); document.addEventListener('visibilitychange', refresh);
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', refresh); };
  }, [codeExpires, pendingExpires, visible]);
  const panel = useRef<HTMLDetailsElement>(null);
  const handledFocus=useRef(0);
  useEffect(()=>{
    if(!visible||!panel.current||focusRequest<=handledFocus.current)return;
    handledFocus.current=focusRequest;
    panel.current.open=true;
    panel.current.scrollIntoView?.({block:'start'});
    panel.current.querySelector('summary')?.focus();
  },[focusRequest,visible]);
  type Draft = { enabled: boolean; name: string; address: string; port: string };
  const tuple = (value: DevicesSnapshot): Draft => ({ enabled: value.enabled, name: value.name, address: value.address, port: String(value.port) });
  const same = (first: Draft, second: Draft) => first.enabled === second.enabled && first.name === second.name && first.address === second.address && first.port === second.port;
  const initial = { ...tuple(data), address: data.address || data.addresses[0] || '' };
  const [disconnecting, setDisconnecting] = useState<string>(), disconnectTrigger = useRef<HTMLButtonElement>(null);
  const [draft, setDraft] = useState(initial), [baseline, setBaseline] = useState(initial), [saving, setSaving] = useState(false), [error, setError] = useState(noProblem), [notice, setNotice] = useState('');
  const holdFocus = useActionFocus(saving);
  const current = useRef(draft), saved = useRef(baseline), editing = useRef(false), submitting = useRef(false), request = useRef(0), observedRevision = useRef(0);
  const stamp = (value: DevicesSnapshot) => JSON.stringify([value.id, tuple(value)]);
  const [conflict, setConflict] = useState(false), nameInput = useRef<HTMLInputElement>(null);
  const savedTuple = useRef(stamp(data)), addressInput = useRef<HTMLSelectElement>(null);
  const { enabled, name, address, port } = draft, dirty = !same(draft, baseline);
  useEffect(() => {
    onDirtyChange?.(dirty && !suspended);
    return () => { onDirtyChange?.(false); };
  }, [dirty, suspended, onDirtyChange]);
  const codeInput = useRef<HTMLInputElement>(null), pendingTitle = useRef<HTMLHeadingElement>(null);
  const cancelControl = useRef<HTMLButtonElement>(null), focusAfterToggle = useRef<string | undefined>(undefined);
  const [cancelAttempt, setCancelAttempt] = useState<string>();
  const pending = data.pendingPair && (data.pendingPair.expiresAt === null || data.pendingPair.expiresAt > now) ? data.pendingPair : null;
  const attempt = pending?.attempt, remoteEdits = useRef(0);
  const [remoteAddress, setRemoteAddress] = useState(''), [remotePort, setRemotePort] = useState('48171'), [code, setCode] = useState(''), [peerError, setPeerError] = useState(noProblem);
  const portInput = useRef<HTMLInputElement>(null);
  const remoteAddressInput = useRef<HTMLInputElement>(null);
  const remotePortInput = useRef<HTMLInputElement>(null);
  useEffect(()=>{if(!visible||!data.enabled){setCode('');setCancelAttempt(undefined);}},[visible,data.enabled]);
  useLayoutEffect(() => {
    if (attempt) setCode('');
    setCancelAttempt(undefined);
  }, [attempt]);
  useLayoutEffect(() => {
    if (attempt && focusAfterToggle.current === attempt && visible && panel.current?.open) cancelControl.current?.focus();
    focusAfterToggle.current = undefined;
  }, [attempt, cancelAttempt, visible]);
  useLayoutEffect(() => {
    const key = stamp(data); if (suspended || savedTuple.current === key) return;
    observedRevision.current++; savedTuple.current = key; saved.current = { ...tuple(data), address: data.address || data.addresses[0] || '' }; setBaseline(saved.current);
    if (!editing.current && !submitting.current) { current.current = saved.current; setDraft(saved.current); }
    else editing.current = !same(current.current, saved.current);
    setConflict(editing.current);
  }, [suspended, data.id, data.enabled, data.name, data.address, data.port]);
  useEffect(() => () => { request.current++; }, []);
  const edit = (next: Partial<Draft>) => {
    current.current = { ...current.current, ...next }; editing.current = !same(current.current, saved.current);
    setDraft(current.current); if (!editing.current) setConflict(false); setError(noProblem); setNotice('');
  };
  const cancel = () => {
    current.current = saved.current; editing.current = false; setDraft(saved.current); setConflict(false); setError(noProblem);
    nameInput.current?.focus();
  };
  const fire = (command: Command, message?: string) => { void act(command, message).catch(() => {}); };
  const invalid = data.configStatus === 'invalid', blocked = suspended || busy || invalid || saving;
  if (suspended) return null;
  const missingAddress = !!address && !data.addresses.includes(address);
  const pairBlocked = blocked || !!pending;
  function toggleCancel(confirm: boolean) {
    focusAfterToggle.current = attempt;
    setCancelAttempt(confirm ? attempt : undefined);
  }
  async function connect(command: Extract<Command, { type: 'devices.add' | 'devices.resumePair' }>) {
    const revision = remoteEdits.current;
    const matches = command.type === 'devices.add' || (pending?.address === remoteAddress.trim() && pending.port === Number(remotePort));
    try {
      await act(command, t("기기를 연결했습니다. 대시보드의 전체 기기에서 확인하세요."));
      if (matches && revision === remoteEdits.current) { setCode(''); setRemoteAddress(''); }
    } catch { /* act refreshes pendingPair and displays the error. */ }
  }
  const endpointChange=enabled&&(address!==baseline.address||Number(port)!==Number(baseline.port));
  const { viewers, details, label } = connectionRows(data);
  type Disconnect = Extract<Command, { type: 'devices.revoke' | 'devices.remove' }>;
  const confirming = (command: Disconnect) => disconnecting === command.type + command.id;
  const closeReview = () => { setDisconnecting(undefined); disconnectTrigger.current?.focus(); };
  const ignoreRepeat = (event: React.KeyboardEvent) => { if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault(); };
  function disconnectButton(name: string, command: Disconnect) {
    return <button type="button" className="text-button right-label danger-text" aria-expanded={confirming(command)}
      aria-label={t("{0} 연결 해제", [name])} disabled={blocked} onKeyDown={ignoreRepeat}
      onClick={event => {
        if (event.detail > 1) return;
        disconnectTrigger.current = event.currentTarget;
        setDisconnecting(confirming(command) ? undefined : command.type + command.id);
      }}>{t("연결 해제")}</button>;
  }
  function disconnectReview(name: string, command: Disconnect) {
    if (!confirming(command)) return null;
    const viewer = command.type === 'devices.revoke';
    return <div role="group" aria-label={t("{0} 연결 해제", [name])}>
      <p>{viewer ? t("상대 기기가 이 Mac의 현황과 사용량을 직접 조회할 수 없게 됩니다. 이미 받아 간 기록은 그 기기에 남습니다.")
        : t("상대 기기에서 받은 계정·프로젝트 이름과 사용량 기록은 이 Mac의 usage.sqlite에 남습니다. 다른 기기를 거친 연결이 없으면 화면에는 나오지 않습니다. 받은 기록만 지우는 기능은 없습니다. 상대 기기가 이미 받아 간 이 Mac의 기록도 그 기기에 남습니다.")}</p>
      <div className="device-actions">
        <Button small type="button" onClick={closeReview}>{t("취소")}</Button>
        <button type="button" className="text-button danger-text" disabled={blocked} onKeyDown={ignoreRepeat}
          onClick={event => {
            // Another device can move under the pointer as soon as the first one is removed.
            if (event.detail > 1) return;
            closeReview();
            fire(command, viewer ? t("직접 연결을 해제했습니다. 다른 연결 경로가 있으면 그룹 현황은 계속 공유됩니다.")
              : t("직접 연결을 해제했습니다. 모든 공유를 중지하려면 여러 기기 연결 사용을 끄세요."));
          }}>{t("연결 해제")}</button>
      </div>
    </div>;
  }
  const history=t("연결된 기기 그룹에서는 과거 사용량도 조회할 수 있습니다. 계정·프로젝트 이름, 대화·실행 ID, 모델, 사용 시각과 토큰 수가 공유됩니다. 대화 내용과 로그인 키는 공유하지 않습니다.");
  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (blocked || conflict || submitting.current) return;
    const trimmedName = current.current.name.trim();
    if (!trimmedName || trimmedName.length > 80) { setError({ field: 'name', message: t("이 기기 이름을 입력하세요.") }); nameInput.current?.focus(); return; }
    if (enabled && (!address || missingAddress)) { setError({ field: 'address', message: t("현재 사용할 수 있는 이 기기의 IP를 다시 선택하세요.") }); addressInput.current?.focus(); return; }
    const parsedPort = Number(current.current.port);
    if (portInput.current?.validity.badInput || !Number.isInteger(parsedPort) || parsedPort < 1024 || parsedPort > 65535) {
      setError({ field: 'port', message: t("포트는 1024–65535 사이여야 합니다.") }); portInput.current?.focus(); return;
    }
    const submitted = { ...current.current, name: trimmedName }, owner = ++request.current;
    const observed = observedRevision.current;
    holdFocus(); submitting.current = true; setSaving(true); setError(noProblem); setNotice('');
    try {
      const snapshot = await act({ type: 'devices.configure', ...submitted, port: parsedPort }, undefined, true) as Snapshot | undefined;
      if (request.current !== owner) return;
      if (observedRevision.current === observed && snapshot?.devices) {
        saved.current = { ...tuple(snapshot.devices), address: snapshot.devices.address || snapshot.devices.addresses[0] || '' };
        savedTuple.current = stamp(snapshot.devices);
      }
      current.current = saved.current; editing.current = false;
      setBaseline(saved.current); setDraft(saved.current); setConflict(false); setNotice(t("기기 연결 설정을 저장했습니다."));
    } catch (failure) { if (request.current === owner) setError({ message: (failure as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, '') }); }
    finally { if (request.current === owner) { submitting.current = false; setSaving(false); } }
  }
  const needsRecoverySave = !!data.error || (data.enabled && !data.listening);
  const enableDevicesFirstTitle = !data.enabled
    ? t("기기 연결이 꺼져 있습니다.")
    : !data.listening
      ? t("먼저 ‘여러 기기 연결 사용’을 켜고 저장하세요.")
      : undefined;
  const joinDisabledTitle = enableDevicesFirstTitle || (pending ? t("진행 중인 기기 연결의 결과를 먼저 확인하세요.") : undefined);
  return <details ref={panel} className="settings-panel panel device-settings"><summary><Icon name="devices"/><h2>{t("여러 기기 연결")}</h2>{invalid ? <span className="tag warning">{t("복구 필요")}</span> : <StateTag on={data.enabled}/>}</summary>
    <p className="form-help">{t("같은 Tailscale 네트워크의 기기에서 계정·남은 한도·프로젝트 폴더명·CLI 실행 여부를 확인합니다. 로그인 키와 대화 내용은 공유하지 않습니다.")} {t("바꾼 뒤 아래 저장 버튼을 눌러야 적용됩니다.")}</p>
    <form noValidate aria-describedby={invalid ? 'device-config-status' : undefined} onSubmit={save}>
      <label className="checkbox-field"><input type="checkbox" disabled={blocked} checked={enabled} onChange={e => edit({ enabled: e.target.checked })}/><span>{t("여러 기기 연결 사용")}<small>{t("확인할 기기마다 이 기능을 켜고 SwapDesk를 실행해 두세요.")}</small></span></label>
      <div className="form-grid"><label className="field">{t("이 기기 이름")}<input ref={nameInput} aria-label={t("이 기기 이름")} {...problemProps(error, 'name')} required disabled={blocked} maxLength={80} value={name} onChange={e => edit({ name: e.target.value })}/>{problemText(error, 'name')}</label><label className="field">{t("이 기기 Tailscale IP")}<select ref={addressInput} {...problemProps(error, 'address')} disabled={blocked} aria-label={t("이 기기 Tailscale IP")} value={address} required={enabled} onChange={e => edit({ address: e.target.value })}><option value="">{t("Tailscale 연결 후 선택")}</option>{missingAddress && <option value={address} disabled>{t("{0} · 현재 사용할 수 없음", [address])}</option>}{data.addresses.map(ip => <option key={ip}>{ip}</option>)}</select>{problemText(error, 'address')}</label>
        <label className="field">{t("연결 포트")}<input ref={portInput} aria-label={t("연결 포트")} {...problemProps(error, 'port')} required disabled={blocked} type="number" min={1024} max={65535} value={port} onChange={e => edit({ port: e.target.value })}/>{problemText(error, 'port')}</label></div>
      {endpointChange&&(data.viewers.length>0||pending)&&<p className="form-help" role="status">{t("IP나 포트를 변경한 뒤에는 상대 기기가 이 기기를 조회할 수 있도록 새 코드로 다시 연결하세요.")}</p>}
      {conflict && !saving && <p className="inline-error" role="alert">{t("편집 중인 설정이 다른 작업에서 변경됐습니다. 편집 취소로 최신 설정을 가져온 뒤 다시 설정하세요.")}</p>}
      {error.message && !error.field && <p className="inline-error" role="alert">{displayMessage(error.message)}</p>}
      {notice && <ResultNote>{displayMessage(notice)}</ResultNote>}
      <div className="device-actions" style={{ justifyContent: 'space-between' }}>
        <span id="device-config-status" className={data.error ? 'inline-error' : 'form-help'} role="status" data-result tabIndex={-1}>{data.error ? displayMessage(data.error) : (data.listening ? t("연결 대기 중 · {0}:{1}", [deviceHost(data.address), data.port]) : t("기기 공유 꺼짐"))}</span>
        <div className="modal-actions" style={{ marginTop: 0 }}>
          {dirty && <Button type="button" disabled={blocked} onClick={cancel}>{t("기기 편집 취소")}</Button>}
          <Button primary type="submit" busy={saving} disabled={blocked || conflict || (!dirty && !needsRecoverySave)} aria-describedby={invalid ? 'device-config-status' : undefined}>{t("기기 설정 저장")}</Button>
        </div>
      </div>
    </form>
    {!!data.omittedRoutes && <p className="form-help" role="status">{t("기기 한도에 따라 중계 경로 {0}개를 표시하지 않았습니다. 직접 연결 기기를 먼저 표시합니다.",[data.omittedRoutes])}</p>}
    {pending&&<section className="detail-section">
      <h3 ref={pendingTitle} tabIndex={-1}>{t("이전 기기 연결의 결과를 확인하세요.")}</h3>
      <p><code>{deviceHost(pending.address)}<wbr/><span className="device-port">:{pending.port}</span></code></p>
      {pending.requiresPairing&&<p role="status" className="inline-error">{t("연결을 시작할 때와 같은 IP와 포트인지 확인할 수 없습니다. 연결 대기를 취소하고 새 코드로 다시 연결하세요.")}</p>}
      {cancelAttempt===pending.attempt?<div>
        <p id="cancel-pairing-hint">{t("이 기기에서만 대기를 취소합니다. 상대 기기가 이미 연결을 저장했다면 그 기기에서도 연결을 해제하거나 새 코드로 다시 연결하세요.")}</p>
        <div className="device-actions">
          <Button ref={cancelControl} small type="button" disabled={blocked} onClick={() => toggleCancel(false)}>{t("계속 대기")}</Button>
          <button className="text-button danger-text" type="button" aria-describedby="cancel-pairing-hint" disabled={blocked} onClick={()=>fire({type:'devices.cancelPair',attempt:pending.attempt},t("연결 대기를 취소했습니다."))}>{t("이 기기에서 대기 취소")}</button>
        </div>
      </div>:<div className="device-actions">
        {!pending.requiresPairing&&<Button small type="button" disabled={blocked||!data.listening} title={enableDevicesFirstTitle} onClick={() => void connect({ type: 'devices.resumePair' })}>{t("기기 연결 다시 확인")}</Button>}
        <button ref={cancelControl} className="text-button" type="button" disabled={blocked} onClick={() => toggleCancel(true)}>{t("연결 대기 취소")}</button>
      </div>}
    </section>}
    {data.enabled && <>
      {viewers.length + data.peers.length > 0 && <section className="detail-section"><h3>{t("연결한 기기")}</h3>
        {viewers.map(v => <Fragment key={v.id}><div className="list-row"><div>{v.name}{details.has(v) && <p>{details.get(v)}</p>}{v.requiresPairing&&<p>{t("새 코드로 다시 연결하세요.")}</p>}</div>{disconnectButton(label(v), { type: 'devices.revoke', id: v.id })}</div>{disconnectReview(label(v), { type: 'devices.revoke', id: v.id })}</Fragment>)}
        {data.peers.map(p => <Fragment key={p.id}><div className="list-row"><div><strong>{p.name}</strong><p>{details.get(p) ?? deviceHost(p.address) + ':' + p.port}{!p.group ? t(" · 기존 단방향 연결: 새 코드로 다시 연결하세요.") : ''}</p>{p.requiresPairing&&<div>
          <p className="inline-error">{t("상대 기기가 이전 주소로 접속합니다. 새 코드로 다시 연결하세요.")}</p>
          <Button type="button" small aria-label={t("{0} 다시 연결", [label(p)])} disabled={pairBlocked} onClick={()=>{remoteEdits.current++;setRemoteAddress(p.address);setRemotePort(String(p.port));setCode('');codeInput.current?.focus();}}>{t("다시 연결")}</Button>
        </div>}</div>{disconnectButton(label(p), { type: 'devices.remove', id: p.id })}</div>{disconnectReview(label(p), { type: 'devices.remove', id: p.id })}</Fragment>)}
      </section>}
      <section className="detail-section"><h3>{t("새 기기 연결")}</h3>
        <p>{t("두 Mac 가운데 한 대에서 코드를 만들고 다른 한 대에 넣으세요. 어느 쪽에서 만들어도 되고 한 번이면 됩니다. 연결하면 그룹의 모든 기기가 서로의 계정 현황을 볼 수 있습니다.")}</p>
        <p className="form-help" id="pairing-scope">{history}</p>
        <section><h4>{t("이 Mac에서 코드 만들기")}</h4>
          <p>{t("코드를 만들면 다른 Mac에 넣을 IP, 포트, 코드가 나옵니다. 코드는 5분 동안 한 번만 사용할 수 있습니다.")}</p>
          <div className="device-actions"><Button type="button" small aria-describedby="pairing-scope" disabled={blocked || !data.listening} title={enableDevicesFirstTitle} onClick={() => fire({ type: 'devices.pairing' })}>{t("연결 코드 만들기")}</Button></div>
          {visible && data.pairing && data.pairing.expiresAt > now && <>
            <p>{t("다른 Mac의 SwapDesk에서 ‘다른 Mac의 코드 넣기’에 아래 세 값을 넣으세요.")}</p>
            <dl className="pairing-values">
              <dt>{t("Tailscale IP")}</dt><dd><code>{data.address}</code></dd>
              <dt>{t("포트")}</dt><dd><code>{data.port}</code></dd>
              <dt>{t("연결 코드")}</dt><dd className="device-actions"><code aria-label={t("이 기기 연결 코드")}>{data.pairing.code}</code>
                <Button type="button" small icon="copy" onClick={() => fire({ type: 'clipboard.copy', text: data.pairing!.code }, t("연결 코드를 복사했습니다."))}>{t("연결 코드 복사")}</Button>
                <small>{t("{0}분 남음", [Math.ceil((data.pairing.expiresAt - now) / 60000)])}</small></dd>
            </dl>
          </>}
          {visible && data.pairingBlocked && <p className="form-help" role="status">{t("연결 시도가 10번 실패해 연결 코드를 없앴습니다. 새 코드를 만들어 다시 연결하세요.")}</p>}
        </section>
        <section><h4>{t("다른 Mac의 코드 넣기")}</h4>
          <p>{t("코드를 만든 Mac에 나온 IP, 포트, 코드를 그대로 입력하세요.")}</p>
          {pending && <div className="device-actions">
            <span role="status" className="form-help">{t("진행 중인 기기 연결의 결과를 먼저 확인하세요.")}</span>
            <Button type="button" small onClick={() => pendingTitle.current?.focus()}>{t("이전 연결로 이동")}</Button>
          </div>}
          <form noValidate onChange={() => remoteEdits.current++} onSubmit={e => {
            e.preventDefault();
            const addr = remoteAddress.trim(), trimmedCode = code.trim();
            if (!addr || addr.length > 64) { setPeerError({ field: 'peer-address', message: t("상대 기기 Tailscale IP를 입력하세요.") }); remoteAddressInput.current?.focus(); return; }
            const parsedRemotePort = Number(remotePort);
            if (remotePortInput.current?.validity.badInput || !Number.isInteger(parsedRemotePort) || parsedRemotePort < 1024 || parsedRemotePort > 65535) {
              setPeerError({ field: 'peer-port', message: t("포트는 1024–65535 사이여야 합니다.") }); remotePortInput.current?.focus(); return;
            }
            if (!trimmedCode || trimmedCode.length > 64) { setPeerError({ field: 'code', message: t("상대 기기 연결 코드를 입력하세요.") }); codeInput.current?.focus(); return; }
            setPeerError(noProblem);
            if (!pairBlocked && data.listening) void connect({ type: 'devices.add', address: addr, port: parsedRemotePort, code: trimmedCode });
          }}>
            <div className="form-grid"><label className="field">{t("상대 기기 Tailscale IP")}<input ref={remoteAddressInput} aria-label={t("상대 기기 Tailscale IP")} {...problemProps(peerError, 'peer-address')} className="input-mono" required maxLength={64} placeholder="100.x.x.x" disabled={pairBlocked} value={remoteAddress} onChange={e => { setRemoteAddress(e.target.value); setPeerError(noProblem); }}/>{problemText(peerError, 'peer-address')}</label><label className="field">{t("상대 기기 포트")}<input ref={remotePortInput} aria-label={t("상대 기기 포트")} {...problemProps(peerError, 'peer-port')} required type="number" min={1024} max={65535} disabled={pairBlocked} value={remotePort} onChange={e => { setRemotePort(e.target.value); setPeerError(noProblem); }}/>{problemText(peerError, 'peer-port')}</label></div>
            <label className="field">{t("상대 기기 연결 코드")}<input ref={codeInput} aria-label={t("상대 기기 연결 코드")} {...problemProps(peerError, 'code', 'pairing-scope')} className="input-mono" required autoComplete="off" spellCheck={false} maxLength={64} disabled={pairBlocked} value={code} onChange={e => { setCode(e.target.value); setPeerError(noProblem); }}/>{problemText(peerError, 'code')}</label>
            <div className="modal-actions">
              <Button type="submit" primary aria-describedby="pairing-scope" disabled={pairBlocked || !data.listening} title={joinDisabledTitle}>{t("기기 연결")}</Button>
            </div>
          </form>
        </section>
      </section>
      <section className="detail-section"><h3>{t("일반 터미널에서 사용하기")}</h3><p>{t("터미널 연동 후 평소처럼 ")}<code>claude</code>{t(" 또는 ")}<code>codex</code>{t("를 실행하면 계정과 시작 폴더명이 자동으로 표시됩니다. 이미 실행 중이거나 원본 실행 파일을 직접 호출한 CLI는 감지되지 않습니다.")}</p><Button type="button" small onClick={terminalSetup}>{terminalInstalled ? t("터미널 연동 확인") : t("터미널 연동 설정")}</Button></section>
    </>}
  </details>;
});
