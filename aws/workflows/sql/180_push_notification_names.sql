-- SQL 180: phone notifications lead with the name: the customer on the check, the partner who sent money, the customer
-- who paid an invoice. AWS only: nothing under supabase/migrations changes.
--
-- Why (owner 2026-12-05): "Can you just have the customer name, Jon Smith? I don't want that subject line or any line
-- to get dragged out longer than it needs to be. It's just a notification. This should be for any notification that
-- comes in, such as an endorsement was complete. It should say the name in the subject, if money has been received to
-- your wallet, the subject line should show the partner's name who sent you money, if an invoice was paid, it should
-- show the business name or customer name who paid the invoice."
--
-- SQL 176's notifications had a generic title ("Message on check #1234", "Endorsement signed", "Payment received") and
-- said whose check it was nowhere. After this file the title is the name and the body is a few words:
--
--   moment                             title (the name)                        body
--   endorsement signed                 the check's customer                    Endorsement signed · $5,542.00
--   document signed                    the signer                              Signed · <document name>
--   message on a check                 the check's customer                    <the message>
--   message on a shared check          the check's customer                    <the message>
--   payment received (from a partner)  the sending company                     Payment received · $5,542.00
--   payment sent / failed / returned   the receiving company, else the check's Payment sent · $5,542.00 (failed, returned)
--                                      customer
--   wallet funded / withdrawn          Wallet                                  Added $5,542.00 / Sent $5,542.00 to your bank
--                                                                              (Adding / Withdrawing $5,542.00 failed)
--   invoice paid (new)                 the invoice's customer                  Invoice #1001 paid · $5,542.00
--
-- The check's customer is named as the Checks lanes and the Outstanding tab name the insured (src/lib/outstandingClaims.ts
-- insuredNameForClaim): the policyholder of the check's claim (claims.policyholder_name through
-- check_intake_items.claim_id); else the check's insured payee (check_payees, payee_type 'insured'); else the insured
-- read from the check's payee line, by the same rule as src/features/check-command/status.ts extractInsuredName (the
-- "pay to the order of" prefix and anything from the first digit dropped, split on &, "and", comma or slash, the first
-- part that is not a bank, mortgage, adjuster or company); else "Check #<number>"; else "A check". Every name is
-- trimmed, inner spaces collapsed and cut to 60 characters.
--
-- What this file does:
--   1) public.aws_push_short_name(text): the trim / collapse / 60-character cut, NULL for an empty name.
--   2) public.aws_push_insured_from_payee_line(text): extractInsuredName in SQL.
--   3) public.aws_push_check_customer(uuid): the check's customer as above.
--   4) Replaces the five SQL 176 trigger functions (same names, same signatures, same triggers, same audiences, same
--      person left out, same source keys) with the new title and body only.
--   5) A new trigger public.moov_invoices -> public.aws_push_on_invoice_paid(): when an invoice's status becomes 'paid',
--      one 'money' notification to the invoice's company (the person who made the change left out; a provider webhook
--      or sync has none), source moov_invoices / <invoice id> / paid. Like SQL 176's triggers it can never fail the
--      write it watches (any error is a WARNING sql180_push_enqueue_failed).
--
-- Not changed: push_outbox, its functions for the sender (claim, finish, remove tokens), aws_push_enqueue,
-- aws_push_money_text, aws_push_actor, who receives a notification, any table, column, policy or grant. Rows already
-- queued keep their text. No row is written by this file.
--
-- Refuses (55000):
--   sql180_prerequisite_missing   SQL 176 is not applied (public.push_outbox, public.aws_push_enqueue(...),
--                                 public.aws_push_money_text(bigint), public.aws_push_actor() or one of its five trigger
--                                 functions), or a table or column this file reads is missing;
--   sql180_unexpected_trigger     a trigger named aws_push_invoice_paid already exists on public.moov_invoices that does
--                                 not run public.aws_push_on_invoice_paid().
-- Idempotent: every function is CREATE OR REPLACE and the new trigger is dropped and created again.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.

DO $sql180_prerequisites$
DECLARE
  v_missing text[] := ARRAY[]::text[];
  v_fn text;
  r record;
