/**
 * Faithful port of supabase/functions/_shared/moovWallet.ts using RDS SQL.
 */
import { paymentProvider } from '../payment-provider.mjs';
import { moovFetch } from './moov-client.mjs';

const walletScopes = {
  read: (id) => [`/accounts/${id}/wallets.read`],
  write: (id) => [`/accounts/${id}/wallets.write`],
  methods: (id) => [`/accounts/${id}/payment-methods.read`],
};

function selectProviderWallet(list, walletType, knownWalletId) {
  const pinned = knownWalletId
    ? (list ?? []).find((w) => (w?.walletID ?? w?.walletId) === knownWalletId)
    : null;
  return pinned
    ?? (list ?? []).find((w) => (
      walletType === 'trust'
        ? String(w?.name ?? w?.metadata?.walletType ?? '').toLowerCase().includes('trust')
        : !String(w?.name ?? '').toLowerCase().includes('trust')
    ))
    ?? (walletType === 'operating' ? (list ?? [])[0] : null);
}

function walletBalances(wallet) {
  const available = wallet?.availableBalance?.valueDecimal
    ? Math.round(Number(wallet.availableBalance.valueDecimal) * 100)
    : Number(wallet?.availableBalance?.value ?? 0);
  const pending = Number(wallet?.pendingBalance?.value ?? 0);
  const providerAvailable = Number.isFinite(available) ? available : 0;
  return {
    walletID: wallet?.walletID ?? wallet?.walletId,
    // Moov can report a wallet below zero (a returned or reversed transfer, a fee). payment_wallets
    // keeps available_cents >= 0 (payment_wallets_available_nonneg), so a negative balance is saved
    // as 0: nothing in the wallet to spend. Saving the raw value failed the whole refresh and every
    // send, Standard included, although a Standard send's shortfall comes from the linked bank
    // straight to the recipient (owner report 2026-12-18). The raw value is kept for the caller.
    availableCents: Math.max(0, providerAvailable),
    providerAvailableCents: providerAvailable,
    pendingCents: Number.isFinite(pending) ? pending : 0,
  };
}

/** The saved wallet row, plus Moov's own available balance when it is below zero. */
function withProviderBalance(row, provider) {
  if (!row || !(provider.providerAvailableCents < 0)) return row;
  console.warn(JSON.stringify({
    service: 'checksops-api',
    event: 'moov_wallet_negative',
    wallet_id: row.id ?? null,
    provider_available_cents: provider.providerAvailableCents,
  }));
  return { ...row, provider_available_cents: provider.providerAvailableCents };
}

async function ensureProviderWallet(accountId, walletType, name, knownWalletId, fetchImpl) {
  let list = [];
  try {
    list = await moovFetch(`/accounts/${accountId}/wallets`, {
      scopes: walletScopes.read(accountId),
      fetchImpl,
    });
  } catch (e) {
    if (e.status !== 403) throw e;
  }

  let wallet = selectProviderWallet(list, walletType, knownWalletId);
  if (!wallet) {
    wallet = await moovFetch(`/accounts/${accountId}/wallets`, {
      method: 'POST',
      scopes: walletScopes.write(accountId),
      body: { name, description: `ChecksOps ${walletType} wallet` },
      fetchImpl,
    });
  }
  return walletBalances(wallet);
}

export async function walletPaymentMethodId(accountId, walletId, fetchImpl) {
  const methods = await moovFetch(`/accounts/${accountId}/payment-methods`, {
    scopes: walletScopes.methods(accountId),
    fetchImpl,
  });
  const match = (methods ?? []).find(
    (m) => m?.paymentMethodType === 'moov-wallet'
      && (m?.wallet?.walletID ?? m?.wallet?.walletId) === walletId,
  );
  return match?.paymentMethodID ?? match?.paymentMethodId ?? null;
}

export async function readWallet(client, tenantId, environment, walletType = 'operating') {
  const row = (await client.query(
    `SELECT * FROM public.payment_wallets
     WHERE tenant_id = $1::uuid AND provider = '${paymentProvider()}' AND environment = $2 AND wallet_type = $3
     LIMIT 1`,
    [tenantId, environment, walletType],
  )).rows[0];
  return row || null;
}

