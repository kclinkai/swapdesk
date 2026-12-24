import type { PriceOverride } from './pricing';
import type { Provider } from './types';
import { DEFAULT_CLAUDE_AUTOMATION_MODEL, DEFAULT_CODEX_AUTOMATION_MODEL } from './provider-defaults';

export const PRICE_VERSION = 'standard-usd-2026-12-22';

export const PRICE_SOURCES = [
  { version: PRICE_VERSION, provider: 'claude' as const, source: 'https://platform.claude.com/docs/en/about-claude/pricing', effectiveAt: Date.UTC(2026, 11, 22) },
  { version: PRICE_VERSION, provider: 'codex' as const, source: 'https://developers.openai.com/api/docs/pricing', effectiveAt: Date.UTC(2026, 11, 22) },
];

export type Rate = {
  input: number;
  output: number;
  read: number;
  write5m: number;
  write1h: number;
  writeUnknown?: boolean;
  threshold?: number;
  contextLimit?: number;
  long?: Omit<Rate, 'threshold' | 'long' | 'contextLimit'>;
};

export type OfficialRateRow = {
  provider: Provider;
  model: string;
  input: number;
  output: number;
  read: number;
  write5m: number | null;
  write1h: number | null;
  threshold?: number;
  contextLimit?: number;
  long?: Omit<Rate, 'threshold' | 'long' | 'contextLimit'>;
};

const claude = (input: number, output: number, read = input / 10): Rate => ({
  input,
  output,
  read,
  write5m: input * 1.25,
  write1h: input * 2,
});

const codex = (input: number, output: number, read: number, tier = false): Rate => ({
  input,
  output,
  read,
  write5m: input * 1.25,
  write1h: input * 1.25,
  ...(tier ? { threshold: 272000, long: { input: input * 2, output: output * 1.5, read: read * 2, write5m: input * 2.5, write1h: input * 2.5 } } : {}),
});

export const OFFICIAL_RATES: Record<string, Rate> = {
  'claude-fable-5-2': claude(8, 40, 0.2),
  'claude-mythos-5-2': claude(8, 40, 0.2),
  'claude-fable-5-1': claude(10, 50, 0.25),
  'claude-mythos-5-1': claude(10, 50, 0.25),
  'claude-opus-5-6': claude(4, 20, 0.2),
  'claude-sonnet-5-6': claude(2, 10, 0.1),
  'claude-opus-5-5': claude(4, 20, 0.2),
  'claude-sonnet-5-5': claude(2, 10, 0.1),
  'claude-haiku-5-5': { ...claude(0.1, 0.5, 0.01), threshold: 100000, long: claude(0.5, 2.5, 0.05) },
  'claude-fable-5': claude(10, 50),
  'claude-mythos-5': claude(10, 50),
  'claude-opus-5': claude(5, 25),
  'claude-opus-4-8': claude(5, 25),
  'claude-opus-4-7': claude(5, 25),
  'claude-opus-4-6': claude(5, 25),
  'claude-opus-4-5': claude(5, 25),
  'claude-opus-4-1': claude(15, 75),
  'claude-opus-4': claude(15, 75),
  'claude-sonnet-5': claude(2, 10),
  'claude-sonnet-4-6': claude(3, 15),
  'claude-sonnet-4-5': { ...claude(3, 15), contextLimit: 200000 },
  'claude-sonnet-4': { ...claude(3, 15), contextLimit: 200000 },
  'claude-haiku-4-5': claude(1, 5),
  'claude-haiku-3-5': claude(0.8, 4),
  // The collector adds ":fast" to requests that Claude answered in fast mode.
  'claude-fable-5-2:fast': claude(16, 80, 0.4),
  'claude-mythos-5-2:fast': claude(16, 80, 0.4),
  'claude-opus-5-6:fast': claude(8, 40, 0.4),
  'claude-opus-5-5:fast': claude(8, 40, 0.4),
  'claude-opus-5:fast': claude(10, 50),
  'gpt-6.3-astra': codex(8, 40, 0.4, true),
  'gpt-6.2-astra': codex(8, 40, 0.4, true),
  'gpt-6.2-sol': codex(2, 10, 0.1, true),
  'gpt-6.1-terra': codex(1, 5, 0.05, true),
  'gpt-6-astra': codex(10, 50, 1, true),
  'gpt-6.1-sol': codex(2, 10, 0.1, true),
  'gpt-6-sol': codex(2, 10, 0.2, true),
  'gpt-6-luna': codex(0.1, 0.5, 0.01, true),
  'gpt-5.6-sol': codex(5, 30, 0.5, true),
  'gpt-5.6-terra': codex(2, 12, 0.2, true),
  'gpt-5.6-luna': codex(0.2, 1.2, 0.02, true),
  'gpt-5.3-codex': { ...codex(1.75, 14, 0.175), writeUnknown: true },
};

