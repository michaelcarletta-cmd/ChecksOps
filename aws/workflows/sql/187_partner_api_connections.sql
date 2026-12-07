-- SQL 187: the database side of the partner API (phase 1, status sync with API upload): a company's connection to a
-- partner system such as ClaimTitan, the checks that partner filed, and the queue of events sent back to it.
-- AWS only: nothing under supabase/migrations changes.
--
-- Why (owner 2026-12-07): "ClaimTitan is interested in integrating with ChecksOps", "I want a user to be able to upload
-- a check in Claim Titan so that is captures everything as it would if it was uploaded in ChecksOps. I want the Check
-- to also show in ChecksOps if uploaded through Claim Titan", then "go with the API upload and start building phase 1".
--
-- Today every API route needs a signed-in person (a Cognito token mapped to an application user); nothing lets another
-- system call ChecksOps for a company, and nothing tells another system that a check changed. The Freedom Claims bridge
-- that once did both for one partner was removed by SQL 95. This file is the general replacement's storage: no partner
-- is named in it.
--
-- How a partner call will work (the API routes are a later, separate Lambda step; nothing in this file is reachable
-- until then):
--   - the platform owner creates a connection for a company in ChecksOps and is shown an API key once (owner
--     2026-12-07: "For right now the platform tenant can create the API keys"). Only the key's public id and the
--     SHA-256 of its secret are stored here;
--   - every partner call presents the key. The API authenticates it (3a) and then does its work as the connection's
--     acting user, a member of the company the platform owner names when creating it, so every existing row level
--     security policy, audit column and API rule applies unchanged (the platform owner is never a tenant member, SQL
--     90, so cannot be the acting user). A connection whose acting user is no longer a member of the company stops
--     working;
--   - a check the partner files is an ordinary check_intake_items row of the company (it shows in ChecksOps like any
--     other) plus one link row here carrying the partner's own claim id and reference;
--   - when a linked check is read (OCR) or changes status, one event row is queued in the same transaction. A separate
--     sender (a later step: a Lambda on a schedule, like SQL 176's push sender) delivers events to the connection's
--     webhook address, signed, with retries. The partner can also list events to recover any it missed.
--
-- What this file does:
--   1) Four new tables, each ROW LEVEL SECURITY on, no policy, no table grant: only the functions below, which run as
--      the table owner, read or write them.
--      a) public.partner_api_connections: one row per company and API key (partner name, label, acting user, key id,
--         key hash, webhook address, webhook signing secret version, requests per minute, active or revoked).
--      b) public.partner_api_check_links: one row per check a connection filed (the partner's claim id and reference,
--         and the request's idempotency key and hash). One link per connection and check; one per connection and
--         idempotency key. Removed with its check.
--      c) public.partner_api_events: one row per event and connection, numbered (sequence) so a partner can page
--         through them in order, with its payload and delivery state. Unique per connection and dedupe key.
--      d) public.partner_api_rate_windows: requests counted per connection and minute.
--   2) Three internal functions, no EXECUTE for anyone but the owner:
--      a) aws_partner_api_check_snapshot(_check_id uuid, _link_id uuid): the check as a partner sees it (ids, status,
--         stage, read status, carrier, check number, amount, issue date, payee line, claim number on the check,
--         deposited_at). The one definition of that shape, used by every read and every event.
--      b) aws_partner_api_enqueue(_link_id uuid, _event_type text, _dedupe_key text, _extra jsonb): the one insert
--         into the event queue. Nothing is queued for a revoked connection.
--      c) aws_partner_api_caller_connection(_connection_id uuid): the active connection whose acting user is
--         auth.uid() and still a member of its company, else 42501 not_authorized.
--   3) One function for the API before it knows who is calling, EXECUTE for checksops (the API login) and the owner:
--      a) aws_partner_api_authenticate(_key_id text, _key_hash text): answers {ok: true, connection_id, tenant_id,
--         acting_user_id, partner, webhook_configured} for an active key, and counts the request. An unknown key, a
--         revoked one and a wrong secret all read invalid_key; an acting user who left the company reads
--         connection_suspended; more requests in the minute than the connection allows reads rate_limited with
--         retry_after_seconds.
--   4) Four functions for the platform owner (auth.uid() is SQL 90's aws_is_platform_owner_user), EXECUTE for
--      checksops and the owner. Anyone else, a member of the company included, reads 42501 not_authorized.
--      a) aws_partner_api_create_connection(_tenant_id, _acting_user_id, _partner, _label, _key_id, _key_hash,
--         _webhook_url): for an existing company (else P0002 tenant_not_found) and an acting user who is a member of
--         it (else 22023 invalid_acting_user). At most 10 active connections per company.
--      b) aws_partner_api_set_webhook(_connection_id, _webhook_url): an https address, or NULL for none.
--      c) aws_partner_api_revoke_connection(_connection_id): the key stops working at once; queued events are closed
--         by the sender as no_endpoint.
--      d) aws_partner_api_list_connections(_tenant_id): one company's connections, or every company's when
--         _tenant_id is NULL; never the key hash.
--      An unknown connection id reads P0002 connection_not_found.
--   5) Five functions for a partner call, made as the acting user, EXECUTE for checksops and the owner:
--      a) aws_partner_api_find_request(_connection_id, _idempotency_key): the check an earlier request with this key
--         filed, with that request's hash, so a repeated request returns the same check and a different request under
--         the same key can be refused.
--      b) aws_partner_api_link_check(_connection_id, _check_id, _external_claim_id, _external_reference,
--         _idempotency_key, _request_hash): links a check of the connection's company and queues check.created.
--      c) aws_partner_api_get_check(_connection_id, _check_id): a linked check's snapshot, NULL when the connection
--         did not file that check (checks filed in ChecksOps itself are not visible to a partner).
--      d) aws_partner_api_list_checks(_connection_id, _external_claim_id, _limit): linked checks, newest first, for
--         one partner claim id or all (1 to 100).
--      e) aws_partner_api_list_events(_connection_id, _after_sequence, _limit): events in order after a sequence
--         number (1 to 200).
--   6) One AFTER UPDATE trigger on check_intake_items (aws_partner_api_check_change), fired only when status or
--      ocr_status changes, SECURITY DEFINER and unable to fail the change it watches (any error is a WARNING and the
--      change goes on without an event). For each active connection that filed the check:
--      - ocr_status becomes completed: check.read; becomes failed: check.read_failed;
--      - status changes: check.status_changed, with previous_status.
--      A check no connection filed costs one index lookup and queues nothing.
--   7) Two functions for the sender, EXECUTE for checksops and the owner:
--      a) aws_partner_api_events_claim(_limit integer): takes up to _limit (1 to 100) due events, marks them sending
--         and returns each with its connection's webhook address and signing secret version. An event whose connection
--         is revoked or has no webhook address is closed as no_endpoint (it stays listable). An event left sending for
--         5 minutes is taken again.
--      b) aws_partner_api_event_finish(_id uuid, _delivered boolean, _status_code integer, _error text): records the
--         outcome. An undelivered event is retried after 1, 5 and 30 minutes, then 2, 6, 12 and 24 hours: 8 attempts
--         in all, then failed.
--   8) EXECUTE on every function above: REVOKE ALL FROM PUBLIC, and from anon, authenticated and service_role where
--      those roles exist, whatever the database's default privileges granted.
--
-- Not in this file: the webhook signing secret (the sender derives it from a secret outside the database and the
-- connection's id and secret version; nothing here can sign), check images, money movement of any kind, and an event
-- for a deleted check (its link goes with it).
--
-- Refuses to run (55000 sql187_prerequisite_missing) without auth.uid(), gen_random_uuid(), the checksops role,
-- SQL 90's aws_is_platform_owner_user(uuid) and the tables and columns it reads; and (55000 sql187_unexpected_table) when one
-- of its four tables already exists with other columns than this file creates.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
-- Idempotent: safe to run more than once. Not applied by this change: staging first, then production, through the
-- guarded SQL path (AGENTS.md).

DO $sql187_prerequisites$
DECLARE
  v_missing text[] := ARRAY[]::text[];
  v_cols text[];
  r record;
BEGIN
  IF to_regprocedure('auth.uid()') IS NULL THEN
    v_missing := array_append(v_missing, 'auth.uid()');
  END IF;
  IF to_regprocedure('gen_random_uuid()') IS NULL THEN
    v_missing := array_append(v_missing, 'gen_random_uuid()');
  END IF;
  IF to_regprocedure('public.aws_is_platform_owner_user(uuid)') IS NULL THEN
    v_missing := array_append(v_missing, 'public.aws_is_platform_owner_user(uuid)');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = 'checksops') THEN
    v_missing := array_append(v_missing, 'role checksops');
  END IF;

  FOR r IN
    SELECT * FROM (VALUES
      ('tenants', 'id'),
      ('tenant_users', 'tenant_id'), ('tenant_users', 'user_id'),
      ('check_intake_items', 'id'), ('check_intake_items', 'tenant_id'), ('check_intake_items', 'status'),
      ('check_intake_items', 'check_stage'), ('check_intake_items', 'ocr_status'),
      ('check_intake_items', 'carrier_name'), ('check_intake_items', 'check_number'),
      ('check_intake_items', 'amount'), ('check_intake_items', 'issue_date'), ('check_intake_items', 'payee_line'),
      ('check_intake_items', 'is_multi_payee'), ('check_intake_items', 'detected_claim_number'),
      ('check_intake_items', 'deposited_at'), ('check_intake_items', 'created_at'),
      ('check_intake_items', 'updated_at')
    ) AS v(tbl, col)
  LOOP
    IF to_regclass('public.' || r.tbl) IS NULL THEN
      IF NOT (('table ' || r.tbl) = ANY (v_missing)) THEN
        v_missing := array_append(v_missing, 'table ' || r.tbl);
      END IF;
    ELSIF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = ('public.' || r.tbl)::regclass AND a.attname = r.col AND a.attnum > 0 AND NOT a.attisdropped
    ) THEN
      v_missing := array_append(v_missing, r.tbl || '.' || r.col);
    END IF;
  END LOOP;

  IF cardinality(v_missing) > 0 THEN
    RAISE EXCEPTION 'sql187_prerequisite_missing: %', array_to_string(v_missing, ', ') USING ERRCODE = '55000';
  END IF;

  FOR r IN
    SELECT * FROM (VALUES
      ('partner_api_connections', ARRAY[
        'acting_user_id', 'created_at', 'created_by', 'id', 'key_hash', 'key_id', 'label', 'last_used_at', 'partner',
        'rate_limit_per_minute', 'revoked_at', 'revoked_by', 'status', 'tenant_id', 'webhook_secret_version',
        'webhook_url']::text[]),
      ('partner_api_check_links', ARRAY[
        'check_id', 'connection_id', 'created_at', 'external_claim_id', 'external_reference', 'id', 'idempotency_key',
        'request_hash', 'tenant_id']::text[]),
      ('partner_api_events', ARRAY[
        'attempts', 'check_id', 'claimed_at', 'connection_id', 'created_at', 'dedupe_key', 'delivered_at',
        'event_type', 'finished_at', 'id', 'last_error', 'last_status_code', 'next_attempt_at', 'payload', 'sequence',
        'status', 'tenant_id']::text[]),
      ('partner_api_rate_windows', ARRAY['connection_id', 'requests', 'window_start']::text[])
    ) AS v(tbl, cols)
  LOOP
    IF to_regclass('public.' || r.tbl) IS NOT NULL THEN
      SELECT array_agg(a.attname::text ORDER BY a.attname) INTO v_cols
      FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = ('public.' || r.tbl)::regclass AND a.attnum > 0 AND NOT a.attisdropped;
      IF v_cols IS DISTINCT FROM r.cols THEN
        RAISE EXCEPTION 'sql187_unexpected_table: public.% has columns %', r.tbl, v_cols USING ERRCODE = '55000';
      END IF;
    END IF;
  END LOOP;
