-- SQL 185: SQL 183's Monitored Claims change (lender inspection date, tenant "% work complete", the tenant sends a
-- completed Mortgage Desk request back to the same agent), for a database whose grants on public.loss_draft_tracking
-- are not the shape SQL 183 requires. AWS only: nothing under supabase/migrations changes.
--
-- Why (owner 2026-12-07, "Option 1"): the read-only production inspect of SQL 183 (SSM
-- 2c498ddb-ba28-4a8c-bc7d-3359939501ed, 2026-12-06) found its pre-state and every precondition as expected except
-- loss_draft_tracking_unexpected_grant_roles = 2, so SQL 183 would refuse with sql183_unexpected_grants. The read-only
-- Mortgage Desk access inspect (SSM ada6cbd9-340b-4303-8d2b-7ecc6d95e927, 2026-12-07, main 1d207e27) shows production's
-- grants on public.loss_draft_tracking:
--   checksops      table-level SELECT, INSERT, DELETE and UPDATE; column UPDATE on SQL 134's five columns;
--   authenticated  no table-level privilege; column UPDATE on SQL 134's five columns only;
-- where SQL 183 requires both roles to hold a table-level SELECT, no table-level UPDATE and SQL 50's column UPDATE on
-- monitoring_type (staging's shape). Narrowing production to that shape would take checksops' table-level UPDATE away,
-- which the API uses (workflow.mjs clears check_intake_item_id when a check is deleted, a column no grant names), so the
-- owner chose to leave production's grants as they are and apply this file instead of SQL 183 there.
--
-- What this file does: exactly what SQL 183 does (its header, aws/workflows/sql/183_loss_draft_inspection_progress.sql,
-- describes each step), with these differences only:
--   a. the grant check: it refuses (sql185_unexpected_grants) only when checksops, the API login, lacks a table-level
--      SELECT on loss_draft_tracking or UPDATE on monitoring_type (table-level or column; its own grants or those it
--      inherits from authenticated, as has_table_privilege counts them). Both staging's shape and production's pass;
--      nothing is required of authenticated beyond existing (sql185_prerequisite_missing);
--   b. the refusal tokens are sql185_*; the column and function comments say SQL 185; the audit row's payload source
--      is 'sql185'.
-- The four columns, the CHECK, the column UPDATE grants (checksops and authenticated), the function's signature,
-- behaviour, refusals, attributes and EXECUTE ACL are SQL 183's.
--
-- Where SQL 183 is already applied (staging, wave 75): the columns and the constraint pass the checks as they are, the
-- grants are held, and CREATE OR REPLACE FUNCTION replaces SQL 183's function with this one, which differs only in the
-- payload source 'sql185'; the comments are rewritten. No row is written. Where it is not (production): the columns,
-- the constraint, the grants and the function are created as SQL 183 would create them.
--
-- Not changed: no grant on loss_draft_tracking other than the column UPDATE on the four new columns; no other table,
-- column, constraint, index, trigger, policy, RLS setting or function. SQL 183's file is not changed (append-only); its
-- production pin is retired unapplied by a separate record PR.
--
-- Refuses (55000):
--   sql185_prerequisite_missing   as SQL 183's sql183_prerequisite_missing;
--   sql185_definer_cannot_reach   as SQL 183's sql183_definer_cannot_reach;
--   sql185_unexpected_grants      checksops lacks a table-level SELECT on loss_draft_tracking or UPDATE on
--                                 monitoring_type;
--   sql185_unexpected_column      as SQL 183's sql183_unexpected_column;
--   sql185_unexpected_constraint  as SQL 183's sql183_unexpected_constraint.
-- Idempotent: ADD COLUMN IF NOT EXISTS; the constraint is added only when absent; GRANT is a no-op when held; CREATE OR
-- REPLACE FUNCTION. A second run changes nothing.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.


DO $sql185_prerequisites$
DECLARE
  v_missing text[];
  v_unreachable text;
BEGIN
  SELECT array_agg(name ORDER BY name) INTO v_missing
  FROM (
    VALUES
      ('public.loss_draft_tracking', pg_catalog.to_regclass('public.loss_draft_tracking')::oid),
      ('public.check_intake_items', pg_catalog.to_regclass('public.check_intake_items')::oid),
      ('public.claims', pg_catalog.to_regclass('public.claims')::oid),
      ('public.mortgage_handling_requests', pg_catalog.to_regclass('public.mortgage_handling_requests')::oid),
      ('public.mortgage_ops_request_audit', pg_catalog.to_regclass('public.mortgage_ops_request_audit')::oid),
      ('public.mortgage_agent_accounts', pg_catalog.to_regclass('public.mortgage_agent_accounts')::oid),
      ('public.aws_is_tenant_member(uuid)', pg_catalog.to_regprocedure('public.aws_is_tenant_member(uuid)')::oid),
      ('public.has_role(uuid, public.app_role)', pg_catalog.to_regprocedure('public.has_role(uuid, public.app_role)')::oid),
      ('auth.uid()', pg_catalog.to_regprocedure('auth.uid()')::oid),
      ('role checksops', (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'checksops')),
      ('role authenticated', (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'authenticated'))
  ) AS req(name, obj)
  WHERE obj IS NULL;
  IF v_missing IS NULL THEN
    SELECT array_agg('column public.' || want.tbl || '.' || want.col ORDER BY want.tbl, want.col) INTO v_missing
    FROM (VALUES
      ('loss_draft_tracking', 'id'), ('loss_draft_tracking', 'check_intake_item_id'),
      ('loss_draft_tracking', 'claim_id'), ('loss_draft_tracking', 'escrow_status'),
      ('loss_draft_tracking', 'monitoring_type'),
      ('check_intake_items', 'id'), ('check_intake_items', 'tenant_id'),
      ('claims', 'id'), ('claims', 'org_id'),
      ('mortgage_handling_requests', 'id'), ('mortgage_handling_requests', 'tenant_id'),
      ('mortgage_handling_requests', 'check_intake_item_id'), ('mortgage_handling_requests', 'status'),
      ('mortgage_handling_requests', 'assigned_employee_id'), ('mortgage_handling_requests', 'endorsement_order'),
      ('mortgage_handling_requests', 'accepted_at'), ('mortgage_handling_requests', 'completed_at'),
      ('mortgage_handling_requests', 'work_notes'), ('mortgage_handling_requests', 'updated_at'),
      ('mortgage_ops_request_audit', 'mortgage_request_id'), ('mortgage_ops_request_audit', 'actor_id'),
      ('mortgage_ops_request_audit', 'action'), ('mortgage_ops_request_audit', 'previous_agent_id'),
      ('mortgage_ops_request_audit', 'reason'), ('mortgage_ops_request_audit', 'from_status'),
      ('mortgage_ops_request_audit', 'to_status'), ('mortgage_ops_request_audit', 'accepted_at_preserved'),
      ('mortgage_ops_request_audit', 'payload'),
      ('mortgage_agent_accounts', 'application_user_id'), ('mortgage_agent_accounts', 'status')) AS want(tbl, col)
    -- pg_attribute, not information_schema.columns: the latter lists only the columns the applying login holds a
    -- privilege on.
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = pg_catalog.to_regclass('public.' || want.tbl)
         AND a.attname = want.col
         AND a.attnum > 0
         AND NOT a.attisdropped);
  END IF;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'sql185_prerequisite_missing: SQL 185 needs the loss draft, check, Mortgage Desk request, audit and agent schema, aws_is_tenant_member, has_role and auth.uid first; missing %',
      array_to_string(v_missing, ', ')
      USING ERRCODE = '55000';
  END IF;

  SELECT string_agg(t.oid::regclass::text, ', ' ORDER BY t.oid::regclass::text) INTO v_unreachable
  FROM pg_catalog.pg_class t
  JOIN pg_catalog.pg_roles me ON me.rolname = current_user
  WHERE t.oid IN (pg_catalog.to_regclass('public.loss_draft_tracking'), pg_catalog.to_regclass('public.check_intake_items'),
                  pg_catalog.to_regclass('public.mortgage_handling_requests'), pg_catalog.to_regclass('public.mortgage_ops_request_audit'),
                  pg_catalog.to_regclass('public.mortgage_agent_accounts'))
    AND NOT (me.rolsuper OR me.rolbypassrls
             OR (pg_catalog.pg_has_role(current_user, t.relowner, 'USAGE') AND NOT t.relforcerowsecurity));
  IF v_unreachable IS NOT NULL THEN
    RAISE EXCEPTION 'sql185_definer_cannot_reach: the login running SQL 185 must own % (without FORCE ROW LEVEL SECURITY), or be a superuser or BYPASSRLS',
      v_unreachable
      USING ERRCODE = '55000';
  END IF;

  -- SQL 183 required the grant shape SQL 50 and SQL 134 leave (table-level SELECT, column UPDATE only, for both roles);
  -- production holds another one (see the header). SQL 185 requires only what the API needs to keep working: the API
  -- login checksops reads the table and can update monitoring_type, by a table-level or a column grant, its own or
  -- inherited from authenticated.
  IF NOT (pg_catalog.has_table_privilege('checksops', 'public.loss_draft_tracking'::regclass, 'SELECT')
          AND pg_catalog.has_column_privilege('checksops', 'public.loss_draft_tracking'::regclass, 'monitoring_type', 'UPDATE')) THEN
    RAISE EXCEPTION 'sql185_unexpected_grants: checksops must hold a table-level SELECT and UPDATE on monitoring_type (table-level or column) on public.loss_draft_tracking'
      USING ERRCODE = '55000';
  END IF;
