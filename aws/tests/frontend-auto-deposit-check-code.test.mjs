// Automatic check deposits: the authenticator code for one check, asked for on the review screen.
// Owner 2026-12-15: "Once a company pushed the check forward after review adding the Authenticator is
// fine to have there"; "Code per check"; the screen that asks for the code is the existing step-up
// dialog (action deposit.auto_authorize for that check). The decision never depends on the code:
// cancelled or refused, the check has still moved and is simply not deposited automatically.
// (It imports .ts files, so it runs only with --experimental-strip-types and is in no Node 20 test list.)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  AUTO_DEPOSIT_CHECK_TOTP_ACTION,
  AUTO_DEPOSIT_CODE_ACCEPTED_MESSAGE,
  AUTO_DEPOSIT_CODE_DEPOSIT_PATHS,
  AUTO_DEPOSIT_CODE_DESCRIPTION,
  AUTO_DEPOSIT_CODE_SKIPPED_MESSAGE,
  AUTO_DEPOSIT_CODE_STAGES,
  AUTO_DEPOSIT_CODE_TITLE,
  autoDepositCodeOutcome,
  autoDepositCodeStepUpRequest,
  shouldAskAutoDepositCode,
} from '../../src/lib/autoDepositCheckCode.ts';
import {
  AUTO_DEPOSIT_CHECK_ACTION,
  CHECK_BOUND_ACTIONS,
  awsStepUpBody,
  buildFinancialStepUpRequest,
  cacheAllowsReuse,
  isCheckBoundAction,
  stepUpCacheKey,
} from '../../src/lib/financialStepUp.ts';
import { mapReviewDepositPath } from '../../src/lib/reviewDecisionMapping.ts';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

const lib = read('src/lib/autoDepositCheckCode.ts');
const review = read('src/components/check-review/CheckReviewConsole.tsx');
const stepUp = read('src/hooks/useStepUp.tsx');
const dialog = read('src/components/auth/StepUpDialog.tsx');
const optinHook = read('src/hooks/useAutoDepositOptin.ts');

const USER = '11111111-1111-4111-8111-111111111111';
const TENANT = '33333333-3333-4333-8333-333333333333';
const OTHER_TENANT = '44444444-4444-4444-8444-444444444444';
const CHECK = '99999999-9999-4999-8999-999999999999';
const OTHER_CHECK = '88888888-8888-4888-8888-888888888888';
const ON = { tenant_id: TENANT, enabled: true };
const ask = (over = {}) => shouldAskAutoDepositCode({
  depositPath: 'endorsements_in_progress',
  newStage: 'endorsing',
  checkId: CHECK,
  checkTenantId: TENANT,
  optin: ON,
  ...over,
});

test('the action is deposit.auto_authorize, bound to a check like deposit.submit', () => {
  assert.equal(AUTO_DEPOSIT_CHECK_TOTP_ACTION, 'deposit.auto_authorize');
  assert.equal(AUTO_DEPOSIT_CHECK_ACTION, AUTO_DEPOSIT_CHECK_TOTP_ACTION);
  assert.deepEqual([...CHECK_BOUND_ACTIONS], ['deposit.submit', 'deposit.approve', 'deposit.auto_authorize']);
  assert.equal(isCheckBoundAction('deposit.auto_authorize'), true);

  const missing = buildFinancialStepUpRequest({ actionKey: 'deposit.auto_authorize' });
  assert.equal(missing.ok, false);
  assert.equal(missing.error, 'check_intake_item_id is required');

  const built = buildFinancialStepUpRequest({ ...autoDepositCodeStepUpRequest(CHECK, TENANT), amount: 12.5, amount_cents: 1250 });
  assert.equal(built.ok, true);
  const body = awsStepUpBody(built.request);
  assert.equal(body.action_key, 'deposit.auto_authorize');
  assert.equal(body.check_intake_item_id, CHECK);
  assert.equal(Object.hasOwn(body, 'amount'), false);
  assert.equal(Object.hasOwn(body, 'amount_cents'), false);
});

