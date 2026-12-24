import type { Command, Provider, Settings } from '../shared/types';

export const installGuides: Record<Provider, string> = { claude: 'https://code.claude.com/docs/en/setup', codex: 'https://developers.openai.com/codex/cli/' };

export const cliPathKey = (provider: Provider) => provider === 'claude' ? 'claudePath' : 'codexPath';

/** Saves the executable the user picks. Resolves to false when none was picked. */
export async function chooseCli(act: (command: Command, success?: string, callerHandlesError?: boolean) => Promise<unknown>,
  provider: Provider, settings: Pick<Settings, 'claudePath' | 'codexPath'>) {
  const path = await act({ type: 'cli.choose', provider }, undefined, true);
  if (typeof path !== 'string' || !path) return false;
  const key = cliPathKey(provider);
  await act({ type: 'settings.update', settings: { [key]: path }, expected: { [key]: settings[key] } }, undefined, true);
  return true;
}
