-- SQL 209: partner API keys that see every check of their company, and alert addresses a partner can turn on and off.
-- The database side of the Zapier connection. AWS only: nothing under supabase/migrations changes.
--
-- Why (owner 2026-12-22, asked whether a customer's key may see all of their company's checks): "The company should
-- always see everything". Today (SQL 187) a key sees only the checks it filed, so a check a person uploads in ChecksOps
-- never reaches it, and a connection has one webhook address that only the platform owner sets. Zapier needs an address
-- per automation, added and removed by the partner's own calls.
--
-- What this file does (SQL 187's tables, functions and trigger are not changed):
--   1) Three new tables, ROW LEVEL SECURITY on, no policy, no grant: only the functions below read or write them.
--      a) public.partner_api_company_scopes: a row means that connection sees every check of its own company. A
--         connection without a row (every connection that exists today) keeps seeing only the checks it filed.
--      b) public.partner_api_hooks: an alert address of a connection for one event type, active or removed.
--      c) public.partner_api_hook_deliveries: one row per hook and event, with its delivery state, so one failing
--         address does not hold up another.
--   2) Internal functions, no EXECUTE for anyone but the owner:
--      a) aws_partner_api_company_snapshot(_connection_id, _check_id): the check in the shape SQL 187 gives a partner;
--         external_claim_id and external_reference are null when this connection did not file it.
--      b) aws_partner_api_company_enqueue(...): queues one event in SQL 187's partner_api_events for a company
--         connection, under the dedupe keys SQL 187 uses.
--   3) Platform owner only (auth.uid() is aws_is_platform_owner_user):
--      aws_partner_api_enable_company_scope(_connection_id). One way: to take it back, revoke the key.
--   4) For a partner call, made as the connection's acting user (SQL 187's aws_partner_api_caller_connection):
--      a) aws_partner_api_has_company_scope(_connection_id);
--      b) aws_partner_api_company_get_check(_connection_id, _check_id) and
--         aws_partner_api_company_list_checks(_connection_id, _claim_number, _limit): 42501 company_scope_required
--         without a scope row; never a check of another company;
--      c) aws_partner_api_add_hook(_connection_id, _url, _event_type): at most 50 active per connection; the same
--         address and type again answers the hook that exists;
--      d) aws_partner_api_remove_hook(_connection_id, _hook_id): its undelivered alerts are cancelled.
--   5) Triggers, each unable to fail the change it watches (any error is a WARNING):
--      a) check_intake_items INSERT, at commit: check.created for each active company connection of the check's
--         company that has no link to it (a check the connection filed itself is SQL 187's);
--      b) check_intake_items UPDATE of status or ocr_status: check.status_changed, check.read, check.read_failed,
--         for the same connections;
--      c) partner_api_events INSERT: one delivery per active hook of the connection for that event type. It serves
--         every connection's hooks, company scope or not.
--   6) For the sender: aws_partner_api_hook_deliveries_claim(_limit) and
--      aws_partner_api_hook_delivery_finish(_id, _delivered, _status_code, _error), with SQL 187's retry schedule (8
--      attempts). A 410 answer means the automation was switched off: the hook is removed.
--
-- Nothing calls these functions until later, separate Lambda steps. Until a scope row or a hook exists, the triggers
-- queue nothing.
-- Not in this file: money movement, bank details, check images, the signing secret, claims.
--
-- Refuses to run (55000 sql209_prerequisite_missing) without SQL 187's tables, functions and trigger; and (55000
-- sql209_unexpected_table) when one of its tables exists with other columns.
-- Transactions: no BEGIN/COMMIT; the guarded SQL executor runs the file inside one transaction.
-- Idempotent. Not applied by this change: staging first, then production, through the guarded SQL path (AGENTS.md).

DO $sql209_prerequisites$
DECLARE
  v_missing text[] := ARRAY[]::text[];
  v_cols text[];
  r record;
