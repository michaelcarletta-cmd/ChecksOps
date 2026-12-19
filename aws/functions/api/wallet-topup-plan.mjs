/**
 * Wallet top-up: what the robots would pull, and the reads both jobs share (wallet-topup.mjs).
 *
 * Owner 2026-12-17 ("Build Part 2"): a company can keep the money above its target in its wallet. Then, each banking
 * day, ChecksOps pulls the gap between the wallet and the target from the company's bank (the "daily" robot; the Moov
 * sweep is turned off for that company). A company can also opt in to "pull early" (the "early" robot): when Check Alt
 * accepts a check's deposit, the money that check will pay out of the wallet is pulled from the bank, so it is in the
 * wallet when the deposit clears. Every pull is capped by the company's maximum per transfer and per day; SQL 199's
 * claim (public.aws_wallet_topup_claim) applies the caps, and this file only proposes an amount.
 *
 * Nothing here moves money or writes: planTopups is a pure function, and the SQL below only reads.
 *
 * How much each robot asks for:
 *   daily:  target - (wallet available + the company's daily pulls still on its way; an early pull on its way is
 *           kept for its own check). Monday to Friday (UTC) only, once
 *           per UTC date (the claim refuses a second), and only while Automatic Funding is on with the "keep a target
 *           balance" strategy, a target above 0, a funding bank and an accepted ACH debit authorization.
 *   early:  for each check whose deposit Check Alt accepted (submitted, with its reference) after the robot was turned
 *           on, that has no early pull yet and whose deposit has not cleared or come back, once EARLY_WAIT_BUSINESS_DAYS
 *           business days have passed since the deposit and until EARLY_LAST_BUSINESS_DAY: what the check will pay out
 *           of the wallet under the shares set at review (the automatic payout's recorded shares when it is armed, else
 *           the shares now; never the whole check amount), minus what the wallet can spare. The wallet's available money
 *           plus the company's daily pulls on their way is shared by the due checks, oldest deposit first; an early pull
 *           already on its way is kept for its own check.
 *
 * Owner 2026-12-19: deposits take 4 business days, so "once a check is deposited, auto pull should wait two business
 * days before pulling funds from a bank account that way on the fourth business day, those funds are going into the
 * wallet"; and "it should also only pull the flat amount or percentage that was entered at the review stage, so that
 * way it can be disposed accordingly". Business days count as SQL 197 counts them: Monday to Friday UTC dates after the
 * acceptance date, up to and including the run's date (no holiday calendar).
 */

/** Business days to wait after Check Alt accepts a deposit before pulling for it (deposited Monday: pulled Wednesday). */
export const EARLY_WAIT_BUSINESS_DAYS = 2;
/** The last business day after the deposit a missed pull may still start (SQL 197 pays on the 4th on its own). */
export const EARLY_LAST_BUSINESS_DAY = 3;
/** Calendar days of deposits the job reads: enough for EARLY_LAST_BUSINESS_DAY across a weekend. */
export const EARLY_LOOKBACK_DAYS = 7;

/** Pull statuses that are still on their way: counted as money that will arrive. */
export const OPEN_PULL_STATUSES = Object.freeze(['claimed', 'submitted', 'unknown']);

/**
 * The companies' robots and their Automatic Funding settings. Row security is off for the platform owner's
 * cross-company read only through SQL 199's SELECT policy (aws_is_cross_tenant_reader()); the job also checks
 * public.is_platform_owner() before any read.
 */
export const ROBOTS_SQL = `SELECT w.tenant_id::text AS tenant_id, w.daily_enabled, w.early_enabled,
       w.early_enabled_at, w.stopped_reason,
       s.auto_funding_enabled, s.funding_strategy, s.target_wallet_balance_cents,
       s.maximum_single_pull_cents, s.maximum_daily_pull_cents,
       (s.funding_bank_account_id IS NOT NULL) AS has_funding_bank,
       (s.authorization_accepted_at IS NOT NULL) AS ach_authorized
  FROM public.tenant_wallet_topup w
  LEFT JOIN public.tenant_wallet_funding_settings s ON s.tenant_id = w.tenant_id
 WHERE w.tenant_id = ANY ($1::uuid[])
   AND (w.daily_enabled OR w.early_enabled)
 ORDER BY w.tenant_id`;

/** The operating wallet as last read from Moov ($2: the environment the job runs in). */
export const WALLETS_SQL = `SELECT pw.tenant_id::text AS tenant_id, pw.available_cents, pw.last_synced_at
  FROM public.payment_wallets pw
 WHERE pw.tenant_id = ANY ($1::uuid[])
   AND pw.provider = 'moov'
   AND pw.environment = $2
   AND pw.wallet_type = 'operating'`;

