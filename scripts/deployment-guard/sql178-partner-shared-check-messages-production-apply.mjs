#!/usr/bin/env node
/**
 * Official production entry for SQL 178 (aws/workflows/sql/178_partner_shared_check_messages.sql): a partner on an
 * active share of a check can post to the check's shared thread. One PERMISSIVE policy on public.shared_check_messages,
 * aws_partner_insert_shared_check_messages FOR INSERT TO authenticated (the caller's own message, as a company it is a
 * member of, on an unrevoked share naming that company); no function, table, column, trigger, grant or row change; no
 * predecessor. Owner 2026-12-04: partners shared on a check could not send a message (new row violates row-level
 * security policy for table "shared_check_messages"); see ops/production-sql-178-apply.md.
 *
 *   --inspect                 read-only (BEGIN READ ONLY ... ROLLBACK): catalog state, the
 *                             fingerprint, prerequisites and preconditions; reads no table rows
 *   --apply --input <file>    receipt-gated apply (see lib/release-sql-production-cli.mjs and
 *                             ops/production-sql-178-apply.md)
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
    { key: 'sql178', scriptUrl: import.meta.url, enforceScriptGuard },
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
