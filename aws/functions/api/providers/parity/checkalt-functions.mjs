/**
 * Ports of production CheckAlt Edge Functions.
 * Source: supabase/functions/checkalt-* /index.ts and _shared/checkalt.ts
 *
 * Image pipeline is architecture A, matching successful Lovable deposits:
 *   Browser prepareCheckAltDeposit → AWS downloads prepared storage bytes →
 *   Base64 only. Submit never re-encodes. Client frontImage/rearImage is ignored.
 *
 * Staging uses CHECKALT_UAT_* against https://uatapi.checkalt.com.
 * Auth body remains { userName, password }.
 * Depositor identity is never the API login.
 * Production checkalt_tenant_accounts rows are not overwritten.
 */
import { formatCheckAltUserAmount, resolveCheckAltProviderStatus } from '../amounts.mjs';
import { CHECKALT_UAT_HOST } from '../../sandbox-credentials.mjs';
import { jsonResult, fail, checkAltParityContext } from './caller.mjs';
import { loadCheckAltTenantRoles, roleAllowsCheckAlt } from '../production/checkalt-authz.mjs';
import { accountLast4, maskCheckAltPayload, normalizeDepositAccountNumber } from '../checkalt-account-mask.mjs';
import { CHECKALT_SET_BUSINESS_UNIT_ACTION, businessUnitOf, parseBusinessUnitBody } from '../checkalt-business-unit.mjs';
import {
  CHECKALT_FI_KEY_CHANGE_ACTION,
  CHECKALT_SET_FI_KEY_ACTION,
  describeTenantFiKey,
  parseTenantFiKey,
  saveTenantFiKey,
} from '../checkalt-tenant-fi-key.mjs';
import { verifyAccountChangeCode } from '../production/checkalt-register.mjs';
import { IS_PLATFORM_OWNER_SQL } from '../../data.mjs';
import {
  buildDepositProcessBody,
  buildRegisterPayload,
  checkAltFetch,
  extractSsoKey,
  getCheckAltJwt,
  getDepositAccountInfo,
  getUserAccountInfo,
  uatConfigOverlay,
} from './checkalt-client.mjs';
import {
  inspectOriented,
  isAllowedPreparedPath,
  isAlreadyDepositReady,
  isJpegMagic,
  isRasterPath,
  isReusablePreparedCache,
  toDepositPath,
} from './checkalt-image.mjs';

const jwtCache = { token: null, expiresAt: null };

/**
 * fail(message, status, { error: code }) lets extra.error replace the
 * sentence, so the reply carried only the code. refuse keeps both:
 * error = the code, message = the readable sentence.
 */
const refuse = (message, status, extra = {}) => fail(extra.error || message, status, { message, ...extra });

/** Readable messages for refusals checkAltParityContext returns with a code only. */
const CONTEXT_REFUSAL_MESSAGES = Object.freeze({
  sandbox_credentials_unavailable: 'Check Alt test credentials are not configured on this server yet.',
  cross_tenant_denied: 'You can only use Check Alt for a company you belong to.',
  invalid_uuid: 'Choose a company first.',
  Forbidden: 'You do not have access to Check Alt for this company.',
  'tenant_id is required': 'Choose a company first.',
});
const contextRefusalMessage = (ctx) => (
  (ctx.message && ctx.message !== ctx.error ? ctx.message : null)
  || CONTEXT_REFUSAL_MESSAGES[ctx.error]
  || 'Check Alt is not available for this company right now.'
);

/**
 * Check Alt deposit actions (submit, approve, reject, poll, prepare-image) and
 * the depositor reads (deposit history, account status) follow the production
 * rule: only the caller's tenant_users membership of the tenant acted on
 * counts (any role value). Platform user_roles admin is ignored, so it never
 * lets a non-member act on, or read, another tenant's Check Alt data. A
 * missing tenant is refused (no membership row can match it).
 */
const denyUnlessCheckAltTenantRole = async (
  client,
  userId,
  tenantId,
  message = 'Non-members cannot submit, approve or reject Check Alt deposits. Membership of the tenant is required.',
) => {
  const roles = await loadCheckAltTenantRoles(client, userId, tenantId);
  if (roleAllowsCheckAlt(roles)) return null;
  return fail('Forbidden', 403, { error: 'financial_unauthorized', message });
};

/**
 * The tenant a Check Alt list/poll/read acts on. ctx.tenantId is the tenant
 * the caller named (resolveTenant already refused a non-member who is not a
 * platform admin) or the caller's first membership. A platform admin naming a
 * tenant they do not belong to still lands here, so callers must pass it
 * through denyUnlessCheckAltTenantRole, which ignores platform admin.
 */
const checkAltTenantOf = (ctx) => ctx?.tenantId || null;

/**
 * UAT integration setup (requireAdmin handlers: test-connection, register,
 * verify): the platform owner, or any member of the target tenant. Without
 * this check, checkAltParityContext only refuses when body.tenant_id is set,
 * so a caller who omits tenant_id could register a UAT depositor (with a
 * caller-chosen deposit account) for a tenant it is not a member of.
 */
const isPlatformOwner = async (client) => (
  (await client.query('SELECT public.is_platform_owner() AS is_owner')).rows[0]?.is_owner === true
);

// Check Alt UAT setup (test connection, register, verify) is the platform
// owner's, matching production Check Alt setup (SQL 81 / SQL 90
// checkalt_tenant_accounts). Members and a global user_roles admin
// (ctx.isAdmin) are refused.
const denyUnlessCheckAltSetupAdmin = async (client) => {
  if (await isPlatformOwner(client)) return null;
  return refuse('Only the ChecksOps platform owner can set up Check Alt.', 403, { error: 'platform_owner_required' });
};
const MAX_TOTAL_B64_CHARS = 1_600_000;

const bytesToBase64 = (bytes) => Buffer.from(bytes).toString('base64');

const isSvgPath = (path) => /\.svg(\?|$)/i.test(String(path || ''));

