-- SQL 184: a tenant member deletes a cash job, any cash job, with everything recorded against it. AWS only: nothing
-- under supabase/migrations changes.
--
-- Why (owner 2026-12-06): "Users should be able to delete any cash jobs." and "new database change (SQL 184), plus
-- the server change and a Delete button with a confirm step".
--
-- Today the only delete is /data/write's executeCashJobs op 'delete' (write-app-metadata.mjs), a bare
-- DELETE FROM public.cash_jobs as checksops under RLS. It fails for any job that has a payment, a line item, an
-- attachment or a linked check: cash_job_payments, cash_job_line_items and cash_job_attachments reference
-- cash_jobs(id) with NO ACTION (their Supabase foreign keys), and so does check_intake_items.cash_job_id
-- (supabase/migrations/20260522142101_*.sql). checksops holds no DELETE on cash_job_payments (a financial table, SQL
-- 121), so the API cannot remove the payments itself. Only job_expenses (SQL 173) cascades.
--
-- What this file does:
-- 1) public.aws_delete_cash_job(_cash_job_id uuid) RETURNS jsonb (plpgsql, VOLATILE, SECURITY DEFINER, SET search_path
--    = public, pg_temp, owned by the applying login; like SQL 183 it does not set row_security). The caller is
--    auth.uid(), the application user the API sets (request.app_user_id), as in SQL 183; the tenant always comes from
--    the job row, never from the caller. In the function's one transaction:
--      a. auth.uid() is set, else 42501 not_authorized;
--      b. the job row is locked FOR UPDATE; no such job, or the caller is not a member of its tenant (SQL 90's
--         public.aws_is_tenant_member(tenant_id): a tenant_users row, every member the same rights), is P0002
--         cash_job_not_found: the answer never tells another tenant's member, a partner or the platform owner that
--         the job exists. Any member may delete any of the tenant's cash jobs, whatever its status or payments;
--      c. the job's checks (check_intake_items.cash_job_id = the job) are locked FOR UPDATE and UNLINKED, never
--         deleted: cash_job_id set to NULL; check_source and cash_job_payment_class are kept, so the check keeps
--         reading as a cash-customer check (not insurance income in ClaimCashFlowCard), its images, deposit, Check
--         Alt and audit history stay. One check_audit_log row per check, event_type 'cash_job_unlinked' (SQL 167's
--         check_audit_log columns). With cash_job_id NULL, sync_cash_job_check_payment() (deposited) and SQL 121's
--         aws_record_cash_job_checkalt_payment() (Check Alt approved / rejected) skip the check from then on, so a
--         later deposit of an unlinked check records no payment against anything;
--      d. the job's cash_job_payments rows are deleted. Each is kept in the audit row (e.) with its id, amount,
--         payment_date, payment_method, reference_number, payee_name and stakeholder_account_id, so the financial
--         record survives the delete. The Tax & 1099 tab (TaxSummary.tsx reads cash_job_payments) and the job
--         totals stop counting them: the consequence the owner was told;
--      e. the job's cash_job_line_items and cash_job_attachments rows are deleted; the attachments' file_path values
--         (S3 object keys) are returned so the API can delete the objects (this file cannot reach S3). job_expenses
--         rows (SQL 173, ON DELETE CASCADE), when that table exists, go with the job as SQL 173 designed; their
--         receipt_path values are returned the same way;
--      f. one public.audit_logs row (the API's generic audit table: platform-announcements.mjs,
--         tenant-email-domain.mjs, write-check-workflow.mjs insert the same columns): user_id the caller, action
--         'cash_job_deleted', record_type 'cash_job', record_id the job id, old_values the job row, new_values NULL,
--         metadata {tenant_id, job_name, customer_name, payments [...], deleted_payments, deleted_payments_total,
--         deleted_line_items, deleted_attachments, attachment_keys, deleted_expenses, expense_receipt_paths,
--         unlinked_check_ids, source 'sql184'};
--      g. the job row is deleted;
--      h. returns {ok: true, cash_job_id, tenant_id, job_name, deleted_payments, deleted_payments_total,
--         deleted_line_items, deleted_attachments, deleted_expenses, unlinked_checks, unlinked_check_ids,
--         attachment_keys, expense_receipt_paths, audit_log_id}.
--    Every refusal writes nothing. Not a replay no-op: a second call for the same job reads cash_job_not_found.
--    A foreign key to cash_jobs that this file does not know would make the final DELETE fail (23503) and roll the
--    whole call back; the apply refuses such a database up front (sql184_unexpected_reference).
-- 2) EXECUTE on 1): REVOKE ALL FROM PUBLIC, and from anon, authenticated and service_role where those roles exist;
--    GRANT EXECUTE TO checksops (the API login), as SQL 183. The owner keeps its own.
--
-- Not changed: no table, column, constraint, index, trigger, policy, RLS setting or grant; no other function
-- (sync_cash_job_total_paid, sync_cash_job_status, sync_cash_job_check_payment, SQL 121's Check Alt trigger keep their
-- bodies; the payment DELETEs fire them unchanged while the job still exists); no row is written by this file.
-- /data/write's bare cash job delete is not changed here; the API route that calls this function, the S3 clean-up and
-- the website's Delete button with its confirm step are later, separate changes.
--
-- Refuses (55000):
--   sql184_prerequisite_missing   a relation, column, function (auth.uid(), aws_is_tenant_member(uuid)) or role
--                                 (checksops) it uses is missing;
--   sql184_definer_cannot_reach   the applying login does not own cash_jobs, cash_job_payments, cash_job_line_items,
--                                 cash_job_attachments, check_intake_items, audit_logs, check_audit_log (and
--                                 job_expenses when present) without FORCE ROW LEVEL SECURITY, and is not a superuser
--                                 or BYPASSRLS: a DEFINER filtered by RLS would find no job;
--   sql184_unexpected_reference   a foreign key references cash_jobs, cash_job_payments, cash_job_line_items or
--                                 cash_job_attachments other than: the three child tables and check_intake_items to
--                                 cash_jobs, and job_expenses to cash_jobs ON DELETE CASCADE. Such a row would block
--                                 or be silently removed by the delete: the owner decides first.
-- Idempotent: CREATE OR REPLACE FUNCTION; REVOKE and GRANT leave the same state. A second run changes nothing.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.

