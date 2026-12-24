type Props = { label: string; help?: string; checked: boolean; disabled?: boolean; 'aria-busy'?: boolean; onChange: (checked: boolean) => void };

/** An on/off setting that is saved as it changes. A choice that waits for a save button is a check box. */
export function SwitchField({ label, help, checked, onChange, ...control }: Props) {
  return <label className="checkbox-field">
    <button {...control} type="button" role="switch" className="toggle" aria-checked={checked} onClick={() => onChange(!checked)}
      onKeyDown={event => { if (event.repeat && event.key === 'Enter') event.preventDefault(); }}><span/></button>
    <span>{label}{help && <small>{help}</small>}</span>
  </label>;
}
