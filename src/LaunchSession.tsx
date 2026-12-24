import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { Account, Command, Snapshot } from '../shared/types';
import { accountEmail, accountLabels } from '../shared/account-label';
import { projectMissing, projectUnreadable } from '../shared/operation-error';
import { workStartBlock, workStartReason } from '../shared/work-availability';
import { Button } from './Button';
import { accountPageSize } from './AccountPages';
import { ChooseCli } from './CliState';
import { defaultLoginCommand } from './default-login';
import { LaunchAccounts, LaunchQuota, LaunchTarget, launchAlternatives, remainingLimits, useAccountChoiceFocus } from './LaunchAccounts';
import { displayPath, projectChoices } from '../shared/display-path';
import { FieldError } from './FieldError';
import { folderAccount } from './folder-account';
import { displayMessage, t } from './i18n';
import { Icon, ProviderMark } from './icons';
import { Modal } from './Modal';
import { estimateTerminalSize, loadTerminal } from './TerminalLoader';

type Props = {
  accounts: Account[];
  initial: string;
  /** The app proposed `initial`. The user did not open this window from an account. */
  suggested?: boolean;
  initialFolder?: string;
  visible?: boolean;
  home: string;
  close: () => void;
  openPast: (preferred: string) => void;
  busyAccount: (id: string) => boolean;
  act: (command: Command, success?: string, callerHandlesError?: boolean | ((error: unknown) => boolean | undefined)) => Promise<unknown>;
  recentProjects: NonNullable<Snapshot['recentProjects']>;
  folderAccounts: NonNullable<Snapshot['folderAccounts']>;
  cli: Snapshot['cli'];
  now: number;
  settings: Snapshot['settings'];
  terminalIntegration: Snapshot['terminalIntegration'];
};

const preloadTerminal = () => { void loadTerminal(); };

/** A long path shows its last folder until the field is edited. */
function showPathEnd(input: HTMLInputElement | null) {
  if (input && document.activeElement !== input) input.scrollLeft = input.scrollWidth;
}

function typedFolder(raw: string, home: string) {
  const path = raw.trimStart();
  if (path.trimEnd() === '~') return { cwd: home };
  const cwd = path.startsWith('~/') ? home.replace(/\/+$/, '') + path.slice(1) : path;
  return cwd === cwd.trimEnd() ? { cwd } : { cwd, typedCwd: true as const };
}

/** The bridge keeps only an error's message, and the app may already have translated it. */
function folderRefused(message: string) {
  const shown = displayMessage(message), [unreadable] = displayMessage(projectUnreadable('…')).split('…');
  return shown === displayMessage(projectMissing) || shown.startsWith(unreadable);
}

type Comparison = 'compare' | 'alternatives';
type Step = Comparison | { focus: Comparison; changed: boolean; pickedFolder?: boolean };

