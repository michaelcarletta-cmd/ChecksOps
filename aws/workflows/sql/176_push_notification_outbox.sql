-- SQL 176: the queue of app push notifications (signatures, money, wallet, messages) and what fills it.
-- AWS only: nothing under supabase/migrations changes.
--
-- Why (owner 2026-11-19, decisions 2026-12-03): phone notifications when a signature is received, funds are
-- disbursed or received, the wallet changes, or a message arrives. SQL 171 keeps the phones (device_push_tokens).
-- This file records each of those moments as one row in a queue, inside the same transaction as the change itself.
-- A separate sender (a later, separate step: a Lambda on a one-minute schedule) reads the queue through the functions
-- below and sends to Apple. Nothing in this file sends anything.
--
-- Owner decisions (2026-12-03):
--   - who: everyone in the company that owns the check or transfer, except the person who did it;
--   - what: the text names the amount and the person or company (shown on the lock screen);
--   - when: within about a minute (the sender's schedule), not from the request itself.
--
-- What this file does:
--   1) A new table public.push_outbox: one row per notification and audience (a company, a user, or both), its kind
--      (signature, money, wallet, message), title, body, a small data object (check_id, transfer_id) and its delivery
--      state. Unique per source row, event and audience, so a repeated update never queues the same notification
--      twice. ROW LEVEL SECURITY on, no policy, no table grant: only the functions below, which run as the table
--      owner, read or write it.
--   2) public.aws_push_enqueue(...): the one internal insert. No EXECUTE for anyone but the owner (only the triggers
--      below call it).
--   3) Five AFTER triggers, each SECURITY DEFINER and each unable to fail the change it watches (any error is
--      reported as a WARNING and the change goes on without a notification):
--      a) check_endorsements, status becomes 'signed': "Endorsement signed" to the check's company (and the uploader).
--      b) signature_signers, status becomes 'signed': "Document signed" to the request's creator (and the linked
--         check's company).
--      c) payment_transfers, status becomes completed, failed or returned, on send_wallet, send_bank,
--         wallet_funding and wallet_withdrawal legs (not facilitator fee legs): "Payment sent" / "Payment failed" /
--         "Payment returned" to the sending company, "Payment received" to a receiving ChecksOps company, and
--         "Wallet funded" / "Wallet withdrawal" for wallet legs.
--      d) check_messages, a new message that is not deleted: "Message on check #N" to the check's company.
--      e) shared_check_messages, a new message: the same, to every company the check is shared between.
--      The person who made the change (auth.uid(), or the message sender) is left out.
--   4) Three functions for the sender, SECURITY DEFINER, EXECUTE for checksops (the API login) and the owner only:
--      a) aws_push_outbox_claim(_limit integer): takes up to _limit (1 to 100) due rows, marks them sending and
--         returns each with the phones to send to (platform, token). A row with no phone is closed as no_devices; a
--         row older than one day is closed as expired. A row left sending for 5 minutes is taken again, at most 3
--         times in all.
--      b) aws_push_outbox_finish(_id uuid, _sent integer, _failed integer, _error text): records the outcome. A row
--         that reached no phone and has attempts left goes back to pending.
--      c) aws_push_remove_tokens(_tokens text[]): removes phone tokens Apple reported as no longer valid.
--
-- Refuses to run (55000 sql176_prerequisite_missing) without SQL 171's device_push_tokens, the tables and columns the
-- triggers read, auth.uid(), gen_random_uuid() and the checksops role; and (55000 sql176_unexpected_table) when a
-- public.push_outbox table already exists with other columns than this file creates.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
-- Idempotent: safe to run more than once. Not applied by this change: staging first, then production, through the
-- guarded SQL path (AGENTS.md).