END
$sql185_prerequisites$;

-- 1) The columns -----------------------------------------------------------------------------------------------------
ALTER TABLE public.loss_draft_tracking
  ADD COLUMN IF NOT EXISTS inspection_date date,
  ADD COLUMN IF NOT EXISTS work_complete_pct smallint,
  ADD COLUMN IF NOT EXISTS work_complete_updated_at timestamptz,
  ADD COLUMN IF NOT EXISTS work_complete_updated_by uuid;

DO $sql185_column_check$
DECLARE
  v_bad text;
BEGIN
  -- A column of one of these names from anywhere else is not this file's: that type, nullable, no default.
  SELECT string_agg(want.col, ', ' ORDER BY want.col) INTO v_bad
  FROM (VALUES
    ('inspection_date', 'date'),
    ('work_complete_pct', 'smallint'),
    ('work_complete_updated_at', 'timestamp with time zone'),
    ('work_complete_updated_by', 'uuid')) AS want(col, typ)
  WHERE NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_attribute a
     WHERE a.attrelid = 'public.loss_draft_tracking'::regclass AND a.attname = want.col AND NOT a.attisdropped
       AND pg_catalog.format_type(a.atttypid, a.atttypmod) = want.typ
       AND NOT a.attnotnull
       AND NOT a.atthasdef);
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'sql185_unexpected_column: public.loss_draft_tracking % not as SQL 183 and SQL 185 create it (type, nullable, no default)', v_bad
      USING ERRCODE = '55000';
  END IF;
