import { t, displayMessage, intlLocale } from './i18n';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import type { Command } from '../shared/types';
import type { PriceView, PriceOverride } from '../shared/pricing';
import { fastPrice, OFFICIAL_RATES, PRICE_VERSION, PRICE_SOURCES, rateRows, requestRate, undatedModel } from '../shared/usage-pricing';
import { Button } from './Button';
import { usageRate } from './UsageCharts';

const fields = ['input', 'output', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h'] as const;
const MODEL_PATTERN = /^[a-zA-Z0-9._:/-]{1,100}$/;
const validRate = (value: number) => Number.isFinite(value) && value >= 0 && value <= 100000;

export function formatPriceVersion(version: string) {
  return version.startsWith('standard-usd-')
    ? t("표준 API 단가 ({0})", [version.slice('standard-usd-'.length)])
    : version;
}

function versionOptionLabel(version: string) {
  const friendly = formatPriceVersion(version);
  return friendly === version ? version : `${friendly} · ${version}`;
}

const formatContextTokens = (tokens: number) => tokens >= 1000 && tokens % 1000 === 0
  ? `${tokens / 1000}K`
  : tokens.toLocaleString(intlLocale());

// Each price column keeps the decimals of its most precise rate, so that its decimal points line up.
function priceTable(rates: Parameters<typeof rateRows>[0]) {
  const lines = rateRows(rates).flatMap(row => {
    const { model, provider, threshold, contextLimit, long } = row, tiered = threshold !== undefined && long;
    const line = { model, provider, long: false, rates: [row.input, row.output, row.read, row.write5m, row.write1h],
      limit: tiered ? ` ≤${formatContextTokens(threshold)}`
        : contextLimit !== undefined ? ` ≤${formatContextTokens(contextLimit)} · >${formatContextTokens(contextLimit)} ${t("미확인")}` : '' };
    return tiered ? [line, { ...line, long: true, limit: ` >${formatContextTokens(threshold)}`,
      rates: [long.input, long.output, long.read, row.write5m === null ? null : long.write5m, row.write1h === null ? null : long.write1h] }] : [line];
  });
  const cells = lines.map(line => line.rates.map(rate => rate === null ? '' : usageRate(rate)));
  const decimals = (cell: string) => cell.length - cell.indexOf('.') - 1;
  const widest = cells[0]?.map((_, column) => Math.max(...cells.map(row => row[column] ? decimals(row[column]) : 0)));
  return lines.map((line, i) => ({ ...line, prices: cells[i].map((cell, column) => cell ? `$${cell}${'0'.repeat(widest[column] - decimals(cell))}` : '—') }));
}

function parsePriceOverride(provider: 'claude' | 'codex', model: string, draft: Record<string, string>): PriceOverride | null {
  if ((provider !== 'claude' && provider !== 'codex') || !MODEL_PATTERN.test(model)) return null;
  const values = Object.fromEntries(fields.map(key => [key, Number(provider === 'codex' && key === 'cacheWrite1h' ? draft.cacheWrite5m : draft[key])])) as Record<typeof fields[number], number>;
  if (!fields.every(key => validRate(values[key]))) return null;
  return { provider, model, ...values };
}
const labels = { input: '입력 단가', output: '출력 단가', cacheRead: '캐시 읽기 단가', cacheWrite5m: '5분 캐시 쓰기 단가', cacheWrite1h: '1시간 캐시 쓰기 단가' };
const priceText = (value: PriceOverride) => <>{t("입력 $")}{usageRate(value.input)}{t(" · 출력 $")}{usageRate(value.output)}{t(" · 읽기 $")}{usageRate(value.cacheRead)} · {value.provider === 'codex' ? t("쓰기 ${0}", [usageRate(value.cacheWrite5m)]) : t("5분 쓰기 ${0} · 1시간 쓰기 ${1}", [usageRate(value.cacheWrite5m), usageRate(value.cacheWrite1h)])}</>;
function PriceDetails({ value, saved }: { value: PriceOverride; saved: PriceOverride[] }) {
  const fast = fastPrice(value), shown = fast && !saved.some(item => item.provider === fast.provider && [fast.model, undatedModel(fast.model)].includes(item.model));
  return <div><strong>{value.model}{t(" · 사용자 단가")}</strong><p>{priceText(value)}</p>{shown && <p>{t("빠른 모드(공식 배율 적용)")} · {priceText(fast)}</p>}</div>;
}
type KnownModel = { provider: 'claude' | 'codex'; model: string };
type Props = { damaged: boolean; busy: boolean; selectedOverrides?: PriceOverride[]; knownModels?: KnownModel[]; act: (command: Command, success?: string, callerHandlesError?: boolean) => Promise<unknown>; version: string; select: (value: string) => void; changed: () => void };
export function UsagePrices({ damaged, busy, act, selectedOverrides, knownModels, version, select, changed }: Props) {
  const modelListId = useId();
  const [view, setView] = useState<PriceView | null>(null), [error, setError] = useState(''), [loading, setLoading] = useState(false), [provider, setProvider] = useState<'claude' | 'codex'>('claude'), [model, setModel] = useState(''), [draft, setDraft] = useState<Record<string, string>>({});
  // Rates that the user typed stay when the model changes.
  const [edited, setEdited] = useState<ReadonlySet<string>>(new Set()), [loaded, setLoaded] = useState(false);
  const [showOfficialRates, setShowOfficialRates] = useState(false);
  const alive = useRef(true), pending = useRef(false);
  const pinnedDuringSave = useRef(false);
  const rateInputs = useRef<Partial<Record<typeof fields[number], HTMLInputElement | null>>>({});
  const clearBadRateInputs = () => {
    for (const input of Object.values(rateInputs.current)) {
      if (input?.validity.badInput) input.value = '';
    }
  };
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const [pages, setPages] = useState<Array<number | undefined>>([undefined]);
  async function reload(nextPages: Array<number | undefined> = [undefined]) { if (pending.current) return; pending.current = true; setLoading(true); try { const next = await window.relay.invoke({ type: 'analytics.prices.get', ...(nextPages.at(-1) ? { beforeRevision: nextPages.at(-1) } : {}) }); if (!alive.current) return; setView(next); setPages(nextPages); setError(''); return next; } catch (failure) { if (alive.current) setError((failure as Error).message); } finally { pending.current = false; if (alive.current) setLoading(false); } }
  useEffect(() => { void reload(); }, [damaged]);
  const currentRate = (name: string, from = view) => from && requestRate({ provider, model: name.trim() }, { rates: { ...OFFICIAL_RATES, ...from.savedRates }, overrides: from.overrides });
  function chooseModel(name: string, from = view, kept: ReadonlySet<string> = edited) {
    const rate = currentRate(name, from)?.rate;
    const known: Partial<Record<typeof fields[number], number>> = rate ? { input: rate.input, output: rate.output, cacheRead: rate.read, ...(!rate.writeUnknown && { cacheWrite5m: rate.write5m, cacheWrite1h: rate.write1h }) } : {};
    setModel(name); setEdited(kept); setLoaded(false); setError('');
    setDraft(Object.fromEntries(fields.map(key => [key, kept.has(key) ? draft[key] ?? '' : known[key] === undefined ? '' : String(Number(known[key].toPrecision(12)))])));
  }
  async function loadRates() {
    const next = await reload();
    if (!next) return;
    chooseModel(model, next, new Set()); clearBadRateInputs(); setLoaded(true);
  }
  const current = currentRate(model);
  // Always one line, so that the buttons below stay in place while the user presses them.
  const rateNote = !model.trim() ? t("모델 ID를 고르면 현재 단가를 칸에 채웁니다.")
    : !current ? t("이 모델의 현재 단가를 모릅니다. 각 단가를 직접 입력하세요.")
    : current.custom ? t("현재 사용자 단가를 채웠습니다. 바꿀 값만 고치세요.")
    : current.rate.writeUnknown ? t("현재 공식 단가를 채웠습니다. 캐시 쓰기 단가는 모르므로 직접 입력하세요.")
    : t("현재 공식 단가를 채웠습니다. 바꿀 값만 고치세요.");
  async function update(overrides: PriceOverride[], clearDraft = false) {
    if (!view || pending.current) return;
    pending.current = true;
    pinnedDuringSave.current = false;
    setLoading(true); setError('');
    try {
      const next = await act({ type: 'analytics.prices.update', overrides, expected: view.revision }, undefined, true) as PriceView;
      if (!alive.current) return;
      setView(next); setPages([undefined]);
      // A later explicit selection already requested its immutable price version.
      if (!pinnedDuringSave.current) { select(''); changed(); }
      if (clearDraft) { chooseModel('', next, new Set()); clearBadRateInputs(); }
    } catch (failure) {
      if (alive.current) setError((failure as Error).message);
    } finally {
      pending.current = false;
      if (alive.current) setLoading(false);
    }
  }
  function chooseVersion(value: string) {
    pinnedDuringSave.current = !!value;
    setError('');
    select(value);
  }
  const knownModelOptions = useMemo(() => {
    const names = new Set<string>();
    const prefix = `${provider}:`;
    for (const name of Object.keys(OFFICIAL_RATES)) {
      if ((provider === 'claude') === name.startsWith('claude-')) names.add(name);
    }
    for (const item of knownModels ?? []) if (item.provider === provider && item.model) names.add(item.model);
    for (const item of view?.overrides ?? []) if (item.provider === provider) names.add(item.model);
    for (const item of selectedOverrides ?? []) if (item.provider === provider) names.add(item.model);
    for (const book of view?.versions ?? []) {
      for (const entry of book.customModels) {
        if (entry.startsWith(prefix)) names.add(entry.slice(prefix.length));
      }
    }
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [provider, knownModels, view?.overrides, view?.versions, selectedOverrides]);
  const visibleFields = provider === 'codex' ? fields.filter(key => key !== 'cacheWrite1h') : fields;
  const label = (key: typeof fields[number]) => provider === 'codex' && key === 'cacheWrite5m' ? t("캐시 쓰기 단가") : t(labels[key]);
  function save(event: FormEvent) {
    event.preventDefault();
    if (!view) return;
    const badField = visibleFields.find(key => rateInputs.current[key]?.validity.badInput);
    if (badField) {
      setError(t("정확한 모델 ID와 0 이상의 USD 단가를 입력하세요."));
      rateInputs.current[badField]?.focus();
      return;
    }
    if (visibleFields.some(key => !draft[key]?.trim())) {
      setError(t("각 단가를 입력하세요. 무료 단가는 0을 직접 입력하세요."));
      return;
    }
    const parsed = parsePriceOverride(provider, model.trim(), draft);
    if (!parsed) {
      setError(t("정확한 모델 ID와 0 이상의 USD 단가를 입력하세요."));
      return;
    }
    void update([...view.overrides.filter(value => value.provider !== provider || value.model !== model.trim()), parsed], true);
  }
  return <section className="panel"><div className="section-heading"><h2>{t("계산에 사용할 가격")}</h2></div>{view && <label className="field">{t("가격 버전")}<select aria-label={t("분석 가격 버전")} title={version || view.activeVersion} value={version} onChange={e => chooseVersion(e.target.value)}><option value="" title={view.activeVersion}>{t("현재 설정 · ")}{versionOptionLabel(view.activeVersion)}</option>{version && !view.versions.some(book => book.version === version) && <option value={version} title={version}>{versionOptionLabel(version)}</option>}{view.versions.map(book => <option key={book.version} value={book.version} title={book.version}>{book.customModels.length ? t("사용자 단가") : t("공식 단가")} · {versionOptionLabel(book.version)}</option>)}</select></label>}
    {view && (view.nextBeforeRevision || pages.length > 1) && <div className="login-actions">
      <Button small type="button" disabled={busy || loading || pages.length === 1} onClick={() => void reload(pages.slice(0, -1))}>{t("최근 가격 버전")}</Button>
      <Button small type="button" disabled={busy || loading || !view.nextBeforeRevision} onClick={() => void reload([...pages, view.nextBeforeRevision])}>{t("이전 가격 버전")}</Button>
    </div>}
    {version && version !== view?.activeVersion && selectedOverrides && <div aria-live="polite">
      <p className="form-help">{t("선택한 가격 버전 · 읽기 전용")} · <span title={version}>{formatPriceVersion(version)}</span>{t(" · USD / 100만")}</p>
      {selectedOverrides.length ? selectedOverrides.map(value => <div className="activity-row full" key={`${value.provider}:${value.model}`}><PriceDetails value={value} saved={selectedOverrides}/></div>) : <p>{t("공식 단가")}</p>}
    </div>}
    <details className="analytics-details" onToggle={event => setShowOfficialRates(event.currentTarget.open)}>
      <summary>{t("공식 API 단가 보기")}</summary>
      {showOfficialRates && <>
        <p className="form-help">{t("단위: USD / 100만 토큰")} · <span title={PRICE_VERSION}>{formatPriceVersion(PRICE_VERSION)}</span> · {PRICE_SOURCES.map(source => source.provider === 'claude' ? 'Claude' : 'OpenAI').join(' · ')}</p>
        <div className="analytics-scroll" role="region" aria-label={t("공식 API 단가 보기")} tabIndex={0}>
          <table className="quota-table analytics-table">
            <thead>
              <tr>
                <th scope="col">{t("서비스")}</th>
                <th scope="col">{t("모델")}</th>
                {[t("입력"), t("출력"), t("캐시 읽기"), `${t("캐시 쓰기")} (5m)`, `${t("캐시 쓰기")} (1h)`].map(name => <th scope="col" className="table-number" key={name}>{name}</th>)}
              </tr>
            </thead>
            <tbody>
              {priceTable({ ...OFFICIAL_RATES, ...view?.savedRates }).map(row => <tr key={`${row.provider}:${row.model}${row.long ? ':long' : ''}`}>
                <td>{row.provider === 'claude' ? 'Claude Code' : 'Codex'}</td>
                <th scope="row">
                  <code>{row.model}</code>
                  {row.limit && <small>{row.limit}</small>}
                  {!row.long && view && Object.hasOwn(view.savedRates, row.model) && <small>{` ${t("현재 설정을 저장할 때의 단가")}`}</small>}
                </th>
                {row.prices.map((price, column) => <td key={column}>{price}</td>)}
              </tr>)}
            </tbody>
          </table>
        </div>
      </>}
    </details>
    <details className="analytics-details"><summary>{t("사용자 단가 조정")}</summary>{view && <p className="form-help">{t("현재 설정을 편집합니다.")} <span title={view.activeVersion}>{formatPriceVersion(view.activeVersion)}</span></p>}<p className="form-help">{t("정확한 모델 ID별로 USD / 100만 토큰 단가를 지정합니다. 입력 길이와 관계없이 이 단가로 계산하므로 장문 문맥 요금은 직접 반영하세요. 저장할 때 새 가격 버전을 만들고 이전 버전을 보존합니다. 실제 청구서를 변경하지 않습니다.")}</p>
      <form noValidate onSubmit={save}><div className="form-grid"><label className="field">{t("서비스")}<select aria-label={t("사용자 단가 서비스")} value={provider} disabled={busy || loading} onChange={e => { setProvider(e.target.value as 'claude' | 'codex'); chooseModel('', view, new Set()); clearBadRateInputs(); }}><option value="claude">Claude Code</option><option value="codex">Codex</option></select></label><label className="field">{t("정확한 모델 ID")}<input aria-label={t("사용자 단가 모델")} list={modelListId} maxLength={100} value={model} required disabled={busy || loading} onChange={e => chooseModel(e.target.value)}/><datalist id={modelListId}>{knownModelOptions.map(name => <option key={name} value={name}/>)}</datalist></label>{visibleFields.map(key => <label key={key} className="field">{label(key)}{t(" · USD / 100만")}<input ref={node => { rateInputs.current[key] = node; }} aria-label={label(key)} type="number" min="0" max="100000" step="any" required value={draft[key] ?? ''} disabled={busy || loading} onChange={e => { setDraft({ ...draft, [key]: e.target.value }); setEdited(new Set([...edited, key])); setLoaded(false); setError(''); }}/></label>)}</div>
        {view && <p className="form-help" role="status">{loaded && <>{t("최신 단가를 확인했습니다.")} </>}{rateNote}</p>}<div className="modal-actions"><Button type="button" disabled={busy || loading} onClick={() => void loadRates()}>{t("최신 단가 불러오기")}</Button><Button type="submit" primary disabled={!view || busy || loading}>{t("사용자 단가 저장")}</Button></div></form>
      {view?.overrides.map(value => <div className="activity-row full" key={`${value.provider}:${value.model}`}><PriceDetails value={value} saved={view.overrides}/><div className="row-controls"><Button type="button" small disabled={busy || loading} onClick={() => { setProvider(value.provider); setModel(value.model); setEdited(new Set()); setDraft(Object.fromEntries(fields.map(key => [key, String(value[key])]))); setLoaded(false); setError(''); }}>{t("편집")}</Button><Button type="button" small disabled={busy || loading} onClick={() => void update(view.overrides.filter(v => v.provider !== value.provider || v.model !== value.model))}>{t("공식 단가로 복원")}</Button></div></div>)}
    </details>{error && !damaged && <p className="inline-error" role="alert">{displayMessage(error)}</p>}{loading && <p className="form-help" role="status">{t("단가를 확인하고 있습니다.")}</p>}
  </section>;
}
