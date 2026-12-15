-- SQL 195: a company's one-time opt-in to automatic check deposits, the database side. AWS only: nothing under
-- supabase/migrations changes.
--
-- Why (owner 2026-12-15): a scheduled job with no signed-in user is to submit check deposits for the companies that
-- opted in. Today every deposit needs the signed-in member's own fresh authenticator code
-- (aws/functions/api/providers/production/checkalt-authz.mjs loadSessionCheckAltStepUp reads public.financial_stepup_log,
-- which SQL 97 lets only the server write and SQL 106 makes append-only). A job cannot enter a code, so a company opts
-- in once, by a person who has just entered one, and that recorded opt-in is what later authorizes the job. Owner
-- decisions: no dollar limit per check; a temporary rollout to two companies; every member of an opted-in company
-- benefits; a kill switch must exist. This file adds only where the opt-in is kept, how it is turned on and off, and its
-- audit. It adds no job and no schedule, and it changes no existing function, table, policy, grant, trigger or row.
--
-- What this file does:
-- 1) A new table public.tenant_auto_deposit_optins, at most one row per company:
--      tenant_id uuid PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE; enabled boolean NOT NULL;
--      enabled_by uuid, enabled_at timestamptz and stepup_log_id uuid REFERENCES public.financial_stepup_log(id) (who
--      turned it on, when, and the step-up row that authorized it; kept after a later turn-off as the record of the last
--      turn-on); disabled_by uuid, disabled_at timestamptz (who turned it off and when; cleared by the next turn-on);
--      updated_at timestamptz NOT NULL DEFAULT now(). CHECK tenant_auto_deposit_optins_enabled_authorized: an enabled
--      row always names who, when and the step-up row.
--    ROW LEVEL SECURITY on. One SELECT policy, aws_select_tenant_auto_deposit_optins, TO authenticated, the
--    tenant-scoped SELECT policy of aws/rls/sql/12_final_select_policies.sql as SQL 173 uses it
--    (aws_is_cross_tenant_reader() OR aws_can_access_tenant(tenant_id): the company's members and the platform owner).
--    No INSERT, UPDATE or DELETE policy. Grants: every non-owner grant revoked (the database's default privileges for a
--    new table included, as SQL 141 and SQL 173), then SELECT only to checksops and authenticated. Every write goes
--    through the setter below.
-- 2) A new append-only audit table public.tenant_auto_deposit_optin_audit, one row per change of a company's opt-in:
--      id uuid PRIMARY KEY DEFAULT gen_random_uuid(); tenant_id uuid NOT NULL (no foreign key: the audit outlives the
--      company's row); actor_id uuid (auth.uid() of the request that made the change); operation text NOT NULL, one of
--      INSERT, UPDATE, DELETE; old_enabled, new_enabled boolean; stepup_log_id uuid (the step-up row behind a turn-on,
--      NULL for a turn-off); created_at timestamptz NOT NULL DEFAULT now(). One index (tenant_id, created_at DESC).
--    Protected as SQL 96's and SQL 98's public.tenant_pricing_audit is: ROW LEVEL SECURITY on, the same SELECT policy
--    (aws_select_tenant_auto_deposit_optin_audit), no write policy, every non-owner grant revoked and SELECT only for
--    checksops and authenticated, so no application role can INSERT, UPDATE, DELETE or TRUNCATE it. It is written only
--    by the trigger function below (SECURITY DEFINER, owned by the applying login).
-- 3) Three new functions (search_path = public, row_security = off, owned by the applying login like the other
--    aws/workflows/sql DEFINER functions). Nothing existing is replaced.
--      a) public.aws_tenant_auto_deposit_optin_audit_row() RETURNS trigger (plpgsql, SECURITY DEFINER; EXECUTE for the
--         owner only) and the trigger aws_tenant_auto_deposit_optin_audit AFTER INSERT OR UPDATE OR DELETE on
--         public.tenant_auto_deposit_optins FOR EACH ROW: every insert and delete, and every update that changes enabled
--         or stepup_log_id, writes one audit row, whatever path made the change.
--      b) public.aws_set_tenant_auto_deposit_optin(p_tenant_id uuid, p_enabled boolean) RETURNS jsonb (plpgsql,
--         VOLATILE, SECURITY DEFINER):
--           inputs: both present, else 22023 auto_deposit_optin_invalid;
--           caller: the signed-in user (auth.uid(), request.app_user_id as the API sets it) is a member of
--             p_tenant_id (any tenant_users row for it; the role column is ignored, the membership test of SQL 90's
--             aws_is_tenant_member: owner 2026-12-15, "Any user from those companies can use this automation") or,
--             for turning OFF only, the platform owner (public.is_platform_owner()); else 42501
--             auto_deposit_optin_forbidden (the same answer with no signed-in user). The platform owner cannot turn
--             an opt-in on: the consent comes from the company;
--           the company exists, else P0002 auto_deposit_optin_tenant_not_found;
--           turning ON also needs the caller's own step-up: the newest public.financial_stepup_log row with
--             user_id = auth.uid(), tenant_id = p_tenant_id, action_key 'deposit.auto_optin', factor_type 'totp',
--             succeeded true, metadata.source 'app_financial_totp' (the rows SQL 97 lets only the server write, right
--             after it verified the code) and created_at within the last 900 seconds (not in the future), else 42501
--             auto_deposit_optin_stepup_required. The row is upserted: enabled true, enabled_by, enabled_at now(),
--             stepup_log_id that row's id, disabled_by and disabled_at cleared;
--           turning OFF needs no step-up (a kill switch always works) and is allowed to every member of the company
--             and to the platform owner: enabled false, disabled_by, disabled_at now(); the last turn-on stays
--             recorded. A company with no row gets a disabled one. Turning off what is already off changes nothing;
--           returns {ok, tenant_id, enabled, stepup_log_id}.
--      c) public.aws_tenant_auto_deposit_optin(p_tenant_id uuid) RETURNS boolean (sql, STABLE, SECURITY DEFINER): the
--         company's enabled flag, false when it has no row (or p_tenant_id is NULL). The read for the job and the API,
--         whatever the caller may otherwise read, as SQL 98's aws_tenant_deposits_enabled(uuid).
--    EXECUTE on all three: REVOKE ALL FROM PUBLIC, and from anon, authenticated and service_role where those roles
--    exist; then GRANT EXECUTE on b) and c) TO checksops, authenticated, as SQL 98 grants its switch's reader and setter.
--
-- The action key 'deposit.auto_optin' is new. public.financial_stepup_log.action_key is plain text with no CHECK
-- constraint (aws/write-path/sql/37_financial_stepup_log.sql; supabase/migrations/20260901202134), so no constraint
-- changes here. The server's own allow-list of action keys (aws/functions/api/auth-financial-totp.mjs) does not know
-- the key yet: until a later, separate API change records such a step-up, nobody can turn an opt-in on, and turning one
-- off already works.
--
-- Not changed: no existing table, column, constraint, index, policy, grant, function or row. public.tenants,
-- public.tenant_users and public.financial_stepup_log are only read; the two foreign keys add PostgreSQL's internal
-- referential triggers on tenants and financial_stepup_log, as SQL 141's and SQL 173's do. Nothing reads either new
-- table until the API and the job do.
--
-- Refuses (55000):
--   sql195_prerequisite_missing     public.tenants, public.tenant_users, public.financial_stepup_log, the columns the
--                                   functions read, is_platform_owner(), aws_can_access_tenant(uuid),
--                                   aws_is_cross_tenant_reader(), auth.uid(), gen_random_uuid(), the role checksops or
--                                   authenticated, or SQL 97's server-writer guard (the function
--                                   aws_financial_stepup_log_writer_guard() and its trigger on financial_stepup_log) is
--                                   missing: without that guard a step-up row would not prove a verified code;
--   sql195_definer_cannot_read      the applying login does not own tenants, tenant_users and financial_stepup_log
--                                   without FORCE ROW LEVEL SECURITY and is neither a superuser nor BYPASSRLS (a DEFINER
--                                   filtered by row security could not find the member or the step-up);
--   sql195_unexpected_table         one of the two tables already exists with other columns than this file creates.
-- The release engine (release-sql-specs.mjs) additionally refuses before the file runs when a table, the trigger or a
-- function already exists other than as intended, and without SQL 97 and SQL 106 in place. When every object is already
-- in place the file notices sql195_already_current.
-- Idempotent: CREATE TABLE / INDEX IF NOT EXISTS, DROP POLICY IF EXISTS before CREATE POLICY, DROP TRIGGER IF EXISTS
-- before CREATE TRIGGER, the ACL reset, CREATE OR REPLACE FUNCTION; a REVOKE or GRANT already in place is a no-op.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.