BEGIN
  FOR r IN SELECT unnest(ARRAY[
    'auth.uid()', 'public.aws_is_platform_owner_user(uuid)', 'public.aws_partner_api_caller_connection(uuid)',
    'public.aws_partner_api_check_snapshot(uuid, uuid)']) AS fn
  LOOP
    IF to_regprocedure(r.fn) IS NULL THEN
      v_missing := array_append(v_missing, r.fn);
    END IF;
  END LOOP;
  FOR r IN SELECT unnest(ARRAY[
    'check_intake_items', 'partner_api_connections', 'partner_api_check_links', 'partner_api_events']) AS tbl
  LOOP
    IF to_regclass('public.' || r.tbl) IS NULL THEN
      v_missing := array_append(v_missing, 'table ' || r.tbl);
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgname = 'aws_partner_api_check_change' AND NOT t.tgisinternal) THEN
    v_missing := array_append(v_missing, 'trigger aws_partner_api_check_change');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = 'checksops') THEN
    v_missing := array_append(v_missing, 'role checksops');
  END IF;
  IF cardinality(v_missing) > 0 THEN
    RAISE EXCEPTION 'sql209_prerequisite_missing: %', array_to_string(v_missing, ', ') USING ERRCODE = '55000';
  END IF;

  FOR r IN
    SELECT * FROM (VALUES
      ('partner_api_company_scopes', ARRAY['connection_id', 'created_at', 'created_by', 'tenant_id']::text[]),
      ('partner_api_hooks', ARRAY[
        'connection_id', 'created_at', 'event_type', 'id', 'removed_at', 'removed_reason', 'status', 'tenant_id', 'url']::text[]),
      ('partner_api_hook_deliveries', ARRAY[
        'attempts', 'claimed_at', 'created_at', 'event_id', 'finished_at', 'hook_id', 'id', 'last_error',
        'last_status_code', 'next_attempt_at', 'status']::text[])
    ) AS v(tbl, cols)
  LOOP
    IF to_regclass('public.' || r.tbl) IS NOT NULL THEN
      SELECT array_agg(a.attname::text ORDER BY a.attname) INTO v_cols
        FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = ('public.' || r.tbl)::regclass AND a.attnum > 0 AND NOT a.attisdropped;
      IF v_cols IS DISTINCT FROM r.cols THEN
        RAISE EXCEPTION 'sql209_unexpected_table: public.% has columns %', r.tbl, v_cols USING ERRCODE = '55000';
      END IF;
    END IF;
  END LOOP;
END
$sql209_prerequisites$;

-- 1a) A row: this connection sees every check of its own company.
CREATE TABLE IF NOT EXISTS public.partner_api_company_scopes (
  connection_id uuid PRIMARY KEY REFERENCES public.partner_api_connections(id),
  tenant_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL
);
CREATE INDEX IF NOT EXISTS partner_api_company_scopes_tenant_idx ON public.partner_api_company_scopes (tenant_id);

