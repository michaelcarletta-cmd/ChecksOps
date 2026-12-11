/**
 * A tenant's own Check Alt FI key, kept only in AWS Secrets Manager.
 *
 * Owner 2026-12-05: "Each tenant gets its on FI key, not api username and password. Tenants are being registered under
 * their FI key it seems." Confirmed that each tenant's registration, deposits, status checks and approvals use that
 * tenant's FI key with the owner's ssoKey; a tenant with no key of its own keeps the platform key ("Use platform key").
 *
 * Owner 2026-12-11, after Check Alt found two other tenants' accounts registered under Freedom Adjustment's FI key:
 * "each tenant will have their own FI key, so when we create a new tenant, do not automatically input an FI key. we
 * will be provided one from Check Alt which we will enter to integrations", and only the system tenant (Freedom
 * Adjustment) keeps the platform key. So registration and a new deposit (requireOwnKey) refuse a tenant that is not
 * the system tenant and has no key of its own (409 tenant_fi_key_missing) instead of using the platform key. Status
 * checks, polls and approvals of deposits already sent keep the fallback: those deposits were made under it.
 *
 *   secret   checksops/<staging|production>/checkalt-tenant-fi-key/<tenant_id>   SecretString {"fiKey": "..."}
 *            (CHECKSOPS_ENV staging -> staging; production or production-prep -> production)
 *   IAM      CheckAltTenantFiKeySecrets on each API role (ops/checkalt-tenant-fi-key-iam.md): Create, Describe, Get,
 *            Put on that path only. No delete.
 *
 * The key is never written to the database, a log, an audit row or a reply. The website only learns whether a key is
 * set and when it last changed (DescribeSecret, which returns no value).
 *
 *   checkalt-register-account { tenant_id, action: "set_fi_key", tenant_fi_key, totp_code }   platform owner only
 *   checkalt-verify-account { action: "status" }   adds fi_key: { configured, updated_at, source }
 *
 * Reads are cached per container for TENANT_FI_KEY_CACHE_MS, so a saved key reaches every running container within
 * that time; the container that saved it uses it at once.
 */
