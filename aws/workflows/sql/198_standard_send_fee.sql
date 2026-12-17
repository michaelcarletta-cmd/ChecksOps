-- SQL 198: a Standard send has its own $0.50 fee. Forward migration on top of SQL 120 (the send fee recorded when a
-- send leg is posted). AWS only: nothing under supabase/migrations changes.
--
-- Why (owner 2026-12-17): "If the system sees that the wallet has enough money can it show same day and next day
-- disbursements but if it sees there is not enough money in wallet it shows standard disbursement?" and, asked what
-- each one should cost, "$1.00 / $0.75 / $0.50" (Same Day $1.00, Next Day $0.75, Standard $0.50, per recipient as
-- today's single $0.75 Disbursement fee). Asked how the $0.50 should be charged, the owner chose "Add the database
-- change (Recommended)".
--
-- Today SQL 120's public.aws_send_speed_fee_type(text) maps 'same_day' to moov_same_day and every other known speed
-- ('standard', 'next_day', 'moov_next_day', 'ach') to moov_next_day, priced by public.aws_send_speed_fee_cents(uuid,
-- text) at the tenant's next_day_rate_cents, else 75. Nothing the API writes can be billed $0.50.
--
-- 1) check_billing_events.event_type admits 'moov_standard', exactly as SQL 153 admitted its type: the repository
--    defines no CHECK on that column, so on a database shaped like the repository this step changes nothing; a live
--    single-column CHECK of the form CHECK ((event_type = ANY (ARRAY['a'::text, ...]))) is rewritten from the values IN
--    THAT LIVE CONSTRAINT plus 'moov_standard' (same name, same validity); any other shape is refused, nothing changed:
--    55000 sql198_event_type_check_unrecognized: <name>: <definition>.
-- 2) public.aws_send_speed_fee_type(text) replaced in place (same identity, result, attributes and grant: LANGUAGE sql,
--    IMMUTABLE, search_path public, EXECUTE for the owner only):
--      'same_day', 'moov_same_day'                     -> moov_same_day  (Same Day, unchanged)
--      'next_day', 'moov_next_day', 'ach', no speed    -> moov_next_day  (Next Day, unchanged)
--      'standard', 'moov_standard'                     -> moov_standard  (Standard, new)
--      anything else (instant, unknown)                -> NULL (no fee here, unchanged)
--    'standard' moves from moov_next_day to moov_standard. The API (moov-send.mjs) wrote 'standard' for its one $0.75
--    Disbursement; the API change that ships with this file writes 'next_day' for a Next Day send. ORDER: that API
--    change must be live in an environment BEFORE this file is applied there, otherwise a Next Day send still written as
--    'standard' would be billed $0.50.
-- 3) public.aws_send_speed_fee_cents(uuid, text) replaced in place (same identity, result, attributes and grant: LANGUAGE
--    sql, STABLE, SECURITY DEFINER, search_path public, row_security off, EXECUTE for the owner only): moov_same_day the
--    tenant's same_day_rate_cents, else 100; moov_next_day the tenant's next_day_rate_cents, else 75 (both unchanged);
--    moov_standard a flat 50 (no tenant rate column: a per-tenant Standard rate would be its own reviewed change).
-- 4) public.aws_record_send_speed_fee() (SQL 120's trigger function) replaced in place (same identity, result,
--    attributes and grant: LANGUAGE plpgsql, SECURITY DEFINER, search_path public, row_security off, EXECUTE for the
--    owner only) with SQL 120's body and one change: the recipient's existing fee is looked up whatever its send fee
--    type (moov_same_day, moov_next_day or moov_standard) instead of only the type of the leg now posted. Without it,
--    a recipient whose first leg was billed moov_next_day before this file (written 'standard') would be billed again
--    as moov_standard when its next leg is posted after it, and its fee would not be voided when every leg failed.
--    One recipient is one send at one speed (the request hash includes the speed), so one fee is still one fee.
-- 5) public.tenant_maintenance_payments gains standard_count and standard_usage_cents (integer NOT NULL DEFAULT 0), the
--    monthly invoice's breakdown of the new fee beside next_day_count / next_day_usage_cents, because the booked row is
--    the record the fee invoice email lists (tenant-fee-invoice-email.mjs), as SQL 149 and SQL 153 added theirs.
--
-- Not changed: SQL 120's trigger aws_payment_transfer_send_speed_fee (one fee per recipient of a send, written on its
-- first posted leg; voided, uninvoiced, when every leg of the recipient failed or was canceled), the one-fee-per-leg
-- unique index, every existing check_billing_events row (no backfill, no re-pricing of a recorded fee) and every tenant
-- rate.
--
-- Refuses (55000): sql198_prerequisite_missing without a table or column this file reads or SQL 120's three send fee
-- functions. Idempotent: CREATE OR REPLACE FUNCTION, ADD COLUMN IF NOT EXISTS, the CHECK step is a no-op once the value
-- is admitted. No BEGIN/COMMIT: the guarded SQL executor runs it in one transaction.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.