-- 1b) An alert address of a connection, for one event type.
CREATE TABLE IF NOT EXISTS public.partner_api_hooks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id uuid NOT NULL REFERENCES public.partner_api_connections(id),
  tenant_id uuid NOT NULL,
  url text NOT NULL CONSTRAINT partner_api_hooks_url CHECK (url ~ '^https://[^[:space:]]+$' AND length(url) <= 2000),
  event_type text NOT NULL CONSTRAINT partner_api_hooks_event_type
    CHECK (event_type IN ('check.created', 'check.read', 'check.read_failed', 'check.status_changed')),
  status text NOT NULL DEFAULT 'active' CONSTRAINT partner_api_hooks_status CHECK (status IN ('active', 'removed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  removed_reason text CONSTRAINT partner_api_hooks_removed_reason CHECK (removed_reason IS NULL OR removed_reason IN ('partner', 'gone'))
);
CREATE INDEX IF NOT EXISTS partner_api_hooks_active_idx
  ON public.partner_api_hooks (connection_id, event_type) WHERE status = 'active';

-- 1c) One event to one address.
CREATE TABLE IF NOT EXISTS public.partner_api_hook_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hook_id uuid NOT NULL REFERENCES public.partner_api_hooks(id),
  event_id uuid NOT NULL REFERENCES public.partner_api_events(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending' CONSTRAINT partner_api_hook_deliveries_status
    CHECK (status IN ('pending', 'sending', 'delivered', 'failed', 'cancelled')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz,
  last_status_code integer,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  CONSTRAINT partner_api_hook_deliveries_once UNIQUE (hook_id, event_id)
);
CREATE INDEX IF NOT EXISTS partner_api_hook_deliveries_due_idx
  ON public.partner_api_hook_deliveries (next_attempt_at) WHERE status IN ('pending', 'sending');
CREATE INDEX IF NOT EXISTS partner_api_hook_deliveries_event_idx ON public.partner_api_hook_deliveries (event_id);

ALTER TABLE public.partner_api_company_scopes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.partner_api_hooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.partner_api_hook_deliveries ENABLE ROW LEVEL SECURITY;
-- No grant to anyone but the owner, whatever the database's default privileges gave the new tables.
DO $sql209_table_acl$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT DISTINCT c.oid::regclass AS tbl, a.grantee
      FROM pg_catalog.pg_class c
      CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
     WHERE c.oid IN ('public.partner_api_company_scopes'::regclass, 'public.partner_api_hooks'::regclass,
                     'public.partner_api_hook_deliveries'::regclass)
       AND a.grantee <> c.relowner
  LOOP
    IF r.grantee = 0 THEN
      EXECUTE format('REVOKE ALL ON TABLE %s FROM PUBLIC', r.tbl);
    ELSE
      EXECUTE format('REVOKE ALL ON TABLE %s FROM %I', r.tbl, pg_catalog.pg_get_userbyid(r.grantee));
    END IF;
  END LOOP;
END
$sql209_table_acl$;
COMMENT ON TABLE public.partner_api_company_scopes IS
  'SQL 209: a row means that partner connection sees every check of its own company. RLS on, no policy, no grant.';
COMMENT ON TABLE public.partner_api_hooks IS
  'SQL 209: a partner connection''s alert addresses, one event type each. RLS on, no policy, no grant.';
COMMENT ON TABLE public.partner_api_hook_deliveries IS
  'SQL 209: one partner event to one alert address, with its delivery state. RLS on, no policy, no grant.';

-- 2a) A check of the connection's company, in the shape of SQL 187's aws_partner_api_check_snapshot.
CREATE OR REPLACE FUNCTION public.aws_partner_api_company_snapshot(_connection_id uuid, _check_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT COALESCE(
    (SELECT public.aws_partner_api_check_snapshot(l.check_id, l.id)
       FROM public.partner_api_check_links l
      WHERE l.connection_id = s.connection_id AND l.check_id = c.id),
    jsonb_build_object(
      'id', c.id,
      'external_claim_id', NULL,
      'external_reference', NULL,
      'status', c.status,
      'stage', c.check_stage::text,
      'read_status', c.ocr_status,
      'carrier_name', c.carrier_name,
      'check_number', c.check_number,
      'amount', c.amount,
      'issue_date', c.issue_date,
      'payee_line', c.payee_line,
      'is_multi_payee', c.is_multi_payee,
      'claim_number_on_check', c.detected_claim_number,
      'deposited_at', c.deposited_at,
      'created_at', c.created_at,
      'updated_at', c.updated_at
    ))
    FROM public.partner_api_company_scopes s
    JOIN public.check_intake_items c ON c.tenant_id = s.tenant_id
   WHERE s.connection_id = _connection_id AND c.id = _check_id
$$;
COMMENT ON FUNCTION public.aws_partner_api_company_snapshot(uuid, uuid) IS
  'SQL 209: a check of a company connection''s own company as a partner sees it; NULL for another company''s. No EXECUTE grant.';

-- 2b) Queue one event for a company connection, under SQL 187's dedupe keys.
CREATE OR REPLACE FUNCTION public.aws_partner_api_company_enqueue(
  _connection_id uuid, _check_id uuid, _event_type text, _dedupe_key text, _extra jsonb
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_tenant uuid;
  v_check jsonb;
BEGIN
  SELECT c.tenant_id INTO v_tenant
    FROM public.partner_api_company_scopes s
    JOIN public.partner_api_connections c ON c.id = s.connection_id AND c.tenant_id = s.tenant_id
   WHERE s.connection_id = _connection_id AND c.status = 'active';
  IF NOT FOUND THEN
    RETURN;
  END IF;
  v_check := public.aws_partner_api_company_snapshot(_connection_id, _check_id);
  IF v_check IS NULL THEN
    RETURN;
  END IF;
  INSERT INTO public.partner_api_events (connection_id, tenant_id, check_id, event_type, dedupe_key, payload)
  VALUES (_connection_id, v_tenant, _check_id, _event_type, left(_dedupe_key, 200),
          jsonb_build_object('type', _event_type, 'check', v_check) || COALESCE(_extra, '{}'::jsonb))
  ON CONFLICT ON CONSTRAINT partner_api_events_dedupe_key DO NOTHING;
END
$$;
COMMENT ON FUNCTION public.aws_partner_api_company_enqueue(uuid, uuid, text, text, jsonb) IS
  'SQL 209: queues one event for an active company connection (once per dedupe key). Called only by SQL 209''s triggers; no EXECUTE grant.';

-- 3) The platform owner lets a connection see its whole company.
CREATE OR REPLACE FUNCTION public.aws_partner_api_enable_company_scope(_connection_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_conn public.partner_api_connections;
BEGIN
  IF auth.uid() IS NULL OR NOT public.aws_is_platform_owner_user(auth.uid()) THEN
    RAISE EXCEPTION 'not_authorized' USING ERRCODE = '42501';
  END IF;
  SELECT c.* INTO v_conn FROM public.partner_api_connections c WHERE c.id = _connection_id AND c.status = 'active' FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'connection_not_found' USING ERRCODE = 'P0002';
  END IF;
  INSERT INTO public.partner_api_company_scopes (connection_id, tenant_id, created_by)
  VALUES (v_conn.id, v_conn.tenant_id, auth.uid())
  ON CONFLICT (connection_id) DO NOTHING;
  RETURN jsonb_build_object('ok', true, 'connection_id', v_conn.id, 'tenant_id', v_conn.tenant_id, 'company_scope', true);
END
$$;
COMMENT ON FUNCTION public.aws_partner_api_enable_company_scope(uuid) IS
  'SQL 209: the platform owner lets an active partner connection see every check of its own company. Undone only by revoking the key. checksops only.';

-- 4a) Does the caller's connection see its whole company?
CREATE OR REPLACE FUNCTION public.aws_partner_api_has_company_scope(_connection_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_conn public.partner_api_connections := public.aws_partner_api_caller_connection(_connection_id);
BEGIN
  RETURN EXISTS (
    SELECT 1 FROM public.partner_api_company_scopes s WHERE s.connection_id = v_conn.id AND s.tenant_id = v_conn.tenant_id
  );
END
$$;
COMMENT ON FUNCTION public.aws_partner_api_has_company_scope(uuid) IS
  'SQL 209: for a partner call, whether the connection sees every check of its company. checksops only.';

-- 4b) One check, and the newest checks, of the connection's company.
CREATE OR REPLACE FUNCTION public.aws_partner_api_company_get_check(_connection_id uuid, _check_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
BEGIN
  IF NOT public.aws_partner_api_has_company_scope(_connection_id) THEN
    RAISE EXCEPTION 'company_scope_required' USING ERRCODE = '42501';
  END IF;
  RETURN public.aws_partner_api_company_snapshot(_connection_id, _check_id);
END
$$;
COMMENT ON FUNCTION public.aws_partner_api_company_get_check(uuid, uuid) IS
  'SQL 209: for a partner call with company scope, one check of its company; NULL for any other. checksops only.';

CREATE OR REPLACE FUNCTION public.aws_partner_api_company_list_checks(_connection_id uuid, _claim_number text, _limit integer)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_conn public.partner_api_connections := public.aws_partner_api_caller_connection(_connection_id);
  v_limit integer := LEAST(GREATEST(COALESCE(_limit, 50), 1), 100);
  v_claim text := NULLIF(trim(COALESCE(_claim_number, '')), '');
BEGIN
  IF NOT public.aws_partner_api_has_company_scope(_connection_id) THEN
    RAISE EXCEPTION 'company_scope_required' USING ERRCODE = '42501';
  END IF;
  RETURN COALESCE((
    SELECT jsonb_agg(public.aws_partner_api_company_snapshot(v_conn.id, x.id) ORDER BY x.created_at DESC, x.id)
      FROM (
        SELECT c.id, c.created_at
          FROM public.check_intake_items c
         WHERE c.tenant_id = v_conn.tenant_id
           AND (v_claim IS NULL OR c.detected_claim_number = v_claim)
         ORDER BY c.created_at DESC, c.id
         LIMIT v_limit
      ) x
  ), '[]'::jsonb);
END
$$;
COMMENT ON FUNCTION public.aws_partner_api_company_list_checks(uuid, text, integer) IS
  'SQL 209: for a partner call with company scope, its company''s checks (1-100, newest first), for one claim number read from the check or all. checksops only.';

-- 4c) The partner turns an alert on.
CREATE OR REPLACE FUNCTION public.aws_partner_api_add_hook(_connection_id uuid, _url text, _event_type text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_conn public.partner_api_connections := public.aws_partner_api_caller_connection(_connection_id);
  v_url text := trim(COALESCE(_url, ''));
  v_id uuid;
BEGIN
  IF v_url !~ '^https://[^[:space:]]+$' OR length(v_url) > 2000 THEN
    RAISE EXCEPTION 'invalid_hook_url' USING ERRCODE = '22023';
  END IF;
  IF _event_type IS NULL OR _event_type NOT IN ('check.created', 'check.read', 'check.read_failed', 'check.status_changed') THEN
    RAISE EXCEPTION 'invalid_event_type' USING ERRCODE = '22023';
  END IF;
  -- One connection's adds are serialized, so the limit and the repeat check hold under concurrent calls.
  PERFORM 1 FROM public.partner_api_connections c WHERE c.id = v_conn.id FOR UPDATE;
  SELECT h.id INTO v_id FROM public.partner_api_hooks h
   WHERE h.connection_id = v_conn.id AND h.status = 'active' AND h.event_type = _event_type AND h.url = v_url;
  IF NOT FOUND THEN
    IF (SELECT count(*) FROM public.partner_api_hooks h WHERE h.connection_id = v_conn.id AND h.status = 'active') >= 50 THEN
      RAISE EXCEPTION 'too_many_hooks' USING ERRCODE = '22023';
    END IF;
    INSERT INTO public.partner_api_hooks (connection_id, tenant_id, url, event_type)
    VALUES (v_conn.id, v_conn.tenant_id, v_url, _event_type)
    RETURNING id INTO v_id;
  END IF;
  RETURN jsonb_build_object('ok', true, 'hook_id', v_id, 'event_type', _event_type);
END
$$;
COMMENT ON FUNCTION public.aws_partner_api_add_hook(uuid, text, text) IS
  'SQL 209: for a partner call, adds an alert address for one event type (at most 50 active; a repeat answers the existing one). checksops only.';

-- 4d) The partner turns an alert off.
CREATE OR REPLACE FUNCTION public.aws_partner_api_remove_hook(_connection_id uuid, _hook_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_conn public.partner_api_connections := public.aws_partner_api_caller_connection(_connection_id);
BEGIN
  PERFORM 1 FROM public.partner_api_hooks h WHERE h.id = _hook_id AND h.connection_id = v_conn.id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'hook_not_found' USING ERRCODE = 'P0002';
  END IF;
  UPDATE public.partner_api_hooks h SET status = 'removed', removed_at = now(), removed_reason = 'partner'
   WHERE h.id = _hook_id AND h.status = 'active';
  UPDATE public.partner_api_hook_deliveries d SET status = 'cancelled', finished_at = now()
   WHERE d.hook_id = _hook_id AND d.status = 'pending';
  RETURN jsonb_build_object('ok', true, 'hook_id', _hook_id);
END
$$;
COMMENT ON FUNCTION public.aws_partner_api_remove_hook(uuid, uuid) IS
  'SQL 209: for a partner call, removes one of the connection''s alert addresses and cancels its undelivered alerts; removing it again is fine. checksops only.';

-- 5a, 5b) A check of the company was added, read or changed status.
CREATE OR REPLACE FUNCTION public.aws_partner_api_on_company_check()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_connection uuid;
  v_xact text;
