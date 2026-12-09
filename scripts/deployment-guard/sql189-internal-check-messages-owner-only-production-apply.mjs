#!/usr/bin/env node
/**
 * Official production entry for SQL 189 (aws/workflows/sql/189_internal_check_messages_owner_only.sql): a check's
 * internal messages are read by the check's own company, not by a partner the check is shared with. The SELECT policies
 * aws_select_check_messages on public.check_messages and aws_select_check_message_reads on public.check_message_reads
 * are dropped and created again on public.aws_can_access_check_non_partner(check_id), each with its comment, and SQL
 * 126's public.get_check_unread_counts() is replaced in place with the one HAVING call changed (same attributes and
 * grants); no table, column, grant or row change. Predecessor and superseded: SQL 126. Owner 2026-12-08: "property pros
 * consulting should [not] see any other tenants messages. right now they can see Freedom Adjustments. Fix ASAP"; see
 * ops/production-sql-189-apply.md.
 *
 *   --inspect                 read-only (BEGIN READ ONLY ... ROLLBACK): catalog state, the
 *                             fingerprint, prerequisites and preconditions; reads no table rows
 *   --apply --input <file>    receipt-gated apply (see lib/release-sql-production-cli.mjs and
 *                             ops/production-sql-189-apply.md)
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
    { key: 'sql189', scriptUrl: import.meta.url, enforceScriptGuard },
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
