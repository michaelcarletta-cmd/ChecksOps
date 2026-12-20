/**
 * Automatic Funding → Moov sweep (owner, 2026-12-17: "we need to make sure when someone edits
 * automatic funding from checksops it updates", Part 1 "send the extra").
 *
 * Saving Automatic Funding in ChecksOps also sets the company's Moov sweep, so the screen and
 * Moov agree. The Moov sweep keeps the wallet at a target: below it Moov pulls money in from the
 * bank, above it Moov sends the extra to the bank, once each banking day. Moov has no
 * pull-only sweep, so only "Maintain a wallet reserve" with Automatic Funding on, and the extra
 * sent to the bank, maps to a sweep; any other choice turns the sweep off (Part 2: keeping the
 * extra in the wallet uses ChecksOps' own daily top-up instead). The per-transfer and per-day limits are ChecksOps only:
 * a Moov sweep has no such limits.
 *
 * Pure: no provider or API call is made here. The panel runs the returned step through the
 * existing moov-sweep-config actions (create / update / enable / disable).
 */

export type AutoFundingStrategy = "payment_shortage" | "target_balance" | "manual";

export type SweepPushRailChoice =
  | "instant-bank-credit"
  | "rtp-credit"
  | "ach-credit-same-day"
  | "ach-credit-standard";

export type ExistingSweep = {
  status: "enabled" | "disabled" | string;
  provider_sweep_config_id: string | null;
  push_rail: string | null;
  minimum_balance_cents: number;
} | null;

export type AutoFundingSweepInput = {
  autoFundingEnabled: boolean;
  strategy: AutoFundingStrategy;
  targetCents: number;
  sweep: ExistingSweep;
  /** Payout speeds the company's bank supports, best first (the sweep snapshot's list). */
  availablePushRails: string[];
  /** True when the sweep snapshot could not read Moov: its sweep may exist but is not shown. */
  providerUnavailable?: boolean;
  /**
   * Part 2 (owner 2026-12-17): the company keeps the extra in its wallet. ChecksOps' daily top-up
   * robot (SQL 199) keeps the target, so the Moov sweep, which would send the extra to the bank,
   * is turned off.
   */
  keepExtraInWallet?: boolean;
};

export type AutoFundingSweepStep =
  | { kind: "none"; reason: "already_off" | "already_matches" }
  | { kind: "create" | "update"; pushRail: SweepPushRailChoice; minimumBalanceCents: number }
  | { kind: "disable"; sweepConfigId: string | null }
  | { kind: "blocked"; reason: AutoFundingSweepBlocked };

export type AutoFundingSweepBlocked = "no_push_rail" | "bad_target" | "provider_unavailable";

/** Slowest, cheapest speed first: a reserve sweep has no reason to pay for instant. */
export const AUTO_FUNDING_RAIL_PREFERENCE: SweepPushRailChoice[] = [
  "ach-credit-standard",
  "ach-credit-same-day",
  "rtp-credit",
  "instant-bank-credit",
];

const isRail = (value: unknown): value is SweepPushRailChoice =>
  typeof value === "string" && (AUTO_FUNDING_RAIL_PREFERENCE as string[]).includes(value);

/** True when these settings mean "Moov keeps my wallet at the target". */
export const wantsMoovSweep = (
  input: Pick<AutoFundingSweepInput, "autoFundingEnabled" | "strategy" | "keepExtraInWallet">,
) => input.autoFundingEnabled === true && input.strategy === "target_balance" && input.keepExtraInWallet !== true;

/** The one Moov step that makes the sweep match the saved Automatic Funding settings. */
export function planAutoFundingSweep(input: AutoFundingSweepInput): AutoFundingSweepStep {
  const sweep = input.sweep;
  const hasSweep = Boolean(sweep?.provider_sweep_config_id);
  const sweepOn = hasSweep && String(sweep?.status).toLowerCase() === "enabled";
  // Never act on a snapshot that could not read Moov: a sweep made in Moov would look missing,
  // and a second one would be created, or one that is on would be left on.
  if (input.providerUnavailable) return { kind: "blocked", reason: "provider_unavailable" };

  if (!wantsMoovSweep(input)) {
    if (!sweepOn) return { kind: "none", reason: "already_off" };
    return { kind: "disable", sweepConfigId: sweep!.provider_sweep_config_id };
  }

  const target = Math.round(Number(input.targetCents));
  if (!Number.isFinite(target) || target < 0) return { kind: "blocked", reason: "bad_target" };

  // Keep the speed the sweep already uses; otherwise the slowest one the bank supports.
  const available = (input.availablePushRails ?? []).filter(isRail);
  const current = isRail(sweep?.push_rail) ? sweep!.push_rail as SweepPushRailChoice : null;
  const pushRail = current
    ?? AUTO_FUNDING_RAIL_PREFERENCE.find((rail) => available.includes(rail))
    ?? null;
  if (!pushRail) return { kind: "blocked", reason: "no_push_rail" };

  if (!hasSweep) return { kind: "create", pushRail, minimumBalanceCents: target };
  if (sweepOn && Number(sweep!.minimum_balance_cents) === target) {
    return { kind: "none", reason: "already_matches" };
  }
  return { kind: "update", pushRail, minimumBalanceCents: target };
}

/** What the screen says when Moov could not be set; the ChecksOps settings are saved either way. */
export function autoFundingSweepBlockedMessage(reason: AutoFundingSweepBlocked): string {
  if (reason === "no_push_rail") {
    return "Saved in ChecksOps, but Moov was not updated: your bank is not ready for automatic moves to bank yet. Connect and verify it first.";
  }
  if (reason === "provider_unavailable") {
    return "Saved in ChecksOps, but Moov could not be reached, so it was not updated. Save again in a few minutes.";
  }
  return "Saved in ChecksOps, but Moov was not updated: the target ChecksOps Wallet balance is not a valid amount.";
}
