import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { buildNative } from './build-native.mjs';
import { publishElectronBuild } from './build-output.mjs';
import { BUNDLE_NAME, makeBundlePublic, readBundle } from '../resources/design/scripts/design-bundle.mjs';

const profileBytes = readFileSync('.dev-os/design/profile.json');
if (!profileBytes.equals(readFileSync('resources/design/profile.json'))) throw new Error('Design profiles differ. Keep both canonical profiles byte-identical.');
const resolved = JSON.parse(execFileSync(process.execPath, ['resources/design/scripts/dev-os-design-resolve.mjs', '--profile-stdin', '--emit-json'], { input: profileBytes, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 }));
if (resolved.css !== readFileSync('src/design/dev-os-design.generated.css', 'utf8')
  || !isDeepStrictEqual(resolved.receipt, JSON.parse(readFileSync('src/design/dev-os-design.receipt.json', 'utf8')))) {
  throw new Error('Generated design assets are stale. Regenerate the canonical src/design CSS and receipt before building.');
}
const publication = JSON.parse(execFileSync(process.execPath, ['resources/design/scripts/dev-os-design-resolve.mjs', '--profile', 'resources/design/profile.json', '--out-dir', 'resources/design'], { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 }));
if (publication.ok !== true || publication.bundle !== BUNDLE_NAME || publication.resolutionDigest !== resolved.receipt.resolutionDigest
  || !isDeepStrictEqual(readBundle(`resources/design/${BUNDLE_NAME}`), resolved)) throw new Error('Packaged default design bundle failed publication readback.');
