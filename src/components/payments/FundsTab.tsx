import { useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useTenant } from "@/contexts/TenantContext";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DollarSign, ArrowDownCircle, Send, CheckCircle2, AlertCircle, Clock, FileCheck, X, Home } from "lucide-react";
import { format } from "date-fns";
import { DisbursementConsole } from "@/components/disbursement/DisbursementConsole";
import { InlineErrorBoundary } from "@/components/InlineErrorBoundary";
import { SendHomeownerBankLinkDialog } from "@/components/disbursement/SendHomeownerBankLinkDialog";
import { SendCheckTrackingLinkButton } from "@/components/homeowner-ledger/SendCheckTrackingLinkButton";
import { PartnerSendPanel } from "@/components/payments/PartnerSendPanel";

import { useState, useEffect, useRef } from "react";
import { toast } from "@/hooks/use-toast";
import { incomingSplitsForCheck } from "@/lib/fundsReceived";
import {
  ExternalDisbursementError,
  dollarsToCents,
  newExternalDisbursementKey,
  recordExternalDisbursement,
} from "@/lib/payments/externalDisbursement";
import { homeownerBankLinkQueryKey } from "@/lib/homeownerBankLink";
import {
  CHECK_SEND_LEG_COLUMNS,
  CHECK_SEND_LEG_ROLES,
  releasedSendCents,
  releasedSendRows,
  type CheckSendLeg,
} from "@/lib/payments/checkReleased";
import { fetchOrganizationNames } from "@/lib/payments/transferFinanceRows";


interface Props {
  checkIntakeItemId: string;
  checkNumber?: string;
  carrierName?: string;
  claimId?: string | null;
  detectedClaimNumber?: string | null;
  payoutEnabled?: boolean;
  readOnly?: boolean;
}

const STATUS_CONFIG: Record<string, { label: string; icon: any; className: string }> = {
  pending: { label: "Pending", icon: Clock, className: "text-amber-600 border-amber-500/30 bg-amber-500/10" },
  submitted: { label: "In Transit", icon: Send, className: "text-blue-600 border-blue-500/30 bg-blue-500/10" },
  settled: { label: "Settled", icon: CheckCircle2, className: "text-emerald-600 border-emerald-500/30 bg-emerald-500/10" },
  returned: { label: "Returned", icon: AlertCircle, className: "text-red-600 border-red-500/30 bg-red-500/10" },
  failed: { label: "Failed", icon: AlertCircle, className: "text-red-600 border-red-500/30 bg-red-500/10" },
};

type DisburseMode = null | "platform" | "external";

const toCents = (value: number) => Math.round((Number(value) || 0) * 100) / 100;

