#!/usr/bin/env node
/**
 * Official production entry for SQL 194 (aws/workflows/sql/194_review_fees_link_days_email_message.sql): stakeholder
 * fees, per-check signing-link days and an edited endorsement email. check_stakeholders fee_type, fee_percent and
 * fee_amount, check_intake_items.endorsement_link_days and check_endorsements.email_message with their CHECKs and column
 * UPDATE for checksops and authenticated; the member UPDATE policy aws_member_update_check_stakeholders; SQL 193's
 * public.aws_endorsement_reminders_claim(timestamptz, integer) replaced in place and the new
 * public.aws_endorsement_reminder_messages(uuid[]) (EXECUTE for checksops and the owner). Predecessor SQL 193. Owner
 * 2026-12-14: "I want all of these built"; see ops/production-sql-194-apply.md.
 *
 *   --inspect                 read-only (BEGIN READ ONLY ... ROLLBACK): catalog state, the
 *                             fingerprint, prerequisites and preconditions; reads no table rows
 *   --apply --input <file>    receipt-gated apply (see lib/release-sql-production-cli.mjs and
 *                             ops/production-sql-194-apply.md)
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
    { key: 'sql194', scriptUrl: import.meta.url, enforceScriptGuard },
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