export async function syncWallet(client, args) {
  const walletType = args.walletType ?? 'operating';
  const name = walletType === 'trust' ? 'Trust wallet' : 'Operating wallet';
  const existing = await readWallet(client, args.tenantId, args.environment, walletType);
  let providerWalletId = existing?.provider_wallet_id;
  let availableCents = existing?.available_cents ?? 0;
  let pendingCents = existing?.pending_cents ?? 0;

  if (!args.skipProviderFetch || !providerWalletId) {
    const provider = await ensureProviderWallet(
      args.accountId, walletType, name, providerWalletId, args.fetchImpl,
    );
    providerWalletId = provider.walletID;
    availableCents = provider.availableCents;
    pendingCents = provider.pendingCents;
  }

  const pmId = providerWalletId
    ? await walletPaymentMethodId(args.accountId, providerWalletId, args.fetchImpl)
    : null;

  const saved = (await client.query(
    `INSERT INTO public.payment_wallets
      (tenant_id, provider, environment, wallet_type, name, provider_wallet_id,
       provider_account_id, provider_payment_method_id, available_cents, pending_cents,
       status, last_synced_at)
     VALUES ($1::uuid, '${paymentProvider()}', $2, $3, $4, $5, $6, $7, $8, $9, 'active', now())
     ON CONFLICT (tenant_id, provider, environment, wallet_type) DO UPDATE SET
       provider_wallet_id = EXCLUDED.provider_wallet_id,
       provider_account_id = EXCLUDED.provider_account_id,
       provider_payment_method_id = EXCLUDED.provider_payment_method_id,
       available_cents = EXCLUDED.available_cents,
       pending_cents = EXCLUDED.pending_cents,
       status = 'active',
       last_synced_at = now()
     RETURNING *`,
    [args.tenantId, args.environment, walletType, name, providerWalletId ?? null,
      args.accountId, pmId, availableCents, pendingCents],
  )).rows[0];
  return saved;
}

/**
 * Production balance refresh. Provider GETs only (wallet list and payment methods):
 * never creates a wallet, transfer or ledger entry. Updates only the local
 * payment_wallets row for this tenant/environment/wallet type. A wallet already
 * recorded locally must still be returned by the provider (no fallback to another
 * wallet), and a new row never claims the wallet bound to the tenant's other wallet
 * type. Returns { error } instead of creating or repointing a wallet.
 */
export async function syncWalletReadOnly(client, args) {
  const walletType = args.walletType ?? 'operating';
  const name = walletType === 'trust' ? 'Trust wallet' : 'Operating wallet';
  const existing = await readWallet(client, args.tenantId, args.environment, walletType);
  if (args.skipProviderFetch && existing) return existing;

  const list = await moovFetch(`/accounts/${args.accountId}/wallets`, {
    scopes: walletScopes.read(args.accountId),
    fetchImpl: args.fetchImpl,
  });
  let wallet;
  if (existing?.provider_wallet_id) {
    wallet = (list ?? []).find((w) => (w?.walletID ?? w?.walletId) === existing.provider_wallet_id);
    if (!wallet) return { error: 'wallet_mismatch' };
  } else {
    const other = await readWallet(client, args.tenantId, args.environment, walletType === 'trust' ? 'operating' : 'trust');
    const taken = other?.provider_wallet_id;
    const candidates = (list ?? []).filter((w) => (w?.walletID ?? w?.walletId) !== taken);
    wallet = selectProviderWallet(candidates, walletType, null);
  }
  if (!wallet) return { error: 'wallet_not_found' };
  const provider = walletBalances(wallet);
  if (!provider.walletID) return { error: 'wallet_not_found' };
  const pmId = await walletPaymentMethodId(args.accountId, provider.walletID, args.fetchImpl);

  return withProviderBalance((await client.query(
    `INSERT INTO public.payment_wallets
      (tenant_id, provider, environment, wallet_type, name, provider_wallet_id,
       provider_account_id, provider_payment_method_id, available_cents, pending_cents,
       status, last_synced_at)
     VALUES ($1::uuid, '${paymentProvider()}', $2, $3, $4, $5, $6, $7, $8, $9, 'active', now())
     ON CONFLICT (tenant_id, provider, environment, wallet_type) DO UPDATE SET
       provider_wallet_id = EXCLUDED.provider_wallet_id,
       provider_account_id = EXCLUDED.provider_account_id,
       provider_payment_method_id = COALESCE(EXCLUDED.provider_payment_method_id, payment_wallets.provider_payment_method_id),
       available_cents = EXCLUDED.available_cents,
       pending_cents = EXCLUDED.pending_cents,
       status = 'active',
       last_synced_at = now()
     RETURNING *`,
    [args.tenantId, args.environment, walletType, name, provider.walletID,
      args.accountId, pmId, provider.availableCents, provider.pendingCents],
  )).rows[0], provider);
}

