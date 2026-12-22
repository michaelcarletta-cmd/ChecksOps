// Settings card "Automatic check deposits": a company's On/Off switch for SQL 195's opt-in, the
// website side of the tenant-auto-deposit-optin route. Owner 2026-12-15: "Any user from those
// companies can use this automation." Turning on asks for the member's authenticator code through
// the existing step-up dialog (action deposit.auto_optin for that company); turning off asks only
// for a confirm. The copy is short and plain.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  AUTO_DEPOSIT_OPTIN_DESCRIPTION,
  AUTO_DEPOSIT_OPTIN_FUNCTION,
  AUTO_DEPOSIT_OPTIN_TITLE,
  AUTO_DEPOSIT_OPTIN_TOTP_ACTION,
  AutoDepositOptinError,
  autoDepositOptinErrorMessage,
  autoDepositOptinFromReply,
  autoDepositOptinTurnedOnLine,
  autoDepositOptinUnavailable,
} from '../../src/lib/autoDepositOptin.ts';
import {
  AUTO_DEPOSIT_OPTIN_FUNCTION as API_FUNCTION,
  AUTO_DEPOSIT_OPTIN_TOTP_ACTION as API_ACTION,
} from '../functions/api/auto-deposit-optin.mjs';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

const card = read('src/components/settings/AutoDepositOptinCard.tsx');
const hook = read('src/hooks/useAutoDepositOptin.ts');
const settings = read('src/components/white-label/WhiteLabelSettings.tsx');
const dialog = read('src/components/auth/StepUpDialog.tsx');
const TENANT = '33333333-3333-4333-8333-333333333333';

test('the website and the API name the same route and the same step-up action', () => {
  assert.equal(AUTO_DEPOSIT_OPTIN_FUNCTION, API_FUNCTION);
  assert.equal(AUTO_DEPOSIT_OPTIN_TOTP_ACTION, API_ACTION);
});

test('placement: the company\'s own Settings, Bank Account/Stakeholders tab, right after the bank account; one card, for the current company', () => {
  const tab = settings.indexOf('<TabsContent value="banking"');
  const end = settings.indexOf('</TabsContent>', tab);
  const bank = settings.indexOf('<TenantBankAccountSettings />', tab);
  const optin = settings.indexOf('{tenant && <AutoDepositOptinCard tenantId={tenant.id} />}', tab);
  const stakeholders = settings.indexOf('<StakeholderAccountSettings />', tab);
  assert.ok(tab > 0 && bank > tab && optin > bank && stakeholders > optin && stakeholders < end);
  assert.equal(settings.split('<AutoDepositOptinCard').length, 2, 'rendered once');
  // The tab is open to every member of the company: no role tier in front of it or in the card.
  assert.match(settings, /const canManageTenant = Boolean\(tenantRole\);/);
  assert.doesNotMatch(card, /usePermissions|isAdmin|isPlatformOwner|tenantRole|role ===/);
  assert.doesNotMatch(hook, /usePermissions|isAdmin|isPlatformOwner|tenantRole|role ===/);
  // Not on the platform owner's admin screen.
  assert.doesNotMatch(read('src/pages/admin/AdminTenants.tsx'), /AutoDepositOptin/);
});

test('copy: short and plain', () => {
  assert.equal(AUTO_DEPOSIT_OPTIN_TITLE, 'Automatic check deposits');
  assert.equal(
    AUTO_DEPOSIT_OPTIN_DESCRIPTION,
    'When this is on, checks that are fully signed are sent to the bank for you each morning. You can turn it off any time.',
  );
  assert.match(card, /title=\{AUTO_DEPOSIT_OPTIN_TITLE\}/);
  assert.match(card, /description=\{AUTO_DEPOSIT_OPTIN_DESCRIPTION\}/);
  assert.match(card, /\{enabled \? "On" : "Off"\}/);
  // Everything the card says, in words a company member uses: no jargon.
  const shown = [
    'Turn off automatic check deposits?',
    'Checks will not be sent to the bank for you. You can turn this back on any time.',
    'To turn this on, we will ask for the code from your authenticator app.',
    'Keep it on',
    'Turn off',
    'Try again',
    'Automatic check deposits are on',
    'Automatic check deposits are off',
    "We couldn't turn this on. Try again.",
    "We couldn't turn this off. Try again.",
  ];
  for (const text of shown) assert.ok(card.includes(text), text);
  assert.doesNotMatch([AUTO_DEPOSIT_OPTIN_TITLE, AUTO_DEPOSIT_OPTIN_DESCRIPTION, ...shown].join(' '), /opt-?in|step-?up|TOTP|tenant|SQL|two-factor|2FA/i);
});

