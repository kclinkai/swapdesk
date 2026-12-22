import { nativeCommand } from '../shared/native-command';
import type { Provider, Snapshot } from '../shared/types';

/** Integrated terminals refuse sign-in changes, so they need the independent command. */
export function defaultLoginCommand(provider: Provider, { terminalIntegration }: Pick<Snapshot, 'terminalIntegration'>) {
  return `${nativeCommand(provider, terminalIntegration)} ${provider === 'claude' ? 'auth login --claudeai' : 'login'}`;
}
