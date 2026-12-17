/**
 * Procore staging IAM (ops/procore-staging-iam.md): the staging API role gets a new inline policy granting exactly
 * GetSecretValue on the Procore sandbox app secret, and CreateSecret, GetSecretValue and PutSecretValue on exactly
 * checksops/staging/procore-tenant/*. No delete, no describe, no other secret, no production. Static.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const text = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const json = (rel) => JSON.parse(text(rel));
const ARN = 'arn:aws:secretsmanager:us-east-1:806168576068:secret:';
const APP = `${ARN}checksops/staging/providers/procore-sandbox-??????`;
const TENANT = `${ARN}checksops/staging/procore-tenant/*`;
const TENANT_ACTIONS = ['secretsmanager:CreateSecret', 'secretsmanager:GetSecretValue', 'secretsmanager:PutSecretValue'];
const ROLE = 'checksops-staging-ApiFunctionRole-7E7XRyLe3nyi';
const RUNBOOK = text('ops/procore-staging-iam.md');
const AFTER = json('ops/procore-staging-iam/staging-after.json');

test('1 two Allow statements: read the app secret only, and three actions on the staging tenant path only', () => {
  assert.equal(AFTER.Version, '2012-10-17');
  assert.equal(AFTER.Statement.length, 2);
  const [app, tenant] = AFTER.Statement;
  for (const s of AFTER.Statement) {
    assert.equal(s.Effect, 'Allow');
    assert.equal(s.Condition, undefined);
    assert.equal(typeof s.Resource, 'string');
  }
  assert.deepEqual(app.Action, ['secretsmanager:GetSecretValue']);
  assert.equal(app.Resource, APP);
  assert.deepEqual([...tenant.Action].sort(), TENANT_ACTIONS);
  assert.equal(tenant.Resource, TENANT);
  const raw = JSON.stringify(AFTER);
  assert.equal(raw.split('*').length - 1, 1, 'the only * is the one after the tenant path');
  for (const word of ['DeleteSecret', 'DescribeSecret', 'production', 'secretsmanager:*', 'kms:']) assert.ok(!raw.includes(word), word);
});

test('2 the policy covers what the Procore API calls, and nothing it does not', () => {
  // The Procore connection API (PR #2537) sends only these three commands. The code is not on main yet,
  // so this reads the runbook's statement of it.
  assert.match(RUNBOOK, /calls only `GetSecretValue` on the app secret, and `GetSecretValue`, `PutSecretValue` and `CreateSecret`/);
  assert.match(RUNBOOK, /checksops\/staging\/procore-tenant\/<tenant_id>/);
});

test('3 the recorded before state has no such policy and every action denied', () => {
  const before = json('ops/procore-staging-iam/staging-before-2026-12-17.json');
  assert.equal(before.role, ROLE);
  assert.equal(before.policy_ProcoreStagingSecrets, 'absent');
  assert.ok(!before.inline_policy_names.includes('ProcoreStagingSecrets'));
  assert.match(before.app_secret_arn, /:secret:checksops\/staging\/providers\/procore-sandbox-[A-Za-z0-9]{6}$/);
  assert.ok(before.simulated_tenant_resource_arn.startsWith(`${ARN}checksops/staging/procore-tenant/`));
  for (const d of [...Object.values(before.simulate_app_secret), ...Object.values(before.simulate_tenant_path)]) assert.equal(d, 'implicitDeny');
});

test('4 the runbook refuses if the policy exists, applies this file, reads it back and simulates', () => {
  const section = RUNBOOK.slice(RUNBOOK.indexOf(`ROLE=${ROLE}`));
  const block = section.slice(0, section.indexOf("'\n```"));
  assert.match(RUNBOOK, /bash -euo pipefail -c/);
  assert.match(block, /STOP: ProcoreStagingSecrets already exists/);
  assert.ok(block.includes('--policy-name ProcoreStagingSecrets --policy-document file://ops/procore-staging-iam/staging-after.json'));
  assert.ok(block.includes('python3 -m json.tool --sort-keys ops/procore-staging-iam/staging-after.json'));
  assert.match(block, /LIVE MATCHES AFTER/);
  assert.ok(block.includes(`--action-names ${TENANT_ACTIONS.join(' ')}`));
  assert.ok(block.includes('--action-names secretsmanager:GetSecretValue --resource-arns "$APP"'));
  assert.ok(!block.includes('checksops-production'));
  assert.ok(RUNBOOK.includes(`aws iam delete-role-policy --role-name ${ROLE} --policy-name ProcoreStagingSecrets`));
});

test('5 the runbook records the staging apply with its CloudTrail event and keeps production out', () => {
  assert.match(RUNBOOK, /\*\*Status:\*\* applied in staging \(2026-12-17\)\./);
  assert.ok(RUNBOOK.includes('event `3e1c270a-d51e-4ff1-a7a9-73b1eb096d84`'));
  assert.ok(RUNBOOK.indexOf('**Applied (2026-12-17)') > RUNBOOK.indexOf('## Staging'));
  assert.ok(!RUNBOOK.includes('## Production'));
});
