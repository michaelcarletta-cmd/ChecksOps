import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Loader2, Trash2 } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useToast } from "@/hooks/use-toast";
import { isAwsStaging } from "@/lib/awsStaging";
import { cashJobDeleteSummary, deleteCashJob, type CashJobDeleteClient } from "@/lib/cashJobDelete";

/**
 * Delete this cash job (owner 2026-12-06, SQL 184): any member of the tenant may delete any cash job, whatever its
 * status or payments. The confirm step says what goes with it. AWS only.
 */
export function DeleteCashJobButton({
  job,
  onDeleted,
}: {
  job: {
    id: string;
    job_name?: string | null;
    cash_job_payments?: ReadonlyArray<{ amount?: number | string | null }> | null;
    cash_job_line_items?: ReadonlyArray<unknown> | null;
  };
  onDeleted: () => void;
}) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  if (!isAwsStaging()) return null;

  const name = job.job_name?.trim() || "this cash job";

  const confirm = async (event: React.MouseEvent) => {
    // Keep the dialog open until the delete answers.
    event.preventDefault();
    if (deleting) return;
    setDeleting(true);
    try {
      const { data, error } = await deleteCashJob(supabase as unknown as CashJobDeleteClient, true, job.id);
      if (error) {
        toast({ title: "We couldn't delete the cash job. Try again.", description: error.message || "Nothing was changed.", variant: "destructive" });
        return;
      }
      const unlinked = Number(data?.unlinked_checks) || 0;
      toast({
        title: "Cash job deleted",
        description: unlinked
          ? `${name} was deleted. ${unlinked} check${unlinked === 1 ? " was" : "s were"} kept and unlinked.`
          : `${name} was deleted.`,
      });
      qc.invalidateQueries({ queryKey: ["cash-jobs"] });
      qc.removeQueries({ queryKey: ["cash-job", job.id] });
      setOpen(false);
      onDeleted();
    } finally {
      setDeleting(false);
    }
  };

  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (!deleting) setOpen(next); }}>
      <AlertDialogTrigger asChild>
        <Button variant="outline" size="sm" className="h-8 text-xs text-destructive" data-testid="delete-cash-job">
          <Trash2 className="h-3.5 w-3.5 mr-1" />
          Delete
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {name}?</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-1 text-sm text-muted-foreground">
              {cashJobDeleteSummary(job).map((line) => <p key={line}>{line}</p>)}
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            disabled={deleting}
            onClick={confirm}
          >
            {deleting && <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" />}
            Delete cash job
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
