-- SQL 199: the wallet top-up robot, the database side. A company can keep money above its target in its wallet (ChecksOps
-- tops the wallet up from the company's bank each banking day, the Moov sweep off) and can opt in to "pull early": when
-- a check is sent to Check Alt, the shortfall is pulled from the bank so the money is in the wallet when the check
-- clears. AWS only: nothing under supabase/migrations changes.
--
-- Why (owner, 2026-12-17): "there should be a way to keep money in your wallet but also send an overage to your bank if
-- you want ... or be able to leave that additional amount in my wallet"; "If a $10,000 check gets deposited, we would
-- want that $10,000 to be in the wallet by the time the check gets deposited into their account"; "add pull early to
-- part 2"; "Build Part 2". The plan the owner approved: each company turns either robot on itself, once, with a member's
-- authenticator code; every pull is capped by the company's maximum per transfer and per day
-- (tenant_wallet_funding_settings.maximum_single_pull_cents / maximum_daily_pull_cents); the automatic payout of a check
-- waits while that check's early pull has not landed; a pull the bank refuses or returns turns both robots off for the
-- company and says why.
--
-- A job cannot enter a code. As SQL 196 does for automatic payout, the member's own fresh server-written step-up row is
-- recorded when they turn a robot on, and the job acts on that record. The step-up has its own action key,
-- 'wallet.topup_authorize': a 'wallet.fund' or 'payout.auto_arm' row does not turn this on.
--
-- What this file does:
-- 1) A new table public.tenant_wallet_topup, at most one row per company:
--      tenant_id uuid PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE;
--      daily_enabled boolean NOT NULL DEFAULT false, daily_enabled_by uuid, daily_enabled_at timestamptz,
--        daily_stepup_log_id uuid REFERENCES public.financial_stepup_log(id): "keep the extra in my wallet", the daily
--        top-up to the target;
--      early_enabled boolean NOT NULL DEFAULT false, early_enabled_by uuid, early_enabled_at timestamptz,
--        early_stepup_log_id uuid REFERENCES public.financial_stepup_log(id): "pull early when a check is deposited";
--      stopped_at timestamptz, stopped_reason text: set when a refused or returned pull turned both off;
--      created_at, updated_at timestamptz NOT NULL DEFAULT now().
--    CHECKs: an enabled robot always names who, when and the step-up row.
-- 2) A new table public.wallet_topup_pulls, one row per pull the job started:
--      id uuid PRIMARY KEY DEFAULT gen_random_uuid(); tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE
--      CASCADE; kind text NOT NULL ('daily' or 'early'); check_id uuid REFERENCES public.check_intake_items(id) ON
--      DELETE SET NULL (the check an early pull is for; a daily pull has none); business_date date NOT NULL (the UTC
--      date of the run); amount_cents bigint NOT NULL (> 0); status text NOT NULL DEFAULT 'claimed', one of claimed,
--      submitted, completed, failed, returned, unknown; acted_as uuid NOT NULL and stepup_log_id uuid NOT NULL REFERENCES
--      public.financial_stepup_log(id) (the member whose turn-on authorizes the pull, and that turn-on's step-up);
--      moov_transfer_id text; last_error text; created_at, updated_at timestamptz NOT NULL DEFAULT now(); finished_at
--      timestamptz.
--    One daily pull per company per date (unique partial index), one early pull per check, ever (unique partial index).
--    Index (tenant_id, status).
--    Both tables: ROW LEVEL SECURITY on, one SELECT policy TO authenticated (aws_is_cross_tenant_reader() OR
--    aws_can_access_tenant(tenant_id), as SQL 196), every non-owner grant revoked, then SELECT only to checksops and
--    authenticated. Every write goes through the functions below.
-- 3) Four new functions (SECURITY DEFINER, search_path = public, row_security = off):
--      a) public.aws_set_wallet_topup(p_tenant_id uuid, p_kind text, p_enabled boolean, p_stepup_log_id uuid) RETURNS
--         jsonb: a member of the company (any tenant_users row, the role ignored, as SQL 196) turns one robot ('daily'
--         or 'early') on with their own 'wallet.topup_authorize' step-up of the last 900 seconds (the exact rules SQL 196
--         applies to 'payout.auto_arm'), or off with none; the platform owner may only turn off. Turning on clears
--         stopped_at and stopped_reason. Errors: 22023 wallet_topup_invalid, 42501 wallet_topup_forbidden, 42501
--         wallet_topup_stepup_required. Returns the company's row as {ok, tenant_id, daily_enabled, early_enabled,
--         stopped_at, stopped_reason}. EXECUTE: checksops, authenticated.
--      b) public.aws_wallet_topup_claim(p_tenant_id uuid, p_kind text, p_check_id uuid, p_amount_cents bigint,
--         p_now timestamptz) RETURNS jsonb: the job's take of one pull. Answers {ok false, reason} and writes nothing
--         when: the robot is off (robot_off); the member who turned it on no longer belongs to the company
--         (member_gone); the company has no funding settings or no funding bank (no_funding_bank); an early pull names
--         no check, a check of another company, or a check that already had one (early_check_invalid,
--         early_already_pulled); a daily pull already exists for the date (daily_already_pulled); the amount after the
--         caps is 0 (limit_reached); p_amount_cents is not above 0 (nothing_to_pull). Otherwise the amount is capped at
--         maximum_single_pull_cents and at maximum_daily_pull_cents minus the company's pulls of the same UTC date that
--         are not failed, the row is inserted 'claimed' and {ok true, pull_id, amount_cents, acted_as, stepup_log_id,
--         funding_bank_account_id} is returned. EXECUTE: checksops only.
--      c) public.aws_wallet_topup_finish(p_pull_id uuid, p_status text, p_moov_transfer_id text, p_error text) RETURNS
--         jsonb: the job records what happened. claimed -> submitted, failed or unknown; submitted -> submitted,
--         completed, failed or returned; unknown -> any of those or unknown again; completed, failed and returned are final (55000
--         wallet_topup_pull_final); anything else is 22023 wallet_topup_finish_invalid. A returned pull, and a failed
--         pull that reached Moov (the row has a moov_transfer_id after the update), turn both robots of the company off
--         with stopped_at and stopped_reason ('pull_returned' or 'pull_failed'); a pull that failed before Moov gave it a
--         transfer id (never sent) is recorded 'failed' and the robots stay as they are. Returns {ok, pull_id, status,
--         robots_stopped}. EXECUTE: checksops only.
--      d) public.aws_wallet_topup_open_pulls(p_tenant_ids uuid[]) RETURNS TABLE (pull_id, tenant_id, kind, check_id,
--         amount_cents, status, moov_transfer_id, acted_as, created_at): the pulls of the listed companies that are
--         claimed, submitted or unknown, oldest first, for the job to follow up. EXECUTE: checksops only.
-- 4) CREATE OR REPLACE public.aws_auto_payouts_claim(timestamptz, integer, uuid[]): SQL 197's function, same signature,
--    attributes and grants, with one more condition on the rows it takes: no early pull for the check that is claimed,
--    submitted or unknown. Such a check stays armed and is taken by a later run once its pull completed, failed or was
--    returned. Everything else is SQL 197's, unchanged.
--
-- Not changed: no existing table, column, constraint, policy, trigger or row; no other function.
--
-- Refuses to run (55000 sql199_prerequisite_missing) without the relations, columns, functions and roles it uses (SQL
-- 196's table and SQL 197's claim included), and (55000 sql199_definer_cannot_read) unless the applying login owns
-- the tables its functions read, without FORCE ROW LEVEL SECURITY, or is a superuser or BYPASSRLS.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
-- Idempotent: CREATE TABLE / INDEX IF NOT EXISTS, DROP POLICY IF EXISTS before CREATE POLICY, the ACL reset,
-- CREATE OR REPLACE FUNCTION; a REVOKE or GRANT already in place is a no-op.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first, and after
-- SQL 197 (this file replaces SQL 197's claim).

DO $sql199_prereq$
DECLARE
  v_missing text[];
BEGIN
  SELECT array_agg(name ORDER BY name) INTO v_missing
  FROM (
    VALUES
      ('public.tenants', pg_catalog.to_regclass('public.tenants')::oid),
      ('public.tenant_users', pg_catalog.to_regclass('public.tenant_users')::oid),
      ('public.financial_stepup_log', pg_catalog.to_regclass('public.financial_stepup_log')::oid),
      ('public.tenant_wallet_funding_settings', pg_catalog.to_regclass('public.tenant_wallet_funding_settings')::oid),
      ('public.check_auto_payouts', pg_catalog.to_regclass('public.check_auto_payouts')::oid),
      ('public.check_intake_items', pg_catalog.to_regclass('public.check_intake_items')::oid),
      ('public.checkalt_deposits', pg_catalog.to_regclass('public.checkalt_deposits')::oid),
      ('public.check_stakeholders', pg_catalog.to_regclass('public.check_stakeholders')::oid),
      ('public.check_audit_log', pg_catalog.to_regclass('public.check_audit_log')::oid),
      ('public.payment_transfers', pg_catalog.to_regclass('public.payment_transfers')::oid),
      ('public.is_platform_owner()', pg_catalog.to_regprocedure('public.is_platform_owner()')::oid),
      ('public.aws_can_access_tenant(uuid)', pg_catalog.to_regprocedure('public.aws_can_access_tenant(uuid)')::oid),
      ('public.aws_is_cross_tenant_reader()', pg_catalog.to_regprocedure('public.aws_is_cross_tenant_reader()')::oid),
      ('public.aws_financial_stepup_log_writer_guard()', pg_catalog.to_regprocedure('public.aws_financial_stepup_log_writer_guard()')::oid),
      ('public.aws_check_auto_payout_shares(uuid)', pg_catalog.to_regprocedure('public.aws_check_auto_payout_shares(uuid)')::oid),
      ('public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[])', pg_catalog.to_regprocedure('public.aws_auto_payouts_claim(timestamptz, integer, uuid[])')::oid),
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
      ('check_auto_payouts', 'check_id'), ('check_auto_payouts', 'claimed_at'), ('check_auto_payouts', 'enabled'),
      ('check_auto_payouts', 'enabled_at'), ('check_auto_payouts', 'enabled_by'), ('check_auto_payouts', 'finished_at'),
      ('check_auto_payouts', 'last_error'), ('check_auto_payouts', 'send_key'), ('check_auto_payouts', 'snapshot'),
      ('check_auto_payouts', 'status'), ('check_auto_payouts', 'stepup_log_id'), ('check_auto_payouts', 'tenant_id'),
      ('check_auto_payouts', 'updated_at'),
      ('check_intake_items', 'check_stage'), ('check_intake_items', 'id'), ('check_intake_items', 'status'),
      ('check_intake_items', 'tenant_id'),
      ('checkalt_deposits', 'approved_at'), ('checkalt_deposits', 'check_intake_item_id'),
      ('checkalt_deposits', 'checkalt_reference'), ('checkalt_deposits', 'status'),
      ('checkalt_deposits', 'submitted_at'), ('checkalt_deposits', 'tenant_id'),
      ('financial_stepup_log', 'action_key'), ('financial_stepup_log', 'created_at'),
      ('financial_stepup_log', 'factor_type'), ('financial_stepup_log', 'id'), ('financial_stepup_log', 'metadata'),
      ('financial_stepup_log', 'succeeded'), ('financial_stepup_log', 'tenant_id'), ('financial_stepup_log', 'user_id'),
      ('payment_transfers', 'check_id'), ('payment_transfers', 'status'),
      ('tenant_users', 'tenant_id'), ('tenant_users', 'user_id'),
      ('tenant_wallet_funding_settings', 'funding_bank_account_id'),
      ('tenant_wallet_funding_settings', 'maximum_daily_pull_cents'),
      ('tenant_wallet_funding_settings', 'maximum_single_pull_cents'),
      ('tenant_wallet_funding_settings', 'tenant_id'),
      ('tenants', 'id')) AS want(tbl, col)
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = pg_catalog.to_regclass('public.' || want.tbl) AND a.attname = want.col AND a.attnum > 0
         AND NOT a.attisdropped
    );
  END IF;
  -- SQL 97's guard must be on the table, enabled: only then is an app_financial_totp row the server's own.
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
    RAISE EXCEPTION 'sql199_prerequisite_missing: %', array_to_string(v_missing, ', ') USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class t
    JOIN pg_catalog.pg_roles me ON me.rolname = current_user
    WHERE t.oid IN ('public.tenants'::regclass, 'public.tenant_users'::regclass, 'public.financial_stepup_log'::regclass,
                    'public.tenant_wallet_funding_settings'::regclass, 'public.check_auto_payouts'::regclass,
                    'public.check_intake_items'::regclass, 'public.checkalt_deposits'::regclass,
                    'public.check_stakeholders'::regclass, 'public.check_audit_log'::regclass,
                    'public.payment_transfers'::regclass)
      AND NOT (me.rolsuper OR me.rolbypassrls
               OR (pg_catalog.pg_has_role(current_user, t.relowner, 'USAGE') AND NOT t.relforcerowsecurity))
  ) THEN
    RAISE EXCEPTION 'sql199_definer_cannot_read: the applying login must own public.tenants, public.tenant_users, public.financial_stepup_log, public.tenant_wallet_funding_settings, public.check_auto_payouts, public.check_intake_items, public.checkalt_deposits, public.check_stakeholders, public.check_audit_log and public.payment_transfers (no FORCE ROW LEVEL SECURITY), or be a superuser or BYPASSRLS'
      USING ERRCODE = '55000';
  END IF;
