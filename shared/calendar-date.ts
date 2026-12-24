/**
 * A date is saved as 23:59 of that day in the time zone where it was entered. In another zone, the UTC time of day still tells the
 * offset of that zone, from UTC-10 to UTC+13:45, so the day stays the one that was entered.
 */
export function calendarDate(timestamp: number | null) {
  if (timestamp === null) return '';
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) throw new Error('갱신일을 확인하세요.');
  const ahead = 1439 - date.getUTCHours() * 60 - date.getUTCMinutes(), offset = ahead < 840 ? ahead : ahead - 1440;
  const enteredHere = date.getHours() === 23 && date.getMinutes() === 59;
  // Every offset is a multiple of 15 minutes. Another value was not saved as a date.
  if (enteredHere || timestamp % 60_000 || offset % 15) return format(date.getFullYear(), date.getMonth(), date.getDate());
  const entered = new Date(timestamp + offset * 60_000);
  return format(entered.getUTCFullYear(), entered.getUTCMonth(), entered.getUTCDate());
}
const format = (year: number, month: number, day: number) =>
  `${String(year).padStart(4, '0')}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
export function calendarTimestamp(value: string) {
  if (!value) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value < CALENDAR_DATE_MIN || value > CALENDAR_DATE_MAX) throw new Error('갱신일은 1970년 1월 1일부터 9999년 12월 31일 사이로 입력하세요.');
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(0); date.setFullYear(year, month - 1, day); date.setHours(23, 59, 0, 0);
  if (calendarDate(date.getTime()) !== value) throw new Error('갱신일을 확인하세요.');
  return date.getTime();
}
/** The first moment of the day that is `days` after `date`, in the time zone of this Mac. A day can be longer or shorter than 24 hours. */
export const startOfDay = (date: Date, days = 0) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + days).getTime();
/** ‘최근 7일’ is seven calendar days on every screen: today and the six days before it. */
export const recentDays = (days: number, now = new Date()) => startOfDay(now, 1 - days);
export const CALENDAR_DATE_MIN = '1970-01-01';
export const CALENDAR_DATE_MAX = '9999-12-31';