END
$sql185_column_check$;

DO $sql185_constraint$
DECLARE
  c_def constant text := 'CHECK (((work_complete_pct >= 0) AND (work_complete_pct <= 100)))';
  v_def text;
BEGIN
  SELECT pg_catalog.pg_get_constraintdef(c.oid) INTO v_def
    FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'public.loss_draft_tracking'::regclass
     AND c.conname = 'loss_draft_tracking_work_complete_pct_range';
  IF v_def IS NULL THEN
    ALTER TABLE public.loss_draft_tracking
      ADD CONSTRAINT loss_draft_tracking_work_complete_pct_range CHECK (work_complete_pct >= 0 AND work_complete_pct <= 100);
  ELSIF v_def IS DISTINCT FROM c_def THEN
    RAISE EXCEPTION 'sql185_unexpected_constraint: public.loss_draft_tracking.loss_draft_tracking_work_complete_pct_range is not %', c_def
      USING ERRCODE = '55000';
  END IF;
END
$sql185_constraint$;

COMMENT ON COLUMN public.loss_draft_tracking.inspection_date IS
  'SQL 185: the date the lender inspection is set for (Monitored Claims "Inspection set"). NULL: not set.';
COMMENT ON COLUMN public.loss_draft_tracking.work_complete_pct IS
  'SQL 185: the % of the work complete, 0 to 100, entered by a member of the tenant. NULL: not entered.';