END
$sql199_prereq$;

-- 1) The company's two robots.
CREATE TABLE IF NOT EXISTS public.tenant_wallet_topup (
  tenant_id uuid PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE,
  daily_enabled boolean NOT NULL DEFAULT false,
  daily_enabled_by uuid,
  daily_enabled_at timestamptz,
  daily_stepup_log_id uuid REFERENCES public.financial_stepup_log(id),
  early_enabled boolean NOT NULL DEFAULT false,
  early_enabled_by uuid,
  early_enabled_at timestamptz,
  early_stepup_log_id uuid REFERENCES public.financial_stepup_log(id),
  stopped_at timestamptz,
  stopped_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tenant_wallet_topup_daily_authorized
    CHECK (NOT daily_enabled OR (daily_enabled_by IS NOT NULL AND daily_enabled_at IS NOT NULL
                                 AND daily_stepup_log_id IS NOT NULL)),
  CONSTRAINT tenant_wallet_topup_early_authorized
    CHECK (NOT early_enabled OR (early_enabled_by IS NOT NULL AND early_enabled_at IS NOT NULL
                                 AND early_stepup_log_id IS NOT NULL))
);
ALTER TABLE public.tenant_wallet_topup ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS aws_select_tenant_wallet_topup ON public.tenant_wallet_topup;
CREATE POLICY aws_select_tenant_wallet_topup ON public.tenant_wallet_topup
  FOR SELECT TO authenticated
  USING (public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id));
