/**
 * The warning before a deposit when a check's stakeholder shares add up to more than the check
 * (owner 2026-12-15: warn, still allow the deposit; that check is not paid automatically until the
 * shares are fixed). Used by every place a deposit is started.
 *
 * It never stops a deposit by itself: where the shares cannot be read (SQL 194 not applied, a check
 * the viewer cannot read) there is no warning and the deposit goes on.
 */
import { supabase } from "@/integrations/supabase/client";
import type { FeeRecord } from "./stakeholderFeeMath";
import { sharesOverCheckDepositMessage, stakeholderShareTotalsFromRecords } from "./stakeholderShareTotals";

type ShareRow = Pick<FeeRecord, "fee_type" | "fee_percent" | "fee_amount"> & { check_intake_item_id: string };

/** The ids, among these checks, whose shares add up to more than the check. Empty when unreadable. */
export async function checksWithSharesOverCheck(checkIds: string[]): Promise<string[]> {
  const ids = [...new Set(checkIds.filter(Boolean))];
  if (ids.length === 0) return [];
  try {
    const [checks, shares] = await Promise.all([
      supabase.from("check_intake_items").select("id, amount").in("id", ids),
      supabase
        .from("check_stakeholders")
        .select("check_intake_item_id, fee_type, fee_percent, fee_amount")
        .in("check_intake_item_id", ids),
    ]);
    if (checks.error || shares.error) return [];
    const byCheck = new Map<string, ShareRow[]>();
    for (const row of (shares.data ?? []) as unknown as ShareRow[]) {
      byCheck.set(row.check_intake_item_id, [...(byCheck.get(row.check_intake_item_id) ?? []), row]);
    }
    return ((checks.data ?? []) as Array<{ id: string; amount: number | string | null }>)
      .filter((check) => stakeholderShareTotalsFromRecords(byCheck.get(check.id) ?? [], check.amount).overAllocated)
      .map((check) => check.id);
  } catch {
    return [];
  }
}

/**
 * True when the deposit may go on: the shares fit, they could not be read, or the person chose to
 * deposit anyway after the warning.
 */
export async function confirmDepositWithSharesOverCheck(
  checkIds: string[],
  ask: (message: string) => boolean = (message) => window.confirm(message),
): Promise<boolean> {
  const over = await checksWithSharesOverCheck(checkIds);
  if (over.length === 0) return true;
  return ask(sharesOverCheckDepositMessage(over.length, new Set(checkIds.filter(Boolean)).size));
}
