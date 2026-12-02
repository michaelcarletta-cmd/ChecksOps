/**
 * Platform-owner tenant fee billing administration and tenant funding-source authorization.
 *
 * Owner decision (2026-10-17): the platform owner (is_platform_owner(), by
 * email) collects tenant fees MANUALLY from Tenant Management:
 *   1. `preview` returns the server invoice (Billing tab rates + recorded
 *      usage) for a period and a preview_hash, without charging;
 *   2. the SPA shows the total in a confirm dialog;
 *   3. `pull` with confirm:true, the period and the preview_hash charges only
 *      if the server-rebuilt invoice still hashes the same.
 * A browser-supplied amount is refused. Fees land only in the ChecksOps
 * platform account (platform_billing_destination or env config, set with
 * `destination-set`). There is no scheduled billing (manual_billing_only).
 */
import { ignoredSpoof, parseBody, withIdentityWrite } from './data.mjs';
import { setMoneyWriteFlag } from './money-write-flag.mjs';
import {
  actorIsPlatformOwner,
  applyBillingProviderEvent,
  billingIdempotencyKey,
  billingNotReadyMessage,
  buildTenantBillingSnapshot,
  canAuthorizeTenantBilling,
  canViewTenantBilling,
  chargeTenantPeriod,
  defaultPullPeriodKey,
  loadTenantBillingContext,
  MANUAL_BILLING_ONLY,
  previewTenantPeriodCharge,
  recordBillingAudit,
  resendTenantFeeInvoice,
  saveBillingAuthorization,
  saveBillingSettings,
  verifyTenantBillingDebit,
} from './tenant-billing-engine.mjs';
import {
  billingDestinationStatus,
  billingEnvironment,
  resolveBillingDestination,
  setBillingDestination,
} from './tenant-billing-destination.mjs';
import { deliverFeeInvoiceEmail } from './tenant-fee-invoice-email.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isUuid = (value) => UUID_RE.test(String(value || ''));

/** Body fields that would carry a browser amount. A pull never takes one. */
export const CLIENT_AMOUNT_FIELDS = Object.freeze([
  'amount', 'amount_cents', 'amountCents', 'total', 'total_cents', 'line_items', 'lineItems',
]);
const clientAmountFields = (body) => CLIENT_AMOUNT_FIELDS.filter((key) => body?.[key] !== undefined);

/**
 * SQL 102 (aws_platform_owner_set_tenant_profile): the company profile keys the
 * platform owner edits on the tenant page. slug and partner_code are permanent
 * (owner decision) and are refused here before any SQL.
 * SQL 175 added company_type (owner decision 2026-12-01: the platform owner sets whether a
 * company is a contractor or a public adjuster; a company that does both stays a contractor).
 */
export const TENANT_PROFILE_KEYS = Object.freeze([
  'name', 'custom_domain', 'subscription_status', 'max_checks_per_month', 'is_test_account',
  'kyc_status', 'kyc_notes', 'internal_notes', 'company_type',
]);
/** SQL 175: the two company types (the CHECK tenants_company_type_valid and the setter's branch). */
export const TENANT_COMPANY_TYPES = Object.freeze(['contractor', 'public_adjuster']);
export const TENANT_PROFILE_LOCKED_KEYS = Object.freeze(['slug', 'partner_code']);
export const SET_TENANT_PROFILE_SQL = 'SELECT public.aws_platform_owner_set_tenant_profile($1::uuid, $2::jsonb) AS result';
export const REMOVE_TENANT_MEMBER_SQL = 'SELECT public.aws_platform_owner_remove_tenant_member($1::uuid, $2::uuid) AS result';

/**
 * SQL 117: deactivate (members suspended, reversible), reactivate, and permanently delete a
 * tenant that has no checks or money movement (owner decision 2026-10-26).
 */
