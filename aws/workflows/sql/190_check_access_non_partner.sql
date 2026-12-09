-- SQL 190: public.aws_can_access_check_non_partner(uuid), the check read rule without the shared-check partner branch.
-- AWS only: nothing under supabase/migrations changes.
--
-- Why (owner 2026-12-08, "Start SQL 190"): SQL 189 moves the read rules of a check's internal messages from
-- public.aws_can_access_check to public.aws_can_access_check_non_partner, so that a partner a check is shared with no
-- longer reads the owning company's internal thread. The staging read-live (run 48198708672) and the read-only
-- production inspect (SSM acf60926-21c9-4f13-92db-af90b56a2850) of SQL 189, both 2026-12-09, reported the same one
-- missing prerequisite: public.aws_can_access_check_non_partner(uuid). The function is defined in the repository's
-- aws/rls/sql/11_access_helpers.sql but exists in neither database. SQL 189 refuses (sql189_prerequisite_missing)
-- until it does. This file creates it; SQL 189 is not changed.
--
-- What the function admits: exactly what the live public.aws_can_access_check admits today, minus the partner.
-- The live public.aws_can_access_check(uuid) is expected to be the one from aws/rls/sql/34_c1c_partner_visibility.sql
-- (this file refuses otherwise, see below). That function reads:
--     IF public.aws_can_access_check_non_partner(uuid) exists THEN it  -- absent today, so the ELSE branch runs
--     ELSE public.aws_is_cross_tenant_reader()
--          OR the caller can access the check's tenant (public.aws_can_access_tenant(check_intake_items.tenant_id))
--     ... OR public.aws_is_active_shared_check_target(_check_id)       -- the partner branch
-- This file's function is that ELSE branch, word for word. So:
--   - public.aws_can_access_check returns the same answer for every caller and check before and after this file: once
--     the function exists the live rule calls it instead of its own ELSE branch, and the two are the same rule. No
--     one gains or loses any read of a check or of a check's children through this file;
--   - after SQL 189, a check's internal messages are read by the check's own company and the platform's cross-tenant
--     reader, and not by a company that only has the check through a share.
-- It is deliberately NOT the wider text of aws/rls/sql/11_access_helpers.sql (which also admits the funds recipient
-- company and the mortgage agent working the check): the live rule does not admit them today, and creating the
-- function with that text would hand them every read public.aws_can_access_check guards. Widening is a separate,
-- reviewed decision.
--
-- Attributes as the AWS RLS helpers have them: LANGUAGE sql, STABLE, SECURITY DEFINER, search_path = public,
-- row_security = off. EXECUTE: revoked from PUBLIC (and from anon and service_role where they exist), granted to
-- checksops and authenticated (the policies of SQL 189 are evaluated for authenticated; aws/rls 15 and 34 grant the
-- other access helpers the same way).
--
-- Not changed: public.aws_can_access_check, every other function, every policy, table, column, constraint, index,
-- trigger, RLS setting and table grant; no row is written or removed.
--
-- Refuses (55000):
--   sql190_prerequisite_missing   public.check_intake_items (id, tenant_id), public.aws_is_cross_tenant_reader(),
--                                 public.aws_can_access_tenant(uuid), public.aws_can_access_check(uuid) or the role
--                                 checksops or authenticated is missing;
--   sql190_definer_cannot_reach   the applying login does not own public.check_intake_items (without FORCE ROW LEVEL
--                                 SECURITY) and is neither a superuser nor BYPASSRLS: the function's row_security =
--                                 off read would fail for every caller;
--   sql190_unexpected_function    public.aws_can_access_check(uuid) is not the plpgsql SECURITY DEFINER function of
--                                 aws/rls 34 (sha256 of its body, as stored, is not
--                                 7de00253afe325a3e849132128edd106be642542bc5cd79733d0d552d8dbe2a1): this file's claim
--                                 that nothing changes for public.aws_can_access_check would not hold; or
--                                 public.aws_can_access_check_non_partner(uuid) already exists and is not a sql
--                                 SECURITY DEFINER function returning boolean owned by the applying login.
-- Idempotent: CREATE OR REPLACE with the same definition, the same revokes and grants.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.

DO $sql190_prerequisites$
DECLARE
  v_missing text[];
