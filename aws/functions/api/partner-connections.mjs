/**
 * Partner API connections, managed by the platform owner (route partner-api-connections).
 *
 * A connection lets another system (ClaimTitan first) call the partner API (partner-api.mjs) for one company with an
 * API key. Only the platform owner creates, lists, changes or revokes one; SQL 187
 * (aws/workflows/sql/187_partner_api_connections.sql) enforces that inside each function, so this route adds no rule of
 * its own: it checks the shape of the request, generates the key and passes the rest on.
 *
 *   { action: 'list', tenant_id? }                                             every connection, or one company's
 *   { action: 'create', tenant_id, acting_user_id, partner, label, webhook_url?, company_access? }
 *                                                                              a new connection and its API key
 *   { action: 'set_webhook', connection_id, webhook_url }                      set (https) or clear (null) the address
 *   { action: 'revoke', connection_id }                                        the key stops working at once
 *   { action: 'webhook_secret', connection_id }                                the connection's webhook signing secret
 *
 * `company_access: true` makes a key that reads every check of its own company, which Zapier needs, instead of only the
 * checks it filed (SQL 209, aws_partner_api_enable_company_scope, in the same transaction: a key is created with that
 * access or not at all). It is chosen when the key is created and undone only by revoking it. Where SQL 209 is not
 * applied the request answers 503 and nothing is created. The list does not say which keys have it; the key itself does
 * (GET /partner/v1/me).
 *
 * The key is `cops_<key id>_<secret>`, generated here from the system's random source. Only the key id and the
 * SHA-256 of the secret are stored; the full key is in the answer to `create` once and nowhere else, so it cannot be
 * shown again: a lost key is replaced by revoking the connection and creating another. The key is never logged.
 *
 * The webhook signing secret is not stored anywhere: partner-webhook-sender.mjs derives it from the environment's
 * signing key (Secrets Manager) and the connection's id and secret version, and `webhook_secret` derives the same value
 * for the platform owner to hand to the partner. It is answered only after SQL 187's list function accepted the caller
 * as the platform owner, only for an active connection, and it is never logged. The signing key itself never leaves
 * the function.
 *
 * Runs as the verified sign-in (withIdentity: request.app_user_id from the Cognito identity mapping, never from the
 * body), one DEFINER call in a transaction (two for a key with company access); `list` reads and commits nothing.
 */
import { createHash, randomBytes } from 'node:crypto';
import { ignoredSpoof, parseBody, resolveClaims, withIdentity } from './data.mjs';

export const PARTNER_CONNECTIONS_ROUTE = 'partner-api-connections';
export const PARTNER_CONNECTION_ACTIONS = Object.freeze(['list', 'create', 'set_webhook', 'revoke', 'webhook_secret']);
export const PARTNER_KEY_ID_LENGTH = 24;
export const PARTNER_KEY_SECRET_LENGTH = 48;

export const PARTNER_LIST_SQL = 'SELECT public.aws_partner_api_list_connections($1::uuid) AS result';
export const PARTNER_CREATE_SQL =
  'SELECT public.aws_partner_api_create_connection($1::uuid, $2::uuid, $3::text, $4::text, $5::text, $6::text, $7::text) AS result';
export const PARTNER_COMPANY_ACCESS_SQL = 'SELECT public.aws_partner_api_enable_company_scope($1::uuid) AS result';
export const PARTNER_SET_WEBHOOK_SQL = 'SELECT public.aws_partner_api_set_webhook($1::uuid, $2::text) AS result';
export const PARTNER_REVOKE_SQL = 'SELECT public.aws_partner_api_revoke_connection($1::uuid) AS result';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PARTNER_RE = /^[a-z][a-z0-9_]{1,39}$/;
const WEBHOOK_RE = /^https:\/\/\S+$/;

const refuse = (statusCode, error, message, spoof) => ({ ok: false, statusCode, error, message, spoofFieldsIgnored: spoof });

