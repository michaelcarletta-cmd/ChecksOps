import { useEffect } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { usePaymentProviderEligibility } from "@/hooks/usePaymentProviderEligibility";
import { useTenant } from "@/contexts/TenantContext";
import {
  summarizeWalletOps,
  type BillingActivity,
  type BillingOccurrenceRow,
  type PaymentMethodLabel,
  type WalletOpsTransferRow,
} from "@/lib/payments/walletRelativeTransfers";
import { invoicesInFlight } from "@/lib/payments/invoicePendingIn";
import {
  invoiceWalletActivity,
  paidInvoiceRevenue,
  type InvoiceActivitySourceRow,
} from "@/lib/payments/invoiceWalletActivity";
import { fetchIncomingTransfers, incomingWalletActivity } from "@/lib/payments/transferFinanceRows";
import {
  PaymentWalletSelectionError,
  resolveWalletOpsEnvironment,
  selectPaymentWallet,
  type PaymentWalletRow,
} from "@/lib/payments/selectPaymentWallet";


export type WalletOpsReadinessState = "ready" | "pending" | "action_required" | "not_started";

export interface WalletOpsTransfer extends WalletOpsTransferRow {
  speed?: string | null;
  selected_rail?: string | null;
  created_at: string;
  status: string;
}

export type WalletOpsClassifiedTransfer = ReturnType<typeof summarizeWalletOps>["transfers"][number];

/**
 * Money currently in flight for THIS organization's wallet, split by
 * wallet-relative direction. Bank → ChecksOps billing is not Pending Out.
 */
export function useWalletOpsTransfers(limit = 25) {
  const { tenantId, enabled, tenantMoovEnvironment, environmentReady } = usePaymentProviderEligibility();
  const { tenant } = useTenant();
  const hostname = typeof window === "undefined" ? "" : window.location.hostname;
  const walletEnvironment = resolveWalletOpsEnvironment({
    hostname,
    tenantMoovEnvironment,
    appUrl: import.meta.env.VITE_APP_URL,
  });

  return useQuery({
    queryKey: ["wallet-ops-transfers", tenantId, tenant?.name, walletEnvironment, limit],
    enabled: !!tenantId && enabled && environmentReady,
    staleTime: 30_000,
    queryFn: async () => {
      const [transfersRes, walletRes, methodsRes, billingRes, invoicesRes, incomingRows] = await Promise.all([
        supabase
          .from("payment_transfers")
          .select(
            "id, tenant_id, amount_cents, status, provider_status, speed, selected_rail, description, created_at, completed_at, leg_role, is_facilitator_fee, source_payment_method_id, destination_payment_method_id, provider_metadata, provider_transfer_id, idempotency_key, wallet_id",
          )
          .eq("tenant_id", tenantId!)
          .order("created_at", { ascending: false })
          .limit(limit),
        supabase
          .from("payment_wallets")
          .select("id, tenant_id, wallet_type, environment, provider_payment_method_id, provider_wallet_id, provider_metadata")
          .eq("tenant_id", tenantId!)
          .eq("wallet_type", "operating")
          .eq("environment", walletEnvironment),
        supabase
          .from("payment_provider_methods")
          .select("id, tenant_id, provider_payment_method_id, last_four, bank_name, rail_payment_method_ids, is_default, connection_status")
          .eq("tenant_id", tenantId!),
        supabase
          .from("tenant_maintenance_payments")
          .select("id, tenant_id, amount_cents, status, notes, created_at, period_start, period_end, submitted_at")
          .eq("tenant_id", tenantId!)
          .order("created_at", { ascending: false })
          .limit(12),
        // Invoices a customer is paying through the hosted link write no payment_transfers row.
        supabase
          .from("moov_invoices")
          .select("id, tenant_id, environment, status, total_amount, paid_amount, invoice_number, customer_name, paid_at, sent_at, last_synced_at, updated_at, created_at")
          .eq("tenant_id", tenantId!)
          .order("created_at", { ascending: false })
          .limit(200),
        // Payments other organizations sent into this wallet (SQL 144): their legs are the sender's rows,
        // so the transfers read above never has them. Empty until SQL 144 and its API are live.
        fetchIncomingTransfers(supabase, tenantId!),
      ]);

      if (transfersRes.error) throw transfersRes.error;
      if (walletRes.error) throw walletRes.error;

      const rows = (transfersRes.data ?? []) as WalletOpsTransfer[];
      let wallet: PaymentWalletRow | null = null;
      try {
        wallet = selectPaymentWallet((walletRes.data ?? []) as PaymentWalletRow[], {
          tenantId: tenantId!,
          walletType: "operating",
          environment: walletEnvironment,
        });
      } catch (error) {
        if (!(error instanceof PaymentWalletSelectionError) || error.code !== "ambiguous_wallet") {
          throw error;
        }
        wallet = null;
      }
      const methods = ((methodsRes.error ? [] : methodsRes.data ?? []) as PaymentMethodLabel[]).filter(
        (row) => !row.tenant_id || row.tenant_id === tenantId,
      );
      const walletMeta = (wallet?.provider_metadata || {}) as Record<string, unknown>;
      const tenantWalletPaymentMethodId = String(wallet?.provider_payment_method_id || "").trim() || null;
      const extraWalletIds = [
        walletMeta.wallet_payment_method_id,
        walletMeta.payment_method_id,
      ]
        .map((value) => String(value || "").trim())
        .filter(Boolean);

      const occurrences: BillingOccurrenceRow[] = ((billingRes.error ? [] : billingRes.data ?? []) as Array<{
        id: string;
        tenant_id: string;
        amount_cents: number;
        status?: string | null;
        notes?: string | null;
        created_at?: string | null;
        period_start?: string | null;
      }>)
        .filter((row) => row.tenant_id === tenantId)
        .map((row) => ({
          id: row.id,
          tenant_id: row.tenant_id,
          amount_cents: row.amount_cents,
          status: row.status,
          notes: row.notes,
          created_at: row.created_at,
          occurrence_kind: "monthly_subscription",
          billing_period: String(row.period_start || "").slice(0, 7) || null,
        }));

      const summary = summarizeWalletOps({
        tenantId: tenantId!,
        tenantWalletPaymentMethodId,
        tenantWalletPaymentMethodIds: extraWalletIds,
        transfers: rows.filter((row) => !row.tenant_id || row.tenant_id === tenantId),
        methods,
        occurrences,
        tenantName: tenant?.name || "Organization",
      });

      const invoiceRows = (invoicesRes.error ? [] : invoicesRes.data ?? []) as InvoiceActivitySourceRow[];
      const invoices = invoicesInFlight(invoiceRows, { tenantId: tenantId!, environment: walletEnvironment });
      // Paid invoices write no transfer or ledger row: they show in activity from the invoice itself.
      const invoiceActivity = invoiceWalletActivity(invoiceRows, { tenantId: tenantId!, environment: walletEnvironment });
      const invoicePendingInCents = invoices.reduce((sum, row) => sum + row.pending_cents, 0);
      // Credits from partners: "From <sender>", pending until completed, returned shown as returned.
      const incomingActivity = incomingWalletActivity(incomingRows, { environment: walletEnvironment });

      return {
        transfers: rows,
        classified: summary.transfers,
        billing: summary.billing as BillingActivity[],
        pendingOutCents: summary.pendingOutCents,
        pendingInCents: summary.pendingInCents + invoicePendingInCents,
        transferPendingInCents: summary.pendingInCents,
        invoicePendingInCents,
        invoicesInFlight: invoices,
        invoiceActivity,
        incomingActivity,
        tenantWalletPaymentMethodId,
      };
    },
  });
}

