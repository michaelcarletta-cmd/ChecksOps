/**
 * Server errors in plain words (plain words batch 3, website only).
 *
 * The API answers a refusal with a `code` (body.error, e.g. "partner_setup_required"), sometimes a
 * `reason` (body.setup_reason), a `message` written for engineers ("check not found or not writable")
 * and an HTTP `status`. This turns that into one sentence a customer can act on: what happened and
 * what to do next. The server is not changed; only what the website shows.
 *
 * Order:
 *   1. a known code + reason (why a partner or payee cannot be paid yet),
 *   2. a known raw server message, exactly or by pattern,
 *   3. a known code, when the server gave no message of its own (or the message is just the code),
 *   4. otherwise the server's message, unchanged: an unknown message is never hidden, because it is
 *      what support needs to see,
 *   5. with no message at all, a sentence for the HTTP status, else the caller's fallback.
 *
 * It never decides anything: callers keep branching on the code, never on this text.
 */

export interface ServerErrorParts {
  code?: unknown;
  reason?: unknown;
  message?: unknown;
  status?: unknown;
}

const NOTHING_SENT = " Nothing was sent.";

/**
 * Why a partner company cannot be paid (moov-send.mjs partnerSetupRequired, reason = setup_reason).
 * "This company" is the partner being paid.
 */
export const PARTNER_SETUP_REASON_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  saved_account_mismatch:
    "This company's Moov account is tagged for a different company. Ask them to fix the ID tag in Moov, then try again." + NOTHING_SENT,
  no_saved_account:
    "This company hasn't connected a Moov account for payments yet. Ask them to connect one in ChecksOps, then try again." + NOTHING_SENT,
  saved_account_closed:
    "This company's Moov account is closed or disconnected. Ask them to connect an open account, then try again." + NOTHING_SENT,
  saved_account_unreadable:
    "We couldn't read this company's Moov account. Ask them to check their account in Moov, then try again." + NOTHING_SENT,
  saved_account_not_shared:
    "This check isn't shared with this company anymore, so it can't pay them. Share the check with them again, then try again." + NOTHING_SENT,
  saved_account_lookup_refused:
    "We couldn't look up this company's payment account. Make sure you are partners and the check is shared with them, then try again." + NOTHING_SENT,
  saved_account_lookup_unavailable:
    "Paying this company isn't turned on yet. Contact support." + NOTHING_SENT,
  saved_account_lookup_failed:
    "We couldn't look up this company's payment account. Wait a few minutes, then try again." + NOTHING_SENT,
});

/** Why a payee cannot be paid (moov-send.mjs RECIPIENT_SETUP_REASONS, reason = setup_reason). */
export const RECIPIENT_SETUP_REASON_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  environment_mismatch:
    "This payee's bank was linked in test mode, not for real payments. Link their bank again, then try again." + NOTHING_SENT,
  not_moov:
    "This payee's bank isn't linked to the payment service yet. Link their bank, then try again." + NOTHING_SENT,
  no_provider_account:
    "This payee hasn't finished payment setup. Finish their setup, then try again." + NOTHING_SENT,
  no_linked_bank:
    "This payee doesn't have a linked bank yet. Link their bank, then try again." + NOTHING_SENT,
  provider_lookup_failed:
    "The payment service couldn't tell us where to send this payee's money. Wait a few minutes, then try again." + NOTHING_SENT,
});

const REASON_MESSAGES: Readonly<Record<string, Readonly<Record<string, string>>>> = Object.freeze({
  partner_setup_required: PARTNER_SETUP_REASON_MESSAGES,
  recipient_setup_required: RECIPIENT_SETUP_REASON_MESSAGES,
});

const NO_PERMISSION = "You don't have permission to do this. Ask your company admin if you need access.";
const NOT_MEMBER = "You're not a member of this company.";
const PAYMENTS_NOT_SET_UP = "Payments aren't set up yet. Contact support.";
const CANT_REACH_PAYMENTS = "We couldn't reach the payment service. Wait a few minutes, then try again.";
const BAD_REQUEST = "Something in the request wasn't right. Refresh the page and try again.";