COMMENT ON TABLE public.tenant_wallet_topup IS
  'SQL 199: the company''s wallet top-up robots: daily (keep the extra, top up to the target each banking day) and early (pull the shortfall when a check is sent to Check Alt), who turned each on with which step-up row, and why both stopped. Written only through public.aws_set_wallet_topup and public.aws_wallet_topup_finish; members read their company''s row.';

-- 2) Every pull the job started.
CREATE TABLE IF NOT EXISTS public.wallet_topup_pulls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  kind text NOT NULL,
  check_id uuid REFERENCES public.check_intake_items(id) ON DELETE SET NULL,
  business_date date NOT NULL,
  amount_cents bigint NOT NULL,
  status text NOT NULL DEFAULT 'claimed',
  acted_as uuid NOT NULL,
  stepup_log_id uuid NOT NULL REFERENCES public.financial_stepup_log(id),
  moov_transfer_id text,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  CONSTRAINT wallet_topup_pulls_kind_check CHECK (kind IN ('daily', 'early')),
  CONSTRAINT wallet_topup_pulls_daily_no_check CHECK (kind <> 'daily' OR check_id IS NULL),
  CONSTRAINT wallet_topup_pulls_amount_check CHECK (amount_cents > 0),
  CONSTRAINT wallet_topup_pulls_status_check
    CHECK (status IN ('claimed', 'submitted', 'completed', 'failed', 'returned', 'unknown'))
);
CREATE UNIQUE INDEX IF NOT EXISTS wallet_topup_pulls_daily_once_idx
  ON public.wallet_topup_pulls (tenant_id, business_date) WHERE kind = 'daily';