END
$sql187_prerequisites$;

-- 1a) A company's connection to a partner system. The key's secret is never stored: only its SHA-256.
CREATE TABLE IF NOT EXISTS public.partner_api_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  partner text NOT NULL CONSTRAINT partner_api_connections_partner CHECK (partner ~ '^[a-z][a-z0-9_]{1,39}$'),
  label text NOT NULL CONSTRAINT partner_api_connections_label_len CHECK (length(label) BETWEEN 1 AND 120),
  acting_user_id uuid NOT NULL,
  key_id text NOT NULL CONSTRAINT partner_api_connections_key_id CHECK (key_id ~ '^[A-Za-z0-9]{16,40}$'),
  key_hash text NOT NULL CONSTRAINT partner_api_connections_key_hash CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  webhook_url text CONSTRAINT partner_api_connections_webhook_url
    CHECK (webhook_url IS NULL OR (webhook_url ~ '^https://[^[:space:]]+$' AND length(webhook_url) <= 2000)),
  webhook_secret_version integer NOT NULL DEFAULT 1
    CONSTRAINT partner_api_connections_secret_version CHECK (webhook_secret_version >= 1),
  rate_limit_per_minute integer NOT NULL DEFAULT 120
    CONSTRAINT partner_api_connections_rate_limit CHECK (rate_limit_per_minute BETWEEN 1 AND 6000),
  status text NOT NULL DEFAULT 'active'
    CONSTRAINT partner_api_connections_status CHECK (status IN ('active', 'revoked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  revoked_at timestamptz,
  revoked_by uuid,
  last_used_at timestamptz,
  CONSTRAINT partner_api_connections_key_id_key UNIQUE (key_id)
);
CREATE INDEX IF NOT EXISTS partner_api_connections_tenant_idx
  ON public.partner_api_connections (tenant_id, created_at);

-- 1b) The checks a connection filed, with the partner's own ids.
CREATE TABLE IF NOT EXISTS public.partner_api_check_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id uuid NOT NULL REFERENCES public.partner_api_connections(id),
  tenant_id uuid NOT NULL,
  check_id uuid NOT NULL REFERENCES public.check_intake_items(id) ON DELETE CASCADE,
  external_claim_id text NOT NULL
    CONSTRAINT partner_api_check_links_claim_len CHECK (length(external_claim_id) BETWEEN 1 AND 200),
  external_reference text
    CONSTRAINT partner_api_check_links_reference_len CHECK (external_reference IS NULL OR length(external_reference) BETWEEN 1 AND 200),
  idempotency_key text NOT NULL
    CONSTRAINT partner_api_check_links_idempotency_len CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  request_hash text NOT NULL CONSTRAINT partner_api_check_links_request_hash CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT partner_api_check_links_check_key UNIQUE (connection_id, check_id),
  CONSTRAINT partner_api_check_links_idempotency_key UNIQUE (connection_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS partner_api_check_links_check_idx
  ON public.partner_api_check_links (check_id);
CREATE INDEX IF NOT EXISTS partner_api_check_links_claim_idx
  ON public.partner_api_check_links (connection_id, external_claim_id, created_at);

-- 1c) The events of a connection, in order, and their delivery.
CREATE TABLE IF NOT EXISTS public.partner_api_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sequence bigint GENERATED ALWAYS AS IDENTITY,
  connection_id uuid NOT NULL REFERENCES public.partner_api_connections(id),
  tenant_id uuid NOT NULL,
  check_id uuid,
  event_type text NOT NULL CONSTRAINT partner_api_events_type CHECK (event_type ~ '^[a-z_]{1,40}\.[a-z_]{1,40}$'),
  dedupe_key text NOT NULL CONSTRAINT partner_api_events_dedupe_len CHECK (length(dedupe_key) BETWEEN 1 AND 200),
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CONSTRAINT partner_api_events_status CHECK (status IN ('pending', 'sending', 'delivered', 'failed', 'no_endpoint')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz,
  last_status_code integer,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  finished_at timestamptz,
  CONSTRAINT partner_api_events_sequence_key UNIQUE (sequence),
  CONSTRAINT partner_api_events_dedupe_key UNIQUE (connection_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS partner_api_events_connection_idx
  ON public.partner_api_events (connection_id, sequence);
CREATE INDEX IF NOT EXISTS partner_api_events_due_idx
  ON public.partner_api_events (next_attempt_at)
  WHERE status IN ('pending', 'sending');

-- 1d) Requests per connection and minute.
CREATE TABLE IF NOT EXISTS public.partner_api_rate_windows (
  connection_id uuid NOT NULL REFERENCES public.partner_api_connections(id),
  window_start timestamptz NOT NULL,
  requests integer NOT NULL DEFAULT 0,
  PRIMARY KEY (connection_id, window_start)
);

ALTER TABLE public.partner_api_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.partner_api_check_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.partner_api_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.partner_api_rate_windows ENABLE ROW LEVEL SECURITY;
-- No grant to anyone but the owner, whatever the database's default privileges gave the new tables (SQL 118, SQL 158).
DO $sql187_table_acl$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT DISTINCT c.oid::regclass AS tbl, a.grantee
    FROM pg_catalog.pg_class c
    CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
    WHERE c.oid IN (
            'public.partner_api_connections'::regclass, 'public.partner_api_check_links'::regclass,
            'public.partner_api_events'::regclass, 'public.partner_api_rate_windows'::regclass)
      AND a.grantee <> c.relowner
  LOOP
    IF r.grantee = 0 THEN
      EXECUTE format('REVOKE ALL ON TABLE %s FROM PUBLIC', r.tbl);
    ELSE
      EXECUTE format('REVOKE ALL ON TABLE %s FROM %I', r.tbl, pg_catalog.pg_get_userbyid(r.grantee));
    END IF;
  END LOOP;
END
$sql187_table_acl$;
COMMENT ON TABLE public.partner_api_connections IS
  'SQL 187: a company''s connection to a partner system (API key id and SHA-256 of its secret, acting user, webhook address). Read and written only by SQL 187''s functions. RLS on, no policy, no grant.';
COMMENT ON TABLE public.partner_api_check_links IS
  'SQL 187: the checks a partner connection filed, with the partner''s claim id, reference and the request''s idempotency key. RLS on, no policy, no grant.';
COMMENT ON TABLE public.partner_api_events IS
  'SQL 187: events for a partner connection (check created, read, status changed), numbered in order, with their webhook delivery state. Filled by SQL 187''s trigger and aws_partner_api_link_check, read by aws_partner_api_events_claim and aws_partner_api_list_events. RLS on, no policy, no grant.';
COMMENT ON TABLE public.partner_api_rate_windows IS
  'SQL 187: partner API requests counted per connection and minute by aws_partner_api_authenticate. RLS on, no policy, no grant.';

-- 2a) The check as a partner sees it. The one definition of that shape.
CREATE OR REPLACE FUNCTION public.aws_partner_api_check_snapshot(_check_id uuid, _link_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT jsonb_build_object(
           'id', c.id,
           'external_claim_id', l.external_claim_id,
           'external_reference', l.external_reference,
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
         )
    FROM public.partner_api_check_links l
    JOIN public.check_intake_items c ON c.id = l.check_id
   WHERE l.id = _link_id AND c.id = _check_id
$$;
REVOKE ALL ON FUNCTION public.aws_partner_api_check_snapshot(uuid, uuid) FROM PUBLIC;
COMMENT ON FUNCTION public.aws_partner_api_check_snapshot(uuid, uuid) IS
  'SQL 187: a linked check as a partner sees it (ids, status, stage, read status and the fields read from the check). Called only by SQL 187''s functions; no EXECUTE grant.';

-- 2b) The one insert into the event queue. Only the owner (the functions and trigger below) calls it.
CREATE OR REPLACE FUNCTION public.aws_partner_api_enqueue(_link_id uuid, _event_type text, _dedupe_key text, _extra jsonb)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_link record;
  v_check jsonb;
