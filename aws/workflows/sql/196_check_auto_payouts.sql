-- SQL 196: automatic stakeholder payouts for one check, the database side. AWS only: nothing under supabase/migrations
-- changes.
--
-- Why (2026-12-15): once a check's deposit has cleared, a scheduled job with no signed-in user is to send each
-- stakeholder the share set on the check (SQL 194: check_stakeholders.fee_type, fee_percent, fee_amount), without
-- anyone pressing Send. Today every send needs the signed-in member's own fresh authenticator code
-- (aws/functions/api/providers/production/moov-fund-authz.mjs loadSessionFundStepUp reads public.financial_stepup_log,
-- which SQL 97 lets only the server write and SQL 106 makes append-only). A job cannot enter a code, so a member turns
-- automatic payout on for one check, once, with a code they have just entered; the shares as they stand at that moment
-- are recorded with it, and that record is what later authorizes the job. Decisions this file carries: the payout goes
-- out as soon as the deposit is cleared (no waiting days); no dollar limit; the companies the job runs for come from
-- the job's input, never from this file; a check is paid at most once; a share or check amount that changed after the
-- turn-on stops the payout until someone turns it on again; only a check in the Deposited stage is paid (never one
-- that is returned, funds_released or disbursed_externally); and only a check nothing has been sent from: any
-- public.payment_transfers row for the check that is not failed or canceled stops it. This file adds only where that
-- is kept and the functions that read and move it. It adds no job and no schedule, it sends no money, and it changes no
-- existing function, table, policy, grant, trigger or row.
--
-- Final states, plainly: 'claimed' and 'failed' are final in this file. A row the job claimed and never finished (a
-- crash between the claim and the send) stays 'claimed'; a row the job finished as 'failed' stays 'failed'; so do
-- 'paid' and 'partial'. None of them can be turned on again and none is ever returned by the claim again. Releasing a
-- stuck 'claimed' row or retrying a 'failed' one would be a later migration, not this one.
--
-- What this file does:
-- 1) A new table public.check_auto_payouts, at most one row per check:
--      check_id uuid PRIMARY KEY REFERENCES public.check_intake_items(id) ON DELETE CASCADE; tenant_id uuid NOT NULL
--      REFERENCES public.tenants(id) ON DELETE CASCADE (the check's company); enabled boolean NOT NULL; enabled_by uuid,
--      enabled_at timestamptz and stepup_log_id uuid REFERENCES public.financial_stepup_log(id) (who turned it on, when,
--      and the step-up row that authorized it; kept after a later turn-off as the record of the last turn-on);
--      snapshot jsonb (the shares at the turn-on, see 2a); status text NOT NULL DEFAULT 'off', one of off, armed,
--      claimed, paid, partial, failed, over_allocated, stale; send_key uuid (the job's idempotency key, set once when
--      the row is claimed and never regenerated); claimed_at, finished_at timestamptz; last_error text;
--      created_at, updated_at timestamptz NOT NULL DEFAULT now().
--      CHECK check_auto_payouts_status_check: the eight statuses. CHECK check_auto_payouts_enabled_authorized: an
--      enabled row always names who, when, the step-up row and the snapshot. CHECK check_auto_payouts_armed_enabled: an
--      armed row is enabled.
--    One index (tenant_id, status), for the job's claim.
--    ROW LEVEL SECURITY on. One SELECT policy, aws_select_check_auto_payouts, TO authenticated, the tenant-scoped SELECT
--    policy of aws/rls/sql/12_final_select_policies.sql as SQL 173 and SQL 195 use it (aws_is_cross_tenant_reader() OR
--    aws_can_access_tenant(tenant_id): the company's members and the platform owner). No INSERT, UPDATE or DELETE
--    policy. Grants: every non-owner grant revoked (the database's default privileges for a new table included, as
--    SQL 141, SQL 173 and SQL 195), then SELECT only to checksops and authenticated. Every write goes through the
--    functions below.
-- 2) Five new functions (SECURITY DEFINER, search_path = public, row_security = off, owned by the applying login like
--    the other aws/workflows/sql DEFINER functions). Nothing existing is replaced.
--      a) public.aws_check_auto_payout_shares(p_check_id uuid) RETURNS jsonb (sql, STABLE; EXECUTE for the owner only):
--         the check's shares as they stand now:
--           {check_amount_cents, total_cents, stakeholders: [{check_stakeholder_id, stakeholder_account_id,
--            partner_tenant_id, cents}, ...]} with one entry per check_stakeholders row of the check, ordered by id.
--         cents is what the browser pre-fills (src/lib/payments/stakeholderFeeMath.ts feePayoutDollars), computed
--         with the same double-precision operations in the same order: a percent fee is
--         Math.round((percent / 100) * check amount * 100) when both are above 0, a flat fee is
--         Math.round(amount * 100) when it is above 0, anything else is 0. The operands are cast to float8 (IEEE 754
--         double, as a JavaScript number; a numeric converts to the nearest double exactly as JavaScript parses the
--         same decimal text). Math.round rounds a half up; PostgreSQL's round(float8) rounds a half to even, so the
--         rounding is written out: floor(x), plus 1 when x - floor(x) >= 0.5 (both exact in doubles for x >= 0).
--         aws/tests/sql196-check-auto-payouts-pg.test.mjs compares this function with the TypeScript one case by
--         case. check_amount_cents is round(check_intake_items.amount x 100) in numeric, null when the check has no
--         amount. The snapshot is this value, and "still matches" below means this value is equal to the snapshot.
--      b) public.aws_set_check_auto_payout(p_check_id uuid, p_enabled boolean, p_stepup_log_id uuid) RETURNS jsonb
--         (plpgsql, VOLATILE):
--           inputs: p_check_id and p_enabled present, else 22023 auto_payout_invalid;
--           caller: the signed-in user (auth.uid(), request.app_user_id as the API sets it) is a member of the check's
--             company (any tenant_users row for check_intake_items.tenant_id; the role column is ignored, the
--             membership test of SQL 90's aws_is_tenant_member, as SQL 195) or, for turning OFF only, the platform
--             owner (public.is_platform_owner()); else 42501 auto_payout_forbidden (the same answer with no signed-in
--             user and for a check that does not exist, which has no member);
--           the check exists, else P0002 auto_payout_check_not_found (only the platform owner's turn-off gets here);
--           turning ON:
--             a row already claimed, paid, partial or failed is refused, 55000 auto_payout_already_processed (a check
--               is paid at most once);
--             needs the caller's own step-up, named by p_stepup_log_id: the public.financial_stepup_log row with that
--               id, user_id = auth.uid(), tenant_id = the check's company, action_key 'payout.auto_arm' (a standing
--               authorization has its own key, as SQL 195's 'deposit.auto_optin'; a 'wallet.fund' row does not turn
--               this on), factor_type 'totp', succeeded true, metadata.source 'app_financial_totp' (the rows SQL 97
--               lets only the server write, right after it verified the code), a non-empty metadata.login_session (see
--               "Login session" below) and created_at within the last 900 seconds (not in the future), else 42501
--               auto_payout_stepup_required (also when p_stepup_log_id is NULL);
--             the check must be payable or still on its way to a deposit: check_stage NULL, review, loss_draft,
--               endorsing, ready_for_deposit or deposited, and status not 'returned'; a check that is returned,
--               funds_released, disbursed_externally or in any other stage is refused, 55000
--               auto_payout_check_not_payable;
--             nothing may have been sent from the check: a public.payment_transfers row with check_id = the check and
--               a status other than failed, canceled or cancelled (a draft, ready, submitting, submitted, pending,
--               processing, completed, returned or unknown leg all count) is refused, 55000 auto_payout_prior_payout;
--             the shares (2a) must be payable, else 23514: auto_payout_check_amount_missing (no amount, or 0),
--               auto_payout_no_stakeholders (no stakeholder on the check), auto_payout_no_shares (no stakeholder has a
--               share above 0), auto_payout_over_allocated (the shares add up to more than the check);
--             the row is upserted: enabled true, enabled_by, enabled_at now(), stepup_log_id, snapshot = the shares,
--               status 'armed', claimed_at, finished_at and last_error cleared;
--           turning OFF needs no step-up and is allowed to every member of the company and to the platform owner:
--             enabled false, and a row that is armed, stale or over_allocated becomes 'off'. A row the job holds as
--             'claimed' is refused, 55000 auto_payout_in_progress: the payout is being sent and a turn-off would not
--             stop it, so it is not accepted as if it had. A row that is paid, partial or failed keeps its status. The
--             last turn-on stays recorded. A check with no row gets none; turning off what is already off changes
--             nothing;
--           each change writes one public.check_audit_log row (auto_payout_enabled or auto_payout_disabled, the actor,
--             the step-up row and the snapshot's totals);
--           returns {ok, check_id, tenant_id, enabled, status, stepup_log_id, snapshot}.
--      c) public.aws_check_auto_payout(p_check_id uuid) RETURNS jsonb (plpgsql, STABLE): the read for the members of
--         the check's company and the platform owner (else 42501 auto_payout_forbidden; NULL is 22023
--         auto_payout_invalid; a check that does not exist is P0002 auto_payout_check_not_found for the platform
--         owner): {check_id, tenant_id, enabled, status, snapshot, current, matches_snapshot, over_allocated,
--         check_payable, prior_payout, enabled_by, enabled_at, stepup_log_id, claimed_at, finished_at, last_error}.
--         enabled is false and status 'off' with no row; current is the shares now (2a); matches_snapshot is whether
--         they still equal the snapshot (null with no snapshot); over_allocated is whether they add up to more than
--         the check; check_payable is whether the check is in the Deposited stage and not returned (what the claim
--         requires); prior_payout is whether a payment_transfers row of the check counts as money already sent.
--      d) public.aws_auto_payouts_claim(p_now timestamptz, p_limit integer, p_tenant_ids uuid[]) RETURNS TABLE
--         (check_id, tenant_id, send_key, snapshot, enabled_by, stepup_log_id, claimed_at) (plpgsql, VOLATILE): the
--         job's take. Up to p_limit (1-200, 50 when NULL) rows that are enabled and armed, whose company is in
--         p_tenant_ids (NULL or empty takes nothing), whose check still belongs to that company and has a
--         public.checkalt_deposits row of the same company (tenant_id = the check's) with lower(status) = 'cleared'
--         (check_intake_item_id = the check; the comparison SQL 123 uses), oldest turn-on first, FOR UPDATE SKIP
--         LOCKED (two runs at once take different rows). For each, with the check as it is read at that moment, in
--         this order:
--           the check is not payable (check_stage is not 'deposited', or status is 'returned': returned,
--             funds_released, disbursed_externally or any other stage): the row becomes 'stale' with last_error
--             'check_not_payable' and is not returned;
--           something was already sent from the check (a payment_transfers row as in b): the row becomes 'stale' with
--             last_error 'prior_payout' and is not returned;
--           the shares as they stand now (2a) add up to more than the check: the row becomes 'over_allocated' and is
--             not returned;
--           they differ from the snapshot (a share, a stakeholder added or removed, or the check amount changed): the
--             row becomes 'stale' with last_error 'shares_changed_since_enabled' and is not returned;
--           otherwise the row becomes 'claimed' (claimed_at = p_now, else now()), send_key is set if it has none, and
--             the row is returned.
--         A row is stamped before it is returned, so two runs can never take the same check, and a row that is claimed,
--         paid, partial or failed is never returned again: a crash between the stamp and the send costs that check's
--         automatic payout, never a second one. Each outcome writes one check_audit_log row.
--      e) public.aws_auto_payout_finish(p_check_id uuid, p_status text, p_error text) RETURNS text (plpgsql,
--         VOLATILE): the job records the outcome of one claimed row. p_status is paid, partial or failed, else 22023
--         auto_payout_finish_invalid; the row exists, else P0002 auto_payout_not_found; its status is 'claimed', else
--         55000 auto_payout_not_claimed. Sets the status, finished_at now() and last_error (p_error, at most 500
--         characters; cleared for paid), writes one check_audit_log row and returns the new status.
--    EXECUTE on all five: REVOKE ALL FROM PUBLIC, and from anon, authenticated and service_role where those roles
--    exist; then GRANT EXECUTE on b) and c) TO checksops, authenticated (as SQL 195 grants its setter and reader) and
--    on d) and e) TO checksops only (the API Lambda's login, as SQL 193's job functions: the job runs with no signed-in
--    user).
--
-- Login session. The server's own check for a send (loadSessionFundStepUp) also requires the step-up row's
-- metadata.login_session to equal the caller's current login (loginSessionBinding of the token's claims). SQL cannot
-- make that comparison: the API gives the database only request.app_user_id (auth.uid()) and the caller's email, never
-- the login session. So b) requires that the named row carries a login session at all (the server records one with
-- every step-up it binds to a login), and the equality stays with the API route, which must look the row up for the
-- caller's login as loadSessionFundStepUp does and pass that row's id.
--
-- The action key 'payout.auto_arm' is new. public.financial_stepup_log.action_key is plain text with no CHECK
-- constraint (aws/write-path/sql/37_financial_stepup_log.sql), so no constraint changes here. The server's own
-- allow-list of action keys (aws/functions/api/auth-financial-totp.mjs) does not know the key yet: until a later,
-- separate API change records such a step-up, nobody can turn automatic payout on, and turning it off already works.
--
-- Money already sent. public.payment_transfers is where every real send leg is recorded with its check
-- (aws/functions/api/providers/production/moov-send.mjs, check_id). public.aws_financial_operations, which
-- aws/functions/api/financial-remaining.mjs summarizes, is the simulated pre-activation ledger (its CHECK keeps
-- live_provider_called false) and is not read here. A check paid outside ChecksOps is in the disbursed_externally
-- stage and is refused by the stage rule.
--
-- Not changed: no existing table, column, constraint, index, policy, grant, function or row. public.tenants,
-- public.tenant_users, public.financial_stepup_log, public.check_intake_items, public.check_stakeholders,
-- public.checkalt_deposits and public.payment_transfers are only read; public.check_audit_log gets rows only when a
-- function above is called. The three foreign keys add PostgreSQL's internal referential triggers on
-- check_intake_items, tenants and financial_stepup_log, as SQL 141's, SQL 173's and SQL 195's do. Nothing calls the
-- functions until the API and the job do.
--
-- Refuses (55000):
--   sql196_prerequisite_missing     a table, a column the functions read or write (SQL 194's fee columns included),
--                                   is_platform_owner(), aws_can_access_tenant(uuid), aws_is_cross_tenant_reader(),
--                                   auth.uid(), gen_random_uuid(), the role checksops or authenticated, or SQL 97's
--                                   server-writer guard (the function aws_financial_stepup_log_writer_guard() and its
--                                   trigger on financial_stepup_log) is missing: without that guard a step-up row
--                                   would not prove a verified code;
--   sql196_definer_cannot_read      the applying login does not own the eight tables the functions read or write
--                                   without FORCE ROW LEVEL SECURITY and is neither a superuser nor BYPASSRLS (a DEFINER
--                                   filtered by row security could not find the member, the step-up or the shares);
--   sql196_unexpected_table         public.check_auto_payouts already exists with other columns than this file creates.
-- The release engine (release-sql-specs.mjs) additionally refuses before the file runs when the table or a function
-- already exists other than as intended, and without SQL 97 and SQL 106 in place. When every object is already in
-- place the file notices sql196_already_current.
-- Idempotent: CREATE TABLE / INDEX IF NOT EXISTS, DROP POLICY IF EXISTS before CREATE POLICY, the ACL reset,
-- CREATE OR REPLACE FUNCTION; a REVOKE or GRANT already in place is a no-op.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.

DO $sql196_prereq$
DECLARE
  v_missing text[];
  v_cols text[];
BEGIN
  SELECT array_agg(name ORDER BY name) INTO v_missing
  FROM (
    VALUES
      ('public.tenants', pg_catalog.to_regclass('public.tenants')::oid),
      ('public.tenant_users', pg_catalog.to_regclass('public.tenant_users')::oid),
      ('public.financial_stepup_log', pg_catalog.to_regclass('public.financial_stepup_log')::oid),
      ('public.check_intake_items', pg_catalog.to_regclass('public.check_intake_items')::oid),
      ('public.check_stakeholders', pg_catalog.to_regclass('public.check_stakeholders')::oid),
      ('public.checkalt_deposits', pg_catalog.to_regclass('public.checkalt_deposits')::oid),
      ('public.check_audit_log', pg_catalog.to_regclass('public.check_audit_log')::oid),
      ('public.payment_transfers', pg_catalog.to_regclass('public.payment_transfers')::oid),
      ('public.is_platform_owner()', pg_catalog.to_regprocedure('public.is_platform_owner()')::oid),
      ('public.aws_can_access_tenant(uuid)', pg_catalog.to_regprocedure('public.aws_can_access_tenant(uuid)')::oid),
      ('public.aws_is_cross_tenant_reader()', pg_catalog.to_regprocedure('public.aws_is_cross_tenant_reader()')::oid),
      ('public.aws_financial_stepup_log_writer_guard()', pg_catalog.to_regprocedure('public.aws_financial_stepup_log_writer_guard()')::oid),
      ('auth.uid()', pg_catalog.to_regprocedure('auth.uid()')::oid),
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
      ('check_audit_log', 'actor_id'), ('check_audit_log', 'check_id'), ('check_audit_log', 'event_data'),
      ('check_audit_log', 'event_description'), ('check_audit_log', 'event_type'), ('check_audit_log', 'tenant_id'),
      ('check_intake_items', 'amount'), ('check_intake_items', 'check_stage'), ('check_intake_items', 'id'),
      ('check_intake_items', 'status'), ('check_intake_items', 'tenant_id'),
      ('check_stakeholders', 'check_intake_item_id'), ('check_stakeholders', 'fee_amount'),
      ('check_stakeholders', 'fee_percent'), ('check_stakeholders', 'fee_type'), ('check_stakeholders', 'id'),
      ('check_stakeholders', 'partner_tenant_id'), ('check_stakeholders', 'stakeholder_account_id'),
      ('checkalt_deposits', 'check_intake_item_id'), ('checkalt_deposits', 'status'),
      ('checkalt_deposits', 'tenant_id'),
      ('financial_stepup_log', 'action_key'), ('financial_stepup_log', 'created_at'),
      ('financial_stepup_log', 'factor_type'), ('financial_stepup_log', 'id'), ('financial_stepup_log', 'metadata'),
      ('financial_stepup_log', 'succeeded'), ('financial_stepup_log', 'tenant_id'), ('financial_stepup_log', 'user_id'),
      ('payment_transfers', 'check_id'), ('payment_transfers', 'status'),
      ('tenant_users', 'tenant_id'), ('tenant_users', 'user_id'),
      ('tenants', 'id')) AS want(tbl, col)
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = pg_catalog.to_regclass('public.' || want.tbl) AND a.attname = want.col AND a.attnum > 0
         AND NOT a.attisdropped
    );
  END IF;
  -- SQL 97's guard must be on the table, enabled: only then is an app_financial_totp row the server's own.
  -- (to_regclass / to_regprocedure, not casts: a cast of a missing name raises when the statement is planned.)
  IF v_missing IS NULL AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
     WHERE t.tgrelid = pg_catalog.to_regclass('public.financial_stepup_log')
       AND t.tgname = 'aws_financial_stepup_log_writer_guard'
       AND t.tgfoid = pg_catalog.to_regprocedure('public.aws_financial_stepup_log_writer_guard()')
       AND t.tgenabled <> 'D' AND NOT t.tgisinternal
  ) THEN
    v_missing := ARRAY['trigger public.financial_stepup_log aws_financial_stepup_log_writer_guard'];
  END IF;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'sql196_prerequisite_missing: %', array_to_string(v_missing, ', ') USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class t
    JOIN pg_catalog.pg_roles me ON me.rolname = current_user
    WHERE t.oid IN ('public.tenants'::regclass, 'public.tenant_users'::regclass, 'public.financial_stepup_log'::regclass,
                    'public.check_intake_items'::regclass, 'public.check_stakeholders'::regclass,
                    'public.checkalt_deposits'::regclass, 'public.check_audit_log'::regclass,
                    'public.payment_transfers'::regclass)
      AND NOT (me.rolsuper OR me.rolbypassrls
               OR (pg_catalog.pg_has_role(current_user, t.relowner, 'USAGE') AND NOT t.relforcerowsecurity))
  ) THEN
    RAISE EXCEPTION 'sql196_definer_cannot_read: the applying login must own public.tenants, public.tenant_users, public.financial_stepup_log, public.check_intake_items, public.check_stakeholders, public.checkalt_deposits, public.check_audit_log and public.payment_transfers (no FORCE ROW LEVEL SECURITY), or be a superuser or BYPASSRLS'
      USING ERRCODE = '55000';
  END IF;

  IF pg_catalog.to_regclass('public.check_auto_payouts') IS NOT NULL THEN
    SELECT array_agg(a.attname::text ORDER BY a.attname) INTO v_cols
    FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = 'public.check_auto_payouts'::regclass AND a.attnum > 0 AND NOT a.attisdropped;
    IF v_cols IS DISTINCT FROM ARRAY['check_id', 'claimed_at', 'created_at', 'enabled', 'enabled_at', 'enabled_by',
                                     'finished_at', 'last_error', 'send_key', 'snapshot', 'status', 'stepup_log_id',
                                     'tenant_id', 'updated_at']::text[] THEN
      RAISE EXCEPTION 'sql196_unexpected_table: public.check_auto_payouts has columns %', v_cols USING ERRCODE = '55000';
    END IF;
  END IF;
  IF pg_catalog.to_regclass('public.check_auto_payouts') IS NOT NULL
     AND pg_catalog.to_regprocedure('public.aws_check_auto_payout_shares(uuid)') IS NOT NULL
     AND pg_catalog.to_regprocedure('public.aws_set_check_auto_payout(uuid, boolean, uuid)') IS NOT NULL
     AND pg_catalog.to_regprocedure('public.aws_check_auto_payout(uuid)') IS NOT NULL
     AND pg_catalog.to_regprocedure('public.aws_auto_payouts_claim(timestamptz, integer, uuid[])') IS NOT NULL
     AND pg_catalog.to_regprocedure('public.aws_auto_payout_finish(uuid, text, text)') IS NOT NULL THEN
    RAISE NOTICE 'sql196_already_current';
  END IF;
