#!/usr/bin/env node
/**
 * Official production entry for SQL 180 (aws/workflows/sql/180_push_notification_names.sql): phone notifications
 * lead with the name. SQL 176's five push trigger functions are replaced in place (same attributes and ACL; only the
 * title, the body and the warning code change), three invoker helpers are added (aws_push_short_name(text),
 * aws_push_insured_from_payee_line(text), aws_push_check_customer(uuid)) and the SECURITY DEFINER
 * aws_push_on_invoice_paid() with its trigger aws_push_invoice_paid on public.moov_invoices; no table, column, policy,
 * grant or row change. Predecessor and superseded: SQL 176. Owner 2026-12-05: "Can you just have the customer name,
 * Jon Smith? I don't want that subject line or any line to get dragged out longer than it needs to be."; see
 * ops/production-sql-180-apply.md.
 *
 *   --inspect                 read-only (BEGIN READ ONLY ... ROLLBACK): catalog state, the
 *                             fingerprint, prerequisites and preconditions; reads no table rows
 *   --apply --input <file>    receipt-gated apply (see lib/release-sql-production-cli.mjs and
 *                             ops/production-sql-180-apply.md)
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
    { key: 'sql180', scriptUrl: import.meta.url, enforceScriptGuard },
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
