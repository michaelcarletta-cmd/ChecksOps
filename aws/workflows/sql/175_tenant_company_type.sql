-- SQL 175: a company type on every tenant, contractor or public adjuster, set only by the platform owner. AWS only:
-- nothing under supabase/migrations changes.
--
-- Why (owner 2026-12-01): "For deductible build option A company settings. Platform tenant sets it. There should be a
-- drop down to select the type of company. If a company does both we will leave it as contractor so they see the
-- deductible." Option A is a company-level setting that says whether the company collects the deductible: each company
-- (tenant) has a company type, contractor or public adjuster, and only the platform owner sets it; a company that does
-- both stays a contractor. Every existing company and every new one is a contractor until the platform owner says
-- otherwise: that default is the operator's stated default, not objected to by the owner (not the owner's words).
-- This file is where the database keeps it; the API field and the website's drop-down that show and set it are later,
-- separate steps.
--
-- What this file does:
-- 1) public.tenants gains company_type text NOT NULL DEFAULT 'contractor' (every existing row reads 'contractor'; a
--    new tenant too) and the CHECK tenants_company_type_valid: company_type IN ('contractor', 'public_adjuster').
-- 2) public.aws_tenant_profile_columns() (SQL 102's, replaced in place): SQL 102's list plus 'company_type'. Three
--    live objects read this list, so each picks the column up with no change of its own:
--      - the tenants column guard public.aws_tenants_member_column_guard() (SQL 154's body, trigger
--        aws_tenants_member_column_guard BEFORE UPDATE ON public.tenants, SQL 93) admits the listed columns for the
--        platform owner only: a member's UPDATE of company_type is refused (42501
--        tenant_column_not_member_writable: company_type), as for every other profile field but name;
--      - the audit trigger function public.aws_tenant_profile_audit_row() (SQL 102, trigger aws_tenant_profile_audit
--        AFTER UPDATE ON public.tenants) writes one tenant_pricing_audit row per changed listed column, by any path;
--      - the setter below accepts the listed keys and returns them.
-- 3) public.aws_platform_owner_set_tenant_profile(uuid, jsonb) (SQL 102's, replaced in place): SQL 102's body byte
--    for byte plus one branch, company_type must be a JSON string equal to 'contractor' or 'public_adjuster' (22023
--    invalid_value, DETAIL company_type, as the other branches; a JSON null, a number or any other word is refused).
--    Same attributes (plpgsql, VOLATILE, SECURITY DEFINER, search_path = public, pg_temp, row_security = off), same
--    result (jsonb: ok, tenant_id and the tenant's id, name, slug, partner_code, moov_environment and every profile
--    field, company_type now among them) and the same EXECUTE ACL as SQL 102 set (checksops, authenticated and the
--    owner; PUBLIC revoked). It still refuses anyone but the platform owner (42501 not_authorized).
--
-- Members cannot change it: company_type is in no member list (the guard's v_member_columns is not touched), and only
-- the platform owner inserts a tenant (aws_insert_tenants, SQL 90). Members read it through the existing SELECT policy
-- on tenants, like every other tenants column; no policy or grant changes.
--
-- Not changed: no other table, column, constraint, index, trigger, policy, RLS setting or grant; the guard and the
-- audit trigger function keep their bodies; no row is written (the column default fills every existing row). Re-running
-- SQL 102 after this file puts back SQL 102's list and setter, which fails closed (company_type could no longer be
-- changed by anyone signed in) until SQL 175 is re-run; SQL 102 also puts back its own guard, as SQL 154's header says.
--
-- Refuses (55000):
--   sql175_prerequisite_missing   public.tenants, public.tenant_pricing_audit (SQL 96), SQL 102's
--                                 aws_tenant_profile_columns(), aws_platform_owner_set_tenant_profile(uuid, jsonb) or
--                                 aws_tenant_profile_audit_row(), the guard aws_tenants_member_column_guard() (SQL
--                                 154), public.is_platform_owner(), auth.uid() or the role checksops or authenticated
--                                 is missing; the guard does not read aws_tenant_profile_columns(); or the enabled
--                                 triggers aws_tenants_member_column_guard (SQL 93) and aws_tenant_profile_audit (SQL
--                                 102) are not on public.tenants running those functions (without the guard trigger a
--                                 member could change the new column);
--   sql175_unexpected_column      public.tenants.company_type already exists other than as this file creates it.
-- The release engine (release-sql-specs.mjs) additionally refuses before the file runs unless SQL 102 reads applied
-- (through SQL 154, which replaced its guard) and the two functions are as SQL 102 left them or already as intended.
-- Idempotent: ADD COLUMN IF NOT EXISTS, the CHECK added only when absent, CREATE OR REPLACE FUNCTION; a REVOKE or
-- GRANT already in place is a no-op.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.

DO $sql175_prerequisites$
DECLARE
  v_missing text[] := ARRAY[]::text[];
BEGIN
  IF to_regclass('public.tenants') IS NULL THEN v_missing := array_append(v_missing, 'public.tenants'); END IF;
  IF to_regclass('public.tenant_pricing_audit') IS NULL THEN v_missing := array_append(v_missing, 'public.tenant_pricing_audit (SQL 96)'); END IF;
  IF to_regprocedure('public.aws_tenant_profile_columns()') IS NULL THEN
    v_missing := array_append(v_missing, 'public.aws_tenant_profile_columns() (SQL 102)');
  END IF;
  IF to_regprocedure('public.aws_platform_owner_set_tenant_profile(uuid, jsonb)') IS NULL THEN
    v_missing := array_append(v_missing, 'public.aws_platform_owner_set_tenant_profile(uuid, jsonb) (SQL 102)');
  END IF;
  IF to_regprocedure('public.aws_tenant_profile_audit_row()') IS NULL THEN
    v_missing := array_append(v_missing, 'public.aws_tenant_profile_audit_row() (SQL 102)');
  END IF;
  IF to_regprocedure('public.aws_tenants_member_column_guard()') IS NULL THEN
    v_missing := array_append(v_missing, 'public.aws_tenants_member_column_guard() (SQL 154)');
  ELSIF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.oid = to_regprocedure('public.aws_tenants_member_column_guard()')
       AND position('public.aws_tenant_profile_columns()' IN p.prosrc) > 0) THEN
    v_missing := array_append(v_missing, 'public.aws_tenants_member_column_guard() reading aws_tenant_profile_columns() (SQL 102 or SQL 154)');
  END IF;
  IF to_regprocedure('public.is_platform_owner()') IS NULL THEN v_missing := array_append(v_missing, 'public.is_platform_owner()'); END IF;
  IF to_regprocedure('auth.uid()') IS NULL THEN v_missing := array_append(v_missing, 'auth.uid()'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = 'checksops') THEN v_missing := array_append(v_missing, 'role checksops'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = 'authenticated') THEN v_missing := array_append(v_missing, 'role authenticated'); END IF;
  -- The guard and the audit trigger must be on tenants and enabled: they are what keeps company_type the platform
  -- owner's and audited.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
     WHERE t.tgrelid = to_regclass('public.tenants') AND NOT t.tgisinternal
       AND t.tgname = 'aws_tenants_member_column_guard' AND t.tgenabled IN ('O', 'A')
       AND t.tgfoid = to_regprocedure('public.aws_tenants_member_column_guard()')) THEN
    v_missing := array_append(v_missing, 'trigger aws_tenants_member_column_guard on public.tenants (SQL 93)');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
     WHERE t.tgrelid = to_regclass('public.tenants') AND NOT t.tgisinternal
       AND t.tgname = 'aws_tenant_profile_audit' AND t.tgenabled IN ('O', 'A')
       AND t.tgfoid = to_regprocedure('public.aws_tenant_profile_audit_row()')) THEN
    v_missing := array_append(v_missing, 'trigger aws_tenant_profile_audit on public.tenants (SQL 102)');
  END IF;
  IF cardinality(v_missing) > 0 THEN
    RAISE EXCEPTION 'sql175_prerequisite_missing: %', array_to_string(v_missing, ', ')
      USING ERRCODE = '55000';
  END IF;
