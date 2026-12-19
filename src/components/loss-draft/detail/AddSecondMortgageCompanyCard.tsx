import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Building2, Check, Eye, EyeOff, Loader2, Plus } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/useAuth";
import { isAwsStaging } from "@/lib/awsStaging";
import { cn } from "@/lib/utils";
import { choiceButtonClass } from "@/lib/ui/choiceButton";
import {
  LOSS_DRAFT_LOAN_NUMBER_MAX,
  LOSS_DRAFT_SERVICER_MAX,
  addSecondLossDraft,
  type MortgageDeskWriteClient,
} from "@/lib/mortgageDeskWrites";
import {
  saveLossDraftMonitoringType,
  type LossDraftMonitoringType,
  type LossDraftRpcClient,
} from "@/lib/lossDraftActions";

/**
 * A check made out to two mortgage companies (owner 2026-12-07, SQL 186): from the check's 1st loss draft the
 * tenant adds the 2nd mortgage company, with its loan number and its own Monitored / Not Monitored choice. The
 * 2nd gets a loss draft of its own (2 of 2), which the Mortgage Desk agent sees and works on its own.
 *
 * The server (aws_add_second_loss_draft) checks membership and takes the check and tenant from the 1st loss
 * draft. The 2nd starts Monitored (the column's default); Not Monitored is then saved through
 * set_monitoring_type, the path every loss draft uses. AWS only.
 */
export function AddSecondMortgageCompanyCard({
  lossDraftId,
  firstMortgageServicer,
  suggestedMortgageServicer,
  onAdded,
}: {
  lossDraftId: string;
  firstMortgageServicer: string | null;
  /** The check's other mortgage company (saved by the upload form as a mortgage_company payee), filled in on open. */
  suggestedMortgageServicer?: string | null;
  /** Called with the 2nd loss draft's id once it is saved. */
  onAdded: (secondLossDraftId: string | null) => void;
}) {
  const { toast } = useToast();
  const { user } = useAuth();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [servicer, setServicer] = useState("");
  const [loanNumber, setLoanNumber] = useState("");
  const [monitoring, setMonitoring] = useState<LossDraftMonitoringType>("monitored");
  const [saving, setSaving] = useState(false);

  const aws = isAwsStaging();
  const trimmed = servicer.trim();
  const canSave = !!trimmed && trimmed.length <= LOSS_DRAFT_SERVICER_MAX
    && loanNumber.trim().length <= LOSS_DRAFT_LOAN_NUMBER_MAX && !saving;

  const reset = () => {
    setServicer("");
    setLoanNumber("");
    setMonitoring("monitored");
  };

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    try {
      const { data, error } = await addSecondLossDraft(
        supabase as unknown as Pick<MortgageDeskWriteClient, "rpc">,
        aws,
        { firstLossDraftId: lossDraftId, mortgageServicer: trimmed, loanNumber },
      );
      if (error) {
        toast({ title: "We couldn't add the 2nd mortgage company. Try again.", description: error.message || "Nothing was saved.", variant: "destructive" });
        return;
      }
      const secondId = data?.second_loss_draft_id ?? null;
      let monitoringSaved = true;
      if (secondId && monitoring === "not_monitored") {
        const saved = await saveLossDraftMonitoringType({
          client: supabase as unknown as LossDraftRpcClient,
          // The outcome is reported once, below.
          toast: () => {},
          lossDraftId: secondId,
          actorId: user?.id ?? null,
          current: "monitored",
          next: "not_monitored",
        });
        monitoringSaved = saved === "not_monitored";
      }
      qc.invalidateQueries({ queryKey: ["related-loss-drafts"] });
      qc.invalidateQueries({ queryKey: ["loss-draft-dashboard"] });
      qc.invalidateQueries({ queryKey: ["claim-loss-draft-workflow"] });
      qc.invalidateQueries({ queryKey: ["claim-loss-drafts"] });
      if (monitoringSaved) {
        toast({
          title: "2nd mortgage company added",
          description: `${trimmed} has its own loss draft (${monitoring === "monitored" ? "Monitored" : "Not Monitored"}), 2 of 2 on this check.`,
        });
      } else {
        toast({
          title: "2nd mortgage company added as Monitored",
          description: `Not Monitored was not saved. Open ${trimmed}'s loss draft and choose Not Monitored there.`,
          variant: "destructive",
        });
      }
      reset();
      setOpen(false);
      onAdded(secondId);
    } finally {
      setSaving(false);
    }
  };

  if (!aws) return null;

  if (!open) {
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="mt-2 h-7 text-xs"
        onClick={() => {
          if (!servicer.trim() && suggestedMortgageServicer) setServicer(suggestedMortgageServicer);
          setOpen(true);
        }}
      >
        <Plus className="h-3 w-3 mr-1" />
        {suggestedMortgageServicer ? `Add 2nd mortgage company: ${suggestedMortgageServicer}` : "Add 2nd mortgage company"}
      </Button>
    );
  }

  return (
    <div className="mt-2 space-y-2 rounded-md border bg-muted/20 p-3" data-testid="add-second-mortgage-company">
      <div className="flex items-center gap-2">
        <Building2 className="h-4 w-4 text-amber-400" />
        <span className="text-xs font-medium">2nd mortgage company on this check</span>
      </div>
      <p className="text-[11px] text-muted-foreground">
        It gets its own loss draft for the Mortgage Desk agent
        {firstMortgageServicer ? `, sent after ${firstMortgageServicer} endorses and returns the check` : ""}.
      </p>
      <div className="space-y-1">
        <Label htmlFor="second-mortgage-servicer" className="text-xs">Mortgage company name</Label>
        <Input
          id="second-mortgage-servicer"
          placeholder="2nd mortgage company (as listed on check)"
          value={servicer}
          maxLength={LOSS_DRAFT_SERVICER_MAX}
          onChange={(e) => setServicer(e.target.value)}
          className="h-8 text-xs"
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor="second-mortgage-loan" className="text-xs">Loan number (optional)</Label>
        <Input
          id="second-mortgage-loan"
          value={loanNumber}
          maxLength={LOSS_DRAFT_LOAN_NUMBER_MAX}
          onChange={(e) => setLoanNumber(e.target.value)}
          className="h-8 text-xs"
        />
      </div>
      <div className="flex items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={cn("flex-1 text-xs", choiceButtonClass(monitoring === "monitored"))}
          aria-pressed={monitoring === "monitored"}
          disabled={saving}
          onClick={() => setMonitoring("monitored")}
        >
          {monitoring === "monitored" ? <Check className="h-3.5 w-3.5 mr-1" /> : <Eye className="h-3.5 w-3.5 mr-1" />}
          Monitored
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={cn("flex-1 text-xs", choiceButtonClass(monitoring === "not_monitored"))}
          aria-pressed={monitoring === "not_monitored"}
          disabled={saving}
          onClick={() => setMonitoring("not_monitored")}
        >
          {monitoring === "not_monitored" ? <Check className="h-3.5 w-3.5 mr-1" /> : <EyeOff className="h-3.5 w-3.5 mr-1" />}
          Not Monitored
        </Button>
      </div>
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-7 text-xs"
          disabled={saving}
          onClick={() => { reset(); setOpen(false); }}
        >
          Cancel
        </Button>
        <Button type="button" size="sm" className="h-7 text-xs" disabled={!canSave} onClick={save}>
          {saving && <Loader2 className="h-3 w-3 mr-1 animate-spin" />}
          Add 2nd mortgage company
        </Button>
      </div>
    </div>
  );
}
