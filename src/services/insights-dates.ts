// Calendar helpers on plain YYYY-MM-DD strings. UTC is used only as a calendar, never as a time zone.

const DAY_MS = 86_400_000;
const toMs = (date: string): number => Date.parse(`${date.slice(0, 10)}T00:00:00Z`);
const toIso = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Today in the server's time zone (set `TZ` to change it). */
export function localDate(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export function addDays(date: string, days: number): string {
  return toIso(toMs(date) + days * DAY_MS);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((toMs(to) - toMs(from)) / DAY_MS);
}

export function monthStart(date: string): string {
  return `${date.slice(0, 7)}-01`;
}

function monthEnd(date: string): string {
  const [year, month] = date.split("-").map(Number) as [number, number];
  return toIso(Date.UTC(year, month, 0));
}

function addMonths(date: string, months: number): string {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  const first = toIso(Date.UTC(year, month - 1 + months, 1));
  const last = monthEnd(first);
  const wanted = `${first.slice(0, 7)}-${String(day).padStart(2, "0")}`;
  return wanted > last ? last : wanted;
}

/**
 * The period to compare against. A range starting on the 1st moves back by whole months, so a month
 * compares with the month before and month-to-date with the same days of the month before. Any other
 * range compares with the same number of days immediately before it.
 */
export function previousPeriod(from: string, to: string): { dateFrom: string; dateTo: string } {
  if (from !== monthStart(from)) {
    return { dateFrom: addDays(from, -(daysBetween(from, to) + 1)), dateTo: addDays(from, -1) };
  }
  const index = (date: string) => Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7));
  const months = index(to) - index(from) + 1;
  const shifted = addMonths(to, -months);
  return { dateFrom: addMonths(from, -months), dateTo: to === monthEnd(to) ? monthEnd(shifted) : shifted };
}

export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export interface Cadence {
  label: string;
  perYear: number;
}

/** Infer how often something recurs from its (sorted, distinct) dates; null if there is no gap to measure. */
export function inferCadence(dates: string[]): Cadence | null {
  const gaps = dates.slice(1).map((date, i) => daysBetween(dates[i]!, date));
  if (gaps.length === 0) return null;
  const typical = median(gaps);
  const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;

  // Both of these look alike by median: 26 vs 24 and 13 vs 12 times a year.
  if (typical >= 13 && typical <= 17) {
    return typical <= 14 && mean < 14.6 ? { label: "every 2 weeks", perYear: 26 } : { label: "twice a month", perYear: 24 };
  }
  if (gaps.length >= 3 && gaps.every((gap) => gap === 28)) return { label: "every 4 weeks", perYear: 13 };

  const known: Array<[number, number, string, number]> = [
    [1, 1, "daily", 365],
    [6, 8, "weekly", 52],
    [26, 35, "monthly", 12],
    [55, 66, "every 2 months", 6],
    [84, 98, "quarterly", 4],
    [175, 190, "every 6 months", 2],
    [350, 380, "yearly", 1],
  ];
  const match = known.find(([min, max]) => typical >= min && typical <= max);
  if (match) return { label: match[2], perYear: match[3] };
  return { label: `about every ${Math.round(typical)} days`, perYear: 365.25 / typical };
}