DO $sql184_prerequisites$
DECLARE
  v_missing text[];
  v_unreachable text;
  v_unexpected text;
BEGIN
  SELECT array_agg(name ORDER BY name) INTO v_missing
  FROM (
    VALUES
      ('public.cash_jobs', pg_catalog.to_regclass('public.cash_jobs')::oid),
      ('public.cash_job_payments', pg_catalog.to_regclass('public.cash_job_payments')::oid),
      ('public.cash_job_line_items', pg_catalog.to_regclass('public.cash_job_line_items')::oid),
      ('public.cash_job_attachments', pg_catalog.to_regclass('public.cash_job_attachments')::oid),
      ('public.check_intake_items', pg_catalog.to_regclass('public.check_intake_items')::oid),
      ('public.audit_logs', pg_catalog.to_regclass('public.audit_logs')::oid),
      ('public.check_audit_log', pg_catalog.to_regclass('public.check_audit_log')::oid),
      ('public.aws_is_tenant_member(uuid)', pg_catalog.to_regprocedure('public.aws_is_tenant_member(uuid)')::oid),
      ('auth.uid()', pg_catalog.to_regprocedure('auth.uid()')::oid),
      ('role checksops', (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'checksops'))
  ) AS req(name, obj)
  WHERE obj IS NULL;
  IF v_missing IS NULL THEN
    SELECT array_agg('column public.' || want.tbl || '.' || want.col ORDER BY want.tbl, want.col) INTO v_missing
    FROM (VALUES
      ('cash_jobs', 'id'), ('cash_jobs', 'tenant_id'), ('cash_jobs', 'job_name'), ('cash_jobs', 'customer_name'),
      ('cash_job_payments', 'id'), ('cash_job_payments', 'cash_job_id'), ('cash_job_payments', 'amount'),
      ('cash_job_payments', 'payment_date'), ('cash_job_payments', 'payment_method'),
      ('cash_job_payments', 'reference_number'), ('cash_job_payments', 'payee_name'),
      ('cash_job_payments', 'stakeholder_account_id'),
      ('cash_job_line_items', 'id'), ('cash_job_line_items', 'cash_job_id'),
      ('cash_job_attachments', 'id'), ('cash_job_attachments', 'cash_job_id'), ('cash_job_attachments', 'file_path'),
      ('check_intake_items', 'id'), ('check_intake_items', 'tenant_id'), ('check_intake_items', 'cash_job_id'),
      ('audit_logs', 'id'), ('audit_logs', 'user_id'), ('audit_logs', 'action'), ('audit_logs', 'record_type'),
      ('audit_logs', 'record_id'), ('audit_logs', 'old_values'), ('audit_logs', 'new_values'),
      ('audit_logs', 'metadata'),
      ('check_audit_log', 'check_id'), ('check_audit_log', 'tenant_id'), ('check_audit_log', 'actor_id'),
      ('check_audit_log', 'event_type'), ('check_audit_log', 'event_description'),
      ('check_audit_log', 'event_data')) AS want(tbl, col)
    -- pg_attribute, not information_schema.columns: the latter lists only the columns the applying login holds a
    -- privilege on.
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = pg_catalog.to_regclass('public.' || want.tbl)
         AND a.attname = want.col
         AND a.attnum > 0
         AND NOT a.attisdropped);
  END IF;
  IF v_missing IS NULL AND pg_catalog.to_regclass('public.job_expenses') IS NOT NULL THEN
    SELECT array_agg('column public.job_expenses.' || want.col ORDER BY want.col) INTO v_missing
    FROM (VALUES ('cash_job_id'), ('receipt_path')) AS want(col)
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = 'public.job_expenses'::regclass AND a.attname = want.col AND a.attnum > 0 AND NOT a.attisdropped);
  END IF;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'sql184_prerequisite_missing: SQL 184 needs the cash job, check and audit schema, aws_is_tenant_member and auth.uid first; missing %',
      array_to_string(v_missing, ', ')
      USING ERRCODE = '55000';
  END IF;

  SELECT string_agg(t.oid::regclass::text, ', ' ORDER BY t.oid::regclass::text) INTO v_unreachable
  FROM pg_catalog.pg_class t
  JOIN pg_catalog.pg_roles me ON me.rolname = current_user
  WHERE t.oid IN (pg_catalog.to_regclass('public.cash_jobs'), pg_catalog.to_regclass('public.cash_job_payments'),
                  pg_catalog.to_regclass('public.cash_job_line_items'), pg_catalog.to_regclass('public.cash_job_attachments'),
                  pg_catalog.to_regclass('public.check_intake_items'), pg_catalog.to_regclass('public.audit_logs'),
                  pg_catalog.to_regclass('public.check_audit_log'), pg_catalog.to_regclass('public.job_expenses'))
    AND NOT (me.rolsuper OR me.rolbypassrls
             OR (pg_catalog.pg_has_role(current_user, t.relowner, 'USAGE') AND NOT t.relforcerowsecurity));
  IF v_unreachable IS NOT NULL THEN
    RAISE EXCEPTION 'sql184_definer_cannot_reach: the login running SQL 184 must own % (without FORCE ROW LEVEL SECURITY), or be a superuser or BYPASSRLS',
      v_unreachable
      USING ERRCODE = '55000';
  END IF;

  -- Every foreign key into the job's tables must be one this file handles.
  SELECT string_agg(c.conrelid::regclass::text || '.' || c.conname || ' -> ' || c.confrelid::regclass::text, ', '
                    ORDER BY c.conrelid::regclass::text, c.conname) INTO v_unexpected
    FROM pg_catalog.pg_constraint c
   WHERE c.contype = 'f'
     AND c.confrelid IN (pg_catalog.to_regclass('public.cash_jobs'), pg_catalog.to_regclass('public.cash_job_payments'),
                         pg_catalog.to_regclass('public.cash_job_line_items'), pg_catalog.to_regclass('public.cash_job_attachments'))
     AND NOT (
       c.confrelid = 'public.cash_jobs'::regclass
       AND (c.conrelid IN ('public.cash_job_payments'::regclass, 'public.cash_job_line_items'::regclass,
                           'public.cash_job_attachments'::regclass, 'public.check_intake_items'::regclass)
            OR (c.conrelid = pg_catalog.to_regclass('public.job_expenses') AND c.confdeltype = 'c'))
       AND c.conkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a
                              WHERE a.attrelid = c.conrelid AND a.attname = 'cash_job_id' AND NOT a.attisdropped)]::smallint[]);
  IF v_unexpected IS NOT NULL THEN
    RAISE EXCEPTION 'sql184_unexpected_reference: SQL 184 deletes a cash job with its payments, line items and attachments, unlinks its checks and lets job_expenses cascade; it does not know %',
      v_unexpected
      USING ERRCODE = '55000';
  END IF;