/** SQL 199's list of pulls still on their way. */
export const OPEN_PULLS_SQL = `SELECT p.pull_id::text AS pull_id, p.tenant_id::text AS tenant_id, p.kind,
       p.check_id::text AS check_id, p.amount_cents, p.status, p.moov_transfer_id, p.acted_as::text AS acted_as,
       p.created_at
  FROM public.aws_wallet_topup_open_pulls($1::uuid[]) p`;

/**
 * Checks an early pull could be for: a deposit of the check's own company that Check Alt accepted (the same test as
 * SQL 197's fallback: submitted, with Check Alt's reference) after the company turned the robot on and within the
 * lookback, with no early pull yet (of any status) and no deposit of the check that cleared or came back. The amount
 * the check will pay out of the wallet: the armed automatic payout's recorded total, else the shares now (SQL 196's
 * reader, which members and the platform owner may call), else the check amount.
 */
export const EARLY_CANDIDATES_SQL = `SELECT c.id::text AS check_id, c.tenant_id::text AS tenant_id,
       dep.accepted_at,
       round(c.amount * 100)::bigint AS check_amount_cents,
       CASE WHEN a.enabled AND a.status = 'armed' THEN (a.snapshot->>'total_cents')::bigint END AS armed_total_cents
  FROM public.check_intake_items c
  JOIN public.tenant_wallet_topup w ON w.tenant_id = c.tenant_id AND w.early_enabled
  CROSS JOIN LATERAL (
    SELECT max(GREATEST(d.submitted_at, d.approved_at)) AS accepted_at
      FROM public.checkalt_deposits d
     WHERE d.check_intake_item_id = c.id
       AND d.tenant_id = c.tenant_id
       AND lower(d.status) = 'submitted'
       AND d.checkalt_reference IS NOT NULL
       AND d.submitted_at IS NOT NULL
  ) dep
  LEFT JOIN public.check_auto_payouts a ON a.check_id = c.id AND a.tenant_id = c.tenant_id
 WHERE c.tenant_id = ANY ($1::uuid[])
   AND dep.accepted_at IS NOT NULL
   AND dep.accepted_at >= w.early_enabled_at
   AND dep.accepted_at > now() - make_interval(days => $2::int)
   AND NOT EXISTS (SELECT 1 FROM public.wallet_topup_pulls p WHERE p.kind = 'early' AND p.check_id = c.id)
   AND NOT EXISTS (
     SELECT 1 FROM public.checkalt_deposits x
      WHERE x.check_intake_item_id = c.id
        AND lower(x.status) IN ('cleared', 'returned', 'rejected')
   )
 ORDER BY dep.accepted_at, c.id
 LIMIT $3`;

const cents = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'string' && /^-?\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  return typeof n === 'number' && Number.isSafeInteger(n) ? n : null;
};

/** Monday to Friday, on the UTC calendar date (no holiday calendar, as SQL 197). */
export const isBankingDayUtc = (date) => {
  const day = new Date(date).getUTCDay();
  return day >= 1 && day <= 5;
};

const DAY_MS = 86400000;

/**
 * Business days since a deposit was accepted, as SQL 197 counts them: the Monday-to-Friday UTC dates after the
 * acceptance date, up to and including the date of now. null when the time is unknown.
 */
export function businessDaysSinceUtc(acceptedAt, now) {
  if (acceptedAt === null || acceptedAt === undefined || acceptedAt === '') return null;
  const from = new Date(acceptedAt).getTime();
  const to = new Date(now).getTime();
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
  const fromDay = Math.floor(from / DAY_MS);
  const toDay = Math.floor(to / DAY_MS);
  let count = 0;
  for (let day = fromDay + 1; day <= toDay; day += 1) {
    if (isBankingDayUtc(day * DAY_MS)) count += 1;
  }
  return count;
}

/** Why an early pull for this check does not start now (null: it is due). */
export function earlyTimingBlocker(candidate, now) {
  const days = businessDaysSinceUtc(candidate?.accepted_at, now);
  if (days === null) return 'deposit_time_unknown';
  if (days < EARLY_WAIT_BUSINESS_DAYS) return 'waiting_two_business_days';
  if (days > EARLY_LAST_BUSINESS_DAY) return 'pull_window_passed';
  return null;
}

/** Why a company's daily robot asks for nothing (null: it may ask). */
export function dailyBlocker(robot) {
  if (!robot?.daily_enabled) return 'robot_off';
  if (robot.auto_funding_enabled !== true) return 'auto_funding_off';
  if (robot.funding_strategy !== 'target_balance') return 'not_target_balance';
  if (!(cents(robot.target_wallet_balance_cents) > 0)) return 'no_target';
  if (robot.has_funding_bank !== true) return 'no_funding_bank';
  if (robot.ach_authorized !== true) return 'ach_not_authorized';
  return null;
}

