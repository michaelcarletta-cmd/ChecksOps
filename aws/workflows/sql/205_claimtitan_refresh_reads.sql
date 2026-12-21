-- SQL 205: ClaimTitan claim refresh, the two reads the scheduled job needs
-- (docs/CLAIMTITAN_CLAIM_REFRESH_DESIGN.md). AWS only: nothing under supabase/migrations changes.
--
-- Why (owner 2026-12-21): "Start claim refresh", the design (PR 2683) with decisions R1-R6 accepted ("Accept R1-R6
-- and merge"), then "Add SQL 205 first". The claimtitan-sync job runs with no app identity as checksops, which is not
-- BYPASSRLS and does not own public.claimtitan_connections, public.claimtitan_claim_links or public.claims: under their
-- RLS policies it reads none of their rows. The Import button reads them as a signed-in member; the job cannot. These
-- two SECURITY DEFINER functions give the job exactly the rows it needs to link claims by claim number, and nothing
-- else. Linking itself stays SQL 202's aws_claimtitan_claim_link_record, and the refresh outcome SQL 202's
-- aws_claimtitan_connection_refresh_result. This file stores no token or credential and sends nothing to ClaimTitan.
--
-- What this file does (two functions; no table, column, index, policy or trigger):
-- 1) public.aws_claimtitan_refresh_connections(p_limit integer) RETURNS TABLE (connection_id uuid, tenant_id uuid,
--    team_id bigint, refresh_cursor timestamptz, last_refresh_at timestamptz, catch_up boolean). Up to p_limit (1-50)
--    connections with status active, least recently refreshed first (never refreshed first). catch_up is true when
--    the connection was never refreshed, or when its company has a claim with a claim number that no link of this
--    connection holds and that was created at or after 10 minutes before the connection's last_refresh_at (design §3
--    step 2, decision R3: a claim created by a check upload since the last successful refresh).
-- 2) public.aws_claimtitan_refresh_candidates(p_connection_id uuid, p_numbers text[]) RETURNS jsonb. For an active
--    connection: {"links": [{ct_claim_id, claim_id, match_method, stale}] (every link of the connection),
--    "candidates": [{id, claim_number, normalized}] (the company's claims whose claim number, lower-cased with spaces
--    and dashes removed, is one of p_numbers)}. NULL for a connection that does not exist or is not active.
--    p_numbers: at most 500 entries, each 1 to 100 characters; anything else is refused (22023). The company's claims
--    are SQL 173's rule, as claimtitan.mjs's CLAIMTITAN_CANDIDATES_SQL: claims with its org_id, or with no org_id and
--    one of its checks (check_intake_items.tenant_id) carrying them. The normalization is that query's.
-- Both are STABLE, read only, SET row_security = off, EXECUTE for checksops only.
--
-- Not changed: no existing table, column, constraint, index, policy, grant, trigger, function or row.
--
-- Refuses (55000):
--   sql205_prerequisite_missing     public.claims, public.check_intake_items, SQL 202's claimtitan_connections or
--                                   claimtitan_claim_links, the columns this file reads, or the role checksops is
--                                   missing;
--   sql205_definer_cannot_read      the applying login does not own claims, check_intake_items, claimtitan_connections
--                                   and claimtitan_claim_links without FORCE ROW LEVEL SECURITY and is neither a
--                                   superuser nor BYPASSRLS (the functions would not see the rows).
-- The release engine (release-sql-specs.mjs) additionally refuses before the file runs when a function already exists
-- other than as intended. When both are already in place it notices sql205_already_current.
-- Idempotent: CREATE OR REPLACE FUNCTION; a REVOKE or GRANT already in place is a no-op.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.

DO $sql205_prereq$
DECLARE
  v_missing text[];
