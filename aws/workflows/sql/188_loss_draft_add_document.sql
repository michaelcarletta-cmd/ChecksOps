-- SQL 188: a tenant member, or the mortgage agent working the check, adds a document to a loss draft's Docs list.
-- AWS only: nothing under supabase/migrations changes.
--
-- Why (owner 2026-12-08): "I need to be able to add documents in the loss draft. Right now, if I click the tab docs and
-- hit add document, I receive an error when clicking any document saying fail to add operation not allowed listed",
-- then "Start PR 1" (this database change; the API route and the website are later, separate changes).
--
-- Today the Docs tab's Add document (src/components/loss-draft/LossDraftDocsManager.tsx, handleAdd) inserts into
-- public.loss_draft_documents through /data/write. The API allows that table only 'update' and 'delete'
-- (write-allowlist.mjs; executeLossDraftDocuments in write-app-metadata.mjs returns operation_not_allowlisted for
-- anything else), and the database grants checksops no INSERT on it (SQL 50: SELECT, UPDATE, DELETE; SQL 66: SELECT,
-- DELETE). The table's only policy is Supabase's "Staff can manage loss draft documents" (FOR ALL TO authenticated,
-- staff or admin), which is not the owner's rule (every tenant member has the same rights). So no document can be
-- added on AWS, for any document type.
--
-- What this file does:
-- 1) public.aws_add_loss_draft_document(_loss_draft_id uuid, _document_type text, _document_label text) RETURNS jsonb
--    (plpgsql, VOLATILE, SECURITY DEFINER, SET search_path = public, pg_temp, owned by the applying login; like SQL 184
--    it does not set row_security). The caller is auth.uid(), the application user the API sets
--    (request.app_user_id). The tenant always comes from the loss draft's check, never from the caller. In one
--    transaction:
--      a. auth.uid() is set, else 42501 not_authorized;
--      b. the loss draft is read with its check's tenant (loss_draft_tracking LEFT JOIN check_intake_items, as
--         executeLossDraftDocuments reads it for update and delete). The caller may add when, exactly as the API
--         decides for update and delete today:
--           - the check has a tenant and the caller is a member of it (SQL 90's aws_is_tenant_member: a tenant_users
--             row, every member the same rights), or
--           - the caller holds user_roles 'mortgage_agent' and a mortgage_handling_requests row on the loss draft's
--             check (of the check's tenant when it has one) is open (status 'requested' or 'in_progress',
--             MORTGAGE_OPS_OPEN_STATUSES in mortgage-library-docs.mjs) or assigned to the caller
--             (mortgageAgentCanWriteTenantLossDraft);
--         no such loss draft, or neither holds, is P0002 loss_draft_not_found: the answer never tells another tenant's
--         member or an agent with no request on the check that the loss draft exists;
--      c. _document_type is trimmed, 1 to 100 characters, else 22023 invalid_document_type; _document_label trimmed,
--         1 to 200 characters (the API's cap on document_label updates), else 22023 invalid_document_label;
--      d. one loss_draft_documents row: loss_draft_id, document_type, document_label, is_required false (an added
--         document is not one of the required checklist's), is_submitted false, no file yet (the website uploads the
--         file and sets file_path and file_name through the existing update, as it does today);
--      e. one loss_draft_audit_log row: action 'document_added', actor_id the caller, new_values {document_id,
--         document_type, document_label, source 'sql188'}, notes 'Document added: <label>';
--      f. returns the new loss_draft_documents row as jsonb (the website reads its id).
--    Every refusal writes nothing. Adding the same document type twice is allowed, as the table allows it today
--    (custom documents are told apart by their label).
--    A NOT NULL column of loss_draft_documents with no default that this file does not fill would fail every add; the
--    apply refuses such a database up front (sql188_unexpected_required_column).
-- 2) EXECUTE on 1): REVOKE ALL FROM PUBLIC, and from anon, authenticated and service_role where those roles exist;
--    GRANT EXECUTE TO checksops (the API login), as SQL 184. The owner keeps its own.
--
-- Not changed: no table, column, constraint, index, trigger, policy, RLS setting or grant on a table (checksops still
-- has no INSERT on loss_draft_documents: adding goes only through 1)); no other function; no row is written by this
-- file. /data/write's update and delete of a loss draft document are not changed here; the API route that calls this
-- function and the website's switch to it are later, separate changes.
--
-- Refuses (55000):
--   sql188_prerequisite_missing         a relation, column, function (auth.uid(), aws_is_tenant_member(uuid)) or role
--                                       (checksops) it uses is missing;
--   sql188_definer_cannot_reach         the applying login does not own loss_draft_documents, loss_draft_tracking,
--                                       loss_draft_audit_log, check_intake_items, user_roles and
--                                       mortgage_handling_requests without FORCE ROW LEVEL SECURITY, and is not a
--                                       superuser or BYPASSRLS: a DEFINER filtered by RLS would find no loss draft;
--   sql188_unexpected_required_column   loss_draft_documents has a NOT NULL column with no default other than
--                                       loss_draft_id, document_type and document_label: every add would fail (23502);
--                                       the owner decides first.
-- Idempotent: CREATE OR REPLACE FUNCTION; REVOKE and GRANT leave the same state. A second run changes nothing.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.

