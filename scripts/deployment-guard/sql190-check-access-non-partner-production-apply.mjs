#!/usr/bin/env node
/**
 * Official production entry for SQL 190 (aws/workflows/sql/190_check_access_non_partner.sql): the check read rule without the
 * shared-check partner branch. One new SECURITY DEFINER function, public.aws_can_access_check_non_partner(uuid) (sql,
 * STABLE, search_path = public, row_security = off, RETURNS boolean): the ELSE branch of the live
 * public.aws_can_access_check (aws/rls 34), word for word, EXECUTE checksops, authenticated and the owner.
 * public.aws_can_access_check answers the same before and after; no table, column, policy, grant or row change. No
 * predecessor. SQL 189 needs the function, so SQL 190 goes before SQL 189. Owner 2026-12-09: "Start SQL 190 (a new
 * migration PR that adds public.aws_can_access_check_non_partner(uuid); nothing applied"; see
 * ops/production-sql-190-apply.md.
 *
 *   --inspect                 read-only (BEGIN READ ONLY ... ROLLBACK): catalog state, the
 *                             fingerprint, prerequisites and preconditions; reads no table rows
 *   --apply --input <file>    receipt-gated apply (see lib/release-sql-production-cli.mjs and
 *                             ops/production-sql-190-apply.md)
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
    { key: 'sql190', scriptUrl: import.meta.url, enforceScriptGuard },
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
