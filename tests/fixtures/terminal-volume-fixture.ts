import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
export function simulateLegacyProfileDeviceChange(directory: string, offset = 100) {
  const records = join(directory, '.swapdesk-publications'), registry = join(directory, 'profile-roots.json');
  if (!existsSync(registry)) throw new Error('Owned profile volume fixture requires a saved registry.');
  const receipts = readdirSync(records).filter(name => /^[a-f0-9-]{36}\.json$/.test(name)).map(name => ({ path: join(records, name), value: JSON.parse(readFileSync(join(records, name), 'utf8')) })).filter(receipt => receipt.value.destination === 'profile-roots.json');
  const files = new Set([registry, ...receipts.flatMap(receipt => receipt.value.previous ? [join(directory, receipt.value.retained)] : [])]);
  const identities = new Map<string, { dev: string; ino: string; digest: string }>();
  for (const path of files) {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    for (const [id, saved] of Object.entries(value.roots) as Array<[string, Record<string, unknown>]>) {
      const { volume: _volume, ...legacy } = saved;
      value.roots[id] = { ...legacy, dev: String(BigInt(statSync(String(saved.path)).dev) + BigInt(offset)) };
    }
    const bytes = Buffer.from(JSON.stringify(value) + '\n'); writeFileSync(path, bytes);
    const file = statSync(path); identities.set(String(file.ino), { dev: String(BigInt(file.dev) + BigInt(offset)), ino: String(file.ino), digest: hash(bytes) });
  }
  for (const receipt of receipts) {
    const incoming = identities.get(receipt.value.incoming.ino), previous = receipt.value.previous && identities.get(receipt.value.previous.ino);
    if (!incoming || receipt.value.previous && !previous) throw new Error('Owned profile volume fixture requires a complete registry history.');
    writeFileSync(receipt.path, JSON.stringify({ ...receipt.value, version: 1, incoming, previous: previous ?? null }) + '\n');
  }
}
export function simulateTerminalDeviceChange(directory: string, legacy = true, offset = 100, conflict = false, volumeOverride?: string) {
  const transform = (value: unknown): any => {
    if (Array.isArray(value)) return value.map(transform);
    if (!value || typeof value !== 'object') return value;
    const source = value as Record<string, unknown>;
    if (typeof source.bytes === 'string' && typeof source.digest === 'string') {
      const bytes = Buffer.from(JSON.stringify(transform(JSON.parse(Buffer.from(source.bytes, 'base64').toString('utf8')))));
      return { bytes: bytes.toString('base64'), digest: hash(bytes) };
    }
    return Object.fromEntries(Object.entries(source).filter(([key]) => !legacy || key !== 'volume').map(([key, entry]) => [key, key === 'dev' && typeof entry === 'string' ? String(BigInt(entry) + BigInt(offset)) : key === 'volume' && volumeOverride ? volumeOverride : transform(entry)]));
  };
  const transactions = join(directory, 'terminal-recovery/transactions');
  for (const name of readdirSync(transactions).filter(name => name.endsWith('.intent.json'))) {
    const intentPath = join(transactions, name), id = name.slice(0, -'.intent.json'.length), preparedPath = join(transactions, id, 'prepared.json'), journalPath = join(transactions, id, 'journal.json');
    const intent = transform(JSON.parse(readFileSync(intentPath, 'utf8'))), prepared = transform(JSON.parse(readFileSync(preparedPath, 'utf8'))), journal = transform(JSON.parse(readFileSync(journalPath, 'utf8')));
    const preparedBytes = Buffer.from(JSON.stringify(prepared)); journal.preparedDigest = hash(preparedBytes);
    if (conflict && journal.phase === 'committed') { journal.phase = 'conflict'; journal.error = '터미널 연동 파일이 변경되었거나 다른 실행 파일이 있어 덮어쓰지 않았습니다. 현재 파일과 보존 원본을 확인한 뒤 복구하세요.'; }
    writeFileSync(intentPath, JSON.stringify(intent)); writeFileSync(preparedPath, preparedBytes); writeFileSync(journalPath, JSON.stringify(journal));
  }
  const configPath = join(directory, 'terminal.json'); writeFileSync(configPath, JSON.stringify(transform(JSON.parse(readFileSync(configPath, 'utf8')))));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [directory, mode = 'legacy', offset = '100', conflict] = process.argv.slice(2);
  if (!directory || !['legacy', 'stable'].includes(mode) || !/^\d+$/.test(offset)) throw new Error('Invalid owned volume fixture invocation.');
  simulateTerminalDeviceChange(resolve(directory), mode === 'legacy', Number(offset), conflict === 'conflict');
}
