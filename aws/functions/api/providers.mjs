import { ignoredSpoof, parseBody, withIdentity } from './data.mjs';
import { TENANT_MEMBERSHIP_SQL } from './identity.mjs';
import {
  denyProviderExecution,
  executionAllowed,
  flagSnapshot,
  providerEnabled,
  providerExecutionEnabled,
  providerLiveReadsEnabled,
} from './provider-flags.mjs';
import { providerPermissionSnapshot } from './provider-authz.mjs';
import { providerSecretsConfigured } from './provider-secrets.mjs';
import {
  FUNCTION_BY_NAME,
  PROVIDER_FUNCTIONS,
  classifyFunction,
} from './providers/catalog.mjs';
import {
  checkAltAmountPreview,
  checkaltExecutionStub,
  publicCheckAltAccount,
  publicCheckAltDeposit,
} from './providers/checkalt.mjs';
import {
  localMoovReadiness,
  moovExecutionStub,
  publicMoovAccount,
  publicMoovTransfer,
  publicMoovWallet,
} from './providers/moov.mjs';
import { handleProviderWebhook } from './providers/webhooks.mjs';
import { handleProviderEgress } from './providers/egress.mjs';
import { providerSandboxExecutionEnabled } from './sandbox-flags.mjs';
import { hasParityHandler, runParityHandler } from './providers/parity/dispatch.mjs';
import { handleMoovOnboarding, isOnboardingFunction } from './providers/onboarding/handlers.mjs';
import { moovOnboardingProductionEnabled } from './providers/onboarding/flags.mjs';
import { handlePayeeFunction, isPayeeFunction } from './providers/payees/handlers.mjs';
import { hasProductionCheckAltHandler, runProductionCheckAltHandler } from './providers/production/checkalt-dispatch.mjs';
import { gateProviderDeposit } from './tenant-deposits-gate.mjs';
import { productionCheckAltAmbiguousMode, productionCheckAltExecutionAllowed } from './providers/production/checkalt-holds.mjs';
import {
  checkaltStatusReadOnlyMode,
  denyCheckAltMutationUnderStatusRead,
  isCheckAltMutationFunction,
  isCheckAltStatusReadFunction,
} from './providers/production/checkalt-status-read.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isUuid = (value) => UUID_RE.test(String(value || ''));

const functionNameFromPath = (path) => {
  const match = String(path || '').match(/^\/functions(?:\/v1)?\/([^/]+)$/);
  return match ? decodeURIComponent(match[1]) : null;
};

const membershipsOf = async (client, userId) => {
  const rows = (await client.query(TENANT_MEMBERSHIP_SQL, [userId])).rows;
  return rows.map((row) => ({
    tenant_id: row.tenant_id,
    role: row.role,
    tenant_name: row.tenant_name,
    tenant_slug: row.tenant_slug,
  }));
};

const claimedTenant = (body) => body?.tenant_id || body?.tenantId || null;

const denyIfSpoofedTenant = (claimed, memberships) => {
  if (!claimed) return null;
  if (!isUuid(claimed)) return { ok: false, statusCode: 400, error: 'invalid_uuid', field: 'tenant_id' };
  if (!memberships.some((row) => row.tenant_id === claimed)) {
    return {
      ok: false,
      statusCode: 403,
      error: 'cross_tenant_denied',
      message: 'Requested tenant_id is not a membership of the authenticated user',
    };
  }
  return null;
};

const requireOwnedRow = (row, field) => {
  if (row) return null;
  return {
    ok: false,
    statusCode: 403,
    error: 'spoofed_provider_id',
    field,
    message: 'Provider identifier is not owned by the authenticated tenant',
  };
};

const okStatus = ({ mapping, claims, spoof, provider, data }) => ({
  ok: true,
  statusCode: 200,
  provider,
  liveProviderCalled: false,
  executionEnabled: executionAllowed(provider),
  applicationUserId: mapping.application_user_id,
  authUid: mapping.application_user_id,
  cognitoSub: claims.sub,
  spoofFieldsIgnored: spoof,
  authorizationSource: 'rls',
  ...data,
});

export const handleProviderFlags = async () => ({
  ok: true,
  statusCode: 200,
  service: 'checksops-api',
  environment: process.env.CHECKSOPS_ENV || 'unknown',
  productionSupabaseChanged: false,
  productionWebhooksRedirected: false,
  liveProviderTransactions: false,
  flags: flagSnapshot(),
  permissions: providerPermissionSnapshot(),
  secrets: await providerSecretsConfigured(),
  inventoryCount: PROVIDER_FUNCTIONS.length,
});

