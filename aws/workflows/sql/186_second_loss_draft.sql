-- SQL 186: a check made out to two mortgage companies gets a 2nd loss draft, with its own Monitored / Not Monitored
-- choice and lender details, and the Mortgage Desk agent works each mortgage company on its own. AWS only: nothing
-- under supabase/migrations changes.
--
-- Why (owner 2026-12-07): "Users need to be able to add another mortgage to be handled by the mortgage agent. I uploaded
-- a check for Rossi and checked off that there are two mortgage companies, but only one is showing up for the mortgage
-- agent to contact. There needs to be an additional area for monitored or not monitored button to be clicked and to add
-- the mortgage information so the mortgage agent can see it and contact that mortgage department", then "Start the SQL
-- 186 setup PR".
--
-- Three things stop a 2nd mortgage company today:
--   a. public.idx_loss_draft_check_id (supabase/migrations/20260309012836_*.sql, carried by the database copy; no later
--      migration drops it) is UNIQUE on check_intake_item_id: one loss draft per check. A 2nd loss draft for the same
--      check is refused (23505), so the 2nd mortgage company has no Monitored / Not Monitored choice and no lender
--      details of its own;
--   b. the API creates a loss draft only with a servicer, loan number and notes (write-check-workflow.mjs
--      executeLossDraft insert); endorsement_order and predecessor_loss_draft_id (supabase migration 20260716192918),
--      which mark the 2nd of a pair, cannot be written by a tenant;
--   c. SQL 166's public.aws_mortgage_desk_set_monitoring(uuid, text) takes the first loss draft of the request's check
--      (ORDER BY id LIMIT 1): with two, the agent's Monitored / Not Monitored on the 2nd mortgage company's request
--      would change the 1st one's loss draft.
-- The Mortgage Desk already pairs two requests on one check (SQL 148: endorsement_order 1 and 2 of 2,
-- mortgage_handling_requests_one_open_per_check keyed on the order); this file gives loss drafts the same shape.
--
-- What this file does:
-- 1) public.idx_loss_draft_check_id is redefined, same name, keyed on the check AND the endorsement order:
--    UNIQUE (check_intake_item_id, COALESCE(endorsement_order, 1)) WHERE check_intake_item_id IS NOT NULL. A check still
--    has at most one loss draft for its 1st mortgage company (an unordered loss draft counts as the 1st, as before) and
--    now at most one for its 2nd. Gates (55000, nothing changed): an index of that name must be absent, the Supabase
--    definition or this file's own; no other valid unique index may key public.loss_draft_tracking on
--    check_intake_item_id alone (it would keep refusing the 2nd loss draft). When the index is absent, duplicates under
--    the new key are refused first (23505 sql186_duplicate_loss_drafts: <count>), so the CREATE cannot fail half way.
-- 2) public.aws_add_second_loss_draft(_first_loss_draft_id uuid, _mortgage_servicer text, _loan_number text)
--    RETURNS jsonb: new, plpgsql, VOLATILE, SECURITY DEFINER, SET search_path = public, pg_temp, owned by the applying
--    login (like SQL 184 it does not set row_security). The caller is auth.uid(), the application user the API sets
--    (request.app_user_id); the tenant always comes from the 1st loss draft's check, never from the caller. In the
--    function's one transaction:
--      a. auth.uid() is set, else 42501 not_authorized;
--      b. the 1st loss draft is locked FOR UPDATE; no such loss draft, a NULL id, a loss draft with no check, or a caller
--         who is not a member of the check's tenant (SQL 90's public.aws_is_tenant_member: a tenant_users row) is P0002
--         loss_draft_not_found: the answer never tells another tenant's member, a mortgage agent or the platform owner
--         that the loss draft exists;
--      c. the 2nd mortgage company's name, trimmed, is 1 to 200 characters (the API's limit for mortgage_servicer), else
--         22023 invalid_mortgage_servicer; the loan number, trimmed, is at most 80 characters (empty is NULL), else
--         22023 invalid_loan_number;
--      d. the 1st loss draft is a 1st: no predecessor_loss_draft_id and endorsement_order NULL or 1, else 22023
--         second_loss_draft_invalid: not the 1st;
--      e. every loss draft of the check is locked FOR UPDATE (in id order); any other than the 1st is 23505
--         second_loss_draft_exists: a check carries at most two mortgage companies, as on the Mortgage Desk (SQL 148);
--      f. the 1st is set to endorsement_order 1 where it is NULL (updated_at = now());
--      g. the 2nd loss draft is inserted (id gen_random_uuid()): the 1st's claim_id and check_intake_item_id, the name and loan number,
--         escrow_status 'pending_send', monitoring_type 'monitored' (the column's default; the tenant changes it with
--         the existing set_monitoring_type action), total_escrowed 0 and holdback_amount 0 (the check's amount is the
--         1st's, never counted twice), created_by the caller, endorsement_order 2, predecessor_loss_draft_id the 1st;
--      h. one loss_draft_audit_log row on the 2nd (action 'created', actor the caller, notes "Created loss draft for
--         <name> (2nd mortgage company on the check; sent after <1st name> returns the endorsed check)"), the shape
--         NewLossDraftDialog writes, and one check_audit_log row on the check (event_type 'second_loss_draft_added',
--         event_data {first_loss_draft_id, second_loss_draft_id, mortgage_servicer, source 'sql186'});
--      i. returns {ok: true, first_loss_draft_id, second_loss_draft_id, check_intake_item_id, claim_id,
--         mortgage_servicer, loan_number, first_order_set}.
--    Every refusal writes nothing. Not a replay no-op: a second call for the same check reads second_loss_draft_exists.
--    Lender contact details, the mortgage company link and the Monitored / Not Monitored choice of the 2nd are set
--    afterwards through the paths that already exist for any loss draft (/data/write loss_draft_tracking update,
--    loss_draft_action set_monitoring_type).
-- 3) SQL 166's public.aws_mortgage_desk_set_monitoring(uuid, text) is replaced with the same body, ACL and owner,
--    except that the request's loss draft is the one whose COALESCE(endorsement_order, 1) equals the request's
--    COALESCE(endorsement_order, 1): the 1st request (or an unordered one) works the 1st loss draft, the 2nd request
--    (SQL 148's 2 of 2) works the 2nd. A 2nd request on a check with no 2nd loss draft now reads
--    request_has_no_loss_draft instead of changing the 1st mortgage company's loss draft. Single-mortgage checks behave
--    exactly as before.
-- 4) EXECUTE on 2): REVOKE ALL FROM PUBLIC, and from anon, authenticated and service_role where those roles exist;
--    GRANT EXECUTE TO checksops (the API login). The owner keeps its own. 3) keeps SQL 166's grants, re-stated.
--
-- Not changed: no table, column, constraint, policy, RLS setting, table or column grant, trigger or existing row other
-- than the index in 1); no other function (SQL 122's gate, SQL 148's link, SQL 168's routing, SQL 183/185's return to
-- the agent keep their bodies). The API route, the loss draft screen's 2nd mortgage area, the check screens listing
-- both mortgage companies and the upload form saving both names are later, separate changes.
--
-- Refuses (55000):
--   sql186_prerequisite_missing   a relation, column, function (auth.uid(), aws_is_tenant_member(uuid), SQL 122's
--                                 aws_mortgage_desk_working_request(uuid, text[]), SQL 166's
--                                 aws_mortgage_desk_set_monitoring(uuid, text)) or role (checksops) it uses is missing;
--   sql186_definer_cannot_reach   the applying login does not own loss_draft_tracking, check_intake_items,
--                                 loss_draft_audit_log, check_audit_log, mortgage_handling_requests and check_messages
--                                 without FORCE ROW LEVEL SECURITY, and is not a superuser or BYPASSRLS;
--   sql186_unexpected_index       idx_loss_draft_check_id is neither the Supabase definition nor this file's;
--   sql186_other_per_check_unique another unique index keys loss_draft_tracking on check_intake_item_id alone;
--   sql186_index_not_created      the index is not this file's definition after the CREATE.
-- Idempotent: the index is left as it is when already this file's; CREATE OR REPLACE FUNCTION; REVOKE and GRANT leave
-- the same state. A second run changes nothing.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.

