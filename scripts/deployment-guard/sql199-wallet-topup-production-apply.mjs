#!/usr/bin/env node
/**
 * Official production entry for SQL 199 (aws/workflows/sql/199_wallet_topup.sql): the wallet top-up robots, the
 * database side. The tables tenant_wallet_topup and wallet_topup_pulls, public.aws_set_wallet_topup(uuid, text, boolean,
 * uuid), the job's aws_wallet_topup_claim / aws_wallet_topup_finish / aws_wallet_topup_open_pulls, and SQL 197's
 * public.aws_auto_payouts_claim(timestamptz, integer, uuid[]) replaced in place so that a check whose early pull has
 * not landed waits. Predecessors SQL 97, SQL 106 and SQL 197. Owner 2026-12-17: "add pull early to part 2" and
 * "Build Part 2"; see ops/production-sql-199-apply.md.
 *
 *   --inspect                 read-only (BEGIN READ ONLY ... ROLLBACK): catalog state, the
 *                             fingerprint, prerequisites and preconditions; reads no table rows
 *   --apply --input <file>    receipt-gated apply (see lib/release-sql-production-cli.mjs and
 *                             ops/production-sql-199-apply.md)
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
    { key: 'sql199', scriptUrl: import.meta.url, enforceScriptGuard },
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
