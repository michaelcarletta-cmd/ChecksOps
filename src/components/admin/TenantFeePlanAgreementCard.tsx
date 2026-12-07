import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/useAuth";
import { supabase } from "@/integrations/supabase/client";
import { isPlatformOwner } from "@/lib/masterMerchant";
import {
  FEE_PLAN_AGREEMENT_FUNCTION,
  FeePlanAgreementError,
  buildCreateFeePlanAgreementBody,
  canCreateFeePlanAgreement,
  createFeePlanAgreement,
  isFeePlanUnavailableCode,
  loadFeePlanStatus,
  type FeePlan,
  type FeePlanSend,
} from "@/lib/payments/feePlanAgreement";
import { FileSignature, Loader2 } from "lucide-react";

const send: FeePlanSend = (body) => supabase.functions.invoke(FEE_PLAN_AGREEMENT_FUNCTION, { body });

const planTerms = (plan: FeePlan): string =>
  [
    plan.monthly_platform_fee ? `Monthly platform fee ${plan.monthly_platform_fee}` : null,
    plan.minimum_commitment ? `Minimum commitment ${plan.minimum_commitment}` : null,
  ].filter(Boolean).join(" · ");

/**
 * Platform Admin -> Tenant -> Integrations: the tenant's fee plan agreement (platform owner only).
 *
 * Shows the agreement the organization's payment account has, or the plans offered to it and a
 * button to create the agreement. The server decides everything: it lists the plans, refuses a
 * second agreement, and needs the terms box ticked. Tenants never see this card.
 */
export function TenantFeePlanAgreementCard({ tenantId, tenantName }: { tenantId: string; tenantName: string }) {
  const { user } = useAuth();
  const { toast } = useToast();
  const qc = useQueryClient();
  const canManage = isPlatformOwner(user?.email);
  const queryKey = ["tenant-fee-plan-agreement", tenantId];

  const { data: status, isLoading, error, refetch, isFetching } = useQuery({
    queryKey,
    enabled: canManage && !!tenantId,
    retry: false,
    queryFn: () => loadFeePlanStatus({ tenantId, send }),
  });

  const [planId, setPlanId] = useState("");
  const [termsAcknowledged, setTermsAcknowledged] = useState(false);

  // Another tenant: never carry the previous tenant's choice or acknowledgement over.
  useEffect(() => {
    setPlanId("");
    setTermsAcknowledged(false);
  }, [tenantId]);

  const canCreate = canCreateFeePlanAgreement(status);
  const createBody = canCreate ? buildCreateFeePlanAgreementBody({ tenantId, planId, termsAcknowledged }) : null;

  const createMutation = useMutation({
    mutationFn: () => createFeePlanAgreement({ tenantId, planId, termsAcknowledged, send }),
    onSuccess: (result) => {
      setPlanId("");
      setTermsAcknowledged(false);
      toast({
        title: result.already_exists ? "Fee plan agreement already in place" : "Fee plan agreement created",
        description: result.agreement.name ?? undefined,
      });
      void qc.invalidateQueries({ queryKey });
    },
    onError: (e: unknown) => {
      toast({
        title: "Couldn't create the fee plan agreement",
        description: e instanceof FeePlanAgreementError ? e.message : "Please try again.",
        variant: "destructive",
      });
      // The server may have refused because the state changed (an agreement now exists).
      void qc.invalidateQueries({ queryKey });
    },
  });

  if (!canManage) return null;

  const unavailable = error instanceof FeePlanAgreementError && isFeePlanUnavailableCode(error.code);

  return (
    <Card data-testid="tenant-fee-plan-agreement">
      <CardHeader className="pb-3">
        <CardTitle className="text-sm flex items-center gap-2">
          <FileSignature className="h-4 w-4 text-primary" />
          Fee Plan Agreement
        </CardTitle>
        <CardDescription className="text-xs">
          The fee plan {tenantName}&apos;s payment account runs on. Set by the platform owner; the
          organization does not see or choose a plan.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {isLoading && (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading…
          </div>
        )}

        {!isLoading && error && unavailable && (
          <p className="text-xs text-muted-foreground">Fee plan agreements are not available yet.</p>
        )}

        {!isLoading && error && !unavailable && (
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>{error instanceof FeePlanAgreementError ? error.message : "Couldn't load the fee plan."}</span>
            <Button size="sm" variant="outline" className="h-6 px-2 text-[11px]" onClick={() => { void refetch(); }} disabled={isFetching}>
              Retry
            </Button>
          </div>
        )}

        {status && !status.account_ready && (
          <p className="text-xs text-muted-foreground">
            No connected payment account yet for this organization. A fee plan can be agreed once it has one.
          </p>
        )}

        {status?.agreements.map((a) => (
          <div key={a.agreement_id ?? a.plan_id} className="space-y-1 rounded-md border border-border p-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium">{a.name ?? "Fee plan"}</span>
              {a.status && <Badge variant="outline" className="text-[10px]">{a.status}</Badge>}
              {a.accepted_on && (
                <span className="text-[11px] text-muted-foreground">
                  Agreed {new Date(a.accepted_on).toLocaleDateString()}
                </span>
              )}
            </div>
            {a.description && <p className="text-[11px] text-muted-foreground">{a.description}</p>}
            {planTerms(a) && <p className="text-[11px] text-muted-foreground">{planTerms(a)}</p>}
          </div>
        ))}

        {status?.account_ready && status.agreements.length > 0 && (
          <p className="text-[11px] text-muted-foreground">Replacing an agreement is not supported here.</p>
        )}

        {status?.account_ready && status.agreements.length === 0 && status.plans.length === 0 && (
          <p className="text-xs text-muted-foreground">No fee plans are offered for this organization yet.</p>
        )}

        {canCreate && status && (
          <div className="space-y-3">
            <p className="text-xs text-muted-foreground">No fee plan agreement yet. Choose the plan for this organization.</p>
            <RadioGroup value={planId} onValueChange={setPlanId} className="space-y-2">
              {status.plans.map((p) => (
                <Label
                  key={p.plan_id}
                  htmlFor={`fee-plan-${tenantId}-${p.plan_id}`}
                  className="flex cursor-pointer items-start gap-2 rounded-md border border-border p-2 font-normal"
                >
                  <RadioGroupItem id={`fee-plan-${tenantId}-${p.plan_id}`} value={p.plan_id} className="mt-0.5" />
                  <span className="space-y-0.5">
                    <span className="block text-xs font-medium">{p.name ?? "Fee plan"}</span>
                    {p.description && <span className="block text-[11px] text-muted-foreground">{p.description}</span>}
                    {planTerms(p) && <span className="block text-[11px] text-muted-foreground">{planTerms(p)}</span>}
                  </span>
                </Label>
              ))}
            </RadioGroup>

            <div className="flex items-start gap-2">
              <Checkbox
                id={`fee-plan-terms-${tenantId}`}
                checked={termsAcknowledged}
                onCheckedChange={(checked) => setTermsAcknowledged(checked === true)}
                className="mt-0.5"
              />
              <Label htmlFor={`fee-plan-terms-${tenantId}`} className="text-xs font-normal leading-snug">
                I confirm {tenantName} has accepted the terms of this fee plan. This is recorded with my
                name, and the agreement cannot be replaced here afterwards.
              </Label>
            </div>

            <Button
              size="sm"
              onClick={() => createMutation.mutate()}
              disabled={!createBody || createMutation.isPending}
            >
              {createMutation.isPending && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
              Create fee plan agreement
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