END
$sql196_prereq$;

-- 1) Automatic payout for one check, at most one row per check.
CREATE TABLE IF NOT EXISTS public.check_auto_payouts (
  check_id uuid PRIMARY KEY REFERENCES public.check_intake_items(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  enabled boolean NOT NULL,
  enabled_by uuid,
  enabled_at timestamptz,
  stepup_log_id uuid REFERENCES public.financial_stepup_log(id),
  snapshot jsonb,
  status text NOT NULL DEFAULT 'off',
  send_key uuid,
  claimed_at timestamptz,
  finished_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT check_auto_payouts_status_check
    CHECK (status IN ('off', 'armed', 'claimed', 'paid', 'partial', 'failed', 'over_allocated', 'stale')),
  CONSTRAINT check_auto_payouts_enabled_authorized
    CHECK (NOT enabled OR (enabled_by IS NOT NULL AND enabled_at IS NOT NULL AND stepup_log_id IS NOT NULL
                           AND snapshot IS NOT NULL)),
  CONSTRAINT check_auto_payouts_armed_enabled CHECK (status <> 'armed' OR enabled)
);
CREATE INDEX IF NOT EXISTS check_auto_payouts_tenant_status_idx
  ON public.check_auto_payouts (tenant_id, status);
ALTER TABLE public.check_auto_payouts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS aws_select_check_auto_payouts ON public.check_auto_payouts;
CREATE POLICY aws_select_check_auto_payouts ON public.check_auto_payouts
  FOR SELECT TO authenticated
  USING (public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id));