const loadMoovAccount = async (client, { providerAccountId } = {}) => {
  const params = [];
  let sql = `SELECT id, tenant_id, provider, provider_account_id, environment, account_type,
    onboarding_status, verification_status, tos_accepted_at, tos_source, tos_accepted_by,
    can_send_payments, can_receive_payments, can_ach_credit, can_ach_debit,
    disabled, restricted, fee_plan_code, display_name, last_synced_at,
    capabilities, readiness, provider_metadata
    FROM public.payment_provider_accounts
    WHERE provider = 'moov'`;
  if (providerAccountId) {
    params.push(providerAccountId);
    sql += ` AND provider_account_id = $${params.length}`;
  }
  sql += ' ORDER BY updated_at DESC NULLS LAST LIMIT 5';
  return (await client.query(sql, params)).rows;
};

const loadMoovWallets = async (client, { walletId, providerWalletId, providerAccountId } = {}) => {
  const params = [];
  let sql = `SELECT id, tenant_id, provider, provider_wallet_id, provider_account_id, wallet_type,
    status, available_cents, pending_cents, currency, environment, last_synced_at
    FROM public.payment_wallets WHERE provider = 'moov'`;
  if (walletId) {
    params.push(walletId);
    sql += ` AND id = $${params.length}::uuid`;
  }
  if (providerWalletId) {
    params.push(providerWalletId);
    sql += ` AND provider_wallet_id = $${params.length}`;
  }
  if (providerAccountId) {
    params.push(providerAccountId);
    sql += ` AND provider_account_id = $${params.length}`;
  }
  sql += ' ORDER BY updated_at DESC NULLS LAST LIMIT 20';
  return (await client.query(sql, params)).rows;
};

const loadMoovTransfers = async (client, { transferId, providerTransferId } = {}) => {
  const params = [];
  let sql = `SELECT id, tenant_id, provider, provider_transfer_id, status, provider_status,
    amount_cents, currency, speed, selected_rail, wallet_id, created_at
    FROM public.payment_transfers WHERE provider = 'moov'`;
  if (transferId) {
    params.push(transferId);
    sql += ` AND id = $${params.length}::uuid`;
  }
  if (providerTransferId) {
    params.push(providerTransferId);
    sql += ` AND provider_transfer_id = $${params.length}`;
  }
  sql += ' ORDER BY created_at DESC NULLS LAST LIMIT 20';
  return (await client.query(sql, params)).rows;
};

export const handleMoovStatus = async (event, deps = {}) => withIdentity(event, async ({ client, mapping, claims, body, spoof }) => {
  const memberships = await membershipsOf(client, mapping.application_user_id);
  const tenantError = denyIfSpoofedTenant(claimedTenant(body), memberships);
  if (tenantError) return { ...tenantError, spoofFieldsIgnored: spoof };

  const providerAccountId = body.provider_account_id || body.account_id || body.moov_account_id || null;
  const walletId = body.wallet_id || null;
  const providerWalletId = body.provider_wallet_id || null;
  const transferId = body.transfer_id || null;
  const providerTransferId = body.provider_transfer_id || null;

  const accounts = await loadMoovAccount(client, { providerAccountId });
  if (providerAccountId) {
    const denied = requireOwnedRow(accounts[0], 'provider_account_id');
    if (denied) return { ...denied, spoofFieldsIgnored: spoof };
  }

  const wallets = await loadMoovWallets(client, { walletId, providerWalletId, providerAccountId: accounts[0]?.provider_account_id });
  if (walletId || providerWalletId) {
    const denied = requireOwnedRow(wallets[0], walletId ? 'wallet_id' : 'provider_wallet_id');
    if (denied) return { ...denied, spoofFieldsIgnored: spoof };
  }

  const transfers = await loadMoovTransfers(client, { transferId, providerTransferId });
  if (transferId || providerTransferId) {
    const denied = requireOwnedRow(transfers[0], transferId ? 'transfer_id' : 'provider_transfer_id');
    if (denied) return { ...denied, spoofFieldsIgnored: spoof };
  }

  const account = accounts[0] || null;
  return okStatus({
    mapping,
    claims,
    spoof,
    provider: 'moov',
    data: {
      memberships,
      account: publicMoovAccount(account),
      readiness: localMoovReadiness(account),
      wallets: wallets.map(publicMoovWallet),
      transfers: transfers.map(publicMoovTransfer),
      idempotency: {
        model: 'payment_idempotency_keys + payment_transfers.idempotency_key + payment_webhook_events unique(provider, external_event_id)',
        awsReceipts: 'aws_provider_webhook_receipts unique(provider, external_event_id)',
      },
    },
  });
}, deps);