export const DEACTIVATE_TENANT_SQL = 'SELECT public.aws_platform_owner_deactivate_tenant($1::uuid, $2::text) AS result';
export const REACTIVATE_TENANT_SQL = 'SELECT public.aws_platform_owner_reactivate_tenant($1::uuid) AS result';
export const TENANT_ACTIVITY_SQL = 'SELECT public.aws_platform_owner_tenant_activity($1::uuid) AS result';
export const DELETE_EMPTY_TENANT_SQL = 'SELECT public.aws_platform_owner_delete_empty_tenant($1::uuid, $2::text) AS result';
export const DEACTIVATED_TENANTS_SQL = `
  SELECT tenant_id, deactivated_at, reason, previous_subscription_status, suspended_memberships
    FROM public.aws_platform_owner_deactivated_tenants()
`;
const SQL_117_MISSING_MESSAGE = 'Deactivating or deleting a company needs database update SQL 117.';

/** Maps a refusal from the SQL 117 functions to { error, message }. */
export const tenantLifecycleError = (error) => {
  const code = String(error?.code || '');
  const reason = String(error?.message || '').split(':')[0].trim();
  const detail = error?.detail || null;
  const refuse = (statusCode, errorCode, message, extra = {}) => ({
    ok: false, statusCode, error: errorCode, message, ...extra,
  });
  if (code === '42883' || code === '42P01') return refuse(503, 'tenant_lifecycle_missing', SQL_117_MISSING_MESSAGE);
  if (code === '42501') return refuse(403, 'platform_owner_required', 'Only the ChecksOps platform owner can deactivate or delete a company.');
  if (code === 'P0002') return refuse(404, 'tenant_not_found', 'That company was not found.');
  if (code === '55000' && reason === 'system_tenant_protected') {
    return refuse(409, 'system_tenant_protected', 'The ChecksOps system company cannot be deactivated or deleted.');
  }
  if (code === '55000' && reason === 'tenant_not_empty') {
    let counts = null;
    try { counts = detail ? JSON.parse(detail) : null; } catch { counts = null; }
    return refuse(409, 'tenant_not_empty', 'This company has checks or payment records, so it can only be deactivated.', { counts });
  }
  if (code === '55000' && reason === 'tenant_has_records') {
    return refuse(409, 'tenant_has_records', 'This company still has records that must be kept, so it can only be deactivated.', { constraint: detail });
  }
  if (code === '22023' && reason === 'confirmation_mismatch') {
    return refuse(400, 'confirmation_mismatch', "The confirmation doesn't match the company's URL name.");
  }
  if (code === '22023' && reason === 'invalid_value') return refuse(400, 'invalid_value', 'The reason is too long (500 characters at most).');
  if (code === '22023') return refuse(400, 'missing_required_field', 'Choose a company first.');
  throw error;
};

const PROFILE_FIELD_LABELS = Object.freeze({
  name: 'Company name',
  custom_domain: 'Custom domain',
  subscription_status: 'Subscription status',
  max_checks_per_month: 'Monthly check limit',
  is_test_account: 'Test account',
  kyc_status: 'KYC status',
  kyc_notes: 'KYC notes',
  internal_notes: 'Internal notes',
  company_type: 'Company type',
});
const profileFieldLabel = (field) => PROFILE_FIELD_LABELS[field] || 'A company detail';
const PERMANENT_FIELDS_MESSAGE = 'The company URL (slug) and partner code are permanent.';
const SQL_102_MISSING_MESSAGE = 'Saving company details needs database update SQL 102.';

