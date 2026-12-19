-- SQL 203: a tenant member reads only the Moov account id a partner organization saved, for paying that partner when
-- the partner's Moov account carries no ChecksOps foreignID / metadata tag. AWS only: nothing under supabase/migrations
-- changes.
--
-- Why (owner report 2026-12-19): Condition One could not pay its partner Freedom Adjustment LLC; the payment screen
-- answered "This partner hasn't finished payment setup". The send endpoint (aws/functions/api/providers/production/
-- moov-send.mjs, resolveDestinations) finds a partner's Moov account only by GET /accounts?foreignID=<partner tenant id>
-- and keeps only an account tagged as that tenant's (isTenantAccountFor: foreignID and checksops_tenant_id metadata).
-- Freedom's Moov account was connected outside ChecksOps, so it has no foreignID and no checksops_tenant_id metadata:
-- the lookup finds nothing and the API answers partner_setup_required. The partner organization did save its Moov
-- account id in public.payment_provider_accounts (provider 'moov', per environment), but the API login (checksops, a
-- member of authenticated, subject to row-level security) cannot read another organization's row there. This file adds
-- a read-only lookup that returns that one id, and nothing else, to a member of the paying organization, only when the
-- partner relationship the send endpoint already requires holds. Using it in moov-send.mjs is a later, separate change.
--
-- A new migration, not an edit to any earlier file (AGENTS.md: migrations are append-only).
--
-- What this file does:
-- 1) public.aws_partner_payment_account(_tenant_id uuid, _partner_tenant_id uuid, _check_id uuid, _environment text)
--    RETURNS jsonb (new; plpgsql, STABLE, SECURITY DEFINER, search_path = public, row_security = off, owned by the
--    applying login like the other aws/workflows/sql DEFINER functions; EXECUTE revoked from PUBLIC and granted to
--    checksops only). Reads only; never raises for a refusal. In order:
--      {"ok": false, "error": "forbidden"}            no signed-in user (auth.uid() NULL), any NULL argument, or the
--                                                     caller is not a member of _tenant_id (aws_user_tenant_ids());
--      {"ok": false, "error": "forbidden"}            _partner_tenant_id = _tenant_id;
--      {"ok": false, "error": "invalid_environment"}  _environment is not 'production' or 'sandbox';
--      {"ok": false, "error": "partner_not_shared"}   the partner relationship does not hold;
--      {"ok": true, "provider_account_id": <text or null>}  otherwise.
--    The partner relationship is exactly the predicate moov-send.mjs resolveDestinations uses today (its `share`
--    query): an unrevoked shared_checks row for _check_id from _tenant_id to _partner_tenant_id, OR the pair is live in
--    tenant_partnerships (an active, unrevoked row in either direction; since = the earliest acceptance among those rows,
--    never later than now()) with no row of the pair revoked since then and no share of this check to the partner
--    revoked since then.
--    provider_account_id is public.payment_provider_accounts.provider_account_id of the row WHERE tenant_id =
--    _partner_tenant_id AND provider = 'moov' AND environment = _environment ORDER BY updated_at DESC NULLS LAST LIMIT 1
--    (the table holds one row per tenant, provider and environment; null when there is none or its id is null). No
--    name, bank, payment method, status or other column of any table is returned.
--
-- Not changed: no table, column, constraint, index, trigger, policy, grant on a table or row. shared_checks,
-- tenant_partnerships and payment_provider_accounts are only read.
--
-- Refuses (55000):
--   sql203_prerequisite_missing   a table, column, helper function or role the function needs is missing;
--   sql203_definer_cannot_read    the applying login does not own shared_checks, tenant_partnerships and
--                                 payment_provider_accounts without FORCE ROW LEVEL SECURITY and is neither a superuser
--                                 nor BYPASSRLS (the function reads them with row security off).
-- Idempotent: CREATE OR REPLACE FUNCTION, the REVOKE, the GRANT and the COMMENT.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.

DO $sql203_prereq$
DECLARE
  v_missing text[];