export const handleCheckAltStatus = async (event, deps = {}) => withIdentity(event, async ({ client, mapping, claims, body, spoof }) => {
  const memberships = await membershipsOf(client, mapping.application_user_id);
  const tenantError = denyIfSpoofedTenant(claimedTenant(body), memberships);
  if (tenantError) return { ...tenantError, spoofFieldsIgnored: spoof };

  const depositId = body.deposit_id || body.checkalt_deposit_id || null;
  const reference = body.checkalt_reference || body.referenceNumber || null;
  const accounts = (await client.query(
    `SELECT id, tenant_id, enabled, registered_at, auto_approve_enabled,
            deposit_account_number, sso_user_id
     FROM public.checkalt_tenant_accounts
     ORDER BY updated_at DESC NULLS LAST LIMIT 5`,
  )).rows;

  let depositsSql = `SELECT id, tenant_id, check_intake_item_id, checkalt_reference, status,
    amount, submitted_at, approved_at, cleared_at, returned_at, last_polled_at
    FROM public.checkalt_deposits`;
  const params = [];
  const clauses = [];
  if (depositId) {
    if (!isUuid(depositId)) return { ok: false, statusCode: 400, error: 'invalid_uuid', field: 'deposit_id', spoofFieldsIgnored: spoof };
    params.push(depositId);
    clauses.push(`id = $${params.length}::uuid`);
  }
  if (reference) {
    params.push(reference);
    clauses.push(`checkalt_reference = $${params.length}`);
  }
  if (clauses.length) depositsSql += ` WHERE ${clauses.join(' AND ')}`;
  depositsSql += ' ORDER BY created_at DESC NULLS LAST LIMIT 20';
  const deposits = (await client.query(depositsSql, params)).rows;
  if (depositId || reference) {
    const denied = requireOwnedRow(deposits[0], depositId ? 'deposit_id' : 'checkalt_reference');
    if (denied) return { ...denied, spoofFieldsIgnored: spoof };
  }

  return okStatus({
    mapping,
    claims,
    spoof,
    provider: 'checkalt',
    data: {
      memberships,
      account: publicCheckAltAccount(accounts[0] || null),
      deposits: deposits.map(publicCheckAltDeposit),
      amountFormatting: checkAltAmountPreview(body.amount ?? deposits[0]?.amount ?? 123.45),
    },
  });
}, deps);

const dispatchKnownFunction = (spec, body) => {
  if (!spec) {
    return denyProviderExecution(null, 'unknown_function', { error: 'provider_disabled' });
  }
  if (spec.aws === 'db_status') {
    return { route: spec.provider };
  }
  if (spec.provider === 'moov') return moovExecutionStub(spec.name);
  if (spec.provider === 'checkalt') return checkaltExecutionStub(spec.name);
  return denyProviderExecution(spec.provider, spec.name);
};

const isMoovSweepRead = (spec, body) => {
  if (spec?.provider !== 'moov' || spec?.name !== 'moov-sweep-config') return false;
  const action = String(body?.action ?? 'get').toLowerCase();
  return action === 'get' || action === 'list' || action === 'sweeps';
};

/**
 * Accepted Platform Finance UI invokes only:
 *   moov-platform-bank  action=status
 *   platform-treasury   action=overview
 * Unused diagnosis candidates (wallet/pnl/list/get) stay hard-blocked.
 */
const isPlatformFinanceRead = (spec, body) => {
  if (spec?.provider !== 'moov') return false;
  const action = String(body?.action ?? '').toLowerCase();
  if (spec.name === 'moov-platform-bank') return action === 'status';
  if (spec.name === 'platform-treasury') return action === 'overview';
  return false;
};

const isAuthorizedMoovProductionRead = (spec, body) => (
  isMoovSweepRead(spec, body) || isPlatformFinanceRead(spec, body)
);

