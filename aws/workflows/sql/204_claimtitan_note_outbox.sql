-- SQL 204: ClaimTitan Phase B, check updates as notes on the ClaimTitan claim
-- (docs/CLAIMTITAN_PHASE_B_NOTES_DESIGN.md). AWS only: nothing under supabase/migrations changes.
--
-- Why (owner 2026-12-20): "Start phase B", the design (PR 2646) with decisions B1-B6 accepted ("accept B1-B6 as
-- recommended and merge PR 2646"), then "Start the migration PR". Step 2 of that design's delivery plan: where a note
-- waits to be sent, the per-connection switch, and the trigger that queues a note when a check on a linked claim
-- reaches a milestone. The sender job, its schedule, the API action and the settings switch are later, separate steps.
-- This file stores no token or credential and sends nothing to ClaimTitan.
--
-- What this file does:
-- 1) A new table public.claimtitan_note_outbox, one row per note to send:
--      id uuid PRIMARY KEY DEFAULT gen_random_uuid(); tenant_id uuid NOT NULL; connection_id uuid NOT NULL REFERENCES
--      public.claimtitan_connections(id); link_id uuid NOT NULL REFERENCES public.claimtitan_claim_links(id) ON DELETE
--      CASCADE; ct_claim_id bigint NOT NULL (> 0); check_id uuid NOT NULL REFERENCES public.check_intake_items(id) ON
--      DELETE CASCADE; milestone text NOT NULL (received, signatures_requested, approved_for_deposit,
--      branch_deposit_required, loss_draft, reissue_requested, voided, deposited or funds_released); dedupe_key text
--      NOT NULL UNIQUE ('<link id>:<check id>:<milestone>:<transaction id>', 1 to 200 characters); status text NOT
--      NULL DEFAULT 'pending' (pending, sending, sent, failed, switched_off or stale_link); attempts integer NOT NULL
--      DEFAULT 0 (0 to 4); next_attempt_at timestamptz NOT NULL DEFAULT now(); claimed_at, sent_at, finished_at
--      timestamptz; last_status_code integer (100 to 599); last_error text (1 to 500 characters; never a token or a
--      response body); ct_note_id bigint (ClaimTitan's id for the note, > 0); created_at timestamptz NOT NULL DEFAULT
--      now(). Indexes for the sender's due rows and for a connection's rows. RLS on, one tenant SELECT policy, SELECT
--      only for checksops and authenticated (the settings card counts a company's notes); no write grant or policy.
-- 2) public.aws_claimtitan_connection_set_notes(p_tenant_id uuid, p_connection_id uuid, p_enabled boolean,
--    p_user_id uuid) RETURNS boolean. A member (p_user_id = auth.uid(), aws_can_write_tenant) turns notes on or off for
--    one of the company's connections that is not disconnected (decision B3). Off closes the connection's pending rows
--    as switched_off. Returns whether such a connection was found (false for a disconnected or another company's one).
-- 3) public.aws_claimtitan_on_check_change(), a trigger function, and the trigger aws_claimtitan_note_check_change
--    AFTER INSERT OR UPDATE OF status, check_stage, claim_id ON public.check_intake_items FOR EACH ROW. For a check
--    whose claim_id has a link (not stale) in an active connection of the check's own company with notes on, it queues
--    decision B1's milestones: received when the check is created with that claim_id or its claim_id changes to it;
--    status to endorsements_in_progress (signatures_requested), approved_for_deposit, branch_deposit_required,
--    loss_draft_required (loss_draft), reissue_requested, voided or deposited; check_stage to deposited or
--    funds_released. One row per link, check, milestone and transaction (ON CONFLICT DO NOTHING). It reads only, and it
--    never fails the change it watches: any error is a WARNING sql204_claimtitan_note_failed and nothing is queued
--    (the pattern of SQL 187's aws_partner_api_on_check_change). Nothing is back-filled (decision B5).
-- 4) public.aws_claimtitan_notes_claim(p_limit integer) RETURNS TABLE (...). The sender takes up to p_limit (1-100) due
--    rows, at most 20 per connection, with the check fields a note needs (carrier_name, check_number, amount,
--    issue_date) and the connection's team. Before that it closes pending rows whose connection is no longer active
--    with notes on (switched_off) or whose link is stale (stale_link), and rows left sending for 5 minutes after their
--    last attempt (failed). Row locks: FOR UPDATE SKIP LOCKED.
-- 5) public.aws_claimtitan_note_finish(p_id uuid, p_sent boolean, p_status_code integer, p_error text,
--    p_ct_note_id bigint, p_retry_after_seconds integer) RETURNS text. The sender records one attempt: sent; 401
--    switched_off (the sender marks the connection needs_reconnect with SQL 202's refresh_result); 403 failed; 404
--    stale_link (the sender marks the link stale with SQL 202's mark_stale); 429 back to pending after Retry-After
--    (60 to 3600 seconds), the attempt not counted; anything else retried at 1, 5 and 30 minutes, then failed.
--
-- Not changed: no existing table, column, constraint, index, policy, grant, function or row. One new trigger on
-- public.check_intake_items (and the foreign keys' internal referential triggers on check_intake_items,
-- claimtitan_connections and claimtitan_claim_links); SQL 187's trigger and SQL 202's objects are not touched. The
-- trigger function only reads check_intake_items, claimtitan_claim_links and claimtitan_connections and inserts into
-- the new table.
--
-- Refuses (55000):
--   sql204_prerequisite_missing     public.check_intake_items, SQL 202's claimtitan_connections or
--                                   claimtitan_claim_links, the columns this file reads, SQL 90's
--                                   aws_can_write_tenant(uuid), aws_can_access_tenant(uuid),
--                                   aws_is_cross_tenant_reader(), auth.uid(), gen_random_uuid(),
--                                   pg_current_xact_id() or the role checksops or authenticated is missing;
--   sql204_definer_cannot_read      the applying login does not own check_intake_items, claimtitan_connections and
--                                   claimtitan_claim_links without FORCE ROW LEVEL SECURITY and is neither a superuser
--                                   nor BYPASSRLS (the trigger would not see the link);
--   sql204_unexpected_table         public.claimtitan_note_outbox already exists with other columns than this file
--                                   creates.
-- The release engine (release-sql-specs.mjs) additionally refuses before the file runs when the table, a function or
-- the trigger already exists other than as intended. When every object is already in place it notices
-- sql204_already_current.
-- Idempotent: CREATE TABLE / INDEX IF NOT EXISTS, DROP POLICY IF EXISTS before CREATE POLICY, the ACL reset, CREATE OR
-- REPLACE FUNCTION, DROP TRIGGER IF EXISTS before CREATE TRIGGER; a REVOKE or GRANT already in place is a no-op.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.

DO $sql204_prereq$
DECLARE
  v_missing text[];
  v_cols text[];
BEGIN
  SELECT array_agg(name ORDER BY name) INTO v_missing
  FROM (
    VALUES
      ('public.check_intake_items', pg_catalog.to_regclass('public.check_intake_items')::oid),
      ('public.claimtitan_connections', pg_catalog.to_regclass('public.claimtitan_connections')::oid),
      ('public.claimtitan_claim_links', pg_catalog.to_regclass('public.claimtitan_claim_links')::oid),
      ('public.aws_can_write_tenant(uuid)', pg_catalog.to_regprocedure('public.aws_can_write_tenant(uuid)')::oid),
      ('public.aws_can_access_tenant(uuid)', pg_catalog.to_regprocedure('public.aws_can_access_tenant(uuid)')::oid),
      ('public.aws_is_cross_tenant_reader()', pg_catalog.to_regprocedure('public.aws_is_cross_tenant_reader()')::oid),
      ('auth.uid()', pg_catalog.to_regprocedure('auth.uid()')::oid),
      ('gen_random_uuid()', pg_catalog.to_regprocedure('gen_random_uuid()')::oid),
      ('pg_current_xact_id()', pg_catalog.to_regprocedure('pg_catalog.pg_current_xact_id()')::oid),
      ('role checksops', (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'checksops')),
      ('role authenticated', (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'authenticated'))
  ) AS req(name, obj)
  WHERE obj IS NULL;
  IF v_missing IS NULL THEN
    -- pg_attribute, not information_schema.columns: the latter lists only the columns the applying login holds a
    -- privilege on.
    SELECT array_agg('column public.' || want.tbl || '.' || want.col ORDER BY want.tbl, want.col) INTO v_missing
    FROM (VALUES
      ('check_intake_items', 'amount'), ('check_intake_items', 'carrier_name'), ('check_intake_items', 'check_number'),
      ('check_intake_items', 'check_stage'), ('check_intake_items', 'claim_id'), ('check_intake_items', 'id'),
      ('check_intake_items', 'issue_date'), ('check_intake_items', 'status'), ('check_intake_items', 'tenant_id'),
      ('claimtitan_claim_links', 'claim_id'), ('claimtitan_claim_links', 'connection_id'),
      ('claimtitan_claim_links', 'ct_claim_id'), ('claimtitan_claim_links', 'id'), ('claimtitan_claim_links', 'stale'),
      ('claimtitan_claim_links', 'tenant_id'),
      ('claimtitan_connections', 'id'), ('claimtitan_connections', 'notes_enabled'),
      ('claimtitan_connections', 'status'), ('claimtitan_connections', 'team_id'),
      ('claimtitan_connections', 'tenant_id'), ('claimtitan_connections', 'updated_at')) AS want(tbl, col)
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = pg_catalog.to_regclass('public.' || want.tbl) AND a.attname = want.col AND a.attnum > 0
         AND NOT a.attisdropped
    );
  END IF;
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'sql204_prerequisite_missing: %', array_to_string(v_missing, ', ') USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class t
    JOIN pg_catalog.pg_roles me ON me.rolname = current_user
    WHERE t.oid IN ('public.check_intake_items'::regclass, 'public.claimtitan_connections'::regclass,
                    'public.claimtitan_claim_links'::regclass)
      AND NOT (me.rolsuper OR me.rolbypassrls
               OR (pg_catalog.pg_has_role(current_user, t.relowner, 'USAGE') AND NOT t.relforcerowsecurity))
  ) THEN
    RAISE EXCEPTION 'sql204_definer_cannot_read: the applying login must own public.check_intake_items, public.claimtitan_connections and public.claimtitan_claim_links (no FORCE ROW LEVEL SECURITY), or be a superuser or BYPASSRLS'
      USING ERRCODE = '55000';
  END IF;

  IF pg_catalog.to_regclass('public.claimtitan_note_outbox') IS NOT NULL THEN
    SELECT array_agg(a.attname::text ORDER BY a.attname) INTO v_cols
    FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = 'public.claimtitan_note_outbox'::regclass AND a.attnum > 0 AND NOT a.attisdropped;
    IF v_cols IS DISTINCT FROM ARRAY['attempts', 'check_id', 'claimed_at', 'connection_id', 'created_at', 'ct_claim_id',
                                     'ct_note_id', 'dedupe_key', 'finished_at', 'id', 'last_error',
                                     'last_status_code', 'link_id', 'milestone', 'next_attempt_at', 'sent_at',
                                     'status', 'tenant_id']::text[] THEN
      RAISE EXCEPTION 'sql204_unexpected_table: public.claimtitan_note_outbox has columns %', v_cols USING ERRCODE = '55000';
    END IF;
    IF pg_catalog.to_regprocedure('public.aws_claimtitan_connection_set_notes(uuid, uuid, boolean, uuid)') IS NOT NULL
       AND pg_catalog.to_regprocedure('public.aws_claimtitan_on_check_change()') IS NOT NULL
       AND pg_catalog.to_regprocedure('public.aws_claimtitan_notes_claim(integer)') IS NOT NULL
       AND pg_catalog.to_regprocedure('public.aws_claimtitan_note_finish(uuid, boolean, integer, text, bigint, integer)') IS NOT NULL
       AND EXISTS (SELECT 1 FROM pg_catalog.pg_trigger tg
                    WHERE tg.tgrelid = 'public.check_intake_items'::regclass
                      AND tg.tgname = 'aws_claimtitan_note_check_change' AND NOT tg.tgisinternal) THEN
      RAISE NOTICE 'sql204_already_current';
    END IF;
  END IF;