export async function writeLedgerEntry(client, entry) {
  try {
    await client.query(
      `INSERT INTO public.payment_wallet_ledger
        (wallet_id, tenant_id, direction, entry_type, amount_cents, sub_ledger_id,
         transfer_id, transfer_group_id, claim_id, check_id, provider_transfer_id,
         reference, memo, created_by)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [
        entry.wallet_id, entry.tenant_id, entry.direction, entry.entry_type, entry.amount_cents,
        entry.sub_ledger_id ?? null, entry.transfer_id ?? null, entry.transfer_group_id ?? null,
        entry.claim_id ?? null, entry.check_id ?? null, entry.provider_transfer_id ?? null,
        entry.reference ?? null, entry.memo ?? null, entry.created_by ?? null,
      ],
    );
    return { applied: true };
  } catch (error) {
    if (error.code === '23505') return { applied: false };
    return { applied: false, error: error.message };
  }
}

export async function postTransferLedger(client, transfer, status, providerTransferId) {
  if (!transfer.wallet_id) return;
  const amount = Number(transfer.amount_cents || 0);
  if (!Number.isFinite(amount) || amount <= 0) return;
  const incoming = transfer.leg_role === 'wallet_funding' || transfer.leg_role === 'parent';
  if (status === 'completed') {
    await writeLedgerEntry(client, {
      wallet_id: transfer.wallet_id,
      tenant_id: transfer.tenant_id,
      direction: incoming ? 'credit' : 'debit',
      entry_type: incoming ? (transfer.leg_role === 'parent' ? 'settlement_received' : 'funding') : 'payout',
      amount_cents: amount,
      transfer_id: transfer.id,
      transfer_group_id: transfer.transfer_group_id ?? null,
      claim_id: transfer.claim_id ?? null,
      check_id: transfer.check_id ?? null,
      provider_transfer_id: providerTransferId ?? null,
      reference: `transfer:${transfer.id}`,
      memo: transfer.description ?? null,
    });
    return;
  }
  if (['failed', 'returned', 'reversed', 'canceled', 'cancelled'].includes(status)) {
    const posted = (await client.query(
      `SELECT id FROM public.payment_wallet_ledger WHERE reference = $1 LIMIT 1`,
      [`transfer:${transfer.id}`],
    )).rows[0];
    if (!posted) return;
    await writeLedgerEntry(client, {
      wallet_id: transfer.wallet_id,
      tenant_id: transfer.tenant_id,
      direction: incoming ? 'debit' : 'credit',
      entry_type: 'reversal',
      amount_cents: amount,
      transfer_id: transfer.id,
      transfer_group_id: transfer.transfer_group_id ?? null,
      claim_id: transfer.claim_id ?? null,
      check_id: transfer.check_id ?? null,
      provider_transfer_id: providerTransferId ?? null,
      reference: `transfer:${transfer.id}:reversal`,
      memo: `Reversed (${status})${transfer.description ? ` — ${transfer.description}` : ''}`,
    });
  }
}