/** Server error codes, used when the server gave no message of its own (or only the code). */
export const CODE_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  // Who may do what
  not_authorized: NO_PERMISSION,
  forbidden: NO_PERMISSION,
  rls_denied: NO_PERMISSION,
  storage_forbidden: "You don't have access to this file.",
  cross_tenant_denied: "This belongs to a different company.",
  no_tenant_membership: "Your account isn't part of a company yet. Ask your company admin to add you.",
  tenant_member_required: "Only members of this company can do this.",
  platform_owner_required: "Only the ChecksOps platform owner can do this.",
  not_assigned_to_you: "This isn't assigned to you.",
  // Things that are not there
  not_found: "We couldn't find what you were looking for. Refresh the page and try again.",
  check_not_found: "We couldn't find this check. Refresh the page and try again.",
  claim_not_found: "We couldn't find this claim. Refresh the page and try again.",
  claim_not_in_tenant: "This claim belongs to a different company.",
  tenant_not_found: "We couldn't find this company.",
  document_not_found: "We couldn't find this document. Refresh the page and try again.",
  deposit_not_found: "We couldn't find this deposit. Refresh the page and try again.",
  payee_not_found: "We couldn't find this payee. Refresh the page and try again.",
  funding_source_not_found: "We couldn't find the bank account to pull money from. Choose it again, then try again.",
  // The request itself
  invalid_uuid: BAD_REQUEST,
  invalid_field: BAD_REQUEST,
  missing_required_field: "Something required is missing. Fill in every field, then try again.",
  missing_fields: "Something required is missing. Fill in every field, then try again.",
  invalid_amount: "Enter an amount greater than $0.",
  invalid_token: "This link isn't working or has expired. Ask for a new link.",
  rate_limited: "Too many tries. Wait a minute, then try again.",
  // Sign-in and the authenticator app
  totp_required: "Enter the 6-digit code from your authenticator app to continue.",
  step_up_required: "Enter the 6-digit code from your authenticator app to continue.",
  totp_invalid_format: "Enter the 6-digit code from your authenticator app.",
  missing_cognito_token: "You're signed out. Sign in again to continue.",
  missing_access_token: "You're signed out. Sign in again to continue.",
  invalid_cognito_token: "You're signed out. Sign in again to continue.",
  // Payment service setup
  sandbox_credentials_unavailable: "Test payments aren't set up for this company. Contact support.",
  production_credentials_unavailable: PAYMENTS_NOT_SET_UP,
  provider_disabled: "This payment service is turned off right now. Contact support.",
  provider_unreachable: CANT_REACH_PAYMENTS,
  moov_unreachable: CANT_REACH_PAYMENTS,
  provider_timeout: CANT_REACH_PAYMENTS,
  tos_required: "Accept the payment service terms first, then try again.",
  terms_acceptance_required: "Accept the payment service terms first, then try again.",
  bank_required: "Link a bank account first, then try again.",
  bank_not_verified: "This bank account isn't verified yet. Verify it, then try again.",
  settlement_bank_not_linked: "Your company doesn't have a bank account linked for deposits yet. Link one in Settings, then try again.",
  wallet_not_ready: "Your ChecksOps balance isn't set up yet. Finish setting it up, then try again.",
  insufficient_available_balance: "Your ChecksOps balance doesn't have enough money for this. Add money or use a smaller amount.",
  // Sending payments (moov-send.mjs)
  recipient_not_found: "We couldn't find this payee in your company. Refresh the page and try again.",
  recipient_not_supported: "Homeowner and partner payment accounts can't be paid here yet.",
  recipient_not_verified: "This payee isn't verified yet. Finish verifying them, then try again.",
  recipient_setup_required: "This payee hasn't finished linking a bank. Link their bank, then try again." + NOTHING_SENT,
  recipient_bank_not_ready: "This payee's bank can't take this payment speed yet. Choose a slower speed or try again later.",
  recipient_bank_choice_required: "We couldn't tell which bank to pay for this payee. Ask them to keep one bank, then try again.",
  recipient_is_sender: "You can't send a payment to your own company.",
  partner_not_shared: "You're not partners with that company, or this check isn't shared with them anymore.",
  partner_setup_required: "This company hasn't finished payment setup. Ask them to finish it, then try again." + NOTHING_SENT,
  partner_account_ambiguous: "This company has more than one payment account, so we couldn't tell which one to pay. Contact support." + NOTHING_SENT,
  partner_wallet_choice_required: "We couldn't tell which ChecksOps balance this company uses. Ask them to choose one, then try again." + NOTHING_SENT,
  partner_bank_choice_required: "We couldn't tell which bank this company uses. Ask them to choose one, then try again." + NOTHING_SENT,
  vendor_account_ambiguous: "This vendor has more than one payment account, so we couldn't tell which one to pay. Contact support." + NOTHING_SENT,
  send_failed: "This payment didn't go through." + NOTHING_SENT + " Try again.",
  send_in_progress: "This payment is still being sent. Wait a moment, then check the payment history.",
  provider_outcome_unknown: "We're not sure this payment went through. Check the payment history before you try again.",
  // Checks and deposits
  check_has_financial_activity: "Money has already moved on this check, so it can't be changed this way.",
  loss_draft_closed: "This loss draft is closed, so it can't be changed.",
  historical_deposit_locked: "This is an older deposit and it is locked, so it can't be changed.",
  deposit_already_exists: "This check already has a deposit. Refresh the page to see it.",
});

