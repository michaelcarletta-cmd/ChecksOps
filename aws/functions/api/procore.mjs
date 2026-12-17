/**
 * Procore connection (procore-connection): a company connects its Procore account to ChecksOps with Procore's
 * OAuth 2.0 authorization code flow ("User Level Authentication" in the Procore Developer Portal), and ChecksOps
 * reads that company's Procore projects. Read-only toward Procore: nothing here writes to Procore.
 *
 * Owner 2026-12-17: "I want to work on integration with Procore", chose User Level Authentication for the app's
 * first version, saved the sandbox app's Client ID and Secret in checksops/staging/providers/procore-sandbox, set the
 * redirect URI https://staging.checksops.com/integrations/procore/callback, then "yes start building the connect
 * procore PR".
 *
 * Where things live:
 *   app credentials  checksops/staging/providers/procore-sandbox   SecretString {"client_id", "client_secret"}
 *                    (saved by the owner; the API only reads it)
 *   a company's      checksops/staging/procore-tenant/<tenant_id>   SecretString {"access_token", "refresh_token",
 *   connection                                                        "expires_at", "connected_at", "connected_by",
 *                                                                     "procore_user": {id, login, name}}
 *   IAM              ProcoreTenantSecrets on the staging API role (a separate IAM step, not in this change): Get on the app secret;
 *                    Create, Describe, Get, Put on the company path. No delete.
 * Tokens are never written to the database, a log, an audit row or a reply. The website only learns whether a
 * company is connected, when, and as which Procore user.
 *
 * Only staging is configured: the Procore sandbox (login-sandbox.procore.com, sandbox.procore.com). Production
 * answers 503 procore_not_configured until a later, reviewed step adds its Procore app and redirect address.
 *
 * Actions (POST /functions/v1/procore-connection, body { tenant_id, action, ... }); every action is for a member of
 * the company only (the platform owner is not a member and is refused like anyone else):
 *   status                    { available, connected, connected_at, procore_user }
 *   start                     { authorize_url }: the Procore sign-in page, with a signed, 10-minute state naming
 *                             this company and this user
 *   complete { code, state }  trades Procore's one-time code for tokens and saves them. The state must be one this
 *                             server signed, unexpired, for this company and for the same user who started it.
 *   disconnect                asks Procore to revoke the token (best effort) and clears the company's secret
 *   projects                  the Procore companies this connection can see and each one's projects (read-only)
 *
 * No database row is written: withIdentity runs read-only and only reads membership and the company's slug.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  CreateSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { withIdentity } from './data.mjs';
import { resolveTenantAccess } from './tenant-email-domain.mjs';

/** The app-services function name of this route. */
export const PROCORE_FUNCTION = 'procore-connection';
export const PROCORE_ACTIONS = Object.freeze(['status', 'start', 'complete', 'disconnect', 'projects']);
export const PROCORE_STATE_TTL_SECONDS = 600;
export const PROCORE_APP_CACHE_MS = 300_000;
/** A token this close to expiring is refreshed before use. */
export const PROCORE_REFRESH_MARGIN_SECONDS = 120;
export const PROCORE_HTTP_TIMEOUT_MS = 10_000;
/** At most this many Procore companies, and projects per company, are listed. */
export const PROCORE_MAX_COMPANIES = 10;
export const PROCORE_MAX_PROJECTS = 300;

/**
 * Per environment. CHECKSOPS_ENV staging -> staging. production / production-prep -> null (not configured yet).
 * Procore sandbox endpoints from Procore's docs (procore.github.io/documentation/development-environments,
 * quick-start-guide): sign-in and tokens on login-sandbox.procore.com, the REST API on sandbox.procore.com.
 */