import {
  CreateSecretCommand,
  DescribeSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';

export const CHECKALT_SET_FI_KEY_ACTION = 'set_fi_key';
/** financial_stepup_log.action_key for a tenant FI key change. */
export const CHECKALT_FI_KEY_CHANGE_ACTION = 'checkalt.tenant_fi_key.change';
/** The request field. Not "fi_key"/"fiKey": those stay refused as browser-supplied provider config. */
export const TENANT_FI_KEY_FIELD = 'tenant_fi_key';
export const TENANT_FI_KEY_CACHE_MS = 60_000;
export const TENANT_FI_KEY_MISSING_ERROR = 'tenant_fi_key_missing';
const SYSTEM_TENANT_SQL = 'SELECT is_system_tenant FROM public.tenants WHERE id = $1::uuid LIMIT 1';

// CHECKSOPS_ENV -> the secret path's environment. The production Lambda (checksops-production-prep-api) reports
// "production-prep" (read-only GetFunctionConfiguration, 2026-12-05); its role's grant is on checksops/production/.
const ENVIRONMENTS = new Map([['staging', 'staging'], ['production', 'production'], ['production-prep', 'production']]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_MAX = 256;
// Printable, no spaces: an FI key pasted with a stray space or line break is refused, not saved.
const KEY_RE = /^[\x21-\x7e]+$/;

export const FI_KEY_MESSAGES = Object.freeze({
  tenant_fi_key: 'Enter the FI key exactly as Check Alt sent it: up to 256 characters, no spaces or line breaks.',
  environment: 'This server does not know whether it is staging or production. Nothing was saved.',
});

const checksopsEnv = (env = process.env.CHECKSOPS_ENV) => {
  const value = String(env || '').trim().toLowerCase();
  return ENVIRONMENTS.get(value) || null;
};

/** The secret's name for this tenant, or null when the environment or tenant id is not usable. */
export const tenantFiKeySecretName = (tenantId, env = process.env.CHECKSOPS_ENV) => {
  const environment = checksopsEnv(env);
  if (!environment || !UUID_RE.test(String(tenantId || ''))) return null;
  return `checksops/${environment}/checkalt-tenant-fi-key/${String(tenantId).toLowerCase()}`;
};

/** { value } or { field, message }. Never echoes the key. */
export const parseTenantFiKey = (body = {}) => {
  const raw = body?.[TENANT_FI_KEY_FIELD];
  if (typeof raw !== 'string') return { field: TENANT_FI_KEY_FIELD, message: FI_KEY_MESSAGES.tenant_fi_key };
  const value = raw.trim();
  if (!value || value.length > KEY_MAX || !KEY_RE.test(value)) {
    return { field: TENANT_FI_KEY_FIELD, message: FI_KEY_MESSAGES.tenant_fi_key };
  }
  return { value };
};

let defaultClient = null;
const sm = (deps = {}) => {
  if (deps.secretsManager) return deps.secretsManager;
  if (!defaultClient) defaultClient = new SecretsManagerClient({ region: process.env.AWS_REGION || 'us-east-1' });
  return defaultClient;
};

const isNotFound = (error) => error?.name === 'ResourceNotFoundException'
  || error?.__type === 'ResourceNotFoundException';
const isExists = (error) => error?.name === 'ResourceExistsException';

const cache = new Map();
export const clearTenantFiKeyCache = () => cache.clear();

const unreadable = (cause) => Object.assign(new Error('tenant_fi_key_unreadable'), {
  code: 'tenant_fi_key_unreadable',
  statusCode: 503,
  // AWS error name only; never the message (it can quote the secret ARN, never the value, but keep replies small).
  awsError: cause?.name || null,
});

/**
 * The tenant's own FI key, or null when it has none (no secret, or an empty one).
 * Any other failure (AccessDenied, throttling, a malformed secret) throws tenant_fi_key_unreadable: the caller fails
 * closed rather than silently falling back to the platform key for a tenant that may have its own.
 */
export const loadTenantFiKey = async (tenantId, deps = {}) => {
  const name = tenantFiKeySecretName(tenantId, deps.env);
  if (!name) throw unreadable(null);
  const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
  const hit = cache.get(name);
  if (hit && nowMs - hit.at < TENANT_FI_KEY_CACHE_MS) return hit.value;
  let value = null;
  try {
    const out = await sm(deps).send(new GetSecretValueCommand({ SecretId: name }));
    let parsed;
    try { parsed = JSON.parse(out?.SecretString || '{}'); } catch { throw unreadable({ name: 'MalformedSecret' }); }
    const key = typeof parsed?.fiKey === 'string' ? parsed.fiKey.trim() : '';
    value = key || null;
  } catch (error) {
    if (error?.code === 'tenant_fi_key_unreadable') throw error;
    if (!isNotFound(error)) throw unreadable(error);
    value = null;
  }
  cache.set(name, { at: nowMs, value });
  return value;
};

const missingKey = () => ({
  ok: false,
  statusCode: 409,
  error: TENANT_FI_KEY_MISSING_ERROR,
  provider: 'checkalt',
  liveProviderCalled: false,
  productionExecution: false,
  message: 'This company has no Check Alt FI key yet. Enter the FI key Check Alt issued for it in Integrations. '
    + 'Nothing was sent to Check Alt.',
});

/** true only for the system tenant (the platform's own company); false for any other or a missing row. */
const isSystemTenant = async (client, tenantId) => {
  const { rows } = await client.query(SYSTEM_TENANT_SQL, [tenantId]);
  return rows?.[0]?.is_system_tenant === true;
};

/**
 * cfg with the FI key this tenant's Check Alt call must use: its own when set, else the platform key already on cfg.
 * With opts.requireOwnKey (registration, a new deposit) the platform key is only for the system tenant: any other
 * tenant without its own key gets 409 tenant_fi_key_missing. opts.client is the database client for that check.
 * Returns { ok: true, cfg, fiKeySource } or { ok: false, ...failure } (never throws for a read failure).
 */
export const withTenantFiKey = async (cfg, tenantId, deps = {}, opts = {}) => {
  if (deps.tenantFiKeys === false) return { ok: true, cfg, fiKeySource: 'platform' };
  // No staging/production CHECKSOPS_ENV (unit tests, local runs): there is no tenant secret path to read, so the
  // platform key. Both deployed API Lambdas set it (staging; production-prep), read-only 2026-12-05.
  if (!deps.loadTenantFiKey && !checksopsEnv(deps.env)) return { ok: true, cfg, fiKeySource: 'platform' };
  try {
    const own = await (deps.loadTenantFiKey || loadTenantFiKey)(tenantId, deps);
    if (own) return { ok: true, cfg: { ...cfg, fi_key: own }, fiKeySource: 'tenant' };
    if (!opts.requireOwnKey) return { ok: true, cfg, fiKeySource: 'platform' };
    let system;
    try {
      system = await isSystemTenant(opts.client, tenantId);
    } catch (error) {
      return {
        ok: false,
        statusCode: 503,
        error: 'tenant_lookup_failed',
        provider: 'checkalt',
        liveProviderCalled: false,
        productionExecution: false,
        message: 'Could not check which company this is. Nothing was sent to Check Alt.',
      };
    }
    if (system) return { ok: true, cfg, fiKeySource: 'platform' };
    return missingKey();
  } catch (error) {
    return {
      ok: false,
      statusCode: 503,
      error: 'tenant_fi_key_unreadable',
      provider: 'checkalt',
      liveProviderCalled: false,
      productionExecution: false,
      awsError: error?.awsError || null,
      message: 'This company\'s Check Alt FI key could not be read from Secrets Manager. Nothing was sent to Check Alt.',
    };
  }
};

/** { configured, updated_at, source } for the website. No value. */
export const describeTenantFiKey = async (tenantId, deps = {}) => {
  const name = tenantFiKeySecretName(tenantId, deps.env);
  if (!name) return { configured: false, updated_at: null, source: 'platform', readable: false };
  try {
    const out = await sm(deps).send(new DescribeSecretCommand({ SecretId: name }));
    const changed = out?.LastChangedDate ? new Date(out.LastChangedDate) : null;
    return {
      configured: true,
      updated_at: changed && !Number.isNaN(changed.getTime()) ? changed.toISOString() : null,
      source: 'tenant',
      readable: true,
    };
  } catch (error) {
    if (isNotFound(error)) return { configured: false, updated_at: null, source: 'platform', readable: true };
    return { configured: false, updated_at: null, source: 'unknown', readable: false, awsError: error?.name || null };
  }
};

/** Creates the tenant's secret, or puts a new version when it exists. Returns { ok, created } or a failure. */
export const saveTenantFiKey = async (tenantId, value, deps = {}) => {
  const name = tenantFiKeySecretName(tenantId, deps.env);
  if (!name) {
    return { ok: false, statusCode: 503, error: 'environment_unknown', message: FI_KEY_MESSAGES.environment };
  }
  const SecretString = JSON.stringify({ fiKey: value });
  let created = false;
  try {
    await sm(deps).send(new CreateSecretCommand({
      Name: name,
      Description: 'Check Alt FI key for one ChecksOps tenant. Written by the API from Platform Admin; never in the database.',
      SecretString,
    }));
    created = true;
  } catch (error) {
    if (!isExists(error)) {
      return {
        ok: false, statusCode: 502, error: 'secrets_write_failed', awsError: error?.name || null,
        message: 'The FI key could not be saved to Secrets Manager. Nothing was changed.',
      };
    }
    try {
      await sm(deps).send(new PutSecretValueCommand({ SecretId: name, SecretString }));
    } catch (putError) {
      return {
        ok: false, statusCode: 502, error: 'secrets_write_failed', awsError: putError?.name || null,
        message: 'The FI key could not be saved to Secrets Manager. Nothing was changed.',
      };
    }
  }
  cache.set(name, { at: typeof deps.nowMs === 'number' ? deps.nowMs : Date.now(), value });
  return { ok: true, created };
};
