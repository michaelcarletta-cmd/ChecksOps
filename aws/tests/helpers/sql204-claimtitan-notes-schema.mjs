/**
 * Schema the SQL 204 tests add to the release fixture (helpers/release-sql-pg.mjs), run as the superuser before the
 * fixture hands every public relation and function to checksops_admin:
 *
 *   - SQL 90's membership helpers (aws_can_write_tenant, verbatim, from helpers/sql145-collection-leg-schema.mjs);
 *   - the check_intake_items columns SQL 204 reads (carrier_name, check_number, amount numeric(12,2), issue_date date)
 *     and check_stage as an enum, as production has it;
 *   - the claims claim_number column SQL 202 reads;
 *   - SQL 202's reviewed file itself (aws/workflows/sql/202_claimtitan_connections.sql), applied in both environments on
 *     2026-12-19: SQL 204's prerequisites are its tables.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { SQL90_WRITE_HELPERS } from './sql145-collection-leg-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const SQL202_TEXT = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/202_claimtitan_connections.sql'), 'utf8');

export const SQL204_CHECK_COLUMNS = `
DO $t$ BEGIN
  CREATE TYPE public.check_stage AS ENUM ('review', 'received', 'deposited', 'funds_released');
EXCEPTION WHEN duplicate_object THEN NULL; END $t$;
ALTER TABLE public.check_intake_items
  ADD COLUMN IF NOT EXISTS check_stage public.check_stage NOT NULL DEFAULT 'review',
  ADD COLUMN IF NOT EXISTS carrier_name text,
  ADD COLUMN IF NOT EXISTS check_number text,
  ADD COLUMN IF NOT EXISTS amount numeric(12,2),
  ADD COLUMN IF NOT EXISTS issue_date date;
ALTER TABLE public.claims ADD COLUMN IF NOT EXISTS claim_number text;`;

/** The schema, in order: SQL 90's helpers, the columns, then SQL 202. */
export const SQL204_SCHEMA = Object.freeze([SQL90_WRITE_HELPERS, SQL204_CHECK_COLUMNS, SQL202_TEXT]);
