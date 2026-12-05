-- SQL 181: a phone reminder when a claim still has money outstanding 30 days after its last check, every 30 days while it
-- stays outstanding, to the company and the partners the claim's checks are shared with. AWS only: nothing under
-- supabase/migrations changes.
--
-- Why (owner 2026-12-05): "I also want notifications for claim check files that are in outstanding. If there is a claim
-- check file that has outstanding money for more than 30 days, a notification should be sent to all users and partners
-- with the customer name and the subject line, advising there is outstanding funds for that claim". Then: 30 days from
-- the last check; again every 30 days; partners are the companies the claim's checks are shared with; "Outstanding
-- deductible is for contractors only to show".
--
-- The notification (kind 'money', to every member of each company; nobody left out):
--
--   title  the claim's customer: its policyholder; else an insured payee of its checks (newest check first); else the
--          insured read from a check's payee line (SQL 180's aws_push_insured_from_payee_line, newest first); else
--          "Claim #<number>"; else "Outstanding funds"  (src/lib/outstandingClaims.ts insuredNameForClaim)
--   body   Outstanding $3,200.00 · 34 days
--
-- What is outstanding is the Outstanding tab's figure (src/lib/outstandingClaims.ts, src/lib/claimLedgerTotals.ts), per
-- company that owns checks on the claim: expected (the claim's settlement: the RCV of every category, less each
-- category's non-recoverable depreciation up to its RCV, plus the expected supplement) minus received (the amounts of
-- that company's checks on the claim). For each company the reminder goes to, the deductible counts only when the
-- company is a contractor (tenants.company_type, SQL 175; src/lib/companyType.ts outstandingShowDeductible's default):
-- a public adjuster's figure is expected less the deductible (never below $0) minus received. A company whose figure is
-- $0 gets nothing. A claim with no settlement expects $0 and reminds nobody.
--
-- When: the claim's last check (the newest created_at of the owning company's checks on it) is more than 30 days old.
-- One reminder per 30-day period after that check: period n = floor(days since the check / 30), n >= 1. A new check
-- starts the count again. The source key is claims / <claim id> / outstanding:<owning company>:<last check
-- time>:<n> / <audience>, so each period queues once per company and a new check never collides with an earlier key.
--
-- Who: the owning company, and every partner company one of its checks on the claim is actively shared with
-- (shared_checks, revoked_at null, source the owning company), as the Outstanding tab's partner column lists them.
--
-- How it runs: once a day. public.aws_push_outbox_claim (SQL 176's, replaced here with the same body) first calls
-- public.aws_push_outstanding_daily(), which records the day (America/New_York) in public.push_outstanding_runs from
-- 9:00 that morning and, the first time it does so that day, runs public.aws_push_outstanding_scan(now()). The push
-- sender (every minute) needs no change. A failing scan never fails the claim: a WARNING sql181_outstanding_scan_failed,
-- and the day stays recorded (one attempt a day).
--
-- What this file does:
--   1) public.push_outstanding_runs (run_date date primary key, ran_at, queued): RLS on, no policy, no grant.
--   2) public.aws_push_claim_customer(uuid, uuid): the title above.
--   3) public.aws_push_outstanding_scan(timestamptz): queues the reminders due at that time; returns how many rows it
--      queued. Internal.
--   4) public.aws_push_outstanding_daily(): the once-a-day gate. Internal.
--   5) Replaces public.aws_push_outbox_claim(integer) with SQL 176's body after one call to (4); same signature, same
--      result, same grant (checksops only).
--
-- Not changed: push_outbox (the reminder uses kind 'money'), the other SQL 176 and SQL 180 functions and triggers, any
-- other table, column, policy or grant. No notification row is written by this file.
--
-- Refuses (55000):
--   sql181_prerequisite_missing  SQL 176 or SQL 180 is not applied, or a table or column this file reads is missing
--                                (tenants.company_type is SQL 175's);
--   sql181_unexpected_table      a public.push_outstanding_runs with other columns exists.
-- Idempotent: the table is created if absent and every function is CREATE OR REPLACE.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.

DO $sql181_prerequisites$
DECLARE
  v_missing text[] := ARRAY[]::text[];
  v_fn text;
  v_cols text[];
  r record;
BEGIN
  IF to_regclass('public.push_outbox') IS NULL THEN
    v_missing := array_append(v_missing, 'public.push_outbox (SQL 176)');
  END IF;
  FOREACH v_fn IN ARRAY ARRAY[
    'public.aws_push_enqueue(text, text, uuid, uuid, uuid, text, text, jsonb, text, uuid, text)',
    'public.aws_push_money_text(bigint)',
    'public.aws_push_outbox_claim(integer)',
    'public.aws_push_short_name(text)',
    'public.aws_push_insured_from_payee_line(text)'
  ] LOOP
    IF to_regprocedure(v_fn) IS NULL THEN
      v_missing := array_append(v_missing, v_fn);
    END IF;
  END LOOP;
  IF to_regclass('public.device_push_tokens') IS NULL THEN
    v_missing := array_append(v_missing, 'table device_push_tokens');
  END IF;

  FOR r IN
    SELECT * FROM (VALUES
      ('tenants', 'id'), ('tenants', 'company_type'),
      ('tenant_users', 'tenant_id'), ('tenant_users', 'user_id'),
      ('claims', 'id'), ('claims', 'claim_number'), ('claims', 'policyholder_name'),
      ('check_intake_items', 'id'), ('check_intake_items', 'tenant_id'), ('check_intake_items', 'claim_id'),
      ('check_intake_items', 'amount'), ('check_intake_items', 'created_at'), ('check_intake_items', 'payee_line'),
      ('check_payees', 'check_id'), ('check_payees', 'payee_name'), ('check_payees', 'payee_type'),
      ('shared_checks', 'check_id'), ('shared_checks', 'source_tenant_id'), ('shared_checks', 'target_tenant_id'),
      ('shared_checks', 'revoked_at'),
      ('claim_settlements', 'id'), ('claim_settlements', 'claim_id'),
      ('claim_settlements', 'replacement_cost_value'), ('claim_settlements', 'non_recoverable_depreciation'),
      ('claim_settlements', 'deductible'),
      ('claim_settlements', 'other_structures_rcv'), ('claim_settlements', 'other_structures_non_recoverable_depreciation'),
      ('claim_settlements', 'other_structures_deductible'),
      ('claim_settlements', 'pwi_rcv'), ('claim_settlements', 'pwi_non_recoverable_depreciation'),
      ('claim_settlements', 'personal_property_rcv'), ('claim_settlements', 'personal_property_non_recoverable_depreciation'),
      ('claim_settlements', 'ale_rcv'), ('claim_settlements', 'ale_non_recoverable_depreciation'),
      ('claim_settlements', 'supplement_expected')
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
    RAISE EXCEPTION 'sql181_prerequisite_missing: %', array_to_string(v_missing, ', ') USING ERRCODE = '55000';
  END IF;

  IF to_regclass('public.push_outstanding_runs') IS NOT NULL THEN
    SELECT array_agg(a.attname::text ORDER BY a.attname) INTO v_cols
      FROM pg_catalog.pg_attribute a
     WHERE a.attrelid = 'public.push_outstanding_runs'::regclass AND a.attnum > 0 AND NOT a.attisdropped;
    IF v_cols IS DISTINCT FROM ARRAY['queued', 'ran_at', 'run_date']::text[] THEN
      RAISE EXCEPTION 'sql181_unexpected_table: public.push_outstanding_runs has columns %', v_cols USING ERRCODE = '55000';
    END IF;
  END IF;
END
$sql181_prerequisites$;

-- 1) The days the reminder scan ran. No policy and no grant: only the SECURITY DEFINER functions below touch it.
CREATE TABLE IF NOT EXISTS public.push_outstanding_runs (
  run_date date PRIMARY KEY,
  ran_at timestamptz NOT NULL DEFAULT now(),
  queued integer
);
ALTER TABLE public.push_outstanding_runs ENABLE ROW LEVEL SECURITY;
-- No grant to anyone but the owner, whatever the database's default privileges gave the new table.
DO $sql181_table_acl$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT DISTINCT a.grantee
    FROM pg_catalog.pg_class c
    CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
    WHERE c.oid = 'public.push_outstanding_runs'::regclass
      AND a.grantee <> c.relowner
  LOOP
    IF r.grantee = 0 THEN
      EXECUTE 'REVOKE ALL ON TABLE public.push_outstanding_runs FROM PUBLIC';
    ELSE
      EXECUTE format('REVOKE ALL ON TABLE public.push_outstanding_runs FROM %I', pg_catalog.pg_get_userbyid(r.grantee));
    END IF;
  END LOOP;
END
$sql181_table_acl$;
COMMENT ON TABLE public.push_outstanding_runs IS
  'SQL 181: the days (America/New_York) the outstanding-funds reminder scan ran, and how many notifications it queued. RLS on, no policy, no grant.';

-- 2) Who a claim's reminder names: as the Outstanding tab names the insured.
CREATE OR REPLACE FUNCTION public.aws_push_claim_customer(_claim_id uuid, _tenant_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT COALESCE(
    (SELECT public.aws_push_short_name(cl.policyholder_name) FROM public.claims cl WHERE cl.id = _claim_id),
    (SELECT public.aws_push_short_name(p.payee_name)
       FROM public.check_intake_items c JOIN public.check_payees p ON p.check_id = c.id
      WHERE c.claim_id = _claim_id AND c.tenant_id = _tenant_id
        AND lower(COALESCE(p.payee_type, '')) = 'insured' AND public.aws_push_short_name(p.payee_name) IS NOT NULL
      ORDER BY c.created_at DESC NULLS LAST, c.id DESC, p.payee_name
      LIMIT 1),
    (SELECT x.name FROM (
       SELECT public.aws_push_insured_from_payee_line(c.payee_line) AS name, c.created_at, c.id
         FROM public.check_intake_items c
        WHERE c.claim_id = _claim_id AND c.tenant_id = _tenant_id) x
      WHERE x.name IS NOT NULL
      ORDER BY x.created_at DESC NULLS LAST, x.id DESC
      LIMIT 1),
    (SELECT 'Claim #' || public.aws_push_short_name(cl.claim_number) FROM public.claims cl WHERE cl.id = _claim_id),
    'Outstanding funds')
$$;
REVOKE ALL ON FUNCTION public.aws_push_claim_customer(uuid, uuid) FROM PUBLIC;
COMMENT ON FUNCTION public.aws_push_claim_customer(uuid, uuid) IS
  'SQL 181: the name a claim''s outstanding-funds reminder leads with (policyholder, insured payee, payee line, claim number). Internal.';

-- 3) The reminders due at _now: one per claim, owning company, 30-day period and company told.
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
      SELECT c.tenant_id, c.claim_id,
             round(sum(COALESCE(c.amount, 0)) * 100)::bigint AS received_cents,
             max(c.created_at) AS last_at
        FROM public.check_intake_items c
       WHERE c.tenant_id IS NOT NULL AND c.claim_id IS NOT NULL
       GROUP BY c.tenant_id, c.claim_id
      HAVING max(c.created_at) < _now - interval '30 days'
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
  'SQL 181: queues the outstanding-funds reminders due at _now (a claim''s last check more than 30 days old, money still outstanding; once per 30-day period, to the owning company and its partners on the claim). Internal.';