test('the code is per check: it never saves a Deposit prompt, and a Deposit code never saves this one', () => {
  const key = stepUpCacheKey(USER, 'deposit.auto_authorize', CHECK);
  assert.equal(key, `${USER}|auto_deposit|${CHECK}`);
  assert.equal(stepUpCacheKey(USER, 'deposit.auto_authorize', null), null);
  assert.equal(stepUpCacheKey(null, 'deposit.auto_authorize', CHECK), null);
  const depositKey = stepUpCacheKey(USER, 'deposit.submit', CHECK);
  assert.equal(depositKey, `${USER}|checkalt|session`);
  assert.equal(cacheAllowsReuse(key, depositKey), false);
  assert.equal(cacheAllowsReuse(depositKey, key), false);
  assert.equal(cacheAllowsReuse(key, stepUpCacheKey(USER, 'deposit.auto_authorize', OTHER_CHECK)), false);
  assert.equal(cacheAllowsReuse(key, stepUpCacheKey(USER, 'deposit.approve', CHECK)), false);
});

test('which decisions ask: the ones that push the check forward to signing or to ready for deposit', () => {
  assert.deepEqual([...AUTO_DEPOSIT_CODE_DEPOSIT_PATHS], ['endorsements_in_progress', 'approved_for_deposit']);
  assert.deepEqual([...AUTO_DEPOSIT_CODE_STAGES], ['endorsing', 'ready_for_deposit']);
  // The stages are the ones the review mapping gives those two decisions.
  assert.equal(mapReviewDepositPath('endorsements_in_progress').check_stage, 'endorsing');
  assert.equal(mapReviewDepositPath('approved_for_deposit').check_stage, 'ready_for_deposit');

  assert.equal(ask(), true);
  assert.equal(ask({ depositPath: 'approved_for_deposit', newStage: 'ready_for_deposit' }), true);
  assert.equal(ask({ depositPath: ' endorsements_in_progress ', newStage: 'ready_for_deposit' }), true);

  for (const depositPath of [
    'voided', 'reissue_requested', 'hold_for_claim_review', 'revert_to_review', 'needs_review',
    'loss_draft_required', 'branch_deposit_required', 'merge_only', '', null, undefined,
  ]) {
    const newStage = depositPath ? mapReviewDepositPath(depositPath).check_stage : 'endorsing';
    assert.equal(ask({ depositPath, newStage }), false, String(depositPath));
    // Even if the server reported a forward stage, a decision that is not one of the two never asks.
    assert.equal(ask({ depositPath, newStage: 'ready_for_deposit' }), false, String(depositPath));
  }
});

test('it asks only when the server confirmed a forward stage for this check', () => {
  for (const newStage of ['review', 'loss_draft', 'keep', '', null, undefined]) {
    assert.equal(ask({ newStage }), false, String(newStage));
  }
  assert.equal(ask({ checkId: '' }), false);
  assert.equal(ask({ checkId: null }), false);
  assert.equal(ask({ checkTenantId: null }), false);
});

test('opt-in off, unread, or another company: never asks', () => {
  assert.equal(ask({ optin: { tenant_id: TENANT, enabled: false } }), false);
  assert.equal(ask({ optin: null }), false);
  assert.equal(ask({ optin: undefined }), false);
  assert.equal(ask({ optin: {} }), false);
  assert.equal(ask({ optin: { tenant_id: TENANT, enabled: 'true' } }), false);
  assert.equal(ask({ optin: { tenant_id: TENANT, enabled: 1 } }), false);
  assert.equal(ask({ optin: { tenant_id: OTHER_TENANT, enabled: true } }), false);
  assert.equal(ask({ optin: { enabled: true } }), false);
});

test('the dialog request and the two toasts: plain and short', () => {
  assert.deepEqual(autoDepositCodeStepUpRequest(CHECK, TENANT), {
    actionKey: 'deposit.auto_authorize',
    checkId: CHECK,
    tenantId: TENANT,
    title: AUTO_DEPOSIT_CODE_TITLE,
    description: AUTO_DEPOSIT_CODE_DESCRIPTION,
  });
  assert.equal(AUTO_DEPOSIT_CODE_TITLE, 'Deposit this check automatically');
  // The same sentence the opt-in's dialog uses.
  assert.equal(AUTO_DEPOSIT_CODE_DESCRIPTION, 'Enter the 6-digit code from your authenticator app.');
  assert.ok(optinHook.includes(`description: "${AUTO_DEPOSIT_CODE_DESCRIPTION}"`));
  assert.equal(AUTO_DEPOSIT_CODE_ACCEPTED_MESSAGE, 'This check will be deposited automatically once everyone has signed.');
  assert.equal(AUTO_DEPOSIT_CODE_SKIPPED_MESSAGE, 'This check will not be deposited automatically. You can still use Deposit.');
  assert.equal(autoDepositCodeOutcome(true).description, AUTO_DEPOSIT_CODE_ACCEPTED_MESSAGE);
  assert.equal(autoDepositCodeOutcome(false).description, AUTO_DEPOSIT_CODE_SKIPPED_MESSAGE);
  assert.equal(Object.hasOwn(autoDepositCodeOutcome(false), 'variant'), false);
  assert.doesNotMatch(lib, /^import /m);
});

