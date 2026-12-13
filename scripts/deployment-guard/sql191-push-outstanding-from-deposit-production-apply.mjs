#!/usr/bin/env node
/**
 * Official production entry for SQL 191 (aws/workflows/sql/191_push_outstanding_from_deposit.sql): the outstanding-funds
 * reminder counts its 30 days from the deposit. SQL 181's public.aws_push_outstanding_scan(timestamptz) replaced in place
 * (same signature, result, attributes, owner and owner-only grant): its clock is the claim's newest deposit
 * (check_intake_items.deposited_at, else deposit_items.cleared_at), a claim with no deposited check is not reminded, and a
 * claim reminded in the last 29 days is not reminded again. Predecessor and superseded SQL 181. Owner 2026-12-13: "For the
 * outstanding checks notifications for that 30 days of an outstanding check should not begin until after a check is
 * deposited. that is when the 30 days starts, not the date of issuance"; see ops/production-sql-191-apply.md.
 *
 *   --inspect                 read-only (BEGIN READ ONLY ... ROLLBACK): catalog state, the
 *                             fingerprint, prerequisites and preconditions; reads no table rows
 *   --apply --input <file>    receipt-gated apply (see lib/release-sql-production-cli.mjs and
 *                             ops/production-sql-191-apply.md)
 *
 * Credentials come only from the pinned production admin secret. Run only on a host with
 * private reachability into the production VPC; never from GitHub-hosted runners or Lambda.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoRootFrom } from './lib/paths.mjs';
import { runReleaseProductionTool } from './lib/release-sql-production-cli.mjs';
import { enforceScriptGuard } from './require-guard.mjs';

export async function main(argv = process.argv.slice(2), env = process.env, deps = {}) {
  return runReleaseProductionTool(
    { key: 'sql191', scriptUrl: import.meta.url, enforceScriptGuard },
    argv,
    env,
    { root: repoRootFrom(import.meta.url), ...deps },
  );
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  const code = await main();
  process.exitCode = typeof code === 'number' ? code : (code ? 0 : 1);
}
