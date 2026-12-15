/**
 * A stakeholder's fee on one check (SQL 194: check_stakeholders.fee_type, fee_percent, fee_amount).
 * Owner 2026-12-14: "Add the % or flat fee that stakeholder would received here" (Review), and the fee
 * pre-fills that stakeholder's payout at disbursement, where it stays editable ("Pre-fill payouts").
 *
 * Fees are read in their own query, so the stakeholder list and the payment screen keep working where
 * SQL 194 is not applied yet (the query fails and there are simply no fees).
 */
import { useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { checkAutoPayoutQueryKey } from "@/lib/checkAutoPayout";
import {
  feeFromRecord,
  feeRowKey,
  feeUpdateValues,
  type FeeRecord,
  type StakeholderFee,
} from "./stakeholderFeeMath";

export {
  feeFromRecord,
  feePayoutDollars,
  feeRowKey,
  feeUpdateValues,
  formatFee,
  parseFeeInput,
  type StakeholderFee,
  type StakeholderFeeType,
} from "./stakeholderFeeMath";

export const stakeholderFeesQueryKey = (checkId: string) => ["check-stakeholder-fees", checkId] as const;

/** Fees on one check, by check_stakeholders id and by payee key. Empty before SQL 194. */
export function useCheckStakeholderFees(checkId: string | null | undefined) {
  const query = useQuery({
    queryKey: stakeholderFeesQueryKey(checkId ?? ""),
    enabled: !!checkId,
    retry: false,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("check_stakeholders")
        .select("id, stakeholder_account_id, partner_tenant_id, fee_type, fee_percent, fee_amount")
        .eq("check_intake_item_id", checkId as string);
      // Before SQL 194 the columns are missing: no fees, no editor, nothing breaks.
      if (error) return { available: false, rows: [] as FeeRecord[] };
      return { available: true, rows: (data ?? []) as unknown as FeeRecord[] };
    },
  });
  const { byId, byKey } = useMemo(() => {
    const byId = new Map<string, StakeholderFee>();
    const byKey = new Map<string, StakeholderFee>();
    for (const r of query.data?.rows ?? []) {
      const fee = feeFromRecord(r);
      if (!fee) continue;
      byId.set(r.id, fee);
      const key = feeRowKey(r);
      if (key) byKey.set(key, fee);
    }
    return { byId, byKey };
  }, [query.data]);
  /** True once fees are readable (SQL 194 applied): only then can a fee be set. */
  const available = query.data?.available === true;
  return { byId, byKey, available, isLoading: query.isLoading };
}

/** Save one link's fee (null clears it). */
export function useSaveStakeholderFee(checkId: string) {
  const qc = useQueryClient();
  return async (checkStakeholderId: string, fee: StakeholderFee | null) => {
    const { error } = await supabase
      .from("check_stakeholders")
      .update(feeUpdateValues(fee) as never)
      .eq("id", checkStakeholderId);
    if (error) throw error;
    await qc.invalidateQueries({ queryKey: stakeholderFeesQueryKey(checkId) });
    // A changed share changes what automatic payout would pay (and stops one that was turned on).
    void qc.invalidateQueries({ queryKey: checkAutoPayoutQueryKey(checkId) });
  };
}
