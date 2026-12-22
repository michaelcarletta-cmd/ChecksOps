import { databaseSecretConfigured } from './secrets.mjs';
import { probeDatabase, probeIsHealthy } from './db-health.mjs';
import { redactFunctionDefInspect, validateReadonlyCoreTables } from './db-readonly-validate.mjs';
import { authorizeDbValidatorDetails, dbValidatorHttpResponse } from './db-validator-access.mjs';
import { handleIdentityMe, resolveIdentitySession } from './identity.mjs';
import { handleAuthorizationProbe, handleJwksCheck } from './authorization.mjs';
import { AUTH_ROUTES } from './auth-cognito.mjs';
import { readinessSnapshot, stagingSafetyHolds } from './ops-readiness.mjs';
import { handleDataQuery, handleDataRpc, handleWritesDisabled, handleFunctionsDisabled, resolveClaims } from './data.mjs';
import { handleWrite } from './write.mjs';
import { handleProviderRequest } from './providers.mjs';
import { handleTenantSecurityCompliance } from './tenant-security-compliance.mjs';
import {
  handleStorageSign,
  handleStorageSignMany,
  handleStorageList,
  handleStorageDownload,
  handleStoragePublic,
  handleStorageWritesDisabled,
  handlePublicSignatureDocument,
} from './storage.mjs';
import * as storageApi from './storage.mjs';
import { handlePublicEndorsement } from './check-endorsement.mjs';
import { handlePublicSignatureSubmit } from './signature-submit.mjs';
import { handlePublicInvoice } from './public-invoice.mjs';
import {
  handleStorageUploadUrl,
  handleStorageDelete,
  handleStorageMove,
} from './storage-write.mjs';
import { handleWorkflowRequest } from './workflow.mjs';
import { handleFinancialRequest } from './financial.mjs';
import { handleSandboxRequest } from './sandbox.mjs';
import { handleCollectionV2UatRequest } from './tenant-collection-v2-uat.mjs';
import { handleTmpRlsCatalogInspectRequest } from './tenant-maintenance-payments-catalog-inspect.mjs';
import {
  handleSql53ProductionReadonlyInspect,
  isSql53ProductionReadonlyInspectEvent,
} from './sql53-production-readonly-inspect.mjs';

// Sent on every response this function builds (pen test PT-47865, F-03).
export const SECURITY_HEADERS = Object.freeze({
  'x-content-type-options': 'nosniff',
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-frame-options': 'DENY',
});

const json = (statusCode, body) => ({
  statusCode,
  headers: {
    ...SECURITY_HEADERS,
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization,content-type,x-request-id,x-user-id,x-tenant-id,x-role,x-cognito-sub,x-bridge-secret,x-signature,x-timestamp,x-nonce,x-webhook-id,webhook-id,webhook-timestamp,webhook-signature,x-moov-signature,x-moov-timestamp,x-moov-webhook-id',
    'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
  },
  body: JSON.stringify(body),
});

export const requestPath = (event) => {
  const rawPath = event?.rawPath || event?.requestContext?.http?.path || '/';
  const stage = event?.requestContext?.stage;
  let path = String(rawPath).split('?')[0] || '/';

  if (stage && stage !== '$default') {
    const prefix = `/${stage}`;
    if (path === prefix) {
      path = '/';
    } else if (path.startsWith(`${prefix}/`)) {
      path = path.slice(prefix.length);
    }
  }

  if (path.length > 1 && path.endsWith('/')) {
    path = path.slice(0, -1);
  }

  return path;
};

const READ_ONLY_PATHS = new Set([
  '/db-health',
  '/db-readonly-validate',
  '/identity/me',
  '/identity/session',
  '/ops/readiness',
  '/cutover/readiness',
  '/inspect/tmp-rls-catalog',
]);

const tenantComplianceMatch = (path) => path.match(/^\/tenants\/([^/]+)\/security-compliance$/);

export const publicDbHealthResponse = (probe) => {
  const healthy = probeIsHealthy(probe);
  return {
    statusCode: healthy ? 200 : 503,
    body: {
      service: 'checksops-api',
      status: healthy ? 'ok' : 'unhealthy',
    },
  };
};

