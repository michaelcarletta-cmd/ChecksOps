#!/usr/bin/env node
/**
 * Official production entry for SQL 203 (aws/workflows/sql/203_partner_payment_account.sql): a partner's saved Moov
 * account id, for paying a partner whose Moov account was connected outside ChecksOps and carries no foreignID /
 * metadata tag. One new read-only checksops-only function, aws_partner_payment_account(uuid, uuid, uuid, text): a member
 * of the paying organization reads only the partner's provider_account_id, while the check is shared with the partner
 * or the partnership is live (moov-send.mjs's rule). No predecessor. Owner report 2026-12-19; see
 * ops/production-sql-203-apply.md.
 *
 *   --inspect                 read-only (BEGIN READ ONLY ... ROLLBACK): catalog state, the
 *                             fingerprint, prerequisites and preconditions; reads no table rows
 *   --apply --input <file>    receipt-gated apply (see lib/release-sql-production-cli.mjs and
 *                             ops/production-sql-203-apply.md)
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
    { key: 'sql203', scriptUrl: import.meta.url, enforceScriptGuard },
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