BEGIN
  BEGIN
    FOR v_connection IN
      SELECT s.connection_id FROM public.partner_api_company_scopes s
       WHERE s.tenant_id = NEW.tenant_id
         AND NOT EXISTS (SELECT 1 FROM public.partner_api_check_links l
                          WHERE l.connection_id = s.connection_id AND l.check_id = NEW.id)
       ORDER BY s.connection_id
    LOOP
      IF TG_OP = 'INSERT' THEN
        PERFORM public.aws_partner_api_company_enqueue(v_connection, NEW.id, 'check.created', 'created:' || NEW.id::text, NULL);
        CONTINUE;
      END IF;
      v_xact := COALESCE(v_xact, pg_catalog.pg_current_xact_id()::text);
      -- The check id is in the key: one transaction can change many checks of a company.
      IF NEW.ocr_status IS DISTINCT FROM OLD.ocr_status AND NEW.ocr_status IN ('completed', 'failed') THEN
        PERFORM public.aws_partner_api_company_enqueue(
          v_connection, NEW.id, CASE NEW.ocr_status WHEN 'completed' THEN 'check.read' ELSE 'check.read_failed' END,
          'read:' || NEW.ocr_status || ':' || NEW.id::text || ':' || v_xact, NULL);
      END IF;
      IF NEW.status IS DISTINCT FROM OLD.status THEN
        PERFORM public.aws_partner_api_company_enqueue(
          v_connection, NEW.id, 'check.status_changed',
          'status:' || COALESCE(NEW.status, '') || ':' || NEW.id::text || ':' || v_xact,
          jsonb_build_object('previous_status', OLD.status));
      END IF;
    END LOOP;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'sql209_company_event_failed: check_intake_items % (%)', NEW.id, SQLSTATE;
  END;
  RETURN NULL;