END
$sql204_prereq$;

-- 1) A note waiting to be sent (or its outcome).
CREATE TABLE IF NOT EXISTS public.claimtitan_note_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  connection_id uuid NOT NULL REFERENCES public.claimtitan_connections(id),
  link_id uuid NOT NULL REFERENCES public.claimtitan_claim_links(id) ON DELETE CASCADE,
  ct_claim_id bigint NOT NULL,
  check_id uuid NOT NULL REFERENCES public.check_intake_items(id) ON DELETE CASCADE,
  milestone text NOT NULL,
  dedupe_key text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz,
  sent_at timestamptz,
  finished_at timestamptz,
  last_status_code integer,
  last_error text,
  ct_note_id bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT claimtitan_note_outbox_ct_claim CHECK (ct_claim_id > 0),
  CONSTRAINT claimtitan_note_outbox_milestone CHECK (milestone IN (
    'received', 'signatures_requested', 'approved_for_deposit', 'branch_deposit_required', 'loss_draft',
    'reissue_requested', 'voided', 'deposited', 'funds_released')),
  CONSTRAINT claimtitan_note_outbox_dedupe_key CHECK (length(dedupe_key) BETWEEN 1 AND 200),
  CONSTRAINT claimtitan_note_outbox_status CHECK (status IN (
    'pending', 'sending', 'sent', 'failed', 'switched_off', 'stale_link')),
  CONSTRAINT claimtitan_note_outbox_attempts CHECK (attempts BETWEEN 0 AND 4),
  CONSTRAINT claimtitan_note_outbox_status_code CHECK (last_status_code IS NULL OR last_status_code BETWEEN 100 AND 599),
  CONSTRAINT claimtitan_note_outbox_error CHECK (last_error IS NULL OR length(last_error) BETWEEN 1 AND 500),
  CONSTRAINT claimtitan_note_outbox_note_id CHECK (ct_note_id IS NULL OR ct_note_id > 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS claimtitan_note_outbox_dedupe
  ON public.claimtitan_note_outbox (dedupe_key);
CREATE INDEX IF NOT EXISTS claimtitan_note_outbox_due_idx
  ON public.claimtitan_note_outbox (next_attempt_at) WHERE status IN ('pending', 'sending');
CREATE INDEX IF NOT EXISTS claimtitan_note_outbox_connection_idx
  ON public.claimtitan_note_outbox (connection_id, created_at);

ALTER TABLE public.claimtitan_note_outbox ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS aws_select_claimtitan_note_outbox ON public.claimtitan_note_outbox;
CREATE POLICY aws_select_claimtitan_note_outbox ON public.claimtitan_note_outbox
  FOR SELECT TO authenticated
  USING (public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id));
