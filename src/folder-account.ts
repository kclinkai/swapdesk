import type { FolderAccount } from '../shared/types';

/** The account set for a folder or, failing that, for its closest parent. */
export function folderAccount(assigned: readonly FolderAccount[], path: string) {
  let closest: FolderAccount | undefined;
  for (const item of assigned) {
    const inside = path === item.cwd || path.startsWith(item.cwd === '/' ? '/' : item.cwd + '/');
    if (inside && (!closest || item.cwd.length > closest.cwd.length)) closest = item;
  }
  return closest;
}
