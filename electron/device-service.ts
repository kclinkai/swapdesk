import { Worker } from 'node:worker_threads';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, realpathSync, statSync } from 'node:fs';
import { createServer, request, type Server, type IncomingMessage, type ServerResponse, type ClientRequest } from 'node:http';
import { isIP } from 'node:net';
import { hostname, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import * as z from 'zod';
import { DEVICE_MAX_AGE } from '../shared/device-usage';
import { DEVICE_MAX_BODY_BYTES, deviceCacheSchema, deviceJsonBytes, deviceWireSchema, deviceGroupSchema, deviceRelaySchema, parseDeviceExport, DeviceExportError, type DeviceWire, type DevicesSnapshot, type DeviceView } from '../shared/devices';
import { StateFileWriter, StatePublicationError } from './state-file';
import { explained } from './operation-error';
import { errorMessage } from './system-error';
import { analyticsPageRequestSchema, analyticsPageSchema, type AnalyticsPageRequest, type AnalyticsPage } from '../shared/analytics';

const DEVICE_PORT = 48171;
const nameSchema = z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f\x7f]+$/);
const tokenSchema = z.string().regex(/^[a-f0-9]{64}$/);
const peerSchema = z.object({ id: z.string().uuid(), name: nameSchema, address: z.string().max(64), port: z.number().int().min(1).max(65535), token: tokenSchema, pairAttempt: z.string().uuid().optional(), fetchedAt: z.number().nullable(), data: deviceWireSchema.optional(), group: z.boolean().optional(), relayed: z.array(deviceRelaySchema).max(127).optional() }).strict();
const endpointSchema=z.object({address:z.string().max(64),port:z.number().int().min(0).max(65535)}).strict();
const grantSchema = z.object({ endpoint:endpointSchema.optional(), id: z.string().uuid(), name: nameSchema, hash: tokenSchema, createdAt: z.number(), group: z.boolean().optional() }).strict();
const pairRequest = z.object({ id: z.string().uuid(), name: nameSchema, code: z.string().min(1).max(64), port: z.number().int().min(1).max(65535), token: tokenSchema }).strict();
const pairResponse = z.object({ id: z.string().uuid(), name: nameSchema, token: tokenSchema }).strict();
const outgoingSchema = z.object({ endpoint:endpointSchema.optional(), attempt: z.string().uuid(), address: z.string().max(64), port: z.number().int().min(1).max(65535), token: tokenSchema,
  expiresAt: z.number(), pinnedId: z.string().uuid().optional(), codeHash: tokenSchema, remote: pairResponse.optional() }).strict();
const incomingSchema = pairRequest.omit({ code: true }).extend({ attempt: z.string().uuid(), address: z.string().max(64), grant: tokenSchema, expiresAt: z.number() }).strict();
const pairPrepare = pairRequest.extend({ attempt: z.string().uuid() }).strict();
const pairReceipt = z.object({ id: z.string().uuid(), attempt: z.string().uuid() }).strict();
const configSchema = z.object({ version: z.literal(1), analyticsGeneration:z.number().int().nonnegative().safe().optional(), cacheEpoch: z.string().uuid().optional(), id: z.string().uuid(), name: nameSchema, enabled: z.boolean(), address: z.string().max(64), port: z.number().int().min(0).max(65535), peers: z.array(peerSchema).max(32), viewers: z.array(grantSchema).max(32), outgoing: outgoingSchema.optional(), incoming: incomingSchema.optional() }).strict();
type Config = z.infer<typeof configSchema>;
type TransportOwner = { controller: AbortController; requests: Set<ClientRequest> };
type Mutation = { epoch: number; transport: TransportOwner };
type Peer = Config['peers'][number];
type Observation = { source: Peer; peer: Peer; view: DeviceView };
type Poll = { epoch: number; transport: TransportOwner; ready: Map<string, Observation>; flush?: NodeJS.Timeout };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const equal = (a: string, b: string) => timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));
const POLL_CONCURRENCY = 16;
const POLL_BUDGET = 9000;
const REQUEST_TIMEOUT = 4000;
type Route = { view: DeviceView; path: string[]; shareable: boolean };
export function deviceCacheWorkerPath(baseDir = typeof __dirname === 'string' ? __dirname : join(process.cwd(), 'dist-electron')) {
  return join(baseDir.replace(/\/app\.asar(\/|$)/, '/app.asar.unpacked$1'), 'device-cache-worker.cjs');
}
// Macs paired before the SwapDesk rename still read the X-RelayDesk names; send and accept both until every paired Mac runs SwapDesk.
const featureHeaders = Object.fromEntries((['SwapDesk', 'RelayDesk'] as const).flatMap(name => [[`X-${name}-Features`, 'reset-credits'], [`X-${name}-Workspace`, '1'], [`X-${name}-Observation`, '1'], [`X-${name}-Limits`, '1']]));

