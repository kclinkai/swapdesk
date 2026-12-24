import { useEffect, useImperativeHandle, useLayoutEffect, useRef } from 'react';
import { t } from './i18n';
import { Icon, type IconName } from './icons';

export function Button({ children, icon, primary, small, danger, busy, ref, ...props }: React.ComponentPropsWithRef<'button'> & { icon?: IconName; primary?: boolean; small?: boolean; danger?: boolean; busy?: boolean }) {
  const iconName = busy ? 'refresh' : icon, disabled = !!(props.disabled || busy);
  const button = useRef<HTMLButtonElement>(null), focused = useRef(false);
  useImperativeHandle(ref, () => button.current!, []);
  // The browser drops the focus of a button that a request disables, but only after this layout pass.
  useLayoutEffect(() => { if (disabled) focused.current = document.activeElement === button.current; }, [disabled]);
  // A screen that moves focus to the result does so in its own layout effect, so this runs later and only takes what is left.
  useEffect(() => {
    if (disabled) return;
    if (focused.current && document.activeElement === document.body) button.current?.focus({ preventScroll: true });
    focused.current = false;
  }, [disabled]);
  return <button {...props} ref={button} disabled={disabled} aria-busy={busy || props['aria-busy']} className={`button${primary ? ' primary' : ''}${small ? ' small' : ''}${danger ? ' danger' : ''}${props.className ? ` ${props.className}` : ''}`}>{iconName && <Icon name={iconName}/>}<span>{busy ? t("처리 중…") : children}</span></button>;
}
