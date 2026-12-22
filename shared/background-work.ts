import { nativeCommand } from './native-command';
import { shellQuote } from './shell-quote';
import type { Account, BackgroundWork, Snapshot } from './types';

/** The background Claude jobs of one account, or undefined when they could not be checked. */
export function backgroundJobs(work: BackgroundWork | undefined, accountId: string) {
  const found = work?.find(item => item.accountId === accountId);
  return found ? found.jobs : work && [];
}
/** Runs from any terminal, also after the account is removed or the app quits. */
function claudeCommand({ directory }: Pick<Account, 'directory'>, args: string, { home, terminalIntegration }: Pick<Snapshot, 'home' | 'terminalIntegration'>) {
  const profile = directory === `${home}/.claude` ? '-u CLAUDE_CONFIG_DIR' : `CLAUDE_CONFIG_DIR=${shellQuote(directory)}`;
  return `env ${profile} ${nativeCommand('claude', terminalIntegration)} ${args}`;
}
export const stopBackgroundCommand = (account: Pick<Account, 'directory'>, job: string, state: Pick<Snapshot, 'home' | 'terminalIntegration'>) =>
  claudeCommand(account, `stop ${job}`, state);
/** Claude's own list, where each background job can be stopped. */
export const listBackgroundCommand = (account: Pick<Account, 'directory'>, state: Pick<Snapshot, 'home' | 'terminalIntegration'>) =>
  claudeCommand(account, 'agents', state);
