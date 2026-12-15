#!/usr/bin/env node
/**
 * Official production entry for SQL 195 (aws/workflows/sql/195_tenant_auto_deposit_optin.sql): a company's one-time
 * opt-in to automatic check deposits, the database side. Two new tables (public.tenant_auto_deposit_optins and the
 * append-only public.tenant_auto_deposit_optin_audit: row security on, SELECT only for checksops and authenticated), the
 * audit trigger, and three new SECURITY DEFINER functions (row security off):
 * public.aws_tenant_auto_deposit_optin_audit_row(), public.aws_set_tenant_auto_deposit_optin(uuid, boolean) and
 * public.aws_tenant_auto_deposit_optin(uuid). Predecessors SQL 97 and SQL 106. Owner 2026-12-15: a scheduled job with no
 * signed-in user submits check deposits for the companies that opted in; see ops/production-sql-195-apply.md.
 *
 *   --inspect                 read-only (BEGIN READ ONLY ... ROLLBACK): catalog state, the
 *                             fingerprint, prerequisites and preconditions; reads no table rows
 *   --apply --input <file>    receipt-gated apply (see lib/release-sql-production-cli.mjs and
 *                             ops/production-sql-195-apply.md)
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
    { key: 'sql195', scriptUrl: import.meta.url, enforceScriptGuard },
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