BEGIN
  SELECT l.id, l.connection_id, l.tenant_id, l.check_id INTO v_link
    FROM public.partner_api_check_links l
    JOIN public.partner_api_connections c ON c.id = l.connection_id
   WHERE l.id = _link_id AND c.status = 'active';
  IF NOT FOUND THEN
    RETURN;
  END IF;
  v_check := public.aws_partner_api_check_snapshot(v_link.check_id, v_link.id);
  IF v_check IS NULL THEN
    RETURN;
  END IF;
  INSERT INTO public.partner_api_events (connection_id, tenant_id, check_id, event_type, dedupe_key, payload)
  VALUES (
    v_link.connection_id, v_link.tenant_id, v_link.check_id, _event_type, left(_dedupe_key, 200),
    jsonb_build_object('type', _event_type, 'check', v_check) || COALESCE(_extra, '{}'::jsonb)
  )
  ON CONFLICT ON CONSTRAINT partner_api_events_dedupe_key DO NOTHING;
END
$$;
REVOKE ALL ON FUNCTION public.aws_partner_api_enqueue(uuid, text, text, jsonb) FROM PUBLIC;
COMMENT ON FUNCTION public.aws_partner_api_enqueue(uuid, text, text, jsonb) IS
  'SQL 187: queues one event for the active connection that filed a check (once per connection and dedupe key). Called only by SQL 187''s functions and trigger; no EXECUTE grant.';

