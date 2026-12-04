#!/usr/bin/env node
/**
 * Official production entry for SQL 179 (aws/workflows/sql/179_checkalt_tenant_business_unit.sql): a Check Alt
 * business unit on each tenant's Check Alt account, set only by the platform owner. public.checkalt_tenant_accounts
 * gains bus_unit_id and bus_unit_name (nullable text) with their CHECKs, and the platform-owner-only setter
 * public.aws_platform_owner_set_checkalt_business_unit(uuid, jsonb); no policy, trigger, grant or row change; no
 * predecessor. Owner 2026-12-04: "Under each individual tenant go to integrations and add areas for FI Key, busUnitID,
 * busUnitName."; see ops/production-sql-179-apply.md.
 *
 *   --inspect                 read-only (BEGIN READ ONLY ... ROLLBACK): catalog state, the
 *                             fingerprint, prerequisites and preconditions; reads no table rows
 *   --apply --input <file>    receipt-gated apply (see lib/release-sql-production-cli.mjs and
 *                             ops/production-sql-179-apply.md)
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
    { key: 'sql179', scriptUrl: import.meta.url, enforceScriptGuard },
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
