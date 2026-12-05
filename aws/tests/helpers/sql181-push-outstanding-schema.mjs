/**
 * The columns and tables SQL 181 (aws/workflows/sql/181_push_outstanding_reminders.sql) reads beyond SQL 176's and SQL
 * 180's fixtures (helpers/sql176-push-schema.mjs, helpers/sql180-push-names-schema.mjs): the company type (SQL 175's
 * column), the claim number, the check's created_at and the claim settlements, with row level security on as in
 * production. Run as the superuser before ownership (releaseFixture({ extra: [SQL176_SCHEMA, SQL180_SCHEMA,
 * SQL181_SCHEMA] })); SQL 171, SQL 176 and SQL 180 come from their own files (applySql171, applySql176, applySql180).
 * Used by aws/tests/release-sql181-executor.test.mjs.
 */
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './release-sql-pg.mjs';

export const SQL180_FILE = path.join(REPO_ROOT, 'aws/workflows/sql/180_push_notification_names.sql');

export const SQL181_SCHEMA = `
ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS company_type text NOT NULL DEFAULT 'contractor'
  CHECK (company_type IN ('contractor', 'public_adjuster'));
ALTER TABLE public.claims ADD COLUMN IF NOT EXISTS claim_number text;
ALTER TABLE public.check_intake_items ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT now();
CREATE TABLE public.claim_settlements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), claim_id uuid NOT NULL, created_at timestamptz DEFAULT now(),
  replacement_cost_value numeric NOT NULL DEFAULT 0, recoverable_depreciation numeric NOT NULL DEFAULT 0,
  non_recoverable_depreciation numeric NOT NULL DEFAULT 0, deductible numeric NOT NULL DEFAULT 0,
  other_structures_rcv numeric, other_structures_non_recoverable_depreciation numeric, other_structures_deductible numeric,
  pwi_rcv numeric, pwi_non_recoverable_depreciation numeric,
  personal_property_rcv numeric, personal_property_non_recoverable_depreciation numeric,
  ale_rcv numeric, ale_non_recoverable_depreciation numeric, supplement_expected numeric);
ALTER TABLE public.claim_settlements ENABLE ROW LEVEL SECURITY;`;

/** SQL 180's file, run as checksops_admin (SQL 181's predecessor: aws_push_short_name, aws_push_insured_from_payee_line). */
export async function applySql180(connectAs) {
  const owner = await connectAs('checksops_admin');
  try {
    await owner.query(fs.readFileSync(SQL180_FILE, 'utf8'));
  } finally {
    await owner.end();
  }
}