test('turning on: the existing step-up dialog, forced, for this company and deposit.auto_optin, then the setter; no new code-entry flow', () => {
  assert.match(hook, /const \{ requireStepUp \} = useStepUp\(\);/);
  const on = hook.slice(hook.indexOf('if (enabled) {'), hook.indexOf('return invokeOptin(tenantId, { action: "set", enabled }'));
  assert.ok(on.length > 0, 'the step-up comes before the set call');
  assert.match(on, /actionKey: AUTO_DEPOSIT_OPTIN_TOTP_ACTION,\s*checkId: null,\s*tenantId,/);
  assert.match(on, /\{ force: true \},/);
  assert.match(on, /if \(!passed\) \{\s*throw new AutoDepositOptinError\(/);
  assert.match(hook, /supabase\.functions\.invoke\(AUTO_DEPOSIT_OPTIN_FUNCTION, \{\s*body: \{ \.\.\.body, tenant_id: tenantId \},/);
  // The card and the hook have no code box of their own and never write the table or the step-up log.
  for (const src of [card, hook]) {
    assert.doesNotMatch(src, /<Input|InputOTP|stepUpAwsTotp|verifyAwsTotp|\.from\(|\.rpc\(/);
    assert.doesNotMatch(src, /financial_stepup_log|tenant_auto_deposit_optins/);
  }
  assert.match(card, /onCheckedChange=\{\(next\) => \(next \? save\(true\) : setConfirmOff\(true\)\)\}/);
});

test('turning off: a simple confirm, then the setter with no code', () => {
  assert.match(card, /<AlertDialog open=\{confirmOff\} onOpenChange=\{setConfirmOff\}>/);
  assert.match(card, /<AlertDialogCancel>Keep it on<\/AlertDialogCancel>/);
  assert.match(card, /<AlertDialogAction onClick=\{\(\) => save\(false\)\}>Turn off<\/AlertDialogAction>/);
  // requireStepUp sits only inside the "if (enabled)" branch.
  assert.equal(hook.split('requireStepUp(').length, 2);
  assert.ok(hook.indexOf('requireStepUp(') > hook.indexOf('if (enabled) {'));
});

test('loading, errors and saving use the app\'s own patterns; the switch shows what the server said', () => {
  assert.match(card, /const \{ toast \} = useToast\(\);/);
  assert.match(card, /variant: "destructive"/);
  assert.match(card, /optin\.isLoading \? \(/);
  assert.match(card, /optin\.isError \? \(/);
  assert.match(card, /checked=\{enabled\}\s*disabled=\{busy\}/);
  assert.match(card, /const enabled = optin\.data\?\.enabled === true;/);
  assert.match(hook, /onSuccess: \(saved\) => \{\s*qc\.setQueryData\(key, saved\);/);
  // Where the server cannot serve the opt-in yet, the card is not shown at all.
  assert.match(card, /if \(unavailable\) return null;/);
});

test('the step-up dialog records deposit.auto_optin right after a first-time authenticator setup too', () => {
  assert.match(dialog, /import \{ AUTO_DEPOSIT_OPTIN_TOTP_ACTION \} from "@\/lib\/autoDepositOptin";/);
  const enroll = dialog.slice(dialog.indexOf('if (mode === "enroll") {'), dialog.indexOf('} else {', dialog.indexOf('if (mode === "enroll") {')));
  assert.match(enroll, /request\?\.actionKey === "team\.reset_totp" \|\|\s*request\?\.actionKey === AUTO_DEPOSIT_OPTIN_TOTP_ACTION \|\|/);
  assert.match(dialog, /request\?\.actionKey === AUTO_DEPOSIT_OPTIN_TOTP_ACTION\s*\? "Your code was accepted\."/);
});

test('helpers: only a real true is on; who and when; plain messages; unavailable', () => {
  assert.deepEqual(autoDepositOptinFromReply(null, TENANT), {
    tenant_id: TENANT, enabled: false, enabled_at: null, enabled_by_name: null, enabled_by_you: false,
  });
  for (const enabled of ['true', 1, null, undefined]) {
    assert.equal(autoDepositOptinFromReply({ optin: { enabled } }, TENANT).enabled, false, String(enabled));
  }
  const on = autoDepositOptinFromReply({
    optin: { enabled: true, enabled_at: '2026-12-15T15:00:00.000Z', enabled_by_name: ' Ada Lovelace ', enabled_by_you: false },
  }, TENANT);
  assert.deepEqual(on, {
    tenant_id: TENANT, enabled: true, enabled_at: '2026-12-15T15:00:00.000Z', enabled_by_name: 'Ada Lovelace', enabled_by_you: false,
  });
  assert.equal(autoDepositOptinTurnedOnLine(on), 'Turned on by Ada Lovelace on Dec 15, 2026.');
  assert.equal(autoDepositOptinTurnedOnLine({ ...on, enabled_by_you: true }), 'Turned on by you on Dec 15, 2026.');
  assert.equal(autoDepositOptinTurnedOnLine({ ...on, enabled_by_name: null }), 'Turned on Dec 15, 2026.');
  assert.equal(autoDepositOptinTurnedOnLine({ ...on, enabled_at: null }), 'Turned on by Ada Lovelace.');
  assert.equal(autoDepositOptinTurnedOnLine({ ...on, enabled_at: null, enabled_by_name: null }), null);
  assert.equal(autoDepositOptinTurnedOnLine({ ...on, enabled: false }), null);
  assert.equal(autoDepositOptinTurnedOnLine(null), null);

  assert.equal(autoDepositOptinErrorMessage('totp_required', 'x'), 'Enter your two-factor code to turn this on.');
  assert.equal(autoDepositOptinErrorMessage('not_authorized', 'x'), 'Only a member of this company can change this.');
  assert.equal(autoDepositOptinErrorMessage('something_else', 'That did not save. Try again.'), 'That did not save. Try again.');
  assert.equal(autoDepositOptinErrorMessage(null, 'fallback'), 'fallback');

  assert.equal(autoDepositOptinUnavailable(new AutoDepositOptinError('x', 'auto_deposit_optin_not_ready', 503)), true);
  assert.equal(autoDepositOptinUnavailable(new AutoDepositOptinError('x', 'class_a_pending', 501)), true);
  assert.equal(autoDepositOptinUnavailable(new AutoDepositOptinError('x', null, 404)), true);
  assert.equal(autoDepositOptinUnavailable(new AutoDepositOptinError('x', 'cross_tenant_denied', 403)), false);
  assert.equal(autoDepositOptinUnavailable(new AutoDepositOptinError('x', 'data_query_failed', 503)), false);
  assert.equal(autoDepositOptinUnavailable(new Error('network')), false);
  assert.equal(autoDepositOptinUnavailable(null), false);
});