BEGIN
  IF to_regclass('public.push_outbox') IS NULL THEN
    v_missing := array_append(v_missing, 'public.push_outbox (SQL 176)');
  END IF;
  FOREACH v_fn IN ARRAY ARRAY[
    'public.aws_push_enqueue(text, text, uuid, uuid, uuid, text, text, jsonb, text, uuid, text)',
    'public.aws_push_money_text(bigint)',
    'public.aws_push_actor()',
    'public.aws_push_on_endorsement_signed()',
    'public.aws_push_on_signer_signed()',
    'public.aws_push_on_transfer_status()',
    'public.aws_push_on_check_message()',
    'public.aws_push_on_shared_check_message()'
  ] LOOP
    IF to_regprocedure(v_fn) IS NULL THEN
      v_missing := array_append(v_missing, v_fn);
    END IF;
  END LOOP;

  FOR r IN
    SELECT * FROM (VALUES
      ('tenants', 'id'), ('tenants', 'name'),
      ('claims', 'id'), ('claims', 'policyholder_name'),
      ('check_intake_items', 'id'), ('check_intake_items', 'tenant_id'), ('check_intake_items', 'uploaded_by'),
      ('check_intake_items', 'check_number'), ('check_intake_items', 'amount'), ('check_intake_items', 'claim_id'),
      ('check_intake_items', 'payee_line'),
      ('check_payees', 'check_id'), ('check_payees', 'payee_name'), ('check_payees', 'payee_type'),
      ('check_endorsements', 'id'), ('check_endorsements', 'check_id'), ('check_endorsements', 'tenant_id'),
      ('check_endorsements', 'status'),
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
      ('shared_checks', 'revoked_at'),
      ('moov_invoices', 'id'), ('moov_invoices', 'tenant_id'), ('moov_invoices', 'customer_name'),
      ('moov_invoices', 'invoice_number'), ('moov_invoices', 'total_amount'), ('moov_invoices', 'paid_amount'),
      ('moov_invoices', 'status')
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
    RAISE EXCEPTION 'sql180_prerequisite_missing: %', array_to_string(v_missing, ', ') USING ERRCODE = '55000';
  END IF;

  -- A trigger of this name from anywhere else is not this file's.
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
     WHERE t.tgrelid = 'public.moov_invoices'::regclass AND t.tgname = 'aws_push_invoice_paid' AND NOT t.tgisinternal
       AND t.tgfoid IS DISTINCT FROM to_regprocedure('public.aws_push_on_invoice_paid()')
  ) THEN
    RAISE EXCEPTION 'sql180_unexpected_trigger: public.moov_invoices.aws_push_invoice_paid does not run public.aws_push_on_invoice_paid()'
      USING ERRCODE = '55000';
  END IF;
END
$sql180_prerequisites$;

