import * as z from 'zod';
import type { QuotaSample } from './analytics';
import { quotaWindow, RESET_DRIFT, type QuotaKind } from './usage-windows';

const HOUR = 3_600_000;
// A whole day covers work and rest, so one busy hour does not decide the weekly result.
const BASIS: Record<QuotaKind, number> = { short: HOUR, weekly: 24 * HOUR, fable: 24 * HOUR };
export const FORECAST_HISTORY = Math.max(...Object.values(BASIS));

/** When a limit reaches 100% at the pace of the last `basis` milliseconds. Null means that it lasts until the reset. */
export const quotaForecastSchema = z.object({ key: z.string(), basis: z.number().int().positive(), fullAt: z.number().positive().nullable() }).strict();
export type QuotaForecast = z.infer<typeof quotaForecastSchema>;

/** Uses the saved reads of one account, oldest first. Limits without enough history or recent use are left out. */
export function forecastQuotas(samples: readonly QuotaSample[]): QuotaForecast[] {
  const ready = samples.filter(sample => sample.status === 'ready'), last = ready.at(-1);
  if (!last) return [];
  return (Object.keys(BASIS) as QuotaKind[]).flatMap(kind => {
    const current = quotaWindow(last.provider, last.windows, kind);
    if (!current?.resetsAt || current.usedPercent >= 100) return [];
    const { key, resetsAt, usedPercent } = current;
    for (const sample of ready) {
      const basis = last.at - sample.at;
      if (basis > BASIS[kind]) continue;
      if (basis < BASIS[kind] / 2) break;
      const start = sample.windows.find(window => window.key === key);
      if (start?.resetsAt == null || Math.abs(start.resetsAt - resetsAt) > RESET_DRIFT) continue;
      const used = usedPercent - start.usedPercent;
      // Codex reports whole percents, so a rise of one can be rounding.
      if (used < 2) return [];
      const fullAt = Math.round(last.at + (100 - usedPercent) * basis / used);
      return [{ key, basis, fullAt: fullAt < resetsAt ? fullAt : null }];
    }
    return [];
  });
}