DO $sql198_prerequisites$
DECLARE
  v_missing text[] := ARRAY[]::text[];
  r record;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('tenants', 'id'), ('tenants', 'next_day_rate_cents'), ('tenants', 'same_day_rate_cents'),
      ('check_billing_events', 'event_type'),
      ('tenant_maintenance_payments', 'id')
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

  IF to_regprocedure('public.aws_send_speed_fee_type(text)') IS NULL THEN
    v_missing := array_append(v_missing, 'function aws_send_speed_fee_type(text) (SQL 120)');
  END IF;
  IF to_regprocedure('public.aws_send_speed_fee_cents(uuid, text)') IS NULL THEN
    v_missing := array_append(v_missing, 'function aws_send_speed_fee_cents(uuid, text) (SQL 120)');
  END IF;
  IF to_regprocedure('public.aws_record_send_speed_fee()') IS NULL THEN
    v_missing := array_append(v_missing, 'function aws_record_send_speed_fee() (SQL 120)');
  END IF;

  IF cardinality(v_missing) > 0 THEN
    RAISE EXCEPTION 'sql198_prerequisite_missing: %', array_to_string(v_missing, ', ') USING ERRCODE = '55000';
  END IF;
END
$sql198_prerequisites$;

-- 1) event_type CHECK, if the live table has one: add the new value to the live list (as SQL 153) -----------------------
DO $sql198_event_type_check$
DECLARE
  v_new constant text := 'moov_standard';
  v_attnum smallint;
  r record;
  v_inner text;
  v_values text[];
  v_rebuilt text;