-- 1) A name as a title shows it: trimmed, inner spaces collapsed, at most 60 characters; NULL when empty.
CREATE OR REPLACE FUNCTION public.aws_push_short_name(_name text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT NULLIF(left(regexp_replace(btrim(COALESCE(_name, '')), '\s+', ' ', 'g'), 60), '')
$$;
REVOKE ALL ON FUNCTION public.aws_push_short_name(text) FROM PUBLIC;
COMMENT ON FUNCTION public.aws_push_short_name(text) IS
  'SQL 180: a name for a push notification title (trimmed, spaces collapsed, at most 60 characters), NULL when empty. Internal.';

-- 2) The insured read from a check's payee line: src/features/check-command/status.ts extractInsuredName, in SQL.
CREATE OR REPLACE FUNCTION public.aws_push_insured_from_payee_line(_payee_line text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $$
DECLARE
  v_line text;
  v_digit integer;
  v_parts text[];
  v_part text;
BEGIN
  IF _payee_line IS NULL OR _payee_line = '' THEN
    RETURN NULL;
  END IF;
  v_line := btrim(regexp_replace(_payee_line, '^\s*(pay\s+to\s+the\s+order\s+of[:\s]*|pay\s+to[:\s]+|of[:\s]+)', '', 'i'));
  v_digit := position(substring(v_line FROM '[0-9]') IN v_line);
  IF v_digit > 1 THEN
    v_line := btrim(left(v_line, v_digit - 1));
  END IF;
  SELECT array_agg(btrim(x) ORDER BY n) INTO v_parts
    FROM regexp_split_to_table(v_line, '\s*(&|\yand\y|,|/)\s*', 'i') WITH ORDINALITY AS t(x, n)
   WHERE btrim(x) <> '';
  IF v_parts IS NULL THEN
    RETURN NULL;
  END IF;
  FOREACH v_part IN ARRAY v_parts LOOP
    IF v_part !~* 'freedom\s+adjust|adjuster|bank|mortgage|loan\s*depot|loandepot|isaoa|atima|its\s+successors|n\.?a\.?$|llc$|inc\.?$|corp|company|servicing|trust|holdings|public\s+adjust' THEN
      RETURN public.aws_push_short_name(v_part);
    END IF;
  END LOOP;
  RETURN public.aws_push_short_name(v_parts[1]);
END
$$;
REVOKE ALL ON FUNCTION public.aws_push_insured_from_payee_line(text) FROM PUBLIC;
COMMENT ON FUNCTION public.aws_push_insured_from_payee_line(text) IS
  'SQL 180: the insured named on a check''s payee line (src/features/check-command/status.ts extractInsuredName). Internal.';

-- 3) Who a check is for, in the order the Checks lanes and the Outstanding tab use.
CREATE OR REPLACE FUNCTION public.aws_push_check_customer(_check_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT COALESCE(
    (SELECT public.aws_push_short_name(cl.policyholder_name)
       FROM public.check_intake_items c JOIN public.claims cl ON cl.id = c.claim_id
      WHERE c.id = _check_id),
    (SELECT public.aws_push_short_name(p.payee_name)
       FROM public.check_payees p
      WHERE p.check_id = _check_id AND lower(COALESCE(p.payee_type, '')) = 'insured'
        AND public.aws_push_short_name(p.payee_name) IS NOT NULL
      ORDER BY p.payee_name
      LIMIT 1),
    (SELECT public.aws_push_insured_from_payee_line(c.payee_line)
       FROM public.check_intake_items c WHERE c.id = _check_id),
    (SELECT 'Check #' || public.aws_push_short_name(c.check_number)
       FROM public.check_intake_items c WHERE c.id = _check_id),
    'A check')
$$;
REVOKE ALL ON FUNCTION public.aws_push_check_customer(uuid) FROM PUBLIC;
COMMENT ON FUNCTION public.aws_push_check_customer(uuid) IS
  'SQL 180: the name a check''s push notifications lead with: its claim''s policyholder, else its insured payee, else the insured on its payee line, else "Check #<number>", else "A check". Internal; called by the SECURITY DEFINER push triggers.';

-- 4a) An endorsement is signed.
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
BEGIN
  IF NEW.status IS DISTINCT FROM 'signed' OR (TG_OP = 'UPDATE' AND OLD.status IS NOT DISTINCT FROM NEW.status) THEN
    RETURN NULL;
  END IF;
  BEGIN
    SELECT c.tenant_id, c.uploaded_by, c.amount INTO v_check
      FROM public.check_intake_items c WHERE c.id = NEW.check_id;
    v_tenant := COALESCE(v_check.tenant_id, NEW.tenant_id);
    PERFORM public.aws_push_enqueue(
      'signature', COALESCE(v_tenant::text, 'user'), v_tenant,
      CASE WHEN v_tenant IS NULL THEN v_check.uploaded_by END, public.aws_push_actor(),
      public.aws_push_check_customer(NEW.check_id),
      'Endorsement signed' || COALESCE(' · ' || public.aws_push_money_text(round(v_check.amount * 100)::bigint), ''),
      jsonb_build_object('type', 'endorsement_signed', 'check_id', NEW.check_id, 'endorsement_id', NEW.id),
      'check_endorsements', NEW.id, 'signed'
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'sql180_push_enqueue_failed: check_endorsements % (%)', NEW.id, SQLSTATE;
  END;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.aws_push_on_endorsement_signed() FROM PUBLIC;

-- 4b) A document signer signs.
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
      COALESCE(public.aws_push_short_name(NEW.signer_name), 'Document signed'),
      COALESCE('Signed · ' || public.aws_push_short_name(v_req.document_name), 'Signed'),
      jsonb_build_object('type', 'document_signed', 'signature_request_id', NEW.signature_request_id,
                         'check_id', v_req.check_intake_item_id),
      'signature_signers', NEW.id, 'signed'
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'sql180_push_enqueue_failed: signature_signers % (%)', NEW.id, SQLSTATE;
  END;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.aws_push_on_signer_signed() FROM PUBLIC;

-- 4c) Money moves: a transfer leg completes, fails or is returned.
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
        'Wallet',
        CASE
          WHEN v_status = 'completed' AND NEW.leg_role = 'wallet_funding' THEN 'Added ' || v_amount
          WHEN v_status = 'completed' THEN 'Sent ' || v_amount || ' to your bank'
          WHEN NEW.leg_role = 'wallet_funding' THEN 'Adding ' || v_amount || ' ' || v_status
          ELSE 'Withdrawing ' || v_amount || ' ' || v_status
        END,
        v_data, 'payment_transfers', NEW.id, v_status
      );
      RETURN NULL;
    END IF;

    SELECT public.aws_push_short_name(t.name) INTO v_from FROM public.tenants t WHERE t.id = NEW.tenant_id;
    IF NEW.destination_tenant_id IS NOT NULL THEN
      SELECT public.aws_push_short_name(t.name) INTO v_to FROM public.tenants t WHERE t.id = NEW.destination_tenant_id;
    END IF;

    PERFORM public.aws_push_enqueue(
      'money', NEW.tenant_id::text, NEW.tenant_id, NULL, v_actor,
      COALESCE(v_to, CASE WHEN NEW.check_id IS NOT NULL THEN public.aws_push_check_customer(NEW.check_id) END, 'Payment'),
      CASE v_status WHEN 'completed' THEN 'Payment sent' WHEN 'failed' THEN 'Payment failed' ELSE 'Payment returned' END
        || ' · ' || v_amount,
      v_data, 'payment_transfers', NEW.id, v_status
    );

    IF v_status = 'completed' AND NEW.destination_tenant_id IS NOT NULL
       AND NEW.destination_tenant_id IS DISTINCT FROM NEW.tenant_id THEN
      PERFORM public.aws_push_enqueue(
        'money', NEW.destination_tenant_id::text, NEW.destination_tenant_id, NULL, v_actor,
        COALESCE(v_from, 'Payment'),
        'Payment received · ' || v_amount,
        v_data, 'payment_transfers', NEW.id, v_status
      );
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'sql180_push_enqueue_failed: payment_transfers % (%)', NEW.id, SQLSTATE;
  END;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.aws_push_on_transfer_status() FROM PUBLIC;

