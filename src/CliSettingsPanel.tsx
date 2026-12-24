import { accountLabels } from '../shared/account-label';
import type { Locale } from '../shared/locale-info';
import { SUGGESTED_MODELS } from '../shared/usage-pricing';
import { t, displayMessage, useLocale } from './i18n';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { Command, Provider, Snapshot } from '../shared/types';
import type { CliValues } from '../shared/cli-values';
import type { CliSettingsView, SettingsChoices, SettingsConflict } from '../shared/cli-settings';
import { Button } from './Button';
import { Icon } from './icons';
import { useAccountPages } from './AccountPages';

const MODEL_RE = /^[^\u0000-\u001f\u007f]+$/;
const EFFORT_RE = /^[^\s\u0000-\u001f\u007f]+$/;

const EFFORT_LABELS: Record<string, Record<Locale, string>> = {
  low: { ko: '낮음', en: 'Low', 'zh-CN': '低' },
  medium: { ko: '보통', en: 'Medium', 'zh-CN': '中' },
  high: { ko: '높음', en: 'High', 'zh-CN': '高' },
  xhigh: { ko: '매우 높음', en: 'Extra high', 'zh-CN': '很高' },
  max: { ko: '최대', en: 'Max', 'zh-CN': '最高' },
};

function effortOptionLabel(token: string, locale: Locale): string {
  const hint = EFFORT_LABELS[token]?.[locale];
  return hint ? `${token} (${hint})` : token;
}

function parseCliValues(provider: Provider, draft: Record<string, string>): { success: true; data: CliValues } | { success: false; invalidKey: keyof CliValues } {
  const data: CliValues = {};
  for (const key of keys[provider]) {
    const raw = draft[key];
    if (!raw?.trim()) continue;
    const trimmed = raw.trim();
    if (key === 'model' || key === 'defaultSubagentModel') {
      if (trimmed.length > 200 || !MODEL_RE.test(trimmed)) return { success: false, invalidKey: key };
      data[key] = trimmed;
    } else if (key === 'effort' || key === 'defaultSubagentEffort') {
      if (trimmed.length > 40 || !EFFORT_RE.test(trimmed)) return { success: false, invalidKey: key };
      data[key] = trimmed;
    } else if (key === 'language') {
      if (trimmed.length > 80) return { success: false, invalidKey: key };
      data.language = trimmed;
    } else if (key === 'promptCacheTtl' || key === 'subagentPromptCacheTtl') {
      if (trimmed !== '5m' && trimmed !== '1h') return { success: false, invalidKey: key };
      data[key] = trimmed;
    } else if (key === 'maxThreads') {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1 || n > 256) return { success: false, invalidKey: key };
      data.maxThreads = n;
    } else if (key === 'maxDepth') {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1 || n > 16) return { success: false, invalidKey: key };
      data.maxDepth = n;
    }
  }
  return { success: true, data };
}

type Props = { state: Pick<Snapshot, 'accounts'>; selected: boolean; suspended: boolean; windowVisible: boolean; busy: boolean; onDirtyChange?: (dirty: boolean) => void; act: (command: Command, success?: string, callerHandlesError?: boolean) => Promise<unknown> };
const labels: Record<keyof CliValues, string> = { model: '모델', effort: '추론 수준', language: '응답 언어', promptCacheTtl: '메인 대화 캐시 기간', subagentPromptCacheTtl: '서브에이전트 캐시 기간', maxThreads: '동시 에이전트 수', maxDepth: '에이전트 최대 깊이', defaultSubagentModel: '서브에이전트 기본 모델', defaultSubagentEffort: '서브에이전트 추론 수준' };
const keys: Record<Provider, Array<keyof CliValues>> = { claude: ['model', 'effort', 'language', 'promptCacheTtl', 'subagentPromptCacheTtl'], codex: ['model', 'effort', 'maxThreads', 'maxDepth', 'defaultSubagentModel', 'defaultSubagentEffort'] };
type Inspected = CliSettingsView & { baseline?: Pick<CliSettingsView, 'revision' | 'observations'> };
type CliAccount = CliSettingsView['accounts'][number];
const waitingForLink = (account: CliAccount) => !account.owned && !account.shared;
const notApplied = (account: CliAccount) => !waitingForLink(account) && !account.applied;

function displayValue(key: keyof CliValues, value: CliValues[keyof CliValues]): string {
  if (value === undefined) return '';
  if (key === 'promptCacheTtl' || key === 'subagentPromptCacheTtl') return value === '5m' ? t("5분") : t("1시간");
  return String(value);
}