/** Maps a refusal from the SQL 102 setters to { error, message, field? }. */
export const tenantProfileError = (error) => {
  const code = String(error?.code || '');
  const reason = String(error?.message || '').split(':')[0].trim();
  const field = error?.detail || null;
  const refuse = (statusCode, errorCode, message, extra = {}) => ({
    ok: false, statusCode, error: errorCode, message, ...(field ? { field } : {}), ...extra,
  });
  if (code === '42883') return refuse(503, 'profile_setter_missing', SQL_102_MISSING_MESSAGE);
  if (code === '42501' && reason === 'tenant_column_not_member_writable') {
    return refuse(403, 'tenant_column_not_member_writable', 'That company detail cannot be changed here.');
  }
  if (code === '42501') return refuse(403, 'platform_owner_required', 'Only the ChecksOps platform owner can change company details.');
  if (code === '22P02') return refuse(400, 'invalid_value', `${profileFieldLabel(field)} has an invalid value.`);
  if (code === 'P0002' && reason === 'membership_not_found') {
    return refuse(404, 'membership_not_found', 'That person is not a member of this company.');
  }
  if (code === 'P0002') return refuse(404, 'tenant_not_found', 'That company was not found.');
  if (code === '55000') {
    return refuse(409, 'moov_environment_locked', "This company already has a connected payment account, so test mode can't be changed.");
  }
  if (code === '23505') {
    return refuse(409, 'custom_domain_in_use', 'That custom domain is already used by another company.', { field: 'custom_domain' });
  }
  if (code === '22023') {
    if (reason === 'field_not_editable') return refuse(400, 'field_not_editable', PERMANENT_FIELDS_MESSAGE);
    if (reason === 'invalid_field') return refuse(400, 'invalid_field', `${profileFieldLabel(field)} cannot be edited here.`);
    if (reason === 'column_not_present') {
      return refuse(400, 'column_not_present', `${profileFieldLabel(field)} is not available on this database yet.`);
    }
    if (reason === 'missing_required_field') return refuse(400, 'missing_required_field', 'Nothing to save: no company detail was sent.');
    return refuse(400, 'invalid_value', `${profileFieldLabel(field)} has an invalid value.`);
  }
  throw error;
};

const denied = (spoof, extra) => ({
  ok: false,
  statusCode: extra.statusCode || 403,
  spoofFieldsIgnored: spoof,
  ...extra,
});

const snapshot = (client, tenantId, dest, extras = {}) => (
  buildTenantBillingSnapshot(client, tenantId, dest, extras)
);

const runWithIdentity = (event, fn, deps) => {
  if (deps.client && deps.mapping) {
    return fn({ client: deps.client, mapping: deps.mapping, body: parseBody(event), spoof: ignoredSpoof(event, parseBody(event)) });
  }
  return withIdentityWrite(event, fn, deps);
};

/**
 * Once a charge has been booked (a period row exists and the audit row was
 * written) the response is ok:true so withIdentityWrite commits the ledger
 * row, the collection legs and the audit, whatever the provider said;
 * `charged` reports whether money was submitted. Refusals before booking
 * (not ready, preview mismatch, destination unset, ...) roll back.
 */
const chargeResponse = (spoof, result, key, extra = {}) => {
  if (result.booked === true) {
    return {
      ok: true,
      statusCode: 200,
      spoofFieldsIgnored: spoof,
      charged: result.ok === true && result.duplicate !== true,
      duplicate: result.duplicate === true,
      [key]: result,
      amount_cents_posted: result.ok === true && result.duplicate !== true ? (result.amount_cents ?? null) : 0,
      provider_transfer_ids: result.provider_transfer_ids || [],
      ...extra,
    };
  }
  const reasons = Array.isArray(result.reasons) ? result.reasons : undefined;
  return {
    ok: false,
    statusCode: result.statusCode || 409,
    spoofFieldsIgnored: spoof,
    error: result.error || 'charge_refused',
    message: result.message
      || (reasons ? billingNotReadyMessage(reasons) : 'The charge was not submitted. Nothing was collected.'),
    ...(reasons ? { reasons } : {}),
    charged: false,
    [key]: result,
    amount_cents_posted: 0,
    ...extra,
  };
};

/**
 * Runs fn({ client }) in its own committed transaction with the caller's
 * identity: withIdentityWrite in the Lambda; on an injected client (tests)
 * BEGIN / COMMIT on that client with request.app_user_id bound.
 */
