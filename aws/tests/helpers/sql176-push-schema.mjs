/**
 * The tables and columns SQL 176 (aws/workflows/sql/176_push_notification_outbox.sql) reads that the release fixture
 * (helpers/release-sql-pg.mjs) lacks, trimmed to the columns the file's sql176_prerequisite_missing check names (types
 * as supabase/migrations created them: check_number text, amount numeric(12,2), amount_cents bigint). Every table has
 * row level security on, as in production, so the SECURITY DEFINER functions must reach them as their owner. Run as the
 * superuser before ownership (releaseFixture({ extra: [SQL176_SCHEMA] })); SQL 171's device_push_tokens comes from
 * SQL 171's own file (applySql171).
 */
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './release-sql-pg.mjs';

export const SQL171_FILE = path.join(REPO_ROOT, 'aws/workflows/sql/171_device_push_tokens.sql');

export const SQL176_SCHEMA = `
ALTER TABLE public.check_intake_items ADD COLUMN uploaded_by uuid, ADD COLUMN check_number text, ADD COLUMN amount numeric(12,2);
ALTER TABLE public.signature_requests ADD COLUMN created_by uuid, ADD COLUMN document_name text;
CREATE TABLE public.check_endorsements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_id uuid NOT NULL, tenant_id uuid, payee_name text NOT NULL,
  status text NOT NULL DEFAULT 'pending');
CREATE TABLE public.signature_signers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), signature_request_id uuid NOT NULL, signer_name text NOT NULL,
  status text NOT NULL DEFAULT 'pending');
CREATE TABLE public.payment_transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, destination_tenant_id uuid,
  status text NOT NULL DEFAULT 'draft', amount_cents bigint NOT NULL, check_id uuid, leg_role text,
  is_facilitator_fee boolean NOT NULL DEFAULT false);
CREATE TABLE public.check_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_id uuid NOT NULL, sender_id uuid NOT NULL,
  body text NOT NULL CHECK (length(trim(body)) > 0), is_deleted boolean NOT NULL DEFAULT false);
CREATE TABLE public.shared_check_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_id uuid NOT NULL, sender_user_id uuid NOT NULL,
  sender_tenant_id uuid, body text NOT NULL CHECK (length(trim(body)) > 0));
ALTER TABLE public.check_endorsements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.signature_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.signature_signers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.check_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shared_check_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shared_checks ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE ON public.check_endorsements, public.signature_signers, public.payment_transfers,
  public.check_messages, public.shared_check_messages TO checksops;`;

/** SQL 171's file, run as checksops_admin (the predecessor that creates device_push_tokens). */
export async function applySql171(connectAs) {
  const owner = await connectAs('checksops_admin');
  try {
    await owner.query(fs.readFileSync(SQL171_FILE, 'utf8'));
  } finally {
    await owner.end();
  }
}