BEGIN
  SELECT array_agg(name ORDER BY name) INTO v_missing
  FROM (
    VALUES
      ('public.tenant_users', pg_catalog.to_regclass('public.tenant_users')::oid),
      ('public.shared_checks', pg_catalog.to_regclass('public.shared_checks')::oid),
      ('public.tenant_partnerships', pg_catalog.to_regclass('public.tenant_partnerships')::oid),
      ('public.payment_provider_accounts', pg_catalog.to_regclass('public.payment_provider_accounts')::oid),
      ('auth.uid()', pg_catalog.to_regprocedure('auth.uid()')::oid),
      ('public.aws_user_tenant_ids()', pg_catalog.to_regprocedure('public.aws_user_tenant_ids()')::oid),
      ('role checksops', (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'checksops'))
  ) AS req(name, obj)
  WHERE obj IS NULL;
  IF v_missing IS NULL THEN
    -- pg_attribute, not information_schema.columns: the latter lists only the columns the applying login holds a
    -- privilege on.
    SELECT array_agg('column public.' || want.tbl || '.' || want.col ORDER BY want.tbl, want.col) INTO v_missing
    FROM (VALUES
      ('payment_provider_accounts', 'environment'), ('payment_provider_accounts', 'provider'),
      ('payment_provider_accounts', 'provider_account_id'), ('payment_provider_accounts', 'tenant_id'),
      ('payment_provider_accounts', 'updated_at'),
      ('shared_checks', 'check_id'), ('shared_checks', 'revoked_at'), ('shared_checks', 'source_tenant_id'),
      ('shared_checks', 'target_tenant_id'),
      ('tenant_partnerships', 'accepted_at'), ('tenant_partnerships', 'created_at'),
      ('tenant_partnerships', 'invitee_tenant_id'), ('tenant_partnerships', 'inviter_tenant_id'),
      ('tenant_partnerships', 'revoked_at'), ('tenant_partnerships', 'status')) AS want(tbl, col)
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = pg_catalog.to_regclass('public.' || want.tbl) AND a.attname = want.col AND a.attnum > 0
         AND NOT a.attisdropped
    );
  END IF;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'sql203_prerequisite_missing: %', array_to_string(v_missing, ', ') USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class t
    JOIN pg_catalog.pg_roles me ON me.rolname = current_user
    WHERE t.oid IN ('public.shared_checks'::regclass, 'public.tenant_partnerships'::regclass,
                    'public.payment_provider_accounts'::regclass)
      AND NOT (me.rolsuper OR me.rolbypassrls
               OR (pg_catalog.pg_has_role(current_user, t.relowner, 'USAGE') AND NOT t.relforcerowsecurity))
  ) THEN
    RAISE EXCEPTION 'sql203_definer_cannot_read: the applying login must own public.shared_checks, public.tenant_partnerships and public.payment_provider_accounts (no FORCE ROW LEVEL SECURITY), or be a superuser or BYPASSRLS'
      USING ERRCODE = '55000';
  END IF;
END
$sql203_prereq$;

CREATE OR REPLACE FUNCTION public.aws_partner_payment_account(_tenant_id uuid, _partner_tenant_id uuid, _check_id uuid, _environment text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_account text;
BEGIN
  IF v_actor IS NULL OR _tenant_id IS NULL OR _partner_tenant_id IS NULL OR _check_id IS NULL OR _environment IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.aws_user_tenant_ids() t WHERE t = _tenant_id) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'forbidden');
  END IF;

  IF _partner_tenant_id = _tenant_id THEN
    RETURN jsonb_build_object('ok', false, 'error', 'forbidden');
  END IF;

  IF _environment NOT IN ('production', 'sandbox') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_environment');
  END IF;

  -- The partner relationship: moov-send.mjs resolveDestinations' share query, $1 = _check_id, $2 = _tenant_id,
  -- $3 = _partner_tenant_id.
  IF NOT (
    EXISTS (
      SELECT 1 FROM public.shared_checks
      WHERE check_id = _check_id AND revoked_at IS NULL
        AND source_tenant_id = _tenant_id AND target_tenant_id = _partner_tenant_id)
    OR EXISTS (
      SELECT 1
      FROM (
        SELECT min(LEAST(COALESCE(p.accepted_at, p.created_at, '-infinity'::timestamptz), now())) AS since
        FROM public.tenant_partnerships p
        WHERE p.status = 'active' AND p.revoked_at IS NULL
          AND ((p.inviter_tenant_id = _tenant_id AND p.invitee_tenant_id = _partner_tenant_id)
            OR (p.inviter_tenant_id = _partner_tenant_id AND p.invitee_tenant_id = _tenant_id))
      ) live
      WHERE live.since IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM public.tenant_partnerships q
          WHERE q.revoked_at IS NOT NULL AND q.revoked_at >= live.since
            AND ((q.inviter_tenant_id = _tenant_id AND q.invitee_tenant_id = _partner_tenant_id)
              OR (q.inviter_tenant_id = _partner_tenant_id AND q.invitee_tenant_id = _tenant_id)))
        AND NOT EXISTS (
          SELECT 1 FROM public.shared_checks s
          WHERE s.check_id = _check_id AND s.revoked_at IS NOT NULL AND s.revoked_at >= live.since
            AND s.source_tenant_id = _tenant_id AND s.target_tenant_id = _partner_tenant_id))
  ) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'partner_not_shared');
  END IF;

  SELECT a.provider_account_id INTO v_account
    FROM public.payment_provider_accounts a
   WHERE a.tenant_id = _partner_tenant_id AND a.provider = 'moov' AND a.environment = _environment
   ORDER BY a.updated_at DESC NULLS LAST
   LIMIT 1;

  RETURN jsonb_build_object('ok', true, 'provider_account_id', v_account);
END
$$;

REVOKE ALL ON FUNCTION public.aws_partner_payment_account(uuid, uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.aws_partner_payment_account(uuid, uuid, uuid, text) TO checksops;
COMMENT ON FUNCTION public.aws_partner_payment_account(uuid, uuid, uuid, text) IS
  'SQL 203: a tenant member reads only the Moov account id a partner organization saved (payment_provider_accounts, provider moov, the given environment), for paying that partner when the partner''s Moov account carries no ChecksOps foreignID/metadata tag (accounts connected outside ChecksOps); only while the check is shared with the partner or the partnership is live (moov-send.mjs''s rule). Read only; checksops only.';
