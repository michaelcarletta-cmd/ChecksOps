/**
 * Schema the SQL 207 tests add to the release fixture (helpers/release-sql-pg.mjs), run as the superuser before the
 * fixture hands every public relation and function to checksops_admin:
 *
 *   - SQL 205's test schema (helpers/sql205-claimtitan-refresh-schema.mjs): SQL 90's membership helpers, claims'
 *     claim_number and created_at, row level security on claims and check_intake_items with no policy for checksops,
 *     and SQL 202's reviewed file itself (its tables are SQL 207's prerequisites);
 *   - the claims columns SQL 207 writes, with the types the database copied from Supabase has them
 *     (supabase/migrations: the original claims table for policyholder_name, policyholder_address, loss_date, loss_type,
 *     loss_description and insurance_company; 20251202121556 for is_closed; 20260221033319 for state_code);
 *   - the status triggers production has on claims, in their Supabase shape (20260613110457, 20260421151137): SQL 207
 *     must never fire them, so the tests watch the columns they set.
 */
import { SQL205_SCHEMA } from './sql205-claimtitan-refresh-schema.mjs';

export const SQL207_CLAIM_COLUMNS = `
ALTER TABLE public.claims
  ADD COLUMN IF NOT EXISTS policyholder_name text,
  ADD COLUMN IF NOT EXISTS policyholder_address text,
  ADD COLUMN IF NOT EXISTS state_code text,
  ADD COLUMN IF NOT EXISTS insurance_company text,
  ADD COLUMN IF NOT EXISTS loss_date date,
  ADD COLUMN IF NOT EXISTS loss_type text,
  ADD COLUMN IF NOT EXISTS loss_description text,
  ADD COLUMN IF NOT EXISTS is_closed boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS status text DEFAULT 'open',
  ADD COLUMN IF NOT EXISTS retention_purge_after timestamptz,
  ADD COLUMN IF NOT EXISTS last_activity_at timestamptz,
  ADD COLUMN IF NOT EXISTS status_trigger_runs integer NOT NULL DEFAULT 0;`;

/** Stand-ins for production's claims status triggers: each counts the times it acted. */
export const SQL207_STATUS_TRIGGERS = `
CREATE FUNCTION public.sql207_test_status_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    NEW.status_trigger_runs := OLD.status_trigger_runs + 1;
    NEW.last_activity_at := now();
    NEW.retention_purge_after := now() + interval '7 years';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER sql207_test_status_change BEFORE UPDATE OF status ON public.claims
  FOR EACH ROW EXECUTE FUNCTION public.sql207_test_status_trigger();`;

/** The schema, in order: SQL 205's test schema, then the columns and the status trigger. */
export const SQL207_SCHEMA = Object.freeze([...SQL205_SCHEMA, SQL207_CLAIM_COLUMNS, SQL207_STATUS_TRIGGERS]);
