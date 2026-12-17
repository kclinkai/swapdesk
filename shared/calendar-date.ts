export function calendarDate(timestamp: number | null) {
  if (timestamp === null) return '';
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) throw new Error('갱신일을 확인하세요.');
  return `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
export function calendarTimestamp(value: string) {
  if (!value) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value < CALENDAR_DATE_MIN || value > CALENDAR_DATE_MAX) throw new Error('갱신일은 1970년 1월 1일부터 9999년 12월 31일 사이로 입력하세요.');
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(0); date.setFullYear(year, month - 1, day); date.setHours(23, 59, 0, 0);
  if (calendarDate(date.getTime()) !== value) throw new Error('갱신일을 확인하세요.');
  return date.getTime();
}
export const CALENDAR_DATE_MIN = '1970-01-01';
export const CALENDAR_DATE_MAX = '9999-12-31';
