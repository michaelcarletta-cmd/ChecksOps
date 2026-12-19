import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { CalendarCheck, Percent } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { queryKeys } from "@/lib/queryKeys";
import { formatIssueDateDisplay } from "@/lib/issueDate";
import type { LossDraftRecord } from "@/hooks/queries/useLossDraft";

/*
 * Monitored Claims (owner 2026-12-05; SQL 183 columns, SQL 185 grants):
 * - Inspection set: the date the lender inspection is set for.
 * - % complete: the share of the work done, 0 to 100, entered by a member of the tenant.
 *   The API stamps who set it and when, and refuses anyone who is not a member.
 * Both save through /data/write (loss_draft_tracking update).
 */

/** "" clears; otherwise a whole number 0..100, or null when the text is not one. */
function parseWorkCompletePct(text: string): number | "" | null {
  const trimmed = text.trim();
  if (trimmed === "") return "";
  if (!/^\d{1,3}$/.test(trimmed)) return null;
  const pct = Number(trimmed);
  return pct >= 0 && pct <= 100 ? pct : null;
}

interface Props {
  lossDraftId: string;
  draft: LossDraftRecord;
  /** A member of the loss draft's tenant: only members set % complete. */
  canSetProgress: boolean;
  disabled?: boolean;
  onChanged: () => void;
}

// inspection_date and work_complete_pct (SQL 183/185) are not in the generated Supabase types yet.
type LossDraftProgressUpdate = { inspection_date?: string | null; work_complete_pct?: number | null };
type LossDraftUpdater = {
  from: (table: "loss_draft_tracking") => {
    update: (values: LossDraftProgressUpdate) => {
      eq: (column: "id", value: string) => PromiseLike<{ error: { message?: string } | null }>;
    };
  };
};

export function InspectionProgressCard({ lossDraftId, draft, canSetProgress, disabled, onChanged }: Props) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [inspectionDate, setInspectionDate] = useState(draft.inspection_date ?? "");
  const [pctText, setPctText] = useState(draft.work_complete_pct == null ? "" : String(draft.work_complete_pct));
  const [saving, setSaving] = useState<"date" | "pct" | null>(null);

  useEffect(() => { setInspectionDate(draft.inspection_date ?? ""); }, [draft.inspection_date]);
  useEffect(() => {
    setPctText(draft.work_complete_pct == null ? "" : String(draft.work_complete_pct));
  }, [draft.work_complete_pct]);

  const save = async (kind: "date" | "pct", values: LossDraftProgressUpdate, title: string) => {
    setSaving(kind);
    try {
      const { error } = await (supabase as unknown as LossDraftUpdater)
        .from("loss_draft_tracking")
        .update(values)
        .eq("id", lossDraftId);
      if (error) {
        toast({ title: "We couldn't save the inspection details. Try again.", description: error.message || "The loss draft could not be updated.", variant: "destructive" });
        return;
      }
      toast({ title });
      qc.invalidateQueries({ queryKey: queryKeys.lossDraft.detail(lossDraftId) });
      qc.invalidateQueries({ queryKey: ["loss-draft-dashboard"] });
      onChanged();
    } finally {
      setSaving(null);
    }
  };

  const saveDate = () => {
    if (inspectionDate && !/^\d{4}-\d{2}-\d{2}$/.test(inspectionDate)) {
      toast({ title: "Enter a date", description: "Pick the inspection date from the calendar.", variant: "destructive" });
      return;
    }
    void save("date", { inspection_date: inspectionDate || null }, inspectionDate ? "Inspection date saved" : "Inspection date cleared");
  };

  const savePct = () => {
    const parsed = parseWorkCompletePct(pctText);
    if (parsed === null) {
      toast({ title: "Enter a percentage", description: "Use a whole number from 0 to 100.", variant: "destructive" });
      return;
    }
    void save("pct", { work_complete_pct: parsed === "" ? null : parsed }, parsed === "" ? "% complete cleared" : "% complete saved");
  };

  const dateChanged = (draft.inspection_date ?? "") !== inspectionDate;
  const savedPct = draft.work_complete_pct;
  const pctChanged = (savedPct == null ? "" : String(savedPct)) !== pctText.trim();

  return (
    <div className="rounded-lg border p-3 space-y-3" data-testid="loss-draft-inspection-progress">
      <p className="text-xs font-semibold">Inspection &amp; progress</p>

      <div className="space-y-1">
        <Label htmlFor="ld-inspection-date" className="text-[11px] flex items-center gap-1">
          <CalendarCheck className="h-3.5 w-3.5" /> Inspection set
        </Label>
        <div className="flex gap-2">
          <Input
            id="ld-inspection-date"
            type="date"
            className="h-8 text-xs"
            value={inspectionDate}
            disabled={disabled || saving !== null}
            onChange={(e) => setInspectionDate(e.target.value)}
          />
          <Button size="sm" className="h-8 text-xs" disabled={disabled || saving !== null || !dateChanged} onClick={saveDate}>
            {saving === "date" ? "Saving..." : "Save"}
          </Button>
        </div>
        {draft.inspection_date && (
          <p className="text-[10px] text-muted-foreground">Set for {formatIssueDateDisplay(draft.inspection_date)}</p>
        )}
      </div>

      <div className="space-y-1">
        <Label htmlFor="ld-work-complete" className="text-[11px] flex items-center gap-1">
          <Percent className="h-3.5 w-3.5" /> Work complete
        </Label>
        {savedPct != null && <Progress value={savedPct} className="h-1.5" aria-label={`${savedPct}% complete`} />}
        <div className="flex gap-2">
          <Input
            id="ld-work-complete"
            inputMode="numeric"
            placeholder="0 to 100"
            className="h-8 text-xs"
            value={pctText}
            disabled={disabled || !canSetProgress || saving !== null}
            onChange={(e) => setPctText(e.target.value)}
          />
          <Button
            size="sm"
            className="h-8 text-xs"
            disabled={disabled || !canSetProgress || saving !== null || !pctChanged}
            onClick={savePct}
          >
            {saving === "pct" ? "Saving..." : "Save"}
          </Button>
        </div>
        <p className="text-[10px] text-muted-foreground">
          {!canSetProgress
            ? "Only a member of this company can set % complete."
            : draft.work_complete_updated_at
              ? `Last updated ${new Date(draft.work_complete_updated_at).toLocaleDateString()}`
              : "Entered by your company."}
        </p>
      </div>
    </div>
  );
}
