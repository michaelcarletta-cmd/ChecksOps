-- SQL 202: a company's ClaimTitan connection and which ClaimTitan claim goes with which ChecksOps claim, for the
-- ClaimTitan claim import (docs/CLAIMTITAN_INTEGRATION_DESIGN.md). AWS only: nothing under supabase/migrations changes.
--
-- Why (owner 2026-12-18/19): "Can we start looking at claim titan integration and ChecksOps with what we have", the
-- design (PR 2589) with decisions D1-D5 accepted, then "Start the migration PR", and for the token "Yes if that makes
-- the most sense" to keeping it in AWS Secrets Manager like the Procore connection (PR 2537), never in the database.
-- Step 2 of the design's delivery plan: where the API keeps each company's connection state and the claim links. The
-- API routes, the settings screen and the refresh job are later, separate steps. The ClaimTitan token lives in
-- AWS Secrets Manager (one secret per company); this file stores no token, password or other credential.
--
-- What this file does:
-- 1) A new table public.claimtitan_connections, one row per company and ClaimTitan team:
--      id uuid PRIMARY KEY DEFAULT gen_random_uuid(); tenant_id uuid NOT NULL (the ChecksOps company);
--      team_id bigint NOT NULL and team_name text NOT NULL (ClaimTitan's team, 1 to 200 characters);
--      ct_user_id bigint NOT NULL and ct_user_email text NOT NULL (the ClaimTitan user the token acts as, to show
--      "connected as"; 3 to 320 characters with an @); status text NOT NULL DEFAULT 'active' (active,
--      needs_reconnect or disconnected); refresh_cursor timestamptz (the highest ClaimTitan updated_at fully
--      processed); last_refresh_at, last_error_at timestamptz and last_error_code text (1 to 80 of a-z, 0-9 and _);
--      notes_enabled boolean NOT NULL DEFAULT false (the design's Phase B switch; nothing sets it in this file);
--      connected_by uuid NOT NULL, connected_at timestamptz NOT NULL DEFAULT now(); disconnected_by uuid,
--      disconnected_at timestamptz; created_at, updated_at timestamptz NOT NULL DEFAULT now().
--    One row per team per company: unique (tenant_id, team_id). An index for the refresh job's active connections.
-- 2) A new table public.claimtitan_claim_links, one row per ClaimTitan claim a connection imported or linked:
--      id uuid PRIMARY KEY DEFAULT gen_random_uuid(); tenant_id uuid NOT NULL; connection_id uuid NOT NULL REFERENCES
--      public.claimtitan_connections(id) (a connection is never deleted: disconnecting marks it);
--      ct_claim_id bigint NOT NULL (> 0); claim_id uuid NOT NULL REFERENCES public.claims(id) ON DELETE CASCADE
--      (deleting a ChecksOps claim removes its link); match_method text NOT NULL (created, matched_claim_number or
--      manual); ct_updated_at timestamptz (ClaimTitan's updated_at last applied); last_synced_at timestamptz NOT NULL
--      DEFAULT now(); stale boolean NOT NULL DEFAULT false (ClaimTitan stopped answering for the claim);
--      linked_by uuid (the member, for a manual link only); created_at, updated_at timestamptz NOT NULL DEFAULT now().
--    One-to-one within a connection: unique (connection_id, ct_claim_id) and unique (connection_id, claim_id). An
--    index for a claim's links: (tenant_id, claim_id).
--    Both tables: ROW LEVEL SECURITY on. One SELECT policy each, TO authenticated, SQL 200's
--    (aws_is_cross_tenant_reader() OR aws_can_access_tenant(tenant_id)). No INSERT, UPDATE or DELETE policy. Grants:
--    every non-owner grant revoked (the default privileges of a new table included), then SELECT only to checksops
--    and authenticated. Every write goes through the functions below.
-- 3) Five new functions (plpgsql, VOLATILE, SECURITY DEFINER, search_path = public, row_security = off, owned by the
--    applying login like the other aws/workflows/sql DEFINER functions; EXECUTE revoked from PUBLIC, anon,
--    authenticated and service_role where they exist, granted to checksops only). Nothing existing is replaced.
--    Member actions check the caller: p_user_id is the signed-in user (auth.uid()) and a member of the company
--    (public.aws_can_write_tenant, SQL 90: membership only; the platform owner, partners and other companies are
--    refused), else 42501 claimtitan_forbidden.
--      a) public.aws_claimtitan_connection_save(p_tenant_id uuid, p_team_id bigint, p_team_name text,
--         p_ct_user_id bigint, p_ct_user_email text, p_user_id uuid) RETURNS jsonb. A member connected (or
--         reconnected) the company to one ClaimTitan team, after the API saved the token: inputs checked (22023
--         claimtitan_invalid: <what>); a new row, or the team's existing row back to active with the new user,
--         connected_by and connected_at, its error and disconnect fields cleared and its refresh_cursor and links
--         kept (a reconnect re-links instead of duplicating). Returns {connection: the row, reconnected}.
--      b) public.aws_claimtitan_connection_disconnect(p_tenant_id uuid, p_connection_id uuid, p_user_id uuid)
--         RETURNS boolean. A member disconnected: the company's connection to disconnected, disconnected_by and
--         disconnected_at set. Returns whether a connection changed (false for one already disconnected or another
--         company's). Links and imported claims are kept (design D5).
--      c) public.aws_claimtitan_connection_refresh_result(p_connection_id uuid, p_outcome text,
--         p_cursor timestamptz, p_error_code text) RETURNS text. The refresh job (no signed-in user) records one
--         run: outcome ok (last_refresh_at now, refresh_cursor moves forward only, error cleared), error (last_error
--         set, status unchanged) or unauthorized (ClaimTitan answered 401: status needs_reconnect, last_error set).
--         A disconnected connection is not changed. Returns the connection's status after the call, or null when
--         there is no such connection.
--      d) public.aws_claimtitan_claim_link_record(p_connection_id uuid, p_ct_claim_id bigint, p_claim_id uuid,
--         p_match_method text, p_ct_updated_at timestamptz, p_user_id uuid) RETURNS jsonb. Links one ClaimTitan
--         claim to one ChecksOps claim of the connection's company. match_method manual is a member's action
--         (p_user_id checked as above against the connection's company, linked_by set); created and
--         matched_claim_number are the import's (p_user_id must be null). The connection must be active (55000
--         claimtitan_connection_not_active). The claim must be the company's by SQL 173's rule (claims.org_id is the
--         company, or org_id is NULL and one of the company's checks carries the claim_id), else P0002
--         claimtitan_claim_not_found (the same answer for another company's claim). The import never moves an
--         existing link to another ChecksOps claim (55000 claimtitan_link_conflict; only a manual link may), and a
--         ChecksOps claim already linked to another ClaimTitan claim of the same connection is refused (23505
--         claimtitan_link_claim_taken). Writes the link (new, or updated: claim_id, match_method, ct_updated_at,
--         last_synced_at now(), stale false) and returns {link: the row, created}.
--      e) public.aws_claimtitan_claim_link_mark_stale(p_connection_id uuid, p_ct_claim_id bigint) RETURNS boolean.
--         The refresh job marks a link stale (ClaimTitan answered 404 for a linked claim). The ChecksOps claim is
--         kept. Returns whether a link changed.
--    The job's functions (c, d without a user, e) have no caller check beyond EXECUTE for checksops only, like SQL
--    187's partner event functions: they run as the API's database login, never as a member.
--
-- Not changed: no existing table, column, constraint, index, trigger, policy, grant, function or row; claims and
-- check_intake_items are only read (the claim_id foreign key adds PostgreSQL's internal referential triggers on
-- claims, as SQL 200's does). No claim is created or changed here: creating and updating claims from ClaimTitan is
-- the API step's, through its own reviewed path. Nothing reads the tables until the API does.
--
-- Refuses (55000):
--   sql202_prerequisite_missing     public.claims, public.check_intake_items, public.tenant_users, the columns the
--                                   functions read, SQL 90's aws_can_write_tenant(uuid), aws_can_access_tenant(uuid),
--                                   aws_is_cross_tenant_reader(), auth.uid(), gen_random_uuid() or the role checksops
--                                   or authenticated is missing;
--   sql202_definer_cannot_read      the applying login does not own claims and check_intake_items without FORCE ROW
--                                   LEVEL SECURITY and is neither a superuser nor BYPASSRLS (a DEFINER filtered by row
--                                   security could not find the claim);
--   sql202_unexpected_table         public.claimtitan_connections or public.claimtitan_claim_links already exists
--                                   with other columns than this file creates.
-- The release engine (release-sql-specs.mjs) additionally refuses before the file runs when a table or a function
-- already exists other than as intended. When every object is already in place it notices sql202_already_current.
-- Idempotent: CREATE TABLE / INDEX IF NOT EXISTS, DROP POLICY IF EXISTS before CREATE POLICY, the ACL reset, CREATE OR
-- REPLACE FUNCTION; a REVOKE or GRANT already in place is a no-op.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.

DO $sql202_prereq$
DECLARE
  v_missing text[];
  v_cols text[];
BEGIN
  SELECT array_agg(name ORDER BY name) INTO v_missing
  FROM (
    VALUES
      ('public.claims', pg_catalog.to_regclass('public.claims')::oid),
      ('public.check_intake_items', pg_catalog.to_regclass('public.check_intake_items')::oid),
      ('public.tenant_users', pg_catalog.to_regclass('public.tenant_users')::oid),
      ('public.aws_can_write_tenant(uuid)', pg_catalog.to_regprocedure('public.aws_can_write_tenant(uuid)')::oid),
      ('public.aws_can_access_tenant(uuid)', pg_catalog.to_regprocedure('public.aws_can_access_tenant(uuid)')::oid),
      ('public.aws_is_cross_tenant_reader()', pg_catalog.to_regprocedure('public.aws_is_cross_tenant_reader()')::oid),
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
      ('check_intake_items', 'claim_id'), ('check_intake_items', 'tenant_id'),
      ('claims', 'id'), ('claims', 'org_id'),
      ('tenant_users', 'tenant_id'), ('tenant_users', 'user_id')) AS want(tbl, col)
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = pg_catalog.to_regclass('public.' || want.tbl) AND a.attname = want.col AND a.attnum > 0
         AND NOT a.attisdropped
    );
  END IF;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'sql202_prerequisite_missing: %', array_to_string(v_missing, ', ') USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class t
    JOIN pg_catalog.pg_roles me ON me.rolname = current_user
    WHERE t.oid IN ('public.claims'::regclass, 'public.check_intake_items'::regclass)
      AND NOT (me.rolsuper OR me.rolbypassrls
               OR (pg_catalog.pg_has_role(current_user, t.relowner, 'USAGE') AND NOT t.relforcerowsecurity))
  ) THEN
    RAISE EXCEPTION 'sql202_definer_cannot_read: the applying login must own public.claims and public.check_intake_items (no FORCE ROW LEVEL SECURITY), or be a superuser or BYPASSRLS'
      USING ERRCODE = '55000';
  END IF;

  IF pg_catalog.to_regclass('public.claimtitan_connections') IS NOT NULL THEN
    SELECT array_agg(a.attname::text ORDER BY a.attname) INTO v_cols
    FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = 'public.claimtitan_connections'::regclass AND a.attnum > 0 AND NOT a.attisdropped;
    IF v_cols IS DISTINCT FROM ARRAY['connected_at', 'connected_by', 'created_at', 'ct_user_email', 'ct_user_id',
                                     'disconnected_at', 'disconnected_by', 'id', 'last_error_at', 'last_error_code',
                                     'last_refresh_at', 'notes_enabled', 'refresh_cursor', 'status', 'team_id',
                                     'team_name', 'tenant_id', 'updated_at']::text[] THEN
      RAISE EXCEPTION 'sql202_unexpected_table: public.claimtitan_connections has columns %', v_cols USING ERRCODE = '55000';
    END IF;
  END IF;
  IF pg_catalog.to_regclass('public.claimtitan_claim_links') IS NOT NULL THEN
    SELECT array_agg(a.attname::text ORDER BY a.attname) INTO v_cols
    FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = 'public.claimtitan_claim_links'::regclass AND a.attnum > 0 AND NOT a.attisdropped;
    IF v_cols IS DISTINCT FROM ARRAY['claim_id', 'connection_id', 'created_at', 'ct_claim_id', 'ct_updated_at', 'id',
                                     'last_synced_at', 'linked_by', 'match_method', 'stale', 'tenant_id',
                                     'updated_at']::text[] THEN
      RAISE EXCEPTION 'sql202_unexpected_table: public.claimtitan_claim_links has columns %', v_cols USING ERRCODE = '55000';
    END IF;
    IF pg_catalog.to_regclass('public.claimtitan_connections') IS NOT NULL
       AND pg_catalog.to_regprocedure('public.aws_claimtitan_connection_save(uuid, bigint, text, bigint, text, uuid)') IS NOT NULL
       AND pg_catalog.to_regprocedure('public.aws_claimtitan_connection_disconnect(uuid, uuid, uuid)') IS NOT NULL
       AND pg_catalog.to_regprocedure('public.aws_claimtitan_connection_refresh_result(uuid, text, timestamp with time zone, text)') IS NOT NULL
       AND pg_catalog.to_regprocedure('public.aws_claimtitan_claim_link_record(uuid, bigint, uuid, text, timestamp with time zone, uuid)') IS NOT NULL
       AND pg_catalog.to_regprocedure('public.aws_claimtitan_claim_link_mark_stale(uuid, bigint)') IS NOT NULL THEN
      RAISE NOTICE 'sql202_already_current';
    END IF;
  END IF;