/** Letters and digits drawn evenly from random bytes (a byte that would favour some characters is thrown away). */
export const randomAlphanumeric = (length, bytes = randomBytes) => {
  const limit = 256 - (256 % ALPHABET.length);
  let out = '';
  while (out.length < length) {
    for (const byte of bytes(length * 2)) {
      if (byte >= limit) continue;
      out += ALPHABET[byte % ALPHABET.length];
      if (out.length === length) break;
    }
  }
  return out;
};

/** A new key: what the partner is given once (`apiKey`) and what is stored (`keyId`, `keyHash`). */
export const generatePartnerKey = (bytes = randomBytes) => {
  const keyId = randomAlphanumeric(PARTNER_KEY_ID_LENGTH, bytes);
  const secret = randomAlphanumeric(PARTNER_KEY_SECRET_LENGTH, bytes);
  return {
    keyId,
    keyHash: createHash('sha256').update(secret, 'utf8').digest('hex'),
    apiKey: `cops_${keyId}_${secret}`,
  };
};

const uuidField = (body, name, { required = true } = {}) => {
  const value = body?.[name];
  if (value === undefined || value === null || value === '') {
    return required ? { error: `invalid_${name}`, message: `${name} is required` } : { value: null };
  }
  if (typeof value !== 'string' || !UUID_RE.test(value)) return { error: `invalid_${name}`, message: `${name} must be an id` };
  return { value: value.toLowerCase() };
};

const webhookField = (body) => {
  const value = body?.webhook_url;
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) return { value: null };
  if (typeof value !== 'string' || value.trim().length > 2000 || !WEBHOOK_RE.test(value.trim())) {
    return { error: 'invalid_webhook_url', message: 'webhook_url must be an https address of at most 2000 characters' };
  }
  return { value: value.trim() };
};

/** The request in one fixed shape, checked with the same rules SQL 187 applies. */
export function parsePartnerConnectionRequest(body = {}) {
  const action = body?.action;
  if (typeof action !== 'string' || !PARTNER_CONNECTION_ACTIONS.includes(action)) {
    return { error: 'invalid_action', message: `action must be one of ${PARTNER_CONNECTION_ACTIONS.join(', ')}` };
  }
  if (action === 'list') {
    const tenant = uuidField(body, 'tenant_id', { required: false });
    return tenant.error ? tenant : { action, tenantId: tenant.value };
  }
  if (action === 'create') {
    const tenant = uuidField(body, 'tenant_id');
    if (tenant.error) return tenant;
    const actingUser = uuidField(body, 'acting_user_id');
    if (actingUser.error) return actingUser;
    const partner = typeof body.partner === 'string' ? body.partner.trim().toLowerCase() : '';
    if (!PARTNER_RE.test(partner)) {
      return { error: 'invalid_partner', message: 'partner is a short name: a letter, then letters, digits or underscores (2 to 40 characters)' };
    }
    const label = typeof body.label === 'string' ? body.label.trim() : '';
    if (label.length < 1 || label.length > 120) return { error: 'invalid_label', message: 'label is required (1 to 120 characters)' };
    const webhook = webhookField(body);
    if (webhook.error) return webhook;
    // Never guessed from another value: a key that reads the whole company is asked for with exactly `true`.
    const companyAccess = body.company_access ?? false;
    if (typeof companyAccess !== 'boolean') return { error: 'invalid_company_access', message: 'company_access must be true or false' };
    return { action, tenantId: tenant.value, actingUserId: actingUser.value, partner, label, webhookUrl: webhook.value, companyAccess };
  }
  const connection = uuidField(body, 'connection_id');
  if (connection.error) return connection;
  if (action === 'revoke' || action === 'webhook_secret') return { action, connectionId: connection.value };
  if (!Object.hasOwn(body, 'webhook_url')) {
    return { error: 'invalid_webhook_url', message: 'Send webhook_url: an https address, or null to clear it' };
  }
  const webhook = webhookField(body);
  if (webhook.error) return webhook;
  return { action, connectionId: connection.value, webhookUrl: webhook.value };
}

