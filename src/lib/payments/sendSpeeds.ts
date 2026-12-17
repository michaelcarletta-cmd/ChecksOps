/**
 * Wallet-aware send speeds (owner 2026-12-17: "If the system sees that the wallet has enough money can it show same
 * day and next day disbursements but if it sees there is not enough money in wallet it shows standard
 * disbursement?"; fees "$1.00 / $0.75 / $0.50", per recipient).
 *
 * - The balance covers the whole send: Same Day ($1.00) or Next Day ($0.75), paid from the balance alone.
 * - The balance is short, or could not be read: Standard ($0.50) only. The shortfall is pulled from the linked bank
 *   first, so it takes 1-3 business days.
 *
 * The server (moov-send.mjs) refuses Same Day and Next Day when the balance does not cover the send
 * (speed_needs_funded_wallet), so this is what the screen offers, not what keeps money safe.
 */

export type SendSpeed = "standard" | "next_day" | "same_day";

export const SEND_SPEED_FEES: Readonly<Record<SendSpeed, number>> = { same_day: 1.0, next_day: 0.75, standard: 0.5 };

export const SEND_SPEED_LABELS: Readonly<Record<SendSpeed, string>> = {
  same_day: "Same Day",
  next_day: "Next Day",
  standard: "Standard",
};

/** Offered when the balance covers the send, in button order; Next Day is the one a new send starts on. */
export const FUNDED_SEND_SPEEDS: readonly SendSpeed[] = Object.freeze(["same_day", "next_day"]);
export const DEFAULT_FUNDED_SEND_SPEED: SendSpeed = "next_day";
/** Offered when the balance is short or unknown. */
export const SHORT_SEND_SPEEDS: readonly SendSpeed[] = Object.freeze(["standard"]);

export const STANDARD_SPEED_NOTE =
  "Standard takes 1–3 business days because the money is pulled from your bank first.";

const toWholeCents = (dollars: number) => Math.round((Number(dollars) || 0) * 100);

/**
 * True only when the balance is known, holds money, and covers the whole send (amounts in dollars). An empty balance
 * never covers a send, even before any amount is typed (a $0 total), so an empty wallet shows Standard only.
 */
export function walletCoversSend(availableDollars: number | null | undefined, totalDollars: number): boolean {
  if (availableDollars == null || !Number.isFinite(Number(availableDollars))) return false;
  const availableCents = toWholeCents(availableDollars);
  if (availableCents <= 0) return false;
  return toWholeCents(totalDollars) <= availableCents;
}

export function allowedSendSpeeds(availableDollars: number | null | undefined, totalDollars: number): readonly SendSpeed[] {
  return walletCoversSend(availableDollars, totalDollars) ? FUNDED_SEND_SPEEDS : SHORT_SEND_SPEEDS;
}

/** The selected speed if it is still offered, else the one to switch to. */
export function sendSpeedFor(selected: SendSpeed, allowed: readonly SendSpeed[]): SendSpeed {
  if (allowed.includes(selected)) return selected;
  return allowed.includes(DEFAULT_FUNDED_SEND_SPEED) ? DEFAULT_FUNDED_SEND_SPEED : allowed[0];
}

export const isSendSpeed = (value: unknown): value is SendSpeed =>
  value === "standard" || value === "next_day" || value === "same_day";
