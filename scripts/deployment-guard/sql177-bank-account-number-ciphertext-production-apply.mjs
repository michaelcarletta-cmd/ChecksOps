#!/usr/bin/env node
/**
 * Official production entry for SQL 177 (aws/workflows/sql/177_bank_account_number_ciphertext.sql): the full bank
 * account and routing numbers of a Moov bank, kept only as KMS ciphertext. public.payment_provider_methods gains
 * account_number_ciphertext and routing_number_ciphertext (nullable text) and two CHECKs (NULL or 'kms:v1:%'); no
 * function, policy, trigger, grant or row change; predecessor SQL 91 (routing_last_four). Owner 2026-12-03:
 * the platform owner needs a tenant's EIN, account and routing number for the Check Alt form, from Platform Admin
 * Compliance & Docs; see ops/production-sql-177-apply.md.
 *
 *   --inspect                 read-only (BEGIN READ ONLY ... ROLLBACK): catalog state, the
 *                             fingerprint, prerequisites and preconditions; reads no table rows
 *   --apply --input <file>    receipt-gated apply (see lib/release-sql-production-cli.mjs and
 *                             ops/production-sql-177-apply.md)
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
    { key: 'sql177', scriptUrl: import.meta.url, enforceScriptGuard },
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