DO $sql195_prereq$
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
      ('financial_stepup_log', 'action_key'), ('financial_stepup_log', 'created_at'),
      ('financial_stepup_log', 'factor_type'), ('financial_stepup_log', 'id'), ('financial_stepup_log', 'metadata'),
      ('financial_stepup_log', 'succeeded'), ('financial_stepup_log', 'tenant_id'), ('financial_stepup_log', 'user_id'),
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
    RAISE EXCEPTION 'sql195_prerequisite_missing: %', array_to_string(v_missing, ', ') USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class t
    JOIN pg_catalog.pg_roles me ON me.rolname = current_user
    WHERE t.oid IN ('public.tenants'::regclass, 'public.tenant_users'::regclass, 'public.financial_stepup_log'::regclass)
      AND NOT (me.rolsuper OR me.rolbypassrls
               OR (pg_catalog.pg_has_role(current_user, t.relowner, 'USAGE') AND NOT t.relforcerowsecurity))
  ) THEN
    RAISE EXCEPTION 'sql195_definer_cannot_read: the applying login must own public.tenants, public.tenant_users and public.financial_stepup_log (no FORCE ROW LEVEL SECURITY), or be a superuser or BYPASSRLS'
      USING ERRCODE = '55000';
  END IF;

  IF pg_catalog.to_regclass('public.tenant_auto_deposit_optins') IS NOT NULL THEN
    SELECT array_agg(a.attname::text ORDER BY a.attname) INTO v_cols
    FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = 'public.tenant_auto_deposit_optins'::regclass AND a.attnum > 0 AND NOT a.attisdropped;
    IF v_cols IS DISTINCT FROM ARRAY['disabled_at', 'disabled_by', 'enabled', 'enabled_at', 'enabled_by', 'stepup_log_id',
                                     'tenant_id', 'updated_at']::text[] THEN
      RAISE EXCEPTION 'sql195_unexpected_table: public.tenant_auto_deposit_optins has columns %', v_cols USING ERRCODE = '55000';
    END IF;
  END IF;
  IF pg_catalog.to_regclass('public.tenant_auto_deposit_optin_audit') IS NOT NULL THEN
    SELECT array_agg(a.attname::text ORDER BY a.attname) INTO v_cols
    FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = 'public.tenant_auto_deposit_optin_audit'::regclass AND a.attnum > 0 AND NOT a.attisdropped;
    IF v_cols IS DISTINCT FROM ARRAY['actor_id', 'created_at', 'id', 'new_enabled', 'old_enabled', 'operation',
                                     'stepup_log_id', 'tenant_id']::text[] THEN
      RAISE EXCEPTION 'sql195_unexpected_table: public.tenant_auto_deposit_optin_audit has columns %', v_cols USING ERRCODE = '55000';
    END IF;
  END IF;
  IF pg_catalog.to_regclass('public.tenant_auto_deposit_optins') IS NOT NULL
     AND pg_catalog.to_regclass('public.tenant_auto_deposit_optin_audit') IS NOT NULL
     AND pg_catalog.to_regprocedure('public.aws_tenant_auto_deposit_optin_audit_row()') IS NOT NULL
     AND pg_catalog.to_regprocedure('public.aws_set_tenant_auto_deposit_optin(uuid, boolean)') IS NOT NULL
     AND pg_catalog.to_regprocedure('public.aws_tenant_auto_deposit_optin(uuid)') IS NOT NULL THEN
    RAISE NOTICE 'sql195_already_current';
  END IF;
