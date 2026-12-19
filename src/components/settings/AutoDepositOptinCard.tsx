import { useState } from "react";
import { Banknote, Loader2 } from "lucide-react";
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
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import { useAutoDepositOptin } from "@/hooks/useAutoDepositOptin";
import {
  AUTO_DEPOSIT_OPTIN_DESCRIPTION,
  AUTO_DEPOSIT_OPTIN_TITLE,
  autoDepositOptinTurnedOnLine,
} from "@/lib/autoDepositOptin";
import { SectionCard } from "./SectionCard";

/**
 * Settings card: a company's On/Off switch for automatic check deposits (SQL 195). Any member of
 * the company may use it (owner 2026-12-15). Turning it on asks for the member's authenticator
 * code; turning it off asks only "are you sure". Not shown where the server cannot serve it yet.
 */
export function AutoDepositOptinCard({ tenantId }: { tenantId: string }) {
  const { toast } = useToast();
  const { optin, setEnabled, unavailable } = useAutoDepositOptin(tenantId);
  const [confirmOff, setConfirmOff] = useState(false);

  if (unavailable) return null;

  const enabled = optin.data?.enabled === true;
  const busy = setEnabled.isPending;
  const turnedOn = autoDepositOptinTurnedOnLine(optin.data);

  const save = (next: boolean) => {
    setEnabled.mutate(next, {
      onSuccess: (saved) => {
        toast({
          title: saved.enabled ? "Automatic check deposits are on" : "Automatic check deposits are off",
        });
      },
      onError: (error) => {
        toast({
          title: next ? "We couldn't turn this on. Try again." : "We couldn't turn this off. Try again.",
          description: error instanceof Error ? error.message : String(error),
          variant: "destructive",
        });
      },
    });
  };

  return (
    <SectionCard
      title={AUTO_DEPOSIT_OPTIN_TITLE}
      icon={<Banknote className="h-4 w-4 text-primary" />}
      description={AUTO_DEPOSIT_OPTIN_DESCRIPTION}
    >
      {optin.isLoading ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading…
        </div>
      ) : optin.isError ? (
        <div className="flex items-center justify-between gap-3">
          <p className="text-sm text-destructive">
            {optin.error instanceof Error ? optin.error.message : "We could not load this. Try again."}
          </p>
          <Button variant="outline" size="sm" onClick={() => optin.refetch()}>Try again</Button>
        </div>
      ) : (
        <div className="space-y-2">
          <div className="flex items-center gap-3">
            <Switch
              id="auto-deposit-optin"
              checked={enabled}
              disabled={busy}
              onCheckedChange={(next) => (next ? save(true) : setConfirmOff(true))}
            />
            <Label htmlFor="auto-deposit-optin" className="text-sm font-medium">
              {enabled ? "On" : "Off"}
            </Label>
            {busy && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />}
          </div>
          {turnedOn && <p className="text-xs text-muted-foreground">{turnedOn}</p>}
          {!enabled && (
            <p className="text-xs text-muted-foreground">
              To turn this on, we will ask for the code from your authenticator app.
            </p>
          )}
        </div>
      )}

      <AlertDialog open={confirmOff} onOpenChange={setConfirmOff}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Turn off automatic check deposits?</AlertDialogTitle>
            <AlertDialogDescription>
              Checks will not be sent to the bank for you. You can turn this back on any time.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it on</AlertDialogCancel>
            <AlertDialogAction onClick={() => save(false)}>Turn off</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SectionCard>
  );
}