CREATE UNIQUE INDEX IF NOT EXISTS wallet_topup_pulls_early_once_idx
  ON public.wallet_topup_pulls (check_id) WHERE kind = 'early';
CREATE INDEX IF NOT EXISTS wallet_topup_pulls_tenant_status_idx
  ON public.wallet_topup_pulls (tenant_id, status);
ALTER TABLE public.wallet_topup_pulls ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS aws_select_wallet_topup_pulls ON public.wallet_topup_pulls;
CREATE POLICY aws_select_wallet_topup_pulls ON public.wallet_topup_pulls
  FOR SELECT TO authenticated
  USING (public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id));
COMMENT ON TABLE public.wallet_topup_pulls IS
  'SQL 199: one row per bank-to-wallet pull the top-up job started (daily or early), its amount after the company''s limits, the member whose turn-on authorized it, and where it is (claimed, submitted, completed, failed, returned, unknown). Written only through public.aws_wallet_topup_claim and public.aws_wallet_topup_finish.';

-- No grant but the owner's on the two tables (the default privileges of a new table included), then SELECT for
-- checksops and authenticated.
DO $sql199_table_acl$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT DISTINCT c.oid::regclass AS tbl, a.grantee
    FROM pg_catalog.pg_class c
    CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
    WHERE c.oid IN ('public.tenant_wallet_topup'::regclass, 'public.wallet_topup_pulls'::regclass)
      AND a.grantee <> c.relowner
  LOOP
    IF r.grantee = 0 THEN
      EXECUTE format('REVOKE ALL ON TABLE %s FROM PUBLIC', r.tbl);
    ELSE
      EXECUTE format('REVOKE ALL ON TABLE %s FROM %I', r.tbl, pg_catalog.pg_get_userbyid(r.grantee));
    END IF;
  END LOOP;
END
$sql199_table_acl$;
GRANT SELECT ON TABLE public.tenant_wallet_topup TO checksops, authenticated;
GRANT SELECT ON TABLE public.wallet_topup_pulls TO checksops, authenticated;

