-- SQL 208: which payment provider each company's NEW payments use: Moov (every company today) or Modern Treasury.
-- AWS only: nothing under supabase/migrations changes.
--
-- Why (owner 2026-12-22): "I want to see how modern treasury can replace Moov. I do not want to replace Moov yet", then
-- "start working on the build" and "the architecture needs to be identical to set up we have with moov". This file is
-- only where the database keeps the choice. No code reads it yet, so applying it changes no payment. The API action,
-- the platform owner's screen and any sending through Modern Treasury are later, separate steps.
--
-- What this file does:
-- 1) public.tenant_payment_providers: at most one row per company (tenant_id primary key, deleted with the company),
--    provider 'moov' or 'modern_treasury', updated_by, updated_at. No row is written: a company with no row is on Moov.
--    ROW LEVEL SECURITY on; one SELECT policy TO authenticated (the company's members, or a cross-tenant reader); SELECT
--    for checksops and authenticated; no other grant. The setter below is the only writer.
-- 2) public.aws_tenant_payment_provider(uuid) RETURNS text: the company's provider, 'moov' when it has no row, NULL when
--    the company does not exist. SECURITY DEFINER with row_security off, on purpose: a reader the policy hides the row
--    from would otherwise get 'moov' for a company that is on Modern Treasury. EXECUTE for checksops only.
-- 3) public.aws_platform_owner_set_tenant_payment_provider(uuid, text) RETURNS jsonb: the platform owner sets it.
--      * anyone but the platform owner (public.is_platform_owner()) is refused: 42501 not_authorized;
--      * provider other than 'moov' or 'modern_treasury', or a missing argument: 22023 invalid_value;
--      * no such company: P0002 not_found;
--      * the company row is locked, so two changes to one company happen one after the other;
--      * a real change writes one audit_logs row (tenant_payment_provider.set, old and new) in the same transaction;
--        setting the value it already has writes nothing;
--      * returns ok, tenant_id, provider, previous_provider and changed.
--    EXECUTE for checksops only.
--
-- The choice is for new payments only. A payment always finishes with the provider that started it, which its own
-- payment_transfers row names; nothing here touches a transfer, an account, a bank or a balance.
--
-- Not changed: no existing table, column, constraint, index, policy, grant, trigger, function or row.
--
-- Refuses (55000):
--   sql208_prerequisite_missing     public.tenants(id), an audit_logs column the setter writes, public.is_platform_owner(),
--                                   public.aws_can_access_tenant(uuid), public.aws_is_cross_tenant_reader(), auth.uid(),
--                                   or the role checksops or authenticated is missing;
--   sql208_definer_cannot_write     the applying login does not own tenants and audit_logs without FORCE ROW LEVEL
--                                   SECURITY and is neither a superuser nor BYPASSRLS;
--   sql208_unexpected_table         public.tenant_payment_providers exists with other columns;
--   sql208_unexpected_function      a function of one of these names exists with another signature or result.
-- Idempotent: CREATE TABLE IF NOT EXISTS, DROP POLICY IF EXISTS before CREATE POLICY, CREATE OR REPLACE FUNCTION.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.

DO $sql208_prerequisites$
DECLARE
  v_missing text[];
  v_cols text[];
BEGIN
  SELECT array_agg(name ORDER BY name) INTO v_missing
  FROM (VALUES
    ('public.tenants', pg_catalog.to_regclass('public.tenants')::oid),
    ('public.audit_logs', pg_catalog.to_regclass('public.audit_logs')::oid),
    ('public.is_platform_owner()', pg_catalog.to_regprocedure('public.is_platform_owner()')::oid),
    ('public.aws_can_access_tenant(uuid)', pg_catalog.to_regprocedure('public.aws_can_access_tenant(uuid)')::oid),
    ('public.aws_is_cross_tenant_reader()', pg_catalog.to_regprocedure('public.aws_is_cross_tenant_reader()')::oid),
    ('auth.uid()', pg_catalog.to_regprocedure('auth.uid()')::oid),
    ('role checksops', (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'checksops')),
    ('role authenticated', (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'authenticated'))
  ) AS req(name, obj)
  WHERE obj IS NULL;
  IF v_missing IS NULL THEN
    SELECT array_agg('column public.' || want.tbl || '.' || want.col ORDER BY want.tbl, want.col) INTO v_missing
    FROM (VALUES
      ('tenants', 'id'), ('audit_logs', 'user_id'), ('audit_logs', 'action'), ('audit_logs', 'record_type'),
      ('audit_logs', 'record_id'), ('audit_logs', 'old_values'), ('audit_logs', 'new_values')) AS want(tbl, col)
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = pg_catalog.to_regclass('public.' || want.tbl) AND a.attname = want.col AND a.attnum > 0
         AND NOT a.attisdropped);
  END IF;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'sql208_prerequisite_missing: %', array_to_string(v_missing, ', ') USING ERRCODE = '55000';
  END IF;

  IF NOT (SELECT r.rolsuper OR r.rolbypassrls FROM pg_catalog.pg_roles r WHERE r.rolname = current_user)
     AND EXISTS (
       SELECT 1 FROM pg_catalog.pg_class c
        WHERE c.oid IN ('public.tenants'::regclass, 'public.audit_logs'::regclass)
          AND (c.relforcerowsecurity OR NOT pg_catalog.pg_has_role(current_user, c.relowner, 'USAGE'))) THEN
    RAISE EXCEPTION 'sql208_definer_cannot_write: % does not own tenants and audit_logs without forced row security', current_user
      USING ERRCODE = '55000';
  END IF;

  IF pg_catalog.to_regclass('public.tenant_payment_providers') IS NOT NULL THEN
    SELECT array_agg(a.attname || ' ' || pg_catalog.format_type(a.atttypid, a.atttypmod) ORDER BY a.attname) INTO v_cols
      FROM pg_catalog.pg_attribute a
     WHERE a.attrelid = 'public.tenant_payment_providers'::regclass AND a.attnum > 0 AND NOT a.attisdropped;
    IF v_cols IS DISTINCT FROM ARRAY['provider text', 'tenant_id uuid', 'updated_at timestamp with time zone', 'updated_by uuid'] THEN
      RAISE EXCEPTION 'sql208_unexpected_table: public.tenant_payment_providers has columns %', v_cols USING ERRCODE = '55000';
    END IF;
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND ((p.proname = 'aws_tenant_payment_provider'
             AND (pg_catalog.oidvectortypes(p.proargtypes) <> 'uuid' OR p.prorettype <> 'text'::regtype))
         OR (p.proname = 'aws_platform_owner_set_tenant_payment_provider'
             AND (pg_catalog.oidvectortypes(p.proargtypes) <> 'uuid, text' OR p.prorettype <> 'jsonb'::regtype)))) THEN
    RAISE EXCEPTION 'sql208_unexpected_function: a function of this file''s name exists with another signature or result'
      USING ERRCODE = '55000';
  END IF;