END
$sql202_prereq$;

-- 1) A company's connection to one ClaimTitan team. No token: that is in AWS Secrets Manager.
CREATE TABLE IF NOT EXISTS public.claimtitan_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  team_id bigint NOT NULL,
  team_name text NOT NULL,
  ct_user_id bigint NOT NULL,
  ct_user_email text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  refresh_cursor timestamptz,
  last_refresh_at timestamptz,
  last_error_code text,
  last_error_at timestamptz,
  notes_enabled boolean NOT NULL DEFAULT false,
  connected_by uuid NOT NULL,
  connected_at timestamptz NOT NULL DEFAULT now(),
  disconnected_by uuid,
  disconnected_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT claimtitan_connections_ids CHECK (team_id > 0 AND ct_user_id > 0),
  CONSTRAINT claimtitan_connections_team_name CHECK (length(team_name) BETWEEN 1 AND 200),
  CONSTRAINT claimtitan_connections_email CHECK (length(ct_user_email) BETWEEN 3 AND 320 AND strpos(ct_user_email, '@') > 1),
  CONSTRAINT claimtitan_connections_status CHECK (status IN ('active', 'needs_reconnect', 'disconnected')),
  CONSTRAINT claimtitan_connections_error_code CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,80}$')
);
CREATE UNIQUE INDEX IF NOT EXISTS claimtitan_connections_tenant_team
  ON public.claimtitan_connections (tenant_id, team_id);