/**
 * Paid invoices for Payments & Financials revenue: money a customer paid into this organization's
 * wallet through an invoice's hosted payment link (no payment_transfers row exists for it). Only
 * the live payments environment counts, the same one WalletOps shows; with no payment provider the
 * list is empty.
 */
export function usePaidInvoiceRevenue() {
  const { tenantId, enabled, tenantMoovEnvironment, environmentReady } = usePaymentProviderEligibility();
  const hostname = typeof window === "undefined" ? "" : window.location.hostname;
  const environment = resolveWalletOpsEnvironment({
    hostname,
    tenantMoovEnvironment,
    appUrl: import.meta.env.VITE_APP_URL,
  });

  return useQuery({
    queryKey: ["paid-invoice-revenue", tenantId, environment],
    enabled: !!tenantId && enabled && environmentReady,
    staleTime: 30_000,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("moov_invoices")
        .select("id, tenant_id, environment, status, total_amount, paid_amount, invoice_number, customer_name, paid_at, last_synced_at, updated_at, created_at")
        .eq("tenant_id", tenantId!)
        .order("created_at", { ascending: false })
        .limit(1000);
      if (error) throw error;
      return paidInvoiceRevenue((data ?? []) as InvoiceActivitySourceRow[], { tenantId: tenantId!, environment });
    },
  });
}

/**
 * Invoice statuses only change when someone syncs them from the provider (there is no invoice
 * webhook), so opening WalletOps asks for the current status of the organization's open invoices
 * once. Best effort: a failure leaves the last synced statuses in place.
 */
export function useSyncOpenInvoicesOnOpen() {
  const { tenantId, enabled, environmentReady } = usePaymentProviderEligibility();
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!tenantId || !enabled || !environmentReady) return;
    let cancelled = false;
    supabase.functions
      .invoke("moov-invoice", { body: { action: "sync", tenant_id: tenantId } })
      .then(({ data, error }) => {
        if (cancelled || error || (data as any)?.error) return;
        queryClient.invalidateQueries({ queryKey: ["wallet-ops-transfers"] });
        queryClient.invalidateQueries({ queryKey: ["moov-invoices", tenantId] });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [tenantId, enabled, environmentReady, queryClient]);
}

/**
 * Asks the provider for the live status of every in-flight transfer and
 * refreshes the local view with the answer.
 */
