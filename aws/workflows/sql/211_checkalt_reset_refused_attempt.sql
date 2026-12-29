-- SQL 211: put back one Check Alt deposit attempt that Check Alt answered not-ok, so the next Deposit press claims it
-- normally. AWS only: nothing under supabase/migrations changes.
--
-- Why (owner 2026-12-29: "Condition one try to deposit a check, and it says resubmit deposit, and the bank did not
-- confirm this deposit", then "I just registered condition one", "The deposit still didn't go through", "There is
-- nothing in check alt portal" and "yes, write the unlock and open it for review"):
--   - Deposit was pressed on 2026-12-29 at 19:53 UTC. checkalt-submit.mjs claimed the attempt (markHttpAttempted) and
--     sent POST /fincapture/deposit/process; Check Alt answered not-ok, so the API answered 502 (API Gateway access log,
--     19:53:27 UTC) and persistProviderOutcome saved the row as status 'error', failure_class 'provider_error',
--     last_error set, checkalt_reference NULL, provider_http_attempted_at set, last_status_payload phase
--     'provider_outcome' (aws/functions/api/providers/production/checkalt-idempotency.mjs).
--   - The access log then shows the presses at 19:54:48 and, after the owner registered the account (register and verify
--     answered 200 at 19:59:59 and 20:00:01), at 20:01:20 UTC: both answered 200 with the same 1146-byte body.
--   - The API treats such a row as "may have reached the provider" (rowHasProviderHttpAttempt,
--     shouldReconcileInsteadOfPost) and answers reconciliation_required on every later press, so the check cannot be
--     deposited again. The owner looked in the Check Alt portal: the deposit is not there.
--   - The read-only inspect checkalt-deposit-state-inspect (2026-12-29, SSM 0284694a-260f-452a-bdc7-c9e09f8df153, main
--     8ccac818) found exactly one stranded row of 143: created, attempted and updated in the minute 2026-12-29 19:53
--     UTC, status 'error', failure_class 'provider_error', last_error set, phase 'provider_outcome', checkalt_reference
--     NULL; its check is approved_for_deposit / ready_for_deposit, not deposited, and has no other checkalt_deposits
--     row. The inspect names no tenant: that the row is Condition One's rests on the time of the press.
--   - Check Alt's reason is not known here. The owner's registration is the likely fix, not a confirmed one, so the
--     reset records the neutral reason 'provider_answered_not_ok'.
--   - SQL 201's function has the same rule, but its file is history and calls it only for 2026-12-18 14:25 UTC. This file
--     adds its own function instead of replacing that one, so SQL 201's fingerprint stays as it was applied.
--
-- failure_class and last_error are cleared, as in SQL 201: persistProviderOutcome writes failure_class = COALESCE($4,
-- failure_class) and last_error = COALESCE($5, last_error), and a successful outcome passes NULL for both, so values left
-- on the row would survive the retry. The previous status and failure_class are kept in
-- last_status_payload.stranded_reset. The last_error text is not copied anywhere (the check screen reads
-- last_status_payload): whoever needs Check Alt's words must read them before the production apply.
--
-- What this file does:
-- 1) A new function public.aws_checkalt_reset_refused_attempt(p_window_start timestamptz, p_window_end timestamptz)
--    RETURNS integer (plpgsql, VOLATILE, SECURITY DEFINER, search_path = public, pg_temp, row_security = off; owned by
--    the applying login; EXECUTE revoked from PUBLIC, anon, authenticated, service_role and checksops where they
--    exist: only the owner, the guarded admin path, can run it). It names no deposit, check, tenant, user or amount.
--    A refused attempt in the window [p_window_start, p_window_end) (at most one hour) is a checkalt_deposits row with
--    ALL of:
--      checkalt_reference IS NULL; status = 'error'; failure_class = 'provider_error'; last_error IS NOT NULL;
--      last_status_payload->>'phase' = 'provider_outcome'; provider_http_attempted_at and created_at in the window;
--      its check (check_intake_items) exists with deposited_at IS NULL; the check has no other checkalt_deposits row.
--    It locks the matching rows and counts them:
--      more than 1  RAISE 55000 sql211_ambiguous_refused_attempts (the transaction rolls back; nothing changes);
--      0            returns 0 and changes nothing (a NOTICE says whether a row of the window is already reset:
--                   status 'queued', provider_http_attempted_at NULL, last_status_payload.stranded_reset.migration
--                   '211');
--      exactly 1    sets that row back to the state insertQueuedDeposit leaves: status 'queued',
--                   provider_http_attempted_at NULL, failure_class NULL, last_error NULL, last_status_payload merged
--                   with {"phase": "queued_before_http", "provider_http_attempted": false, "stranded_reset":
--                   {"reason": "provider_answered_not_ok", "migration": "211", "at": now(), "previous_status": "error",
--                   "previous_failure_class": "provider_error"}}, updated_at now(); returns 1. checkalt_reference
--                   stays NULL; every other column is untouched. The update re-checks the whole rule; anything but one
--                   row raises sql211_ambiguous_refused_attempts.
--    After the reset, rowHasProviderHttpAttempt, shouldReconcileInsteadOfPost and shouldBlockNewProcessPost are false
--    for the row, and markHttpAttempted claims it on the next Deposit press with the same amount (the idempotency key).
-- 2) Calls it once for the minute 2026-12-29 19:53 UTC: [2026-12-29 19:53:00+00, 2026-12-29 19:54:00+00).
--
-- If the check is marked deposited before the apply (for example after a mobile deposit), the rule no longer matches:
-- the production precondition refuses and nothing is unlocked.
--
-- Triggers: the four AFTER INSERT OR UPDATE OF status triggers on checkalt_deposits (SQL 120's billing event, SQL
-- 121's cash-job payment, SQL 123's check status, SQL 152's failed-deposit fee) act only when a deposit becomes
-- submitted / cleared, or rejected / error / duplicate / returned; for error -> queued each returns without a write.
--
-- Not changed: no table, column, constraint, index, trigger, policy or grant; check_intake_items is only read; no
-- check_billing_events row (a failed_deposit fee SQL 152 recorded for the 19:53 error, if any, stays); SQL 201's
-- function; no other checkalt_deposits row.
--
-- Refuses (55000):
--   sql211_prerequisite_missing         public.checkalt_deposits, public.check_intake_items or a column the function
--                                       reads or writes is missing;
--   sql211_definer_cannot_read          the applying login does not own checkalt_deposits and check_intake_items
--                                       without FORCE ROW LEVEL SECURITY and is neither a superuser nor BYPASSRLS;
--   sql211_ambiguous_refused_attempts   more than one row matches the rule (from the function).
--   22023 sql211_invalid_window          a NULL, empty, reversed or longer-than-one-hour window (from the function).
-- The release engine (release-sql-specs.mjs) additionally requires, before the file runs, exactly one refused attempt
-- in the window on production and none on staging (checkalt_refused_attempt_in_window).
-- Idempotent: CREATE OR REPLACE FUNCTION, the REVOKEs; a second call finds no refused attempt and returns 0.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.

DO $sql211_prereq$
DECLARE
  v_missing text[];
BEGIN
  SELECT array_agg(name ORDER BY name) INTO v_missing
  FROM (
    VALUES
      ('public.checkalt_deposits', pg_catalog.to_regclass('public.checkalt_deposits')::oid),
      ('public.check_intake_items', pg_catalog.to_regclass('public.check_intake_items')::oid)
  ) AS req(name, obj)
  WHERE obj IS NULL;
  IF v_missing IS NULL THEN
    -- pg_attribute, not information_schema.columns: the latter lists only the columns the applying login holds a
    -- privilege on.
    SELECT array_agg('column public.' || want.tbl || '.' || want.col ORDER BY want.tbl, want.col) INTO v_missing
    FROM (VALUES
      ('check_intake_items', 'deposited_at'), ('check_intake_items', 'id'),
      ('checkalt_deposits', 'check_intake_item_id'), ('checkalt_deposits', 'checkalt_reference'),
      ('checkalt_deposits', 'created_at'), ('checkalt_deposits', 'failure_class'), ('checkalt_deposits', 'id'),
      ('checkalt_deposits', 'last_error'), ('checkalt_deposits', 'last_status_payload'),
      ('checkalt_deposits', 'provider_http_attempted_at'), ('checkalt_deposits', 'status'),
      ('checkalt_deposits', 'updated_at')) AS want(tbl, col)
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = pg_catalog.to_regclass('public.' || want.tbl) AND a.attname = want.col AND a.attnum > 0
         AND NOT a.attisdropped
    );
  END IF;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'sql211_prerequisite_missing: %', array_to_string(v_missing, ', ') USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class t
    JOIN pg_catalog.pg_roles me ON me.rolname = current_user
    WHERE t.oid IN ('public.checkalt_deposits'::regclass, 'public.check_intake_items'::regclass)
      AND NOT (me.rolsuper OR me.rolbypassrls
               OR (pg_catalog.pg_has_role(current_user, t.relowner, 'USAGE') AND NOT t.relforcerowsecurity))
  ) THEN
    RAISE EXCEPTION 'sql211_definer_cannot_read: the applying login must own public.checkalt_deposits and public.check_intake_items (no FORCE ROW LEVEL SECURITY), or be a superuser or BYPASSRLS'
      USING ERRCODE = '55000';
  END IF;
