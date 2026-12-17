import { deflateRaw, inflateRawSync } from 'node:zlib';
import { terminalBufferLimit as limit } from '../shared/terminal-control';

type Scrollback = { bytes: Buffer; next: number };
export const MAX_INACTIVE_BUFFERS = 64;
export const MAX_INACTIVE_BUFFER_BYTES = 8 * 1024 * 1024;

function recordBytes(value: string | Buffer | Scrollback): number {
  if (typeof value === 'string') return value.length * 2;
  if (Buffer.isBuffer(value)) return value.length;
  return value.bytes.length;
}

export class TerminalBuffers {
  private records = new Map<string, string | Buffer | Scrollback>();
  get size() { return this.records.size; }
  has(id: string) { return this.records.has(id); }
  delete(id: string) { return this.records.delete(id); }
  private touch(id: string, value: string | Buffer | Scrollback) {
    if (this.records.size > 1) {
      this.records.delete(id);
      this.records.set(id, value);
    }
  }
  set(id: string, data: string) {
    const value = data.slice(-limit);
    this.records.delete(id);
    this.records.set(id, value);
  }
  get(id: string) {
    const value = this.records.get(id);
    if (value === undefined) return undefined;
    this.touch(id, value);
    if (Buffer.isBuffer(value)) return inflateRawSync(value, { maxOutputLength: limit * 2 }).toString('utf16le');
    if (typeof value === 'string') return value;
    return value.bytes.toString('utf16le', value.next) + value.bytes.toString('utf16le', 0, value.next);
  }
  append(id: string, data: string) {
    if (data.length >= limit) { this.set(id, data); return; }
    const value = this.records.get(id);
    if (!value || typeof value === 'string' || Buffer.isBuffer(value)) {
      const previous = this.get(id) ?? '';
      if (previous.length + data.length <= limit) {
        this.records.delete(id);
        this.records.set(id, previous + data);
        return;
      }
      // Only high-volume live terminals need a ring. Avoid copying the entire
      // scrollback on every packet once it fills.
      const bytes = Buffer.from(previous.slice(data.length - limit) + data, 'utf16le');
      this.records.delete(id);
      this.records.set(id, { bytes, next: 0 });
      return;
    }
    const count = Math.min(data.length, (value.bytes.length - value.next) / 2);
    value.next += value.bytes.write(data, value.next, count * 2, 'utf16le');
    if (value.next === value.bytes.length) value.next = 0;
    if (count < data.length) value.next = value.bytes.write(data.slice(count), 'utf16le');
  }
  evictInactive(isProtected: (id: string) => boolean, maxInactiveCount = MAX_INACTIVE_BUFFERS, maxInactiveBytes = MAX_INACTIVE_BUFFER_BYTES): number {
    let inactiveCount = 0;
    let inactiveBytes = 0;
    for (const [id, value] of this.records) {
      if (isProtected(id)) continue;
      inactiveCount++;
      inactiveBytes += recordBytes(value);
    }
    if (inactiveCount <= maxInactiveCount && inactiveBytes <= maxInactiveBytes) return 0;
    let evicted = 0;
    for (const [id, value] of [...this.records.entries()]) {
      if (inactiveCount <= maxInactiveCount && inactiveBytes <= maxInactiveBytes) break;
      if (isProtected(id)) continue;
      this.records.delete(id);
      inactiveCount--;
      inactiveBytes -= recordBytes(value);
      evicted++;
    }
    return evicted;
  }
  async compact(id: string): Promise<void> {
    const original = this.records.get(id);
    if (!original || Buffer.isBuffer(original)) return;
    const value = this.get(id)!;
    if (value.length < 16_384) return;
    // Freeze a ring before asynchronous compression, preserving even a split surrogate.
    if (typeof original !== 'string') this.records.set(id, value);
    await new Promise<void>(resolve => {
      deflateRaw(Buffer.from(value, 'utf16le'), { level: 1 }, (error, compacted) => {
        if (!error && compacted.length < value.length && this.records.get(id) === value) this.records.set(id, compacted);
        resolve();
      });
    });
  }
}