DO $sql186_prerequisites$
DECLARE
  v_missing text[];
  v_unreachable text;
BEGIN
  SELECT array_agg(name ORDER BY name) INTO v_missing
  FROM (
    VALUES
      ('public.loss_draft_tracking', pg_catalog.to_regclass('public.loss_draft_tracking')::oid),
      ('public.check_intake_items', pg_catalog.to_regclass('public.check_intake_items')::oid),
      ('public.loss_draft_audit_log', pg_catalog.to_regclass('public.loss_draft_audit_log')::oid),
      ('public.check_audit_log', pg_catalog.to_regclass('public.check_audit_log')::oid),
      ('public.mortgage_handling_requests', pg_catalog.to_regclass('public.mortgage_handling_requests')::oid),
      ('public.check_messages', pg_catalog.to_regclass('public.check_messages')::oid),
      ('public.aws_is_tenant_member(uuid)', pg_catalog.to_regprocedure('public.aws_is_tenant_member(uuid)')::oid),
      ('public.aws_mortgage_desk_working_request(uuid, text[])', pg_catalog.to_regprocedure('public.aws_mortgage_desk_working_request(uuid, text[])')::oid),
      ('public.aws_mortgage_desk_set_monitoring(uuid, text)', pg_catalog.to_regprocedure('public.aws_mortgage_desk_set_monitoring(uuid, text)')::oid),
      ('auth.uid()', pg_catalog.to_regprocedure('auth.uid()')::oid),
      ('role checksops', (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'checksops'))
  ) AS req(name, obj)
  WHERE obj IS NULL;
  IF v_missing IS NULL THEN
    SELECT array_agg('column public.' || want.tbl || '.' || want.col ORDER BY want.tbl, want.col) INTO v_missing
    FROM (VALUES
      ('loss_draft_tracking', 'id'), ('loss_draft_tracking', 'claim_id'), ('loss_draft_tracking', 'check_intake_item_id'),
      ('loss_draft_tracking', 'mortgage_servicer'), ('loss_draft_tracking', 'loan_number'),
      ('loss_draft_tracking', 'escrow_status'), ('loss_draft_tracking', 'monitoring_type'),
      ('loss_draft_tracking', 'total_escrowed'), ('loss_draft_tracking', 'draw_amount_requested'),
      ('loss_draft_tracking', 'draw_amount_released'), ('loss_draft_tracking', 'holdback_amount'),
      ('loss_draft_tracking', 'draw_stage'), ('loss_draft_tracking', 'created_by'), ('loss_draft_tracking', 'updated_at'),
      ('loss_draft_tracking', 'endorsement_order'), ('loss_draft_tracking', 'predecessor_loss_draft_id'),
      ('check_intake_items', 'id'), ('check_intake_items', 'tenant_id'),
      ('loss_draft_audit_log', 'loss_draft_id'), ('loss_draft_audit_log', 'action'),
      ('loss_draft_audit_log', 'actor_id'), ('loss_draft_audit_log', 'amount'),
      ('loss_draft_audit_log', 'notes'), ('loss_draft_audit_log', 'old_values'),
      ('loss_draft_audit_log', 'new_values'),
      ('check_audit_log', 'check_id'), ('check_audit_log', 'tenant_id'), ('check_audit_log', 'actor_id'),
      ('check_audit_log', 'event_type'), ('check_audit_log', 'event_description'), ('check_audit_log', 'event_data'),
      ('mortgage_handling_requests', 'id'), ('mortgage_handling_requests', 'check_intake_item_id'),
      ('mortgage_handling_requests', 'endorsement_order'),
      ('check_messages', 'id'), ('check_messages', 'check_id'), ('check_messages', 'sender_id'),
      ('check_messages', 'body'), ('check_messages', 'is_deleted'), ('check_messages', 'created_at')) AS want(tbl, col)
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
    RAISE EXCEPTION 'sql186_prerequisite_missing: SQL 186 needs the loss draft and two-mortgagee columns, the Mortgage Desk (SQL 122, SQL 166), aws_is_tenant_member and auth.uid first; missing %',
      array_to_string(v_missing, ', ')
      USING ERRCODE = '55000';
  END IF;

  SELECT string_agg(t.oid::regclass::text, ', ' ORDER BY t.oid::regclass::text) INTO v_unreachable
  FROM pg_catalog.pg_class t
  JOIN pg_catalog.pg_roles me ON me.rolname = current_user
  WHERE t.oid IN (pg_catalog.to_regclass('public.loss_draft_tracking'), pg_catalog.to_regclass('public.check_intake_items'),
                  pg_catalog.to_regclass('public.loss_draft_audit_log'), pg_catalog.to_regclass('public.check_audit_log'),
                  pg_catalog.to_regclass('public.mortgage_handling_requests'), pg_catalog.to_regclass('public.check_messages'))
    AND NOT (me.rolsuper OR me.rolbypassrls
             OR (pg_catalog.pg_has_role(current_user, t.relowner, 'USAGE') AND NOT t.relforcerowsecurity));
  IF v_unreachable IS NOT NULL THEN
    RAISE EXCEPTION 'sql186_definer_cannot_reach: the login running SQL 186 must own % (without FORCE ROW LEVEL SECURITY), or be a superuser or BYPASSRLS',
      v_unreachable
      USING ERRCODE = '55000';
  END IF;
