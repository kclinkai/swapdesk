import { t } from './i18n';

const services = [
  { value: 'all', label: '전체' },
  { value: 'claude', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' }
] as const;

export function ServiceFilter({ value, onChange, label }: { value: string; onChange: (value: typeof services[number]['value']) => void; label: string }) {
  return <div className="segmented" role="group" aria-label={label}>
    {services.map(service => <button key={service.value} type="button" aria-pressed={value === service.value} onClick={() => onChange(service.value)}>{t(service.label)}</button>)}
  </div>;
}