/** Known raw server messages, matched exactly (after trimming). */
const EXACT_MESSAGE_ENTRIES: ReadonlyArray<readonly [string, string]> = [
  // Browsers, when the request never reached ChecksOps
  ["Failed to fetch", "We couldn't reach ChecksOps. Check your internet connection, then try again."],
  ["Load failed", "We couldn't reach ChecksOps. Check your internet connection, then try again."],
  ["NetworkError when attempting to fetch resource.", "We couldn't reach ChecksOps. Check your internet connection, then try again."],
  // Sending payments (moov-send.mjs DESTINATION_MESSAGES, RECIPIENT_SETUP_REASONS and send results)
  ["A recipient was not found for this organization.", CODE_MESSAGES.recipient_not_found],
  ["Homeowner and partner payout accounts cannot be paid here yet.", CODE_MESSAGES.recipient_not_supported],
  ["A recipient has not been verified yet.", CODE_MESSAGES.recipient_not_verified],
  ["A recipient has not finished linking a bank for payments.", CODE_MESSAGES.recipient_setup_required],
  ["A recipient's bank is not ready for this delivery speed.", CODE_MESSAGES.recipient_bank_not_ready],
  ["A recipient's bank could not be determined.", CODE_MESSAGES.recipient_bank_choice_required],
  ["You cannot send to your own organization.", CODE_MESSAGES.recipient_is_sender],
  ["You are not partners with that organization, or this check was un-shared with them.", CODE_MESSAGES.partner_not_shared],
  ["This partner hasn't finished payment setup.", CODE_MESSAGES.partner_setup_required],
  ["This partner's payment account could not be determined.", CODE_MESSAGES.partner_account_ambiguous],
  ["This partner's balance account could not be determined.", CODE_MESSAGES.partner_wallet_choice_required],
  ["This partner's bank could not be determined.", CODE_MESSAGES.partner_bank_choice_required],
  ["This vendor is not on your vendor list, or it is no longer an active vendor. Nothing was sent.", "This vendor isn't on your Vendors list, or it isn't active anymore. Add it in Settings → Bank Account/Payees → Vendors." + NOTHING_SENT],
  ["This vendor hasn't finished wallet setup. Nothing was sent.", "This vendor hasn't set up its ChecksOps balance yet, so it can't be paid. Ask the vendor to finish setting it up." + NOTHING_SENT],
  ["This vendor's ChecksOps wallet could not be determined. Nothing was sent.", "This vendor has to choose which ChecksOps balance gets payments before it can be paid. Ask the vendor to choose one." + NOTHING_SENT],
  ["This vendor's payment account could not be determined. Nothing was sent.", CODE_MESSAGES.vendor_account_ambiguous],
  ["This recipient was set up in a different payment environment (test vs. live). Relink their bank. Nothing was sent.", RECIPIENT_SETUP_REASON_MESSAGES.environment_mismatch],
  ["This recipient is not linked to the payment provider yet. Link their bank. Nothing was sent.", RECIPIENT_SETUP_REASON_MESSAGES.not_moov],
  ["This recipient has no payment account yet. Finish their setup. Nothing was sent.", RECIPIENT_SETUP_REASON_MESSAGES.no_provider_account],
  ["This recipient has no linked bank yet. Link their bank. Nothing was sent.", RECIPIENT_SETUP_REASON_MESSAGES.no_linked_bank],
  ["The payment provider would not give a payment destination for this recipient, so the payment could not start. Nothing was sent.", RECIPIENT_SETUP_REASON_MESSAGES.provider_lookup_failed],
  ["A recipient is not ready to be paid.", "A payee isn't ready to be paid yet. Check that each payee has finished setup, then try again." + NOTHING_SENT],
  ["This send did not go through. Nothing was sent.", CODE_MESSAGES.send_failed],
  ["We could not confirm whether part of this send went through. It will not be retried automatically; check the payment history before sending again.", "We're not sure part of this payment went through. We won't try it again on our own. Check the payment history before you send again."],
  ["Part of this payment is still being sent. Continue with the same payment to finish it; nothing is paid twice.", "Part of this payment is still being sent. Press Send again to finish it. Nobody is paid twice."],
  // Data, workflow, storage, signing and payment-setup messages
  ["Insufficient role for this workflow RPC", "Your account doesn't have permission to do this."],
  ["Loss draft record not found", "We couldn't find this loss draft. Refresh the page and try again."],
  ["contractor not accepting leads", "This contractor isn't taking new leads right now."],
  ["Not a member of tenant", "You're not a member of this company."],
  ["Claim does not belong to this tenant", "This claim belongs to a different company."],
  ["Case could not be resolved", "We couldn't link this claim to the check. Try again."],
  ["check not found or not writable", "We couldn't find this check, or you can't change it."],
  ["Check is not in the caller tenant", "This check belongs to a different company."],
  ["claim_id cannot change after deposit", "This check is already deposited, so its claim can't be changed."],
  ["Target claim is not in the check tenant", "That claim belongs to a different company than this check."],
  ["claim association was not written", "We couldn't link the check to the claim. Try again."],
  ["Not authorized to record a return for this check", "You can't record a return for this check. Only its company can."],
  ["Only members of this tenant can change its Auto-Deposit settings", "Only members of this company can change its automatic deposit settings."],
  ["Auto-Deposit account not found", "We couldn't find the bank account for automatic deposits. Choose it again in Settings."],
  ["Deposit item not found", "We couldn't find this deposit. Refresh the page and try again."],
  ["Deposit batch was not created", "We couldn't create the deposit batch. Try again."],
  ["Deposit batch does not belong to this company", "This deposit batch belongs to a different company."],
  ["Not authorized to link this check", "You can't link this check. Only its company can."],
  ["Not authorized to change this check's claim", "You can't change this check's claim. Only its company can."],
  ["mortgage request not found or not writable", "We couldn't find this mortgage request, or you can't change it."],
  ["Cannot link a request to itself", "A request can't be linked to itself."],
  ["notification not writable", "We couldn't find this notification, or you can't change it."],
  ["Tenant owner or admin required to manage library documents", "Only a company owner or admin can manage library documents."],
  ["file_size must be 1 byte to 25 MB", "The file is empty or larger than 25 MB. Choose a file up to 25 MB."],
  ["document not writable", "We couldn't find this document, or you can't change it."],
  ["document not deletable", "We couldn't find this document, or you can't delete it."],
  ["Not authorized for this loss draft document", "You don't have access to this loss draft document."],
  ["mortgage company not deletable", "We couldn't find this mortgage company, or you can't delete it."],
  ["mortgage company not writable", "We couldn't find this mortgage company, or you can't change it."],
  ["check not found", "We couldn't find this check."],
  ["Not a member of a tenant that can access this shared check", "You're not a member of a company that can see this shared check."],
  ["membership not found", "We couldn't find this team member."],
  ["Can only update own profile or a teammate's", "You can only change your own profile or a teammate's."],
  ["profile not writable", "We couldn't find this profile, or you can't change it."],
  ["alert not writable", "We couldn't find this alert, or you can't change it."],
  ["tenant not writable", "We couldn't find this company, or you can't change it."],
  ["cash_job not writable", "We couldn't find this cash job, or you can't change it."],
  ["line item not writable", "We couldn't find this line item, or you can't change it."],
  ["cash job not found in this tenant", "We couldn't find this cash job in your company."],
  ["attachment not writable", "We couldn't find this attachment, or you can't change it."],
  ["claim not found", "We couldn't find this claim."],
  ["Unassigned claims cannot be edited until they have a tenant", "This claim isn't assigned to a company yet, so it can't be edited."],
  ["Not a member of the claim tenant", "You're not a member of this claim's company."],
  ["claim not writable", "We couldn't find this claim, or you can't change it."],
  ["stakeholder account not found or not writable", "We couldn't find this payee, or you can't change it."],
  ["the organization's own bank account is not a stakeholder", "This is your company's own bank account, not a payee."],
  ["stakeholder account not found, inactive or not writable", "We couldn't find this payee, it's turned off, or you can't change it."],
  ["A connected payee is removed with Disconnect (moov-recipient-disconnect), not here", "To remove a connected payee, use Disconnect."],
  ["payee not found or not writable", "We couldn't find this payee, or you can't change it."],
  ["invalid storage path", "That file location isn't valid. Upload the file again."],
  ["endorsement not found or not writable", "We couldn't find this endorsement, or you can't change it."],
  ["check not writable", "We couldn't save changes to this check. Refresh the page and try again."],
  ["payee not writable", "We couldn't save changes to this payee. Refresh the page and try again."],
  ["stakeholder account not found among this organization's active accounts", "We couldn't find this payee among your company's active payees."],
  ["stakeholder already linked by another organization", "This payee is already linked by another company."],
  ["stakeholder link not found or not writable", "We couldn't find this payee on the check, or you can't change it."],
  ["partner removal not readable", "We couldn't load this partner removal. Refresh the page and try again."],
  ["partner removal not found or not writable", "We couldn't find this partner removal, or you can't change it."],
  ["endorsement does not belong to check", "This endorsement belongs to a different check."],
  ["endorsement not writable", "We couldn't save changes to this endorsement. Refresh the page and try again."],
  ["message not writable", "We couldn't find this message, or you can't change it."],
  ["file not found or not writable", "We couldn't find this file, or you can't change it."],
  ["file not writable", "We couldn't save changes to this file. Refresh the page and try again."],
  ["claim_checks row not found or not writable", "We couldn't find this check on the claim, or you can't change it."],
  ["claim_checks row not writable", "We couldn't save this check on the claim. Refresh the page and try again."],
  ["loss draft not found or not writable", "We couldn't find this loss draft, or you can't change it."],
  ["loss draft not writable", "We couldn't save changes to this loss draft. Refresh the page and try again."],
  ["expected exactly 4 digits", "Enter exactly 4 digits."],
  ["endorsement_order exceeds total_mortgagees", "The endorsement order is higher than the number of mortgage companies on this check."],
  ["predecessor mortgage request not found for this check", "We couldn't find the earlier mortgage request for this check."],
  ["mortgage request not writable", "We couldn't save changes to this mortgage request. Refresh the page and try again."],
  ["intro request not found", "We couldn't find this intro request."],
  ["Only the assigned contractor or a teammate can update this lead", "Only the contractor assigned to this lead, or a teammate, can change it."],
  ["intro request not writable", "We couldn't save changes to this intro request. Refresh the page and try again."],
  ["contractor profile not found", "We couldn't find this contractor profile."],
  ["Only the profile owner or a teammate can update", "Only the profile owner or a teammate can change this profile."],
  ["contractor profile not writable", "We couldn't save changes to this contractor profile. Refresh the page and try again."],
  ["Authenticated user has no tenant membership", "Your account isn't part of a company yet. Ask your company admin to add you."],
  ["A check links to a claim or a cash job, not both", "A check can be linked to a claim or a cash job, but not both."],
  ["The claim is not in this tenant", "This claim belongs to a different company."],
  ["The cash job is not in this tenant", "This cash job belongs to a different company."],
  ["check insert blocked by RLS", "We couldn't add this check. You may not have access to this company."],
  ["Transition requires a member of this check's company", "Only a member of this check's company can move it."],
  ["check not writable or no longer matches its expected state", "This check changed since you opened it. Refresh the page and try again."],
  ["A deletion reason (min 3 characters) is required", "Enter a reason for deleting this check (at least 3 characters)."],
  ["This check cannot be deleted because it has already reached a terminal financial state (e.g. deposited or released).", "This check can't be deleted because it has already been deposited or released."],
  ["This check cannot be deleted because its billing records could not be settled. Nothing was deleted.", "This check can't be deleted because its billing records couldn't be closed out. Nothing was deleted."],
  ["This check cannot be deleted because its deposit queue record could not be removed. Nothing was deleted.", "This check can't be deleted because we couldn't take it out of the deposit line. Nothing was deleted."],
  ["This check cannot be deleted because dependent claim/escrow links could not be cleaned up.", "This check can't be deleted because we couldn't remove its claim or escrow links."],
  ["check not deletable", "We couldn't find this check, or you can't delete it."],
  ["Refusing to delete a partner-linked or deposited check", "This check can't be deleted because it is shared with a partner or already deposited."],
  ["Refusing to delete a check with claim-owned loss draft tracking", "This check can't be deleted because a loss draft on its claim is tracking it."],
  ["invalid body", "Something was missing from the request. Refresh the page and try again."],
  ["invalid or expired link", "This link isn't working or has expired. Ask your contractor for a new link."],
  ["contractor has not accepted this request yet", "The contractor hasn't accepted this request yet."],
  ["unsupported file type", "We can't use this kind of file. Upload a photo (JPG, PNG, WEBP or HEIC) or a PDF."],
  ["invalid session", "Your session has ended. Open the link from your email again."],
  ["Upload session token, Cognito session, or lead access_token + homeowner_email required", "Open the upload link from your email again."],
  ["lead not found", "We couldn't find this request."],
  ["lead does not match this session", "This link is for a different request. Open the link from your email again."],
  ["contractor not accepting uploads", "This contractor isn't taking uploads right now."],
  ["file too large (15 MB max)", "This file is too large. The limit is 15 MB."],
  ["db insert failed", "We couldn't save your upload. Try again."],
  ["Token required", "This link is missing information. Open the link from your email again."],
  ["Electronic signature consent is required", "Check the box to agree to sign electronically."],
  ["Invalid or already-used token", "This link was already used or isn't valid anymore. Ask the sender for a new link."],
  ["Endorsement not found", "We couldn't find this endorsement."],
  ["Request was sent recently. Please wait before resending.", "We sent this request a moment ago. Wait a few minutes, then send it again."],
  ["Email delivery failed", "We couldn't send the email. Check the email address and try again."],
  ["signatureData (data:image/*) required", "Draw your signature, then try again."],
  ["Consent required", "Check the box to agree, then try again."],
  ["Missing token", "This signing link is missing information. Open the link from your email again."],
  ["Invalid or expired signing token", "This signing link isn't working or has expired. Ask the sender for a new link."],
  ["This signing link has expired. Please request a new one.", "This signing link has expired. Ask the sender for a new one."],
  ["A prior signer must complete before you can sign.", "Someone else needs to sign before you. Try again after they sign."],
  ["Document already signed", "This document is already signed."],
  ["Not authorized for this object", "You don't have access to this file."],
  ["Missing or invalid token", "This signing link isn't working. Open the link from your email again."],
  ["Signature request not found or link has expired", "This signing link isn't working or has expired. Ask the sender for a new link."],
  ["Document not found in storage", "We couldn't find the document to sign. Ask the sender to send it again."],
  ["document_name and document_path are required", "Choose a document to send."],
  ["claim_id or check_intake_item_id is required", "Link this request to a claim or a check first."],
  ["at least one signer is required", "Add at least one signer."],
  ["Request not found", "We couldn't find this signature request."],
  ["Signature requests that are not attached to a check cannot be deleted yet", "Signature requests that aren't attached to a check can't be deleted yet."],
  ["Only draft or unsent signature requests can be deleted", "Only signature requests that haven't been sent can be deleted."],
  ["only members of the owning company may prepare signature requests", "Only members of this company can prepare signature requests."],
  ["claim not found or not writable", "We couldn't find this claim, or you can't change it."],
  ["claim_id does not match the authorized check", "This claim doesn't match the check."],
  ["signature request not found or not writable", "We couldn't find this signature request, or you can't change it."],
  ["signers can be added only to a draft signature request", "Signers can only be added before the request is sent."],
  ["Settlement amounts must be numeric", "Settlement amounts must be numbers."],
  ["Settlement amounts must be finite numbers", "Settlement amounts must be numbers."],
  ["Settlement amounts must be >= 0", "Settlement amounts can't be negative."],
  ["Authenticated application user required", "Sign in again, then try again."],
  ["Unassigned claims cannot receive settlement amounts until they have a tenant", "This claim isn't assigned to a company yet, so it can't have settlement amounts."],
  ["Not authorized to write this claim settlement", "You can't change this claim's settlement."],
  ["Settlement row does not belong to this claim", "This settlement belongs to a different claim."],
  ["settlement not found or not writable", "We couldn't find this settlement, or you can't change it."],
  ["settlement not writable", "We couldn't save this settlement. Refresh the page and try again."],
  ["Settlement claim_id cannot be changed", "A settlement can't be moved to another claim."],
  ["Not authorized to write this check", "You can't upload files to this check."],
  ["Membership of this company is required to write library documents", "Only members of this company can add library documents."],
  ["Not authorized for this loss draft", "You don't have access to this loss draft."],
  ["Not a member of this tenant", "You're not a member of this company."],
  ["Tenant membership required for branding uploads", "Only members of this company can upload branding."],
  ["deposit item not found or not writable", "We couldn't find this deposit, or you can't change it."],
  ["Not authorized for this deposit item", "You don't have access to this deposit."],
  ["Library uploads need a contentLength of 1 byte to 25 MB", "Library files must be smaller than 25 MB."],
  ["This path already exists and cannot be replaced", "A file with this name already exists and can't be replaced."],
  ["Authorized delete could not be completed", "We couldn't delete the file. Try again."],
  ["source and destination are the same", "The file is already in that place."],
  ["Destination already exists and cannot be replaced", "A file already exists there and can't be replaced."],
  ["Authorized move could not be completed", "We couldn't move the file. Try again."],
  ["Library files are 1 byte to 25 MB", "Library files must be smaller than 25 MB."],
  ["Membership of this company is required", "Only members of this company can do this."],
  ["Not authorized for this RPC", "Your account doesn't have permission to do this."],
  ["Verified financial TOTP cannot be overwritten. An explicit reset is required.", "Your authenticator app is already set up. To use a new one, ask to have it reset first."],
  ["Not authorized \u2014 must be a member of this company", "Only members of this company can invite people to it."],
  ["Tenant not found", "We couldn't find this company."],
  ["Only the tenant admin, owner, or ChecksOps platform owner can authorize billing.", "Only a company admin or owner can approve billing."],
  ["Only tenant members or the ChecksOps platform owner can view billing.", "Only members of this company can see its billing."],
  ["Not authorized", "You don't have permission to change these settings."],
  ["amount_cents must be a whole number of cents above 0", "Enter an amount greater than $0."],
  ["A field is too long", "One of the entries is too long. Shorten it and try again."],
  ["Answer where your customers are and your monthly ACH volumes.", "Tell us where your customers are and how much you send and receive by bank transfer each month."],
  ["Choose your monthly volume for ACH payments you send; amounts are whole dollars, the largest at least the average.", "Enter how much you send by bank transfer each month. Use whole dollars. The largest payment must be at least the average."],
  ["Choose your monthly volume for ACH payments you accept; amounts are whole dollars, the largest at least the average.", "Enter how much you receive by bank transfer each month. Use whole dollars. The largest payment must be at least the average."],
  ["Requested tenant_id is not a membership of the authenticated user.", "You're not a member of this company."],
  ["This organization is not enabled for this payment provider.", "Payments aren't turned on for this company yet. Contact support."],
  ["Production payment provider environment could not be resolved.", "We couldn't connect to the payment service. Try again later, or contact support."],
  ["Production Moov credentials are not configured.", "Payments aren't set up yet. Contact support."],
  ["Sandbox payment credentials are not configured for this test organization.", "Test payments aren't set up for this company. Contact support."],
  ["Production Moov read-only access is not enabled.", "Payment details aren't available yet. Contact support."],
  ["Payment provider environment could not be resolved.", "We couldn't connect to the payment service. Try again later, or contact support."],
  ["Production payment account could not be resolved.", "We couldn't find your company's payment account. Contact support."],
  ["Requested tenant_id is not a membership of the authenticated user", "You're not a member of this company."],
  ["Provider identifier is not owned by the authenticated tenant", "This payment account belongs to a different company."],
  ["Unknown or disabled provider function", "This payment action isn't available."],
  ["Accept the payment provider terms in the hosted component first.", "Accept the payment service terms first."],
  ["Accept the payment provider terms before verifying a bank.", "Accept the payment service terms before you verify a bank."],
  ["Production payment credentials are not configured.", "Payments aren't set up yet. Contact support."],
  ["Already deposited checks are not re-composited.", "This check is already deposited, so its endorsement can't be redone."],
  ["A signed endorsement is missing drawn signature image data.", "A signed endorsement is missing its signature picture. Ask the signer to sign again."],
  ["Membership of the document's company is required", "Only members of this document's company can send it."],
  ["Library file size is out of range", "This library file is empty or too large to send."],
  ["payee_line cannot change after deposit", "The payee line can't be changed after the check is deposited."],
  ["signature request is not linked to a claim or check", "This signature request isn't linked to a claim or a check."],
  ["Invoice token is required", "This invoice link is missing information. Open the link from your email again."],
  ["Invoice not found", "We couldn't find this invoice. Check the link, or ask the sender for a new one."],
  ["Claim not found", "We couldn't find this claim."],
];

