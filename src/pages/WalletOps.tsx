import { useState } from "react";
import { Link } from "react-router-dom";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import {
  ArrowDownLeft,
  ArrowUpRight,
  Banknote,
  Clock,
  Gauge,
  Landmark,
  Loader2,
  Power,
  PowerOff,
  RefreshCw,
  Wallet,
} from "lucide-react";
import { useWallet } from "@/hooks/useWallet";
import { useSweepConfig } from "@/hooks/useSweepConfig";
import {
  useSyncOpenInvoicesOnOpen,
  useWalletOpsTransfers,
} from "@/hooks/useWalletOps";

import { usePaymentProviderEligibility } from "@/hooks/usePaymentProviderEligibility";
import { useCurrentTenantMembership } from "@/hooks/useCurrentTenantMembership";
import { useTenant } from "@/contexts/TenantContext";
import { useToast } from "@/hooks/use-toast";
import { SWEEP_RAIL_LABEL } from "@/lib/payments/sweeps";
import { automaticPayoutControl, settlementBankTile, summarizeSweepActivity, sweepAmountCents, sweepTimestamp } from "@/lib/payments/walletSweepActivity";
import { WalletPanel } from "@/components/payments/WalletPanel";
import { AutoFundingPanel, WalletBalanceStats } from "@/components/payments/AutoFundingPanel";
import { TransferToBankDialog } from "@/components/payments/TransferToBankDialog";

import { MoovTreasuryPanel } from "@/components/payments/MoovTreasuryPanel";
import { PAYMENT_FLAGS } from "@/lib/payments/featureFlags";

import { isCheckOpsHost } from "@/lib/checkopsHost";
import { displayCaseOrNull } from "@/lib/displayCase";
import { transferDisplayStatus, transferIssueText } from "@/lib/payments/transferReturn";
import { formatWalletMoney, operatingBalanceLabel } from "@/lib/payments/operatingBalance";

// Shared with the Checks page header balance: one format, one rule.
const money = formatWalletMoney;

const ENTRY_LABEL: Record<string, string> = {
  funding: "Balance funded",
  payout: "Payout",
  settlement_received: "Settlement received",
  fee: "Platform fee",
  adjustment: "Adjustment",
  sweep: "Sweep to bank",
  wallet_withdrawal: "Transfer to bank",
};

const STATUS_TONE: Record<string, string> = {
  completed: "border-emerald-500/40 text-emerald-500 bg-emerald-500/5",
  settled: "border-emerald-500/40 text-emerald-500 bg-emerald-500/5",
  pending: "border-amber-500/40 text-amber-500 bg-amber-500/5",
  processing: "border-amber-500/40 text-amber-500 bg-amber-500/5",
  submitted: "border-sky-500/40 text-sky-500 bg-sky-500/5",
  failed: "border-destructive/40 text-destructive bg-destructive/5",
  returned: "border-destructive/40 text-destructive bg-destructive/5",
  canceled: "border-muted-foreground/30 text-muted-foreground",
};

// Funding & Billing is hidden for now (owner request). Its billing rows still show in
// Recent Wallet Activity. Set to true to bring the section back.
const SHOW_FUNDING_AND_BILLING = false;

// Automatic payouts are hidden: see PAYMENT_FLAGS.SHOW_AUTOMATIC_PAYOUTS (src/lib/payments/featureFlags.ts).
const SHOW_AUTOMATIC_PAYOUTS = PAYMENT_FLAGS.SHOW_AUTOMATIC_PAYOUTS;
// The "Manage sweeps" button is shown on its own: see PAYMENT_FLAGS.SHOW_SWEEPS_BUTTON.
const SHOW_SWEEPS_BUTTON = PAYMENT_FLAGS.SHOW_SWEEPS_BUTTON;
// The "Transfer to bank" button (operating wallet → default bank): see PAYMENT_FLAGS.SHOW_WALLET_WITHDRAW.
const SHOW_WALLET_WITHDRAW = PAYMENT_FLAGS.SHOW_WALLET_WITHDRAW;