-- 2c) The connection a partner call is made for: active, and its acting user is the caller and still a member.
CREATE OR REPLACE FUNCTION public.aws_partner_api_caller_connection(_connection_id uuid)
RETURNS public.partner_api_connections
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_conn public.partner_api_connections;
BEGIN
  SELECT c.* INTO v_conn
    FROM public.partner_api_connections c
   WHERE c.id = _connection_id
     AND c.status = 'active'
     AND auth.uid() IS NOT NULL
     AND c.acting_user_id = auth.uid()
     AND EXISTS (SELECT 1 FROM public.tenant_users tu WHERE tu.tenant_id = c.tenant_id AND tu.user_id = c.acting_user_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_authorized' USING ERRCODE = '42501';
  END IF;
  RETURN v_conn;
END
$$;
REVOKE ALL ON FUNCTION public.aws_partner_api_caller_connection(uuid) FROM PUBLIC;
COMMENT ON FUNCTION public.aws_partner_api_caller_connection(uuid) IS
  'SQL 187: the active connection whose acting user is auth.uid() and still a member of its company, else 42501 not_authorized. Called only by SQL 187''s functions; no EXECUTE grant.';

-- 3a) The API authenticates a key before it knows who is calling.
CREATE OR REPLACE FUNCTION public.aws_partner_api_authenticate(_key_id text, _key_hash text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_conn public.partner_api_connections;
  v_window timestamptz := date_trunc('minute', clock_timestamp());
  v_count integer;
BEGIN
  IF _key_id IS NULL OR _key_hash IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_key');
  END IF;
  SELECT c.* INTO v_conn FROM public.partner_api_connections c WHERE c.key_id = _key_id;
  IF NOT FOUND OR v_conn.status <> 'active' OR v_conn.key_hash <> lower(_key_hash) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_key');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.tenant_users tu WHERE tu.tenant_id = v_conn.tenant_id AND tu.user_id = v_conn.acting_user_id
  ) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'connection_suspended');
  END IF;

  INSERT INTO public.partner_api_rate_windows AS w (connection_id, window_start, requests)
  VALUES (v_conn.id, v_window, 1)
  ON CONFLICT (connection_id, window_start) DO UPDATE SET requests = w.requests + 1
  RETURNING w.requests INTO v_count;
  DELETE FROM public.partner_api_rate_windows w
   WHERE w.connection_id = v_conn.id AND w.window_start < v_window - interval '10 minutes';
  IF v_count > v_conn.rate_limit_per_minute THEN
    RETURN jsonb_build_object(
      'ok', false, 'error', 'rate_limited',
      'retry_after_seconds', GREATEST(1, ceil(extract(epoch FROM (v_window + interval '1 minute' - clock_timestamp())))::integer)
    );
  END IF;

  UPDATE public.partner_api_connections c
     SET last_used_at = clock_timestamp()
   WHERE c.id = v_conn.id
     AND (c.last_used_at IS NULL OR c.last_used_at < clock_timestamp() - interval '1 minute');

  RETURN jsonb_build_object(
    'ok', true,
    'connection_id', v_conn.id,
    'tenant_id', v_conn.tenant_id,
    'acting_user_id', v_conn.acting_user_id,
    'partner', v_conn.partner,
    'webhook_configured', v_conn.webhook_url IS NOT NULL
  );