END
$sql186_prerequisites$;

-- 1) One loss draft per check AND mortgage company order ---------------------------------------------------------------
DO $sql186_index$
DECLARE
  c_supabase constant text := 'CREATE UNIQUE INDEX idx_loss_draft_check_id ON public.loss_draft_tracking USING btree (check_intake_item_id) WHERE (check_intake_item_id IS NOT NULL)';
  c_sql186 constant text := 'CREATE UNIQUE INDEX idx_loss_draft_check_id ON public.loss_draft_tracking USING btree (check_intake_item_id, COALESCE(endorsement_order, 1)) WHERE (check_intake_item_id IS NOT NULL)';
  v_def text;
  v_other text;
  v_dupes integer;
BEGIN
  SELECT pg_catalog.pg_get_indexdef(i.indexrelid) INTO v_def
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relname = 'idx_loss_draft_check_id';
  IF v_def IS NOT NULL AND v_def <> c_supabase AND v_def <> c_sql186 THEN
    RAISE EXCEPTION 'sql186_unexpected_index: public.idx_loss_draft_check_id is neither the Supabase definition nor SQL 186''s'
      USING ERRCODE = '55000';
  END IF;

  SELECT string_agg(c.relname, ', ' ORDER BY c.relname) INTO v_other
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
   WHERE i.indrelid = pg_catalog.to_regclass('public.loss_draft_tracking')
     AND i.indisunique AND i.indisvalid
     AND i.indnkeyatts = 1
     AND i.indexprs IS NULL
     AND i.indkey[0] = (SELECT a.attnum FROM pg_catalog.pg_attribute a
                         WHERE a.attrelid = i.indrelid AND a.attname = 'check_intake_item_id' AND NOT a.attisdropped)
     AND c.relname <> 'idx_loss_draft_check_id';
  IF v_other IS NOT NULL THEN
    RAISE EXCEPTION 'sql186_other_per_check_unique: % would still refuse a 2nd loss draft', v_other
      USING ERRCODE = '55000';
  END IF;

  IF v_def = c_sql186 THEN
    RAISE NOTICE 'SQL 186: idx_loss_draft_check_id already keyed on the endorsement order';
    RETURN;
  END IF;

  IF v_def IS NULL THEN
    SELECT count(*)::int INTO v_dupes
      FROM (SELECT 1 FROM public.loss_draft_tracking ld
             WHERE ld.check_intake_item_id IS NOT NULL
             GROUP BY ld.check_intake_item_id, COALESCE(ld.endorsement_order, 1)
            HAVING count(*) > 1) d;
    IF v_dupes > 0 THEN
      RAISE EXCEPTION 'sql186_duplicate_loss_drafts: %', v_dupes
        USING ERRCODE = '23505';
    END IF;
  ELSE
    DROP INDEX public.idx_loss_draft_check_id;
  END IF;

  CREATE UNIQUE INDEX idx_loss_draft_check_id
    ON public.loss_draft_tracking (check_intake_item_id, (COALESCE(endorsement_order, 1)))
    WHERE check_intake_item_id IS NOT NULL;

  SELECT pg_catalog.pg_get_indexdef(i.indexrelid) INTO v_def
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relname = 'idx_loss_draft_check_id' AND i.indisvalid;
  IF v_def IS DISTINCT FROM c_sql186 THEN
    RAISE EXCEPTION 'sql186_index_not_created: public.idx_loss_draft_check_id is not SQL 186''s definition'
      USING ERRCODE = '55000';
  END IF;
