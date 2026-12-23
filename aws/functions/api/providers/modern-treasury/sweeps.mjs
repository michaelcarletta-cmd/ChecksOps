/**
 * Automatic sweeps: keep a company's wallet at the amount it chose. The extra goes to its own bank; a shortfall
 * comes from that same bank.
 *
 * Moov runs its sweeps itself. Modern Treasury's guide shows its own sweep rules only as something a person sets up
 * in its dashboard, and does not say an outside bank can be used, so ChecksOps has to do the sweep:
 * - the settings are kept on the wallet's account at Modern Treasury (metadata), in moov-adapter.mjs;
 * - runDailySweep does one wallet for one day. Nothing calls it yet: it needs a daily job.
 */
import { MAX_PROVIDER_AMOUNT_CENTS } from '../amounts.mjs';
import { idempotencyUuid } from '../parity/moov-client.mjs';
import { ModernTreasuryError, isId } from './client.mjs';
import { availableCents, balanceCents, buildBankPull, buildPayout, normalizePaymentStatus } from './requests.mjs';

export const SWEEP_KEY = 'checksops_sweep';
const HISTORY_DAYS = 60;

/** The saved settings of a wallet, or null when it has none. Settings that cannot be read are an error, never "off". */
export function readSweep(account) {
  const saved = account?.metadata?.[SWEEP_KEY];
  if (!saved) return null;
  let sweep;
  try { sweep = JSON.parse(saved); } catch { sweep = null; }
  if (!sweep || !['enabled', 'disabled'].includes(sweep.status) || !Number.isSafeInteger(sweep.keepCents) || sweep.keepCents < 0
    || !isId(sweep.bankId) || !['next_day', 'same_day'].includes(sweep.speed)) {
    throw new ModernTreasuryError('The saved sweep settings could not be read.', { status: 422, code: 'sweep_settings_unreadable' });
  }
  return sweep;
}

const FINISHED = new Set(['completed', 'returned', 'failed', 'canceled']);
const newestFirst = (rows) => [...rows].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));

/** The wallet's sweeps of the last 60 days. One a day at most, so they fit one page. */
export async function sweepOrders(client, walletId, now, options) {
  const since = new Date(now.getTime() - HISTORY_DAYS * 86_400_000).toISOString();
  const rows = await client.list('/api/payment_orders', {
    originating_account_id: walletId, 'metadata[checksops_kind]': 'sweep', created_at_start: since,
  }, options);
  return newestFirst(rows.filter((o) => o.originating_account_id === walletId && o.metadata?.checksops_kind === 'sweep'));
}

/** What today's sweep should do. Pure. `ledgerCents` includes money that has come in but is still held. */
export function planSweep({ sweep, availableCents: available, ledgerCents: ledger, orders }) {
  if (sweep?.status !== 'enabled') return { move: null, reason: 'off' };
  if (available === null || ledger === null) return { move: null, reason: 'balance_not_reported' };
  if (orders.some((o) => !FINISHED.has(normalizePaymentStatus(o.status)))) return { move: null, reason: 'last_sweep_not_finished' };
  const extra = available - sweep.keepCents;
  if (extra > 0) return { move: 'push', cents: Math.min(extra, MAX_PROVIDER_AMOUNT_CENTS) };
  // Money on its way in counts, or a held deposit would be pulled for a second time the next day.
  const short = sweep.keepCents - Math.max(available, ledger);
  if (short <= 0) return { move: null, reason: extra === 0 ? 'at_target' : 'money_on_its_way' };
  const lastPull = orders.find((o) => o.direction === 'debit');
  // A bank that sent a pull back is not asked again until someone saves the settings again.
  if (lastPull && normalizePaymentStatus(lastPull.status) !== 'completed' && Date.parse(lastPull.created_at) >= Date.parse(sweep.updatedOn)) {
    return { move: null, reason: 'last_pull_came_back' };
  }
  return { move: 'pull', cents: Math.min(short, MAX_PROVIDER_AMOUNT_CENTS) };
}

/**
 * One wallet, one day (`day` is YYYY-MM-DD in the company's business time zone). Safe to call again: the day's key is
 * fixed. An unclear answer is thrown as uncertain and must not be tried again under another key.
 */
export async function runDailySweep({ client, walletId, day, now = new Date() }) {
  if (!isId(walletId) || !/^\d{4}-\d{2}-\d{2}$/.test(String(day))) throw new ModernTreasuryError('A wallet and a day are needed.', { code: 'invalid_sweep_request' });
  const account = await client.get(`/api/internal_accounts/${walletId}`);
  const tenantId = account.metadata?.checksops_tenant_id;
  const nothing = (reason) => ({ moved: false, reason });
  if (!isId(tenantId) || account.status !== 'active' || account.currency !== 'USD' || account.metadata.checksops_wallet === 'trust') return nothing('wallet_not_ready');
  const sweep = readSweep(account);
  if (sweep?.status !== 'enabled') return nothing('off');

  const key = await idempotencyUuid(`mt-sweep-${walletId}-${day}`);
  const [orders, report, bank] = await Promise.all([
    sweepOrders(client, walletId, now),
    client.get(`/api/internal_accounts/${walletId}/balance_reports/latest`),
    client.get(`/api/external_accounts/${sweep.bankId}`),
  ]);
  if (orders.some((o) => o.external_id === key)) return nothing('already_ran');
  const plan = planSweep({ sweep, availableCents: availableCents(report), ledgerCents: balanceCents(report, 'current_ledger'), orders });
  if (!plan.move) return nothing(plan.reason);

  // The bank is checked again every day: it may have been removed, and it must still be this company's own.
  if (bank.discarded_at || bank.verification_status !== 'verified') return nothing('bank_not_ready');
  const owner = await client.get(`/api/counterparties/${bank.counterparty_id}`);
  if (owner.discarded_at || owner.external_id !== tenantId || owner.metadata?.checksops_recipient_id) return nothing('bank_not_owned');

  const order = plan.move === 'push'
    ? buildPayout({
      transferId: key, tenantId, fromAccountId: walletId, toExternalAccountId: bank.id, amountCents: plan.cents, recipientType: bank.party_type, speed: sweep.speed,
    })
    : buildBankPull({ transferId: key, tenantId, toAccountId: walletId, fromExternalAccountId: bank.id, amountCents: plan.cents, holderType: bank.party_type });
  order.metadata.checksops_kind = 'sweep';
  if (sweep.descriptor) order.statement_descriptor = sweep.descriptor;
  const made = await client.post('/api/payment_orders', order, key);
  return { moved: true, direction: plan.move, cents: plan.cents, paymentId: made.id };
}

const SWEEP_STATUS = Object.freeze({ completed: 'paid', returned: 'failed', failed: 'failed', canceled: 'canceled' });
/** Moov's sweep history row. Money pulled in is negative: the screens list only money sent to the bank. */
export function moovSweep(order) {
  const status = normalizePaymentStatus(order.status);
  const amount = `${order.direction === 'debit' ? '-' : ''}${(order.amount / 100).toFixed(2)}`;
  return {
    sweepID: order.external_id ?? order.id,
    transferID: order.id,
    // `closed` is Moov's word for "sent, not finished".
    status: SWEEP_STATUS[status] ?? 'closed',
    transferAmount: amount,
    accruedAmount: amount,
    createdOn: order.created_at,
    completedOn: status === 'completed' ? order.updated_at : null,
  };
}
