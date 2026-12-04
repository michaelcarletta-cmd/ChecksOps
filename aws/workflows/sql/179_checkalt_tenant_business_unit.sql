-- SQL 179: a Check Alt business unit (busUnitId and busUnitName) on each tenant's Check Alt account, set only by the
-- platform owner. AWS only: nothing under supabase/migrations changes.
--
-- Why (owner 2026-12-04): "when entering a new tenants CheckAlt for them to be able to deposit checks, we need to enter
-- their FI Key, busUnitID, and busUnitName. Check Alt is providing me with that information." and "Under each
-- individual tenant go to integrations and add areas for FI Key, busUnitID, busUnitName." Check Alt then told the owner
-- to register every tenant's deposit account with the owner's own ssoKey and FI key ("CheckAlt wants me to use my
-- ssokey"), so the FI key stays the single platform key (Secrets Manager) and only the business unit is per tenant.
-- Owner: "start the migration PR".
-- This file is where the database keeps the two values; the API field, the Integrations card fields and any use of the
-- values in a Check Alt request are later, separate steps. Which Check Alt requests take busUnitId and busUnitName is
-- not yet confirmed by Check Alt; nothing in this file sends them anywhere.
--
-- What this file does:
-- 1) public.checkalt_tenant_accounts gains two nullable columns, null on every existing row:
--      bus_unit_id   text, CHECK checkalt_tenant_accounts_bus_unit_id_valid: 1 to 18 digits (Check Alt's example is
--                    the number 207841; kept as text so a leading zero is never lost);
--      bus_unit_name text, CHECK checkalt_tenant_accounts_bus_unit_name_valid: 1 to 200 characters, no leading or
--                    trailing spaces, no control characters.
-- 2) public.aws_platform_owner_set_checkalt_business_unit(uuid, jsonb) RETURNS jsonb: the platform owner sets or clears
--    the two values on a tenant's existing Check Alt account.
--      * anyone but the platform owner (public.is_platform_owner(), SQL 137) is refused: 42501 not_authorized;
--      * the argument must be a JSON object whose keys are only bus_unit_id and bus_unit_name: 22023 invalid_field,
--        DETAIL the key; a missing key leaves that column as it is;
--      * bus_unit_id: a JSON string of 1 to 18 digits, or a JSON whole number from 0 to 999999999999999999;
--        bus_unit_name: a JSON string, trimmed, 1 to 200 characters, no control characters; for either, a JSON null or
--        a string that is empty after trimming clears it. Anything else: 22023 invalid_value, DETAIL the key;
--      * the tenant must already have a Check Alt account (registered through SQL 81's writer): P0002 not_found.
--        The account's sso_user_id, deposit_account_number, names and email are NOT NULL, so this setter never
--        creates one;
--      * only bus_unit_id, bus_unit_name and updated_at change. enabled, registered_at, the registration fields and
--        auto_approve_* are never touched;
--      * returns ok, tenant_id, bus_unit_id, bus_unit_name and updated_at, never the deposit account number.
--    plpgsql, VOLATILE, SECURITY DEFINER, search_path = public, pg_temp, row_security = off; EXECUTE for checksops and
--    authenticated only (PUBLIC revoked), as SQL 81's writer.
--
-- Who reads them: the existing SELECT policy aws_select_checkalt_tenant_accounts (members of the tenant and the
-- cross-tenant readers) covers the new columns like the rest of the row. A business unit is an identifier Check Alt
-- gives the owner, not a secret. There is still no table INSERT or UPDATE grant: the setter above and SQL 81's writer
-- are the only writers.
--
-- Not changed: no other table, column, constraint, index, trigger, policy, RLS setting, grant or function; SQL 81's
-- registration writer keeps its body (a re-registration leaves the business unit as it is); no row is written.
--
-- Refuses (55000):
--   sql179_prerequisite_missing   public.checkalt_tenant_accounts (with tenant_id uuid under a unique constraint or
--                                 index, and updated_at), public.is_platform_owner(), or the role checksops or
--                                 authenticated is missing, or row level security is off on the table;
--   sql179_unexpected_column      bus_unit_id or bus_unit_name already exists and is not a nullable text column;
--   sql179_unexpected_constraint  a constraint with one of this file's names exists on another table, or a function of
--                                 this file's name exists with another signature or result.
-- Idempotent: the columns are added only when absent, the two CHECK constraints are dropped and added again with the
-- same definition, and the function is replaced with the same body.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.

DO $sql179_prerequisites$
DECLARE
  v_missing text[] := ARRAY[]::text[];
  v_column text;
  v_type regtype;
  v_notnull boolean;
BEGIN
  IF to_regclass('public.checkalt_tenant_accounts') IS NULL THEN
    v_missing := array_append(v_missing, 'public.checkalt_tenant_accounts');
  ELSE
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = 'public.checkalt_tenant_accounts'::regclass AND a.attname = 'tenant_id' AND NOT a.attisdropped
         AND a.atttypid = 'uuid'::regtype) THEN
      v_missing := array_append(v_missing, 'public.checkalt_tenant_accounts.tenant_id (uuid)');
    ELSIF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_index i
       WHERE i.indrelid = 'public.checkalt_tenant_accounts'::regclass AND i.indisunique AND i.indnkeyatts = 1
         AND i.indpred IS NULL
         AND i.indkey[0] = (SELECT a.attnum FROM pg_catalog.pg_attribute a
                             WHERE a.attrelid = 'public.checkalt_tenant_accounts'::regclass AND a.attname = 'tenant_id')) THEN
      v_missing := array_append(v_missing, 'a unique index on public.checkalt_tenant_accounts.tenant_id');
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = 'public.checkalt_tenant_accounts'::regclass AND a.attname = 'updated_at' AND NOT a.attisdropped) THEN
      v_missing := array_append(v_missing, 'public.checkalt_tenant_accounts.updated_at');
    END IF;
    IF NOT (SELECT c.relrowsecurity FROM pg_catalog.pg_class c WHERE c.oid = 'public.checkalt_tenant_accounts'::regclass) THEN
      v_missing := array_append(v_missing, 'row level security on public.checkalt_tenant_accounts');
    END IF;
  END IF;
  IF to_regprocedure('public.is_platform_owner()') IS NULL THEN
    v_missing := array_append(v_missing, 'public.is_platform_owner()');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = 'checksops') THEN
    v_missing := array_append(v_missing, 'role checksops');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = 'authenticated') THEN
    v_missing := array_append(v_missing, 'role authenticated');
  END IF;
  IF cardinality(v_missing) > 0 THEN
    RAISE EXCEPTION 'sql179_prerequisite_missing: %', array_to_string(v_missing, ', ')
      USING ERRCODE = '55000';
  END IF;

  -- A column of this name that is not this file's.
  FOREACH v_column IN ARRAY ARRAY['bus_unit_id', 'bus_unit_name'] LOOP
    SELECT a.atttypid::regtype, a.attnotnull INTO v_type, v_notnull
      FROM pg_catalog.pg_attribute a
     WHERE a.attrelid = 'public.checkalt_tenant_accounts'::regclass AND a.attname = v_column AND NOT a.attisdropped;
    IF FOUND AND (v_type <> 'text'::regtype OR v_notnull) THEN
      RAISE EXCEPTION 'sql179_unexpected_column: public.checkalt_tenant_accounts.% is % %, not a nullable text column',
        v_column, v_type, CASE WHEN v_notnull THEN 'NOT NULL' ELSE 'NULL' END
        USING ERRCODE = '55000';
    END IF;
  END LOOP;

  -- This file's constraint names belong to this table only.
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
     WHERE c.conname IN ('checkalt_tenant_accounts_bus_unit_id_valid', 'checkalt_tenant_accounts_bus_unit_name_valid')
       AND c.connamespace = 'public'::regnamespace
       AND c.conrelid <> 'public.checkalt_tenant_accounts'::regclass) THEN
    RAISE EXCEPTION 'sql179_unexpected_constraint: a constraint named checkalt_tenant_accounts_bus_unit_*_valid exists on another table'
      USING ERRCODE = '55000';
  END IF;
  -- A function of this name with another signature or result is not this file's.
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'aws_platform_owner_set_checkalt_business_unit'
       AND (p.oid::regprocedure::text <> 'aws_platform_owner_set_checkalt_business_unit(uuid,jsonb)'
            OR p.prorettype <> 'jsonb'::regtype)) THEN
    RAISE EXCEPTION 'sql179_unexpected_constraint: public.aws_platform_owner_set_checkalt_business_unit exists with another signature or result'
      USING ERRCODE = '55000';
  END IF;