CREATE INDEX IF NOT EXISTS claimtitan_connections_active_idx
  ON public.claimtitan_connections (last_refresh_at) WHERE status = 'active';

-- 2) Which ChecksOps claim a ClaimTitan claim goes with.
CREATE TABLE IF NOT EXISTS public.claimtitan_claim_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  connection_id uuid NOT NULL REFERENCES public.claimtitan_connections(id),
  ct_claim_id bigint NOT NULL,
  claim_id uuid NOT NULL REFERENCES public.claims(id) ON DELETE CASCADE,
  match_method text NOT NULL,
  ct_updated_at timestamptz,
  last_synced_at timestamptz NOT NULL DEFAULT now(),
  stale boolean NOT NULL DEFAULT false,
  linked_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT claimtitan_claim_links_ct_claim CHECK (ct_claim_id > 0),
  CONSTRAINT claimtitan_claim_links_method CHECK (match_method IN ('created', 'matched_claim_number', 'manual')),
  CONSTRAINT claimtitan_claim_links_manual_by CHECK ((match_method = 'manual') = (linked_by IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS claimtitan_claim_links_connection_ct_claim
  ON public.claimtitan_claim_links (connection_id, ct_claim_id);
CREATE UNIQUE INDEX IF NOT EXISTS claimtitan_claim_links_connection_claim
  ON public.claimtitan_claim_links (connection_id, claim_id);
CREATE INDEX IF NOT EXISTS claimtitan_claim_links_tenant_claim_idx
  ON public.claimtitan_claim_links (tenant_id, claim_id);

ALTER TABLE public.claimtitan_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.claimtitan_claim_links ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS aws_select_claimtitan_connections ON public.claimtitan_connections;
CREATE POLICY aws_select_claimtitan_connections ON public.claimtitan_connections
  FOR SELECT TO authenticated
  USING (public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id));
DROP POLICY IF EXISTS aws_select_claimtitan_claim_links ON public.claimtitan_claim_links;
CREATE POLICY aws_select_claimtitan_claim_links ON public.claimtitan_claim_links
  FOR SELECT TO authenticated
  USING (public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id));
