import { t } from './i18n';
import { Icon, type IconName } from './icons';

export function Button({ children, icon, primary, small, danger, busy, ...props }: React.ComponentPropsWithRef<'button'> & { icon?: IconName; primary?: boolean; small?: boolean; danger?: boolean; busy?: boolean }) {
  const iconName = busy ? 'refresh' : icon;
  return <button {...props} disabled={props.disabled || busy} aria-busy={busy || props['aria-busy']} className={`button${primary ? ' primary' : ''}${small ? ' small' : ''}${danger ? ' danger' : ''}${props.className ? ` ${props.className}` : ''}`}>{iconName && <Icon name={iconName}/>}<span>{busy ? t("처리 중…") : children}</span></button>;
}