END
$sql179_prerequisites$;

-- 1) the two columns and their checks ---------------------------------------------------------------------------------
ALTER TABLE public.checkalt_tenant_accounts
  ADD COLUMN IF NOT EXISTS bus_unit_id text,
  ADD COLUMN IF NOT EXISTS bus_unit_name text;

ALTER TABLE public.checkalt_tenant_accounts
  DROP CONSTRAINT IF EXISTS checkalt_tenant_accounts_bus_unit_id_valid,
  DROP CONSTRAINT IF EXISTS checkalt_tenant_accounts_bus_unit_name_valid;
ALTER TABLE public.checkalt_tenant_accounts
  ADD CONSTRAINT checkalt_tenant_accounts_bus_unit_id_valid
    CHECK (bus_unit_id IS NULL OR bus_unit_id ~ '^[0-9]{1,18}$'),
  ADD CONSTRAINT checkalt_tenant_accounts_bus_unit_name_valid
    CHECK (bus_unit_name IS NULL OR (char_length(bus_unit_name) BETWEEN 1 AND 200
                                     AND bus_unit_name = btrim(bus_unit_name)
                                     AND bus_unit_name !~ '[[:cntrl:]]'));

COMMENT ON COLUMN public.checkalt_tenant_accounts.bus_unit_id IS
  'SQL 179: the Check Alt busUnitId Check Alt gives the platform owner for this tenant (1 to 18 digits). Set only through public.aws_platform_owner_set_checkalt_business_unit.';