BEGIN
  SELECT a.attnum INTO v_attnum
    FROM pg_catalog.pg_attribute a
   WHERE a.attrelid = 'public.check_billing_events'::regclass
     AND a.attname = 'event_type' AND NOT a.attisdropped;

  FOR r IN
    SELECT c.oid, c.conname, c.conkey, c.convalidated, pg_catalog.pg_get_constraintdef(c.oid) AS def
      FROM pg_catalog.pg_constraint c
     WHERE c.conrelid = 'public.check_billing_events'::regclass
       AND c.contype = 'c'
       AND v_attnum = ANY (c.conkey)
     ORDER BY c.conname
  LOOP
    IF r.conkey <> ARRAY[v_attnum] THEN
      RAISE EXCEPTION 'sql198_event_type_check_unrecognized: %: %', r.conname, r.def
        USING ERRCODE = '55000';
    END IF;
    v_inner := substring(r.def FROM '^CHECK \(\(event_type = ANY \(ARRAY\[(.*)\]\)\)\)( NOT VALID)?$');
    IF v_inner IS NULL THEN
      RAISE EXCEPTION 'sql198_event_type_check_unrecognized: %: %', r.conname, r.def
        USING ERRCODE = '55000';
    END IF;
    SELECT array_agg(replace(m[1], '''''', '''') ORDER BY ord)
      INTO v_values
      FROM regexp_matches(v_inner, '''((?:[^'']|'''')*)''::text', 'g') WITH ORDINALITY AS t(m, ord);
    SELECT string_agg(quote_literal(v) || '::text', ', ' ORDER BY ord)
      INTO v_rebuilt
      FROM unnest(v_values) WITH ORDINALITY AS u(v, ord);
    IF v_values IS NULL OR v_rebuilt IS DISTINCT FROM v_inner THEN
      RAISE EXCEPTION 'sql198_event_type_check_unrecognized: %: %', r.conname, r.def
        USING ERRCODE = '55000';
    END IF;
    IF v_new = ANY (v_values) THEN
      RAISE NOTICE 'SQL 198: % already admits %', r.conname, v_new;
      CONTINUE;
    END IF;
    v_values := array_append(v_values, v_new);
    EXECUTE format('ALTER TABLE public.check_billing_events DROP CONSTRAINT %I', r.conname);
    EXECUTE format(
      'ALTER TABLE public.check_billing_events ADD CONSTRAINT %I CHECK (event_type = ANY (ARRAY[%s]))%s',
      r.conname,
      (SELECT string_agg(quote_literal(v) || '::text', ', ' ORDER BY ord) FROM unnest(v_values) WITH ORDINALITY AS u(v, ord)),
      CASE WHEN r.convalidated THEN '' ELSE ' NOT VALID' END);
    RAISE NOTICE 'SQL 198: % now admits % (% values kept)', r.conname, v_new, cardinality(v_values) - 1;
  END LOOP;
END
$sql198_event_type_check$;

-- 2) the fee type of a send speed --------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.aws_send_speed_fee_type(p_speed text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT CASE
    WHEN s IN ('same_day', 'moov_same_day') THEN 'moov_same_day'
    WHEN s IN ('next_day', 'moov_next_day', 'ach') THEN 'moov_next_day'
    WHEN s IN ('standard', 'moov_standard') THEN 'moov_standard'
  END
  FROM (SELECT replace(lower(COALESCE(p_speed, 'next_day')), '-', '_') AS s) x
$$;
REVOKE ALL ON FUNCTION public.aws_send_speed_fee_type(text) FROM PUBLIC;
COMMENT ON FUNCTION public.aws_send_speed_fee_type(text) IS
  'SQL 198 (replaces SQL 120''s): the usage event type of a send speed (feeTypeForTransfer): moov_same_day, moov_next_day, moov_standard, or NULL (no fee).';

-- 3) the fee of a send speed -------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.aws_send_speed_fee_cents(p_tenant_id uuid, p_event_type text)
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
  SELECT CASE
    WHEN p_event_type = 'moov_standard' THEN 50
    ELSE GREATEST(0, COALESCE(
      (SELECT CASE p_event_type
                WHEN 'moov_same_day' THEN t.same_day_rate_cents
                ELSE t.next_day_rate_cents
              END
         FROM public.tenants t
        WHERE t.id = p_tenant_id),
      CASE p_event_type WHEN 'moov_same_day' THEN 100 ELSE 75 END))
  END
$$;
REVOKE ALL ON FUNCTION public.aws_send_speed_fee_cents(uuid, text) FROM PUBLIC;
COMMENT ON FUNCTION public.aws_send_speed_fee_cents(uuid, text) IS
  'SQL 198 (replaces SQL 120''s): the send fee in cents: Standard a flat 50; next-day / same-day the tenant''s rate, else 75 / 100.';

-- 4) the recipient's fee, whatever its type ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.aws_record_send_speed_fee()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_status text := lower(COALESCE(NEW.status, ''));
  v_type text;
  v_hash text := NEW.provider_metadata->>'request_hash';
  v_recipient text := NEW.provider_metadata->>'recipient_index';
  v_event record;
BEGIN
  IF NEW.leg_role IS NULL OR NEW.leg_role NOT IN ('send_wallet', 'send_bank')
     OR NEW.check_id IS NULL OR NEW.tenant_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND v_status = lower(COALESCE(OLD.status, '')) THEN
    RETURN NULL;
  END IF;
  v_type := public.aws_send_speed_fee_type(COALESCE(NEW.requested_speed, NEW.speed));
  IF v_type IS NULL THEN
    RETURN NULL;
  END IF;

  -- The recipient's fee, written on whichever of its legs was posted first, whatever its send fee type (SQL 198: a
  -- recipient whose first leg was billed moov_next_day before SQL 198 keeps that one fee, voided as before).
  SELECT e.id, e.status, e.invoice_id
    INTO v_event
    FROM public.check_billing_events e
    JOIN public.payment_transfers t ON t.id = e.payment_transfer_id
   WHERE e.event_type IN ('moov_same_day', 'moov_next_day', 'moov_standard')
     AND t.tenant_id = NEW.tenant_id
     AND (t.id = NEW.id
          OR (v_hash IS NOT NULL
              AND t.provider_metadata->>'request_hash' = v_hash
              AND t.provider_metadata->>'recipient_index' IS NOT DISTINCT FROM v_recipient))
   ORDER BY e.created_at
   LIMIT 1;

  IF v_status IN ('failed', 'canceled', 'cancelled') THEN
    IF v_event.id IS NOT NULL AND v_event.status = 'recorded' AND v_event.invoice_id IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM public.payment_transfers t
          WHERE t.id <> NEW.id
            AND t.tenant_id = NEW.tenant_id
            AND v_hash IS NOT NULL
            AND t.provider_metadata->>'request_hash' = v_hash
            AND t.provider_metadata->>'recipient_index' IS NOT DISTINCT FROM v_recipient
            AND lower(COALESCE(t.status, '')) NOT IN ('draft', 'ready', 'failed', 'canceled', 'cancelled')) THEN
      UPDATE public.check_billing_events
         SET status = 'voided', updated_at = now()
       WHERE id = v_event.id;
    END IF;
    RETURN NULL;
  END IF;

  IF v_status IN ('', 'draft', 'ready') THEN
    RETURN NULL;
  END IF;

  IF v_event.id IS NOT NULL THEN
    IF v_event.status = 'voided' AND v_event.invoice_id IS NULL THEN
      UPDATE public.check_billing_events
         SET status = 'recorded', billed_at = now(), updated_at = now()
       WHERE id = v_event.id;
    END IF;
    RETURN NULL;
  END IF;

  INSERT INTO public.check_billing_events (
    tenant_id, check_intake_item_id, payment_transfer_id, event_type, unit_price_cents,
    currency, status, claim_id, source_kind, source_id
  ) VALUES (
    NEW.tenant_id, NULL, NEW.id, v_type, public.aws_send_speed_fee_cents(NEW.tenant_id, v_type),
    'usd', 'recorded',
    (SELECT c.claim_id FROM public.check_intake_items c WHERE c.id = NEW.check_id),
    v_type, NEW.id
  )
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.aws_record_send_speed_fee() FROM PUBLIC;
COMMENT ON FUNCTION public.aws_record_send_speed_fee() IS
  'SQL 198 (replaces SQL 120''s): records the send fee (moov_same_day, moov_next_day or moov_standard) once per recipient of a send when its first leg is posted (linked to the leg, the check''s claim through the leg); voids it, uninvoiced, when every leg of the recipient failed or was canceled. The recipient''s fee is found whatever its type.';

-- 5) monthly invoice breakdown -----------------------------------------------------------------------------------------
ALTER TABLE public.tenant_maintenance_payments
  ADD COLUMN IF NOT EXISTS standard_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS standard_usage_cents integer NOT NULL DEFAULT 0;
COMMENT ON COLUMN public.tenant_maintenance_payments.standard_count IS
  'SQL 198: Standard sends in the period (moov_standard usage events).';
COMMENT ON COLUMN public.tenant_maintenance_payments.standard_usage_cents IS
  'SQL 198: the total of those fees, in cents.';
