#!/usr/bin/env node
/**
 * Official production entry for SQL 181 (aws/workflows/sql/181_push_outstanding_reminders.sql): outstanding-funds
 * reminders. One table, public.push_outstanding_runs (RLS on, no policy, no grant), three owner-only functions
 * (aws_push_claim_customer(uuid, uuid), aws_push_outstanding_scan(timestamptz), aws_push_outstanding_daily()) and SQL
 * 176's aws_push_outbox_claim(integer) replaced in place (SQL 176's body after one call to the daily gate; same result,
 * attributes and grant). Predecessors SQL 176 and SQL 180; superseded SQL 176. Owner 2026-12-05: "If there is a claim
 * check file that has outstanding money for more than 30 days, a notification should be sent to all users and partners
 * with the customer name and the subject line, advising there is outstanding funds for that claim"; see
 * ops/production-sql-181-apply.md.
 *
 *   --inspect                 read-only (BEGIN READ ONLY ... ROLLBACK): catalog state, the
 *                             fingerprint, prerequisites and preconditions; reads no table rows
 *   --apply --input <file>    receipt-gated apply (see lib/release-sql-production-cli.mjs and
 *                             ops/production-sql-181-apply.md)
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
    { key: 'sql181', scriptUrl: import.meta.url, enforceScriptGuard },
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
