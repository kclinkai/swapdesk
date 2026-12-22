import { useLayoutEffect, useRef } from 'react';

/**
 * A request disables the control that started it, and the browser then drops its focus.
 * Focus returns to that control, or moves to the form's `[data-result]` when the control stays disabled.
 * Call the returned function while the control still has focus.
 */
export function useActionFocus(busy: boolean) {
  const held = useRef<{ control: Element; form: Element | null } | null>(null);
  useLayoutEffect(() => {
    if (busy || !held.current) return;
    const { control, form } = held.current, active = document.activeElement;
    if (active !== control && active !== document.body) { held.current = null; return; }
    const target = control.isConnected && !control.matches(':disabled') ? control : form?.querySelector('[data-result]');
    if (!(target instanceof HTMLElement)) return;
    held.current = null;
    target.focus();
  });
  return () => {
    const control = document.activeElement;
    held.current = control && control !== document.body ? { control, form: control.closest('form') } : null;
  };
}
