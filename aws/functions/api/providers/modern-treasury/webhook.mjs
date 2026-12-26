/**
 * Modern Treasury webhooks. X-Signature is the hex HMAC-SHA256 of the raw body with the webhook key.
 *
 * The signature carries no time, so an old message can be sent again. As with Moov
 * (moov-webhook-confirm.mjs) the message is only a hint: the caller reads the named resource back
 * from Modern Treasury and applies that. X-Webhook-ID is not signed, so it is for logs only.
 */
import { hmacHex, header, rawEventBody, safeEqual } from '../hmac.mjs';
import { isId } from './client.mjs';

const RESOURCES = new Map([
  ['payment_order', '/api/payment_orders/'],
  ['incoming_payment_detail', '/api/incoming_payment_details/'],
  ['internal_account', '/api/internal_accounts/'],
  ['legal_entity', '/api/legal_entities/'],
]);

export function readModernTreasuryWebhook(event, webhookKey) {
  if (!webhookKey) return { ok: false, reason: 'missing_webhook_secret' };
  const signature = header(event, 'x-signature');
  if (!signature) return { ok: false, reason: 'missing_signature_headers' };
  const rawBody = rawEventBody(event);
  if (!safeEqual(String(signature), hmacHex(webhookKey, rawBody))) return { ok: false, reason: 'invalid_signature' };

  let payload;
  try { payload = JSON.parse(rawBody); } catch { return { ok: false, reason: 'malformed_webhook' }; }
  // A payment the bank sent back is announced as a "return" that names the payment.
  const returned = payload?.data?.object === 'return' && payload.data.returnable_type === 'payment_order';
  const kind = returned ? 'payment_order' : payload?.data?.object;
  const id = returned ? payload.data.returnable_id : payload?.data?.id;
  if (payload?.data?.live_mode !== false) return { ok: false, reason: 'not_test_mode' };
  const base = RESOURCES.get(kind);
  if (!base || !isId(id)) return { ok: true, ignored: true, deliveryId: header(event, 'x-webhook-id') };
  return {
    ok: true,
    ignored: false,
    resource: { kind, id, path: `${base}${id}` },
    eventName: typeof payload.event === 'string' ? payload.event : null,
    deliveryId: header(event, 'x-webhook-id'),
  };
}
