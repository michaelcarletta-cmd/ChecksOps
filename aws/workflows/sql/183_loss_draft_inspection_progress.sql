-- SQL 183: Monitored Claims gain the lender inspection date and the tenant's "% work complete", and the tenant can send
-- a completed Mortgage Desk request back to the same agent to set the inspection. AWS only: nothing under
-- supabase/migrations changes.
--
-- Why (owner 2026-12-06), on Monitored Claims (public.loss_draft_tracking):
--   1. "Inspection set" date: the date the lender inspection is set for;
--   2. a "% work complete" the TENANT enters (the customer company's own signed-in members in the main app; not
--      contractors, not homeowners, no public link);
--   3. a button that sends the claim back to the mortgage agent so the agent calls the mortgage company to set the
--      inspection: "It should go back to the same agent who handled the original request." So the existing
--      mortgage_handling_requests row is reopened with its same assigned_employee_id; no new request is created.
--
-- What this file does:
-- 1) public.loss_draft_tracking gains four nullable columns, no default, no foreign key:
--      inspection_date            date         the date the lender inspection is set for;
--      work_complete_pct          smallint     0 to 100, CHECK loss_draft_tracking_work_complete_pct_range;
--      work_complete_updated_at   timestamptz  when work_complete_pct was last set;
--      work_complete_updated_by   uuid         the application user who set it (identity_accounts.application_user_id,
--                                              as created_by and loss_draft_audit_log.actor_id; no FK, like them).
--    Every existing row reads NULL ("not set"), so no screen changes until the API writes them.
-- 2) public.aws_loss_draft_return_to_mortgage_agent(_loss_draft_id uuid, _note text) RETURNS jsonb (plpgsql, VOLATILE,
--    SECURITY DEFINER, SET search_path = public, pg_temp, owned by the applying login; like SQL 166 it does not set
--    row_security). The caller is auth.uid(), the application user the API sets (request.app_user_id), as in SQL 122 /
--    166; the tenant, the check and the request always come from the rows, never from the caller:
--      a. auth.uid() is set, else 42501 not_authorized;
--      b. _note trimmed is empty (no note) or 1 to 2000 characters, else 22023 invalid_note;
--      c. the loss draft exists, else 42501 not_authorized (the answer never tells a caller that another tenant's loss
--         draft exists); its tenant is its check's tenant_id, else its claim's org_id (workflow-rpc.mjs
--         LOSS_DRAFT_TENANT_SQL, :79-83, the tenant loss_draft_action checks);
--      d. the caller is a member of that tenant: SQL 90's public.aws_is_tenant_member(tenant) (a tenant_users row;
--         every member has the same rights, the owner policy workflow-rpc.mjs isTenantMember / TENANT_MEMBER_SQL
--         applies to loss_draft_action, :700-712). Otherwise 42501 not_authorized. A mortgage agent, a contractor, a
--         homeowner or another tenant's member is never a member of it. Then the loss draft must have a check
--         (check_intake_item_id) with a tenant_id, else 22023 loss_draft_has_no_check (only a member learns that);
--      e. the loss draft is not closed: escrow_status 'endorsing' or 'final_release_complete' (SQL 166 c.,
--         CLOSED_LOSS_DRAFT_STATUSES in workflow-rpc.mjs), else 42501 loss_draft_closed; checked again under the lock
--         in g.;
--      f. the request: the most recent mortgage_handling_requests row of that check and that tenant whose status is
--         completed and whose assigned_employee_id is set (by completed_at, then updated_at, then id), locked FOR
--         UPDATE. None: 42501 request_already_open when the check has an open (requested or in_progress) request,
--         else 22023 no_completed_request;
--      g. the loss draft row is then locked FOR UPDATE (after the request, the order SQL 166 locks them in, so a Desk
--         set_monitoring and this call cannot deadlock) and must still not be closed, else 42501 loss_draft_closed;
--      h. no other request of the check with the same COALESCE(endorsement_order, 1) is requested or in_progress (SQL
--         148's unique index mortgage_handling_requests_one_open_per_check), else 42501 request_already_open. The
--         UPDATE's own unique_violation is reported the same way, so a database still on the Supabase per-check
--         index refuses with the same token;
--      i. the agent is still an active Mortgage Desk agent, as SQL 168 e. and SQL 158 define it:
--         has_role(agent, 'mortgage_agent') and no mortgage_agent_accounts row for the agent whose status is not
--         'active'. Otherwise 42501 agent_not_active (the tenant then sends a new request as today);
--      j. the same row goes back to in_progress for the same agent: status 'in_progress', completed_at NULL,
--         updated_at now(); assigned_employee_id and accepted_at are not touched. completed_at is cleared so the row
--         reads like every other in-progress request (SQL 84's return-to-queue refuses an in_progress request whose
--         completed_at is set; workflow-rpc.mjs update_mortgage_handling_request_status, :529, sets it again when the
--         agent completes). The earlier completion is kept: in the audit row below (previous_completed_at),
--         in the work_notes line, in the SQL 99 completed-work message already on the check thread, and in any agent
--         compensation entry, which keeps its own completed_at;
--      k. work_notes gets one line in the format update_mortgage_handling_request_status appends
--         (workflow-rpc.mjs:529-533: previous notes, a blank line, 'YYYY-MM-DD HH24:MI — ' and the text):
--         "Returned by tenant: call the mortgage company to set the inspection." and, with a note,
--         " Tenant note: <note>";
--      l. one public.mortgage_ops_request_audit row, the Desk's request history (SQL 84; SQL 168 writes
--         'auto_route_same_agent'): action 'tenant_return_to_agent', actor_id the caller, reason the work_notes text,
--         from completed to in_progress, accepted_at_preserved the request's accepted_at, previous_agent_id NULL (the
--         agent does not change), payload {agent_id, loss_draft_id, check_id, tenant_id, endorsement_order,
--         previous_completed_at, tenant_note, source 'sql183'};
--      m. returns {ok: true, changed: true, request_id, status 'in_progress', assigned_employee_id, loss_draft_id,
--         check_id, previous_completed_at}.
--    Per call: each successful call reopens one completed request and writes one audit row. It is not a replay no-op:
--    called again while that request is still open it refuses (request_already_open) and writes nothing; once the
--    agent completes it again, a new call reopens it again. Every refusal writes nothing.
--    The runtime refusals use the plain tokens and SQLSTATEs of the Desk functions (SQL 122's gate, SQL 166), so the
--    API can map them the way mortgage-desk-return.mjs SET_MONITORING_REFUSALS does.
-- 3) EXECUTE on 2): REVOKE ALL FROM PUBLIC, and from anon, authenticated and service_role where those roles exist; GRANT
--    EXECUTE TO checksops (the API login), as SQL 166:218-232. The owner keeps its own.
--
-- Who can write and read the columns: column-level UPDATE for checksops and authenticated on the four new columns.
-- The tenant's loss draft writes go through the generic table writer (write-allowlist.mjs loss_draft_tracking,
-- write-check-workflow.mjs executeLossDraft) and loss_draft_action, as checksops under RLS
-- (aws_write_loss_draft_tracking, aws_can_write_check: tenant members only). On loss_draft_tracking those roles hold
-- table-level SELECT, INSERT and DELETE but UPDATE only per column (SQL 50:49-72, SQL 134:49-55), so a new column is
-- readable and insertable but not updatable without a column grant: this file grants UPDATE (inspection_date,
-- work_complete_pct, work_complete_updated_at, work_complete_updated_by) to the same two roles SQL 50 and SQL 134
-- grant to. RLS stays the boundary. The file refuses (sql183_unexpected_grants) rather than guess when the live grant
-- shape is not that one: either role missing, without a table-level SELECT (a SELECT * would then fail, SQL 182's
-- reason), holding a table-level UPDATE, or without SQL 50's column UPDATE on monitoring_type.
-- The API's allowlist and writer do not name the new columns yet: that is an API change, not part of this file.
--
-- Not changed: no other table, column, constraint, index, trigger, policy, RLS setting or grant; no other function (SQL
-- 90's aws_is_tenant_member, SQL 122's gate, SQL 166, SQL 168 keep their bodies and ACLs); no row is written by this
-- file. The function's UPDATE fires the live triggers on mortgage_handling_requests unchanged: the updated_at trigger,
-- tr_accrue_mortgage_ops_billing (SQL 160's accrue_mortgage_ops_billing returns the check's existing
-- mortgage_ops_initial / additional event, so a reopen records no new charge) and, when the agent completes it again,
-- SQL 99's completion messages and SQL 160's earn_mortgage_agent_compensation (which returns the request's existing
-- entry, so no second pay). return_emailed_at is not touched: SQL 122's "work returned" email went out at the first
-- completion and does not go out again (open question for the owner).
--
-- Refuses (55000):
--   sql183_prerequisite_missing   a relation (claims among them), column, function (auth.uid(), aws_is_tenant_member(uuid),
--                                 has_role(uuid, app_role)) or role (checksops, authenticated) it uses is missing;
--   sql183_definer_cannot_reach   the applying login does not own loss_draft_tracking, mortgage_handling_requests,
--                                 mortgage_ops_request_audit, check_intake_items or mortgage_agent_accounts without
--                                 FORCE ROW LEVEL SECURITY, and is not a superuser or BYPASSRLS: a DEFINER filtered by
--                                 RLS would find no request and write nothing;
--   sql183_unexpected_grants      checksops or authenticated lacks a table-level SELECT on loss_draft_tracking, holds a
--                                 table-level UPDATE on it, or lacks SQL 50's column UPDATE on monitoring_type;
--   sql183_unexpected_column      inspection_date, work_complete_pct, work_complete_updated_at or
--                                 work_complete_updated_by already exists other than as this file creates it (that
--                                 type, nullable, no default);
--   sql183_unexpected_constraint  loss_draft_tracking_work_complete_pct_range exists other than as this file creates
--                                 it.
-- Idempotent: ADD COLUMN IF NOT EXISTS; the constraint is added only when absent; GRANT is a no-op when held; CREATE OR
-- REPLACE FUNCTION. A second run changes nothing.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.