-- No grant but the owner's (the default privileges of a new table included), then SELECT for checksops and
-- authenticated.
DO $sql202_table_acl$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT DISTINCT c.oid::regclass::text AS tbl, a.grantee
    FROM pg_catalog.pg_class c
    CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
    WHERE c.oid IN ('public.claimtitan_connections'::regclass, 'public.claimtitan_claim_links'::regclass)
      AND a.grantee <> c.relowner
  LOOP
    IF r.grantee = 0 THEN
      EXECUTE format('REVOKE ALL ON TABLE %s FROM PUBLIC', r.tbl);
    ELSE
      EXECUTE format('REVOKE ALL ON TABLE %s FROM %I', r.tbl, pg_catalog.pg_get_userbyid(r.grantee));
    END IF;
  END LOOP;
END
$sql202_table_acl$;
GRANT SELECT ON TABLE public.claimtitan_connections TO checksops, authenticated;
GRANT SELECT ON TABLE public.claimtitan_claim_links TO checksops, authenticated;
COMMENT ON TABLE public.claimtitan_connections IS
  'SQL 202: a company''s connection to one ClaimTitan team (who it acts as, status, refresh state). Holds no token: the token is in AWS Secrets Manager. Written only through the aws_claimtitan_connection_* functions; members read their company''s rows.';
