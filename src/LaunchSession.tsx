import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { Account, Command, Snapshot } from '../shared/types';
import { accountLabels } from '../shared/account-label';
import { workStartReason } from '../shared/work-availability';
import { Button } from './Button';
import { accountPageSize } from './AccountPages';
import { LaunchAccounts, LaunchQuota, LaunchTarget, launchAlternatives, remainingLimits, useAccountChoiceFocus } from './LaunchAccounts';
import type { UsageDisplayContext } from '../shared/usage-status';
import { displayPath, projectChoices } from './display-path';
import { displayMessage, t } from './i18n';
import { Icon, ProviderMark } from './icons';
import { Modal } from './Modal';
import { estimateTerminalSize, loadTerminal } from './TerminalLoader';

type Props = {
  accounts: Account[];
  initial: string;
  initialFolder?: string;
  home: string;
  close: () => void;
  busyAccount: (id: string) => boolean;
  act: (command: Command, success?: string, callerHandlesError?: boolean) => Promise<unknown>;
  recentProjects: NonNullable<Snapshot['recentProjects']>;
  cli: Snapshot['cli'];
  context: UsageDisplayContext;
  settings: () => void;
};

const preloadTerminal = () => { void loadTerminal(); };

function resolveLaunchCwd(raw: string, home: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed === '~') return home;
  if (trimmed.startsWith('~/')) return home.replace(/\/+$/, '') + trimmed.slice(1);
  return trimmed;
}

type Comparison = 'compare' | 'alternatives';
type Step = Comparison | { focus: Comparison; changed: boolean; pickedFolder?: boolean };

