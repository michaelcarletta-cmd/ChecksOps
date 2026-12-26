/**
 * The update listener: takes one Modern Treasury webhook and records what changed. Records only; it never moves money.
 *
 * Off, and not connected: no route calls it. When it is connected it still answers 404 unless both switches are on
 * (AWS_MODERN_TREASURY_WEBHOOK_ENABLED and the Sandbox switch, which works on staging only).
 *
 * It keeps the rules of the Moov listener (providers/webhooks.mjs) and reuses its parts:
 *   - a wrong signature is refused and stores nothing;
 *   - the message is a hint: the payment, company or payee is read back from Modern Treasury, and only that is recorded;
 *   - each message is recorded once, in the same database step as its effect;
 *   - payments are written only by the database function the Moov listener uses (SQL 109). It never moves a payment
 *     backwards, keeps the bank's return code, and is asked for test rows only here.
 *
 * Their rules (Webhooks reference, read 2026-12-24): answer 2xx within 5 seconds; a failed delivery is tried again, and
 * after 15 failures (about a day and a half) they pause the address. So a failure is answered only when trying again can
 * help. A message that can never be used is accepted and set aside, or one of them would stop all the others.
 */
import { createHash } from 'node:crypto';
import { buildWriteClientConfig } from '../../db-health.mjs';
import { rawEventBody } from '../hmac.mjs';
import { MoovConfirmationRetry, confirmMoovWebhookPayload } from '../moov-webhook-confirm.mjs';
import { applyProductionMoovTransferWebhook } from '../moov-transfer-webhook.mjs';
import { applyOnboardingWebhookStatus } from '../onboarding/webhook-status.mjs';
import { withPaymentProvider } from '../payment-provider.mjs';
import { ModernTreasuryError, modernTreasurySandboxEnabled } from './client.mjs';
import { ADAPTER_HOST, createMoovAdapter, moovAccountEventFrom, moovEventFrom } from './moov-adapter.mjs';
import { readModernTreasuryWebhook } from './webhook.mjs';

export const PROVIDER = 'modern_treasury';
/** For every read of one message together, so the answer leaves inside their 5 seconds. */
export const READ_BACK_MS = 2_500;
const DATABASE_MS = 2_000;
/** A message can beat ChecksOps' own save of the payment it is about. A payment this new is asked for again. */
export const NEW_PAYMENT_MS = 2 * 60_000;

export const modernTreasuryWebhookEnabled = (env = process.env) => env.AWS_MODERN_TREASURY_WEBHOOK_ENABLED === 'true' && modernTreasurySandboxEnabled(env);

/** The body is what they sign, so the key comes from it and not from a header. */
const sha256 = (rawBody) => createHash('sha256').update(rawBody).digest('hex');
const reply = (statusCode, fields) => ({ ok: statusCode < 300, statusCode, provider: PROVIDER, ...fields });
/** Trying again can help. */
class TryAgain extends Error {
  constructor(code) { super(code); this.code = code; }
}

/**
 * `client` is a Modern Treasury client, `webhookKey` the key of this webhook address, and `openDatabase(config)` gives a
 * PostgreSQL client. All three are passed in: this file loads no secret by itself.
 */
