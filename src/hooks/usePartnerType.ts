import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useTenant } from "@/contexts/TenantContext";
import { partnerTypeLookup, type PartnerTypeLookup, type RecordedTypeRow } from "@/lib/payments/recipientType";

/**
 * The Type to show for a payment sent to a partner: the one recorded on that company's other payments,
 * whatever date range the screen shows, so a company does not change Type with the filter.
 * The key sits under "recipient-report", which every Type edit already invalidates.
 */
export function usePartnerType(): PartnerTypeLookup {
  const { tenant } = useTenant();
  const tenantId = tenant?.id ?? null;
  const { data } = useQuery({
    queryKey: ["recipient-report", tenantId, "recorded-types"],
    enabled: !!tenantId,
    queryFn: async () => {
      const { data: rows, error } = await supabase
        .from("disbursement_splits")
        .select("recipient_name, recipient_type, stakeholder_accounts (nickname, custname, account_type)" as string)
        .eq("tenant_id", tenantId!)
        .neq("status", "pending")
        .order("created_at", { ascending: false });
      if (error) throw error;
      return (rows ?? []) as unknown as RecordedTypeRow[];
    },
  });
  return useMemo(() => partnerTypeLookup(data), [data]);
}
