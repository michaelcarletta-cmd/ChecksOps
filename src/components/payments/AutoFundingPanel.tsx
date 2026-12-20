import { type ReactNode, useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { AlertTriangle, Building2, Gauge, Loader2, ShieldCheck } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { useWallet } from "@/hooks/useWallet";
import { displayCaseOrNull } from "@/lib/displayCase";
import {
  AUTHORIZATION_VERSION,
  useAutoFunding,
  type FundingStrategy,
} from "@/hooks/useAutoFunding";
import { useSweepConfig } from "@/hooks/useSweepConfig";
import { createSweep, disableSweep, updateSweep } from "@/lib/payments/sweeps";
import {
  autoFundingSweepBlockedMessage,
  planAutoFundingSweep,
} from "@/lib/payments/autoFundingSweep";
import { autoFundingAuthorizationState } from "@/lib/payments/autoFundingAuthorization";
import { useWalletTopup } from "@/hooks/useWalletTopup";
import {
  PULL_STATUS_LABEL,
  WALLET_TOPUP_DAILY_HINT,
  WALLET_TOPUP_EARLY_WARNING,
  walletTopupStoppedMessage,
} from "@/lib/payments/walletTopup";

const money = (cents: number) =>
  (Number(cents || 0) / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });

const dollars = (cents: number) => (Number(cents || 0) / 100).toFixed(2);
const toCents = (v: string) => Math.round(Number(v || 0) * 100);

const STRATEGY_LABEL: Record<FundingStrategy, string> = {
  payment_shortage: "Fund payment shortage (recommended)",
  target_balance: "Keep a minimum balance in your ChecksOps Wallet",
  manual: "Manual funding only",
};

const STRATEGY_HINT: Record<FundingStrategy, string> = {
  payment_shortage: "Pulls only the amount an approved payment is short by.",
  target_balance:
    "Our payment service keeps your ChecksOps Wallet at your target each banking day: it pulls from your bank when you are below it and sends anything above it to your bank.",
  manual: "Nothing is pulled automatically — you start each transfer yourself.",
};

const FUNDING_STATUS_LABEL: Record<string, string> = {
  draft: "Draft",
  authorization_required: "Authorization required",
  ready: "Ready",
  initiating: "Starting",
  pending: "In transit",
  completed: "Completed",
  failed: "Failed",
  returned: "Returned",
  canceled: "Canceled",
  action_required: "Action required",
};

/** The operating wallet's balance boxes: what is there, what is coming, what can be spent. */
export function WalletBalanceStats() {
  const { wallet } = useWallet("operating");
  const reservedCents = 0;
  const availableCents = wallet?.available_cents ?? 0;
  const pendingCents = wallet?.pending_cents ?? 0;
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
      <Stat label="Available" value={money(availableCents)} />
      <Stat label="Pending in" value={money(pendingCents)} muted />
      <Stat label="Reserved for payments" value={money(reservedCents)} muted />
      <Stat label="Available to spend" value={money(availableCents - reservedCents)} highlight />
    </div>
  );
}