export function LaunchSession({ accounts, initial, suggested, initialFolder, visible, home, close, openPast, busyAccount, act, recentProjects, folderAccounts, cli, settings, terminalIntegration, now }: Props) {
  const [chosen, setChosen] = useState(suggested ? undefined : initial);
  const [step, setStep] = useState<Step>();
  const [cwd, setCwd] = useState(initialFolder ?? recentProjects[0]?.cwd ?? '');
  const cwdInput = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => showPathEnd(cwdInput.current), [cwd, step]);
  const [name, setName] = useState('');
  const [picking, setPicking] = useState(false), [starting, setStarting] = useState(false);
  // A picked folder is used exactly as it is. Its name can end in a space.
  const [typed, setTyped] = useState(false);
  const chooseCwd = (path: string) => { setTyped(false); setCwd(path); };
  const project = useMemo(() => typed ? typedFolder(cwd, home) : { cwd }, [typed, cwd, home]);
  const [refused, setRefused] = useState<{ project: typeof project; message: string }>();
  const folderError = refused?.project === project ? refused.message : '';
  // A link or another spelling can lead to a folder with its own account.
  const lookup = useRef<Promise<string | null>>(undefined);
  const [folder, setFolder] = useState<{ project: typeof project; path: string | null }>();
  const proposed = useRef(initialFolder ? undefined : project);
  useEffect(() => {
    if (!project.cwd) return;
    let current = true;
    // The typed path is still compared as written.
    lookup.current = window.relay.invoke({ type: 'folder.resolve', ...project }).catch(() => null);
    void lookup.current.then(path => {
      if (!current) return;
      setFolder({ project, path });
      // The app filled in the last project. The user chooses again when its folder is gone.
      if (path === null && project === proposed.current) setCwd('');
    });
    return () => { current = false; };
  }, [project]);
  const resolved = folder?.project === project;
  const assignedTo = (path?: string | null) => folderAccount(folderAccounts, path ?? project.cwd);
  const assigned = assignedTo(resolved ? folder.path : undefined);
  const id = chosen ?? assigned?.accountId ?? initial;
  const folderDefault = useRef<HTMLDivElement>(null);
  const rememberDefault = useAccountChoiceFocus(() => folderDefault.current?.querySelector('button') ?? null);
  const submitting = useRef(false), alive = useRef(true);
  const lastControl = useRef<HTMLElement | null>(null);
  const startStatus = useRef<HTMLParagraphElement>(null);
  const hint = useId(), reasonId = useId(), cwdHintId = useId(), nameHint = useId(), accountInput = useId(), scope = useId();
  const rememberChoice = useAccountChoiceFocus(() => document.getElementById(accountInput));
  const busy = starting || busyAccount(id);
  const locked = starting || picking;
  const labels = useMemo(() => accountLabels(accounts), [accounts]);
  const projects = useMemo(() => projectChoices(recentProjects, home), [recentProjects, home]);
  const selected = accounts.find(account => account.id === id);
  const selectedCli = selected && cli[selected.provider];
  const startReason = workStartReason(selected, cli);
  const loginBlocked = !!selected && workStartBlock(selected, cli)?.kind === 'login';
  const loginCommand = loginBlocked && !selected.owned ? defaultLoginCommand(selected.provider, { terminalIntegration }) : undefined;
  // The start uses this answer of the official CLI, and a login that it refuses shows before the start.
  const checked = useRef(new Set<string>()), settled = !!chosen || !project.cwd || resolved;
  useEffect(() => {
    if (startReason || !settled || checked.current.has(id)) return;
    checked.current.add(id);
    void window.relay.invoke({ type: 'session.prepare', id }).catch(() => { /* Starting the work reports the same problem. */ });
  }, [startReason, settled, id]);
  const run = (command: Command, success?: string) => void act(command, success).catch(() => { /* act shows the failure. */ });
  const alternatives = useMemo(() => selected && accounts.length > 1
    ? launchAlternatives(selected, accounts, now, cli, busyAccount) : undefined,
    [selected, accounts, now, cli, busyAccount]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useLayoutEffect(() => {
    const control = lastControl.current;
    if (!control) return;
    // Chromium can deliver Escape to a newly disabled input before blurring it.
    if (starting && (document.activeElement === control || document.activeElement === document.body)) startStatus.current?.focus();
    if (locked) return;
    if (document.activeElement === document.body) control.focus();
  }, [locked, starting]);

  async function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!project.cwd) {
      document.getElementById('launch-cwd')?.focus();
      return;
    }
    if (startReason || busy || picking || submitting.current) return;
    submitting.current = true;
    setStarting(true);
    try {
      // Show the account of a folder that is still being read before anything runs with another one.
      if (!resolved && !chosen && (assignedTo(await lookup.current)?.accountId ?? initial) !== id) return;
      await act({ type: 'session.start', id, ...project, name: name.trim() || t("새 작업"), ...estimateTerminalSize() }, undefined, error => {
        const { message } = error as Error;
        if (!folderRefused(message)) return;
        if (!alive.current) return false;
        setRefused({ project, message });
        lastControl.current = cwdInput.current;
        return true;
      });
    } catch { /* The app displays any other error inside the current dialog. */ }
    finally { submitting.current = false; if (alive.current) setStarting(false); }
  }
  async function chooseFolder() {
    setPicking(true);
    try {
      const path = await act({ type: 'directory.pick' });
      if (path && alive.current) chooseCwd(String(path));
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
  function saveDefault(command: Extract<Command, { type: 'folder.account.set' | 'folder.account.clear' }>) {
    void act(command).catch(() => {}); // The app displays the error inside this dialog.
  }
  function choose(next: string) {
    setChosen(next);
    setStep({ focus: 'compare', changed: next !== id });
  }
  if (typeof step === 'string') return <LaunchAccounts
    accounts={step === 'compare' ? accounts : alternatives?.peers ?? []}
    alternatives={step === 'alternatives' ? { selected, limits: alternatives?.current } : undefined}
    labels={labels} cli={cli} now={now} current={id} home={home} visible={visible}
    cancel={() => setStep({ focus: step, changed: false })} choose={choose}/>;
  const many = accounts.length > accountPageSize;
  if (step?.changed && !selected) setStep({ ...step, changed: false });
  const folderChoice = assigned?.accountId === id;
  const changed = step?.changed && !!selected && !folderChoice;
  const description = changed ? `${scope} ${hint}` : selected ? hint : undefined;
  // One way to the comparison at a time: accounts with more left, when this one is nearly used up.
  const comparesAll = !many && accounts.length > 1 && !alternatives;
  const returnToAlternatives = !!step && !!alternatives && (step.focus === 'alternatives' || !many);
  const needsFolder = !cwd.trim();
  const returnToCompare = !!step && !returnToAlternatives && accounts.length > 1;
  const selectedLabel = labels.get(id) ?? t("제거된 계정");
  return <Modal visible={visible} title={t("새 작업")} description={<>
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
                {folderChoice && <span className="tag accent"><Icon name="folder"/>{t("폴더 기본 계정")}</span>}
              </label>
              {comparesAll && <button type="button" className="text-button" aria-haspopup="dialog"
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
            <ProviderMark key={id} provider={selected.provider}/>
            <span>{accountEmail(selected, accounts) ?? (selected.provider === 'claude' ? 'Claude Code' : 'Codex')}
              <code title={selected.directory}>{displayPath(selected.directory, home)}</code>
            </span>
          </div>}
          {selected && !startReason && <LaunchQuota account={selected} now={now}/>}
          {selected && alternatives && <button type="button" className="text-button launch-alternatives" aria-haspopup="dialog"
            onFocus={rememberChoice} data-initial-focus={returnToAlternatives || undefined} disabled={locked}
            aria-description={t("선택한 계정 · {0}", [remainingLimits(alternatives.current)])}
            onClick={() => setStep('alternatives')}>
            <strong>{t("다른 {0} 계정 비교", [selected.provider === 'claude' ? 'Claude Code' : 'Codex'])}</strong>
            <span>{t("첫 후보 · {0}", [`${labels.get(alternatives.best.account.id)} · ${remainingLimits(alternatives.best)}`])}</span><Icon name="arrow-right"/>
          </button>}
          {selectedCli && !selectedCli.available && <div className="field"><MissingCli key={id} provider={selected.provider} cli={selectedCli} reasonId={reasonId} busy={busy} act={act} settings={settings}/></div>}
          {startReason && selectedCli?.available !== false && <div className="field"><div>
            <p id={reasonId} className="form-help" role="status">{displayMessage(startReason)}</p>
            {loginCommand && <p className="form-help">{t("이 계정은 원래 CLI에서 로그인합니다. 터미널에서 아래 명령으로 로그인한 뒤 ‘계정 상태 다시 확인’을 누르세요.")}<br/><code>{loginCommand}</code></p>}
            {loginBlocked && <div className="row-controls" style={{ flexWrap: 'wrap', marginTop: 'var(--dos-space-4)' }}>
              {loginCommand && <Button type="button" small icon="copy" onClick={() => run({ type: 'clipboard.copy', text: loginCommand }, t("로그인 명령을 복사했습니다. 터미널에 붙여넣으세요."))}>{t("로그인 명령 복사")}</Button>}
              <Button type="button" small icon="link" disabled={locked || busy}
                onClick={() => run({ type: selected.owned ? 'account.login' : 'account.refresh', id })}>
                {selected.owned ? t("로그인 연결") : t("계정 상태 다시 확인")}</Button>
            </div>}
          </div></div>}
          <label className="field">{t("작업 이름")}
            <input data-initial-focus={!needsFolder && !returnToCompare && !returnToAlternatives || undefined} aria-label={t("작업 이름")} aria-describedby={nameHint} disabled={locked} maxLength={80} placeholder={t("예: 웹사이트 작업")} value={name} onChange={event => setName(event.target.value)}/>
            <small id={nameHint}>{t("비워 두면 첫 요청으로 이름을 정합니다.")}</small>
          </label>
          <div className="field"><label htmlFor="launch-cwd">{t("프로젝트 폴더")}</label>
            <div className="input-action">
              <input id="launch-cwd" ref={cwdInput} data-initial-focus={needsFolder && !returnToCompare && !returnToAlternatives || undefined} className="input-mono" required maxLength={4096} disabled={locked} aria-label={t("프로젝트 폴더")} aria-invalid={!!folderError || undefined} aria-describedby={!cwd.trim() || folderError ? cwdHintId : undefined} title={cwd} value={cwd} onChange={event => { setTyped(true); setCwd(event.target.value); }}
                onBlur={event => { const input = event.currentTarget; requestAnimationFrame(() => showPathEnd(input)); }}/>
              <Button type="button" icon="folder" disabled={locked} onClick={chooseFolder}>{t("선택")}</Button>
            </div>
            {folderError && <FieldError id={cwdHintId}>{displayMessage(folderError)}</FieldError>}
            <div ref={folderDefault} className="folder-default" onFocus={rememberDefault}>
              <div className="row-controls">{!cwd.trim() ? <small id={cwdHintId} role="status">{t("프로젝트 폴더를 먼저 선택하거나 입력하세요.")}</small> : <>
                {assigned && <span className="launch-reading" role="status">{assigned.cwd === (resolved && folder.path || project.cwd)
                  ? t("이 폴더의 기본 계정 · {0}", [labels.get(assigned.accountId)])
                  : t("상위 폴더 {0}의 기본 계정 · {1}", [displayPath(assigned.cwd, home), labels.get(assigned.accountId)])}</span>}
                {assigned && <button type="button" className="text-button" disabled={locked}
                  aria-label={t("{0} 기본 계정 지정 해제", [displayPath(assigned.cwd, home)])}
                  onClick={event => { if (event.detail <= 1) saveDefault({ type: 'folder.account.clear', cwd: assigned.cwd }); }}>
                  <Icon name="close"/>{t("지정 해제")}</button>}
                {selected && assigned?.accountId !== id && <button type="button" className="text-button" disabled={locked}
                  onClick={event => { if (event.detail <= 1) saveDefault({ type: 'folder.account.set', id, ...project }); }}>
                  <Icon name="folder"/>{t("선택한 계정을 이 폴더의 기본으로 지정")}</button>}
              </>}</div>
              <small style={cwd.trim() ? undefined : { visibility: 'hidden' }}>{t("하위 폴더의 새 작업에도 적용됩니다. 터미널 기본 계정은 바뀌지 않습니다.")}</small>
            </div>
          </div>
        </div>
        {recentProjects.length > 0 && <div className="recent-projects">
          <h3><Icon name="folder"/>{t("최근 프로젝트")}<span className="right-label" aria-hidden>{recentProjects.length}</span></h3>
          <div className="recent-folders" role="list" data-restored={step && !step.pickedFolder || undefined}>
            {projects.map(project => <div className="recent-folder" role="listitem" key={project.cwd}>
              <button type="button" className="recent-path" title={project.cwd} aria-pressed={cwd === project.cwd} disabled={locked}
                onClick={() => {
                  if (step && !step.pickedFolder && cwd !== project.cwd) setStep({ ...step, pickedFolder: true });
                  chooseCwd(project.cwd);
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
      {!startReason && busy && !starting && <p id={reasonId} role="status" className="form-help">{t("이 계정의 다른 처리가 끝나면 작업을 시작할 수 있습니다.")}</p>}
      {starting && <p ref={startStatus} tabIndex={-1} role="status" className="form-help">{t("창을 닫아도 작업 시작은 계속됩니다.")}</p>}
      <div className="modal-actions">
        <button type="button" className="text-button launch-past" aria-haspopup="dialog" disabled={locked} onClick={() => openPast(id)}><Icon name="chat"/>{t("이전 대화 열기")}</button>
        <Button type="button" onClick={close}>{starting ? t("창만 닫기") : t("취소")}</Button>
        <Button primary type="submit" icon="plus" disabled={!!startReason || busy || picking || !cwd.trim()}
          onPointerEnter={preloadTerminal} onFocus={preloadTerminal}
          title={!cwd.trim() ? t("프로젝트 폴더를 먼저 선택하거나 입력하세요.") : undefined}
          aria-describedby={startReason || busy && !starting ? reasonId : !cwd.trim() ? cwdHintId : undefined} busy={starting}>{t("작업 시작")}</Button>
      </div>
    </form>
  </Modal>;
}

function MissingCli({ provider, cli, reasonId, busy, act, settings }: Pick<Props, 'act' | 'settings'> & {
  provider: Account['provider']; cli: Snapshot['cli'][Account['provider']]; reasonId: string; busy: boolean;
}) {
  return <div id={reasonId} className="inline-error" role="status">
    <p>{displayMessage(cli.reason) || `${t("CLI 실행 파일을 찾지 못했습니다.")} ${t("CLI를 설치하거나 실행 파일을 선택하세요.")}`}</p>
    <ChooseCli provider={provider} disabled={busy} act={act} settings={settings}/>
  </div>;
}
