-- SQL 206: fewer automatic endorsement reminders. AWS only: nothing under supabase/migrations changes.
--
-- Why (owner 2026-12-21: "Emails from checksops still appear to be going to spam", then "send fewer reminders", to an
-- offer of days 1, 3, 7 and 14): SQL 193's job emails every unsigned payee every day, up to 30 emails. Mailboxes file a
-- sender as spam when many near-identical emails go to people who do not open them.
--
-- Functions (both replaced in place: same identity, result, attributes and grant; SECURITY DEFINER, row security off,
-- EXECUTE for checksops and the owner only):
--   public.aws_endorsement_reminders_claim(timestamptz, integer)  SQL 194's, with only the due rule changed. The wait
--     since the last email depends on how many were sent (reminder_count, which the signing request itself sets to 1):
--       1 sent (or none counted)  1 day   -> reminder on day 1
--       2 sent                    2 days  -> day 3
--       3 sent                    4 days  -> day 7
--       4 sent                    7 days  -> day 14
--       5 or more sent            no more automatic reminders
--     Each wait is 4 hours short of whole days (20, 44, 92 and 164 hours), as SQL 193's 20 hours: the job runs at about
--     the same time each morning, and a run a little earlier than the last one must not lose a day.
--   public.aws_endorsement_reminder_finish(uuid, boolean, text)  SQL 193's, with escalation_needed after the 5th email
--     instead of the 30th, and "Automatic reminder" instead of "Daily reminder" in the audit text.
-- A manual resend counts as an email and restarts the wait (it stamps reminder_count and last_reminder_at), as today.
-- It still works after the automatic reminders stop.
--
-- Rows: none changed. An endorsement that already had 5 or more emails gets no further automatic reminder and no
-- escalation_needed row (that row is written with a reminder, and none is sent); the company can still resend.
--
-- Refuses (55000):
--   sql206_prerequisite_missing  a table or column the functions read or write, either function or the role is missing.
-- Idempotent: CREATE OR REPLACE FUNCTION; REVOKE and GRANT repeat.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.

DO $sql206_prerequisites$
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
      ('check_intake_items', 'endorsement_link_days'),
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

  IF to_regprocedure('public.aws_endorsement_reminders_claim(timestamptz, integer)') IS NULL THEN
    v_missing := array_append(v_missing, 'function aws_endorsement_reminders_claim(timestamptz, integer) (SQL 194)');
  END IF;
  IF to_regprocedure('public.aws_endorsement_reminder_finish(uuid, boolean, text)') IS NULL THEN
    v_missing := array_append(v_missing, 'function aws_endorsement_reminder_finish(uuid, boolean, text) (SQL 193)');
  END IF;
  IF to_regrole('checksops') IS NULL THEN
    v_missing := array_append(v_missing, 'role checksops');
  END IF;

  IF cardinality(v_missing) > 0 THEN
    RAISE EXCEPTION 'sql206_prerequisite_missing: %', array_to_string(v_missing, ', ') USING ERRCODE = '55000';
  END IF;
END
$sql206_prerequisites$;

-- 1) The job takes the endorsements due a reminder at _now, on days 1, 3, 7 and 14.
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
           COALESCE(c.endorsement_link_days, 30) AS link_days,
           c.check_number::text AS check_number, c.carrier_name::text AS carrier_name, c.amount::numeric AS amount
      FROM public.check_endorsements e
      JOIN public.check_intake_items c ON c.id = e.check_id
     WHERE e.status = 'sent'
       AND e.signed_at IS NULL
       AND e.request_sent_at IS NOT NULL
       AND e.payee_type IS DISTINCT FROM 'mortgage_company'
       AND NULLIF(btrim(e.contact_email), '') IS NOT NULL
       AND NULLIF(btrim(e.token), '') IS NOT NULL
       AND COALESCE(e.reminder_count, 0) < 5
       AND COALESCE(e.last_reminder_at, e.request_sent_at) <= v_now - CASE
             WHEN COALESCE(e.reminder_count, 0) <= 1 THEN interval '20 hours'
             WHEN e.reminder_count = 2 THEN interval '44 hours'
             WHEN e.reminder_count = 3 THEN interval '92 hours'
             ELSE interval '164 hours' END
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
           token_expires_at = GREATEST(COALESCE(e.token_expires_at, v_now), v_now + make_interval(days => r.link_days)),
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
  'SQL 193, SQL 194, SQL 206: the reminder job takes up to _limit (1-200) sent, unsigned, non-mortgage endorsements with an email, fewer than 5 emails sent, a last email 20, 44, 92 or 164+ hours old (after 1, 2, 3 or 4 emails: days 1, 3, 7 and 14) and a check still waiting; stamps each (last_reminder_at, reminder_count, link kept the check''s endorsement_link_days, else 30, more days) before the email goes out, and returns the company''s email branding. checksops only.';

-- 2) The job records each outcome; after the 5th email it asks the company to follow up.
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
                 THEN 'Automatic reminder #' || e.reminder_count || ' sent to ' || e.payee_name
                 ELSE 'Automatic reminder #' || e.reminder_count || ' failed for ' || e.payee_name END;
  v_data := jsonb_build_object('reminder_number', e.reminder_count, 'automatic', true)
            || CASE WHEN COALESCE(_sent, false) OR _error IS NULL THEN '{}'::jsonb
                    ELSE jsonb_build_object('error', left(_error, 300)) END;

  INSERT INTO public.endorsement_audit_log (endorsement_id, check_id, event_type, event_description, event_data)
  VALUES (e.id, e.check_id, v_event, v_text, v_data);
  INSERT INTO public.check_audit_log (check_id, event_type, event_description, event_data, tenant_id)
  VALUES (e.check_id, 'endorsement_' || v_event, v_text, v_data, e.tenant_id);

  IF e.reminder_count >= 5 THEN
    v_text := e.payee_name || ' has not signed after 5 emails; automatic reminders stop here. Follow up by phone or resend.';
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
  'SQL 193, SQL 206: the reminder job records one reminder (auto_reminder_sent or auto_reminder_failed, and escalation_needed after the 5th email) in endorsement_audit_log and check_audit_log. checksops only.';
