import { memo, useState } from 'react';
import type { Locale } from '../shared/locale';
import type { Command } from '../shared/types';
import { t, displayMessage } from './i18n';
import { Icon } from './icons';

const localeNames: Record<Locale, string> = { en: 'English', 'zh-CN': '中文', ko: '한국어' };
const isLocale = (value: string): value is Locale => value === 'en' || value === 'zh-CN' || value === 'ko';

type Props = { language: Locale; busy: boolean; act: (command: Command, success?: string, callerHandlesError?: boolean) => Promise<unknown>; compact?: boolean };
export const LanguageSettings = memo(function LanguageSettings({ language, busy, act, compact = false }: Props) {
  const [saving, setSaving] = useState(false), [error, setError] = useState('');
  async function choose(value: string) {
    if (!isLocale(value)) return;
    const next = value; if (next === language || busy || saving) return;
    setSaving(true); setError('');
    try { await act({ type: 'settings.update', settings: { language: next }, expected: { language } }, undefined, true); }
    catch (failure) { setError(failure instanceof Error ? failure.message : t('언어를 저장하지 못했습니다. 다시 선택하세요.')); }
    finally { setSaving(false); }
  }
  const control = <label className="field language-field">{compact && <span className="row-controls"><Icon name="globe"/>{t('앱 언어')}</span>}<select aria-label="Language / 语言 / 언어" value={language} disabled={busy && !saving} aria-disabled={saving || undefined} aria-busy={saving} onChange={event => void choose(event.target.value)}>{Object.entries(localeNames).map(([value, name]) => <option key={value} value={value} lang={value}>{name}</option>)}</select></label>;
  return <section className={compact ? 'language-compact' : 'settings-panel panel language-settings'} aria-label={t('앱 언어')}>{!compact && <div><h2 data-focus="language" tabIndex={-1}>{t('앱 언어')}</h2><p>{t('선택한 언어를 바로 적용하고 다음 실행에도 유지합니다.')}</p></div>}{control}{error && <p className="inline-error" role="alert">{displayMessage(error)}</p>}</section>;
});