COMMENT ON TABLE public.claimtitan_claim_links IS
  'SQL 202: which ChecksOps claim a ClaimTitan claim (ct_claim_id) goes with, per connection; one-to-one. Written only through aws_claimtitan_claim_link_record / aws_claimtitan_claim_link_mark_stale; members read their company''s rows.';

-- 3a) A member connected (or reconnected) the company to one ClaimTitan team.
CREATE OR REPLACE FUNCTION public.aws_claimtitan_connection_save(
  p_tenant_id uuid,
  p_team_id bigint,
  p_team_name text,
  p_ct_user_id bigint,
  p_ct_user_email text,
  p_user_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_reconnected boolean;
  v_name text := btrim(p_team_name);
  v_email text := lower(btrim(p_ct_user_email));
  v_row public.claimtitan_connections%ROWTYPE;
BEGIN
  IF p_user_id IS NULL OR p_user_id IS DISTINCT FROM auth.uid() OR p_tenant_id IS NULL
     OR NOT COALESCE(public.aws_can_write_tenant(p_tenant_id), false) THEN
    RAISE EXCEPTION 'claimtitan_forbidden' USING ERRCODE = '42501';
  END IF;
  IF p_team_id IS NULL OR p_team_id <= 0 THEN
    RAISE EXCEPTION 'claimtitan_invalid: team_id' USING ERRCODE = '22023';
  END IF;
  IF v_name IS NULL OR length(v_name) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'claimtitan_invalid: team_name' USING ERRCODE = '22023';
  END IF;
  IF p_ct_user_id IS NULL OR p_ct_user_id <= 0 THEN
    RAISE EXCEPTION 'claimtitan_invalid: ct_user_id' USING ERRCODE = '22023';
  END IF;
  IF v_email IS NULL OR length(v_email) NOT BETWEEN 3 AND 320 OR strpos(v_email, '@') <= 1 THEN
    RAISE EXCEPTION 'claimtitan_invalid: ct_user_email' USING ERRCODE = '22023';
  END IF;

  v_reconnected := EXISTS (
    SELECT 1 FROM public.claimtitan_connections c WHERE c.tenant_id = p_tenant_id AND c.team_id = p_team_id);

  INSERT INTO public.claimtitan_connections AS c
    (tenant_id, team_id, team_name, ct_user_id, ct_user_email, connected_by)
  VALUES (p_tenant_id, p_team_id, v_name, p_ct_user_id, v_email, p_user_id)
  ON CONFLICT (tenant_id, team_id) DO UPDATE
    SET team_name = EXCLUDED.team_name,
        ct_user_id = EXCLUDED.ct_user_id,
        ct_user_email = EXCLUDED.ct_user_email,
        status = 'active',
        last_error_code = NULL,
        last_error_at = NULL,
        connected_by = EXCLUDED.connected_by,
        connected_at = now(),
        disconnected_by = NULL,
        disconnected_at = NULL,
        updated_at = now()
  RETURNING c.* INTO v_row;

  RETURN jsonb_build_object('connection', to_jsonb(v_row), 'reconnected', v_reconnected);
END
$$;

-- 3b) A member disconnected the company's connection. Links and claims are kept.
CREATE OR REPLACE FUNCTION public.aws_claimtitan_connection_disconnect(
  p_tenant_id uuid,
  p_connection_id uuid,
  p_user_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_count integer;
BEGIN
  IF p_user_id IS NULL OR p_user_id IS DISTINCT FROM auth.uid() OR p_tenant_id IS NULL
     OR NOT COALESCE(public.aws_can_write_tenant(p_tenant_id), false) THEN
    RAISE EXCEPTION 'claimtitan_forbidden' USING ERRCODE = '42501';
  END IF;
  UPDATE public.claimtitan_connections c
     SET status = 'disconnected', disconnected_by = p_user_id, disconnected_at = now(), updated_at = now()
   WHERE c.id = p_connection_id AND c.tenant_id = p_tenant_id AND c.status <> 'disconnected';
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count > 0;
END
$$;

-- 3c) The refresh job records one run for a connection.
CREATE OR REPLACE FUNCTION public.aws_claimtitan_connection_refresh_result(
  p_connection_id uuid,
  p_outcome text,
  p_cursor timestamptz,
  p_error_code text
)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_status text;
BEGIN
  IF p_outcome IS NULL OR p_outcome NOT IN ('ok', 'error', 'unauthorized') THEN
    RAISE EXCEPTION 'claimtitan_invalid: outcome' USING ERRCODE = '22023';
  END IF;
  IF p_outcome <> 'ok' AND (p_error_code IS NULL OR p_error_code !~ '^[a-z0-9_]{1,80}$') THEN
    RAISE EXCEPTION 'claimtitan_invalid: error_code' USING ERRCODE = '22023';
  END IF;

  SELECT c.status INTO v_status FROM public.claimtitan_connections c WHERE c.id = p_connection_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF v_status = 'disconnected' THEN
    RETURN v_status;
  END IF;

  IF p_outcome = 'ok' THEN
    UPDATE public.claimtitan_connections c
       SET last_refresh_at = now(),
           refresh_cursor = GREATEST(c.refresh_cursor, p_cursor),
           last_error_code = NULL, last_error_at = NULL, updated_at = now()
     WHERE c.id = p_connection_id
     RETURNING c.status INTO v_status;
  ELSIF p_outcome = 'error' THEN
    UPDATE public.claimtitan_connections c
       SET last_error_code = p_error_code, last_error_at = now(), updated_at = now()
     WHERE c.id = p_connection_id
     RETURNING c.status INTO v_status;
  ELSE
    UPDATE public.claimtitan_connections c
       SET status = 'needs_reconnect', last_error_code = p_error_code, last_error_at = now(), updated_at = now()
     WHERE c.id = p_connection_id
     RETURNING c.status INTO v_status;
  END IF;
  RETURN v_status;
