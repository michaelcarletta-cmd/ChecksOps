-- SQL 207: ClaimTitan claim refresh, slice 2: field updates on linked claims
-- (docs/CLAIMTITAN_CLAIM_REFRESH_DESIGN.md §5, decisions R4 and R5). AWS only: nothing under supabase/migrations changes.
--
-- Why (owner 2026-12-21/22): the design (PR 2683) with R1-R6 accepted ("Accept R1-R6 and merge"), slice 1 live in both
-- environments (records #2699 and #2704), then "Start SQL 206 PR" for slice 2 (206 was taken on main by the
-- endorsement reminders, so this is the next free number, 207). The claimtitan-sync job runs as checksops with no app
-- identity: it cannot update public.claims (RLS, no grant), and the design's audit table, claim_events, does not exist
-- in the AWS database (it was not among the 166 public tables copied from Supabase, aws/db-copy/analysis, and no AWS
-- migration creates it). This file adds one audit table of its own and one SECURITY DEFINER function that applies the
-- design's mapped fields to a linked claim and writes one audit row per changed field, in the same transaction. It
-- stores no token or credential and sends nothing to ClaimTitan.
--
-- What this file does:
-- 1) public.claimtitan_claim_field_changes: one row per field a refresh changed on a ChecksOps claim (tenant_id,
--    claim_id, connection_id, ct_claim_id, field, old_value, new_value, ct_updated_at, changed_at). ROW LEVEL SECURITY
--    on; one SELECT policy TO authenticated (SQL 202's rule: the company's members, or a cross-tenant reader); SELECT
--    for checksops and authenticated; no other grant. Rows are written only by the function below.
-- 2) public.aws_claimtitan_claim_refresh_apply(p_connection_id uuid, p_ct_claim_id bigint, p_ct_updated_at timestamptz,
--    p_fields jsonb) RETURNS jsonb {"status", "changed"}. For the link (p_connection_id, p_ct_claim_id) of an active
--    connection, when p_ct_updated_at is later than the link's ct_updated_at (or the link has none), it sets each field
--    of p_fields whose value differs from the claim's, writes one audit row per changed field, and records
--    p_ct_updated_at and last_synced_at on the link. status:
--      updated     at least one field changed ("changed" lists them, in a fixed order);
--      unchanged   newer in ClaimTitan, but every given field already had that value (the link's ct_updated_at moves on);
--      not_newer   p_ct_updated_at is not later than the link's ct_updated_at: nothing written;
--      stale       the link is marked stale (SQL 202's aws_claimtitan_claim_link_mark_stale): nothing written;
--      not_found   no such active connection, no such link, or the link's company is not the connection's;
--      not_owned   the linked claim no longer belongs to the connection's company (SQL 173's rule, as SQL 205): nothing
--                  written.
--    p_fields is a JSON object whose keys are only these (design §5, R4):
--      policyholder_name     text, 1-200 characters      -> claims.policyholder_name
--      policyholder_address  text, 1-500 characters      -> claims.policyholder_address
--      state_code            two letters A-Z             -> claims.state_code
--      insurance_company     text, 1-200 characters      -> claims.insurance_company
--      loss_date             a calendar date YYYY-MM-DD  -> claims.loss_date
--      loss_type             text, 1-100 characters      -> claims.loss_type
--      loss_description      text, 1-4000 characters     -> claims.loss_description
--      is_closed             true                        -> claims.is_closed = true (never false: refresh never reopens)
--    A key that is absent or JSON null leaves the field as it is: refresh never clears a ChecksOps value. Text values
--    are trimmed; an empty one counts as absent. Any other key, type or value is refused (22023, claimtitan_invalid).
--    Not settable here, whatever p_fields holds: claim_number (never changes after linking), claim_amount (R5),
--    policyholder email and phone (R4), status, org_id, and every other column. The function never touches
--    claims.status, so the status triggers (retention clock, operational state, activity) do not act; only
--    claims.updated_at moves, through its own trigger.
--    VOLATILE, SET row_security = off, EXECUTE for checksops only.
--
-- Not changed: no existing table, column, constraint, index, policy, grant, trigger, function or row, other than the
-- claims and link rows the function updates when the job calls it.
--
-- Refuses (55000):
--   sql207_prerequisite_missing     public.claims, public.check_intake_items, SQL 202's claimtitan_connections or
--                                   claimtitan_claim_links, a column this file reads or writes, SQL 90/202's
--                                   aws_can_access_tenant(uuid) or aws_is_cross_tenant_reader(), gen_random_uuid(), or
--                                   the role checksops or authenticated is missing;
--   sql207_unexpected_column_type   claims.loss_date is not date or claims.is_closed is not boolean;
--   sql207_definer_cannot_write     the applying login does not own claims, check_intake_items, claimtitan_connections
--                                   and claimtitan_claim_links without FORCE ROW LEVEL SECURITY and is neither a
--                                   superuser nor BYPASSRLS (the function would not see or update the rows);
--   sql207_unexpected_table         public.claimtitan_claim_field_changes exists with other columns.
-- The release engine (release-sql-specs.mjs) additionally refuses before the file runs when the function or table
-- already exists other than as intended. When both are already in place it notices sql207_already_current.
-- Idempotent: CREATE TABLE / INDEX IF NOT EXISTS, DROP POLICY IF EXISTS before CREATE POLICY, the ACL reset, CREATE OR
-- REPLACE FUNCTION; a REVOKE or GRANT already in place is a no-op.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.

DO $sql207_prereq$
DECLARE
  v_missing text[];
  v_cols text[];
BEGIN
  SELECT array_agg(name ORDER BY name) INTO v_missing
  FROM (
    VALUES
      ('public.claims', pg_catalog.to_regclass('public.claims')::oid),
      ('public.check_intake_items', pg_catalog.to_regclass('public.check_intake_items')::oid),
      ('public.claimtitan_connections', pg_catalog.to_regclass('public.claimtitan_connections')::oid),
      ('public.claimtitan_claim_links', pg_catalog.to_regclass('public.claimtitan_claim_links')::oid),
      ('public.aws_can_access_tenant(uuid)', pg_catalog.to_regprocedure('public.aws_can_access_tenant(uuid)')::oid),
      ('public.aws_is_cross_tenant_reader()', pg_catalog.to_regprocedure('public.aws_is_cross_tenant_reader()')::oid),
      ('gen_random_uuid()', pg_catalog.to_regprocedure('gen_random_uuid()')::oid),
      ('role checksops', (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'checksops')),
      ('role authenticated', (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'authenticated'))
  ) AS req(name, obj)
  WHERE obj IS NULL;
  IF v_missing IS NULL THEN
    -- pg_attribute, not information_schema.columns: the latter lists only the columns the applying login holds a
    -- privilege on.
    SELECT array_agg('column public.' || want.tbl || '.' || want.col ORDER BY want.tbl, want.col) INTO v_missing
    FROM (VALUES
      ('check_intake_items', 'claim_id'), ('check_intake_items', 'tenant_id'),
      ('claims', 'id'), ('claims', 'insurance_company'), ('claims', 'is_closed'), ('claims', 'loss_date'),
      ('claims', 'loss_description'), ('claims', 'loss_type'), ('claims', 'org_id'),
      ('claims', 'policyholder_address'), ('claims', 'policyholder_name'), ('claims', 'state_code'),
      ('claimtitan_claim_links', 'claim_id'), ('claimtitan_claim_links', 'connection_id'),
      ('claimtitan_claim_links', 'ct_claim_id'), ('claimtitan_claim_links', 'ct_updated_at'),
      ('claimtitan_claim_links', 'last_synced_at'), ('claimtitan_claim_links', 'stale'),
      ('claimtitan_claim_links', 'tenant_id'), ('claimtitan_claim_links', 'updated_at'),
      ('claimtitan_connections', 'id'), ('claimtitan_connections', 'status'),
      ('claimtitan_connections', 'tenant_id')) AS want(tbl, col)
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = pg_catalog.to_regclass('public.' || want.tbl) AND a.attname = want.col AND a.attnum > 0
         AND NOT a.attisdropped
    );
  END IF;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'sql207_prerequisite_missing: %', array_to_string(v_missing, ', ') USING ERRCODE = '55000';
  END IF;

  SELECT array_agg(a.attname || ' ' || pg_catalog.format_type(a.atttypid, a.atttypmod) ORDER BY a.attname) INTO v_missing
  FROM pg_catalog.pg_attribute a
  WHERE a.attrelid = 'public.claims'::regclass AND a.attnum > 0 AND NOT a.attisdropped
    AND ((a.attname = 'loss_date' AND a.atttypid <> 'date'::regtype)
         OR (a.attname = 'is_closed' AND a.atttypid <> 'boolean'::regtype));
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'sql207_unexpected_column_type: public.claims %', array_to_string(v_missing, ', ')
      USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class t
    JOIN pg_catalog.pg_roles me ON me.rolname = current_user
    WHERE t.oid IN ('public.claims'::regclass, 'public.check_intake_items'::regclass,
                    'public.claimtitan_connections'::regclass, 'public.claimtitan_claim_links'::regclass)
      AND NOT (me.rolsuper OR me.rolbypassrls
               OR (pg_catalog.pg_has_role(current_user, t.relowner, 'USAGE') AND NOT t.relforcerowsecurity))
  ) THEN
    RAISE EXCEPTION 'sql207_definer_cannot_write: the applying login must own public.claims, public.check_intake_items, public.claimtitan_connections and public.claimtitan_claim_links (no FORCE ROW LEVEL SECURITY), or be a superuser or BYPASSRLS'
      USING ERRCODE = '55000';
  END IF;

  IF pg_catalog.to_regclass('public.claimtitan_claim_field_changes') IS NOT NULL THEN
    SELECT array_agg(a.attname::text ORDER BY a.attname) INTO v_cols
    FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = 'public.claimtitan_claim_field_changes'::regclass AND a.attnum > 0 AND NOT a.attisdropped;
    IF v_cols IS DISTINCT FROM ARRAY['changed_at', 'claim_id', 'connection_id', 'ct_claim_id', 'ct_updated_at', 'field',
                                     'id', 'new_value', 'old_value', 'tenant_id']::text[] THEN
      RAISE EXCEPTION 'sql207_unexpected_table: public.claimtitan_claim_field_changes has columns %', v_cols
        USING ERRCODE = '55000';
    END IF;
  END IF;

  IF pg_catalog.to_regclass('public.claimtitan_claim_field_changes') IS NOT NULL
     AND pg_catalog.to_regprocedure('public.aws_claimtitan_claim_refresh_apply(uuid, bigint, timestamptz, jsonb)') IS NOT NULL THEN
    RAISE NOTICE 'sql207_already_current';
  END IF;