END
$sql186_index$;

-- 2) A tenant member adds the check's 2nd mortgage company -------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.aws_add_second_loss_draft(_first_loss_draft_id uuid, _mortgage_servicer text, _loan_number text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_first public.loss_draft_tracking%ROWTYPE;
  v_tenant uuid;
  v_servicer text := btrim(COALESCE(_mortgage_servicer, ''));
  v_loan text := NULLIF(btrim(COALESCE(_loan_number, '')), '');
  v_other uuid;
  v_order_set boolean := false;
  v_second uuid;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'not_authorized' USING ERRCODE = '42501';
  END IF;
  IF _first_loss_draft_id IS NULL THEN
    RAISE EXCEPTION 'loss_draft_not_found' USING ERRCODE = 'P0002';
  END IF;

  SELECT * INTO v_first FROM public.loss_draft_tracking ld WHERE ld.id = _first_loss_draft_id FOR UPDATE;
  IF FOUND AND v_first.check_intake_item_id IS NOT NULL THEN
    SELECT c.tenant_id INTO v_tenant FROM public.check_intake_items c WHERE c.id = v_first.check_intake_item_id;
  END IF;
  IF v_tenant IS NULL OR NOT COALESCE(public.aws_is_tenant_member(v_tenant), false) THEN
    RAISE EXCEPTION 'loss_draft_not_found' USING ERRCODE = 'P0002';
  END IF;

  IF pg_catalog.char_length(v_servicer) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'invalid_mortgage_servicer' USING ERRCODE = '22023';
  END IF;
  IF v_loan IS NOT NULL AND pg_catalog.char_length(v_loan) > 80 THEN
    RAISE EXCEPTION 'invalid_loan_number' USING ERRCODE = '22023';
  END IF;
  IF v_first.predecessor_loss_draft_id IS NOT NULL OR COALESCE(v_first.endorsement_order, 1) <> 1 THEN
    RAISE EXCEPTION 'second_loss_draft_invalid: not the 1st' USING ERRCODE = '22023';
  END IF;

  -- e. At most two mortgage companies per check.
  PERFORM 1 FROM public.loss_draft_tracking ld
   WHERE ld.check_intake_item_id = v_first.check_intake_item_id
   ORDER BY ld.id
   FOR UPDATE;
  SELECT ld.id INTO v_other
    FROM public.loss_draft_tracking ld
   WHERE ld.check_intake_item_id = v_first.check_intake_item_id
     AND ld.id <> v_first.id
   ORDER BY ld.id
   LIMIT 1;
  IF v_other IS NOT NULL THEN
    RAISE EXCEPTION 'second_loss_draft_exists' USING ERRCODE = '23505';
  END IF;

  -- f. The 1st is the 1st.
  IF v_first.endorsement_order IS NULL THEN
    UPDATE public.loss_draft_tracking ld
       SET endorsement_order = 1,
           updated_at = now()
     WHERE ld.id = v_first.id;
    v_order_set := true;
  END IF;

  -- g. The 2nd.
  INSERT INTO public.loss_draft_tracking (
    id, claim_id, check_intake_item_id, mortgage_servicer, loan_number, escrow_status, monitoring_type,
    total_escrowed, holdback_amount, created_by, endorsement_order, predecessor_loss_draft_id
  ) VALUES (
    pg_catalog.gen_random_uuid(), v_first.claim_id, v_first.check_intake_item_id, v_servicer, v_loan, 'pending_send', 'monitored',
    0, 0, v_uid, 2, v_first.id
  )
  RETURNING id INTO v_second;

  -- h. The audit rows.
  INSERT INTO public.loss_draft_audit_log (loss_draft_id, action, actor_id, amount, notes, old_values, new_values)
  VALUES (v_second, 'created', v_uid, NULL,
          'Created loss draft for ' || v_servicer || ' (2nd mortgage company on the check; sent after '
            || COALESCE(NULLIF(btrim(v_first.mortgage_servicer), ''), 'the 1st mortgage company')
            || ' returns the endorsed check)',
          NULL, NULL);
  INSERT INTO public.check_audit_log (check_id, tenant_id, actor_id, event_type, event_description, event_data)
  VALUES (v_first.check_intake_item_id, v_tenant, v_uid, 'second_loss_draft_added',
          '2nd mortgage company added: ' || v_servicer,
          jsonb_build_object('first_loss_draft_id', v_first.id, 'second_loss_draft_id', v_second,
                             'mortgage_servicer', v_servicer, 'source', 'sql186'));

  RETURN jsonb_build_object(
    'ok', true,
    'first_loss_draft_id', v_first.id,
    'second_loss_draft_id', v_second,
    'check_intake_item_id', v_first.check_intake_item_id,
    'claim_id', v_first.claim_id,
    'mortgage_servicer', v_servicer,
    'loan_number', v_loan,
    'first_order_set', v_order_set
  );
