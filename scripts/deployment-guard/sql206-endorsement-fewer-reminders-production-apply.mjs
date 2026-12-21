#!/usr/bin/env node
/**
 * Official production entry for SQL 206 (aws/workflows/sql/206_endorsement_fewer_reminders.sql): fewer automatic endorsement
 * reminders. SQL 194's public.aws_endorsement_reminders_claim(timestamptz, integer) and SQL 193's
 * public.aws_endorsement_reminder_finish(uuid, boolean, text) replaced in place (same signature, result, attributes and
 * grant): reminders on days 1, 3, 7 and 14 after the request instead of every day up to 30 emails, then
 * escalation_needed. Predecessors and supersedes SQL 194 and SQL 193. Owner 2026-12-21: "send fewer reminders"; see
 * ops/production-sql-206-apply.md.
 *
 *   --inspect                 read-only (BEGIN READ ONLY ... ROLLBACK): catalog state, the
 *                             fingerprint, prerequisites and preconditions; reads no table rows
 *   --apply --input <file>    receipt-gated apply (see lib/release-sql-production-cli.mjs and
 *                             ops/production-sql-206-apply.md)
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
    { key: 'sql206', scriptUrl: import.meta.url, enforceScriptGuard },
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