DO $sql183_prerequisites$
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
    RAISE EXCEPTION 'sql183_prerequisite_missing: SQL 183 needs the loss draft, check, Mortgage Desk request, audit and agent schema, aws_is_tenant_member, has_role and auth.uid first; missing %',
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
    RAISE EXCEPTION 'sql183_definer_cannot_reach: the login running SQL 183 must own % (without FORCE ROW LEVEL SECURITY), or be a superuser or BYPASSRLS',
      v_unreachable
      USING ERRCODE = '55000';
  END IF;

  -- The grant shape SQL 50 and SQL 134 leave: table-level SELECT, column-level UPDATE only.
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles r
     WHERE r.rolname IN ('checksops', 'authenticated')
       AND (NOT pg_catalog.has_table_privilege(r.oid, 'public.loss_draft_tracking'::regclass, 'SELECT')
            OR pg_catalog.has_table_privilege(r.oid, 'public.loss_draft_tracking'::regclass, 'UPDATE')
            OR NOT pg_catalog.has_column_privilege(r.oid, 'public.loss_draft_tracking'::regclass, 'monitoring_type', 'UPDATE'))) THEN
    RAISE EXCEPTION 'sql183_unexpected_grants: checksops and authenticated must hold a table-level SELECT, no table-level UPDATE and SQL 50''s column UPDATE on public.loss_draft_tracking'
      USING ERRCODE = '55000';
  END IF;