END
$$;
REVOKE ALL ON FUNCTION public.aws_partner_api_authenticate(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.aws_partner_api_authenticate(text, text) TO checksops;
COMMENT ON FUNCTION public.aws_partner_api_authenticate(text, text) IS
  'SQL 187: authenticates a partner API key (its id and the SHA-256 of its secret) and counts the request against the connection''s per-minute limit. Answers invalid_key, connection_suspended or rate_limited without saying more. checksops only.';

-- 4a) The platform owner creates a connection for a company and names the member it acts as.
CREATE OR REPLACE FUNCTION public.aws_partner_api_create_connection(
  _tenant_id uuid, _acting_user_id uuid, _partner text, _label text, _key_id text, _key_hash text, _webhook_url text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_partner text := lower(trim(COALESCE(_partner, '')));
  v_label text := trim(COALESCE(_label, ''));
  v_url text := NULLIF(trim(COALESCE(_webhook_url, '')), '');
  v_id uuid;
BEGIN
  IF auth.uid() IS NULL OR NOT public.aws_is_platform_owner_user(auth.uid()) THEN
    RAISE EXCEPTION 'not_authorized' USING ERRCODE = '42501';
  END IF;
  IF v_partner !~ '^[a-z][a-z0-9_]{1,39}$' THEN
    RAISE EXCEPTION 'invalid_partner' USING ERRCODE = '22023';
  END IF;
  IF length(v_label) NOT BETWEEN 1 AND 120 THEN
    RAISE EXCEPTION 'invalid_label' USING ERRCODE = '22023';
  END IF;
  IF _key_id IS NULL OR _key_id !~ '^[A-Za-z0-9]{16,40}$' OR _key_hash IS NULL OR _key_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid_key' USING ERRCODE = '22023';
  END IF;
  IF v_url IS NOT NULL AND (v_url !~ '^https://[^[:space:]]+$' OR length(v_url) > 2000) THEN
    RAISE EXCEPTION 'invalid_webhook_url' USING ERRCODE = '22023';
  END IF;
  -- One company's creates are serialized so the limit holds under concurrent calls.
  PERFORM 1 FROM public.tenants t WHERE t.id = _tenant_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'tenant_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF _acting_user_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.tenant_users tu WHERE tu.tenant_id = _tenant_id AND tu.user_id = _acting_user_id
  ) THEN
    RAISE EXCEPTION 'invalid_acting_user' USING ERRCODE = '22023';
  END IF;
  IF (SELECT count(*) FROM public.partner_api_connections c WHERE c.tenant_id = _tenant_id AND c.status = 'active') >= 10 THEN
    RAISE EXCEPTION 'too_many_connections' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.partner_api_connections (tenant_id, partner, label, acting_user_id, key_id, key_hash, webhook_url, created_by)
  VALUES (_tenant_id, v_partner, v_label, _acting_user_id, _key_id, _key_hash, v_url, auth.uid())
  RETURNING id INTO v_id;

  RETURN jsonb_build_object(
    'ok', true, 'connection_id', v_id, 'tenant_id', _tenant_id, 'partner', v_partner, 'label', v_label,
    'key_id', _key_id, 'webhook_url', v_url, 'webhook_secret_version', 1, 'acting_user_id', _acting_user_id
  );