-- 4d) A message on a check: the check's company.
CREATE OR REPLACE FUNCTION public.aws_push_on_check_message()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_tenant uuid;
BEGIN
  IF COALESCE(NEW.is_deleted, false) THEN
    RETURN NULL;
  END IF;
  BEGIN
    SELECT c.tenant_id INTO v_tenant FROM public.check_intake_items c WHERE c.id = NEW.check_id;
    IF v_tenant IS NULL THEN
      RETURN NULL;
    END IF;
    PERFORM public.aws_push_enqueue(
      'message', v_tenant::text, v_tenant, NULL, NEW.sender_id,
      public.aws_push_check_customer(NEW.check_id),
      left(regexp_replace(trim(NEW.body), '\s+', ' ', 'g'), 200),
      jsonb_build_object('type', 'check_message', 'check_id', NEW.check_id, 'message_id', NEW.id),
      'check_messages', NEW.id, 'created'
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'sql180_push_enqueue_failed: check_messages % (%)', NEW.id, SQLSTATE;
  END;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.aws_push_on_check_message() FROM PUBLIC;

-- 4e) A message on a shared check: every company the check is shared between.
CREATE OR REPLACE FUNCTION public.aws_push_on_shared_check_message()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_title text;
  v_tenant uuid;
BEGIN
  BEGIN
    v_title := public.aws_push_check_customer(NEW.check_id);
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
        v_title,
        left(regexp_replace(trim(NEW.body), '\s+', ' ', 'g'), 200),
        jsonb_build_object('type', 'shared_check_message', 'check_id', NEW.check_id, 'message_id', NEW.id),
        'shared_check_messages', NEW.id, 'created'
      );
    END LOOP;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'sql180_push_enqueue_failed: shared_check_messages % (%)', NEW.id, SQLSTATE;
  END;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.aws_push_on_shared_check_message() FROM PUBLIC;

-- 5) An invoice is paid: the invoice's company, led by the customer who paid.
CREATE OR REPLACE FUNCTION public.aws_push_on_invoice_paid()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_amount numeric;
  v_number text;
BEGIN
  IF lower(COALESCE(NEW.status, '')) <> 'paid'
     OR (TG_OP = 'UPDATE' AND lower(COALESCE(OLD.status, '')) = 'paid') THEN
    RETURN NULL;
  END IF;
  BEGIN
    v_amount := CASE WHEN COALESCE(NEW.paid_amount, 0) > 0 THEN NEW.paid_amount ELSE NEW.total_amount END;
    v_number := public.aws_push_short_name(NEW.invoice_number);
    PERFORM public.aws_push_enqueue(
      'money', NEW.tenant_id::text, NEW.tenant_id, NULL, public.aws_push_actor(),
      COALESCE(public.aws_push_short_name(NEW.customer_name), 'Invoice paid'),
      'Invoice' || COALESCE(' #' || v_number, '') || ' paid'
        || COALESCE(' · ' || public.aws_push_money_text(round(v_amount * 100)::bigint), ''),
      jsonb_build_object('type', 'invoice_paid', 'invoice_id', NEW.id),
      'moov_invoices', NEW.id, 'paid'
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'sql180_push_enqueue_failed: moov_invoices % (%)', NEW.id, SQLSTATE;
  END;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.aws_push_on_invoice_paid() FROM PUBLIC;
DROP TRIGGER IF EXISTS aws_push_invoice_paid ON public.moov_invoices;
CREATE TRIGGER aws_push_invoice_paid
  AFTER INSERT OR UPDATE OF status ON public.moov_invoices
  FOR EACH ROW
  EXECUTE FUNCTION public.aws_push_on_invoice_paid();
COMMENT ON FUNCTION public.aws_push_on_invoice_paid() IS
  'SQL 180: when an invoice becomes paid, queues one push notification to the invoice''s company, titled with the customer who paid. Never fails the write.';
