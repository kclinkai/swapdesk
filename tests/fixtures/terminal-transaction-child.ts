import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, resolve } from 'node:path';

const [home, binary, point, shell = 'zsh', operation = 'install'] = process.argv.slice(2);
if (!home || !binary || !point || !['zsh', 'bash', 'fish'].includes(shell) || !['install', 'uninstall', 'resolve', 'status'].includes(operation)) throw new Error('Invalid owned terminal fixture invocation.');
const kill = () => process.kill(process.pid, 'SIGKILL');
if (point.startsWith('phase-') || point.startsWith('immutable-')) {
  const originalRename = fs.renameSync, originalWrite = fs.writeSync, originalOpen = fs.openSync, originalClose = fs.closeSync, originalSync = fs.fsyncSync;
  const paths = new Map<number, string>(), ready = new Set<number>();
  fs.openSync = ((path: fs.PathLike, ...args: unknown[]) => { const fd = (originalOpen as any)(path, ...args); paths.set(fd, String(path)); return fd; }) as typeof fs.openSync;
  fs.closeSync = ((fd: number) => { paths.delete(fd); ready.delete(fd); return originalClose(fd); }) as typeof fs.closeSync;
  fs.writeSync = ((fd: number, bytes: Buffer, ...args: unknown[]) => {
    const path = paths.get(fd) ?? '', selectedImmutable = point.startsWith('immutable-prepared-') ? path.includes('/prepared.json.') : path.includes('.intent.json.');
    if (selectedImmutable && point.endsWith('-before-write')) kill();
    const phase = paths.get(fd)?.includes('journal.json.') && Buffer.isBuffer(bytes) ? JSON.parse(bytes.toString('utf8')).phase : undefined;
    if (phase === 'applying' && point === 'phase-before-write') kill();
    const result = (originalWrite as any)(fd, bytes, ...args);
    if (selectedImmutable && point.endsWith('-after-write')) kill();
    if (phase === 'applying' && point === 'phase-after-write') kill();
    return result;
  }) as typeof fs.writeSync;
  fs.renameSync = ((source: fs.PathLike, destination: fs.PathLike) => {
    const selected = String(destination).endsWith('/journal.json') && JSON.parse(fs.readFileSync(source, 'utf8')).phase === 'applying';
    if (selected && point === 'phase-before-rename') kill();
    originalRename(source, destination);
    if (selected && point === 'phase-after-rename') kill();
    if (selected) for (const [fd, path] of paths) if (path === String(destination).slice(0, String(destination).lastIndexOf('/'))) ready.add(fd);
  }) as typeof fs.renameSync;
  fs.fsyncSync = ((fd: number) => { originalSync(fd); if (ready.has(fd) && point === 'phase-directory-fsynced') kill(); }) as typeof fs.fsyncSync;
  const originalAsync = fs.fsync;
  fs.fsync = ((fd, done) => originalAsync(fd, error => {
    if (!error && ready.has(fd) && point === 'phase-directory-fsynced') kill();
    done(error);
  })) as typeof fs.fsync;
  syncBuiltinESMExports();
}
const { TerminalIntegration } = await import('../../electron/terminal-integration');
const { TerminalFileNative } = await import('../../electron/integration-files');
const native = new TerminalFileNative(binary, child => { child.on('close', code => { if (code === 91) kill(); }); });
process.once('SIGTERM', () => { void (async () => { native.terminateOwned(); await native.close(); process.exit(73); })(); });
const integration = new TerminalIntegration(home, join(home, '.swapdesk'), process.execPath, resolve('dist-electron/launcher.cjs'), { native, checkpoint: (stage, detail) => { if (stage === point && (!detail.path || detail.path.endsWith(shell === 'bash' ? '/.bashrc' : shell === 'fish' ? '/swapdesk.fish' : '/.zshrc'))) kill(); } });
try {
  if (operation === 'resolve') { const inspected = await integration.recoveryInspect(); const selected = inspected.transactions[0]; await integration.recoveryResolve(selected.id, inspected.revision, 'keep-current'); }
  else if (operation === 'uninstall') await integration.uninstall();
  else if (operation === 'status') await integration.refreshStatus();
  else await integration.install(shell as 'zsh' | 'bash' | 'fish', {});
  process.stdout.write(JSON.stringify({ status: integration.status() }) + '\n');
} catch (error) { process.stderr.write(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }) + '\n'); process.exitCode = 72; }