END
$$;
COMMENT ON FUNCTION public.aws_partner_api_on_company_check() IS
  'SQL 209: trigger function. Queues events for the company connections of a check''s company that did not file it; never fails the change it watches.';
-- At commit, so a check the partner files and links in the same transaction is SQL 187's alone.
DROP TRIGGER IF EXISTS aws_partner_api_company_check_added ON public.check_intake_items;
CREATE CONSTRAINT TRIGGER aws_partner_api_company_check_added
  AFTER INSERT ON public.check_intake_items
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.aws_partner_api_on_company_check();
DROP TRIGGER IF EXISTS aws_partner_api_company_check_change ON public.check_intake_items;
CREATE TRIGGER aws_partner_api_company_check_change
  AFTER UPDATE ON public.check_intake_items
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.ocr_status IS DISTINCT FROM NEW.ocr_status)
  EXECUTE FUNCTION public.aws_partner_api_on_company_check();

-- 5c) An event was queued: one delivery per alert address that wants it.
CREATE OR REPLACE FUNCTION public.aws_partner_api_on_event()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
BEGIN
  BEGIN
    INSERT INTO public.partner_api_hook_deliveries (hook_id, event_id)
    SELECT h.id, NEW.id FROM public.partner_api_hooks h
     WHERE h.connection_id = NEW.connection_id AND h.event_type = NEW.event_type AND h.status = 'active'
    ON CONFLICT ON CONSTRAINT partner_api_hook_deliveries_once DO NOTHING;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'sql209_hook_delivery_failed: partner_api_events % (%)', NEW.id, SQLSTATE;
  END;
  RETURN NULL;