-- 3a) A member turns one robot on (with their fresh code) or off.
CREATE OR REPLACE FUNCTION public.aws_set_wallet_topup(p_tenant_id uuid, p_kind text, p_enabled boolean,
                                                       p_stepup_log_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_stepup uuid;
  v_row public.tenant_wallet_topup%ROWTYPE;
BEGIN
  IF p_tenant_id IS NULL OR p_enabled IS NULL OR p_kind IS NULL OR p_kind NOT IN ('daily', 'early') THEN
    RAISE EXCEPTION 'wallet_topup_invalid' USING ERRCODE = '22023';
  END IF;
  -- Every member of the company may turn a robot on or off; the platform owner only off.
  IF v_user IS NULL OR NOT (
    EXISTS (SELECT 1 FROM public.tenant_users tu WHERE tu.tenant_id = p_tenant_id AND tu.user_id = v_user)
    OR (NOT p_enabled AND COALESCE(public.is_platform_owner(), false)
        AND EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = p_tenant_id))
  ) THEN
    RAISE EXCEPTION 'wallet_topup_forbidden' USING ERRCODE = '42501';
  END IF;

  IF p_enabled THEN
    -- The caller's own step-up for this company, verified by the server within the last 900 seconds.
    SELECT s.id INTO v_stepup
      FROM public.financial_stepup_log s
     WHERE s.id = p_stepup_log_id
       AND s.user_id = v_user
       AND s.tenant_id = p_tenant_id
       AND s.action_key = 'wallet.topup_authorize'
       AND s.factor_type = 'totp'
       AND s.succeeded IS TRUE
       AND (s.metadata->>'source') = 'app_financial_totp'
       AND NULLIF(btrim(s.metadata->>'login_session'), '') IS NOT NULL
       AND s.created_at > clock_timestamp() - make_interval(secs => 900)
       AND s.created_at <= clock_timestamp();
    IF v_stepup IS NULL THEN
      RAISE EXCEPTION 'wallet_topup_stepup_required' USING ERRCODE = '42501';
    END IF;
    INSERT INTO public.tenant_wallet_topup AS w (tenant_id) VALUES (p_tenant_id)
    ON CONFLICT (tenant_id) DO NOTHING;
    IF p_kind = 'daily' THEN
      UPDATE public.tenant_wallet_topup w
         SET daily_enabled = true, daily_enabled_by = v_user, daily_enabled_at = now(), daily_stepup_log_id = v_stepup,
             stopped_at = NULL, stopped_reason = NULL, updated_at = now()
       WHERE w.tenant_id = p_tenant_id
      RETURNING w.* INTO v_row;
    ELSE
      UPDATE public.tenant_wallet_topup w
         SET early_enabled = true, early_enabled_by = v_user, early_enabled_at = now(), early_stepup_log_id = v_stepup,
             stopped_at = NULL, stopped_reason = NULL, updated_at = now()
       WHERE w.tenant_id = p_tenant_id
      RETURNING w.* INTO v_row;
    END IF;
  ELSE
    -- Turning off needs no code. The last turn-on stays recorded.
    IF p_kind = 'daily' THEN
      UPDATE public.tenant_wallet_topup w SET daily_enabled = false, updated_at = now()
       WHERE w.tenant_id = p_tenant_id AND w.daily_enabled
      RETURNING w.* INTO v_row;
    ELSE
      UPDATE public.tenant_wallet_topup w SET early_enabled = false, updated_at = now()
       WHERE w.tenant_id = p_tenant_id AND w.early_enabled
      RETURNING w.* INTO v_row;
    END IF;
    IF v_row.tenant_id IS NULL THEN
      SELECT * INTO v_row FROM public.tenant_wallet_topup w WHERE w.tenant_id = p_tenant_id;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'ok', true, 'tenant_id', p_tenant_id,
    'daily_enabled', COALESCE(v_row.daily_enabled, false),
    'early_enabled', COALESCE(v_row.early_enabled, false),
    'stopped_at', v_row.stopped_at, 'stopped_reason', v_row.stopped_reason);
END
$$;