END
$sql208_prerequisites$;

-- 1) the choice ------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.tenant_payment_providers (
  tenant_id uuid PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE,
  provider text NOT NULL,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tenant_payment_providers_provider CHECK (provider IN ('moov', 'modern_treasury'))
);
ALTER TABLE public.tenant_payment_providers ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS aws_select_tenant_payment_providers ON public.tenant_payment_providers;
CREATE POLICY aws_select_tenant_payment_providers ON public.tenant_payment_providers
  FOR SELECT TO authenticated
  USING (public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id));

-- No grant but the owner's (the default privileges of a new table included), then SELECT only.
DO $sql208_table_acl$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT DISTINCT a.grantee
      FROM pg_catalog.pg_class c CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
     WHERE c.oid = 'public.tenant_payment_providers'::regclass AND a.grantee <> c.relowner
  LOOP
    EXECUTE 'REVOKE ALL ON TABLE public.tenant_payment_providers FROM '
      || CASE WHEN r.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_catalog.pg_get_userbyid(r.grantee)) END;
  END LOOP;
END
$sql208_table_acl$;
GRANT SELECT ON TABLE public.tenant_payment_providers TO checksops, authenticated;
COMMENT ON TABLE public.tenant_payment_providers IS
  'SQL 208: the payment provider a company''s new payments use (moov or modern_treasury). No row means moov. Written only by aws_platform_owner_set_tenant_payment_provider.';

-- 2) the reader ------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.aws_tenant_payment_provider(_tenant_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET row_security = off
AS $$
  SELECT COALESCE(p.provider, 'moov')
    FROM public.tenants t LEFT JOIN public.tenant_payment_providers p ON p.tenant_id = t.id
   WHERE t.id = _tenant_id;
$$;
COMMENT ON FUNCTION public.aws_tenant_payment_provider(uuid) IS
  'SQL 208: the provider a company''s new payments use; moov when none was chosen; NULL when the company does not exist.';

-- 3) the platform owner's setter -------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.aws_platform_owner_set_tenant_payment_provider(_tenant_id uuid, _provider text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
SET row_security = off
AS $$
DECLARE
  _previous text;
BEGIN
  IF NOT COALESCE(public.is_platform_owner(), false) THEN
    RAISE EXCEPTION 'not_authorized' USING ERRCODE = '42501';
  END IF;
  IF _tenant_id IS NULL OR _provider IS NULL OR _provider NOT IN ('moov', 'modern_treasury') THEN
    RAISE EXCEPTION 'invalid_value' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM public.tenants t WHERE t.id = _tenant_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;

  SELECT p.provider INTO _previous FROM public.tenant_payment_providers p WHERE p.tenant_id = _tenant_id;
  _previous := COALESCE(_previous, 'moov');
  IF _previous <> _provider THEN
    INSERT INTO public.tenant_payment_providers AS p (tenant_id, provider, updated_by, updated_at)
    VALUES (_tenant_id, _provider, auth.uid(), now())
    ON CONFLICT (tenant_id) DO UPDATE
      SET provider = EXCLUDED.provider, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at;
    INSERT INTO public.audit_logs (user_id, action, record_type, record_id, old_values, new_values)
    VALUES (auth.uid(), 'tenant_payment_provider.set', 'tenant_payment_provider', _tenant_id::text,
            jsonb_build_object('provider', _previous), jsonb_build_object('provider', _provider));
  END IF;
  RETURN jsonb_build_object('ok', true, 'tenant_id', _tenant_id, 'provider', _provider,
                            'previous_provider', _previous, 'changed', _previous <> _provider);
END;
$$;
COMMENT ON FUNCTION public.aws_platform_owner_set_tenant_payment_provider(uuid, text) IS
  'SQL 208: platform-owner-only choice of the provider (moov or modern_treasury) a company''s new payments use. One audit_logs row per change.';

REVOKE ALL ON FUNCTION public.aws_tenant_payment_provider(uuid) FROM PUBLIC, authenticated;
REVOKE ALL ON FUNCTION public.aws_platform_owner_set_tenant_payment_provider(uuid, text) FROM PUBLIC, authenticated;
GRANT EXECUTE ON FUNCTION public.aws_tenant_payment_provider(uuid) TO checksops;
GRANT EXECUTE ON FUNCTION public.aws_platform_owner_set_tenant_payment_provider(uuid, text) TO checksops;