END
$$;
COMMENT ON FUNCTION public.aws_partner_api_on_event() IS
  'SQL 209: trigger function. One delivery per active alert address of the connection for the event''s type; never fails the event.';
DROP TRIGGER IF EXISTS aws_partner_api_event_hooks ON public.partner_api_events;
CREATE TRIGGER aws_partner_api_event_hooks
  AFTER INSERT ON public.partner_api_events
  FOR EACH ROW EXECUTE FUNCTION public.aws_partner_api_on_event();

-- 6a) The sender takes due deliveries.
CREATE OR REPLACE FUNCTION public.aws_partner_api_hook_deliveries_claim(_limit integer)
RETURNS TABLE (
  delivery_id uuid, event_id uuid, sequence bigint, connection_id uuid, event_type text, payload jsonb,
  created_at timestamptz, webhook_url text, webhook_secret_version integer, attempt integer
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
#variable_conflict use_column
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(_limit, 50), 1), 100);
  r record;
BEGIN
  UPDATE public.partner_api_hook_deliveries d
     SET status = 'failed', finished_at = now(), last_error = COALESCE(d.last_error, 'not_finished')
   WHERE d.status = 'sending' AND d.claimed_at < now() - interval '5 minutes' AND d.attempts >= 8;

  FOR r IN
    SELECT d.id, d.attempts, h.url, h.status AS hook_status, c.status AS connection_status, c.webhook_secret_version,
           e.id AS event_id, e.sequence, e.connection_id, e.event_type, e.payload, e.created_at
      FROM public.partner_api_hook_deliveries d
      JOIN public.partner_api_hooks h ON h.id = d.hook_id
      JOIN public.partner_api_events e ON e.id = d.event_id
      JOIN public.partner_api_connections c ON c.id = h.connection_id
     WHERE (d.status = 'pending' AND d.next_attempt_at <= now())
        OR (d.status = 'sending' AND d.claimed_at < now() - interval '5 minutes' AND d.attempts < 8)
     ORDER BY d.next_attempt_at, e.sequence
     LIMIT v_limit
     FOR UPDATE OF d SKIP LOCKED
  LOOP
    IF r.hook_status <> 'active' OR r.connection_status <> 'active' THEN
      UPDATE public.partner_api_hook_deliveries d SET status = 'cancelled', finished_at = now() WHERE d.id = r.id;
      CONTINUE;
    END IF;
    UPDATE public.partner_api_hook_deliveries d
       SET status = 'sending', attempts = d.attempts + 1, claimed_at = now() WHERE d.id = r.id;
    delivery_id := r.id; event_id := r.event_id; sequence := r.sequence; connection_id := r.connection_id;
    event_type := r.event_type; payload := r.payload; created_at := r.created_at; webhook_url := r.url;
    webhook_secret_version := r.webhook_secret_version; attempt := r.attempts + 1;
    RETURN NEXT;
  END LOOP;