const SQL_MESSAGES = Object.freeze({
  invalid_partner: 'The partner name was refused.',
  invalid_label: 'The label was refused.',
  invalid_key: 'The key could not be saved. Nothing was created; try again.',
  invalid_webhook_url: 'webhook_url must be an https address of at most 2000 characters.',
  invalid_acting_user: 'That user is not a member of the company.',
  too_many_connections: 'This company already has 10 active connections. Revoke one first.',
  connection_revoked: 'This connection is revoked and cannot be changed.',
  tenant_not_found: 'No such company.',
  connection_not_found: 'No such connection.',
});

/** SQL 187's refusals -> an API answer; anything else is a 500 without details. */
export function mapPartnerConnectionSqlError(error, spoof) {
  const code = error?.code || null;
  const name = String(error?.message || '').match(/^[a-z_]{3,60}$/) ? String(error.message) : null;
  if (code === '42501') return refuse(403, 'not_authorized', 'Only the platform owner manages partner API connections.', spoof);
  if (code === '22023') return refuse(400, SQL_MESSAGES[name] ? name : 'invalid_request', SQL_MESSAGES[name] || 'The request was refused.', spoof);
  if (code === 'P0002') return refuse(404, SQL_MESSAGES[name] ? name : 'not_found', SQL_MESSAGES[name] || 'Not found.', spoof);
  if (code === '23505') return refuse(409, 'conflict', 'The connection could not be created. Nothing was saved; try again.', spoof);
  if (code === '42883') {
    // SQL 187 is not applied in this environment.
    return refuse(503, 'partner_api_unavailable', 'Partner API connections are not available yet. Nothing was saved.', spoof);
  }
  return refuse(500, 'partner_connection_failed', 'The request could not be completed.', spoof);
}

const logFailure = (event, request, error) => {
  console.error(JSON.stringify({
    service: 'checksops-api',
    event: 'partner_api_connection_failed',
    action: request.action,
    connectionId: request.connectionId || null,
    tenantId: request.tenantId || null,
    sqlstate: error?.code || null,
    requestId: event?.requestContext?.requestId || null,
  }));
};

/**
 * The signing key of this environment, read the way the sender reads it. The sender module is loaded on demand: it is
 * only needed for this one action, and a package that does not carry the sender yet (ERR_MODULE_NOT_FOUND) answers
 * "not available" instead of failing every connection request at load time.
 */
export async function loadPartnerWebhookSigning() {
  let sender;
  try {
    sender = await import('./partner-webhook-sender.mjs');
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') return { ok: false, error: 'partner_webhook_sender_not_installed' };
    throw error;
  }
  const secretId = sender.partnerWebhookSecretId();
  if (!secretId) return { ok: false, error: 'partner_webhook_not_configured' };
  let parsed;
  try {
    const secrets = await import('./secrets.mjs');
    parsed = sender.parsePartnerWebhookSecret(await secrets.getSecretStringFromAws(secretId));
  } catch {
    parsed = { ok: false, error: 'partner_webhook_secret_unavailable' };
  }
  if (!parsed.ok) return { ok: false, error: parsed.error };
  return { ok: true, derive: (connectionId, version) => sender.connectionSigningSecret(parsed.signingKey, connectionId, version) };
}

/**
 * Lets the connection just created read its whole company, in the same transaction. Returns a refusal (withIdentity then
 * rolls the new connection back) or null.
 */
async function giveCompanyAccess({ client, connection, request, event, spoof }) {
  try {
    const result = (await client.query(PARTNER_COMPANY_ACCESS_SQL, [connection.connection_id])).rows[0]?.result;
    if (result?.ok && result.company_scope === true) return null;
    logFailure(event, request, { code: 'no_row' });
    return refuse(500, 'partner_connection_failed', 'The connection could not be created.', spoof);
  } catch (error) {
    if (error?.code !== '42883') throw error;
    // SQL 209 is not applied in this environment.
    logFailure(event, request, error);
    return refuse(503, 'company_access_unavailable', 'Keys that read the whole company are not available yet. Nothing was created.', spoof);
  }
}