-- No grant but the owner's (the default privileges of a new table included), then SELECT for checksops and
-- authenticated.
DO $sql204_table_acl$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT DISTINCT a.grantee
    FROM pg_catalog.pg_class c
    CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
    WHERE c.oid = 'public.claimtitan_note_outbox'::regclass
      AND a.grantee <> c.relowner
  LOOP
    IF r.grantee = 0 THEN
      REVOKE ALL ON TABLE public.claimtitan_note_outbox FROM PUBLIC;
    ELSE
      EXECUTE format('REVOKE ALL ON TABLE public.claimtitan_note_outbox FROM %I', pg_catalog.pg_get_userbyid(r.grantee));
    END IF;
  END LOOP;
END
$sql204_table_acl$;
GRANT SELECT ON TABLE public.claimtitan_note_outbox TO checksops, authenticated;
COMMENT ON TABLE public.claimtitan_note_outbox IS
  'SQL 204: ClaimTitan Phase B. One row per note on a ClaimTitan claim for a check milestone on a linked claim; queued by aws_claimtitan_on_check_change, sent by the claimtitan-sync job (aws_claimtitan_notes_claim / aws_claimtitan_note_finish). No token, note text or response body. Members read their company''s rows.';

-- 2) A member turns notes on or off for one of the company's connections.
CREATE OR REPLACE FUNCTION public.aws_claimtitan_connection_set_notes(
  p_tenant_id uuid,
  p_connection_id uuid,
  p_enabled boolean,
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
  IF p_enabled IS NULL THEN
    RAISE EXCEPTION 'claimtitan_invalid: enabled' USING ERRCODE = '22023';
  END IF;
  UPDATE public.claimtitan_connections c
     SET notes_enabled = p_enabled, updated_at = now()
   WHERE c.id = p_connection_id AND c.tenant_id = p_tenant_id AND c.status <> 'disconnected';
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count > 0 AND NOT p_enabled THEN
    UPDATE public.claimtitan_note_outbox o
       SET status = 'switched_off', finished_at = now()
     WHERE o.connection_id = p_connection_id AND o.status = 'pending';
  END IF;
  RETURN v_count > 0;
END
$$;

-- 3) A check on a linked claim reached a milestone: one note per link with notes on. Never fails the change.
CREATE OR REPLACE FUNCTION public.aws_claimtitan_on_check_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_milestones text[] := ARRAY[]::text[];
  v_xact text;
  v_link record;
  v_milestone text;
