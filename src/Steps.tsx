import type { Ref } from 'react';
import { t } from './i18n';
import { Icon } from './icons';

/** Three steps of one operation, with the current one announced. */
export function Steps({ label, steps, current, focus, ref }: { label: string; steps: readonly string[]; current: number; focus?: string; ref?: Ref<HTMLParagraphElement> }) {
  return <p ref={ref} role="status" tabIndex={-1} data-focus={focus} className="onboarding-steps"
    aria-label={t("{0} · 3단계 중 {1}단계 · {2}", [label, current + 1, steps[current]])}>
    {steps.map((title, i) => <span key={i} aria-current={i === current ? 'step' : undefined} data-complete={i < current || undefined}>
      <strong aria-hidden="true">{i < current ? <Icon name="check"/> : i + 1}</strong>{title}
    </span>)}
  </p>;
}