END
$$;
COMMENT ON FUNCTION public.aws_partner_api_hook_deliveries_claim(integer) IS
  'SQL 209: the webhook sender takes up to _limit (1-100) due alert deliveries; one whose address was removed or whose key was revoked is cancelled. checksops only.';

-- 6b) The sender records the outcome.
CREATE OR REPLACE FUNCTION public.aws_partner_api_hook_delivery_finish(_id uuid, _delivered boolean, _status_code integer, _error text)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_ok boolean := COALESCE(_delivered, false);
  v_gone boolean := NOT COALESCE(_delivered, false) AND COALESCE(_status_code = 410, false);
  v_hook uuid;
  v_status text;
BEGIN
  UPDATE public.partner_api_hook_deliveries d
     SET last_status_code = _status_code,
         last_error = CASE WHEN v_ok THEN NULL ELSE left(COALESCE(_error, 'not_delivered'), 500) END,
         status = CASE WHEN v_ok THEN 'delivered' WHEN v_gone OR d.attempts >= 8 THEN 'failed' ELSE 'pending' END,
         next_attempt_at = CASE WHEN v_ok OR v_gone OR d.attempts >= 8 THEN d.next_attempt_at
                                ELSE now() + (ARRAY[1, 5, 30, 120, 360, 720, 1440])[d.attempts] * interval '1 minute' END,
         finished_at = CASE WHEN v_ok OR v_gone OR d.attempts >= 8 THEN now() END
   WHERE d.id = _id AND d.status = 'sending'
  RETURNING d.hook_id, d.status INTO v_hook, v_status;
  IF v_gone AND v_hook IS NOT NULL THEN
    UPDATE public.partner_api_hooks h SET status = 'removed', removed_at = now(), removed_reason = 'gone'
     WHERE h.id = v_hook AND h.status = 'active';
    UPDATE public.partner_api_hook_deliveries d SET status = 'cancelled', finished_at = now()
     WHERE d.hook_id = v_hook AND d.status = 'pending';
  END IF;
  RETURN v_status;
