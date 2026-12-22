import { lstatSync, mkdirSync, readdirSync, readlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import * as z from 'zod';
import { adoptWorkspaceFolder, cloneWorkspaceFiles, directoryIdentity, readFileSnapshot, type DirectoryIdentity } from './file-publication';
import { holdsCredential } from './shared-profile-settings';
import type { ChildScope } from './runtime';

export const leftMarketplaces = '이 계정에서 등록했는지 확인할 수 없는, 인증이 필요한 플러그인 마켓플레이스를 옮기지 않았습니다. 계속 쓰려면 CLI에서 다시 추가하세요.';
export const emptyPluginFolder = '다른 계정과 함께 쓰던 플러그인을 이 계정으로 복사하지 못해 빈 플러그인 폴더로 시작합니다. 필요한 플러그인은 CLI에서 다시 설치하세요.';
export const pluginFolderKept = '플러그인 폴더를 계정별로 나누지 못해 함께 쓰던 폴더를 그대로 사용합니다. 다음 작업에서 다시 시도합니다.';

type Table = Record<string, unknown>;
const table = z.record(z.string(), z.unknown()), knownSchema = z.record(z.string(), table);
const installedSchema = z.object({ plugins: z.record(z.string(), z.union([z.array(table), table])) }).passthrough();
const knownFile = 'known_marketplaces.json', installedFile = 'installed_plugins.json', maximum = 32 * 1024 * 1024;
const prefix = '.swapdesk-plugins-';

function readRecord<T extends z.ZodType>(shared: DirectoryIdentity, file: string, schema: T, reviver?: (key: string, value: unknown) => unknown): z.infer<T> | undefined {
  const snapshot = readFileSnapshot(shared.path, join(shared.path, file), true, maximum);
  // A parse error quotes the text around it, which can hold a credential.
  try { return snapshot ? schema.parse(JSON.parse(snapshot.bytes.toString('utf8'), reviver)) : undefined; }
  catch { throw new Error('함께 쓰던 플러그인 기록을 읽을 수 없습니다. 원본을 보존했습니다.'); }
}
// Installed plugins need their marketplace, their cache and the data they saved. Claude rebuilds everything else.
function selectPlugins(shared: DirectoryIdentity, plugins: string, known: Record<string, Table>) {
  // Claude records absolute paths in the folder of the account that installed the plugin.
  const rebase = (path: string) => path.replace(/^.*\/plugins\/(?=(?:marketplaces|cache)\/)/, () => plugins + '/');
  const paths = new Set(['data', 'store']);
  for (const entry of Object.values(known)) {
    if (typeof entry.installLocation !== 'string' || ['directory', 'file'].includes((entry.source as Table | undefined)?.source as string)) continue;
    entry.installLocation = rebase(entry.installLocation);
    paths.add(join('marketplaces', basename(entry.installLocation as string)));
  }
  const installed = readRecord(shared, installedFile, installedSchema, (key, value) => key === 'installPath' && typeof value === 'string' ? rebase(value) : value);
  for (const [id, records] of Object.entries(installed?.plugins ?? {})) {
    if (!Object.hasOwn(known, id.slice(id.lastIndexOf('@') + 1))) continue;
    for (const { installPath } of [records].flat()) {
      if (typeof installPath === 'string' && installPath.startsWith(join(plugins, 'cache') + '/')) paths.add(join('cache', installPath.slice(plugins.length + 1).split('/')[1]));
    }
  }
  return { paths: [...paths].filter(path => lstatSync(join(shared.path, path), { throwIfNoEntry: false })), files: { [knownFile]: known, ...(installed ? { [installedFile]: installed } : {}) } };
}
// Gives an account its own plugins folder in place of the shared one. The shared folder stays as it is. A copy that
// fails leaves the link when nothing in it belongs to another account, and otherwise an empty folder.
export async function copySharedPlugins(account: DirectoryIdentity, shared: DirectoryIdentity | null, own: Table | undefined, entry: string, scope: ChildScope) {
  const plugins = join(account.path, 'plugins'), name = `${prefix}${process.pid}-${randomUUID()}`, stage = join(account.path, name);
  const identity = lstatSync(plugins, { bigint: true, throwIfNoEntry: false }), previous = identity ? { identity, target: readlinkSync(plugins) } : null;
  let left: string[] | undefined, failure: unknown;
  try {
    mkdirSync(stage, { mode: 0o700 });
    if (shared) {
      const known = readRecord(shared, knownFile, knownSchema) ?? {};
      left = Object.keys(known).filter(name => own && holdsCredential(known[name]) && !isDeepStrictEqual((own[name] as Table | undefined)?.source, known[name].source));
      for (const name of left) delete known[name];
      const { paths, files } = selectPlugins(shared, plugins, known);
      await cloneWorkspaceFiles(shared, directoryIdentity(stage), paths, entry, scope);
      for (const [file, value] of Object.entries(files)) writeFileSync(join(stage, file), JSON.stringify(value, null, 2), { mode: 0o600 });
    }
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    if (scope.signal.aborted || !own || left && !left.length) throw error;
    mkdirSync(stage, { mode: 0o700 }); failure = error;
  }
  try { adoptWorkspaceFolder(account, 'plugins', name, previous, entry); }
  catch (error) {
    await rm(stage, { recursive: true, force: true });
    // The app and a terminal launch can both start here. The first one finishes for both.
    if (!lstatSync(plugins, { throwIfNoEntry: false })?.isDirectory()) throw error;
    return { left: [] };
  }
  return { left: left ?? [], failure };
}
export async function removeAbandonedCopies(account: DirectoryIdentity) {
  for (const name of readdirSync(account.path)) {
    const owner = new RegExp(`^${prefix.replaceAll('.', '\\.')}(\\d+)-`).exec(name)?.[1];
    if (!owner) continue;
    try { process.kill(Number(owner), 0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') await rm(join(account.path, name), { recursive: true, force: true }); }
  }
}
