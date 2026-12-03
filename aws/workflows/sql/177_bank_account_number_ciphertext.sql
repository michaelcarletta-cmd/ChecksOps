-- SQL 177: the full bank account and routing numbers of a Moov bank, kept encrypted, so the platform owner can fill in
-- the Check Alt form. AWS only: nothing under supabase/migrations changes.
--
-- Why (owner 2026-12-03): "I send a form directly to check alt which is why i need to see the EIN, account and routing
-- number. I cant view it in Moov so i need to be able to see it from platform admin compliance and docs for the
-- tenant". Moov keeps the full numbers but returns only the last four of the account number once a bank is added, and
-- ChecksOps today keeps only last_four and routing_last_four (SQL 91). So the full numbers have to be kept when they
-- are entered, encrypted as the EIN already is (moov_onboarding_profiles.ein_ciphertext, SQL 91): KMS Encrypt with the
-- onboarding PII key (MOOV_ONBOARDING_PII_KMS_KEY_ARN), bound to the tenant and field through the KMS encryption
-- context, stored as 'kms:v1:<base64>'. The database never sees a plaintext number; Nacha's rule that a stored account
-- number be unreadable is met by the KMS encryption.
-- This file is only where the database keeps the ciphertext. Writing it when a bank is added, the platform owner's
-- audited, code-protected reveal on Compliance & Docs, and the screen are later, separate steps.
--
-- What this file does:
-- 1) public.payment_provider_methods gains two nullable text columns, account_number_ciphertext and
--    routing_number_ciphertext. Every existing row reads NULL for both (only the last four were ever kept).
-- 2) The CHECKs payment_provider_methods_account_number_ciphertext_check and
--    payment_provider_methods_routing_number_ciphertext_check: each column is NULL or starts with 'kms:v1:', the same
--    rule as moov_onboarding_profiles_ein_ciphertext_check (SQL 91), so a plaintext number cannot be stored.
--
-- Who can write and read them: no grant or policy changes. SQL 105's table grants (SELECT, INSERT, UPDATE to checksops
-- and authenticated) cover new columns, and SQL 91's policies (aws_onboarding_insert/update_payment_provider_methods,
-- public.aws_moov_onboarding_writer(tenant_id)) stay the authorization boundary for writes. A reader of the row sees
-- ciphertext only: decrypting needs the KMS key, which only the API's role holds, and the tenant and field it was
-- encrypted for.
--
-- Not changed: no other table, column, constraint, index, trigger, function, policy, RLS setting or grant; no row is
-- written.
--
-- Refuses (55000):
--   sql177_prerequisite_missing   public.payment_provider_methods, its routing_last_four column (SQL 91), or the role
--                                 checksops or authenticated is missing;
--   sql177_unexpected_column      account_number_ciphertext or routing_number_ciphertext already exists other than as
--                                 a nullable text column with no default.
-- Idempotent: ADD COLUMN IF NOT EXISTS, each CHECK added only when absent.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.

DO $sql177_prerequisites$
DECLARE
  v_missing text[] := ARRAY[]::text[];
BEGIN
  IF to_regclass('public.payment_provider_methods') IS NULL THEN
    v_missing := array_append(v_missing, 'public.payment_provider_methods');
  ELSIF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute a
     WHERE a.attrelid = 'public.payment_provider_methods'::regclass AND a.attname = 'routing_last_four'
       AND NOT a.attisdropped) THEN
    v_missing := array_append(v_missing, 'public.payment_provider_methods.routing_last_four (SQL 91)');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = 'checksops') THEN v_missing := array_append(v_missing, 'role checksops'); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = 'authenticated') THEN v_missing := array_append(v_missing, 'role authenticated'); END IF;
  IF cardinality(v_missing) > 0 THEN
    RAISE EXCEPTION 'sql177_prerequisite_missing: %', array_to_string(v_missing, ', ')
      USING ERRCODE = '55000';
  END IF;
END
$sql177_prerequisites$;

-- 1) the two ciphertext columns -------------------------------------------------------------------------------------
ALTER TABLE public.payment_provider_methods
  ADD COLUMN IF NOT EXISTS account_number_ciphertext text;
ALTER TABLE public.payment_provider_methods
  ADD COLUMN IF NOT EXISTS routing_number_ciphertext text;

-- 2) only ciphertext: NULL or 'kms:v1:...' ------------------------------------------------------------------------------
DO $sql177_ciphertext_checks$
DECLARE
  v_column text;
BEGIN
  -- A column of either name from anywhere else is not this file's: nullable text, no default.
  FOREACH v_column IN ARRAY ARRAY['account_number_ciphertext', 'routing_number_ciphertext'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = 'public.payment_provider_methods'::regclass AND a.attname = v_column AND NOT a.attisdropped
         AND a.atttypid = 'text'::regtype AND NOT a.attnotnull AND NOT a.atthasdef) THEN
      RAISE EXCEPTION 'sql177_unexpected_column: public.payment_provider_methods.% is not a nullable text column with no default', v_column
        USING ERRCODE = '55000';
    END IF;
  END LOOP;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'public.payment_provider_methods'::regclass
       AND conname = 'payment_provider_methods_account_number_ciphertext_check') THEN
    ALTER TABLE public.payment_provider_methods ADD CONSTRAINT payment_provider_methods_account_number_ciphertext_check
      CHECK (account_number_ciphertext IS NULL OR account_number_ciphertext LIKE 'kms:v1:%');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'public.payment_provider_methods'::regclass
       AND conname = 'payment_provider_methods_routing_number_ciphertext_check') THEN
    ALTER TABLE public.payment_provider_methods ADD CONSTRAINT payment_provider_methods_routing_number_ciphertext_check
      CHECK (routing_number_ciphertext IS NULL OR routing_number_ciphertext LIKE 'kms:v1:%');
  END IF;
END
$sql177_ciphertext_checks$;

COMMENT ON COLUMN public.payment_provider_methods.account_number_ciphertext IS
  'SQL 177: the full bank account number, KMS-encrypted (kms:v1:, onboarding PII key, bound to tenant and field). Read only through the API''s audited platform-owner reveal; never plaintext.';
COMMENT ON COLUMN public.payment_provider_methods.routing_number_ciphertext IS
  'SQL 177: the full bank routing number, KMS-encrypted (kms:v1:, onboarding PII key, bound to tenant and field). Read only through the API''s audited platform-owner reveal; never plaintext.';