export const EXACT_MESSAGES: ReadonlyMap<string, string> = new Map(EXACT_MESSAGE_ENTRIES);

/** Known raw server messages that carry a value (a status, a name, a number). */
export const PATTERN_MESSAGES: ReadonlyArray<{ pattern: RegExp; friendly: (match: RegExpMatchArray) => string }> = [
  { pattern: /^Check must be approved_for_deposit, got: \S+$/, friendly: () => "This check isn't approved for deposit yet. Approve it first, then try again." },
  { pattern: /^Invalid transition: \S+ -> mark_manual_deposit$/, friendly: () => "This deposit can't be marked as deposited from its current status. Refresh the page and try again." },
  { pattern: /^Invalid transition: \S+ -> assign_provider$/, friendly: () => "This deposit can't be given a deposit service from its current status. Refresh the page and try again." },
  { pattern: /^Provider ".*" is not active or not configured$/, friendly: () => "That deposit service isn't set up or turned on. Choose another one." },
  { pattern: /^Claim Ledger \S+ failed \(.*\)$/, friendly: () => "We couldn't update the Claim Ledger. Try again." },
  { pattern: /^Claim number change failed \(.*\)$/, friendly: () => "We couldn't change the claim number. Try again." },
  { pattern: /^value exceeds (\d+) characters$/, friendly: (m) => `This entry is too long. Use ${m[1]} characters or fewer.` },
  { pattern: /^Please wait — (.+) must sign before you\.$/, friendly: (m) => `${m[1]} needs to sign before you. Try again after they sign.` },
  { pattern: /^Uploads to \S+ need a contentLength of 1 byte to \d+ bytes$/, friendly: () => "This file is empty or too large to upload." },
  { pattern: /^Invalid status transition: \S+ → \S+$/, friendly: () => "This check can't move to that step from where it is now. Refresh the page and try again." },
];

