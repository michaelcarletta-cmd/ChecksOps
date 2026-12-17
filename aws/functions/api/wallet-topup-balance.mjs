/**
 * The wallet top-up job's live balance read (wallet-topup.mjs): the company's operating wallet, read from Moov as the
 * member who turned its robot on, the same read the WalletOps screen makes (production: syncWalletReadOnly, which only
 * refreshes the cached row; sandbox: the parity syncWallet). It moves no money. The job runs it in its own
 * transaction acting as that member.
 *
 * Returns { ok: true, available_cents } or { ok: false, statusCode, error }.
 */
import { financialPermissionsActivated } from './financial-flags.mjs';
import { providerSandboxExecutionEnabled } from './sandbox-flags.mjs';
import { fail, moovParityContext, moovProductionReadContext } from './providers/parity/caller.mjs';
import { withMoovContext } from './providers/parity/moov-client.mjs';
import { loadMoovAccount } from './providers/parity/db.mjs';
import { syncWallet, syncWalletReadOnly } from './providers/parity/moov-wallet.mjs';

export async function readWalletTopupBalance({ client, mapping, environment, tenantId, deps = {} } = {}) {
  if (!client || !mapping?.application_user_id || !['production', 'sandbox'].includes(environment)) {
    return fail('balance_read_unsupported', 403);
  }
  const body = { tenant_id: tenantId };
  const fetchImpl = deps.fetchImpl || fetch;
  const ctx = environment === 'production'
    ? await moovProductionReadContext({ client, mapping, body, requireAdmin: false, loadProviderSecrets: deps.loadProviderSecrets })
    : await moovParityContext({ client, mapping, body, requireAdmin: false, loadSandbox: deps.loadSandboxCredentials });
  if (ctx.error) return ctx;
  if (environment === 'production' && (!financialPermissionsActivated() || providerSandboxExecutionEnabled())) {
    return fail('production_funding_disabled', 403);
  }
  if (!ctx.memberships.some((m) => m.tenant_id === ctx.tenantId)) return fail('Forbidden', 403, { error: 'cross_tenant_denied' });
  const account = await loadMoovAccount(client, ctx.tenantId, environment);
  if (!account?.provider_account_id) return fail('account_not_ready', 409);
  const sync = environment === 'production' ? syncWalletReadOnly : syncWallet;
  const wallet = await withMoovContext({ ...ctx.moovContext, fetchImpl }, () => sync(client, {
    tenantId: ctx.tenantId, accountId: account.provider_account_id, environment, walletType: 'operating', fetchImpl,
  }));
  const available = Number(wallet?.available_cents);
  if (!wallet || wallet.error || !Number.isSafeInteger(available)) return fail('wallet_not_ready', 409);
  return { ok: true, statusCode: 200, available_cents: available };
}