export const handleFunctionInvoke = async (event, name, deps = {}) => {
  // Class A ordinary services are owned by app-services.mjs — never stub them here.
  try {
    const { CLASS_A_FUNCTIONS } = await import('./app-services.mjs');
    if (CLASS_A_FUNCTIONS?.has?.(name)) return null;
  } catch {
    /* app-services optional during early boot */
  }

  const body = parseBody(event);
  const spec = classifyFunction(name);
  if (!spec) {
    return denyProviderExecution(null, name, {
      message: 'Unknown or disabled provider function',
    });
  }

  // Per-tenant deposits switch (SQL 98 tenants.deposits_enabled): a Check Alt
  // submit, or an approve, for a tenant whose deposits are off is refused
  // before the production or sandbox handler and any provider call. It runs
  // only where a handler would actually execute (the money holds, stubs and
  // hard blocks keep answering first, without a database read).
  const depositGate = () => gateProviderDeposit(name, body, (fn) => (
    deps.depositGateClient ? fn({ client: deps.depositGateClient }) : withIdentity(event, fn, deps)
  ));

  if (hasProductionCheckAltHandler(name) || isCheckAltStatusReadFunction(name)) {
    if (!productionCheckAltAmbiguousMode() && productionCheckAltExecutionAllowed()) {
      const depositRefusal = await depositGate();
      if (depositRefusal) return depositRefusal;
    }
    const production = await runProductionCheckAltHandler(name, event, deps);
    if (production) return production;
  }

  if (checkaltStatusReadOnlyMode() && isCheckAltMutationFunction(name)) {
    return denyCheckAltMutationUnderStatusRead(name);
  }

  // Moov onboarding (Compliance & Docs + bank setup): one environment-agnostic
  // handler set. Staging: sandbox execution only. Production: only when
  // AWS_MOOV_ONBOARDING_PRODUCTION_ENABLED is also true; otherwise these names
  // fall through to the production_execution_blocked hard block below.
  if (spec.provider === 'moov' && isOnboardingFunction(name)) {
    const productionOnboarding = executionAllowed('moov') && moovOnboardingProductionEnabled();
    const sandboxOnboarding = !executionAllowed('moov') && providerSandboxExecutionEnabled();
    if (productionOnboarding || sandboxOnboarding) return handleMoovOnboarding(name, event, deps);
  }

  // Moov payees (SQL 113): staging sandbox, production only with
  // AWS_MOOV_PAYEES_PRODUCTION_ENABLED; otherwise null and the hard block below
  // answers. The public (link token) names need no identity.
  if (spec.provider === 'moov' && isPayeeFunction(name)) {
    const payee = await handlePayeeFunction(name, event, deps);
    if (payee) return payee;
  }

  // Production WalletOps balance refresh: Moov GETs only, updates only the
  // production payment_wallets row. Apart from funding, sends, invoices and the Platform Finance reads (next), every
  // other production Moov operation stays hard-blocked below.
  if (spec.provider === 'moov' && name === 'moov-wallet-sync' && executionAllowed('moov')) {
    const { handleProductionMoovWalletSync } = await import('./providers/production/moov-wallet-sync.mjs');
    return handleProductionMoovWalletSync(event, deps);
  }

  // Production WalletOps funding (linked bank → this tenant's wallet): tenant
  // members only, two-factor once per login, durable intent before the POST.
  if (spec.provider === 'moov' && name === 'moov-wallet-fund' && executionAllowed('moov')) {
    const { handleProductionMoovWalletFund } = await import('./providers/production/moov-wallet-fund.mjs');
    return handleProductionMoovWalletFund(event, deps);
  }

  // Production WalletOps transfer to bank (this tenant's operating wallet → its own
  // verified settlement bank, same-day ACH): tenant members only, the same two-factor
  // step-up as funding, up to the Moov available balance and the tenant's own limits.
  if (spec.provider === 'moov' && name === 'moov-wallet-withdraw' && executionAllowed('moov')) {
    const { handleProductionMoovWalletWithdraw } = await import('./providers/production/moov-wallet-withdraw.mjs');
    return handleProductionMoovWalletWithdraw(event, deps);
  }

  // Production sends (this tenant's money → stakeholders and partners the check is
  // shared with), with the bank top-up when the wallet is short. Same safeguards as funding.
  if (spec.provider === 'moov' && name === 'moov-disburse' && executionAllowed('moov')) {
    const { handleProductionMoovSend } = await import('./providers/production/moov-send.mjs');
    return handleProductionMoovSend(event, deps);
  }

  // Staging sends take the same path against the Moov sandbox. A request that names a
  // disbursement batch (Run Payroll) still goes to the parity batch handler below.
  if (spec.provider === 'moov' && name === 'moov-disburse' && !executionAllowed('moov')
    && providerSandboxExecutionEnabled() && !body?.batch_id) {
    const { handleSandboxMoovSend } = await import('./providers/production/moov-send.mjs');
    return handleSandboxMoovSend(event, deps);
  }

  // Production Invoices (create / send / resend / cancel / delete / sync): any tenant
  // member, the tenant's production account only. No money moves.
  if (spec.provider === 'moov' && name === 'moov-invoice' && executionAllowed('moov')) {
    const { handleProductionMoovInvoice } = await import('./providers/production/moov-invoice.mjs');
    return handleProductionMoovInvoice(event, deps);
  }

  // Production sweep saves (Treasury & daily payouts: create / update / disable / enable): any
  // tenant member, the tenant's own production account and settlement bank, no transfer posted by
  // this call. Dark until AWS_MOOV_SWEEP_WRITE_PRODUCTION_ENABLED is "true"; until then the hard
  // block below answers, and sweep reads keep their read-only path.
  if (spec.provider === 'moov' && name === 'moov-sweep-config' && executionAllowed('moov') && !isMoovSweepRead(spec, body)) {
    const { moovSweepWriteProductionEnabled, handleProductionSweepWrite } = await import('./providers/parity/moov-onboard.mjs');
    if (moovSweepWriteProductionEnabled()) return handleProductionSweepWrite(event, deps);
  }

  // Production Platform Finance reads (Banking status, Wallet & P&L overview): the
  // platform owner only, the ChecksOps facilitator's own account, read-only. Every
  // other Platform Finance action still meets the hard block below.
  if (spec.provider === 'moov' && executionAllowed('moov') && isPlatformFinanceRead(spec, body)) {
    const { handleProductionPlatformFinance } = await import('./providers/production/platform-finance.mjs');
    return handleProductionPlatformFinance(name, event, deps);
  }

  if (executionAllowed(spec.provider) && spec.aws !== 'db_status' && spec.aws !== 'webhook') {
    if (isAuthorizedMoovProductionRead(spec, body)) {
      // Read-only production Moov exceptions: sweep snapshot + Platform Finance
      // status/overview. All other provider operations remain hard-blocked.
    } else {
      return denyProviderExecution(spec.provider, spec.name, {
        error: 'production_execution_blocked',
        message: 'Production provider flags stay false. Staging never uses production Moov/CheckAlt keys. Enable AWS_PROVIDER_SANDBOX_EXECUTION_ENABLED for sandbox/UAT ports only.',
        tranche4HardBlock: true,
      });
    }
  }

  if ((providerSandboxExecutionEnabled() || isAuthorizedMoovProductionRead(spec, body)) && hasParityHandler(name)) {
    const depositRefusal = await depositGate();
    if (depositRefusal) return depositRefusal;
    return runParityHandler(name, event, deps);
  }

  if (spec.aws === 'db_status') {
    if (spec.provider === 'moov') return handleMoovStatus(event, deps);
    if (spec.provider === 'checkalt') return handleCheckAltStatus(event, deps);
  }

  if (spec.aws === 'webhook') {
    return {
      ok: false,
      statusCode: 405,
      error: 'use_webhook_route',
      message: `Use POST /webhooks/${spec.provider} for webhook ingestion`,
    };
  }

  if (!providerEnabled(spec.provider) || !providerExecutionEnabled()) {
    return dispatchKnownFunction(spec, body);
  }

  return dispatchKnownFunction(spec, body);
};