/** The one DEFINER call (two for a key with company access), inside withIdentity's transaction (request.app_user_id already set). */
export async function runPartnerConnections({
  client, body, spoof, request, event, generateKey = generatePartnerKey, loadWebhookSigning = loadPartnerWebhookSigning,
}) {
  const parsed = request || parsePartnerConnectionRequest(body);
  if (parsed.error) return refuse(400, parsed.error, parsed.message, spoof);
  try {
    if (parsed.action === 'list') {
      const connections = (await client.query(PARTNER_LIST_SQL, [parsed.tenantId])).rows[0]?.result || [];
      return { ok: true, statusCode: 200, connections, spoofFieldsIgnored: spoof };
    }
    if (parsed.action === 'create') {
      const key = generateKey();
      const connection = (await client.query(PARTNER_CREATE_SQL, [
        parsed.tenantId, parsed.actingUserId, parsed.partner, parsed.label, key.keyId, key.keyHash, parsed.webhookUrl,
      ])).rows[0]?.result;
      if (!connection?.ok || !connection.connection_id) {
        logFailure(event, parsed, { code: 'no_row' });
        return refuse(500, 'partner_connection_failed', 'The connection could not be created.', spoof);
      }
      if (parsed.companyAccess) {
        const refused = await giveCompanyAccess({ client, connection, request: parsed, event, spoof });
        if (refused) return refused;
      }
      const { ok: _ok, ...fields } = connection;
      // The only time the key leaves the API: the answer to the platform owner who created the connection.
      return { ok: true, statusCode: 201, connection: { ...fields, company_access: parsed.companyAccess }, api_key: key.apiKey, api_key_shown_once: true, spoofFieldsIgnored: spoof };
    }
    if (parsed.action === 'webhook_secret') {
      // SQL 187's list refuses anyone but the platform owner (42501) before anything is derived.
      const connections = (await client.query(PARTNER_LIST_SQL, [null])).rows[0]?.result || [];
      const connection = connections.find((c) => String(c?.connection_id || '').toLowerCase() === parsed.connectionId);
      if (!connection) return refuse(404, 'connection_not_found', SQL_MESSAGES.connection_not_found, spoof);
      if (connection.status !== 'active') return refuse(400, 'connection_revoked', SQL_MESSAGES.connection_revoked, spoof);
      const signing = await loadWebhookSigning();
      if (!signing.ok) {
        logFailure(event, parsed, { code: signing.error });
        return refuse(503, 'partner_webhook_unavailable', 'The webhook signing secret is not available in this environment yet.', spoof);
      }
      return {
        ok: true,
        statusCode: 200,
        connection_id: connection.connection_id,
        webhook_secret: signing.derive(connection.connection_id, connection.webhook_secret_version),
        webhook_secret_version: connection.webhook_secret_version,
        webhook_url: connection.webhook_url ?? null,
        spoofFieldsIgnored: spoof,
      };
    }
    const sql = parsed.action === 'revoke' ? PARTNER_REVOKE_SQL : PARTNER_SET_WEBHOOK_SQL;
    const params = parsed.action === 'revoke' ? [parsed.connectionId] : [parsed.connectionId, parsed.webhookUrl];
    const result = (await client.query(sql, params)).rows[0]?.result;
    if (!result?.ok) {
      logFailure(event, parsed, { code: 'no_row' });
      return refuse(500, 'partner_connection_failed', 'The request could not be completed.', spoof);
    }
    const { ok: _ok, ...fields } = result;
    return { ok: true, statusCode: 200, ...fields, spoofFieldsIgnored: spoof };
  } catch (error) {
    logFailure(event, parsed, error);
    return mapPartnerConnectionSqlError(error, spoof);
  }
}

export async function handlePartnerConnections(event, deps = {}) {
  // A sign-in first (401 without one), then the body, then the database.
  const claims = await (deps.resolveClaims || resolveClaims)(event);
  if (!claims.ok) return claims;
  const body = parseBody(event);
  const request = parsePartnerConnectionRequest(body);
  if (request.error) return refuse(400, request.error, request.message, ignoredSpoof(event, body));
  const write = request.action !== 'list' && request.action !== 'webhook_secret';
  return (deps.withIdentity || withIdentity)(
    event,
    (ctx) => runPartnerConnections({ ...ctx, request, event, generateKey: deps.generateKey, loadWebhookSigning: deps.loadWebhookSigning }),
    { write, commit: write, ...deps },
  );
}
