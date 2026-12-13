-- SQL 191: the outstanding-funds reminder counts its 30 days from the deposit, not from the upload. AWS only: nothing under
-- supabase/migrations changes.
--
-- Why (owner 2026-12-13): "For the outstanding checks notifications for that 30 days of an outstanding check should not
-- begin until after a check is deposited. that is when the 30 days starts, not the date of issuance".
--
-- SQL 181's public.aws_push_outstanding_scan(timestamptz) started the clock at the newest created_at (upload time) of the
-- owning company's checks on the claim. This file replaces that one function with the same signature, result, owner and
-- grant (none: REVOKE ALL FROM PUBLIC), and changes two things:
--
--   1) The clock is the claim's newest deposit: for each of the owning company's checks on the claim, its deposit time is
--      check_intake_items.deposited_at (set by the Check Alt approval, SQL 123), else deposit_items.cleared_at (set by a
--      manual branch deposit, workflow-rpc.mjs mark_manual_deposit). The newest of those is the claim's clock. A claim
--      with no deposited check gets no reminder; a newer check that is not deposited yet does not restart the clock until
--      it is deposited. Periods, figures, audience, title, body and source key are SQL 181's (the key still carries the
--      clock time, now the deposit time).
--   2) At most one outstanding reminder per claim, owning company and company told in any 29 days (push_outbox rows with
--      source_table 'claims', that claim, that company, source_event 'outstanding:<owning company>:...'). Without it the
--      first daily scan after this file would queue a second reminder for a claim SQL 181 already reminded from its
--      upload date, since the deposit time gives the key a new value.
--
-- What is outstanding (expected less received, the deductible for contractors only) is unchanged; received still counts
-- every check of the owning company on the claim, deposited or not, as the Outstanding tab does.
--
-- Not changed: push_outstanding_runs, aws_push_claim_customer, aws_push_outstanding_daily, aws_push_outbox_claim, the
-- push sender, any table, column, policy or grant. No notification row is written by this file.
--
-- Refuses (55000):
--   sql191_prerequisite_missing  SQL 181 is not applied (aws_push_outstanding_scan, aws_push_outstanding_daily or
--                                push_outstanding_runs is missing), or a column this file reads is missing.
-- Idempotent: CREATE OR REPLACE.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.

DO $sql191_prerequisites$
DECLARE
  v_missing text[] := ARRAY[]::text[];
  v_fn text;
  r record;
BEGIN
  IF to_regclass('public.push_outbox') IS NULL THEN
    v_missing := array_append(v_missing, 'public.push_outbox (SQL 176)');
  END IF;
  IF to_regclass('public.push_outstanding_runs') IS NULL THEN
    v_missing := array_append(v_missing, 'public.push_outstanding_runs (SQL 181)');
  END IF;
  FOREACH v_fn IN ARRAY ARRAY[
    'public.aws_push_outstanding_scan(timestamp with time zone)',
    'public.aws_push_outstanding_daily()',
    'public.aws_push_claim_customer(uuid, uuid)',
    'public.aws_push_enqueue(text, text, uuid, uuid, uuid, text, text, jsonb, text, uuid, text)',
    'public.aws_push_money_text(bigint)'
  ] LOOP
    IF to_regprocedure(v_fn) IS NULL THEN
      v_missing := array_append(v_missing, v_fn);
    END IF;
  END LOOP;

  FOR r IN
    SELECT * FROM (VALUES
      ('check_intake_items', 'deposited_at'), ('check_intake_items', 'created_at'),
      ('deposit_items', 'check_id'), ('deposit_items', 'cleared_at'),
      ('push_outbox', 'source_table'), ('push_outbox', 'source_id'), ('push_outbox', 'source_event'),
      ('push_outbox', 'tenant_id'), ('push_outbox', 'created_at')
    ) AS v(tbl, col)
  LOOP
    IF to_regclass('public.' || r.tbl) IS NULL THEN
      IF NOT (('table ' || r.tbl) = ANY (v_missing)) THEN
        v_missing := array_append(v_missing, 'table ' || r.tbl);
      END IF;
    ELSIF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = ('public.' || r.tbl)::regclass AND a.attname = r.col AND a.attnum > 0 AND NOT a.attisdropped
    ) THEN
      v_missing := array_append(v_missing, r.tbl || '.' || r.col);
    END IF;
  END LOOP;

  IF cardinality(v_missing) > 0 THEN
    RAISE EXCEPTION 'sql191_prerequisite_missing: %', array_to_string(v_missing, ', ') USING ERRCODE = '55000';
  END IF;
END
$sql191_prerequisites$;

-- The reminders due at _now, counted from the claim's newest deposit.
CREATE OR REPLACE FUNCTION public.aws_push_outstanding_scan(_now timestamptz)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  r record;
  v_before integer;
  v_after integer;