/** Sentences for an HTTP status, used only when the server sent neither a message nor a known code. */
const STATUS_MESSAGES: Readonly<Record<number, string>> = Object.freeze({
  401: "You're signed out. Sign in again to continue.",
  403: NO_PERMISSION,
  404: "We couldn't find what you were looking for. Refresh the page and try again.",
  409: "This changed since you opened it. Refresh the page and try again.",
  429: "Too many tries. Wait a minute, then try again.",
});

const SERVER_TROUBLE = "Something went wrong on our side. Wait a few minutes, then try again. If it keeps happening, contact support.";
const DEFAULT_FALLBACK = "Something went wrong. Try again.";

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const own = (table: Readonly<Record<string, string>>, key: string): string | null =>
  key && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : null;

/** A known raw server message (or a bare code) in plain words; null when it is not known. */
function knownMessage(message: string): string | null {
  if (!message) return null;
  const exact = EXACT_MESSAGES.get(message);
  if (exact) return exact;
  for (const { pattern, friendly } of PATTERN_MESSAGES) {
    const match = message.match(pattern);
    if (match) return friendly(match);
  }
  // A bare code shown as the message (functions.invoke puts body.error first).
  return own(CODE_MESSAGES, message);
}

/** One plain sentence for a server error: see the order at the top of this file. */
export function friendlyServerError(parts: ServerErrorParts, fallback = DEFAULT_FALLBACK): string {
  const code = text(parts.code);
  const reason = text(parts.reason);
  const message = text(parts.message);

  const reasons = code && Object.prototype.hasOwnProperty.call(REASON_MESSAGES, code) ? REASON_MESSAGES[code] : null;
  const byReason = reasons ? own(reasons, reason) : null;
  if (byReason) return byReason;

  const known = knownMessage(message);
  if (known) return known;

  if (!message || message === code) {
    const byCode = own(CODE_MESSAGES, code);
    if (byCode) return byCode;
  }
  if (message) return message;

  const status = typeof parts.status === "number" ? parts.status : 0;
  if (Object.prototype.hasOwnProperty.call(STATUS_MESSAGES, status)) return STATUS_MESSAGES[status];
  if (status >= 500 && status < 600) return SERVER_TROUBLE;
  return text(fallback) || DEFAULT_FALLBACK;
}