END
$sql195_prereq$;

-- 1) The opt-in, at most one row per company.
CREATE TABLE IF NOT EXISTS public.tenant_auto_deposit_optins (
  tenant_id uuid PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE,
  enabled boolean NOT NULL,
  enabled_by uuid,
  enabled_at timestamptz,
  stepup_log_id uuid REFERENCES public.financial_stepup_log(id),
  disabled_by uuid,
  disabled_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tenant_auto_deposit_optins_enabled_authorized
    CHECK (NOT enabled OR (enabled_by IS NOT NULL AND enabled_at IS NOT NULL AND stepup_log_id IS NOT NULL))
);
ALTER TABLE public.tenant_auto_deposit_optins ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS aws_select_tenant_auto_deposit_optins ON public.tenant_auto_deposit_optins;
CREATE POLICY aws_select_tenant_auto_deposit_optins ON public.tenant_auto_deposit_optins
  FOR SELECT TO authenticated
  USING (public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id));
COMMENT ON TABLE public.tenant_auto_deposit_optins IS
  'SQL 195: a company''s opt-in to automatic check deposits by the scheduled job (enabled), who turned it on with which step-up row, who turned it off. Written only through aws_set_tenant_auto_deposit_optin; members read their company''s row.';

-- 2) Its append-only audit.
CREATE TABLE IF NOT EXISTS public.tenant_auto_deposit_optin_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  actor_id uuid,
  operation text NOT NULL,
  old_enabled boolean,
  new_enabled boolean,
  stepup_log_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tenant_auto_deposit_optin_audit_operation CHECK (operation IN ('INSERT', 'UPDATE', 'DELETE'))
);
CREATE INDEX IF NOT EXISTS tenant_auto_deposit_optin_audit_tenant_idx
  ON public.tenant_auto_deposit_optin_audit (tenant_id, created_at DESC);