END
$sql211_prereq$;

-- 1) The reset of one refused attempt -------------------------------------------------
CREATE OR REPLACE FUNCTION public.aws_checkalt_reset_refused_attempt(p_window_start timestamptz, p_window_end timestamptz)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET row_security = off
AS $$
DECLARE
  v_matches integer;
  v_reset integer;
  v_already integer;
BEGIN
  IF p_window_start IS NULL OR p_window_end IS NULL OR p_window_end <= p_window_start
     OR p_window_end - p_window_start > interval '1 hour' THEN
    RAISE EXCEPTION 'sql211_invalid_window: the window must be non-empty and at most one hour' USING ERRCODE = '22023';
  END IF;

  SELECT count(*) INTO v_matches
    FROM (
      SELECT d.id
        FROM public.checkalt_deposits d
        JOIN public.check_intake_items c ON c.id = d.check_intake_item_id
       WHERE d.checkalt_reference IS NULL
         AND d.status = 'error'
         AND d.failure_class = 'provider_error'
         AND d.last_error IS NOT NULL
         AND d.last_status_payload->>'phase' = 'provider_outcome'
         AND d.provider_http_attempted_at >= p_window_start AND d.provider_http_attempted_at < p_window_end
         AND d.created_at >= p_window_start AND d.created_at < p_window_end
         AND c.deposited_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM public.checkalt_deposits o
            WHERE o.check_intake_item_id = d.check_intake_item_id AND o.id <> d.id)
       FOR UPDATE OF d
    ) AS refused;

  IF v_matches > 1 THEN
    RAISE EXCEPTION 'sql211_ambiguous_refused_attempts: % rows match; nothing changed', v_matches USING ERRCODE = '55000';
  END IF;

  IF v_matches = 0 THEN
    SELECT count(*) INTO v_already
      FROM public.checkalt_deposits d
     WHERE d.status = 'queued'
       AND d.provider_http_attempted_at IS NULL
       AND d.checkalt_reference IS NULL
       AND d.created_at >= p_window_start AND d.created_at < p_window_end
       AND d.last_status_payload->'stranded_reset'->>'migration' = '211';
    IF v_already > 0 THEN
      RAISE NOTICE 'sql211_already_reset: % row(s) of the window already reset; nothing changed', v_already;
    ELSE
      RAISE NOTICE 'sql211_no_refused_attempt: no refused attempt in the window; nothing changed';
    END IF;
    RETURN 0;
  END IF;

  UPDATE public.checkalt_deposits d
     SET status = 'queued',
         provider_http_attempted_at = NULL,
         failure_class = NULL,
         last_error = NULL,
         last_status_payload = COALESCE(d.last_status_payload, '{}'::jsonb)
           || '{"phase": "queued_before_http", "provider_http_attempted": false}'::jsonb
           || jsonb_build_object('stranded_reset', jsonb_build_object(
                'reason', 'provider_answered_not_ok', 'migration', '211', 'at', now(),
                'previous_status', d.status, 'previous_failure_class', d.failure_class)),
         updated_at = now()
   WHERE d.checkalt_reference IS NULL
     AND d.status = 'error'
     AND d.failure_class = 'provider_error'
     AND d.last_error IS NOT NULL
     AND d.last_status_payload->>'phase' = 'provider_outcome'
     AND d.provider_http_attempted_at >= p_window_start AND d.provider_http_attempted_at < p_window_end
     AND d.created_at >= p_window_start AND d.created_at < p_window_end
     AND EXISTS (
       SELECT 1 FROM public.check_intake_items c
        WHERE c.id = d.check_intake_item_id AND c.deposited_at IS NULL)
     AND NOT EXISTS (
       SELECT 1 FROM public.checkalt_deposits o
        WHERE o.check_intake_item_id = d.check_intake_item_id AND o.id <> d.id);
  GET DIAGNOSTICS v_reset = ROW_COUNT;
  IF v_reset <> 1 THEN
    RAISE EXCEPTION 'sql211_ambiguous_refused_attempts: % rows updated; nothing changed', v_reset USING ERRCODE = '55000';
  END IF;
  RETURN 1;
