/**
 * Partner webhook signing key IAM (ops/partner-webhook-signing-iam.md): the staging API role gets a new inline policy
 * granting exactly GetSecretValue on exactly the staging signing secret. No wildcard, no write, no delete. Static.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PARTNER_WEBHOOK_SECRET_IDS } from '../functions/api/partner-webhook-sender.mjs';

const text = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const json = (rel) => JSON.parse(text(rel));
const ROLE = 'checksops-staging-ApiFunctionRole-7E7XRyLe3nyi';
const POLICY = 'PartnerWebhookSigningSecretRead';
const RUNBOOK = text('ops/partner-webhook-signing-iam.md');
const before = json('ops/partner-webhook-signing-iam/staging-before-2026-12-09.json');

test('1 staging: one Allow statement, GetSecretValue only, exactly the created secret, no wildcard', () => {
  const doc = json('ops/partner-webhook-signing-iam/staging-after.json');
  assert.equal(doc.Version, '2012-10-17');
  assert.equal(doc.Statement.length, 1);
  const [s] = doc.Statement;
  assert.equal(s.Effect, 'Allow');
  assert.equal(s.Action, 'secretsmanager:GetSecretValue');
  // The secret the sender reads in staging, at the ARN its creation returned.
  assert.equal(s.Resource, before.secret.arn);
  assert.equal(s.Resource, `arn:aws:secretsmanager:us-east-1:806168576068:secret:${PARTNER_WEBHOOK_SECRET_IDS.staging}-OakbOZ`);
  assert.ok(!s.Resource.includes('production'));
  assert.equal(s.Condition, undefined);
  for (const forbidden of ['*', '?', 'PutSecretValue', 'DeleteSecret', 'CreateSecret']) assert.ok(!JSON.stringify(doc).includes(forbidden), forbidden);
});

test('2 staging: the recorded before state has no such policy, every action denied, and the secret absent before its creation', () => {
  assert.equal(before.role, ROLE);
  assert.match(before.simulated_resource_arn, /:secret:checksops\/staging\/partner-webhook-signing-/);
  assert.equal(before[`policy_${POLICY}`], 'absent');
  assert.ok(!before.inline_policy_names.includes(POLICY));
  assert.equal(before.inline_policy_names.length, 13);
  for (const decision of Object.values(before.simulate)) assert.equal(decision, 'implicitDeny');
  assert.equal(before.secret.name, PARTNER_WEBHOOK_SECRET_IDS.staging);
  assert.match(before.secret.before, /^absent/);
  assert.match(before.secret.value, /never read back or printed/);
  // No key material is recorded anywhere: only the ARN, the version id and how the value was made.
  assert.deepEqual(Object.keys(before.secret).sort(), ['arn', 'before', 'created_at', 'kms', 'name', 'value', 'version_id']);
});

test('3 staging: the runbook refuses if the policy exists, applies this file, reads it back and simulates', () => {
  const section = RUNBOOK.slice(RUNBOOK.indexOf(`ROLE=${ROLE}`));
  const block = section.slice(0, section.indexOf("'\n```"));
  assert.match(RUNBOOK, /bash -euo pipefail -c/);
  assert.ok(block.includes(`SECRET=${before.secret.arn}`));
  assert.ok(block.includes(`STOP: ${POLICY} already exists`));
  assert.ok(block.includes(`--policy-name ${POLICY} --policy-document file://ops/partner-webhook-signing-iam/staging-after.json`));
  assert.ok(block.includes('python3 -m json.tool --sort-keys ops/partner-webhook-signing-iam/staging-after.json'));
  assert.match(block, /LIVE MATCHES AFTER/);
  assert.ok(block.includes('--action-names secretsmanager:GetSecretValue secretsmanager:PutSecretValue secretsmanager:DeleteSecret'));
  assert.ok(RUNBOOK.includes(`aws iam delete-role-policy --role-name ${ROLE} --policy-name ${POLICY}`));
  // One put, no delete inside the block, no production role anywhere in it.
  assert.equal(block.split('put-role-policy').length - 1, 1);
  assert.ok(!block.includes('delete-role-policy'));
  assert.ok(!block.includes('checksops-production'));
});

test('4 the runbook keeps the step to the staging secret and its read grant', () => {
  for (const evidence of [before.secret.arn, before.secret.version_id, 'GetRandomPassword', 'never returned, printed or read back', 'If that\'s next then yes', 'partner_webhook_sender_disabled', 'Production is not touched']) {
    assert.ok(RUNBOOK.includes(evidence), evidence);
  }
});

test('5 the runbook records the staging policy as applied, with what the read-only check saw and what it did not', () => {
  const applied = RUNBOOK.slice(RUNBOOK.indexOf('**Applied (2026-12-09)'), RUNBOOK.indexOf('## Production'));
  for (const evidence of ['Policy applied', 'equalled\n  `staging-after.json`', '14 in all', '`GetSecretValue` `allowed`', before.secret.version_id, '`LastAccessedDate`\n  empty', '2901c9da-46b6-4f57-a0e2-bc5109503054', '2026-12-09T21:26:17Z', 'michael-admin', 'Not verified by this record', 'no schedule, no\n  enable flag']) {
    assert.ok(applied.includes(evidence), evidence);
  }
  // The before file stays the before state.
  assert.equal(before[`policy_${POLICY}`], 'absent');
});

const PROD_ROLE = 'checksops-production-api-execution';
const prodBefore = json('ops/partner-webhook-signing-iam/production-before-2026-12-10.json');

test('6 production: one Allow statement, GetSecretValue only, exactly the created production secret, no wildcard', () => {
  const doc = json('ops/partner-webhook-signing-iam/production-after.json');
  assert.equal(doc.Version, '2012-10-17');
  assert.equal(doc.Statement.length, 1);
  const [s] = doc.Statement;
  assert.equal(s.Effect, 'Allow');
  assert.equal(s.Action, 'secretsmanager:GetSecretValue');
  assert.equal(s.Resource, prodBefore.secret.arn);
  assert.equal(s.Resource, `arn:aws:secretsmanager:us-east-1:806168576068:secret:${PARTNER_WEBHOOK_SECRET_IDS.production}-ZQgfjp`);
  assert.ok(!s.Resource.includes('staging'));
  assert.equal(s.Condition, undefined);
  for (const forbidden of ['*', '?', 'PutSecretValue', 'DeleteSecret', 'CreateSecret']) assert.ok(!JSON.stringify(doc).includes(forbidden), forbidden);
});

test('7 production: the recorded before state has no such policy, every action denied, and the secret absent before its creation', () => {
  assert.equal(prodBefore.role, PROD_ROLE);
  assert.match(prodBefore.simulated_resource_arn, /:secret:checksops\/production\/partner-webhook-signing-/);
  assert.equal(prodBefore[`policy_${POLICY}`], 'absent');
  assert.ok(!prodBefore.inline_policy_names.includes(POLICY));
  assert.equal(prodBefore.inline_policy_names.length, 8);
  for (const decision of Object.values(prodBefore.simulate)) assert.equal(decision, 'implicitDeny');
  assert.equal(prodBefore.secret.name, PARTNER_WEBHOOK_SECRET_IDS.production);
  assert.match(prodBefore.secret.before, /^absent/);
  assert.match(prodBefore.secret.value, /never read back or printed/);
  assert.deepEqual(Object.keys(prodBefore.secret).sort(), ['arn', 'before', 'created_at', 'kms', 'name', 'value', 'version_id']);
});

test('8 production: the runbook block refuses if the policy exists, applies the production file, reads it back and simulates', () => {
  const production = RUNBOOK.slice(RUNBOOK.indexOf('## Production'));
  const section = production.slice(production.indexOf(`ROLE=${PROD_ROLE}`));
  const block = section.slice(0, section.indexOf("'\n```"));
  assert.ok(block.includes(`SECRET=${prodBefore.secret.arn}`));
  assert.ok(block.includes(`STOP: ${POLICY} already exists`));
  assert.ok(block.includes(`--policy-name ${POLICY} --policy-document file://ops/partner-webhook-signing-iam/production-after.json`));
  assert.ok(block.includes('python3 -m json.tool --sort-keys ops/partner-webhook-signing-iam/production-after.json'));
  assert.match(block, /LIVE MATCHES AFTER/);
  assert.ok(block.includes('--action-names secretsmanager:GetSecretValue secretsmanager:PutSecretValue secretsmanager:DeleteSecret'));
  assert.ok(production.includes(`aws iam delete-role-policy --role-name ${PROD_ROLE} --policy-name ${POLICY}`));
  // One put, no delete inside the block, no staging role or file anywhere in it.
  assert.equal(block.split('put-role-policy').length - 1, 1);
  assert.ok(!block.includes('delete-role-policy'));
  assert.ok(!block.includes('staging'));
  for (const evidence of [prodBefore.secret.arn, prodBefore.secret.version_id, 'Create production secret', 'never returned, printed or read back', '48590589163', 'partner_webhook_sender_disabled']) {
    assert.ok(production.includes(evidence), evidence);
  }
});

test('9 the runbook records the production policy as applied, with what the read-only check saw and what it did not', () => {
  const applied = RUNBOOK.slice(RUNBOOK.indexOf('**Applied in production (2026-12-10)'));
  for (const evidence of ['Policy\napplied', 'equalled\n  `production-after.json`', '9 in all', '`GetSecretValue` `allowed`', prodBefore.secret.version_id, '`LastAccessedDate`\n  empty', '746273f7-3558-49e4-a608-2e0e3018fdac', '2026-12-10T16:47:40Z', 'michael-admin', 'Not verified by this record', 'no\n  enable flag, no schedule']) {
    assert.ok(applied.includes(evidence), evidence);
  }
  assert.ok(!RUNBOOK.includes('Not applied yet'));
  // The before file stays the before state.
  assert.equal(prodBefore[`policy_${POLICY}`], 'absent');
  assert.equal(prodBefore.inline_policy_names.length, 8);
});