const postCommitTxnRunner = (event, deps) => {
  if (deps.client) {
    const c = deps.client;
    return async (fn) => {
      await c.query('BEGIN');
      try {
        if (deps.mapping?.application_user_id) {
          await c.query("SELECT set_config('request.app_user_id', $1, true)", [deps.mapping.application_user_id]);
        }
        const result = await fn({ client: c });
        await c.query(result?.ok === false ? 'ROLLBACK' : 'COMMIT');
        return result;
      } catch (error) {
        await c.query('ROLLBACK').catch(() => {});
        throw error;
      }
    };
  }
  return (fn) => withIdentityWrite(event, ({ client }) => fn({ client }), deps);
};

/**
 * Invoice email ordering: the pull / resend transaction only queues the
 * invoice (outbox). Once that transaction has committed (result ok), the
 * email is claimed, sent and recorded in separate transactions
 * (deliverFeeInvoiceEmail). A refused or uncommitted request sends nothing.
 * With an injected client the caller owns the commit, so the step is handed
 * back as post_commit() instead of run here.
 */
export const handleTenantBillingAdmin = async (event, deps = {}) => {
  const result = await handleTenantBillingAdminInTransaction(event, deps);
  const marker = result?.post_commit_invoice || null;
  if (result && typeof result === 'object') delete result.post_commit_invoice;
  if (result?.pull && typeof result.pull === 'object') delete result.pull.invoice_email_after_commit;
  if (!marker || result?.ok !== true) return result;
  const deliver = () => deliverFeeInvoiceEmail({
    runTxn: postCommitTxnRunner(event, deps),
    occurrenceId: marker.occurrenceId,
    recordAudit: recordBillingAudit,
    confirmUnsent: marker.confirmUnsent === true,
    resend: marker.resend === true,
    deps,
  });
  const merge = (delivered) => {
    if (marker.resend) return { ...result, invoice_email: delivered };
    return {
      ...result,
      pull: { ...result.pull, invoice_email: delivered, invoice_email_sent: delivered.sent === true },
    };
  };
  if (deps.client) return { ...result, post_commit: async () => merge(await deliver()) };
  return merge(await deliver());
};

/** SQL 141: the platform owner's vendor switch, and its read. */
export const SET_TENANT_VENDOR_SQL = 'SELECT public.aws_platform_owner_set_tenant_vendor($1::uuid, $2::boolean) AS result';
export const TENANT_VENDOR_STATUS_SQL = 'SELECT EXISTS (SELECT 1 FROM public.vendor_tenants WHERE tenant_id = $1::uuid) AS is_vendor';
const VENDOR_SET_STATUS = Object.freeze({ forbidden: 403, invalid_input: 400, tenant_not_found: 404 });
const VENDOR_SET_MESSAGES = Object.freeze({
  forbidden: 'Only the ChecksOps platform owner can change this.',
  invalid_input: 'Choose a company and whether it is a vendor.',
  tenant_not_found: 'That company was not found.',
});