END
$$;
REVOKE ALL ON FUNCTION public.aws_partner_api_create_connection(uuid, uuid, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.aws_partner_api_create_connection(uuid, uuid, text, text, text, text, text) TO checksops;
COMMENT ON FUNCTION public.aws_partner_api_create_connection(uuid, uuid, text, text, text, text, text) IS
  'SQL 187: the platform owner creates a partner API connection for a company (key id and SHA-256 of the secret the API generated) and names the member of that company it acts as. At most 10 active per company. checksops only.';

-- 4b) The platform owner sets the webhook address of a connection.
CREATE OR REPLACE FUNCTION public.aws_partner_api_set_webhook(_connection_id uuid, _webhook_url text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_url text := NULLIF(trim(COALESCE(_webhook_url, '')), '');
  v_conn public.partner_api_connections;
BEGIN
  IF auth.uid() IS NULL OR NOT public.aws_is_platform_owner_user(auth.uid()) THEN
    RAISE EXCEPTION 'not_authorized' USING ERRCODE = '42501';
  END IF;
  SELECT c.* INTO v_conn FROM public.partner_api_connections c WHERE c.id = _connection_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'connection_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_conn.status <> 'active' THEN
    RAISE EXCEPTION 'connection_revoked' USING ERRCODE = '22023';
  END IF;
  IF v_url IS NOT NULL AND (v_url !~ '^https://[^[:space:]]+$' OR length(v_url) > 2000) THEN
    RAISE EXCEPTION 'invalid_webhook_url' USING ERRCODE = '22023';
  END IF;
  UPDATE public.partner_api_connections c SET webhook_url = v_url WHERE c.id = v_conn.id;
  RETURN jsonb_build_object(
    'ok', true, 'connection_id', v_conn.id, 'webhook_url', v_url,
    'changed', v_conn.webhook_url IS DISTINCT FROM v_url
  );
END
$$;
REVOKE ALL ON FUNCTION public.aws_partner_api_set_webhook(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.aws_partner_api_set_webhook(uuid, text) TO checksops;
COMMENT ON FUNCTION public.aws_partner_api_set_webhook(uuid, text) IS
  'SQL 187: the platform owner sets (https) or clears the webhook address of a partner API connection. checksops only.';

-- 4c) The platform owner revokes a connection: the key stops working at once.
CREATE OR REPLACE FUNCTION public.aws_partner_api_revoke_connection(_connection_id uuid)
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
  SELECT c.* INTO v_conn FROM public.partner_api_connections c WHERE c.id = _connection_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'connection_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_conn.status = 'revoked' THEN
    RETURN jsonb_build_object('ok', true, 'connection_id', v_conn.id, 'changed', false);
  END IF;
  UPDATE public.partner_api_connections c
     SET status = 'revoked', revoked_at = now(), revoked_by = auth.uid()
   WHERE c.id = v_conn.id;
  RETURN jsonb_build_object('ok', true, 'connection_id', v_conn.id, 'changed', true);
END
$$;
REVOKE ALL ON FUNCTION public.aws_partner_api_revoke_connection(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.aws_partner_api_revoke_connection(uuid) TO checksops;
COMMENT ON FUNCTION public.aws_partner_api_revoke_connection(uuid) IS
  'SQL 187: the platform owner revokes a partner API connection; its key stops authenticating and nothing more is queued or delivered for it. checksops only.';

-- 4d) One company's connections, or every company's; never the key hash.
CREATE OR REPLACE FUNCTION public.aws_partner_api_list_connections(_tenant_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT public.aws_is_platform_owner_user(auth.uid()) THEN
    RAISE EXCEPTION 'not_authorized' USING ERRCODE = '42501';
  END IF;
  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
             'connection_id', c.id, 'tenant_id', c.tenant_id, 'partner', c.partner, 'label', c.label, 'key_id', c.key_id,
             'webhook_url', c.webhook_url, 'webhook_secret_version', c.webhook_secret_version,
             'rate_limit_per_minute', c.rate_limit_per_minute, 'status', c.status,
             'acting_user_id', c.acting_user_id, 'created_at', c.created_at, 'created_by', c.created_by,
             'revoked_at', c.revoked_at, 'revoked_by', c.revoked_by, 'last_used_at', c.last_used_at
           ) ORDER BY c.created_at, c.id)
      FROM public.partner_api_connections c
     WHERE _tenant_id IS NULL OR c.tenant_id = _tenant_id
  ), '[]'::jsonb);