export async function handleModernTreasuryWebhook(event, {
  client, webhookKey, loadCredentials, openDatabase, env = process.env, now = Date.now,
}) {
  if (!modernTreasuryWebhookEnabled(env)) return reply(404, { error: 'not_found' });
  const webhook = readModernTreasuryWebhook(event, webhookKey);
  if (!webhook.ok) {
    // Our own missing key is our fault: they should send it again once it is set.
    if (webhook.reason === 'missing_webhook_secret') return reply(503, { error: webhook.reason });
    const unsigned = ['missing_signature_headers', 'invalid_signature'].includes(webhook.reason);
    return reply(unsigned ? 401 : 400, { error: webhook.reason });
  }
  if (webhook.ignored || !['payment_order', 'legal_entity'].includes(webhook.resource.kind)) {
    return reply(200, { applied: false, skipped: 'not_used' });
  }

  const key = `body:${sha256(rawEventBody(event))}`;
  const deadline = AbortSignal.timeout(READ_BACK_MS);
  const reader = {
    ...client,
    get: (path, options) => client.get(path, { ...options, signal: deadline }),
    list: (path, query, options) => client.list(path, query, { ...options, signal: deadline }),
  };
  const adapter = createMoovAdapter({ client: reader, bankPulls: false });

  let db = null;
  let committed = false;
  try {
    db = openDatabase(buildWriteClientConfig(await loadCredentials(), { queryTimeoutMillis: DATABASE_MS }));
    await db.connect();
    await db.query('BEGIN');
    await db.query('SET TRANSACTION READ WRITE');
    await db.query("SELECT set_config('request.provider_webhook', '1', true)");
    // One at a time for each payment, company or payee. Without this, an older answer could be saved over a newer one.
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${PROVIDER}:${webhook.resource.id}`]);
    const stored = (await db.query(
      `INSERT INTO public.aws_provider_webhook_receipts
         (provider, external_event_id, event_type, payload_sha256, mapped_tenant_id, mapped_internal_id, dry_run)
       VALUES ($1, $2, $3, $4, NULL, NULL, false)
       ON CONFLICT (provider, external_event_id) DO NOTHING
       RETURNING id`,
      [PROVIDER, key, `${webhook.resource.kind}.${webhook.eventName ?? 'unknown'}`.slice(0, 120), key.slice('body:'.length)],
    )).rows[0];
    if (!stored) {
      await db.query('ROLLBACK');
      committed = true;
      return reply(200, { applied: false, duplicate: true });
    }

    const result = await withPaymentProvider(PROVIDER, () => record(db));
    const end = await db.query('COMMIT');
    // PostgreSQL answers ROLLBACK when an earlier statement failed quietly. Then nothing was saved.
    if (end?.command && end.command !== 'COMMIT') throw new TryAgain('not_saved');
    committed = true;
    return reply(200, { duplicate: false, ...result });
  } catch (error) {
    if (db && !committed) await db.query('ROLLBACK').catch(() => {});
    const known = error instanceof TryAgain || error instanceof MoovConfirmationRetry || error instanceof ModernTreasuryError;
    // Never the error's own words: they can hold database or bank details.
    return reply(503, { error: known ? String(error.code ?? 'provider_unavailable') : 'not_saved' });
  } finally {
    try { await db?.end(); } catch { /* already closed */ }
  }

  async function record(database) {
    let hint;
    try {
      hint = moovEventFrom(webhook) ?? await moovAccountEventFrom(webhook, reader);
    } catch (error) {
      if (error instanceof ModernTreasuryError && error.status === 404) return { applied: false, skipped: 'not_found_there' };
      throw error;
    }
    // For example an owner of a company: the company gets its own message.
    if (!hint) return { applied: false, skipped: 'no_matching_account' };

    const confirmed = await confirmMoovWebhookPayload(hint, {
      environment: 'sandbox',
      fetchImpl: adapter,
      // Stand-ins: the adapter answers every request itself and never looks at them.
      secrets: { MOOV_SANDBOX_PUBLIC_KEY: 'unused', MOOV_SANDBOX_SECRET_KEY: 'unused', MOOV_SANDBOX_PLATFORM_ACCOUNT_ID: 'unused' },
    });
    if (!confirmed.ok) {
      // Wrong or missing keys are ours to fix, so the update must not be lost.
      if (confirmed.skipped === 'provider_confirmation_unconfigured' || [401, 403].includes(confirmed.status)) throw new TryAgain('provider_keys_refused');
      return { applied: false, skipped: confirmed.skipped };
    }
    if (confirmed.resource !== 'transfer') {
      await database.query("SELECT set_config('request.provider_webhook_apply', '1', true)");
      const save = (eventType, data) => applyOnboardingWebhookStatus(database, {
        environment: 'sandbox', eventType, providerAccountId: hint.accountID, data,
      });
      const saved = await save(hint.type, confirmed.payload.data);
      // Moov sends one more message for each thing a company may do. Modern Treasury does not, so they are read here.
      // Without them an approved company would keep showing as pending.
      if (saved.applied) {
        const answer = await adapter(`${ADAPTER_HOST}/accounts/${hint.accountID}/capabilities`);
        if (!answer.ok) throw new TryAgain('capabilities_not_read');
        for (const { capability, status } of await answer.json()) await save('capability.updated', { capabilityID: capability, status });
      }
      return { applied: Boolean(saved.applied), ...(saved.skipped ? { skipped: saved.skipped } : {}) };
    }

    // The name says production because that is where Moov uses it. The environment decides which rows it may touch.
    const saved = await applyProductionMoovTransferWebhook(database, confirmed.payload, { eventId: key, environment: 'sandbox', log: {} });
    if (saved.skipped === 'status_writer_unavailable') throw new TryAgain('status_writer_unavailable');
    if (saved.skipped === 'unknown_transfer') {
      const age = now() - Date.parse(confirmed.payload.data.createdOn);
      if (!(age > NEW_PAYMENT_MS)) throw new TryAgain('payment_not_saved_yet');
      // Not one of ours: the small deposits that check a bank, or a payment made by hand in their dashboard.
      return { applied: false, skipped: 'unknown_payment' };
    }
    return { applied: saved.applied, ...(saved.skipped ? { skipped: saved.skipped } : {}) };
  }
}