const handleTenantBillingAdminInTransaction = async (event, deps = {}) => {
  const body = parseBody(event);
  const spoof = ignoredSpoof(event, body);
  return runWithIdentity(event, async ({ client, mapping }) => {
    if (!(await actorIsPlatformOwner(client))) {
      return denied(spoof, {
        error: 'platform_owner_required',
        message: 'Tenant fee billing is limited to the ChecksOps platform owner.',
      });
    }
    const action = String(body.action || 'get');

    // Platform-level: where fees land. Never a tenant account, never from a
    // request field other than the platform owner's own set action.
    if (action === 'destination-get') {
      const destination = await billingDestinationStatus(client, { environment: billingEnvironment(), deps });
      return { ok: true, statusCode: 200, spoofFieldsIgnored: spoof, destination };
    }
    if (action === 'destination-set') {
      const saved = await setBillingDestination(client, {
        environment: billingEnvironment(),
        accountId: body.moov_account_id,
        paymentMethodId: body.moov_payment_method_id,
        label: body.label,
      });
      if (!saved.ok) return denied(spoof, { ...saved, statusCode: saved.statusCode || 400 });
      const destination = await billingDestinationStatus(client, { environment: billingEnvironment(), deps });
      return { ok: true, statusCode: 200, spoofFieldsIgnored: spoof, saved: true, destination };
    }

    // SQL 117: the deactivated companies, for the Tenant Management list.
    if (action === 'tenants-deactivated') {
      try {
        const { rows } = await client.query(DEACTIVATED_TENANTS_SQL);
        return { ok: true, statusCode: 200, spoofFieldsIgnored: spoof, deactivated: rows || [] };
      } catch (error) {
        return denied(spoof, tenantLifecycleError(error));
      }
    }

    const tenantId = body.tenant_id || body.tenantId;
    if (!isUuid(tenantId)) {
      return denied(spoof, {
        statusCode: 400, error: 'invalid_uuid', field: 'tenant_id', message: 'Choose a company first.',
      });
    }

    // SQL 102: company profile (everything but slug / partner_code).
    if (action === 'profile-update') {
      const locked = TENANT_PROFILE_LOCKED_KEYS.filter((key) => body[key] !== undefined);
      if (locked.length) {
        return denied(spoof, {
          statusCode: 400, error: 'field_not_editable', field: locked[0], fields: locked, message: PERMANENT_FIELDS_MESSAGE,
        });
      }
      const profile = {};
      for (const key of TENANT_PROFILE_KEYS) {
        if (body[key] !== undefined) profile[key] = body[key];
      }
      if (!Object.keys(profile).length) {
        return denied(spoof, {
          statusCode: 400, error: 'missing_required_field', message: 'Nothing to save: no company detail was sent.',
        });
      }
      // SQL 175: the setter refuses any other company type (22023 invalid_value, DETAIL company_type).
      // The same refusal, through the same mapping, before any SQL.
      if (profile.company_type !== undefined && !TENANT_COMPANY_TYPES.includes(profile.company_type)) {
        return denied(spoof, tenantProfileError({ code: '22023', message: 'invalid_value', detail: 'company_type' }));
      }
      try {
        const row = (await client.query(SET_TENANT_PROFILE_SQL, [tenantId, JSON.stringify(profile)])).rows[0];
        const result = row?.result || {};
        return {
          ok: true, statusCode: 200, spoofFieldsIgnored: spoof, saved: true, tenant_id: tenantId, tenant: result.tenant || null,
        };
      } catch (error) {
        return denied(spoof, tenantProfileError(error));
      }
    }

    if (action === 'member-remove') {
      const userId = body.user_id || body.userId;
      if (!isUuid(userId)) {
        return denied(spoof, {
          statusCode: 400, error: 'invalid_uuid', field: 'user_id', message: 'Choose a member to remove.',
        });
      }
      try {
        const row = (await client.query(REMOVE_TENANT_MEMBER_SQL, [tenantId, userId])).rows[0];
        const result = row?.result || {};
        return {
          ok: true,
          statusCode: 200,
          spoofFieldsIgnored: spoof,
          tenant_id: tenantId,
          user_id: userId,
          removed: Number(result.removed ?? 0),
        };
      } catch (error) {
        return denied(spoof, tenantProfileError(error));
      }
    }

    // SQL 141 (owner 2026-11-13, vendor payments): the platform owner marks a company as a permanent
    // vendor or not (aws_platform_owner_set_tenant_vendor, SECURITY DEFINER, platform-owner check;
    // turning it off keeps the payee links, and SQL 165 makes them unpayable at once), and reads
    // whether it is one (vendor_tenants, which the platform owner reads under RLS).
    if (action === 'vendor-set') {
      if (typeof body.is_vendor !== 'boolean') {
        return denied(spoof, {
          statusCode: 400, error: 'invalid_field', field: 'is_vendor', message: 'Choose whether this company is a vendor.',
        });
      }
      const result = (await client.query(SET_TENANT_VENDOR_SQL, [tenantId, body.is_vendor])).rows[0]?.result || {};
      if (result.ok !== true) {
        const error = String(result.error || 'vendor_set_failed');
        return denied(spoof, {
          statusCode: VENDOR_SET_STATUS[error] || 409, error, message: VENDOR_SET_MESSAGES[error] || 'The vendor setting was not saved.',
        });
      }
      return { ok: true, statusCode: 200, spoofFieldsIgnored: spoof, saved: true, tenant_id: tenantId, is_vendor: result.is_vendor === true };
    }
    if (action === 'vendor-status') {
      const row = (await client.query(TENANT_VENDOR_STATUS_SQL, [tenantId])).rows[0] || {};
      return { ok: true, statusCode: 200, spoofFieldsIgnored: spoof, tenant_id: tenantId, is_vendor: row.is_vendor === true };
    }

    // SQL 117: deactivate / reactivate / activity / delete an empty company.
    if (action === 'tenant-deactivate' || action === 'tenant-reactivate'
      || action === 'tenant-activity' || action === 'tenant-delete') {
      try {
        let row;
        if (action === 'tenant-deactivate') {
          const reason = body.reason == null ? null : String(body.reason);
          row = (await client.query(DEACTIVATE_TENANT_SQL, [tenantId, reason])).rows[0];
        } else if (action === 'tenant-reactivate') {
          row = (await client.query(REACTIVATE_TENANT_SQL, [tenantId])).rows[0];
        } else if (action === 'tenant-activity') {
          row = (await client.query(TENANT_ACTIVITY_SQL, [tenantId])).rows[0];
        } else {
          const confirmSlug = String(body.confirm_slug || body.confirmSlug || '');
          if (!confirmSlug.trim()) {
            return denied(spoof, {
              statusCode: 400, error: 'confirmation_required', message: "Type the company's URL name to confirm.",
            });
          }
          row = (await client.query(DELETE_EMPTY_TENANT_SQL, [tenantId, confirmSlug])).rows[0];
        }
        return { ok: true, statusCode: 200, spoofFieldsIgnored: spoof, tenant_id: tenantId, result: row?.result || {} };
      } catch (error) {
        return denied(spoof, tenantLifecycleError(error));
      }
    }

    const dest = await resolveBillingDestination(client, {
      environment: billingEnvironment(),
      deps,
    });

    if (action === 'get') {
      const data = await snapshot(client, tenantId, dest);
      if (!data.ok) return denied(spoof, { statusCode: data.statusCode || 404, ...data });
      return { ok: true, statusCode: 200, spoofFieldsIgnored: spoof, ...data };
    }

    if (action === 'update') {
      const saved = await saveBillingSettings(client, {
        tenantId,
        monthlyRateCents: body.monthly_rate_cents,
        referralDiscountCents: body.referral_discount_cents,
        perCheckRateCents: body.per_check_rate_cents,
        nextDayRateCents: body.next_day_rate_cents,
        sameDayRateCents: body.same_day_rate_cents,
        mortgageOpsInitialRateCents: body.mortgage_ops_initial_rate_cents,
        mortgageOpsAdditionalRateCents: body.mortgage_ops_additional_rate_cents,
        perCheckBillingEnabled: body.per_check_billing_enabled,
        isFoundingPartner: body.is_founding_partner,
        depositsEnabled: body.deposits_enabled,
        starterPackage: body.starter_package,
        billingEnabled: body.billing_enabled,
        billingDay: body.billing_day_of_month,
        userId: mapping.application_user_id,
      });
      if (!saved.ok) return denied(spoof, { ...saved, statusCode: saved.statusCode || 400 });
      const data = await snapshot(client, tenantId, dest);
      // pricing: the stored values (null = cleared); billing_settings: the saved switch and day.
      return {
        ok: true,
        statusCode: 200,
        spoofFieldsIgnored: spoof,
        saved: true,
        ...data,
        pricing: saved.pricing,
        billing_settings: saved.billing_settings,
      };
    }

    if (action === 'apply-event') {
      // A status from the request body, not from Moov: staging simulation only. In production a
      // transfer is settled only by the provider's own event (audit finding 6).
      if (billingEnvironment() === 'production') {
        return denied(spoof, {
          statusCode: 403,
          error: 'apply_event_staging_only',
          message: 'Billing events are applied only from the provider in production.',
        });
      }
      const applied = await applyBillingProviderEvent(client, {
        providerTransferId: body.provider_transfer_id || body.providerTransferId,
        status: body.status,
        reason: body.reason || 'simulated_webhook',
      });
      const data = await snapshot(client, tenantId, dest);
      return {
        ok: applied.applied === true,
        statusCode: applied.applied ? 200 : 409,
        spoofFieldsIgnored: spoof,
        event: applied,
        ...data,
      };
    }

    if (action === 'preview') {
      let period = body.period;
      if (period === undefined || period === null || period === '') {
        const ctx = await loadTenantBillingContext(client, tenantId);
        if (!ctx.ok) return denied(spoof, { statusCode: ctx.statusCode || 404, ...ctx });
        period = defaultPullPeriodKey(new Date(), ctx.settings?.billing_day_of_month || 1);
      }
      const preview = await previewTenantPeriodCharge(client, { tenantId, period: String(period), deps });
      if (!preview.ok) return denied(spoof, { ...preview, statusCode: preview.statusCode || 400 });
      return { ...preview, ok: true, statusCode: 200, spoofFieldsIgnored: spoof, preview: true };
    }

    if (action === 'verify-debit') {
      if (body.confirm !== true) {
        return denied(spoof, {
          statusCode: 409,
          error: 'confirmation_required',
          message: 'Verify Billing Debit requires explicit operator confirmation.',
        });
      }
      if (body.amount_cents != null || body.amount != null) {
        const raw = Number(body.amount_cents ?? body.amount);
        if (raw !== 100) {
          return denied(spoof, {
            statusCode: 400,
            error: 'verification_amount_locked',
            message: 'Verify Billing Debit is hard-limited to $1.00 (100 cents). Client amounts are rejected.',
          });
        }
      }
      if (!isUuid(body.verification_id || body.verificationId)) {
        return denied(spoof, {
          statusCode: 400, error: 'invalid_uuid', field: 'verification_id', message: 'The verification request is missing its id. Try again.',
        });
      }
      const verified = await verifyTenantBillingDebit(client, {
        tenantId,
        verificationId: body.verification_id || body.verificationId,
        recordedBy: mapping.application_user_id,
        fetchImpl: deps.fetchImpl,
        deps,
      });
      return chargeResponse(spoof, verified, 'verify', {
        client_amount_ignored: body.amount_cents != null || body.amount != null,
        idempotency_key: verified.idempotency_key || null,
      });
    }

    if (action === 'pull') {
      const supplied = clientAmountFields(body);
      if (supplied.length) {
        return denied(spoof, {
          statusCode: 400,
          error: 'client_amount_refused',
          fields: supplied,
          message: 'The amount is computed by the server from the Billing tab rates. Preview, then pull with the preview hash.',
        });
      }
      if (body.confirm !== true) {
        return denied(spoof, {
          statusCode: 409,
          error: 'confirmation_required',
          message: 'Pull requires explicit operator confirmation of the server invoice preview.',
        });
      }
      const period = String(body.period || '');
      const charged = await chargeTenantPeriod(client, {
        tenantId,
        period,
        previewHash: body.preview_hash || body.previewHash,
        recordedBy: mapping.application_user_id,
        fetchImpl: deps.fetchImpl,
        deps,
      });
      return chargeResponse(spoof, charged, 'pull', {
        period,
        idempotency_key: billingIdempotencyKey(tenantId, period),
        post_commit_invoice: charged.invoice_email_after_commit
          ? { occurrenceId: charged.invoice_email_after_commit, resend: false }
          : null,
      });
    }

    if (action === 'invoice-resend') {
      if (body.confirm !== true) {
        return denied(spoof, {
          statusCode: 409,
          error: 'confirmation_required',
          message: 'Resending the invoice email requires explicit operator confirmation.',
        });
      }
      const resent = await resendTenantFeeInvoice(client, { tenantId, period: String(body.period || ''), deps });
      if (!resent.ok) return denied(spoof, { ...resent, statusCode: resent.statusCode || 409 });
      const { invoice_email_after_commit: occurrenceId, ...rest } = resent;
      // ok:true commits the queued outbox row; the send runs after commit.
      return {
        ...rest,
        ok: true,
        statusCode: 200,
        spoofFieldsIgnored: spoof,
        post_commit_invoice: occurrenceId
          ? { occurrenceId, resend: true, confirmUnsent: body.confirm_unsent === true }
          : null,
      };
    }

    return denied(spoof, {
      statusCode: 400, error: 'unknown_action', action, message: 'That billing action is not supported.',
    });
  }, deps);
};