export const publicDbValidationResponse = (validation) => ({
  statusCode: validation?.ok ? 200 : 503,
  body: {
    service: 'checksops-api',
    status: validation?.ok ? 'ok' : 'unhealthy',
    readOnly: true,
  },
});

export const handleDbReadonlyValidateRequest = async (event, {
  validate = validateReadonlyCoreTables,
  resolveAuth = resolveClaims,
  authorizeDetails = (opts) => authorizeDbValidatorDetails({
    ...opts,
    resolveIdentity: opts.resolveIdentity || resolveIdentitySession,
  }),
} = {}) => {
  const validation = await validate();
  const auth = await resolveAuth(event);
  const access = await authorizeDetails({ auth });
  return dbValidatorHttpResponse({
    access,
    validation,
    publicResponse: publicDbValidationResponse,
    details: (result) => {
      const body = {
        service: 'checksops-api',
        environment: process.env.CHECKSOPS_ENV || 'unknown',
        productionSupabaseChanged: false,
        ...result,
      };
      delete body.inspect;
      if (access.reason === 'staging_admin') {
        body.inspect = redactFunctionDefInspect(result?.inspect);
      }
      return {
        statusCode: result.ok ? 200 : 503,
        body,
      };
    },
  });
};

export const handler = async (event) => {
  const method = (event?.requestContext?.http?.method || event?.httpMethod || 'GET').toUpperCase();
  const path = requestPath(event);

  if (isSql53ProductionReadonlyInspectEvent(event)) {
    const result = await handleSql53ProductionReadonlyInspect(event);
    return json(result.statusCode, result.body);
  }

  if (method === 'OPTIONS') {
    return json(204, {});
  }
  const complianceRoute = tenantComplianceMatch(path);

  if ((READ_ONLY_PATHS.has(path) || complianceRoute) && method !== 'GET') {
    return json(405, {
      error: 'method_not_allowed',
      message: 'This staging validation route is GET-only. No writes.',
    });
  }

  if (method === 'GET' && (path === '/' || path === '/health')) {
    // An anonymous caller gets liveness only (pen test PT-47865, F-01). The service, environment and
    // database configuration are for a signed-in caller.
    const headers = event?.headers || {};
    const signedIn = (headers.authorization || headers.Authorization) ? (await resolveClaims(event)).ok : false;
    if (!signedIn) return json(200, { status: 'ok' });
    return json(200, {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      status: 'ok',
      database: 'not-connected',
      databaseSecretConfigured: databaseSecretConfigured(),
      databaseName: process.env.DATABASE_NAME || null,
      productionSupabaseChanged: false,
    });
  }

  if (method === 'GET' && (path === '/ops/readiness' || path === '/cutover/readiness')) {
    const snapshot = readinessSnapshot();
    const holds = stagingSafetyHolds(snapshot);
    return json(200, {
      ...snapshot,
      holds,
    });
  }

  if (method === 'GET' && path === '/db-health') {
    const probe = await probeDatabase();
    const healthy = probeIsHealthy(probe);
    const auth = await resolveClaims(event);
    if (!auth.ok) {
      const publicResult = publicDbHealthResponse(probe);
      return json(publicResult.statusCode, publicResult.body);
    }
    return json(healthy ? 200 : 503, {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      ...probe,
    });
  }

  if (method === 'GET' && path === '/db-readonly-validate') {
    const result = await handleDbReadonlyValidateRequest(event);
    return json(result.statusCode, result.body);
  }

  // TEMPORARY staging-only TMP RLS catalog inspect. Remove with tenant-maintenance-payments-catalog-inspect.mjs.
  const tmpRlsCatalog = await handleTmpRlsCatalogInspectRequest(event, path, method);
  if (tmpRlsCatalog) {
    return json(tmpRlsCatalog.statusCode || (tmpRlsCatalog.ok ? 200 : 403), {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      readOnly: true,
      writesAttempted: false,
      ...tmpRlsCatalog,
    });
  }

  if (method === 'GET' && (path === '/identity/me' || path === '/identity/session')) {
    const identity = await handleIdentityMe(event);
    return json(identity.statusCode || (identity.ok ? 200 : 401), {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      ...identity,
    });
  }

  if (method === 'GET' && complianceRoute) {
    const result = await handleTenantSecurityCompliance(event, decodeURIComponent(complianceRoute[1]));
    if (!result.ok) {
      return json(result.statusCode || 500, {
        error: result.error || 'tenant_compliance_read_failed',
        message: result.message || null,
      });
    }
    return json(200, result.snapshot);
  }

  if ((method === 'GET' || method === 'POST') && path === '/authorization/probe') {
    const probe = await handleAuthorizationProbe(event);
    return json(probe.statusCode || (probe.ok ? 200 : 401), {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      ...probe,
    });
  }

  if ((method === 'GET' || method === 'POST') && path === '/authorization/isolation') {
    const probe = await handleAuthorizationProbe(event);
    return json(probe.statusCode || (probe.ok ? 200 : 401), {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      ...probe,
    });
  }

  if (method === 'GET' && path === '/authorization/jwks-check') {
    const jwks = await handleJwksCheck(event);
    return json(jwks.statusCode || (jwks.ok ? 200 : 503), {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      ...jwks,
    });
  }

  if (method === 'POST' && AUTH_ROUTES[path]) {
    const result = await AUTH_ROUTES[path](event);
    return json(result.statusCode || (result.ok ? 200 : 400), {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      ...result,
    });
  }

  if (method === 'POST' && path === '/data/query') {
    const result = await handleDataQuery(event);
    return json(result.statusCode || (result.ok ? 200 : 401), {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      ...result,
    });
  }

  if (method === 'POST' && path === '/data/rpc') {
    const result = await handleDataRpc(event);
    return json(result.statusCode || (result.ok ? 200 : 401), {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      ...result,
    });
  }

  if (method === 'POST' && path === '/data/write') {
    const result = await handleWrite(event);
    return json(result.statusCode || (result.ok ? 200 : 401), {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      ...result,
    });
  }

  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && path.startsWith('/data/')) {
    const result = await handleWritesDisabled(event);
    return json(403, {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      ...result,
    });
  }


  const brandingLogoPath = path.replace(/^\/prep(?=\/|$)/, '') || '/';
  const handleBrandingLogo = storageApi.handleBrandingLogo;
  if (typeof handleBrandingLogo === 'function' && method === 'GET' && (brandingLogoPath === '/branding/logo' || /^\/branding\/logo\/[0-9a-fA-F-]{36}$/.test(brandingLogoPath))) {
    const result = await handleBrandingLogo({ ...event, rawPath: brandingLogoPath });
    if (result.binary && result.body) {
      return {
        statusCode: 200,
        headers: {
          ...SECURITY_HEADERS,
          'content-type': result.contentType || 'image/png',
          'cache-control': 'public, max-age=3600',
          'access-control-allow-origin': '*',
        },
        isBase64Encoded: true,
        body: Buffer.from(result.body).toString('base64'),
      };
    }
    return json(result.statusCode || 404, {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      ...result,
    });
  }

  if (method === 'GET' && path === '/storage/public') {
    const result = await handleStoragePublic(event);
    if (result.redirect && result.location) {
      return {
        statusCode: 302,
        headers: {
          ...SECURITY_HEADERS,
          'content-type': 'application/json',
          'cache-control': 'no-store',
          location: result.location,
          'access-control-allow-origin': '*',
          'access-control-allow-headers': 'authorization,content-type,x-request-id,x-user-id,x-tenant-id,x-role,x-cognito-sub,x-bridge-secret,x-signature,x-timestamp,x-nonce,x-webhook-id,webhook-id,webhook-timestamp,webhook-signature,x-moov-signature,x-moov-timestamp,x-moov-webhook-id',
          'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
        },
        body: JSON.stringify({
          service: 'checksops-api',
          environment: process.env.CHECKSOPS_ENV || 'unknown',
          productionSupabaseChanged: false,
          signedUrl: result.signedUrl,
          bucket: result.bucket,
          path: result.path,
        }),
      };
    }
    return json(result.statusCode || 403, {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      ...result,
    });
  }

  if (method === 'POST' && path === '/storage/sign') {
    const result = await handleStorageSign(event);
    return json(result.statusCode || (result.ok ? 200 : 401), {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      ...result,
    });
  }

  if (method === 'POST' && path === '/storage/sign-many') {
    const result = await handleStorageSignMany(event);
    return json(result.statusCode || (result.ok ? 200 : 401), {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      ...result,
    });
  }

  if (method === 'POST' && path === '/storage/list') {
    const result = await handleStorageList(event);
    return json(result.statusCode || (result.ok ? 200 : 401), {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      ...result,
    });
  }

  if (method === 'POST' && path === '/storage/download') {
    const result = await handleStorageDownload(event);
    return json(result.statusCode || (result.ok ? 200 : 401), {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      ...result,
    });
  }

  if (method === 'POST' && (path === '/storage/upload-url' || path === '/storage/upload')) {
    const result = await handleStorageUploadUrl(event);
    return json(result.statusCode || (result.ok ? 200 : 401), {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      ...result,
    });
  }

  if (method === 'POST' && path === '/storage/delete') {
    const result = await handleStorageDelete(event);
    return json(result.statusCode || (result.ok ? 200 : 401), {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      ...result,
    });
  }

  if (method === 'POST' && path === '/storage/move') {
    const result = await handleStorageMove(event);
    return json(result.statusCode || (result.ok ? 200 : 401), {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      ...result,
    });
  }

  if (path.startsWith('/storage')) {
    const result = await handleStorageWritesDisabled(event);
    return json(result.statusCode || 403, {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      ...result,
    });
  }

  if (method === 'POST' && path === '/public/signature-document') {
    const result = await handlePublicSignatureDocument(event);
    return json(result.statusCode || (result.ok ? 200 : 400), {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      ...result,
    });
  }

  if (method === 'POST' && path === '/public/endorsement') {
    const result = await handlePublicEndorsement(event);
    return json(result.statusCode || (result.ok ? 200 : 400), {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      ...result,
    });
  }

  if (method === 'POST' && path === '/public/signature-submit') {
    const result = await handlePublicSignatureSubmit(event);
    return json(result.statusCode || (result.ok ? 200 : 400), {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      ...result,
    });
  }

  if (method === 'POST' && path === '/public/invoice') {
    const result = await handlePublicInvoice(event);
    return json(result.statusCode || (result.ok ? 200 : 400), {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      ...result,
    });
  }

  // TEMPORARY staging-only Collection V2 UAT harness. Remove with tenant-collection-v2-uat.mjs.
  const collectionV2Uat = await handleCollectionV2UatRequest(event, path, method);
  if (collectionV2Uat) {
    return json(collectionV2Uat.statusCode || (collectionV2Uat.ok ? 200 : 403), {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      liveProviderTransactions: false,
      ...collectionV2Uat,
    });
  }

  const sandbox = await handleSandboxRequest(event, path, method);
  if (sandbox) {
    return json(sandbox.statusCode || (sandbox.ok ? 200 : 403), {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      productionWebhooksRedirected: false,
      productionDnsChanged: false,
      liveProviderTransactions: false,
      ...sandbox,
    });
  }

  const financial = await handleFinancialRequest(event, path, method);
  if (financial) {
    return json(financial.statusCode || (financial.ok ? 200 : 403), {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      productionWebhooksRedirected: false,
      productionDnsChanged: false,
      liveProviderTransactions: false,
      ...financial,
    });
  }

  const workflow = await handleWorkflowRequest(event, path, method);
  if (workflow) {
    return json(workflow.statusCode || (workflow.ok ? 200 : 403), {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      productionWebhooksRedirected: false,
      ...workflow,
    });
  }

  // Push sender (push-sender.mjs): EventBridge Scheduler direct invocation of job 'push-send' only.
  if (path === '/scheduled/push-send') {
    const { handlePushSendJob, isPushSendInvocation } = await import('./push-sender.mjs');
    if (isPushSendInvocation(event)) {
      const sent = await handlePushSendJob(event);
      return json(sent.statusCode || (sent.ok ? 200 : 403), {
        service: 'checksops-api',
        environment: process.env.CHECKSOPS_ENV || 'unknown',
        ...sent,
      });
    }
  }

  // Partner webhook sender (partner-webhook-sender.mjs): EventBridge Scheduler direct invocation of job
  // 'partner-webhook-send' only.
  if (path === '/scheduled/partner-webhook-send') {
    const { handlePartnerWebhookSendJob, isPartnerWebhookSendInvocation } = await import('./partner-webhook-sender.mjs');
    if (isPartnerWebhookSendInvocation(event)) {
      const sent = await handlePartnerWebhookSendJob(event);
      return json(sent.statusCode || (sent.ok ? 200 : 403), {
        service: 'checksops-api',
        environment: process.env.CHECKSOPS_ENV || 'unknown',
        ...sent,
      });
    }
  }

  // ClaimTitan sync (claimtitan-sync.mjs, SQL 204): EventBridge Scheduler direct invocation of job 'claimtitan-sync'
  // only. It sends the queued check-update notes to linked ClaimTitan claims; off unless AWS_CLAIMTITAN_SYNC_ENABLED
  // is exactly 'true'.
  if (path === '/scheduled/claimtitan-sync') {
    const { handleClaimTitanSyncJob, isClaimTitanSyncInvocation } = await import('./claimtitan-sync.mjs');
    if (isClaimTitanSyncInvocation(event)) {
      const sent = await handleClaimTitanSyncJob(event);
      return json(sent.statusCode || (sent.ok ? 200 : 403), {
        service: 'checksops-api',
        environment: process.env.CHECKSOPS_ENV || 'unknown',
        ...sent,
      });
    }
  }

  // Auto-deposit dry run (auto-deposit-dry-run.mjs): EventBridge Scheduler direct invocation of job
  // 'auto-deposit-dry-run' only. Read-only: it reports what an automatic deposit would submit and moves nothing.
  if (path === '/scheduled/auto-deposit-dry-run') {
    const { handleAutoDepositDryRunJob, isAutoDepositDryRunInvocation } = await import('./auto-deposit-dry-run.mjs');
    if (isAutoDepositDryRunInvocation(event)) {
      const report = await handleAutoDepositDryRunJob(event);
      return json(report.statusCode || (report.ok ? 200 : 403), {
        service: 'checksops-api',
        environment: process.env.CHECKSOPS_ENV || 'unknown',
        ...report,
      });
    }
  }

  // Auto-deposit (auto-deposit.mjs): EventBridge Scheduler direct invocation of job 'auto-deposit' only. It submits
  // check deposits for opted-in companies; off unless AWS_AUTO_DEPOSIT_ENABLED is exactly 'true'.
  if (path === '/scheduled/auto-deposit') {
    const { handleAutoDepositJob, isAutoDepositInvocation } = await import('./auto-deposit.mjs');
    if (isAutoDepositInvocation(event)) {
      const report = await handleAutoDepositJob(event);
      return json(report.statusCode || (report.ok ? 200 : 403), {
        service: 'checksops-api',
        environment: process.env.CHECKSOPS_ENV || 'unknown',
        ...report,
      });
    }
  }

  // Auto-payout dry run (auto-payout-dry-run.mjs): EventBridge Scheduler direct invocation of job
  // 'auto-payout-dry-run' only. Read-only: it reports what the automatic stakeholder payout would pay and moves nothing.
  if (path === '/scheduled/auto-payout-dry-run') {
    const { handleAutoPayoutDryRunJob, isAutoPayoutDryRunInvocation } = await import('./auto-payout-dry-run.mjs');
    if (isAutoPayoutDryRunInvocation(event)) {
      const report = await handleAutoPayoutDryRunJob(event);
      return json(report.statusCode || (report.ok ? 200 : 403), {
        service: 'checksops-api',
        environment: process.env.CHECKSOPS_ENV || 'unknown',
        ...report,
      });
    }
  }

  // Auto-payout (auto-payout.mjs): EventBridge Scheduler direct invocation of job 'auto-payout' only. It pays the
  // stakeholders of armed checks whose deposit has cleared; off unless AWS_AUTO_PAYOUT_ENABLED is exactly 'true'.
  if (path === '/scheduled/auto-payout') {
    const { handleAutoPayoutJob, isAutoPayoutInvocation } = await import('./auto-payout.mjs');
    if (isAutoPayoutInvocation(event)) {
      const report = await handleAutoPayoutJob(event);
      return json(report.statusCode || (report.ok ? 200 : 403), {
        service: 'checksops-api',
        environment: process.env.CHECKSOPS_ENV || 'unknown',
        ...report,
      });
    }
  }

  // Wallet top-up (wallet-topup.mjs, SQL 199): EventBridge Scheduler direct invocation of job 'wallet-topup-dry-run'
  // (reports what it would pull; off unless AWS_WALLET_TOPUP_DRY_RUN_ENABLED is exactly 'true') or 'wallet-topup'
  // (pulls from the company's bank to its wallet; off unless AWS_WALLET_TOPUP_ENABLED is exactly 'true') only.
  if (path === '/scheduled/wallet-topup-dry-run' || path === '/scheduled/wallet-topup') {
    const {
      handleWalletTopupDryRunJob, handleWalletTopupJob, isWalletTopupDryRunInvocation, isWalletTopupInvocation,
    } = await import('./wallet-topup.mjs');
    const handler = isWalletTopupDryRunInvocation(event)
      ? handleWalletTopupDryRunJob
      : (isWalletTopupInvocation(event) ? handleWalletTopupJob : null);
    if (handler) {
      const report = await handler(event);
      return json(report.statusCode || (report.ok ? 200 : 403), {
        service: 'checksops-api',
        environment: process.env.CHECKSOPS_ENV || 'unknown',
        ...report,
      });
    }
  }

  // Daily endorsement reminders (endorsement-reminder-sender.mjs): EventBridge Scheduler direct invocation of job
  // 'endorsement-reminders' only.
  if (path === '/scheduled/endorsement-reminders') {
    const { handleEndorsementReminderJob, isEndorsementReminderInvocation } = await import('./endorsement-reminder-sender.mjs');
    if (isEndorsementReminderInvocation(event)) {
      const sent = await handleEndorsementReminderJob(event);
      return json(sent.statusCode || (sent.ok ? 200 : 403), {
        service: 'checksops-api',
        environment: process.env.CHECKSOPS_ENV || 'unknown',
        ...sent,
      });
    }
  }

  // Non-financial Class A scheduled jobs (EventBridge → shared secret).
  if (path.startsWith('/scheduled')) {
    const { handleScheduledRequest } = await import('./scheduled.mjs');
    const scheduled = await handleScheduledRequest(event, path);
    if (scheduled) {
      return json(scheduled.statusCode || (scheduled.ok ? 200 : 403), {
        service: 'checksops-api',
        environment: process.env.CHECKSOPS_ENV || 'unknown',
        productionSupabaseChanged: false,
        productionWebhooksRedirected: false,
        ...scheduled,
      });
    }
  }

  // Class A ordinary application services (email / OCR / HomeownerOps / public directory).
  // MUST run before handleProviderRequest — providers.mjs matches every
  // /functions/v1/* path and returns provider_disabled for unknown names,
  // which would otherwise shadow Class A routes.
  const { handleAppServiceRequest } = await import('./app-services.mjs');
  const appService = await handleAppServiceRequest(event, path, method);
  if (appService) {
    return json(appService.statusCode || (appService.ok ? 200 : 403), {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      productionWebhooksRedirected: false,
      ...appService,
    });
  }

  // Provider / financial Edge Function stubs (staging: execution disabled).
  // Real Moov/CheckAlt money movement stays off until a later controlled phase.
  const provider = await handleProviderRequest(event, path, method);
  if (provider) {
    return json(provider.statusCode || (provider.ok ? 200 : 403), {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      productionWebhooksRedirected: false,
      ...provider,
    });
  }

  if (path.startsWith('/functions')) {
    const result = await handleFunctionsDisabled(event);
    return json(403, {
      service: 'checksops-api',
      environment: process.env.CHECKSOPS_ENV || 'unknown',
      productionSupabaseChanged: false,
      ...result,
    });
  }

  return json(404, {
    error: 'not_found',
    message: 'AWS migration API route is not implemented yet.',
  });
};
