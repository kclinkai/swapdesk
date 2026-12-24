import { useLayoutEffect, useRef } from 'react';

/** A dialog or an opened list takes the keyboard. A hint (`popover="hint"`) only describes the control under the pointer. */
export const keyboardTaken = () => !!document.querySelector('dialog[open], [popover="auto"]:popover-open');

/**
 * A request disables the control that started it, and the browser then drops its focus.
 * Focus returns to that control, or moves to the form's `[data-result]` or the fallback when the control stays disabled or is gone.
 * Call the returned function while the control still has focus.
 */
export function useActionFocus(busy: boolean, fallback?: () => HTMLElement | null) {
  const held = useRef<{ control: Element; form: Element | null } | null>(null);
  useLayoutEffect(() => {
    if (busy || !held.current) return;
    const { control, form } = held.current, active = document.activeElement;
    if (active !== control && active !== document.body) { held.current = null; return; }
    const target = control.isConnected && !control.matches(':disabled') ? control : form?.querySelector('[data-result]') ?? fallback?.();
    if (!(target instanceof HTMLElement)) return;
    held.current = null;
    target.focus();
  });
  return () => {
    const control = document.activeElement;
    held.current = control && control !== document.body ? { control, form: control.closest('form') } : null;
  };
}
