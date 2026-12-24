import type { ReactNode } from 'react';
import { Button } from './Button';
import { t } from './i18n';
import { Icon, type IconName } from './icons';

export function Empty({ icon, title, children, action }: { icon: IconName; title: string; children?: ReactNode; action?: ReactNode }) {
  return <div className="empty"><span className="empty-icon"><Icon name={icon}/></span><h3>{title}</h3>{children && <p>{children}</p>}{action}</div>;
}

/** Rows exist, but the search or the filters hide all of them. `showAll` brings them back, and `action` looks for the same words elsewhere. */
export function NoResults({ children, showAll, action }: { children: ReactNode; showAll?: () => void; action?: ReactNode }) {
  return <div className="quiet-empty"><Icon name="search"/><p>{children}</p>{showAll && <Button type="button" small onClick={showAll}>{t("전체 보기")}</Button>}{action}</div>;
}