END
$$;

-- 3d) One ClaimTitan claim goes with one ChecksOps claim of the connection's company.
CREATE OR REPLACE FUNCTION public.aws_claimtitan_claim_link_record(
  p_connection_id uuid,
  p_ct_claim_id bigint,
  p_claim_id uuid,
  p_match_method text,
  p_ct_updated_at timestamptz,
  p_user_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_tenant uuid;
  v_status text;
  v_existing public.claimtitan_claim_links%ROWTYPE;
  v_row public.claimtitan_claim_links%ROWTYPE;
BEGIN
  IF p_match_method IS NULL OR p_match_method NOT IN ('created', 'matched_claim_number', 'manual') THEN
    RAISE EXCEPTION 'claimtitan_invalid: match_method' USING ERRCODE = '22023';
  END IF;
  IF p_ct_claim_id IS NULL OR p_ct_claim_id <= 0 THEN
    RAISE EXCEPTION 'claimtitan_invalid: ct_claim_id' USING ERRCODE = '22023';
  END IF;
  IF p_claim_id IS NULL THEN
    RAISE EXCEPTION 'claimtitan_invalid: claim_id' USING ERRCODE = '22023';
  END IF;

  SELECT c.tenant_id, c.status INTO v_tenant, v_status
    FROM public.claimtitan_connections c WHERE c.id = p_connection_id FOR UPDATE;

  IF p_match_method = 'manual' THEN
    IF p_user_id IS NULL OR p_user_id IS DISTINCT FROM auth.uid() OR v_tenant IS NULL
       OR NOT COALESCE(public.aws_can_write_tenant(v_tenant), false) THEN
      RAISE EXCEPTION 'claimtitan_forbidden' USING ERRCODE = '42501';
    END IF;
  ELSIF p_user_id IS NOT NULL THEN
    RAISE EXCEPTION 'claimtitan_invalid: user_id' USING ERRCODE = '22023';
  END IF;

  IF v_tenant IS NULL OR v_status <> 'active' THEN
    RAISE EXCEPTION 'claimtitan_connection_not_active' USING ERRCODE = '55000';
  END IF;

  -- The claim belongs to the company by SQL 173's rule (org_id, or no org_id and one of the company's checks
  -- carries it).
  IF NOT EXISTS (
    SELECT 1 FROM public.claims c
     WHERE c.id = p_claim_id
       AND (c.org_id = v_tenant
            OR (c.org_id IS NULL AND EXISTS (
                  SELECT 1 FROM public.check_intake_items i
                   WHERE i.claim_id = c.id AND i.tenant_id = v_tenant)))
  ) THEN
    RAISE EXCEPTION 'claimtitan_claim_not_found' USING ERRCODE = 'P0002';
  END IF;

  SELECT l.* INTO v_existing
    FROM public.claimtitan_claim_links l
   WHERE l.connection_id = p_connection_id AND l.ct_claim_id = p_ct_claim_id;
  IF FOUND AND v_existing.claim_id <> p_claim_id AND p_match_method <> 'manual' THEN
    RAISE EXCEPTION 'claimtitan_link_conflict' USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.claimtitan_claim_links l
     WHERE l.connection_id = p_connection_id AND l.claim_id = p_claim_id AND l.ct_claim_id <> p_ct_claim_id
  ) THEN
    RAISE EXCEPTION 'claimtitan_link_claim_taken' USING ERRCODE = '23505';
  END IF;

  INSERT INTO public.claimtitan_claim_links AS l
    (tenant_id, connection_id, ct_claim_id, claim_id, match_method, ct_updated_at, linked_by)
  VALUES (v_tenant, p_connection_id, p_ct_claim_id, p_claim_id, p_match_method, p_ct_updated_at,
          CASE WHEN p_match_method = 'manual' THEN p_user_id END)
  ON CONFLICT (connection_id, ct_claim_id) DO UPDATE
    SET claim_id = EXCLUDED.claim_id,
        match_method = CASE WHEN EXCLUDED.match_method = 'manual' OR l.claim_id <> EXCLUDED.claim_id
                            THEN EXCLUDED.match_method ELSE l.match_method END,
        linked_by = CASE WHEN EXCLUDED.match_method = 'manual' THEN EXCLUDED.linked_by
                         WHEN l.claim_id <> EXCLUDED.claim_id THEN NULL ELSE l.linked_by END,
        ct_updated_at = COALESCE(EXCLUDED.ct_updated_at, l.ct_updated_at),
        last_synced_at = now(),
        stale = false,
        updated_at = now()
  RETURNING l.* INTO v_row;

  RETURN jsonb_build_object('link', to_jsonb(v_row), 'created', v_existing.id IS NULL);