ALTER TABLE public.tenant_auto_deposit_optin_audit ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS aws_select_tenant_auto_deposit_optin_audit ON public.tenant_auto_deposit_optin_audit;
CREATE POLICY aws_select_tenant_auto_deposit_optin_audit ON public.tenant_auto_deposit_optin_audit
  FOR SELECT TO authenticated
  USING (public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id));
COMMENT ON TABLE public.tenant_auto_deposit_optin_audit IS
  'SQL 195: append-only audit of automatic-deposit opt-in changes (who, company, old -> new, the step-up row behind a turn-on). Written only by aws_tenant_auto_deposit_optin_audit_row.';

-- No grant but the owner's on either table (the default privileges of a new table included), then SELECT for checksops
-- and authenticated.
DO $sql195_table_acl$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT DISTINCT c.oid::regclass AS tbl, a.grantee
    FROM pg_catalog.pg_class c
    CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
    WHERE c.oid IN ('public.tenant_auto_deposit_optins'::regclass, 'public.tenant_auto_deposit_optin_audit'::regclass)
      AND a.grantee <> c.relowner
  LOOP
    IF r.grantee = 0 THEN
      EXECUTE format('REVOKE ALL ON TABLE %s FROM PUBLIC', r.tbl);
    ELSE
      EXECUTE format('REVOKE ALL ON TABLE %s FROM %I', r.tbl, pg_catalog.pg_get_userbyid(r.grantee));
    END IF;
  END LOOP;