function OverridePreview({ view, provider, values, accountNames, summary }: {
  view: Required<Pick<CliSettingsView, 'accounts' | 'observations'>>; provider: Provider; values: CliValues; accountNames: ReadonlyMap<string, string>; summary: string;
}) {
  const fields = keys[provider].filter(key => values[key] !== undefined);
  let exceptions = 0, excluded = 0;
  const rows = view.accounts.flatMap(({ id, overrides }) => {
    const unchecked = !view.observations[id];
    const affected = fields.filter(key => overrides[key] !== undefined);
    if (!affected.length && !unchecked) return [];
    if (unchecked) excluded++;
    else exceptions += affected.length;
    return [{ id, overrides, affected, unchecked }];
  });
  const { groups, pager, scroll } = useAccountPages([{ key: provider, accounts: rows }], fields.join(','));
  return <div className="cli-overrides">
    <p id={summary} role="status">
      {exceptions ? t("해제할 예외 {0}개 · 계정 {1}개 (미리 입력된 항목 포함)", [exceptions, rows.length - excluded]) : t("해제할 계정별 예외가 없습니다.")}
      {excluded > 0 && <span className="inline-error">{t("다시 확인할 계정 {0}개는 해제 대상에서 제외했습니다. 최신 값을 불러온 뒤 다시 확인하세요.", [excluded])}</span>}
    </p>
    {pager}
    {rows.length > 0 && <div className="quota-scroll" ref={scroll} tabIndex={0} role="region" aria-labelledby={summary}>
      <table className="quota-table">
        <thead><tr><th scope="col">{t("설정")}</th><th scope="col">{t("현재 계정별 예외")}</th><th scope="col">{t("저장할 공통값")}</th></tr></thead>
        {groups[0].accounts.map(({ id, overrides, affected, unchecked }) => <tbody key={id}>
          <tr><th scope="rowgroup" colSpan={3}><strong><bdi>{accountNames.get(id)}</bdi></strong>{unchecked && <> · {t("확인 필요")}</>}</th></tr>
          {!unchecked && affected.map(key => <tr key={key}>
            <th scope="row">{t(labels[key])}</th>
            <td><bdi>{displayValue(key, overrides[key])}</bdi></td>
            <td><bdi>{displayValue(key, values[key])}</bdi></td>
          </tr>)}
        </tbody>)}
      </table>
    </div>}
  </div>;
}

function SettingValues({ name, values }: { name: string; values: SettingsConflict['shared'] }) {
  return values.map(item => <small key={item.name}>{item.name !== name && <><code>{item.name}</code>: </>}
    {item.value === undefined ? t('설정 없음') : item.value === null ? t('값을 화면에 표시하지 않습니다. 파일에서 확인하세요.') : <code>{item.value}</code>}</small>);
}

function SettingsConflicts({ conflicts, accountNames, locked, pending, settle }: {
  conflicts: SettingsConflict[]; accountNames: ReadonlyMap<string, string>; locked: boolean; pending: boolean; settle: (choices: SettingsChoices) => void;
}) {
  const heading = useId(), [choices, setChoices] = useState<SettingsChoices>({});
  const missing = conflicts.some(({ id }) => !choices[id]);
  return <section className="detail-section" aria-labelledby={heading}>
    <h3 id={heading}>{conflicts[0].provider === 'claude' ? 'Claude Code' : 'Codex'} · {t('공통 설정과 다른 항목')}</h3>
    <p className="form-help">{t('항목마다 사용할 값을 고를 때까지 해당 계정의 작업을 시작하지 않습니다. 고르지 않은 값이 든 설정 파일은 바꿀 때 같은 폴더에 .swapdesk-backup-*로 보관합니다.')}</p>
    {conflicts.map(({ id, file, separable, shared, accounts }) => {
      const name = id.split(':').slice(2).join(':'), title = shared.length === 1 ? shared[0].name : name;
      const option = (choice: string, label: string, values?: SettingsConflict['shared']) => <label className="checkbox-field" key={choice}>
        <input type="radio" name={id} checked={choices[id] === choice} onChange={() => setChoices(previous => ({ ...previous, [id]: choice }))}/>
        <span>{label}{values ? <SettingValues name={title} values={values}/> : <small>{t('{0}에서만 따로 관리하고 공통값은 그대로 둡니다.', [accounts.map(item => accountNames.get(item.id)).join(', ')])}</small>}</span>
      </label>;
      return <fieldset disabled={locked} key={id} style={{ marginBottom: 'var(--dos-space-5)' }}>
        <legend><code>{title} · {file}</code></legend>
        {option('shared', t('공통값'), shared)}
        {accounts.map(item => option(item.id, t('{0} 계정의 값', [accountNames.get(item.id) ?? '']), item.values))}
        {separable && option('each', t('계정마다 지금 값 유지'))}
      </fieldset>;
    })}
    <div className="modal-actions">
      <Button type="button" primary busy={pending} disabled={locked || missing} title={missing ? t('계속 사용할 내용을 항목마다 선택하세요.') : undefined} onClick={() => settle(choices)}>{t('선택한 내용으로 계속')}</Button>
    </div>
  </section>;
}