COMMENT ON TABLE public.check_auto_payouts IS
  'SQL 196: automatic stakeholder payout for one check (enabled), who turned it on with which step-up row, the shares recorded at that moment (snapshot), where the scheduled job is with it (status, send_key). Written only through the aws_*_auto_payout* functions; members read their company''s rows.';

-- No grant but the owner's on the table (the default privileges of a new table included), then SELECT for checksops and
-- authenticated.
DO $sql196_table_acl$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT DISTINCT c.oid::regclass AS tbl, a.grantee
    FROM pg_catalog.pg_class c
    CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
    WHERE c.oid IN ('public.check_auto_payouts'::regclass)
      AND a.grantee <> c.relowner
  LOOP
    IF r.grantee = 0 THEN
      EXECUTE format('REVOKE ALL ON TABLE %s FROM PUBLIC', r.tbl);
    ELSE
      EXECUTE format('REVOKE ALL ON TABLE %s FROM %I', r.tbl, pg_catalog.pg_get_userbyid(r.grantee));
    END IF;
  END LOOP;
END
$sql196_table_acl$;
GRANT SELECT ON TABLE public.check_auto_payouts TO checksops, authenticated;

-- 2a) The check's shares as they stand now, in cents: what a turn-on records and what the job compares before paying.
CREATE OR REPLACE FUNCTION public.aws_check_auto_payout_shares(p_check_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
  SELECT jsonb_build_object(
           'check_amount_cents',
           (SELECT round(c.amount * 100)::bigint FROM public.check_intake_items c WHERE c.id = p_check_id),
           'total_cents', COALESCE(sum(x.cents), 0)::bigint,
           'stakeholders',
           COALESCE(jsonb_agg(jsonb_build_object('check_stakeholder_id', x.id,
                                                 'stakeholder_account_id', x.stakeholder_account_id,
                                                 'partner_tenant_id', x.partner_tenant_id,
                                                 'cents', x.cents) ORDER BY x.id), '[]'::jsonb))
    FROM (
      -- feePayoutDollars in float8, same operations in the same order; f.x is the value Math.round receives, and
      -- floor(x) + (1 when the fraction is at least a half) is Math.round for x >= 0 (round(float8) rounds a half to
      -- even and would differ).
      SELECT s.id, s.stakeholder_account_id, s.partner_tenant_id,
             CASE WHEN f.x IS NULL THEN 0::bigint
                  ELSE (floor(f.x) + CASE WHEN f.x - floor(f.x) >= 0.5::float8 THEN 1::float8 ELSE 0::float8 END)::bigint
             END AS cents
        FROM public.check_stakeholders s
        JOIN public.check_intake_items c ON c.id = s.check_intake_item_id
       CROSS JOIN LATERAL (
         SELECT CASE
                  WHEN s.fee_type = 'percent' AND c.amount > 0 AND s.fee_percent > 0
                    THEN (s.fee_percent::float8 / 100::float8) * c.amount::float8 * 100::float8
                  WHEN s.fee_type = 'flat' AND s.fee_amount > 0
                    THEN s.fee_amount::float8 * 100::float8
                  ELSE NULL::float8
                END AS x
       ) f
       WHERE s.check_intake_item_id = p_check_id
    ) x;
$$;

-- 2b) A member of the check's company turns automatic payout on (with the step-up row of a code they just entered; the
-- shares are recorded) or off; the platform owner can only turn it off (no step-up for off: a stop always works).
CREATE OR REPLACE FUNCTION public.aws_set_check_auto_payout(p_check_id uuid, p_enabled boolean, p_stepup_log_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_tenant uuid;
  v_stage text;
  v_status text;
  v_stepup uuid;
  v_shares jsonb;
  v_amount bigint;
  v_total bigint;
  v_found boolean;
  v_row public.check_auto_payouts%ROWTYPE;
BEGIN
  IF p_check_id IS NULL OR p_enabled IS NULL THEN
    RAISE EXCEPTION 'auto_payout_invalid' USING ERRCODE = '22023';
  END IF;
  SELECT c.tenant_id, c.check_stage::text, lower(c.status::text) INTO v_tenant, v_stage, v_status
    FROM public.check_intake_items c WHERE c.id = p_check_id;
  -- Every member of the check's company (the role is ignored, SQL 90) may turn it on or off; the platform owner only
  -- off. A check that does not exist has no member.
  IF v_user IS NULL OR NOT (
    EXISTS (
      SELECT 1 FROM public.tenant_users tu
       WHERE tu.tenant_id = v_tenant
         AND tu.user_id = v_user
    )
    OR (NOT p_enabled AND COALESCE(public.is_platform_owner(), false))
  ) THEN
    RAISE EXCEPTION 'auto_payout_forbidden' USING ERRCODE = '42501';
  END IF;
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'auto_payout_check_not_found' USING ERRCODE = 'P0002';
  END IF;

  SELECT * INTO v_row FROM public.check_auto_payouts a WHERE a.check_id = p_check_id FOR UPDATE;
  v_found := FOUND;

  IF p_enabled THEN
    -- A check the job has taken is never armed again: it is paid at most once.
    IF v_found AND v_row.status IN ('claimed', 'paid', 'partial', 'failed') THEN
      RAISE EXCEPTION 'auto_payout_already_processed' USING ERRCODE = '55000';
    END IF;
    -- The caller's own step-up for this company, verified by the server within the last 900 seconds.
    SELECT s.id INTO v_stepup
      FROM public.financial_stepup_log s
     WHERE s.id = p_stepup_log_id
       AND s.user_id = v_user
       AND s.tenant_id = v_tenant
       AND s.action_key = 'payout.auto_arm'
       AND s.factor_type = 'totp'
       AND s.succeeded IS TRUE
       AND (s.metadata->>'source') = 'app_financial_totp'
       AND NULLIF(btrim(s.metadata->>'login_session'), '') IS NOT NULL
       AND s.created_at > clock_timestamp() - make_interval(secs => 900)
       AND s.created_at <= clock_timestamp();
    IF v_stepup IS NULL THEN
      RAISE EXCEPTION 'auto_payout_stepup_required' USING ERRCODE = '42501';
    END IF;
    -- Only a check that is deposited or still on its way to a deposit; never one that is returned, funds_released,
    -- disbursed_externally or in a stage this file does not know.
    IF NOT (v_stage IS NULL OR v_stage IN ('review', 'loss_draft', 'endorsing', 'ready_for_deposit', 'deposited'))
       OR v_status IS NOT DISTINCT FROM 'returned' THEN
      RAISE EXCEPTION 'auto_payout_check_not_payable' USING ERRCODE = '55000';
    END IF;
    -- Only a check nothing has been sent from: every send leg that is not failed or canceled counts.
    IF EXISTS (
      SELECT 1 FROM public.payment_transfers t
       WHERE t.check_id = p_check_id
         AND lower(COALESCE(t.status, '')) NOT IN ('failed', 'canceled', 'cancelled')
    ) THEN
      RAISE EXCEPTION 'auto_payout_prior_payout' USING ERRCODE = '55000';
    END IF;
    -- The shares as they stand now must be payable from this check.
    v_shares := public.aws_check_auto_payout_shares(p_check_id);
    v_amount := (v_shares->>'check_amount_cents')::bigint;
    v_total := (v_shares->>'total_cents')::bigint;
    IF v_amount IS NULL OR v_amount <= 0 THEN
      RAISE EXCEPTION 'auto_payout_check_amount_missing' USING ERRCODE = '23514';
    END IF;
    IF jsonb_array_length(v_shares->'stakeholders') = 0 THEN
      RAISE EXCEPTION 'auto_payout_no_stakeholders' USING ERRCODE = '23514';
    END IF;
    IF v_total <= 0 THEN
      RAISE EXCEPTION 'auto_payout_no_shares' USING ERRCODE = '23514';
    END IF;
    IF v_total > v_amount THEN
      RAISE EXCEPTION 'auto_payout_over_allocated' USING ERRCODE = '23514';
    END IF;
    INSERT INTO public.check_auto_payouts AS a
      (check_id, tenant_id, enabled, enabled_by, enabled_at, stepup_log_id, snapshot, status)
    VALUES (p_check_id, v_tenant, true, v_user, now(), v_stepup, v_shares, 'armed')
    ON CONFLICT (check_id) DO UPDATE
       SET tenant_id = EXCLUDED.tenant_id, enabled = true, enabled_by = EXCLUDED.enabled_by,
           enabled_at = EXCLUDED.enabled_at, stepup_log_id = EXCLUDED.stepup_log_id, snapshot = EXCLUDED.snapshot,
           status = 'armed', claimed_at = NULL, finished_at = NULL, last_error = NULL, updated_at = now()
    RETURNING a.* INTO v_row;
    INSERT INTO public.check_audit_log (check_id, tenant_id, actor_id, event_type, event_description, event_data)
    VALUES (p_check_id, v_tenant, v_user, 'auto_payout_enabled',
            'Automatic payout turned on: stakeholders are paid when the deposit clears',
            jsonb_build_object('stepup_log_id', v_stepup, 'check_amount_cents', v_amount, 'total_cents', v_total,
                               'stakeholders', jsonb_array_length(v_shares->'stakeholders'), 'source', 'sql196'));
  ELSIF v_found AND v_row.enabled THEN
    -- The job holds the check: the payout is being sent and a turn-off would not stop it.
    IF v_row.status = 'claimed' THEN
      RAISE EXCEPTION 'auto_payout_in_progress' USING ERRCODE = '55000';
    END IF;
    UPDATE public.check_auto_payouts a
       SET enabled = false,
           status = CASE WHEN a.status IN ('armed', 'stale', 'over_allocated') THEN 'off' ELSE a.status END,
           updated_at = now()
     WHERE a.check_id = p_check_id
    RETURNING a.* INTO v_row;
    INSERT INTO public.check_audit_log (check_id, tenant_id, actor_id, event_type, event_description, event_data)
    VALUES (p_check_id, v_tenant, v_user, 'auto_payout_disabled', 'Automatic payout turned off',
            jsonb_build_object('status', v_row.status, 'source', 'sql196'));
  END IF;
  -- Off with no row, or already off: nothing changes.

  RETURN jsonb_build_object('ok', true, 'check_id', p_check_id, 'tenant_id', v_tenant,
                            'enabled', COALESCE(v_row.enabled, false), 'status', COALESCE(v_row.status, 'off'),
                            'stepup_log_id', v_row.stepup_log_id, 'snapshot', v_row.snapshot);
END
$$;

-- 2c) The read for the check's company: the row, the shares now, and whether they still match what was recorded.
CREATE OR REPLACE FUNCTION public.aws_check_auto_payout(p_check_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_tenant uuid;
  v_stage text;
  v_status text;
  v_live jsonb;
  v_row public.check_auto_payouts%ROWTYPE;
BEGIN
  IF p_check_id IS NULL THEN
    RAISE EXCEPTION 'auto_payout_invalid' USING ERRCODE = '22023';
  END IF;
  SELECT c.tenant_id, c.check_stage::text, lower(c.status::text) INTO v_tenant, v_stage, v_status
    FROM public.check_intake_items c WHERE c.id = p_check_id;
  IF v_user IS NULL OR NOT (
    EXISTS (
      SELECT 1 FROM public.tenant_users tu
       WHERE tu.tenant_id = v_tenant
         AND tu.user_id = v_user
    )
    OR COALESCE(public.is_platform_owner(), false)
  ) THEN
    RAISE EXCEPTION 'auto_payout_forbidden' USING ERRCODE = '42501';
  END IF;
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'auto_payout_check_not_found' USING ERRCODE = 'P0002';
  END IF;

  v_live := public.aws_check_auto_payout_shares(p_check_id);
  SELECT * INTO v_row FROM public.check_auto_payouts a WHERE a.check_id = p_check_id;
  RETURN jsonb_build_object(
    'check_id', p_check_id, 'tenant_id', v_tenant,
    'enabled', COALESCE(v_row.enabled, false), 'status', COALESCE(v_row.status, 'off'),
    'snapshot', v_row.snapshot, 'current', v_live,
    'matches_snapshot', CASE WHEN v_row.snapshot IS NULL THEN NULL ELSE v_row.snapshot = v_live END,
    'over_allocated', (v_live->>'total_cents')::bigint > COALESCE((v_live->>'check_amount_cents')::bigint, 0),
    'check_payable', (v_stage IS NOT DISTINCT FROM 'deposited' AND v_status IS DISTINCT FROM 'returned'),
    'prior_payout', EXISTS (
      SELECT 1 FROM public.payment_transfers t
       WHERE t.check_id = p_check_id
         AND lower(COALESCE(t.status, '')) NOT IN ('failed', 'canceled', 'cancelled')),
    'enabled_by', v_row.enabled_by, 'enabled_at', v_row.enabled_at, 'stepup_log_id', v_row.stepup_log_id,
    'claimed_at', v_row.claimed_at, 'finished_at', v_row.finished_at, 'last_error', v_row.last_error);
END
$$;

-- 2d) The job takes the armed checks of the given companies whose deposit has cleared, stamping each before it pays.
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
    SELECT a.check_id, a.tenant_id, a.send_key, a.snapshot, a.enabled_by, a.stepup_log_id
      FROM public.check_auto_payouts a
      JOIN public.check_intake_items c ON c.id = a.check_id AND c.tenant_id = a.tenant_id
     WHERE a.enabled
       AND a.status = 'armed'
       AND a.tenant_id = ANY (p_tenant_ids)
       AND EXISTS (
         SELECT 1 FROM public.checkalt_deposits d
          WHERE d.check_intake_item_id = a.check_id
            AND d.tenant_id = c.tenant_id
            AND lower(d.status) = 'cleared'
       )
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
      INSERT INTO public.check_audit_log (check_id, tenant_id, actor_id, event_type, event_description, event_data)
      VALUES (r.check_id, r.tenant_id, NULL, 'auto_payout_claimed',
              'Automatic payout started: the deposit cleared',
              jsonb_build_object('send_key', v_key, 'total_cents', (r.snapshot->>'total_cents')::bigint,
                                 'automatic', true, 'source', 'sql196'));
      check_id := r.check_id; tenant_id := r.tenant_id; send_key := v_key; snapshot := r.snapshot;
      enabled_by := r.enabled_by; stepup_log_id := r.stepup_log_id; claimed_at := v_now;
      RETURN NEXT;
    END IF;
  END LOOP;