END
$sql175_prerequisites$;

-- 1) the company type on the tenant ---------------------------------------------------------------------------------
ALTER TABLE public.tenants
  ADD COLUMN IF NOT EXISTS company_type text NOT NULL DEFAULT 'contractor';
DO $sql175_company_type_check$
BEGIN
  -- A column of that name from anywhere else is not this file's: text, NOT NULL, DEFAULT 'contractor'.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute a
      LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE a.attrelid = 'public.tenants'::regclass AND a.attname = 'company_type' AND NOT a.attisdropped
       AND a.atttypid = 'text'::regtype AND a.attnotnull
       AND pg_catalog.pg_get_expr(d.adbin, d.adrelid) = '''contractor''::text') THEN
    RAISE EXCEPTION 'sql175_unexpected_column: public.tenants.company_type is not text NOT NULL DEFAULT ''contractor'''
      USING ERRCODE = '55000';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'public.tenants'::regclass AND conname = 'tenants_company_type_valid') THEN
    ALTER TABLE public.tenants ADD CONSTRAINT tenants_company_type_valid CHECK (
      company_type IN ('contractor', 'public_adjuster'));
  END IF;
END
$sql175_company_type_check$;
COMMENT ON COLUMN public.tenants.company_type IS
  'SQL 175: the company type, contractor or public_adjuster (platform owner only, through aws_platform_owner_set_tenant_profile; audited in tenant_pricing_audit). Every tenant starts as contractor.';

