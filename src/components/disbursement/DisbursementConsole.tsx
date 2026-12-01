import { useState, useMemo, useRef, useCallback } from "react";
import { useFinancialGuard } from "@/hooks/useFinancialGuard";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";
import { useTenant } from "@/contexts/TenantContext";
import { useToast } from "@/hooks/use-toast";
import { usePermissions } from "@/hooks/usePermissions";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { Checkbox } from "@/components/ui/checkbox";
import { AlertTriangle, CheckCircle2, Send, Building2, Loader2, RefreshCw, Zap, Clock, History, ShieldAlert, ShieldCheck, Wallet, Banknote } from "lucide-react";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Label } from "@/components/ui/label";
import { CheckStakeholdersManager } from "./CheckStakeholdersManager";

import { usePaymentProviderEligibility } from "@/hooks/usePaymentProviderEligibility";
import { useWallet } from "@/hooks/useWallet";
import { useStepUp } from "@/hooks/useStepUp";
import { PAYMENT_SUCCESS_TITLE, sendPayment, SendPaymentError, type SendRecipient } from "@/lib/payments/sends";
import {
  ExternalDisbursementError,
  newExternalDisbursementKey,
  recordExternalDisbursement,
} from "@/lib/payments/externalDisbursement";
import { VERIFICATION_LABEL, VERIFICATION_BADGE_CLASS, type VerificationStatus } from "@/lib/banking";
import { useSelectedPartners } from "@/lib/payments/selectedPartners";
import { NOT_SENT, mergeDisbursementPayees } from "@/lib/payments/checkStakeholderList";
import { batchHistoryQuery, checkSendsQuery, sharedPartnersQuery } from "@/hooks/useCheckStakeholderList";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { PAYMENT_FLAGS } from "@/lib/payments/featureFlags";
import { useVendorPayees } from "@/hooks/useVendorPayees";
import {
  VENDOR_INACTIVE_LABEL,
  VENDOR_WALLET_ONLY_NOTE,
  payableVendorPayees,
  vendorPayeeName,
  vendorRecipientKey,
} from "@/lib/payments/vendorPayees";

const SHOW_VENDOR_PAYMENTS = PAYMENT_FLAGS.SHOW_VENDOR_PAYMENTS;

interface Props {
  checkIntakeItemId?: string;
  depositItemId?: string;
  checkAmount: number;
  checkNumber?: string;
  carrierName?: string;
  onComplete?: () => void;
}

const ACCOUNT_TYPE_LABELS: Record<string, string> = {
  operating: "Operating",
  vendor: "Vendor",
  subcontractor: "Subcontractor",
  overhead: "Overhead",
  insured: "Insured",
  partner: "Partner",
  vendor_payee: "Vendor wallet",
  contractor: "Contractor",
  supplier: "Supplier",
  other: "Other",
};

const ACCOUNT_TYPE_COLORS: Record<string, string> = {
  operating: "bg-emerald-500/10 text-emerald-700 border-emerald-500/20",
  vendor: "bg-blue-500/10 text-blue-700 border-blue-500/20",
  subcontractor: "bg-purple-500/10 text-purple-700 border-purple-500/20",
  overhead: "bg-amber-500/10 text-amber-700 border-amber-500/20",
  insured: "bg-rose-500/10 text-rose-700 border-rose-500/20",
  partner: "bg-teal-500/10 text-teal-700 border-teal-500/20",
  vendor_payee: "bg-blue-500/10 text-blue-700 border-blue-500/20",
  contractor: "bg-indigo-500/10 text-indigo-700 border-indigo-500/20",
  supplier: "bg-cyan-500/10 text-cyan-700 border-cyan-500/20",
  other: "bg-muted text-muted-foreground border-border",
};
// Server answers that settle a payment for good, or refuse it before anything is
// planned: only these let the next click start a new payment.
const FINAL_SEND_CODES = new Set([
  "send_failed",
  "send_partial",
  "provider_outcome_unknown",
  "idempotency_key_reused",
  "invalid_send_request",
  "check_not_found",
  "facilitator_changed",
]);

// Recipient readiness on Moov.
const isMoovReady = (acct: any) =>
  acct?.provider === "moov" && !!(acct?.provider_bank_account_id || acct?.provider_account_id);


