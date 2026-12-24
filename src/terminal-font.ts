import { useSyncExternalStore } from 'react';
import { savedView, saveView } from './view-storage';

export const minFontSize = 10, maxFontSize = 24;
// Every terminal has the same size. The difference is kept, so it still follows the text size of the design.
let offset = Number(savedView('terminal.fontOffset'));
if (!Number.isInteger(offset)) offset = 0;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export const useFontOffset = () => useSyncExternalStore(subscribe, () => offset);
export const terminalFontSize = (base: number) => Math.max(minFontSize, Math.min(maxFontSize, base + offset));
export function setFontOffset(value: number) {
  offset = value;
  saveView('terminal.fontOffset', String(value));
  listeners.forEach(refresh => refresh());
}