DO $sql176_prerequisites$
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
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = 'checksops') THEN
    v_missing := array_append(v_missing, 'role checksops');
  END IF;

  FOR r IN
    SELECT * FROM (VALUES
      ('device_push_tokens', 'user_id'), ('device_push_tokens', 'platform'), ('device_push_tokens', 'token'),
      ('tenant_users', 'tenant_id'), ('tenant_users', 'user_id'),
      ('tenants', 'id'), ('tenants', 'name'),
      ('check_intake_items', 'id'), ('check_intake_items', 'tenant_id'), ('check_intake_items', 'uploaded_by'),
      ('check_intake_items', 'check_number'), ('check_intake_items', 'amount'),
      ('check_endorsements', 'id'), ('check_endorsements', 'check_id'), ('check_endorsements', 'tenant_id'),
      ('check_endorsements', 'payee_name'), ('check_endorsements', 'status'),
      ('signature_requests', 'id'), ('signature_requests', 'created_by'), ('signature_requests', 'document_name'),
      ('signature_requests', 'check_intake_item_id'),
      ('signature_signers', 'id'), ('signature_signers', 'signature_request_id'), ('signature_signers', 'signer_name'),
      ('signature_signers', 'status'),
      ('payment_transfers', 'id'), ('payment_transfers', 'tenant_id'), ('payment_transfers', 'destination_tenant_id'),
      ('payment_transfers', 'status'), ('payment_transfers', 'amount_cents'), ('payment_transfers', 'check_id'),
      ('payment_transfers', 'leg_role'), ('payment_transfers', 'is_facilitator_fee'),
      ('check_messages', 'id'), ('check_messages', 'check_id'), ('check_messages', 'sender_id'),
      ('check_messages', 'body'), ('check_messages', 'is_deleted'),
      ('shared_check_messages', 'id'), ('shared_check_messages', 'check_id'),
      ('shared_check_messages', 'sender_user_id'), ('shared_check_messages', 'body'),
      ('shared_checks', 'check_id'), ('shared_checks', 'source_tenant_id'), ('shared_checks', 'target_tenant_id'),
      ('shared_checks', 'revoked_at')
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
    RAISE EXCEPTION 'sql176_prerequisite_missing: %', array_to_string(v_missing, ', ') USING ERRCODE = '55000';
  END IF;

  IF to_regclass('public.push_outbox') IS NOT NULL THEN
    SELECT array_agg(a.attname::text ORDER BY a.attname) INTO v_cols
    FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = 'public.push_outbox'::regclass AND a.attnum > 0 AND NOT a.attisdropped;
    IF v_cols IS DISTINCT FROM ARRAY[
      'attempts', 'audience', 'body', 'claimed_at', 'created_at', 'data', 'exclude_user_id', 'failed_count',
      'finished_at', 'id', 'kind', 'last_error', 'sent_count', 'source_event', 'source_id', 'source_table', 'status',
      'tenant_id', 'title', 'user_id'
    ]::text[] THEN
      RAISE EXCEPTION 'sql176_unexpected_table: public.push_outbox has columns %', v_cols USING ERRCODE = '55000';
    END IF;
  END IF;
END
$sql176_prerequisites$;

-- 1) The queue. No policy and no grant: only the SECURITY DEFINER functions below touch it.
CREATE TABLE IF NOT EXISTS public.push_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CONSTRAINT push_outbox_kind CHECK (kind IN ('signature', 'money', 'wallet', 'message')),
  audience text NOT NULL,
  tenant_id uuid,
  user_id uuid,
  exclude_user_id uuid,
  title text NOT NULL CONSTRAINT push_outbox_title_len CHECK (length(title) BETWEEN 1 AND 120),
  body text NOT NULL CONSTRAINT push_outbox_body_len CHECK (length(body) BETWEEN 1 AND 400),
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  source_table text NOT NULL,
  source_id uuid NOT NULL,
  source_event text NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CONSTRAINT push_outbox_status CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'no_devices', 'expired')),
  attempts integer NOT NULL DEFAULT 0,
  sent_count integer NOT NULL DEFAULT 0,
  failed_count integer NOT NULL DEFAULT 0,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz,
  finished_at timestamptz,
  CONSTRAINT push_outbox_has_audience CHECK (tenant_id IS NOT NULL OR user_id IS NOT NULL),
  CONSTRAINT push_outbox_source_key UNIQUE (source_table, source_id, source_event, audience)
);
CREATE INDEX IF NOT EXISTS push_outbox_due_idx
  ON public.push_outbox (created_at)
  WHERE status IN ('pending', 'sending');
