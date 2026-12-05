/**
 * The columns and tables SQL 180 (aws/workflows/sql/180_push_notification_names.sql) reads beyond SQL 176's fixture
 * (helpers/sql176-push-schema.mjs): the customer's name sources and the invoices, with row level security on as in
 * production. Run as the superuser before ownership (releaseFixture({ extra: [SQL176_SCHEMA, SQL180_SCHEMA] })); SQL
 * 171 and SQL 176 come from their own files (applySql171, applySql176). Shared by
 * aws/tests/sql180-push-notification-names-pg.test.mjs and aws/tests/release-sql180-executor.test.mjs.
 */
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './release-sql-pg.mjs';

export const SQL176_FILE = path.join(REPO_ROOT, 'aws/workflows/sql/176_push_notification_outbox.sql');

export const SQL180_SCHEMA = `
ALTER TABLE public.claims ADD COLUMN IF NOT EXISTS policyholder_name text;
ALTER TABLE public.check_intake_items ADD COLUMN IF NOT EXISTS payee_line text;
CREATE TABLE IF NOT EXISTS public.check_payees (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_id uuid NOT NULL, payee_name text NOT NULL, payee_type text);
CREATE TABLE public.moov_invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, customer_name text, invoice_number text,
  total_amount numeric(12,2), paid_amount numeric(12,2), status text NOT NULL DEFAULT 'draft');
ALTER TABLE public.check_payees ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.moov_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.claims ENABLE ROW LEVEL SECURITY;`;

/** SQL 176's file, run as checksops_admin (SQL 180's predecessor: the outbox and the five functions SQL 180 replaces). */
export async function applySql176(connectAs) {
  const owner = await connectAs('checksops_admin');
  try {
    await owner.query(fs.readFileSync(SQL176_FILE, 'utf8'));
  } finally {
    await owner.end();
  }
}