COMMENT ON COLUMN public.loss_draft_tracking.work_complete_updated_at IS
  'SQL 185: when work_complete_pct was last set.';
COMMENT ON COLUMN public.loss_draft_tracking.work_complete_updated_by IS
  'SQL 185: the application user (identity_accounts.application_user_id) who last set work_complete_pct.';

-- The roles SQL 50 and SQL 134 grant loss_draft_tracking's column UPDATE to, as SQL 183. Where a role already holds a
-- table-level UPDATE (checksops in production) the column grant is recorded and changes nothing it can do.
GRANT UPDATE (
  inspection_date,
  work_complete_pct,
  work_complete_updated_at,
  work_complete_updated_by
) ON TABLE public.loss_draft_tracking TO checksops, authenticated;

-- 2) The tenant returns a completed Desk request to the same agent ---------------------------------------------------
CREATE OR REPLACE FUNCTION public.aws_loss_draft_return_to_mortgage_agent(_loss_draft_id uuid, _note text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_note text := btrim(COALESCE(_note, ''));
  v_check uuid;
  v_tenant uuid;
  v_member_tenant uuid;
  v_status text;
  v_ld public.loss_draft_tracking%ROWTYPE;
  v_req public.mortgage_handling_requests%ROWTYPE;
  v_text text;
  v_updated public.mortgage_handling_requests%ROWTYPE;
BEGIN
  IF v_uid IS NULL OR _loss_draft_id IS NULL THEN
    RAISE EXCEPTION 'not_authorized' USING ERRCODE = '42501';
  END IF;
  IF length(v_note) > 2000 THEN
    RAISE EXCEPTION 'invalid_note' USING ERRCODE = '22023';
  END IF;

  -- The loss draft's tenant as workflow-rpc.mjs LOSS_DRAFT_TENANT_SQL reads it: its check's, else its claim's org.
  SELECT ld.check_intake_item_id, c.tenant_id, COALESCE(c.tenant_id, cl.org_id), ld.escrow_status
    INTO v_check, v_tenant, v_member_tenant, v_status
    FROM public.loss_draft_tracking ld
    LEFT JOIN public.check_intake_items c ON c.id = ld.check_intake_item_id
    LEFT JOIN public.claims cl ON cl.id = ld.claim_id
   WHERE ld.id = _loss_draft_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_authorized' USING ERRCODE = '42501';
  END IF;
  IF NOT COALESCE(public.aws_is_tenant_member(v_member_tenant), false) THEN
    RAISE EXCEPTION 'not_authorized' USING ERRCODE = '42501';
  END IF;
  IF v_check IS NULL OR v_tenant IS NULL THEN
    RAISE EXCEPTION 'loss_draft_has_no_check' USING ERRCODE = '22023';
  END IF;
  IF v_status IN ('endorsing', 'final_release_complete') THEN
    RAISE EXCEPTION 'loss_draft_closed' USING ERRCODE = '42501';
  END IF;

  SELECT r.* INTO v_req
    FROM public.mortgage_handling_requests r
   WHERE r.check_intake_item_id = v_check
     AND r.tenant_id = v_tenant
     AND r.status = 'completed'
     AND r.assigned_employee_id IS NOT NULL
   ORDER BY r.completed_at DESC NULLS LAST, r.updated_at DESC, r.id DESC
   LIMIT 1
   FOR UPDATE;
  IF NOT FOUND THEN
    IF EXISTS (
      SELECT 1 FROM public.mortgage_handling_requests r
       WHERE r.check_intake_item_id = v_check AND r.status IN ('requested', 'in_progress')) THEN
      RAISE EXCEPTION 'request_already_open' USING ERRCODE = '42501';
    END IF;
    RAISE EXCEPTION 'no_completed_request' USING ERRCODE = '22023';
  END IF;

  -- After the request, as SQL 166 locks them.
  SELECT * INTO v_ld FROM public.loss_draft_tracking ld WHERE ld.id = _loss_draft_id FOR UPDATE;
  IF NOT FOUND OR v_ld.check_intake_item_id IS DISTINCT FROM v_check THEN
    RAISE EXCEPTION 'not_authorized' USING ERRCODE = '42501';
  END IF;
  IF v_ld.escrow_status IN ('endorsing', 'final_release_complete') THEN
    RAISE EXCEPTION 'loss_draft_closed' USING ERRCODE = '42501';
  END IF;

  -- SQL 148's mortgage_handling_requests_one_open_per_check: one open request per check and endorsement order.
  IF EXISTS (
    SELECT 1 FROM public.mortgage_handling_requests r
     WHERE r.check_intake_item_id = v_check
       AND COALESCE(r.endorsement_order, 1) = COALESCE(v_req.endorsement_order, 1)
       AND r.status IN ('requested', 'in_progress')
       AND r.id <> v_req.id) THEN
    RAISE EXCEPTION 'request_already_open' USING ERRCODE = '42501';
  END IF;

  -- The same agent, still an active Mortgage Desk agent (SQL 168 e., SQL 158).
  IF NOT public.has_role(v_req.assigned_employee_id, 'mortgage_agent'::public.app_role)
     OR EXISTS (
       SELECT 1 FROM public.mortgage_agent_accounts m
        WHERE m.application_user_id = v_req.assigned_employee_id AND m.status <> 'active') THEN
    RAISE EXCEPTION 'agent_not_active' USING ERRCODE = '42501';
  END IF;

  v_text := 'Returned by tenant: call the mortgage company to set the inspection.'
    || CASE WHEN v_note = '' THEN '' ELSE ' Tenant note: ' || v_note END;

  BEGIN
    UPDATE public.mortgage_handling_requests r
       SET status = 'in_progress',
           completed_at = NULL,
           work_notes = COALESCE(r.work_notes || E'\n\n', '') ||
                        to_char(now(), 'YYYY-MM-DD HH24:MI') || ' — ' || v_text,
           updated_at = now()
     WHERE r.id = v_req.id
       AND r.status = 'completed'
       AND r.assigned_employee_id = v_req.assigned_employee_id
    RETURNING r.* INTO v_updated;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'request_already_open' USING ERRCODE = '42501';
  END;
  IF v_updated.id IS NULL THEN
    RAISE EXCEPTION 'no_completed_request' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.mortgage_ops_request_audit (
    mortgage_request_id, actor_id, action, previous_agent_id, reason,
    from_status, to_status, accepted_at_preserved, payload
  ) VALUES (
    v_updated.id, v_uid, 'tenant_return_to_agent', NULL, v_text,
    v_req.status, v_updated.status, v_updated.accepted_at,
    jsonb_build_object(
      'agent_id', v_updated.assigned_employee_id,
      'loss_draft_id', v_ld.id,
      'check_id', v_check,
      'tenant_id', v_tenant,
      'endorsement_order', COALESCE(v_req.endorsement_order, 1),
      'previous_completed_at', v_req.completed_at,
      'tenant_note', NULLIF(v_note, ''),
      'source', 'sql185'));

  RETURN jsonb_build_object(
    'ok', true,
    'changed', true,
    'request_id', v_updated.id,
    'status', v_updated.status,
    'assigned_employee_id', v_updated.assigned_employee_id,
    'loss_draft_id', v_ld.id,
    'check_id', v_check,
    'previous_completed_at', v_req.completed_at
  );
END;
$$;

COMMENT ON FUNCTION public.aws_loss_draft_return_to_mortgage_agent(uuid, text) IS
  'SQL 185: a member of the check''s tenant sends the loss draft''s most recent completed Mortgage Desk request back to in_progress for the same agent, to call the mortgage company and set the inspection. checksops only.';

-- 3) EXECUTE -------------------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.aws_loss_draft_return_to_mortgage_agent(uuid, text) FROM PUBLIC;

DO $sql185_revoke$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = v_role) THEN
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.aws_loss_draft_return_to_mortgage_agent(uuid, text) FROM %I', v_role);
    END IF;
  END LOOP;
END
$sql185_revoke$;

GRANT EXECUTE ON FUNCTION public.aws_loss_draft_return_to_mortgage_agent(uuid, text) TO checksops;
