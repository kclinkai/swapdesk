import type { ReactNode } from 'react';
import { Icon, type IconName } from './icons';

export function Empty({ icon, title, children, action }: { icon: IconName; title: string; children?: ReactNode; action?: ReactNode }) {
  return <div className="empty"><span className="empty-icon"><Icon name={icon}/></span><h3>{title}</h3>{children && <p>{children}</p>}{action}</div>;
}