END
$sql195_table_acl$;
GRANT SELECT ON TABLE public.tenant_auto_deposit_optins TO checksops, authenticated;
GRANT SELECT ON TABLE public.tenant_auto_deposit_optin_audit TO checksops, authenticated;

-- 3a) Every change of an opt-in, by any path, is audited (who, company, old -> new, the step-up row).
CREATE OR REPLACE FUNCTION public.aws_tenant_auto_deposit_optin_audit_row()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.tenant_auto_deposit_optin_audit (tenant_id, actor_id, operation, old_enabled, new_enabled, stepup_log_id)
    VALUES (NEW.tenant_id, auth.uid(), 'INSERT', NULL, NEW.enabled, CASE WHEN NEW.enabled THEN NEW.stepup_log_id END);
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO public.tenant_auto_deposit_optin_audit (tenant_id, actor_id, operation, old_enabled, new_enabled, stepup_log_id)
    VALUES (OLD.tenant_id, auth.uid(), 'DELETE', OLD.enabled, NULL, NULL);
  ELSIF NEW.enabled IS DISTINCT FROM OLD.enabled OR NEW.stepup_log_id IS DISTINCT FROM OLD.stepup_log_id THEN
    INSERT INTO public.tenant_auto_deposit_optin_audit (tenant_id, actor_id, operation, old_enabled, new_enabled, stepup_log_id)
    VALUES (NEW.tenant_id, auth.uid(), 'UPDATE', OLD.enabled, NEW.enabled, CASE WHEN NEW.enabled THEN NEW.stepup_log_id END);
  END IF;
  RETURN NULL;
END
$$;

DROP TRIGGER IF EXISTS aws_tenant_auto_deposit_optin_audit ON public.tenant_auto_deposit_optins;
CREATE TRIGGER aws_tenant_auto_deposit_optin_audit
  AFTER INSERT OR UPDATE OR DELETE ON public.tenant_auto_deposit_optins
  FOR EACH ROW
  EXECUTE FUNCTION public.aws_tenant_auto_deposit_optin_audit_row();

-- 3b) The only write path: a member of the company turns the opt-in on (with a fresh step-up of their own) or off; the
-- platform owner can only turn it off (no step-up for off: a kill switch always works).
CREATE OR REPLACE FUNCTION public.aws_set_tenant_auto_deposit_optin(p_tenant_id uuid, p_enabled boolean)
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
  v_row public.tenant_auto_deposit_optins%ROWTYPE;
