import { useState, type ReactNode } from 'react';
import type { Command, Provider, Settings, Snapshot } from '../shared/types';
import { Button } from './Button';
import { chooseCli } from './choose-cli';
import { displayMessage, t } from './i18n';
import { Icon } from './icons';

/** What is known about a CLI, in the same form on every screen. It has no reason until the first check ends, so nothing is wrong yet. */
export function CliState({ cli, service, children }: { cli: Snapshot['cli'][Provider]; service?: string; children?: ReactNode }) {
  if (cli.available) return children;
  return cli.reason ? <span className="inline-warning"><Icon name="alert" className="quota-urgency-icon"/>{service && `${service} · `}{displayMessage(cli.reason)}</span>
    : t("CLI를 확인하고 있습니다.");
}

/** The two ways to a CLI that was not found, for a place that already says what is missing. */
export function ChooseCli({ provider, service, disabled, act, settings }: {
  provider: Provider; /** Names the CLI where the buttons of both are on one screen. */ service?: string; disabled?: boolean; settings: Pick<Settings, 'claudePath' | 'codexPath'>;
  act: (command: Command, success?: string, callerHandlesError?: boolean) => Promise<unknown>;
}) {
  const [pending, setPending] = useState<'choose' | 'find'>(), [error, setError] = useState('');
  async function find(choose?: boolean) {
    setPending(choose ? 'choose' : 'find'); setError('');
    try {
      if (choose && !await chooseCli(act, provider, settings)) return;
      const { cli } = await act({ type: 'cli.refresh' }, undefined, true) as Snapshot;
      if (!cli[provider].available) setError(t("CLI를 다시 확인했지만 사용할 수 없습니다. 설치나 업데이트가 끝났는지 확인하세요."));
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setPending(undefined); }
  }
  const button = (label: string) => service && `${service} · ${label}`;
  return <>
    {error && <p className="inline-error" role="alert">{displayMessage(error)}</p>}
    <div className="row-controls" style={{ flexWrap: 'wrap', marginTop: 'var(--dos-space-4)' }}>
      <Button type="button" small aria-label={button(t("CLI 다시 찾기"))} disabled={disabled || pending === 'choose'} busy={pending === 'find'} onClick={() => void find()}>{t("CLI 다시 찾기")}</Button>
      <Button type="button" small icon="folder" aria-label={button(t("실행 파일 선택"))} disabled={disabled || pending === 'find'} busy={pending === 'choose'} onClick={() => void find(true)}>{t("실행 파일 선택")}</Button>
    </div>
  </>;
}