END
$sql183_prerequisites$;

-- 1) The columns -----------------------------------------------------------------------------------------------------
ALTER TABLE public.loss_draft_tracking
  ADD COLUMN IF NOT EXISTS inspection_date date,
  ADD COLUMN IF NOT EXISTS work_complete_pct smallint,
  ADD COLUMN IF NOT EXISTS work_complete_updated_at timestamptz,
  ADD COLUMN IF NOT EXISTS work_complete_updated_by uuid;

DO $sql183_column_check$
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
    RAISE EXCEPTION 'sql183_unexpected_column: public.loss_draft_tracking % not as SQL 183 creates it (type, nullable, no default)', v_bad
      USING ERRCODE = '55000';
  END IF;
END
$sql183_column_check$;

DO $sql183_constraint$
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
    RAISE EXCEPTION 'sql183_unexpected_constraint: public.loss_draft_tracking.loss_draft_tracking_work_complete_pct_range is not %', c_def
      USING ERRCODE = '55000';
  END IF;
END
$sql183_constraint$;

COMMENT ON COLUMN public.loss_draft_tracking.inspection_date IS
  'SQL 183: the date the lender inspection is set for (Monitored Claims "Inspection set"). NULL: not set.';
COMMENT ON COLUMN public.loss_draft_tracking.work_complete_pct IS
  'SQL 183: the % of the work complete, 0 to 100, entered by a member of the tenant. NULL: not entered.';
COMMENT ON COLUMN public.loss_draft_tracking.work_complete_updated_at IS
  'SQL 183: when work_complete_pct was last set.';
COMMENT ON COLUMN public.loss_draft_tracking.work_complete_updated_by IS
  'SQL 183: the application user (identity_accounts.application_user_id) who last set work_complete_pct.';

-- The roles SQL 50 and SQL 134 grant loss_draft_tracking's column UPDATE to.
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
      'source', 'sql183'));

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
  'SQL 183: a member of the check''s tenant sends the loss draft''s most recent completed Mortgage Desk request back to in_progress for the same agent, to call the mortgage company and set the inspection. checksops only.';

-- 3) EXECUTE -------------------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.aws_loss_draft_return_to_mortgage_agent(uuid, text) FROM PUBLIC;

DO $sql183_revoke$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = v_role) THEN
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.aws_loss_draft_return_to_mortgage_agent(uuid, text) FROM %I', v_role);
    END IF;
  END LOOP;
END
$sql183_revoke$;

GRANT EXECUTE ON FUNCTION public.aws_loss_draft_return_to_mortgage_agent(uuid, text) TO checksops;
