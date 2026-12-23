/**
 * Schema the SQL 209 release tests add to the release fixture (helpers/release-sql-pg.mjs), run as the superuser before
 * the fixture hands every public relation and function to checksops_admin: the check_intake_items columns SQL 187 and SQL
 * 209 read, SQL 90's platform owner check, SQL 187's reviewed file itself (its tables, functions and trigger are SQL
 * 209's prerequisites), and default privileges that grant new tables to checksops and authenticated and new functions to
 * authenticated (the case that rolled SQL 117 back in staging): SQL 209 must leave none of those grants on its objects.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SQL_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../workflows/sql');
const read = (name) => fs.readFileSync(path.join(SQL_DIR, name), 'utf8');

function slice(text, start, end) {
  const from = text.indexOf(start);
  const to = from < 0 ? -1 : text.indexOf(end, from + start.length);
  if (from < 0 || to <= from) throw new Error(`${start} not found`);
  return text.slice(from, to + end.length);
}

const COLUMNS = `
ALTER TABLE public.check_intake_items
  ADD COLUMN IF NOT EXISTS check_stage text NOT NULL DEFAULT 'review',
  ADD COLUMN IF NOT EXISTS ocr_status text DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS carrier_name text,
  ADD COLUMN IF NOT EXISTS check_number text,
  ADD COLUMN IF NOT EXISTS amount numeric(12,2),
  ADD COLUMN IF NOT EXISTS issue_date date,
  ADD COLUMN IF NOT EXISTS is_multi_payee boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS detected_claim_number text,
  ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT now();`;
const PLATFORM_OWNER_CHECK = slice(read('90_users_only_tenant_roles.sql'), 'CREATE OR REPLACE FUNCTION public.aws_is_platform_owner_user(_user_id uuid)', '$$;');
const DEFAULT_PRIVILEGES = `ALTER DEFAULT PRIVILEGES FOR ROLE checksops_admin IN SCHEMA public GRANT ALL ON TABLES TO checksops, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE checksops_admin IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO authenticated;`;

export const SQL209_SCHEMA = Object.freeze([COLUMNS, PLATFORM_OWNER_CHECK, read('187_partner_api_connections.sql'), DEFAULT_PRIVILEGES]);