BEGIN
  IF p_tenant_id IS NULL OR p_enabled IS NULL THEN
    RAISE EXCEPTION 'auto_deposit_optin_invalid' USING ERRCODE = '22023';
  END IF;
  -- Every member of the company (the role is ignored, SQL 90) may turn it on or off; the platform owner only off.
  IF v_user IS NULL OR NOT (
    EXISTS (
      SELECT 1 FROM public.tenant_users tu
       WHERE tu.tenant_id = p_tenant_id
         AND tu.user_id = v_user
    )
    OR (NOT p_enabled AND COALESCE(public.is_platform_owner(), false))
  ) THEN
    RAISE EXCEPTION 'auto_deposit_optin_forbidden' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = p_tenant_id) THEN
    RAISE EXCEPTION 'auto_deposit_optin_tenant_not_found' USING ERRCODE = 'P0002';
  END IF;

  IF p_enabled THEN
    -- The caller's own step-up for this company and this action, verified by the server within the last 900 seconds.
    SELECT s.id INTO v_stepup
      FROM public.financial_stepup_log s
     WHERE s.user_id = v_user
       AND s.tenant_id = p_tenant_id
       AND s.action_key = 'deposit.auto_optin'
       AND s.factor_type = 'totp'
       AND s.succeeded IS TRUE
       AND (s.metadata->>'source') = 'app_financial_totp'
       AND s.created_at > clock_timestamp() - make_interval(secs => 900)
       AND s.created_at <= clock_timestamp()
     ORDER BY s.created_at DESC, s.id
     LIMIT 1;
    IF v_stepup IS NULL THEN
      RAISE EXCEPTION 'auto_deposit_optin_stepup_required' USING ERRCODE = '42501';
    END IF;
    INSERT INTO public.tenant_auto_deposit_optins AS o
      (tenant_id, enabled, enabled_by, enabled_at, stepup_log_id)
    VALUES (p_tenant_id, true, v_user, now(), v_stepup)
    ON CONFLICT (tenant_id) DO UPDATE
       SET enabled = true, enabled_by = EXCLUDED.enabled_by, enabled_at = EXCLUDED.enabled_at,
           stepup_log_id = EXCLUDED.stepup_log_id, disabled_by = NULL, disabled_at = NULL, updated_at = now()
    RETURNING o.* INTO v_row;
  ELSE
    INSERT INTO public.tenant_auto_deposit_optins AS o
      (tenant_id, enabled, disabled_by, disabled_at)
    VALUES (p_tenant_id, false, v_user, now())
    ON CONFLICT (tenant_id) DO UPDATE
       SET enabled = false, disabled_by = EXCLUDED.disabled_by, disabled_at = EXCLUDED.disabled_at, updated_at = now()
     WHERE o.enabled
    RETURNING o.* INTO v_row;
    IF NOT FOUND THEN
      -- Already off: nothing changes.
      SELECT * INTO v_row FROM public.tenant_auto_deposit_optins o WHERE o.tenant_id = p_tenant_id;
    END IF;
  END IF;

  RETURN jsonb_build_object('ok', true, 'tenant_id', v_row.tenant_id, 'enabled', v_row.enabled,
                            'stepup_log_id', v_row.stepup_log_id);
END
$$;

-- 3c) The read for the job and the API: is this company opted in (false when it has no row).
CREATE OR REPLACE FUNCTION public.aws_tenant_auto_deposit_optin(p_tenant_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
  SELECT COALESCE((SELECT o.enabled FROM public.tenant_auto_deposit_optins o WHERE o.tenant_id = p_tenant_id), false);
$$;

REVOKE ALL ON FUNCTION public.aws_tenant_auto_deposit_optin_audit_row() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.aws_set_tenant_auto_deposit_optin(uuid, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.aws_tenant_auto_deposit_optin(uuid) FROM PUBLIC;

DO $sql195_revoke$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = v_role) THEN
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.aws_tenant_auto_deposit_optin_audit_row() FROM %I', v_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.aws_set_tenant_auto_deposit_optin(uuid, boolean) FROM %I', v_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.aws_tenant_auto_deposit_optin(uuid) FROM %I', v_role);
    END IF;
  END LOOP;
END
$sql195_revoke$;

GRANT EXECUTE ON FUNCTION public.aws_set_tenant_auto_deposit_optin(uuid, boolean) TO checksops, authenticated;
GRANT EXECUTE ON FUNCTION public.aws_tenant_auto_deposit_optin(uuid) TO checksops, authenticated;
COMMENT ON FUNCTION public.aws_tenant_auto_deposit_optin_audit_row() IS
  'SQL 195: writes one tenant_auto_deposit_optin_audit row per insert, delete or change of enabled / stepup_log_id on tenant_auto_deposit_optins.';
COMMENT ON FUNCTION public.aws_set_tenant_auto_deposit_optin(uuid, boolean) IS
  'SQL 195: a member of the company (any tenant_users row; the role is ignored) turns its automatic-deposit opt-in on (needs the caller''s own deposit.auto_optin step-up from the last 900 seconds, recorded with the row) or off (no step-up); the platform owner can only turn it off. Everyone else is refused (42501). Audited in tenant_auto_deposit_optin_audit.';
COMMENT ON FUNCTION public.aws_tenant_auto_deposit_optin(uuid) IS
  'SQL 195: whether the company is opted in to automatic check deposits (false when it has no row). Read by the scheduled job and the API before a deposit is submitted without a signed-in user.';