export function useRefreshTransferStatuses() {
  const { tenantId } = usePaymentProviderEligibility();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async () => {
      if (!tenantId) throw new Error("Your company hasn't loaded yet. Wait a moment and try again.");
      const { data, error } = await supabase.functions.invoke("moov-transfer-status", {
        body: { tenant_id: tenantId },
      });
      if (error) throw new Error(await invokeErrorMessage(error, data, "We couldn't check the status. Try again."));
      if ((data as any)?.success === false) {
        throw new Error((data as any)?.error ?? "We couldn't check the status. Try again.");
      }
      return data as { checked: number; updated: number; results: any[] };
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["wallet-ops-transfers"] });
      queryClient.invalidateQueries({ queryKey: ["wallet-running-balance"] });
      queryClient.invalidateQueries({ queryKey: ["payment-wallet"] });
    },
  });
}

export interface WalletOpsReadiness {
  overall: WalletOpsReadinessState;
  canMoveMoney: boolean;
  checks: { id: string; label: string; state: WalletOpsReadinessState }[];
}

/** Compact readiness summary for the WalletOps shortcut card. */
export function useWalletOpsReadiness() {
  const { tenantId, enabled } = usePaymentProviderEligibility();

  return useQuery<WalletOpsReadiness | null>({
    queryKey: ["wallet-ops-readiness", tenantId],
    enabled: !!tenantId && enabled,
    staleTime: 60_000,
    retry: false,
    queryFn: async () => {
      const { data, error } = await supabase.functions.invoke("moov-readiness", {
        body: { tenant_id: tenantId },
      });
      if (error) throw error;
      const readiness = (data as any)?.readiness;
      if (!readiness) return null;
      return {
        overall: readiness.overall as WalletOpsReadinessState,
        canMoveMoney: !!readiness.canMoveMoney,
        checks: (readiness.checks ?? []).map((c: any) => ({
          id: c.id,
          label: c.label,
          state: c.state as WalletOpsReadinessState,
        })),
      };
    },
  });
}

export interface RunningBalancePoint {
  id: string;
  created_at: string;
  label: string;
  direction: "credit" | "debit";
  amount_cents: number;
  balance_cents: number;
}

/**
 * Chronological running balance for the current organization's wallet,
 * straight from `payment_wallet_ledger` (balance_after_cents is authoritative).
 */
export function useWalletRunningBalance(walletType: "operating" | "trust" = "operating", limit = 60) {
  const { tenantId, enabled, tenantMoovEnvironment, environmentReady } = usePaymentProviderEligibility();
  const hostname = typeof window === "undefined" ? "" : window.location.hostname;
  const walletEnvironment = resolveWalletOpsEnvironment({
    hostname,
    tenantMoovEnvironment,
    appUrl: import.meta.env.VITE_APP_URL,
  });

  return useQuery({
    queryKey: ["wallet-running-balance", tenantId, walletType, walletEnvironment, limit],
    enabled: !!tenantId && enabled && environmentReady,
    staleTime: 30_000,
    queryFn: async () => {
      const { data: walletRows, error: walletError } = await supabase
        .from("payment_wallets")
        .select("id, tenant_id, wallet_type, environment")
        .eq("tenant_id", tenantId!)
        .eq("wallet_type", walletType)
        .eq("environment", walletEnvironment);
      if (walletError) throw walletError;
      let wallet: PaymentWalletRow | null = null;
      try {
        wallet = selectPaymentWallet((walletRows ?? []) as PaymentWalletRow[], {
          tenantId: tenantId!,
          walletType,
          environment: walletEnvironment,
        });
      } catch (selectionError) {
        if (
          !(selectionError instanceof PaymentWalletSelectionError)
          || selectionError.code !== "ambiguous_wallet"
        ) {
          throw selectionError;
        }
        wallet = null;
      }
      if (!wallet?.id) return { points: [] as RunningBalancePoint[] };

      const { data, error } = await supabase
        .from("payment_wallet_ledger")
        .select("id, created_at, entry_type, direction, amount_cents, balance_after_cents, memo")
        .eq("wallet_id", wallet.id)
        .order("created_at", { ascending: false })
        .limit(limit);
      if (error) throw error;

      const points: RunningBalancePoint[] = (data ?? [])
        .slice()
        .reverse()
        .map((r: any) => ({
          id: r.id,
          created_at: r.created_at,
          label: r.memo || r.entry_type,
          direction: r.direction,
          amount_cents: Number(r.amount_cents || 0),
          balance_cents: Number(r.balance_after_cents || 0),
        }));

      return { points };
    },
  });
}

async function invokeErrorMessage(
  error: { message?: string; context?: { json?: () => Promise<any> } },
  data: unknown,
  fallback: string,
): Promise<string> {
  const payload = data && typeof data === "object" ? (data as { error?: string; message?: string }) : null;
  if (payload?.error) return payload.error;
  if (payload?.message) return payload.message;
  try {
    const parsed = await error?.context?.json?.();
    if (parsed?.error) return String(parsed.error);
    if (parsed?.message) return String(parsed.message);
  } catch {
    /* keep the original message */
  }
  const msg = error?.message ?? fallback;
  if (/non-2xx|edge function/i.test(msg)) return fallback;
  return msg;
}
