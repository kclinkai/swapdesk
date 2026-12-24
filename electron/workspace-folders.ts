import type { Provider } from '../shared/types';

export const workspaceFolders: Record<Provider, string[]> = {
  claude: ['projects', 'file-history', 'plans', 'todos', 'tasks', 'agents', 'commands'],
  codex: ['sessions', 'archived_sessions', 'agents', 'rules'],
};
export const conversationFolders: Record<Provider, string[]> = { claude: ['projects'], codex: ['sessions', 'archived_sessions'] };
