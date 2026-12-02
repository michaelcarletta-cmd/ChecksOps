#!/usr/bin/env node
/**
 * Official production entry for SQL 175 (aws/workflows/sql/175_tenant_company_type.sql): a company type on every
 * tenant, contractor or public adjuster, set only by the platform owner; every existing and new tenant starts as
 * contractor. One new column, tenants.company_type, with the CHECK tenants_company_type_valid, and SQL 102's
 * aws_tenant_profile_columns() and aws_platform_owner_set_tenant_profile(uuid, jsonb) replaced in place (the list
 * gains company_type, the setter its branch), so the tenants column guard and the profile audit trigger pick the
 * column up for the platform owner only; predecessor SQL 102 (through SQL 154). Owner 2026-12-01: "For deductible build
 * option A company settings. Platform tenant sets it. There should be a drop down to select the type of company. If a
 * company does both we will leave it as contractor so they see the deductible." (contractor for every existing company
 * is the operator's stated default, not objected to by the owner); see ops/production-sql-175-apply.md.
 *
 *   --inspect                 read-only (BEGIN READ ONLY ... ROLLBACK): catalog state, the
 *                             fingerprint, prerequisites and preconditions; reads no table rows
 *   --apply --input <file>    receipt-gated apply (see lib/release-sql-production-cli.mjs and
 *                             ops/production-sql-175-apply.md)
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
    { key: 'sql175', scriptUrl: import.meta.url, enforceScriptGuard },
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