const READINESS_COPY: Record<string, { label: string; tone: string }> = {
  ready: { label: "Ready", tone: "border-emerald-500/40 text-emerald-500 bg-emerald-500/5" },
  pending: { label: "Pending", tone: "border-amber-500/40 text-amber-500 bg-amber-500/5" },
  action_required: { label: "Action required", tone: "border-destructive/40 text-destructive bg-destructive/5" },
  not_started: { label: "Not started", tone: "border-muted-foreground/30 text-muted-foreground" },
};

// Quiet outlined action that looks the same in light and dark mode (the app's "outline"
// variant is a filled dark button). "Add funds" uses the green success variant as the main action.
const QUIET_ACTION =
  "h-10 flex-1 gap-2 rounded-xl !border-border !bg-transparent !text-foreground hover:!bg-muted hover:!text-foreground";

type ActivityFilter = "all" | "in" | "out";

const ACTIVITY_FILTERS: { value: ActivityFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "in", label: "Money in" },
  { value: "out", label: "Money out" },
];

function SectionCard({
  title,
  description,
  icon,
  accent,
  action,
  children,
}: {
  title: string;
  description?: string;
  icon: React.ReactNode;
  /** Background and text colour of the icon chip beside the title. */
  accent: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <Card className="min-w-0 overflow-hidden rounded-2xl border-border/60 shadow-sm">
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3 space-y-0 p-5 pb-3">
        <div className="flex min-w-0 items-center gap-3">
          <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${accent}`}>
            {icon}
          </span>
          <div className="min-w-0">
            <CardTitle className="flex min-w-0 items-center gap-2 text-base font-semibold">
              {title}
            </CardTitle>
            {description && <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>}
          </div>
        </div>
        {action}
      </CardHeader>
      <CardContent className="space-y-4 p-5 pt-2">{children}</CardContent>
    </Card>
  );
}

export default function WalletOps() {
  const { tenant } = useTenant();
  // Owner policy: every member of the tenant is a user with the same rights.
  const { isMember: isAdmin } = useCurrentTenantMembership();
  const { toast } = useToast();
  const { enabled, isLoading: eligibilityLoading } = usePaymentProviderEligibility();

  const { wallet, ledger, isLoading: walletLoading, setupRequired, refresh: refreshWallet } =
    useWallet("operating");
  const {
    config,
    settlementMethod,
    history,
    historyUnavailable,
    stale,
    isLoading: sweepSnapshotLoading,
    error: sweepSnapshotError,
    refresh: refreshSweeps,
    disable: disableSweeps,
    enable: enableSweeps,
  } = useSweepConfig("operating");
  const { data: transferData, isLoading: transfersLoading } = useWalletOpsTransfers();
  useSyncOpenInvoicesOnOpen();
  const [activityFilter, setActivityFilter] = useState<ActivityFilter>("all");


  const refreshingBalances = refreshWallet.isPending || refreshSweeps.isPending;

  const tenantBase = tenant?.slug
    ? isCheckOpsHost()
      ? `/${tenant.slug}`
      : `/wl/${tenant.slug}`
    : "";

  const syncFailed = wallet?.status === "sync_failed";
  const balanceLabel = operatingBalanceLabel({ wallet, setupRequired });

  const payoutControl = automaticPayoutControl(config);
  const settlementTile = settlementBankTile({
    settlementMethod,
    isLoading: sweepSnapshotLoading,
    error: sweepSnapshotError,
    displayName: displayCaseOrNull,
  });
  const sweepsOn = payoutControl.sweepsOn;

  const lastSweep = (history ?? []).find((row) => sweepAmountCents(row) > 0) ?? history?.[0];
  const sweepActivity = summarizeSweepActivity({
    sweeps: history,
    knownTransferIds: (transferData?.classified ?? []).map((row) => row.transfer.provider_transfer_id),
    settlementLabel: settlementMethod
      ? `${displayCaseOrNull(settlementMethod.bank_name) ?? "Bank"} ••••${settlementMethod.last_four ?? "----"}`
      : "Connected bank",
  });
  const minimumCents = config?.minimum_balance_cents ?? 0;
  const billingActivity = transferData?.billing ?? [];
  const classifiedTransfers = transferData?.classified ?? [];
  const fundingBank = settlementMethod
    ? `${displayCaseOrNull(settlementMethod.bank_name) ?? "Bank"} ••••${settlementMethod.last_four ?? "----"}`
    : "Not connected";
  const billingTransferKeys = new Set(
    billingActivity.flatMap((row) => row.transfer_ids.map((id) => String(id))),
  );

  const recentActivity = [
    ...billingActivity.map((bill) => ({
      key: `billing-${bill.id}`,
      // When the bill happened, never "now": a bill without a timestamp used to sort
      // above newer activity such as a just-submitted wallet funding.
      at: bill.at ?? (bill.period ? `${bill.period}-01T00:00:00Z` : "1970-01-01T00:00:00Z"),
      title: "ChecksOps Billing",
      subtitle: bill.period_label,
      detail: `Funding: ChecksOps Wallet ${money(bill.wallet_cents)} + ${fundingBank} ${money(bill.bank_cents)}`,
      route: `To: ChecksOps`,
      kind: "billing" as const,
      credit: false,
      amountCents: bill.amount_cents,
      balanceCents: null as number | null,
      status: bill.status,
      issue: null as string | null,
      walletCents: bill.wallet_cents,
      bankCents: bill.bank_cents,
    })),
    ...classifiedTransfers
      .filter((row) => {
        if (row.billing) return false;
        const providerId = String(row.transfer.provider_transfer_id || "");
        return !billingTransferKeys.has(providerId) && !billingTransferKeys.has(row.transfer.id);
      })
      .map((row) => ({
        key: `transfer-${row.transfer.id}`,
        at: row.transfer.created_at || new Date().toISOString(),
        title: row.purpose,
        subtitle: new Date(row.transfer.created_at || Date.now()).toLocaleString(),
        detail: `${row.from_label} → ${row.to_label}`,
        route: `${row.from_label} → ${row.to_label}`,
        kind: "transfer" as const,
        credit: row.isWalletDestination && !row.isWalletSource,
        amountCents: row.amountCents,
        balanceCents: null as number | null,
        status: transferDisplayStatus(row.transfer),
        issue: transferIssueText(row.transfer),
        walletCents: null as number | null,
        bankCents: null as number | null,
      })),
    ...ledger.map((entry) => ({
      key: `ledger-${entry.id}`,
      at: entry.created_at,
      title: ENTRY_LABEL[entry.entry_type] ?? entry.entry_type,
      subtitle: new Date(entry.created_at).toLocaleString(),
      detail: null as string | null,
      route: null as string | null,
      kind: "ledger" as const,
      credit: entry.direction === "credit",
      amountCents: entry.amount_cents,
      balanceCents: entry.balance_after_cents,
      status: null as string | null,
      issue: null as string | null,
      walletCents: null as number | null,
      bankCents: null as number | null,
    })),
    ...(transferData?.invoiceActivity ?? []).map((row) => ({
      key: row.key,
      at: row.at,
      title: row.title,
      subtitle: row.subtitle,
      detail: null as string | null,
      route: null as string | null,
      kind: "invoice" as const,
      credit: true,
      amountCents: row.amountCents,
      balanceCents: null as number | null,
      status: row.status,
      issue: null as string | null,
      walletCents: null as number | null,
      bankCents: null as number | null,
    })),
    ...(transferData?.incomingActivity ?? []).map((row) => ({
      key: row.key,
      at: row.at,
      title: row.title,
      subtitle: row.subtitle,
      detail: null as string | null,
      route: null as string | null,
      kind: "incoming" as const,
      credit: true,
      amountCents: row.amountCents,
      balanceCents: null as number | null,
      status: row.status,
      issue: null as string | null,
      walletCents: null as number | null,
      bankCents: null as number | null,
    })),
    ...sweepActivity.rows.map((row) => ({
      key: row.key,
      at: row.at,
      title: row.title,
      subtitle: row.subtitle,
      detail: row.detail,
      route: row.detail,
      kind: "sweep" as const,
      credit: false,
      amountCents: row.amountCents,
      balanceCents: null as number | null,
      status: row.status,
      issue: null as string | null,
      walletCents: null as number | null,
      bankCents: null as number | null,
    })),
  ]
    .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())
    .slice(0, 12);

  const visibleActivity = recentActivity.filter((item) =>
    activityFilter === "all" ? true : activityFilter === "in" ? item.credit : !item.credit,
  );


  async function handleRefreshBalances() {
    try {
      await Promise.all([
        refreshWallet.mutateAsync(),
        refreshSweeps.mutateAsync(),
      ]);
      toast({ title: "Balances refreshed" });
    } catch (e) {
      toast({
        title: "Could not refresh balances",
        description: (e as Error).message,
        variant: "destructive",
      });
    }
  }

  if (!eligibilityLoading && !enabled) {
    return (
      <div className="mx-auto max-w-3xl p-4">
        <SectionCard title="ChecksOps Wallet" icon={<Wallet className="h-4 w-4" />} accent="bg-primary/10 text-primary">
          <p className="text-sm text-muted-foreground">
            ChecksOps Wallet and treasury operations aren't turned on for {tenant?.name ?? "your organization"} yet.
            Finish setting up your payment account and this dashboard activates automatically.
          </p>
          <Button asChild>
            <Link to={`${tenantBase}/payments`}>Go to Payment Account</Link>
          </Button>
        </SectionCard>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Hero */}
      <div className="relative overflow-hidden rounded-2xl border border-border/60 bg-gradient-to-br from-primary/10 via-card to-card p-5 shadow-sm md:p-7">
        <div
          aria-hidden
          className="pointer-events-none absolute -right-20 -top-24 h-64 w-64 rounded-full bg-primary/10 blur-3xl"
        />
        <div className="relative flex flex-col gap-5 md:flex-row md:items-end md:justify-between">
          <div className="min-w-0 space-y-3">
            <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
              <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-primary/10 text-primary">
                <Wallet className="h-3.5 w-3.5" />
              </span>
              ChecksOps Wallet
            </div>
            <div>
              <p className="text-sm text-muted-foreground">Available operating balance</p>
              <div className="mt-1 break-words text-4xl font-semibold tracking-tight tabular-nums md:text-5xl">
                {walletLoading ? "…" : balanceLabel}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Badge
                variant="outline"
                className={`gap-1.5 rounded-full ${
                  syncFailed
                    ? READINESS_COPY.pending.tone
                    : wallet?.status === "active"
                      ? READINESS_COPY.ready.tone
                      : READINESS_COPY.not_started.tone
                }`}
              >
                <span className="h-1.5 w-1.5 rounded-full bg-current" />
                {syncFailed
                  ? "Pending sync"
                  : wallet?.status === "active"
                    ? "Balance active"
                    : setupRequired
                      ? "Setup in progress"
                      : (wallet?.status ?? "Not set up")}
              </Badge>
              {wallet?.last_synced_at && !syncFailed && (
                <span className="text-xs text-muted-foreground">
                  Synced {new Date(wallet.last_synced_at).toLocaleString()}
                </span>
              )}
            </div>
          </div>

          <Button
            variant="outline"
            className="h-10 self-start rounded-full bg-background/70 px-4 backdrop-blur md:self-auto"
            disabled={refreshingBalances}
            onClick={handleRefreshBalances}
          >
            {refreshingBalances ? (
              <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="mr-2 h-3.5 w-3.5" />
            )}
            Refresh balances
          </Button>
        </div>
      </div>

      {SHOW_FUNDING_AND_BILLING && (
        <SectionCard
          title="Funding & Billing"
          icon={<Landmark className="h-4 w-4" />}
          accent="bg-primary/10 text-primary"
        >
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 text-sm">
            <div>
              <p className="text-[10px] font-bold tracking-wider text-muted-foreground">ChecksOps Wallet</p>
              <p className="mt-0.5 break-words font-medium">{walletLoading ? "…" : balanceLabel}</p>
              <p className="text-xs text-muted-foreground">Available operating balance</p>
            </div>
            <div>
              <p className="text-[10px] font-bold tracking-wider text-muted-foreground">Primary funding account</p>
              <p className="mt-0.5 break-words font-medium">{fundingBank}</p>
              <p className="text-xs text-muted-foreground">Connected bank for this organization</p>
            </div>
            <div>
              <p className="text-[10px] font-bold tracking-wider text-muted-foreground">ChecksOps billing</p>
              <p className="mt-0.5 break-words font-medium">ChecksOps Wallet first, then connected bank for the remainder</p>
              <p className="text-xs text-muted-foreground">
                Money in your ChecksOps Wallet is used first. Any remainder is collected from {fundingBank}.
              </p>
            </div>
            <div>
              <p className="text-[10px] font-bold tracking-wider text-muted-foreground">Automatic payouts</p>
              <p className="mt-0.5 break-words font-medium">{sweepsOn ? "On" : "Off"}</p>
              <p className="text-xs text-muted-foreground">
                {sweepsOn
                  ? "When this is on, leftover money in your ChecksOps Wallet is sent to your bank every day. You do not tap Send."
                  : "Leftover money stays in your ChecksOps Wallet until you move it."}
              </p>
            </div>
            <div>
              <p className="text-[10px] font-bold tracking-wider text-muted-foreground">Minimum retained balance</p>
              <p className="mt-0.5 break-words font-medium">{money(minimumCents)}</p>
              {sweepsOn && (
                <p className="text-xs text-muted-foreground">
                  Anything above this is paid out automatically.
                </p>
              )}
            </div>
          </div>
          {billingActivity.length > 0 && (
            <div className="divide-y rounded-md border">
              {billingActivity.map((bill) => (
                <div key={bill.id} className="flex flex-col gap-1 px-3 py-2.5 text-sm sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <p className="font-medium">ChecksOps Billing</p>
                    <p className="text-xs text-muted-foreground">{bill.period_label}</p>
                    <p className="text-xs text-muted-foreground">
                      Funding: ChecksOps Wallet {money(bill.wallet_cents)} + {fundingBank} {money(bill.bank_cents)}
                    </p>
                    <p className="text-xs text-muted-foreground">To: ChecksOps</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Badge
                      variant="outline"
                      className={`text-[10px] ${STATUS_TONE[bill.status.toLowerCase()] ?? "border-amber-500/40 text-amber-500 bg-amber-500/5"}`}
                    >
                      {bill.status}
                    </Badge>
                    <span className="font-semibold">{money(bill.amount_cents)}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </SectionCard>
      )}

      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
        {/* ChecksOps Wallet & Treasury */}
        <SectionCard
          title="ChecksOps Wallet & Treasury"
          description="Your ChecksOps Wallet balance and moving money to and from your bank"
          icon={<Landmark className="h-4 w-4" />}
          accent="bg-sky-500/10 text-sky-600 dark:text-sky-400"
          action={
            SHOW_AUTOMATIC_PAYOUTS ? (
              <Badge variant="outline" className={sweepsOn ? STATUS_TONE.completed : "border-muted-foreground/30 text-muted-foreground"}>
                {sweepsOn ? "Automatic payouts on" : "Automatic payouts off"}
              </Badge>
            ) : undefined
          }
        >
          <WalletBalanceStats />

          <div className="grid grid-cols-2 gap-3 text-sm">
            <div className="col-span-2 flex min-w-0 items-center gap-3 rounded-xl border border-border/60 p-3">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
                <Landmark className="h-4 w-4" />
              </span>
              <div className="min-w-0">
                <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Settlement bank</p>
                <p className="break-words font-medium">{settlementTile.text}</p>
                {settlementTile.note && (
                  <p className="text-xs text-muted-foreground">{settlementTile.note}</p>
                )}
              </div>
            </div>
            {SHOW_AUTOMATIC_PAYOUTS && (
              <>
              <div className="min-w-0 rounded-xl bg-muted/40 p-3">
                <p className="text-[10px] font-bold tracking-wider text-muted-foreground">Minimum retained</p>
                <p className="mt-0.5 break-words font-medium">{money(minimumCents)}</p>
              </div>
              <div className="min-w-0 rounded-xl bg-muted/40 p-3">
                <p className="text-[10px] font-bold tracking-wider text-muted-foreground">Payout speed</p>
                <p className="mt-0.5 break-words font-medium">
                  {config?.push_rail ? (SWEEP_RAIL_LABEL[config.push_rail] ?? config.push_rail) : "Not set"}
                </p>
              </div>
              <div className="min-w-0 rounded-xl bg-muted/40 p-3">
                <p className="text-[10px] font-bold tracking-wider text-muted-foreground">Last automatic payout</p>
                <p className="mt-0.5 break-words font-medium">
                  {lastSweep
                    ? `${money(sweepAmountCents(lastSweep))}${sweepTimestamp(lastSweep) ? ` · ${new Date(sweepTimestamp(lastSweep)!).toLocaleDateString()}` : ""}`
                    : historyUnavailable
                      ? "Couldn't load"
                      : "None yet"}
                </p>
              </div>
              </>
            )}
          </div>

          {stale && (
            <p className="text-xs text-muted-foreground">
              Showing the last known settings — we couldn't reach the banking network just now.
            </p>
          )}

          <div className="space-y-2">
            <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Move money</p>
          <div className="flex flex-wrap gap-2">
            {SHOW_AUTOMATIC_PAYOUTS && payoutControl.show && (
              <Button
                variant="outline"
                className="h-10 flex-1 gap-2 rounded-xl"
                disabled={disableSweeps.isPending || enableSweeps.isPending || refreshSweeps.isPending}
                onClick={async () => {
                  const turningOff = payoutControl.action === "disable";
                  try {
                    if (turningOff) {
                      await disableSweeps.mutateAsync();
                    } else {
                      await enableSweeps.mutateAsync();
                    }
                    try {
                      await refreshSweeps.mutateAsync();
                    } catch {
                      /* mutation already invalidated the query; do not claim failure */
                    }
                    toast({
                      title: turningOff ? "Automatic payouts turned off" : "Automatic payouts turned on",
                      description: turningOff
                        ? "Leftover money will stay in your ChecksOps Wallet until you move it."
                        : "Leftover money in your ChecksOps Wallet will be sent to your bank on the next daily sweep.",
                    });
                  } catch (e) {
                    toast({
                      title: turningOff
                        ? "Could not turn off automatic payouts"
                        : "Could not turn on automatic payouts",
                      description: (e as Error).message,
                      variant: "destructive",
                    });
                  }
                }}
              >
                {disableSweeps.isPending || enableSweeps.isPending ? (
                  <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" />
                ) : payoutControl.action === "disable" ? (
                  <PowerOff className="h-4 w-4" />
                ) : (
                  <Power className="h-4 w-4" />
                )}
                {payoutControl.action === "disable"
                  ? "Turn off automatic payouts"
                  : "Turn on automatic payouts"}
              </Button>
            )}
            {SHOW_SWEEPS_BUTTON && (
              <Dialog>
                <DialogTrigger asChild>
                  <Button variant="outline" className={QUIET_ACTION}>
                    <Gauge className="h-4 w-4" />
                    Manage sweeps
                  </Button>
                </DialogTrigger>
                <DialogContent className="max-h-[85dvh] max-w-3xl overflow-y-auto">
                  <DialogHeader>
                    <DialogTitle>Treasury sweeps</DialogTitle>
                  </DialogHeader>
                  <MoovTreasuryPanel />
                </DialogContent>
              </Dialog>
            )}

            <Dialog>
              <DialogTrigger asChild>
                <Button variant="success" className="h-10 flex-1 gap-2 rounded-xl">
                  <Banknote className="h-4 w-4" />
                  Add funds
                </Button>
              </DialogTrigger>
              <DialogContent className="max-h-[85dvh] max-w-3xl overflow-y-auto">
                <DialogHeader>
                  <DialogTitle>ChecksOps Wallet</DialogTitle>
                </DialogHeader>
                <WalletPanel />
              </DialogContent>
            </Dialog>

            {SHOW_WALLET_WITHDRAW && (
              <TransferToBankDialog
                availableCents={syncFailed ? 0 : (wallet?.available_cents ?? 0)}
                walletActive={wallet?.status === "active" && !setupRequired}
                onTransferred={() => refreshWallet.mutateAsync()}
                triggerClassName={QUIET_ACTION}
              />
            )}
          </div>
          </div>
        </SectionCard>

        {/* Automatic funding */}
        <SectionCard
          title="Automatic Funding"
          description="Rules for topping up your ChecksOps Wallet from your bank"
          icon={<Banknote className="h-4 w-4" />}
          accent="bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
        >
          <AutoFundingPanel canEdit={isAdmin} />
        </SectionCard>

        {/* Recent activity — large box in place of the old payout-preference slot */}
        <div className="min-w-0 lg:col-span-2">
          <SectionCard
            title="Recent ChecksOps Wallet Activity"
            description="Updates automatically"
            icon={<Clock className="h-4 w-4" />}
            accent="bg-violet-500/10 text-violet-600 dark:text-violet-400"
            action={
              // Transfer statuses arrive from Moov's webhooks; production has no manual
              // status check (moov-transfer-status is sandbox-only), so no button here.
              <div className="inline-flex rounded-full bg-muted p-1" role="tablist" aria-label="Filter activity">
                {ACTIVITY_FILTERS.map((f) => (
                  <button
                    key={f.value}
                    type="button"
                    role="tab"
                    aria-selected={activityFilter === f.value}
                    onClick={() => setActivityFilter(f.value)}
                    className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                      activityFilter === f.value
                        ? "bg-background text-foreground shadow-sm"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            }
          >
            {recentActivity.length === 0 ? (
              <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed p-8 text-center">
                <Clock className="h-5 w-5 text-muted-foreground" />
                <p className="max-w-md text-sm text-muted-foreground">
                  No ChecksOps Wallet activity yet. Billing, funding, invoice payments, partner payments, payouts, transfers, and bank sweeps appear here.
                </p>
              </div>
            ) : visibleActivity.length === 0 ? (
              <p className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">
                Nothing here for this filter yet.
              </p>
            ) : (
              <div className="max-h-[28rem] divide-y overflow-y-auto rounded-xl border">
                {visibleActivity.map((item) => (
                  <div key={item.key} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2.5 text-sm">
                    <span
                      className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full ${
                        item.credit
                          ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                          : "bg-muted text-muted-foreground"
                      }`}
                    >
                      {item.credit ? <ArrowDownLeft className="h-4 w-4" /> : <ArrowUpRight className="h-4 w-4" />}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="break-words font-medium">{item.title}</p>
                      <p className="break-words text-xs text-muted-foreground">{item.subtitle}</p>
                      {item.detail && (
                        <p className="break-words text-xs text-muted-foreground">{item.detail}</p>
                      )}
                      {item.issue && (
                        <p className="break-words text-xs text-destructive">{item.issue}</p>
                      )}
                      {item.kind === "billing" && item.walletCents != null && item.bankCents != null && (
                        <p className="text-xs text-muted-foreground">
                          ChecksOps Wallet {money(item.walletCents)} · Bank {money(item.bankCents)}
                        </p>
                      )}
                    </div>
                    {item.kind === "ledger" ? (
                      <div className="shrink-0 text-right">
                        <p className={item.credit ? "font-semibold tabular-nums text-emerald-600 dark:text-emerald-400" : "font-semibold tabular-nums"}>
                          {item.credit ? "+" : "−"}
                          {money(item.amountCents)}
                        </p>
                        {item.balanceCents != null && (
                          <p className="text-[11px] text-muted-foreground">
                            Balance {money(item.balanceCents)}
                          </p>
                        )}
                      </div>
                    ) : (
                      <div className="flex shrink-0 items-center gap-2">
                        <Badge
                          variant="outline"
                          className={`rounded-full text-[10px] capitalize ${STATUS_TONE[(item.status ?? "").toLowerCase()] ?? "border-muted-foreground/30 text-muted-foreground"}`}
                        >
                          {item.status}
                        </Badge>
                        <span className={item.credit ? "font-semibold tabular-nums text-emerald-600 dark:text-emerald-400" : "font-semibold tabular-nums"}>
                          {item.credit ? "+" : "−"}
                          {money(item.amountCents)}
                        </span>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </SectionCard>
        </div>
      </div>
    </div>
  );
}