export const handleTenantBillingAuthorize = async (event, deps = {}) => {
  const body = parseBody(event);
  const spoof = ignoredSpoof(event, body);
  return runWithIdentity(event, async ({ client, mapping }) => {
    const tenantId = body.tenant_id || body.tenantId;
    if (!isUuid(tenantId)) {
      return denied(spoof, {
        statusCode: 400, error: 'invalid_uuid', field: 'tenant_id', message: 'Choose a company first.',
      });
    }
    if (body.action === 'snapshot' || body.action === 'get') {
      if (!(await canViewTenantBilling(client, mapping.application_user_id, tenantId))) {
        return denied(spoof, {
          error: 'not_authorized',
          message: 'Only tenant members or the ChecksOps platform owner can view billing.',
        });
      }
      const dest = await resolveBillingDestination(client, {
        environment: billingEnvironment(),
        deps,
      });
      const data = await snapshot(client, tenantId, dest);
      if (!data.ok) return denied(spoof, { statusCode: data.statusCode || 404, ...data });
      // Members see whether fees can be collected, not the platform's account ids.
      const owner = await actorIsPlatformOwner(client);
      const destination = owner ? data.destination : { configured: dest.ok === true };
      return { ok: true, statusCode: 200, spoofFieldsIgnored: spoof, ...data, destination };
    }
    if (!(await canAuthorizeTenantBilling(client, mapping.application_user_id, tenantId))) {
      return denied(spoof, {
        error: 'not_authorized',
        message: 'Only a member of this company can authorize its billing.',
      });
    }
    if (body.action === 'pause' || body.auto_debit_enabled === false) {
      await setMoneyWriteFlag(client);
      await client.query(
        `UPDATE public.tenant_billing_accounts
         SET auto_debit_enabled = false, updated_at = now()
         WHERE tenant_id = $1::uuid`,
        [tenantId],
      );
      const ctx = await loadTenantBillingContext(client, tenantId);
      return { ok: true, statusCode: 200, spoofFieldsIgnored: spoof, authorization: ctx.authorization };
    }
    if (!body.provider_payment_method_id && !body.payment_method_id) {
      return denied(spoof, {
        statusCode: 400, error: 'missing_funding_source', message: 'Choose the bank account to pay ChecksOps fees from.',
      });
    }
    const saved = await saveBillingAuthorization(client, {
      tenantId,
      userId: mapping.application_user_id,
      paymentMethodId: body.provider_payment_method_id || body.payment_method_id,
      autoDebitEnabled: body.auto_debit_enabled !== false,
      authorized: body.authorized !== false,
    });
    if (!saved.ok) return denied(spoof, { statusCode: saved.statusCode || 400, ...saved });
    return { ok: true, statusCode: 200, spoofFieldsIgnored: spoof, ...saved };
  }, deps);
};

export const handleBillingProviderEvent = applyBillingProviderEvent;

/**
 * Retired (owner decision 2026-10-17): there is no scheduled or unattended
 * billing. Refuses before any database connection or provider call; nothing
 * in this codebase sets request.monthly_billing_job any more.
 */
export const handleMonthlyBillingScheduled = async (event) => ({
  ok: false,
  statusCode: 410,
  error: MANUAL_BILLING_ONLY,
  message: 'Tenant fees are collected manually by the platform owner from Tenant Management. There is no scheduled billing.',
  liveProviderCalled: false,
  spoofFieldsIgnored: ignoredSpoof(event, parseBody(event)),
});