export const handleWebhookRoute = (event, provider, deps = {}) => handleProviderWebhook(event, provider, deps);

export const providerRoute = (path, method) => {
  if (method === 'GET' && (path === '/providers/status' || path === '/providers/health')) {
    return { kind: 'flags' };
  }
  if (method === 'GET' && path === '/providers/egress') return { kind: 'egress' };
  if (method === 'POST' && path === '/providers/moov/status') return { kind: 'moov' };
  if (method === 'POST' && path === '/providers/checkalt/status') return { kind: 'checkalt' };
  if (method === 'POST' && path === '/webhooks/moov') return { kind: 'webhook', provider: 'moov' };
  if (method === 'POST' && path === '/webhooks/checkalt') return { kind: 'webhook', provider: 'checkalt' };
  const fnName = functionNameFromPath(path);
  if (fnName && (method === 'POST' || method === 'GET')) return { kind: 'function', name: fnName };
  return null;
};

export const handleProviderRequest = async (event, path, method, deps = {}) => {
  const route = providerRoute(path, method);
  if (!route) return null;
  if (route.kind === 'flags') return handleProviderFlags();
  if (route.kind === 'egress') return handleProviderEgress(event, deps);
  if (route.kind === 'moov') return handleMoovStatus(event, deps);
  if (route.kind === 'checkalt') return handleCheckAltStatus(event, deps);
  if (route.kind === 'webhook') return handleWebhookRoute(event, route.provider, deps);
  if (route.kind === 'function') return handleFunctionInvoke(event, route.name, deps);
  return null;
};

export const unusedLiveReadGuard = () => {
  if (providerLiveReadsEnabled()) {
    return { warning: 'AWS_PROVIDER_LIVE_READS_ENABLED is unused in Tranche 4; adapters never call providers.' };
  }
  return null;
};

export { FUNCTION_BY_NAME, PROVIDER_FUNCTIONS, functionNameFromPath };