-- 4) Once a day, from 9:00 America/New_York.
CREATE OR REPLACE FUNCTION public.aws_push_outstanding_daily()
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_local timestamp := now() AT TIME ZONE 'America/New_York';
  v_day date := (now() AT TIME ZONE 'America/New_York')::date;
  v_queued integer;
BEGIN
  IF extract(hour FROM v_local) < 9 THEN
    RETURN;
  END IF;
  INSERT INTO public.push_outstanding_runs (run_date) VALUES (v_day) ON CONFLICT (run_date) DO NOTHING;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  BEGIN
    v_queued := public.aws_push_outstanding_scan(now());
    UPDATE public.push_outstanding_runs SET queued = v_queued WHERE run_date = v_day;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'sql181_outstanding_scan_failed: % (%)', v_day, SQLSTATE;
  END;
END
$$;
REVOKE ALL ON FUNCTION public.aws_push_outstanding_daily() FROM PUBLIC;
COMMENT ON FUNCTION public.aws_push_outstanding_daily() IS
  'SQL 181: runs the outstanding-funds reminder scan once a day from 9:00 America/New_York; called by aws_push_outbox_claim. Never fails its caller. Internal.';

-- 5) SQL 176's claim, unchanged but for its first statement: the once-a-day reminder scan, which never fails the claim.
CREATE OR REPLACE FUNCTION public.aws_push_outbox_claim(_limit integer)
RETURNS TABLE (outbox_id uuid, kind text, title text, body text, data jsonb, devices jsonb)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(_limit, 50), 1), 100);
  r record;
  v_devices jsonb;