export const PROCORE_ENVIRONMENTS = Object.freeze({
  staging: Object.freeze({
    environment: 'staging',
    procore: 'sandbox',
    appSecretId: 'checksops/staging/providers/procore-sandbox',
    tenantSecretPrefix: 'checksops/staging/procore-tenant/',
    loginBase: 'https://login-sandbox.procore.com',
    apiBase: 'https://sandbox.procore.com',
    redirectUri: 'https://staging.checksops.com/integrations/procore/callback',
  }),
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value) => UUID_RE.test(String(value || ''));
// Procore's authorization codes are short printable strings; anything else is refused before any call.
const CODE_RE = /^[A-Za-z0-9._~-]{1,512}$/;
const STATE_RE = /^[A-Za-z0-9_-]{1,1024}\.[A-Za-z0-9_-]{43}$/;

export const PROCORE_MESSAGES = Object.freeze({
  not_configured: 'Procore is not set up on this server yet. Nothing was changed.',
  not_member: 'Only a member of this company can manage its Procore connection.',
  not_connected: 'This company is not connected to Procore yet.',
  invalid_state: 'This Procore sign-in link is not valid or has expired. Start again from Settings.',
  state_mismatch: 'This Procore sign-in was started by a different user or company. Start again from Settings.',
  invalid_code: 'Procore did not send a valid sign-in code. Start again from Settings.',
  exchange_failed: 'Procore did not accept the sign-in. Start again from Settings.',
  procore_unreachable: 'We could not reach Procore. Try again in a minute.',
  reconnect_required: 'The Procore connection has expired. Connect Procore again.',
  secret_unreadable: 'We could not read this company\'s Procore connection. Nothing was changed.',
  secret_write_failed: 'We could not save the Procore connection. Nothing was saved.',
});

export const procoreConfig = (env = process.env.CHECKSOPS_ENV) => {
  const key = String(env || '').trim().toLowerCase();
  return PROCORE_ENVIRONMENTS[key] || null;
};

export const procoreTenantSecretName = (config, tenantId) => {
  if (!config || !isUuid(tenantId)) return null;
  return `${config.tenantSecretPrefix}${String(tenantId).toLowerCase()}`;
};

const refuse = (spoof, statusCode, error, extra = {}) => ({
  ok: false,
  statusCode,
  error,
  message: PROCORE_MESSAGES[error] || undefined,
  spoofFieldsIgnored: spoof,
  ...extra,
});

class ProcoreError extends Error {
  constructor(code, statusCode, detail = {}) {
    super(code);
    this.code = code;
    this.statusCode = statusCode;
    this.detail = detail;
  }
}

// ---------------------------------------------------------------- Secrets Manager

let defaultSm = null;
const sm = (deps) => {
  if (deps.secretsManager) return deps.secretsManager;
  if (!defaultSm) defaultSm = new SecretsManagerClient({ region: process.env.AWS_REGION || 'us-east-1' });
  return defaultSm;
};
const isNotFound = (error) => error?.name === 'ResourceNotFoundException'
  || error?.__type === 'ResourceNotFoundException';
const isExists = (error) => error?.name === 'ResourceExistsException';

const appCache = new Map();
export const clearProcoreCache = () => appCache.clear();

/** { client_id, client_secret } or null when the app secret is missing or incomplete. Throws on AccessDenied etc. */
export const loadProcoreApp = async (config, deps = {}) => {
  const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
  const hit = appCache.get(config.appSecretId);
  if (hit && nowMs - hit.at < PROCORE_APP_CACHE_MS) return hit.value;
  let value = null;
  try {
    const out = await sm(deps).send(new GetSecretValueCommand({ SecretId: config.appSecretId }));
    let parsed;
    try { parsed = JSON.parse(out?.SecretString || '{}'); } catch { parsed = {}; }
    const clientId = typeof parsed.client_id === 'string' ? parsed.client_id.trim() : '';
    const clientSecret = typeof parsed.client_secret === 'string' ? parsed.client_secret.trim() : '';
    value = clientId && clientSecret ? { client_id: clientId, client_secret: clientSecret } : null;
  } catch (error) {
    if (!isNotFound(error)) throw new ProcoreError('secret_unreadable', 503, { awsError: error?.name || null });
  }
  appCache.set(config.appSecretId, { at: nowMs, value });
  return value;
};

/** The company's stored connection (parsed), or null when it has none or it was disconnected. */
const readTenantConnection = async (config, tenantId, deps) => {
  const name = procoreTenantSecretName(config, tenantId);
  try {
    const out = await sm(deps).send(new GetSecretValueCommand({ SecretId: name }));
    let parsed;
    try { parsed = JSON.parse(out?.SecretString || '{}'); } catch { throw new ProcoreError('secret_unreadable', 503); }
    if (!parsed || typeof parsed.refresh_token !== 'string' || !parsed.refresh_token) return null;
    return parsed;
  } catch (error) {
    if (error instanceof ProcoreError) throw error;
    if (isNotFound(error)) return null;
    throw new ProcoreError('secret_unreadable', 503, { awsError: error?.name || null });
  }
};

const writeTenantSecret = async (config, tenantId, value, deps) => {
  const name = procoreTenantSecretName(config, tenantId);
  const SecretString = JSON.stringify(value);
  try {
    try {
      await sm(deps).send(new PutSecretValueCommand({ SecretId: name, SecretString }));
    } catch (error) {
      if (!isNotFound(error)) throw error;
      try {
        await sm(deps).send(new CreateSecretCommand({
          Name: name,
          SecretString,
          Description: 'ChecksOps: one company\'s Procore connection (procore-connection). Tokens only.',
        }));
      } catch (createError) {
        if (!isExists(createError)) throw createError;
        await sm(deps).send(new PutSecretValueCommand({ SecretId: name, SecretString }));
      }
    }
  } catch (error) {
    throw new ProcoreError('secret_write_failed', 503, { awsError: error?.name || null });
  }
};

// ---------------------------------------------------------------- OAuth state

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const stateKey = (app) => createHmac('sha256', app.client_secret).update('checksops-procore-oauth-state-v1').digest();

/** A signed state naming the company, the user, a nonce and an expiry. Nothing is stored. */
export const signProcoreState = (app, { tenantId, userId, nowMs = Date.now(), nonce = b64url(randomBytes(16)) }) => {
  const payload = b64url(JSON.stringify({
    t: String(tenantId).toLowerCase(),
    u: String(userId).toLowerCase(),
    n: nonce,
    e: Math.floor(nowMs / 1000) + PROCORE_STATE_TTL_SECONDS,
  }));
  const sig = b64url(createHmac('sha256', stateKey(app)).update(payload).digest());
  return `${payload}.${sig}`;
};

/** { tenantId, userId } for a state this server signed and that has not expired, else null. */
export const verifyProcoreState = (app, state, nowMs = Date.now()) => {
  if (typeof state !== 'string' || !STATE_RE.test(state)) return null;
  const [payload, sig] = state.split('.');
  // Compare the canonical text, not decoded bytes: base64url's last character carries unused bits, so several
  // spellings decode to the same bytes and only the one this server wrote is accepted.
  const want = Buffer.from(b64url(createHmac('sha256', stateKey(app)).update(payload).digest()));
  const got = Buffer.from(sig);
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  let parsed;
  try { parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return null; }
  if (!parsed || !isUuid(parsed.t) || !isUuid(parsed.u) || typeof parsed.e !== 'number') return null;
  if (Math.floor(nowMs / 1000) > parsed.e) return null;
  return { tenantId: parsed.t, userId: parsed.u };
};

export const procoreAuthorizeUrl = (config, app, state) => {
  const url = new URL('/oauth/authorize', config.loginBase);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', app.client_id);
  url.searchParams.set('redirect_uri', config.redirectUri);
  url.searchParams.set('state', state);
  return url.toString();
};

// ---------------------------------------------------------------- Procore HTTP

const httpFetch = (deps) => deps.fetch || globalThis.fetch;

const procoreRequest = async (deps, url, init = {}) => {
  let response;
  try {
    response = await httpFetch(deps)(url, { ...init, signal: AbortSignal.timeout(PROCORE_HTTP_TIMEOUT_MS) });
  } catch (error) {
    throw new ProcoreError('procore_unreachable', 502, { cause: error?.name || null });
  }
  let body = null;
  try { body = await response.json(); } catch { body = null; }
  return { status: response.status, ok: response.ok, body };
};

/** POST /oauth/token with a form body (authorization_code or refresh_token). */
const tokenRequest = async (config, app, params, deps) => {
  const form = new URLSearchParams({ ...params, client_id: app.client_id, client_secret: app.client_secret });
  return procoreRequest(deps, `${config.loginBase}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form.toString(),
  });
};

const tokensFrom = (body, nowMs) => {
  if (!body || typeof body.access_token !== 'string' || typeof body.refresh_token !== 'string') return null;
  const expiresIn = Number.isFinite(Number(body.expires_in)) ? Number(body.expires_in) : 3600;
  return {
    access_token: body.access_token,
    refresh_token: body.refresh_token,
    expires_at: new Date(nowMs + expiresIn * 1000).toISOString(),
  };
};

const apiGet = (config, token, path, deps, companyId = null) => procoreRequest(deps, `${config.apiBase}${path}`, {
  method: 'GET',
  headers: {
    authorization: `Bearer ${token}`,
    accept: 'application/json',
    // Procore's Multiple Procore Regions rules: company-scoped calls carry the company id as a header too.
    ...(companyId ? { 'Procore-Company-Id': String(companyId) } : {}),
  },
});

/** An access token good for at least the refresh margin, refreshing (and saving the new pair) when needed. */
const freshAccessToken = async (config, app, tenantId, connection, deps) => {
  const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
  const expiresAt = Date.parse(connection.expires_at || '');
  if (connection.access_token && Number.isFinite(expiresAt)
    && expiresAt - nowMs > PROCORE_REFRESH_MARGIN_SECONDS * 1000) {
    return connection.access_token;
  }
  const res = await tokenRequest(config, app, { grant_type: 'refresh_token', refresh_token: connection.refresh_token }, deps);
  const tokens = res.ok ? tokensFrom(res.body, nowMs) : null;
  if (!tokens) {
    // 400/401 from the token endpoint: the refresh token was revoked or expired. Anything else is Procore's trouble.
    if (res.status === 400 || res.status === 401) throw new ProcoreError('reconnect_required', 409);
    throw new ProcoreError('procore_unreachable', 502, { status: res.status });
  }
  // Procore issues a new refresh token on every refresh: save the pair before using it.
  await writeTenantSecret(config, tenantId, { ...connection, ...tokens, refreshed_at: new Date(nowMs).toISOString() }, deps);
  return tokens.access_token;
};

// ---------------------------------------------------------------- actions

const publicConnection = (connection) => (connection ? {
  connected: true,
  connected_at: connection.connected_at || null,
  procore_user: connection.procore_user
    ? {
      id: connection.procore_user.id ?? null,
      login: connection.procore_user.login ?? null,
      name: connection.procore_user.name ?? null,
    }
    : null,
} : { connected: false, connected_at: null, procore_user: null });

const tenantSlug = async (client, tenantId) => {
  try {
    return (await client.query('SELECT slug FROM public.tenants WHERE id = $1::uuid LIMIT 1', [tenantId])).rows[0]?.slug || null;
  } catch {
    return null;
  }
};

const pickProject = (p) => ({
  id: p?.id ?? null,
  name: typeof p?.name === 'string' ? p.name : null,
  project_number: p?.project_number ?? null,
  city: p?.city ?? null,
  state_code: p?.state_code ?? null,
  active: typeof p?.active === 'boolean' ? p.active : null,
});

const listProjects = async (config, token, deps) => {
  const companies = await apiGet(config, token, '/rest/v1.0/companies', deps);
  if (companies.status === 401) throw new ProcoreError('reconnect_required', 409);
  if (!companies.ok || !Array.isArray(companies.body)) {
    throw new ProcoreError('procore_unreachable', 502, { status: companies.status });
  }
  const out = [];
  for (const company of companies.body.slice(0, PROCORE_MAX_COMPANIES)) {
    if (company?.id === undefined || company?.id === null) continue;
    const id = encodeURIComponent(String(company.id));
    const res = await apiGet(config, token, `/rest/v1.1/projects?company_id=${id}&per_page=${PROCORE_MAX_PROJECTS}`, deps, company.id);
    out.push({
      id: company.id,
      name: typeof company.name === 'string' ? company.name : null,
      projects: res.ok && Array.isArray(res.body) ? res.body.slice(0, PROCORE_MAX_PROJECTS).map(pickProject) : [],
      projects_error: res.ok ? null : `procore_status_${res.status}`,
    });
  }
  return out;
};

export const runProcoreConnection = async ({ client, mapping, body, spoof }, deps = {}) => {
  const tenantId = String(body.tenantId || body.tenant_id || '').trim().toLowerCase();
  if (!isUuid(tenantId)) return refuse(spoof, 400, 'missing_tenant');
  const action = String(body.action || 'status').toLowerCase();
  if (!PROCORE_ACTIONS.includes(action)) {
    return refuse(spoof, 400, 'invalid_action', { message: `action must be one of ${PROCORE_ACTIONS.join(', ')}` });
  }

  const access = await resolveTenantAccess(client, mapping, tenantId);
  if (access?.member !== true) return refuse(spoof, 403, 'not_member');

  const config = procoreConfig(deps.env);
  if (!config) {
    if (action === 'status') {
      return { ok: true, statusCode: 200, available: false, ...publicConnection(null), spoofFieldsIgnored: spoof };
    }
    return refuse(spoof, 503, 'not_configured');
  }

  try {
    const app = await loadProcoreApp(config, deps);
    if (!app) {
      if (action === 'status') {
        return { ok: true, statusCode: 200, available: false, ...publicConnection(null), spoofFieldsIgnored: spoof };
      }
      return refuse(spoof, 503, 'not_configured');
    }
    const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
    const userId = String(mapping.application_user_id || '').toLowerCase();

    if (action === 'status') {
      const connection = await readTenantConnection(config, tenantId, deps);
      return {
        ok: true, statusCode: 200, available: true, procore_environment: config.procore,
        ...publicConnection(connection), spoofFieldsIgnored: spoof,
      };
    }

    if (action === 'start') {
      if (!isUuid(userId)) return refuse(spoof, 401, 'not_authorized');
      const state = signProcoreState(app, { tenantId, userId, nowMs });
      return { ok: true, statusCode: 200, authorize_url: procoreAuthorizeUrl(config, app, state), spoofFieldsIgnored: spoof };
    }

    if (action === 'complete') {
      const verified = verifyProcoreState(app, body.state, nowMs);
      if (!verified) return refuse(spoof, 400, 'invalid_state');
      if (verified.tenantId !== tenantId || verified.userId !== userId) return refuse(spoof, 403, 'state_mismatch');
      const code = typeof body.code === 'string' ? body.code.trim() : '';
      if (!CODE_RE.test(code)) return refuse(spoof, 400, 'invalid_code');

      const res = await tokenRequest(config, app, { grant_type: 'authorization_code', code, redirect_uri: config.redirectUri }, deps);
      const tokens = res.ok ? tokensFrom(res.body, nowMs) : null;
      if (!tokens) {
        if (res.status >= 400 && res.status < 500) return refuse(spoof, 400, 'exchange_failed', { procore_status: res.status });
        return refuse(spoof, 502, 'procore_unreachable', { procore_status: res.status });
      }
      const me = await apiGet(config, tokens.access_token, '/rest/v1.0/me', deps);
      const procoreUser = me.ok && me.body
        ? { id: me.body.id ?? null, login: me.body.login ?? null, name: me.body.name ?? null }
        : null;
      const connection = {
        ...tokens,
        connected_at: new Date(nowMs).toISOString(),
        connected_by: userId,
        procore_user: procoreUser,
        procore_environment: config.procore,
      };
      await writeTenantSecret(config, tenantId, connection, deps);
      return {
        ok: true, statusCode: 200, ...publicConnection(connection),
        tenant_slug: await tenantSlug(client, tenantId), spoofFieldsIgnored: spoof,
      };
    }

    const connection = await readTenantConnection(config, tenantId, deps);

    if (action === 'disconnect') {
      if (connection) {
        // Best effort: the company's secret is cleared whatever Procore answers.
        try {
          const form = new URLSearchParams({
            token: connection.refresh_token, client_id: app.client_id, client_secret: app.client_secret,
          });
          await procoreRequest(deps, `${config.loginBase}/oauth/revoke`, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
            body: form.toString(),
          });
        } catch { /* revoke is best effort */ }
        await writeTenantSecret(config, tenantId, {
          disconnected_at: new Date(nowMs).toISOString(), disconnected_by: userId,
        }, deps);
      }
      return { ok: true, statusCode: 200, ...publicConnection(null), spoofFieldsIgnored: spoof };
    }

    // projects
    if (!connection) return refuse(spoof, 409, 'not_connected');
    const token = await freshAccessToken(config, app, tenantId, connection, deps);
    const companies = await listProjects(config, token, deps);
    return { ok: true, statusCode: 200, companies, spoofFieldsIgnored: spoof };
  } catch (error) {
    if (error instanceof ProcoreError) {
      return refuse(spoof, error.statusCode, error.code, error.detail?.status ? { procore_status: error.detail.status } : {});
    }
    throw error;
  }
};

export const handleProcoreConnection = (event, deps = {}) => withIdentity(
  event, (ctx) => runProcoreConnection(ctx, deps), deps,
);