END
$sql207_prereq$;

-- 1) The audit table: one row per field a refresh changed.
CREATE TABLE IF NOT EXISTS public.claimtitan_claim_field_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  claim_id uuid NOT NULL REFERENCES public.claims(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL REFERENCES public.claimtitan_connections(id),
  ct_claim_id bigint NOT NULL,
  field text NOT NULL,
  old_value text,
  new_value text,
  ct_updated_at timestamptz NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT claimtitan_claim_field_changes_ct_claim CHECK (ct_claim_id > 0),
  CONSTRAINT claimtitan_claim_field_changes_field CHECK (field IN (
    'policyholder_name', 'policyholder_address', 'state_code', 'insurance_company', 'loss_date', 'loss_type',
    'loss_description', 'is_closed'))
);
CREATE INDEX IF NOT EXISTS claimtitan_claim_field_changes_claim_idx
  ON public.claimtitan_claim_field_changes (claim_id, changed_at DESC);
CREATE INDEX IF NOT EXISTS claimtitan_claim_field_changes_tenant_idx
  ON public.claimtitan_claim_field_changes (tenant_id, changed_at DESC);

ALTER TABLE public.claimtitan_claim_field_changes ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS aws_select_claimtitan_claim_field_changes ON public.claimtitan_claim_field_changes;
CREATE POLICY aws_select_claimtitan_claim_field_changes ON public.claimtitan_claim_field_changes
  FOR SELECT TO authenticated
  USING (public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id));