BEGIN
  SELECT array_agg(name ORDER BY name) INTO v_missing
  FROM (
    VALUES
      ('public.check_intake_items', pg_catalog.to_regclass('public.check_intake_items')::oid),
      ('public.aws_is_cross_tenant_reader()', pg_catalog.to_regprocedure('public.aws_is_cross_tenant_reader()')::oid),
      ('public.aws_can_access_tenant(uuid)', pg_catalog.to_regprocedure('public.aws_can_access_tenant(uuid)')::oid),
      ('public.aws_can_access_check(uuid)', pg_catalog.to_regprocedure('public.aws_can_access_check(uuid)')::oid),
      ('role authenticated', (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'authenticated')),
      ('role checksops', (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'checksops'))
  ) AS req(name, obj)
  WHERE obj IS NULL;
  IF v_missing IS NULL THEN
    -- pg_attribute, not information_schema.columns: the latter lists only the columns the applying login holds a
    -- privilege on.
    SELECT array_agg('column public.check_intake_items.' || want.col ORDER BY want.col) INTO v_missing
    FROM (VALUES ('id'), ('tenant_id')) AS want(col)
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = pg_catalog.to_regclass('public.check_intake_items')
         AND a.attname = want.col
         AND a.attnum > 0
         AND NOT a.attisdropped);
  END IF;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'sql190_prerequisite_missing: %', pg_catalog.array_to_string(v_missing, ', ')
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_class t
      JOIN pg_catalog.pg_roles me ON me.rolname = current_user
     WHERE t.oid = pg_catalog.to_regclass('public.check_intake_items')
       AND (me.rolsuper OR me.rolbypassrls
            OR (pg_catalog.pg_has_role(current_user, t.relowner, 'USAGE') AND NOT t.relforcerowsecurity))) THEN
    RAISE EXCEPTION 'sql190_definer_cannot_reach: the login running SQL 190 must own public.check_intake_items (without FORCE ROW LEVEL SECURITY), or be a superuser or BYPASSRLS'
      USING ERRCODE = '55000';
  END IF;

  -- The live read rule must be the one this file's "nothing changes" rests on: aws/rls 34's, compared by the sha256 of
  -- its stored body.
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE p.oid = pg_catalog.to_regprocedure('public.aws_can_access_check(uuid)')
       AND l.lanname = 'plpgsql' AND p.prosecdef
       AND pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.prosrc, 'UTF8')), 'hex')
           = '7de00253afe325a3e849132128edd106be642542bc5cd79733d0d552d8dbe2a1') THEN
    RAISE EXCEPTION 'sql190_unexpected_function: public.aws_can_access_check(uuid) is not the function of aws/rls 34 (plpgsql, SECURITY DEFINER, body sha256 7de00253afe325a3e849132128edd106be642542bc5cd79733d0d552d8dbe2a1)'
      USING ERRCODE = '55000';
  END IF;

  -- A function of this file's name from anywhere else is not this file's.
  IF EXISTS (
    SELECT 1
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE p.oid = pg_catalog.to_regprocedure('public.aws_can_access_check_non_partner(uuid)')
       AND NOT (l.lanname = 'sql' AND p.prosecdef AND NOT p.proretset
                AND p.prorettype = 'pg_catalog.bool'::pg_catalog.regtype
                AND pg_catalog.pg_has_role(current_user, p.proowner, 'USAGE'))) THEN
    RAISE EXCEPTION 'sql190_unexpected_function: public.aws_can_access_check_non_partner(uuid) exists and is not a sql SECURITY DEFINER function returning boolean owned by the applying login'
      USING ERRCODE = '55000';
  END IF;
END
$sql190_prerequisites$;

-- 1) the function: aws/rls 34's ELSE branch, word for word ---------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.aws_can_access_check_non_partner(_check_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
  SELECT COALESCE(
    public.aws_is_cross_tenant_reader()
    OR EXISTS (
      SELECT 1
      FROM public.check_intake_items ci
      WHERE ci.id = _check_id
        AND public.aws_can_access_tenant(ci.tenant_id)
    ),
    false);
$$;

COMMENT ON FUNCTION public.aws_can_access_check_non_partner(uuid) IS
  'SQL 190: the check read rule without the shared-check partner branch: the platform''s cross-tenant reader, or a caller who can access the check''s tenant. A company that only has the check through a share is not admitted. public.aws_can_access_check is this rule OR the active shared-check target.';

-- 2) EXECUTE -------------------------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.aws_can_access_check_non_partner(uuid) FROM PUBLIC;

DO $sql190_revoke$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['anon', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = v_role) THEN
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.aws_can_access_check_non_partner(uuid) FROM %I', v_role);
    END IF;
  END LOOP;
END
$sql190_revoke$;

GRANT EXECUTE ON FUNCTION public.aws_can_access_check_non_partner(uuid) TO checksops, authenticated;
