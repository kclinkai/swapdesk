export const TERMINAL_MIN_DIMENSION = 1;
export const TERMINAL_MAX_DIMENSION = 1000;
export type TerminalSize = { cols: number; rows: number };

export function terminalSize(cols: number, rows: number): TerminalSize {
  if (![cols, rows].every(value => Number.isInteger(value) && value >= TERMINAL_MIN_DIMENSION && value <= TERMINAL_MAX_DIMENSION)) throw new Error('터미널 크기를 확인할 수 없습니다.');
  return { cols, rows };
}

export function boundedTerminalSize(cols: number, rows: number): TerminalSize {
  return terminalSize(Math.max(TERMINAL_MIN_DIMENSION, Math.min(cols, TERMINAL_MAX_DIMENSION)), Math.max(TERMINAL_MIN_DIMENSION, Math.min(rows, TERMINAL_MAX_DIMENSION)));
}