export function LaunchSession({ accounts, initial, initialFolder, home, close, busyAccount, act, recentProjects, cli, settings, context }: Props) {
  const [id, setId] = useState(initial);
  const [step, setStep] = useState<Step>();
  const [cwd, setCwd] = useState(initialFolder ?? recentProjects[0]?.cwd ?? home);
  const [name, setName] = useState('');
  const [picking, setPicking] = useState(false), [starting, setStarting] = useState(false);
  const submitting = useRef(false), alive = useRef(true);
  const lastControl = useRef<HTMLElement | null>(null);
  const startStatus = useRef<HTMLParagraphElement>(null);
  const hint = useId(), reasonId = useId(), cwdHintId = useId(), accountInput = useId(), scope = useId();
  const rememberChoice = useAccountChoiceFocus(() => document.getElementById(accountInput));
  const busy = starting || busyAccount(id);
  const locked = starting || picking;
  const labels = useMemo(() => accountLabels(accounts), [accounts]);
  const projects = useMemo(() => projectChoices(recentProjects, home), [recentProjects, home]);
  const selected = accounts.find(account => account.id === id);
  const selectedCli = selected && cli[selected.provider];
  const startReason = workStartReason(selected, cli);
  const { now, claudeUsageEnabled } = context;
  const alternatives = useMemo(() => selected && accounts.length > 1
    ? launchAlternatives(selected, accounts, { now, claudeUsageEnabled }, cli, busyAccount) : undefined,
    [selected, accounts, now, claudeUsageEnabled, cli, busyAccount]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useLayoutEffect(() => {
    const control = lastControl.current;
    if (!control) return;
    // Chromium can deliver Escape to a newly disabled input before blurring it.
    if (starting && (document.activeElement === control || document.activeElement === document.body)) startStatus.current?.focus();
    if (locked) return;
    if (document.activeElement === document.body) control.focus();
    if (document.activeElement === control && control.matches('button[type="submit"]') &&
        control.closest('dialog')?.querySelector('.modal-feedback[role="alert"]')) {
      control.scrollIntoView({ block: 'nearest' });
    }
  }, [locked, starting]);

  async function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const resolvedCwd = resolveLaunchCwd(cwd, home);
    if (!resolvedCwd) {
      document.getElementById('launch-cwd')?.focus();
      return;
    }
    if (startReason || busy || picking || submitting.current) return;
    submitting.current = true;
    setStarting(true);
    try { await act({ type: 'session.start', id, cwd: resolvedCwd, name: name.trim() || t("새 작업"), ...estimateTerminalSize() }); }
    catch { /* The app displays the error inside the current dialog. */ }
    finally { submitting.current = false; if (alive.current) setStarting(false); }
  }
  async function chooseFolder() {
    setPicking(true);
    try {
      const path = await act({ type: 'directory.pick' });
      if (path && alive.current) setCwd(String(path));
    } catch { /* Keep the previous path. */ }
    finally { if (alive.current) setPicking(false); }
  }
  function removeProject(event: React.MouseEvent<HTMLButtonElement>, cwd: string) {
    const button = event.currentTarget;
    if (event.detail) {
      // A row, Start, or even the backdrop can move under the rest of this click sequence.
      const dialog = button.closest('dialog'), sequence = new AbortController();
      const guard = (next: MouseEvent) => {
        if (next.detail <= 1) return sequence.abort();
        next.preventDefault();
        next.stopPropagation();
      };
      dialog?.addEventListener('mousedown', guard, { signal: sequence.signal });
      dialog?.addEventListener('click', guard, { signal: sequence.signal });
    }
    // Move before publication, while the neighboring folders are still known.
    const row = button.closest('.recent-folder');
    const neighbor = row?.nextElementSibling ?? row?.previousElementSibling;
    (neighbor?.querySelector<HTMLElement>('.recent-path') ?? document.getElementById('launch-cwd'))?.focus();
    void act({ type: 'project.recent.remove', cwd }).catch(() => {});
  }
  function choose(next: string) {
    setId(next);
    setStep({ focus: 'compare', changed: next !== id });
  }
  if (typeof step === 'string') return <LaunchAccounts
    accounts={step === 'compare' ? accounts : alternatives?.peers ?? []}
    alternatives={step === 'alternatives' ? { selected, limits: alternatives?.current } : undefined}
    labels={labels} cli={cli} context={context} current={id} home={home}
    cancel={() => setStep({ focus: step, changed: false })} choose={choose}/>;
  const many = accounts.length > accountPageSize;
  if (step?.changed && !selected) setStep({ ...step, changed: false });
  const changed = step?.changed && !!selected;
  const description = changed ? `${scope} ${hint}` : selected ? hint : undefined;
  const returnToAlternatives = step?.focus === 'alternatives' && !!alternatives;
  const returnToCompare = !!step && !returnToAlternatives && accounts.length > 1;
  const selectedLabel = labels.get(id) ?? t("제거된 계정");
  return <Modal title={t("새 작업 세션")} description={<>
    <span className="launch-intro">{t("실제 CLI를 앱 안의 터미널에서 실행합니다.")}</span>
    <LaunchTarget label={selectedLabel} account={selected} accounts={accounts}/>
  </>} close={close}>
    <form noValidate onSubmit={start} onFocus={event => { if (!startStatus.current?.contains(event.target)) lastControl.current = event.target; }}
      onKeyDown={event => {
        // Tab can move a held Space to a different button before keyup.
        if (event.repeat && event.key === ' ' && event.target instanceof HTMLButtonElement && !event.nativeEvent.isComposing)
          event.preventDefault();
      }}>
      <div className="launch-layout" data-launch-return={step && (changed ? 'changed' : 'restored')}>
        <div className="launch-form">
          <div className="field" onFocus={rememberChoice}>
            <div className="launch-choose heading-actions">
              <label className="row-controls" htmlFor={accountInput}>{t("계정")}
                {changed && <span id={scope} className="tag accent"><Icon name="check"/>{t("이번 작업만")}</span>}
              </label>
              {!many && accounts.length > 1 && <button type="button" className="text-button" aria-haspopup="dialog"
                aria-describedby={changed ? `${scope} ${accountInput}` : undefined}
                data-initial-focus={returnToCompare || undefined} disabled={locked} onClick={() => setStep('compare')}>
                <Icon name="users"/>{t("계정 비교")}
              </button>}
            </div>
            {many ? <button id={accountInput} type="button" className="launch-selector" aria-haspopup="dialog"
              aria-label={`${selectedLabel} · ${t("계정 비교")}`} aria-describedby={description}
              data-initial-focus={returnToCompare || undefined} disabled={locked} onClick={() => setStep('compare')}>
              <strong>{selectedLabel}</strong><span>{t("계정 비교")}<Icon name="chevron"/></span>
            </button> :
              <select id={accountInput} aria-label={t("계정")} aria-describedby={description} disabled={locked} value={id} onChange={event => choose(event.target.value)}>
                {!selected && <option value={id} disabled>{t("제거된 계정")}</option>}
                {accounts.map(account => {
                  const reason = workStartReason(account, cli);
                  const label = labels.get(account.id);
                  const provider = account.provider === 'claude' ? 'Claude Code' : 'Codex';
                  return <option value={account.id} key={account.id} disabled={!!reason}>
                    {label}{label === account.name && ` · ${provider}`}{reason ? ` · ${displayMessage(reason)}` : ''}
                  </option>;
                })}
              </select>
            }
          </div>
          {selected && <div className="launch-identity" id={hint}>
            <ProviderMark key={id} decorative provider={selected.provider}/>
            <span>{selected.provider === 'claude' ? 'Claude Code' : 'Codex'}{selected.email && ` · ${selected.email}`}
              <code title={selected.directory}>{displayPath(selected.directory, home)}</code>
            </span>
          </div>}
          {selected && !startReason && <LaunchQuota account={selected} context={context}/>}
          {selected && alternatives && <button type="button" className="text-button launch-alternatives" aria-haspopup="dialog"
            onFocus={rememberChoice} data-initial-focus={returnToAlternatives || undefined} disabled={locked}
            aria-description={t("선택한 계정 · {0}", [remainingLimits(alternatives.current)])}
            onClick={() => setStep('alternatives')}>
            <strong>{t("다른 {0} 계정 비교", [selected.provider === 'claude' ? 'Claude Code' : 'Codex'])}</strong>
            <span>{t("첫 후보 · {0}", [remainingLimits(alternatives.best)])}</span><Icon name="arrow-right"/>
          </button>}
          {selectedCli && !selectedCli.available && <MissingCli key={id} cli={selectedCli} reasonId={reasonId} busy={busy} act={act} settings={settings}/>}
          {startReason && selectedCli?.available !== false && <p id={reasonId} className="form-help" role="status">{displayMessage(startReason)}</p>}
          <label className="field">{t("세션 이름")}
            <input data-initial-focus={!returnToCompare && !returnToAlternatives || undefined} disabled={locked} maxLength={80} placeholder={t("예: 웹사이트 작업")} value={name} onChange={event => setName(event.target.value)}/>
          </label>
          <div className="field"><label htmlFor="launch-cwd">{t("프로젝트 폴더")}</label>
            <div className="input-action">
              <input id="launch-cwd" className="input-mono" required maxLength={4096} disabled={locked} aria-label={t("프로젝트 폴더")} aria-invalid={!cwd.trim() || undefined} aria-describedby={!cwd.trim() ? cwdHintId : undefined} title={cwd} value={cwd} onChange={event => setCwd(event.target.value)}/>
              <Button type="button" icon="folder" disabled={locked} onClick={chooseFolder}>{t("선택")}</Button>
            </div>
            {!cwd.trim() && <small id={cwdHintId} role="status">{t("프로젝트 폴더를 먼저 선택하거나 입력하세요.")}</small>}
          </div>
        </div>
        {recentProjects.length > 0 && <div className="recent-projects">
          <h3><Icon name="history"/>{t("최근 프로젝트")}<span className="right-label" aria-hidden>{recentProjects.length}</span></h3>
          <div className="recent-folders" role="list" data-restored={step && !step.pickedFolder || undefined}>
            {projects.map(project => <div className="recent-folder" role="listitem" key={project.cwd}>
              <button type="button" className="recent-path" title={project.cwd} aria-pressed={cwd === project.cwd} disabled={locked}
                onClick={() => {
                  if (step && !step.pickedFolder && cwd !== project.cwd) setStep({ ...step, pickedFolder: true });
                  setCwd(project.cwd);
                }}>
                <Icon name={cwd === project.cwd ? 'check' : 'folder'}/>
                <span>
                  <strong><bdi>{project.name}</bdi></strong>
                  {project.parent && <bdi className="tag accent">{project.parent}</bdi>}
                  <code>{displayPath(project.cwd, home)}</code>
                </span>
              </button>
              <button type="button" className="icon-button" disabled={busy || picking}
                aria-label={`${t("목록에서 제거")} · ${displayPath(project.cwd, home)}`} title={t("목록에서 제거")}
                onClick={event => removeProject(event, project.cwd)}>
                <Icon name="close"/>
              </button>
            </div>)}
          </div>
        </div>}
      </div>
      {!startReason && busy && !starting && <p id={reasonId} role="status" className="form-help">{t("이 계정의 작업이 끝나면 세션을 시작할 수 있습니다.")}</p>}
      {starting && <p ref={startStatus} tabIndex={-1} role="status" className="form-help">{t("창을 닫아도 세션 시작은 계속됩니다.")}</p>}
      <div className="modal-actions">
        <Button type="button" onClick={close}>{starting ? t("창만 닫기") : t("취소")}</Button>
        <Button primary type="submit" icon="terminal" disabled={!!startReason || busy || picking || !cwd.trim()}
          onPointerEnter={preloadTerminal} onFocus={preloadTerminal}
          title={!cwd.trim() ? t("프로젝트 폴더를 먼저 선택하거나 입력하세요.") : undefined}
          aria-describedby={startReason || busy && !starting ? reasonId : !cwd.trim() ? cwdHintId : undefined} busy={starting}>{t("세션 시작")}</Button>
      </div>
    </form>
  </Modal>;
}

function MissingCli({ cli, reasonId, busy, act, settings }: Pick<Props, 'act' | 'settings'> & {
  cli: Snapshot['cli'][Account['provider']]; reasonId: string; busy: boolean;
}) {
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');
  async function refresh() {
    setChecking(true);
    setError('');
    try { await act({ type: 'cli.refresh' }, undefined, true); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setChecking(false); }
  }
  return <div id={reasonId} className="inline-error" role="status">
    <p>{displayMessage(cli.reason) || t("CLI 실행 파일을 찾지 못했습니다.")} {cli.unsupported
      ? t("CLI를 업데이트하거나 지원하는 실행 파일을 선택하세요.") : t("CLI를 설치하거나 실행 파일을 선택하세요.")}</p>
    {error && <p role="alert">{displayMessage(error)}</p>}
    <div className="row-controls" style={{ flexWrap: 'wrap', marginTop: 'var(--dos-space-4)' }}>
      <Button type="button" small disabled={busy} busy={checking} onClick={() => void refresh()}>{t("CLI 다시 찾기")}</Button>
      <Button type="button" small onClick={settings}>{t("CLI 연결 설정")}</Button>
    </div>
  </div>;
}