END
$$;
COMMENT ON FUNCTION public.aws_partner_api_hook_delivery_finish(uuid, boolean, integer, text) IS
  'SQL 209: the webhook sender records one alert delivery; retried after 1, 5, 30 minutes, 2, 6, 12 and 24 hours (8 attempts), then failed. A 410 answer removes the address. checksops only.';

-- 7) EXECUTE: nobody but the owner, then checksops for the functions the API and the sender call.
DO $sql209_function_acl$
DECLARE
  v_role text;
  v_fn text;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY[
    'public.aws_partner_api_company_snapshot(uuid, uuid)',
    'public.aws_partner_api_company_enqueue(uuid, uuid, text, text, jsonb)',
    'public.aws_partner_api_on_company_check()',
    'public.aws_partner_api_on_event()',
    'public.aws_partner_api_enable_company_scope(uuid)',
    'public.aws_partner_api_has_company_scope(uuid)',
    'public.aws_partner_api_company_get_check(uuid, uuid)',
    'public.aws_partner_api_company_list_checks(uuid, text, integer)',
    'public.aws_partner_api_add_hook(uuid, text, text)',
    'public.aws_partner_api_remove_hook(uuid, uuid)',
    'public.aws_partner_api_hook_deliveries_claim(integer)',
    'public.aws_partner_api_hook_delivery_finish(uuid, boolean, integer, text)']
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', v_fn);
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'checksops'] LOOP
      IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = v_role) THEN
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', v_fn, v_role);
      END IF;
    END LOOP;
  END LOOP;
END
$sql209_function_acl$;
GRANT EXECUTE ON FUNCTION public.aws_partner_api_enable_company_scope(uuid) TO checksops;
GRANT EXECUTE ON FUNCTION public.aws_partner_api_has_company_scope(uuid) TO checksops;
GRANT EXECUTE ON FUNCTION public.aws_partner_api_company_get_check(uuid, uuid) TO checksops;
GRANT EXECUTE ON FUNCTION public.aws_partner_api_company_list_checks(uuid, text, integer) TO checksops;
GRANT EXECUTE ON FUNCTION public.aws_partner_api_add_hook(uuid, text, text) TO checksops;
GRANT EXECUTE ON FUNCTION public.aws_partner_api_remove_hook(uuid, uuid) TO checksops;
GRANT EXECUTE ON FUNCTION public.aws_partner_api_hook_deliveries_claim(integer) TO checksops;
GRANT EXECUTE ON FUNCTION public.aws_partner_api_hook_delivery_finish(uuid, boolean, integer, text) TO checksops;