test('review screen: the decision is saved first, then the existing dialog, forced, for this check', () => {
  assert.match(review, /import \{ useAutoDepositOptin \} from "@\/hooks\/useAutoDepositOptin";/);
  assert.match(review, /import \{ useStepUp \} from "@\/hooks\/useStepUp";/);
  // The opt-in read is for the check's own company, through the opt-in card's hook.
  assert.match(review, /const \{ optin: autoDepositOptin \} = useAutoDepositOptin\(checkTenantId\);/);
  assert.match(review, /const checkTenantId = \(\(check as \{ tenant_id\?: string \| null \} \| undefined\)\?\.tenant_id\) \?\? null;/);

  const mutation = review.slice(review.indexOf('const submitDecision = useMutation({'));
  const mutationFn = mutation.slice(0, mutation.indexOf('onSuccess: (data) => {'));
  const onSuccess = mutation.slice(mutation.indexOf('onSuccess: (data) => {'), mutation.indexOf('onError: (err) => {'));

  // Nothing about the code is in the part that saves the decision.
  assert.match(mutationFn, /supabase\.rpc\("submit_check_review_decision_safe"/);
  assert.match(mutationFn, /return \{ \.\.\.result, secondLossDraft, decidedPath: depositPath \};/);
  assert.doesNotMatch(mutationFn, /requireStepUp|shouldAskAutoDepositCode|autoDepositOptin/);

  // After the success toast and onComplete(), and only when the pure rule says so.
  const routed = onSuccess.indexOf('title: "Check routed successfully"');
  const complete = onSuccess.indexOf('onComplete();');
  const rule = onSuccess.indexOf('shouldAskAutoDepositCode({');
  const asked = onSuccess.indexOf('requireStepUp(autoDepositCodeStepUpRequest(checkId, checkTenantId), { force: true })');
  assert.ok(routed > 0 && complete > routed && rule > complete && asked > rule);
  assert.match(onSuccess, /depositPath: data\?\.decidedPath,\s*newStage: data\?\.new_stage,\s*checkId,\s*checkTenantId,\s*optin: autoDepositOptin\.data,/);
  // Not awaited, a failure reads as "not accepted", and one toast either way.
  assert.match(onSuccess, /void requireStepUp\(/);
  assert.match(onSuccess, /\.catch\(\(\) => false\)\s*\.then\(\(accepted\) => toast\(autoDepositCodeOutcome\(accepted\)\)\);/);
  // One place asks for this code in the review screen.
  assert.equal(review.split('autoDepositCodeStepUpRequest(').length - 1, 1);
});

test('the dialog is the existing one: no new code-entry screen, and the per-check code is not called a login step-up', () => {
  assert.match(stepUp, /<StepUpDialog\s+request=\{request\}/);
  assert.doesNotMatch(review, /InputOTP|<StepUpDialog|stepUpAwsTotp/);
  // A check-bound action is recorded right after a first-time authenticator setup too.
  const enroll = dialog.slice(dialog.indexOf('if (mode === "enroll") {'), dialog.indexOf('} else {', dialog.indexOf('if (mode === "enroll") {')));
  assert.match(enroll, /isCheckBoundAction\(request\?\.actionKey\)/);
  assert.match(dialog, /request\?\.actionKey === AUTO_DEPOSIT_CHECK_ACTION\s*\|\| request\?\.actionKey === CHECK_AUTO_PAYOUT_TOTP_ACTION\s*\|\| request\?\.actionKey === AUTO_DEPOSIT_OPTIN_TOTP_ACTION\s*\? "Your code was accepted\."/);
});
