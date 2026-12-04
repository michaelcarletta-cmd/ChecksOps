/**
 * The platform owner's reveal of a tenant's EIN and full bank account and routing numbers, for the
 * form the platform owner sends to CheckAlt (owner: "i send a form direclty to check alt
 * which is why i need to see the EIN, account and routing number. I cant view it in Moov so i need
 * to be able to see it from platform admin compliance and docs for the tenant").
 *
 * This replaces the 2026-10-17 rule (EIN shown to members of the tenant only) for the platform owner,
 * through this route only, which:
 *   - answers the platform owner alone (a tenant member who is not the platform owner keeps
 *     moov-ein-reveal for the EIN and never sees the bank numbers);
 *   - needs a fresh authenticator code for THIS tenant in THIS login: a financial_stepup_log row
 *     with action_key platform.checkalt_bank_reveal, recorded by /auth/mfa/step-up (which records
 *     it for the platform owner only), at most PLATFORM_CHECKALT_REVEAL_MAX_AGE_MINUTES old;
 *   - spends that step-up: one code, one reveal (an append-only ".consumed" row, the
 *     admin-reset-totp pattern), under a per-user advisory lock so two requests cannot share it;
 *   - writes its audit row before it answers: if the audit or the consumption cannot be written,
 *     the transaction rolls back and nothing is returned.
 */
export const PLATFORM_CHECKALT_REVEAL_TOTP_ACTION = 'platform.checkalt_bank_reveal';
export const PLATFORM_CHECKALT_REVEAL_CONSUMED_ACTION = 'platform.checkalt_bank_reveal.consumed';
export const PLATFORM_CHECKALT_REVEAL_MAX_AGE_MINUTES = 5;
export const PLATFORM_CHECKALT_REVEAL_EVENT = 'onboarding.checkalt_bank_details_revealed';

/** KMS encryption-context fields of the two bank numbers (crypto.mjs binds tenant, environment and field). */
export const BANK_ACCOUNT_NUMBER_FIELD = 'bank_account_number';
export const BANK_ROUTING_NUMBER_FIELD = 'bank_routing_number';

export const CHECKALT_REVEAL_STEPUP_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('platform-checkalt-reveal:' || $1::uuid::text, 0))`;

export const CHECKALT_REVEAL_STEPUP_SQL = `SELECT s.id, s.tenant_id
  FROM public.financial_stepup_log s
 WHERE s.user_id = $1::uuid
   AND s.tenant_id = $2::uuid
   AND s.action_key = $3
   AND s.succeeded IS TRUE
   AND s.factor_type = 'totp'
   AND (s.metadata->>'source') = 'app_financial_totp'
   AND (s.metadata->>'login_session') = $4
   AND s.created_at > now() - make_interval(mins => $5::int)
   AND NOT EXISTS (
     SELECT 1
       FROM public.financial_stepup_log used
      WHERE used.user_id = s.user_id
        AND used.action_key = $6
        AND (used.metadata->>'stepup_id') = s.id::text)
 ORDER BY s.created_at DESC
 LIMIT 1`;

export const CHECKALT_REVEAL_CONSUME_SQL = `INSERT INTO public.financial_stepup_log
  (user_id, tenant_id, action_key, factor_type, succeeded, metadata)
VALUES ($1::uuid, $2::uuid, $3, 'totp', true, $4::jsonb)`;

/** The unspent, fresh step-up of this user for this tenant in this login, or null. Takes the per-user lock first. */
export const loadCheckAltRevealStepUp = async (client, { userId, tenantId, loginSession }) => {
  if (!loginSession) return null;
  await client.query(CHECKALT_REVEAL_STEPUP_LOCK_SQL, [userId]);
  return (await client.query(CHECKALT_REVEAL_STEPUP_SQL, [
    userId,
    tenantId,
    PLATFORM_CHECKALT_REVEAL_TOTP_ACTION,
    loginSession,
    PLATFORM_CHECKALT_REVEAL_MAX_AGE_MINUTES,
    PLATFORM_CHECKALT_REVEAL_CONSUMED_ACTION,
  ])).rows[0] || null;
};

/**
 * Spends the step-up. The row's source is not app_financial_totp, so it can never itself satisfy a
 * step-up; it is written under the server's writer flag (SQL 97), the same as admin-reset-totp.
 */
export const consumeCheckAltRevealStepUp = async (client, { userId, stepUp }) => {
  await client.query("SELECT set_config('app.stepup_writer', '1', true)");
  try {
    return await client.query(CHECKALT_REVEAL_CONSUME_SQL, [
      userId,
      stepUp.tenant_id,
      PLATFORM_CHECKALT_REVEAL_CONSUMED_ACTION,
      JSON.stringify({ stepup_id: String(stepUp.id), source: 'platform_checkalt_reveal_consumed' }),
    ]);
  } finally {
    await client.query("SELECT set_config('app.stepup_writer', '0', true)").catch(() => {});
  }
};
