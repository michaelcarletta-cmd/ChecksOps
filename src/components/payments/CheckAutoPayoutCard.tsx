import { useState } from "react";
import { AlertTriangle, Loader2, Zap } from "lucide-react";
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
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useTenant } from "@/contexts/TenantContext";
import { useToast } from "@/hooks/use-toast";
import { useCheckAutoPayout } from "@/hooks/useCheckAutoPayout";
import { useCheckStakeholderList } from "@/hooks/useCheckStakeholderList";
import {
  CHECK_AUTO_PAYOUT_DESCRIPTION,
  CHECK_AUTO_PAYOUT_FEE_LINE,
  CHECK_AUTO_PAYOUT_OFF_LINE,
  CHECK_AUTO_PAYOUT_SWITCH_LABEL,
  CHECK_AUTO_PAYOUT_TITLE,
  checkAutoPayoutCanChange,
  checkAutoPayoutDollars,
  checkAutoPayoutShownShares,
  checkAutoPayoutStatusLine,
  checkAutoPayoutStopped,
  checkAutoPayoutTurnedOnLine,
  type CheckAutoPayoutShare,
} from "@/lib/checkAutoPayout";
import { useCheckStakeholderFees } from "@/lib/payments/stakeholderFees";
import { SHARES_OVER_CHECK_TITLE, shareCents, shareLabel } from "@/lib/payments/stakeholderShareTotals";

/**
 * Claim Ledger card: one check's On/Off switch for automatic payout (SQL 196). Each stakeholder is
 * listed with the share set on the check (a percent of the check or a flat amount) and the dollars
 * the server worked it out to; those are the amounts that are paid. Turning it on asks for the
 * member's authenticator code once; turning it off asks only "are you sure" (owner 2026-12-15).
 * Not shown where the server cannot serve it yet, or to someone outside the check's company.
 */