function ApplicationStatus({ view, provider, scope, accountNames, saving, locked, follow }: {
  view: CliSettingsView; provider: Provider; scope: string; accountNames: ReadonlyMap<string, string>; saving: boolean; locked: boolean; follow: (id: string) => void;
}) {
  const heading = useId();
  const lists = useMemo(() => {
    const priority = (a: CliAccount) => a.id === scope ? 0 : notApplied(a) ? 1 : a.workspaceError ? 2 : waitingForLink(a) ? 3 : 4;
    const all = view.accounts.filter(a => a.provider === provider).sort((a, b) => priority(a) - priority(b));
    return { all, unapplied: all.filter(notApplied), workspace: all.filter(a => a.workspaceError), waiting: all.filter(waitingForLink) };
  }, [view, provider, scope]);
  const labels = { all: t("전체"), unapplied: t("미적용"), workspace: t("작업 공간 확인"), waiting: t("연결 대기") };
  const filters = (Object.keys(labels) as Array<keyof typeof lists>).filter(key => lists[key].length);
  const showFilters = lists.all.length > 4 && filters.length > 1;
  const context = `${provider}:${scope}:${view.revision}`;
  // A long list with nothing to check starts folded. A new problem opens it again.
  const attention = lists.unapplied.length + lists.workspace.length + lists.waiting.length > 0 || !!view.conflicts?.some(item => item.provider === provider);
  const [folding, setFolding] = useState<{ attention: boolean; open: boolean }>();
  const open = folding?.attention === attention ? folding.open : attention;
  const [choice, setChoice] = useState<{ context: string; filter: keyof typeof lists }>();
  const filter = showFilters && choice?.context === context && lists[choice.filter].length ? choice.filter : 'all';
  if (choice && (choice.context !== context || choice.filter !== filter)) setChoice(undefined);
  const { groups, count, pager, scroll } = useAccountPages([{ key: 'status', accounts: lists[filter] }], `${context}:${filter}`, null, {
    previous: t("이전 적용 상태 페이지"), page: t("적용 상태 페이지"), next: t("다음 적용 상태 페이지"),
  });
  const section = useRef<HTMLDivElement>(null), focused = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const control = focused.current, root = section.current;
    if (!control || control.isConnected && !control.matches(':disabled')) return;
    focused.current = null;
    if (!root?.getClientRects().length || document.activeElement !== control && document.activeElement !== document.body) return;
    (root.querySelector<HTMLElement>('[aria-pressed="true"], select') ?? root.querySelector('h3'))?.focus({ preventScroll: true });
  }, [lists]);
  const title = <h3 id={heading} tabIndex={-1}>{saving ? t("저장 전 계정별 적용 상태") : t("계정별 적용 상태")}</h3>;
  const body = <>
    {(showFilters || pager) && <div className="filter-bar">
      {showFilters && <div className="segmented" role="group" aria-label={t("적용 상태 필터")}>
        {filters.map(key => <button key={key} type="button" aria-pressed={key === filter}
          onClick={() => setChoice({ context, filter: key })}>{labels[key]} {lists[key].length}</button>)}
      </div>}
      {pager}
    </div>}
    {count ? <div ref={scroll} role="list" aria-labelledby={heading} tabIndex={count > 4 ? 0 : undefined}>
      {groups[0].accounts.map(a => {
        const waiting = waitingForLink(a), issue = notApplied(a), stopped = view.conflicts?.some(({ accounts }) => accounts.some(({ id }) => id === a.id));
        const tone = issue || stopped || a.workspaceError ? 'danger' : waiting ? undefined : 'success';
        return <div className="list-row" role="listitem" key={a.id}>
          <Icon name={issue || stopped || a.workspaceError ? 'alert' : waiting ? 'info' : 'check'} className={tone}/>
          <div>
            <strong><bdi>{accountNames.get(a.id) ?? a.name}</bdi>{scope === a.id && <> · {t("선택됨")}</>}</strong>
            {waiting || issue ? <p className={issue ? 'inline-error' : undefined}>
              {waiting ? labels.waiting : labels.unapplied}{a.error && <> · {displayMessage(a.error)}</>}
            </p> : <p>{Object.keys(a.overrides).length ? t("계정별 예외 적용") : t("공통 설정 적용")}</p>}
            {stopped && !issue && <p className="inline-error">{t('위의 다른 항목에서 값을 고를 때까지 작업을 시작하지 않습니다.')}</p>}
            {a.settingsLocal && <><p>{t('이 계정에서만 유지하는 항목: {0}', [a.settingsLocal.join(', ')])}</p><Button type="button" small disabled={locked} onClick={() => follow(a.id)}>{t('공통 설정 다시 따르기')}</Button></>}
            {a.permissionsLocal && <p>{t("실행 권한은 이 계정에서만 관리합니다.")}</p>}
            {a.hooksLocal && <p>{t("공유하던 훅이 SwapDesk가 읽을 수 없는 형식으로 바뀌어 이 계정의 훅은 따로 유지합니다. 다른 계정은 이전 훅을 계속 사용합니다.")}</p>}
            {a.workspaceError && <p role="alert" className="inline-error">{labels.workspace} · {displayMessage(a.workspaceError)}</p>}
            {!a.workspaceError && a.shared && !a.workspaceShared && <p>{t("다음 작업 실행 때 공통 대화 저장소를 연결합니다.")}</p>}
          </div>
        </div>;
      })}
    </div> : <p>{t("계정을 추가하면 저장한 공통 설정을 상속합니다.")}</p>}
  </>;
  return <div className="detail-section cli-status" ref={section}
    onFocus={event => { focused.current = event.target; }} onBlur={() => { focused.current = null; }}>
    {lists.all.length > 4 ? <details open={open}>
      <summary onClick={event => { event.preventDefault(); setFolding({ attention, open: !open }); }}>{title}<span className="tag muted">{t("계정 {0}개", [lists.all.length])}</span></summary>
      {body}
    </details> : <>{title}{body}</>}
  </div>;
}