COMMENT ON COLUMN public.checkalt_tenant_accounts.bus_unit_name IS
  'SQL 179: the Check Alt busUnitName Check Alt gives the platform owner for this tenant. Set only through public.aws_platform_owner_set_checkalt_business_unit.';

-- 2) the platform owner's setter -------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.aws_platform_owner_set_checkalt_business_unit(
  _tenant_id uuid,
  _values jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
SET row_security = off
AS $$
DECLARE
  _key text;
  _value jsonb;
  _text text;
  _set_id boolean := false;
  _set_name boolean := false;
  _id text;
  _name text;
  _row public.checkalt_tenant_accounts%ROWTYPE;
BEGIN
  IF NOT COALESCE(public.is_platform_owner(), false) THEN
    RAISE EXCEPTION 'not_authorized' USING ERRCODE = '42501';
  END IF;
  IF _tenant_id IS NULL OR _values IS NULL OR jsonb_typeof(_values) <> 'object' THEN
    RAISE EXCEPTION 'missing_required_field' USING ERRCODE = '22023';
  END IF;

  FOR _key, _value IN SELECT e.key, e.value FROM jsonb_each(_values) e
  LOOP
    IF _key = 'bus_unit_id' THEN
      _set_id := true;
      IF jsonb_typeof(_value) = 'null' THEN
        _id := NULL;
      ELSIF jsonb_typeof(_value) = 'string' THEN
        _text := btrim(_value #>> '{}');
        IF _text = '' THEN
          _id := NULL;
        ELSIF _text ~ '^[0-9]{1,18}$' THEN
          _id := _text;
        ELSE
          RAISE EXCEPTION 'invalid_value' USING ERRCODE = '22023', DETAIL = 'bus_unit_id';
        END IF;
      ELSIF jsonb_typeof(_value) = 'number' AND (_value #>> '{}') ~ '^[0-9]{1,18}$' THEN
        _id := _value #>> '{}';
      ELSE
        RAISE EXCEPTION 'invalid_value' USING ERRCODE = '22023', DETAIL = 'bus_unit_id';
      END IF;
    ELSIF _key = 'bus_unit_name' THEN
      _set_name := true;
      IF jsonb_typeof(_value) = 'null' THEN
        _name := NULL;
      ELSIF jsonb_typeof(_value) = 'string' THEN
        _text := btrim(_value #>> '{}');
        IF _text = '' THEN
          _name := NULL;
        ELSIF char_length(_text) <= 200 AND _text !~ '[[:cntrl:]]' THEN
          _name := _text;
        ELSE
          RAISE EXCEPTION 'invalid_value' USING ERRCODE = '22023', DETAIL = 'bus_unit_name';
        END IF;
      ELSE
        RAISE EXCEPTION 'invalid_value' USING ERRCODE = '22023', DETAIL = 'bus_unit_name';
      END IF;
    ELSE
      RAISE EXCEPTION 'invalid_field' USING ERRCODE = '22023', DETAIL = _key;
    END IF;
  END LOOP;

  UPDATE public.checkalt_tenant_accounts a
     SET bus_unit_id = CASE WHEN _set_id THEN _id ELSE a.bus_unit_id END,
         bus_unit_name = CASE WHEN _set_name THEN _name ELSE a.bus_unit_name END,
         updated_at = now()
   WHERE a.tenant_id = _tenant_id
  RETURNING * INTO _row;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'tenant_id', _row.tenant_id,
    'bus_unit_id', _row.bus_unit_id,
    'bus_unit_name', _row.bus_unit_name,
    'updated_at', _row.updated_at
  );
END;
$$;

COMMENT ON FUNCTION public.aws_platform_owner_set_checkalt_business_unit(uuid, jsonb) IS
  'SQL 179: platform-owner-only setter of a tenant''s Check Alt bus_unit_id and bus_unit_name on its existing checkalt_tenant_accounts row (keys bus_unit_id, bus_unit_name; null or empty clears; a missing key is unchanged). Never creates an account and never touches the registration, enabled or auto_approve_* fields. Returns ok, tenant_id, bus_unit_id, bus_unit_name and updated_at.';

REVOKE ALL ON FUNCTION public.aws_platform_owner_set_checkalt_business_unit(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.aws_platform_owner_set_checkalt_business_unit(uuid, jsonb) TO checksops, authenticated;