export function FundsTab({ checkIntakeItemId, checkNumber, carrierName, claimId, detectedClaimNumber, payoutEnabled = true, readOnly = false }: Props) {
  const { tenant } = useTenant();
  const qc = useQueryClient();
  const [disburseMode, setDisburseMode] = useState<DisburseMode>(null);
  const [homeownerLinkOpen, setHomeownerLinkOpen] = useState(false);
  const [resending, setResending] = useState(false);

  // Existing homeowner bank link for this check (if any), so we can
  // offer a Resend button instead of forcing another Send flow when a link
  // was already sent but the homeowner hasn't finished verifying.
  const { data: existingHomeownerLink, refetch: refetchHomeownerLink } = useQuery({
    queryKey: homeownerBankLinkQueryKey(checkIntakeItemId),
    enabled: !!checkIntakeItemId,
    queryFn: async () => {
      const { data, error } = await (supabase as any)
        .from("homeowner_bank_link_tokens")
        .select("id, homeowner_name, homeowner_email, status, expires_at, stakeholder_account_id, created_at")
        .eq("check_intake_item_id", checkIntakeItemId)
        .not("status", "in", "(revoked,completed)")
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      return data;
    },
  });

  const handleResendHomeownerLink = async () => {
    if (!existingHomeownerLink?.stakeholder_account_id) return;
    setResending(true);
    try {
      const { data, error } = await supabase.functions.invoke("stakeholder-resend-verification", {
        body: {
          stakeholder_account_id: existingHomeownerLink.stakeholder_account_id,
          recipient_email: existingHomeownerLink.homeowner_email,
        },
      });
      const errMsg = error?.message ?? (data as any)?.error;
      if (errMsg) {
        toast({ title: "Couldn't resend link", description: errMsg, variant: "destructive" });
      } else {
        toast({ title: "Payment link resent", description: `Sent to ${existingHomeownerLink.homeowner_email}` });
        refetchHomeownerLink();
      }
    } finally {
      setResending(false);
    }
  };

  const { data: incomingPayments = [], isLoading } = useQuery({
    queryKey: ["incoming-payments", checkIntakeItemId, tenant?.id],
    enabled: !!checkIntakeItemId && !!tenant?.id,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("claim_check_payments")
        .select(`*, auth_code, sender:sender_tenant_id (id, name)`)
        .eq("check_intake_item_id", checkIntakeItemId)
        .eq("recipient_tenant_id", tenant!.id)
        .order("created_at", { ascending: false });
      if (error) throw error;
      return data ?? [];
    },
  });

  // Payments this tenant RECEIVED on this check that were recorded by the
  // sender as a disbursement (external check, Moov, ACH — any method). These
  // roll into the same Received totals; there is no separate external lane.
  // Use the recipient-safe RPC so a partner can see authorized incoming
  // rows without a SELECT on the owner's disbursement tables.
  const { data: incomingSplits = [] } = useQuery({
    queryKey: ["incoming-splits", checkIntakeItemId, tenant?.id],
    enabled: !!checkIntakeItemId && !!tenant?.id,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("get_tenant_funds_received" as any, {
        _tenant_id: tenant!.id,
      });
      if (error) throw error;
      return incomingSplitsForCheck(data, checkIntakeItemId);
    },
  });

  // The check amount
  const { data: intakeItem } = useQuery({
    queryKey: ["intake-pa-fee", checkIntakeItemId],
    enabled: !!checkIntakeItemId,
    queryFn: async () => {
      const { data, error } = await (supabase as any)
        .from("check_intake_items")
        .select("id, amount")
        .eq("id", checkIntakeItemId)
        .maybeSingle();
      if (error) throw error;
      return data;
    },
  });

  const { data: outgoingBatches = [] } = useQuery({
    queryKey: ["funds-tab-disbursements", checkIntakeItemId, tenant?.id],
    enabled: !!checkIntakeItemId && !!tenant?.id,
    queryFn: async () => {
      const { data, error } = await (supabase as any)
        .from("disbursement_batches")
        .select(`id, created_at, status, disbursement_splits(id, amount, status, return_code, created_at, method, external_check_number, recipient_name, external_notes, stakeholder_accounts(nickname))`)
        .eq("check_intake_item_id", checkIntakeItemId)
        .eq("tenant_id", tenant!.id)
        .order("created_at", { ascending: false });
      if (error) throw error;
      return data ?? [];
    },
  });

  // ChecksOps sends from this check (wallet or bank). A send writes payment_transfers legs and no
  // disbursement_splits row, so without this read a check paid out by a send showed $0 disbursed.
  // This organization's own legs only: a partner's onward sends from a shared check are not ours.
  const { data: sendLegs = [] } = useQuery({
    queryKey: ["funds-tab-sends", checkIntakeItemId, tenant?.id],
    enabled: !!checkIntakeItemId && !!tenant?.id,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("payment_transfers")
        .select(CHECK_SEND_LEG_COLUMNS)
        .eq("check_id", checkIntakeItemId)
        .eq("tenant_id", tenant!.id)
        .in("leg_role", [...CHECK_SEND_LEG_ROLES])
        .order("created_at", { ascending: false });
      if (error) throw error;
      return (data ?? []) as unknown as CheckSendLeg[];
    },
  });

  // Names of the organizations those sends went to (the leg's recorded name is the fallback).
  const sendOrganizationIds = [...new Set(sendLegs.map((leg) => leg.destination_tenant_id).filter(Boolean) as string[])].sort();
  const { data: sendOrganizationNames } = useQuery({
    queryKey: ["funds-tab-send-organizations", sendOrganizationIds.join(",")],
    enabled: sendOrganizationIds.length > 0,
    queryFn: () => fetchOrganizationNames(supabase, sendOrganizationIds),
  });

  // Recurring recipients — distinct external recipients this tenant has paid before
  const { data: recurringRecipients = [] } = useQuery({
    queryKey: ["recurring-recipients", tenant?.id],
    enabled: !!tenant?.id,
    queryFn: async () => {
      const { data, error } = await (supabase as any)
        .from("disbursement_splits")
        .select("recipient_name, recipient_type, created_at")
        .eq("tenant_id", tenant!.id)
        .eq("method", "external_check")
        .not("recipient_name", "is", null)
        .order("created_at", { ascending: false })
        .limit(500);
      if (error) throw error;
      const seen = new Map<string, { name: string; type: string; count: number }>();
      for (const r of (data ?? []) as any[]) {
        const name = String(r.recipient_name ?? "").trim();
        if (!name) continue;
        const type = r.recipient_type ?? "other";
        const key = `${type}|${name.toLowerCase()}`;
        const existing = seen.get(key);
        if (existing) existing.count += 1;
        else seen.set(key, { name, type, count: 1 });
      }
      return Array.from(seen.values()).sort((a, b) => b.count - a.count);
    },
  });



  const outgoingSplits = outgoingBatches.flatMap((b: any) =>
    (b.disbursement_splits ?? []).map((s: any) => ({ ...s, batch_id: b.id }))
  );
  // Released from this check: recorded disbursements (splits) plus ChecksOps sends, as the server
  // counts them (SQL 150).
  const sentRows = releasedSendRows(sendLegs, sendOrganizationNames);
  const totalSent = releasedSendCents(sendLegs) / 100;
  const totalDisbursed = toCents(outgoingSplits
    .filter((s: any) => s.status !== "failed" && s.status !== "cancelled" && s.status !== "returned")
    .reduce((sum: number, s: any) => sum + toCents(Number(s.amount || 0)), 0) + totalSent);

  const receivedFromPayments = toCents(
    incomingPayments
      .filter((p: any) => p.status === "settled")
      .reduce((sum: number, p: any) => sum + Number(p.payment_amount), 0)
    + (incomingSplits as any[])
      .filter((s: any) => s.status === "settled")
      .reduce((sum: number, s: any) => sum + Number(s.amount || 0), 0)
  );

  // Owner fallback: when there are no incoming PA→contractor payments, the
  // check amount itself represents the funds available on this check.
  // Partner/read-only view uses only RPC-authorized incoming rows so an
  // unrelated owner split is not presented as Funds Received.
  const totalReceived = receivedFromPayments > 0
    ? receivedFromPayments
    : (readOnly ? 0 : Number(intakeItem?.amount || 0));

  useEffect(() => {
    if (!payoutEnabled && disburseMode === "platform") {
      setDisburseMode(null);
    }
  }, [payoutEnabled, disburseMode]);

  // Nothing is held back from the check: what was received less what was disbursed (as SQL 150 does for
  // a payment made outside ChecksOps).
  const availableForDisbursement = Math.max(0, toCents(toCents(totalReceived) - totalDisbursed));
  const availableForExternal = availableForDisbursement;

  // External check form
  const [extRecipient, setExtRecipient] = useState("");
  const [extRecipientType, setExtRecipientType] = useState<string>("vendor");
  const [extCheckNum, setExtCheckNum] = useState("");
  const [extAmount, setExtAmount] = useState("");
  // What is being typed in "% of check"; the dollar amount is what is recorded.
  const [extPct, setExtPct] = useState<string | null>(null);
  const extPctToDollars = (pct: string) => {
    const n = parseFloat(pct);
    if (isNaN(n) || n <= 0 || !(totalReceived > 0)) return "";
    return toCents((n / 100) * totalReceived).toFixed(2);
  };
  const extPctValue = (() => {
    if (extPct !== null && extPctToDollars(extPct) === extAmount) return extPct;
    const n = parseFloat(extAmount);
    if (isNaN(n) || n <= 0 || !(totalReceived > 0)) return "";
    return String(Math.round((n / totalReceived) * 10000) / 100);
  })();
  const [extNotes, setExtNotes] = useState("");
  const [extSaving, setExtSaving] = useState(false);

  // One key per payment being recorded: a double click or a retry after an unclear answer reuses it,
  // so the server records the payment once.
  const pendingExternal = useRef<{ signature: string; key: string } | null>(null);

  const recordExternal = async () => {
    if (readOnly || extSaving) return;
    const amountCents = dollarsToCents(extAmount);
    const amt = amountCents / 100;
    if (!extRecipient.trim() || !extCheckNum.trim() || !amountCents || amountCents <= 0) {
      return toast({ title: "Fill recipient, check #, and amount", variant: "destructive" });
    }
    if (amt > availableForExternal + 0.005) {
      return toast({ title: "Amount exceeds available funds", variant: "destructive" });
    }
    const payment = {
      amount_cents: amountCents,
      recipient_name: extRecipient.trim(),
      recipient_type: extRecipientType,
      external_check_number: extCheckNum.trim(),
      memo: extNotes.trim() || null,
    };
    const signature = JSON.stringify([checkIntakeItemId, payment]);
    if (pendingExternal.current?.signature !== signature) {
      pendingExternal.current = { signature, key: newExternalDisbursementKey() };
    }
    setExtSaving(true);
    try {
      // Recorded by the server in one transaction; nothing is sent to the payment provider.
      const result = await recordExternalDisbursement({
        tenantId: tenant!.id,
        checkId: checkIntakeItemId,
        payments: [payment],
        idempotencyKey: pendingExternal.current.key,
      });
      pendingExternal.current = null;
      const remaining = Math.max(0, result.remaining_cents / 100);
      toast({
        title: "External disbursement recorded",
        description: remaining > 0.005
          ? `$${remaining.toLocaleString("en-US", { minimumFractionDigits: 2 })} remaining — record another to zero out.`
          : "This check is fully disbursed.",
      });
      setExtRecipient(""); setExtRecipientType("vendor"); setExtCheckNum(""); setExtAmount(""); setExtNotes("");
      // Keep the form open when funds remain so the tenant can immediately record the next payment.
      if (remaining <= 0.005) setDisburseMode(null);
      qc.invalidateQueries({ queryKey: ["funds-tab-disbursements", checkIntakeItemId, tenant?.id] });
      qc.invalidateQueries({ queryKey: ["recurring-recipients", tenant?.id] });
      qc.invalidateQueries({ queryKey: ["disbursement-batch-history"] });
    } catch (e: any) {
      // A final answer from the server starts a new payment next time; an unclear one keeps the key.
      if (e instanceof ExternalDisbursementError && e.code) pendingExternal.current = null;
      toast({ title: "Couldn't record external disbursement", description: e.message, variant: "destructive" });
    } finally {
      setExtSaving(false);
    }
  };

  if (isLoading) return <div className="text-sm text-muted-foreground p-4">Loading funds...</div>;

  const noIncoming = incomingPayments.length === 0;

  return (
    <div className="space-y-4 p-1">
      {/* Ledger */}
      {totalReceived > 0 && !readOnly && (
        <Card>
          <CardContent className="pt-3 pb-3 space-y-3">
            <div className="space-y-1 text-xs">
              <div className="flex justify-between"><span className="text-muted-foreground">Funds received</span><span>${totalReceived.toLocaleString("en-US", { minimumFractionDigits: 2 })}</span></div>
              <div className="flex justify-between"><span className="text-muted-foreground">Released</span><span className="text-blue-600">− ${totalDisbursed.toLocaleString("en-US", { minimumFractionDigits: 2 })}</span></div>
              {/* What is left on the check is this organization's profit on it; every later release
                  from the check lowers it (owner, 2026-11-29). */}
              <div className="border-t pt-1 flex justify-between text-sm font-medium">
                <span>
                  Profit so far
                  <span className="ml-1 text-xs font-normal text-muted-foreground">
                    ({((availableForDisbursement / totalReceived) * 100).toFixed(1)}%)
                  </span>
                </span>
                <span className="text-emerald-600">${availableForDisbursement.toLocaleString("en-US", { minimumFractionDigits: 2 })}</span>
              </div>
              <p className="text-[11px] text-muted-foreground">Funds received less everything released from this check. It is also what can still be released.</p>
            </div>

            {(sentRows.length > 0 || outgoingSplits.length > 0) && (
              <div className="border-t pt-2 space-y-1">
                <p className="text-[11px] font-medium text-muted-foreground">Released to</p>
                {sentRows.map((row) => (
                  <div key={row.key} className="flex items-center justify-between text-[11px]">
                    <span className="truncate text-muted-foreground">
                      {row.recipientName}
                      <span className="ml-1 text-muted-foreground/70">· {row.methodLabel}</span>
                      {row.at && <span className="ml-1 text-muted-foreground/70">· {format(new Date(row.at), "MMM d")}</span>}
                    </span>
                    <div className="flex items-center gap-1.5 flex-shrink-0">
                      <span>${(row.amountCents / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })}</span>
                      <Badge variant="outline" className={`text-[9px] ${
                        row.settled ? "text-emerald-600 border-emerald-500/30 bg-emerald-500/10" : "text-blue-600 border-blue-500/30 bg-blue-500/10"
                      }`}>
                        {row.settled ? "settled" : "in transit"}
                      </Badge>
                    </div>
                  </div>
                ))}
                {outgoingSplits.map((s: any) => (
                  <div key={s.id} className="flex items-center justify-between text-[11px]">
                    <span className="truncate text-muted-foreground">
                      {s.recipient_name ?? s.stakeholder_accounts?.nickname ?? "—"}
                      {s.external_check_number && <span className="ml-1 font-mono">· Ck #{s.external_check_number}</span>}
                      {s.created_at && <span className="ml-1 text-muted-foreground/70">· {format(new Date(s.created_at), "MMM d")}</span>}
                    </span>
                    <div className="flex items-center gap-1.5 flex-shrink-0">
                      <span>${Number(s.amount).toLocaleString("en-US", { minimumFractionDigits: 2 })}</span>
                      <Badge variant="outline" className={`text-[9px] ${
                        s.status === "settled" ? "text-emerald-600 border-emerald-500/30 bg-emerald-500/10" :
                        s.status === "returned" || s.status === "failed" ? "text-red-600 border-red-500/30 bg-red-500/10" :
                        s.status === "submitted" ? "text-blue-600 border-blue-500/30 bg-blue-500/10" :
                        "text-muted-foreground"
                      }`}>
                        {s.method === "external_check" ? "external" : s.status}
                      </Badge>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      )}




      {/* Homeowner links */}

      {!readOnly && <div className="space-y-2">
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" className="h-8 text-xs" onClick={() => setHomeownerLinkOpen(true)}>
            <Home className="h-3.5 w-3.5 mr-1.5" />
            Send Homeowner Payment Link
          </Button>
          {existingHomeownerLink && (
            <Button
              variant="outline"
              size="sm"
              className="h-8 text-xs"
              disabled={resending}
              onClick={handleResendHomeownerLink}
              title={`Rotates the link and re-emails ${existingHomeownerLink.homeowner_email}`}
            >
              <Send className="h-3.5 w-3.5 mr-1.5" />
              {resending ? "Resending…" : "Resend Payment Link"}
            </Button>
          )}
          <SendCheckTrackingLinkButton
            claimId={claimId ?? null}
            checkIntakeItemId={checkIntakeItemId}
            tenantId={tenant?.id ?? null}
            size="sm"
            variant="outline"
            className="h-8 text-xs"
            label="Send Homeowner Tracking Link"
          />
        </div>
        {existingHomeownerLink && (
          <p className="text-[10px] text-muted-foreground">
            Payment link already sent to {existingHomeownerLink.homeowner_email}. Resending rotates the URL and extends it another 30 days.
          </p>
        )}
        <p className="text-[10px] text-muted-foreground">
          Payment link: homeowner verifies their bank account. Tracking link: homeowner sees the full timeline for every check on this claim. Tracking is available before deposit and does not require bank verification; it stays disabled only until this check is linked to a claim.
        </p>
      </div>}

      {!readOnly && (
      <SendHomeownerBankLinkDialog
        open={homeownerLinkOpen}
        onOpenChange={setHomeownerLinkOpen}
        checkIntakeItemId={checkIntakeItemId}
        claimId={claimId ?? null}
      />
      )}

      {/* A check shared with this organization: send onward from what it received on it (partnerSend.ts). */}
      {readOnly && (
        <InlineErrorBoundary label="Send from this check">
          <PartnerSendPanel
            checkIntakeItemId={checkIntakeItemId}
            checkNumber={checkNumber}
            settledRecordedCents={Math.round(receivedFromPayments * 100)}
          />
        </InlineErrorBoundary>
      )}

      {/* Disburse buttons */}
      {!readOnly && (availableForDisbursement > 0 || availableForExternal > 0) && disburseMode === null && (
        <div className="space-y-2">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <Button
              className="w-full h-auto min-h-11 whitespace-normal break-words text-center text-sm px-3 py-2 leading-tight"
              onClick={() => setDisburseMode("platform")}
              disabled={!payoutEnabled}
            >
              <DollarSign className="h-4 w-4 mr-1.5 shrink-0" />
              <span className="min-w-0">Disburse to Stakeholders</span>
            </Button>
            <Button
              variant="outline"
              className="w-full h-auto min-h-11 whitespace-normal break-words text-center text-sm px-3 py-2 leading-tight"
              onClick={() => setDisburseMode("external")}
            >
              <FileCheck className="h-4 w-4 mr-1.5 shrink-0" />
              <span className="min-w-0">Disburse Outside ChecksOps</span>
            </Button>
          </div>
          {!payoutEnabled && (
            <p className="text-[10px] text-muted-foreground">
              Disbursement becomes available once this check is marked deposited.
            </p>
          )}
        </div>
      )}

      {!readOnly && disburseMode === "platform" && (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <p className="text-xs font-medium text-muted-foreground tracking-wider">Disbursement</p>
            <Button variant="ghost" size="sm" className="h-6 text-xs" onClick={() => setDisburseMode(null)}>
              <X className="h-3 w-3 mr-1" />Cancel
            </Button>
          </div>
          <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-[11px] text-emerald-700 dark:text-emerald-300">
            Remaining to zero out: <span className="font-semibold">${availableForDisbursement.toLocaleString("en-US", { minimumFractionDigits: 2 })}</span>
          </div>
          <InlineErrorBoundary label="Disbursement console">
            <DisbursementConsole
              checkIntakeItemId={checkIntakeItemId}
              checkAmount={totalReceived}
              checkNumber={checkNumber}
              carrierName={carrierName}
              onComplete={() => {
                // Refresh disbursement totals then decide whether to keep the console open for the remainder.
                qc.invalidateQueries({ queryKey: ["funds-tab-sends", checkIntakeItemId, tenant?.id] });
                qc.invalidateQueries({ queryKey: ["funds-tab-disbursements", checkIntakeItemId, tenant?.id] }).then(() => {
                  // Give the query a tick to settle before deciding — if funds remain the console re-renders with the new remainder.
                  setTimeout(() => {
                    if (availableForDisbursement <= 0.005) setDisburseMode(null);
                  }, 300);
                });
              }}
            />
          </InlineErrorBoundary>
        </div>
      )}

      {!readOnly && disburseMode === "external" && (
        <Card>
          <CardContent className="pt-3 pb-3 space-y-3">
            <div className="flex items-center justify-between">
              <p className="text-xs font-medium text-muted-foreground tracking-wider">Record External Payment</p>
              <Button variant="ghost" size="sm" className="h-6 text-xs" onClick={() => setDisburseMode(null)}>
                <X className="h-3 w-3 mr-1" />Cancel
              </Button>
            </div>
            <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-[11px] text-emerald-700 dark:text-emerald-300">
              Remaining to zero out: <span className="font-semibold">${availableForExternal.toLocaleString("en-US", { minimumFractionDigits: 2 })}</span>
            </div>

            <div className="space-y-2">
              {recurringRecipients.length > 0 && (
                <div>
                  <Label className="text-[11px]">Recurring recipient (optional)</Label>
                  <Select
                    value=""
                    onValueChange={(v) => {
                      const pick = recurringRecipients.find((r: any) => `${r.type}|${r.name}` === v);
                      if (pick) {
                        setExtRecipient(pick.name);
                        setExtRecipientType(pick.type);
                      }
                    }}
                  >
                    <SelectTrigger className="h-8 text-sm">
                      <SelectValue placeholder="Pick a past recipient..." />
                    </SelectTrigger>
                    <SelectContent>
                      {recurringRecipients.map((r: any) => (
                        <SelectItem key={`${r.type}|${r.name}`} value={`${r.type}|${r.name}`} className="text-xs">
                          {r.name} <span className="text-muted-foreground">· {r.type} · {r.count}×</span>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}

              <div className="grid grid-cols-[1fr_140px] gap-2">
                <div>
                  <Label className="text-[11px]">Recipient</Label>
                  <Input className="h-8 text-sm" placeholder="e.g. ABC Roofing" value={extRecipient} onChange={(e) => setExtRecipient(e.target.value)} />
                </div>
                <div>
                  <Label className="text-[11px]">Type</Label>
                  <select
                    className="h-8 w-full rounded-md border bg-background text-sm px-2"
                    value={extRecipientType}
                    onChange={(e) => setExtRecipientType(e.target.value)}
                  >
                    <option value="subcontractor">Subcontractor</option>
                    <option value="contractor">Contractor</option>
                    <option value="sales_rep">Sales Rep</option>
                    <option value="appraisal">Appraisal</option>
                    <option value="supplier">Supplier</option>
                    <option value="adjuster">Adjuster</option>
                    <option value="vendor">Vendor</option>
                    <option value="insured">Insured</option>
                    <option value="other">Other</option>
                  </select>
                </div>
              </div>
              <div className="grid grid-cols-[1fr_1fr_88px] gap-2">
                <div>
                  <Label className="text-[11px]">Check #</Label>
                  <Input className="h-8 text-sm font-mono" placeholder="1234" value={extCheckNum} onChange={(e) => setExtCheckNum(e.target.value)} />
                </div>
                <div>
                  <Label className="text-[11px]">Amount</Label>
                  <Input type="number" inputMode="decimal" step="0.01" className="h-8 text-sm" placeholder="0.00" value={extAmount} onChange={(e) => setExtAmount(e.target.value)} />
                </div>
                <div>
                  <Label className="text-[11px]">% of check</Label>
                  <Input type="number" inputMode="decimal" min="0" max="100" step="0.01" className="h-8 text-sm" placeholder="0" value={extPctValue} onChange={(e) => { setExtPct(e.target.value); setExtAmount(extPctToDollars(e.target.value)); }} />
                </div>
              </div>
              <div>
                <Label className="text-[11px]">Notes (optional)</Label>
                <Input className="h-8 text-sm" placeholder="Memo, date paid, etc." value={extNotes} onChange={(e) => setExtNotes(e.target.value)} />
              </div>
              <p className="text-[10px] text-muted-foreground">Available: ${availableForExternal.toLocaleString("en-US", { minimumFractionDigits: 2 })} (up to the check amount)</p>
              <p className="text-[10px] text-muted-foreground">
                For tracking only: it counts as disbursed from this check like a ChecksOps payment, labelled as an external check. ChecksOps moves no money and your balance does not change.
              </p>
              <Button className="w-full" disabled={extSaving} onClick={recordExternal}>
                {extSaving ? "Recording..." : "Record Payment"}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* The project schedule is not repeated here: it has its own Project Schedule tab on the check
          detail (owner 2026-11-15: "Remove project schedule from funds tab since it has its own tab"). */}

      {/* Payment list */}
      <div className="space-y-2">
        {incomingSplits.map((split: any) => {
          const cfg = STATUS_CONFIG[split.status] ?? STATUS_CONFIG.settled;
          const StatusIcon = cfg.icon;
          const when = split.settled_at || split.created_at;
          return (
            <Card key={split.id}>
              <CardContent className="pt-3 pb-3 space-y-2">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-1.5">
                      <ArrowDownCircle className="h-3.5 w-3.5 text-emerald-400" />
                      <p className="text-sm font-medium">
                        ${Number(split.amount || 0).toLocaleString("en-US", { minimumFractionDigits: 2 })}
                      </p>
                    </div>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      From {split.sender_name ?? "Partner"}
                    </p>
                    {split.method && (
                      <p className="text-xs text-muted-foreground">
                        {split.method === "external_check" ? "External check" : split.method}
                        {split.external_check_number ? ` · #${split.external_check_number}` : ""}
                      </p>
                    )}
                    {when && (
                      <p className="text-xs text-muted-foreground">
                        {format(new Date(when), "MMM d, yyyy · h:mm a")}
                      </p>
                    )}
                  </div>
                  <Badge variant="outline" className={`text-[10px] flex-shrink-0 ${cfg.className}`}>
                    <StatusIcon className="h-2.5 w-2.5 mr-1" />
                    {cfg.label}
                  </Badge>
                </div>
              </CardContent>
            </Card>
          );
        })}
        {incomingPayments.map((payment: any) => {
          const cfg = STATUS_CONFIG[payment.status] ?? STATUS_CONFIG.pending;
          const StatusIcon = cfg.icon;
          return (
            <Card key={payment.id}>
              <CardContent className="pt-3 pb-3 space-y-2">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-1.5">
                      <ArrowDownCircle className="h-3.5 w-3.5 text-emerald-400" />
                      <p className="text-sm font-medium">
                        ${Number(payment.payment_amount).toLocaleString("en-US", { minimumFractionDigits: 2 })}
                      </p>
                    </div>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      From {payment.sender?.name ?? "Public Adjuster"}
                    </p>
                    {payment.created_at && (
                      <p className="text-xs text-muted-foreground">
                        {format(new Date(payment.created_at), "MMM d, yyyy · h:mm a")}
                      </p>
                    )}
                  </div>
                  <Badge variant="outline" className={`text-[10px] flex-shrink-0 ${cfg.className}`}>
                    <StatusIcon className="h-2.5 w-2.5 mr-1" />
                    {cfg.label}
                  </Badge>
                </div>

                {payment.notes && (
                  <p className="text-xs text-muted-foreground italic">"{payment.notes}"</p>
                )}

                {payment.return_code && (
                  <div className="flex items-center gap-1.5 text-xs text-red-500">
                    <AlertCircle className="h-3 w-3" />
                    {payment.return_code} — {payment.return_desc}
                  </div>
                )}
              </CardContent>
            </Card>
          );
        })}
      </div>

    </div>
  );
}