BEGIN
  BEGIN
    IF NEW.claim_id IS NULL OR NEW.tenant_id IS NULL THEN
      RETURN NULL;
    END IF;
    IF TG_OP = 'INSERT' THEN
      v_milestones := ARRAY['received'];
    ELSIF OLD.claim_id IS DISTINCT FROM NEW.claim_id THEN
      v_milestones := ARRAY['received'];
    ELSE
      IF NEW.status IS DISTINCT FROM OLD.status THEN
        v_milestone := CASE NEW.status::text
          WHEN 'endorsements_in_progress' THEN 'signatures_requested'
          WHEN 'approved_for_deposit' THEN 'approved_for_deposit'
          WHEN 'branch_deposit_required' THEN 'branch_deposit_required'
          WHEN 'loss_draft_required' THEN 'loss_draft'
          WHEN 'reissue_requested' THEN 'reissue_requested'
          WHEN 'voided' THEN 'voided'
          WHEN 'deposited' THEN 'deposited'
        END;
        IF v_milestone IS NOT NULL THEN
          v_milestones := v_milestones || v_milestone;
        END IF;
      END IF;
      IF NEW.check_stage::text IS DISTINCT FROM OLD.check_stage::text THEN
        v_milestone := CASE NEW.check_stage::text
          WHEN 'deposited' THEN 'deposited'
          WHEN 'funds_released' THEN 'funds_released'
        END;
        IF v_milestone IS NOT NULL AND NOT (v_milestone = ANY (v_milestones)) THEN
          v_milestones := v_milestones || v_milestone;
        END IF;
      END IF;
    END IF;
    IF cardinality(v_milestones) = 0 THEN
      RETURN NULL;
    END IF;

    FOR v_link IN
      SELECT l.id, l.connection_id, l.ct_claim_id, l.tenant_id
        FROM public.claimtitan_claim_links l
        JOIN public.claimtitan_connections c ON c.id = l.connection_id
       WHERE l.claim_id = NEW.claim_id
         AND l.tenant_id = NEW.tenant_id
         AND c.tenant_id = l.tenant_id
         AND NOT l.stale
         AND c.status = 'active'
         AND c.notes_enabled
       ORDER BY l.id
    LOOP
      v_xact := COALESCE(v_xact, pg_catalog.pg_current_xact_id()::text);
      FOREACH v_milestone IN ARRAY v_milestones LOOP
        INSERT INTO public.claimtitan_note_outbox
          (tenant_id, connection_id, link_id, ct_claim_id, check_id, milestone, dedupe_key)
        VALUES (v_link.tenant_id, v_link.connection_id, v_link.id, v_link.ct_claim_id, NEW.id, v_milestone,
                v_link.id::text || ':' || NEW.id::text || ':' || v_milestone || ':' || v_xact)
        ON CONFLICT (dedupe_key) DO NOTHING;
      END LOOP;
    END LOOP;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'sql204_claimtitan_note_failed: check_intake_items % (%)', NEW.id, SQLSTATE;
  END;
  RETURN NULL;