export function DisbursementConsole({
  checkIntakeItemId,
  depositItemId,
  checkAmount,
  checkNumber,
  carrierName,
  onComplete,
}: Props) {
  const { user } = useAuth();
  const { tenant } = useTenant();
  const { toast } = useToast();
  const qc = useQueryClient();

  const [allocations, setAllocations] = useState<Record<string, string>>({});
  // What is being typed in a "% of check" box. The dollar amount in `allocations` is what is sent.
  const [pctDrafts, setPctDrafts] = useState<Record<string, string>>({});
  const [deliverySpeed, setDeliverySpeed] = useState<"next_day" | "same_day" | "external">("next_day");
  const SPEED_FEES: Record<string, number> = { next_day: 0.75, same_day: 1.00, external: 0.00 };
  const SPEED_LABELS: Record<string, string> = { next_day: "Next Day", same_day: "Same Day", external: "External / Manual" };
  const [adminOverride, setAdminOverride] = useState(false);
  const { isAdmin } = usePermissions();
  // Moov is the disbursement rail.
  const { enabled: moovEnabled } = usePaymentProviderEligibility();
  // Sends are paid from the balance first; any shortfall comes straight from the linked bank.
  const { wallet } = useWallet("operating");
  const walletAvailable = wallet ? Number(wallet.available_cents) / 100 : null;
  const { requireStepUp } = useStepUp();
  // The key of a send whose outcome is not known yet (network error, server error,
  // or still being sent). Pressing Send again for the same payment reuses it, so the
  // server finishes or reports that payment instead of paying it again.
  const pendingSend = useRef<{ signature: string; key: string } | null>(null);
  // Mirrors pendingSend for rendering: the Send button stays usable to finish it.
  const [sendOpen, setSendOpen] = useState(false);
  // The key of an external payment being recorded: pressing Record again for the same payment
  // reuses it, so the server records it once.
  const pendingExternal = useRef<{ signature: string; key: string } | null>(null);



  // Funds-availability hold removed — tenants may disburse immediately after deposit.
  const fundsHoldActive = false;
  const hoursRemaining = 0;


  // Partners this check is shared with are paid wallet to wallet (or to their bank
  // when they have no balance account); the server checks the share again.
  const { data: partnerStakeholders = [], isSuccess: sharesKnown } = useQuery(sharedPartnersQuery(checkIntakeItemId, tenant?.id));

  // Shared partners stay on the payment list while the check is shared.
  const removedPartners = useMemo(() => new Set<string>(), []);

  // Sends recorded by the payment server for this check (one row per transfer).
  const { data: sentTransfers = [] } = useQuery(checkSendsQuery(checkIntakeItemId));

  // Load stakeholder accounts whitelisted for THIS check
  const { data: ownAccounts = [], isLoading } = useQuery({
    queryKey: ["disbursement-accounts", checkIntakeItemId, tenant?.id],
    enabled: !!tenant?.id && !!checkIntakeItemId,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("check_stakeholders")
        .select(`
          added_via, partner_tenant_id, stakeholder_account_id,
          stakeholder_accounts:stakeholder_account_id (
            id, nickname, account_type, chk_acct, is_active, is_primary, created_at, verification_status,
            provider, provider_bank_name, provider_last_four, provider_account_id, provider_bank_account_id
          )
        `)
        .eq("check_intake_item_id", checkIntakeItemId!)
        .eq("tenant_id", tenant!.id);
      if (error) throw error;
      const partnerIds = [...new Set((data ?? []).map((row: any) => row.partner_tenant_id).filter(Boolean))] as string[];
      const partnerNames = new Map<string, string>();
      if (partnerIds.length > 0) {
        const { data: names } = await supabase.from("tenants_public").select("id, name").in("id", partnerIds);
        for (const t of (names ?? []) as any[]) if (t.name) partnerNames.set(t.id, t.name);
      }
      return (data ?? [])
        .map((row: any) => {
          // A partner organization added to this check is paid as a partner (to their
          // balance or bank), not through the stakeholder account their row points at.
          if (row.partner_tenant_id) {
            return {
              id: `partner:${row.partner_tenant_id}`,
              partner_tenant_id: row.partner_tenant_id,
              nickname: partnerNames.get(row.partner_tenant_id) || "Partner organization",
              // The partner's payout account, used only to record an external payment.
              // Read from this check's row: the account itself belongs to the partner.
              external_stakeholder_account_id: row.stakeholder_account_id ?? null,
              account_type: "partner",
              verification_status: "verified",
              is_active: true,
              provider: "moov",
              provider_account_id: "partner",
              added_via: row.added_via,
            };
          }
          return row.stakeholder_accounts ? { ...row.stakeholder_accounts, added_via: row.added_via } : null;
        })
        .filter((a: any) => a && a.is_active)
        .sort((a: any, b: any) => Number(b.is_primary) - Number(a.is_primary));
    },
  });

  // Partners chosen in this check's stakeholder picker (nothing is written; the
  // server checks the partnership when the payment is sent).
  const { partners: selectedPartners } = useSelectedPartners(checkIntakeItemId);

  // Vendor payees (Settings → Bank Account/Stakeholders → Vendors) chosen for this payment. Nothing
  // is written: the server checks the vendor payee link when the payment is sent. Wallet only.
  const { data: vendorPayees = [] } = useVendorPayees(tenant?.id, !!checkIntakeItemId);
  const [chosenVendorIds, setChosenVendorIds] = useState<string[]>([]);
  const vendorAccounts = useMemo(() => {
    if (!SHOW_VENDOR_PAYMENTS) return [];
    const byId = new Map(vendorPayees.map((v) => [v.vendor_tenant_id, v]));
    return chosenVendorIds
      .map((id) => byId.get(id))
      .filter((v): v is NonNullable<typeof v> => !!v && v.vendor_active)
      .map((v) => ({
        id: vendorRecipientKey(v.vendor_tenant_id),
        vendor_tenant_id: v.vendor_tenant_id,
        nickname: vendorPayeeName(v),
        account_type: "vendor_payee",
        verification_status: "verified",
        is_active: true,
        provider: "moov",
        provider_account_id: "vendor",
        custname: VENDOR_WALLET_ONLY_NOTE,
      }));
  }, [vendorPayees, chosenVendorIds]);
  const vendorChoices = useMemo(
    () => vendorPayees.filter((v) => !chosenVendorIds.includes(v.vendor_tenant_id)),
    [vendorPayees, chosenVendorIds],
  );

  // Partners appear next to this check's stakeholders while the check is shared.
  const mergedAccounts = useMemo(
    () =>
      mergeDisbursementPayees<any>({
        ownAccounts: ownAccounts as any[],
        sharedPartners: partnerStakeholders,
        sharesKnown,
        selectedPartners,
        removedPartnerIds: removedPartners,
        makePartner: (p) => ({
          id: `partner:${p.partner_tenant_id}`,
          partner_tenant_id: p.partner_tenant_id,
          nickname: p.partner_name,
          account_type: "partner",
          verification_status: "verified",
          is_active: true,
          provider: "moov",
          provider_account_id: "partner",
          added_via: p.added_via,
        }),
      }),
    [ownAccounts, partnerStakeholders, sharesKnown, selectedPartners, removedPartners],
  );
  // Chosen vendor payees follow the check's stakeholders and partners.
  const accounts = useMemo(() => [...mergedAccounts, ...vendorAccounts], [mergedAccounts, vendorAccounts]);

  // "Pay" in the stakeholder list focuses that recipient's amount here, so the
  // normal confirmation and two-factor path is used (nothing is sent directly).
  const allocationInputs = useRef(new Map<string, HTMLInputElement>());
  const [focusedPayee, setFocusedPayee] = useState<string | null>(null);
  const payableKeys = useMemo(() => new Set((accounts as any[]).map((a) => String(a.id).toLowerCase())), [accounts]);
  const focusPayee = useCallback((key: string) => {
    const wanted = key.toLowerCase();
    setFocusedPayee(wanted);
    const input = allocationInputs.current.get(wanted);
    if (input) {
      input.scrollIntoView({ behavior: "smooth", block: "center" });
      input.focus({ preventScroll: true });
    }
  }, []);

  const partnersNeedingSetup: any[] = [];



  // Load all past splits for this check (running total of what's already disbursed)
  const { data: pastBatches = [] } = useQuery(batchHistoryQuery(checkIntakeItemId, depositItemId));


  // Sum all prior split amounts that aren't failed/cancelled (counts pending + submitted + settled)
  const alreadyDisbursed = useMemo(() => {
    let total = 0;
    for (const b of pastBatches as any[]) {
      // Skip splits belonging to a failed/cancelled batch — those never left ChecksOps
      if (["failed", "cancelled"].includes(b.status)) continue;
      for (const s of (b.disbursement_splits ?? [])) {
        if (s.status !== "failed" && s.status !== "cancelled" && s.status !== "returned") {
          total += Number(s.amount) || 0;
        }
      }
    }
    for (const t of sentTransfers as any[]) {
      if (!NOT_SENT.has(String(t.status))) total += (Number(t.amount_cents) || 0) / 100;
    }
    return total;
  }, [pastBatches, sentTransfers]);

  // Round to the nearest cent (2 decimals) — no fractional cents anywhere
  const toCents = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

  const availableAmount = Math.max(0, toCents(toCents(checkAmount) - toCents(alreadyDisbursed)));

  const allSplits = useMemo(() => {
    const rows: any[] = [];
    for (const t of sentTransfers as any[]) {
      rows.push({
        id: t.id,
        amount: (Number(t.amount_cents) || 0) / 100,
        status: t.status,
        stakeholder_accounts: { nickname: `${t.provider_metadata?.recipient_name ?? "Recipient"}${t.leg_role === "send_bank" ? " (from bank)" : ""}` },
        batch_created_at: t.created_at,
      });
    }
    for (const b of pastBatches as any[]) {
      for (const s of (b.disbursement_splits ?? [])) {
        rows.push({ ...s, batch_created_at: b.created_at, batch_id: b.id });
      }
    }
    return rows;
  }, [pastBatches, sentTransfers]);

  // Amounts typed for someone who is no longer listed (e.g. a partner just removed)
  // are not sent, so they don't count toward the totals either.
  const activeAllocationValues = useMemo(() => {
    const listed = new Set(accounts.map((a) => a.id));
    return Object.entries(allocations).filter(([id]) => listed.has(id)).map(([, v]) => v);
  }, [allocations, accounts]);

  const totalAllocated = useMemo(() => {
    return activeAllocationValues.reduce((sum, v) => {
      const n = parseFloat(v || "0");
      return sum + (isNaN(n) ? 0 : n);
    }, 0);
  }, [activeAllocationValues]);

  // Sum the per-recipient rounded dollar amounts so the total matches what is actually sent
  const totalAllocatedDollars = useMemo(() => {
    return toCents(
      activeAllocationValues.reduce((sum, v) => {
        const n = parseFloat(v || "0");
        if (isNaN(n) || n <= 0) return sum;
        return sum + toCents(n);
      }, 0)
    );
  }, [activeAllocationValues]);

  // A percentage is always of the check amount, whatever has already been disbursed.
  const pctToDollars = (pct: string) => {
    const n = parseFloat(pct);
    if (isNaN(n) || n <= 0 || !(checkAmount > 0)) return "";
    return toCents((n / 100) * checkAmount).toFixed(2);
  };
  const pctValue = (id: string) => {
    const typed = allocations[id] ?? "";
    const draft = pctDrafts[id];
    // Keep what was typed while it still describes the amount; otherwise show the amount's share.
    if (draft !== undefined && pctToDollars(draft) === typed) return draft;
    const n = parseFloat(typed);
    if (isNaN(n) || n <= 0 || !(checkAmount > 0)) return "";
    return String(Math.round((n / checkAmount) * 10000) / 100);
  };


  const remaining = toCents(availableAmount - totalAllocatedDollars);
  const isBalanced = Math.abs(remaining) < 0.01;
  const isOverAllocated = remaining < -0.005;


  // Unverified accounts that the user has actually allocated money to
  const unverifiedAllocated = useMemo(() => {
    return (accounts as any[]).filter((a) => {
      const v = parseFloat(allocations[a.id] || "0");
      if (isNaN(v) || v <= 0) return false;
      const status = a.verification_status as VerificationStatus | null;
      return status !== "verified" && status !== "admin_override";
    });
  }, [accounts, allocations]);
  const hasUnverifiedAllocations = unverifiedAllocated.length > 0;

  const guardFinancial = useFinancialGuard(tenant?.id);

  const submitBatch = useMutation({
    mutationFn: async () => {
      if (!user || !tenant) throw new Error("Not authenticated");
      if (fundsHoldActive) {
        throw new Error(
          `Funds are not yet available. Deposited funds clear ~48 hours after the deposit. ${hoursRemaining}h remaining.`
        );
      }


      const unverifiedWithAmount = accounts.filter((a: any) => {
        const val = parseFloat(allocations[a.id] || "0");
        const status = a.verification_status as VerificationStatus | null;
        const isVerified = status === "verified" || status === "admin_override";
        return !isVerified && !isNaN(val) && val > 0;
      });

      if (unverifiedWithAmount.length > 0 && !adminOverride) {
        throw new Error(
          `Unverified accounts: ${unverifiedWithAmount.map((a: any) => a.nickname).join(", ")} — please verify before disbursing.`
        );
      }

      // Build splits array
      const splits = accounts
        .filter((a: any) => {
          const val = parseFloat(allocations[a.id] || "0");
          return !isNaN(val) && val > 0;
        })
        .map((a: any) => {
          const val = parseFloat(allocations[a.id]);
          const dollarAmount = val;
          return {
            stakeholder_account_id: a.id,
            tenant_id: tenant.id,
            amount: Math.round(dollarAmount * 100) / 100,
            pct_of_total: (dollarAmount / availableAmount) * 100,
            idempotence_key: `split_${a.id}_${Date.now()}`,
          };
        });

      if (splits.length === 0) throw new Error("No allocations entered");

      const sendSpeed: "standard" | "same_day" = deliverySpeed === "same_day" ? "same_day" : "standard";
      const recipients: SendRecipient[] = splits.map((split) => {
        const acct = (accounts as any[]).find((a) => a.id === split.stakeholder_account_id);
        const amount_cents = Math.round(split.amount * 100);
        if (acct?.vendor_tenant_id) return { kind: "vendor", vendor_tenant_id: acct.vendor_tenant_id, amount_cents };
        return acct?.partner_tenant_id
          ? { kind: "partner", partner_tenant_id: acct.partner_tenant_id, amount_cents }
          : { kind: "stakeholder", stakeholder_account_id: split.stakeholder_account_id, amount_cents };
      });
      const signature = JSON.stringify([checkIntakeItemId, sendSpeed, recipients]);
      // Pressing Send again for a payment whose outcome is still open continues that
      // payment (same key). Its own legs already count as sent, so the checks below
      // would wrongly block it; the server settles it by its key and never pays twice.
      const continuing = moovEnabled && deliverySpeed !== "external" && pendingSend.current?.signature === signature;

      if (isOverAllocated && !continuing) {
        const over = Math.abs(remaining);
        throw new Error(
          `Allocation exceeds available by $${over.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}. ` +
          `Available to disburse: $${availableAmount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ` +
          `(check $${checkAmount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} − already disbursed $${alreadyDisbursed.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}).`
        );
      }
      // Race-condition guard: re-check server-side totals before insert
      if (checkIntakeItemId && !continuing) {
        const { data: freshBatches } = await supabase
          .from("disbursement_batches")
          .select("status,disbursement_splits(amount,status)")
          .eq("check_intake_item_id", checkIntakeItemId)
          .eq("tenant_id", tenant.id);
        const freshDisbursed = (freshBatches ?? []).reduce((sum: number, b: any) => {
          if (["failed", "cancelled"].includes(b.status)) return sum;
          for (const s of b.disbursement_splits ?? []) {
            if (!["failed", "cancelled", "returned"].includes(s.status)) sum += Number(s.amount) || 0;
          }
          return sum;
        }, 0);
        const { data: freshSends } = await supabase
          .from("payment_transfers")
          .select("amount_cents,status")
          .eq("check_id", checkIntakeItemId)
          .in("leg_role", ["send_wallet", "send_bank"]);
        const freshSent = (freshSends ?? []).reduce(
          (sum: number, t: { amount_cents: number | string; status: string }) => (NOT_SENT.has(String(t.status)) ? sum : sum + (Number(t.amount_cents) || 0) / 100),
          0,
        );
        const freshAvailable = Math.max(0, checkAmount - freshDisbursed - freshSent);
        const allocSum = splits.reduce((s, x) => s + x.amount, 0);
        if (allocSum > freshAvailable + 0.01) {
          throw new Error(
            `Another disbursement was just sent. Only $${freshAvailable.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} is available now (you tried $${allocSum.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}).`
          );
        }
      }

      if (moovEnabled && deliverySpeed !== "external") {
        if (!checkIntakeItemId) throw new Error("Payments can only be sent from a check.");
        const speed = sendSpeed;
        // One key per payment: a retry of the same payment never sends twice.
        if (pendingSend.current?.signature !== signature) {
          pendingSend.current = { signature, key: crypto.randomUUID() };
        }
        const idempotencyKey = pendingSend.current.key;
        const send = () =>
          sendPayment({ tenantId: tenant.id, checkId: checkIntakeItemId, speed, recipients, idempotencyKey });
        const attempt = async () => {
          try {
            return await send();
          } catch (error) {
            // The server decides whether this login has confirmed two-factor; ask only when it says so.
            if (!(error instanceof SendPaymentError) || error.code !== "totp_required") throw error;
            const confirmed = await requireStepUp(
              {
                actionKey: "wallet.fund",
                checkId: null,
                tenantId: tenant.id,
                title: "Confirm payment",
                description: "Enter the 6-digit code from your authenticator app. You'll only be asked once until you sign out.",
              },
              { force: true },
            );
            if (!confirmed) {
              pendingSend.current = null;
              setSendOpen(false);
              throw new Error("Payment was cancelled. Two-factor confirmation is required.");
            }
            return send();
          }
        };
        // A long send is finished in steps; each step continues the same payment.
        for (let step = 0; ; step += 1) {
          try {
            await attempt();
            break;
          } catch (error) {
            if (error instanceof SendPaymentError && error.code === "send_incomplete" && step < 8) continue;
            throw error;
          }
        }
        pendingSend.current = null;
        setSendOpen(false);
        // Owner, 2026-12-01: "we are choosing same day or next day, change the wording to Payment
        // Successful". The server's own success note is not shown (PAYMENT_SUCCESS_TITLE).
        return { rail: "moov" as const, note: null };
      }

      // External payments to a partner are recorded against the partner's payout account
      // on this check; a partner that is only shared with has none.
      const externalSplits = splits.map((split) => {
        const acct = (accounts as any[]).find((a) => a.id === split.stakeholder_account_id);
        // A vendor payee is paid to its ChecksOps wallet only; there is no account to record against.
        if (acct?.vendor_tenant_id) {
          throw new Error(`${acct.nickname} is a vendor and is paid to its ChecksOps wallet only. Choose Next Day or Same Day.`);
        }
        if (!acct?.partner_tenant_id) return split;
        if (!acct.external_stakeholder_account_id) {
          throw new Error(`${acct.nickname} can be paid here by balance or bank. To record an external payment, use a saved stakeholder account instead.`);
        }
        return { ...split, stakeholder_account_id: acct.external_stakeholder_account_id };
      });
      if (deliverySpeed !== "external") {
        // Nothing is written: without the payment rail there is no bank payment to start.
        throw new Error("Bank payments are currently unavailable for this organization.");
      }
      if (!checkIntakeItemId) throw new Error("External payments can only be recorded from a check.");
      await guardFinancial("disbursement.send");

      // Recorded by the server in one transaction (SQL 147): one completed batch and one settled
      // external payment per payee, counted like a sent payment. Nothing is sent to the payment
      // provider and no balance changes. The check moves to Funds Released by the database's own
      // rule for settled payouts.
      const payments = externalSplits.map((s) => ({
        amount_cents: Math.round(s.amount * 100),
        stakeholder_account_id: s.stakeholder_account_id,
        recipient_name: (accounts as any[]).find((a) => a.id === s.stakeholder_account_id || a.external_stakeholder_account_id === s.stakeholder_account_id)?.nickname ?? null,
      }));
      const externalSignature = JSON.stringify([checkIntakeItemId, payments]);
      if (pendingExternal.current?.signature !== externalSignature) {
        pendingExternal.current = { signature: externalSignature, key: newExternalDisbursementKey() };
      }
      try {
        const recorded = await recordExternalDisbursement({
          tenantId: tenant.id,
          checkId: checkIntakeItemId,
          payments,
          idempotencyKey: pendingExternal.current.key,
        });
        pendingExternal.current = null;
        return { batchId: recorded.batch_id, rail: "external" as const, note: "External payment recorded. No money was moved by ChecksOps." };
      } catch (error) {
        // A final answer from the server starts a new payment next time; an unclear one keeps the key.
        if (error instanceof ExternalDisbursementError && error.code) pendingExternal.current = null;
        throw error;
      }
    },
    onSuccess: (result: any) => {
      toast({
        title: result?.rail === "external" ? "External payment recorded" : PAYMENT_SUCCESS_TITLE,
        description: result?.note ?? undefined,
      });
      qc.invalidateQueries({ queryKey: ["disbursement-batch-history", checkIntakeItemId ?? depositItemId] });
      qc.invalidateQueries({ queryKey: ["disbursement-batch"] });
      setAllocations({});
      setChosenVendorIds([]);
      setAdminOverride(false);
      onComplete?.();
    },
    onError: (e: any) => {
      if (e instanceof SendPaymentError) {
        // Forget the key only when the server's answer is final for this payment
        // (finished, or refused before anything was planned). Otherwise pressing
        // Send again continues the same payment instead of paying it again.
        // vendor_not_payee, vendor_setup_required, vendor_wallet_choice_required and
        // recipient_is_sender are refusals before anything is planned.
        if (e.code && (FINAL_SEND_CODES.has(e.code) || /^(recipient|partner|vendor)_/.test(e.code))) pendingSend.current = null;
        setSendOpen(pendingSend.current !== null);
        if (e.send && e.code === "send_partial") {
          // Leave only what was not sent, so the next payment sends the rest and nothing twice.
          const next: Record<string, string> = {};
          for (const r of e.send.recipients) {
            if (r.unsent_cents > 0) {
              const key = r.kind === "partner" ? `partner:${r.id}` : r.kind === "vendor" ? vendorRecipientKey(r.id) : r.id;
              next[key] = (r.unsent_cents / 100).toFixed(2);
            }
          }
          setAllocations(next);
        } else if (e.code === "provider_outcome_unknown") {
          setAllocations({});
        }
        toast({
          title: e.code === "send_partial"
            ? "Partially sent"
            : e.code && (FINAL_SEND_CODES.has(e.code) || /^(recipient|partner|vendor)_/.test(e.code)) && e.code !== "provider_outcome_unknown"
              ? "Payment not sent"
              : "Check the payment history",
          description: e.message,
          variant: "destructive",
        });
        return;
      }
      toast({
        title: e instanceof ExternalDisbursementError ? "External payment not recorded" : "Payment not sent",
        description: e.message,
        variant: "destructive",
      });
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ["check-sends", checkIntakeItemId] });
      qc.invalidateQueries({ queryKey: ["payment-wallet"] });
    },
  });

  if (!moovEnabled) return <div className="p-6 text-center text-sm text-muted-foreground border rounded-lg">Bank payments are currently unavailable for this organization.</div>;
  if (isLoading) return <div className="text-sm text-muted-foreground p-4">Loading accounts...</div>;

  const totalRemainingOfCheck = Math.max(0, checkAmount - alreadyDisbursed);

  return (
    <Card>
      <CardHeader className="pb-2">
        <div className="flex items-center justify-between">
          <CardTitle className="text-sm flex items-center gap-2">
            <Building2 className="h-4 w-4 text-blue-400" />
            Disburse Funds
            {checkNumber && <span className="text-muted-foreground font-normal">— Check #{checkNumber}</span>}
          </CardTitle>
          <span className="text-[10px] text-muted-foreground font-normal">Enter $ or % of check</span>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">

        {/* Balance summary */}
        <div className="rounded-md bg-muted/50 p-3 space-y-2">
          <div className="flex justify-between text-xs">
            <span className="text-muted-foreground">Check amount</span>
            <span className="font-medium">${checkAmount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
          </div>
          {alreadyDisbursed > 0 && (
            <div className="flex justify-between text-xs">
              <span className="text-muted-foreground">Already disbursed</span>
              <span className="text-blue-600 font-medium">− ${alreadyDisbursed.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
            </div>
          )}
          <div className="border-t pt-2 flex justify-between text-sm">
            <span className="font-medium">Available to disburse</span>
            <span className="font-semibold text-emerald-600">${availableAmount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
          </div>
          {availableAmount > 0 && (
            <Progress value={((totalAllocatedDollars / availableAmount) * 100)} className="h-1.5" />
          )}
        </div>

        {/* Previous disbursements */}
        {allSplits.length > 0 && (
          <div className="space-y-1.5">
            <p className="text-xs font-medium text-muted-foreground flex items-center gap-1">
              <History className="h-3 w-3" /> Previous disbursements
            </p>
            <div className="rounded-md border divide-y">
              {allSplits.map((split: any) => (
                <div key={split.id} className="flex items-center justify-between px-2.5 py-1.5 text-xs">
                  <span className="truncate">{split.stakeholder_accounts?.nickname ?? "—"}</span>
                  <div className="flex flex-col items-end gap-1 flex-shrink-0">
                    <div className="flex items-center gap-2">
                      <span className="font-medium">${Number(split.amount).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                      <Badge variant="outline" className={`text-[9px] ${
                        split.status === "settled" ? "text-emerald-600 border-emerald-500/30 bg-emerald-500/10" :
                        split.status === "returned" || split.status === "failed" ? "text-red-600 border-red-500/30 bg-red-500/10" :
                        split.status === "submitted" ? "text-blue-600 border-blue-500/30 bg-blue-500/10" :
                        "text-muted-foreground"
                      }`}>
                        {split.status}{split.return_code && ` · ${split.return_code}`}
                      </Badge>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Stakeholder manager (per-check) */}
        {checkIntakeItemId && (
          <CheckStakeholdersManager checkIntakeItemId={checkIntakeItemId} onPay={focusPayee} payableKeys={payableKeys} />
        )}

        {/* Pay a vendor payee from this check: wallet only, the normal send fee and two-factor. */}
        {SHOW_VENDOR_PAYMENTS && checkIntakeItemId && (
          <div className="space-y-1.5 rounded-md border p-3" data-testid="funds-tab-vendor-picker">
            <p className="text-xs font-medium flex items-center gap-1">
              <Wallet className="h-3 w-3" /> Pay a vendor
            </p>
            {vendorPayees.length === 0 ? (
              <p className="text-[11px] text-muted-foreground">
                No vendors yet. Add a vendor by its Partner Code in Settings → Bank Account/Stakeholders → Vendors.
              </p>
            ) : (
              <Select
                value=""
                onValueChange={(id) => {
                  if (!id) return;
                  setChosenVendorIds((cur) => (cur.includes(id) ? cur : [...cur, id]));
                  focusPayee(vendorRecipientKey(id));
                }}
                disabled={vendorChoices.length === 0 || payableVendorPayees(vendorChoices).length === 0}
              >
                <SelectTrigger className="h-8 text-xs" aria-label="Add a vendor to this payment">
                  <SelectValue placeholder={vendorChoices.length ? "Add a vendor to this payment" : "Every vendor is already listed below"} />
                </SelectTrigger>
                <SelectContent>
                  {vendorChoices.map((v) => (
                    <SelectItem key={v.vendor_tenant_id} value={v.vendor_tenant_id} disabled={!v.vendor_active}>
                      {vendorPayeeName(v)}
                      {!v.vendor_active && <span className="text-muted-foreground text-xs"> · {VENDOR_INACTIVE_LABEL}</span>}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            <p className="text-[10px] text-muted-foreground">{VENDOR_WALLET_ONLY_NOTE} The normal send fee applies.</p>
          </div>
        )}

        {partnersNeedingSetup.length > 0 && (
          <div className="rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-700 dark:text-amber-300 flex items-start gap-2">
            <AlertTriangle className="h-3.5 w-3.5 mt-0.5 flex-shrink-0" />
            <span>
              This check is shared with {partnersNeedingSetup.map((p: any) => p.partner_name).join(", ")}.
              They'll be added as a recipient automatically once their bank account is verified.
            </span>
          </div>
        )}


        {accounts.length === 0 && (
          <div className="rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-700 dark:text-amber-300 flex items-start gap-2">
            <AlertTriangle className="h-3.5 w-3.5 mt-0.5 flex-shrink-0" />
            Add at least one stakeholder above to start disbursing this check.
          </div>
        )}

        {/* Funding: balance first, then the linked bank for any shortfall */}
        {moovEnabled && deliverySpeed !== "external" && (
          <div className="space-y-1 pt-2 border-t text-[11px] text-muted-foreground">
            <p className="text-xs font-medium flex items-center gap-1">
              <Wallet className="h-3 w-3" /> Paid from your balance
              {walletAvailable != null && (
                <span className="font-normal">
                  {" "}(${walletAvailable.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} available)
                </span>
              )}
            </p>
            {walletAvailable != null && totalAllocatedDollars > walletAvailable && (
              <p className="text-amber-600 dark:text-amber-400">
                Your balance is short by ${(totalAllocatedDollars - walletAvailable).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}. That part is pulled from your linked bank and sent directly.
              </p>
            )}
          </div>
        )}

        {/* Delivery Speed Selector */}

        <div className="space-y-3 pt-2 border-t">
          <p className="text-xs font-medium text-muted-foreground flex items-center gap-1">
            <Clock className="h-3 w-3" /> Delivery Speed
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2" role="radiogroup" aria-label="Delivery speed">
            {([
              { value: "next_day", label: "Next Day", fee: 0.75, Icon: Clock, iconClass: "" },
              { value: "same_day", label: "Same Day", fee: 1.00, Icon: Zap, iconClass: "text-blue-500" },
              { value: "external", label: "External / Manual", fee: 0, Icon: Banknote, iconClass: "text-emerald-500" },
            ] as const).map(({ value, label, fee, Icon, iconClass }) => {
              const checked = deliverySpeed === value;
              return (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  onClick={(e) => {
                    // Prevent the default focus-scroll that was jumping the Funds
                    // panel off-screen on mobile / short containers.
                    e.preventDefault();
                    setDeliverySpeed(value as any);
                  }}
                  className={`flex flex-col items-center justify-between rounded-md border-2 p-2 cursor-pointer transition-colors ${
                    checked
                      ? "bg-gradient-success border-[hsl(var(--success))] text-[hsl(var(--success-foreground))] shadow-[0_4px_14px_-4px_hsl(var(--success)/0.4)]"
                      : "bg-popover border-muted hover:bg-accent hover:text-accent-foreground"
                  }`}
                >
                  <Icon className={`mb-1 h-4 w-4 ${checked ? "" : iconClass}`} />
                  <span className="text-[11px] font-semibold">{label}</span>
                  <span className={`text-[10px] ${checked ? "text-[hsl(var(--success-foreground)/0.9)]" : "text-muted-foreground"}`}>${fee.toFixed(2)}</span>
                </button>
              );
            })}
          </div>
        </div>


        {/* Allocation inputs */}
        <div className="space-y-2">
          {accounts.map((acct: any) => {
            const vStatus = (acct.verification_status ?? "unverified") as VerificationStatus;
            const isVerified = vStatus === "verified" || vStatus === "admin_override";
            const focused = focusedPayee === String(acct.id).toLowerCase();
            return (
              // The row wraps when it is too narrow for the name beside the inputs (a phone): the
              // amount and percent then sit on their own line, so nothing scrolls sideways.
              <div key={acct.id} className={`flex flex-wrap items-center gap-2 rounded-md transition-colors ${focused ? "bg-accent/60 ring-1 ring-primary/40" : ""}`}>
                <div className="flex-1 min-w-[9rem]">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <p className="text-xs font-medium truncate">
                      {acct.nickname}
                      {!isVerified && (
                        <span className="text-[9px] text-amber-500 ml-1">(unverified)</span>
                      )}
                    </p>
                    <Badge variant="outline" className={`text-[9px] px-1 flex-shrink-0 ${ACCOUNT_TYPE_COLORS[acct.account_type]}`}>
                      {ACCOUNT_TYPE_LABELS[acct.account_type] || acct.account_type}
                    </Badge>
                    {acct.vendor_tenant_id && (
                      <button
                        type="button"
                        className="text-[10px] text-muted-foreground underline hover:text-foreground"
                        onClick={() => {
                          setChosenVendorIds((cur) => cur.filter((id) => id !== acct.vendor_tenant_id));
                          setAllocations((cur) => {
                            const next = { ...cur };
                            delete next[acct.id];
                            return next;
                          });
                        }}
                      >
                        Remove from this payment
                      </button>
                    )}
                    <Badge
                      variant="outline"
                      className={`text-[9px] px-1 flex items-center gap-0.5 ${VERIFICATION_BADGE_CLASS[vStatus]}`}
                      title={VERIFICATION_LABEL[vStatus]}
                    >
                      {isVerified ? <ShieldCheck className="h-2.5 w-2.5" /> : <ShieldAlert className="h-2.5 w-2.5" />}
                      {VERIFICATION_LABEL[vStatus]}
                    </Badge>
                    {moovEnabled && (
                      <Badge
                        variant="outline"
                        className={`text-[9px] px-1 flex items-center gap-0.5 ${
                          isMoovReady(acct)
                            ? "bg-emerald-500/10 text-emerald-700 border-emerald-500/20"
                            : "bg-amber-500/10 text-amber-700 border-amber-500/20"
                        }`}
                        title={
                          isMoovReady(acct)
                            ? "This recipient can be paid on the primary rail"
                            : "Recipient has not connected a bank on the primary rail — batch will fall back to the legacy rail"
                        }
                      >
                        {isMoovReady(acct) ? <CheckCircle2 className="h-2.5 w-2.5" /> : <AlertTriangle className="h-2.5 w-2.5" />}
                        {isMoovReady(acct) ? "Moov ready" : "Needs setup"}
                      </Badge>
                    )}
                  </div>
                  <p className="text-[10px] text-muted-foreground">
                    {acct.custname || acct.homeowner_name || "Payment account connected"}
                  </p>
                </div>
                <div className="flex items-center gap-1 flex-shrink-0 ml-auto">
                  <span className="text-xs text-muted-foreground">$</span>
                  <Input
                    type="number"
                    min="0"
                    step="0.01"
                    placeholder="0.00"
                    className="h-8 w-36 text-sm text-right tabular-nums"
                    aria-label={`Amount for ${acct.nickname}`}
                    ref={(el) => {
                      const k = String(acct.id).toLowerCase();
                      if (el) allocationInputs.current.set(k, el);
                      else allocationInputs.current.delete(k);
                    }}
                    onBlur={() => setFocusedPayee((cur) => (cur === String(acct.id).toLowerCase() ? null : cur))}
                    value={allocations[acct.id] ?? ""}
                    onChange={(e) => setAllocations({ ...allocations, [acct.id]: e.target.value })}
                  />
                  <Input
                    type="number"
                    min="0"
                    max="100"
                    step="0.01"
                    placeholder="0"
                    className="h-8 w-16 text-sm text-right"
                    aria-label={`Percent of check for ${acct.nickname}`}
                    title="Percent of the check amount"
                    value={pctValue(acct.id)}
                    onChange={(e) => {
                      setPctDrafts({ ...pctDrafts, [acct.id]: e.target.value });
                      setAllocations({ ...allocations, [acct.id]: pctToDollars(e.target.value) });
                    }}
                  />
                  <span className="text-xs text-muted-foreground">%</span>
                </div>
              </div>
            );
          })}
        </div>

        {/* Unverified-account warning + admin override */}
        {hasUnverifiedAllocations && (
          <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 space-y-2 text-xs">
            <div className="flex items-start gap-2 text-amber-700 dark:text-amber-300">
              <ShieldAlert className="h-4 w-4 mt-0.5 flex-shrink-0" />
              <div className="space-y-1">
                <p className="font-medium">
                  {unverifiedAllocated.length === 1 ? "This account hasn't" : `${unverifiedAllocated.length} accounts haven't`} completed bank verification yet:
                </p>
                <ul className="list-disc pl-4 space-y-0.5">
                  {unverifiedAllocated.map((a: any) => (
                    <li key={a.id}>
                      <span className="font-medium">{a.nickname}</span>
                      <span className="text-amber-600/80"> — {VERIFICATION_LABEL[(a.verification_status ?? "unverified") as VerificationStatus]}</span>
                    </li>
                  ))}
                </ul>
                <p className="text-[11px] opacity-90">
                  Have the recipient confirm the verification code before sending, or an admin can override below.
                </p>
              </div>
            </div>
            {isAdmin && (
              <label className="flex items-start gap-2 pt-1 cursor-pointer">
                <Checkbox
                  checked={adminOverride}
                  onCheckedChange={(v) => setAdminOverride(v === true)}
                  className="mt-0.5"
                />
                <span className="text-[11px] text-amber-800 dark:text-amber-200">
                  <span className="font-semibold">Admin override:</span> send anyway. This is audit-logged against your user and the affected accounts.
                </span>
              </label>
            )}
          </div>
        )}

        {/* Balance indicator */}
        <div className={`rounded-md p-2.5 flex items-center justify-between text-xs ${
          isBalanced ? "bg-emerald-500/10 border border-emerald-500/30" :
          isOverAllocated ? "bg-red-500/10 border border-red-500/30" :
          "bg-muted border border-border"
        }`}>
          <span className={isBalanced ? "text-emerald-700 dark:text-emerald-300" : isOverAllocated ? "text-red-700 dark:text-red-300" : "text-muted-foreground"}>
            {isBalanced ? "✓ Balanced" : isOverAllocated ? `⚠ Over by $${Math.abs(remaining).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : `Remaining: $${remaining.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
          </span>
          <span className="font-medium">
            ${totalAllocatedDollars.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} of ${availableAmount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
          </span>
        </div>

        {/* Over-allocation error */}
        {isOverAllocated && (
          <div className="rounded-md border border-red-500/40 bg-red-500/10 p-3 text-xs text-red-700 dark:text-red-300 flex items-start gap-2">
            <AlertTriangle className="h-3.5 w-3.5 mt-0.5 flex-shrink-0" />
            <div className="space-y-0.5">
              <p className="font-medium">
                You're trying to send ${totalAllocatedDollars.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}, but only ${availableAmount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} is available on this check.
              </p>
              <p className="text-[11px] opacity-90">
                Check ${checkAmount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} − already disbursed ${alreadyDisbursed.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} = ${availableAmount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} remaining.
              </p>
            </div>
          </div>
        )}

        {fundsHoldActive && (
          <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300 flex items-center gap-2 mb-2">
            <Clock className="h-3.5 w-3.5 shrink-0" />
            <span>
              Deposit confirmed — funds become available for disbursement in ~{hoursRemaining}h
              (48h hold after deposit).
            </span>
          </div>
        )}
        {sendOpen && (
          <p className="text-[11px] text-amber-700 dark:text-amber-300">
            The last payment has not finished. Press Send with the same amounts to finish it; nothing is paid twice.
          </p>
        )}
        <Button
          variant="success"
          className="w-full h-auto min-h-10 py-2 whitespace-normal text-center text-xs sm:text-sm leading-snug"
          onClick={() => submitBatch.mutate()}
          disabled={
            submitBatch.isPending ||
            (isOverAllocated && !sendOpen) ||
            totalAllocatedDollars === 0 ||
            accounts.length === 0 ||
            availableAmount <= 0 ||
            fundsHoldActive ||
            (hasUnverifiedAllocations && !(isAdmin && adminOverride))

          }
        >
          {submitBatch.isPending ? (
            <><Loader2 className="h-4 w-4 mr-2 animate-spin shrink-0" />Submitting...</>
          ) : fundsHoldActive ? (
            <><Clock className="h-4 w-4 mr-2 shrink-0" />Funds available in ~{hoursRemaining}h</>
          ) : hasUnverifiedAllocations && !adminOverride ? (
            <><ShieldAlert className="h-4 w-4 mr-2 shrink-0" />Verify accounts to send</>
          ) : (() => {
              const recipientCount = activeAllocationValues.filter(v => parseFloat(v || "0") > 0).length;
              const fee = SPEED_FEES[deliverySpeed];
              const speedLabel = SPEED_LABELS[deliverySpeed];
              const amountText = `$${totalAllocatedDollars.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
              const recipText = recipientCount > 0 ? ` to ${recipientCount} recipient${recipientCount === 1 ? "" : "s"}` : "";
              return (
                <span className="flex items-center justify-center gap-2 flex-wrap px-1">
                  <Send className="h-4 w-4 shrink-0" />
                  <span className="break-words">
                    Send {amountText}{recipText} — {speedLabel} (${fee.toFixed(2)}/ea){adminOverride && hasUnverifiedAllocations ? " · override" : ""}
                  </span>
                </span>
              );
            })()}
        </Button>


        <p className="text-xs text-center text-muted-foreground">
          {deliverySpeed === "external"
            ? "Records a payment you made outside ChecksOps."
            : "One click pays every allocated recipient. Your balance is used first; any shortfall comes straight from your linked bank."}
        </p>
      </CardContent>
    </Card>
  );
}
