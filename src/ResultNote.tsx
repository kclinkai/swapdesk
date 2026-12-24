import type { ReactNode } from 'react';
import { Icon } from './icons';

/** What a request led to, beside the control that sent it. A dialog shows the result of its own requests with `ModalNotice`. */
export function ResultNote({ id, error, children }: { id?: string; error?: boolean; children: ReactNode }) {
  return <p id={id} className={`result-note${error ? ' inline-error' : ''}`} role={error ? 'alert' : 'status'} data-result tabIndex={-1}><Icon name={error ? 'alert' : 'check'}/><span>{children}</span></p>;
}