ALTER TABLE public.push_outbox ENABLE ROW LEVEL SECURITY;
-- No grant to anyone but the owner, whatever the database's default privileges gave the new table (SQL 118, SQL 158).
DO $sql176_table_acl$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT DISTINCT a.grantee
    FROM pg_catalog.pg_class c
    CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
    WHERE c.oid = 'public.push_outbox'::regclass
      AND a.grantee <> c.relowner
  LOOP
    IF r.grantee = 0 THEN
      EXECUTE 'REVOKE ALL ON TABLE public.push_outbox FROM PUBLIC';
    ELSE
      EXECUTE format('REVOKE ALL ON TABLE public.push_outbox FROM %I', pg_catalog.pg_get_userbyid(r.grantee));
    END IF;
  END LOOP;
END
$sql176_table_acl$;
COMMENT ON TABLE public.push_outbox IS
  'SQL 176: app push notifications waiting to be sent (signature, money, wallet, message), one row per source row, event and audience. Filled by SQL 176''s triggers, read by aws_push_outbox_claim. RLS on, no policy, no grant.';

-- 2) The one internal insert. Only the owner (the triggers below) calls it.
CREATE OR REPLACE FUNCTION public.aws_push_enqueue(
  _kind text, _audience text, _tenant_id uuid, _user_id uuid, _exclude_user_id uuid,
  _title text, _body text, _data jsonb, _source_table text, _source_id uuid, _source_event text
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
BEGIN
  IF _tenant_id IS NULL AND (_user_id IS NULL OR _user_id = _exclude_user_id) THEN
    RETURN;
  END IF;
  INSERT INTO public.push_outbox (
    kind, audience, tenant_id, user_id, exclude_user_id, title, body, data, source_table, source_id, source_event
  ) VALUES (
    _kind, _audience, _tenant_id, _user_id, _exclude_user_id,
    left(_title, 120), left(_body, 400), COALESCE(_data, '{}'::jsonb), _source_table, _source_id, _source_event
  )
  ON CONFLICT ON CONSTRAINT push_outbox_source_key DO NOTHING;
END
$$;
REVOKE ALL ON FUNCTION public.aws_push_enqueue(text, text, uuid, uuid, uuid, text, text, jsonb, text, uuid, text) FROM PUBLIC;
COMMENT ON FUNCTION public.aws_push_enqueue(text, text, uuid, uuid, uuid, text, text, jsonb, text, uuid, text) IS
  'SQL 176: queues one push notification (once per source row, event and audience). Called only by SQL 176''s triggers; no EXECUTE grant.';

-- Money as the lock screen shows it: $1,234.56.
CREATE OR REPLACE FUNCTION public.aws_push_money_text(_cents bigint)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT CASE WHEN _cents IS NULL THEN NULL
              ELSE '$' || trim(to_char(_cents / 100.0, 'FM999,999,999,990.00')) END
$$;
REVOKE ALL ON FUNCTION public.aws_push_money_text(bigint) FROM PUBLIC;

-- The signed-in user making the change, or NULL (a public signer, a webhook, a scheduled job).
CREATE OR REPLACE FUNCTION public.aws_push_actor()
RETURNS uuid
LANGUAGE plpgsql
STABLE
SET search_path = public
AS $$
BEGIN
  RETURN auth.uid();
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.aws_push_actor() FROM PUBLIC;

-- 3a) An endorsement is signed.
CREATE OR REPLACE FUNCTION public.aws_push_on_endorsement_signed()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_check record;
  v_tenant uuid;
  v_label text;
