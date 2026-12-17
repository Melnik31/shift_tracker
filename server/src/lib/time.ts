// Workspaces have no time zone of their own yet, and shift dates/times are
// stored as plain local strings ("2026-12-08", "17:30"). To decide whether a
// shift has already started we compare against "now" in one configurable
// zone. Set APP_TIMEZONE (IANA name) in the environment; defaults to
// America/Chicago. Can become a per-workspace setting later.
const TIMEZONE = process.env.APP_TIMEZONE || 'America/Chicago';

/** Current local date (YYYY-MM-DD) and time (HH:mm) in the app time zone. */
export function nowLocal(now: Date = new Date()): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${get('hour')}:${get('minute')}` };
}

/** True once the shift's start (date + HH:mm) is at or before now. */
export function hasStarted(date: string, startTime: string, now: Date = new Date()): boolean {
  const cur = nowLocal(now);
  if (date !== cur.date) return date < cur.date;
  return startTime <= cur.time;
}

export function addDaysStr(dateStr: string, days: number): string {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function timeRangesOverlap(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  return aStart < bEnd && bStart < aEnd;
}
