#!/usr/bin/env node
/**
 * Official production entry for SQL 198 (aws/workflows/sql/198_standard_send_fee.sql): a Standard send has its own
 * $0.50 fee. SQL 120's public.aws_send_speed_fee_type(text) and public.aws_send_speed_fee_cents(uuid, text) replaced in
 * place ('standard' becomes moov_standard at a flat 50 cents; next-day and same-day unchanged) and
 * tenant_maintenance_payments standard_count / standard_usage_cents. Predecessor SQL 120. Owner 2026-12-17:
 * "$1.00 / $0.75 / $0.50" and "Add the database change (Recommended)"; see ops/production-sql-198-apply.md.
 *
 *   --inspect                 read-only (BEGIN READ ONLY ... ROLLBACK): catalog state, the
 *                             fingerprint, prerequisites and preconditions; reads no table rows
 *   --apply --input <file>    receipt-gated apply (see lib/release-sql-production-cli.mjs and
 *                             ops/production-sql-198-apply.md)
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
    { key: 'sql198', scriptUrl: import.meta.url, enforceScriptGuard },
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