END
$sql184_prerequisites$;

-- 1) A tenant member deletes a cash job ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.aws_delete_cash_job(_cash_job_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_job public.cash_jobs%ROWTYPE;
  v_check_ids uuid[];
  v_payments jsonb;
  v_payment_count integer;
  v_payment_total numeric;
  v_line_items integer;
  v_attachment_keys text[];
  v_attachments integer;
  v_expense_paths text[] := ARRAY[]::text[];
  v_expenses integer := 0;
  v_audit_id uuid;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'not_authorized' USING ERRCODE = '42501';
  END IF;
  IF _cash_job_id IS NULL THEN
    RAISE EXCEPTION 'cash_job_not_found' USING ERRCODE = 'P0002';
  END IF;

  SELECT * INTO v_job FROM public.cash_jobs j WHERE j.id = _cash_job_id FOR UPDATE;
  IF NOT FOUND OR NOT COALESCE(public.aws_is_tenant_member(v_job.tenant_id), false) THEN
    RAISE EXCEPTION 'cash_job_not_found' USING ERRCODE = 'P0002';
  END IF;

  -- c. Checks are kept, unlinked.
  WITH locked AS (
    SELECT c.id FROM public.check_intake_items c WHERE c.cash_job_id = v_job.id ORDER BY c.id FOR UPDATE
  ), unlinked AS (
    UPDATE public.check_intake_items c SET cash_job_id = NULL
      FROM locked WHERE c.id = locked.id
    RETURNING c.id, c.tenant_id
  ), audited AS (
    INSERT INTO public.check_audit_log (check_id, tenant_id, actor_id, event_type, event_description, event_data)
    SELECT u.id, u.tenant_id, v_uid, 'cash_job_unlinked',
           'Cash job deleted: check unlinked from job ' || COALESCE(v_job.job_name, v_job.id::text),
           jsonb_build_object('cash_job_id', v_job.id, 'job_name', v_job.job_name, 'source', 'sql184')
      FROM unlinked u
    RETURNING check_id
  )
  SELECT COALESCE(array_agg(a.check_id ORDER BY a.check_id), ARRAY[]::uuid[]) INTO v_check_ids FROM audited a;

  -- d. Payments, kept in the audit row.
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'id', p.id, 'amount', p.amount, 'payment_date', p.payment_date, 'payment_method', p.payment_method,
           'reference_number', p.reference_number, 'payee_name', p.payee_name,
           'stakeholder_account_id', p.stakeholder_account_id) ORDER BY p.payment_date, p.id), '[]'::jsonb),
         count(*)::integer, COALESCE(sum(p.amount), 0)
    INTO v_payments, v_payment_count, v_payment_total
    FROM public.cash_job_payments p WHERE p.cash_job_id = v_job.id;
  DELETE FROM public.cash_job_payments p WHERE p.cash_job_id = v_job.id;

  -- e. Line items, attachments (their S3 keys returned), and job_expenses' receipts (the rows cascade).
  DELETE FROM public.cash_job_line_items li WHERE li.cash_job_id = v_job.id;
  GET DIAGNOSTICS v_line_items = ROW_COUNT;

  WITH gone AS (
    DELETE FROM public.cash_job_attachments a WHERE a.cash_job_id = v_job.id RETURNING a.file_path
  )
  SELECT COALESCE(array_agg(g.file_path ORDER BY g.file_path) FILTER (WHERE g.file_path IS NOT NULL), ARRAY[]::text[]),
         count(*)::integer
    INTO v_attachment_keys, v_attachments FROM gone g;

  IF pg_catalog.to_regclass('public.job_expenses') IS NOT NULL THEN
    EXECUTE 'SELECT COALESCE(array_agg(e.receipt_path ORDER BY e.receipt_path) FILTER (WHERE e.receipt_path IS NOT NULL), ARRAY[]::text[]),
                    count(*)::integer
               FROM public.job_expenses e WHERE e.cash_job_id = $1'
      INTO v_expense_paths, v_expenses
      USING v_job.id;
  END IF;

  -- f. The audit row.
  INSERT INTO public.audit_logs (user_id, action, record_type, record_id, old_values, new_values, metadata)
  VALUES (
    v_uid, 'cash_job_deleted', 'cash_job', v_job.id::text, to_jsonb(v_job), NULL,
    jsonb_build_object(
      'tenant_id', v_job.tenant_id,
      'job_name', v_job.job_name,
      'customer_name', v_job.customer_name,
      'payments', v_payments,
      'deleted_payments', v_payment_count,
      'deleted_payments_total', v_payment_total,
      'deleted_line_items', v_line_items,
      'deleted_attachments', v_attachments,
      'attachment_keys', to_jsonb(v_attachment_keys),
      'deleted_expenses', v_expenses,
      'expense_receipt_paths', to_jsonb(v_expense_paths),
      'unlinked_check_ids', to_jsonb(v_check_ids),
      'source', 'sql184'))
  RETURNING id INTO v_audit_id;

  -- g. The job (job_expenses cascade).
  DELETE FROM public.cash_jobs j WHERE j.id = v_job.id;

  RETURN jsonb_build_object(
    'ok', true,
    'cash_job_id', v_job.id,
    'tenant_id', v_job.tenant_id,
    'job_name', v_job.job_name,
    'deleted_payments', v_payment_count,
    'deleted_payments_total', v_payment_total,
    'deleted_line_items', v_line_items,
    'deleted_attachments', v_attachments,
    'deleted_expenses', v_expenses,
    'unlinked_checks', COALESCE(array_length(v_check_ids, 1), 0),
    'unlinked_check_ids', to_jsonb(v_check_ids),
    'attachment_keys', to_jsonb(v_attachment_keys),
    'expense_receipt_paths', to_jsonb(v_expense_paths),
    'audit_log_id', v_audit_id
  );
END;
$$;

COMMENT ON FUNCTION public.aws_delete_cash_job(uuid) IS
  'SQL 184: a member of the job''s tenant deletes a cash job: its checks are kept and unlinked, its payments, line items and attachments are deleted (kept in one audit_logs row), job_expenses cascade; returns the S3 keys to remove. checksops only.';

-- 2) EXECUTE -------------------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.aws_delete_cash_job(uuid) FROM PUBLIC;

DO $sql184_revoke$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = v_role) THEN
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.aws_delete_cash_job(uuid) FROM %I', v_role);
    END IF;
  END LOOP;
END
$sql184_revoke$;

GRANT EXECUTE ON FUNCTION public.aws_delete_cash_job(uuid) TO checksops;