BEGIN
  SELECT array_agg(name ORDER BY name) INTO v_missing
  FROM (
    VALUES
      ('public.claims', pg_catalog.to_regclass('public.claims')::oid),
      ('public.check_intake_items', pg_catalog.to_regclass('public.check_intake_items')::oid),
      ('public.claimtitan_connections', pg_catalog.to_regclass('public.claimtitan_connections')::oid),
      ('public.claimtitan_claim_links', pg_catalog.to_regclass('public.claimtitan_claim_links')::oid),
      ('role checksops', (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'checksops'))
  ) AS req(name, obj)
  WHERE obj IS NULL;
  IF v_missing IS NULL THEN
    -- pg_attribute, not information_schema.columns: the latter lists only the columns the applying login holds a
    -- privilege on.
    SELECT array_agg('column public.' || want.tbl || '.' || want.col ORDER BY want.tbl, want.col) INTO v_missing
    FROM (VALUES
      ('check_intake_items', 'claim_id'), ('check_intake_items', 'tenant_id'),
      ('claims', 'claim_number'), ('claims', 'created_at'), ('claims', 'id'), ('claims', 'org_id'),
      ('claimtitan_claim_links', 'claim_id'), ('claimtitan_claim_links', 'connection_id'),
      ('claimtitan_claim_links', 'ct_claim_id'), ('claimtitan_claim_links', 'match_method'),
      ('claimtitan_claim_links', 'stale'),
      ('claimtitan_connections', 'id'), ('claimtitan_connections', 'last_refresh_at'),
      ('claimtitan_connections', 'refresh_cursor'), ('claimtitan_connections', 'status'),
      ('claimtitan_connections', 'team_id'), ('claimtitan_connections', 'tenant_id')) AS want(tbl, col)
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = pg_catalog.to_regclass('public.' || want.tbl) AND a.attname = want.col AND a.attnum > 0
         AND NOT a.attisdropped
    );
  END IF;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'sql205_prerequisite_missing: %', array_to_string(v_missing, ', ') USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class t
    JOIN pg_catalog.pg_roles me ON me.rolname = current_user
    WHERE t.oid IN ('public.claims'::regclass, 'public.check_intake_items'::regclass,
                    'public.claimtitan_connections'::regclass, 'public.claimtitan_claim_links'::regclass)
      AND NOT (me.rolsuper OR me.rolbypassrls
               OR (pg_catalog.pg_has_role(current_user, t.relowner, 'USAGE') AND NOT t.relforcerowsecurity))
  ) THEN
    RAISE EXCEPTION 'sql205_definer_cannot_read: the applying login must own public.claims, public.check_intake_items, public.claimtitan_connections and public.claimtitan_claim_links (no FORCE ROW LEVEL SECURITY), or be a superuser or BYPASSRLS'
      USING ERRCODE = '55000';
  END IF;

  IF pg_catalog.to_regprocedure('public.aws_claimtitan_refresh_connections(integer)') IS NOT NULL
     AND pg_catalog.to_regprocedure('public.aws_claimtitan_refresh_candidates(uuid, text[])') IS NOT NULL THEN
    RAISE NOTICE 'sql205_already_current';
  END IF;
END
$sql205_prereq$;

-- 1) The connections due for refresh, and whether each needs the open-claims read (catch-up).
CREATE OR REPLACE FUNCTION public.aws_claimtitan_refresh_connections(p_limit integer)
RETURNS TABLE (
  connection_id uuid,
  tenant_id uuid,
  team_id bigint,
  refresh_cursor timestamptz,
  last_refresh_at timestamptz,
  catch_up boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
  SELECT c.id, c.tenant_id, c.team_id, c.refresh_cursor, c.last_refresh_at,
         (c.last_refresh_at IS NULL OR EXISTS (
            SELECT 1
              FROM public.claims k
             WHERE (k.org_id = c.tenant_id
                    OR (k.org_id IS NULL AND EXISTS (
                          SELECT 1 FROM public.check_intake_items i WHERE i.claim_id = k.id AND i.tenant_id = c.tenant_id)))
               AND lower(regexp_replace(coalesce(k.claim_number, ''), '[[:space:]-]', '', 'g')) <> ''
               AND k.created_at >= c.last_refresh_at - interval '10 minutes'
               AND NOT EXISTS (
                     SELECT 1 FROM public.claimtitan_claim_links l WHERE l.connection_id = c.id AND l.claim_id = k.id)
         )) AS catch_up
    FROM public.claimtitan_connections c
   WHERE c.status = 'active'
   ORDER BY c.last_refresh_at ASC NULLS FIRST, c.id
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 10), 1), 50)
$$;

