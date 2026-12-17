import { verifyDevelopmentBuild } from './release-inputs.mjs';
import { resolve, join } from 'node:path';
import { realpathSync } from 'node:fs';
import { argument, resolveNativeTarget } from './native-target.mjs';
import { run } from './package-from-build.mjs';
const argv = process.argv.slice(2), app = argument(argv, '--app'), codex = argument(argv, '--codex'), claude = argument(argv, '--claude');
if (!codex || !claude) throw new Error('Supply --codex and --claude absolute native CLI paths; no default credentials are inspected');
if (!app) verifyDevelopmentBuild();
const output = resolve(argument(argv, '--output') ?? `artifacts/completion/native-offline-${Date.now()}`);
let flags = [];
if (app) { const contents = join(realpathSync(app), 'Contents'), resources = join(contents, 'Resources'); flags = ['--app-executable', join(contents, 'MacOS/SwapDesk'), '--launcher', join(resources, 'app.asar/dist-electron/launcher.cjs'), '--worker', join(resources, 'app.asar.unpacked/dist-electron/conversation-worker.cjs'), '--native-dir', join(resources, 'app.asar.unpacked/dist-electron/native'), '--design-bundle', join(resources, 'design/dev-os-design.bundle.json'), '--relaunch', join(resources, 'app.asar/dist-electron/claude-relaunch.cjs')]; }
await resolveNativeTarget(flags);
if (app) {
  await run(process.execPath, ['scripts/packaged-native-smoke.mjs', ...flags, '--codex', codex, '--claude', claude, '--output', join(output, 'packaged-main')]);
  await run(process.execPath, ['--import', 'tsx', 'scripts/native-claude-restart-smoke.ts', ...flags, '--claude-binary', claude, '--evidence-root', join(output, 'claude-restart'), '--shared-workspace']);
} else {
  await run(process.execPath, ['--import', 'tsx', 'scripts/native-session-smoke.ts', '--codex', codex]);
  await run(process.execPath, ['--import', 'tsx', 'scripts/native-owned-session-smoke.ts', '--codex', codex, '--shared-workspace', '--evidence-root', join(output, 'codex-shared')]);
  await run(process.execPath, ['--import', 'tsx', 'scripts/native-claude-restart-smoke.ts', '--claude-binary', claude, '--shared-workspace', '--evidence-root', join(output, 'claude-shared')]);
  await run(process.execPath, ['--import', 'tsx', 'scripts/native-claude-settings-smoke.ts', claude, join(output, 'claude-settings')]);
}
