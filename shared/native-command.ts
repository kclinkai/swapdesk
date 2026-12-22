import type { Provider, Snapshot } from './types';

/** Integrated terminals choose an account themselves, so a command for one account folder needs the independent CLI. */
export function nativeCommand(provider: Provider, { installed, registered, nativeCommands }: Snapshot['terminalIntegration']) {
  return (installed || registered) && nativeCommands?.[provider] || provider;
}