END
$$;
REVOKE ALL ON FUNCTION public.aws_partner_api_list_connections(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.aws_partner_api_list_connections(uuid) TO checksops;
COMMENT ON FUNCTION public.aws_partner_api_list_connections(uuid) IS
  'SQL 187: the platform owner lists the partner API connections of one company, or of every company when _tenant_id is NULL (never the key hash). checksops only.';

-- 5a) The check an earlier request with this idempotency key filed.
CREATE OR REPLACE FUNCTION public.aws_partner_api_find_request(_connection_id uuid, _idempotency_key text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_conn public.partner_api_connections := public.aws_partner_api_caller_connection(_connection_id);
  v_link record;
BEGIN
  SELECT l.id, l.check_id, l.request_hash INTO v_link
    FROM public.partner_api_check_links l
   WHERE l.connection_id = v_conn.id AND l.idempotency_key = _idempotency_key;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('found', false);
  END IF;
  RETURN jsonb_build_object(
    'found', true, 'check_id', v_link.check_id, 'request_hash', v_link.request_hash,
    'check', public.aws_partner_api_check_snapshot(v_link.check_id, v_link.id)
  );
END
$$;
REVOKE ALL ON FUNCTION public.aws_partner_api_find_request(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.aws_partner_api_find_request(uuid, text) TO checksops;
COMMENT ON FUNCTION public.aws_partner_api_find_request(uuid, text) IS
  'SQL 187: for a partner call, the check an earlier request with the same idempotency key filed, with that request''s hash. checksops only.';

-- 5b) Link a check the partner call just filed, and queue check.created.
CREATE OR REPLACE FUNCTION public.aws_partner_api_link_check(
  _connection_id uuid, _check_id uuid, _external_claim_id text, _external_reference text,
  _idempotency_key text, _request_hash text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_conn public.partner_api_connections := public.aws_partner_api_caller_connection(_connection_id);
  v_claim text := trim(COALESCE(_external_claim_id, ''));
  v_reference text := NULLIF(trim(COALESCE(_external_reference, '')), '');
  v_key text := trim(COALESCE(_idempotency_key, ''));
  v_link_id uuid;
BEGIN
  IF length(v_claim) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'invalid_external_claim_id' USING ERRCODE = '22023';
  END IF;
  IF v_reference IS NOT NULL AND length(v_reference) > 200 THEN
    RAISE EXCEPTION 'invalid_external_reference' USING ERRCODE = '22023';
  END IF;
  IF length(v_key) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'invalid_idempotency_key' USING ERRCODE = '22023';
  END IF;
  IF _request_hash IS NULL OR _request_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid_request_hash' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.check_intake_items c WHERE c.id = _check_id AND c.tenant_id = v_conn.tenant_id
  ) THEN
    RAISE EXCEPTION 'check_not_found' USING ERRCODE = 'P0002';
  END IF;

  INSERT INTO public.partner_api_check_links (
    connection_id, tenant_id, check_id, external_claim_id, external_reference, idempotency_key, request_hash
  ) VALUES (v_conn.id, v_conn.tenant_id, _check_id, v_claim, v_reference, v_key, _request_hash)
  RETURNING id INTO v_link_id;

  PERFORM public.aws_partner_api_enqueue(v_link_id, 'check.created', 'created:' || _check_id::text, NULL);

  RETURN jsonb_build_object(
    'ok', true, 'link_id', v_link_id, 'check_id', _check_id,
    'check', public.aws_partner_api_check_snapshot(_check_id, v_link_id)
  );
END
$$;
REVOKE ALL ON FUNCTION public.aws_partner_api_link_check(uuid, uuid, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.aws_partner_api_link_check(uuid, uuid, text, text, text, text) TO checksops;
COMMENT ON FUNCTION public.aws_partner_api_link_check(uuid, uuid, text, text, text, text) IS
  'SQL 187: for a partner call, links a check of the connection''s company to the partner''s claim id and idempotency key and queues check.created. A repeated key or check is 23505. checksops only.';

-- 5c) One linked check.
CREATE OR REPLACE FUNCTION public.aws_partner_api_get_check(_connection_id uuid, _check_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_conn public.partner_api_connections := public.aws_partner_api_caller_connection(_connection_id);
BEGIN
  RETURN (
    SELECT public.aws_partner_api_check_snapshot(l.check_id, l.id)
      FROM public.partner_api_check_links l
     WHERE l.connection_id = v_conn.id AND l.check_id = _check_id
  );
END
$$;
REVOKE ALL ON FUNCTION public.aws_partner_api_get_check(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.aws_partner_api_get_check(uuid, uuid) TO checksops;
COMMENT ON FUNCTION public.aws_partner_api_get_check(uuid, uuid) IS
  'SQL 187: for a partner call, the snapshot of a check the connection filed; NULL for any other check. checksops only.';

-- 5d) The connection's checks, newest first, for one partner claim id or all.
CREATE OR REPLACE FUNCTION public.aws_partner_api_list_checks(_connection_id uuid, _external_claim_id text, _limit integer)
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
  v_claim text := NULLIF(trim(COALESCE(_external_claim_id, '')), '');
BEGIN
  RETURN COALESCE((
    SELECT jsonb_agg(x.snapshot ORDER BY x.created_at DESC, x.id)
      FROM (
        SELECT l.id, l.created_at, public.aws_partner_api_check_snapshot(l.check_id, l.id) AS snapshot
          FROM public.partner_api_check_links l
         WHERE l.connection_id = v_conn.id
           AND (v_claim IS NULL OR l.external_claim_id = v_claim)
         ORDER BY l.created_at DESC, l.id
         LIMIT v_limit
      ) x
  ), '[]'::jsonb);
END
$$;
REVOKE ALL ON FUNCTION public.aws_partner_api_list_checks(uuid, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.aws_partner_api_list_checks(uuid, text, integer) TO checksops;
COMMENT ON FUNCTION public.aws_partner_api_list_checks(uuid, text, integer) IS
  'SQL 187: for a partner call, the checks the connection filed (1-100, newest first), for one partner claim id or all. checksops only.';

-- 5e) The connection's events in order, so a partner can recover any it missed.
CREATE OR REPLACE FUNCTION public.aws_partner_api_list_events(_connection_id uuid, _after_sequence bigint, _limit integer)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_conn public.partner_api_connections := public.aws_partner_api_caller_connection(_connection_id);
  v_limit integer := LEAST(GREATEST(COALESCE(_limit, 50), 1), 200);
BEGIN
  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
             'id', x.id, 'sequence', x.sequence, 'type', x.event_type, 'created_at', x.created_at,
             'delivery_status', x.status, 'payload', x.payload
           ) ORDER BY x.sequence)
      FROM (
        SELECT e.id, e.sequence, e.event_type, e.created_at, e.status, e.payload
          FROM public.partner_api_events e
         WHERE e.connection_id = v_conn.id AND e.sequence > COALESCE(_after_sequence, 0)
         ORDER BY e.sequence
         LIMIT v_limit
      ) x
  ), '[]'::jsonb);
END
$$;
REVOKE ALL ON FUNCTION public.aws_partner_api_list_events(uuid, bigint, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.aws_partner_api_list_events(uuid, bigint, integer) TO checksops;
COMMENT ON FUNCTION public.aws_partner_api_list_events(uuid, bigint, integer) IS
  'SQL 187: for a partner call, the connection''s events in order after a sequence number (1-200). checksops only.';

-- 6) A linked check was read or changed status: one event per active connection that filed it.
CREATE OR REPLACE FUNCTION public.aws_partner_api_on_check_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_link_id uuid;
  v_xact text;
BEGIN
  BEGIN
    FOR v_link_id IN
      SELECT l.id FROM public.partner_api_check_links l WHERE l.check_id = NEW.id ORDER BY l.id
    LOOP
      v_xact := COALESCE(v_xact, pg_catalog.pg_current_xact_id()::text);
      IF NEW.ocr_status IS DISTINCT FROM OLD.ocr_status AND NEW.ocr_status IN ('completed', 'failed') THEN
        PERFORM public.aws_partner_api_enqueue(
          v_link_id,
          CASE NEW.ocr_status WHEN 'completed' THEN 'check.read' ELSE 'check.read_failed' END,
          'read:' || NEW.ocr_status || ':' || v_xact,
          NULL
        );
      END IF;
      IF NEW.status IS DISTINCT FROM OLD.status THEN
        PERFORM public.aws_partner_api_enqueue(
          v_link_id, 'check.status_changed',
          'status:' || COALESCE(NEW.status, '') || ':' || v_xact,
          jsonb_build_object('previous_status', OLD.status)
        );
      END IF;
    END LOOP;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'sql187_partner_event_failed: check_intake_items % (%)', NEW.id, SQLSTATE;
  END;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.aws_partner_api_on_check_change() FROM PUBLIC;
