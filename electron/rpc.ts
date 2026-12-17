import packageInfo from '../package.json' with { type: 'json' };
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { ChildScope } from './runtime';

const FRAME_BYTES = 8 * 1024 * 1024;
const validId = (id: unknown): id is string | number => typeof id === 'string' || (typeof id === 'number' && Number.isSafeInteger(id));
const object = (value: unknown): value is Record<string, any> => value !== null && typeof value === 'object' && !Array.isArray(value);
export class CodexTransportError extends Error {}
export class CodexRequestError extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}

export class CodexRpc extends EventEmitter {
  readonly child: ChildProcessWithoutNullStreams;
  private nextId = 0;
  private requests = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private chunks: Buffer[] = [];
  private frameBytes = 0;
  private stopped?: Error;
  private cleanup?: Promise<void>;
  private closing = () => {
    if (!this.scope.hasPendingReply(this.child)) this.stop(new Error('앱이 종료 중입니다. Codex 연결을 중단했습니다.'));
  };
  constructor(binary: string, env: NodeJS.ProcessEnv, cwd: string, private scope = new ChildScope()) {
    super();
    this.child = scope.spawn(binary, ['app-server'], { env, cwd });
    scope.signal.addEventListener('abort', this.closing, { once: true });
    this.child.stderr.on('data', () => {});
    this.child.stdout.on('data', (bytes: Buffer) => {
      if (this.stopped) return;
      try {
        let offset = 0;
        while (offset < bytes.length) {
          const newline = bytes.indexOf(10, offset), end = newline < 0 ? bytes.length : newline;
          const part = bytes.subarray(offset, end);
          this.frameBytes += part.length;
          if (this.frameBytes > FRAME_BYTES) throw new Error('Oversized Codex response');
          this.chunks.push(part);
          if (newline < 0) break;
          const line = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(this.chunks, this.frameBytes));
          this.chunks = []; this.frameBytes = 0;
          this.receive(JSON.parse(line));
          if (this.stopped) return;
          offset = newline + 1;
        }
      } catch { this.stop(new Error('Codex 응답 형식을 확인하지 못했습니다. 다시 조회하세요.')); }
    });
    this.child.stdout.on('end', () => { if (this.frameBytes) this.stop(new Error('Codex 응답이 완전하지 않습니다. 다시 조회하세요.')); });
    const fail = () => this.stop(new CodexTransportError('Codex 연결이 종료되었습니다.'));
    this.child.on('exit', fail); this.child.on('error', fail);
    this.child.stdin.on('error', fail); this.child.stdout.on('error', fail); this.child.stderr.on('error', fail);
  }
  private receive(message: unknown) {
    if (!object(message)) throw new Error('Invalid envelope');
    const hasId = Object.hasOwn(message, 'id'), hasMethod = Object.hasOwn(message, 'method');
    if (hasId && !validId(message.id)) throw new Error('Invalid id');
    if (hasMethod) {
      if (typeof message.method !== 'string' || !message.method.trim() || Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error')) throw new Error('Invalid method');
      if (hasId) this.write({ id: message.id, result: { decision: 'decline' } });
      else this.emit('notification', message.method, message.params);
      return;
    }
    const hasResult = Object.hasOwn(message, 'result'), hasError = Object.hasOwn(message, 'error');
    if (!hasId || hasResult === hasError) throw new Error('Invalid response');
    if (hasError && (!object(message.error) || !Number.isSafeInteger(message.error.code) || typeof message.error.message !== 'string')) throw new Error('Invalid error');
    const pending = this.requests.get(message.id); if (!pending) return;
    this.requests.delete(message.id); clearTimeout(pending.timer);
    if (hasError) pending.reject(new CodexRequestError(message.error.code, `Codex 요청이 거절되었습니다 (${message.error.code}). 원래 CLI에서 상태를 확인하세요.`)); else pending.resolve(message.result);
  }
  private write(message: unknown) {
    if (this.stopped) throw this.stopped;
    this.scope.assertOpen();
    const line = JSON.stringify(message) + '\n';
    if (this.child.stdin.writableLength + Buffer.byteLength(line) > FRAME_BYTES) throw new Error('Codex 요청 대기열이 허용된 byte 상한을 초과했습니다.');
    this.child.stdin.write(line, error => { if (error) this.stop(error); });
  }
  private stop(error: Error) {
    if (this.stopped) return;
    this.stopped = error;
    this.scope.signal.removeEventListener('abort', this.closing);
    for (const pending of this.requests.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.requests.clear(); this.chunks = []; this.frameBytes = 0;
    this.child.stdin.destroy(); this.child.stdout.destroy(); this.child.stderr.destroy();
    this.cleanup = this.scope.detachTerminate(this.child);
    void this.cleanup.catch(() => {});
  }
  async initialize() {
    await this.call('initialize', { clientInfo: { name: 'swapdesk', title: 'SwapDesk', version: packageInfo.version }, capabilities: { experimentalApi: true } });
    this.write({ method: 'initialized' });
  }
  call(method: string, params: unknown = {}, timeout = 30000): Promise<any> {
    if (this.stopped) return Promise.reject(this.stopped);
    if (!method.trim() || !Number.isFinite(timeout) || timeout < 1 || timeout > 2_147_483_647) return Promise.reject(new Error('잘못된 Codex 요청입니다.'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.stop(new CodexTransportError(`Codex ${method} 응답이 지연되고 있습니다.`)), timeout);
      this.requests.set(id, { resolve, reject, timer });
      try { this.write({ id, method, params }); } catch (error) { this.stop(error as Error); }
    });
  }
  close(): Promise<void> {
    this.stop(new Error('Codex 연결이 종료되었습니다.'));
    return Promise.resolve();
  }
  drain(): Promise<void> {
    return this.cleanup ?? Promise.resolve();
  }
}