/** Automatic funding controls: on/off, bank, strategy, limits and history. */
export function AutoFundingPanel({ canEdit = true }: { canEdit?: boolean }) {
  const { settings, requests, banks, saveSettings, cancelFunding } = useAutoFunding();
  const sweep = useSweepConfig("operating");
  const robots = useWalletTopup(sweep.tenantId);
  const { toast } = useToast();
  const topup = robots.unavailable ? null : robots.topup.data ?? null;
  // Part 2: the company keeps the extra in its wallet (ChecksOps' daily top-up instead of the Moov sweep).
  const keepExtra = topup?.daily.enabled === true;
  const stoppedMessage = walletTopupStoppedMessage(topup);

  const s = settings.data;
  const [strategy, setStrategy] = useState<FundingStrategy>("payment_shortage");
  const [bankId, setBankId] = useState<string>("");
  const [target, setTarget] = useState("0.00");
  const [maxSingle, setMaxSingle] = useState("25000.00");
  const [maxDaily, setMaxDaily] = useState("50000.00");

  useEffect(() => {
    if (!s) return;
    setStrategy(s.funding_strategy);
    setBankId(s.funding_bank_account_id ?? "");
    setTarget(dollars(s.target_wallet_balance_cents));
    setMaxSingle(dollars(s.maximum_single_pull_cents));
    setMaxDaily(dollars(s.maximum_daily_pull_cents));
  }, [s?.id]);

  const authorized = Boolean(s?.authorization_accepted_at);
  // Ask again when the wording changed or the form's limits differ from the accepted ones (owner, 2026-12-19).
  const formLimits = {
    targetCents: toCents(target),
    maxSingleCents: toCents(maxSingle),
    maxDailyCents: toCents(maxDaily),
  };
  const auth = autoFundingAuthorizationState({
    acceptedAt: s?.authorization_accepted_at,
    acceptedVersion: s?.authorization_version,
    saved: s
      ? {
          targetCents: s.target_wallet_balance_cents,
          maxSingleCents: s.maximum_single_pull_cents,
          maxDailyCents: s.maximum_daily_pull_cents,
        }
      : null,
    form: formLimits,
  });
  const selectedBank = (banks.data ?? []).find((b: any) => b.id === bankId);
  const fundingOn = Boolean(s?.auto_funding_enabled);
  const lastRequest = requests.data?.[0];
  const attention = (requests.data ?? []).filter((r) =>
    ["failed", "returned", "action_required"].includes(r.status),
  );

  /**
   * Make the company's Moov sweep match the saved settings (owner, 2026-12-17). Returns what to
   * tell the person; the ChecksOps settings are already saved when this runs.
   */
  async function syncMoovSweep(next: {
    auto_funding_enabled: boolean;
    funding_strategy: FundingStrategy;
    target_wallet_balance_cents: number;
    keep_extra_in_wallet: boolean;
  }): Promise<{ ok: boolean; message: string | null }> {
    if (!sweep.tenantId || !sweep.enabled) return { ok: true, message: null };
    let snapshot;
    try {
      // A fresh read, so a sweep made or changed in Moov is seen before anything is written.
      snapshot = await sweep.refresh.mutateAsync();
    } catch (e) {
      return { ok: false, message: autoFundingSweepBlockedMessage("provider_unavailable") };
    }
    const step = planAutoFundingSweep({
      autoFundingEnabled: next.auto_funding_enabled,
      strategy: next.funding_strategy,
      targetCents: next.target_wallet_balance_cents,
      sweep: snapshot?.sweep_config ?? null,
      availablePushRails: snapshot?.available_push_rails ?? [],
      providerUnavailable: Boolean(snapshot?.provider_unavailable || snapshot?.stale),
      keepExtraInWallet: next.keep_extra_in_wallet,
    });
    if (step.kind === "blocked") return { ok: false, message: autoFundingSweepBlockedMessage(step.reason) };
    if (step.kind === "none") return { ok: true, message: null };
    try {
      if (step.kind === "disable") {
        await disableSweep(sweep.tenantId, "operating", step.sweepConfigId);
      } else {
        const input = {
          tenantId: sweep.tenantId,
          walletType: "operating",
          pushRail: step.pushRail,
          minimumBalanceCents: step.minimumBalanceCents,
          status: "enabled" as const,
        };
        if (step.kind === "create") await createSweep(input);
        else await updateSweep(input);
      }
    } catch (e) {
      return { ok: false, message: `Saved in ChecksOps, but Moov did not accept the change: ${(e as Error).message}` };
    } finally {
      sweep.refresh.mutate();
    }
    return {
      ok: true,
      message: step.kind === "disable"
        ? (next.keep_extra_in_wallet ? "Move to bank turned off: the extra now stays in your ChecksOps Wallet." : "Move to bank turned off.")
        : `Your ChecksOps Wallet is now kept at ${money(step.minimumBalanceCents)} and sends anything above it to your bank each banking day.`,
    };
  }

  async function persist(patch: Record<string, unknown>): Promise<boolean> {
    try {
      await saveSettings.mutateAsync(patch as any);
    } catch (e) {
      toast({ title: "Could not save", description: (e as Error).message, variant: "destructive" });
      return false;
    }
    const moov = await syncMoovSweep({
      auto_funding_enabled: "auto_funding_enabled" in patch
        ? Boolean(patch.auto_funding_enabled)
        : Boolean(s?.auto_funding_enabled),
      funding_strategy: (patch.funding_strategy as FundingStrategy | undefined) ?? s?.funding_strategy ?? strategy,
      target_wallet_balance_cents: typeof patch.target_wallet_balance_cents === "number"
        ? patch.target_wallet_balance_cents
        : s?.target_wallet_balance_cents ?? toCents(target),
      keep_extra_in_wallet: keepExtra,
    });
    if (moov.ok) {
      toast({ title: "Automatic funding updated", description: moov.message ?? undefined });
    } else {
      toast({ title: "Moov was not updated", description: moov.message ?? undefined, variant: "destructive" });
    }
    return true;
  }

  /**
   * "Send extra above my target to my bank each banking day" (owner 2026-12-17). Off: the daily
   * top-up robot is turned on (with the member's code) before the Moov sweep is turned off. On: the
   * robot is turned off before the Moov sweep is turned on, so the two never pull at once.
   */
  async function setSendExtra(sendExtra: boolean) {
    try {
      await robots.setRobot.mutateAsync({ kind: "daily", enabled: !sendExtra });
    } catch (e) {
      toast({ title: "Nothing changed", description: (e as Error).message, variant: "destructive" });
      return;
    }
    const moov = await syncMoovSweep({
      auto_funding_enabled: Boolean(s?.auto_funding_enabled),
      funding_strategy: s?.funding_strategy ?? strategy,
      target_wallet_balance_cents: s?.target_wallet_balance_cents ?? toCents(target),
      keep_extra_in_wallet: !sendExtra,
    });
    const title = sendExtra ? "The extra goes to your bank" : "The extra stays in your ChecksOps Wallet";
    if (moov.ok) toast({ title, description: moov.message ?? undefined });
    else toast({ title: "Moov was not updated", description: moov.message ?? undefined, variant: "destructive" });
  }

  async function setPullEarly(enabled: boolean) {
    try {
      await robots.setRobot.mutateAsync({ kind: "early", enabled });
      toast({ title: enabled ? "Pull early is on" : "Pull early is off" });
    } catch (e) {
      toast({ title: "Nothing changed", description: (e as Error).message, variant: "destructive" });
    }
  }

  async function handleAuthorize() {
    if (!bankId) {
      toast({ title: "Choose a funding bank account first.", variant: "destructive" });
      return;
    }
    await persist({
      funding_bank_account_id: bankId,
      funding_strategy: strategy,
      target_wallet_balance_cents: toCents(target),
      maximum_single_pull_cents: toCents(maxSingle),
      maximum_daily_pull_cents: toCents(maxDaily),
      authorization_accepted_at: new Date().toISOString(),
      authorization_version: AUTHORIZATION_VERSION,
    });
  }

  /**
   * "Save funding settings". New limits on an accepted authorization are not saved here: only
   * "Accept and save" saves them, with a fresh acceptance. The other settings still save.
   */
  async function handleSave() {
    const patch: Record<string, unknown> = {
      funding_bank_account_id: bankId || null,
      funding_strategy: strategy,
    };
    if (!auth.limitsChanged) {
      patch.target_wallet_balance_cents = formLimits.targetCents;
      patch.maximum_single_pull_cents = formLimits.maxSingleCents;
      patch.maximum_daily_pull_cents = formLimits.maxDailyCents;
    }
    const saved = await persist(patch);
    if (saved && auth.limitsChanged) {
      toast({
        title: "Your new limits are not saved yet",
        description: "You changed your limits. Please accept again to save them.",
      });
    }
  }

  return (
    <div className="space-y-5">
      {attention.length > 0 && (
        <div className="flex items-start gap-3 rounded-xl border border-amber-500/40 bg-amber-500/5 p-3 text-sm">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
          <div className="min-w-0 break-words">
            <p className="font-medium">Funding needs attention</p>
            <p className="text-muted-foreground">
              {attention[0].failure_reason ??
                "A bank transfer into your ChecksOps Wallet did not complete, so the related payment is on hold."}
            </p>
          </div>
        </div>
      )}

      {stoppedMessage && (
        <div className="flex items-start gap-3 rounded-xl border border-destructive/40 bg-destructive/5 p-3 text-sm">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
          <div className="min-w-0 break-words">
            <p className="font-medium">Balance top-ups turned off</p>
            <p className="text-muted-foreground">{stoppedMessage}</p>
          </div>
        </div>
      )}

      {/* Switch */}
      <div
        className={`flex items-center justify-between gap-4 rounded-xl border p-4 transition-colors ${
          fundingOn ? "border-emerald-500/30 bg-emerald-500/5" : "bg-muted/30"
        }`}
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm font-semibold">Automatic funding</p>
            <Badge
              variant="outline"
              className={
                fundingOn
                  ? "rounded-full border-emerald-500/40 bg-emerald-500/10 text-[10px] text-emerald-600"
                  : "rounded-full text-[10px] text-muted-foreground"
              }
            >
              {fundingOn ? "On" : "Off"}
            </Badge>
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Top up your ChecksOps Wallet from your own bank account when an approved payment is short.
          </p>
          <MoovSweepLine sweep={sweep} keepExtra={keepExtra} />
          {authorized && (
            <p className="mt-2 flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
              <span className="min-w-0 break-words">
                Authorization accepted {new Date(s!.authorization_accepted_at!).toLocaleString()} (
                {s!.authorization_version ?? AUTHORIZATION_VERSION}).
              </span>
            </p>
          )}
        </div>
        <Switch
          checked={fundingOn}
          disabled={!canEdit || !authorized || saveSettings.isPending}
          onCheckedChange={(checked) => persist({ auto_funding_enabled: checked })}
          className="shrink-0"
        />
      </div>

      {/* Authorization */}
      {auth.needsAcceptance && (
        <div className="space-y-2 break-words rounded-xl border border-primary/30 bg-primary/5 p-4 text-sm">
          <p className="flex items-center gap-2 font-medium">
            <ShieldCheck className="h-4 w-4 text-primary" />
            Allow automatic bank pulls
          </p>
          {auth.termsChanged && (
            <p className="font-medium text-amber-600">The terms changed. Please review and accept again.</p>
          )}
          {auth.limitsChanged && (
            <p className="font-medium text-amber-600">You changed your limits. Please accept again to save them.</p>
          )}
          <p className="text-muted-foreground">
            You allow ChecksOps to take money from{" "}
            {selectedBank
              ? `${displayCaseOrNull(selectedBank.bank_name) ?? "your bank"} ••••${selectedBank.last_four ?? ""}`
              : "your selected bank account"}{" "}
            to cover the payments you set up when you reviewed a check.
          </p>
          <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
            <li>When: 2 business days after a check is deposited, so the money is ready when the deposit clears.</li>
            <li>
              How much: only the flat amounts and percentages you entered for that check, plus any reserve you
              set — never more than {money(formLimits.maxSingleCents)} per pull or{" "}
              {money(formLimits.maxDailyCents)} per day.
            </li>
            <li>Only for payments you approved. Nothing else.</li>
            <li>
              You can stop at any time by turning automatic funding off on this page. Pulls already started will
              finish.
            </li>
          </ul>
          <Button size="sm" onClick={handleAuthorize} disabled={!canEdit || saveSettings.isPending}>
            {saveSettings.isPending && <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" />}
            Accept and save
          </Button>
        </div>
      )}

      {/* Settings */}
      <div className="space-y-3">
        <SettingsHeading icon={<Building2 className="h-3.5 w-3.5" />} label="Where funds come from" />
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label>Funding bank account</Label>
            <Select value={bankId} onValueChange={setBankId} disabled={!canEdit}>
              <SelectTrigger className="rounded-lg">
                <SelectValue placeholder="Choose a verified bank" />
              </SelectTrigger>
              <SelectContent>
                {(banks.data ?? []).map((b: any) => (
                  <SelectItem key={b.id} value={b.id}>
                    {displayCaseOrNull(b.bank_name) ?? "Bank"} ••••{b.last_four ?? "????"}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1.5">
            <Label>Funding strategy</Label>
            <Select
              value={strategy}
              onValueChange={(v) => setStrategy(v as FundingStrategy)}
              disabled={!canEdit}
            >
              <SelectTrigger className="rounded-lg">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(Object.keys(STRATEGY_LABEL) as FundingStrategy[]).map((k) => (
                  <SelectItem key={k} value={k}>
                    {STRATEGY_LABEL[k]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              {strategy === "target_balance" && keepExtra
                ? "ChecksOps tops up your ChecksOps Wallet to your target from your bank each banking day. Anything above it stays in your balance."
                : STRATEGY_HINT[strategy]}
            </p>
          </div>
        </div>
      </div>

      <div className="space-y-3">
        <SettingsHeading icon={<Gauge className="h-3.5 w-3.5" />} label="Limits" />
        <p className="text-xs text-muted-foreground">
          The transfer limits apply to ChecksOps pulls (the daily top-up and pull early). Move to bank
          does not use them.
        </p>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {strategy === "target_balance" && (
            <div className="space-y-1.5">
              <Label>Target ChecksOps Wallet balance</Label>
              <MoneyInput value={target} onChange={setTarget} disabled={!canEdit} />
            </div>
          )}

          <div className="space-y-1.5">
            <Label>Maximum single transfer</Label>
            <MoneyInput value={maxSingle} onChange={setMaxSingle} disabled={!canEdit} />
          </div>

          <div className="space-y-1.5">
            <Label>Maximum per day</Label>
            <MoneyInput value={maxDaily} onChange={setMaxDaily} disabled={!canEdit} />
          </div>
        </div>
      </div>

      {topup && strategy === "target_balance" && s?.funding_strategy === "target_balance" && (
        <div className="flex items-start justify-between gap-4 rounded-xl border p-4">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold">Send extra above my target to my bank each banking day</p>
            <p className="mt-0.5 break-words text-xs text-muted-foreground">
              {keepExtra
                ? WALLET_TOPUP_DAILY_HINT
                : "On: we keep your target and move anything above it to your bank."}
            </p>
          </div>
          <Switch
            checked={!keepExtra}
            disabled={!canEdit || !authorized || robots.setRobot.isPending || saveSettings.isPending}
            onCheckedChange={(checked) => setSendExtra(checked)}
            className="shrink-0"
          />
        </div>
      )}

      {topup && (
        <div
          className={`space-y-2 rounded-xl border p-4 ${
            topup.early.enabled ? "border-amber-500/40 bg-amber-500/5" : ""
          }`}
        >
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-sm font-semibold">Pull two business days after a check is deposited</p>
                <Badge variant="outline" className="rounded-full text-[10px]">
                  {topup.early.enabled ? "On" : "Off"}
                </Badge>
              </div>
              <p className="mt-1 flex items-start gap-1.5 break-words text-xs text-muted-foreground">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" />
                <span>{WALLET_TOPUP_EARLY_WARNING}</span>
              </p>
            </div>
            <Switch
              checked={topup.early.enabled}
              disabled={!canEdit || !authorized || robots.setRobot.isPending}
              onCheckedChange={(checked) => setPullEarly(checked)}
              className="shrink-0"
            />
          </div>
          {topup.pulls.length > 0 && (
            <div className="divide-y overflow-hidden rounded-lg border">
              {topup.pulls.slice(0, 5).map((p) => (
                <div key={p.id} className="flex items-center justify-between gap-3 px-3 py-2 text-xs">
                  <span className="min-w-0 truncate">
                    {p.kind === "early" ? "Pull early" : "Daily top-up"} · {money(p.amount_cents)}
                    {p.created_at ? ` · ${new Date(p.created_at).toLocaleDateString()}` : ""}
                  </span>
                  <Badge variant="outline" className="shrink-0 rounded-full text-[10px]">
                    {PULL_STATUS_LABEL[p.status] ?? p.status}
                  </Badge>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="flex justify-end">
        <Button
          size="sm"
          className="rounded-lg"
          disabled={!canEdit || saveSettings.isPending}
          onClick={handleSave}
        >
          {saveSettings.isPending && <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" />}
          Save funding settings
        </Button>
      </div>

      {/* One-time funding lives in "Add funds" on Wallet & Treasury (owner, 2026-11-13: the
          one-time transfer here was identical to Add funds and is removed). */}

      {/* History */}
      {(requests.data ?? []).length > 0 && (
        <div className="space-y-2">
          <Separator />
          <p className="pt-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">Recent funding</p>
          <div className="divide-y overflow-hidden rounded-xl border">
            {(requests.data ?? []).map((r) => (
              <div key={r.id} className="flex items-center justify-between gap-3 px-3 py-2.5 text-sm">
                <div className="min-w-0">
                  <p className="truncate font-medium tabular-nums">{money(r.requested_amount_cents)}</p>
                  <p className="text-xs text-muted-foreground">
                    {new Date(r.created_at).toLocaleString()}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <Badge variant="outline" className="rounded-full">
                    {FUNDING_STATUS_LABEL[r.status] ?? r.status}
                  </Badge>
                  {["pending", "initiating", "ready"].includes(r.status) && canEdit && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => cancelFunding.mutate(r.id)}
                      disabled={cancelFunding.isPending}
                    >
                      Cancel
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {lastRequest && (
        <p className="text-xs text-muted-foreground">
          Last transfer {money(lastRequest.requested_amount_cents)} —{" "}
          {FUNDING_STATUS_LABEL[lastRequest.status] ?? lastRequest.status}.
        </p>
      )}
    </div>
  );
}

function SettingsHeading({ icon, label }: { icon: ReactNode; label: string }) {
  return (
    <p className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wider text-muted-foreground">
      {icon}
      {label}
    </p>
  );
}

function MoneyInput({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <div className="relative">
      <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground">
        $
      </span>
      <Input
        inputMode="decimal"
        className="rounded-lg pl-7 tabular-nums"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
      />
    </div>
  );
}

function Stat({
  label,
  value,
  muted,
  highlight,
}: {
  label: string;
  value: string;
  muted?: boolean;
  highlight?: boolean;
}) {
  return (
    <div
      className={`min-w-0 rounded-xl p-3 ${
        highlight ? "bg-emerald-500/10 ring-1 ring-emerald-500/20" : "bg-muted/40"
      }`}
    >
      <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">{label}</p>
      <p
        className={`mt-1 break-words text-lg font-semibold tabular-nums ${
          muted ? "text-muted-foreground" : highlight ? "text-emerald-600 dark:text-emerald-400" : ""
        }`}
      >
        {value}
      </p>
    </div>
  );
}

/** What the company's Moov sweep is set to right now, read from Moov. */
function MoovSweepLine({ sweep, keepExtra }: { sweep: ReturnType<typeof useSweepConfig>; keepExtra: boolean }) {
  if (!sweep.enabled) return null;
  let text: string;
  if (sweep.isLoading) text = "Move to bank: checking…";
  else if (keepExtra && String(sweep.config?.status ?? "").toLowerCase() !== "enabled") {
    text = "Move to bank: off. ChecksOps tops up your balance to your target each banking day; the extra stays in your ChecksOps Wallet.";
  }
  else if (sweep.error || sweep.snapshot?.provider_unavailable) text = "Move to bank: could not be read right now.";
  else if (!sweep.config?.provider_sweep_config_id) text = "Move to bank: not set up.";
  else if (String(sweep.config.status).toLowerCase() !== "enabled") text = "Move to bank: off.";
  else text = `Move to bank: on, keeps ${money(sweep.config.minimum_balance_cents)} and sends anything above it to your bank each banking day.`;
  return <p className="mt-1 break-words text-[11px] text-muted-foreground">{text}</p>;
}
