import type { ManagedSession } from './types';

// Work keeps the name of the language it was started in, and the renderer loads one language at a time.
const defaultNames = new Set(['새 작업', 'New work', '新建工作']);

export const awaitsWorkName = ({ kind, name, autoName }: Pick<ManagedSession, 'kind' | 'name' | 'autoName'>) =>
  kind === 'work' && autoName === undefined && defaultNames.has(name);

export const workFolderName = (cwd: string) => cwd.slice(cwd.lastIndexOf('/') + 1) || cwd;

/** A request can hold private text, so alerts, the menu bar and saved activity name the project folder instead. */
export const publicWorkName = (session: Pick<ManagedSession, 'kind' | 'name' | 'cwd' | 'autoName'>) =>
  session.autoName || awaitsWorkName(session) ? workFolderName(session.cwd) : session.name;
