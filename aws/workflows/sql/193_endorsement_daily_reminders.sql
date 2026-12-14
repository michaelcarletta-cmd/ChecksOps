-- SQL 193: daily endorsement reminder emails, the database side. AWS only: nothing under supabase/migrations changes.
--
-- Why (owner 2026-12-14): "Once a check is reviewed and started for endorsing, emails automatically go out and resend
-- daily" ... "yes start with daily reminder emails". The Supabase job endorsement-reminders (every 48 hours, at most 5)
-- stopped when Supabase was shut down on 2026-11-06 (ops/supabase-project-shutdown.md); since then a payee is emailed
-- only when someone presses Send. This file adds the two functions a scheduled Lambda job (endorsement-reminders, once a
-- day) calls; the job sends the email itself. No job, schedule or Lambda change is made here.
--
--   public.aws_endorsement_reminders_claim(_now timestamptz, _limit integer)
--     Takes up to _limit (1-200) endorsements due a reminder at _now and returns, for each, what the email needs
--     (payee, address, signing token, check number, carrier, amount, tenant, the reminder's number). An endorsement is
--     due when all of these hold:
--       - its request has been sent (status 'sent', request_sent_at set) and it is not signed (signed_at null);
--       - its payee is not a mortgage company (the mortgage desk handles those, as the Supabase job skipped them);
--       - it has an email address and a signing token;
--       - its last email (last_reminder_at, else request_sent_at) is at least 20 hours old, so a once-a-day run sends
--         one a day even when the run's minute drifts, and a request sent this morning is not followed by a reminder
--         the same day;
--       - fewer than 30 emails have gone to it (reminder_count < 30; the request itself counts as the first);
--       - its check is still waiting: not deposited (deposited_at null) and its status is none of approved_for_deposit,
--         deposited, completed, voided, rejected, cancelled, returned.
--     Each endorsement taken is stamped before the email goes out (last_reminder_at = _now, reminder_count + 1), so two
--     runs can never send the same reminder and a crash between the stamp and the email costs one day, never a
--     duplicate. Its link is kept working: token_expires_at becomes at least _now + 30 days (the token is unchanged,
--     as a manual resend keeps it), so the link in every reminder opens the signing page.
--     Rows are taken oldest first with FOR UPDATE SKIP LOCKED. Each row also carries the company's email branding
--     (branding: {tenant: name, logo, colour, sender fields of public.tenants; settings: the sender fields of
--     public.tenant_email_settings}), which the job, running with no signed-in user, cannot read under row security,
--     so the reminder comes from the company as the first request did.
--
--   public.aws_endorsement_reminder_finish(_endorsement_id uuid, _sent boolean, _error text)
--     Records the outcome in endorsement_audit_log and check_audit_log: auto_reminder_sent or auto_reminder_failed
--     (with the error, at most 300 characters), and escalation_needed after the 30th email. Writes nothing else.
--
-- Both are SECURITY DEFINER with row security off and EXECUTE for checksops only (the API Lambda's login), like SQL
-- 176's push sender functions: the job runs with no signed-in user. No table, column, policy or grant changes.
--
-- Refuses (55000):
--   sql193_prerequisite_missing  a table or column this file reads or writes is missing.
-- Idempotent: CREATE OR REPLACE.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.

DO $sql193_prerequisites$
DECLARE
  v_missing text[] := ARRAY[]::text[];
  r record;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('check_endorsements', 'id'), ('check_endorsements', 'check_id'), ('check_endorsements', 'tenant_id'),
      ('check_endorsements', 'payee_name'), ('check_endorsements', 'payee_type'), ('check_endorsements', 'status'),
      ('check_endorsements', 'signed_at'), ('check_endorsements', 'request_sent_at'),
      ('check_endorsements', 'last_reminder_at'), ('check_endorsements', 'reminder_count'),
      ('check_endorsements', 'token'), ('check_endorsements', 'token_expires_at'),
      ('check_endorsements', 'contact_email'), ('check_endorsements', 'updated_at'),
      ('check_intake_items', 'id'), ('check_intake_items', 'tenant_id'), ('check_intake_items', 'status'),
      ('check_intake_items', 'deposited_at'), ('check_intake_items', 'check_number'),
      ('check_intake_items', 'carrier_name'), ('check_intake_items', 'amount'),
      ('endorsement_audit_log', 'endorsement_id'), ('endorsement_audit_log', 'check_id'),
      ('endorsement_audit_log', 'event_type'), ('endorsement_audit_log', 'event_description'),
      ('endorsement_audit_log', 'event_data'),
      ('check_audit_log', 'check_id'), ('check_audit_log', 'event_type'), ('check_audit_log', 'event_description'),
      ('check_audit_log', 'event_data'), ('check_audit_log', 'tenant_id'),
      ('tenants', 'id')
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
    RAISE EXCEPTION 'sql193_prerequisite_missing: %', array_to_string(v_missing, ', ') USING ERRCODE = '55000';
  END IF;
END
$sql193_prerequisites$;

-- 1) The job takes the endorsements due a reminder at _now, stamping each before the email goes out.
CREATE OR REPLACE FUNCTION public.aws_endorsement_reminders_claim(_now timestamptz, _limit integer)
RETURNS TABLE (
  endorsement_id uuid, check_id uuid, tenant_id uuid, payee_name text, contact_email text, token text,
  reminder_number integer, check_number text, carrier_name text, amount numeric, branding jsonb
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_now timestamptz := COALESCE(_now, now());
  v_limit integer := LEAST(GREATEST(COALESCE(_limit, 50), 1), 200);
  r record;
  v_tenant jsonb;
  v_settings jsonb;
BEGIN
  FOR r IN
    SELECT e.id, e.check_id, COALESCE(e.tenant_id, c.tenant_id) AS tenant_id, e.payee_name,
           btrim(e.contact_email) AS contact_email, e.token, e.reminder_count,
           c.check_number::text AS check_number, c.carrier_name::text AS carrier_name, c.amount::numeric AS amount
      FROM public.check_endorsements e
      JOIN public.check_intake_items c ON c.id = e.check_id
     WHERE e.status = 'sent'
       AND e.signed_at IS NULL
       AND e.request_sent_at IS NOT NULL
       AND e.payee_type IS DISTINCT FROM 'mortgage_company'
       AND NULLIF(btrim(e.contact_email), '') IS NOT NULL
       AND NULLIF(btrim(e.token), '') IS NOT NULL
       AND COALESCE(e.reminder_count, 0) < 30
       AND COALESCE(e.last_reminder_at, e.request_sent_at) <= v_now - interval '20 hours'
       AND c.deposited_at IS NULL
       AND COALESCE(c.status, '') NOT IN
           ('approved_for_deposit', 'deposited', 'completed', 'voided', 'rejected', 'cancelled', 'returned')
     ORDER BY COALESCE(e.last_reminder_at, e.request_sent_at), e.id
     LIMIT v_limit
     FOR UPDATE OF e SKIP LOCKED
  LOOP
    UPDATE public.check_endorsements e
       SET last_reminder_at = v_now,
           reminder_count = COALESCE(e.reminder_count, 0) + 1,
           token_expires_at = GREATEST(COALESCE(e.token_expires_at, v_now), v_now + interval '30 days'),
           updated_at = now()
     WHERE e.id = r.id;

    -- The company's email branding, which the job (no signed-in user) cannot read under row security. Only the named
    -- keys, and only those the table has (tenant_email_settings columns differ between environments).
    SELECT COALESCE(jsonb_object_agg(j.key, j.value), '{}'::jsonb) INTO v_tenant
      FROM public.tenants t, jsonb_each(to_jsonb(t)) j
     WHERE t.id = r.tenant_id
       AND j.key IN ('name', 'logo_url', 'primary_color', 'is_system_tenant', 'email_from_name', 'email_from_address',
                     'email_reply_to');
    v_settings := '{}'::jsonb;
    IF to_regclass('public.tenant_email_settings') IS NOT NULL THEN
      EXECUTE $q$
        SELECT COALESCE(jsonb_object_agg(j.key, j.value), '{}'::jsonb)
          FROM public.tenant_email_settings s, jsonb_each(to_jsonb(s)) j
         WHERE s.tenant_id = $1
           AND j.key IN ('from_name', 'reply_to', 'sending_mode', 'sending_domain', 'from_address', 'domain_status',
                         'ses_identity_name', 'custom_sending_enabled')
      $q$ INTO v_settings USING r.tenant_id;
    END IF;

    endorsement_id := r.id; check_id := r.check_id; tenant_id := r.tenant_id; payee_name := r.payee_name;
    contact_email := r.contact_email; token := r.token; reminder_number := COALESCE(r.reminder_count, 0) + 1;
    check_number := r.check_number; carrier_name := r.carrier_name; amount := r.amount;
    branding := jsonb_build_object('tenant', v_tenant, 'settings', COALESCE(v_settings, '{}'::jsonb));
    RETURN NEXT;
  END LOOP;
END
$$;
REVOKE ALL ON FUNCTION public.aws_endorsement_reminders_claim(timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.aws_endorsement_reminders_claim(timestamptz, integer) TO checksops;
COMMENT ON FUNCTION public.aws_endorsement_reminders_claim(timestamptz, integer) IS
  'SQL 193: the daily reminder job takes up to _limit (1-200) sent, unsigned, non-mortgage endorsements with an email whose last email is 20+ hours old, fewer than 30 emails sent and a check still waiting; stamps each (last_reminder_at, reminder_count, link kept 30 more days) before the email goes out, and returns the company''s email branding. checksops only.';

-- 2) The job records the outcome of one reminder.
CREATE OR REPLACE FUNCTION public.aws_endorsement_reminder_finish(_endorsement_id uuid, _sent boolean, _error text)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  e record;
  v_event text := CASE WHEN COALESCE(_sent, false) THEN 'auto_reminder_sent' ELSE 'auto_reminder_failed' END;
  v_text text;
  v_data jsonb;
BEGIN
  SELECT x.id, x.check_id, COALESCE(x.tenant_id, c.tenant_id) AS tenant_id, x.payee_name,
         COALESCE(x.reminder_count, 0) AS reminder_count
    INTO e
    FROM public.check_endorsements x
    JOIN public.check_intake_items c ON c.id = x.check_id
   WHERE x.id = _endorsement_id;
  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;

  v_text := CASE WHEN COALESCE(_sent, false)
                 THEN 'Daily reminder #' || e.reminder_count || ' sent to ' || e.payee_name
                 ELSE 'Daily reminder #' || e.reminder_count || ' failed for ' || e.payee_name END;
  v_data := jsonb_build_object('reminder_number', e.reminder_count, 'automatic', true)
            || CASE WHEN COALESCE(_sent, false) OR _error IS NULL THEN '{}'::jsonb
                    ELSE jsonb_build_object('error', left(_error, 300)) END;

  INSERT INTO public.endorsement_audit_log (endorsement_id, check_id, event_type, event_description, event_data)
  VALUES (e.id, e.check_id, v_event, v_text, v_data);
  INSERT INTO public.check_audit_log (check_id, event_type, event_description, event_data, tenant_id)
  VALUES (e.check_id, 'endorsement_' || v_event, v_text, v_data, e.tenant_id);

  IF e.reminder_count >= 30 THEN
    v_text := e.payee_name || ' has not signed after 30 emails; daily reminders stop here. Follow up by phone or resend.';
    INSERT INTO public.endorsement_audit_log (endorsement_id, check_id, event_type, event_description, event_data)
    VALUES (e.id, e.check_id, 'escalation_needed', v_text, jsonb_build_object('reminder_number', e.reminder_count));
    INSERT INTO public.check_audit_log (check_id, event_type, event_description, event_data, tenant_id)
    VALUES (e.check_id, 'endorsement_escalation_needed', v_text,
            jsonb_build_object('endorsement_id', e.id, 'reminder_number', e.reminder_count), e.tenant_id);
  END IF;
  RETURN v_event;
END
$$;
REVOKE ALL ON FUNCTION public.aws_endorsement_reminder_finish(uuid, boolean, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.aws_endorsement_reminder_finish(uuid, boolean, text) TO checksops;
COMMENT ON FUNCTION public.aws_endorsement_reminder_finish(uuid, boolean, text) IS
  'SQL 193: the daily reminder job records one reminder (auto_reminder_sent or auto_reminder_failed, and escalation_needed after the 30th email) in endorsement_audit_log and check_audit_log. checksops only.';