BEGIN
  IF NEW.status IS DISTINCT FROM 'signed' OR (TG_OP = 'UPDATE' AND OLD.status IS NOT DISTINCT FROM NEW.status) THEN
    RETURN NULL;
  END IF;
  BEGIN
    SELECT c.tenant_id, c.uploaded_by, c.check_number, c.amount INTO v_check
      FROM public.check_intake_items c WHERE c.id = NEW.check_id;
    v_tenant := COALESCE(v_check.tenant_id, NEW.tenant_id);
    v_label := CASE WHEN NULLIF(trim(v_check.check_number), '') IS NOT NULL THEN 'check #' || trim(v_check.check_number) ELSE 'a check' END;
    PERFORM public.aws_push_enqueue(
      'signature', COALESCE(v_tenant::text, 'user'), v_tenant,
      CASE WHEN v_tenant IS NULL THEN v_check.uploaded_by END, public.aws_push_actor(),
      'Endorsement signed',
      COALESCE(NULLIF(trim(NEW.payee_name), ''), 'A payee') || ' signed the endorsement for ' || v_label
        || COALESCE(' (' || public.aws_push_money_text(round(v_check.amount * 100)::bigint) || ')', '') || '.',
      jsonb_build_object('type', 'endorsement_signed', 'check_id', NEW.check_id, 'endorsement_id', NEW.id),
      'check_endorsements', NEW.id, 'signed'
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'sql176_push_enqueue_failed: check_endorsements % (%)', NEW.id, SQLSTATE;
  END;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.aws_push_on_endorsement_signed() FROM PUBLIC;
DROP TRIGGER IF EXISTS aws_push_endorsement_signed ON public.check_endorsements;
CREATE TRIGGER aws_push_endorsement_signed
  AFTER INSERT OR UPDATE OF status ON public.check_endorsements
  FOR EACH ROW
  EXECUTE FUNCTION public.aws_push_on_endorsement_signed();

-- 3b) A document signer signs.
CREATE OR REPLACE FUNCTION public.aws_push_on_signer_signed()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_req record;
  v_tenant uuid;
BEGIN
  IF NEW.status IS DISTINCT FROM 'signed' OR (TG_OP = 'UPDATE' AND OLD.status IS NOT DISTINCT FROM NEW.status) THEN
    RETURN NULL;
  END IF;
  BEGIN
    SELECT r.created_by, r.document_name, r.check_intake_item_id INTO v_req
      FROM public.signature_requests r WHERE r.id = NEW.signature_request_id;
    IF v_req.check_intake_item_id IS NOT NULL THEN
      SELECT c.tenant_id INTO v_tenant FROM public.check_intake_items c WHERE c.id = v_req.check_intake_item_id;
    END IF;
    PERFORM public.aws_push_enqueue(
      'signature', COALESCE(v_tenant::text, 'user'), v_tenant, v_req.created_by, public.aws_push_actor(),
      'Document signed',
      COALESCE(NULLIF(trim(NEW.signer_name), ''), 'A signer') || ' signed '
        || COALESCE(NULLIF(trim(v_req.document_name), ''), 'a document') || '.',
      jsonb_build_object('type', 'document_signed', 'signature_request_id', NEW.signature_request_id,
                         'check_id', v_req.check_intake_item_id),
      'signature_signers', NEW.id, 'signed'
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'sql176_push_enqueue_failed: signature_signers % (%)', NEW.id, SQLSTATE;
  END;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.aws_push_on_signer_signed() FROM PUBLIC;
DROP TRIGGER IF EXISTS aws_push_signer_signed ON public.signature_signers;
CREATE TRIGGER aws_push_signer_signed
  AFTER INSERT OR UPDATE OF status ON public.signature_signers
  FOR EACH ROW
  EXECUTE FUNCTION public.aws_push_on_signer_signed();

-- 3c) Money moves: a transfer leg completes, fails or is returned.
CREATE OR REPLACE FUNCTION public.aws_push_on_transfer_status()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_status text := lower(COALESCE(NEW.status, ''));
  v_amount text;
  v_from text;
  v_to text;
  v_actor uuid;
  v_data jsonb;