export function tailscaleAddress(address: string) {
  if (isIP(address) === 4) { const parts = address.split('.').map(Number); return parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127; }
  return isIP(address) === 6 && address.toLowerCase().startsWith('fd7a:115c:a1e0:');
}
export class DeviceService {
  private analyticsExporter?: (query: AnalyticsPageRequest, id: string, name: string) => AnalyticsPage | Promise<AnalyticsPage>;
  private analyticsTransports = new Set<TransportOwner>();
  setAnalyticsExporter(exporter: (query: AnalyticsPageRequest, id: string, name: string) => AnalyticsPage | Promise<AnalyticsPage>) { this.analyticsExporter=exporter; }
  private analyticsCache?:{config:Config;routes:Route[];targets:{id:string;name:string;online:boolean;authorization:string;grants:string[]}[];at:number;until:number};
  analyticsTargets() {
    this.requireConfig();
    if(!this.enabled||this.stopped)return [];
    return this.analyticsRoutes().targets;
  }
  private analyticsRoutes() {
    const now=Date.now(),cache=this.analyticsCache;
    if(cache?.config===this.config&&now>=cache.at&&now<cache.until)return cache;
    const peers=new Map(this.config.peers.map(peer=>[peer.id,peer]));
    // Analytics follows one stable route while it is live. Dashboard status can still
    // use a fresher observation from another relay without invalidating a page cursor.
    const candidates=this.candidateRoutes(),routes=this.allRoutes(true,candidates).slice(0,127);
    const authorize=({path}:Route)=>{
      const peer=peers.get(path.at(-1)!)!;
      return hash(JSON.stringify([this.config.analyticsGeneration??0,peer.token,peer.group,path]));
    };
    let until=Infinity;
    const targets=routes.map(route=>{
      if(route.view.online&&route.view.fetchedAt!==null)until=Math.min(until,route.view.fetchedAt+DEVICE_MAX_AGE);
      // Records received over another route stay valid only while that route is still allowed.
      const grants=candidates.filter(candidate=>candidate!==route&&candidate.view.id===route.view.id).map(authorize);
      return {id:route.view.id,name:route.view.name,online:route.view.online,authorization:authorize(route),grants};
    });
    return this.analyticsCache={config:this.config,routes,targets,at:now,until};
  }
  private cancelAnalytics() {for(const owner of this.analyticsTransports)this.abortTransport(owner);this.analyticsTransports.clear();}
  async fetchAnalytics(id: string, input: AnalyticsPageRequest, trace: string[] = [], signal?: AbortSignal): Promise<AnalyticsPage> {
    this.requireConfig();const query=analyticsPageRequestSchema.parse(input),route=this.routes().find(route=>route.view.id===id);
    if(!this.enabled||this.stopped||!route||trace.includes(this.config.id)||trace.length>=32)throw new Error('분석 기기 연결을 확인할 수 없습니다.');
    const peer=this.config.peers.find(peer=>peer.id===route.path.at(-1));if(!peer)throw new Error('분석 기기 경로를 확인할 수 없습니다.');
    const epoch=this.configEpoch,owner=this.transport();this.analyticsTransports.add(owner);const abort=()=>this.abortTransport(owner);signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
    try {
      const params=new URLSearchParams({version:String(query.version),...(query.version !== 1 && query.revision !== undefined ? {revision:String(query.revision)} : {}),...(query.version===3&&query.knownOrigin?{knownOrigin:query.knownOrigin}:{}),...(query.version===3&&query.completed?{completed:'true'}:{}),from:String(query.from),to:String(query.to),cursor:query.cursor??'',target:id,trace:[...trace,this.config.id].join(',')});
      const result=analyticsPageSchema.parse(await this.send(peer.address,peer.port,`/v3/analytics?${params}`,peer.token,undefined,owner));
      this.requireConfig();if(owner.controller.signal.aborted||epoch!==this.configEpoch||!this.enabled||this.stopped||!this.config.peers.some(current=>current.id===peer.id&&current.token===peer.token&&current.address===peer.address&&current.port===peer.port)||result.deviceId!==id)throw new Error('분석 기기 연결 상태가 변경됐습니다. 결과를 반영하지 않았습니다.');
      return result;
    }catch(error){
      const status=(error as {status?:number}).status;
      // A 0.3.31 relay answers 400 or 403 for a device it cannot reach, so its last status observation decides.
      // 400 to a newer request can also mean that the device needs an older format.
      const legacy=route.path.length>1&&!route.view.online&&(status===403||status===400&&query.version===1);
      // Callers read an error without a status as a device that was not reached.
      if(status===504||legacy)throw new Error('기기에 연결하지 못했습니다. 앱 실행·Tailscale 연결·방화벽을 확인하세요.',{cause:error});
      throw error;
    }finally{signal?.removeEventListener('abort',abort);this.abortTransport(owner);this.analyticsTransports.delete(owner);}
  }
  private config: Config;
  private server?: Server;
  private startingServer?: Server;
  private closingServers = new Set<Promise<void>>();
  /** Too many failed attempts block the code until the user makes a new one. */
  private pairing: { code: string; expiresAt: number; attempts: number } | 'blocked' | null = null;
  // The server, a save and a check fail on their own, and each one clears its problem when it works again.
  private error?: string;
  private saveError?: string;
  private pollError?: string;
  private exportError?: string;
  private groupExportError?: string;
  private analyticsError?: string;
  private configError?: string;
  private writer?: StateFileWriter;
  readonly cacheFile: string;
  private cacheWorker?: Worker;
  private cacheWorkerFail?: (worker: Worker) => void;
  private cacheTimer?: NodeJS.Timeout;
  private cachePending = false;
  private cacheFlight?: Promise<void>;
  private cacheFlightShorten?: (deadline: number) => void;
  private cacheClosing?: Promise<void>;
  private cacheFlushTimeoutMs = 5000;
  private cacheCloseTimeoutMs = 2500;
  private cacheIdentity?: { root: string; dev: number; ino: number };
  private localExportCache?: { data: DeviceWire; baseBytes: number };
  private views = new Map<string, DeviceView>();
  private activePoll?: Poll;
  private pollStartup?: object;
  private pollFlight?: Promise<void>;
  private pollCursor?: string;
  private mutation?: Mutation;
  private incomingPair?: object;
  private configEpoch = 0;
  private stopped = false;
  readonly file: string;
  constructor(directory: string, private local: (id: string, name: string) => DeviceWire, private changed: () => void, private allowLoopback = false) {
    this.file = join(directory, 'devices.json'); this.cacheFile = join(directory, 'device-cache.json');
    this.config = { version: 1, id: randomUUID(), name: hostname().slice(0, 80) || '내 기기', enabled: false, address: '', port: DEVICE_PORT, peers: [], viewers: [] };
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 }); this.writer = new StateFileWriter(this.file);
      const bytes = this.writer.read(Number.MAX_SAFE_INTEGER);
      if (bytes) {
        this.config = configSchema.parse(JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)));
        for(const viewer of this.config.viewers)viewer.endpoint??=this.endpoint();
      }
      const identity = statSync(directory); this.cacheIdentity = { root: realpathSync(directory), dev: identity.dev, ino: identity.ino };
      if (this.config.cacheEpoch && this.config.peers.length) try {
        const cached = new StateFileWriter(this.cacheFile).read(128 * 1024 * 1024);
        const cache = cached ? deviceCacheSchema.parse(JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(cached))) : null;
        if (cache?.epoch === this.config.cacheEpoch) {
          const observations = new Map<string, typeof cache.peers[number]>();
          for (const peer of cache.peers) if (!observations.has(peer.id)) observations.set(peer.id, peer);
          this.config.peers = this.config.peers.map(peer => ({ ...peer, ...observations.get(peer.id) }));
          const names = new Map(this.config.peers.map(peer => [peer.id, peer.name]));
          this.config.viewers = this.config.viewers.map(viewer => ({ ...viewer, name: names.get(viewer.id) ?? viewer.name }));
        }
      } catch { /* Observation cache is disposable; permissions remain authoritative. */ }
    }
    catch (error) {
      // A JSON error can quote the stored tokens. Name only the field or code.
      const issue = error instanceof z.ZodError ? error.issues[0] : undefined;
      const reason = issue ? `${issue.path.join('.')} ${issue.code}`.trim() : error instanceof SyntaxError ? 'JSON' : (error as NodeJS.ErrnoException).code ?? '';
      this.configError = `기기 설정 파일을 읽지 못해 변경과 연결을 중지했습니다. ${this.file}의 원본을 백업하고 정상 파일을 복원·수정한 뒤 앱을 다시 시작하세요.${reason && ` (${reason})`}`;
    }
    for (const p of this.config.peers) this.views.set(p.id, { id: p.id, name: p.name, local: false, online: false, fetchedAt: p.fetchedAt, data: p.data });
  }
  private valid(address: string) { return tailscaleAddress(address) || (this.allowLoopback && address === '127.0.0.1'); }
  addresses() { return [...new Set(Object.values(networkInterfaces()).flatMap(items => (items ?? []).map(i => i.address)).filter(a => this.valid(a)))]; }
  private storageFault() {
    this.configError = `기기 설정의 저장 위치나 저장 결과를 확인할 수 없습니다. ${this.file}의 원본을 보존하고 정상 폴더·파일을 복원한 뒤 앱을 다시 시작하세요.`;
    this.close();
  }
  private requireConfig() {
    if (this.configError) throw new Error(this.configError);
    try { if (!this.writer) throw new Error('기기 설정을 확인할 수 없습니다.'); this.writer.assertTarget(); }
    catch { this.storageFault(); throw new Error(this.configError); }
  }
  private transport(): TransportOwner { return { controller: new AbortController(), requests: new Set() }; }
  private abortTransport(owner: TransportOwner) {
    owner.controller.abort();
    for (const req of owner.requests) req.destroy(new Error('기기 연결 상태가 변경되었습니다. 다시 시도하세요.'));
    owner.requests.clear();
  }
  private cancelPoll(owner = this.activePoll) {
    if (!owner) return;
    if (this.activePoll === owner) this.activePoll = undefined;
    if (owner.flush) clearTimeout(owner.flush);
    owner.ready.clear(); this.abortTransport(owner.transport);
  }
  private acquire(keepPollStartup = false): Mutation {
    this.requireConfig();
    if (this.mutation) throw new Error('기기 연결을 처리 중입니다. 한쪽 기기에서 잠시 후 재시도하세요.');
    this.cancelPoll(); this.cancelAnalytics(); if (!keepPollStartup) this.pollStartup = undefined;
    const owner = { epoch: ++this.configEpoch, transport: this.transport() }; this.mutation = owner; return owner;
  }
  private release(owner: Mutation) { this.abortTransport(owner.transport); if (this.mutation === owner) this.mutation = undefined; }
  private assertOwner(owner: Mutation) {
    this.requireConfig();
    if (this.mutation !== owner || this.configEpoch !== owner.epoch) throw new Error('기기 연결 상태가 변경되었습니다. 다시 시도하세요.');
  }
  private get polling() { return !!this.activePoll || !!this.pollStartup; }
  get enabled() { return !this.configError && this.config.enabled; }
  private endpoint(){return {address:this.config.address,port:this.config.port};}
  private endpointChanged(endpoint:z.infer<typeof endpointSchema>|undefined){
    return !endpoint||endpoint.address!==this.config.address||endpoint.port!==this.config.port;
  }
  snapshot(): DevicesSnapshot {
    if (!this.configError) try { this.requireConfig(); } catch { /* The optional service remains available for recovery guidance. */ }
    const c = this.config;
    const enabled = this.enabled;
    const routes = enabled ? this.allRoutes() : [];
    const reconnect = c.viewers.length ? new Set(c.viewers.filter(v => this.endpointChanged(v.endpoint)).map(v => v.id)) : undefined;
    let local: DeviceView | undefined;
    if (enabled) {
      try { local = { id: c.id, name: c.name, local: true, online: true, fetchedAt: Date.now(), data: this.exportLocal() }; }
      catch { local = { id: c.id, name: c.name, local: true, online: false, fetchedAt: null, error: this.exportError }; }
    }
    return { configStatus: this.configError ? 'invalid' : 'ready', enabled, id: c.id, name: c.name, address: c.address, port: c.port, addresses: this.addresses(), listening: !!this.server?.listening, error: this.configError ?? this.error ?? this.saveError ?? this.pollError ?? (enabled ? this.exportError ?? this.groupExportError ?? this.analyticsError : undefined),
      ...(this.pairing === 'blocked' ? { pairing: null, pairingBlocked: true as const }
        : { pairing: this.pairing && this.pairing.expiresAt > Date.now() ? { code: this.pairing.code, expiresAt: this.pairing.expiresAt } : null }),
      peers: c.peers.length ? c.peers.map(p => ({ id: p.id, name: p.name, address: p.address, port: p.port, group: p.group, ...(reconnect?.has(p.id) ? { requiresPairing: true } : {}) })) : [],
      viewers: c.viewers.length ? c.viewers.map(v => ({ id: v.id, name: v.name, createdAt: v.createdAt, ...(reconnect?.has(v.id) ? { requiresPairing: true } : {}) })) : [],
      ...(routes.length > 127 ? { omittedRoutes: routes.length - 127 } : {}),
      ...(c.outgoing && (c.outgoing.remote || c.outgoing.expiresAt > Date.now()) ? { pendingPair: { attempt: c.outgoing.attempt, requiresPairing: this.endpointChanged(c.outgoing.endpoint), address: c.outgoing.address, port: c.outgoing.port, expiresAt: c.outgoing.remote ? null : c.outgoing.expiresAt } } : {}),
      devices: local ? [local, ...routes.slice(0, 127).map(r => r.view)] : [],
    };
  }
  private exportLocal() {
    try {
      const raw = this.local(this.config.id, this.config.name);
      const cached = this.localExportCache;
      if (cached && raw && typeof raw === 'object' && Object.getPrototypeOf(raw) === Object.prototype
          && typeof raw.at === 'number' && Number.isFinite(raw.at) && raw.at >= 0 && raw.at <= 8_640_000_000_000_000) {
        const atLength = String(raw.at).length;
        if (cached.baseBytes + atLength <= DEVICE_MAX_BODY_BYTES && isDeepStrictEqual({ ...raw, at: cached.data.at }, cached.data)) {
          this.exportError = undefined;
          return structuredClone({ ...cached.data, at: raw.at });
        }
      }
      const data = parseDeviceExport(raw);
      const atLength = String(data.at).length;
      const baseBytes = deviceJsonBytes({ version: 2, local: data, relayed: [] }) - atLength;
      this.localExportCache = { data: structuredClone(data), baseBytes };
      this.exportError = undefined;
      return data;
    } catch (cause) {
      this.localExportCache = undefined;
      const error = cause instanceof DeviceExportError ? cause : new DeviceExportError('invalid', cause);
      this.exportError = explained(error.message, error.cause).message;
      throw error;
    }
  }
  private age(at: number | null) { const now = Date.now(); return at !== null && at <= now ? now - at : DEVICE_MAX_AGE + 1; }
  private routes() { return this.analyticsRoutes().routes; }
  private allRoutes(analytics=false,candidates=this.candidateRoutes()): Route[] {
    const routes = new Map<string, Route>();
    for (const route of candidates) {
      const previous = routes.get(route.view.id);
      if (!previous || (route.view.online && !previous.view.online)){routes.set(route.view.id,route);continue;}
      if(route.view.online!==previous.view.online)continue;
      const shorter=route.path.length<previous.path.length;
      const preferred=analytics
        ?shorter||route.path.length===previous.path.length&&route.path.join(',')<previous.path.join(',')
        :(route.view.fetchedAt??0)>(previous.view.fetchedAt??0)||route.view.fetchedAt===previous.view.fetchedAt&&shorter;
      if(preferred)routes.set(route.view.id,route);
    }
    return [...routes.values()];
  }
  private candidateRoutes(): Route[] {
    const directIds = new Set(this.config.peers.map(peer => peer.id));
    const routes: Route[] = this.config.peers.map(peer => {
      const direct = this.views.get(peer.id) ?? { id: peer.id, name: peer.name, local: false, online: false, fetchedAt: null };
      return { view: { ...direct, online: direct.online && this.age(direct.fetchedAt) < DEVICE_MAX_AGE }, path: [peer.id], shareable: !!peer.group };
    });
    for (const [index, peer] of this.config.peers.entries()) {
      if (!peer.group) continue;
      const direct = routes[index].view;
      for (const relay of peer.relayed ?? []) {
        if (relay.path.includes(this.config.id) || relay.path.at(-1) !== peer.id || relay.path.length >= 32 || directIds.has(relay.data.id)) continue;
        const age = relay.ageMs + this.age(peer.fetchedAt);
        routes.push({ path: relay.path, shareable: true, view: { id: relay.data.id, name: relay.data.name, local: false,
          online: direct.online && relay.online && age < DEVICE_MAX_AGE, fetchedAt: peer.fetchedAt === null ? null : Math.max(0, peer.fetchedAt - relay.ageMs), data: relay.data, via: peer.name } });
      }
    }
    return routes;
  }
  private groupData(viewerId: string) {
    return deviceGroupSchema.parse({ version: 2, local: this.exportLocal(),
      relayed: this.allRoutes().filter(r => r.shareable && r.view.data && !r.path.includes(viewerId)).slice(0, 127).map(r => ({ data: r.view.data, path: [...r.path, this.config.id], ageMs: this.age(r.view.fetchedAt), online: r.view.online })),
    });
  }
  private commit(next: Config, apply: () => void = () => {}) {
    this.requireConfig();
    const candidate = configSchema.parse({ ...next, cacheEpoch: randomUUID() }); let warning: StatePublicationError | undefined;
    try { this.writer!.write(JSON.stringify({ ...candidate, peers: candidate.peers.map(({ data: _data, relayed: _relayed, ...peer }) => ({ ...peer, fetchedAt: null })) })); }
    catch (error) {
      if (error instanceof StatePublicationError && error.publication === 'published-verified') warning = error;
      else { if (error instanceof StatePublicationError && error.publication === 'publication-unknown') this.storageFault(); throw error; }
    }
    // Revoke the last peer's observations too, but a local-only configuration
    // never needs an empty cache worker competing for the first directory lock.
    const updateCache = this.config.peers.length > 0 || candidate.peers.length > 0;
    this.config = candidate; this.analyticsCache=undefined; this.localExportCache=undefined; apply();
    if (updateCache) this.queueCache();
    this.saveError = warning?.message;
    return warning;
  }
  async start(inheritedOwner?: Mutation) {
    if (!this.enabled || this.server?.listening || this.startingServer || this.stopped) return;
    let owner: Mutation | undefined, server: Server | undefined;
    try {
      owner = inheritedOwner ?? this.acquire(true); this.assertOwner(owner);
      if (this.server && !this.server.listening) { await this.closeServer(); this.assertOwner(owner); }
      if (!this.valid(this.config.address) || !this.addresses().includes(this.config.address)) throw new Error('이 기기의 Tailscale IP를 확인하세요. Tailscale 연결 후 다시 시도합니다.');
      server = createServer((req, res) => { void this.handle(req, res).catch(error => {
        if (error instanceof StatePublicationError) {
          this.saveError = explained('다른 기기의 연결 요청을 저장하지 못했습니다.', error).message; this.changed();
        }
        if (!res.headersSent) this.reply(res, 400, { error: '요청을 처리할 수 없습니다.' }); else res.destroy(); }); });
      const ownedServer = server;
      this.startingServer = ownedServer;
      server.requestTimeout = 5000; server.headersTimeout = 5000; server.keepAliveTimeout = 1000; server.maxConnections = 32;
      let onStartupError: ((error: Error) => void) | undefined;
      ownedServer.on('error', error => {
        if (onStartupError) { onStartupError(error); return; }
        if (this.server === ownedServer) {
          this.error = '기기 연결 서버 오류입니다. 설정을 다시 저장해 주세요.';
          if (!ownedServer.listening) {
            this.server = undefined;
            void this.stopServer(ownedServer);
          }
          this.changed();
        }
      });
      ownedServer.on('close', () => {
        if (onStartupError) return;
        if (this.server === ownedServer) {
          this.server = undefined;
          if (!this.stopped) this.changed();
        }
      });
      this.server = server;
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => { onStartupError = undefined; ownedServer.removeListener('close', onClose); ownedServer.removeListener('listening', onListen); };
        const onError = (error: Error) => { cleanup(); reject(error); };
        const onClose = () => onError(new Error('기기 서버 시작이 취소되었습니다.'));
        const onListen = () => { cleanup(); resolve(); };
        onStartupError = onError;
        ownedServer.once('close', onClose); ownedServer.once('listening', onListen);
        try { ownedServer.listen(this.config.port, this.config.address); } catch (error) { onError(error as Error); }
      });
      this.assertOwner(owner);
      if (this.server !== server || this.stopped || !this.config.enabled) throw new Error('기기 연결 상태가 변경되었습니다. 다시 시도하세요.');
      const address = server.address();
      if (typeof address === 'object' && address && this.config.port === 0 && this.allowLoopback) this.commit({ ...this.config, port: address.port });
      if (!this.config.cacheEpoch) this.commit(this.config);
      this.error = undefined;
    } catch (error) {
      if (server) { if (this.server === server) this.server = undefined; await this.stopServer(server); }
      if (!owner || this.mutation === owner) this.error = (error as NodeJS.ErrnoException).code === 'EADDRINUSE' ? '이 포트는 사용 중입니다. 다른 포트로 저장하세요.' : (error as NodeJS.ErrnoException).code ? 'Tailscale IP에 연결하지 못했습니다. 네트워크와 포트를 확인하세요.' : (error as Error).message;
    } finally {
      if (server && this.startingServer === server) this.startingServer = undefined;
      if (owner && !inheritedOwner) this.release(owner);
      this.changed();
    }
  }
  private stopServer(server: Server): Promise<void> {
    const closing = new Promise<void>(resolve => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      server.once('close', finish);
      try { server.closeAllConnections(); server.close(finish); } catch { finish(); }
    });
    this.closingServers.add(closing);
    void closing.finally(() => this.closingServers.delete(closing));
    return closing;
  }
  private closeServer(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    return server ? this.stopServer(server) : Promise.resolve();
  }
  close() {
    this.cancelAnalytics();
    this.analyticsCache=undefined; this.localExportCache=undefined; this.stopped = true; this.configEpoch++; this.pollStartup = undefined; this.cancelPoll();
    if (this.mutation) this.abortTransport(this.mutation.transport);
    this.mutation = undefined; this.incomingPair = undefined; this.pairing = null; void this.closeServer();
    const deadline = performance.now() + this.cacheCloseTimeoutMs;
    this.cacheFlightShorten?.(deadline);
    this.cacheClosing ??= this.flushCache(deadline).finally(async () => {
      const worker = this.cacheWorker;
      this.cacheWorker = undefined;
      await worker?.terminate().catch(() => {});
    }).catch(() => {});
  }
  async configure(input: { enabled: boolean; name: string; address: string; port: number }) {
    this.requireConfig(); nameSchema.parse(input.name);
    if (input.enabled && (!this.valid(input.address) || !this.addresses().includes(input.address))) throw new Error('이 기기에 연결된 Tailscale IP를 선택하세요.');
    if (!Number.isInteger(input.port) || input.port > 65535 || input.port < (this.allowLoopback ? 0 : 1024)) throw new Error('포트는 1024–65535 사이여야 합니다.');
    const owner = this.acquire();
    try {
      let closed: Promise<void> = Promise.resolve();
      const warning = this.commit({ ...this.config, incoming: undefined, ...(!input.enabled ? { outgoing: undefined,analyticsGeneration:(this.config.analyticsGeneration??0)+1 } : {}), enabled: input.enabled, name: input.name.trim(), address: input.address, port: input.port }, () => {
        closed = this.closeServer(); this.pairing = null; this.stopped = false;
        this.error = undefined; this.pollError = undefined;
        this.views = new Map([...this.views].map(([id, view]) => [id, { ...view, online: false }]));
      });
      await closed;
      await this.start(owner);
      if (warning) { this.saveError = warning.message; throw warning; }
    } finally { this.release(owner); this.changed(); }
  }
  createPairing() {
    const owner = this.acquire();
    try {
      if (!this.config.enabled || !this.server?.listening) throw new Error('기기 연결을 켜고 Tailscale IP를 먼저 저장하세요.');
      if (this.config.incoming) this.commit({ ...this.config, incoming: undefined });
      this.pairing = { code: 'rd3.' + randomBytes(9).toString('base64url'), expiresAt: Date.now() + 5 * 60_000, attempts: 0 };
    } finally { this.release(owner); this.changed(); }
  }
  revoke(id: string) {
    const owner = this.acquire();
    try {
      const group = this.config.viewers.some(v => v.id === id && v.group);
      const warning = this.commit({ ...this.withoutPair(id), viewers: this.config.viewers.filter(v => v.id !== id), peers: group ? this.config.peers.filter(p => p.id !== id) : this.config.peers }, () => { if (group) this.views.delete(id); });
      if (warning) throw warning;
    } finally { this.release(owner); this.changed(); }
  }
  remove(id: string) {
    const owner = this.acquire();
    try {
      const group = this.config.peers.some(p => p.id === id && p.group);
      const warning = this.commit({ ...this.withoutPair(id), viewers: group ? this.config.viewers.filter(v => v.id !== id) : this.config.viewers, peers: this.config.peers.filter(p => p.id !== id) }, () => this.views.delete(id));
      if (warning) throw warning;
    } finally { this.release(owner); this.changed(); }
  }
  private hasPairCapacity(id?: string) {
    const now = Date.now(), { incoming, outgoing, peers, viewers } = this.config;
    const reserved = [id ?? 'new'];
    if (incoming && incoming.expiresAt > now) reserved.push(incoming.id);
    if (outgoing && (outgoing.remote || outgoing.expiresAt > now)) reserved.push(outgoing.remote?.id ?? outgoing.pinnedId ?? 'outgoing');
    return [peers, viewers].every(list => new Set([...list.map(entry => entry.id), ...reserved]).size <= 32);
  }
  private withoutPair(id: string): Config {
    const { outgoing, incoming } = this.config;
    return { ...this.config, outgoing: outgoing?.pinnedId === id || outgoing?.remote?.id === id ? undefined : outgoing,
      incoming: incoming?.id === id ? undefined : incoming };
  }
  private activate(next: Config, remote: z.infer<typeof pairResponse>, address: string, port: number, localToken: string, attempt?: string) {
    const peer: Peer = { id: remote.id, name: remote.name, address, port, token: remote.token, fetchedAt: null, group: true, pairAttempt: attempt };
    const outgoing = next.outgoing;
    return this.commit({ ...next, incoming: next.incoming?.id === remote.id ? undefined : next.incoming,
      outgoing: outgoing && (outgoing.remote?.id === remote.id || outgoing.pinnedId === remote.id || outgoing.address === address && outgoing.port === port) ? undefined : outgoing,
      viewers: [...next.viewers.filter(v => v.id !== remote.id), { id: remote.id, name: remote.name, hash: hash(localToken), endpoint:this.endpoint(), createdAt: Date.now(), group: true }],
      peers: [...next.peers.filter(p => p.id !== remote.id), peer],
    }, () => this.views.set(peer.id, { id: peer.id, name: peer.name, local: false, online: false, fetchedAt: null }));
  }
  cancelPair(attempt:string){
    const owner=this.acquire();
    try{
      if(this.config.outgoing?.attempt!==attempt)throw new Error('진행 중인 기기 연결을 확인할 수 없습니다.');
      const warning=this.commit({...this.config,outgoing:undefined});
      if(warning)throw warning;
    }finally{this.release(owner);this.changed();}
  }
  async resumePair() {
    const owner = this.acquire();
    try { await this.completePair(owner); }
    finally { this.release(owner); this.changed(); }
    await this.poll();
  }
  private async completePair(owner: Mutation, code?: string) {
    let pending = this.config.outgoing;
    if (!pending || !this.enabled || !this.server?.listening || this.stopped) throw new Error('진행 중인 기기 연결을 확인할 수 없습니다.');
    if(this.endpointChanged(pending.endpoint))throw new Error('연결을 시작할 때와 같은 IP와 포트인지 확인할 수 없습니다. 연결 대기를 취소하고 새 코드로 다시 연결하세요.');
    const receipt = { id: this.config.id, attempt: pending.attempt };
    try {
      if (!pending.remote) {
        const result = await this.send(pending.address, pending.port, code ? '/v3/pair/prepare' : '/v3/pair/recover', code ? undefined : pending.token,
          code ? { ...receipt, name: this.config.name, port: this.config.port, code, token: pending.token } : receipt, owner.transport);
        this.assertOwner(owner);
        const remote = pairResponse.parse(result);
        if (remote.id === this.config.id || pending.pinnedId && remote.id !== pending.pinnedId) throw new Error('기기 ID가 변경되었습니다. 연결을 삭제하고 다시 등록하세요.');
        pending = { ...pending, remote };
        const warning = this.commit({ ...this.config, outgoing: pending }); if (warning) throw warning;
      }
      const confirmed = await this.send(pending.address, pending.port, '/v3/pair/confirm', pending.token, receipt, owner.transport);
      this.assertOwner(owner);
      const ack = pairReceipt.parse(confirmed);
      if (ack.id !== pending.remote!.id || ack.attempt !== pending.attempt) throw new Error('기기 연결 결과를 확인할 수 없습니다.');
      const warning = this.activate({ ...this.config, outgoing: undefined }, pending.remote!, pending.address, pending.port, pending.token, pending.attempt);
      if (warning) throw warning;
    } catch (error) {
      this.assertOwner(owner);
      if ([401, 410, 429].includes((error as {status?:number}).status ?? 0))
        this.commit({ ...this.config, outgoing: undefined });
      throw error;
    }
  }
  async add(address: string, port: number, code: string) {
    const owner = this.acquire();
    try {
      if (!this.config.enabled || !this.server?.listening) throw new Error('기기 연결을 켜고 이 기기의 IP를 먼저 저장하세요.');
      if (!this.valid(address) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('올바른 Tailscale IP와 포트를 입력하세요.');
      const existing = this.config.peers.find(p => p.address === address && p.port === port);
      if (address === this.config.address && port === this.config.port) throw new Error('이 기기는 이미 대시보드에 포함되어 있습니다.');
      if (this.config.outgoing?.remote || this.config.outgoing && this.config.outgoing.expiresAt > Date.now()) {
        const pending = this.config.outgoing;
        if (pending.address !== address || pending.port !== port || pending.codeHash !== hash(code)) throw new Error('진행 중인 기기 연결의 결과를 먼저 확인하세요.');
        await this.completePair(owner);
      } else if (!this.hasPairCapacity(existing?.id)) {
        throw new Error('직접 연결할 기기는 최대 32대입니다. 기존 연결을 먼저 해제하세요.');
      } else if (code.startsWith('rd3.')) {
        const ready = await this.send(address, port, '/v3/pair/ready', undefined, undefined, owner.transport);
        z.object({ version: z.literal(3) }).parse(ready);
        this.assertOwner(owner);
        const warning = this.commit({ ...this.config, outgoing: { endpoint:this.endpoint(), address, port, codeHash: hash(code), attempt: randomUUID(), token: randomBytes(32).toString('hex'),
          pinnedId: existing?.id, expiresAt: Date.now() + 300000 } });
        if (warning) throw warning;
        await this.completePair(owner, code);
      } else {
        const token = randomBytes(32).toString('hex');
        let result: z.infer<typeof pairResponse>;
        try { result = pairResponse.parse(await this.send(address, port, '/v2/pair', undefined, { id: this.config.id, name: this.config.name, code, port: this.config.port, token }, owner.transport)); }
        catch (error) {
          if ((error as { status?: number }).status !== undefined || owner.transport.controller.signal.aborted
            || ['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL'].includes(((error as Error).cause as NodeJS.ErrnoException | undefined)?.code ?? '')) throw error;
          throw new Error('구버전 기기에 연결이 저장되었을 수 있습니다. 상대 기기에서 새 코드를 만들어 다시 연결하세요.');
        }
        this.assertOwner(owner);
        if (!this.config.enabled || !this.server?.listening || this.stopped) throw new Error('기기 연결 상태가 변경되었습니다. 다시 시도하세요.');
        if (result.id === this.config.id) throw new Error('같은 기기 ID입니다. 기기 설정 파일을 복사하지 마세요.');
        if (existing && result.id !== existing.id) throw new Error('기기 ID가 변경되었습니다. 연결을 삭제하고 다시 등록하세요.');
        let warning: StatePublicationError | undefined;
        try { warning = this.activate(this.config, result, address, port, token); }
        catch (error) {
          if (this.configError) throw error;
          throw new Error('상대 기기에 연결이 저장되었지만 이 기기의 설정을 저장하지 못했습니다. 상대 기기에서 새 코드를 만들어 다시 연결하세요.');
        }
        if (warning) throw warning;
      }
    } finally { this.release(owner); this.changed(); }
    await this.poll();
  }
  /** A running check may have asked a device before the user did, so its answer can be the old one. */
  async refresh() {
    if (this.polling) await this.pollFlight;
    if (this.polling) await this.pollFlight; else await this.poll();
  }
  async poll() {
    if (!this.enabled || this.polling || this.stopped || this.mutation) return;
    await (this.pollFlight = this.runPoll());
  }
  private async runPoll() {
    const startup = {}; this.pollStartup = startup;
    let owner: Poll | undefined, budget: NodeJS.Timeout | undefined;
    try {
      await this.start();
      if (this.pollStartup !== startup || !this.enabled || this.stopped || this.mutation) return;
      this.pollStartup = undefined;
      const { incoming, outgoing } = this.config;
      if (incoming && incoming.expiresAt <= Date.now() || outgoing && !outgoing.remote && outgoing.expiresAt <= Date.now()) {
        this.commit({ ...this.config, incoming: incoming && incoming.expiresAt > Date.now() ? incoming : undefined, outgoing: outgoing && (outgoing.remote || outgoing.expiresAt > Date.now()) ? outgoing : undefined });
      }
      const peers = [...this.config.peers], cursor = peers.findIndex(peer => peer.id === this.pollCursor);
      if (cursor > 0) peers.push(...peers.splice(0, cursor));
      owner = { epoch: this.configEpoch, transport: this.transport(), ready: new Map() }; this.activePoll = owner;
      const cycle = owner, deadline = Date.now() + POLL_BUDGET;
      budget = setTimeout(() => this.cancelPoll(cycle), POLL_BUDGET);
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(POLL_CONCURRENCY, peers.length) }, async () => {
        while (this.pollCurrent(cycle) && next < peers.length && Date.now() < deadline) {
          const peer = peers[next++]; this.pollCursor = peers[next % peers.length]?.id;
          if (!this.pollPeerCurrent(cycle, peer)) return;
          let result: Observation;
          try {
            const started = Date.now();
            const reply = await this.send(peer.address, peer.port, peer.group ? '/v2/status' : '/v1/status', peer.token, undefined, cycle.transport);
            if (!this.pollPeerCurrent(cycle, peer)) return;
            const group = peer.group ? deviceGroupSchema.parse(reply) : null;
            const data = group?.local ?? deviceWireSchema.parse(reply);
            if (data.id !== peer.id) throw new Error('기기 ID가 변경되었습니다. 연결을 삭제하고 다시 등록하세요.');
            const fetchedAt = Date.now();
            result = { source: peer, peer: { ...peer, name: data.name, fetchedAt, data,
              relayed: group?.relayed.filter(r => !r.path.includes(this.config.id) && r.path.at(-1) === peer.id).map(r => ({ ...r, ageMs: r.ageMs + Math.max(0, fetchedAt - started) })),
            }, view: { id: peer.id, name: data.name, local: false, online: true, fetchedAt, data } };
          } catch (error) {
            if (!this.pollPeerCurrent(cycle, peer)) return;
            result = { source: peer, peer, view: { id: peer.id, name: peer.name, local: false, online: false, fetchedAt: peer.fetchedAt, data: peer.data, error: error instanceof z.ZodError ? '호환되지 않는 기기 응답입니다. 두 앱을 업데이트하세요.' : (error as Error).message } };
          }
          if (!this.pollPeerCurrent(cycle, peer)) return;
          cycle.ready.set(peer.id, result);
          if (!cycle.flush) cycle.flush = setTimeout(() => { cycle.flush = undefined; this.publishObservations(cycle); }, 100);
        }
      }));
      if (this.pollError && this.pollCurrent(cycle)) { this.pollError = undefined; this.changed(); }
      this.publishObservations(cycle);
    } catch (error) { if (this.pollStartup === startup || owner && this.activePoll === owner) this.pollError = errorMessage(error); }
    finally {
      if (budget) clearTimeout(budget);
      if (this.pollStartup === startup) { this.pollStartup = undefined; this.changed(); }
      if (owner && this.activePoll === owner) this.cancelPoll(owner);
    }
  }
  private pollCurrent(owner: Poll) {
    return this.activePoll === owner && !owner.transport.controller.signal.aborted && owner.epoch === this.configEpoch && this.enabled && !this.stopped && !this.mutation;
  }
  private pollPeerCurrent(owner: Poll, peer: Peer) {
    return this.pollCurrent(owner) && this.config.peers.some(current => current.id === peer.id && current.address === peer.address && current.port === peer.port && current.token === peer.token && current.group === peer.group);
  }
  private publishObservations(owner: Poll) {
    if (!this.pollCurrent(owner) || !owner.ready.size) return;
    const results = new Map(owner.ready); owner.ready.clear();
    if ([...results.values()].some(result => !this.pollPeerCurrent(owner, result.source))) return;
    try {
      let changed = false, cacheChanged = false;
      for (const [id, result] of results) {
        const previous = this.views.get(id);
        if (!previous || previous.online !== result.view.online || previous.error !== result.view.error || previous.fetchedAt !== result.view.fetchedAt || previous.data !== result.view.data) { this.views.set(id, result.view); changed = true; }
        if (result.peer !== result.source) cacheChanged = true;
      }
      if (changed||cacheChanged) this.analyticsCache=undefined;
      if (cacheChanged) {
        this.config.peers = this.config.peers.map(peer => results.get(peer.id)?.peer ?? peer);
        this.config.viewers = this.config.viewers.map(viewer => { const result = results.get(viewer.id); return result?.view.online ? { ...viewer, name: result.peer.name } : viewer; });
        this.queueCache();
      }
      if (changed) this.changed();
    } catch (error) {
      if (this.activePoll === owner) { this.pollError = errorMessage(error); this.cancelPoll(owner); this.changed(); }
    }
  }
  private queueCache() {
    if (!this.config.cacheEpoch || this.stopped || this.configError) return;
    this.cachePending = true;
    if (!this.cacheTimer) { this.cacheTimer = setTimeout(() => { this.cacheTimer = undefined; void this.flushCache(); }, 500); this.cacheTimer.unref(); }
  }
  private cacheWorkerPath() { return deviceCacheWorkerPath(); }
  private ensureCacheWorker(): Worker {
    if (this.cacheWorker) return this.cacheWorker;
    const worker = new Worker(this.cacheWorkerPath(), {
      workerData: { file: this.cacheFile, ...this.cacheIdentity },
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    });
    const onStop = () => {
      if (this.cacheWorker === worker) this.cacheWorker = undefined;
      this.cacheWorkerFail?.(worker);
    };
    worker.on('error', () => {
      onStop();
      void worker.terminate().catch(() => {});
    });
    worker.once('exit', onStop);
    worker.unref();
    this.cacheWorker = worker;
    return worker;
  }
  async drain() { await Promise.all([this.cacheClosing ?? this.flushCache(), ...this.closingServers]); }
  private async flushCache(deadline?: number): Promise<void> {
    if (this.cacheTimer) { clearTimeout(this.cacheTimer); this.cacheTimer = undefined; }
    if (this.cacheFlight) {
      if (deadline !== undefined) this.cacheFlightShorten?.(deadline);
      await this.cacheFlight.catch(() => {});
      if (this.cachePending && (deadline === undefined || performance.now() < deadline)) return this.flushCache(deadline);
      return;
    }
    if (!this.cachePending || !this.cacheIdentity || !this.config.cacheEpoch || this.configError) return;
    this.cachePending = false;
    const payload = { version: 1, epoch: this.config.cacheEpoch, peers: this.config.peers.map(({ id, name, fetchedAt, data, relayed }) => ({ id, name, fetchedAt, data, relayed })) };
    let timedOut = false;
    try {
      this.requireConfig();
      const worker = this.ensureCacheWorker();
      const timeoutMs = deadline !== undefined
        ? Math.max(1, deadline - performance.now())
        : (this.stopped ? this.cacheCloseTimeoutMs : this.cacheFlushTimeoutMs);
      let currentDeadline = performance.now() + timeoutMs;
      let timer: NodeJS.Timeout | undefined;
      const flight = new Promise<void>((resolve, reject) => {
        let settled = false;
        const onWorkerStop = (stoppedWorker: Worker) => { if (stoppedWorker === worker) error(); };
        const cleanup = () => {
          if (timer) { clearTimeout(timer); timer = undefined; }
          this.cacheFlightShorten = undefined;
          if (this.cacheWorkerFail === onWorkerStop) this.cacheWorkerFail = undefined;
          worker.removeListener('message', message);
        };
        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (err) reject(err); else resolve();
        };
        const message = (result: { ok: boolean }) => finish(result.ok ? undefined : new Error('cache'));
        const error = () => { if (this.cacheWorker === worker) this.cacheWorker = undefined; finish(new Error('cache')); };
        const expire = () => {
          if (settled) return;
          timedOut = true;
          if (this.cacheWorker === worker) this.cacheWorker = undefined;
          void worker.terminate().catch(() => {});
          finish(new Error('cache-timeout'));
        };
        const arm = (nextDeadline: number) => {
          if (settled) return;
          if (timer) clearTimeout(timer);
          currentDeadline = nextDeadline;
          timer = setTimeout(expire, Math.max(1, nextDeadline - performance.now()));
          timer.unref();
        };
        this.cacheFlightShorten = (nextDeadline: number) => {
          if (nextDeadline < currentDeadline) arm(nextDeadline);
        };
        this.cacheWorkerFail = onWorkerStop;
        arm(currentDeadline);
        worker.once('message', message);
        try { worker.postMessage(payload); } catch { void worker.terminate().catch(() => {}); error(); }
      });
      this.cacheFlight = flight.finally(async () => {
        if (this.cacheWorker === worker && !this.cachePending && (!this.enabled || !this.config.peers.length)) {
          this.cacheWorker = undefined;
          await worker.terminate().catch(() => {});
        }
      });
      await this.cacheFlight;
    } catch { /* A failed observation cache write never changes connection permissions. */ }
    finally {
      this.cacheFlight = undefined;
      this.cacheFlightShorten = undefined;
      if (timedOut && this.stopped) this.cachePending = false;
    }
  }
  private async send(address: string, port: number, path: string, token?: string, body?: unknown, owner?: TransportOwner): Promise<unknown> {
    if (!this.valid(address) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('올바른 Tailscale IP와 포트를 입력하세요.');
    if (owner?.controller.signal.aborted) throw new Error('기기 연결 상태가 변경되었습니다. 다시 시도하세요.');
    const data = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      let settled = false, timer: NodeJS.Timeout | undefined, received: IncomingMessage | undefined;
      const finish = (error?: Error, value?: unknown) => {
        if (settled) return; settled = true;
        if (timer) clearTimeout(timer);
        owner?.controller.signal.removeEventListener('abort', abort);
        owner?.requests.delete(req);
        if (error) reject(error); else resolve(value);
      };
      const req = request({ hostname: address, localAddress: this.config.address, port, path, method: data ? 'POST' : 'GET', agent: false, headers: { 'Content-Type': 'application/json', ...(data ? { 'Content-Length': Buffer.byteLength(data) } : featureHeaders), ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, res => {
        received = res;
        const chunks: Buffer[] = []; let size = 0;
        res.on('data', chunk => { size += chunk.length; if (size > DEVICE_MAX_BODY_BYTES) { const error = new Error('기기 응답이 너무 큽니다.'); finish(error); req.destroy(error); } else chunks.push(chunk); });
        res.on('error', () => finish(new Error('기기 응답이 중단되었습니다.')));
        res.on('aborted', () => finish(new Error('기기 응답이 중단되었습니다.')));
        res.on('end', () => {
          if (res.statusCode !== 200) {
            let failure: unknown; try { failure = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { failure = null; }
            const kind = failure && typeof failure === 'object' && 'error' in failure ? failure.error : undefined;
            finish(Object.assign(new Error(res.statusCode === 409 && kind === 'pairing-busy' ? '양쪽 기기에서 연결을 동시에 처리 중입니다. 한쪽 기기에서 잠시 후 재시도하세요.'
              : res.statusCode === 409 && kind === 'device-limit' ? '직접 연결할 기기는 최대 32대입니다. 기존 연결을 먼저 해제하세요.'
              : res.statusCode === 503 && kind === 'export-too-large' ? '상대 기기의 공유 데이터가 전송 크기 한도를 넘었습니다. 공유할 계정이나 연결 수를 줄인 뒤 새로고침하세요.'
              : res.statusCode === 503 && kind === 'export-unavailable' ? '상대 기기가 현황을 공유할 수 없습니다. 해당 기기의 ‘설정 → 여러 기기 연결’에서 원인을 확인하세요.'
              : res.statusCode === 401 ? '연결 코드가 만료되었거나 접근 권한이 해제되었습니다. 다시 연결하세요.'
              : res.statusCode === 429 ? '연결 시도가 많습니다. 상대 기기에서 새 코드를 만드세요.'
              : [404, 409].includes(res.statusCode ?? 0) ? '두 기기의 SwapDesk를 업데이트하고 새 연결 코드로 다시 연결하세요.' : '기기 연결이 거절되었습니다.'),{status:res.statusCode})); return;
          }
          try { finish(undefined, JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { finish(new Error('올바른 SwapDesk 응답이 아닙니다.')); }
        });
      });
      const abort = () => { const error = new Error('기기 연결 상태가 변경되었습니다. 다시 시도하세요.'); finish(error); req.destroy(error); };
      owner?.requests.add(req); owner?.controller.signal.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => { const error = new Error('기기가 응답하지 않습니다. 앱 실행·Tailscale 연결·방화벽을 확인하세요.'); finish(error); req.destroy(error); }, REQUEST_TIMEOUT);
      req.on('close', () => { if (!settled && !received?.complete) finish(new Error('기기 응답이 중단되었습니다.')); });
      req.on('error', error => finish(new Error((error as NodeJS.ErrnoException).code ? '기기에 연결하지 못했습니다. 앱 실행·Tailscale 연결·방화벽을 확인하세요.' : error.message, { cause: error })));
      if (data) req.write(data); req.end();
    });
  }
  private reply(res: ServerResponse, status: number, value: unknown, group = false) {
    if (res.destroyed || res.writableEnded || res.headersSent) return;
    const previousError = this.groupExportError;
    let bytes = Buffer.from(JSON.stringify(value));
    if (bytes.length > DEVICE_MAX_BODY_BYTES) {
      status = 503; bytes = Buffer.from(JSON.stringify({ error: 'export-too-large' }));
      if (group) this.groupExportError = '여러 기기의 공유 데이터가 전송 크기 한도를 넘었습니다. 공유할 연결 수를 줄인 뒤 새로고침하세요. 로컬 계정은 계속 사용할 수 있습니다.';
    } else if (group && status === 200) this.groupExportError = undefined;
    if (res.destroyed || res.writableEnded || res.headersSent) return;
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(bytes);
    if (previousError !== this.groupExportError) this.changed();
  }
  private async readPairBody(req: IncomingMessage, res: ServerResponse): Promise<unknown> {
    const timer = setTimeout(() => req.destroy(), 5000);
    try {
      let bytes = 0; const chunks: Buffer[] = [];
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 4096) {
          res.setHeader('Connection', 'close');
          this.reply(res, 413, {});
          req.resume();
          const closeSocket = () => { if (!req.complete) req.destroy(); };
          if (res.writableFinished) closeSocket();
          else res.once('finish', closeSocket);
          return;
        }
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } finally { clearTimeout(timer); }
  }
  private async handle(req: IncomingMessage, res: ServerResponse) {
    req.setTimeout(5000, () => req.destroy());
    try { this.requireConfig(); } catch { this.reply(res, 503, { error: '기기 설정을 확인할 수 없어 연결이 중지되었습니다.' }); return; }
    if (!this.config.enabled || req.headers.origin || !this.valid(req.socket.remoteAddress ?? '')) { this.reply(res, 403, {}); return; }
    if(req.method==='GET'&&req.url?.startsWith('/v3/analytics?')) {
      const auth=req.headers.authorization??'',viewer=/^Bearer [a-f0-9]{64}$/.test(auth)?this.config.viewers.find(v=>equal(v.hash,hash(auth.slice(7)))):undefined;
      if(!viewer){this.reply(res,401,{});return;}
      try {
        if(req.url.length>4096)throw new Error('query');const params=new URL(req.url,'http://swapdesk.local').searchParams,keys=['version','from','to','cursor','target','trace','revision','knownOrigin','completed'];const optional=['revision','knownOrigin','completed'];if([...params.keys()].some(key=>!keys.includes(key))||keys.some(key=>optional.includes(key)?params.getAll(key).length>1:params.getAll(key).length!==1))throw new Error('query');
        const input=analyticsPageRequestSchema.parse({version:Number(params.get('version')),from:Number(params.get('from')),to:Number(params.get('to')),cursor:params.get('cursor')||null,...(params.has('revision')?{revision:Number(params.get('revision'))}:{}),...(params.has('knownOrigin')?{knownOrigin:params.get('knownOrigin')}:{}),...(params.has('completed')?{completed:z.literal('true').parse(params.get('completed'))==='true'}:{})}),target=z.string().uuid().parse(params.get('target')),trace=z.array(z.string().uuid()).max(31).parse((params.get('trace')??'').split(',').filter(Boolean));if(new Set(trace).size!==trace.length||trace.includes(this.config.id))throw new Error('query');
        if(target===this.config.id){
          if(!this.analyticsExporter){this.reply(res,404,{error:'analytics-unsupported'});return;}
          const epoch=this.configEpoch;
          let page:AnalyticsPage;
          try{page=await this.analyticsExporter(input,this.config.id,this.config.name);}
          catch(error){
            const message=explained('다른 기기에 분석 기록을 제공하지 못했습니다.',error).message;
            if(this.analyticsError!==message){this.analyticsError=message;this.changed();}
            if(!res.destroyed)this.reply(res,503,{error:'analytics-unavailable'});return;
          }
          if(this.analyticsError){this.analyticsError=undefined;this.changed();}
          if(res.destroyed)return;
          if(epoch!==this.configEpoch||!this.enabled||this.stopped||!this.config.viewers.some(value=>value.id===viewer.id&&value.hash===viewer.hash)){this.reply(res,403,{});return;}
          this.reply(res,200,analyticsPageSchema.parse(page));return;
        }
        const route=this.routes().find(route=>route.view.id===target&&route.shareable&&!route.path.some(id=>id===viewer.id||trace.includes(id)));
        if(!viewer.group){this.reply(res,403,{});return;}
        if(!route){this.reply(res,504,{error:'analytics-unreachable'});return;}
        const signal=new AbortController();res.once('close',()=>signal.abort());
        let page:AnalyticsPage;
        // The caller retries an older request format after 400 or 404. Any other failure is not about the format.
        try{page=await this.fetchAnalytics(target,input,trace,signal.signal);}
        catch(error){
          const status=(error as {status?:number}).status,answered=status!==undefined||error instanceof z.ZodError;
          if(!res.destroyed)this.reply(res,status===400||status===404?status:answered?503:504,{error:answered?'analytics-unavailable':'analytics-unreachable'});return;
        }
        if(!res.destroyed)this.reply(res,200,page);
      }catch{if(!res.destroyed)this.reply(res,400,{error:'analytics-unavailable'});}return;
    }
    if (req.method === 'GET' && ['/v1/status', '/v2/status'].includes(req.url ?? '')) {
      const auth = req.headers.authorization ?? '';
      const viewer = /^Bearer [a-f0-9]{64}$/.test(auth) ? this.config.viewers.find(v => equal(v.hash, hash(auth.slice(7)))) : undefined;
      if (!viewer || req.url === '/v2/status' && !viewer.group) { this.reply(res, 401, {}); return; }
      const feature = (name: string) => req.headers[`x-swapdesk-${name}`] ?? req.headers[`x-relaydesk-${name}`];
      const withCredits = String(feature('features') ?? '').split(',').map(value => value.trim()).includes('reset-credits');
      const withWorkspace = feature('workspace') === '1';
      const withObservation = feature('observation') === '1';
      const withLimits = feature('limits') === '1';
      const compatible = ({ observation, ...data }: DeviceWire): DeviceWire => ({ ...data, ...(withObservation && observation ? { observation } : {}), accounts:withCredits&&withWorkspace&&withLimits?data.accounts:data.accounts.map(({resetCredits,workspaceKey,notOffered,...account})=>({
        ...account,...(withCredits&&resetCredits?{resetCredits}:{}),...(withWorkspace&&workspaceKey?{workspaceKey}:{}),...(withLimits&&notOffered?{notOffered}:{}),
      })) });
      try { if (req.url === '/v2/status') {
        const group = this.groupData(viewer.id);
        this.reply(res, 200, { ...group, local: compatible(group.local), relayed: group.relayed.map(r => ({ ...r, data: compatible(r.data) })) }, true);
      }
      else {
        const data = compatible(this.exportLocal());
        this.reply(res, 200, { ...data, accounts: data.accounts.map(({ usageStatus: _status, resetCredits, ...account }) => ({ ...account, ...(withCredits && resetCredits ? { resetCredits } : {}) })) });
      } } catch (error) { this.reply(res, 503, { error: error instanceof DeviceExportError && error.reason === 'too-large' ? 'export-too-large' : 'export-unavailable' }); }
      return;
    }
    if (req.method === 'GET' && req.url === '/v3/pair/ready') {
      if (this.mutation || this.incomingPair) this.reply(res, 409, { error: 'pairing-busy', retryable: true });
      else if (this.pairing === 'blocked') this.reply(res, 429, {});
      else if (!this.pairing || this.pairing.expiresAt <= Date.now()) this.reply(res, 401, {});
      else this.reply(res, 200, { version: 3 });
      return;
    }
    if (req.method === 'POST' && (req.url === '/v3/pair/recover' || req.url === '/v3/pair/confirm')) {
      const address = req.socket.remoteAddress!, epoch = this.configEpoch, server = this.server;
      const authorization = req.headers.authorization ?? '';
      const proof = authorization.slice(7), incoming = this.config.incoming;
      const preparedHere = incoming && incoming.expiresAt > Date.now() && incoming.address === address && equal(incoming.token, proof);
      const committedHere = req.url === '/v3/pair/confirm' && this.config.peers.some(peer => peer.pairAttempt && peer.address === address && equal(peer.token, proof));
      if (!/^Bearer [a-f0-9]{64}$/.test(authorization) || !preparedHere && !committedHere) { this.reply(res, 401, {}); req.resume(); return; }
      if (this.mutation || this.incomingPair) { this.reply(res, 409, { error: 'pairing-busy', retryable: true }); req.resume(); return; }
      const reservation = {}; this.incomingPair = reservation;
      let owner: Mutation | undefined;
      try {
        const raw = await this.readPairBody(req, res); if (raw === undefined) return;
        const { id, attempt } = pairReceipt.parse(raw);
        this.requireConfig();
        if (this.incomingPair !== reservation || this.configEpoch !== epoch || this.server !== server || !server?.listening || this.stopped || !this.enabled) { this.reply(res, 401, {}); return; }
        if (req.url === '/v3/pair/confirm' && this.config.peers.some(peer => peer.id === id && peer.pairAttempt === attempt && peer.address === address && equal(peer.token, proof))) {
          this.reply(res, 200, { id: this.config.id, attempt }); return;
        }
        const prepared = this.config.incoming;
        if (!prepared || prepared.id !== id || prepared.attempt !== attempt || prepared.address !== address || prepared.expiresAt <= Date.now() || !equal(prepared.token, proof)) { this.reply(res, 401, {}); return; }
        if (req.url === '/v3/pair/recover') { this.reply(res, 200, { id: this.config.id, name: this.config.name, token: prepared.grant }); return; }
        owner = this.acquire();
        this.activate({ ...this.config, incoming: undefined }, { id, name: prepared.name, token: prepared.token }, address, prepared.port, prepared.grant, attempt);
        this.reply(res, 200, { id: this.config.id, attempt });
      } finally {
        if (this.incomingPair === reservation) this.incomingPair = undefined;
        if (owner) { this.release(owner); this.changed(); }
      }
      return;
    }
    if (req.method === 'POST' && (req.url === '/v2/pair' || req.url === '/v3/pair/prepare')) {
      if (this.mutation || this.incomingPair) { this.reply(res, 409, { error: 'pairing-busy', retryable: true }); req.resume(); return; }
      const pairing = this.pairing, server = this.server, epoch = this.configEpoch;
      if (pairing === 'blocked') { this.reply(res, 429, {}); req.resume(); return; }
      if (!pairing || pairing.expiresAt <= Date.now()) { this.reply(res, 401, {}); req.resume(); return; }
      pairing.attempts++;
      const reservation = {}; this.incomingPair = reservation;
      let owner: Mutation | undefined;
      try {
        const raw = await this.readPairBody(req, res); if (raw === undefined) return;
        const input = req.url === '/v3/pair/prepare' ? pairPrepare.parse(raw) : pairRequest.parse(raw);
        this.requireConfig();
        if (this.incomingPair !== reservation || this.configEpoch !== epoch || this.stopped || !this.config.enabled || this.server !== server || !server?.listening || this.pairing !== pairing || pairing.expiresAt <= Date.now() || !equal(input.code, pairing.code) || input.id === this.config.id) { this.reply(res, 401, {}); return; }
        if (!this.hasPairCapacity(input.id)) { this.reply(res, 409, { error: 'device-limit', retryable: false }); return; }
        owner = this.acquire();
        const token = randomBytes(32).toString('hex');
        if ('attempt' in input && typeof input.attempt === 'string') {
          const { id, name, port, attempt } = input;
          this.commit({ ...this.config, incoming: { id, name, port, attempt, address: req.socket.remoteAddress!, token: input.token, grant: token, expiresAt: Date.now() + 300000 } });
        } else {
          this.activate({ ...this.config, incoming: undefined }, { id: input.id, name: input.name, token: input.token }, req.socket.remoteAddress!, input.port, token);
        }
        this.pairing = null;
        this.reply(res, 200, { id: this.config.id, name: this.config.name, token });
      } finally {
        if (this.incomingPair === reservation) this.incomingPair = undefined;
        const blocked = this.pairing === pairing && pairing.attempts >= 10;
        if (blocked) this.pairing = 'blocked';
        if (owner) this.release(owner);
        if (owner || blocked) this.changed();
      }
      return;
    }
    this.reply(res, 404, {});
  }
}
