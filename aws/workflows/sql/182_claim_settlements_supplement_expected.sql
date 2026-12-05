-- SQL 182: public.claim_settlements.supplement_expected, the supplement total a claim still expects. AWS only: nothing
-- under supabase/migrations changes.
--
-- Why (owner 2026-12-05, "Option 1"): SQL 181's staging read-live (guarded-staging-sql-executor run 47529251184)
-- reported prerequisites_missing "column public.claim_settlements.supplement_expected". The column was only ever added
-- by supabase/migrations/20260607000000_claim_check_tracking.sql (DECIMAL(12,2) NOT NULL DEFAULT 0); no AWS migration
-- created it, so the AWS staging database never had it. The website already reads it (src/lib/claimLedgerTotals.ts,
-- ClaimLedgerCard, ClaimFundsSummary, ProjectPlanCard: expected = RCV - non-recoverable depreciation + supplement
-- expected) and treats a missing value as 0. SQL 181's outstanding reminder reads the same figure. This file adds the
-- column exactly as the Supabase migration defined it, so both read the same expected total. It must be applied before
-- SQL 181 in each environment: SQL 181 refuses without it (sql181_prerequisite_missing).
--
-- What this file does:
-- 1) public.claim_settlements gains supplement_expected numeric(12,2) NOT NULL DEFAULT 0. Every existing row reads 0,
--    which is what the website already assumes for the missing column, so no figure changes.
--
-- Who can write and read it: no grant or policy changes. Nothing writes the column today: the settlement writer
-- (aws/functions/api/write-claim-settlement.mjs, SETTLEMENT_BREAKDOWN_COLUMNS) and SQL 53's
-- save_claim_settlement_breakdown name only the category amounts, so no column INSERT or UPDATE grant is added.
-- Readers reach it as they reach the table's other columns: a table-level SELECT covers a new column. A role that reads
-- claim_settlements through column-level SELECT grants only would not see the new column, and a SELECT * by such a
-- role would start failing, so the file refuses in that case (sql182_column_level_select) rather than guess a grant;
-- the inspect reports it beforehand as the count claim_settlements_column_only_select_roles.
--
-- Not changed: no other table, column, constraint, index, trigger, function, policy, RLS setting or grant; no row is
-- written (the column default fills every existing row).
--
-- Refuses (55000):
--   sql182_prerequisite_missing   public.claim_settlements or its claim_id column is missing;
--   sql182_unexpected_column      public.claim_settlements.supplement_expected already exists other than as
--                                 numeric(12,2) NOT NULL DEFAULT 0;
--   sql182_column_level_select    the role checksops or authenticated reads public.claim_settlements through
--                                 column-level SELECT grants without a table-level SELECT.
-- Idempotent: ADD COLUMN IF NOT EXISTS; a column already as this file creates it is left as it is.
--
-- Transactions: like main's other aws/workflows/sql files this has no BEGIN/COMMIT; the guarded SQL executor runs it
-- inside one transaction.
--
-- NOT APPLIED. Apply only through the guarded SQL path (AGENTS.md) after a read-only inspect, staging first.

DO $sql182_prerequisites$
DECLARE
  v_missing text[] := ARRAY[]::text[];
BEGIN
  IF to_regclass('public.claim_settlements') IS NULL THEN
    v_missing := array_append(v_missing, 'public.claim_settlements');
  ELSIF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute a
     WHERE a.attrelid = 'public.claim_settlements'::regclass AND a.attname = 'claim_id' AND NOT a.attisdropped) THEN
    v_missing := array_append(v_missing, 'public.claim_settlements.claim_id');
  END IF;
  IF cardinality(v_missing) > 0 THEN
    RAISE EXCEPTION 'sql182_prerequisite_missing: %', array_to_string(v_missing, ', ')
      USING ERRCODE = '55000';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles r
     WHERE r.rolname IN ('checksops', 'authenticated')
       AND NOT pg_catalog.has_table_privilege(r.oid, 'public.claim_settlements'::regclass, 'SELECT')
       AND pg_catalog.has_any_column_privilege(r.oid, 'public.claim_settlements'::regclass, 'SELECT')) THEN
    RAISE EXCEPTION 'sql182_column_level_select: checksops or authenticated reads public.claim_settlements through column grants only'
      USING ERRCODE = '55000';
  END IF;
END
$sql182_prerequisites$;

-- 1) the column, as supabase/migrations/20260607000000_claim_check_tracking.sql defined it ---------------------------
ALTER TABLE public.claim_settlements
  ADD COLUMN IF NOT EXISTS supplement_expected numeric(12,2) NOT NULL DEFAULT 0;

DO $sql182_column_check$
BEGIN
  -- A column of this name from anywhere else is not this file's: numeric(12,2) NOT NULL DEFAULT 0.
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_attribute a
      JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE a.attrelid = 'public.claim_settlements'::regclass AND a.attname = 'supplement_expected' AND NOT a.attisdropped
       AND pg_catalog.format_type(a.atttypid, a.atttypmod) = 'numeric(12,2)' AND a.attnotnull
       AND pg_catalog.pg_get_expr(d.adbin, d.adrelid) = '0') THEN
    RAISE EXCEPTION 'sql182_unexpected_column: public.claim_settlements.supplement_expected is not numeric(12,2) NOT NULL DEFAULT 0'
      USING ERRCODE = '55000';
  END IF;
END
$sql182_column_check$;