END
$$;

-- 3e) The refresh job marks a link stale: ClaimTitan no longer answers for the claim.
CREATE OR REPLACE FUNCTION public.aws_claimtitan_claim_link_mark_stale(
  p_connection_id uuid,
  p_ct_claim_id bigint
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_count integer;
BEGIN
  UPDATE public.claimtitan_claim_links l
     SET stale = true, updated_at = now()
   WHERE l.connection_id = p_connection_id AND l.ct_claim_id = p_ct_claim_id AND NOT l.stale;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count > 0;
END
$$;

REVOKE ALL ON FUNCTION public.aws_claimtitan_connection_save(uuid, bigint, text, bigint, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.aws_claimtitan_connection_disconnect(uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.aws_claimtitan_connection_refresh_result(uuid, text, timestamptz, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.aws_claimtitan_claim_link_record(uuid, bigint, uuid, text, timestamptz, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.aws_claimtitan_claim_link_mark_stale(uuid, bigint) FROM PUBLIC;

DO $sql202_revoke$
DECLARE
  v_role text;
  v_fn text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = v_role) THEN
      FOREACH v_fn IN ARRAY ARRAY[
        'public.aws_claimtitan_connection_save(uuid, bigint, text, bigint, text, uuid)',
        'public.aws_claimtitan_connection_disconnect(uuid, uuid, uuid)',
        'public.aws_claimtitan_connection_refresh_result(uuid, text, timestamptz, text)',
        'public.aws_claimtitan_claim_link_record(uuid, bigint, uuid, text, timestamptz, uuid)',
        'public.aws_claimtitan_claim_link_mark_stale(uuid, bigint)'
      ] LOOP
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM %I', v_fn, v_role);
      END LOOP;
    END IF;
  END LOOP;
END
$sql202_revoke$;

GRANT EXECUTE ON FUNCTION public.aws_claimtitan_connection_save(uuid, bigint, text, bigint, text, uuid) TO checksops;
GRANT EXECUTE ON FUNCTION public.aws_claimtitan_connection_disconnect(uuid, uuid, uuid) TO checksops;
GRANT EXECUTE ON FUNCTION public.aws_claimtitan_connection_refresh_result(uuid, text, timestamptz, text) TO checksops;
GRANT EXECUTE ON FUNCTION public.aws_claimtitan_claim_link_record(uuid, bigint, uuid, text, timestamptz, uuid) TO checksops;
GRANT EXECUTE ON FUNCTION public.aws_claimtitan_claim_link_mark_stale(uuid, bigint) TO checksops;
COMMENT ON FUNCTION public.aws_claimtitan_connection_save(uuid, bigint, text, bigint, text, uuid) IS
  'SQL 202: a company member (p_user_id = auth.uid(), aws_can_write_tenant) connects or reconnects the company to one ClaimTitan team; the token is stored by the API in AWS Secrets Manager, not here. checksops only.';
COMMENT ON FUNCTION public.aws_claimtitan_connection_disconnect(uuid, uuid, uuid) IS
  'SQL 202: a company member disconnects one of the company''s ClaimTitan connections; links and claims are kept. checksops only.';
COMMENT ON FUNCTION public.aws_claimtitan_connection_refresh_result(uuid, text, timestamptz, text) IS
  'SQL 202: the refresh job records one run (ok, error, unauthorized -> needs_reconnect); the cursor only moves forward; a disconnected connection is not changed. checksops only.';
COMMENT ON FUNCTION public.aws_claimtitan_claim_link_record(uuid, bigint, uuid, text, timestamptz, uuid) IS
  'SQL 202: links one ClaimTitan claim to one of the company''s ChecksOps claims (import: created or matched_claim_number; a member: manual). The import never moves a link to another claim. checksops only.';
COMMENT ON FUNCTION public.aws_claimtitan_claim_link_mark_stale(uuid, bigint) IS
  'SQL 202: the refresh job marks a link stale when ClaimTitan no longer answers for the claim; the ChecksOps claim is kept. checksops only.';