END;
$$;

COMMENT ON FUNCTION public.aws_add_second_loss_draft(uuid, text, text) IS
  'SQL 186: a member of the check''s tenant adds the check''s 2nd mortgage company: a 2nd loss draft (endorsement order 2, predecessor the 1st) with its own monitoring and lender details; the 1st is marked order 1. checksops only.';

REVOKE ALL ON FUNCTION public.aws_add_second_loss_draft(uuid, text, text) FROM PUBLIC;

DO $sql186_revoke$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = v_role) THEN
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.aws_add_second_loss_draft(uuid, text, text) FROM %I', v_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.aws_mortgage_desk_set_monitoring(uuid, text) FROM %I', v_role);
    END IF;
  END LOOP;
END
$sql186_revoke$;

GRANT EXECUTE ON FUNCTION public.aws_add_second_loss_draft(uuid, text, text) TO checksops;

-- 3) SQL 166's Desk monitoring switch, matched to the request's mortgage company -------------------------------------
CREATE OR REPLACE FUNCTION public.aws_mortgage_desk_set_monitoring(_request_id uuid, _monitoring_type text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_req public.mortgage_handling_requests%ROWTYPE;
  v_ld public.loss_draft_tracking%ROWTYPE;
  v_type text := lower(btrim(COALESCE(_monitoring_type, '')));
  v_previous text;
  v_recorded boolean;
  v_old jsonb;
  v_new jsonb;
  v_body text;
  v_message_id uuid;
BEGIN
  v_req := public.aws_mortgage_desk_working_request(_request_id, ARRAY['in_progress']);
  IF v_type NOT IN ('monitored', 'not_monitored') THEN
    RAISE EXCEPTION 'invalid_monitoring_type' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_ld
    FROM public.loss_draft_tracking ld
   WHERE ld.check_intake_item_id = v_req.check_intake_item_id
     AND COALESCE(ld.endorsement_order, 1) = COALESCE(v_req.endorsement_order, 1)
   ORDER BY ld.id
   LIMIT 1
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'request_has_no_loss_draft' USING ERRCODE = '22023';
  END IF;
  IF v_ld.escrow_status IN ('endorsing', 'final_release_complete') THEN
    RAISE EXCEPTION 'loss_draft_closed' USING ERRCODE = '42501';
  END IF;

  v_previous := COALESCE(v_ld.monitoring_type, 'monitored');
  v_recorded := COALESCE(v_ld.total_escrowed, 0) > 0
             OR COALESCE(v_ld.draw_amount_requested, 0) > 0
             OR COALESCE(v_ld.draw_amount_released, 0) > 0
             OR COALESCE(v_ld.holdback_amount, 0) > 0
             OR COALESCE(v_ld.draw_stage, 0) > 0
             OR COALESCE(v_ld.escrow_status, '') IN ('escrowed', 'first_draw_requested', 'partial_release');

  IF v_previous = v_type THEN
    RETURN jsonb_build_object(
      'ok', true,
      'changed', false,
      'monitoring_type', v_type,
      'request_id', v_req.id,
      'loss_draft_id', v_ld.id,
      'escrow_or_draws_recorded', v_recorded
    );
  END IF;

  v_old := jsonb_build_object(
    'escrow_status', v_ld.escrow_status,
    'monitoring_type', v_ld.monitoring_type,
    'total_escrowed', v_ld.total_escrowed::text,
    'draw_amount_released', v_ld.draw_amount_released::text,
    'holdback_amount', v_ld.holdback_amount::text
  );
  UPDATE public.loss_draft_tracking ld
     SET monitoring_type = v_type,
         updated_at = now()
   WHERE ld.id = v_ld.id
  RETURNING jsonb_build_object(
    'escrow_status', ld.escrow_status,
    'monitoring_type', ld.monitoring_type,
    'total_escrowed', ld.total_escrowed::text,
    'draw_amount_released', ld.draw_amount_released::text,
    'holdback_amount', ld.holdback_amount::text
  ) INTO v_new;

  v_body := CASE v_type
    WHEN 'not_monitored' THEN 'ChecksOps Mortgage Desk changed this loss draft to Not Monitored.'
    ELSE 'ChecksOps Mortgage Desk changed this loss draft to Monitored.'
  END;

  INSERT INTO public.loss_draft_audit_log (loss_draft_id, action, actor_id, amount, notes, old_values, new_values)
  VALUES (v_ld.id, 'set_monitoring_type', auth.uid(), NULL, v_body, v_old, v_new);

  INSERT INTO public.check_messages (check_id, sender_id, body, is_deleted, created_at)
  VALUES (v_req.check_intake_item_id, auth.uid(), v_body, false, clock_timestamp())
  RETURNING id INTO v_message_id;

  RETURN jsonb_build_object(
    'ok', true,
    'changed', true,
    'monitoring_type', v_type,
    'previous_monitoring_type', v_previous,
    'request_id', v_req.id,
    'loss_draft_id', v_ld.id,
    'message_id', v_message_id,
    'escrow_or_draws_recorded', v_recorded
  );
END;
$$;

REVOKE ALL ON FUNCTION public.aws_mortgage_desk_set_monitoring(uuid, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.aws_mortgage_desk_set_monitoring(uuid, text) TO checksops;
