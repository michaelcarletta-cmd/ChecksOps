/**
 * Revenue & Profit periods (owner 2026-12-02: "filter revenue and profit by month, quarter, year
 * and be able to compare to previous years").
 *
 * A period is all time, a calendar year, a calendar quarter or a calendar month, in the viewer's
 * local time (the dates on the page are shown in local time too). An item is in a period when its
 * date falls on or after the period's first instant and before the next period's first instant. An
 * item with no readable date is only in "all time".
 *
 * Pure: no data access; `now` is passed in.
 */

export type RevenuePeriodKind = "all" | "year" | "quarter" | "month";

export type RevenuePeriod =
  | { kind: "all" }
  | { kind: "year"; year: number }
  | { kind: "quarter"; year: number; quarter: number }
  | { kind: "month"; year: number; month: number };

export const ALL_TIME: RevenuePeriod = { kind: "all" };

export const REVENUE_PERIOD_KINDS: ReadonlyArray<{ value: RevenuePeriodKind; label: string }> = [
  { value: "all", label: "All time" },
  { value: "year", label: "Year" },
  { value: "quarter", label: "Quarter" },
  { value: "month", label: "Month" },
];

export const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, Math.trunc(value) || min));

/** The quarter (1 to 4) a month (1 to 12) is in. */
export const quarterOfMonth = (month: number): number => Math.floor((clamp(month, 1, 12) - 1) / 3) + 1;

/** [start, end) of the period in local time; null for all time. */
export function periodBounds(period: RevenuePeriod): { start: Date; end: Date } | null {
  if (period.kind === "all") return null;
  if (period.kind === "year") return { start: new Date(period.year, 0, 1), end: new Date(period.year + 1, 0, 1) };
  if (period.kind === "quarter") {
    const first = (clamp(period.quarter, 1, 4) - 1) * 3;
    return { start: new Date(period.year, first, 1), end: new Date(period.year, first + 3, 1) };
  }
  const month = clamp(period.month, 1, 12) - 1;
  return { start: new Date(period.year, month, 1), end: new Date(period.year, month + 1, 1) };
}

/** True when `at` is inside the period. A missing or unreadable date is only in all time. */
export function inPeriod(at: string | null | undefined, period: RevenuePeriod): boolean {
  const bounds = periodBounds(period);
  if (!bounds) return true;
  if (!at) return false;
  const t = new Date(at).getTime();
  return Number.isFinite(t) && t >= bounds.start.getTime() && t < bounds.end.getTime();
}

/** "All time", "2026", "Q4 2026", "December 2026". */
export function periodLabel(period: RevenuePeriod): string {
  if (period.kind === "all") return "All time";
  if (period.kind === "year") return String(period.year);
  if (period.kind === "quarter") return `Q${clamp(period.quarter, 1, 4)} ${period.year}`;
  return `${MONTH_NAMES[clamp(period.month, 1, 12) - 1]} ${period.year}`;
}

/** The same period in another year (all time is returned as is). */
export function periodInYear(period: RevenuePeriod, year: number): RevenuePeriod {
  return period.kind === "all" ? period : { ...period, year };
}

/**
 * The period of a kind that contains `now`, or keeps as much of `current` as it can: switching
 * from December 2025 to Quarter gives Q4 2025, to Year gives 2025.
 */
export function periodOfKind(kind: RevenuePeriodKind, current: RevenuePeriod, now: Date): RevenuePeriod {
  if (kind === "all") return ALL_TIME;
  const year = current.kind === "all" ? now.getFullYear() : current.year;
  const month = current.kind === "month"
    ? current.month
    : current.kind === "quarter"
      ? (current.quarter - 1) * 3 + 1
      : now.getMonth() + 1;
  if (kind === "year") return { kind, year };
  if (kind === "quarter") return { kind, year, quarter: current.kind === "quarter" ? current.quarter : quarterOfMonth(month) };
  return { kind, year, month };
}

/** The local calendar year of a date, or null when it cannot be read. */
export function yearOf(at: string | null | undefined): number | null {
  if (!at) return null;
  const d = new Date(at);
  return Number.isFinite(d.getTime()) ? d.getFullYear() : null;
}

/** Every year from the earliest dated item to the current year, newest first. */
export function availableYears(dates: Array<string | null | undefined>, now: Date): number[] {
  const current = now.getFullYear();
  let earliest = current;
  for (const at of dates) {
    const year = yearOf(at);
    if (year !== null && year < earliest) earliest = year;
  }
  const years: number[] = [];
  for (let year = current; year >= earliest; year -= 1) years.push(year);
  return years;
}

/** Change from `previous` to `current` as a percentage of |previous|; null when previous is 0. */
export function percentChange(current: number, previous: number): number | null {
  if (!Number.isFinite(current) || !Number.isFinite(previous) || previous === 0) return null;
  return ((current - previous) / Math.abs(previous)) * 100;
}

/** "+12.5%", "-3.0%", "0.0%"; "—" when there is nothing to compare with. */
export const percentChangeLabel = (pct: number | null): string =>
  pct === null ? "—" : `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
