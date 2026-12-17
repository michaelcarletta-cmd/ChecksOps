-- SQL 200: link a Procore project to one ChecksOps job (an insurance job, a claim, or a cash job), so the ChecksOps
-- side panel inside Procore can show that job's checks. AWS only: nothing under supabase/migrations changes.
--
-- Why (owner 2026-12-17): asked whether ChecksOps would be "available inside Procore, not just on ChecksOps", the owner
-- chose "side panel next to projects", a Procore project matching "a job/claim", and "yes start the database PR". Step
-- 1 of the agreed side panel plan: where the API keeps which Procore project goes with which job. The API routes, the
-- panel page, the frame setting and the Procore app component are later, separate steps. The Procore connection itself
-- (PR #2537) keeps its tokens in AWS Secrets Manager, never here: this table holds only Procore's numeric company and
-- project ids.
--
-- What this file does:
-- 1) A new table public.procore_project_links, one row per linked Procore project:
--      id uuid PRIMARY KEY DEFAULT gen_random_uuid(); tenant_id uuid NOT NULL (the ChecksOps company);
--      procore_company_id bigint NOT NULL and procore_project_id bigint NOT NULL (Procore's ids, each > 0);
--      claim_id uuid REFERENCES public.claims(id) ON DELETE CASCADE, cash_job_id uuid REFERENCES public.cash_jobs(id)
--      ON DELETE CASCADE, exactly one of the two set (procore_project_links_one_job, SQL 173's rule); linked_by uuid
--      NOT NULL (the member who set the link last); created_at, updated_at timestamptz NOT NULL DEFAULT now().
--    One job per Procore project per company: unique (tenant_id, procore_company_id, procore_project_id). Two indexes
--    for a job's links: (tenant_id, claim_id) and (tenant_id, cash_job_id). ON DELETE CASCADE as SQL 173: deleting a
--    job removes its links instead of failing on the reference.
--    ROW LEVEL SECURITY on. One SELECT policy, aws_select_procore_project_links, TO authenticated, exactly SQL 173's
--    (aws_is_cross_tenant_reader() OR aws_can_access_tenant(tenant_id)). No INSERT, UPDATE or DELETE policy. Grants:
--    every non-owner grant revoked (the default privileges of a new table included), then SELECT only to checksops and
--    authenticated. Every write goes through the two functions.
-- 2) Two new functions (plpgsql, VOLATILE, SECURITY DEFINER, search_path = public, row_security = off, owned by the
--    applying login like the other aws/workflows/sql DEFINER functions; EXECUTE revoked from PUBLIC, anon,
--    authenticated and service_role where they exist, granted to checksops only). Nothing existing is replaced.
--      a) public.aws_procore_project_link_set(p_tenant_id uuid, p_procore_company_id bigint,
--         p_procore_project_id bigint, p_claim_id uuid, p_cash_job_id uuid, p_user_id uuid) RETURNS jsonb:
--           caller: p_user_id is the signed-in user (auth.uid()) and a member of p_tenant_id
--             (public.aws_can_write_tenant, SQL 90: membership only; the platform owner, partners and other tenants
--             are refused), else 42501 procore_project_link_forbidden;
--           inputs (22023 procore_project_link_invalid: <what>): procore_company_id and procore_project_id present and
--             above 0; exactly one of the claim and the cash job (job);
--           the job: a cash job whose tenant_id is p_tenant_id, or a claim of p_tenant_id by SQL 173's rule
--             (claims.org_id is the tenant, or org_id is NULL and one of the tenant's checks carries the claim_id),
--             else P0002 procore_project_link_job_not_found (the same answer for another tenant's job);
--           writes the link (a new row, or the project's existing row moved to this job, linked_by p_user_id,
--             updated_at now()) and returns {link: the row, replaced: whether the project was already linked}.
--      b) public.aws_procore_project_link_clear(p_tenant_id uuid, p_procore_company_id bigint,
--         p_procore_project_id bigint, p_user_id uuid) RETURNS boolean: the same caller check (42501
--         procore_project_link_forbidden); deletes the tenant's link for that Procore project; returns whether one
--         was removed (false for an unlinked project or another tenant's). A link is not financial history, so it is
--         removed, not soft-deleted.
--
-- Not changed: no existing table, column, constraint, index, trigger, policy, grant, function or row; claims,
-- cash_jobs and check_intake_items are only read (the two foreign keys add PostgreSQL's internal referential triggers
-- on claims and cash_jobs, as SQL 173's do). Nothing reads the table until the API does.
--
-- Refuses (55000):
--   sql200_prerequisite_missing     public.claims, public.cash_jobs, public.check_intake_items, public.tenant_users,
--                                   the columns the functions read, SQL 90's aws_can_write_tenant(uuid),
--                                   aws_can_access_tenant(uuid), aws_is_cross_tenant_reader(), auth.uid(),
--                                   gen_random_uuid() or the role checksops or authenticated is missing;
--   sql200_definer_cannot_read      the applying login does not own claims, cash_jobs and check_intake_items without
--                                   FORCE ROW LEVEL SECURITY and is neither a superuser nor BYPASSRLS (a DEFINER
--                                   filtered by row security could not find the job);
--   sql200_unexpected_table         a public.procore_project_links table already exists with other columns than this
--                                   file creates.
-- The release engine (release-sql-specs.mjs) additionally refuses before the file runs when the table or a function
-- already exists other than as intended. When every object is already in place it notices sql200_already_current.
-- Idempotent: CREATE TABLE / INDEX IF NOT EXISTS, DROP POLICY IF EXISTS before CREATE POLICY, the ACL reset, CREATE OR
-- REPLACE FUNCTION; a REVOKE or GRANT already in place is a no-op.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.

DO $sql200_prereq$
DECLARE
  v_missing text[];
  v_cols text[];
BEGIN
  SELECT array_agg(name ORDER BY name) INTO v_missing
  FROM (
    VALUES
      ('public.claims', pg_catalog.to_regclass('public.claims')::oid),
      ('public.cash_jobs', pg_catalog.to_regclass('public.cash_jobs')::oid),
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
      ('cash_jobs', 'id'), ('cash_jobs', 'tenant_id'),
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
    RAISE EXCEPTION 'sql200_prerequisite_missing: %', array_to_string(v_missing, ', ') USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class t
    JOIN pg_catalog.pg_roles me ON me.rolname = current_user
    WHERE t.oid IN ('public.claims'::regclass, 'public.cash_jobs'::regclass, 'public.check_intake_items'::regclass)
      AND NOT (me.rolsuper OR me.rolbypassrls
               OR (pg_catalog.pg_has_role(current_user, t.relowner, 'USAGE') AND NOT t.relforcerowsecurity))
  ) THEN
    RAISE EXCEPTION 'sql200_definer_cannot_read: the applying login must own public.claims, public.cash_jobs and public.check_intake_items (no FORCE ROW LEVEL SECURITY), or be a superuser or BYPASSRLS'
      USING ERRCODE = '55000';
  END IF;

  IF pg_catalog.to_regclass('public.procore_project_links') IS NOT NULL THEN
    SELECT array_agg(a.attname::text ORDER BY a.attname) INTO v_cols
    FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = 'public.procore_project_links'::regclass AND a.attnum > 0 AND NOT a.attisdropped;
    IF v_cols IS DISTINCT FROM ARRAY['cash_job_id', 'claim_id', 'created_at', 'id', 'linked_by', 'procore_company_id',
                                     'procore_project_id', 'tenant_id', 'updated_at']::text[] THEN
      RAISE EXCEPTION 'sql200_unexpected_table: public.procore_project_links has columns %', v_cols USING ERRCODE = '55000';
    END IF;
    IF pg_catalog.to_regprocedure('public.aws_procore_project_link_set(uuid, bigint, bigint, uuid, uuid, uuid)') IS NOT NULL
       AND pg_catalog.to_regprocedure('public.aws_procore_project_link_clear(uuid, bigint, bigint, uuid)') IS NOT NULL THEN
      RAISE NOTICE 'sql200_already_current';
    END IF;
  END IF;
END
$sql200_prereq$;

-- 1) Which ChecksOps job a Procore project goes with.
CREATE TABLE IF NOT EXISTS public.procore_project_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  procore_company_id bigint NOT NULL,
  procore_project_id bigint NOT NULL,
  claim_id uuid REFERENCES public.claims(id) ON DELETE CASCADE,
  cash_job_id uuid REFERENCES public.cash_jobs(id) ON DELETE CASCADE,
  linked_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT procore_project_links_one_job CHECK (num_nonnulls(claim_id, cash_job_id) = 1),
  CONSTRAINT procore_project_links_ids CHECK (procore_company_id > 0 AND procore_project_id > 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS procore_project_links_tenant_project
  ON public.procore_project_links (tenant_id, procore_company_id, procore_project_id);
CREATE INDEX IF NOT EXISTS procore_project_links_tenant_claim_idx
  ON public.procore_project_links (tenant_id, claim_id) WHERE claim_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS procore_project_links_tenant_cash_job_idx
  ON public.procore_project_links (tenant_id, cash_job_id) WHERE cash_job_id IS NOT NULL;
ALTER TABLE public.procore_project_links ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS aws_select_procore_project_links ON public.procore_project_links;
CREATE POLICY aws_select_procore_project_links ON public.procore_project_links
  FOR SELECT TO authenticated
  USING (public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id));
-- No grant but the owner's (the default privileges of a new table included), then SELECT for checksops and
-- authenticated.
DO $sql200_table_acl$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT DISTINCT a.grantee
    FROM pg_catalog.pg_class c
    CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
    WHERE c.oid = 'public.procore_project_links'::regclass
      AND a.grantee <> c.relowner
  LOOP
    IF r.grantee = 0 THEN
      EXECUTE 'REVOKE ALL ON TABLE public.procore_project_links FROM PUBLIC';
    ELSE
      EXECUTE format('REVOKE ALL ON TABLE public.procore_project_links FROM %I', pg_catalog.pg_get_userbyid(r.grantee));
    END IF;
  END LOOP;
END
$sql200_table_acl$;
GRANT SELECT ON TABLE public.procore_project_links TO checksops, authenticated;
COMMENT ON TABLE public.procore_project_links IS
  'SQL 200: which ChecksOps job (claim_id or cash_job_id) a Procore project (procore_company_id, procore_project_id) goes with, for the ChecksOps side panel in Procore. One job per project per tenant. Written only through aws_procore_project_link_set / aws_procore_project_link_clear; members read their tenant''s rows. Holds no Procore token.';

-- 2a) A member links one of the tenant's Procore projects to one of the tenant's jobs.
CREATE OR REPLACE FUNCTION public.aws_procore_project_link_set(
  p_tenant_id uuid,
  p_procore_company_id bigint,
  p_procore_project_id bigint,
  p_claim_id uuid,
  p_cash_job_id uuid,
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
  v_replaced boolean;
  v_row public.procore_project_links%ROWTYPE;
BEGIN
  IF p_user_id IS NULL OR p_user_id IS DISTINCT FROM auth.uid() OR p_tenant_id IS NULL
     OR NOT COALESCE(public.aws_can_write_tenant(p_tenant_id), false) THEN
    RAISE EXCEPTION 'procore_project_link_forbidden' USING ERRCODE = '42501';
  END IF;

  IF p_procore_company_id IS NULL OR p_procore_company_id <= 0 THEN
    RAISE EXCEPTION 'procore_project_link_invalid: procore_company_id' USING ERRCODE = '22023';
  END IF;
  IF p_procore_project_id IS NULL OR p_procore_project_id <= 0 THEN
    RAISE EXCEPTION 'procore_project_link_invalid: procore_project_id' USING ERRCODE = '22023';
  END IF;
  IF num_nonnulls(p_claim_id, p_cash_job_id) <> 1 THEN
    RAISE EXCEPTION 'procore_project_link_invalid: job' USING ERRCODE = '22023';
  END IF;

  -- The job belongs to the tenant: a cash job by its tenant_id; a claim by SQL 173's rule (org_id, or no org_id and
  -- one of the tenant's checks carries it).
  IF p_cash_job_id IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM public.cash_jobs j WHERE j.id = p_cash_job_id AND j.tenant_id = p_tenant_id) THEN
      RAISE EXCEPTION 'procore_project_link_job_not_found' USING ERRCODE = 'P0002';
    END IF;
  ELSIF NOT EXISTS (
    SELECT 1 FROM public.claims c
     WHERE c.id = p_claim_id
       AND (c.org_id = p_tenant_id
            OR (c.org_id IS NULL AND EXISTS (
                  SELECT 1 FROM public.check_intake_items i
                   WHERE i.claim_id = c.id AND i.tenant_id = p_tenant_id)))
  ) THEN
    RAISE EXCEPTION 'procore_project_link_job_not_found' USING ERRCODE = 'P0002';
  END IF;

  v_replaced := EXISTS (
    SELECT 1 FROM public.procore_project_links l
     WHERE l.tenant_id = p_tenant_id AND l.procore_company_id = p_procore_company_id
       AND l.procore_project_id = p_procore_project_id);

  INSERT INTO public.procore_project_links AS l
    (tenant_id, procore_company_id, procore_project_id, claim_id, cash_job_id, linked_by)
  VALUES (p_tenant_id, p_procore_company_id, p_procore_project_id, p_claim_id, p_cash_job_id, p_user_id)
  ON CONFLICT (tenant_id, procore_company_id, procore_project_id) DO UPDATE
    SET claim_id = EXCLUDED.claim_id,
        cash_job_id = EXCLUDED.cash_job_id,
        linked_by = EXCLUDED.linked_by,
        updated_at = now()
  RETURNING l.* INTO v_row;

  RETURN jsonb_build_object('link', to_jsonb(v_row), 'replaced', v_replaced);
END
$$;

-- 2b) A member removes the link of one of the tenant's Procore projects.
CREATE OR REPLACE FUNCTION public.aws_procore_project_link_clear(
  p_tenant_id uuid,
  p_procore_company_id bigint,
  p_procore_project_id bigint,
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
    RAISE EXCEPTION 'procore_project_link_forbidden' USING ERRCODE = '42501';
  END IF;
  DELETE FROM public.procore_project_links l
   WHERE l.tenant_id = p_tenant_id AND l.procore_company_id = p_procore_company_id
     AND l.procore_project_id = p_procore_project_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count > 0;
END
$$;

REVOKE ALL ON FUNCTION public.aws_procore_project_link_set(uuid, bigint, bigint, uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.aws_procore_project_link_clear(uuid, bigint, bigint, uuid) FROM PUBLIC;

DO $sql200_revoke$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = v_role) THEN
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.aws_procore_project_link_set(uuid, bigint, bigint, uuid, uuid, uuid) FROM %I', v_role);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.aws_procore_project_link_clear(uuid, bigint, bigint, uuid) FROM %I', v_role);
    END IF;
  END LOOP;
END
$sql200_revoke$;

GRANT EXECUTE ON FUNCTION public.aws_procore_project_link_set(uuid, bigint, bigint, uuid, uuid, uuid) TO checksops;
GRANT EXECUTE ON FUNCTION public.aws_procore_project_link_clear(uuid, bigint, bigint, uuid) TO checksops;
COMMENT ON FUNCTION public.aws_procore_project_link_set(uuid, bigint, bigint, uuid, uuid, uuid) IS
  'SQL 200: a tenant member (p_user_id = auth.uid(), aws_can_write_tenant) links one Procore project to one of the tenant''s claims or cash jobs, replacing the project''s earlier link. checksops only.';
COMMENT ON FUNCTION public.aws_procore_project_link_clear(uuid, bigint, bigint, uuid) IS
  'SQL 200: a tenant member removes the link of one of the tenant''s Procore projects. checksops only.';
