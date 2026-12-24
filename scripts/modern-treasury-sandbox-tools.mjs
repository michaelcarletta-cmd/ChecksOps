/** What the by-hand Modern Treasury Sandbox checks share: running parts, waiting, and calling through the plug. */
import { randomUUID } from 'node:crypto';
import { ModernTreasuryError } from '../aws/functions/api/providers/modern-treasury/client.mjs';
import { buildCustomerAccount } from '../aws/functions/api/providers/modern-treasury/requests.mjs';
import { MoovError, moovFetch, withMoovContext } from '../aws/functions/api/providers/parity/moov-client.mjs';
import { waiter, word } from './modern-treasury-sandbox-check.mjs';

export const stop = (message, code) => { throw new ModernTreasuryError(message, { code }); };

/** What went wrong, without provider text. */
export function reason(error) {
  if (error instanceof MoovError) {
    let code = null;
    try { code = (typeof error.body === 'string' ? JSON.parse(error.body) : error.body)?.error; } catch { /* no code */ }
    return `answered ${error.status}${word(code) ? ` ${word(code)}` : ''}`;
  }
  if (error instanceof ModernTreasuryError) {
    return [error.message, ...['code', 'parameter'].filter((k) => word(error[k])).map((k) => `${k}=${word(error[k])}`), ...(error.uncertain ? ['unclear'] : [])].join(' ');
  }
  return 'unexpected error';
}

export function checkTools({ client, connectionId = null, log, tries, waitMs, sleep }) {
  const until = waiter({ tries, waitMs, ...(sleep ? { sleep } : {}) });
  const results = {};
  /** Runs one part. A part whose needs failed is skipped, not guessed at. */
  const part = async (name, needs, title, run) => {
    const missing = needs.filter((n) => !results[n]);
    if (missing.length) { results[name] = null; log(`SKIPPED  ${title} (needs: ${missing.join(', ')})`); return; }
    try {
      results[name] = await run() ?? true;
      log(`OK       ${title}`);
    } catch (error) {
      results[name] = null;
      log(`FAILED   ${title}: ${reason(error)}`);
    }
  };
  /** A made-up company on a business that is already approved. */
  const open = async (name, legalEntityId) => {
    const tenantId = randomUUID();
    const party = await client.post('/api/counterparties', {
      name, external_id: tenantId, legal_entity_id: legalEntityId, metadata: { checksops_tenant_id: tenantId },
    }, randomUUID());
    const wallet = await client.post('/api/internal_accounts', buildCustomerAccount({ tenantId, legalEntityId, connectionId, name }), randomUUID());
    await until('the account to open', () => client.get(`/api/internal_accounts/${wallet.id}`), (a) => a.status === 'active', (a) => word(a?.status));
    return { tenantId, accountId: party.id, walletId: wallet.id };
  };
  /** ChecksOps' own Moov request function. The stand-in keys are never used: the adapter answers every request itself. */
  const through = (adapter) => (path, options = {}) => withMoovContext(
    { environment: 'sandbox', sandboxPublicKey: 'unused', sandboxSecretKey: 'unused', fetchImpl: adapter },
    () => moovFetch(path, { scopes: ['/practice'], ...options }),
  );
  return { until, results, part, open, through };
}
