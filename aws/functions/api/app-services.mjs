/**
 * Class A application-service dispatcher.
 * Routes former Supabase Edge Function names to AWS-native handlers
 * BEFORE the catch-all provider_disabled stub.
 */
import { parseBody, ignoredSpoof } from './data.mjs';
import {
  handleSendTransactionalEmail,
  handleSendEmail,
  handleEmailUnsubscribe,
  handlePreviewTransactionalEmail,
  handleNotifyMortgageHandlingRequest,
  handleNotifyHomeownerLead,
  handleNotifyHomeownerLeadAccepted,
} from './email.mjs';
import { handleNotifyMortgageDeskReturn } from './mortgage-desk-return.mjs';
import { handleMortgageDeskEsign } from './mortgage-desk-esign.mjs';
import { handlePublicDemoRequest } from './public-demo-request.mjs';
import {
  handleProcessEmailQueue,
  handleEmailSuppression,
  handleResendWebhook,
} from './email-queue.mjs';
import {
  handleCheckOcrIntake,
  handleDetectEndorsementZone,
  handleCheckOcrBacklog,
} from './ocr.mjs';
import {
  handleHomeownerLedgerView,
  handleHomeownerClaimPortal,
  handleHomeownerLedgerUpload,
  handleHomeownerLedgerAttachUpload,
  handleHomeownerLedgerSignLink,
  handleHomeownerLedgerEndorseLink,
  handleHomeownerLedgerDocumentSignLink,
  handleHomeownerLedgerSend,
  handleSendFileToHomeowner,
  handleSendPortalInvite,
  handleGetCheckImageUrls,
  handlePublicContractorDirectory,
  handleHomeownerUploadCheck,
} from './homeowner.mjs';
import {
  handleHomeownerUploadOtpStart,
  handleHomeownerUploadOtpVerify,
  handleHomeownerUploadSession,
} from './homeowner-otp.mjs';
import { handleSendSms, handleTelnyxSmsStatus } from './sms.mjs';
import {
  handleGenerateChecksopsDoc,
  handleGenerateDocument,
  handleGeneratePolDocx,
  handleContractsPdf,
  handleRetryPdfGeneration,
  handleGenerateInvoice,
  handleGenerateEndorsementPacket,
  handleCompositeEndorsementSignatures,
} from './documents.mjs';
import {
  handleTenantInviteUser,
  handleTenantInviteResend,
  handleCreateTenantUser,
  handleDeleteUser,
  handleGetInstanceUsers,
  handleTenantDomainVerify,
  handleTenantDomainCheck,
  handleTenantDomainRecheckCron,
  handleTenantSetOpenaiKey,
  handleTenantValidateOpenaiKey,
  handleTenantRemoveOpenaiKey,
  handleHireMortgageAgent,
} from './tenant-admin.mjs';
import {
  handleTenantEmailBrandingGet,
  handleTenantEmailBrandingSave,
  handleTenantDomainDisable,
  handleTenantSesIdentityDelete,
  handleTenantEmailPreview,
} from './tenant-email-domain-handlers.mjs';
import { handleSendSignatureRequest } from './esign.mjs';
import { handleCheckEndorsement } from './check-endorsement.mjs';
import { handleCheckReconciliation } from './check-reconciliation.mjs';
import { handleSendPaymentDirectionRequest } from './payment-direction-email.mjs';
import { handleAdminResetTotp } from './admin-reset-totp.mjs';
import { handleBillMortgageHandling } from './bill-mortgage-handling.mjs';
import { handleCheckAltDepositPreflight } from './providers/production/checkalt-preflight.mjs';
import { handleTaxProfiles } from './tax-profiles.mjs';
import { handleTenantManagementV2 } from './tenant-management-v2.mjs';
import {
  handleSaveTenantBillingAccount,
  handleSaveTenantWalletFundingSettings,
} from './tenant-settings-handlers.mjs';
import { handleRecordExternalDisbursement } from './external-disbursement.mjs';
import { handlePushRegisterDevice } from './push-register-device.mjs';
import { handleSaveTenantWalletWithdrawLimits } from './wallet-withdraw-limits.mjs';
import { handleSaveAchAuthorization } from './ach-authorization.mjs';
import { handleTenantAutoDepositOptin } from './auto-deposit-optin.mjs';
import { handleProcoreConnection } from './procore.mjs';
import { handleClaimTitanConnection } from './claimtitan.mjs';
import { handleCheckAutoPayout } from './check-auto-payout.mjs';
import { handleTenantWalletTopup } from './wallet-topup-settings.mjs';
import {
  handleTenantBillingAdmin,
  handleTenantBillingAuthorize,
} from './tenant-billing-handlers.mjs';
import { handleMortgageAgentCompensation } from './mortgage-agent-compensation.mjs';
import {
  handleClaimLibraryDocuments,
  handleHomeownerRevokeLibraryDocument,
  handleHomeownerShareLibraryDocument,
  handleHomeownerSharedDocumentUrl,
  handleTenantLibraryDocumentCreate,
} from './tenant-library.mjs';
import { handleSignatureLibraryDocumentCopy } from './signature-library-source.mjs';
import { handlePartnerApiRequest, isPartnerApiPath } from './partner-api.mjs';
import { handlePartnerConnections } from './partner-connections.mjs';
import { handlePlatformAnnouncements } from './platform-announcements.mjs';