BEGIN
  IF v_status NOT IN ('completed', 'failed', 'returned')
     OR NEW.leg_role IS NULL OR NEW.leg_role NOT IN ('send_wallet', 'send_bank', 'wallet_funding', 'wallet_withdrawal')
     OR COALESCE(NEW.is_facilitator_fee, false)
     OR (TG_OP = 'UPDATE' AND v_status = lower(COALESCE(OLD.status, ''))) THEN
    RETURN NULL;
  END IF;
  BEGIN
    v_amount := public.aws_push_money_text(NEW.amount_cents);
    v_actor := public.aws_push_actor();
    v_data := jsonb_build_object('type', 'transfer_' || v_status, 'transfer_id', NEW.id, 'check_id', NEW.check_id);

    IF NEW.leg_role IN ('wallet_funding', 'wallet_withdrawal') THEN
      PERFORM public.aws_push_enqueue(
        'wallet', NEW.tenant_id::text, NEW.tenant_id, NULL, v_actor,
        CASE
          WHEN v_status = 'completed' AND NEW.leg_role = 'wallet_funding' THEN 'Wallet funded'
          WHEN v_status = 'completed' THEN 'Wallet withdrawal completed'
          WHEN NEW.leg_role = 'wallet_funding' THEN 'Wallet funding ' || v_status
          ELSE 'Wallet withdrawal ' || v_status
        END,
        CASE
          WHEN v_status = 'completed' AND NEW.leg_role = 'wallet_funding' THEN v_amount || ' was added to your wallet.'
          WHEN v_status = 'completed' THEN v_amount || ' was sent from your wallet to your bank.'
          WHEN NEW.leg_role = 'wallet_funding' THEN 'Adding ' || v_amount || ' to your wallet was ' || v_status || '.'
          ELSE 'Withdrawing ' || v_amount || ' from your wallet was ' || v_status || '.'
        END,
        v_data, 'payment_transfers', NEW.id, v_status
      );
      RETURN NULL;
    END IF;

    SELECT t.name INTO v_from FROM public.tenants t WHERE t.id = NEW.tenant_id;
    IF NEW.destination_tenant_id IS NOT NULL THEN
      SELECT t.name INTO v_to FROM public.tenants t WHERE t.id = NEW.destination_tenant_id;
    END IF;

    PERFORM public.aws_push_enqueue(
      'money', NEW.tenant_id::text, NEW.tenant_id, NULL, v_actor,
      CASE v_status WHEN 'completed' THEN 'Payment sent' WHEN 'failed' THEN 'Payment failed' ELSE 'Payment returned' END,
      CASE v_status
        WHEN 'completed' THEN v_amount || ' was sent' || COALESCE(' to ' || NULLIF(trim(v_to), ''), '') || '.'
        WHEN 'failed' THEN 'Your payment of ' || v_amount || COALESCE(' to ' || NULLIF(trim(v_to), ''), '') || ' failed.'
        ELSE 'Your payment of ' || v_amount || COALESCE(' to ' || NULLIF(trim(v_to), ''), '') || ' was returned.'
      END,
      v_data, 'payment_transfers', NEW.id, v_status
    );

    IF v_status = 'completed' AND NEW.destination_tenant_id IS NOT NULL
       AND NEW.destination_tenant_id IS DISTINCT FROM NEW.tenant_id THEN
      PERFORM public.aws_push_enqueue(
        'money', NEW.destination_tenant_id::text, NEW.destination_tenant_id, NULL, v_actor,
        'Payment received',
        v_amount || ' received' || COALESCE(' from ' || NULLIF(trim(v_from), ''), '') || '.',
        v_data, 'payment_transfers', NEW.id, v_status
      );
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'sql176_push_enqueue_failed: payment_transfers % (%)', NEW.id, SQLSTATE;
  END;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.aws_push_on_transfer_status() FROM PUBLIC;
DROP TRIGGER IF EXISTS aws_push_transfer_status ON public.payment_transfers;
CREATE TRIGGER aws_push_transfer_status
  AFTER INSERT OR UPDATE OF status ON public.payment_transfers
  FOR EACH ROW
  EXECUTE FUNCTION public.aws_push_on_transfer_status();