export function CheckAutoPayoutCard({ checkId }: { checkId: string }) {
  const { toast } = useToast();
  const { tenant } = useTenant();
  const { payout, setEnabled, unavailable, notAllowed } = useCheckAutoPayout(checkId);
  const { rows } = useCheckStakeholderList(checkId, tenant?.id);
  const fees = useCheckStakeholderFees(checkId);
  const [confirmOff, setConfirmOff] = useState(false);

  if (unavailable || notAllowed) return null;

  const data = payout.data;
  const enabled = data?.enabled === true;
  const busy = setEnabled.isPending;
  const canChange = checkAutoPayoutCanChange(data);
  const stopped = checkAutoPayoutStopped(data);
  const shares = checkAutoPayoutShownShares(data);
  const statusLine = checkAutoPayoutStatusLine(data) ?? CHECK_AUTO_PAYOUT_OFF_LINE;
  const turnedOn = checkAutoPayoutTurnedOnLine(data);
  const checkAmountCents = shares?.check_amount_cents ?? null;
  // The server says whether the shares as they stand now exceed the check.
  const overAllocated = data?.over_allocated === true || data?.status === "over_allocated";

  const nameOf = (share: CheckAutoPayoutShare): string => {
    const row = rows.find((r) =>
      (!!share.check_stakeholder_id && r.checkStakeholderId === share.check_stakeholder_id)
      || (!!share.stakeholder_account_id && r.stakeholderAccountId === share.stakeholder_account_id)
      || (!!share.partner_tenant_id && r.partnerTenantId === share.partner_tenant_id));
    return row?.name ?? "Payee";
  };
  // "10% of check" or "Flat $500.00", only when that share is what the server's amount came from.
  const labelOf = (share: CheckAutoPayoutShare): string | null => {
    const fee = share.check_stakeholder_id ? fees.byId.get(share.check_stakeholder_id) ?? null : null;
    if (!fee || checkAmountCents === null || shareCents(fee, checkAmountCents / 100) !== share.cents) return null;
    return shareLabel(fee);
  };

  const save = (next: boolean) => {
    setEnabled.mutate(next, {
      onSuccess: (saved) => {
        toast({ title: saved.enabled ? "Automatic payment is on" : "Automatic payment is off" });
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
    <Card data-testid="check-auto-payout-card">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm flex items-center gap-2">
          <Zap className="h-4 w-4 text-primary" />
          {CHECK_AUTO_PAYOUT_TITLE}
        </CardTitle>
        <CardDescription className="text-xs">{CHECK_AUTO_PAYOUT_DESCRIPTION}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {payout.isLoading ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading…
          </div>
        ) : payout.isError ? (
          <div className="flex items-center justify-between gap-3">
            <p className="text-sm text-destructive">
              {payout.error instanceof Error ? payout.error.message : "We could not load this. Try again."}
            </p>
            <Button variant="outline" size="sm" onClick={() => payout.refetch()}>Try again</Button>
          </div>
        ) : (
          <>
            <div className="flex items-start gap-3">
              <Switch
                id="check-auto-payout"
                className="mt-0.5 shrink-0"
                checked={enabled}
                disabled={busy || !canChange}
                onCheckedChange={(next) => (next ? save(true) : setConfirmOff(true))}
              />
              <Label htmlFor="check-auto-payout" className="text-sm font-medium leading-snug">
                {CHECK_AUTO_PAYOUT_SWITCH_LABEL}
              </Label>
              {busy && <Loader2 className="h-4 w-4 shrink-0 animate-spin text-muted-foreground" />}
            </div>

            <div className="space-y-1">
              <p
                className={`text-sm ${stopped ? "text-amber-600 dark:text-amber-400" : "text-foreground"}`}
                data-testid="check-auto-payout-status"
              >
                {statusLine}
              </p>
              {stopped && canChange && !overAllocated && (
                <Button size="sm" variant="outline" className="h-7 text-xs" disabled={busy} onClick={() => save(true)}>
                  Turn on again
                </Button>
              )}
              {turnedOn && <p className="text-xs text-muted-foreground">{turnedOn}</p>}
            </div>

            {overAllocated && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs text-amber-600 dark:text-amber-400"
              >
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <div>
                  <p className="font-medium">{SHARES_OVER_CHECK_TITLE}</p>
                  <p>
                    You can still deposit this check. It is not paid automatically until the shares are lowered in
                    Payees above.
                  </p>
                </div>
              </div>
            )}

            {shares && shares.stakeholders.length > 0 ? (
              <div className="rounded-md border text-xs">
                {shares.stakeholders.map((share, index) => {
                  const label = labelOf(share);
                  return (
                    <div
                      key={share.check_stakeholder_id ?? share.stakeholder_account_id ?? share.partner_tenant_id ?? index}
                      className="flex items-center justify-between gap-2 border-b px-2 py-1.5"
                    >
                      <span className="min-w-0">
                        <span className="block truncate font-medium">{nameOf(share)}</span>
                        <span className="block text-[11px] text-muted-foreground">
                          {share.cents > 0 ? label ?? "Share" : "No share set"}
                        </span>
                      </span>
                      <span className="shrink-0 tabular-nums font-medium">{checkAutoPayoutDollars(share.cents)}</span>
                    </div>
                  );
                })}
                <div className="flex items-center justify-between gap-2 px-2 py-1.5">
                  <span className="text-muted-foreground">
                    Total{checkAmountCents !== null ? ` of the ${checkAutoPayoutDollars(checkAmountCents)} check` : ""}
                  </span>
                  <span className={`shrink-0 tabular-nums font-semibold ${overAllocated ? "text-amber-600 dark:text-amber-400" : ""}`}>
                    {checkAutoPayoutDollars(shares.total_cents)}
                  </span>
                </div>
              </div>
            ) : (
              <p className="rounded-md border border-dashed p-2 text-center text-xs text-muted-foreground">
                No payees on this check yet. Add them in Payees above and set each share.
              </p>
            )}

            <p className="text-xs text-muted-foreground">{CHECK_AUTO_PAYOUT_FEE_LINE}</p>
            {!enabled && canChange && (
              <p className="text-xs text-muted-foreground">
                To turn this on, we will ask for the code from your authenticator app.
              </p>
            )}
          </>
        )}
      </CardContent>

      <AlertDialog open={confirmOff} onOpenChange={setConfirmOff}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Turn off automatic payment?</AlertDialogTitle>
            <AlertDialogDescription>
              Payees will not be paid automatically from this check. You can turn this back on any time before the
              check clears.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it on</AlertDialogCancel>
            <AlertDialogAction onClick={() => save(false)}>Turn off</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