// Dated native model IDs use the price of their undated name.
export const undatedModel = (model: string) => model.replace(/-\d{8}(?=:fast$|$)/, '');

// The official list confirms how much more fast mode costs for a model. Without that, its price stays unknown.
export function fastPrice(value: PriceOverride): PriceOverride | undefined {
  const model = undatedModel(value.model), standard = OFFICIAL_RATES[model], fast = OFFICIAL_RATES[`${model}:fast`];
  if (value.provider !== 'claude' || !standard || !fast) return;
  return {
    provider: value.provider,
    model: `${value.model}:fast`,
    input: value.input * (fast.input / standard.input),
    output: value.output * (fast.output / standard.output),
    cacheRead: value.cacheRead * (fast.read / standard.read),
    cacheWrite5m: value.cacheWrite5m * (fast.write5m / standard.write5m),
    cacheWrite1h: value.cacheWrite1h * (fast.write1h / standard.write1h),
  };
}

export type Prices = { rates: Record<string, Rate>; overrides: PriceOverride[]; byModel?: ReadonlyMap<string, PriceOverride> };
type Priced = { provider: Provider; model: string | null };
function customPrice({ provider, model }: Priced, book?: Prices): PriceOverride | undefined {
  if (!model || !book) return;
  const exact = (name: string) => book.byModel ? book.byModel.get(`${provider}:${name}`) : book.overrides.find(value => value.provider === provider && value.model === name);
  const find = (name: string) => exact(name) ?? exact(undatedModel(name));
  const saved = find(model);
  if (saved || !model.endsWith(':fast')) return saved;
  const standard = find(model.slice(0, -':fast'.length));
  return standard && fastPrice(standard);
}
/** The provider and model choose the rate. The counters of each request decide the rest. */
export function requestRate(event: Priced, book?: Prices): { rate: Rate; custom: boolean } | null {
  if (!event.model) return null;
  const custom = customPrice(event, book), model = undatedModel(event.model), rates = book?.rates ?? OFFICIAL_RATES;
  if (custom) return { custom: true, rate: { input: custom.input, output: custom.output, read: custom.cacheRead, write5m: custom.cacheWrite5m, write1h: custom.cacheWrite1h } };
  if (!Object.hasOwn(rates, model) || (event.provider === 'claude') !== model.startsWith('claude-')) return null;
  return { custom: false, rate: rates[model] };
}

export const rateRows = (rates: Record<string, Rate>): OfficialRateRow[] => Object.entries(rates).map(([model, rate]) => {
  const provider: Provider = model.startsWith('claude-') ? 'claude' : 'codex';
  return {
    provider,
    model,
    input: rate.input,
    output: rate.output,
    read: rate.read,
    write5m: rate.writeUnknown ? null : rate.write5m,
    write1h: provider === 'codex' || rate.writeUnknown ? null : rate.write1h,
    ...(rate.threshold !== undefined ? { threshold: rate.threshold } : {}),
    ...(rate.contextLimit !== undefined ? { contextLimit: rate.contextLimit } : {}),
    ...(rate.long !== undefined ? { long: rate.long } : {}),
  };
});

export const OFFICIAL_RATE_ROWS: readonly OfficialRateRow[] = rateRows(OFFICIAL_RATES);

export const SUGGESTED_MODELS: Readonly<Record<Provider, readonly string[]>> = {
  claude: [
    DEFAULT_CLAUDE_AUTOMATION_MODEL,
    'claude-haiku-5-5',
    'claude-sonnet-5-6',
    'claude-opus-5-6',
    'claude-fable-5-2',
    'claude-haiku-4-5',
    'claude-sonnet-4-6',
    'claude-opus-4-6',
  ],
  codex: [
    DEFAULT_CODEX_AUTOMATION_MODEL,
    'gpt-6.2-sol',
    'gpt-6.3-astra',
    'gpt-6.1-sol',
    'gpt-6-sol',
    'gpt-6-astra',
    'gpt-5.6-sol',
    'gpt-5.3-codex',
  ],
};