export const CLASS_A_FUNCTIONS = new Set([
  // Email
  'send-email',
  'send-transactional-email',
  'preview-transactional-email',
  'handle-email-unsubscribe',
  'handle-email-suppression',
  'process-email-queue',
  'resend-webhook',
  'notify-mortgage-handling-request',
  // SQL 122: "work returned" email of a completed Desk request (once per request)
  'notify-mortgage-desk-return',
  // SQL 124: the Desk reads its request's check thread, files and signature requests,
  // sends a check file for signature (sender ChecksOps) and posts homeowner timeline notes
  'mortgage-desk-esign',
  'notify-homeowner-lead',
  'notify-homeowner-lead-accepted',
  'send-portal-invite',
  'send-file-to-homeowner',
  // SMS
  'send-sms',
  'telnyx-sms-status',
  // OCR / docs
  'check-ocr-intake',
  'check-ocr-backlog',
  'detect-endorsement-zone',
  'get-check-image-urls',
  'generate-document',
  'generate-checksops-doc',
  'generate-pol-docx',
  'contracts-pdf',
  'retry-pdf-generation',
  'generate-invoice',
  'generate-endorsement-packet',
  'composite-endorsement-signatures',
  // HomeownerOps (non-financial)
  'homeowner-ledger-view',
  'homeowner-claim-portal',
  'homeowner-ledger-upload',
  'homeowner-ledger-sign-link',
  'homeowner-ledger-endorse-link',
  'homeowner-ledger-document-sign-link',
  'homeowner-ledger-send',
  'homeowner-ledger-attach-upload',
  'homeowner-upload-check',
  // Document Library (SQL 94): library rows, per-claim homeowner sharing, e-sign source
  'tenant-library-document-create',
  'claim-library-documents',
  'homeowner-share-library-document',
  'homeowner-share-library-document-revoke',
  'homeowner-shared-document-url',
  'signature-library-document-copy',
  'send-signature-request',
  'check-endorsement',
  'check-reconciliation',
  'send-payment-direction-request',
  'admin-reset-totp',
  'bill-mortgage-handling',
  'checkalt-deposit-preflight',
  'homeowner-upload-otp-start',
  'homeowner-upload-otp-verify',
  'homeowner-upload-session',
  // Tenant admin / domain / BYOK
  'tenant-invite-user',
  'tenant-invite-resend',
  'create-tenant-user',
  'delete-user',
  'get-instance-users',
  'tenant-domain-verify',
  'tenant-domain-check',
  'tenant-domain-recheck-cron',
  'tenant-domain-disable',
  'tenant-email-branding-get',
  'tenant-email-branding-save',
  'tenant-email-preview',
  'tenant-ses-identity-delete',
  'tenant-set-openai-key',
  'tenant-validate-openai-key',
  'tenant-remove-openai-key',
  'tenant-management-v2',
  // Mortgage desk hire (Cognito + identity_accounts)
  'hire-mortgage-agent',
  'mortgage-agent-compensation',
  'tenant-tax-profiles',
  'save-tenant-billing-account',
  // WalletOps automatic funding settings (tenant_wallet_funding_settings, a money table): the
  // flagged server write, since the generic /data/write route refuses the table.
  'save-tenant-wallet-funding-settings',
  // Transfer-to-bank limits (SQL 164 columns of tenant_wallet_funding_settings): members, wallet.fund step-up.
  'save-tenant-wallet-withdraw-limits',
  // ACH debit authorization for a funding account (ach_authorizations, a money table; owner report 2026-11-19)
  'save-ach-authorization',
  // Automatic check deposits, a company's opt-in (SQL 195): any member; turning on needs the deposit.auto_optin step-up
  'tenant-auto-deposit-optin',
  // Procore connection (procore.mjs): a member connects the company's Procore account and lists its projects (read-only)
  'procore-connection',
  // ClaimTitan connection (claimtitan.mjs, SQL 202): a member connects one ClaimTitan team, previews and links its claims
  'claimtitan-connection',
  // Automatic payout for one check (SQL 196): any member of the check's company; turning on needs the payout.auto_arm step-up of this login
  'check-auto-payout',
  // Wallet top-up robots (SQL 199): any member of the company; turning one on needs the wallet.topup_authorize step-up of this login
  'tenant-wallet-topup',
  // A payment made outside ChecksOps, recorded against a check (SQL 147; never calls Moov)
  'record-external-disbursement',
  // App push notifications (SQL 171): the signed-in user registers or removes this phone's push token
  'push-register-device',
  // Partner API connections (SQL 187): the platform owner creates, lists, changes and revokes a partner's API key
  'partner-api-connections',
  'tenant-company-branding-save',
  'tenant-billing-admin',
  'tenant-billing-authorize',
  // Platform owner
  'platform-announcements',
  // Public directory
  'public-contractor-directory',
  'contractor-directory-search',
  // Public marketing "Request demo" form (checksops.com#demo): anonymous, fixed recipient
  'demo-request',
]);

