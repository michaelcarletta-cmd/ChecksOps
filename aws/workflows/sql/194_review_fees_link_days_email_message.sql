-- SQL 194: stakeholder fees, per-check signing-link days and an editable endorsement email message. AWS only: nothing
-- under supabase/migrations changes.
--
-- Why (owner 2026-12-14): in review, "Add stakeholders in this stage. Add the % or flat fee that stakeholder would
-- receive here", "Add email for payees", "Edit expiration days here"; while endorsing, "Emails automatically send every
-- 24 hours. IF an email needs to be edited, the users can edit them and resend sooner than 24 hours". The owner chose:
-- a stakeholder's fee pre-fills its payout at disbursement (still editable there), and an edited email message is kept
-- on the endorsement and used both for a manual resend and for the daily reminders (SQL 193).
--
-- Adds (ADD COLUMN IF NOT EXISTS, all nullable, no default, so every existing row keeps behaving as today):
--   check_stakeholders.fee_type      text, 'percent' or 'flat'
--   check_stakeholders.fee_percent   numeric(7,4), 0-100, set only with fee_type 'percent'
--   check_stakeholders.fee_amount    numeric(12,2), 0 or more, set only with fee_type 'flat'
--     (table constraint check_stakeholders_fee_consistent: no type and no values, or exactly the value its type names)
--   check_intake_items.endorsement_link_days  integer, 1-365; null means the 30 days used today
--   check_endorsements.email_message          text, at most 2000 characters; null means the standard email
--
-- Grants (column UPDATE, to checksops and authenticated, as SQL 33 grants the columns next to them):
--   check_stakeholders (fee_type, fee_percent, fee_amount); check_intake_items (endorsement_link_days);
--   check_endorsements (email_message). check_stakeholders had no UPDATE grant (SQL 77: links were only added or
--   removed); the new grant covers the fee columns only, so a link's check, account and tenant still cannot change
--   (updated_at is set by its trigger, which needs no column grant).
--   INSERT on check_stakeholders is already table-wide (SQL 77), so a link can be created with its fee.
-- Policy: aws_member_update_check_stakeholders lets a member update its own tenant's links (the same rows SQL 79 lets
--   it delete). aws_write_check_stakeholders (FOR ALL, aws_can_write_tenant) already covers admins and staff.
--
-- Functions (SECURITY DEFINER, row security off, EXECUTE for checksops and the owner only, as SQL 193's):
--   public.aws_endorsement_reminders_claim(timestamptz, integer)  SQL 193's, replaced in place (same identity and
--     result): each reminder now keeps the link working for the check's endorsement_link_days (else 30) instead of a
--     fixed 30 days. Everything else is SQL 193's.
--   public.aws_endorsement_reminder_messages(uuid[])  new: for the endorsements the job just took, the message the
--     company wrote (email_message, blank as null), so a daily reminder carries the same words as the last manual send.
--     The claim's result is not changed: a new output column would need DROP FUNCTION, and the job deployed today names
--     the claim's columns.
-- The due rule (sent, unsigned, 20+ hours since the last email, fewer than 30) is unchanged; a manual resend stamps
-- last_reminder_at, so the next daily reminder comes 20+ hours after it.
--
-- Refuses (55000):
--   sql194_prerequisite_missing  a table or column this file reads or writes is missing, or SQL 193's claim function.
-- Idempotent: ADD COLUMN IF NOT EXISTS; the constraint and the policy are created only when missing; GRANT repeats;
-- CREATE OR REPLACE FUNCTION.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.

DO $sql194_prerequisites$
DECLARE
  v_missing text[] := ARRAY[]::text[];
  r record;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('check_stakeholders', 'id'), ('check_stakeholders', 'tenant_id'),
      ('check_intake_items', 'id'), ('check_intake_items', 'tenant_id'), ('check_intake_items', 'status'),
      ('check_intake_items', 'deposited_at'), ('check_intake_items', 'check_number'),
      ('check_intake_items', 'carrier_name'), ('check_intake_items', 'amount'),
      ('check_endorsements', 'id'), ('check_endorsements', 'check_id'), ('check_endorsements', 'tenant_id'),
      ('check_endorsements', 'payee_name'), ('check_endorsements', 'payee_type'), ('check_endorsements', 'status'),
      ('check_endorsements', 'signed_at'), ('check_endorsements', 'request_sent_at'),
      ('check_endorsements', 'last_reminder_at'), ('check_endorsements', 'reminder_count'),
      ('check_endorsements', 'token'), ('check_endorsements', 'token_expires_at'),
      ('check_endorsements', 'contact_email'), ('check_endorsements', 'updated_at'),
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
    v_missing := array_append(v_missing, 'function aws_endorsement_reminders_claim(timestamptz, integer) (SQL 193)');
  END IF;
  IF to_regrole('checksops') IS NULL OR to_regrole('authenticated') IS NULL THEN
    v_missing := array_append(v_missing, 'role checksops or authenticated');
  END IF;

  IF cardinality(v_missing) > 0 THEN
    RAISE EXCEPTION 'sql194_prerequisite_missing: %', array_to_string(v_missing, ', ') USING ERRCODE = '55000';
  END IF;