makeBundlePublic(`resources/design/${BUNDLE_NAME}`, resolved);
await publishElectronBuild('dist-electron', async output => {
  buildNative(join(output, 'native'));
  const appVersion = JSON.parse(readFileSync('package.json', 'utf8')).version;
  const electronDir = resolve('electron');
  const packageVersionPlugin = {
    name: 'package-version',
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^\.\.\/package\.json$/ }, args => {
        if (!args.importer || dirname(args.importer) !== electronDir) return null;
        return { path: 'swapdesk-package-version', namespace: 'swapdesk-version' };
      });
      pluginBuild.onLoad({ filter: /^swapdesk-package-version$/, namespace: 'swapdesk-version' }, () => ({
        contents: `export default { version: ${JSON.stringify(appVersion)} };`,
        loader: 'js',
      }));
    },
  };
  const coreModules = [
    './state-file',
    './runtime',
    './native-volume',
  ];
  const transcriptFileModules = [
    './codex-rollout',
    './claude-resume',
  ];
  const resumeModules = [
    './codex-resume',
    './claude-relaunch',
    './workspace-goal-choice',
    './codex-history-choice',
    './codex-goal-choice',
    './codex-history',
    './codex-binding',
  ];
  const electronChunkMap = new Map([
    ...coreModules.map(mod => [mod, './launcher-core.cjs']),
    ...transcriptFileModules.map(mod => [mod, './launcher-transcript-files.cjs']),
    ['./file-publication', './launcher-file-publication.cjs'],
    ['./conversation-job-records', './launcher-job-records.cjs'],
    ['./claude-onboarding', './launcher-onboarding.cjs'],
    ['./codex-storage-lock', './launcher-codex-lock.cjs'],
    ['./terminal-routing', './launcher-terminal-routing.cjs'],
    ['./profile-roots', './launcher-profile-roots.cjs'],
    ['./integration-files', './launcher-integration-files.cjs'],
    ['./codex-arguments', './launcher-codex-arguments.cjs'],
    ['./cli-presentation', './launcher-presentation.cjs'],
    ['./claude-settings', './launcher-claude-settings.cjs'],
    ['./external-sessions', './launcher-external-sessions.cjs'],
    ['./providers', './launcher-providers.cjs'],
    ['./usage-ledger', './launcher-usage-ledger.cjs'],
    ['./shared-workspace', './launcher-workspace.cjs'],
    ['./cli-settings', './launcher-cli-settings.cjs'],
    ['./state-schema', './launcher-state-schema.cjs'],
    ['./cli-capabilities', './launcher-capabilities.cjs'],
    ['./codex-goals', './launcher-codex-goals.cjs'],
    ...resumeModules.map(mod => [mod, './launcher-resume.cjs']),
  ]);
  // The app and the launcher read the same dictionary file.
  const sharedLocalization = () => ({
    name: 'shared-localization',
    setup(pluginBuild) { pluginBuild.onResolve({ filter: /^\.\.\/shared\/localization$/ }, () => ({ path: './launcher-localization.cjs', external: true })); },
  });
  const launcherChunks = (exclude = new Set()) => ({
    name: 'launcher-chunks',
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^(?:zod|smol-toml)$/ }, args => {
        const target = args.path === 'zod' ? './launcher-zod.cjs' : './launcher-toml.cjs';
        return exclude.has(target) ? null : { path: target, external: true };
      });
      sharedLocalization().setup(pluginBuild);
      pluginBuild.onResolve({ filter: /^\.\/[a-z-]+$/ }, args => {
        if (!args.importer || dirname(args.importer) !== electronDir) return null;
        const target = electronChunkMap.get(args.path);
        return target && !exclude.has(target) ? { path: target, external: true } : null;
      });
    },
  });
  const baseDefine = { 'import.meta.env': 'undefined', __SWAPDESK_VERSION__: JSON.stringify(appVersion) };
  const chunkCommon = { bundle: true, platform: 'node', format: 'cjs', minify: true, keepNames: false, define: baseDefine };
  await Promise.all([
    // Almost every string here is Korean or Chinese, so escaping would only make the file and its source in memory larger.
    build({ entryPoints: ['shared/localization.ts'], outfile: join(output, 'launcher-localization.cjs'), ...chunkCommon, charset: 'utf8' }),
    build({
      stdin: {
        contents: "export { array, boolean, custom, discriminatedUnion, email, enum, guid, instanceof, int, iso, literal, null, number, object, partialRecord, record, strictObject, string, tuple, union, unknown, ZodError } from 'zod';",
        resolveDir: process.cwd(),
        loader: 'ts',
      },
      outfile: join(output, 'launcher-zod.cjs'),
      ...chunkCommon,
    }),
    build({ stdin: { contents: "export * from 'smol-toml';", resolveDir: process.cwd(), loader: 'ts' }, outfile: join(output, 'launcher-toml.cjs'), ...chunkCommon }),
    build({
      stdin: {
        contents: coreModules.map(mod => `export * from ${JSON.stringify(`./electron/${mod.slice(2)}`)};`).join('\n'),
        resolveDir: process.cwd(),
        loader: 'ts',
      },
      outfile: join(output, 'launcher-core.cjs'),
      ...chunkCommon,
      plugins: [packageVersionPlugin, launcherChunks(new Set(['./launcher-core.cjs']))],
    }),
    build({ entryPoints: ['electron/file-publication.ts'], outfile: join(output, 'launcher-file-publication.cjs'), ...chunkCommon, plugins: [packageVersionPlugin, launcherChunks(new Set(['./launcher-file-publication.cjs']))] }),
    build({ entryPoints: ['electron/conversation-job-records.ts'], outfile: join(output, 'launcher-job-records.cjs'), ...chunkCommon, plugins: [packageVersionPlugin, launcherChunks(new Set(['./launcher-job-records.cjs']))] }),
    build({ entryPoints: ['electron/claude-onboarding.ts'], outfile: join(output, 'launcher-onboarding.cjs'), ...chunkCommon, plugins: [packageVersionPlugin, launcherChunks(new Set(['./launcher-onboarding.cjs']))] }),
    build({ entryPoints: ['electron/codex-storage-lock.ts'], outfile: join(output, 'launcher-codex-lock.cjs'), ...chunkCommon, plugins: [packageVersionPlugin, launcherChunks(new Set(['./launcher-codex-lock.cjs']))] }),
    build({
      stdin: {
        contents: transcriptFileModules.map(mod => `export * from ${JSON.stringify(`./electron/${mod.slice(2)}`)};`).join('\n'),
        resolveDir: process.cwd(),
        loader: 'ts',
      },
      outfile: join(output, 'launcher-transcript-files.cjs'),
      ...chunkCommon,
      plugins: [packageVersionPlugin, launcherChunks(new Set(['./launcher-transcript-files.cjs']))],
    }),
    build({ entryPoints: ['electron/terminal-routing.ts'], outfile: join(output, 'launcher-terminal-routing.cjs'), ...chunkCommon, plugins: [packageVersionPlugin, launcherChunks(new Set(['./launcher-terminal-routing.cjs']))] }),
    build({ entryPoints: ['electron/profile-roots.ts'], outfile: join(output, 'launcher-profile-roots.cjs'), ...chunkCommon, plugins: [packageVersionPlugin, launcherChunks(new Set(['./launcher-profile-roots.cjs']))] }),
    build({ entryPoints: ['electron/integration-files.ts'], outfile: join(output, 'launcher-integration-files.cjs'), ...chunkCommon, plugins: [packageVersionPlugin, launcherChunks(new Set(['./launcher-integration-files.cjs']))] }),
    build({ entryPoints: ['electron/codex-arguments.ts'], outfile: join(output, 'launcher-codex-arguments.cjs'), ...chunkCommon, plugins: [packageVersionPlugin, launcherChunks(new Set(['./launcher-codex-arguments.cjs']))] }),
    build({ entryPoints: ['electron/cli-presentation.ts'], outfile: join(output, 'launcher-presentation.cjs'), ...chunkCommon, plugins: [packageVersionPlugin, launcherChunks(new Set(['./launcher-presentation.cjs']))] }),
    build({ entryPoints: ['electron/claude-settings.ts'], outfile: join(output, 'launcher-claude-settings.cjs'), ...chunkCommon, plugins: [packageVersionPlugin, launcherChunks(new Set(['./launcher-claude-settings.cjs']))] }),
    build({ entryPoints: ['electron/external-sessions.ts'], outfile: join(output, 'launcher-external-sessions.cjs'), ...chunkCommon, plugins: [packageVersionPlugin, launcherChunks(new Set(['./launcher-external-sessions.cjs']))] }),
    build({ entryPoints: ['electron/providers.ts'], outfile: join(output, 'launcher-providers.cjs'), ...chunkCommon, plugins: [packageVersionPlugin, launcherChunks(new Set(['./launcher-providers.cjs']))] }),
    build({ entryPoints: ['electron/usage-ledger.ts'], outfile: join(output, 'launcher-usage-ledger.cjs'), ...chunkCommon, plugins: [packageVersionPlugin, launcherChunks(new Set(['./launcher-usage-ledger.cjs']))] }),
    build({ entryPoints: ['electron/shared-workspace.ts'], outfile: join(output, 'launcher-workspace.cjs'), ...chunkCommon, plugins: [packageVersionPlugin, launcherChunks(new Set(['./launcher-workspace.cjs']))] }),
    build({ entryPoints: ['electron/cli-settings.ts'], outfile: join(output, 'launcher-cli-settings.cjs'), ...chunkCommon, plugins: [packageVersionPlugin, launcherChunks(new Set(['./launcher-cli-settings.cjs']))] }),
    build({ entryPoints: ['electron/state-schema.ts'], outfile: join(output, 'launcher-state-schema.cjs'), ...chunkCommon, plugins: [packageVersionPlugin, launcherChunks(new Set(['./launcher-state-schema.cjs']))] }),
    build({ entryPoints: ['electron/cli-capabilities.ts'], outfile: join(output, 'launcher-capabilities.cjs'), ...chunkCommon, plugins: [packageVersionPlugin, launcherChunks(new Set(['./launcher-capabilities.cjs']))] }),
    build({ entryPoints: ['electron/codex-goals.ts'], outfile: join(output, 'launcher-codex-goals.cjs'), ...chunkCommon, plugins: [packageVersionPlugin, launcherChunks(new Set(['./launcher-codex-goals.cjs']))] }),
    build({
      stdin: {
        contents: resumeModules.map(mod => `export * from ${JSON.stringify(`./electron/${mod.slice(2)}`)};`).join('\n'),
        resolveDir: process.cwd(),
        loader: 'ts',
      },
      outfile: join(output, 'launcher-resume.cjs'),
      ...chunkCommon,
      plugins: [packageVersionPlugin, launcherChunks(new Set(['./launcher-resume.cjs']))],
    }),
  ]);
  for (const [entry, name = entry, options] of [
    // Lowered templates keep String.raw text in ordinary strings, so the escaping below cannot change it.
    ['main', 'main', { external: ['electron', 'node-pty', 'electron-updater'], sourcemap: process.env.SWAPDESK_SOURCEMAP === '1', supported: { 'template-literal': false }, plugins: [packageVersionPlugin, sharedLocalization()] }],
    ['preload', 'preload', { external: ['electron'] }],
    ['launcher', 'launcher', { keepNames: false, plugins: [packageVersionPlugin, launcherChunks()] }], ['claude-relaunch-entry', 'claude-relaunch'],
    ['conversation-worker'], ['cli-settings-worker'], ['device-cache-worker'], ['status-watch-worker'], ['usage-worker'], ['codex-storage-worker'], ['conversation-list-worker'], ['statusline', 'statusline', { keepNames: false }],
  ]) {
    const plugins = options?.plugins ? options.plugins : [packageVersionPlugin];
    await build({ entryPoints: [`electron/${entry}.ts`], outfile: join(output, `${name}.cjs`), bundle: true, platform: 'node', format: 'cjs', minify: true, keepNames: true, define: baseDefine, ...options, plugins });
  }
  // Node keeps a source with any non-ASCII character as UTF-16 for as long as the app runs, twice the size.
  // esbuild escapes strings and names itself and leaves only regular expressions and comments.
  const main = join(output, 'main.cjs');
  writeFileSync(main, readFileSync(main, 'utf8').replace(/[^\x00-\x7f]/g, unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`));
});