export const functionNameFromPath = (path) => {
  const match = String(path || '').match(/^\/functions(?:\/v1)?\/([^/]+)$/);
  return match ? decodeURIComponent(match[1]) : null;
};

const notYet = (name, spoof, note) => ({
  ok: false,
  statusCode: 501,
  error: 'class_a_pending',
  message: note || `${name} is Class A but not fully ported in this batch`,
  name,
  spoofFieldsIgnored: spoof,
});

export const handleAppServiceRequest = async (event, path, method) => {
  // Partner API (/partner/v1/*): API-key calls from another system, never a signed-in person (partner-api.mjs).
  if (isPartnerApiPath(path)) return handlePartnerApiRequest(event, path, method);
  const name = functionNameFromPath(path);
  if (!name || !CLASS_A_FUNCTIONS.has(name)) return null;

  const upper = String(method || 'POST').toUpperCase();
  if (upper === 'OPTIONS') {
    return { ok: true, statusCode: 200, cors: true };
  }

  if (name === 'tenant-management-v2') {
    if (upper !== 'GET') {
      return { ok: false, statusCode: 405, error: 'method_not_allowed' };
    }
    return handleTenantManagementV2(event);
  }

  if (name === 'handle-email-unsubscribe' && (upper === 'GET' || upper === 'POST')) {
    return handleEmailUnsubscribe(event);
  }

  switch (name) {
    case 'demo-request':
      return handlePublicDemoRequest(event);
    case 'send-transactional-email':
      return handleSendTransactionalEmail(event);
    case 'send-email':
      return handleSendEmail(event);
    case 'preview-transactional-email':
      return handlePreviewTransactionalEmail(event);
    case 'handle-email-suppression':
      return handleEmailSuppression(event);
    case 'process-email-queue':
      return handleProcessEmailQueue(event);
    case 'resend-webhook':
      return handleResendWebhook(event);
    case 'notify-mortgage-handling-request':
      return handleNotifyMortgageHandlingRequest(event);
    case 'notify-mortgage-desk-return':
      return handleNotifyMortgageDeskReturn(event);
    case 'mortgage-desk-esign':
      return handleMortgageDeskEsign(event);
    case 'notify-homeowner-lead':
      return handleNotifyHomeownerLead(event);
    case 'notify-homeowner-lead-accepted':
      return handleNotifyHomeownerLeadAccepted(event);
    case 'send-portal-invite':
      return handleSendPortalInvite(event);
    case 'send-file-to-homeowner':
      return handleSendFileToHomeowner(event);
    case 'send-sms':
      return handleSendSms(event);
    case 'telnyx-sms-status':
      return handleTelnyxSmsStatus(event);
    case 'check-ocr-intake':
      return handleCheckOcrIntake(event);
    case 'check-ocr-backlog':
      return handleCheckOcrBacklog(event);
    case 'detect-endorsement-zone':
      return handleDetectEndorsementZone(event);
    case 'get-check-image-urls':
      return handleGetCheckImageUrls(event);
    case 'generate-document':
      return handleGenerateDocument(event);
    case 'generate-checksops-doc':
      return handleGenerateChecksopsDoc(event);
    case 'generate-pol-docx':
      return handleGeneratePolDocx(event);
    case 'contracts-pdf':
      return handleContractsPdf(event);
    case 'retry-pdf-generation':
      return handleRetryPdfGeneration(event);
    case 'generate-invoice':
      return handleGenerateInvoice(event);
    case 'generate-endorsement-packet':
      return handleGenerateEndorsementPacket(event);
    case 'composite-endorsement-signatures':
      return handleCompositeEndorsementSignatures(event);
    case 'homeowner-ledger-view':
      return handleHomeownerLedgerView(event);
    case 'homeowner-claim-portal':
      return handleHomeownerClaimPortal(event);
    case 'homeowner-ledger-upload':
      return handleHomeownerLedgerUpload(event);
    case 'homeowner-ledger-sign-link':
      return handleHomeownerLedgerSignLink(event);
    case 'homeowner-ledger-endorse-link':
      return handleHomeownerLedgerEndorseLink(event);
    case 'homeowner-ledger-document-sign-link':
      return handleHomeownerLedgerDocumentSignLink(event);
    case 'homeowner-ledger-send':
      return handleHomeownerLedgerSend(event);
    case 'homeowner-ledger-attach-upload':
      return handleHomeownerLedgerAttachUpload(event);
    case 'tenant-library-document-create':
      return handleTenantLibraryDocumentCreate(event);
    case 'claim-library-documents':
      return handleClaimLibraryDocuments(event);
    case 'homeowner-share-library-document':
      return handleHomeownerShareLibraryDocument(event);
    case 'homeowner-share-library-document-revoke':
      return handleHomeownerRevokeLibraryDocument(event);
    case 'homeowner-shared-document-url':
      return handleHomeownerSharedDocumentUrl(event);
    case 'signature-library-document-copy':
      return handleSignatureLibraryDocumentCopy(event);
    case 'send-signature-request':
      return handleSendSignatureRequest(event);
    case 'check-endorsement':
      return handleCheckEndorsement(event);
    case 'check-reconciliation':
      return handleCheckReconciliation(event);
    case 'send-payment-direction-request':
      return handleSendPaymentDirectionRequest(event);
    case 'admin-reset-totp':
      return handleAdminResetTotp(event);
    case 'bill-mortgage-handling':
      return handleBillMortgageHandling(event);
    case 'checkalt-deposit-preflight':
      return handleCheckAltDepositPreflight(event);
    case 'homeowner-upload-check':
      return handleHomeownerUploadCheck(event);
    case 'homeowner-upload-otp-start':
      return handleHomeownerUploadOtpStart(event);
    case 'homeowner-upload-otp-verify':
      return handleHomeownerUploadOtpVerify(event);
    case 'homeowner-upload-session':
      return handleHomeownerUploadSession(event);
    case 'tenant-invite-user':
      return handleTenantInviteUser(event);
    case 'tenant-invite-resend':
      return handleTenantInviteResend(event);
    case 'create-tenant-user':
      return handleCreateTenantUser(event);
    case 'delete-user':
      return handleDeleteUser(event);
    case 'get-instance-users':
      return handleGetInstanceUsers(event);
    case 'tenant-domain-verify':
      return handleTenantDomainVerify(event);
    case 'tenant-domain-check':
      return handleTenantDomainCheck(event);
    case 'tenant-domain-recheck-cron':
      return handleTenantDomainRecheckCron(event);
    case 'tenant-domain-disable':
      return handleTenantDomainDisable(event);
    case 'tenant-email-branding-get':
      return handleTenantEmailBrandingGet(event);
    case 'tenant-email-branding-save':
      return handleTenantEmailBrandingSave(event);
    case 'tenant-email-preview':
      return handleTenantEmailPreview(event);
    case 'tenant-ses-identity-delete':
      return handleTenantSesIdentityDelete(event);
    case 'tenant-set-openai-key':
      return handleTenantSetOpenaiKey(event);
    case 'tenant-validate-openai-key':
      return handleTenantValidateOpenaiKey(event);
    case 'tenant-remove-openai-key':
      return handleTenantRemoveOpenaiKey(event);
    case 'hire-mortgage-agent':
      return handleHireMortgageAgent(event);
    case 'mortgage-agent-compensation':
      return handleMortgageAgentCompensation(event);
    case 'tenant-tax-profiles':
      return handleTaxProfiles(event);
    case 'save-tenant-billing-account':
      return handleSaveTenantBillingAccount(event);
    case 'save-tenant-wallet-funding-settings':
      return handleSaveTenantWalletFundingSettings(event);
    case 'save-tenant-wallet-withdraw-limits':
      return handleSaveTenantWalletWithdrawLimits(event);
    case 'save-ach-authorization':
      return handleSaveAchAuthorization(event);
    case 'tenant-auto-deposit-optin':
      return handleTenantAutoDepositOptin(event);
    case 'procore-connection':
      return handleProcoreConnection(event);
    case 'claimtitan-connection':
      return handleClaimTitanConnection(event);
    case 'check-auto-payout':
      return handleCheckAutoPayout(event);
    case 'tenant-wallet-topup':
      return handleTenantWalletTopup(event);
    case 'record-external-disbursement':
      return handleRecordExternalDisbursement(event);
    case 'push-register-device':
      return handlePushRegisterDevice(event);
    case 'partner-api-connections':
      return handlePartnerConnections(event);
    case 'tenant-company-branding-save':
      // Retired 2026-10-17: the SPA saves tenant branding through /data/write
      // (write-app-metadata executeTenantsNarrow). Nothing is written here.
      return {
        ok: false,
        statusCode: 410,
        error: 'route_retired',
        message: 'tenant-company-branding-save is retired. Save branding from Settings > Branding.',
        spoofFieldsIgnored: ignoredSpoof(event, parseBody(event)),
      };
    case 'tenant-billing-admin':
      return handleTenantBillingAdmin(event);
    case 'tenant-billing-authorize':
      return handleTenantBillingAuthorize(event);
    case 'platform-announcements':
      return handlePlatformAnnouncements(event);
    case 'public-contractor-directory':
    case 'contractor-directory-search':
      return handlePublicContractorDirectory(event);
    default: {
      const spoof = ignoredSpoof(event, parseBody(event));
      return notYet(name, spoof);
    }
  }
};
