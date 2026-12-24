import { parentPort, receiveMessageOnPort, workerData } from 'node:worker_threads';
import { CliSettings } from './cli-settings';
import { ProfileRoots } from './profile-roots';
import { inspectCliSettings, resolveConflicts, unconfirmedSettings, workspaceStatus, type SettingsPermission, type SettingsWork } from './cli-settings-job';
import { WorkspaceLinks } from './workspace-links';
import { rebindLegacyProfilePublications, verifyDirectory, type DirectoryIdentity } from './file-publication';
import { OperationError, operationError } from './operation-error';

const { home, directory, entry, command, profiles, version, refresh, reply, ready } = workerData as SettingsWork;
const controller = parentPort!;
const unconfirmed = unconfirmedSettings(command);
let disconnected = false;
function verify(id?: string, full = false, confirmed?: DirectoryIdentity) {
  if (disconnected) throw new Error(unconfirmed);
  Atomics.store(ready, 0, 0);
  controller.postMessage({ kind: 'verify', id, full, confirmed });
  const status = Atomics.wait(ready, 0, 0, 30_000);
  const permission = (status === 'timed-out' ? undefined : receiveMessageOnPort(reply)?.message) as SettingsPermission | undefined;
  if (!permission) {
    // A late permission must never be consumed by another profile.
    disconnected = true;
    throw new Error(unconfirmed);
  }
  if ('error' in permission) {
    const { code, message, retryable } = permission.error;
    throw new OperationError(code, message, retryable);
  }
  verifyDirectory(directory);
  return permission.root;
}
try {
  verify();
  // Only the controller may enroll a profile or migrate a legacy binding.
  // The controller reserves membership for the whole command. Recheck the
  // individual registration and on-disk identity on every access.
  const roots = new ProfileRoots(home, directory.requested, entry);
  const checkedBindings = new Map<string, string>();
  let registered = roots.registeredAccessBatch(profiles, checkedBindings);
  const histories = new Set<string>();
  const access = (profile: typeof profiles[number], checkHistory = command.type === 'cliSettings.get') => {
    verify(profile.id);
    try {
      const root = registered(profile);
      if (checkHistory && profile.owned) {
        rebindLegacyProfilePublications(root.requested, () => {
          throw new Error('기존 계정 폴더의 보존 기록을 확인해야 합니다.');
        }, entry, undefined, histories);
        const binding = checkedBindings.get(profile.id);
        if (!binding || binding !== profile.confirmedBinding) {
          verify(profile.id, false, root);
          profile.confirmedBinding = binding;
        }
      }
      return root;
    } catch {
      const root = verify(profile.id, true);
      if (!root || root.requested !== profile.directory) throw new Error('계정 등록 정보가 변경되었습니다. 다시 실행하세요.');
      // Enrollment or migration changes the registry used by this batch.
      registered = roots.registeredAccessBatch(profiles, checkedBindings);
      return root;
    }
  };
  const settings = new CliSettings(directory.requested, entry);
  const statusAccess = (profile: typeof profiles[number]) => access(profile, true);
  const workspace = new WorkspaceLinks(home, directory.requested, entry, statusAccess);
  if (command.type === 'cliSettings.resolve') resolveConflicts(settings, workspace, command, profiles, access);
  if (command.type === 'cliSettings.follow') workspace.settings.follow(profiles.find(profile => profile.id === command.id)!, access);
  const view = command.type !== 'cliSettings.update' && command.type !== 'cliSettings.account'
    ? inspectCliSettings(settings, profiles, access, refresh, verify)
    : settings.update(profiles, command.provider, command.values, command.expected, access, version,
      command.type === 'cliSettings.update' && command.applyAll,
      command.type === 'cliSettings.account' ? command.id : undefined,
      command.type === 'cliSettings.account' && command.adoptCurrent,
      command.observations, verify);
  verify();
  workspaceStatus(workspace, view, profiles, statusAccess);
  verify();
  controller.postMessage({ kind: 'result', view });
} catch (error) {
  controller.postMessage({ kind: 'failed', error: operationError(error) });
} finally {
  reply.close();
}
