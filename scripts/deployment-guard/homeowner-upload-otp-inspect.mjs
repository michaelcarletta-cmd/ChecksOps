#!/usr/bin/env node
/**
 * Official read-only production inspect of the public homeowner check-upload sign-in (one-time
 * codes) in one time window (lib/homeowner-upload-otp-inspect.mjs; runbook
 * ops/production-homeowner-upload-otp-inspect.md).
 *
 *   --inspect --from <YYYY-MM-DDTHH:MM:SSZ> --to <YYYY-MM-DDTHH:MM:SSZ>
 *                the only accepted arguments: BEGIN READ ONLY ... ROLLBACK of fixed SELECTs over
 *                the rows created in [from, to): the code challenges (totals and one entry per
 *                email, masked in SQL), what existed for each of those emails before the window,
 *                the upload sessions, the check uploads and the intro requests. Counts,
 *                booleans, labels, masked emails and minute timestamps only: no full email,
 *                name, phone, id, token, hash, code, file path or note; no writes.
 *
 * There is no apply, no --input and no SQL argument: any other argument, a repeated flag, an
 * instant in any other format, a window that is empty or longer than 48 hours is refused before
 * a secret is read or a connection is made. The two instants are bound as parameters.
 * Credentials come only from the pinned production checksops_admin secret (Secrets Manager,
 * through the VPC endpoint); no password is ever a flag, a file or an SSM command parameter.
 * Run only on the SQL53 runner with private reachability into the production VPC.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { printResult } from './lib/cli.mjs';
import { CODES, fail } from './lib/errors.mjs';
import { inspectHomeownerUploadOtp, loadInspectConfig, parseWindow, safeErrorCode } from './lib/homeowner-upload-otp-inspect.mjs';
import { resolveLedgerDatabaseUrl } from './lib/ledger-production-apply.mjs';
import { repoRootFrom } from './lib/paths.mjs';
import { createProductionDatabaseConnect } from './lib/sql53-production-apply.mjs';

const USAGE = 'homeowner upload OTP inspect accepts exactly: --inspect --from <YYYY-MM-DDTHH:MM:SSZ> --to <YYYY-MM-DDTHH:MM:SSZ> (read-only; there is no apply, input, credential or SQL argument)';
const WINDOW_MESSAGES = Object.freeze({
  instant_invalid: 'homeowner upload OTP inspect: --from and --to must be UTC instants written YYYY-MM-DDTHH:MM:SSZ',
  window_empty: 'homeowner upload OTP inspect: --to must be after --from',
  window_too_long: 'homeowner upload OTP inspect: the window must be at most 48 hours',
});

/** The only output an unexpected error produces: structured JSON with the error's code. */
export function unexpectedErrorResult(error) {
  return fail(CODES.UNRELATED_MUTATION, 'homeowner upload OTP inspect failed', { read_only: true, stage: 'entry', error_code: safeErrorCode(error) });
}

/**
 * Exactly --inspect, --from <value> and --to <value>, each once, in any order. Returns
 * { from, to }, { error: 'usage' } or parseWindow's error.
 */
export function parseArgs(argv) {
  if (!Array.isArray(argv) || argv.length !== 5 || !argv.every((a) => typeof a === 'string')) return { error: 'usage' };
  const seen = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (Object.hasOwn(seen, arg)) return { error: 'usage' };
    if (arg === '--inspect') seen[arg] = true;
    else if (arg === '--from' || arg === '--to') {
      i += 1;
      if (i >= argv.length) return { error: 'usage' };
      seen[arg] = argv[i];
    } else return { error: 'usage' };
  }
  if (seen['--inspect'] !== true || typeof seen['--from'] !== 'string' || typeof seen['--to'] !== 'string') return { error: 'usage' };
  return parseWindow(seen['--from'], seen['--to']);
}

/** main() that never throws: any error is printed as unexpectedErrorResult only. */
export async function main(argv = process.argv.slice(2), env = process.env, deps = {}) {
  try {
    return await runInspect(argv, env, deps);
  } catch (error) {
    return printResult(unexpectedErrorResult(error));
  }
}

async function runInspect(argv, env, deps) {
  const args = parseArgs(argv);
  if (args.error === 'usage') {
    return printResult(fail(CODES.INVALID_MANIFEST, USAGE, { argument_count: Array.isArray(argv) ? argv.length : 0 }));
  }
  if (args.error) {
    // The values are not echoed.
    return printResult(fail(CODES.INVALID_MANIFEST, WINDOW_MESSAGES[args.error] || WINDOW_MESSAGES.instant_invalid));
  }
  const bypass = Object.keys(env || {}).filter((k) => k === 'CHECKSOPS_SKIP_DEPLOYMENT_GUARD' || k.startsWith('CHECKSOPS_DEPLOYMENT_GUARD_'));
  if (bypass.length) {
    return printResult(fail(CODES.INVALID_MANIFEST, 'homeowner upload OTP inspect refuses to run with deployment-guard environment variables set', {
      variable_count: bypass.length,
    }));
  }
  const root = deps.root || repoRootFrom(import.meta.url);
  const config = deps.config || loadInspectConfig(root);
  if (config.read_only !== true || config.apply !== false || config.target_environment !== 'production') {
    return printResult(fail(CODES.INVALID_MANIFEST, 'homeowner upload OTP inspect configuration must be read_only true, apply false, production'));
  }
  let connect = deps.connect;
  if (typeof connect !== 'function') {
    const url = await (deps.resolveUrl || resolveLedgerDatabaseUrl)({ pin: config, getSecretValue: deps.getSecretValue });
    if (!url.ok) return printResult({ ok: false, code: url.code, message: url.message, details: {} });
    connect = createProductionDatabaseConnect(url.details.url, { root });
  }
  return printResult(await inspectHomeownerUploadOtp({ connect, from: args.from, to: args.to }));
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  // Nothing but the structured JSON error may reach the terminal: no stack, host or message,
  // including for an error a socket emits after main() has settled.
  const report = (error) => {
    try { process.stderr.write(`${JSON.stringify(unexpectedErrorResult(error))}\n`); } catch { /* nothing else may be printed */ }
    process.exitCode = 1;
  };
  process.on('uncaughtException', report);
  process.on('unhandledRejection', report);
  let code = 1;
  try {
    code = await main();
  } catch (error) {
    report(error);
  }
  process.exitCode = process.exitCode === 1 ? 1 : (typeof code === 'number' ? code : (code ? 0 : 1));
}