-- 3d) A message on a check.
CREATE OR REPLACE FUNCTION public.aws_push_on_check_message()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_check record;
BEGIN
  IF COALESCE(NEW.is_deleted, false) THEN
    RETURN NULL;
  END IF;
  BEGIN
    SELECT c.tenant_id, c.check_number INTO v_check FROM public.check_intake_items c WHERE c.id = NEW.check_id;
    IF v_check.tenant_id IS NULL THEN
      RETURN NULL;
    END IF;
    PERFORM public.aws_push_enqueue(
      'message', v_check.tenant_id::text, v_check.tenant_id, NULL, NEW.sender_id,
      CASE WHEN NULLIF(trim(v_check.check_number), '') IS NOT NULL
           THEN 'Message on check #' || trim(v_check.check_number) ELSE 'New message on a check' END,
      left(regexp_replace(trim(NEW.body), '\s+', ' ', 'g'), 200),
      jsonb_build_object('type', 'check_message', 'check_id', NEW.check_id, 'message_id', NEW.id),
      'check_messages', NEW.id, 'created'
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'sql176_push_enqueue_failed: check_messages % (%)', NEW.id, SQLSTATE;
  END;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.aws_push_on_check_message() FROM PUBLIC;
DROP TRIGGER IF EXISTS aws_push_check_message ON public.check_messages;
CREATE TRIGGER aws_push_check_message
  AFTER INSERT ON public.check_messages
  FOR EACH ROW
  EXECUTE FUNCTION public.aws_push_on_check_message();

-- 3e) A message on a shared check: every company the check is shared between.
CREATE OR REPLACE FUNCTION public.aws_push_on_shared_check_message()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_number text;
  v_tenant uuid;
BEGIN
  BEGIN
    SELECT c.check_number INTO v_number FROM public.check_intake_items c WHERE c.id = NEW.check_id;
    FOR v_tenant IN
      SELECT DISTINCT x.tenant_id FROM (
        SELECT c.tenant_id FROM public.check_intake_items c WHERE c.id = NEW.check_id
        UNION
        SELECT s.source_tenant_id FROM public.shared_checks s WHERE s.check_id = NEW.check_id AND s.revoked_at IS NULL
        UNION
        SELECT s.target_tenant_id FROM public.shared_checks s WHERE s.check_id = NEW.check_id AND s.revoked_at IS NULL
      ) x
      WHERE x.tenant_id IS NOT NULL
    LOOP
      PERFORM public.aws_push_enqueue(
        'message', v_tenant::text, v_tenant, NULL, NEW.sender_user_id,
        CASE WHEN NULLIF(trim(v_number), '') IS NOT NULL
             THEN 'Message on shared check #' || trim(v_number) ELSE 'New message on a shared check' END,
        left(regexp_replace(trim(NEW.body), '\s+', ' ', 'g'), 200),
        jsonb_build_object('type', 'shared_check_message', 'check_id', NEW.check_id, 'message_id', NEW.id),
        'shared_check_messages', NEW.id, 'created'
      );
    END LOOP;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'sql176_push_enqueue_failed: shared_check_messages % (%)', NEW.id, SQLSTATE;
  END;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.aws_push_on_shared_check_message() FROM PUBLIC;
DROP TRIGGER IF EXISTS aws_push_shared_check_message ON public.shared_check_messages;
CREATE TRIGGER aws_push_shared_check_message
  AFTER INSERT ON public.shared_check_messages
  FOR EACH ROW
  EXECUTE FUNCTION public.aws_push_on_shared_check_message();

-- 4a) The sender takes due rows, each with the phones to send to.
CREATE OR REPLACE FUNCTION public.aws_push_outbox_claim(_limit integer)
RETURNS TABLE (outbox_id uuid, kind text, title text, body text, data jsonb, devices jsonb)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(_limit, 50), 1), 100);
  r record;
  v_devices jsonb;