DO $sql188_prerequisites$
DECLARE
  v_missing text[];
  v_unreachable text;
  v_unexpected text;
BEGIN
  SELECT array_agg(name ORDER BY name) INTO v_missing
  FROM (
    VALUES
      ('public.loss_draft_documents', pg_catalog.to_regclass('public.loss_draft_documents')::oid),
      ('public.loss_draft_tracking', pg_catalog.to_regclass('public.loss_draft_tracking')::oid),
      ('public.loss_draft_audit_log', pg_catalog.to_regclass('public.loss_draft_audit_log')::oid),
      ('public.check_intake_items', pg_catalog.to_regclass('public.check_intake_items')::oid),
      ('public.user_roles', pg_catalog.to_regclass('public.user_roles')::oid),
      ('public.mortgage_handling_requests', pg_catalog.to_regclass('public.mortgage_handling_requests')::oid),
      ('public.aws_is_tenant_member(uuid)', pg_catalog.to_regprocedure('public.aws_is_tenant_member(uuid)')::oid),
      ('auth.uid()', pg_catalog.to_regprocedure('auth.uid()')::oid),
      ('role checksops', (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'checksops'))
  ) AS req(name, obj)
  WHERE obj IS NULL;
  IF v_missing IS NULL THEN
    SELECT array_agg('column public.' || want.tbl || '.' || want.col ORDER BY want.tbl, want.col) INTO v_missing
    FROM (VALUES
      ('loss_draft_documents', 'id'), ('loss_draft_documents', 'loss_draft_id'),
      ('loss_draft_documents', 'document_type'), ('loss_draft_documents', 'document_label'),
      ('loss_draft_documents', 'is_required'), ('loss_draft_documents', 'is_submitted'),
      ('loss_draft_tracking', 'id'), ('loss_draft_tracking', 'check_intake_item_id'),
      ('loss_draft_audit_log', 'loss_draft_id'), ('loss_draft_audit_log', 'action'), ('loss_draft_audit_log', 'actor_id'),
      ('loss_draft_audit_log', 'new_values'), ('loss_draft_audit_log', 'notes'),
      ('check_intake_items', 'id'), ('check_intake_items', 'tenant_id'),
      ('user_roles', 'user_id'), ('user_roles', 'role'),
      ('mortgage_handling_requests', 'tenant_id'), ('mortgage_handling_requests', 'check_intake_item_id'),
      ('mortgage_handling_requests', 'status'), ('mortgage_handling_requests', 'assigned_employee_id')) AS want(tbl, col)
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
    RAISE EXCEPTION 'sql188_prerequisite_missing: SQL 188 needs the loss draft, check, role and Mortgage Desk schema, aws_is_tenant_member and auth.uid first; missing %',
      array_to_string(v_missing, ', ')
      USING ERRCODE = '55000';
  END IF;

  SELECT string_agg(t.oid::regclass::text, ', ' ORDER BY t.oid::regclass::text) INTO v_unreachable
  FROM pg_catalog.pg_class t
  JOIN pg_catalog.pg_roles me ON me.rolname = current_user
  WHERE t.oid IN (pg_catalog.to_regclass('public.loss_draft_documents'), pg_catalog.to_regclass('public.loss_draft_tracking'),
                  pg_catalog.to_regclass('public.loss_draft_audit_log'), pg_catalog.to_regclass('public.check_intake_items'),
                  pg_catalog.to_regclass('public.user_roles'), pg_catalog.to_regclass('public.mortgage_handling_requests'))
    AND NOT (me.rolsuper OR me.rolbypassrls
             OR (pg_catalog.pg_has_role(current_user, t.relowner, 'USAGE') AND NOT t.relforcerowsecurity));
  IF v_unreachable IS NOT NULL THEN
    RAISE EXCEPTION 'sql188_definer_cannot_reach: the login running SQL 188 must own % (without FORCE ROW LEVEL SECURITY), or be a superuser or BYPASSRLS',
      v_unreachable
      USING ERRCODE = '55000';
  END IF;

  -- Every NOT NULL column with no default must be one the function fills.
  SELECT string_agg(a.attname::text, ', ' ORDER BY a.attname) INTO v_unexpected
    FROM pg_catalog.pg_attribute a
   WHERE a.attrelid = 'public.loss_draft_documents'::regclass
     AND a.attnum > 0
     AND NOT a.attisdropped
     AND a.attnotnull
     AND NOT a.atthasdef
     AND a.attidentity = ''
     AND a.attgenerated = ''
     AND a.attname NOT IN ('loss_draft_id', 'document_type', 'document_label', 'is_required', 'is_submitted');
  IF v_unexpected IS NOT NULL THEN
    RAISE EXCEPTION 'sql188_unexpected_required_column: SQL 188 fills loss_draft_id, document_type, document_label, is_required and is_submitted; public.loss_draft_documents also requires %',
      v_unexpected
      USING ERRCODE = '55000';
  END IF;
