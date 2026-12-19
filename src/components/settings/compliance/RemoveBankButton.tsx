import { useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { useStepUp } from "@/hooks/useStepUp";
import { useToast } from "@/hooks/use-toast";
import { invokeWithBankStepUp } from "@/lib/bankStepUp";
import { getFunctionErrorDetails } from "@/lib/edgeFunctionError";
import { MOOV_BANK_REMOVE_FUNCTION, buildRemoveBankBody } from "@/lib/payments/moovBankRemove";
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
} from "@/components/ui/alert-dialog";
import { Loader2, Trash2 } from "lucide-react";

interface Props {
  tenantId: string;
  paymentMethodId: string;
  last4: string | null;
  onRemoved: () => void | Promise<unknown>;
}

/**
 * Removes one of the tenant's own settlement banks that is not verified yet, so a bank entered with the wrong details can be
 * entered again (moov-bank-account-remove). The server refuses a verified bank; this button is only shown for unverified ones.
 * Same two-factor confirmation as adding a bank.
 */
export function RemoveBankButton({ tenantId, paymentMethodId, last4, onRemoved }: Props) {
  const { requireStepUp } = useStepUp();
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const label = `account ••${last4 ?? "????"}`;

  const remove = async () => {
    setBusy(true);
    try {
      const { data, error } = await invokeWithBankStepUp(
        () => supabase.functions.invoke(MOOV_BANK_REMOVE_FUNCTION, { body: buildRemoveBankBody(tenantId, paymentMethodId) }),
        requireStepUp,
        tenantId,
      );
      if (error) throw new Error((await getFunctionErrorDetails(error, "Couldn't remove the bank account")).message);
      const failed = data as { success?: unknown; message?: unknown; error?: unknown } | null;
      if (failed?.success === false) {
        throw new Error(typeof failed.message === "string" ? failed.message : String(failed.error ?? "Couldn't remove the bank account"));
      }
      setOpen(false);
      toast({ title: "Bank account removed", description: `The ${label} was removed. You can add the correct account now.` });
      await onRemoved();
    } catch (e) {
      toast({
        title: "We couldn't remove the bank account. Try again.",
        description: e instanceof Error ? e.message : "Something went wrong.",
        variant: "destructive",
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <AlertDialog open={open} onOpenChange={(next) => !busy && setOpen(next)}>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="h-7 px-2 text-[11px] text-muted-foreground hover:text-destructive"
        onClick={() => setOpen(true)}
        data-testid="remove-bank-account"
      >
        <Trash2 className="h-3.5 w-3.5 mr-1" /> Remove
      </Button>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove {label}?</AlertDialogTitle>
          <AlertDialogDescription>
            This bank account isn't verified, so no money has gone to it. It will be removed from your payment account and
            from this page, and you can add the correct account again. You may be asked for your authenticator code.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Keep it</AlertDialogCancel>
          <AlertDialogAction
            onClick={(event) => {
              event.preventDefault();
              void remove();
            }}
            disabled={busy}
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
          >
            {busy ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Trash2 className="h-4 w-4 mr-1" />}
            Remove bank account
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