BEGIN
  UPDATE public.push_outbox o
     SET status = 'expired', finished_at = now()
   WHERE o.status IN ('pending', 'sending')
     AND o.created_at < now() - interval '1 day';
  UPDATE public.push_outbox o
     SET status = 'failed', finished_at = now(), last_error = COALESCE(o.last_error, 'not_finished')
   WHERE o.status = 'sending'
     AND o.claimed_at < now() - interval '5 minutes'
     AND o.attempts >= 3;

  FOR r IN
    SELECT o.id, o.kind, o.title, o.body, o.data, o.tenant_id, o.user_id, o.exclude_user_id
      FROM public.push_outbox o
     WHERE o.status = 'pending'
        OR (o.status = 'sending' AND o.claimed_at < now() - interval '5 minutes' AND o.attempts < 3)
     ORDER BY o.created_at, o.id
     LIMIT v_limit
     FOR UPDATE SKIP LOCKED
  LOOP
    SELECT COALESCE(jsonb_agg(jsonb_build_object('platform', d.platform, 'token', d.token) ORDER BY d.token), '[]'::jsonb)
      INTO v_devices
      FROM public.device_push_tokens d
     WHERE d.user_id IN (
             SELECT tu.user_id FROM public.tenant_users tu WHERE r.tenant_id IS NOT NULL AND tu.tenant_id = r.tenant_id
             UNION
             SELECT r.user_id WHERE r.user_id IS NOT NULL
           )
       AND d.user_id IS DISTINCT FROM r.exclude_user_id;

    IF jsonb_array_length(v_devices) = 0 THEN
      UPDATE public.push_outbox o SET status = 'no_devices', finished_at = now() WHERE o.id = r.id;
      CONTINUE;
    END IF;

    UPDATE public.push_outbox o
       SET status = 'sending', attempts = o.attempts + 1, claimed_at = now()
     WHERE o.id = r.id;

    outbox_id := r.id; kind := r.kind; title := r.title; body := r.body; data := r.data; devices := v_devices;
    RETURN NEXT;
  END LOOP;
END
$$;
REVOKE ALL ON FUNCTION public.aws_push_outbox_claim(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.aws_push_outbox_claim(integer) TO checksops;
COMMENT ON FUNCTION public.aws_push_outbox_claim(integer) IS
  'SQL 176: the push sender takes up to _limit (1-100) due notifications with the phones (platform, token) of their audience, leaving out the person who made the change. checksops only.';

-- 4b) The sender records the outcome.
CREATE OR REPLACE FUNCTION public.aws_push_outbox_finish(_id uuid, _sent integer, _failed integer, _error text)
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
  UPDATE public.push_outbox o
     SET sent_count = o.sent_count + GREATEST(COALESCE(_sent, 0), 0),
         failed_count = o.failed_count + GREATEST(COALESCE(_failed, 0), 0),
         last_error = COALESCE(left(_error, 500), o.last_error),
         status = CASE
                    WHEN COALESCE(_sent, 0) > 0 THEN 'sent'
                    WHEN o.attempts < 3 AND _error IS NOT NULL THEN 'pending'
                    ELSE 'failed'
                  END,
         finished_at = CASE WHEN COALESCE(_sent, 0) > 0 OR o.attempts >= 3 OR _error IS NULL THEN now() END
   WHERE o.id = _id AND o.status = 'sending'
  RETURNING o.status INTO v_status;
  RETURN v_status;
END
$$;
REVOKE ALL ON FUNCTION public.aws_push_outbox_finish(uuid, integer, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.aws_push_outbox_finish(uuid, integer, integer, text) TO checksops;
COMMENT ON FUNCTION public.aws_push_outbox_finish(uuid, integer, integer, text) IS
  'SQL 176: the push sender records how many phones a notification reached; one that reached none and has attempts left is retried. checksops only.';

-- 4c) Phone tokens Apple no longer accepts.
CREATE OR REPLACE FUNCTION public.aws_push_remove_tokens(_tokens text[])
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_count integer;
BEGIN
  IF _tokens IS NULL OR cardinality(_tokens) = 0 THEN
    RETURN 0;
  END IF;
  DELETE FROM public.device_push_tokens d WHERE d.token = ANY (_tokens[1:500]);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END
$$;
REVOKE ALL ON FUNCTION public.aws_push_remove_tokens(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.aws_push_remove_tokens(text[]) TO checksops;
COMMENT ON FUNCTION public.aws_push_remove_tokens(text[]) IS
  'SQL 176: removes phone push tokens Apple reported as no longer valid (at most 500 per call). checksops only.';