-- No grant but the owner's (the default privileges of a new table included), then SELECT for checksops and
-- authenticated.
DO $sql207_table_acl$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT DISTINCT c.oid::regclass::text AS tbl, a.grantee
    FROM pg_catalog.pg_class c
    CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
    WHERE c.oid = 'public.claimtitan_claim_field_changes'::regclass
      AND a.grantee <> c.relowner
  LOOP
    IF r.grantee = 0 THEN
      EXECUTE format('REVOKE ALL ON TABLE %s FROM PUBLIC', r.tbl);
    ELSE
      EXECUTE format('REVOKE ALL ON TABLE %s FROM %I', r.tbl, pg_catalog.pg_get_userbyid(r.grantee));
    END IF;
  END LOOP;
END
$sql207_table_acl$;
GRANT SELECT ON TABLE public.claimtitan_claim_field_changes TO checksops, authenticated;
COMMENT ON TABLE public.claimtitan_claim_field_changes IS
  'SQL 207: one row per field the ClaimTitan claim refresh changed on a linked ChecksOps claim (old and new value as text). Written only by aws_claimtitan_claim_refresh_apply; members read their company''s rows.';

-- 2) Apply ClaimTitan's newer values to one linked claim, with one audit row per changed field.
CREATE OR REPLACE FUNCTION public.aws_claimtitan_claim_refresh_apply(
  p_connection_id uuid,
  p_ct_claim_id bigint,
  p_ct_updated_at timestamptz,
  p_fields jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  -- The fields in the order "changed" lists them, with each text field's longest accepted value.
  c_text_fields constant text[] := ARRAY['policyholder_name', 'policyholder_address', 'state_code',
                                         'insurance_company', 'loss_date', 'loss_type', 'loss_description'];
  c_max_len constant integer[] := ARRAY[200, 500, 2, 200, 10, 100, 4000];
  v_key text;
  v_val jsonb;
  v_text text;
  v_new jsonb := '{}'::jsonb;
  v_tenant uuid;
  v_link public.claimtitan_claim_links%ROWTYPE;
  v_claim record;
  v_old text;
  v_date date;
  v_changed text[] := ARRAY[]::text[];
  i integer;
BEGIN
  IF p_connection_id IS NULL OR p_ct_claim_id IS NULL OR p_ct_claim_id <= 0 OR p_ct_updated_at IS NULL THEN
    RAISE EXCEPTION 'claimtitan_invalid: arguments' USING ERRCODE = '22023';
  END IF;
  IF p_fields IS NULL OR pg_catalog.jsonb_typeof(p_fields) <> 'object' THEN
    RAISE EXCEPTION 'claimtitan_invalid: fields' USING ERRCODE = '22023';
  END IF;

  -- Validate every key and value first; nothing is read or written for a refused call.
  FOR v_key, v_val IN SELECT e.key, e.value FROM pg_catalog.jsonb_each(p_fields) AS e LOOP
    IF pg_catalog.jsonb_typeof(v_val) = 'null' THEN
      CONTINUE;
    END IF;
    IF v_key = 'is_closed' THEN
      IF pg_catalog.jsonb_typeof(v_val) <> 'boolean' THEN
        RAISE EXCEPTION 'claimtitan_invalid: field %', v_key USING ERRCODE = '22023';
      END IF;
      IF (v_val #>> '{}')::boolean THEN
        v_new := v_new || jsonb_build_object('is_closed', 'true');
      END IF;
      CONTINUE;
    END IF;
    i := pg_catalog.array_position(c_text_fields, v_key);
    IF i IS NULL OR pg_catalog.jsonb_typeof(v_val) <> 'string' THEN
      RAISE EXCEPTION 'claimtitan_invalid: field %', v_key USING ERRCODE = '22023';
    END IF;
    v_text := btrim(v_val #>> '{}');
    IF v_text = '' THEN
      CONTINUE;
    END IF;
    IF length(v_text) > c_max_len[i]
       OR (v_key = 'state_code' AND v_text !~ '^[A-Z]{2}$')
       OR (v_key = 'loss_date' AND v_text !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$') THEN
      RAISE EXCEPTION 'claimtitan_invalid: field %', v_key USING ERRCODE = '22023';
    END IF;
    IF v_key = 'loss_date' THEN
      -- A real calendar date (2026-02-30 is refused), whatever the session's DateStyle.
      BEGIN
        v_date := pg_catalog.make_date(substr(v_text, 1, 4)::integer, substr(v_text, 6, 2)::integer,
                                       substr(v_text, 9, 2)::integer);
      EXCEPTION WHEN others THEN
        RAISE EXCEPTION 'claimtitan_invalid: field %', v_key USING ERRCODE = '22023';
      END;
    END IF;
    v_new := v_new || jsonb_build_object(v_key, v_text);
  END LOOP;

  SELECT c.tenant_id INTO v_tenant
    FROM public.claimtitan_connections c
   WHERE c.id = p_connection_id AND c.status = 'active';
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found', 'changed', '[]'::jsonb);
  END IF;

  SELECT l.* INTO v_link
    FROM public.claimtitan_claim_links l
   WHERE l.connection_id = p_connection_id AND l.ct_claim_id = p_ct_claim_id
   FOR UPDATE;
  IF NOT FOUND OR v_link.tenant_id IS DISTINCT FROM v_tenant THEN
    RETURN jsonb_build_object('status', 'not_found', 'changed', '[]'::jsonb);
  END IF;
  IF v_link.stale THEN
    RETURN jsonb_build_object('status', 'stale', 'changed', '[]'::jsonb);
  END IF;
  IF v_link.ct_updated_at IS NOT NULL AND p_ct_updated_at <= v_link.ct_updated_at THEN
    RETURN jsonb_build_object('status', 'not_newer', 'changed', '[]'::jsonb);
  END IF;

  -- The claim must still be the company's (SQL 173's rule, as SQL 205's candidates).
  SELECT k.id, k.policyholder_name, k.policyholder_address, k.state_code, k.insurance_company,
         pg_catalog.to_char(k.loss_date, 'YYYY-MM-DD') AS loss_date, k.loss_type, k.loss_description, k.is_closed
    INTO v_claim
    FROM public.claims k
   WHERE k.id = v_link.claim_id
     AND (k.org_id = v_tenant
          OR (k.org_id IS NULL AND EXISTS (
                SELECT 1 FROM public.check_intake_items it WHERE it.claim_id = k.id AND it.tenant_id = v_tenant)))
   FOR UPDATE OF k;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_owned', 'changed', '[]'::jsonb);
  END IF;

  -- The fields whose given value differs from the claim's, in the fixed order, each with an audit row.
  FOREACH v_key IN ARRAY c_text_fields || ARRAY['is_closed'] LOOP
    CONTINUE WHEN NOT (v_new ? v_key);
    v_old := CASE v_key
      WHEN 'policyholder_name' THEN v_claim.policyholder_name
      WHEN 'policyholder_address' THEN v_claim.policyholder_address
      WHEN 'state_code' THEN v_claim.state_code
      WHEN 'insurance_company' THEN v_claim.insurance_company
      WHEN 'loss_date' THEN v_claim.loss_date
      WHEN 'loss_type' THEN v_claim.loss_type
      WHEN 'loss_description' THEN v_claim.loss_description
      WHEN 'is_closed' THEN v_claim.is_closed::text
    END;
    CONTINUE WHEN v_old IS NOT DISTINCT FROM (v_new ->> v_key);
    v_changed := v_changed || v_key;
    INSERT INTO public.claimtitan_claim_field_changes (
      tenant_id, claim_id, connection_id, ct_claim_id, field, old_value, new_value, ct_updated_at)
    VALUES (v_tenant, v_link.claim_id, p_connection_id, p_ct_claim_id, v_key, v_old, v_new ->> v_key, p_ct_updated_at);
  END LOOP;

  IF pg_catalog.cardinality(v_changed) > 0 THEN
    -- Only the listed columns, and only the changed ones take a new value; status is never named, so the status
    -- triggers do not act.
    UPDATE public.claims k
       SET policyholder_name = CASE WHEN 'policyholder_name' = ANY (v_changed) THEN v_new ->> 'policyholder_name' ELSE k.policyholder_name END,
           policyholder_address = CASE WHEN 'policyholder_address' = ANY (v_changed) THEN v_new ->> 'policyholder_address' ELSE k.policyholder_address END,
           state_code = CASE WHEN 'state_code' = ANY (v_changed) THEN v_new ->> 'state_code' ELSE k.state_code END,
           insurance_company = CASE WHEN 'insurance_company' = ANY (v_changed) THEN v_new ->> 'insurance_company' ELSE k.insurance_company END,
           loss_date = CASE WHEN 'loss_date' = ANY (v_changed) THEN pg_catalog.to_date(v_new ->> 'loss_date', 'YYYY-MM-DD') ELSE k.loss_date END,
           loss_type = CASE WHEN 'loss_type' = ANY (v_changed) THEN v_new ->> 'loss_type' ELSE k.loss_type END,
           loss_description = CASE WHEN 'loss_description' = ANY (v_changed) THEN v_new ->> 'loss_description' ELSE k.loss_description END,
           is_closed = CASE WHEN 'is_closed' = ANY (v_changed) THEN true ELSE k.is_closed END
     WHERE k.id = v_link.claim_id;
  END IF;

  UPDATE public.claimtitan_claim_links l
     SET ct_updated_at = p_ct_updated_at, last_synced_at = now(), updated_at = now()
   WHERE l.id = v_link.id;

  RETURN jsonb_build_object(
    'status', CASE WHEN pg_catalog.cardinality(v_changed) > 0 THEN 'updated' ELSE 'unchanged' END,
    'changed', pg_catalog.to_jsonb(v_changed));
END
$$;

REVOKE ALL ON FUNCTION public.aws_claimtitan_claim_refresh_apply(uuid, bigint, timestamptz, jsonb) FROM PUBLIC;

DO $sql207_revoke$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = v_role) THEN
      EXECUTE pg_catalog.format(
        'REVOKE ALL ON FUNCTION public.aws_claimtitan_claim_refresh_apply(uuid, bigint, timestamptz, jsonb) FROM %I',
        v_role);
    END IF;
  END LOOP;
END
$sql207_revoke$;

GRANT EXECUTE ON FUNCTION public.aws_claimtitan_claim_refresh_apply(uuid, bigint, timestamptz, jsonb) TO checksops;
COMMENT ON FUNCTION public.aws_claimtitan_claim_refresh_apply(uuid, bigint, timestamptz, jsonb) IS
  'SQL 207: the claimtitan-sync job applies ClaimTitan''s newer values to one linked claim: only policyholder_name, policyholder_address, state_code, insurance_company, loss_date, loss_type, loss_description and is_closed (true only); never clears a value, never touches claim_number, claim_amount, contact details or status. One claimtitan_claim_field_changes row per changed field. checksops only.';