BEGIN
  BEGIN
    PERFORM public.aws_push_outstanding_daily();
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'sql181_outstanding_scan_failed: daily (%)', SQLSTATE;
  END;
  UPDATE public.push_outbox o
     SET status = 'expired', finished_at = now()
   WHERE o.status IN ('pending', 'sending')
     AND o.created_at < now() - interval '1 day';
  UPDATE public.push_outbox o
     SET status = 'failed', finished_at = now(), last_error = COALESCE(o.last_error, 'not_finished')
   WHERE o.status = 'sending'
     AND o.claimed_at < now() - interval '5 minutes'
     AND o.attempts >= 3;

  FOR r IN
    SELECT o.id, o.kind, o.title, o.body, o.data, o.tenant_id, o.user_id, o.exclude_user_id
      FROM public.push_outbox o
     WHERE o.status = 'pending'
        OR (o.status = 'sending' AND o.claimed_at < now() - interval '5 minutes' AND o.attempts < 3)
     ORDER BY o.created_at, o.id
     LIMIT v_limit
     FOR UPDATE SKIP LOCKED
  LOOP
    SELECT COALESCE(jsonb_agg(jsonb_build_object('platform', d.platform, 'token', d.token) ORDER BY d.token), '[]'::jsonb)
      INTO v_devices
      FROM public.device_push_tokens d
     WHERE d.user_id IN (
             SELECT tu.user_id FROM public.tenant_users tu WHERE r.tenant_id IS NOT NULL AND tu.tenant_id = r.tenant_id
             UNION
             SELECT r.user_id WHERE r.user_id IS NOT NULL
           )
       AND d.user_id IS DISTINCT FROM r.exclude_user_id;

    IF jsonb_array_length(v_devices) = 0 THEN
      UPDATE public.push_outbox o SET status = 'no_devices', finished_at = now() WHERE o.id = r.id;
      CONTINUE;
    END IF;

    UPDATE public.push_outbox o
       SET status = 'sending', attempts = o.attempts + 1, claimed_at = now()
     WHERE o.id = r.id;

    outbox_id := r.id; kind := r.kind; title := r.title; body := r.body; data := r.data; devices := v_devices;
    RETURN NEXT;
  END LOOP;
END
$$;
REVOKE ALL ON FUNCTION public.aws_push_outbox_claim(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.aws_push_outbox_claim(integer) TO checksops;
COMMENT ON FUNCTION public.aws_push_outbox_claim(integer) IS
  'SQL 176, SQL 181: once a day first queues the outstanding-funds reminders; then the push sender takes up to _limit (1-100) due notifications with the phones (platform, token) of their audience, leaving out the person who made the change. checksops only.';