END
$$;
DROP TRIGGER IF EXISTS aws_claimtitan_note_check_change ON public.check_intake_items;
CREATE TRIGGER aws_claimtitan_note_check_change
  AFTER INSERT OR UPDATE OF status, check_stage, claim_id ON public.check_intake_items
  FOR EACH ROW
  EXECUTE FUNCTION public.aws_claimtitan_on_check_change();

-- 4) The sender takes due notes, at most 20 per connection, with what a note needs.
CREATE OR REPLACE FUNCTION public.aws_claimtitan_notes_claim(p_limit integer)
RETURNS TABLE (
  note_id uuid, tenant_id uuid, connection_id uuid, team_id bigint, ct_claim_id bigint, check_id uuid,
  milestone text, attempt integer, queued_at timestamptz,
  carrier_name text, check_number text, amount numeric, issue_date date
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
#variable_conflict use_column
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100);
  v_per_connection jsonb := '{}'::jsonb;
  v_taken integer := 0;
  v_count integer;
  r record;
BEGIN
  -- A row left sending for 5 minutes after its fourth attempt is not retried.
  UPDATE public.claimtitan_note_outbox o
     SET status = 'failed', finished_at = now(), last_error = COALESCE(o.last_error, 'not_finished')
   WHERE o.status = 'sending' AND o.claimed_at < now() - interval '5 minutes' AND o.attempts >= 4;
  -- Notes whose connection is no longer active with notes on, or whose link went stale, are not sent.
  UPDATE public.claimtitan_note_outbox o
     SET status = 'switched_off', finished_at = now()
    FROM public.claimtitan_connections c
   WHERE c.id = o.connection_id AND o.status = 'pending' AND (c.status <> 'active' OR NOT c.notes_enabled);
  UPDATE public.claimtitan_note_outbox o
     SET status = 'stale_link', finished_at = now()
    FROM public.claimtitan_claim_links l
   WHERE l.id = o.link_id AND o.status = 'pending' AND l.stale;

  FOR r IN
    SELECT o.id, o.tenant_id, o.connection_id, c.team_id, o.ct_claim_id, o.check_id, o.milestone, o.attempts,
           o.created_at, k.carrier_name::text AS carrier_name, k.check_number::text AS check_number,
           k.amount::numeric AS amount, k.issue_date::date AS issue_date
      FROM public.claimtitan_note_outbox o
      JOIN public.claimtitan_connections c ON c.id = o.connection_id
      JOIN public.check_intake_items k ON k.id = o.check_id
     WHERE c.status = 'active' AND c.notes_enabled
       AND ((o.status = 'pending' AND o.next_attempt_at <= now())
         OR (o.status = 'sending' AND o.claimed_at < now() - interval '5 minutes' AND o.attempts < 4))
     ORDER BY o.created_at, o.id
     LIMIT 500
     FOR UPDATE OF o SKIP LOCKED
  LOOP
    EXIT WHEN v_taken >= v_limit;
    v_count := COALESCE((v_per_connection ->> r.connection_id::text)::integer, 0);
    CONTINUE WHEN v_count >= 20;
    v_per_connection := v_per_connection || jsonb_build_object(r.connection_id::text, v_count + 1);
    v_taken := v_taken + 1;

    UPDATE public.claimtitan_note_outbox o
       SET status = 'sending', attempts = o.attempts + 1, claimed_at = now()
     WHERE o.id = r.id;

    note_id := r.id; tenant_id := r.tenant_id; connection_id := r.connection_id; team_id := r.team_id;
    ct_claim_id := r.ct_claim_id; check_id := r.check_id; milestone := r.milestone; attempt := r.attempts + 1;
    queued_at := r.created_at; carrier_name := r.carrier_name; check_number := r.check_number; amount := r.amount;
    issue_date := r.issue_date;
    RETURN NEXT;
  END LOOP;
