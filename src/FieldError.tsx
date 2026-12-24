import type { ReactNode } from 'react';
import { Icon } from './icons';

/** Why the value of a field was not taken, directly below that field. The field has `aria-invalid` and names this as its description. */
export function FieldError({ id, children }: { id: string; children: ReactNode }) {
  return <p id={id} className="inline-error field-error" role="alert"><Icon name="alert"/><span>{children}</span></p>;
}