END
$$;
REVOKE ALL ON FUNCTION public.aws_checkalt_reset_refused_attempt(timestamptz, timestamptz) FROM PUBLIC;
DO $sql211_revoke$
DECLARE
  v_grantee text;
BEGIN
  FOREACH v_grantee IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'checksops'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = v_grantee) THEN
      EXECUTE format('REVOKE ALL ON FUNCTION public.aws_checkalt_reset_refused_attempt(timestamptz, timestamptz) FROM %I', v_grantee);
    END IF;
  END LOOP;
END
$sql211_revoke$;
COMMENT ON FUNCTION public.aws_checkalt_reset_refused_attempt(timestamptz, timestamptz) IS
  'SQL 211: puts the one Check Alt deposit attempt in the window that Check Alt answered not-ok (status error, failure_class provider_error, attempted, no reference, check not deposited, its only deposit row) back to queued; 0 when none, raises when more than one. Owner only.';

-- 2) Once: the attempt Check Alt answered not-ok on 2026-12-29 at 19:53 UTC ----------------------
DO $sql211_reset$
DECLARE
  v_reset integer;
BEGIN
  v_reset := public.aws_checkalt_reset_refused_attempt('2026-12-29 19:53:00+00'::timestamptz, '2026-12-29 19:54:00+00'::timestamptz);
  RAISE NOTICE 'SQL 211: % Check Alt deposit refused attempt(s) put back to queued', v_reset;
END
$sql211_reset$;