END
$$;

-- 5) The sender records one attempt.
CREATE OR REPLACE FUNCTION public.aws_claimtitan_note_finish(
  p_id uuid,
  p_sent boolean,
  p_status_code integer,
  p_error text,
  p_ct_note_id bigint,
  p_retry_after_seconds integer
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
  v_sent boolean := COALESCE(p_sent, false);
  v_code integer := CASE WHEN p_status_code BETWEEN 100 AND 599 THEN p_status_code END;
  v_error text := CASE WHEN v_sent THEN NULL ELSE left(COALESCE(NULLIF(btrim(p_error), ''), 'not_sent'), 500) END;
BEGIN
  UPDATE public.claimtitan_note_outbox o
     SET last_status_code = v_code,
         last_error = v_error,
         ct_note_id = CASE WHEN v_sent AND p_ct_note_id > 0 THEN p_ct_note_id ELSE o.ct_note_id END,
         attempts = CASE WHEN NOT v_sent AND v_code = 429 THEN GREATEST(o.attempts - 1, 0) ELSE o.attempts END,
         status = CASE
                    WHEN v_sent THEN 'sent'
                    WHEN v_code = 401 THEN 'switched_off'
                    WHEN v_code = 403 THEN 'failed'
                    WHEN v_code = 404 THEN 'stale_link'
                    WHEN v_code = 429 THEN 'pending'
                    WHEN o.attempts < 4 THEN 'pending'
                    ELSE 'failed'
                  END,
         next_attempt_at = CASE
                    WHEN NOT v_sent AND v_code = 429
                      THEN now() + LEAST(GREATEST(COALESCE(p_retry_after_seconds, 60), 60), 3600) * interval '1 second'
                    WHEN NOT v_sent AND v_code IS DISTINCT FROM 401 AND v_code IS DISTINCT FROM 403
                         AND v_code IS DISTINCT FROM 404 AND o.attempts < 4
                      THEN now() + (ARRAY[1, 5, 30])[LEAST(GREATEST(o.attempts, 1), 3)] * interval '1 minute'
                    ELSE o.next_attempt_at
                  END,
         sent_at = CASE WHEN v_sent THEN now() END,
         finished_at = CASE
                    WHEN v_sent OR v_code IN (401, 403, 404) THEN now()
                    WHEN v_code = 429 THEN NULL
                    WHEN o.attempts >= 4 THEN now()
                  END
   WHERE o.id = p_id AND o.status = 'sending'
  RETURNING o.status INTO v_status;
  RETURN v_status;
END
$$;

REVOKE ALL ON FUNCTION public.aws_claimtitan_connection_set_notes(uuid, uuid, boolean, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.aws_claimtitan_on_check_change() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.aws_claimtitan_notes_claim(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.aws_claimtitan_note_finish(uuid, boolean, integer, text, bigint, integer) FROM PUBLIC;

DO $sql204_revoke$
DECLARE
  v_role text;
  v_fn text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = v_role) THEN
      FOREACH v_fn IN ARRAY ARRAY[
        'public.aws_claimtitan_connection_set_notes(uuid, uuid, boolean, uuid)',
        'public.aws_claimtitan_on_check_change()',
        'public.aws_claimtitan_notes_claim(integer)',
        'public.aws_claimtitan_note_finish(uuid, boolean, integer, text, bigint, integer)'
      ] LOOP
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM %I', v_fn, v_role);
      END LOOP;
    END IF;
  END LOOP;
END
$sql204_revoke$;

GRANT EXECUTE ON FUNCTION public.aws_claimtitan_connection_set_notes(uuid, uuid, boolean, uuid) TO checksops;
GRANT EXECUTE ON FUNCTION public.aws_claimtitan_notes_claim(integer) TO checksops;
GRANT EXECUTE ON FUNCTION public.aws_claimtitan_note_finish(uuid, boolean, integer, text, bigint, integer) TO checksops;
COMMENT ON FUNCTION public.aws_claimtitan_connection_set_notes(uuid, uuid, boolean, uuid) IS
  'SQL 204: a company member (p_user_id = auth.uid(), aws_can_write_tenant) turns ClaimTitan notes on or off for one of the company''s connections that is not disconnected; off closes its pending notes as switched_off. checksops only.';
COMMENT ON FUNCTION public.aws_claimtitan_on_check_change() IS
  'SQL 204: trigger function. Queues a ClaimTitan note for each milestone (decision B1) of a check on a linked claim, per link in an active connection of the check''s company with notes on; never fails the change it watches.';
COMMENT ON FUNCTION public.aws_claimtitan_notes_claim(integer) IS
  'SQL 204: the claimtitan-sync job takes up to p_limit (1-100) due notes, at most 20 per connection, with the check fields a note needs; closes notes whose connection is off or whose link is stale. checksops only.';
COMMENT ON FUNCTION public.aws_claimtitan_note_finish(uuid, boolean, integer, text, bigint, integer) IS
  'SQL 204: the claimtitan-sync job records one attempt: sent; 401 switched_off; 403 failed; 404 stale_link; 429 pending after Retry-After (not counted); otherwise retried at 1, 5 and 30 minutes, then failed. checksops only.';