END
$$;

-- 2e) The job records the outcome of one claimed check.
CREATE OR REPLACE FUNCTION public.aws_auto_payout_finish(p_check_id uuid, p_status text, p_error text)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_row public.check_auto_payouts%ROWTYPE;
  v_error text := NULLIF(left(btrim(COALESCE(p_error, '')), 500), '');
BEGIN
  IF p_check_id IS NULL OR p_status IS NULL OR p_status NOT IN ('paid', 'partial', 'failed') THEN
    RAISE EXCEPTION 'auto_payout_finish_invalid' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_row FROM public.check_auto_payouts a WHERE a.check_id = p_check_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'auto_payout_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_row.status <> 'claimed' THEN
    RAISE EXCEPTION 'auto_payout_not_claimed' USING ERRCODE = '55000';
  END IF;
  UPDATE public.check_auto_payouts a
     SET status = p_status, finished_at = now(),
         last_error = CASE WHEN p_status = 'paid' THEN NULL ELSE v_error END, updated_at = now()
   WHERE a.check_id = p_check_id;
  INSERT INTO public.check_audit_log (check_id, tenant_id, actor_id, event_type, event_description, event_data)
  VALUES (p_check_id, v_row.tenant_id, NULL, 'auto_payout_' || p_status,
          CASE p_status WHEN 'paid' THEN 'Automatic payout sent to every stakeholder'
                        WHEN 'partial' THEN 'Automatic payout sent to some stakeholders only'
                        ELSE 'Automatic payout failed' END,
          jsonb_build_object('send_key', v_row.send_key, 'automatic', true, 'source', 'sql196')
          || CASE WHEN p_status = 'paid' OR v_error IS NULL THEN '{}'::jsonb
                  ELSE jsonb_build_object('error', v_error) END);
  RETURN p_status;