/** Why a company's early robot asks for nothing (null: it may ask). */
export function earlyBlocker(robot) {
  if (!robot?.early_enabled) return 'robot_off';
  if (robot.has_funding_bank !== true) return 'no_funding_bank';
  if (robot.ach_authorized !== true) return 'ach_not_authorized';
  return null;
}

/**
 * What one check will pay out of the wallet under the shares set at review (flat amounts and percentages): the armed
 * automatic payout's recorded total, else the shares now. Never the whole check amount: a check with no shares asks for
 * nothing.
 */
export const checkNeedCents = (candidate) => {
  const armed = cents(candidate?.armed_total_cents);
  if (armed !== null && armed > 0) return armed;
  const shares = cents(candidate?.shares_total_cents);
  return shares !== null && shares > 0 ? shares : 0;
};

/**
 * The pulls the robots would ask for. Pure: the same input always gives the same answer.
 *   robots:     ROBOTS_SQL rows
 *   wallets:    { [tenantId]: available cents } (a company with no known balance asks for nothing)
 *   openPulls:  OPEN_PULLS_SQL rows
 *   candidates: EARLY_CANDIDATES_SQL rows (each may carry shares_total_cents)
 *   now:        the run's time (ms or Date)
 * Returns { pulls: [{ tenant_id, kind, check_id, amount_cents }], skipped: [{ tenant_id, kind, check_id, reason }] }.
 * Amounts are before SQL 199's caps; the claim lowers them to the company's limits.
 */
export function planTopups({ robots = [], wallets = {}, openPulls = [], candidates = [], now = Date.now() } = {}) {
  const pulls = [];
  const skipped = [];
  const bankingDay = isBankingDayUtc(now);
  for (const robot of robots) {
    const tenantId = String(robot.tenant_id);
    const available = cents(wallets[tenantId]);
    const open = openPulls.filter((p) => String(p.tenant_id) === tenantId && OPEN_PULL_STATUSES.includes(String(p.status)));
    const openDaily = open.filter((p) => p.kind === 'daily').reduce((sum, p) => sum + (cents(p.amount_cents) || 0), 0);

    if (robot.daily_enabled) {
      const blocker = dailyBlocker(robot)
        || (available === null ? 'wallet_unknown' : null)
        || (bankingDay ? null : 'not_a_banking_day');
      if (blocker) {
        skipped.push({ tenant_id: tenantId, kind: 'daily', check_id: null, reason: blocker });
      } else {
        // Early pulls on their way are kept for their own checks, so only daily pulls count toward the target.
        const gap = cents(robot.target_wallet_balance_cents) - available - openDaily;
        if (gap > 0) pulls.push({ tenant_id: tenantId, kind: 'daily', check_id: null, amount_cents: gap });
        else skipped.push({ tenant_id: tenantId, kind: 'daily', check_id: null, reason: 'at_or_above_target' });
      }
    }

    if (robot.early_enabled) {
      const mine = [];
      for (const c of candidates.filter((x) => String(x.tenant_id) === tenantId)) {
        const timing = earlyTimingBlocker(c, now);
        if (timing) skipped.push({ tenant_id: tenantId, kind: 'early', check_id: String(c.check_id), reason: timing });
        else mine.push(c);
      }
      const blocker = earlyBlocker(robot) || (mine.length && available === null ? 'wallet_unknown' : null);
      if (blocker) {
        for (const c of mine) skipped.push({ tenant_id: tenantId, kind: 'early', check_id: String(c.check_id), reason: blocker });
        if (!mine.length) skipped.push({ tenant_id: tenantId, kind: 'early', check_id: null, reason: blocker });
        continue;
      }
      // What the wallet can spare for new checks: its money plus daily pulls on their way. Early pulls on their way are
      // kept for their own checks.
      let spare = Math.max(available + openDaily, 0);
      for (const c of mine) {
        const need = checkNeedCents(c);
        const pull = need - spare;
        spare = Math.max(spare - need, 0);
        if (need <= 0) skipped.push({ tenant_id: tenantId, kind: 'early', check_id: String(c.check_id), reason: 'no_review_shares' });
        else if (pull > 0) pulls.push({ tenant_id: tenantId, kind: 'early', check_id: String(c.check_id), amount_cents: pull });
        else skipped.push({ tenant_id: tenantId, kind: 'early', check_id: String(c.check_id), reason: 'wallet_covers_it' });
      }
    }
  }
  return { pulls, skipped };
}