function draftSource(state: Props['state'], view: CliSettingsView, provider: Provider, scope: string) {
  const target = (a: Pick<CliAccount, 'provider' | 'id'>) => a.provider === provider && (!scope || scope === a.id);
  const values = (row: CliValues) => keys[provider].map(key => row[key]);
  return JSON.stringify([values(view.defaults[provider]),
    state.accounts.filter(target).map(a => [a.id, a.directory, a.createdAt, a.owned]),
    view.accounts.filter(target).map(a => [a.id, a.shared, values(a.overrides), view.observations?.[a.id]]),
  ]);
}

export function CliSettingsPanel({ state, selected, suspended, windowVisible, busy, onDirtyChange, act }: Props) {
  const locale = useLocale();
  const visible = selected && windowVisible && !suspended;
  const [inspection, setInspection] = useState<Inspected | null>(null), [provider, setProvider] = useState<Provider>('claude'), [scope, setScope] = useState('');
  const [draft, setDraft] = useState<Record<string, string>>({}), [dirty, setDirty] = useState(false), [applyAll, setApplyAll] = useState(false);
  const [source, setSource] = useState<string>(), [interrupted, setInterrupted] = useState(false);
  const [error, setError] = useState(''), [readError, setReadError] = useState('');
  const [invalidField, setInvalidField] = useState<keyof CliValues | null>(null);
  const [badNumeric, setBadNumeric] = useState<Partial<Record<'maxThreads' | 'maxDepth', boolean>>>({});
  const fieldRefs = useRef<Partial<Record<keyof CliValues, HTMLInputElement | HTMLSelectElement | null>>>({});
  const [saved, setSaved] = useState<{ partial: boolean; reviewed?: boolean; changed?: boolean }>();
  const request = useRef(0), alive = useRef(true), pending = useRef(false), saving = useRef(false);
  const checkedAccounts = useRef<string | undefined>(undefined), readAgain = useRef(false);
  const [phase, setPhase] = useState<'load' | 'refresh' | 'save' | 'adopt' | 'settle'>();
  const loading = !!phase, locked = busy || loading && phase !== 'refresh', writing = phase === 'save' || phase === 'adopt' || phase === 'settle';
  const summary = useId(), dirtyNotice = useId(), modelListId = useId(), feedback = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    onDirtyChange?.(dirty && !suspended);
    return () => { onDirtyChange?.(false); };
  }, [dirty, suspended, onDirtyChange]);
  const saveControl = useRef<Element | null>(null), feedbackScroll = useRef<number | null>(null);
  const accountNames = useMemo(() => accountLabels(state.accounts), [state.accounts]);
  const parsed = useMemo(() => parseCliValues(provider, draft), [provider, draft]);
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false; pending.current = false; request.current++;
      checkedAccounts.current = undefined; readAgain.current = false;
    };
  }, []);
  const accountRevision = useMemo(() => JSON.stringify(state.accounts.map(({ id, provider, name, owned, directory, createdAt }) =>
    [id, provider, name, owned, directory, createdAt])), [state.accounts]);
  // Retained inspections can outlive registrations. Quota updates clone the
  // account array without changing which profiles the inspection describes.
  const view = useMemo(() => {
    if (!inspection) return null;
    const providers = new Map(state.accounts.map(a => [a.id, a.provider]));
    const accounts = inspection.accounts.filter(a => providers.get(a.id) === a.provider);
    return accounts.length === inspection.accounts.length ? inspection : { ...inspection, accounts };
  }, [inspection, accountRevision]);
  const account = view?.accounts.find(a => a.id === scope && a.provider === provider);
  const editable = !scope || !!account && (account.owned || account.shared);
  const showValues = !scope || !!account || dirty;
  const unapplied = (a: CliAccount) => a.provider === provider && (!scope || a.id === scope) && notApplied(a);
  const baseline = view?.baseline ?? view;
  const changed = useMemo(() => !suspended && interrupted && dirty && !!view && source !== draftSource(state, view, provider, scope),
    [suspended, interrupted, dirty, view, source, accountRevision, provider, scope]);
  const conflict = changed || baseline?.revision !== view?.revision;
  const needsCheck = !dirty && view?.accounts.some(unapplied);
  const canRetry = needsCheck && (!saved || saved.reviewed) && !readError && view?.accounts.some(a => unapplied(a) && baseline?.observations?.[a.id]);
  const canSave = !suspended && editable && !busy && !loading && !conflict && !((applyAll || interrupted) && readError);
  const review = useMemo(() => {
    if (suspended || !view || scope || !applyAll) return;
    const accounts = view.accounts.filter(a => a.provider === provider && (a.owned || a.shared));
    // An explicit empty map also excludes profiles that recover between preview and save.
    const observations: Record<string, string> = {};
    for (const { id } of accounts) {
      const first = baseline?.observations?.[id];
      if (first && first === view.observations?.[id]) observations[id] = first;
    }
    return { accounts, observations };
  }, [suspended, view, baseline, scope, applyAll, provider]);
  const preview = !conflict && !readError && (!loading || phase === 'save') && review;
  useLayoutEffect(() => {
    const message = feedback.current, control = saveControl.current;
    saveControl.current = null;
    if (visible && message && control && (document.activeElement === control || document.activeElement === document.body)) {
      message.focus({ preventScroll: true });
      message.scrollIntoView({ block: 'nearest' });
      feedbackScroll.current = window.scrollY;
    }
    if (!loading) {
      if (visible && message && document.activeElement === message && feedbackScroll.current === window.scrollY) {
        if (saved) message.nextElementSibling?.querySelector('.list-row:first-child .inline-error')?.scrollIntoView({ block: 'nearest' });
        message.scrollIntoView({ block: 'nearest' });
      }
      feedbackScroll.current = null;
    }
  }, [loading, saved, error, visible]);
  function clearFeedback() { setSaved(undefined); setError(''); setInvalidField(null); }
  function edit() {
    if (!dirty && view) setSource(draftSource(state, view, provider, scope));
    setDirty(true); clearFeedback();
  }
  function select(next: CliSettingsView, service: Provider, id = '', retainFeedback = false) {
    const values = id ? next.accounts.find(a => a.id === id)?.overrides ?? {} : next.defaults[service];
    setDraft(Object.fromEntries(Object.entries(values).map(([key, value]) => [key, String(value)]))); setDirty(false);
    setBadNumeric({});
    setSource(undefined);
    if (!retainFeedback) clearFeedback();
  }
  async function reload(automatic = false) {
    if (saving.current) return;
    if (pending.current) {
      if (automatic) readAgain.current = true;
      return;
    }
    const keepDraft = automatic && dirty;
    const owner = ++request.current; pending.current = true; setPhase(keepDraft ? 'refresh' : 'load');
    if (!automatic) clearFeedback();
    try {
      // An inspection can write common values to files. Finish it, but keep the
      // controls and draft on the original request until the latest reply.
      let reply: { value: CliSettingsView } | { failure: unknown };
      do {
        readAgain.current = false;
        reply = await window.relay.invoke({ type: 'cliSettings.get' }).then(value => ({ value }), failure => ({ failure }));
        if (!alive.current || owner !== request.current) return;
      } while (readAgain.current);
      if ('failure' in reply) throw reply.failure;
      const { value } = reply;
      setReadError('');
      // A refreshed preview must not advance the draft's save guards.
      setInspection(previous => keepDraft && previous ? {
        ...value, baseline: previous.baseline ?? { revision: previous.revision, observations: previous.observations },
      } : value);
      if (!keepDraft) {
        if (checkedAccounts.current !== undefined) setInterrupted(false);
        const nextScope = value.accounts.some(a => a.id === scope && a.provider === provider) ? scope : '';
        const retain = automatic && nextScope === scope;
        setScope(nextScope); select(value, provider, nextScope, retain); setApplyAll(false);
        if (retain && saved) {
          // A later read can match the profile even if the save skipped an override.
          const changed = saved.changed || value.revision !== view?.revision || saved.partial !== value.accounts.some(unapplied);
          setSaved({ ...saved, reviewed: true, changed });
        }
      }
    } catch (failure) {
      if (alive.current && owner === request.current) setReadError((failure as Error).message);
    } finally { if (owner === request.current) { pending.current = false; if (alive.current) setPhase(undefined); } }
  }
  useLayoutEffect(() => {
    if (!visible) {
      // Returning to this page always needs a new inspection. A window-only
      // hide can reuse the current one unless it displaced a queued read.
      if (suspended) setInterrupted(true);
      if (suspended || !selected || readAgain.current || checkedAccounts.current !== accountRevision) checkedAccounts.current = undefined;
      readAgain.current = false;
      return;
    }
    if (writing || checkedAccounts.current === accountRevision) return;
    checkedAccounts.current = accountRevision;
    void reload(true);
  }, [visible, selected, suspended, accountRevision, writing]);
  async function save(event?: FormEvent, adoptCurrent = false) {
    event?.preventDefault(); if (!view || !baseline || !canSave || pending.current || (!adoptCurrent && !dirty && !canRetry)) return;
    clearFeedback();
    let values: CliValues = {};
    if (!adoptCurrent) {
      const badKey = (['maxThreads', 'maxDepth'] as const).find(key => {
        if (!keys[provider].includes(key)) return false;
        const node = fieldRefs.current[key];
        return badNumeric[key] || (node instanceof HTMLInputElement && node.validity.badInput);
      });
      if (badKey || !parsed.success) {
        const targetKey = badKey ?? (!parsed.success ? parsed.invalidKey : 'maxThreads');
        setInvalidField(targetKey);
        setError(t("모델 이름·추론 수준과 에이전트 수의 입력 범위를 확인하세요."));
        fieldRefs.current[targetKey]?.focus();
        return;
      }
      values = parsed.data;
    }
    if (event?.currentTarget.contains(document.activeElement)) saveControl.current = document.activeElement;
    const settings = { provider, values, expected: baseline.revision, observations: review?.observations ?? baseline.observations };
    await commit(scope ? { type: 'cliSettings.account', ...settings, id: scope, adoptCurrent } : { type: 'cliSettings.update', ...settings, applyAll }, adoptCurrent ? 'adopt' : 'save');
  }
  async function settle(command: Extract<Command, { type: 'cliSettings.resolve' | 'cliSettings.follow' }>) {
    if (pending.current || dirty) return;
    clearFeedback(); saveControl.current = document.activeElement;
    setProvider(command.provider); setScope('');
    await commit(command, 'settle');
  }
  async function commit(command: Extract<Command, { type: `cliSettings.${string}`; provider: Provider }>, writing: 'save' | 'adopt' | 'settle') {
    const target = command.type === 'cliSettings.account' ? command.id : '';
    const owner = ++request.current; pending.current = true; saving.current = true; setPhase(writing);
    try {
      const result = await act(command, undefined, true) as CliSettingsView;
      if (!alive.current || owner !== request.current) return;
      if (checkedAccounts.current !== undefined) setInterrupted(false);
      setInspection(result); setReadError(''); select(result, command.provider, target); setApplyAll(false);
      setSaved({ partial: result.accounts.some(a => a.provider === command.provider && (!target || a.id === target) && notApplied(a)) });
    } catch (failure) { if (alive.current && owner === request.current) setError((failure as Error).message); } finally { saving.current = false; if (owner === request.current) { pending.current = false; if (alive.current) setPhase(undefined); } }
  }
  if (suspended) return null;
  const failure = !loading && (readError || conflict && t("편집 중인 설정이 다른 작업에서 변경됐습니다. 편집 취소로 최신 설정을 가져온 뒤 다시 설정하세요.") || error);
  const service = provider === 'claude' ? 'Claude Code' : 'Codex';
  const notice = saved?.changed
    ? saved.partial ? t("저장 당시 적용되지 않은 계정이 있었습니다. 최신 값과 계정별 예외를 확인하세요.") : t("저장 후 설정이나 적용 상태가 달라졌습니다. 최신 값을 확인하세요.")
    : saved?.partial ? t("설정은 저장됐습니다. 적용되지 않은 계정의 안내를 확인하세요.") : t("설정을 저장했습니다. 다음에 작업을 시작하거나 이어갈 때부터 적용됩니다.");
  const tone = loading ? 'pending' : failure || saved?.partial || saved?.changed ? 'warning' : 'success';
  const hasBadNumeric = provider === 'codex' && Boolean(badNumeric.maxThreads || badNumeric.maxDepth);
  const renderField = (key: keyof CliValues) => {
    const inherited = view?.defaults[provider][key];
    const inheritedLabel = inherited === undefined ? t("공통 설정 상속") : t("상속: {0}", [displayValue(key, inherited)]);
    const invalid = invalidField === key || ((key === 'maxThreads' || key === 'maxDepth') && badNumeric[key]) || undefined;
    const isNumeric = key === 'maxThreads' || key === 'maxDepth';
    const isModel = key === 'model' || key === 'defaultSubagentModel';
    const maxLen = isModel ? 200
      : key === 'language' ? 80
      : isNumeric ? undefined
      : 40;
    return <label className="field" key={key}>{t(labels[key])}{key.includes('CacheTtl') ? <select ref={el => { fieldRefs.current[key] = el; }} aria-label={t(labels[key])} aria-invalid={invalid} disabled={locked || !editable} value={draft[key] ?? ''} onChange={e => { setDraft({ ...draft, [key]: e.target.value }); edit(); }}><option value="">{scope ? inheritedLabel : t("CLI 기본값")}</option><option value="5m">{t("5분")}</option><option value="1h">{t("1시간")}</option></select> : key === 'effort' || key === 'defaultSubagentEffort' ? <select ref={el => { fieldRefs.current[key] = el; }} aria-label={t(labels[key])} aria-invalid={invalid} disabled={locked || !editable} value={draft[key] ?? ''} onChange={e => { setDraft({ ...draft, [key]: e.target.value }); edit(); }}><option value="">{scope ? inheritedLabel : t("CLI 기본값")}</option>{[...new Set(['low', 'medium', 'high', 'xhigh', 'max', ...(draft[key] ? [String(draft[key])] : [])])].map(e => <option value={e} key={e}>{effortOptionLabel(e, locale)}</option>)}</select> : <input ref={el => { fieldRefs.current[key] = el; }} className={isModel && draft[key] ? 'input-mono' : undefined} list={isModel ? modelListId : undefined} aria-label={t(labels[key])} aria-invalid={invalid} disabled={locked || !editable} value={draft[key] ?? ''} type={isNumeric ? 'number' : 'text'} min={isNumeric ? 1 : undefined} max={key === 'maxDepth' ? 16 : key === 'maxThreads' ? 256 : undefined} maxLength={maxLen} placeholder={scope && inherited !== undefined ? t("상속: {0}", [displayValue(key, inherited)]) : t("CLI 기본값")} onInput={isNumeric ? e => { const bad = e.currentTarget.validity.badInput; setBadNumeric(previous => previous[key] === bad ? previous : { ...previous, [key]: bad }); if (bad) edit(); } : undefined} onChange={e => { if (isNumeric) { const bad = e.currentTarget.validity.badInput; setBadNumeric(previous => previous[key] === bad ? previous : { ...previous, [key]: bad }); } setDraft({ ...draft, [key]: e.target.value }); edit(); }}/>}</label>;
  };
  const modelSuggestions = [...new Set(SUGGESTED_MODELS[provider])];
  return <section className="settings-panel panel cli-settings" aria-label={t("공통 CLI 설정")}><h2 data-focus="common" tabIndex={-1}>{t("공통 CLI 설정")}</h2><p>{t("로그인은 계정별로 유지하고 모델·에이전트·캐시 설정은 함께 사용합니다.")} {t("바꾼 뒤 아래 저장 버튼을 눌러야 적용됩니다.")}</p>
    {view && (['claude', 'codex'] as const).map(service => {
      const conflicts = view.conflicts?.filter(item => item.provider === service);
      return !!conflicts?.length && <SettingsConflicts key={`${service}:${view.conflictRevision}`} conflicts={conflicts} accountNames={accountNames} locked={locked || dirty} pending={phase === 'settle'}
        settle={choices => void settle({ type: 'cliSettings.resolve', provider: service, revision: view.conflictRevision!, choices })}/>;
    })}
    <div className="field">
      <div className="row-controls"><div className="segmented" role="group" aria-label={t("공통 설정 서비스")} aria-describedby={dirty && !writing ? dirtyNotice : undefined}>{(['claude', 'codex'] as const).map(service => <button type="button" key={service} disabled={dirty || loading || busy} aria-pressed={provider === service} onClick={() => { setProvider(service); setScope(''); if (view) select(view, service); }}>{service === 'claude' ? 'Claude Code' : 'Codex'}</button>)}</div></div>
      {dirty && !writing && <small id={dirtyNotice}>{t("저장하거나 편집 취소한 뒤 서비스와 범위를 바꿀 수 있습니다.")}</small>}
    </div>
    {view && <form noValidate onSubmit={event => void save(event)}><label className="field">{t("적용 범위")}<select aria-label={t("CLI 설정 적용 범위")} value={scope} disabled={dirty || loading || busy} onChange={event => { setScope(event.target.value); select(view, provider, event.target.value); }}><option value="">{t("모든 계정 공통")}</option>{scope && !account && <option value={scope} disabled>{t("제거된 계정")}</option>}<optgroup label={t("한 계정만 다르게")}>{view.accounts.filter(a => a.provider === provider).map(a => { const name = accountNames.get(a.id) ?? a.name; return <option key={a.id} value={a.id}>{Object.keys(a.overrides).length ? t("{0} · 예외 있음", [name]) : name}</option>; })}</optgroup></select></label>
      {showValues && <p className="form-help">{scope ? t("빈 값은 공통 설정을 상속합니다. 아래에 입력한 항목만 이 계정의 예외가 됩니다.") : t("빈 값은 CLI 기본 설정을 유지합니다. 프로젝트 설정·명시적 실행 인자·조직 정책도 적용됩니다.")}</p>}
      {showValues && (provider === 'claude' ? <>
        <div className="form-grid">{renderField('model')}{renderField('effort')}</div>
        {renderField('language')}
        <div className="form-grid">{renderField('promptCacheTtl')}{renderField('subagentPromptCacheTtl')}</div>
        <p className="form-help">{t("캐시 기간은 Claude Code 2.1.242 이상에서 지원합니다. 1시간 캐시는 API 환산 시 쓰기 단가가 더 높습니다. 환경 변수와 서비스 정책에 따라 실제 기간이 달라질 수 있습니다.")}</p>
      </> : <>
        <div className="form-grid">{renderField('model')}{renderField('effort')}</div>
        <div className="form-grid">{renderField('maxThreads')}{renderField('maxDepth')}</div>
        <p className="form-help">{t("에이전트 최대 깊이")}: {t("서브에이전트 중첩 호출의 최대 단계 수입니다.")}</p>
        <div className="form-grid">{renderField('defaultSubagentModel')}{renderField('defaultSubagentEffort')}</div>
      </>)}
      <datalist id={modelListId}>{modelSuggestions.map(item => <option key={item} value={item}/>)}</datalist>
      {!scope && <label className="checkbox-field"><input type="checkbox" checked={applyAll} aria-describedby={preview ? summary : undefined} disabled={locked} onChange={e => { setApplyAll(e.target.checked); edit(); }}/><span>{t("입력한 항목을 모든 관리 계정에 적용")}<small>{t("해당 항목의 계정별 예외를 해제합니다. 선택하지 않으면 직접 지정한 계정별 예외를 유지합니다.")}</small></span></label>}
      {preview && (parsed.success && !hasBadNumeric ? <OverridePreview view={preview} provider={provider} values={parsed.data} accountNames={accountNames} summary={summary}/>
        : <p role="status" id={summary} className="form-help">{t("모델 이름·추론 수준과 에이전트 수의 입력 범위를 확인하세요.")}</p>)}
      {account && <p className="form-help">{t("현재 적용 값: ")}{Object.entries(account.current ?? account.effective).map(([key, value]) => `${t(labels[key as keyof CliValues])} ${displayValue(key as keyof CliValues, value)}`).join(' · ') || t("CLI 기본값")}</p>}
      <div className="modal-actions">
        <Button type="button" disabled={busy || loading && phase !== 'load'} aria-disabled={phase === 'load' || undefined}
          onClick={() => { if (!pending.current) void reload(); }}>{needsCheck ? t("최신 적용 상태 확인") : t("편집 취소·최신 값 불러오기")}</Button>
        {scope && <Button type="button" icon={phase === 'adopt' ? 'refresh' : undefined} disabled={!canSave} aria-busy={phase === 'adopt' || undefined} onClick={event => void save(event, true)}>
          {phase === 'adopt' ? t("저장 중…") : t("이 계정의 현재값을 예외로 유지")}
        </Button>}
        <Button primary type="submit" icon={phase === 'save' ? 'refresh' : undefined} aria-busy={phase === 'save' || undefined} aria-describedby={preview ? summary : undefined} disabled={!canSave || (!dirty && !canRetry)}>
          {phase === 'save' ? t("저장 중…") : canRetry ? scope ? t("선택한 계정 예외 다시 적용") : t("모든 {0} 관리 계정에 다시 적용", [service])
            : scope ? t("계정 예외 저장") : t("공통 설정 저장")}
        </Button>
      </div>
    </form>}
    {!view && loading && <div className="cli-settings-skeleton" aria-hidden="true"><span/><span/><span/></div>}
    {dirty && !writing && <p className="form-help" role="status">{t("아직 저장하지 않은 CLI 설정이 있습니다.")}</p>}
    {!view && !loading && <Button type="button" onClick={() => void reload()}>{t("다시 불러오기")}</Button>}
    {(loading || failure || saved) && <p ref={feedback} tabIndex={-1} className={writing || !loading ? `cli-feedback ${tone}` : 'form-help'} role={failure ? 'alert' : 'status'}>
      {(writing || !loading) && <Icon name={writing ? 'refresh' : tone === 'success' ? 'check' : 'alert'}/>}
      {writing ? <span>{scope ? t("{0} 계정 예외를 저장하고 있습니다.", [service]) : t("{0} 공통 설정을 저장하고 있습니다.", [service])} {t("다른 화면으로 이동해도 저장은 계속됩니다.")}</span>
        : loading ? (phase === 'refresh' ? t("설정을 다시 확인하고 있습니다.") : t("설정을 확인하고 있습니다.")) : failure ? displayMessage(failure) : notice}
    </p>}
    {view && (view.accounts.some(a => a.provider === provider) || !state.accounts.some(a => a.provider === provider)) && <ApplicationStatus view={view} provider={provider} scope={scope} accountNames={accountNames} saving={writing} locked={locked || dirty} follow={id => void settle({ type: 'cliSettings.follow', provider, id })}/>}
  </section>;
}