BEGIN
  SELECT count(*)::int INTO v_before FROM public.push_outbox;
  FOR r IN
    WITH claim_checks AS (
      -- SQL 191: the clock is the newest deposit of the company's checks on the claim (deposited_at, else the deposit
      -- item's cleared_at), not the newest upload. A claim with no deposited check is not reminded.
      SELECT c.tenant_id, c.claim_id,
             round(sum(COALESCE(c.amount, 0)) * 100)::bigint AS received_cents,
             max(COALESCE(c.deposited_at, di.cleared_at)) AS last_at
        FROM public.check_intake_items c
        LEFT JOIN public.deposit_items di ON di.check_id = c.id
       WHERE c.tenant_id IS NOT NULL AND c.claim_id IS NOT NULL
       GROUP BY c.tenant_id, c.claim_id
      HAVING max(COALESCE(c.deposited_at, di.cleared_at)) < _now - interval '30 days'
    ),
    settled AS (
      SELECT cc.*, s.*
        FROM claim_checks cc
        CROSS JOIN LATERAL (
          SELECT
            round((COALESCE(st.replacement_cost_value, 0) + COALESCE(st.other_structures_rcv, 0) + COALESCE(st.pwi_rcv, 0)
                   + COALESCE(st.personal_property_rcv, 0) + COALESCE(st.ale_rcv, 0)) * 100)::bigint AS rcv_cents,
            (round(GREATEST(0, LEAST(COALESCE(st.replacement_cost_value, 0), COALESCE(st.non_recoverable_depreciation, 0))) * 100)
             + round(GREATEST(0, LEAST(COALESCE(st.other_structures_rcv, 0), COALESCE(st.other_structures_non_recoverable_depreciation, 0))) * 100)
             + round(GREATEST(0, LEAST(COALESCE(st.pwi_rcv, 0), COALESCE(st.pwi_non_recoverable_depreciation, 0))) * 100)
             + round(GREATEST(0, LEAST(COALESCE(st.personal_property_rcv, 0), COALESCE(st.personal_property_non_recoverable_depreciation, 0))) * 100)
             + round(GREATEST(0, LEAST(COALESCE(st.ale_rcv, 0), COALESCE(st.ale_non_recoverable_depreciation, 0))) * 100))::bigint AS nonrec_cents,
            round(COALESCE(st.supplement_expected, 0) * 100)::bigint AS supplement_cents,
            round((COALESCE(st.deductible, 0) + COALESCE(st.other_structures_deductible, 0)) * 100)::bigint AS deductible_cents
            FROM public.claim_settlements st
           WHERE st.claim_id = cc.claim_id
           ORDER BY st.created_at NULLS LAST, st.id
           LIMIT 1
        ) s
    ),
    figures AS (
      SELECT t.tenant_id, t.claim_id, t.last_at, t.received_cents, t.deductible_cents,
             CASE WHEN t.nonrec_cents > 0 THEN GREATEST(0, t.rcv_cents - t.nonrec_cents + t.supplement_cents)
                  ELSE t.rcv_cents + t.supplement_cents END AS expected_cents,
             floor(extract(epoch FROM (_now - t.last_at)) / 86400)::int AS days
        FROM settled t
    ),
    audiences AS (
      SELECT f.*, f.tenant_id AS audience_id FROM figures f
      UNION
      SELECT f.*, sc.target_tenant_id AS audience_id
        FROM figures f
        JOIN public.check_intake_items c ON c.claim_id = f.claim_id AND c.tenant_id = f.tenant_id
        JOIN public.shared_checks sc ON sc.check_id = c.id AND sc.source_tenant_id = f.tenant_id AND sc.revoked_at IS NULL
       WHERE sc.target_tenant_id IS NOT NULL AND sc.target_tenant_id <> f.tenant_id
    )
    SELECT a.tenant_id, a.claim_id, a.last_at, a.days, a.audience_id,
           CASE WHEN tn.company_type = 'public_adjuster'
                THEN GREATEST(0, GREATEST(0, a.expected_cents - a.deductible_cents) - a.received_cents)
                ELSE GREATEST(0, a.expected_cents - a.received_cents) END AS outstanding_cents
      FROM audiences a
      JOIN public.tenants tn ON tn.id = a.audience_id
  LOOP
    CONTINUE WHEN r.outstanding_cents <= 0 OR r.days < 30;
    -- SQL 191: at most one outstanding reminder per claim, owning company and company told in any 29 days, so the first
    -- scan after this change does not repeat one that SQL 181 queued from the upload date.
    CONTINUE WHEN EXISTS (
      SELECT 1 FROM public.push_outbox p
       WHERE p.source_table = 'claims' AND p.source_id = r.claim_id AND p.tenant_id = r.audience_id
         AND p.source_event LIKE 'outstanding:' || r.tenant_id || ':%'
         AND p.created_at > _now - interval '29 days'
    );
    PERFORM public.aws_push_enqueue(
      'money', r.audience_id::text, r.audience_id, NULL, NULL,
      public.aws_push_claim_customer(r.claim_id, r.tenant_id),
      'Outstanding ' || public.aws_push_money_text(r.outstanding_cents) || ' · ' || r.days || ' days',
      jsonb_build_object('type', 'claim_outstanding', 'claim_id', r.claim_id,
        'check_id', (SELECT c.id FROM public.check_intake_items c WHERE c.claim_id = r.claim_id AND c.tenant_id = r.tenant_id
                      ORDER BY c.created_at DESC NULLS LAST, c.id DESC LIMIT 1)),
      'claims', r.claim_id,
      'outstanding:' || r.tenant_id || ':' || to_char(r.last_at AT TIME ZONE 'UTC', 'YYYYMMDDHH24MISSUS') || ':' || (r.days / 30)
    );
  END LOOP;
  SELECT count(*)::int INTO v_after FROM public.push_outbox;
  RETURN v_after - v_before;
END
$$;
REVOKE ALL ON FUNCTION public.aws_push_outstanding_scan(timestamptz) FROM PUBLIC;
COMMENT ON FUNCTION public.aws_push_outstanding_scan(timestamptz) IS
  'SQL 181, SQL 191: queues the outstanding-funds reminders due at _now (a claim''s newest deposit more than 30 days old, money still outstanding; once per 30-day period and at most once in 29 days, to the owning company and its partners on the claim). Internal.';