/** A message string alone (a toast's text): known server text in plain words, anything else unchanged. */
export function friendlyErrorText(message: string): string {
  if (typeof message !== "string") return message;
  return knownMessage(message.trim()) ?? message;
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object";

/**
 * The parts of a thrown or returned error: an Error, a Postgrest-style { message, code }, an
 * AWS functions.invoke error ({ message: body.error, context: { status, body } }) or a reply body.
 */
export function serverErrorParts(error: unknown): ServerErrorParts {
  if (typeof error === "string") return { message: error };
  if (!isRecord(error)) return {};
  const context = isRecord(error.context) ? error.context : null;
  const body = context && isRecord(context.body) ? context.body : null;
  const source = body ?? error;
  const status = typeof context?.status === "number" ? context.status : typeof error.status === "number" ? error.status : undefined;
  const code = text(source.error) || text(error.code) || undefined;
  return {
    code,
    reason: text(source.setup_reason) || text(source.reason) || undefined,
    message: text(source.message) || text(error.message) || undefined,
    status,
  };
}

/** Any error in plain words: shorthand for friendlyServerError(serverErrorParts(error), fallback). */
export function friendlyError(error: unknown, fallback = DEFAULT_FALLBACK): string {
  return friendlyServerError(serverErrorParts(error), fallback);
}

const FRIENDLY_TOASTS = Symbol.for("checksops.friendlyErrorToasts");

/**
 * Every error toast in plain words. Wraps `toast.error` of the Sonner toaster once (installed by
 * src/components/ui/sonner.tsx, which App renders; use-toast's destructive toasts go through it too):
 * a string title or description that is known server text is shown in plain words, and anything
 * else, including React nodes and unknown text, is shown unchanged.
 */
export function installFriendlyErrorToasts<T extends { error: (...args: never[]) => unknown }>(api: T): void {
  const original = api.error as unknown as ((message: unknown, data?: unknown) => unknown) & { [FRIENDLY_TOASTS]?: true };
  if (original[FRIENDLY_TOASTS]) return;
  const plain = (value: unknown) => (typeof value === "string" ? friendlyErrorText(value) : value);
  const wrapped = Object.assign(
    (message: unknown, data?: unknown) =>
      original(plain(message), isRecord(data) && typeof data.description === "string" ? { ...data, description: plain(data.description) } : data),
    { [FRIENDLY_TOASTS]: true as const },
  );
  api.error = wrapped as unknown as T["error"];
}