-- 2) One connection's links, and its company's claims with the given normalized claim numbers.
CREATE OR REPLACE FUNCTION public.aws_claimtitan_refresh_candidates(p_connection_id uuid, p_numbers text[])
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_tenant uuid;
  v_numbers text[] := COALESCE(p_numbers, ARRAY[]::text[]);
BEGIN
  IF pg_catalog.cardinality(v_numbers) > 500
     OR EXISTS (SELECT 1 FROM unnest(v_numbers) AS n(v) WHERE n.v IS NULL OR length(n.v) NOT BETWEEN 1 AND 100) THEN
    RAISE EXCEPTION 'claimtitan_invalid: numbers' USING ERRCODE = '22023';
  END IF;

  SELECT c.tenant_id INTO v_tenant
    FROM public.claimtitan_connections c
   WHERE c.id = p_connection_id AND c.status = 'active';
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  RETURN jsonb_build_object(
    'links', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('ct_claim_id', l.ct_claim_id, 'claim_id', l.claim_id,
                                          'match_method', l.match_method, 'stale', l.stale)
                       ORDER BY l.ct_claim_id)
        FROM public.claimtitan_claim_links l
       WHERE l.connection_id = p_connection_id), '[]'::jsonb),
    'candidates', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', k.id, 'claim_number', k.claim_number, 'normalized', k.normalized)
                       ORDER BY k.id)
        FROM (
          SELECT c.id, c.claim_number, lower(regexp_replace(coalesce(c.claim_number, ''), '[[:space:]-]', '', 'g')) AS normalized
            FROM public.claims c
           WHERE c.org_id = v_tenant
              OR (c.org_id IS NULL AND EXISTS (
                    SELECT 1 FROM public.check_intake_items i WHERE i.claim_id = c.id AND i.tenant_id = v_tenant))
        ) k
       WHERE k.normalized = ANY (v_numbers)), '[]'::jsonb)
  );
END
$$;

REVOKE ALL ON FUNCTION public.aws_claimtitan_refresh_connections(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.aws_claimtitan_refresh_candidates(uuid, text[]) FROM PUBLIC;

DO $sql205_revoke$
DECLARE
  v_role text;
  v_fn text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = v_role) THEN
      FOREACH v_fn IN ARRAY ARRAY[
        'public.aws_claimtitan_refresh_connections(integer)',
        'public.aws_claimtitan_refresh_candidates(uuid, text[])'
      ] LOOP
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM %I', v_fn, v_role);
      END LOOP;
    END IF;
  END LOOP;
END
$sql205_revoke$;

GRANT EXECUTE ON FUNCTION public.aws_claimtitan_refresh_connections(integer) TO checksops;
GRANT EXECUTE ON FUNCTION public.aws_claimtitan_refresh_candidates(uuid, text[]) TO checksops;
COMMENT ON FUNCTION public.aws_claimtitan_refresh_connections(integer) IS
  'SQL 205: the claimtitan-sync job lists up to p_limit (1-50) active ClaimTitan connections, least recently refreshed first, with catch_up true when never refreshed or when the company has an unlinked claim with a claim number created since about the last refresh. Read only. checksops only.';
COMMENT ON FUNCTION public.aws_claimtitan_refresh_candidates(uuid, text[]) IS
  'SQL 205: for an active ClaimTitan connection, its links and its company''s claims whose normalized claim number is one of p_numbers (at most 500). NULL otherwise. Read only. checksops only.';
