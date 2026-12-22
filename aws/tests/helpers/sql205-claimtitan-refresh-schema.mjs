/**
 * Schema the SQL 205 tests add to the release fixture (helpers/release-sql-pg.mjs), run as the superuser before the
 * fixture hands every public relation and function to checksops_admin:
 *
 *   - SQL 90's membership helpers (aws_can_write_tenant, verbatim, from helpers/sql145-collection-leg-schema.mjs), which
 *     SQL 202 calls;
 *   - the claims columns SQL 205 reads (claim_number, created_at), and row level security on claims and
 *     check_intake_items with no policy for checksops, as production has it for a caller with no app identity: the
 *     functions must read them as their owner;
 *   - SQL 202's reviewed file itself (aws/workflows/sql/202_claimtitan_connections.sql), applied in both environments on
 *     2026-12-19: SQL 205's prerequisites are its tables.
 */
import { SQL90_WRITE_HELPERS } from './sql145-collection-leg-schema.mjs';
import { SQL202_TEXT } from './sql204-claimtitan-notes-schema.mjs';

export const SQL205_CLAIM_COLUMNS = `
ALTER TABLE public.claims
  ADD COLUMN IF NOT EXISTS claim_number text,
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE public.claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.check_intake_items ENABLE ROW LEVEL SECURITY;`;

/** The schema, in order: SQL 90's helpers, the columns, then SQL 202. */
export const SQL205_SCHEMA = Object.freeze([SQL90_WRITE_HELPERS, SQL205_CLAIM_COLUMNS, SQL202_TEXT]);