-- 3b) The job takes one pull: the robot must be on, the member still in the company, and the amount within the limits.
CREATE OR REPLACE FUNCTION public.aws_wallet_topup_claim(p_tenant_id uuid, p_kind text, p_check_id uuid,
                                                         p_amount_cents bigint, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_now timestamptz := COALESCE(p_now, now());
  v_date date := (COALESCE(p_now, now()) AT TIME ZONE 'UTC')::date;
  v_robot public.tenant_wallet_topup%ROWTYPE;
  v_settings public.tenant_wallet_funding_settings%ROWTYPE;
  v_member uuid;
  v_stepup uuid;
  v_used bigint;
  v_amount bigint;
  v_id uuid;
BEGIN
  IF p_tenant_id IS NULL OR p_kind IS NULL OR p_kind NOT IN ('daily', 'early') THEN
    RAISE EXCEPTION 'wallet_topup_invalid' USING ERRCODE = '22023';
  END IF;
  IF p_amount_cents IS NULL OR p_amount_cents <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'nothing_to_pull');
  END IF;
  -- One take per company at a time: the robot row is locked for the rest of the transaction.
  SELECT * INTO v_robot FROM public.tenant_wallet_topup w WHERE w.tenant_id = p_tenant_id FOR UPDATE;
  IF NOT FOUND OR (p_kind = 'daily' AND NOT v_robot.daily_enabled) OR (p_kind = 'early' AND NOT v_robot.early_enabled)
  THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'robot_off');
  END IF;
  IF p_kind = 'daily' THEN
    v_member := v_robot.daily_enabled_by; v_stepup := v_robot.daily_stepup_log_id;
  ELSE
    v_member := v_robot.early_enabled_by; v_stepup := v_robot.early_stepup_log_id;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.tenant_users tu WHERE tu.tenant_id = p_tenant_id AND tu.user_id = v_member) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'member_gone');
  END IF;
  SELECT * INTO v_settings FROM public.tenant_wallet_funding_settings s WHERE s.tenant_id = p_tenant_id;
  IF NOT FOUND OR v_settings.funding_bank_account_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'no_funding_bank');
  END IF;
  IF p_kind = 'early' THEN
    IF p_check_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.check_intake_items c WHERE c.id = p_check_id AND c.tenant_id = p_tenant_id
    ) THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'early_check_invalid');
    END IF;
    IF EXISTS (SELECT 1 FROM public.wallet_topup_pulls p WHERE p.kind = 'early' AND p.check_id = p_check_id) THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'early_already_pulled');
    END IF;
  ELSIF p_check_id IS NOT NULL THEN
    RAISE EXCEPTION 'wallet_topup_invalid' USING ERRCODE = '22023';
  ELSIF EXISTS (SELECT 1 FROM public.wallet_topup_pulls p
                 WHERE p.kind = 'daily' AND p.tenant_id = p_tenant_id AND p.business_date = v_date) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'daily_already_pulled');
  END IF;
  -- The company's own caps: per transfer, and per UTC day across both robots (a failed pull moved nothing).
  SELECT COALESCE(sum(p.amount_cents), 0) INTO v_used
    FROM public.wallet_topup_pulls p
   WHERE p.tenant_id = p_tenant_id AND p.business_date = v_date AND p.status <> 'failed';
  v_amount := LEAST(p_amount_cents, v_settings.maximum_single_pull_cents,
                    GREATEST(v_settings.maximum_daily_pull_cents - v_used, 0));
  IF v_amount <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'limit_reached');
  END IF;
  INSERT INTO public.wallet_topup_pulls (tenant_id, kind, check_id, business_date, amount_cents, status, acted_as,
                                         stepup_log_id, created_at, updated_at)
  VALUES (p_tenant_id, p_kind, CASE WHEN p_kind = 'early' THEN p_check_id END, v_date, v_amount, 'claimed', v_member,
          v_stepup, v_now, now())
  RETURNING id INTO v_id;
  IF p_kind = 'early' THEN
    INSERT INTO public.check_audit_log (check_id, tenant_id, actor_id, event_type, event_description, event_data)
    VALUES (p_check_id, p_tenant_id, NULL, 'wallet_topup_early_claimed',
            'Pull early started: money is being moved from the company''s bank to its wallet for this check',
            jsonb_build_object('pull_id', v_id, 'amount_cents', v_amount, 'automatic', true, 'source', 'sql199'));
  END IF;
  RETURN jsonb_build_object('ok', true, 'pull_id', v_id, 'amount_cents', v_amount, 'acted_as', v_member,
                            'stepup_log_id', v_stepup,
                            'funding_bank_account_id', v_settings.funding_bank_account_id);
END
$$;