END
$sql194_prerequisites$;

-- 1) Stakeholder fees.
ALTER TABLE public.check_stakeholders
  ADD COLUMN IF NOT EXISTS fee_type text CONSTRAINT check_stakeholders_fee_type_check
    CHECK (fee_type IN ('percent', 'flat')),
  ADD COLUMN IF NOT EXISTS fee_percent numeric(7,4) CONSTRAINT check_stakeholders_fee_percent_check
    CHECK (fee_percent >= 0 AND fee_percent <= 100),
  ADD COLUMN IF NOT EXISTS fee_amount numeric(12,2) CONSTRAINT check_stakeholders_fee_amount_check
    CHECK (fee_amount >= 0);

DO $sql194_fee_consistent$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'public.check_stakeholders'::regclass AND conname = 'check_stakeholders_fee_consistent'
  ) THEN
    -- A CASE, never NULL: a CHECK that evaluates to NULL passes, so OR-ed comparisons on a null fee_type would let a
    -- value through with no type.
    ALTER TABLE public.check_stakeholders ADD CONSTRAINT check_stakeholders_fee_consistent CHECK (
      CASE fee_type
        WHEN 'percent' THEN fee_percent IS NOT NULL AND fee_amount IS NULL
        WHEN 'flat' THEN fee_amount IS NOT NULL AND fee_percent IS NULL
        ELSE fee_type IS NULL AND fee_percent IS NULL AND fee_amount IS NULL
      END
    );
  END IF;
END
$sql194_fee_consistent$;

GRANT UPDATE (fee_type, fee_percent, fee_amount) ON TABLE public.check_stakeholders TO checksops, authenticated;

DO $sql194_member_update$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_policies
     WHERE schemaname = 'public' AND tablename = 'check_stakeholders'
       AND policyname = 'aws_member_update_check_stakeholders'
  ) THEN
    CREATE POLICY aws_member_update_check_stakeholders ON public.check_stakeholders
      FOR UPDATE TO authenticated
      USING (public.aws_is_authenticated() AND tenant_id IN (SELECT public.aws_user_tenant_ids()))
      WITH CHECK (public.aws_is_authenticated() AND tenant_id IN (SELECT public.aws_user_tenant_ids()));
  END IF;
END
$sql194_member_update$;

-- 2) Per-check signing-link days.
ALTER TABLE public.check_intake_items
  ADD COLUMN IF NOT EXISTS endorsement_link_days integer CONSTRAINT check_intake_items_endorsement_link_days_check
    CHECK (endorsement_link_days BETWEEN 1 AND 365);
GRANT UPDATE (endorsement_link_days) ON TABLE public.check_intake_items TO checksops, authenticated;

-- 3) The endorsement's edited email message.
ALTER TABLE public.check_endorsements
  ADD COLUMN IF NOT EXISTS email_message text CONSTRAINT check_endorsements_email_message_check
    CHECK (char_length(email_message) <= 2000);
GRANT UPDATE (email_message) ON TABLE public.check_endorsements TO checksops, authenticated;

-- 4) The daily reminder claim (SQL 193), replaced in place: the link is kept working the check's days, else 30.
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
  'SQL 193, SQL 194: the daily reminder job takes up to _limit (1-200) sent, unsigned, non-mortgage endorsements with an email whose last email is 20+ hours old, fewer than 30 emails sent and a check still waiting; stamps each (last_reminder_at, reminder_count, link kept the check''s endorsement_link_days, else 30, more days) before the email goes out, and returns the company''s email branding. checksops only.';

-- 5) The message the company wrote for each endorsement the job took.
CREATE OR REPLACE FUNCTION public.aws_endorsement_reminder_messages(_endorsement_ids uuid[])
RETURNS TABLE (endorsement_id uuid, email_message text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
  SELECT e.id, NULLIF(btrim(e.email_message), '')
    FROM public.check_endorsements e
   WHERE e.id = ANY (COALESCE(_endorsement_ids, ARRAY[]::uuid[]))
     AND NULLIF(btrim(e.email_message), '') IS NOT NULL
$$;
REVOKE ALL ON FUNCTION public.aws_endorsement_reminder_messages(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.aws_endorsement_reminder_messages(uuid[]) TO checksops;
COMMENT ON FUNCTION public.aws_endorsement_reminder_messages(uuid[]) IS
  'SQL 194: for the given endorsements, the message the company wrote (check_endorsements.email_message), only those with one. The daily reminder job reads it after aws_endorsement_reminders_claim. checksops only.';
