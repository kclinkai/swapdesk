import type { Provider } from '../shared/types';

export const workspaceFolders: Record<Provider, string[]> = {
  claude: ['projects', 'file-history', 'plans', 'todos', 'tasks', 'agents', 'commands', 'plugins'],
  codex: ['sessions', 'archived_sessions', 'agents', 'rules'],
};