END
$sql188_prerequisites$;

-- 1) A tenant member, or the mortgage agent working the check, adds a loss draft document ---------------------------
CREATE OR REPLACE FUNCTION public.aws_add_loss_draft_document(_loss_draft_id uuid, _document_type text, _document_label text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_draft_id uuid;
  v_check_id uuid;
  v_tenant_id uuid;
  v_allowed boolean := false;
  v_type text := btrim(COALESCE(_document_type, ''));
  v_label text := btrim(COALESCE(_document_label, ''));
  v_doc public.loss_draft_documents%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'not_authorized' USING ERRCODE = '42501';
  END IF;
  IF _loss_draft_id IS NULL THEN
    RAISE EXCEPTION 'loss_draft_not_found' USING ERRCODE = 'P0002';
  END IF;

  SELECT ld.id, ld.check_intake_item_id, ci.tenant_id
    INTO v_draft_id, v_check_id, v_tenant_id
    FROM public.loss_draft_tracking ld
    LEFT JOIN public.check_intake_items ci ON ci.id = ld.check_intake_item_id
   WHERE ld.id = _loss_draft_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'loss_draft_not_found' USING ERRCODE = 'P0002';
  END IF;

  -- b. A member of the check's tenant, or the mortgage agent on an open or assigned request for the check.
  IF v_tenant_id IS NOT NULL THEN
    v_allowed := COALESCE(public.aws_is_tenant_member(v_tenant_id), false);
  END IF;
  IF NOT v_allowed AND v_check_id IS NOT NULL THEN
    v_allowed := EXISTS (
        SELECT 1 FROM public.user_roles ur
         WHERE ur.user_id = v_uid AND lower(ur.role::text) = 'mortgage_agent')
      AND EXISTS (
        SELECT 1 FROM public.mortgage_handling_requests r
         WHERE r.check_intake_item_id = v_check_id
           AND (v_tenant_id IS NULL OR r.tenant_id = v_tenant_id)
           AND (lower(COALESCE(r.status::text, '')) IN ('requested', 'in_progress')
                OR r.assigned_employee_id = v_uid));
  END IF;
  IF NOT v_allowed THEN
    RAISE EXCEPTION 'loss_draft_not_found' USING ERRCODE = 'P0002';
  END IF;

  -- c. The fields.
  IF length(v_type) < 1 OR length(v_type) > 100 THEN
    RAISE EXCEPTION 'invalid_document_type' USING ERRCODE = '22023';
  END IF;
  IF length(v_label) < 1 OR length(v_label) > 200 THEN
    RAISE EXCEPTION 'invalid_document_label' USING ERRCODE = '22023';
  END IF;

  -- d. The document.
  INSERT INTO public.loss_draft_documents (loss_draft_id, document_type, document_label, is_required, is_submitted)
  VALUES (v_draft_id, v_type, v_label, false, false)
  RETURNING * INTO v_doc;

  -- e. The audit row.
  INSERT INTO public.loss_draft_audit_log (loss_draft_id, action, actor_id, new_values, notes)
  VALUES (
    v_draft_id, 'document_added', v_uid,
    jsonb_build_object('document_id', v_doc.id, 'document_type', v_type, 'document_label', v_label, 'source', 'sql188'),
    'Document added: ' || v_label);

  RETURN to_jsonb(v_doc);
END;
$$;

COMMENT ON FUNCTION public.aws_add_loss_draft_document(uuid, text, text) IS
  'SQL 188: a member of the loss draft''s check tenant, or a mortgage agent on an open or assigned request for the check, adds a (not required) document to the loss draft''s Docs list, with one loss_draft_audit_log row; returns the new row. checksops only.';

-- 2) EXECUTE -------------------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.aws_add_loss_draft_document(uuid, text, text) FROM PUBLIC;

DO $sql188_revoke$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = v_role) THEN
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.aws_add_loss_draft_document(uuid, text, text) FROM %I', v_role);
    END IF;
  END LOOP;
END
$sql188_revoke$;

GRANT EXECUTE ON FUNCTION public.aws_add_loss_draft_document(uuid, text, text) TO checksops;