async function downloadClaimFileBytes(path, deps = {}) {
  if (!path) return null;
  if (typeof deps.downloadClaimFile === 'function') return deps.downloadClaimFile(path);
  const { GetObjectCommand, S3Client } = await import('@aws-sdk/client-s3');
  const { s3KeyFor } = await import('../../storage-paths.mjs');
  const bucket = process.env.FILES_BUCKET;
  if (!bucket) throw new Error('FILES_BUCKET is not configured');
  const key = s3KeyFor('claim-files', path);
  if (!key) throw new Error(`invalid claim-files path: ${path}`);
  const s3 = deps.s3 || new S3Client({ region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1' });
  const out = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const chunks = [];
  for await (const chunk of out.Body) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function downloadPreparedAsB64(bytes, label) {
  if (!bytes || !bytes.length) return null;
  if (!isJpegMagic(bytes)) {
    throw Object.assign(new Error(`${label} prepared image is not a JPEG`), { statusCode: 400, code: 'invalid_jpeg' });
  }
  return bytesToBase64(bytes);
}

async function reusablePreparedBytes(path, deps = {}) {
  const bytes = await downloadClaimFileBytes(path, deps).catch(() => null);
  if (!bytes || bytes.length === 0) return null;
  const info = await inspectOriented(bytes);
  if (!isReusablePreparedCache(info)) return null;
  return bytes;
}

const uatCfg = (uat) => uatConfigOverlay({
  base_url: CHECKALT_UAT_HOST,
  merchant: uat.merchant,
  fi_key: uat.fiKey,
  default_enabled: true,
  cached_jwt: null,
  cached_jwt_expires_at: null,
}, uat);

const credentialsOf = (uat) => ({
  username: uat.username || uat.userId,
  password: uat.password,
  allowConfigJwt: false,
});

const loadUatTenantAccount = async (client, tenantId) => {
  const sandbox = (await client.query(
    `SELECT sandbox_provider_id, metadata, created_at
     FROM public.aws_provider_sandbox_objects
     WHERE tenant_id = $1::uuid AND provider = 'checkalt' AND object_type = 'uat_tenant_account'
     ORDER BY created_at DESC NULLS LAST LIMIT 1`,
    [tenantId],
  )).rows[0];
  if (sandbox?.metadata?.sso_user_id && sandbox?.metadata?.deposit_account_number) {
    return {
      tenant_id: tenantId,
      sso_user_id: sandbox.metadata.sso_user_id,
      deposit_account_number: sandbox.metadata.deposit_account_number,
      sso_key: sandbox.metadata.sso_key || sandbox.metadata.sso_user_id,
      first_name: sandbox.metadata.first_name || null,
      last_name: sandbox.metadata.last_name || null,
      email: sandbox.metadata.email || null,
      registered_at: sandbox.metadata.registered_at || sandbox.created_at || null,
      // SQL 179's business unit, kept on the isolated UAT row in staging (never checkalt_tenant_accounts).
      ...businessUnitOf(sandbox.metadata),
      sandbox_provider_id: sandbox.sandbox_provider_id,
      source: 'uat_isolated_row',
    };
  }
  return null;
};

const wrap = (handler) => async (event, deps = {}) => {
  const { withIdentityWrite } = await import('../../data.mjs');
  return withIdentityWrite(event, async ({ client, mapping, claims, body, spoof }) => {
    // Isolated UAT rows live behind request.provider_sandbox RLS (sql/70).
    await client.query('SELECT set_config($1, $2, true)', ['request.provider_sandbox', '1']);
    const ctx = await checkAltParityContext({
      client,
      mapping,
      body,
      requireAdmin: handler.requireAdmin === true,
      // Check Alt UAT setup stays with the platform owner (or a member).
      allowPlatformOwner: handler.requireAdmin === true,
      loadSandbox: deps.loadSandboxCredentials,
    });
    if (ctx.error) {
      return {
        ...ctx,
        message: contextRefusalMessage(ctx),
        spoofFieldsIgnored: spoof,
        applicationUserId: mapping.application_user_id,
      };
    }
    if (handler.requireAdmin === true) {
      const denied = await denyUnlessCheckAltSetupAdmin(
        client,
        ctx,
        mapping.application_user_id,
        body?.tenant_id || ctx.tenantId,
      );
      if (denied) return { ...denied, spoofFieldsIgnored: spoof, applicationUserId: mapping.application_user_id };
    }
    try {
      const result = await handler.run({
        client, mapping, claims, body, spoof, ctx, fetchImpl: deps.fetchImpl || fetch, deps,
      });
      return {
        ...result,
        spoofFieldsIgnored: spoof,
        applicationUserId: mapping.application_user_id,
        authUid: mapping.application_user_id,
        cognitoSub: claims.sub,
        productionExecution: false,
        checkaltHost: CHECKALT_UAT_HOST,
      };
    } catch (error) {
      const { isProviderNetworkError, providerEgressFailure } = await import('../../sandbox-credentials.mjs');
      if (isProviderNetworkError(error)) {
        return {
          ...providerEgressFailure('checkalt'),
          spoofFieldsIgnored: spoof,
          applicationUserId: mapping.application_user_id,
        };
      }
      // Never the raw error text (SQL, S3 or library detail) in the reply.
      console.error('checkalt parity handler failed', error?.code || error?.name || 'error');
      return refuse('Check Alt could not complete this request. Try again in a moment.', 500, {
        error: 'checkalt_request_failed',
        spoofFieldsIgnored: spoof,
        applicationUserId: mapping.application_user_id,
      });
    }
  }, deps);
};

const testConnection = {
  requireAdmin: true,
  run: async ({ ctx, fetchImpl, mapping, client }) => {
    // Platform-level UAT connection test: the platform owner only.
    if (!(await isPlatformOwner(client))) {
      return refuse('Only the ChecksOps platform owner can test the Check Alt connection.', 403, { error: 'platform_owner_required' });
    }
    const cfg = uatCfg(ctx.uat);
    const creds = credentialsOf(ctx.uat);
    try {
      const jwt = await getCheckAltJwt({ cfg, credentials: creds, fetchImpl, jwtCache });
      return jsonResult({
        success: true,
        message: 'CheckAlt authentication succeeded',
        token_preview: `${String(jwt).slice(0, 12)}\u2026`,
        base_url: cfg.base_url,
        merchant: cfg.merchant,
        liveProviderCalled: true,
        authPath: '/public/fincapture/authenticate',
        authBodyKeys: ['userName', 'password'],
      });
    } catch (e) {
      return jsonResult({ success: false, error: e.message, liveProviderCalled: true }, 200);
    }
  },
};

/**
 * Staging: checkalt-register-account { action: "set_business_unit" } saves the business unit on the tenant's isolated
 * UAT row (metadata bus_unit_id / bus_unit_name), never checkalt_tenant_accounts. No Check Alt call.
 */
const setUatBusinessUnit = async ({ client, tenantId, body }) => {
  const parsed = parseBusinessUnitBody(body);
  if (!parsed.values) return refuse(parsed.message, 400, { error: 'invalid_field', field: parsed.field, liveProviderCalled: false });
  const acct = await loadUatTenantAccount(client, tenantId);
  if (!acct?.sso_user_id || !acct.sandbox_provider_id) {
    return refuse('Register this company with Check Alt first, then save its business unit.', 409, {
      error: 'account_unregistered', liveProviderCalled: false,
    });
  }
  const updated = (await client.query(
    `UPDATE public.aws_provider_sandbox_objects
        SET metadata = metadata || $3::jsonb
      WHERE tenant_id = $1::uuid AND provider = 'checkalt' AND object_type = 'uat_tenant_account'
        AND sandbox_provider_id = $2
      RETURNING metadata`,
    [tenantId, acct.sandbox_provider_id, JSON.stringify(parsed.values)],
  )).rows[0];
  return jsonResult({
    success: true,
    tenant_id: tenantId,
    action: CHECKALT_SET_BUSINESS_UNIT_ACTION,
    ...businessUnitOf(updated?.metadata),
    environment: 'uat',
    liveProviderCalled: false,
    productionRecordsMutated: false,
  });
};

/**
 * Staging: checkalt-register-account { action: "set_fi_key" } saves the tenant's own FI key to
 * checksops/staging/checkalt-tenant-fi-key/<tenant_id>, as production does (platform owner, a fresh authenticator code,
 * Secrets Manager only). The UAT calls in this file keep the UAT FI key from the sandbox secret: a tenant's production
 * FI key is not a UAT key. No Check Alt call.
 */
const setUatTenantFiKey = async ({ client, mapping, claims, tenantId, body, deps = {} }) => {
  const owner = (await client.query(IS_PLATFORM_OWNER_SQL)).rows[0];
  if (!owner?.is_owner) {
    return refuse('Only the platform owner can save a tenant\'s Check Alt FI key.', 403, { error: 'not_authorized', liveProviderCalled: false });
  }
  const parsed = parseTenantFiKey(body);
  if (!parsed.value) return refuse(parsed.message, 400, { error: 'invalid_field', field: parsed.field, liveProviderCalled: false });
  if (body.totp_code === undefined || body.totp_code === null || body.totp_code === '') {
    return refuse('Saving an FI key needs a code from your authenticator app. Enter the 6-digit code and save again.', 403, {
      error: 'fi_key_change_code_required', code_required: true, liveProviderCalled: false,
    });
  }
  const checked = await (deps.verifyAccountChangeCode || verifyAccountChangeCode)({
    client,
    mapping,
    claims,
    code: body.totp_code,
    tenantId,
    deps,
    actionKey: CHECKALT_FI_KEY_CHANGE_ACTION,
    notEnrolledMessage: 'Set up your authenticator app first, then save the FI key.',
  });
  if (!checked.ok) return { ...checked, liveProviderCalled: false };
  const saved = await (deps.saveTenantFiKey || saveTenantFiKey)(tenantId, parsed.value, deps);
  if (!saved.ok) {
    return refuse(saved.message, saved.statusCode, { error: saved.error, liveProviderCalled: false, ...(saved.awsError ? { awsError: saved.awsError } : {}) });
  }
  console.log(JSON.stringify({
    service: 'checksops-api', event: 'checkalt_tenant_fi_key_saved', environment: 'staging', tenant_id: tenantId,
    created: saved.created, stepup_id: checked.stepupId || null,
  }));
  const described = await (deps.describeTenantFiKey || describeTenantFiKey)(tenantId, deps);
  return jsonResult({
    success: true,
    tenant_id: tenantId,
    action: CHECKALT_SET_FI_KEY_ACTION,
    fi_key: { configured: true, updated_at: described.updated_at, source: 'tenant', readable: described.readable },
    environment: 'uat',
    liveProviderCalled: false,
    productionRecordsMutated: false,
    secretWritten: true,
  });
};

const registerAccount = {
  requireAdmin: true,
  run: async ({ client, mapping, claims, body, ctx, fetchImpl, deps }) => {
    const tenantId = body.tenant_id || ctx.tenantId;
    if (!tenantId) return refuse('Choose a company first.', 400, { error: 'tenant_id_required', field: 'tenant_id' });
    if (body.action === CHECKALT_SET_BUSINESS_UNIT_ACTION) return setUatBusinessUnit({ client, tenantId, body });
    if (body.action === CHECKALT_SET_FI_KEY_ACTION) {
      return setUatTenantFiKey({ client, mapping, claims, tenantId, body, deps });
    }
    const ssoUserId = String(body.sso_user_id || body.ssoUserId || '').trim()
      || `aws-uat-test-${crypto.randomUUID()}`;
    const fromSecret = String(ctx.uat.depositAccountNumber || '').trim();
    if (body.deposit_account_number && !normalizeDepositAccountNumber(body.deposit_account_number)) {
      return fail('invalid_deposit_account_number', 400, {
        field: 'deposit_account_number',
        message: 'Deposit account number must be 5 to 17 digits, with no spaces, dashes or letters.',
        liveProviderCalled: false,
      });
    }
    const depositAccountNumber = String(body.deposit_account_number || fromSecret || '').trim();
    if (!depositAccountNumber) {
      return fail('blocked_by_checkalt_test_configuration', 409, {
        classification: 'BLOCKED BY CHECKALT TEST CONFIGURATION',
        message: 'CheckAlt has not provided an approved UAT test deposit account number. Do not invent one. Do not copy production checkalt_tenant_accounts or reuse a production sso_user_id.',
        liveProviderCalled: false,
      });
    }
    if (!ssoUserId) {
      return refuse('User ID is required (1-64 characters, no spaces).', 400, { error: 'invalid_field', field: 'sso_user_id' });
    }
    if (ssoUserId === (ctx.uat.username || ctx.uat.userId)) {
      return fail('uat_depositor_must_not_be_api_login', 400, {
        message: 'Production uses a registered FinCapture user id, not CHECKALT_UAT_USER_ID.',
      });
    }
    const cfg = uatCfg(ctx.uat);
    if (!cfg.fi_key) {
      return refuse('Check Alt test setup is incomplete on this server (no FI key).', 400, { error: 'checkalt_fi_key_missing' });
    }
    const creds = credentialsOf(ctx.uat);
    const payload = buildRegisterPayload({
      fiKey: cfg.fi_key,
      ssoUserId,
      firstName: body.first_name || 'UAT',
      lastName: body.last_name || 'Depositor',
      email: body.email || mapping.email || 'uat@example.com',
      depositAccountNumber,
    });
    const resp = await checkAltFetch({
      cfg, credentials: creds, path: '/fincapture/useraccount/register', body: payload, fetchImpl, jwtCache,
    });
    const respText = await resp.text();
    let respJson;
    try { respJson = JSON.parse(respText); } catch { respJson = { raw: respText }; }
    if (!resp.ok) {
      return refuse('Check Alt refused the registration. Nothing was saved.', 502, {
        error: 'checkalt_registration_failed',
        status: resp.status, details: maskCheckAltPayload(respJson, [depositAccountNumber]), liveProviderCalled: true,
      });
    }
    let ssoKey = null;
    let userAccountPayload = null;
    try {
      const info = await getUserAccountInfo({
        cfg, credentials: creds, ssoUserId, fetchImpl, jwtCache,
      });
      userAccountPayload = info.json;
      if (info.ok) ssoKey = extractSsoKey(info.json, depositAccountNumber);
    } catch { /* non-fatal, same as production */ }
    // A re-registration keeps the business unit, as production's SQL 81 writer leaves SQL 179's columns alone.
    const previous = await loadUatTenantAccount(client, tenantId);
    await client.query(
      `INSERT INTO public.aws_provider_sandbox_objects
        (tenant_id, provider, object_type, sandbox_provider_id, metadata)
       VALUES ($1::uuid, 'checkalt', 'uat_tenant_account', $2, $3::jsonb)
       ON CONFLICT (tenant_id, provider, object_type, sandbox_provider_id)
       DO UPDATE SET metadata = EXCLUDED.metadata`,
      [tenantId, ssoUserId, JSON.stringify({
        sso_user_id: ssoUserId,
        deposit_account_number: depositAccountNumber,
        sso_key: ssoKey,
        first_name: body.first_name,
        last_name: body.last_name,
        email: body.email,
        registered_at: new Date().toISOString(),
        ...(previous?.bus_unit_id ? { bus_unit_id: previous.bus_unit_id } : {}),
        ...(previous?.bus_unit_name ? { bus_unit_name: previous.bus_unit_name } : {}),
        register_response_keys: respJson && typeof respJson === 'object' ? Object.keys(respJson) : [],
        production_table_written: false,
        isolation: 'aws_provider_sandbox_objects only; production checkalt_tenant_accounts not overwritten',
      })],
    );
    return jsonResult({
      success: true,
      status: 'registered',
      registered: true,
      sso_user_id: ssoUserId,
      sso_key: ssoKey,
      account_last4: accountLast4(depositAccountNumber),
      environment: 'uat',
      liveProviderCalled: true,
      productionRecordsMutated: false,
      warning: ssoKey ? undefined : 'Registration succeeded but CheckAlt did not return an ssoKey. The userId will be used as ssoKey for deposits.',
    });
  },
};

const verifyAccount = {
  requireAdmin: true,
  run: async ({ client, body, ctx, fetchImpl, deps }) => {
    const tenantId = body.tenant_id || ctx.tenantId;
    if (!['status', 'user', 'account'].includes(body.action)) {
      return fail('invalid_action', 400, { field: 'action', message: 'action must be status, user or account.', liveProviderCalled: false });
    }
    const { action } = body;
    const acct = await loadUatTenantAccount(client, tenantId);
    // UAT truth for the platform-owner card: the isolated UAT row, never production.
    const status = {
      status: acct?.sso_user_id ? 'registered' : 'not_registered',
      registered: Boolean(acct?.sso_user_id),
      enabled: Boolean(acct?.sso_user_id),
      registered_at: acct?.registered_at || null,
      sso_user_id: acct?.sso_user_id || null,
      first_name: acct?.first_name || null,
      last_name: acct?.last_name || null,
      email: acct?.email || null,
      account_last4: accountLast4(acct?.deposit_account_number),
      ...businessUnitOf(acct),
      environment: 'uat',
    };
    if (action === 'status') {
      const fiKey = await (deps?.describeTenantFiKey || describeTenantFiKey)(tenantId, deps || {});
      return jsonResult({
        success: true,
        ...status,
        fi_key: { configured: fiKey.configured, updated_at: fiKey.updated_at, source: fiKey.source, readable: fiKey.readable },
        tenant_id: tenantId,
        action,
        liveProviderCalled: false,
      });
    }
    if (!acct?.sso_user_id) {
      return refuse('No registered CheckAlt UAT account for this tenant. Register in Integration Settings first.', 409, {
        error: 'account_unregistered',
      });
    }
    const cfg = uatCfg(ctx.uat);
    const creds = credentialsOf(ctx.uat);
    const result = action === 'account'
      ? await getDepositAccountInfo({
        cfg, credentials: creds, ssoUserId: acct.sso_user_id, accountNumber: acct.deposit_account_number, fetchImpl, jwtCache,
      })
      : await getUserAccountInfo({
        cfg, credentials: creds, ssoUserId: acct.sso_user_id, fetchImpl, jwtCache,
      });
    const known = [acct.deposit_account_number];
    const data = maskCheckAltPayload(result.json, known);
    return jsonResult({
      ...status,
      ok: result.ok,
      success: result.ok,
      action,
      data,
      ...(result.ok ? {} : {
        error: 'checkalt_lookup_failed',
        message: 'Check Alt did not return this depositor\'s details. Try again, or check the registration.',
        details: data,
      }),
      liveProviderCalled: true,
      userIdSource: 'uat_tenant_sso_user_id',
    });
  },
};

const accountStatus = {
  run: async ({ client, mapping, ctx, fetchImpl }) => {
    const tenantId = checkAltTenantOf(ctx);
    const denied = await denyUnlessCheckAltTenantRole(
      client,
      mapping.application_user_id,
      tenantId,
      'Non-members cannot read Check Alt account status. Membership of the tenant is required.',
    );
    if (denied) return denied;
    const acct = await loadUatTenantAccount(client, tenantId);
    if (!acct) {
      return jsonResult({
        success: true,
        registered: false,
        liveProviderCalled: false,
        message: 'No UAT depositor. Production checkalt_tenant_accounts were not used.',
      });
    }
    const cfg = uatCfg(ctx.uat);
    const creds = credentialsOf(ctx.uat);
    const info = await getUserAccountInfo({
      cfg, credentials: creds, ssoUserId: acct.sso_user_id, fetchImpl, jwtCache,
    });
    return jsonResult({
      success: info.ok,
      registered: true,
      liveProviderCalled: true,
      has_sso_key: Boolean(extractSsoKey(info.json, acct.deposit_account_number) || acct.sso_key),
      userIdSource: 'uat_tenant_sso_user_id',
    });
  },
};

const depositHistory = {
  run: async ({ client, mapping, ctx, body, fetchImpl }) => {
    const tenantId = checkAltTenantOf(ctx);
    const denied = await denyUnlessCheckAltTenantRole(
      client,
      mapping.application_user_id,
      tenantId,
      'Non-members cannot read Check Alt deposit history. Membership of the tenant is required.',
    );
    if (denied) return denied;
    const acct = await loadUatTenantAccount(client, tenantId);
    if (!acct) return refuse('No registered CheckAlt UAT account for this tenant.', 409, { error: 'account_unregistered' });
    const cfg = uatCfg(ctx.uat);
    const creds = credentialsOf(ctx.uat);
    const ssoKey = acct.sso_key || acct.sso_user_id;
    const resp = await checkAltFetch({
      cfg,
      credentials: creds,
      path: '/fincapture/deposit/history',
      body: {
        fiKey: cfg.fi_key,
        ssoKey,
        startDate: body.start_date || undefined,
        endDate: body.end_date || undefined,
      },
      fetchImpl,
      jwtCache,
    });
    const raw = await resp.text();
    let json;
    try { json = JSON.parse(raw); } catch { json = { raw }; }
    return jsonResult({ success: resp.ok, data: json, liveProviderCalled: true, ssoKeySource: 'uat_tenant_account' });
  },
};

const resolvePollStatus = (json) => resolveCheckAltProviderStatus(json || {});

const pollStatus = {
  run: async ({ client, mapping, ctx, fetchImpl }) => {
    // Poll writes status onto up to 50 rows, so it needs the same tenant role
    // as production poll (authorizePollRow: any member of the deposit's tenant).
    const tenantId = checkAltTenantOf(ctx);
    const denied = await denyUnlessCheckAltTenantRole(
      client,
      mapping.application_user_id,
      tenantId,
      'Non-members cannot refresh Check Alt deposit status. Membership of the tenant is required.',
    );
    if (denied) return denied;
    const acct = await loadUatTenantAccount(client, tenantId);
    const ops = (await client.query(
      `SELECT id, provider_reference, metadata FROM public.aws_provider_sandbox_operations
       WHERE provider = 'checkalt' AND tenant_id = $1::uuid AND provider_reference IS NOT NULL
       ORDER BY created_at DESC NULLS LAST LIMIT 50`,
      [tenantId],
    )).rows;
    const cfg = uatCfg(ctx.uat);
    const creds = credentialsOf(ctx.uat);
    let polled = 0;
    let updated = 0;
    let errors = 0;
    for (const op of ops) {
      polled += 1;
      try {
        const ssoKey = op.metadata?.sso_key || acct?.sso_key || acct?.sso_user_id;
        const itemBody = {
          fiKey: cfg.fi_key,
          ...(ssoKey ? { ssoKey } : {}),
          referenceNumber: Number(op.provider_reference),
        };
        const resp = await checkAltFetch({
          cfg, credentials: creds, path: '/fincapture/deposit/item', body: itemBody, fetchImpl, jwtCache,
        });
        const raw = await resp.text();
        let json;
        try { json = JSON.parse(raw); } catch { json = { raw }; }
        let status = resolvePollStatus(json);
        if (!status) {
          const hist = await checkAltFetch({
            cfg,
            credentials: creds,
            path: '/fincapture/deposit/history',
            body: { fiKey: cfg.fi_key, ...(ssoKey ? { ssoKey } : {}) },
            fetchImpl,
            jwtCache,
          });
          const histRaw = await hist.text();
          let histJson;
          try { histJson = JSON.parse(histRaw); } catch { histJson = { raw: histRaw }; }
          const items = histJson?.items || histJson?.data || histJson?.deposits || [];
          const match = Array.isArray(items)
            ? items.find((row) => String(row?.referenceNumber ?? row?.reference) === String(op.provider_reference))
            : null;
          if (match) {
            json = { ...json, history: match };
            status = resolvePollStatus(match);
          }
        }
        if (resp.ok || status) {
          updated += 1;
          await client.query(
            `UPDATE public.aws_provider_sandbox_operations
             SET status = $2, metadata = metadata || $3::jsonb, updated_at = now()
             WHERE id = $1::uuid AND tenant_id = $4::uuid`,
            [op.id, status || 'submitted', JSON.stringify({ last_poll: json, poll_source: status ? 'item_or_history' : 'item' }), tenantId],
          ).catch(() => {});
        }
      } catch {
        errors += 1;
      }
    }
    return jsonResult({
      polled, updated, errors, success: true, liveProviderCalled: polled > 0,
      productionRecordsMutated: false,
      note: 'UAT poll uses POST /fincapture/deposit/item with fiKey + ssoKey + referenceNumber, then history fallback like production. Isolated rows only.',
    });
  },
};

/**
 * The one row a sandbox submit leaves for a check: aws_provider_sandbox_operations is UNIQUE (tenant_id,
 * idempotency_key) (financial/sql/70), so a second submit of the same check fails on this key before any provider call.
 */
export const sandboxCheckAltSubmitKey = (checkId) => `checkalt-submit-${checkId}`;

/** The sandbox submit already recorded for this check, or null. Needs request.provider_sandbox = '1' (SQL 70 RLS). */
export async function loadSandboxCheckAltSubmit(client, { tenantId, checkId } = {}) {
  if (!tenantId || !checkId) return null;
  return (await client.query(
    `SELECT id, tenant_id, status, sandbox_http_called, provider_reference
     FROM public.aws_provider_sandbox_operations
     WHERE tenant_id = $1::uuid AND idempotency_key = $2 AND provider = 'checkalt'
     LIMIT 1`,
    [tenantId, sandboxCheckAltSubmitKey(checkId)],
  )).rows[0] || null;
}

const submitDeposit = {
  // onQueued is passed only by runSandboxCheckAltSubmitForAutoDeposit (the scheduled job); wrap never passes it.
  run: async ({ client, mapping, body, ctx, fetchImpl, deps = {}, onQueued = null }) => {
    const checkId = body.check_intake_item_id;
    if (!checkId) return fail('check_intake_item_id is required', 400);
    const check = (await client.query(
      `SELECT id, tenant_id, amount, check_number, front_image_path, back_image_path, back_image_deposit_path, status
       FROM public.check_intake_items WHERE id = $1::uuid`,
      [checkId],
    )).rows[0];
    if (!check) return fail('Check not found', 404);
    const denied = await denyUnlessCheckAltTenantRole(client, mapping.application_user_id, check.tenant_id);
    if (denied) return denied;
    const tenantId = check.tenant_id;
    const acct = await loadUatTenantAccount(client, tenantId);
    if (!acct?.sso_user_id || !acct?.deposit_account_number) {
      return refuse('No registered CheckAlt account for this tenant. Register in Integration Settings first.', 409, {
        error: 'account_unregistered',
      });
    }
    const formatted = formatCheckAltUserAmount(check.amount);
    if (formatted?.error) return fail(formatted.message || 'invalid_amount', 400);
    const userAmount = formatted.userAmount;
    const ssoKey = acct.sso_key || acct.sso_user_id;
    const depositFrontPath = body.deposit_front_path || null;
    const depositBackPath = body.deposit_back_path || null;
    if (isSvgPath(check.back_image_path) && !check.back_image_deposit_path && !depositBackPath) {
      return fail('Back image needs an approved deposit JPEG before submission. Generate and approve the deposit image before depositing.', 400);
    }
    if (check.back_image_path && !check.back_image_deposit_path && !depositBackPath && !isRasterPath(check.back_image_path)) {
      return fail('Back image needs an approved deposit JPEG before submission. Generate and approve the deposit image before depositing.', 400);
    }
    // Architecture A: ignore client-supplied image bytes. Lovable BodySchema
    // never accepts frontImage/rearImage; AWS must not either.
    if (depositFrontPath && !isAllowedPreparedPath(check, depositFrontPath)) {
      return refuse('Prepared front image path is not allowed for this check', 403, { error: 'prepared_path_denied' });
    }
    if (depositBackPath && !isAllowedPreparedPath(check, depositBackPath)) {
      return refuse('Prepared back image path is not allowed for this check', 403, { error: 'prepared_path_denied' });
    }
    const frontPath = depositFrontPath || check.front_image_path;
    const frontBytes = await downloadClaimFileBytes(frontPath, deps);
    if (!frontBytes) return fail('Front image required for CheckAlt submission', 400);
    if (!isJpegMagic(frontBytes)) return fail('Front prepared image is not a JPEG', 400);
    if (!depositFrontPath) {
      const frontInfo = await inspectOriented(frontBytes);
      if (!isAlreadyDepositReady(frontInfo)) {
        return fail(
          'Front check image must be prepared in the browser before submission.',
          400,
          { error: 'browser_prepare_required', side: 'front' },
        );
      }
    }
    let frontImage;
    try {
      frontImage = await downloadPreparedAsB64(frontBytes, 'front');
    } catch (error) {
      return refuse(error.message, error.statusCode || 400, { error: error.code || 'invalid_jpeg' });
    }
    let rearImage = null;
    const backPath = depositBackPath || check.back_image_deposit_path || check.back_image_path;
    if (backPath && !isSvgPath(backPath)) {
      const backBytes = await downloadClaimFileBytes(backPath, deps);
      if (backBytes) {
        if (!isJpegMagic(backBytes)) return fail('Back prepared image is not a JPEG', 400);
        if (!depositBackPath) {
          const backInfo = await inspectOriented(backBytes);
          if (!isAlreadyDepositReady(backInfo)) {
            return fail(
              'Back check image must be prepared in the browser before submission.',
              400,
              { error: 'browser_prepare_required', side: 'back' },
            );
          }
        }
        try {
          rearImage = await downloadPreparedAsB64(backBytes, 'back');
        } catch (error) {
          return refuse(error.message, error.statusCode || 400, { error: error.code || 'invalid_jpeg' });
        }
      }
    }
    if (!frontImage) return fail('Front image required for CheckAlt submission', 400);
    const totalB64 = String(frontImage).length + String(rearImage || '').length;
    if (totalB64 > MAX_TOTAL_B64_CHARS) {
      return fail('Combined check images still exceed CheckAlt\'s limit after compression. Please reupload smaller front/back images.', 400);
    }
    const queued = (await client.query(
      `INSERT INTO public.aws_provider_sandbox_operations
        (tenant_id, application_user_id, operation_type, provider, amount_cents, currency,
         idempotency_key, status, sandbox_http_called, production_execution, metadata)
       VALUES ($1::uuid, $2::uuid, 'checkalt_submit_deposit', 'checkalt', $3, 'USD', $4, 'queued', false, false, $5::jsonb)
       RETURNING *`,
      [
        tenantId,
        mapping.application_user_id,
        userAmount,
        sandboxCheckAltSubmitKey(checkId),
        JSON.stringify({
          check_intake_item_id: checkId,
          userAmount,
          scale: 'integer_cents',
          sso_key: ssoKey,
          production_table_written: false,
          imagePipeline: 'browser_prepare_aws_base64',
        }),
      ],
    )).rows[0];
    // The scheduled job commits the queued row here, so a failure after the provider call cannot erase it.
    if (typeof onQueued === 'function') await onQueued(queued);
    const cfg = uatCfg(ctx.uat);
    const creds = credentialsOf(ctx.uat);
    const processBody = buildDepositProcessBody({
      fiKey: cfg.fi_key,
      ssoKey,
      depositAccountNumber: acct.deposit_account_number,
      captureDateTime: new Date().toISOString(),
      userAmount,
      frontImage,
      rearImage,
      performRiskAssessment: true,
    });
    const resp = await checkAltFetch({
      cfg,
      credentials: creds,
      path: '/fincapture/deposit/process',
      body: processBody,
      fetchImpl,
      jwtCache,
    });
    const raw = await resp.text();
    let json;
    try { json = JSON.parse(raw); } catch { json = { raw }; }
    const reference = json?.referenceNumber != null ? String(json.referenceNumber) : (json?.reference ?? null);
    const apiStatus = Number(json?.status ?? json?.statusCode);
    const isRejected = apiStatus === 120 || /^\s*rejected/i.test(String(json?.status ?? ''));
    const status = !resp.ok ? 'error' : isRejected ? 'rejected' : (apiStatus === 40 ? 'pending_approval' : 'submitted');
    await client.query(
      `UPDATE public.aws_provider_sandbox_operations
       SET status = $2, sandbox_http_called = true, provider_reference = $3, metadata = metadata || $4::jsonb, updated_at = now()
       WHERE id = $1::uuid`,
      [queued.id, status, reference, JSON.stringify({ response_keys: json && typeof json === 'object' ? Object.keys(json) : [] })],
    );
    return jsonResult({
      success: resp.ok && !isRejected,
      liveProviderCalled: true,
      productionRecordsMutated: false,
      userAmount,
      scale: 'integer_cents',
      reference,
      status,
      ssoKeySource: 'uat_tenant_account',
      deposit_id: queued.id,
      imagePipeline: 'browser_prepare_aws_base64',
      data: json,
    }, resp.ok ? 200 : 502);
  },
};

const approveDeposit = {
  run: async ({ client, mapping, body, ctx, fetchImpl }) => {
    const actionName = body.action === 'reject' ? 'reject' : (body.action === 'approve' ? 'approve' : null);
    if (!actionName) return fail('action must be approve or reject', 400);
    const bodyReference = body.referenceNumber || body.checkalt_reference || null;
    if (!body.deposit_id && !bodyReference) {
      return fail('Deposit has no CheckAlt reference yet — cannot approve/reject', 400);
    }
    // The deposit row (by id, or by the reference it stores) is what binds the
    // action to a tenant. A bare reference with no recorded deposit is refused,
    // so it cannot approve or reject another tenant's deposit.
    const ops = body.deposit_id
      ? (await client.query(
        `SELECT id, tenant_id, provider_reference, status, metadata
         FROM public.aws_provider_sandbox_operations
         WHERE id = $1::uuid AND provider = 'checkalt' LIMIT 1`,
        [body.deposit_id],
      )).rows
      : (await client.query(
        `SELECT id, tenant_id, provider_reference, status, metadata
         FROM public.aws_provider_sandbox_operations
         WHERE provider = 'checkalt' AND provider_reference = $1 LIMIT 2`,
        [String(bodyReference)],
      )).rows;
    if (ops.length !== 1) {
      return fail(ops.length ? 'Deposit reference is ambiguous' : 'Deposit not found', ops.length ? 409 : 404);
    }
    const op = ops[0];
    const denied = await denyUnlessCheckAltTenantRole(client, mapping.application_user_id, op.tenant_id);
    if (denied) return denied;
    const reference = op.provider_reference;
    const cancellable = actionName === 'reject' && ['submitted', 'pending', 'processing'].includes(op.status ?? '');
    if (op.status !== 'pending_approval' && !cancellable) {
      return fail(`Deposit is in '${op.status}' status, not pending_approval`, 409);
    }
    if (!reference) return fail('Deposit has no CheckAlt reference yet — cannot approve/reject', 400);
    const cfg = uatCfg(ctx.uat);
    const creds = credentialsOf(ctx.uat);
    const payload = {
      fiKey: cfg.fi_key,
      referenceNumber: Number(reference),
      action: actionName === 'approve' ? 1 : 2,
    };
    if (actionName === 'approve') {
      if (body.approved_amount !== undefined) payload.approvedAmount = body.approved_amount;
      if (body.micr_account_number) payload.checkAccountNumber = body.micr_account_number;
    } else {
      payload.rejectCode = body.reject_code ?? 1721;
      if (body.reject_notes) payload.rejectNotes = body.reject_notes;
    }
    const resp = await checkAltFetch({
      cfg, credentials: creds, path: '/fincapture/deposit/approve', body: payload, fetchImpl, jwtCache,
    });
    const raw = await resp.text();
    let json;
    try { json = JSON.parse(raw); } catch { json = { raw }; }
    if (!resp.ok) {
      return fail('CheckAlt approval call failed', 502, { status: resp.status, details: json, liveProviderCalled: true });
    }
    if (json?.success !== true) {
      return fail('CheckAlt did not confirm the approval', 502, {
        status: json?.status ?? null,
        status_description: json?.statusDescription ?? null,
        details: json,
        liveProviderCalled: true,
      });
    }
    const apiStatusText = `${json?.status ?? ''} ${json?.statusDescription ?? ''}`.toLowerCase();
    let internalStatus = actionName === 'approve' ? 'submitted' : 'rejected';
    if (apiStatusText.includes('reject')) internalStatus = 'rejected';
    else if (apiStatusText.includes('approv') || apiStatusText.includes('submit')) internalStatus = 'submitted';
    await client.query(
      `UPDATE public.aws_provider_sandbox_operations
       SET status = $2, metadata = metadata || $3::jsonb, updated_at = now()
       WHERE id = $1::uuid`,
      [op.id, internalStatus, JSON.stringify({ last_approve: json, production_table_written: false })],
    ).catch(() => {});
    return jsonResult({
      success: true,
      status: internalStatus,
      status_description: json?.statusDescription ?? null,
      api_status: json?.status ?? null,
      data: json,
      liveProviderCalled: true,
      productionRecordsMutated: false,
    });
  },
};

const prepareImage = {
  run: async ({ client, mapping, body, deps = {} }) => {
    if (!body.check_intake_item_id) return fail('check_intake_item_id is required', 400);
    const side = body.side === 'back' ? 'back' : (body.side === 'front' ? 'front' : null);
    if (!side) return fail('side must be front or back', 400);
    const check = (await client.query(
      `SELECT id, tenant_id, front_image_path, back_image_path, back_image_deposit_path
       FROM public.check_intake_items WHERE id = $1::uuid`,
      [body.check_intake_item_id],
    )).rows[0];
    if (!check) return fail('Check not found', 404);
    const denied = await denyUnlessCheckAltTenantRole(
      client,
      mapping.application_user_id,
      check.tenant_id,
      'Non-members cannot prepare Check Alt deposit images. Membership of the tenant is required.',
    );
    if (denied) return denied;
    const sourcePath = side === 'front'
      ? check.front_image_path
      : (check.back_image_deposit_path || check.back_image_path);
    if (!sourcePath) return fail(`${side} image path is missing`, 400);
    if (isSvgPath(sourcePath) && side === 'back') {
      return fail('Back image needs an approved deposit JPEG before submission. Generate and approve the deposit image before depositing.', 400);
    }
    if (side === 'back' && !check.back_image_deposit_path && !isRasterPath(sourcePath)) {
      return fail('Back image needs an approved deposit JPEG before submission. Generate and approve the deposit image before depositing.', 400);
    }
    const preparedPath = toDepositPath(sourcePath);
    const cached = await reusablePreparedBytes(preparedPath, deps);
    if (cached) {
      return jsonResult({
        success: true,
        prepared_path: preparedPath,
        cached: true,
        liveProviderCalled: false,
        bytes: cached.length,
      });
    }
    const bytes = await downloadClaimFileBytes(sourcePath, deps);
    if (!bytes) return fail(`${side} image download failed`, 404);
    const sourceInfo = await inspectOriented(bytes);
    // Browser alreadyGood: return the original storage path, do not re-encode.
    if (isAlreadyDepositReady(sourceInfo)) {
      return jsonResult({
        success: true,
        prepared_path: sourcePath,
        cached: false,
        passthrough: true,
        liveProviderCalled: false,
        bytes: bytes.length,
        source_bytes: bytes.length,
      });
    }
    // Architecture A: AWS does not clone the browser JPEG encoder. Command
    // Center / deposit ops run prepareCheckAltDeposit in the browser; this
    // function only reuses an already-good original or a cached .deposit2.jpg.
    return fail(
      'Check image must be prepared in the browser before submission.',
      409,
      { error: 'browser_prepare_required', side, source_bytes: bytes.length },
    );
  },
};

/**
 * The sandbox submit for the scheduled auto-deposit job (auto-deposit.mjs), the staging counterpart of the production
 * submit's `automation` argument. It is an export a job calls with its own database client; it is not in
 * CHECKALT_PARITY_HANDLERS and takes no event, so no HTTP request reaches it. The caller has already opened the
 * transaction and bound the acting user's identity.
 *
 * It runs the same submitDeposit.run the Deposit button runs on staging, after: sandbox execution is on and
 * credentials load (checkAltParityContext), the acting user is a member of the check's company, the company's opt-in
 * is on and that user's per-check code matches the check and its amount (authorizeAutoDepositAutomation), and no
 * sandbox submit is already recorded for the check. Only the check id is taken from `body`.
 */
export async function runSandboxCheckAltSubmitForAutoDeposit({
  client, mapping, body = {}, automation = null, fetchImpl = fetch, deps = {}, onQueued = null,
} = {}) {
  // Loaded here, not at the top: an older checkalt-authz.mjs (deploy order or rollback) must not stop this module, and
  // with it every sandbox Check Alt request, from linking. Without the authority functions the entry refuses.
  const {
    authorizeAutoDepositAutomation, isAutoDepositAutomation, serverAmountCentsFromCheck,
  } = await import('../production/checkalt-authz.mjs');
  if (typeof authorizeAutoDepositAutomation !== 'function' || typeof isAutoDepositAutomation !== 'function'
    || typeof serverAmountCentsFromCheck !== 'function') {
    return fail('automation_unsupported', 403);
  }
  if (!isAutoDepositAutomation(automation)) return fail('automation_unsupported', 403);
  const checkId = body?.check_intake_item_id;
  if (!checkId) return fail('check_intake_item_id is required', 400);
  await client.query('SELECT set_config($1, $2, true)', ['request.provider_sandbox', '1']);
  const ctx = await checkAltParityContext({
    client, mapping, body: {}, requireAdmin: false, allowPlatformOwner: false, loadSandbox: deps.loadSandboxCredentials,
  });
  if (ctx.error) return ctx;
  const check = (await client.query(
    'SELECT id, tenant_id, amount FROM public.check_intake_items WHERE id = $1::uuid',
    [checkId],
  )).rows[0];
  if (!check) return fail('Check not found', 404);
  const denied = await denyUnlessCheckAltTenantRole(client, mapping.application_user_id, check.tenant_id);
  if (denied) return denied;
  const authority = await authorizeAutoDepositAutomation(client, {
    userId: mapping.application_user_id, check, amountCents: serverAmountCentsFromCheck(check),
  });
  if (!authority.ok) return fail(authority.error, 403);
  const already = await loadSandboxCheckAltSubmit(client, { tenantId: check.tenant_id, checkId: check.id });
  if (already) {
    return fail('deposit_already_exists', 409, { duplicate: true, deposit_id: already.id, status: already.status });
  }
  let result;
  try {
    result = await submitDeposit.run({
      client, mapping, body: { check_intake_item_id: check.id }, ctx, fetchImpl, deps, onQueued,
    });
  } catch (error) {
    // Two runs at once: the unique key refused the second insert before any provider call.
    if (error?.code === '23505') return fail('deposit_already_exists', 409, { duplicate: true });
    throw error;
  }
  return { ...result, productionExecution: false, checkaltHost: CHECKALT_UAT_HOST };
}

export const CHECKALT_PARITY_HANDLERS = {
  'checkalt-test-connection': wrap(testConnection),
  'checkalt-register-account': wrap(registerAccount),
  'checkalt-verify-account': wrap(verifyAccount),
  'checkalt-account-status': wrap(accountStatus),
  'checkalt-deposit-history': wrap(depositHistory),
  'checkalt-poll-status': wrap(pollStatus),
  'checkalt-submit-deposit': wrap(submitDeposit),
  'checkalt-approve-deposit': wrap(approveDeposit),
  'checkalt-prepare-image': wrap(prepareImage),
};
