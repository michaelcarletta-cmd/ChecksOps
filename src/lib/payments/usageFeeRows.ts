/**
 * Revenue & Profit: ChecksOps usage fees as an expense (owner 2026-12-02: "I do want to add Usage
 * fees to revenue and profit").
 *
 * The fees are the charges the Usage page lists: the events get_tenant_check_usage returns (check
 * processing, next-day and same-day payments, invoices sent, failed deposits, mortgage handling
 * and its shipping labels). A voided charge and a charge of $0 (a check a Starter Package covered)
 * are not an expense and are left out. The date is the day the fee was billed.
 *
 * Pure: no data access.
 */

import { usageEventLabel } from "../billing/usageDisbursements.ts";
import type { RevenueExpenseRow } from "./revenueExpenseRows.ts";

export const USAGE_FEES_LABEL = "Usage fees";
export const USAGE_FEE_ROW_LABEL = "Usage fee";

/** The read that lists the fees; one call over a wide range returns every month's charges. */
export const USAGE_FEES_RPC = "get_tenant_check_usage";
export const USAGE_FEES_RANGE = { start: "2000-01-01T00:00:00.000Z", end: "2100-01-01T00:00:00.000Z" } as const;

/** A usage charge as get_tenant_check_usage returns it in `events`. */
export type UsageFeeEvent = {
  id?: string | null;
  billed_at?: string | null;
  unit_price_cents?: number | string | null;
  event_type?: string | null;
  status?: string | null;
};

const text = (value: unknown): string => String(value ?? "").replace(/\s+/g, " ").trim();

/** The charge in integer cents; anything unreadable is 0. */
export const usageFeeCents = (event: Pick<UsageFeeEvent, "unit_price_cents"> | null | undefined): number => {
  const n = Number(event?.unit_price_cents ?? 0);
  return Number.isFinite(n) ? Math.round(n) : 0;
};

/** A charge that counts as an expense: not voided, and more than $0. */
export const isChargedUsageFee = (event: UsageFeeEvent | null | undefined): boolean =>
  !!event && text(event.status).toLowerCase() !== "voided" && usageFeeCents(event) > 0;

/** The `events` array of the read's answer; anything else is no fees. */
export const usageFeeEvents = (answer: unknown): UsageFeeEvent[] => {
  const events = (answer as { events?: unknown } | null | undefined)?.events;
  return Array.isArray(events) ? (events as UsageFeeEvent[]) : [];
};

/** Total of the counted charges in cents, and how many there are. */
export function usageFeeExpenseTotal(events: UsageFeeEvent[] | null | undefined): { totalCents: number; count: number } {
  let totalCents = 0;
  let count = 0;
  for (const event of events ?? []) {
    if (!isChargedUsageFee(event)) continue;
    totalCents += usageFeeCents(event);
    count += 1;
  }
  return { totalCents, count };
}

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

const time = (at: string | null | undefined): number => {
  if (!at) return NaN;
  return new Date(at).getTime();
};

/**
 * Revenue & Profit "Expenses" rows for the counted charges, in that list's row shape: one row for
 * each kind of fee in each calendar month (local time), with how many charges it adds up. The
 * Usage page lists the single charges; here a month of $4 fees is one line, not thirty. The row is
 * dated by its latest charge, so it falls in the month, quarter and year its charges do. A charge
 * with no readable date is a row of its own kind with no date.
 */
export function usageFeeExpenseRows(events: UsageFeeEvent[] | null | undefined): RevenueExpenseRow[] {
  const groups = new Map<string, { label: string; month: string | null; at: string | null; cents: number; count: number }>();
  for (const event of events ?? []) {
    if (!isChargedUsageFee(event)) continue;
    const label = usageEventLabel(event.event_type);
    const t = time(event.billed_at);
    const date = Number.isFinite(t) ? new Date(t) : null;
    const month = date ? `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}` : null;
    const key = `${month ?? "undated"}|${label}`;
    const group = groups.get(key) ?? { label, month: date ? `${MONTHS[date.getMonth()]} ${date.getFullYear()}` : null, at: null, cents: 0, count: 0 };
    group.cents += usageFeeCents(event);
    group.count += 1;
    if (date && (group.at === null || t > time(group.at))) group.at = event.billed_at ?? null;
    groups.set(key, group);
  }
  return [...groups.entries()].map(([key, group]) => ({
    key: `usage-fee-${key}`,
    kind: "usage_fee" as const,
    at: group.at,
    title: group.label,
    subtitle: [USAGE_FEE_ROW_LABEL, `${group.count} ${group.count === 1 ? "charge" : "charges"}`, group.month].filter(Boolean).join(" · "),
    reference: USAGE_FEE_ROW_LABEL,
    amount: group.cents / 100,
    status: "Billed",
  }));
}
