import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { Users } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ClaimLedgerCard } from "@/components/payments/ClaimLedgerCard";
import { CheckAutoPayoutCard } from "@/components/payments/CheckAutoPayoutCard";
import { CheckStakeholdersManager } from "@/components/disbursement/CheckStakeholdersManager";

interface ReviewSettlementTabProps {
  checkId: string;
}

export function ReviewSettlementTab({ checkId }: ReviewSettlementTabProps) {
  const { data, isLoading } = useQuery({
    queryKey: ["review-settlement-check", checkId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("check_intake_items")
        .select("id, claim_id, detected_claim_number")
        .eq("id", checkId)
        .maybeSingle();
      if (error) throw error;
      return data;
    },
    enabled: !!checkId,
  });

  if (isLoading) {
    return <div className="p-4 text-sm text-muted-foreground">Loading settlement…</div>;
  }

  return (
    <div className="space-y-4">
      <ClaimLedgerCard
        checkIntakeItemId={checkId}
        claimId={data?.claim_id ?? null}
        detectedClaimNumber={data?.detected_claim_number ?? null}
      />
      {/* Owner 2026-12-15 ("Move to Claim Ledger"): the check's stakeholders and each one's share
          (a percent of the check or a flat amount) live here, with the automatic payout switch. */}
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm flex items-center gap-2">
            <Users className="h-4 w-4 text-primary" />
            Stakeholders
          </CardTitle>
        </CardHeader>
        <CardContent>
          <CheckStakeholdersManager checkIntakeItemId={checkId} />
        </CardContent>
      </Card>
      <CheckAutoPayoutCard checkId={checkId} />
    </div>
  );
}