COMMENT ON FUNCTION public.aws_partner_api_on_check_change() IS
  'SQL 187: trigger function. Queues check.read / check.read_failed / check.status_changed for each active partner connection that filed the check; never fails the change it watches.';
DROP TRIGGER IF EXISTS aws_partner_api_check_change ON public.check_intake_items;
CREATE TRIGGER aws_partner_api_check_change
  AFTER UPDATE ON public.check_intake_items
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.ocr_status IS DISTINCT FROM NEW.ocr_status)
  EXECUTE FUNCTION public.aws_partner_api_on_check_change();

-- 7a) The sender takes due events, each with where to send it.
CREATE OR REPLACE FUNCTION public.aws_partner_api_events_claim(_limit integer)
RETURNS TABLE (
  event_id uuid, sequence bigint, connection_id uuid, event_type text, payload jsonb, created_at timestamptz,
  webhook_url text, webhook_secret_version integer, attempt integer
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
  UPDATE public.partner_api_events e
     SET status = 'failed', finished_at = now(), last_error = COALESCE(e.last_error, 'not_finished')
   WHERE e.status = 'sending'
     AND e.claimed_at < now() - interval '5 minutes'
     AND e.attempts >= 8;

  FOR r IN
    SELECT e.id, e.sequence, e.connection_id, e.event_type, e.payload, e.created_at, e.attempts,
           c.status AS connection_status, c.webhook_url, c.webhook_secret_version
      FROM public.partner_api_events e
      JOIN public.partner_api_connections c ON c.id = e.connection_id
     WHERE (e.status = 'pending' AND e.next_attempt_at <= now())
        OR (e.status = 'sending' AND e.claimed_at < now() - interval '5 minutes' AND e.attempts < 8)
     ORDER BY e.sequence
     LIMIT v_limit
     FOR UPDATE OF e SKIP LOCKED
  LOOP
    IF r.connection_status <> 'active' OR r.webhook_url IS NULL THEN
      UPDATE public.partner_api_events e SET status = 'no_endpoint', finished_at = now() WHERE e.id = r.id;
      CONTINUE;
    END IF;

    UPDATE public.partner_api_events e
       SET status = 'sending', attempts = e.attempts + 1, claimed_at = now()
     WHERE e.id = r.id;

    event_id := r.id; sequence := r.sequence; connection_id := r.connection_id; event_type := r.event_type;
    payload := r.payload; created_at := r.created_at; webhook_url := r.webhook_url;
    webhook_secret_version := r.webhook_secret_version; attempt := r.attempts + 1;
    RETURN NEXT;
  END LOOP;
END
$$;
REVOKE ALL ON FUNCTION public.aws_partner_api_events_claim(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.aws_partner_api_events_claim(integer) TO checksops;
COMMENT ON FUNCTION public.aws_partner_api_events_claim(integer) IS
  'SQL 187: the webhook sender takes up to _limit (1-100) due partner events with their connection''s webhook address and signing secret version; an event with nowhere to go is closed as no_endpoint. checksops only.';

-- 7b) The sender records the outcome; an undelivered event is retried on a lengthening schedule.
CREATE OR REPLACE FUNCTION public.aws_partner_api_event_finish(_id uuid, _delivered boolean, _status_code integer, _error text)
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
  UPDATE public.partner_api_events e
     SET last_status_code = _status_code,
         last_error = CASE WHEN COALESCE(_delivered, false) THEN NULL ELSE left(COALESCE(_error, 'not_delivered'), 500) END,
         status = CASE
                    WHEN COALESCE(_delivered, false) THEN 'delivered'
                    WHEN e.attempts < 8 THEN 'pending'
                    ELSE 'failed'
                  END,
         next_attempt_at = CASE
                    WHEN COALESCE(_delivered, false) OR e.attempts >= 8 THEN e.next_attempt_at
                    ELSE now() + (ARRAY[1, 5, 30, 120, 360, 720, 1440])[e.attempts] * interval '1 minute'
                  END,
         delivered_at = CASE WHEN COALESCE(_delivered, false) THEN now() END,
         finished_at = CASE WHEN COALESCE(_delivered, false) OR e.attempts >= 8 THEN now() END
   WHERE e.id = _id AND e.status = 'sending'
  RETURNING e.status INTO v_status;
  RETURN v_status;
END
$$;
REVOKE ALL ON FUNCTION public.aws_partner_api_event_finish(uuid, boolean, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.aws_partner_api_event_finish(uuid, boolean, integer, text) TO checksops;
COMMENT ON FUNCTION public.aws_partner_api_event_finish(uuid, boolean, integer, text) IS
  'SQL 187: the webhook sender records whether a partner event was delivered; an undelivered one is retried after 1, 5, 30 minutes, 2, 6, 12 and 24 hours (8 attempts), then failed. checksops only.';

-- 8) Whatever the database's default privileges gave the new functions: no EXECUTE for anon, authenticated or
--    service_role where those roles exist. The grants to checksops above, and the owner's own, are what remains.
DO $sql187_function_acl$
DECLARE
  v_role text;
  r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS fn
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname LIKE 'aws\_partner\_api\_%'
  LOOP
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
      IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = v_role) THEN
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', r.fn, v_role);
      END IF;
    END LOOP;
  END LOOP;
END
$sql187_function_acl$;