-- 2) the profile fields: SQL 102's list plus company_type ---------------------------------------------------------
-- SQL 102's statement, with 'company_type' appended. The tenants column guard (aws_tenants_member_column_guard(), SQL
-- 154's body) admits these columns for the platform owner only, and SQL 102's audit trigger
-- (aws_tenant_profile_audit_row()) writes one tenant_pricing_audit row per changed one: both read this list.
CREATE OR REPLACE FUNCTION public.aws_tenant_profile_columns()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT ARRAY[
    'name', 'custom_domain', 'subscription_status', 'max_checks_per_month',
    'is_test_account', 'kyc_status', 'kyc_notes', 'internal_notes',
    'company_type'
  ]::text[];
$$;
REVOKE ALL ON FUNCTION public.aws_tenant_profile_columns() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.aws_tenant_profile_columns() TO checksops, authenticated;
COMMENT ON FUNCTION public.aws_tenant_profile_columns() IS
  'SQL 175 (replaces SQL 102''s): the tenant profile fields the platform owner sets through aws_platform_owner_set_tenant_profile (slug and partner_code are permanent); company_type added.';

-- 3) the platform owner's setter: SQL 102's body plus the company_type branch ------------------------------------------
-- SQL 102's statement byte for byte, with one ELSIF added after kyc_status: company_type must be a JSON string equal
-- to 'contractor' or 'public_adjuster' (22023 invalid_value, DETAIL company_type, as the other branches).
CREATE OR REPLACE FUNCTION public.aws_platform_owner_set_tenant_profile(
  _tenant_id uuid,
  _profile jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET row_security = off
AS $body$
DECLARE
  v_key text;
  v_value jsonb;
  v_text text;
  v_values jsonb := '{}'::jsonb;
  v_sets text[] := ARRAY[]::text[];
  v_row jsonb;
  v_out jsonb := '{}'::jsonb;
BEGIN
  IF auth.uid() IS NULL OR NOT COALESCE(public.is_platform_owner(), false) THEN
    RAISE EXCEPTION 'not_authorized: platform owner required' USING ERRCODE = '42501';
  END IF;
  IF _tenant_id IS NULL OR _profile IS NULL OR jsonb_typeof(_profile) <> 'object' OR _profile = '{}'::jsonb THEN
    RAISE EXCEPTION 'missing_required_field' USING ERRCODE = '22023';
  END IF;
  SELECT to_jsonb(t) INTO v_row FROM public.tenants t WHERE t.id = _tenant_id FOR UPDATE;
  IF v_row IS NULL THEN
    RAISE EXCEPTION 'tenant_not_found' USING ERRCODE = 'P0002';
  END IF;

  FOR v_key, v_value IN SELECT key, value FROM jsonb_each(_profile) LOOP
    IF v_key IN ('slug', 'partner_code') THEN
      RAISE EXCEPTION 'field_not_editable' USING ERRCODE = '22023', DETAIL = v_key;
    END IF;
    IF NOT (v_key = ANY (public.aws_tenant_profile_columns())) THEN
      RAISE EXCEPTION 'invalid_field' USING ERRCODE = '22023', DETAIL = v_key;
    END IF;
    IF NOT (v_row ? v_key) THEN
      RAISE EXCEPTION 'column_not_present' USING ERRCODE = '22023', DETAIL = v_key;
    END IF;

    IF v_key = 'name' THEN
      v_text := btrim(COALESCE(v_value #>> '{}', ''));
      IF jsonb_typeof(v_value) <> 'string' OR v_text = '' OR length(v_text) > 200 THEN
        RAISE EXCEPTION 'invalid_value' USING ERRCODE = '22023', DETAIL = v_key;
      END IF;
      v_value := to_jsonb(v_text);
    ELSIF v_key = 'custom_domain' THEN
      IF jsonb_typeof(v_value) = 'null' OR btrim(COALESCE(v_value #>> '{}', '')) = '' THEN
        v_value := 'null'::jsonb;
      ELSE
        v_text := lower(btrim(v_value #>> '{}'));
        IF jsonb_typeof(v_value) <> 'string' OR length(v_text) > 253
           OR v_text !~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$' THEN
          RAISE EXCEPTION 'invalid_value' USING ERRCODE = '22023', DETAIL = v_key;
        END IF;
        v_value := to_jsonb(v_text);
      END IF;
    ELSIF v_key = 'subscription_status' THEN
      IF jsonb_typeof(v_value) <> 'string'
         OR NOT ((v_value #>> '{}') = ANY (ARRAY['active', 'trialing', 'past_due', 'inactive', 'cancelled'])) THEN
        RAISE EXCEPTION 'invalid_value' USING ERRCODE = '22023', DETAIL = v_key;
      END IF;
    ELSIF v_key = 'kyc_status' THEN
      IF jsonb_typeof(v_value) <> 'string'
         OR NOT ((v_value #>> '{}') = ANY (ARRAY['pending', 'approved', 'rejected'])) THEN
        RAISE EXCEPTION 'invalid_value' USING ERRCODE = '22023', DETAIL = v_key;
      END IF;
    ELSIF v_key = 'company_type' THEN
      IF jsonb_typeof(v_value) <> 'string'
         OR NOT ((v_value #>> '{}') = ANY (ARRAY['contractor', 'public_adjuster'])) THEN
        RAISE EXCEPTION 'invalid_value' USING ERRCODE = '22023', DETAIL = v_key;
      END IF;
    ELSIF v_key = 'max_checks_per_month' THEN
      IF jsonb_typeof(v_value) <> 'number' OR (v_value #>> '{}')::numeric < 0
         OR (v_value #>> '{}')::numeric <> trunc((v_value #>> '{}')::numeric)
         OR (v_value #>> '{}')::numeric > 2147483647 THEN
        RAISE EXCEPTION 'invalid_value' USING ERRCODE = '22023', DETAIL = v_key;
      END IF;
    ELSIF v_key = 'is_test_account' THEN
      IF jsonb_typeof(v_value) <> 'boolean' THEN
        RAISE EXCEPTION 'invalid_value' USING ERRCODE = '22023', DETAIL = v_key;
      END IF;
      -- Only a real change of test mode moves the ledger (moov_environment follows).
      IF (v_value)::text::boolean IS DISTINCT FROM COALESCE((v_row ->> 'is_test_account')::boolean, false) THEN
        -- Moving a tenant that already has a Moov account to the other ledger
        -- would strand that account: refused. Nested IFs: one IF condition is planned
        -- as a whole, so an AND would still name the table where it does not exist.
        IF to_regclass('public.payment_provider_accounts') IS NOT NULL THEN
          IF EXISTS (SELECT 1 FROM public.payment_provider_accounts a
                      WHERE a.tenant_id = _tenant_id AND a.provider = 'moov') THEN
            RAISE EXCEPTION 'moov_environment_locked' USING ERRCODE = '55000', DETAIL = v_key;
          END IF;
        END IF;
        IF v_row ? 'moov_environment' THEN
          v_values := v_values || jsonb_build_object('moov_environment',
            CASE WHEN (v_value)::text::boolean THEN 'sandbox' ELSE 'production' END);
          v_sets := v_sets || format('%1$I = (jsonb_populate_record(NULL::public.tenants, $1)).%1$I', 'moov_environment');
        END IF;
      END IF;
    ELSE
      -- kyc_notes, internal_notes
      IF jsonb_typeof(v_value) NOT IN ('string', 'null') OR length(COALESCE(v_value #>> '{}', '')) > 10000 THEN
        RAISE EXCEPTION 'invalid_value' USING ERRCODE = '22023', DETAIL = v_key;
      END IF;
    END IF;

    v_values := v_values || jsonb_build_object(v_key, v_value);
    v_sets := v_sets || format('%1$I = (jsonb_populate_record(NULL::public.tenants, $1)).%1$I', v_key);
  END LOOP;

  BEGIN
    EXECUTE format('UPDATE public.tenants SET %s WHERE id = $2', array_to_string(v_sets, ', '))
      USING v_values, _tenant_id;
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION 'value_in_use' USING ERRCODE = '23505', DETAIL = 'custom_domain';
    WHEN check_violation OR invalid_text_representation THEN
      RAISE EXCEPTION 'invalid_value' USING ERRCODE = '22023', DETAIL = 'check';
  END;

  SELECT to_jsonb(t) INTO v_row FROM public.tenants t WHERE t.id = _tenant_id;
  FOR v_key IN SELECT unnest(ARRAY['id', 'name', 'slug', 'partner_code', 'moov_environment']
                             || public.aws_tenant_profile_columns()) LOOP
    IF v_row ? v_key THEN
      v_out := v_out || jsonb_build_object(v_key, v_row -> v_key);
    END IF;
  END LOOP;
  RETURN jsonb_build_object('ok', true, 'tenant_id', _tenant_id, 'tenant', v_out);
END
$body$;
REVOKE ALL ON FUNCTION public.aws_platform_owner_set_tenant_profile(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.aws_platform_owner_set_tenant_profile(uuid, jsonb) TO checksops, authenticated;
COMMENT ON FUNCTION public.aws_platform_owner_set_tenant_profile(uuid, jsonb) IS
  'SQL 175 (replaces SQL 102''s): the platform owner sets a tenant''s profile fields (aws_tenant_profile_columns(), company_type included; slug and partner_code are permanent). Everyone else is refused (42501). Audited in tenant_pricing_audit.';
