#!/usr/bin/env node
/**
 * Official production entry for SQL 197 (aws/workflows/sql/197_auto_payout_deposit_age_fallback.sql): automatic payout
 * after 4 business days when the deposit never shows as cleared. SQL 196's
 * public.aws_auto_payouts_claim(timestamptz, integer, uuid[]) replaced in place (same signature, result, attributes and
 * grant): it also takes an armed check whose own company's deposit Check Alt accepted at least 4 business days (Monday
 * to Friday, UTC dates, no holidays) before the run, when no deposit of the check came back returned or rejected.
 * Predecessor and supersedes SQL 196. 2026-12-17: the owner chose "Automatic after X days", with X "4 business days";
 * see ops/production-sql-197-apply.md.
 *
 *   --inspect                 read-only (BEGIN READ ONLY ... ROLLBACK): catalog state, the
 *                             fingerprint, prerequisites and preconditions; reads no table rows
 *   --apply --input <file>    receipt-gated apply (see lib/release-sql-production-cli.mjs and
 *                             ops/production-sql-197-apply.md)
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
    { key: 'sql197', scriptUrl: import.meta.url, enforceScriptGuard },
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