END
$$;

REVOKE ALL ON FUNCTION public.aws_check_auto_payout_shares(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.aws_set_check_auto_payout(uuid, boolean, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.aws_check_auto_payout(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.aws_auto_payouts_claim(timestamptz, integer, uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.aws_auto_payout_finish(uuid, text, text) FROM PUBLIC;

DO $sql196_revoke$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = v_role) THEN
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.aws_check_auto_payout_shares(uuid) FROM %I', v_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.aws_set_check_auto_payout(uuid, boolean, uuid) FROM %I', v_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.aws_check_auto_payout(uuid) FROM %I', v_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.aws_auto_payouts_claim(timestamptz, integer, uuid[]) FROM %I', v_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.aws_auto_payout_finish(uuid, text, text) FROM %I', v_role);
    END IF;
  END LOOP;
END
$sql196_revoke$;

GRANT EXECUTE ON FUNCTION public.aws_set_check_auto_payout(uuid, boolean, uuid) TO checksops, authenticated;
GRANT EXECUTE ON FUNCTION public.aws_check_auto_payout(uuid) TO checksops, authenticated;
GRANT EXECUTE ON FUNCTION public.aws_auto_payouts_claim(timestamptz, integer, uuid[]) TO checksops;
GRANT EXECUTE ON FUNCTION public.aws_auto_payout_finish(uuid, text, text) TO checksops;
COMMENT ON FUNCTION public.aws_check_auto_payout_shares(uuid) IS
  'SQL 196: the check''s stakeholder shares as they stand now, in cents (percent of the check or flat, SQL 194, rounded as the browser rounds), with the check amount and their total. What a turn-on records as the snapshot and what the job compares before paying. Owner only.';
COMMENT ON FUNCTION public.aws_set_check_auto_payout(uuid, boolean, uuid) IS
  'SQL 196: a member of the check''s company (any tenant_users row; the role is ignored) turns automatic stakeholder payout on for one check (needs the caller''s own payout.auto_arm step-up row from the last 900 seconds, recorded with the shares; refused when the shares exceed the check or there is nothing to pay, when the check is returned, funds_released or disbursed_externally, when a payment was already sent from it, or once the job has taken the check) or off (no step-up; refused while the job holds the check as claimed); the platform owner can only turn it off. Everyone else is refused (42501). Audited in check_audit_log.';
COMMENT ON FUNCTION public.aws_check_auto_payout(uuid) IS
  'SQL 196: for the members of the check''s company and the platform owner: the check''s automatic payout (enabled, status, snapshot), the shares now, whether they still match the snapshot, whether the check is payable and whether a payment was already sent from it.';
COMMENT ON FUNCTION public.aws_auto_payouts_claim(timestamptz, integer, uuid[]) IS
  'SQL 196: the automatic payout job takes up to p_limit (1-200) armed checks of the given companies whose own deposit is cleared; a check that is not in the Deposited stage, that a payment was already sent from, or whose shares or amount changed since the turn-on becomes stale, one whose shares exceed the check over_allocated, the rest are stamped claimed (send_key set once) before they are returned. A check is never returned twice. checksops only.';
COMMENT ON FUNCTION public.aws_auto_payout_finish(uuid, text, text) IS
  'SQL 196: the automatic payout job records the outcome of one claimed check: paid, partial or failed (with the error). Only from claimed. checksops only.';
