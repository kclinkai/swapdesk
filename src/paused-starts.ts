import type { Account, Command } from '../shared/types';

/** Versions through 0.3.38 kept the starts that "Pause all" turned off only in the window. Moves them to the saved state once. */
export async function movePausedStarts(accounts: readonly Account[], send: (command: Command) => Promise<unknown>) {
  const key = 'swapdesk.automation.paused', saved = localStorage.getItem(key)?.split(' ');
  if (!saved) return;
  const ids = saved.filter(id => accounts.some(account => account.id === id));
  if (ids.length) await send({ type: 'schedule.adoptPaused', ids });
  localStorage.removeItem(key);
}
