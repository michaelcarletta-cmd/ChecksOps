-- SQL 197: automatic payout also pays 4 business days after Check Alt accepted the deposit, when the deposit has not
-- come back returned or rejected, even if it never shows as cleared. AWS only: nothing under supabase/migrations
-- changes.
--
-- Why (2026-12-17): SQL 196's job pays an armed check only once a public.checkalt_deposits row of the check's own
-- company reads lower(status) = 'cleared'. The API writes 'cleared' only when Check Alt returns a depositDate with it
-- (aws/functions/api/providers/amounts.mjs applyCheckAltSettlementInvariant; 200 / cleared / settled without that date
-- stays 'submitted'). When that date never comes back, an armed check would wait for ever. Asked what the backup should
-- be, the owner chose "Automatic after X days", with X "4 business days": if Check Alt accepted the deposit and it has
-- not come back returned or rejected after 4 business days, the job pays on its own even without 'cleared'.
--
-- What "accepted by Check Alt" means here, from the code that writes the rows:
--   - a deposit row whose lower(status) is 'submitted'. checkalt-submit.mjs writes 'submitted' when Check Alt's
--     /fincapture/deposit/process answers OK and the item is neither rejected (120) nor waiting for approval (40);
--     checkalt-idempotency.mjs persistAutoApproveOutcome moves 'pending_approval' to 'submitted' only on a confirmed
--     approval; checkalt-approve.mjs writes 'submitted' only after Check Alt confirmed a manager's approval
--     (success true); amounts.mjs maps 127 / Approved, pending and submitted to 'submitted'. pending, queued,
--     submitting, pending_approval, error, rejected, returned and duplicate are not accepted;
--   - with checkalt_reference set and submitted_at set (persistProviderOutcome stamps submitted_at only together with
--     the reference Check Alt returned);
--   - the moment of acceptance is GREATEST(submitted_at, approved_at): approved_at when the item had to be approved
--     (persistAutoApproveOutcome stamps it), else submitted_at. A deposit approved by a manager
--     (checkalt-approve.mjs, through persistPollOutcome) or in Check Alt's own portal gets no approved_at today, so for
--     it the count starts at submitted_at, when Check Alt received it, which can be earlier than the approval. With
--     more than one accepted row for the check, the latest acceptance counts.
-- Business days: Monday to Friday on UTC calendar dates; there is no holiday calendar, so a bank holiday counts as a
-- business day. The days counted are the UTC dates after the acceptance date up to and including the run's date
-- (p_now, else now(), in UTC); the fallback needs at least 4 of them to be Monday to Friday. Accepted on a Monday: paid
-- from Friday (UTC). Accepted on a Friday, Saturday or Sunday: paid from the next Thursday (UTC).
-- "Not come back": no public.checkalt_deposits row of the check, of any company, reads lower(status) 'returned' or
-- 'rejected'. A check with an earlier rejected or returned deposit that was resubmitted therefore waits for 'cleared'.
-- The check itself must still be in the Deposited stage and not 'returned' (SQL 196's own rule, unchanged below), which
-- SQL 123's trigger leaves when a deposit is rejected, errors, is a duplicate or is returned.
--
-- The risk, plainly: a check paid on this fallback that the bank returns after day 4 has already been paid out to the
-- stakeholders; nothing here takes the money back.
--
-- What this file does: CREATE OR REPLACE public.aws_auto_payouts_claim(timestamptz, integer, uuid[]), the function
-- SQL 196 created, same signature, same RETURNS TABLE (check_id, tenant_id, send_key, snapshot, enabled_by,
-- stepup_log_id, claimed_at), same attributes (plpgsql, VOLATILE, SECURITY DEFINER, search_path public, row_security
-- off), the same grants, with two changes in its body:
--   1. the deposit condition of the rows it takes: SQL 196's cleared deposit of the check's own company (unchanged), OR
--      a deposit of the check's own company accepted by Check Alt (above) at least 4 business days before the run, with
--      no returned or rejected deposit for the check;
--   2. the check_audit_log row of a check it claims on the fallback (not cleared) says so: event_description
--      'Automatic payout started: 4 business days passed since Check Alt accepted the deposit', event_data reason
--      'deposit_age_fallback' with accepted_at and business_days, source 'sql197'. A check claimed because its deposit
--      cleared writes SQL 196's row unchanged ('Automatic payout started: the deposit cleared').
-- Everything else is SQL 196's, unchanged and in the same order: up to p_limit (1-200, 50 when NULL) rows, enabled and
-- armed, of the listed companies only (NULL or empty takes nothing), whose check still belongs to that company, oldest
-- turn-on first, FOR UPDATE SKIP LOCKED; then for each: not in the Deposited stage or 'returned' -> stale
-- check_not_payable; a payment_transfers row of the check that is not failed, canceled or cancelled -> stale
-- prior_payout; shares now above the check -> over_allocated; shares or amount changed since the turn-on -> stale
-- shares_changed_since_enabled; otherwise claimed (send_key set once), returned. Those rows keep writing SQL 196's
-- audit rows (source 'sql196').
-- EXECUTE: REVOKE ALL FROM PUBLIC, and from anon, authenticated and service_role where those roles exist; GRANT EXECUTE
-- TO checksops (the API login), as in SQL 196.
--
-- Not changed: no table, column, constraint, index, policy, RLS setting, table grant, trigger or row; no other
-- function (SQL 196's other four, aws_auto_payout_finish included, stay as they are). The job
-- (aws/functions/api/auto-payout.mjs) calls the claim exactly as before.
--
-- Refuses to run (55000 sql197_prerequisite_missing) without the relations, columns, functions and the role it uses
-- (SQL 196's table and claim included), and (55000 sql197_definer_cannot_read) unless the applying login owns
-- public.check_auto_payouts, public.check_intake_items, public.checkalt_deposits, public.check_stakeholders,
-- public.check_audit_log and public.payment_transfers without FORCE ROW LEVEL SECURITY, or is a superuser or BYPASSRLS.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
-- Idempotent: CREATE OR REPLACE FUNCTION; a REVOKE or GRANT already in place is a no-op.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.

DO $sql197_prereq$
DECLARE
  v_missing text[];
BEGIN
  SELECT array_agg(name ORDER BY name) INTO v_missing
  FROM (
    VALUES
      ('public.check_auto_payouts', pg_catalog.to_regclass('public.check_auto_payouts')::oid),
      ('public.check_intake_items', pg_catalog.to_regclass('public.check_intake_items')::oid),
      ('public.checkalt_deposits', pg_catalog.to_regclass('public.checkalt_deposits')::oid),
      ('public.check_stakeholders', pg_catalog.to_regclass('public.check_stakeholders')::oid),
      ('public.check_audit_log', pg_catalog.to_regclass('public.check_audit_log')::oid),
      ('public.payment_transfers', pg_catalog.to_regclass('public.payment_transfers')::oid),
      ('public.aws_check_auto_payout_shares(uuid)', pg_catalog.to_regprocedure('public.aws_check_auto_payout_shares(uuid)')::oid),
      ('public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[])', pg_catalog.to_regprocedure('public.aws_auto_payouts_claim(timestamptz, integer, uuid[])')::oid),
      ('gen_random_uuid()', pg_catalog.to_regprocedure('gen_random_uuid()')::oid),
      ('role checksops', (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'checksops'))
  ) AS req(name, obj)
  WHERE obj IS NULL;
  IF v_missing IS NULL THEN
    -- pg_attribute, not information_schema.columns: the latter lists only the columns the applying login holds a
    -- privilege on.
    SELECT array_agg('column public.' || want.tbl || '.' || want.col ORDER BY want.tbl, want.col) INTO v_missing
    FROM (VALUES
      ('check_audit_log', 'actor_id'), ('check_audit_log', 'check_id'), ('check_audit_log', 'event_data'),
      ('check_audit_log', 'event_description'), ('check_audit_log', 'event_type'), ('check_audit_log', 'tenant_id'),
      ('check_auto_payouts', 'check_id'), ('check_auto_payouts', 'claimed_at'), ('check_auto_payouts', 'enabled'),
      ('check_auto_payouts', 'enabled_at'), ('check_auto_payouts', 'enabled_by'), ('check_auto_payouts', 'finished_at'),
      ('check_auto_payouts', 'last_error'), ('check_auto_payouts', 'send_key'), ('check_auto_payouts', 'snapshot'),
      ('check_auto_payouts', 'status'), ('check_auto_payouts', 'stepup_log_id'), ('check_auto_payouts', 'tenant_id'),
      ('check_auto_payouts', 'updated_at'),
      ('check_intake_items', 'check_stage'), ('check_intake_items', 'id'), ('check_intake_items', 'status'),
      ('check_intake_items', 'tenant_id'),
      ('checkalt_deposits', 'approved_at'), ('checkalt_deposits', 'check_intake_item_id'),
      ('checkalt_deposits', 'checkalt_reference'), ('checkalt_deposits', 'status'),
      ('checkalt_deposits', 'submitted_at'), ('checkalt_deposits', 'tenant_id'),
      ('payment_transfers', 'check_id'), ('payment_transfers', 'status')) AS want(tbl, col)
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = pg_catalog.to_regclass('public.' || want.tbl) AND a.attname = want.col AND a.attnum > 0
         AND NOT a.attisdropped
    );
  END IF;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'sql197_prerequisite_missing: %', array_to_string(v_missing, ', ') USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class t
    JOIN pg_catalog.pg_roles me ON me.rolname = current_user
    WHERE t.oid IN ('public.check_auto_payouts'::regclass, 'public.check_intake_items'::regclass,
                    'public.checkalt_deposits'::regclass, 'public.check_stakeholders'::regclass,
                    'public.check_audit_log'::regclass, 'public.payment_transfers'::regclass)
      AND NOT (me.rolsuper OR me.rolbypassrls
               OR (pg_catalog.pg_has_role(current_user, t.relowner, 'USAGE') AND NOT t.relforcerowsecurity))
  ) THEN
    RAISE EXCEPTION 'sql197_definer_cannot_read: the applying login must own public.check_auto_payouts, public.check_intake_items, public.checkalt_deposits, public.check_stakeholders, public.check_audit_log and public.payment_transfers (no FORCE ROW LEVEL SECURITY), or be a superuser or BYPASSRLS'
      USING ERRCODE = '55000';
  END IF;
END
$sql197_prereq$;

-- SQL 196's claim, replaced in place: the armed checks of the given companies whose deposit has cleared, or was
-- accepted by Check Alt at least 4 business days ago and has not come back, stamping each before it pays.
CREATE OR REPLACE FUNCTION public.aws_auto_payouts_claim(p_now timestamptz, p_limit integer, p_tenant_ids uuid[])
RETURNS TABLE (
  check_id uuid, tenant_id uuid, send_key uuid, snapshot jsonb, enabled_by uuid, stepup_log_id uuid,
  claimed_at timestamptz
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_now timestamptz := COALESCE(p_now, now());
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200);
  r record;
  v_live jsonb;
  v_key uuid;
  v_stage text;
  v_status text;
BEGIN
  IF p_tenant_ids IS NULL OR cardinality(p_tenant_ids) = 0 THEN
    RETURN;
  END IF;
  FOR r IN
    SELECT a.check_id, a.tenant_id, a.send_key, a.snapshot, a.enabled_by, a.stepup_log_id,
           dep.cleared, dep.accepted_at, bd.business_days
      FROM public.check_auto_payouts a
      JOIN public.check_intake_items c ON c.id = a.check_id AND c.tenant_id = a.tenant_id
     CROSS JOIN LATERAL (
       SELECT EXISTS (
                SELECT 1 FROM public.checkalt_deposits d
                 WHERE d.check_intake_item_id = a.check_id
                   AND d.tenant_id = c.tenant_id
                   AND lower(d.status) = 'cleared'
              ) AS cleared,
              -- Accepted by Check Alt: submitted (after any approval), with Check Alt's reference; the latest one.
              (SELECT max(GREATEST(d.submitted_at, d.approved_at)) FROM public.checkalt_deposits d
                WHERE d.check_intake_item_id = a.check_id
                  AND d.tenant_id = c.tenant_id
                  AND lower(d.status) = 'submitted'
                  AND d.checkalt_reference IS NOT NULL
                  AND d.submitted_at IS NOT NULL) AS accepted_at,
              EXISTS (
                SELECT 1 FROM public.checkalt_deposits x
                 WHERE x.check_intake_item_id = a.check_id
                   AND lower(x.status) IN ('returned', 'rejected')
              ) AS came_back
     ) dep
     CROSS JOIN LATERAL (
       -- Monday to Friday UTC dates after the acceptance date, up to and including the run's date; no holidays. Any 14
       -- days hold more than 4 of them, so counting at most 14 decides the same.
       SELECT count(*)::integer AS business_days
         FROM generate_series(1, LEAST(((v_now AT TIME ZONE 'UTC')::date - (dep.accepted_at AT TIME ZONE 'UTC')::date), 14)) g(n)
        WHERE extract(isodow FROM ((dep.accepted_at AT TIME ZONE 'UTC')::date + g.n)) < 6
     ) bd
     WHERE a.enabled
       AND a.status = 'armed'
       AND a.tenant_id = ANY (p_tenant_ids)
       AND (dep.cleared
            OR (dep.accepted_at IS NOT NULL AND NOT dep.came_back AND bd.business_days >= 4))
     ORDER BY a.enabled_at, a.check_id
     LIMIT v_limit
     FOR UPDATE OF a SKIP LOCKED
  LOOP
    -- The check as it is now.
    SELECT c.check_stage::text, lower(c.status::text) INTO v_stage, v_status
      FROM public.check_intake_items c WHERE c.id = r.check_id;
    v_live := public.aws_check_auto_payout_shares(r.check_id);
    IF v_stage IS DISTINCT FROM 'deposited' OR v_status IS NOT DISTINCT FROM 'returned' THEN
      -- Returned, funds_released, disbursed_externally or any stage but Deposited: not paid.
      UPDATE public.check_auto_payouts a
         SET status = 'stale', last_error = 'check_not_payable', updated_at = now()
       WHERE a.check_id = r.check_id;
      INSERT INTO public.check_audit_log (check_id, tenant_id, actor_id, event_type, event_description, event_data)
      VALUES (r.check_id, r.tenant_id, NULL, 'auto_payout_stale',
              'Automatic payout stopped: the check is not in a state that can be paid',
              jsonb_build_object('reason', 'check_not_payable', 'check_stage', v_stage, 'status', v_status,
                                 'automatic', true, 'source', 'sql196'));
    ELSIF EXISTS (
      SELECT 1 FROM public.payment_transfers t
       WHERE t.check_id = r.check_id
         AND lower(COALESCE(t.status, '')) NOT IN ('failed', 'canceled', 'cancelled')
    ) THEN
      -- Something was already sent from this check: automatic payout only pays a check nothing has been sent from.
      UPDATE public.check_auto_payouts a
         SET status = 'stale', last_error = 'prior_payout', updated_at = now()
       WHERE a.check_id = r.check_id;
      INSERT INTO public.check_audit_log (check_id, tenant_id, actor_id, event_type, event_description, event_data)
      VALUES (r.check_id, r.tenant_id, NULL, 'auto_payout_stale',
              'Automatic payout stopped: a payment was already sent from this check',
              jsonb_build_object('reason', 'prior_payout', 'automatic', true, 'source', 'sql196'));
    ELSIF (v_live->>'total_cents')::bigint > COALESCE((v_live->>'check_amount_cents')::bigint, 0) THEN
      -- The shares now add up to more than the check: not paid.
      UPDATE public.check_auto_payouts a
         SET status = 'over_allocated', last_error = 'shares_exceed_check_amount', updated_at = now()
       WHERE a.check_id = r.check_id;
      INSERT INTO public.check_audit_log (check_id, tenant_id, actor_id, event_type, event_description, event_data)
      VALUES (r.check_id, r.tenant_id, NULL, 'auto_payout_over_allocated',
              'Automatic payout stopped: the shares add up to more than the check',
              jsonb_build_object('current', v_live, 'automatic', true, 'source', 'sql196'));
    ELSIF v_live IS DISTINCT FROM r.snapshot THEN
      -- A share, a stakeholder or the check amount changed since the turn-on: not paid until it is turned on again.
      UPDATE public.check_auto_payouts a
         SET status = 'stale', last_error = 'shares_changed_since_enabled', updated_at = now()
       WHERE a.check_id = r.check_id;
      INSERT INTO public.check_audit_log (check_id, tenant_id, actor_id, event_type, event_description, event_data)
      VALUES (r.check_id, r.tenant_id, NULL, 'auto_payout_stale',
              'Automatic payout stopped: the shares or the check amount changed after it was turned on',
              jsonb_build_object('reason', 'shares_changed_since_enabled', 'current', v_live, 'automatic', true,
                                 'source', 'sql196'));
    ELSE
      -- Stamped before the money moves; the key is set once and never regenerated.
      v_key := COALESCE(r.send_key, gen_random_uuid());
      UPDATE public.check_auto_payouts a
         SET status = 'claimed', send_key = v_key, claimed_at = v_now, finished_at = NULL, last_error = NULL,
             updated_at = now()
       WHERE a.check_id = r.check_id;
      IF r.cleared THEN
        INSERT INTO public.check_audit_log (check_id, tenant_id, actor_id, event_type, event_description, event_data)
        VALUES (r.check_id, r.tenant_id, NULL, 'auto_payout_claimed',
                'Automatic payout started: the deposit cleared',
                jsonb_build_object('send_key', v_key, 'total_cents', (r.snapshot->>'total_cents')::bigint,
                                   'automatic', true, 'source', 'sql196'));
      ELSE
        -- Paid on the owner's fallback, not because the deposit cleared.
        INSERT INTO public.check_audit_log (check_id, tenant_id, actor_id, event_type, event_description, event_data)
        VALUES (r.check_id, r.tenant_id, NULL, 'auto_payout_claimed',
                'Automatic payout started: 4 business days passed since Check Alt accepted the deposit',
                jsonb_build_object('send_key', v_key, 'total_cents', (r.snapshot->>'total_cents')::bigint,
                                   'reason', 'deposit_age_fallback', 'accepted_at', r.accepted_at,
                                   'business_days', r.business_days, 'automatic', true, 'source', 'sql197'));
      END IF;
      check_id := r.check_id; tenant_id := r.tenant_id; send_key := v_key; snapshot := r.snapshot;
      enabled_by := r.enabled_by; stepup_log_id := r.stepup_log_id; claimed_at := v_now;
      RETURN NEXT;
    END IF;
  END LOOP;
END
$$;

REVOKE ALL ON FUNCTION public.aws_auto_payouts_claim(timestamptz, integer, uuid[]) FROM PUBLIC;

DO $sql197_revoke$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = v_role) THEN
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.aws_auto_payouts_claim(timestamptz, integer, uuid[]) FROM %I', v_role);
    END IF;
  END LOOP;
END
$sql197_revoke$;

GRANT EXECUTE ON FUNCTION public.aws_auto_payouts_claim(timestamptz, integer, uuid[]) TO checksops;
COMMENT ON FUNCTION public.aws_auto_payouts_claim(timestamptz, integer, uuid[]) IS
  'SQL 197 (replaces SQL 196''s): the automatic payout job takes up to p_limit (1-200) armed checks of the given companies whose own deposit is cleared, or was accepted by Check Alt (submitted, with its reference) at least 4 business days (Monday to Friday, UTC dates, no holidays) before the run and no deposit of the check came back returned or rejected; a check that is not in the Deposited stage, that a payment was already sent from, or whose shares or amount changed since the turn-on becomes stale, one whose shares exceed the check over_allocated, the rest are stamped claimed (send_key set once) before they are returned, with an audit row that says whether the deposit cleared or the 4-business-day fallback paid it. A check is never returned twice. checksops only.';
