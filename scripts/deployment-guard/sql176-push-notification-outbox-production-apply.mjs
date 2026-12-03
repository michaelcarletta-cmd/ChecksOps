#!/usr/bin/env node
/**
 * Official production entry for SQL 176 (aws/workflows/sql/176_push_notification_outbox.sql): the queue of app push
 * notifications (signatures, money, wallet, messages) and what fills it. One new table, public.push_outbox (RLS on, no
 * policy, no grant), eleven functions (the owner-only internal insert, two invoker helpers and five SECURITY DEFINER
 * trigger functions; the sender's aws_push_outbox_claim, aws_push_outbox_finish and aws_push_remove_tokens, EXECUTE
 * checksops and the owner) and five AFTER triggers on check_endorsements, signature_signers, payment_transfers,
 * check_messages and shared_check_messages; predecessor SQL 171 (device_push_tokens). Owner 2026-11-19, decisions
 * 2026-12-03: phone notifications when a signature is received, funds are disbursed or received, the wallet changes, or
 * a message arrives, to everyone in the company except the person who did it; see ops/production-sql-176-apply.md.
 *
 *   --inspect                 read-only (BEGIN READ ONLY ... ROLLBACK): catalog state, the
 *                             fingerprint, prerequisites and preconditions; reads no table rows
 *   --apply --input <file>    receipt-gated apply (see lib/release-sql-production-cli.mjs and
 *                             ops/production-sql-176-apply.md)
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
    { key: 'sql176', scriptUrl: import.meta.url, enforceScriptGuard },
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
