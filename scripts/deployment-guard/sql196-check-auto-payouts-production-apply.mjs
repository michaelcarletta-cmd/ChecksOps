#!/usr/bin/env node
/**
 * Official production entry for SQL 196 (aws/workflows/sql/196_check_auto_payouts.sql): automatic stakeholder payouts
 * for one check, the database side. One new table (public.check_auto_payouts: row security on, SELECT only for
 * checksops and authenticated) and five new SECURITY DEFINER functions (row security off):
 * public.aws_check_auto_payout_shares(uuid), public.aws_set_check_auto_payout(uuid, boolean, uuid),
 * public.aws_check_auto_payout(uuid), public.aws_auto_payouts_claim(timestamptz, integer, uuid[]) and
 * public.aws_auto_payout_finish(uuid, text, text). Predecessors SQL 97 and SQL 106. 2026-12-15: once a check's deposit
 * has cleared, a scheduled job with no signed-in user sends each stakeholder the share set on the check; see
 * ops/production-sql-196-apply.md.
 *
 *   --inspect                 read-only (BEGIN READ ONLY ... ROLLBACK): catalog state, the
 *                             fingerprint, prerequisites and preconditions; reads no table rows
 *   --apply --input <file>    receipt-gated apply (see lib/release-sql-production-cli.mjs and
 *                             ops/production-sql-196-apply.md)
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
    { key: 'sql196', scriptUrl: import.meta.url, enforceScriptGuard },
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