-- 3c) The job records what happened to a pull; a refused or returned pull stops both robots.
CREATE OR REPLACE FUNCTION public.aws_wallet_topup_finish(p_pull_id uuid, p_status text, p_moov_transfer_id text,
                                                          p_error text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_row public.wallet_topup_pulls%ROWTYPE;
  v_stopped boolean := false;
BEGIN
  IF p_pull_id IS NULL OR p_status IS NULL
     OR p_status NOT IN ('submitted', 'completed', 'failed', 'returned', 'unknown') THEN
    RAISE EXCEPTION 'wallet_topup_finish_invalid' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_row FROM public.wallet_topup_pulls p WHERE p.id = p_pull_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'wallet_topup_pull_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_row.status IN ('completed', 'failed', 'returned') THEN
    RAISE EXCEPTION 'wallet_topup_pull_final' USING ERRCODE = '55000';
  END IF;
  IF v_row.status = 'claimed' AND p_status NOT IN ('submitted', 'failed', 'unknown') THEN
    RAISE EXCEPTION 'wallet_topup_finish_invalid' USING ERRCODE = '22023';
  END IF;
  IF v_row.status = 'submitted' AND p_status = 'unknown' THEN
    RAISE EXCEPTION 'wallet_topup_finish_invalid' USING ERRCODE = '22023';
  END IF;
  UPDATE public.wallet_topup_pulls p
     SET status = p_status,
         moov_transfer_id = COALESCE(NULLIF(btrim(p_moov_transfer_id), ''), p.moov_transfer_id),
         last_error = CASE WHEN p_status IN ('submitted', 'completed') THEN NULL ELSE left(p_error, 500) END,
         finished_at = CASE WHEN p_status IN ('completed', 'failed', 'returned') THEN now() END,
         updated_at = now()
   WHERE p.id = p_pull_id
  RETURNING p.* INTO v_row;
  -- A returned pull, or a failed one that reached Moov, stops both robots; one that failed before Moov gave it a
  -- transfer id was never sent and stops nothing.
  IF p_status = 'returned' OR (p_status = 'failed' AND v_row.moov_transfer_id IS NOT NULL) THEN
    UPDATE public.tenant_wallet_topup w
       SET daily_enabled = false, early_enabled = false, stopped_at = now(),
           stopped_reason = CASE WHEN p_status = 'returned' THEN 'pull_returned' ELSE 'pull_failed' END,
           updated_at = now()
     WHERE w.tenant_id = v_row.tenant_id;
    v_stopped := true;
  END IF;
  IF v_row.kind = 'early' AND v_row.check_id IS NOT NULL AND p_status IN ('completed', 'failed', 'returned') THEN
    INSERT INTO public.check_audit_log (check_id, tenant_id, actor_id, event_type, event_description, event_data)
    VALUES (v_row.check_id, v_row.tenant_id, NULL, 'wallet_topup_early_' || p_status,
            CASE p_status
              WHEN 'completed' THEN 'Pull early finished: the money is in the wallet'
              WHEN 'returned' THEN 'Pull early came back: the bank returned it; both wallet top-up robots are off'
              WHEN 'failed' THEN CASE WHEN v_stopped
                THEN 'Pull early failed: nothing was moved; both wallet top-up robots are off'
                ELSE 'Pull early failed before it was sent: nothing was moved' END END,
            jsonb_build_object('pull_id', v_row.id, 'amount_cents', v_row.amount_cents, 'automatic', true,
                               'robots_stopped', v_stopped, 'source', 'sql199'));
  END IF;
  RETURN jsonb_build_object('ok', true, 'pull_id', v_row.id, 'status', v_row.status, 'robots_stopped', v_stopped);
END
$$;

-- 3d) The pulls the job still has to follow up.
CREATE OR REPLACE FUNCTION public.aws_wallet_topup_open_pulls(p_tenant_ids uuid[])
RETURNS TABLE (
  pull_id uuid, tenant_id uuid, kind text, check_id uuid, amount_cents bigint, status text, moov_transfer_id text,
  acted_as uuid, created_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
  SELECT p.id, p.tenant_id, p.kind, p.check_id, p.amount_cents, p.status, p.moov_transfer_id, p.acted_as, p.created_at
    FROM public.wallet_topup_pulls p
   WHERE p_tenant_ids IS NOT NULL
     AND p.tenant_id = ANY (p_tenant_ids)
     AND p.status IN ('claimed', 'submitted', 'unknown')
   ORDER BY p.created_at, p.id
$$;

-- 4) SQL 197's claim, replaced in place with one more condition: a check whose early pull has not landed waits.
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
    SELECT a.check_id, a.tenant_id, a.send_key, a.snapshot, a.enabled_by, a.stepup_log_id,
           dep.cleared, dep.accepted_at, bd.business_days
      FROM public.check_auto_payouts a
      JOIN public.check_intake_items c ON c.id = a.check_id AND c.tenant_id = a.tenant_id
     CROSS JOIN LATERAL (
       SELECT EXISTS (
                SELECT 1 FROM public.checkalt_deposits d
                 WHERE d.check_intake_item_id = a.check_id
                   AND d.tenant_id = c.tenant_id
                   AND lower(d.status) = 'cleared'
              ) AS cleared,
              -- Accepted by Check Alt: submitted (after any approval), with Check Alt's reference; the latest one.
              (SELECT max(GREATEST(d.submitted_at, d.approved_at)) FROM public.checkalt_deposits d
                WHERE d.check_intake_item_id = a.check_id
                  AND d.tenant_id = c.tenant_id
                  AND lower(d.status) = 'submitted'
                  AND d.checkalt_reference IS NOT NULL
                  AND d.submitted_at IS NOT NULL) AS accepted_at,
              EXISTS (
                SELECT 1 FROM public.checkalt_deposits x
                 WHERE x.check_intake_item_id = a.check_id
                   AND lower(x.status) IN ('returned', 'rejected')
              ) AS came_back
     ) dep
     CROSS JOIN LATERAL (
       -- Monday to Friday UTC dates after the acceptance date, up to and including the run's date; no holidays. Any 14
       -- days hold more than 4 of them, so counting at most 14 decides the same.
       SELECT count(*)::integer AS business_days
         FROM generate_series(1, LEAST(((v_now AT TIME ZONE 'UTC')::date - (dep.accepted_at AT TIME ZONE 'UTC')::date), 14)) g(n)
        WHERE extract(isodow FROM ((dep.accepted_at AT TIME ZONE 'UTC')::date + g.n)) < 6
     ) bd
     WHERE a.enabled
       AND a.status = 'armed'
       AND a.tenant_id = ANY (p_tenant_ids)
       AND (dep.cleared
            OR (dep.accepted_at IS NOT NULL AND NOT dep.came_back AND bd.business_days >= 4))
       -- SQL 199: the check's early pull has not landed yet; the payout waits (the row stays armed).
       AND NOT EXISTS (
         SELECT 1 FROM public.wallet_topup_pulls p
          WHERE p.kind = 'early'
            AND p.check_id = a.check_id
            AND p.status IN ('claimed', 'submitted', 'unknown')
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
      IF r.cleared THEN
        INSERT INTO public.check_audit_log (check_id, tenant_id, actor_id, event_type, event_description, event_data)
        VALUES (r.check_id, r.tenant_id, NULL, 'auto_payout_claimed',
                'Automatic payout started: the deposit cleared',
                jsonb_build_object('send_key', v_key, 'total_cents', (r.snapshot->>'total_cents')::bigint,
                                   'automatic', true, 'source', 'sql196'));
      ELSE
        -- Paid on the owner's fallback, not because the deposit cleared.
        INSERT INTO public.check_audit_log (check_id, tenant_id, actor_id, event_type, event_description, event_data)
        VALUES (r.check_id, r.tenant_id, NULL, 'auto_payout_claimed',
                'Automatic payout started: 4 business days passed since Check Alt accepted the deposit',
                jsonb_build_object('send_key', v_key, 'total_cents', (r.snapshot->>'total_cents')::bigint,
                                   'reason', 'deposit_age_fallback', 'accepted_at', r.accepted_at,
                                   'business_days', r.business_days, 'automatic', true, 'source', 'sql197'));
      END IF;
      check_id := r.check_id; tenant_id := r.tenant_id; send_key := v_key; snapshot := r.snapshot;
      enabled_by := r.enabled_by; stepup_log_id := r.stepup_log_id; claimed_at := v_now;
      RETURN NEXT;
    END IF;
  END LOOP;
END
$$;

REVOKE ALL ON FUNCTION public.aws_set_wallet_topup(uuid, text, boolean, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.aws_wallet_topup_claim(uuid, text, uuid, bigint, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.aws_wallet_topup_finish(uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.aws_wallet_topup_open_pulls(uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.aws_auto_payouts_claim(timestamptz, integer, uuid[]) FROM PUBLIC;

DO $sql199_revoke$
DECLARE
  v_role text;
  v_fn text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = v_role) THEN
      FOREACH v_fn IN ARRAY ARRAY[
        'public.aws_set_wallet_topup(uuid, text, boolean, uuid)',
        'public.aws_wallet_topup_claim(uuid, text, uuid, bigint, timestamptz)',
        'public.aws_wallet_topup_finish(uuid, text, text, text)',
        'public.aws_wallet_topup_open_pulls(uuid[])',
        'public.aws_auto_payouts_claim(timestamptz, integer, uuid[])'] LOOP
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM %I', v_fn, v_role);
      END LOOP;
    END IF;
  END LOOP;
END
$sql199_revoke$;

GRANT EXECUTE ON FUNCTION public.aws_set_wallet_topup(uuid, text, boolean, uuid) TO checksops, authenticated;
GRANT EXECUTE ON FUNCTION public.aws_wallet_topup_claim(uuid, text, uuid, bigint, timestamptz) TO checksops;
GRANT EXECUTE ON FUNCTION public.aws_wallet_topup_finish(uuid, text, text, text) TO checksops;
GRANT EXECUTE ON FUNCTION public.aws_wallet_topup_open_pulls(uuid[]) TO checksops;
GRANT EXECUTE ON FUNCTION public.aws_auto_payouts_claim(timestamptz, integer, uuid[]) TO checksops;

COMMENT ON FUNCTION public.aws_set_wallet_topup(uuid, text, boolean, uuid) IS
  'SQL 199: a member of the company turns the daily or early wallet top-up robot on with their own wallet.topup_authorize step-up of the last 900 seconds, or off with none; the platform owner may only turn off.';
COMMENT ON FUNCTION public.aws_wallet_topup_claim(uuid, text, uuid, bigint, timestamptz) IS
  'SQL 199: the top-up job takes one pull for a company whose robot is on, capped at the company''s maximum per transfer and per UTC day; one daily pull per date, one early pull per check. checksops only.';
COMMENT ON FUNCTION public.aws_wallet_topup_finish(uuid, text, text, text) IS
  'SQL 199: the top-up job records a pull''s outcome; a returned pull, or a failed one that reached Moov (it has a transfer id), turns both robots of the company off. checksops only.';
COMMENT ON FUNCTION public.aws_wallet_topup_open_pulls(uuid[]) IS
  'SQL 199: the claimed, submitted or unknown pulls of the listed companies, oldest first. checksops only.';
COMMENT ON FUNCTION public.aws_auto_payouts_claim(timestamptz, integer, uuid[]) IS
  'SQL 199 (replaces SQL 197''s): the automatic payout job takes up to p_limit (1-200) armed checks of the given companies whose own deposit is cleared, or was accepted by Check Alt (submitted, with its reference) at least 4 business days (Monday to Friday, UTC dates, no holidays) before the run and no deposit of the check came back returned or rejected, and whose early wallet pull (SQL 199) is not still claimed, submitted or unknown; a check that is not in the Deposited stage, that a payment was already sent from, or whose shares or amount changed since the turn-on becomes stale, one whose shares exceed the check over_allocated, the rest are stamped claimed (send_key set once) before they are returned, with an audit row that says whether the deposit cleared or the 4-business-day fallback paid it. A check is never returned twice. checksops only.';
